import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { CURSOR_SDK_API, CURSOR_SDK_PROVIDER } from "./catalog.js";
import { splitUsage, type StageUsage } from "./usage.js";

// Only the host's matching message_end can commit a split. Provider-only
// requests, summaries and discarded streams keep their original totals.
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
      // A synchronous listener can throw *after* Pi appended the entry.
      // Never retry. Only subtract a known committed record in that case.
      // A listener may also append another entry before throwing. The
      // current leaf is not a receipt. This usage object is unique to this
      // attempt and Pi stores it by reference; only scan on the error path.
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
