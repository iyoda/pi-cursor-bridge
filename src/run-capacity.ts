export interface RunCapacity {
  maxCalls: number;
  rolloverAt: number;
}

export function exceedsCapacity(
  limits: RunCapacity,
  prior: number,
  width: number,
): number | undefined {
  if (prior + width > limits.maxCalls) return limits.maxCalls;
}

export function rolloverDue(limits: RunCapacity, uniqueCalls: number) {
  return uniqueCalls >= limits.rolloverAt;
}
