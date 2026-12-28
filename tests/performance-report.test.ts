import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

function report(rows: object[], ...noise: string[]) {
  const lines = rows.map((row) =>
    JSON.stringify({ event: "cursor-sdk-usage", source: "sdk-run", ...row }),
  );
  const output = execFileSync(
    process.execPath,
    ["scripts/performance-report.mjs"],
    { input: [...noise, ...lines].join("\n"), encoding: "utf8" },
  );
  expect(output).not.toContain("PRIVATE");
  return output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

it("weights SDK cache reads by input, omits missing samples and ignores unrelated stderr", () => {
  const rows = [
    ["sdk-run", 20, 10, 3],
    ["sdk-model-calls", 80, 10, 9],
    ["estimate", 150, 0, null],
  ].map(([source, inputTokens, cacheReadTokens, firstTextMs]) => ({
    recovery: "PRIVATE",
    source,
    inputTokens,
    cacheReadTokens,
    firstTextMs,
    performance: {
      observedModelCalls: source === "sdk-run" ? 3 : 1,
      callbackWaits: 1,
      peakModelCallInput: source === "estimate" ? "PRIVATE" : inputTokens,
      toolCalls: 1,
      batches: 1,
    },
  }));
  expect(report(rows, "unrelated stderr")).toMatchObject([
    {
      group: "live:full-replay",
      promptBytes: null,
      totalMs: null,
      outputTokens: null,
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
    },
  ]);
});

it("distinguishes zero input from missing usage and excludes zero-input reads from the ratio", () => {
  const row = (recovery: string, inputTokens?: number) => ({
    performance: {},
    recovery,
    inputTokens,
    cacheReadTokens: 10,
    outputTokens: 3,
  });
  expect(
    report([
      row("steer", 0),
      row("compaction"),
      row("rollover", 0),
      row("rollover", 40),
    ]),
  ).toMatchObject([
    {
      group: "live:steer",
      reported: 1,
      inputTokens: 0,
      outputTokens: 3,
      cacheReadRatio: null,
    },
    {
      group: "live:compaction",
      reported: 0,
      inputTokens: null,
      outputTokens: null,
      cacheReadRatio: null,
    },
    {
      group: "live:rollover",
      reported: 2,
      inputTokens: 40,
      outputTokens: 6,
      cacheReadRatio: 0.25,
    },
  ]);
});

it("separates Pi summaries, recoveries, parked attempts and text reuse without leaking arbitrary labels", () => {
  const groups = report(
    [
      { summary: true, summaryKind: "compaction" },
      { summary: true, summaryKind: "compaction" },
      { summary: true, summaryKind: "branch" },
      { summary: true, summaryKind: "PRIVATE" },
      { recovery: "rollover" },
      { recovery: "steer" },
      { recovery: "compaction" },
      { recovery: "tool-change" },
      {},
      {
        sendMode: "delta",
        performance: { promptBytes: 0, agentCreateMs: null },
      },
      { event: "cursor-sdk-send", promptBytes: 400 },
    ].map((attrs) => ({
      mode: "PRIVATE",
      attemptId: "PRIVATE",
      inputTokens: 60,
      cacheReadTokens: 2,
      outputTokens: 10,
      performance: {
        totalMs: 13.5,
        promptBytes: 400,
        agentCreateMs: 1,
        callbackWaitMs: [5, 20, -1, "PRIVATE"],
        parks: 2,
      },
      ...attrs,
    })),
  );
  expect(groups).toMatchObject([
    {
      group: "live:compaction-summary",
      attempts: 2,
      agentCreations: 2,
      byteSamples: 2,
      promptBytes: 800,
      totalMs: 27,
      inputTokens: 120,
      outputTokens: 20,
      timings: { totalMs: { n: 2, p50: 13.5, p95: 13.5 } },
    },
    { group: "live:branch-summary" },
    { group: "live:summary" },
    {
      group: "live:rollover",
      attempts: 1,
      recoveries: { rollover: 1 },
      parks: 2,
    },
    { group: "live:steer" },
    { group: "live:compaction" },
    { group: "live:tool-change" },
    {
      group: "live:park",
      timings: { callbackWaitMs: { n: 2, p50: 5, p95: 20 } },
    },
    {
      group: "live:delta",
      attempts: 1,
      agentCreations: 0,
      promptBytes: 0,
      totalMs: null,
    },
  ]);
});
