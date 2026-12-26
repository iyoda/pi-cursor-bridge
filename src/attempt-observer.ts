import { randomUUID } from "node:crypto";
import type { TokenUsage } from "@cursor/sdk";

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

export type RecoveryReason =
  "steer" | "tool-change" | "compaction" | "rollover";
interface AttemptMetrics {
  recovery?: RecoveryReason;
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
  | "captured"
  | "quiet"
  | "cancel-requested"
  | "cancel-end"
  | "cleanup"
  | "cleaned";
interface PerformanceMetrics {
  promptMs: number | null;
  schemaMs: number | null;
  parkMs: number | null;
  batches: number;
  toolCalls: number;
  observedModelCalls: number;
  modelCallInputs: number[];
  agentCreateMs: number | null;
  promptToFirstTextMs: number | null;
  toolWaitMs: number | null;
  quietTimeout: boolean;
  cancelMs: number | null;
  cleanupMs: number | null;
  cacheReadRatio: number | null;
}
type AttemptResultMetrics = AttemptMetrics & {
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

/** Best-effort diagnostics only; the bridge owns cancellation and tool handoff. */
export function createAttemptObserver(
  deps: AttemptHooks,
  promptStartedAt?: number,
  promptMs?: number,
  recovery?: RecoveryReason,
) {
  const marks: Partial<Record<Mark, number>> = {};
  let promptToFirstTextMs: number | null = null;
  let parkMs: number | null = null,
    toolWaitMs: number | null = null,
    batches = 0;
  function mark(key: Mark) {
    if (!deps.noteUsage) return;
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
        sendMode: reused ? "delta" : "full-replay",
      };
    }
    if (attempt && deps.noteSend) {
      try {
        deps.noteSend(measure(), attempt);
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
  ) {
    trace({
      phase: "terminal",
      status,
      usageSource: usage ? source : "unreported",
      toolCalls,
      modelCalls,
    });
    if (!attempt || !deps.noteUsage) return;
    const result = {
      ...attempt,
      status,
      firstTextMs,
      performance: {
        promptMs: promptMs ?? null,
        schemaMs: duration("schema-start", "schema-end"),
        parkMs,
        batches,
        toolCalls,
        observedModelCalls: modelCalls,
        modelCallInputs: observed
          ? Array.from(observed.values(), (item) => item.inputTokens).slice(
              0,
              64,
            )
          : [],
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
    firstText,
    trace,
    recordUsage,
    get tracing() {
      return !!tracePhases && !traceClosed;
    },
  };
}
