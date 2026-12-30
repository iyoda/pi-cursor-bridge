import type { TokenUsage } from "@cursor/sdk";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { DEFAULT_CONFIG } from "./config.js";
import { interrupted } from "./failures.js";
import {
  fitCursorResult,
  hash,
  openTranscript,
  type Replay,
} from "./prompt.js";
import type {
  CapturedCall,
  Complete,
  CompletionRequest,
  CompletionResult,
  CursorRun,
  RecoveryReason,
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
  fitResults?: boolean;
  onLostUsage?: (usage: TokenUsage) => void;
};

const FITTED_TOOLS = ["read", "bash"];

type Handoff = {
  calls: Pick<CapturedCall, "id" | "name">[];
  hash: string;
};
type Checkpoint = {
  sessionId: string;
  key: string;
  handoff: Handoff;
  rollovers: number;
  signal?: AbortSignal;
  usage?: TokenUsage;
};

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

function splitTrailingUpdate(input: Input, anyInstructions = false) {
  const { messages } = input.context;
  let end = messages.length,
    users = 0,
    tools = false;
  while (end) {
    const m = messages[end - 1]!;
    if (m.role === "user") users++;
    else if (
      m.role === "system" &&
      (anyInstructions || m.toolsAdded?.length || m.toolsRemoved?.length)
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
type Change = ReturnType<typeof splitTrailingUpdate>;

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

type Conversation = Pick<Input, "sessionId" | "model" | "context">;

function answersAnotherProvider({
  model,
  context: { messages },
}: Conversation) {
  const at = messages.findLastIndex(({ role }) => role === "assistant");
  const caller = messages[at];
  if (caller?.role !== "assistant" || caller.provider === model.provider)
    return false;
  return messages
    .slice(at + 1)
    .every(
      (result) =>
        result.role !== "toolResult" ||
        caller.content.some(
          (part) =>
            part.type === "toolCall" &&
            part.id === result.toolCallId &&
            part.name === result.toolName,
        ),
    );
}

type Chain = {
  readonly sessionId: string;
  readonly key: string;
  readonly rollovers: number;
  readonly run: CursorRun;
  history: string;
  signal?: AbortSignal;
  batch?: Handoff & { rolloverDue: boolean };
  claimed: boolean;
  turn: number;
  lossSettled: boolean;
};
type Launch = {
  complete: Complete;
  openRun(
    request: CompletionRequest,
    multi: boolean,
    complete: Complete,
  ): CursorRun;
};

function receive(chain: Chain, reply: CompletionResult) {
  const { calls, text = "", rolloverDue = false } = reply;
  if (calls.length) {
    chain.claimed = false;
    chain.batch = {
      calls: calls.map(({ id, name }) => ({ id, name })),
      hash: hashReply(text, calls),
      rolloverDue,
    };
  }
  return reply;
}

function rejectLoss(
  input: Input,
  { key, history, batch, run, loss }: Chain & { batch: Handoff; loss: Error },
  change?: Change,
): never {
  const usage = run.takeUsage();
  if (usage) input.onLostUsage?.(usage);
  if (key !== (change?.key ?? requestKey(input))) throw interrupted("identity");
  const width = batch.calls.length + 1 + (change?.users ?? 0);
  if (hash(input.replay.transcript.slice(0, -width)) !== history)
    throw interrupted("history");
  if (!matchBatch(input, batch, change?.prefix)) throw interrupted("batch");
  throw loss;
}

function continueRun(input: Input, key: string, chain: Chain) {
  const { run, batch } = chain;
  if (run.failure) throw run.failure;
  if (chain.claimed || !run.open || !batch) throw interrupted("inactive");
  if (chain.key !== key) throw interrupted("identity");
  if (!input.enabled) throw interrupted("disabled");
  const offset = -(batch.calls.length + 1);
  const transcript = openTranscript(input.replay.transcript.slice(0, offset));
  if (transcript.digest() !== chain.history) throw interrupted("history");
  const results = matchBatch(input, batch);
  if (!results) {
    const assistant = input.context.messages.at(offset);
    if (
      assistant?.role !== "assistant" ||
      handoffHash(assistant) !== batch.hash
    )
      throw interrupted("handoff");
    throw interrupted("batch");
  }
  const { note } = input;
  results.forEach(({ result }, i) => {
    const added = note && i === results.length - 1;
    if (
      input.fitResults &&
      !result.isError &&
      FITTED_TOOLS.includes(batch.calls[i]!.name)
    )
      result.content = fitCursorResult(
        result.content,
        added ? Buffer.byteLength(`\n\n${note}`) : 0,
      );
    if (added) result.content.push({ type: "text", text: note });
  });
  const delta = JSON.stringify(
    results.length === 1 ? results[0]!.result : results,
  );
  const history = transcript
    .append(input.replay.transcript.slice(offset))
    .digest();
  chain.claimed = true;
  const turn = ++chain.turn;
  return {
    delta,
    recovery: undefined,
    async stop() {
      await run.stop();
      if (chain.turn === turn) return run.takeUsage();
    },
    async run(next: CompletionRequest) {
      if (run.failure) throw run.failure;
      if (
        !run.open ||
        next.signal?.aborted ||
        next.prompt !== delta ||
        !chain.batch
      )
        throw interrupted();
      chain.batch = undefined;
      chain.history = history;
      chain.signal = next.signal;
      return receive(
        chain,
        await run.resume(
          results.map(({ result }) => result),
          next,
        ),
      );
    },
  };
}

export function createParkLoop(
  multi = false,
  maxRollovers = DEFAULT_CONFIG.maxRollovers,
) {
  let chain: Chain | undefined;
  let epoch = 0;
  let checkpoint: (Checkpoint & { ready: boolean }) | undefined;
  const live = () => (chain?.run.closed ? undefined : chain);

  function release(owner?: Chain) {
    if (chain === owner && !owner?.run.unstopped) chain = undefined;
  }
  async function clear() {
    const owner = chain;
    if (owner) owner.lossSettled = true;
    checkpoint = undefined;
    epoch++;
    if (live()) await owner!.run.stop();
    release(owner);
  }
  function unclaimed() {
    if (chain?.batch && !chain.claimed && !chain.lossSettled)
      return { ...chain, batch: chain.batch, loss: chain.run.loss };
  }
  function takeLoss() {
    const owner = unclaimed();
    if (!owner?.loss) return;
    chain!.lossSettled = true;
    return { ...owner, loss: owner.loss };
  }
  function restart(input: Input, owner: Chain, key: string, change: Change) {
    if (!change && !input.enabled) throw interrupted();
    const { run, batch, history, rollovers, signal } = owner;
    if (run.failure) throw run.failure;
    if (
      owner.claimed ||
      !run.open ||
      !batch ||
      !input.allowRestart ||
      owner.key !== (change?.key ?? key)
    )
      throw interrupted("restart");
    const added = batch.calls.length + 1 + (change?.users ?? 0);
    if (
      hash(input.replay.transcript.slice(0, -added)) !== history ||
      !matchBatch(input, batch, change?.prefix)
    )
      throw interrupted("restart");
    owner.claimed = true;
    owner.turn++;
    return newChain(input, key, {
      recovery: change?.reason ?? "rollover",
      rollovers: rollovers + (change ? 0 : 1),
      signal,
      retiring: run,
    });
  }
  function compaction(
    input: Input,
    key: string,
    snapshot: Checkpoint,
    change: Change,
  ) {
    if (
      !input.allowRestart ||
      snapshot.key !== (change?.key ?? key) ||
      snapshot.signal?.aborted ||
      !matchBatch(input, snapshot.handoff, change?.prefix)
    ) {
      if (snapshot.usage && snapshot.sessionId === input.sessionId)
        input.onLostUsage?.(snapshot.usage);
      throw interrupted("checkpoint");
    }
    return newChain(input, key, { recovery: "compaction", ...snapshot });
  }
  function newChain(
    input: Input,
    key: string,
    previous?: {
      recovery: RecoveryReason;
      rollovers: number;
      signal?: AbortSignal;
      retiring?: CursorRun;
      usage?: TokenUsage;
    },
  ) {
    const { sessionId, replay } = input;
    if (!sessionId) throw interrupted();
    const retiring = previous?.retiring;
    const history = hash(replay.transcript);
    const generation = epoch;
    let run = retiring;
    let opened: Chain | undefined;
    let usage = previous?.usage;
    function takeUsage() {
      const value = usage ?? run?.takeUsage();
      usage = undefined;
      return value;
    }
    return {
      delta: undefined,
      recovery: previous?.recovery,
      async stop() {
        await run?.stop();
        if (!opened?.turn) return takeUsage();
      },
      async run(request: CompletionRequest, { complete, openRun }: Launch) {
        if (retiring?.failure) throw retiring.failure;
        if (retiring && !retiring.open) throw interrupted();
        const confirmed = retiring ? await retiring.stop() : true;
        if (
          live() ||
          generation !== epoch ||
          request.signal?.aborted ||
          previous?.signal?.aborted
        )
          throw interrupted();
        epoch++;
        if (!confirmed) throw interrupted("unconfirmed");
        const retired = takeUsage();
        if (retired) request.onRunUsage?.(retired);
        if (!request.tools.length) return complete(request);
        run = openRun(request, multi, complete);
        const next: Chain = {
          sessionId,
          key,
          history,
          rollovers: previous?.rollovers ?? 0,
          run,
          signal: request.signal,
          claimed: false,
          turn: 0,
          lossSettled: false,
        };
        chain = opened = next;
        return receive(next, await run.first);
      },
    };
  }
  return {
    multi,
    clear,
    beginPrompt() {
      if (!live()) chain = undefined;
    },
    async clearRequest(request: Conversation) {
      const { sessionId } = request;
      const saved = checkpoint;
      const owner = live() ?? saved;
      if (owner && sessionId && owner.sessionId !== sessionId) return;
      const parked = unclaimed();
      const own = parked?.sessionId === sessionId;
      const answers =
        request.context.messages.findLast(
          ({ role }) => role !== "system" && role !== "user",
        )?.role === "toolResult" && !answersAnotherProvider(request);
      if (parked?.loss && !(own && answers)) {
        checkpoint = undefined;
        epoch++;
        await parked.run.stop();
        return;
      }
      await clear();
      if (saved) return saved.sessionId === sessionId ? saved.usage : undefined;
      if (own) return parked?.run.takeUsage();
    },
    async beforeCompact(event: { reason: string }) {
      const owner = live();
      if (event.reason !== "threshold" || !owner) return clear();
      const generation = ++epoch;
      checkpoint = undefined;
      owner.lossSettled = true;
      const { sessionId, key, batch, signal, rollovers, run } = owner;
      const resumable =
        batch && !owner.claimed && !run.failure && run.open ? batch : undefined;
      const confirmed = await run.stop();
      release(owner);
      if (epoch === generation && confirmed && resumable)
        checkpoint = {
          sessionId,
          key,
          handoff: resumable,
          signal,
          rollovers,
          usage: run.takeUsage(),
          ready: false,
        };
    },
    async afterCompact(event: { reason: string }) {
      if (
        event.reason !== "threshold" ||
        live() ||
        !checkpoint ||
        checkpoint.ready
      )
        return clear();
      checkpoint.ready = true;
    },
    prepare(input: Input) {
      const { sessionId, replay } = input;
      const active = live();
      if (sessionId && active && active.sessionId !== sessionId)
        throw interrupted("session");
      const { messages } = input.context;
      const last = messages.findLast(({ role }) => role !== "system")?.role;
      const change = splitTrailingUpdate(input);
      const update = splitTrailingUpdate(input, true);
      const own = chain?.sessionId === sessionId;
      const unstopped = !active && own && chain?.run.unstopped;
      const foreign = answersAnotherProvider(input);
      const lost =
        own &&
        !foreign &&
        (last === "toolResult" || (update && (unstopped || active)))
          ? takeLoss()
          : undefined;
      if (lost) rejectLoss(input, lost, update);
      if (unstopped && (last === "toolResult" || update || replay.tools.length))
        throw interrupted("unconfirmed");
      const snapshot = checkpoint?.ready ? checkpoint : undefined;
      if (snapshot) checkpoint = undefined;
      if (
        !active &&
        !snapshot &&
        (!sessionId || !input.enabled || !replay.tools.length)
      )
        return;
      checkpoint = undefined;
      const key = requestKey(input);
      if (active) {
        if (
          change ||
          (active.batch?.rolloverDue && active.rollovers < maxRollovers)
        )
          return restart(input, active, key, change);
        return continueRun(input, key, active);
      }
      if (snapshot) return compaction(input, key, snapshot, change);
      if (last === "toolResult" && !foreign) throw interrupted("no-owner");
      if ((last === "user" || last === "toolResult") && input.enabled)
        return newChain(input, key);
    },
  };
}
export type ParkLoop = ReturnType<typeof createParkLoop>;
