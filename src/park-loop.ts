import type { SDKCustomToolResult, TokenUsage } from "@cursor/sdk";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { IncompleteBatchError } from "./batch-state.js";
import { DEFAULT_CONFIG } from "./config.js";
import { RecoveryFailure, recoveryCategory } from "./failures.js";
import { hash, openTranscript, type Replay } from "./prompt.js";
import type {
  CapturedCall,
  CompletionRequest,
  CompletionResult,
  ParkClient,
  RecoveryReason,
  RunEnding,
} from "./run-contract.js";

type Input = {
  note?: string;
  sessionId?: string;
  identity: unknown;
  context: TranscriptContext;
  replay: Replay;
  model: { provider: string; id: string };
  enabled: boolean;
  allowRestart: boolean;
  onLostUsage?: (usage: TokenUsage) => void;
};
type Complete = (request: CompletionRequest) => Promise<CompletionResult>;

type Interruption =
  | `parked/${RunEnding["reason"]}${"" | `; ${string}`}`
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

type Handoff = {
  calls: Pick<CapturedCall, "id" | "name">[];
  hash: string;
};
type LostTurn = {
  key: string;
  history: string;
  handoff: Handoff;
  error: Error;
  usage?: TokenUsage;
};
type Checkpoint = {
  sessionId: string;
  key: string;
  handoff: Handoff;
  rollovers: number;
  signal?: AbortSignal;
  usage?: TokenUsage;
};

const parkedLoss = ({ reason, detail }: RunEnding) =>
  interrupted(`parked/${reason}${detail ? (`; ${detail}` as const) : ""}`);

function hashReply(
  text: string,
  calls: readonly Pick<ToolCall, "id" | "name" | "arguments">[],
) {
  const content: unknown[] = text ? [{ type: "text", text }] : [];
  for (const { id, name, arguments: args } of calls)
    content.push({ type: "toolCall", id, name, arguments: args });
  return hash({ role: "assistant", content });
}
function handoffHash(message: AssistantMessage) {
  const calls: ToolCall[] = [];
  let text = "";
  for (const part of message.content) {
    if (part.type === "thinking") continue;
    if (part.type === "toolCall") calls.push(part);
    else if (part.type === "text" && !calls.length) text += part.text;
    else return undefined;
  }
  return hashReply(text, calls);
}

function requestKey(
  { sessionId, model, identity, replay }: Input,
  { instructions, tools }: Pick<Replay, "instructions" | "tools"> = replay,
) {
  return hash([
    sessionId,
    model.provider,
    model.id,
    identity,
    instructions,
    tools,
  ]);
}

function splitTrailingSteerOrToolChange(input: Input) {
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
type Change = ReturnType<typeof splitTrailingSteerOrToolChange>;

function matchBatch(
  { model, context }: Input,
  { calls, hash: expected }: Handoff,
  messages = context.messages,
) {
  const assistant = messages.at(-(calls.length + 1));
  if (
    assistant?.role !== "assistant" ||
    assistant.provider !== model.provider ||
    assistant.model !== model.id ||
    assistant.stopReason !== "toolUse" ||
    handoffHash(assistant) !== expected
  )
    return;
  const results = new Map<string, ToolResultMessage>();
  for (const message of messages.slice(-calls.length)) {
    if (message.role !== "toolResult") return;
    results.set(message.toolCallId, message);
  }
  const batch = [];
  for (const { id, name } of calls) {
    const result = results.get(id);
    if (
      result?.toolName !== name ||
      !result.content.every((part) => part.type === "text")
    )
      return;
    const content = result.content.map(({ type, text }) => ({ type, text }));
    batch.push({ id, result: { content, isError: result.isError } });
  }
  return batch;
}

function rejectLostTurn(input: Input, lost: LostTurn, change?: Change): never {
  if (lost.key !== (change?.key ?? requestKey(input)))
    throw interrupted("identity");
  const width = lost.handoff.calls.length + 1 + (change?.users ?? 0);
  if (hash(input.replay.transcript.slice(0, -width)) !== lost.history)
    throw interrupted("history");
  if (!matchBatch(input, lost.handoff, change?.prefix))
    throw interrupted("batch");
  if (lost.usage) input.onLostUsage?.(lost.usage);
  throw lost.error;
}

function start({
  sessionId,
  key,
  history,
  rollovers,
  multi,
  request,
  complete,
  release,
  reportLoss,
}: {
  sessionId: string;
  key: string;
  history: string;
  rollovers: number;
  multi: boolean;
  request: CompletionRequest;
  complete: Complete;
  release(): void;
  reportLoss(turn: LostTurn): void;
}) {
  const controller = new AbortController();
  let turn = Promise.withResolvers<CompletionResult>();
  let result = Promise.withResolvers<SDKCustomToolResult[]>();
  let target = request;
  let handoff: Handoff | undefined;
  let claim: "restart" | "handoff" | undefined;
  let rolloverDue = false;
  let cancelled = false;
  let ending: RunEnding | undefined;
  let observedUsage: TokenUsage | undefined;
  function takeUsage() {
    const value = observedUsage;
    observedUsage = undefined;
    return value;
  }
  const abort = () => controller.abort(target.signal?.reason);
  function serve(next: CompletionRequest) {
    target.signal?.removeEventListener("abort", abort);
    target = next;
    target.signal?.addEventListener("abort", abort, { once: true });
  }
  serve(request);
  const park: ParkClient = {
    multi,
    invalidate(limit, reason, detail) {
      if (controller.signal.aborted) return;
      let error = interrupted();
      if (limit) {
        const { setting, maximum } = limit;
        const scope = setting === "MAX_BATCH" ? "batch" : "Run";
        error = new Error(
          `Cursor tool limit exceeded (PI_CURSOR_SDK_${setting}=${maximum}, at least ${maximum + 1} requested in this ${scope}); batch withheld, automatic replay suppressed. Check completed tools before continuing.`,
        );
        ending ??= { by: "limit", reason: "capacity", detail, error };
      } else if (reason) ending ??= { by: "bridge", reason, detail };
      controller.abort(error);
    },
    failPending(reason, usage) {
      if (
        !handoff ||
        target.signal?.aborted ||
        (controller.signal.aborted && !ending)
      )
        return;
      ending ??= { by: "run", reason };
      if (!claim)
        reportLoss({ key, history, handoff, error: parkedLoss(ending), usage });
    },
    get ending() {
      return ending;
    },
    recordUsage(usage) {
      observedUsage = usage;
    },
    confirmCancellation() {
      cancelled = true;
    },
    pause(calls, text, due) {
      rolloverDue = multi && due;
      controller.signal.throwIfAborted();
      claim = undefined;
      handoff = {
        calls: calls.map(({ id, name }) => ({ id, name })),
        hash: hashReply(text, calls),
      };
      turn.resolve({ calls: [...calls], text });
      return result.promise;
    },
  };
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
      handoff = undefined;
      target.signal?.removeEventListener("abort", abort);
      release();
    });
  function replyFor(consumer: CompletionRequest) {
    return Promise.race([turn.promise, final]).catch((error: unknown) => {
      const usage = takeUsage();
      if (usage) consumer.onRunUsage?.(usage);
      throw error;
    });
  }
  async function stop() {
    park.invalidate();
    await final.catch(() => {});
  }
  return {
    initial: replyFor(request),
    sessionId,
    stop,
    rollovers,
    get rolloverDue() {
      return rolloverDue;
    },
    reserveRestart(input: Input, nextKey: string, change: Change) {
      if (ending) throw parkedLoss(ending);
      if (
        claim ||
        controller.signal.aborted ||
        !handoff ||
        !input.allowRestart ||
        key !== (change?.key ?? nextKey)
      )
        return;
      const added = handoff.calls.length + 1 + (change?.users ?? 0);
      if (
        hash(input.replay.transcript.slice(0, -added)) !== history ||
        !matchBatch(input, handoff, change?.prefix)
      )
        return;
      claim = "restart";
      return {
        signal: target.signal,
        async cancel() {
          if (ending) throw parkedLoss(ending);
          if (controller.signal.aborted || !handoff) throw interrupted();
          await stop();
          return { confirmed: cancelled, usage: takeUsage() };
        },
        stop,
      };
    },
    async checkpoint(): Promise<Checkpoint | undefined> {
      const { signal } = target;
      const snapshot =
        handoff && !claim && !ending && !controller.signal.aborted
          ? { sessionId, key, handoff, signal, rollovers }
          : undefined;
      await stop();
      return cancelled && snapshot
        ? { ...snapshot, usage: takeUsage() }
        : undefined;
    },
    match(input: Input, nextKey: string) {
      if (ending) throw parkedLoss(ending);
      if (claim || controller.signal.aborted || !handoff)
        throw interrupted("inactive");
      if (key !== nextKey) throw interrupted("identity");
      if (!input.enabled) throw interrupted("disabled");
      const offset = -(handoff.calls.length + 1);
      const transcript = openTranscript(
        input.replay.transcript.slice(0, offset),
      );
      if (transcript.digest() !== history) throw interrupted("history");
      const batch = matchBatch(input, handoff);
      if (!batch) {
        const assistant = input.context.messages.at(offset);
        if (
          assistant?.role !== "assistant" ||
          handoffHash(assistant) !== handoff.hash
        )
          throw interrupted("handoff");
        throw interrupted("batch");
      }
      if (input.note)
        batch.at(-1)!.result.content.push({ type: "text", text: input.note });
      const delta = JSON.stringify(
        batch.length === 1 ? batch[0]!.result : batch,
      );
      const nextHistory = transcript
        .append(input.replay.transcript.slice(offset))
        .digest();
      claim = "handoff";
      return {
        delta,
        recovery: undefined,
        stop,
        async run(next: CompletionRequest) {
          if (ending) throw parkedLoss(ending);
          if (
            controller.signal.aborted ||
            next.signal?.aborted ||
            next.prompt !== delta ||
            !handoff
          )
            throw interrupted();
          handoff = undefined;
          serve(next);
          history = nextHistory;
          const parked = result;
          result = Promise.withResolvers();
          turn = Promise.withResolvers();
          const reply = replyFor(next);
          parked.resolve(batch.map((e) => e.result));
          try {
            return await reply;
          } catch (error) {
            const ended = park.ending;
            if (ended?.by === "limit") throw ended.error;
            if (
              error instanceof RecoveryFailure ||
              error instanceof IncompleteBatchError
            )
              throw error;
            if (ended) throw parkedLoss(ended);
            const category = recoveryCategory(error);
            throw new RecoveryFailure(
              "continuation",
              { stage: "awaiting-output", category },
              error,
            );
          }
        },
      };
    },
  };
}
type Owner = ReturnType<typeof start>;

export function createParkLoop(
  multi = false,
  maxRollovers = DEFAULT_CONFIG.maxRollovers,
) {
  let active: Owner | undefined;
  let epoch = 0;
  let lost: LostTurn | undefined;
  let compacting: Checkpoint | undefined;
  let compacted: Checkpoint | undefined;
  async function clear() {
    lost = compacting = compacted = undefined;
    epoch++;
    await active?.stop();
  }
  function restart(input: Input, owner: Owner, key: string, change: Change) {
    if (!change && !input.enabled) throw interrupted();
    const reservation = owner.reserveRestart(input, key, change);
    if (!reservation) throw interrupted("restart");
    return newChain(input, key, {
      recovery: change?.reason ?? "rollover",
      rollovers: owner.rollovers + (change ? 0 : 1),
      signal: reservation.signal,
      reservation,
    });
  }
  function compaction(input: Input, key: string, snapshot: Checkpoint) {
    const change = splitTrailingSteerOrToolChange(input);
    if (
      !input.allowRestart ||
      snapshot.key !== (change?.key ?? key) ||
      snapshot.signal?.aborted ||
      !matchBatch(input, snapshot.handoff, change?.prefix)
    )
      throw interrupted("checkpoint");
    return newChain(input, key, { recovery: "compaction", ...snapshot });
  }
  function newChain(
    input: Input,
    key: string,
    previous?: {
      recovery: RecoveryReason;
      rollovers: number;
      signal?: AbortSignal;
      reservation?: NonNullable<ReturnType<Owner["reserveRestart"]>>;
      usage?: TokenUsage;
    },
  ) {
    const { sessionId, replay } = input;
    if (!sessionId) throw interrupted();
    let reservation = previous?.reservation;
    const history = hash(replay.transcript);
    const generation = epoch;
    let owner: Owner | undefined;
    return {
      delta: undefined,
      recovery: previous?.recovery,
      async stop() {
        await reservation?.stop();
        await owner?.stop();
      },
      async run(request: CompletionRequest, complete: Complete) {
        const retirement = reservation && (await reservation.cancel());
        reservation = undefined;
        if (
          active ||
          generation !== epoch ||
          request.signal?.aborted ||
          previous?.signal?.aborted
        )
          throw interrupted();
        epoch++;
        const usage = retirement?.usage ?? previous?.usage;
        if (usage) request.onRunUsage?.(usage);
        if (retirement && !retirement.confirmed)
          throw interrupted("unconfirmed");
        if (!request.tools.length) return complete(request);
        owner = start({
          sessionId,
          key,
          history,
          rollovers: previous?.rollovers ?? 0,
          multi,
          request,
          complete,
          release() {
            if (active === owner) active = undefined;
          },
          reportLoss(turn) {
            if (active === owner && epoch === generation + 1) lost = turn;
          },
        });
        active = owner;
        return owner.initial;
      },
    };
  }
  return {
    multi,
    clear,
    async clearRequest(sessionId?: string) {
      const owner = active ?? compacted ?? compacting;
      if (owner && sessionId && owner.sessionId !== sessionId) return;
      await clear();
    },
    async beforeCompact(event: { reason: string }) {
      if (event.reason !== "threshold" || !active) return clear();
      const generation = ++epoch;
      lost = compacting = compacted = undefined;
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
      const last = input.context.messages.at(-1)?.role;
      const receipt = lost;
      lost = undefined;
      const change = active && splitTrailingSteerOrToolChange(input);
      if (receipt && (change || last === "toolResult"))
        rejectLostTurn(input, receipt, change);
      const snapshot = compacted;
      compacted = undefined;
      if (
        !active &&
        !snapshot &&
        (!sessionId || !input.enabled || !replay.tools.length)
      )
        return;
      compacting = undefined;
      const key = requestKey(input);
      if (active) {
        if (change || (active.rolloverDue && active.rollovers < maxRollovers))
          return restart(input, active, key, change);
        return active.match(input, key);
      }
      if (snapshot) return compaction(input, key, snapshot);
      if (last === "toolResult") throw interrupted("no-owner");
      if (last === "user" && input.enabled) return newChain(input, key);
    },
  };
}
export type ParkLoop = ReturnType<typeof createParkLoop>;
