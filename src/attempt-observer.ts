import type { CallbackWait } from "./batch-state.js";
import type {
  CompletionRequest,
  PromptBreakdown,
  RecoveryDiagnostic,
  RecoveryReason,
} from "./run-contract.js";
import { randomUUID } from "node:crypto";
import type { TokenUsage } from "@cursor/sdk";

interface SendMetrics {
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
const unmeasured = null as number | null;
const newPerformance = () => ({
  promptBytes: unmeasured,
  totalMs: unmeasured,
  parks: 0,
  callbackWaitMs: [] as number[],
  promptMs: unmeasured,
  schemaMs: unmeasured,
  parkMs: unmeasured,
  batches: 0,
  toolCalls: 0,
  observedModelCalls: 0,
  modelCallInputs: [] as number[],
  peakModelCallInput: unmeasured,
  callbackWaits: 0,
  lastCallbackWait: undefined as CallbackWait | undefined,
  agentCreateMs: unmeasured,
  promptToFirstTextMs: unmeasured,
  toolWaitMs: unmeasured,
  quietTimeout: false,
  cancelMs: unmeasured,
  cleanupMs: unmeasured,
  cacheReadRatio: unmeasured,
});
type Span =
  "schema" | "agentCreate" | "park" | "toolWait" | "cancel" | "cleanup";

type AttemptResultMetrics = AttemptMetrics & {
  failure?: RecoveryDiagnostic;
  status: "finished" | "tool-capture" | "aborted" | "timeout" | "error";
  firstTextMs: number | null;
  performance: ReturnType<typeof newPerformance>;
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
        | "memory-unconfirmed"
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
  hooks: AttemptHooks,
  request: Pick<
    CompletionRequest,
    "promptStartedAt" | "promptMs" | "recovery" | "summary"
  > = {},
) {
  const { promptStartedAt, promptMs = null, recovery, summary } = request;
  const measured = newPerformance();
  const running: Partial<Record<Span, number>> = {};
  const traced = new Set<TracePhase["phase"]>();
  let attempt: AttemptMetrics | undefined;
  let dispatchedAt = 0;
  let firstTextMs: number | null = null;

  function trace(entry: TracePhase) {
    const { phase } = entry;
    if (!attempt || traced.has("terminal") || traced.has(phase)) return;
    traced.add(phase);
    try {
      hooks.noteTrace?.({
        ...attempt,
        ...entry,
        elapsedMs: Math.round(performance.now() - dispatchedAt),
      });
    } catch {}
  }

  return {
    measured,
    trace,
    start(span: Span) {
      if (span === "park") measured.parks++;
      running[span] ??= performance.now();
    },
    stop(span: Span) {
      const from = running[span];
      if (from === undefined) return;
      delete running[span];
      if (span === "toolWait") measured.batches++;
      measured[`${span}Ms`] =
        (measured[`${span}Ms`] ?? 0) + (performance.now() - from);
    },
    dispatch(reused: boolean, measure: () => SendMetrics) {
      if (!hooks.noteSend && !hooks.noteUsage && !hooks.noteTrace) return;
      attempt = {
        attemptId: randomUUID(),
        ...(recovery && { recovery }),
        ...(summary && { summary: true, summaryKind: summary }),
        sendMode: reused ? "delta" : "full-replay",
      };
      if (hooks.noteSend) {
        try {
          const metrics = measure();
          measured.promptBytes = metrics.promptBytes;
          hooks.noteSend(metrics, attempt);
        } catch {}
      }
      dispatchedAt = performance.now();
      trace({ phase: "dispatch" });
    },
    noteWait(wait: CallbackWait) {
      const { callbackWaits, callbackWaitMs } = measured;
      if (callbackWaits <= 64)
        callbackWaitMs[callbackWaits - 1] = wait.elapsedMs;
      measured.lastCallbackWait = wait;
    },
    firstText() {
      if (!attempt || firstTextMs !== null) return;
      const now = performance.now();
      firstTextMs = Math.round(now - dispatchedAt);
      if (promptStartedAt !== undefined)
        measured.promptToFirstTextMs = now - promptStartedAt;
      trace({ phase: "first-text" });
    },
    recordUsage({
      status,
      source,
      usage,
      failure,
      toolCalls,
      modelCalls,
    }: {
      status: AttemptResultMetrics["status"];
      source: Exclude<UsageMetrics["source"], "unreported">;
      usage?: TokenUsage;
      failure?: RecoveryDiagnostic;
      toolCalls: number;
      modelCalls: ReadonlyMap<string, Pick<TokenUsage, "inputTokens">>;
    }) {
      const outcome = { ...(failure && { failure: { ...failure } }), status };
      trace({
        phase: "terminal",
        ...outcome,
        usageSource: usage ? source : "unreported",
        toolCalls,
        modelCalls: modelCalls.size,
      });
      if (!attempt || !hooks.noteUsage) return;
      const inputs = Array.from(modelCalls.values(), (m) => m.inputTokens);
      let metrics: UsageMetrics = { source: "unreported" };
      let cacheReadRatio: number | null = null;
      if (usage) {
        const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } =
          usage;
        metrics = {
          source,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        };
        if (source !== "estimate" && inputTokens > 0)
          cacheReadRatio = cacheReadTokens / inputTokens;
      }
      const result = {
        ...attempt,
        ...outcome,
        firstTextMs,
        performance: {
          ...measured,
          totalMs:
            promptStartedAt === undefined
              ? null
              : performance.now() - promptStartedAt,
          promptMs,
          toolCalls,
          observedModelCalls: modelCalls.size,
          modelCallInputs: inputs.slice(0, 64),
          peakModelCallInput: inputs.length
            ? inputs.reduce((a, b) => Math.max(a, b))
            : null,
          cacheReadRatio,
        },
      };
      try {
        hooks.noteUsage(metrics, result);
      } catch {}
    },
  };
}
