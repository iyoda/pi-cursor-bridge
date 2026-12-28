import {
  registerContextEstimate,
  registerContextUsage,
} from "./context-usage.js";
import { createCompactionRoute } from "./compaction.js";
import { readConfig } from "./config.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { writeSync } from "node:fs";
import { Agent, configureCursorSdk, Cursor } from "@cursor/sdk";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runCompletion } from "./bridge.js";
import { CatalogRefreshError, CURSOR_SDK_PROVIDER } from "./catalog.js";
import { createCursorSdkRegistration } from "./registration.js";
import { createParkLoop } from "./park-loop.js";
import { createTextReuse } from "./text-reuse.js";
import { createTraceSink } from "./trace-sink.js";

export default function cursorSdkExtension(pi: ExtensionAPI): void {
  registerContextEstimate(pi);
  const invalid: string[] = [];
  const config = readConfig(process.env, (name) =>
    invalid.push(`PI_CURSOR_SDK_${name}`),
  );
  if (invalid.length) {
    pi.on("session_start", ({ reason }, ctx) => {
      if (
        ctx.mode !== "tui" ||
        !ctx.hasUI ||
        (reason !== "startup" && reason !== "reload")
      )
        return;
      ctx.ui.notify(
        `Cursor SDK: invalid settings; using fallbacks for ${invalid.join(", ")}.`,
        "warning",
      );
    });
  }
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
  const compaction = createCompactionRoute(config);
  pi.on("session_before_tree", compaction.beginTree);
  pi.on("session_tree", compaction.endTree);
  pi.on("session_shutdown", compaction.endTree);
  pi.on("session_before_compact", compaction.begin);
  pi.on("session_compact", compaction.clear);
  pi.on("session_compact_failed", compaction.clear);
  pi.on("session_shutdown", compaction.clear);
  const noteTrace = tracing ? createTraceSink() : undefined;
  const writeMetrics = (event: string, metrics: object) =>
    writeSync(2, `${JSON.stringify({ event, ...metrics })}\n`);
  // Pi can publish the catalog before refresh() finishes. Keep the receipt
  // with that command, not with the most recent provider or background fetch.
  type RefreshNotice = { omissions?: string };
  const notices = new AsyncLocalStorage<RefreshNotice>();
  let refreshEpoch = 0;
  pi.on("session_shutdown", () => {
    refreshEpoch++;
    notices.disable();
  });
  pi.registerProvider(
    CURSOR_SDK_PROVIDER,
    createCursorSdkRegistration({
      measurePayload,
      compaction,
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
        const notice = notices.getStore();
        if (!notice) return;
        const remaining = count - details.length;
        notice.omissions = count
          ? [
              `${count} SDK model ${count === 1 ? "ID" : "IDs"} omitted.`,
              ...details,
              ...(remaining > 0 ? [`${remaining} more omitted.`] : []),
            ].join(" ")
          : "";
      },
    }),
  );
  pi.registerCommand("cursor-sdk-refresh", {
    description: "Refresh Cursor SDK models (catalog only; no inference)",
    handler: async (_args, context) => {
      const epoch = refreshEpoch;
      const notice: RefreshNotice = {};
      const result = await notices.run(notice, () =>
        context.modelRegistry.refresh({
          providers: [CURSOR_SDK_PROVIDER],
          allowNetwork: true,
          force: true,
        }),
      );
      // After reload even reading the old context.ui throws.
      if (epoch !== refreshEpoch) return;
      const error = result.errors.get(CURSOR_SDK_PROVIDER);
      if (error) {
        const message =
          error instanceof CatalogRefreshError
            ? `${error.message} Previous catalog retained.`
            : "Cursor SDK model refresh failed. Check authentication and connectivity.";
        return context.ui.notify(message, "error");
      }
      if (result.aborted)
        return context.ui.notify("Cursor SDK model refresh cancelled.", "info");
      // A superseded publication can return without an error or caller abort.
      if (notice.omissions === undefined)
        return context.ui.notify(
          "Cursor SDK model catalog was not updated.",
          "info",
        );
      const message = "Cursor SDK model catalog refreshed.";
      if (notice.omissions)
        return context.ui.notify(`${message} ${notice.omissions}`, "warning");
      context.ui.notify(message, "info");
    },
  });
}
