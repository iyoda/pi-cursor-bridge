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

interface AttemptMetrics {
  attemptId: string;
  sendMode: "full-replay" | "delta";
}
type AttemptResultMetrics = AttemptMetrics & {
  status:
    "finished" | "length" | "tool-capture" | "aborted" | "timeout" | "error";
  firstTextMs: number | null;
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
export function createAttemptObserver(deps: AttemptHooks) {
  let attempt: AttemptMetrics | undefined;
  let dispatchedAt: number | undefined;
  let firstTextMs: number | null = null;
  const tracePhases = deps.noteTrace && new Set<TracePhase["phase"]>();
  let traceClosed = false;
  function dispatch(reused: boolean, measure: () => SendMetrics) {
    if (deps.noteSend || deps.noteUsage || deps.noteTrace) {
      attempt = {
        attemptId: randomUUID(),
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
    firstTextMs = Math.round(performance.now() - dispatchedAt);
    trace({ phase: "first-text" });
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
    toolCalls: number,
    modelCalls: number,
    usage?: TokenUsage,
  ) {
    trace({
      phase: "terminal",
      status,
      usageSource: usage ? source : "unreported",
      toolCalls,
      modelCalls,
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

  return {
    dispatch,
    firstText,
    trace,
    recordUsage,
    get tracing() {
      return !!tracePhases && !traceClosed;
    },
  };
}
