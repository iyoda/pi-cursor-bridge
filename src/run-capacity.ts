export interface RunCapacity {
  maxBatch: number | null;
  maxCalls: number;
  rolloverAt: number;
}
export interface CapacityLimit {
  setting: "MAX_BATCH" | "MAX_CALLS";
  maximum: number;
}

export function automaticThreshold(maxCalls: number, maxBatch: number | null) {
  return maxBatch === null ? Math.ceil(maxCalls / 2) : maxCalls - maxBatch + 1;
}

export function exceedsCapacity(
  limits: RunCapacity,
  prior: number,
  width: number,
): CapacityLimit | undefined {
  if (prior + width > limits.maxCalls)
    return { setting: "MAX_CALLS", maximum: limits.maxCalls };
  if (limits.maxBatch !== null && width > limits.maxBatch)
    return { setting: "MAX_BATCH", maximum: limits.maxBatch };
}

export function rolloverDue(limits: RunCapacity, uniqueCalls: number) {
  return uniqueCalls >= limits.rolloverAt;
}
