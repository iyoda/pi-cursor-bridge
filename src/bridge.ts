import {
  formatFailure,
  recoveryCategory,
  RecoveryFailure,
} from "./failures.js";
import { sumModelCallUsage, verifiedLastCall } from "./usage.js";
import { DEFAULT_CONFIG } from "./config.js";
import { createToolCapture } from "./tool-capture.js";
import {
  createRunOwner,
  defaultWorkspaceRemoval,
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
import { join } from "node:path";
import { JsonlLocalAgentStore } from "@cursor/sdk";
import {
  abortAfter,
  COMPLETION_TIMEOUT_ERROR,
  DEFAULT_COMPLETION_TIMEOUT_MS,
  untilAborted,
  validateTimeout,
} from "./async.js";
import type {
  AgentOptions,
  RunResult,
  SDKCustomTool,
  TokenUsage,
} from "@cursor/sdk";

import {
  createAttemptObserver,
  type AttemptHooks,
} from "./attempt-observer.js";
import { createSummaryWatch } from "./summary-watch.js";
export type { SendMetrics } from "./attempt-observer.js";

export interface CompletionDependencies extends AttemptHooks {
  createAgent(options: AgentOptions): Promise<BridgeAgent>;
  workspaceRemoval?: WorkspaceRemovalHooks;
}

type Attempt = ReturnType<typeof openAttempt>;
type Withheld = Pick<RecoveryDiagnostic, "batch">;
type Findings = { terminal?: RunResult; withheld?: Withheld };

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

const timedOut = ({ reason }: AbortSignal) =>
  reason instanceof Error && reason.message === COMPLETION_TIMEOUT_ERROR;

function openAttempt(request: CompletionRequest, deps: CompletionDependencies) {
  const timeoutMs = request.timeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS;
  const cleanupMs = request.cleanupTimeoutMs ?? DEFAULT_CONFIG.cleanupTimeoutMs;
  validateTimeout(timeoutMs);
  validateTimeout(cleanupMs);
  const deadline = abortAfter(
    timeoutMs,
    COMPLETION_TIMEOUT_ERROR,
    request.signal,
  );
  const { signal, refresh } = deadline;
  const observer = createAttemptObserver(deps, request);
  const capture = createToolCapture(request, signal, observer, refresh);
  const summaries = createSummaryWatch(
    request.park,
    deadline,
    observer,
    capture,
  );
  const owner = createRunOwner({
    signal,
    observer,
    cleanupMs,
    removal: deps.workspaceRemoval ?? defaultWorkspaceRemoval,
    rejectCallbacks: capture.release,
  });
  return { request, deadline, signal, observer, capture, summaries, owner };
}

export async function runCompletion(
  request: CompletionRequest,
  deps: CompletionDependencies,
): Promise<CompletionResult> {
  request.signal?.throwIfAborted();
  const attempt = openAttempt(request, deps);
  const { deadline, signal, observer, capture, summaries, owner } = attempt;
  const { trace } = observer;
  const { textReuse, maxOutputTokens } = request;

  const findings: Findings = {};
  let completed: CompletionResult | undefined;
  let failure: unknown;
  let diagnostic: RecoveryDiagnostic | undefined;
  let cleanupFailure: unknown;
  try {
    const customTools = await owner.open({
      previous: textReuse?.take(),
      prepare: capture.tools,
      create: (workspace, tools) =>
        deps.createAgent(agentOptions(request, workspace, tools)),
    });
    observer.dispatch(owner.reused, () => ({
      promptBytes: Buffer.byteLength(request.prompt),
      promptBreakdown: request.promptBreakdown ?? null,
      sdkCustomToolsJsonBytes: Buffer.byteLength(JSON.stringify(customTools)),
      toolCount: request.tools.length,
    }));
    const run = await owner.send(request.prompt, {
      ...(maxOutputTokens !== undefined && { limits: { maxOutputTokens } }),
      onDelta: capture.onDelta,
    });
    trace({ phase: "run-acquired" });
    summaries.watch(run);
    completed = await drive(attempt, run, findings);
  } catch (error) {
    failure = error ?? new Error("Cursor request failed.");
    request.park?.failPending(
      timedOut(signal)
        ? "idle"
        : error instanceof ParkedRunEnded
          ? error.reason
          : `wait-rejected/${recoveryCategory(error)}`,
      sumModelCallUsage(capture.modelCalls),
    );
    diagnostic = diagnose(attempt, error, findings.withheld);
  } finally {
    deadline.clear();
    capture.close();
    const drained =
      completed && textReuse && !signal.aborted && (await summaries.drain());
    summaries.stop();
    try {
      if (
        completed &&
        drained &&
        !signal.aborted &&
        completed.stopReason !== "length" &&
        !summaries.status &&
        !capture.progress.tool &&
        completed.text?.trim()
      ) {
        textReuse.hold(owner.retain());
        trace({ phase: "agent-retained" });
      } else if (!owner.awaitingAgent) {
        observer.start("cleanup");
        await owner.release();
      }
    } catch (error) {
      cleanupFailure = error;
      trace({ phase: "cleanup-failed" });
    } finally {
      observer.stop("cleanup");
    }
  }

  const { modelCalls } = capture;
  if (failure !== undefined)
    throw reportFailure(attempt, {
      failure,
      diagnostic,
      cleanupFailure,
      terminal: findings.terminal,
    });
  if (completed) {
    const { usage, stopReason } = completed;
    record(attempt, stopReason ?? "finished", "sdk-run", usage);
    if (usage && !stopReason && !capture.repeatedModelCall) {
      const last = verifiedLastCall(modelCalls, usage);
      if (last) completed.lastCall = last;
    }
    return completed;
  }
  if (!owner.cancelled) {
    recordFailure(attempt);
    throw cleanupFailure ?? unconfirmedCancel(attempt, findings.terminal);
  }
  if (capture.conflictingCall) {
    recordFailure(attempt);
    throw new Error(
      "Cursor reused a tool call ID with conflicting calls; no tools were handed off.",
    );
  }
  const { calls, preamble: text } = capture;
  const reported = sumModelCallUsage(modelCalls);
  const usage = reported ?? estimateCaptureUsage(request.prompt, text, calls);
  const source = reported ? "sdk-model-calls" : "estimate";
  record(attempt, "tool-capture", source, usage);
  return { calls: [...calls], ...(text && { text }), usage };
}

function agentOptions(
  { apiKey, model, tools }: CompletionRequest,
  workspace: string,
  customTools: Record<string, SDKCustomTool>,
): AgentOptions {
  return {
    apiKey,
    model,
    tools: tools.length ? ["mcp_tool_call"] : [],
    mcpServers: {},
    agents: {},
    local: {
      cwd: workspace,
      settingSources: [],
      enableAgentRetries: false,
      customTools,
      store: new JsonlLocalAgentStore(join(workspace, "state")),
    },
  };
}

async function drive(
  attempt: Attempt,
  run: BridgeRun,
  findings: Findings,
): Promise<CompletionResult | undefined> {
  const { request, signal, observer, capture, summaries, owner } = attempt;
  const { park, recovery, maxOutputTokens } = request;
  const { calls } = capture;
  function checkBatch(result: RunResult | undefined) {
    const issue = capture.checkBatch(result ? "terminal" : "capture");
    if (!issue) return;
    findings.withheld = { batch: issue.batch };
    throw issue.error;
  }
  const ended = run.wait();
  const advance = () =>
    untilAborted(Promise.race([ended, capture.handoff]), signal);
  let result = await advance();
  while (park && (calls.length || !result)) {
    if (
      result ||
      run.status !== "running" ||
      summaries.status ||
      !capture.canPark
    ) {
      checkBatch(result);
      findings.withheld = {};
      throw new Error("Cannot park an ambiguous Cursor run.");
    }
    signal.throwIfAborted();
    observer.start("park");
    const continuation = capture.pause();
    const next = await untilAborted(
      Promise.race([continuation, ended]),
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
    if (run.status !== "running" || summaries.status)
      throw new Error("Cursor changed while awaiting a Pi tool result.");
    attempt.deadline.refresh();
    observer.stop("park");
    capture.resume(next);
    result = await advance();
  }
  findings.terminal = result;
  signal.throwIfAborted();
  if (
    maxOutputTokens !== undefined &&
    result?.status === "error" &&
    result.error?.code === "run_limit_reached"
  ) {
    owner.ended();
    const { result: text, usage } = result;
    return { calls: [], stopReason: "length", text, usage };
  }
  if (calls.length) {
    await untilAborted(capture.handoff, signal);
    signal.throwIfAborted();
    checkBatch(result);
    return;
  }
  owner.ended();
  if (result?.status !== "finished") {
    if ((recovery || capture.resumed) && !request.signal?.aborted)
      throw result?.error ?? new Error("Cursor run did not finish.");
    throw new Error(formatFailure(result?.error, "Cursor run did not finish."));
  }
  if (capture.resumed) {
    // wait() and stream() finish independently.
    const drained = await summaries.drain();
    const { status } = summaries;
    if (
      !drained ||
      (status &&
        (status !== "completed" ||
          !result.result?.trim() ||
          run.status !== "finished"))
    )
      park!.invalidate(undefined, drained ? "summary" : "observer");
    signal.throwIfAborted();
  }
  checkBatch(result);
  return { calls: [], text: result.result, usage: result.usage };
}

function diagnose(
  { request, signal, capture, owner }: Attempt,
  error: unknown,
  withheld?: Withheld,
): RecoveryDiagnostic | undefined {
  const ending = request.park?.ending;
  const invalidation = ending?.by === "bridge" ? ending.reason : undefined;
  const { resumed } = capture;
  const guarded = (request.recovery || resumed) && !request.signal?.aborted;
  let stage: RecoveryDiagnostic["stage"] | undefined = owner.stage;
  if (!stage || !(guarded || (resumed && invalidation))) return;
  const { output, tool, hookFailed, missingCallbacks } = capture.progress;
  if (tool) stage = "tool-handoff";
  else if (output) stage = "streaming";
  let category = recoveryCategory(error);
  if (invalidation) category = invalidation;
  else if (timedOut(signal)) category = "idle";
  else if (hookFailed) category = "stream-hook";
  else if (withheld)
    category = missingCallbacks ? "incomplete-batch" : "ambiguous-handoff";
  return { stage, category, ...withheld };
}

function reportFailure(
  attempt: Attempt,
  {
    failure,
    diagnostic,
    cleanupFailure,
    terminal,
  }: {
    failure: unknown;
    diagnostic?: RecoveryDiagnostic;
    cleanupFailure: unknown;
    terminal?: RunResult;
  },
): unknown {
  const { request, signal, capture, owner } = attempt;
  const { park, recovery } = request;
  const retired =
    park &&
    request.signal?.aborted &&
    failure === request.signal.reason &&
    !cleanupFailure &&
    owner.runStatus === "cancelled";
  const reported =
    capture.resumed && terminal?.status === "finished"
      ? terminal.usage
      : undefined;
  const observed =
    reported ?? (park ? sumModelCallUsage(capture.modelCalls) : undefined);
  if (observed) park!.recordUsage(observed);
  const source = reported ? "sdk-run" : "sdk-model-calls";
  recordFailure(attempt, diagnostic, source, observed);
  const { unstopped } = owner;
  if (unstopped) park?.recordUnstopped();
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
  if (owner.reused && owner.stage && !request.signal?.aborted)
    return new Error(
      "Reused Cursor send did not complete; automatic replay was suppressed.",
      { cause: failure },
    );
  if (unstopped === "run" || (unstopped === "send" && timedOut(signal)))
    // Pi can retry on the original error text even without a retry marker.
    return new Error("SDK run termination could not be confirmed.", {
      cause: failure,
    });
  if (retired) park.confirmCancellation();
  return failure;
}

type UsageRecord = Parameters<Attempt["observer"]["recordUsage"]>[0];

function record(
  { observer, capture }: Attempt,
  status: UsageRecord["status"],
  source: UsageRecord["source"],
  usage?: TokenUsage,
  failure?: RecoveryDiagnostic,
) {
  observer.recordUsage({
    status,
    source,
    usage,
    failure,
    toolCalls: capture.callCount,
    modelCalls: capture.modelCalls,
  });
}

function recordFailure(
  attempt: Attempt,
  diagnostic?: RecoveryDiagnostic,
  source: UsageRecord["source"] = "sdk-model-calls",
  usage?: TokenUsage,
) {
  const { request, signal } = attempt;
  const limited = request.park?.ending?.by === "limit";
  let status: UsageRecord["status"] = "error";
  if (timedOut(signal)) status = "timeout";
  else if (signal.aborted && !limited && !diagnostic) status = "aborted";
  record(attempt, status, source, usage, diagnostic);
}

function unconfirmedCancel({ owner }: Attempt, terminal?: RunResult) {
  const message = `not confirmed cancelled (status: ${owner.runStatus})`;
  if (!terminal || terminal.status === "cancelled") return new Error(message);
  const reason = terminal.error
    ? formatFailure(terminal.error)
    : `run reported ${terminal.status}`;
  return new Error(message, { cause: new Error(reason) });
}
