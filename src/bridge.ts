import {
  describeRecoveryFailure,
  recoveryCategory,
  RecoveryFailure,
  type RecoveryDiagnostic,
} from "./recovery-failure.js";
import { DEFAULT_CONFIG } from "./config.js";
import type { RunCapacity } from "./run-capacity.js";
import { createToolCapture } from "./tool-capture.js";
import {
  bounded,
  retainAgent,
  defaultWorkspaceRemoval,
  removePrivateWorkspace,
  type WorkspaceRemovalHooks,
} from "./agent-owner.js";
export type { WorkspaceRemovalHooks } from "./agent-owner.js";
import type { ParkClient } from "./park-loop.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlLocalAgentStore } from "@cursor/sdk";
import {
  abortAfter,
  COMPLETION_TIMEOUT_ERROR,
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
  TokenUsage,
} from "@cursor/sdk";
import type { Tool } from "@earendil-works/pi-ai";

import {
  createAttemptObserver,
  type AttemptHooks,
  type RecoveryReason,
  type PromptBreakdown,
} from "./attempt-observer.js";
export type { PromptBreakdown, SendMetrics } from "./attempt-observer.js";

type DeltaHandler = NonNullable<Parameters<SDKAgent["send"]>[1]>["onDelta"];

export interface CompletionRequest {
  park?: ParkClient;
  recovery?: RecoveryReason;
  apiKey: string;
  maxOutputTokens?: number;
  model: ModelSelection;
  prompt: string;
  promptStartedAt?: number;
  promptMs?: number;
  promptBreakdown?: PromptBreakdown | null;
  tools: Tool[];
  signal?: AbortSignal;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  captureLimits?: RunCapacity & { preambleQuietMs: number };
  onDelta?: (
    event: Parameters<NonNullable<DeltaHandler>>[0],
    sdkSignal?: AbortSignal,
  ) => void | Promise<void>;
  /** Observed on a failed or retired Run, once per owning Pi reply. */
  onRunUsage?: (usage: TokenUsage) => void;
  textReuse?: { take(): AgentOwner | undefined; hold(owner: AgentOwner): void };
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
export interface CompletionDependencies extends AttemptHooks {
  createAgent(options: AgentOptions): Promise<BridgeAgent>;
  workspaceRemoval?: WorkspaceRemovalHooks;
}
export interface CapturedCall {
  id: string;
  name: string;
  arguments: Record<string, import("@cursor/sdk").SDKJsonValue>;
}
export interface CompletionResult {
  calls: CapturedCall[];
  stopReason?: "length";
  text?: string;
  usage?: TokenUsage;
}
/** Same chars/4 split Pi uses when a message has no reported usage. */
const ESTIMATED_CHARS_PER_TOKEN = 4;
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
  const cleanupMs = request.cleanupTimeoutMs ?? DEFAULT_CONFIG.cleanupTimeoutMs;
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

  let reused = false;
  let dispatched = false;
  const observer = createAttemptObserver(
    deps,
    request.promptStartedAt,
    request.promptMs,
    request.recovery,
  );
  const { trace } = observer;
  let sawSummary = false;
  let observingSummaries = true;
  let summaryObservation: Promise<boolean> | undefined;
  let cleanupDeferred = false;
  let disposal: Promise<void> | undefined;
  const capture = createToolCapture(
    request,
    signal,
    observer,
    deadline.refresh,
  );
  const { calls, modelCalls } = capture;
  let completed: CompletionResult | undefined;
  let failure: unknown;
  let diagnostic: RecoveryDiagnostic | undefined;
  let ambiguous = false;
  let parkOutcome: Parameters<ParkClient["failPending"]>[0] | undefined;
  let cleanupFailure: unknown;
  let cancelFailed = false;
  let raced: { status?: string; error?: unknown } | undefined;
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
    observer.mark("schema-start");
    const customTools = capture.tools();
    observer.mark("schema-end");
    signal.throwIfAborted();
    if (!agent) {
      observer.mark("create");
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
      observer.mark("created");
    }
    signal.throwIfAborted();
    observer.dispatch(reused, () => ({
      promptBytes: Buffer.byteLength(request.prompt),
      promptBreakdown: request.promptBreakdown ?? null,
      sdkCustomToolsJsonBytes: Buffer.byteLength(JSON.stringify(customTools)),
      toolCount: request.tools.length,
    }));
    dispatched = true;
    const sending = agent.send(request.prompt, {
      ...(request.maxOutputTokens !== undefined && {
        limits: { maxOutputTokens: request.maxOutputTokens },
      }),
      onDelta: capture.onDelta,
    });
    const owner = agent;
    const active = await acquire(sending, (lateRun) => cleanup(owner, lateRun));
    run = active;
    trace({ phase: "run-acquired" });
    summaryObservation = observeSummaries(active);
    const terminal = run.wait();
    let result = await untilAborted(
      Promise.race([terminal, capture.handoff]),
      signal,
    );
    while (request.park && calls.length) {
      if (
        result ||
        active.status !== "running" ||
        sawSummary ||
        !capture.canPark
      ) {
        ambiguous = true;
        const issue = capture.batchError;
        if (issue) throw issue;
        throw new Error("Cannot park an ambiguous Cursor run.");
      }
      signal.throwIfAborted();
      observer.mark("park");
      const continuation = capture.pause();
      parkOutcome = undefined;
      const next = await untilAborted(
        Promise.race([continuation, terminal]),
        signal,
      );
      signal.throwIfAborted();
      // A continuation returns an array. A RunResult is terminal, even
      // when its status is finished: the original callbacks cannot resume.
      if (!Array.isArray(next)) {
        parkOutcome =
          next.status === "error"
            ? `ended/${recoveryCategory(next.error)}`
            : next.status === "cancelled"
              ? "cancelled"
              : "ended";
        throw new Error("Cursor ended while awaiting a Pi tool result.");
      }
      parkOutcome = "run-changed";
      if (active.status !== "running" || sawSummary)
        throw new Error("Cursor changed while awaiting a Pi tool result.");
      deadline.refresh();
      observer.mark("resume");
      capture.resume(next);
      result = await untilAborted(
        Promise.race([terminal, capture.handoff]),
        signal,
      );
    }
    if (result && typeof result === "object") raced = result;
    signal.throwIfAborted();
    if (
      request.maxOutputTokens !== undefined &&
      result?.status === "error" &&
      result.error?.code === "run_limit_reached"
    ) {
      finished = true;
      completed = {
        calls: [],
        stopReason: "length",
        text: result.result,
        usage: result.usage,
      };
    } else if (calls.length) {
      await untilAborted(capture.handoff, signal);
      signal.throwIfAborted();
    } else {
      finished = true;
      if (!result || result.status !== "finished") {
        // The replacement classifier needs the SDK code, not a formatted
        // message. Keep the SDK value private even for malformed diagnostics.
        if (request.recovery && !request.signal?.aborted)
          throw result?.error ?? new Error("Cursor run did not finish.");
        throw new Error(
          formatFailure(result?.error, "Cursor run did not finish."),
        );
      }
      completed = { calls: [], text: result.result, usage: result.usage };
    }
    // A terminal response without callbacks (or the cancel-and-replay path)
    // must not bypass an outstanding or contradictory SDK declaration.
    const issue = capture.batchError;
    if (issue && completed?.stopReason !== "length") {
      ambiguous = true;
      completed = undefined;
      throw issue;
    }
  } catch (error) {
    failure = error ?? new Error("Cursor request failed.");
    const idle =
      signal.aborted &&
      signal.reason instanceof Error &&
      signal.reason.message === COMPLETION_TIMEOUT_ERROR;
    // Mark an interrupted handoff before asynchronous cleanup. Pi may return
    // the result during disposal or well after this Run has been released.
    if (request.park && calls.length)
      request.park.failPending(
        idle
          ? "idle"
          : (parkOutcome ?? `wait-rejected/${recoveryCategory(error)}`),
        sumModelCallUsage(modelCalls),
      );
    if (request.recovery && dispatched && !request.signal?.aborted) {
      diagnostic = describeRecoveryFailure(error, {
        acquired: !!run,
        output: capture.sawOutput,
        tool: capture.sawTool || calls.length > 0,
        idle,
        hookFailed: capture.hookFailed,
        ambiguous,
        missingCallbacks: capture.missingCallbacks,
      });
    }
  } finally {
    deadline.clear();
    capture.close();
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
        completed?.stopReason !== "length" &&
        !sawSummary &&
        !capture.sawTool &&
        completed?.text?.trim()
      ) {
        request.textReuse.hold(
          retainAgent(agent, workspace, cleanupMs, removal),
        );
        trace({ phase: "agent-retained" });
      } else if (!cleanupDeferred || agent) {
        observer.mark("cleanup");
        await cleanup(agent, run, !cleanupDeferred);
      }
    } catch (error) {
      // A finished answer and a confirmed cancel outrank post-run cleanup.
      // A failed run keeps this error as its cause, including a retained workspace.
      cleanupFailure = error;
      trace({ phase: "cleanup-failed" });
    } finally {
      observer.mark("cleaned");
    }
  }
  if (failure !== undefined) {
    // Observed usage is not proof of cancellation. A failed Pi reply can
    // receive it even when there is no replacement, but cannot authorize one.
    const retired =
      request.park &&
      request.signal?.aborted &&
      failure === request.signal.reason &&
      !cleanupFailure &&
      run?.status === "cancelled";
    const observed = request.park ? sumModelCallUsage(modelCalls) : undefined;
    if (observed) request.park!.recordUsage(observed);
    recordFailure(observed);
    if (request.recovery && diagnostic) {
      // The replacement send may already have reached Cursor. Do not let Pi
      // classify the underlying transport message as an invitation to repeat it.
      const cause =
        cleanupFailure === undefined
          ? failure
          : new AggregateError([failure, cleanupFailure]);
      throw new RecoveryFailure(request.recovery, diagnostic, cause);
    }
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
    // A timeout or SDK failure can race the compaction hook during cleanup.
    // Only acknowledge the cancellation that actually interrupted this wait.
    if (retired) request.park!.confirmCancellation();
    throw cause;
  }
  if (completed) {
    observer.recordUsage(
      completed.stopReason ?? "finished",
      completed.usage ? "sdk-run" : "unreported",
      capture.callCount,
      modelCalls.size,
      completed.usage,
      modelCalls,
    );
    return completed;
  }
  if (!cancelFailed && run?.status === "cancelled") {
    if (capture.conflictingCall) {
      recordFailure();
      throw new Error(
        "Cursor reused a tool call ID with conflicting calls; no tools were handed off.",
      );
    }
    const reported = sumModelCallUsage(modelCalls);
    const usage =
      reported ?? estimateCaptureUsage(request.prompt, capture.preamble, calls);
    observer.recordUsage(
      "tool-capture",
      reported ? "sdk-model-calls" : "estimate",
      capture.callCount,
      modelCalls.size,
      usage,
      modelCalls,
    );
    return {
      calls: [...calls],
      ...(capture.preamble ? { text: capture.preamble } : {}),
      usage,
    };
  }
  recordFailure();
  if (cancelFailed) throw cleanupFailure ?? new Error("SDK cleanup failed");
  if (cleanupFailure) throw cleanupFailure;
  throw unconfirmedCancel(run, raced);

  function recordFailure(observed?: TokenUsage) {
    const timedOut =
      signal.reason instanceof Error &&
      signal.reason.message === COMPLETION_TIMEOUT_ERROR;
    observer.recordUsage(
      timedOut
        ? "timeout"
        : signal.aborted && !request.park?.limitExceeded
          ? "aborted"
          : "error",
      observed ? "sdk-model-calls" : "unreported",
      capture.callCount,
      modelCalls.size,
      observed,
      modelCalls,
      diagnostic,
    );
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
        request.park?.invalidate(undefined, "summary");
        deadline.refresh();
      }
      return true;
    } catch {
      // A broken observer cannot verify context continuity for a parked Run.
      request.park?.invalidate(undefined, "observer");
      return false;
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
        capture.release();
        await bounded(cancellation, cleanupMs);
      } catch (error) {
        trace({ phase: "cancel-result", outcome: "failed" });
        cancelFailed = true;
        errors.push(error);
      }
      observer.mark("cancel-end");
      if (observer.tracing && !cancelFailed) {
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
    capture.release();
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
