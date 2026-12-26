import { registerContextUsage } from "./context-usage.js";
import { readConfig } from "./config.js";
import { writeSync } from "node:fs";
import { Agent, configureCursorSdk, Cursor } from "@cursor/sdk";
import {
  estimateTokens,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { runCompletion } from "./bridge.js";
import { CatalogRefreshError, CURSOR_SDK_PROVIDER } from "./catalog.js";
import { createCursorSdkRegistration } from "./registration.js";
import { createParkLoop } from "./park-loop.js";
import { createTextReuse } from "./text-reuse.js";
import { createTraceSink } from "./trace-sink.js";

function registerContextEstimate(pi: ExtensionAPI): void {
  const key = "cursor-sdk-context";
  const update = (_event: unknown, ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const usage =
      ctx.model?.provider === CURSOR_SDK_PROVIDER
        ? ctx.getContextUsage()
        : undefined;
    if (
      !usage ||
      usage.contextWindow <= 0 ||
      (usage.percent !== null && usage.percent <= 100)
    ) {
      ctx.ui.setStatus(key, undefined);
      return;
    }
    // After compaction the native percentage is unknown. A cumulative SDK
    // total can still push it over 100% if an exact split was unavailable.
    const { messages } = ctx.sessionManager.buildSessionProjection();
    const tokens = messages.reduce(
      (sum, message) => sum + estimateTokens(message),
      0,
    );
    ctx.ui.setStatus(
      key,
      `${usage.percent === null ? "Pi context" : "Pi history"} ≈${((100 * tokens) / usage.contextWindow).toFixed(1)}%`,
    );
  };
  pi.on("session_start", update);
  pi.on("session_compact", update);
  pi.on("session_tree", update);
  pi.on("model_select", update);
  pi.on("agent_end", update);
}

export default function cursorSdkExtension(pi: ExtensionAPI): void {
  registerContextEstimate(pi);
  const config = readConfig();
  const {
    trace: tracing,
    parkTool: parkMode,
    payloadMetrics: measurePayload,
    cleanupTimeoutMs,
  } = config;
  // Process-wide SDK setting: set it only on opt-in, never reset a host value.
  if (tracing) configureCursorSdk({ local: { diagnosticLogs: true } });
  const textReuse = config.reuseTextAgent
    ? createTextReuse(config.textAgentIdleMs)
    : undefined;
  const parkLoop =
    parkMode === "1" || parkMode === "multi"
      ? createParkLoop(parkMode === "multi", config.maxRollovers)
      : undefined;
  if (parkLoop) {
    pi.on("agent_end", parkLoop.clear);
    pi.on("session_before_compact", parkLoop.beforeCompact);
    pi.on("session_compact", parkLoop.afterCompact);
    pi.on("session_compact_failed", parkLoop.clear);
  }
  if (textReuse) {
    pi.on("session_before_compact", textReuse.clear);
    pi.on("session_compact", textReuse.clear);
  }
  for (const lifecycle of [textReuse, parkLoop]) {
    if (!lifecycle) continue;
    pi.on("session_start", lifecycle.clear);
    pi.on("session_shutdown", lifecycle.clear);
    pi.on("session_before_switch", lifecycle.clear);
    pi.on("session_before_fork", lifecycle.clear);
    pi.on("session_before_tree", lifecycle.clear);
    pi.on("session_tree", lifecycle.clear);
    pi.on("model_select", lifecycle.clear);
    pi.on("thinking_level_select", lifecycle.clear);
  }
  const noteTrace = tracing ? createTraceSink() : undefined;
  const writeMetrics = (event: string, metrics: object) =>
    writeSync(2, `${JSON.stringify({ event, ...metrics })}\n`);
  let omittedModels = 0;
  let omittedDetails: readonly string[] = [];
  pi.registerProvider(
    CURSOR_SDK_PROVIDER,
    createCursorSdkRegistration({
      measurePayload,
      stageUsage: config.splitUsage ? registerContextUsage(pi) : undefined,
      useRunLimits: config.runLimits,
      textReuse,
      parkLoop,
      savings: {
        trimToolResults: config.trimToolResults,
        toolResultLimit: config.toolResultLimit,
        compactToolDefinitions: config.compactToolDefinitions,
        stablePrefix: config.stablePrefix,
      },
      complete: (request) =>
        runCompletion(
          { ...request, cleanupTimeoutMs, captureLimits: config },
          {
            createAgent: (options) => Agent.create(options),
            noteSend: measurePayload
              ? (metrics, attempt) =>
                  writeMetrics("cursor-sdk-send", { ...metrics, ...attempt })
              : undefined,
            noteUsage: measurePayload
              ? (metrics, result) =>
                  writeMetrics("cursor-sdk-usage", { ...metrics, ...result })
              : undefined,
            noteTrace,
          },
        ),
      listModels: async (apiKey, signal) => {
        signal.throwIfAborted();
        const models = await Cursor.models.list({ apiKey });
        signal.throwIfAborted();
        return models;
      },
      login: (options) => Cursor.auth.login(options),
      noteOmitted(count, details) {
        omittedModels = count;
        omittedDetails = details;
      },
    }),
  );
  pi.registerCommand("cursor-sdk-refresh", {
    description: "Refresh Cursor SDK models (catalog only; no inference)",
    handler: async (_args, context) => {
      omittedModels = 0;
      omittedDetails = [];
      const result = await context.modelRegistry.refresh({
        providers: ["cursor-sdk"],
        allowNetwork: true,
        force: true,
      });
      const error = result.errors.get("cursor-sdk");
      const omitted = `${omittedModels} SDK model ${omittedModels === 1 ? "ID" : "IDs"} omitted.`;
      const remaining = omittedModels - omittedDetails.length;
      const preview = [
        omitted,
        ...omittedDetails,
        ...(remaining > 0 ? [`${remaining} more omitted.`] : []),
      ].join(" ");
      context.ui.notify(
        error
          ? error instanceof CatalogRefreshError
            ? `${error.message} Previous catalog retained.`
            : "Cursor SDK model refresh failed. Check authentication and connectivity."
          : result.aborted
            ? "Cursor SDK model refresh cancelled."
            : omittedModels > 0
              ? `Cursor SDK model catalog refreshed. ${preview}`
              : "Cursor SDK model catalog refreshed.",
        error
          ? "error"
          : !result.aborted && omittedModels > 0
            ? "warning"
            : "info",
      );
    },
  });
}
