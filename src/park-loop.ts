import { IncompleteBatchError } from "./batch-state.js";
import type { CapacityLimit } from "./run-capacity.js";
import {
  RecoveryFailure,
  type RecoveryDiagnostic,
} from "./recovery-failure.js";
import { createHash } from "node:crypto";
import type { SDKCustomToolResult, TokenUsage } from "@cursor/sdk";
import {
  getCurrentTools,
  getCurrentSystemPrompt,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  CapturedCall,
  CompletionRequest,
  CompletionResult,
} from "./bridge.js";
import { DEFAULT_CONFIG } from "./config.js";
import type { buildPrompt } from "./prompt.js";

// One SDK send, bounded Pi-owned batches, one final answer. The SDK
// callback is never an executor. Only a matching Pi turn may settle it.
type LossReason =
  | "summary"
  | "observer"
  | "late-marker"
  | "late-call"
  | "late-batch"
  | "capacity"
  | "idle"
  | "ended"
  | "cancelled"
  | `ended/${RecoveryDiagnostic["category"]}`
  | `wait-rejected/${RecoveryDiagnostic["category"]}`
  | "run-changed";
export interface ParkClient {
  multi: boolean;
  pause(
    calls: readonly CapturedCall[],
    text: string,
    rolloverDue: boolean,
  ): Promise<SDKCustomToolResult[]>;
  invalidate(limit?: CapacityLimit, reason?: LossReason): void;
  failPending(reason: LossReason, usage?: TokenUsage): void;
  readonly limitExceeded: boolean;
  recordUsage(usage: TokenUsage): void;
  confirmCancellation(): void;
}
type Input = {
  note?: string;
  sessionId?: string;
  identity: unknown;
  context: TranscriptContext;
  replay: ReturnType<typeof buildPrompt>;
  model: { provider: string; id: string };
  enabled: boolean;
  allowRestart: boolean;
  onLostUsage?: (usage: TokenUsage) => void;
};
type Complete = (request: CompletionRequest) => Promise<CompletionResult>;
function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
// Pi can split visible text around thinking blocks. Capture stores one
// preamble, so join only the leading text, never text after a tool call.
function handoffHash(
  message: Extract<
    TranscriptContext["messages"][number],
    { role: "assistant" }
  >,
) {
  const content: unknown[] = [];
  let text = "";
  for (const part of message.content) {
    if (part.type === "thinking") continue;
    if (part.type === "text" && !content.length) {
      text += part.text;
      continue;
    }
    if (part.type !== "toolCall") return undefined;
    content.push({
      type: "toolCall",
      id: part.id,
      name: part.name,
      arguments: part.arguments,
    });
  }
  if (text) content.unshift({ type: "text", text });
  return hash({ role: "assistant", content });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type Interruption =
  | `parked/${LossReason}`
  | "no-owner"
  | "session"
  | "identity"
  | "history"
  | "handoff"
  | "batch"
  | "inactive"
  | "disabled"
  | "restart"
  | "checkpoint"
  | "unconfirmed"
  | "lifecycle";
const interrupted = (reason: Interruption = "lifecycle") =>
  new Error(
    `Cursor tool continuation invalidated (${reason}); automatic replay suppressed. Check completed tools and send a new instruction to continue.`,
  );

// Accounting only: no SDK reference, credential, signal, tool ID or payload.
// This must never serve as a restart checkpoint.
type LostTurn = {
  key: string;
  history: string;
  expected: string;
  width: number;
  reason: LossReason;
  usage?: TokenUsage;
};

type Pending = Pick<CapturedCall, "id" | "name">[];
type Checkpoint = {
  usage?: TokenUsage;
  rollovers: number;
  sessionId: string;
  key: string;
  pending: Pending;
  expected: string;
  signal?: AbortSignal;
};
function requestKey(
  input: Input,
  projection: Pick<Input["replay"], "instructions" | "tools"> = input.replay,
) {
  return hash([
    input.sessionId,
    input.model.provider,
    input.model.id,
    input.identity,
    projection.instructions,
    projection.tools,
  ]);
}

// Pi can append steering or a loadout update *after* the complete results.
// Verify the old declaration prefix independently of the new projection.
function boundary(input: Input) {
  const { messages } = input.context;
  let end = messages.length,
    users = 0,
    tools = false;
  while (end) {
    const m = messages[end - 1]!;
    if (m.role === "user") users++;
    else if (
      m.role === "system" &&
      (m.toolsAdded?.length || m.toolsRemoved?.length)
    )
      tools = true;
    else break;
    end--;
  }
  if (end === messages.length || messages[end - 1]?.role !== "toolResult")
    return;
  const prefix = messages.slice(0, end);
  return {
    prefix,
    users,
    reason: tools ? ("tool-change" as const) : ("steer" as const),
    key: requestKey(input, {
      instructions: getCurrentSystemPrompt(prefix),
      tools: getCurrentTools(prefix),
    }),
  };
}
function matchBatch(
  input: Input,
  pending: Pending,
  expected: string | undefined,
  messages = input.context.messages,
) {
  if (!expected) return;
  const offset = -(pending.length + 1);
  const assistant = messages.at(offset);

  if (
    assistant?.role !== "assistant" ||
    assistant.provider !== input.model.provider ||
    assistant.model !== input.model.id ||
    assistant.stopReason !== "toolUse" ||
    handoffHash(assistant) !== expected
  )
    return;
  // Results can arrive in completion order. Validate the whole set before
  // releasing any callback, and resolve in SDK capture order, never by position.
  const names = new Map(pending.map(({ id, name }) => [id, name]));
  if (names.size !== pending.length) return;
  const byId = new Map<
    string,
    { content: { type: "text"; text: string }[]; isError: boolean }
  >();
  for (const tool of messages.slice(-pending.length)) {
    if (
      tool.role !== "toolResult" ||
      byId.has(tool.toolCallId) ||
      !names.has(tool.toolCallId) ||
      names.get(tool.toolCallId) !== tool.toolName ||
      !tool.content.every((p) => p.type === "text")
    )
      return;
    byId.set(tool.toolCallId, {
      content: tool.content.map((p) => ({
        type: "text" as const,
        text: p.text,
      })),
      isError: tool.isError,
    });
  }
  return pending.map(({ id }) => ({ id, result: byId.get(id)! }));
}

function rejectLostTurn(input: Input, key: string, lost: LostTurn): never {
  if (lost.key !== key) throw interrupted("identity");
  const offset = -(lost.width + 1);
  if (hash(input.replay.transcript.slice(0, offset)) !== lost.history)
    throw interrupted("history");
  const assistant = input.context.messages.at(offset);
  // The handoff hash in matchBatch authenticates the projected calls themselves.
  if (assistant?.role !== "assistant") throw interrupted("batch");
  const calls = assistant.content.filter((p) => p.type === "toolCall");
  if (calls.length !== lost.width || !matchBatch(input, calls, lost.expected))
    throw interrupted("batch");
  if (lost.usage) input.onLostUsage?.(lost.usage);
  throw interrupted(`parked/${lost.reason}`);
}

function start(
  sessionId: string,
  key: string,
  history: string,
  multi: boolean,
  rollovers: number,
  request: CompletionRequest,
  complete: Complete,
  release: () => void,
  reportLoss: (turn: LostTurn) => void,
) {
  const controller = new AbortController();
  let turn = deferred<CompletionResult>();
  let result = deferred<SDKCustomToolResult[]>();
  let target = request;
  let expected: string | undefined;
  let pending: Pending | undefined;
  let cancelled = false;
  let observedUsage: TokenUsage | undefined;
  function takeUsage() {
    const value = observedUsage;
    observedUsage = undefined;
    return value;
  }
  let reserved = false;
  let rolloverDue = false;
  let limitError: Error | undefined;
  let loss: LossReason | undefined;
  const invalidate: ParkClient["invalidate"] = (limit, reason) => {
    if (controller.signal.aborted) return;
    loss ??= limit ? "capacity" : reason;
    if (limit) {
      const { setting, maximum } = limit;
      const scope = setting === "MAX_BATCH" ? "batch" : "Run";
      limitError = new Error(
        `Cursor tool limit exceeded (PI_CURSOR_SDK_${setting}=${maximum}, at least ${maximum + 1} requested in this ${scope}); batch withheld, automatic replay suppressed. Check completed tools before continuing.`,
      );
    }
    controller.abort(limitError ?? interrupted());
  };
  const abort = () => controller.abort(target.signal?.reason);
  target.signal?.addEventListener("abort", abort, { once: true });
  const park: ParkClient = {
    invalidate,
    failPending(reason, usage) {
      if (
        !pending ||
        !expected ||
        target.signal?.aborted ||
        (controller.signal.aborted && !loss)
      )
        return;
      loss ??= reason;
      // A prepared handoff may be in its payload hook. It will reject on run;
      // never publish a second consumer or let that ticket wake a dead Run.
      if (reserved) return;
      reportLoss({
        key,
        history,
        expected,
        width: pending.length,
        reason: loss,
        usage,
      });
    },
    get limitExceeded() {
      return !!limitError;
    },
    recordUsage(usage) {
      observedUsage = usage;
    },
    confirmCancellation() {
      cancelled = true;
    },
    multi,
    pause(calls, text, due) {
      rolloverDue = multi && due;
      controller.signal.throwIfAborted();
      pending = calls.map(({ id, name }) => ({ id, name }));
      reserved = false;
      const content: unknown[] = text ? [{ type: "text", text }] : [];
      for (const call of calls)
        content.push({
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        });
      expected = hash({ role: "assistant", content });
      turn.resolve({ calls: [...calls], text });
      return result.promise;
    },
  };
  // Keep the SDK deadline alive independently of either Pi stream. A timeout
  // or lifecycle event still reaches runCompletion's single cleanup owner.
  const final = Promise.resolve()
    .then(() =>
      complete({
        ...request,
        signal: controller.signal,
        park,
        onDelta: (event, signal) => target.onDelta?.(event, signal),
      }),
    )
    .finally(() => {
      pending = undefined;
      target.signal?.removeEventListener("abort", abort);
      release();
    });
  // Only the live consumer of a failed SDK Run gets its usage. When a tool
  // turn already won the race, its Pi message is immutable; a verified
  // restart, checkpoint or matching failure receipt owns the snapshot.
  function replyFor(consumer: CompletionRequest) {
    return Promise.race([turn.promise, final]).catch((error: unknown) => {
      const usage = takeUsage();
      if (usage) consumer.onRunUsage?.(usage);
      throw error;
    });
  }
  const initial = replyFor(request);
  async function stop() {
    invalidate();
    await final.catch(() => {});
  }
  return {
    initial,
    sessionId,
    stop,
    rollovers,
    get rolloverDue() {
      return rolloverDue;
    },
    reserveRestart(
      input: Input,
      nextKey: string,
      change: ReturnType<typeof boundary>,
    ) {
      if (
        reserved ||
        loss ||
        controller.signal.aborted ||
        !pending ||
        !input.allowRestart ||
        key !== (change?.key ?? nextKey) ||
        hash(
          input.replay.transcript.slice(
            0,
            -(pending.length + 1 + (change?.users ?? 0)),
          ),
        ) !== history ||
        !matchBatch(input, pending, expected, change?.prefix)
      )
        return;
      reserved = true;
      return {
        signal: target.signal,
        async cancel() {
          if (loss) throw interrupted(`parked/${loss}`);
          if (controller.signal.aborted || !pending) throw interrupted();
          await stop();
          return { confirmed: cancelled, usage: takeUsage() };
        },
        stop,
      };
    },
    async checkpoint(): Promise<Checkpoint | undefined> {
      // Never carry a live SDK callback across Pi's compaction boundary.
      const snapshot =
        pending && expected && !reserved && !loss && !controller.signal.aborted
          ? {
              sessionId,
              key,
              pending,
              expected,
              signal: target.signal,
              rollovers,
            }
          : undefined;
      await stop();
      return cancelled && snapshot
        ? { ...snapshot, usage: takeUsage() }
        : undefined;
    },
    match(input: Input, nextKey: string) {
      if (loss) throw interrupted(`parked/${loss}`);
      if (reserved || controller.signal.aborted || !pending)
        throw interrupted("inactive");
      if (key !== nextKey) throw interrupted("identity");
      if (!input.enabled) throw interrupted("disabled");
      const transcript = input.replay.transcript;
      if (hash(transcript.slice(0, -(pending.length + 1))) !== history)
        throw interrupted("history");
      const batch = matchBatch(input, pending, expected);
      if (!batch) {
        const assistant = input.context.messages.at(-(pending.length + 1));
        if (
          assistant?.role !== "assistant" ||
          handoffHash(assistant) !== expected
        )
          throw interrupted("handoff");
        throw interrupted("batch");
      }
      // Parked turns have no new prompt. Annotate a copy only after the
      // entire batch matches, before onPayload inspects the actual callback data.
      if (input.note) {
        const last = batch[batch.length - 1]!.result;
        last.content.push({ type: "text", text: input.note });
      }
      const delta = JSON.stringify(
        batch.length === 1 ? batch[0]!.result : batch,
      );
      const nextHistory = hash(transcript);
      reserved = true;
      return {
        delta,
        recovery: undefined,
        stop,
        async run(next: CompletionRequest) {
          if (loss) throw interrupted(`parked/${loss}`);
          if (
            controller.signal.aborted ||
            next.signal?.aborted ||
            next.prompt !== delta ||
            !pending
          )
            throw interrupted();
          pending = undefined;
          target.signal?.removeEventListener("abort", abort);
          target = next;
          target.signal?.addEventListener("abort", abort, { once: true });
          // Install the next consumer before waking the SDK. It can invoke
          // another tool synchronously in the first callback continuation.
          history = nextHistory;
          const previous = result;
          result = deferred<SDKCustomToolResult[]>();
          turn = deferred<CompletionResult>();
          const reply = replyFor(next);
          previous.resolve(batch.map((e) => e.result));
          try {
            return await reply;
          } catch (error) {
            if (limitError) throw limitError;
            if (
              error instanceof RecoveryFailure ||
              error instanceof IncompleteBatchError
            )
              throw error;
            throw new Error(
              "Cursor tool continuation failed; automatic replay suppressed.",
              { cause: error },
            );
          }
        },
      };
    },
  };
}

export function createParkLoop(
  multi = false,
  maxRollovers = DEFAULT_CONFIG.maxRollovers,
) {
  let active: ReturnType<typeof start> | undefined;
  let epoch = 0;
  let lost: LostTurn | undefined;
  let compacting: Checkpoint | undefined;
  let compacted: Checkpoint | undefined;
  async function clear() {
    lost = undefined;
    compacting = compacted = undefined;
    epoch++;
    await active?.stop();
  }
  type Owner = ReturnType<typeof start>;
  type Restart = NonNullable<ReturnType<Owner["reserveRestart"]>>;
  function consumeCheckpoint() {
    // One shot, even on mismatch. Summary calls must not consume compacting.
    const snapshot = compacted;
    compacted = undefined;
    return snapshot;
  }
  function restart(
    input: Input,
    owner: Owner,
    key: string,
    change: ReturnType<typeof boundary>,
  ) {
    if (!change && !input.enabled) throw interrupted();
    const reservation = owner.reserveRestart(input, key, change);
    if (!reservation) throw interrupted("restart");
    return newChain(input, key, {
      recovery: change?.reason ?? "rollover",
      rollovers: owner.rollovers + (change ? 0 : 1),
      previousSignal: reservation.signal,
      reservation,
    });
  }
  function compaction(input: Input, key: string, snapshot: Checkpoint) {
    const change = boundary(input);
    if (
      !input.allowRestart ||
      snapshot.key !== (change?.key ?? key) ||
      snapshot.signal?.aborted ||
      !matchBatch(input, snapshot.pending, snapshot.expected, change?.prefix)
    )
      throw interrupted("checkpoint");
    return newChain(input, key, {
      recovery: "compaction",
      rollovers: snapshot.rollovers,
      previousSignal: snapshot.signal,
      usage: snapshot.usage,
    });
  }
  function newChain(
    input: Input,
    key: string,
    transition?: {
      recovery: NonNullable<CompletionRequest["recovery"]>;
      rollovers: number;
      previousSignal?: AbortSignal;
      reservation?: Restart;
      usage?: TokenUsage;
    },
  ) {
    const { sessionId, replay } = input;
    if (!sessionId) throw interrupted();
    const { recovery, rollovers = 0, previousSignal } = transition ?? {};
    let reservation = transition?.reservation;
    const history = hash(replay.transcript);
    const generation = epoch;
    let owner: Owner | undefined;
    return {
      delta: undefined,
      recovery,
      stop: async () => {
        await reservation?.stop();
        await owner?.stop();
      },
      async run(request: CompletionRequest, complete: Complete) {
        const retirement = reservation ? await reservation.cancel() : undefined;
        reservation = undefined;
        if (
          active ||
          generation !== epoch ||
          request.signal?.aborted ||
          previousSignal?.aborted
        )
          throw interrupted();
        epoch++;
        // Accounting belongs to this validated Pi request even on failed
        // cleanup. It never authorizes a replacement without cancellation.
        const usage = retirement?.usage ?? transition?.usage;
        if (usage) request.onRunUsage?.(usage);
        if (retirement && !retirement.confirmed)
          throw interrupted("unconfirmed");
        if (!request.tools.length) return complete(request);
        owner = start(
          sessionId,
          key,
          history,
          multi,
          rollovers,
          request,
          complete,
          () => {
            if (active === owner) active = undefined;
          },
          (receipt) => {
            if (active === owner && epoch === generation + 1) lost = receipt;
          },
        );
        active = owner;
        return owner.initial;
      },
    };
  }
  return {
    multi,
    clear,
    async clearRequest(sessionId?: string) {
      // A rejected request from another session must not kill the owner.
      const owner = active ?? compacted ?? compacting;
      if (owner && sessionId && owner.sessionId !== sessionId) return;
      await clear();
    },
    async beforeCompact(event: { reason: string }) {
      if (event.reason !== "threshold" || !active) return clear();
      const generation = ++epoch;
      lost = undefined;
      compacting = compacted = undefined;
      const snapshot = await active.checkpoint();
      if (epoch === generation) compacting = snapshot;
    },
    async afterCompact(event: { reason: string }) {
      if (event.reason !== "threshold" || active || !compacting) return clear();
      compacted = compacting;
      compacting = undefined;
    },
    prepare(input: Input) {
      const { sessionId, replay } = input;
      if (sessionId && active && active.sessionId !== sessionId)
        throw interrupted("session");
      const receipt = lost;
      lost = undefined;
      if (receipt && input.context.messages.at(-1)?.role === "toolResult")
        rejectLostTurn(input, requestKey(input), receipt);
      const snapshot = consumeCheckpoint();
      if (
        !active &&
        !snapshot &&
        (!sessionId || !input.enabled || !replay.tools.length)
      )
        return;
      compacting = undefined;
      const key = requestKey(input);
      if (active) {
        const change = boundary(input);
        if (change || (active.rolloverDue && active.rollovers < maxRollovers))
          return restart(input, active, key, change);
        return active.match(input, key);
      }
      if (snapshot) return compaction(input, key, snapshot);
      const last = input.context.messages.at(-1);
      if (last?.role === "toolResult") throw interrupted("no-owner");
      if (last?.role === "user" && input.enabled) return newChain(input, key);
    },
  };
}
export type ParkLoop = ReturnType<typeof createParkLoop>;
