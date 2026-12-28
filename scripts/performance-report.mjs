import { stripVTControlCharacters } from "node:util";
// Read JSONL on stdin; never echo unrecognized lines or arbitrary payload fields.
import { createInterface } from "node:readline";
const fields = [
  "promptMs",
  "schemaMs",
  "parkMs",
  "agentCreateMs",
  "firstTextMs",
  "promptToFirstTextMs",
  "toolWaitMs",
  "cancelMs",
  "cleanupMs",
];
const groups = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  let row;
  try {
    row = JSON.parse(stripVTControlCharacters(line));
  } catch {
    continue;
  }
  if (row?.event !== "cursor-sdk-usage" || !row.performance) continue;
  const mode = [
    "baseline",
    "stablePrefix",
    "oldResultsCap",
    "compactSchema",
    "combined",
  ].includes(row.mode)
    ? row.mode
    : "live";
  const key = mode + ":" + (row.sendMode === "delta" ? "delta" : "full-replay");
  if (!groups.has(key))
    groups.set(key, {
      attempts: 0,
      quietTimeouts: 0,
      callbackWaits: 0,
      peakModelCallInput: null,
      recoveries: { steer: 0, "tool-change": 0, compaction: 0, rollover: 0 },
      batches: 0,
      toolCalls: 0,
      observedModelCalls: 0,
      reported: 0,
      read: 0,
      input: 0,
      samples: Object.fromEntries(fields.map((f) => [f, []])),
    });
  const g = groups.get(key);
  g.attempts++;
  if (
    typeof row.recovery === "string" &&
    Object.hasOwn(g.recoveries, row.recovery)
  )
    g.recoveries[row.recovery]++;
  const peak = row.performance.peakModelCallInput;
  if (Number.isSafeInteger(peak) && peak >= 0)
    g.peakModelCallInput = Math.max(g.peakModelCallInput ?? 0, peak);
  for (const field of [
    "callbackWaits",
    "batches",
    "toolCalls",
    "observedModelCalls",
  ]) {
    const count = row.performance[field];
    if (Number.isSafeInteger(count) && count >= 0) g[field] += count;
  }
  if (row.performance.quietTimeout === true) g.quietTimeouts++;
  for (const f of fields) {
    const v = f === "firstTextMs" ? row[f] : row.performance[f];
    if (Number.isFinite(v) && v >= 0) g.samples[f].push(v);
  }
  if (
    ["sdk-run", "sdk-model-calls"].includes(row.source) &&
    Number.isSafeInteger(row.inputTokens) &&
    row.inputTokens > 0 &&
    Number.isSafeInteger(row.cacheReadTokens) &&
    row.cacheReadTokens >= 0
  ) {
    g.read += row.cacheReadTokens;
    g.input += row.inputTokens;
    g.reported++;
  }
}
if (!groups.size) {
  console.error("No cursor-sdk-usage performance records found.");
  process.exitCode = 1;
}
for (const [group, g] of groups) {
  /** @type {Record<string, {n: number, p50: number | null, p95: number | null}>} */
  const timings = {};
  for (const [name, values] of Object.entries(
    /** @type {Record<string, number[]>} */ (g.samples),
  )) {
    values.sort((a, b) => a - b);
    /** @param {number} p */
    const quantile = (p) =>
      values.length
        ? Number(values[Math.ceil(p * values.length) - 1]?.toFixed(3))
        : null;
    timings[name] = {
      n: values.length,
      p50: quantile(0.5),
      p95: quantile(0.95),
    };
  }
  console.log(
    JSON.stringify({
      group,
      attempts: g.attempts,
      quietTimeouts: g.quietTimeouts,
      callbackWaits: g.callbackWaits,
      peakModelCallInput: g.peakModelCallInput,
      recoveries: g.recoveries,
      batches: g.batches,
      toolCalls: g.toolCalls,
      observedModelCalls: g.observedModelCalls,
      reported: g.reported,
      cacheReadRatio: g.input ? g.read / g.input : null,
      timings,
    }),
  );
}
