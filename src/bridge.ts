import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlLocalAgentStore } from "@cursor/sdk";
import {
  abortAfter,
  COMPLETION_TIMEOUT_ERROR,
  DEFAULT_CLEANUP_TIMEOUT_MS,
  DEFAULT_COMPLETION_TIMEOUT_MS,
  formatFailure,
  untilAborted,
  validateTimeout,
} from "./async.js";
import type {
  AgentOptions,
  SDKAgent,
  Run,
  ModelSelection,
  SDKCustomTool,
  TokenUsage,
} from "@cursor/sdk";
import type { Tool } from "@earendil-works/pi-ai";

export interface PromptBreakdown {
  instructionsBytes: number;
  historyBytes: number;
  toolResultsBytes: number;
  promptToolsBytes: number;
  harnessNotesBytes: number;
  framingBytes: number;
}

export interface SendMetrics {
  promptBytes: number;
  promptBreakdown: PromptBreakdown | null;
  sdkCustomToolsJsonBytes: number;
  toolCount: number;
}

interface AttemptMetrics {
  attemptId: string;
  sendMode: "full-replay" | "delta";
}
type AttemptResultMetrics = AttemptMetrics & {
  status: "finished" | "tool-capture" | "aborted" | "timeout" | "error";
  firstTextMs: number | null;
};

export interface CompletionRequest {
  apiKey: string;
  model: ModelSelection;
  prompt: string;
  promptBreakdown?: PromptBreakdown | null;
  tools: Tool[];
  signal?: AbortSignal;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  onDelta?: NonNullable<Parameters<SDKAgent["send"]>[1]>["onDelta"];
  /** Restarts the caller's idle timer. Summary updates are not forwarded through onDelta. */
  refreshIdle?: () => void;
  textReuse?: { take(): AgentOwner | undefined; hold(owner: AgentOwner): void };
  /** Stops the caller's idle timer before post-run cleanup. */
  releaseIdle?: () => void;
}
export type BridgeRun = Pick<
  Run,
  "wait" | "cancel" | "status" | "usage" | "stream"
>;
export interface AgentOwner {
  agent: BridgeAgent;
  workspace: string;
  dispose(): Promise<void>;
}
export interface BridgeAgent {
  send(
    message: string,
    options?: Parameters<SDKAgent["send"]>[1],
  ): Promise<BridgeRun>;
  [Symbol.asyncDispose](): Promise<void>;
}
/** Timer and removal used for a workspace the SDK store recreates after rm. */
export interface WorkspaceRemovalHooks {
  schedule(callback: () => void, ms: number): { unref?: () => void };
  remove(path: string): Promise<void>;
}
type UsageCounts = Pick<
  TokenUsage,
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
>;
type UsageMetrics =
  | { source: "unreported" }
  | ({ source: "sdk-run" | "sdk-model-calls" | "estimate" } & UsageCounts);

type TracePhase =
  | {
      phase:
        | "dispatch"
        | "run-acquired"
        | "first-text"
        | "summary-observed"
        | "tool-captured"
        | "cancel-requested"
        | "agent-disposed"
        | "agent-retained"
        | "cleanup-failed"
        | "cleanup-deferred";
    }
  | { phase: "cancel-result"; outcome: "confirmed" | "unconfirmed" | "failed" }
  | {
      phase: "terminal";
      status: AttemptResultMetrics["status"];
      usageSource: UsageMetrics["source"];
      toolCalls: number;
      modelCalls: number;
    };

export interface CompletionDependencies {
  createAgent(options: AgentOptions): Promise<BridgeAgent>;
  workspaceRemoval?: WorkspaceRemovalHooks;
  noteSend?(metrics: SendMetrics, attempt: AttemptMetrics): void;
  noteUsage?(metrics: UsageMetrics, attempt: AttemptResultMetrics): void;
  noteTrace?(entry: TracePhase & AttemptMetrics & { elapsedMs: number }): void;
}
export interface CapturedCall {
  id: string;
  name: string;
  arguments: Record<string, import("@cursor/sdk").SDKJsonValue>;
}
export interface CompletionResult {
  calls: CapturedCall[];
  text?: string;
  usage?: TokenUsage;
}
/** Same chars/4 split Pi uses when a message has no reported usage. */
const ESTIMATED_CHARS_PER_TOKEN = 4;
/**
 * After execute(), close the preamble if tool-call-started never arrives and
 * no later delta starts. Each later delta restarts the wait. The same
 * deadline abandons a delta that never returns.
 */
const PREAMBLE_QUIET_MS = 1_000;
/**
 * Executes already queued behind the first marker still belong to this batch.
 * The wait restarts when another execute arrives, and stops after a few quiet
 * turns. The limit keeps a callback that never settles from holding the handoff.
 */
const QUEUED_CAPTURE_TURNS = 8;
const QUEUED_CAPTURE_LIMIT = 64;

/**
 * When a cancelled capture has no SDK usage, estimate the context
 * that will actually be sent next time: the prompt, the assistant text, and
 * tool-argument JSON. Thinking is not sent again, so it is not counted.
 * Pi treats a non-zero total as the context size and does not re-estimate
 * earlier messages, including their thinking text.
 */
function estimateCaptureUsage(
  prompt: string,
  text: string,
  calls: readonly CapturedCall[],
): TokenUsage {
  const argumentChars = calls.reduce(
    (total, call) => total + JSON.stringify(call.arguments).length,
    0,
  );
  const inputTokens = Math.ceil(prompt.length / ESTIMATED_CHARS_PER_TOKEN);
  const outputTokens = Math.ceil(
    (text.length + argumentChars) / ESTIMATED_CHARS_PER_TOKEN,
  );
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: inputTokens + outputTokens,
  };
}

function sumModelCallUsage(
  calls: ReadonlyMap<string, Omit<TokenUsage, "totalTokens">>,
): TokenUsage | undefined {
  if (!calls.size) return undefined;
  const total: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
  for (const usage of calls.values()) {
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
    total.cacheReadTokens += usage.cacheReadTokens;
    total.cacheWriteTokens += usage.cacheWriteTokens;
    if (usage.reasoningTokens !== undefined)
      total.reasoningTokens =
        (total.reasoningTokens ?? 0) + usage.reasoningTokens;
  }
  total.totalTokens = total.inputTokens + total.outputTokens;
  return total;
}

/** Keep post-run cleanup attached when an earlier failure is the one rethrown. */
function attachCleanupCause(
  failure: unknown,
  cleanupFailure: unknown,
): unknown {
  if (
    cleanupFailure !== undefined &&
    failure instanceof Error &&
    failure.cause === undefined
  )
    failure.cause = cleanupFailure;
  return failure;
}

export async function runCompletion(
  request: CompletionRequest,
  deps: CompletionDependencies,
): Promise<CompletionResult> {
  const removal = deps.workspaceRemoval ?? defaultWorkspaceRemoval;
  request.signal?.throwIfAborted();
  const timeoutMs = request.timeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS;
  const cleanupMs = request.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  validateTimeout(timeoutMs);
  validateTimeout(cleanupMs);
  const deadline = abortAfter(
    timeoutMs,
    COMPLETION_TIMEOUT_ERROR,
    request.signal,
  );
  const { signal } = deadline;
  let workspace: string | undefined;
  let agent: BridgeAgent | undefined;
  let run: BridgeRun | undefined;
  let finished = false;
  let accepting = true;
  let reused = false;
  let dispatched = false;
  let attempt: AttemptMetrics | undefined;
  let dispatchedAt: number | undefined;
  let firstTextMs: number | null = null;
  const tracePhases = deps.noteTrace && new Set<TracePhase["phase"]>();
  let traceClosed = false;
  let sawSummary = false;
  let observingSummaries = true;
  let summaryObservation: Promise<boolean> | undefined;
  let cleanupDeferred = false;
  let disposal: Promise<void> | undefined;
  const calls: CapturedCall[] = [];
  const releases: (() => void)[] = [];
  const deltaWaiters: (() => void)[] = [];
  const toolWaiters: (() => void)[] = [];
  const startedIds = new Set<string>();
  const modelCalls = new Map<string, Omit<TokenUsage, "totalTokens">>();
  let preamble = "";
  let pendingDeltas = 0;
  let drainScheduled = false;
  let preambleOpen = true;
  let armQuiet: () => void = () => {};
  let completed: CompletionResult | undefined;
  let failure: unknown;
  let cleanupFailure: unknown;
  let cancelFailed = false;
  let raced: { status?: string; error?: unknown } | undefined;
  let captured!: () => void;
  const handoff = new Promise<undefined>((resolve) => {
    captured = () => resolve(undefined);
  });
  try {
    const previous = request.textReuse?.take();
    if (previous) {
      agent = previous.agent;
      workspace = previous.workspace;
      reused = true;
    } else {
      workspace = await acquire(
        mkdtemp(join(tmpdir(), "pi-cursor-sdk-")),
        (lateWorkspace) => removePrivateWorkspace(lateWorkspace, removal),
      );
    }
    signal.throwIfAborted();
    const customTools: Record<string, SDKCustomTool> = Object.fromEntries(
      request.tools.map((tool, index) => [
        `pi_tool_${index}`,
        {
          description: `${tool.name}: ${tool.description}`,
          inputSchema: JSON.parse(JSON.stringify(tool.parameters)),
          execute(
            args: CapturedCall["arguments"],
            context: { toolCallId?: string },
          ) {
            if (!accepting || signal.aborted)
              return Promise.reject(new Error("Cursor run is closed."));
            const toolCallId = context.toolCallId;
            calls.push({
              id: toolCallId ?? `pi-sdk-${randomUUID()}`,
              name: tool.name,
              arguments: args,
            });
            if (calls.length === 1) trace({ phase: "tool-captured" });
            // A marker for this call can arrive before execute(). Another
            // call's marker must not close the preamble.
            if (toolCallId !== undefined && startedIds.has(toolCallId))
              closePreamble();
            if (!drainScheduled) {
              drainScheduled = true;
              void captureBatch().catch(() => captured());
            }
            return new Promise<never>((_resolve, reject) => {
              releases.push(() =>
                reject(
                  new Error("Execution delegated to Pi; SDK run cancelled."),
                ),
              );
            });
          },
        },
      ]),
    );
    signal.throwIfAborted();
    if (!agent) {
      const creation = deps.createAgent({
        apiKey: request.apiKey,
        model: request.model,
        tools: request.tools.length ? ["mcp"] : [],
        mcpServers: {},
        agents: {},
        local: {
          cwd: workspace,
          settingSources: [],
          enableAgentRetries: false,
          customTools,
          store: new JsonlLocalAgentStore(join(workspace, "state")),
        },
      });
      agent = await acquire(creation, (lateAgent) => cleanup(lateAgent));
    }
    signal.throwIfAborted();
    if (deps.noteSend || deps.noteUsage || deps.noteTrace) {
      attempt = {
        attemptId: randomUUID(),
        sendMode: reused ? "delta" : "full-replay",
      };
    }
    if (attempt && deps.noteSend) {
      try {
        deps.noteSend(
          {
            promptBytes: Buffer.byteLength(request.prompt),
            promptBreakdown: request.promptBreakdown ?? null,
            sdkCustomToolsJsonBytes: Buffer.byteLength(
              JSON.stringify(customTools),
            ),
            toolCount: request.tools.length,
          },
          attempt,
        );
      } catch {
        // Diagnostics must not affect inference.
      }
    }
    dispatched = true;
    if (attempt && (deps.noteUsage || deps.noteTrace))
      dispatchedAt = performance.now();
    trace({ phase: "dispatch" });
    const sending = agent.send(request.prompt, {
      onDelta: (event) => {
        pendingDeltas += 1;
        const update = event.update;
        // Usage can arrive after the tool marker closes text delivery.
        if (
          accepting &&
          !signal.aborted &&
          update.type === "model-call-completed"
        ) {
          modelCalls.set(update.modelCallId, update.usage);
        }
        const include = preambleOpen;
        if (update.type === "tool-call-started") {
          startedIds.add(update.callId);
          // The first marker after capture closes the preamble. Its callId
          // can differ from toolCallId; a marker that arrived earlier is
          // matched in execute() instead.
          if (drainScheduled && preambleOpen) closePreamble();
        } else if (drainScheduled && preambleOpen) {
          armQuiet();
        }
        const delivery = (async () => {
          try {
            if (!accepting || signal.aborted || !include) return;
            if (
              dispatchedAt !== undefined &&
              firstTextMs === null &&
              update.type === "text-delta" &&
              update.text.length
            ) {
              firstTextMs = Math.round(performance.now() - dispatchedAt);
              trace({ phase: "first-text" });
            }
            deadline.refresh();
            await request.onDelta?.(event);
            if (update.type === "text-delta") preamble += update.text;
          } finally {
            pendingDeltas -= 1;
            if (pendingDeltas === 0) {
              for (const waiter of deltaWaiters.splice(0)) waiter();
            }
          }
        })();
        return delivery;
      },
    });
    const owner = agent;
    const active = await acquire(sending, (lateRun) => cleanup(owner, lateRun));
    run = active;
    trace({ phase: "run-acquired" });
    summaryObservation = observeSummaries(active);
    const result = await untilAborted(
      Promise.race([run.wait(), handoff]),
      signal,
    );
    if (result && typeof result === "object") raced = result;
    signal.throwIfAborted();
    if (calls.length) {
      await untilAborted(handoff, signal);
      signal.throwIfAborted();
    } else {
      finished = true;
      if (!result || result.status !== "finished")
        throw new Error(
          formatFailure(result?.error, "Cursor run did not finish."),
        );
      completed = { calls: [], text: result.result, usage: result.usage };
    }
  } catch (error) {
    failure = error;
  } finally {
    deadline.clear();
    accepting = false;
    try {
      request.releaseIdle?.();
    } catch {
      // The caller's idle release must not skip workspace cleanup.
    }
    if (
      completed &&
      request.textReuse &&
      summaryObservation &&
      !signal.aborted
    ) {
      // A lagging observer must neither retain unknown state nor extend the inference deadline.
      const observed = await bounded(summaryObservation, 100).catch(
        () => false,
      );
      sawSummary ||= !observed;
    }
    observingSummaries = false;
    try {
      if (
        request.textReuse &&
        agent &&
        workspace &&
        !signal.aborted &&
        !sawSummary &&
        startedIds.size === 0 &&
        completed?.text?.trim()
      ) {
        request.textReuse.hold(
          retainAgent(agent, workspace, cleanupMs, removal),
        );
        trace({ phase: "agent-retained" });
      } else if (!cleanupDeferred || agent) {
        await cleanup(agent, run, !cleanupDeferred);
      }
    } catch (error) {
      // A finished answer and a confirmed cancel outrank post-run cleanup.
      // A failed run keeps this error as its cause, including a retained workspace.
      cleanupFailure = error;
      trace({ phase: "cleanup-failed" });
    }
  }
  if (failure) {
    recordFailure();
    const cause = attachCleanupCause(failure, cleanupFailure);
    if (reused && dispatched && !request.signal?.aborted) {
      throw new Error(
        "Reused Cursor send did not complete; automatic replay was suppressed.",
        { cause },
      );
    }
    // If acquisition was interrupted with an agent but no run, send may
    // already have been accepted remotely. Late cleanup cannot gate a retry.
    const sendUnconfirmed = cleanupDeferred && agent && !run;
    // The parent signal also carries the provider's idle deadline.
    const idleExpired =
      signal.reason instanceof Error &&
      signal.reason.message === COMPLETION_TIMEOUT_ERROR;
    if (
      cancelFailed ||
      (!finished && run?.status === "running") ||
      (sendUnconfirmed && idleExpired)
    ) {
      // Pi can retry on the original error text even without a retry marker.
      throw new Error("SDK run termination could not be confirmed.", { cause });
    }
    throw cause;
  }
  if (completed) {
    recordUsage(
      "finished",
      completed.usage ? "sdk-run" : "unreported",
      completed.usage,
    );
    return completed;
  }
  if (!cancelFailed && run?.status === "cancelled") {
    const reported = sumModelCallUsage(modelCalls);
    const usage =
      reported ?? estimateCaptureUsage(request.prompt, preamble, calls);
    recordUsage(
      "tool-capture",
      reported ? "sdk-model-calls" : "estimate",
      usage,
    );
    return {
      calls: [...calls],
      ...(preamble ? { text: preamble } : {}),
      usage,
    };
  }
  recordFailure();
  if (cancelFailed) throw cleanupFailure ?? new Error("SDK cleanup failed");
  if (cleanupFailure) throw cleanupFailure;
  throw unconfirmedCancel(run, raced);

  function recordFailure() {
    const timedOut =
      signal.reason instanceof Error &&
      signal.reason.message === COMPLETION_TIMEOUT_ERROR;
    recordUsage(
      timedOut ? "timeout" : signal.aborted ? "aborted" : "error",
      "unreported",
    );
  }

  function trace(entry: TracePhase) {
    if (
      !attempt ||
      dispatchedAt === undefined ||
      traceClosed ||
      !tracePhases ||
      tracePhases.has(entry.phase)
    )
      return;
    tracePhases.add(entry.phase);
    if (entry.phase === "terminal") traceClosed = true;
    try {
      deps.noteTrace?.({
        ...attempt,
        ...entry,
        elapsedMs: Math.round(performance.now() - dispatchedAt),
      });
    } catch {
      // A diagnostic sink cannot affect the SDK lifecycle.
    }
  }

  function recordUsage(
    status: AttemptResultMetrics["status"],
    source: UsageMetrics["source"],
    usage?: TokenUsage,
  ) {
    trace({
      phase: "terminal",
      status,
      usageSource: usage ? source : "unreported",
      toolCalls: calls.length,
      modelCalls: modelCalls.size,
    });
    if (!attempt || !deps.noteUsage) return;
    const result = { ...attempt, status, firstTextMs };
    try {
      if (source === "unreported" || !usage) {
        deps.noteUsage({ source: "unreported" }, result);
      } else {
        const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } =
          usage;
        deps.noteUsage(
          {
            source,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
          },
          result,
        );
      }
    } catch {
      // Diagnostics must not affect inference.
    }
  }

  function unconfirmedCancel(
    active: BridgeRun | undefined,
    observed: { status?: string; error?: unknown } | undefined,
  ): Error {
    const message = `not confirmed cancelled (status: ${active?.status})`;
    if (!observed?.status || observed.status === "cancelled")
      return new Error(message);
    const reason = observed.error
      ? formatFailure(observed.error)
      : `run reported ${observed.status}`;
    return new Error(message, { cause: new Error(reason) });
  }

  async function observeSummaries(active: BridgeRun): Promise<boolean> {
    // onDelta does not receive summary updates. The run stream keeps the
    // idle limit alive during context summarization.
    try {
      for await (const message of active.stream()) {
        if (!observingSummaries || signal.aborted) return false;
        if (message.type !== "summary") continue;
        if (!sawSummary) trace({ phase: "summary-observed" });
        sawSummary = true;
        deadline.refresh();
        try {
          request.refreshIdle?.();
        } catch {
          // Caller idle refresh must not stop summary observation.
        }
      }
      return true;
    } catch {
      // Observation must not change the completion result.
      return false;
    }
  }

  async function textBeforeTools(): Promise<void> {
    // execute() can run before the SDK flushes the text that precedes the
    // tool call. That text stays ahead of tool-call-started in the delta
    // stream, so keep accepting until the first marker after capture starts.
    // A marker that already arrived for this toolCallId closes in execute(),
    // so that order does not wait out the quiet period. A different call's
    // earlier marker does not. One second without a later delta, or a delta
    // that never returns, closes the preamble anyway. The marker restarts
    // that second so a delta already in flight can finish.
    let quiet = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        quiet = true;
        preambleOpen = false;
        for (const waiter of toolWaiters.splice(0)) waiter();
        for (const waiter of deltaWaiters.splice(0)) waiter();
      }, PREAMBLE_QUIET_MS);
    };
    armQuiet = arm;
    arm();
    try {
      while (preambleOpen && !quiet) {
        await new Promise<void>((resolve) => {
          if (!preambleOpen || quiet) resolve();
          else toolWaiters.push(resolve);
        });
      }
      while (pendingDeltas > 0 && !quiet) {
        await new Promise<void>((resolve) => {
          deltaWaiters.push(resolve);
          if (pendingDeltas === 0 || quiet) resolve();
        });
      }
    } finally {
      clearTimeout(timer);
      armQuiet = () => {};
      preambleOpen = false;
    }
  }

  function closePreamble(): void {
    if (!preambleOpen) return;
    preambleOpen = false;
    // In-flight deltas keep a full quiet budget after the marker.
    armQuiet();
    for (const waiter of toolWaiters.splice(0)) waiter();
  }

  async function captureBatch(): Promise<void> {
    try {
      await textBeforeTools();
      // A later execute can be queued a few turns after the marker. Each new
      // call restarts the wait. Cleanup still cancels the run before those
      // promises reject, so the SDK does not see a tool failure first.
      let idleTurns = 0;
      for (
        let turn = 0;
        idleTurns < QUEUED_CAPTURE_TURNS &&
        turn < QUEUED_CAPTURE_LIMIT &&
        !signal.aborted;
        turn += 1
      ) {
        const seen = calls.length;
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        idleTurns = calls.length === seen ? idleTurns + 1 : 0;
      }
    } finally {
      captured();
    }
  }

  async function acquire<T>(
    operation: Promise<T>,
    onLate: (value: T) => Promise<void>,
  ): Promise<T> {
    try {
      return await untilAborted(operation, signal);
    } catch (error) {
      if (signal.aborted) {
        cleanupDeferred = true;
        trace({ phase: "cleanup-deferred" });
        void operation
          .then(onLate, () => cleanup(agent))
          .catch(() => {
            // Late cleanup failure retains the private workspace; no tool calls escape.
          });
      }
      throw error;
    }
  }

  async function cleanup(
    owner?: BridgeAgent,
    activeRun?: BridgeRun,
    removeWorkspace = true,
  ): Promise<void> {
    const errors: unknown[] = [];
    if (activeRun && !finished) {
      trace({ phase: "cancel-requested" });
      try {
        const cancellation = activeRun.cancel();
        for (const release of releases) release();
        await bounded(cancellation, cleanupMs);
      } catch (error) {
        trace({ phase: "cancel-result", outcome: "failed" });
        cancelFailed = true;
        errors.push(error);
      }
      if (tracePhases && !traceClosed && !cancelFailed) {
        let confirmed = false;
        try {
          confirmed = activeRun.status === "cancelled";
        } catch {
          // An unavailable status is not confirmation, nor a cleanup failure.
        }
        trace({
          phase: "cancel-result",
          outcome: confirmed ? "confirmed" : "unconfirmed",
        });
      }
    }
    for (const release of releases) release();
    if (owner) {
      try {
        disposal ??= bounded(
          Promise.resolve().then(() => owner[Symbol.asyncDispose]()),
          cleanupMs,
        );
        await disposal;
        trace({ phase: "agent-disposed" });
      } catch (error) {
        errors.push(error);
      }
    }
    // A failed cancel may still be using the workspace. Disposal timing out
    // after a finished or cancelled run still removes it.
    if (!cancelFailed && removeWorkspace && workspace) {
      try {
        await removePrivateWorkspace(workspace, removal);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      // Pi classifies retries from the public message. Keep paths and SDK
      // error details in structured diagnostics, not in that message.
      throw new AggregateError(
        errors,
        cancelFailed
          ? "SDK cleanup failed (workspace retained)."
          : "SDK cleanup failed.",
        cancelFailed ? { cause: { retainedWorkspace: workspace } } : undefined,
      );
    }
  }
}

function retainAgent(
  agent: BridgeAgent,
  workspace: string,
  timeoutMs: number,
  removal: WorkspaceRemovalHooks,
): AgentOwner {
  return {
    agent,
    workspace,
    async dispose() {
      try {
        await bounded(
          Promise.resolve().then(() => agent[Symbol.asyncDispose]()),
          timeoutMs,
        );
      } finally {
        await removePrivateWorkspace(workspace, removal);
      }
    },
  };
}

const workspaceRemoval = {
  recursive: true,
  force: true,
  // The SDK store can write state/*.ndjson again while rmdir is in progress.
  maxRetries: 5,
  retryDelay: 20,
} as const;

// A queued store write can recreate the directory after rm has returned.
const WORKSPACE_SWEEP_MS = [30, 200, 1_000] as const;

// Captured at load so replacing global timers cannot leave a retry pending.
const realSetTimeout = setTimeout;
const realSetImmediate = setImmediate;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    realSetTimeout(resolve, ms);
  });
}

const defaultWorkspaceRemoval: WorkspaceRemovalHooks = {
  schedule(callback, ms) {
    return realSetTimeout(callback, ms);
  },
  remove(path) {
    return rm(path, { ...workspaceRemoval });
  },
};

async function removePrivateWorkspace(
  workspace: string,
  removal: WorkspaceRemovalHooks = defaultWorkspaceRemoval,
): Promise<void> {
  // Never derive deletion targets in the shared Cursor project store.
  try {
    await deleteWorkspace(workspace, removal);
  } finally {
    sweepWorkspaceLater(workspace, removal);
  }
}

function sweepWorkspaceLater(
  path: string,
  removal: WorkspaceRemovalHooks,
): void {
  for (const wait of WORKSPACE_SWEEP_MS) {
    const timer = removal.schedule(() => {
      void removal.remove(path).catch(() => {
        // A later sweep retries. The caller already finished.
      });
    }, wait);
    timer.unref?.();
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "";
    if (code === "ENOENT") return false;
    throw error;
  }
}

async function deleteWorkspace(
  path: string,
  removal: WorkspaceRemovalHooks,
): Promise<void> {
  const started = Date.now();
  let attempt = 0;
  for (;;) {
    try {
      await removal.remove(path);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      const retryable =
        code === "ENOTEMPTY" || code === "EBUSY" || code === "EPERM";
      if (!retryable || attempt >= 20 || Date.now() - started >= 1_000) {
        throw error;
      }
      attempt += 1;
      await delay(Math.min(50 * attempt, 200));
      continue;
    }
    // The JSONL store can rewrite state/*.ndjson as soon as rm returns.
    await new Promise<void>((resolve) => {
      realSetImmediate(resolve);
    });
    if (!(await pathExists(path))) return;
    if (attempt >= 20 || Date.now() - started >= 1_000) {
      // The caller schedules the later sweep once. Scheduling it here as well
      // would remove the same path twice.
      return;
    }
    attempt += 1;
    await delay(Math.min(50 * attempt, 200));
  }
}

async function bounded<T>(operation: Promise<T>, ms: number): Promise<T> {
  const deadline = abortAfter(ms, "SDK cleanup timed out.");
  try {
    return await untilAborted(operation, deadline.signal);
  } finally {
    deadline.clear();
  }
}
