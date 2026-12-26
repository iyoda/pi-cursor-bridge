import type { TokenUsage } from "@cursor/sdk";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { CURSOR_SDK_API, CURSOR_SDK_PROVIDER } from "./catalog.js";

type Call = Omit<TokenUsage, "totalTokens">;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
function validCall(call: Call) {
  const {
    inputTokens: i,
    outputTokens: o,
    cacheReadTokens: r,
    cacheWriteTokens: w,
    reasoningTokens: t = 0,
  } = call;
  return [i, o, r, w, t, i + o].every(count) && i > 0 && r + w <= i && t <= o;
}

export function sumModelCallUsage(
  calls: ReadonlyMap<string, Call>,
): TokenUsage | undefined {
  if (!calls.size) return undefined;
  const total: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
  for (const usage of calls.values()) {
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
    total.cacheReadTokens += usage.cacheReadTokens;
    total.cacheWriteTokens += usage.cacheWriteTokens;
    if (usage.reasoningTokens !== undefined)
      total.reasoningTokens =
        (total.reasoningTokens ?? 0) + usage.reasoningTokens;
  }
  total.totalTokens = total.inputTokens + total.outputTokens;
  return total;
}

// The last completed call is a context proxy, not a second usage source.
// Never substitute a peak, a mean, or a partial stream for the SDK total.
export function verifiedLastCall(
  calls: ReadonlyMap<string, Call>,
  run: TokenUsage,
): Call | undefined {
  if (
    calls.size < 2 ||
    !validCall(run) ||
    run.totalTokens !== run.inputTokens + run.outputTokens
  )
    return;
  let last: Call | undefined;
  for (const [id, call] of calls) {
    if (!id || !validCall(call)) return;
    last = call;
  }
  const observed = sumModelCallUsage(calls);
  if (
    observed &&
    observed.inputTokens === run.inputTokens &&
    observed.outputTokens === run.outputTokens &&
    observed.cacheReadTokens === run.cacheReadTokens &&
    observed.cacheWriteTokens === run.cacheWriteTokens &&
    (observed.reasoningTokens ?? 0) === (run.reasoningTokens ?? 0)
  )
    return last;
}

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
// Local SDK input already includes reads and writes. Convert each Run once.
export function addUsage(total: Usage, usage: Call) {
  const {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
  } = usage;
  const input = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
  total.input += input;
  total.output += outputTokens;
  total.cacheRead += cacheReadTokens;
  total.cacheWrite += cacheWriteTokens;
  total.totalTokens +=
    input + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (reasoningTokens !== undefined)
    total.reasoning = (total.reasoning ?? 0) + reasoningTokens;
}

export type StageUsage = (
  message: AssistantMessage,
  sessionId: string | undefined,
  current: Call | undefined,
) => void;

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
    const total = message.usage;
    if (
      !sessionId ||
      (message.stopReason !== "stop" && message.stopReason !== "toolUse") ||
      !total.totalTokens ||
      !count(total.totalTokens) ||
      Object.values(total.cost).some((value) => value !== 0) ||
      (current && !validCall(current))
    )
      return;
    const anchor = emptyUsage();
    // At a replacement's parked handoff only the retired Run may have
    // reported usage. Leave the new turn unreported, as for any other park.
    if (current) addUsage(anchor, current);
    const earlier = emptyUsage();
    for (const k of [
      "input",
      "output",
      "cacheRead",
      "cacheWrite",
      "totalTokens",
    ] as const) {
      earlier[k] = total[k] - anchor[k];
      if (!count(earlier[k])) return;
    }
    if (
      !earlier.totalTokens ||
      earlier.totalTokens !==
        earlier.input +
          earlier.output +
          earlier.cacheRead +
          earlier.cacheWrite ||
      (anchor.reasoning ?? 0) > (total.reasoning ?? 0)
    )
      return;
    if (total.reasoning !== undefined) {
      earlier.reasoning = total.reasoning - (anchor.reasoning ?? 0);
      if (!count(earlier.reasoning) || earlier.reasoning > earlier.output)
        return;
    }
    pending.set(message, {
      sessionId,
      model: message.model,
      stop: message.stopReason,
      total: { ...total, cost: { ...total.cost } },
      anchor,
      earlier,
    });
  };
}
