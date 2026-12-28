import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { CURSOR_SDK_API, CURSOR_SDK_PROVIDER } from "./catalog.js";
import { splitUsage, type StageUsage } from "./usage.js";

function contextLabel(ctx: ExtensionContext) {
  if (ctx.model?.provider !== CURSOR_SDK_PROVIDER) return;
  const usage = ctx.getContextUsage();
  if (!usage || usage.contextWindow <= 0) return;
  const { percent, contextWindow } = usage;
  if (percent !== null && percent <= 100) return;
  const { messages } = ctx.sessionManager.buildSessionProjection();
  const tokens = messages.reduce((sum, m) => sum + estimateTokens(m), 0);
  const label = percent === null ? "Pi context" : "Pi history";
  return `${label} ≈${((100 * tokens) / contextWindow).toFixed(1)}%`;
}

export function registerContextEstimate(pi: ExtensionAPI): void {
  const update = (_event: unknown, ctx: ExtensionContext) => {
    if (ctx.hasUI) ctx.ui.setStatus("cursor-sdk-context", contextLabel(ctx));
  };
  pi.on("session_start", update);
  pi.on("session_compact", update);
  pi.on("session_tree", update);
  pi.on("model_select", update);
  pi.on("agent_end", update);
}

export function registerContextUsage(pi: ExtensionAPI): StageUsage | undefined {
  if (typeof pi.appendUsage !== "function") return;
  const pending = new WeakMap<
    AssistantMessage,
    {
      sessionId: string;
      model: string;
      stop: AssistantMessage["stopReason"];
      total: Usage;
      anchor: Usage;
      earlier: Usage;
    }
  >();
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "assistant") return;
    const split = pending.get(message);
    if (!split) return;
    pending.delete(message);
    if (
      message.provider !== CURSOR_SDK_PROVIDER ||
      message.api !== CURSOR_SDK_API ||
      message.model !== split.model ||
      message.stopReason !== split.stop ||
      ctx.sessionManager.getSessionId() !== split.sessionId ||
      !isDeepStrictEqual(message.usage, split.total)
    )
      return;
    const replacement = { ...message, usage: split.anchor };
    try {
      pi.appendUsage({
        kind: "cursor-sdk-prior",
        provider: message.provider,
        model: message.model,
        usage: split.earlier,
      });
    } catch {
      // A synchronous listener can throw after Pi appended the entry, and can
      // append another entry first. Pi stores this usage object by reference.
      if (
        !ctx.sessionManager
          .getEntries()
          .some(
            (entry) => entry.type === "usage" && entry.usage === split.earlier,
          )
      )
        return;
    }
    return { message: replacement };
  });
  return (message, sessionId, current) => {
    if (
      !sessionId ||
      (message.stopReason !== "stop" && message.stopReason !== "toolUse")
    )
      return;
    const total = message.usage;
    const parts = splitUsage(total, current);
    if (!parts) return;
    pending.set(message, {
      sessionId,
      model: message.model,
      stop: message.stopReason,
      total: { ...total, cost: { ...total.cost } },
      ...parts,
    });
  };
}
