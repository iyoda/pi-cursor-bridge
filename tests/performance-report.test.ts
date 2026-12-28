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
        recovery: "private-unknown-field",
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
  });
});

it("distinguishes zero input from missing usage and excludes zero-input reads from the ratio", () => {
  const row = (recovery: string, inputTokens?: number) =>
    JSON.stringify({
      event: "cursor-sdk-usage",
      source: "sdk-run",
      performance: {},
      recovery,
      inputTokens,
      cacheReadTokens: 10,
      outputTokens: 3,
    });
  const input = [
    row("steer", 0),
    row("compaction"),
    row("rollover", 0),
    row("rollover", 40),
  ].join("\n");
  const report = execFileSync(
    process.execPath,
    ["scripts/performance-report.mjs"],
    { input, encoding: "utf8" },
  );
  expect(
    report
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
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
  const row = (attrs: object) =>
    JSON.stringify({
      event: "cursor-sdk-usage",
      mode: "PRIVATE",
      attemptId: "PRIVATE",
      source: "sdk-run",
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
    });
  const input = [
    row({ summary: true, summaryKind: "compaction" }),
    row({ summary: true, summaryKind: "compaction" }),
    row({ summary: true, summaryKind: "branch" }),
    row({ summary: true, summaryKind: "PRIVATE" }),
    row({ recovery: "rollover" }),
    row({ recovery: "steer" }),
    row({ recovery: "compaction" }),
    row({ recovery: "tool-change" }),
    row({}),
    row({
      sendMode: "delta",
      performance: { promptBytes: 0, agentCreateMs: null },
    }),
    row({ event: "cursor-sdk-send", promptBytes: 400 }),
  ].join("\n");
  const result = execFileSync(
    process.execPath,
    ["scripts/performance-report.mjs"],
    { input, encoding: "utf8" },
  );
  expect(result).not.toContain("PRIVATE");
  const groups = result
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(groups.map((g) => g.group)).toEqual([
    "live:compaction-summary",
    "live:branch-summary",
    "live:summary",
    "live:rollover",
    "live:steer",
    "live:compaction",
    "live:tool-change",
    "live:park",
    "live:delta",
  ]);
  expect(groups[0]).toMatchObject({
    attempts: 2,
    agentCreations: 2,
    byteSamples: 2,
    promptBytes: 800,
    totalMs: 27,
    inputTokens: 120,
    outputTokens: 20,
    timings: { totalMs: { n: 2, p50: 13.5, p95: 13.5 } },
  });
  expect(groups[3]).toMatchObject({
    attempts: 1,
    recoveries: { rollover: 1 },
    parks: 2,
  });
  expect(groups[7]).toMatchObject({
    timings: { callbackWaitMs: { n: 2, p50: 5, p95: 20 } },
  });
  expect(groups[8]).toMatchObject({
    attempts: 1,
    agentCreations: 0,
    promptBytes: 0,
    totalMs: null,
  });
});
