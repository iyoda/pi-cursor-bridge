import {
  formatFailure,
  recoveryCategory,
  RecoveryFailure,
} from "./failures.js";
import { sumModelCallUsage, verifiedLastCall } from "./usage.js";
import { DEFAULT_CONFIG } from "./config.js";
import { createToolCapture } from "./tool-capture.js";
import {
  disposeAgent,
  retainAgent,
  defaultWorkspaceRemoval,
  removePrivateWorkspace,
  type WorkspaceRemovalHooks,
} from "./agent-owner.js";
export type { WorkspaceRemovalHooks } from "./agent-owner.js";
import type {
  BridgeAgent,
  BridgeRun,
  CapturedCall,
  CompletionRequest,
  CompletionResult,
  RunLoss,
  RecoveryDiagnostic,
} from "./run-contract.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlLocalAgentStore } from "@cursor/sdk";
import {
  abortAfter,
  bounded,
  COMPLETION_TIMEOUT_ERROR,
  DEFAULT_COMPLETION_TIMEOUT_MS,
  untilAborted,
  validateTimeout,
} from "./async.js";
import type { AgentOptions, RunResult, TokenUsage } from "@cursor/sdk";

import {
  createAttemptObserver,
  type AttemptHooks,
} from "./attempt-observer.js";
export type { SendMetrics } from "./attempt-observer.js";

export interface CompletionDependencies extends AttemptHooks {
  createAgent(options: AgentOptions): Promise<BridgeAgent>;
  workspaceRemoval?: WorkspaceRemovalHooks;
}

class ParkedRunEnded extends Error {
  constructor(readonly reason: RunLoss) {
    super("Cursor ended while awaiting a Pi tool result.");
  }
}

const ESTIMATED_CHARS_PER_TOKEN = 4;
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

export async function runCompletion(
  request: CompletionRequest,
  deps: CompletionDependencies,
): Promise<CompletionResult> {
  const { park, recovery, textReuse, maxOutputTokens } = request;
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
  const timedOut = () =>
    signal.reason instanceof Error &&
    signal.reason.message === COMPLETION_TIMEOUT_ERROR;
  const observer = createAttemptObserver(deps, request);
  const { trace } = observer;
  const capture = createToolCapture(
    request,
    signal,
    observer,
    deadline.refresh,
  );
  const { calls, modelCalls } = capture;

  let workspace: string | undefined;
  let agent: BridgeAgent | undefined;
  let run: BridgeRun | undefined;
  let reused = false;
  let dispatched = false;
  let resumed = false;
  let finished = false;
  let raced: RunResult | undefined;

  let summary: "running" | "completed" | "error" | undefined;
  let observingSummaries = true;
  let summaryObservation = Promise.resolve(false);

  let cleanupDeferred = false;
  let cancelFailed = false;
  let disposal: Promise<void> | undefined;

  let completed: CompletionResult | undefined;
  let failure: unknown;
  let cleanupFailure: unknown;
  let diagnostic: RecoveryDiagnostic | undefined;
  let withheldBatch: { batch?: string } | undefined;

  try {
    const customTools = await acquireAgent();
    observer.dispatch(reused, () => ({
      promptBytes: Buffer.byteLength(request.prompt),
      promptBreakdown: request.promptBreakdown ?? null,
      sdkCustomToolsJsonBytes: Buffer.byteLength(JSON.stringify(customTools)),
      toolCount: request.tools.length,
    }));
    dispatched = true;
    const owner = agent!;
    run = await acquire(
      owner.send(request.prompt, {
        ...(maxOutputTokens !== undefined && { limits: { maxOutputTokens } }),
        onDelta: capture.onDelta,
      }),
      (lateRun) => cleanup(owner, lateRun),
    );
    trace({ phase: "run-acquired" });
    summaryObservation = observeSummaries(run);
    completed = await drive(run);
  } catch (error) {
    failure = error ?? new Error("Cursor request failed.");
    park?.failPending(
      timedOut()
        ? "idle"
        : error instanceof ParkedRunEnded
          ? error.reason
          : `wait-rejected/${recoveryCategory(error)}`,
      sumModelCallUsage(modelCalls),
    );
    diagnostic = diagnose(error);
  } finally {
    deadline.clear();
    capture.close();
    const summariesDrained =
      !completed || !textReuse || signal.aborted || (await drainSummaries());
    observingSummaries = false;
    try {
      if (
        textReuse &&
        agent &&
        workspace &&
        !signal.aborted &&
        completed?.stopReason !== "length" &&
        !summary &&
        summariesDrained &&
        !capture.progress.tool &&
        completed?.text?.trim()
      ) {
        textReuse.hold(retainAgent(agent, workspace, cleanupMs, removal));
        trace({ phase: "agent-retained" });
      } else if (!cleanupDeferred || agent) {
        observer.start("cleanup");
        await cleanup(agent, run, !cleanupDeferred);
      }
    } catch (error) {
      cleanupFailure = error;
      trace({ phase: "cleanup-failed" });
    } finally {
      observer.stop("cleanup");
    }
  }
  if (failure !== undefined) throw reportFailure();
  if (completed) {
    const { usage, stopReason } = completed;
    record(stopReason ?? "finished", "sdk-run", usage);
    if (usage && !stopReason && !capture.repeatedModelCall) {
      const last = verifiedLastCall(modelCalls, usage);
      if (last) completed.lastCall = last;
    }
    return completed;
  }
  if (cancelFailed || run?.status !== "cancelled") {
    recordFailure();
    throw cleanupFailure ?? unconfirmedCancel();
  }
  if (capture.conflictingCall) {
    recordFailure();
    throw new Error(
      "Cursor reused a tool call ID with conflicting calls; no tools were handed off.",
    );
  }
  const text = capture.preamble;
  const reported = sumModelCallUsage(modelCalls);
  const usage = reported ?? estimateCaptureUsage(request.prompt, text, calls);
  record("tool-capture", reported ? "sdk-model-calls" : "estimate", usage);
  return { calls: [...calls], ...(text && { text }), usage };

  async function acquireAgent() {
    const previous = textReuse?.take();
    if (previous) {
      ({ agent, workspace } = previous);
      reused = true;
    } else
      workspace = await acquire(
        mkdtemp(join(tmpdir(), "pi-cursor-sdk-")),
        (lateWorkspace) => removePrivateWorkspace(lateWorkspace, removal),
      );
    signal.throwIfAborted();
    observer.start("schema");
    const customTools = capture.tools();
    observer.stop("schema");
    if (!agent) {
      observer.start("agentCreate");
      agent = await acquire(
        deps.createAgent({
          apiKey: request.apiKey,
          model: request.model,
          tools: request.tools.length ? ["mcp_tool_call"] : [],
          mcpServers: {},
          agents: {},
          local: {
            cwd: workspace,
            settingSources: [],
            enableAgentRetries: false,
            customTools,
            store: new JsonlLocalAgentStore(join(workspace!, "state")),
          },
        }),
        (lateAgent) => cleanup(lateAgent),
      );
      observer.stop("agentCreate");
    }
    signal.throwIfAborted();
    return customTools;
  }

  async function drive(
    active: BridgeRun,
  ): Promise<CompletionResult | undefined> {
    const terminal = active.wait();
    const advance = () =>
      untilAborted(Promise.race([terminal, capture.handoff]), signal);
    let result = await advance();
    while (park && (calls.length || !result)) {
      if (
        result ||
        active.status !== "running" ||
        summary ||
        !capture.canPark
      ) {
        checkBatch(result);
        withheldBatch = {};
        throw new Error("Cannot park an ambiguous Cursor run.");
      }
      signal.throwIfAborted();
      observer.start("park");
      const continuation = capture.pause();
      const next = await untilAborted(
        Promise.race([continuation, terminal]),
        signal,
      );
      signal.throwIfAborted();
      if (!Array.isArray(next)) {
        throw new ParkedRunEnded(
          next.status === "error"
            ? `ended/${recoveryCategory(next.error)}`
            : next.status === "cancelled"
              ? "cancelled"
              : "ended",
        );
      }
      if (active.status !== "running" || summary)
        throw new Error("Cursor changed while awaiting a Pi tool result.");
      deadline.refresh();
      observer.stop("park");
      resumed = true;
      capture.resume(next);
      result = await advance();
    }
    raced = result;
    signal.throwIfAborted();
    if (
      maxOutputTokens !== undefined &&
      result?.status === "error" &&
      result.error?.code === "run_limit_reached"
    ) {
      finished = true;
      return {
        calls: [],
        stopReason: "length",
        text: result.result,
        usage: result.usage,
      };
    }
    if (calls.length) {
      await untilAborted(capture.handoff, signal);
      signal.throwIfAborted();
      checkBatch(result);
      return;
    }
    finished = true;
    if (result?.status !== "finished") {
      if ((recovery || resumed) && !request.signal?.aborted)
        throw result?.error ?? new Error("Cursor run did not finish.");
      throw new Error(
        formatFailure(result?.error, "Cursor run did not finish."),
      );
    }
    if (resumed) {
      // wait() and stream() finish independently.
      const drained = await drainSummaries();
      if (
        !drained ||
        (summary &&
          (summary !== "completed" ||
            !result.result?.trim() ||
            active.status !== "finished"))
      )
        park!.invalidate(undefined, drained ? "summary" : "observer");
      signal.throwIfAborted();
    }
    checkBatch(result);
    return { calls: [], text: result.result, usage: result.usage };
  }

  function checkBatch(result: RunResult | undefined) {
    const issue = capture.checkBatch(result ? "terminal" : "capture");
    if (!issue) return;
    withheldBatch = { batch: issue.batch };
    throw issue.error;
  }

  function diagnose(error: unknown): RecoveryDiagnostic | undefined {
    const ending = park?.ending;
    const invalidation = ending?.by === "bridge" ? ending.reason : undefined;
    const guarded = (recovery || resumed) && !request.signal?.aborted;
    if (!dispatched || !(guarded || (resumed && invalidation))) return;
    const { output, tool, hookFailed, missingCallbacks } = capture.progress;
    let stage: RecoveryDiagnostic["stage"] = run
      ? "awaiting-output"
      : "dispatch";
    if (tool) stage = "tool-handoff";
    else if (output) stage = "streaming";
    let category = recoveryCategory(error);
    if (invalidation) category = invalidation;
    else if (timedOut()) category = "idle";
    else if (hookFailed) category = "stream-hook";
    else if (withheldBatch)
      category = missingCallbacks ? "incomplete-batch" : "ambiguous-handoff";
    return { stage, category, ...withheldBatch };
  }

  function reportFailure(): unknown {
    const retired =
      park &&
      request.signal?.aborted &&
      failure === request.signal.reason &&
      !cleanupFailure &&
      run?.status === "cancelled";
    const reported =
      resumed && raced?.status === "finished" ? raced.usage : undefined;
    const observed =
      reported ?? (park ? sumModelCallUsage(modelCalls) : undefined);
    if (observed) park!.recordUsage(observed);
    recordFailure(observed, reported ? "sdk-run" : "sdk-model-calls");
    const running = cancelFailed || (!finished && run?.status === "running");
    const sending = cleanupDeferred && agent && !run;
    if (running || sending) park?.recordUnstopped();
    if (diagnostic)
      return new RecoveryFailure(
        recovery ?? "continuation",
        diagnostic,
        cleanupFailure === undefined
          ? failure
          : new AggregateError([failure, cleanupFailure]),
      );
    if (
      cleanupFailure !== undefined &&
      failure instanceof Error &&
      failure.cause === undefined
    )
      failure.cause = cleanupFailure;
    if (reused && dispatched && !request.signal?.aborted)
      return new Error(
        "Reused Cursor send did not complete; automatic replay was suppressed.",
        { cause: failure },
      );
    if (running || (sending && timedOut()))
      // Pi can retry on the original error text even without a retry marker.
      return new Error("SDK run termination could not be confirmed.", {
        cause: failure,
      });
    if (retired) park.confirmCancellation();
    return failure;
  }

  function record(
    status: Parameters<typeof observer.recordUsage>[0]["status"],
    source: Parameters<typeof observer.recordUsage>[0]["source"],
    usage?: TokenUsage,
  ) {
    observer.recordUsage({
      status,
      source,
      usage,
      failure: diagnostic,
      toolCalls: capture.callCount,
      modelCalls,
    });
  }
  function recordFailure(
    observed?: TokenUsage,
    source: "sdk-run" | "sdk-model-calls" = "sdk-model-calls",
  ) {
    record(
      timedOut()
        ? "timeout"
        : signal.aborted && park?.ending?.by !== "limit" && !diagnostic
          ? "aborted"
          : "error",
      source,
      observed,
    );
  }

  function unconfirmedCancel() {
    const message = `not confirmed cancelled (status: ${run?.status})`;
    if (!raced || raced.status === "cancelled") return new Error(message);
    const reason = raced.error
      ? formatFailure(raced.error)
      : `run reported ${raced.status}`;
    return new Error(message, { cause: new Error(reason) });
  }

  function drainSummaries() {
    return bounded(summaryObservation, 100).catch(() => false);
  }
  async function observeSummaries(active: BridgeRun): Promise<boolean> {
    // onDelta does not receive summary updates.
    try {
      for await (const message of active.stream()) {
        if (!observingSummaries || signal.aborted) return false;
        if (message.type !== "summary") continue;
        if (!summary) trace({ phase: "summary-observed" });
        summary = message.status ?? "error";
        if (
          !resumed ||
          message.fallback ||
          (summary !== "running" && summary !== "completed")
        )
          park?.invalidate(undefined, "summary");
        else capture.restrictToText();
        deadline.refresh();
      }
      if (summary === "running") park?.invalidate(undefined, "summary");
      return true;
    } catch {
      if (observingSummaries && !signal.aborted)
        park?.invalidate(undefined, "observer");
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
        void operation.then(onLate, () => cleanup(agent)).catch(() => {});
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
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
        return true;
      } catch (error) {
        errors.push(error);
        return false;
      }
    };
    if (activeRun && !finished) {
      observer.start("cancel");
      trace({ phase: "cancel-requested" });
      cancelFailed = !(await attempt(() => {
        const cancellation = activeRun.cancel();
        capture.release();
        return bounded(cancellation, cleanupMs);
      }));
      observer.stop("cancel");
      let outcome: "confirmed" | "unconfirmed" | "failed" = "unconfirmed";
      if (cancelFailed) outcome = "failed";
      else
        try {
          if (activeRun.status === "cancelled") outcome = "confirmed";
        } catch {}
      trace({ phase: "cancel-result", outcome });
    }
    capture.release();
    if (owner) {
      const dispose = () => (disposal ??= disposeAgent(owner, cleanupMs));
      if (await attempt(dispose)) trace({ phase: "agent-disposed" });
    }
    const path = workspace;
    if (!cancelFailed && removeWorkspace && path)
      await attempt(() => removePrivateWorkspace(path, removal));
    if (errors.length)
      throw new AggregateError(
        errors,
        cancelFailed
          ? "SDK cleanup failed (workspace retained)."
          : "SDK cleanup failed.",
        cancelFailed ? { cause: { retainedWorkspace: workspace } } : undefined,
      );
  }
}
