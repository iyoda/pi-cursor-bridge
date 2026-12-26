import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
it("weights SDK cache reads by input, omits missing samples and ignores unrelated stderr", () => {
  const input = [
    "unrelated stderr",
    ...[
      ["sdk-run", 20, 10, 3],
      ["sdk-model-calls", 80, 10, 9],
      ["estimate", 150, 0, null],
    ].map(([source, inputTokens, cacheReadTokens, firstTextMs]) =>
      JSON.stringify({
        event: "cursor-sdk-usage",
        recovery:
          source === "sdk-run"
            ? "steer"
            : source === "estimate"
              ? "rollover"
              : "private-unknown-field",
        source,
        inputTokens,
        cacheReadTokens,
        firstTextMs,
        performance: {
          observedModelCalls: source === "sdk-run" ? 3 : 1,
          callbackWaits: 1,
          peakModelCallInput:
            source === "estimate" ? "private-unknown-field" : inputTokens,
          toolCalls: 1,
          batches: 1,
        },
      }),
    ),
  ].join("\n");
  const result = execFileSync(
    process.execPath,
    ["scripts/performance-report.mjs"],
    { input, encoding: "utf8" },
  );
  expect(result).not.toContain("private-unknown-field");
  expect(JSON.parse(result)).toMatchObject({
    recoveries: { steer: 1, "tool-change": 0, compaction: 0, rollover: 1 },
    attempts: 3,
    callbackWaits: 3,
    peakModelCallInput: 80,
    observedModelCalls: 5,
    toolCalls: 3,
    batches: 3,
    reported: 2,
    cacheReadRatio: 0.2,
    timings: {
      firstTextMs: { n: 2, p50: 3, p95: 9 },
      cancelMs: { n: 0, p50: null, p95: null },
    },
  });
});
