import type { CallbackWait } from "./batch-state.js";
import type {
  CompletionRequest,
  PromptBreakdown,
  RecoveryDiagnostic,
  RecoveryReason,
} from "./run-contract.js";
import { randomUUID } from "node:crypto";
import type { TokenUsage } from "@cursor/sdk";

export interface SendMetrics {
  promptBytes: number;
  promptBreakdown: PromptBreakdown | null;
  sdkCustomToolsJsonBytes: number;
  toolCount: number;
}

interface AttemptMetrics {
  recovery?: RecoveryReason;
  summary?: true;
  summaryKind?: CompletionRequest["summary"];
  attemptId: string;
  sendMode: "full-replay" | "delta";
}
type Mark =
  | "schema-start"
  | "schema-end"
  | "park"
  | "resume"
  | "create"
  | "created"
  | "tool-captured"
  | "callback-wait"
  | "captured"
  | "quiet"
  | "cancel-requested"
  | "cancel-end"
  | "cleanup"
  | "cleaned";
interface PerformanceMetrics {
  promptBytes: number | null;
  totalMs: number | null;
  parks: number;
  callbackWaitMs: number[];
  promptMs: number | null;
  schemaMs: number | null;
  parkMs: number | null;
  batches: number;
  toolCalls: number;
  observedModelCalls: number;
  modelCallInputs: number[];
  peakModelCallInput: number | null;
  callbackWaits: number;
  lastCallbackWait?: CallbackWait;
  agentCreateMs: number | null;
  promptToFirstTextMs: number | null;
  toolWaitMs: number | null;
  quietTimeout: boolean;
  cancelMs: number | null;
  cleanupMs: number | null;
  cacheReadRatio: number | null;
}
type AttemptResultMetrics = AttemptMetrics & {
  failure?: RecoveryDiagnostic;
  status:
    "finished" | "length" | "tool-capture" | "aborted" | "timeout" | "error";
  firstTextMs: number | null;
  performance: PerformanceMetrics;
};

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
      failure?: RecoveryDiagnostic;
      status: AttemptResultMetrics["status"];
      usageSource: UsageMetrics["source"];
      toolCalls: number;
      modelCalls: number;
    };

export interface AttemptHooks {
  noteSend?(metrics: SendMetrics, attempt: AttemptMetrics): void;
  noteUsage?(metrics: UsageMetrics, attempt: AttemptResultMetrics): void;
  noteTrace?(entry: TracePhase & AttemptMetrics & { elapsedMs: number }): void;
}

export function createAttemptObserver(
  deps: AttemptHooks,
  promptStartedAt?: number,
  promptMs?: number,
  recovery?: RecoveryReason,
  summaryKind?: CompletionRequest["summary"],
) {
  const marks: Partial<Record<Mark, number>> = {};
  let promptToFirstTextMs: number | null = null;
  let parkMs: number | null = null,
    toolWaitMs: number | null = null,
    callbackWaits = 0,
    batches = 0;
  let lastCallbackWait: CallbackWait | undefined;
  const callbackWaitMs: number[] = [];
  let parks = 0;
  let promptBytes: number | null = null;
  function mark(key: Mark) {
    if (!deps.noteUsage) return;
    if (key === "park") parks++;
    if (key === "callback-wait") {
      callbackWaits++;
      return;
    }
    const now = performance.now();
    if (key === "resume" && marks.park !== undefined) {
      parkMs = (parkMs ?? 0) + (now - marks.park);
      delete marks.park;
    } else if (key === "captured" && marks["tool-captured"] !== undefined) {
      batches++;
      toolWaitMs = (toolWaitMs ?? 0) + (now - marks["tool-captured"]);
      delete marks["tool-captured"];
    } else marks[key] ??= now;
  }
  function duration(start: Mark, end: Mark) {
    const a = marks[start],
      b = marks[end];
    return a === undefined || b === undefined ? null : b - a;
  }
  let attempt: AttemptMetrics | undefined;
  let dispatchedAt: number | undefined;
  let firstTextMs: number | null = null;
  const tracePhases = deps.noteTrace && new Set<TracePhase["phase"]>();
  let traceClosed = false;
  function dispatch(reused: boolean, measure: () => SendMetrics) {
    if (deps.noteSend || deps.noteUsage || deps.noteTrace) {
      attempt = {
        attemptId: randomUUID(),
        ...(recovery && { recovery }),
        ...(summaryKind && { summary: true, summaryKind }),
        sendMode: reused ? "delta" : "full-replay",
      };
    }
    if (attempt && deps.noteSend) {
      try {
        const metrics = measure();
        promptBytes = metrics.promptBytes;
        deps.noteSend(metrics, attempt);
      } catch {
        // Diagnostics must not affect inference.
      }
    }
    if (attempt && (deps.noteUsage || deps.noteTrace))
      dispatchedAt = performance.now();
    trace({ phase: "dispatch" });
  }
  function firstText() {
    if (dispatchedAt === undefined || firstTextMs !== null) return;
    const now = performance.now();
    firstTextMs = Math.round(now - dispatchedAt);
    if (promptStartedAt !== undefined)
      promptToFirstTextMs = now - promptStartedAt;
    trace({ phase: "first-text" });
  }
  function trace(entry: TracePhase) {
    if (entry.phase === "tool-captured" || entry.phase === "cancel-requested")
      mark(entry.phase);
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
    toolCalls: number,
    modelCalls: number,
    usage?: TokenUsage,
    observed?: ReadonlyMap<string, Pick<TokenUsage, "inputTokens">>,
    failure?: RecoveryDiagnostic,
  ) {
    trace({
      phase: "terminal",
      ...(failure && { failure: { ...failure } }),
      status,
      usageSource: usage ? source : "unreported",
      toolCalls,
      modelCalls,
    });
    if (!attempt || !deps.noteUsage) return;
    const inputs = observed
      ? Array.from(observed.values(), (item) => item.inputTokens)
      : [];
    const result = {
      ...attempt,
      ...(failure && { failure: { ...failure } }),
      status,
      firstTextMs,
      performance: {
        promptBytes,
        totalMs:
          promptStartedAt === undefined
            ? null
            : performance.now() - promptStartedAt,
        parks,
        callbackWaitMs,
        promptMs: promptMs ?? null,
        schemaMs: duration("schema-start", "schema-end"),
        parkMs,
        batches,
        toolCalls,
        observedModelCalls: modelCalls,
        modelCallInputs: inputs.slice(0, 64),
        peakModelCallInput: inputs.length
          ? inputs.reduce((a, b) => Math.max(a, b))
          : null,
        callbackWaits,
        ...(lastCallbackWait && { lastCallbackWait }),
        agentCreateMs: duration("create", "created"),
        promptToFirstTextMs,
        toolWaitMs,
        quietTimeout: marks.quiet !== undefined,
        cancelMs: duration("cancel-requested", "cancel-end"),
        cleanupMs: duration("cleanup", "cleaned"),
        cacheReadRatio:
          usage &&
          source !== "estimate" &&
          source !== "unreported" &&
          usage.inputTokens > 0
            ? usage.cacheReadTokens / usage.inputTokens
            : null,
      },
    };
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

  return {
    dispatch,
    mark,
    noteWait(wait: CallbackWait) {
      // Grace and MCP extension can both wake for the same batch. Keep
      // only the latest observation on their common clock, never their sum.
      if (callbackWaits > 0 && callbackWaits <= 64)
        callbackWaitMs[callbackWaits - 1] = wait.elapsedMs;
      lastCallbackWait = wait;
    },
    firstText,
    trace,
    recordUsage,
    get tracing() {
      return !!tracePhases && !traceClosed;
    },
  };
}
