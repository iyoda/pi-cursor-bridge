/** Limits on a single multi Run, not on Pi execution or model output. */
export interface RunCapacity {
  maxBatch: number | null;
  maxCalls: number;
  rolloverAt: number;
}
export interface CapacityLimit {
  setting: "MAX_BATCH" | "MAX_CALLS";
  maximum: number;
}

// With explicit caps preserve room for a full batch, as in 0.2.4. Without a
// batch cap leave half the Run available for a batch crossing the threshold.
export function automaticThreshold(maxCalls: number, maxBatch: number | null) {
  return maxBatch === null ? Math.ceil(maxCalls / 2) : maxCalls - maxBatch + 1;
}

// `prior` excludes the current batch. Checking total width (announced or
// actual) avoids charging a callback twice when it follows its notification.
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
