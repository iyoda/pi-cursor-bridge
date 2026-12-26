import type { TokenUsage } from "@cursor/sdk";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";

// SDK accounting and the provider's optional staging hook have no host dependency.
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

// The provider's total is unchanged. A host can commit the two parts only
// after verifying that this exact message was accepted by its session.
export function splitUsage(total: Usage, current: Call | undefined) {
  if (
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
      earlier.input + earlier.output + earlier.cacheRead + earlier.cacheWrite ||
    (anchor.reasoning ?? 0) > (total.reasoning ?? 0)
  )
    return;
  if (total.reasoning !== undefined) {
    earlier.reasoning = total.reasoning - (anchor.reasoning ?? 0);
    if (!count(earlier.reasoning) || earlier.reasoning > earlier.output) return;
  }
  return { anchor, earlier };
}
