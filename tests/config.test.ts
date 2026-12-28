import { expect, it } from "vitest";
import { DEFAULT_CONFIG, readConfig } from "../src/config.js";

it("uses a frozen snapshot of only supported settings", () => {
  const env: NodeJS.ProcessEnv = { CURSOR_API_KEY: "not part of config" };
  const config = readConfig(env);
  env.PI_CURSOR_SDK_TRIM_TOOL_RESULTS = "0";
  expect(Object.isFrozen(config)).toBe(true);
  expect(config).toEqual(DEFAULT_CONFIG);
  expect(config).toEqual({
    parkTool: "multi",
    trimToolResults: true,
    compactToolDefinitions: true,
    reuseTextAgent: true,
    stablePrefix: false,
    runLimits: false,
    payloadMetrics: false,
    trace: false,
    splitUsage: true,
    summaryThinking: "inherit",
    summaryTargetChars: 6000,
    textAgentIdleMs: 300000,
    toolResultLimit: 16384,
    maxBatch: null,
    rolloverAt: 32,
    maxCalls: 64,
    maxRollovers: 3,
    preambleQuietMs: 1000,
    mcpWaitMs: 6000,
    cleanupTimeoutMs: 5000,
  });
});

it("honors individual opt-outs and explicit diagnostic flags", () => {
  expect(
    readConfig({
      PI_CURSOR_SDK_PARK_TOOL: "0",
      PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS: "0",
      PI_CURSOR_SDK_TRIM_TOOL_RESULTS: "0",
      PI_CURSOR_SDK_REUSE_TEXT_AGENT: "0",
      PI_CURSOR_SDK_STABLE_PROMPT_PREFIX: "1",
      PI_CURSOR_SDK_RUN_LIMITS: "1",
      PI_CURSOR_SDK_TRACE: "1",
      PI_CURSOR_SDK_SPLIT_USAGE: "0",
      PI_CURSOR_SDK_PAYLOAD_METRICS: "1",
    }),
  ).toMatchObject({
    parkTool: "0",
    compactToolDefinitions: false,
    trimToolResults: false,
    reuseTextAgent: false,
    stablePrefix: true,
    runLimits: true,
    trace: true,
    splitUsage: false,
    payloadMetrics: true,
  });
  expect(
    readConfig({
      PI_CURSOR_SDK_TRACE: "true",
      PI_CURSOR_SDK_PARK_TOOL: "unknown",
      PI_CURSOR_SDK_REUSE_TEXT_AGENT: "yes",
    }),
  ).toMatchObject({ trace: false, parkTool: "0", reuseTextAgent: false });
});
it.each([
  ["TEXT_AGENT_IDLE_MS", "textAgentIdleMs", 1000, 3600000],
  ["TOOL_RESULT_LIMIT", "toolResultLimit", 1024, 262144],
  ["SUMMARY_TARGET_CHARS", "summaryTargetChars", 1000, 32000],
  ["MAX_CALLS", "maxCalls", 1, 64],
  ["MAX_ROLLOVERS", "maxRollovers", 0, 16],
  ["MAX_BATCH", "maxBatch", 1, 64],
  ["ROLLOVER_AT", "rolloverAt", 1, 64],
  ["MCP_WAIT_MS", "mcpWaitMs", 250, 10000],
  ["PREAMBLE_QUIET_MS", "preambleQuietMs", 100, 5000],
  ["CLEANUP_TIMEOUT_MS", "cleanupTimeoutMs", 1000, 30000],
] as const)("validates decimal %s independently", (name, field, min, max) => {
  const read = (value: string) =>
    readConfig({ [`PI_CURSOR_SDK_${name}`]: value })[field];
  for (const n of [min, max]) expect(read(String(n))).toBe(n);
  for (const value of [
    "",
    String(min - 1),
    String(max + 1),
    " 2",
    "1.5",
    "-1",
    "1e3",
    "0x400",
    "20ms",
    "999999999999999999999",
  ])
    expect(read(value)).toBe(
      field === "maxBatch"
        ? 8
        : field === "maxCalls"
          ? 32
          : DEFAULT_CONFIG[field],
    );
});
it("clamps explicit batch and rollover settings to the hard Run limit", () => {
  expect(
    readConfig({
      PI_CURSOR_SDK_MAX_BATCH: "16",
      PI_CURSOR_SDK_MAX_CALLS: "3",
      PI_CURSOR_SDK_ROLLOVER_AT: "48",
    }),
  ).toMatchObject({ maxBatch: 3, maxCalls: 3, rolloverAt: 3 });
});

it("derives headroom without imposing a batch cap", () => {
  expect(readConfig({ PI_CURSOR_SDK_MAX_CALLS: "4" })).toMatchObject({
    maxBatch: null,
    rolloverAt: 2,
    maxCalls: 4,
  });
  expect(readConfig({ PI_CURSOR_SDK_MAX_BATCH: "8" })).toMatchObject({
    maxBatch: 8,
    rolloverAt: 32,
    maxCalls: 64,
  });
});

it.each([
  [64, 32],
  [32, 16],
  [16, 8],
  [8, 4],
  [3, 2],
  [1, 1],
])("reserves half of a %i-call Run unless overridden", (hard, soft) => {
  expect(readConfig({ PI_CURSOR_SDK_MAX_CALLS: String(hard) })).toMatchObject({
    maxCalls: hard,
    rolloverAt: soft,
    maxBatch: null,
  });
});
it("retains the previous full-batch reserve for paired limits, unless overridden", () => {
  const caps = { PI_CURSOR_SDK_MAX_BATCH: "8", PI_CURSOR_SDK_MAX_CALLS: "32" };
  expect(readConfig(caps).rolloverAt).toBe(25);
  expect(
    readConfig({ ...caps, PI_CURSOR_SDK_ROLLOVER_AT: "bad" }).rolloverAt,
  ).toBe(25);
  expect(
    readConfig({ ...caps, PI_CURSOR_SDK_ROLLOVER_AT: "30" }).rolloverAt,
  ).toBe(30);
});

it("reports only recognized invalid setting names and keeps conservative fallbacks", () => {
  const invalid: string[] = [];
  const config = readConfig(
    {
      PI_CURSOR_SDK_PARK_TOOL: "invalid",
      PI_CURSOR_SDK_SUMMARY_THINKING: "high",
      PI_CURSOR_SDK_TRACE: "yes",
      PI_CURSOR_SDK_MAX_BATCH: "0",
      PI_CURSOR_SDK_MAX_CALLS: "1e2",
      PI_CURSOR_SDK_UNKNOWN: "not a setting",
      CURSOR_API_KEY: "private",
    },
    (name) => invalid.push(name),
  );
  expect(invalid.sort()).toEqual([
    "MAX_BATCH",
    "MAX_CALLS",
    "PARK_TOOL",
    "SUMMARY_THINKING",
    "TRACE",
  ]);
  expect(config).toMatchObject({
    parkTool: "0",
    summaryThinking: "inherit",
    trace: false,
    maxBatch: 8,
    maxCalls: 32,
  });
  const valid = readConfig(
    {
      PI_CURSOR_SDK_PARK_TOOL: "0",
      PI_CURSOR_SDK_MAX_CALLS: "2",
      PI_CURSOR_SDK_MAX_BATCH: "8",
      PI_CURSOR_SDK_TRACE: "0",
    },
    () => {
      throw Error("Unexpected warning");
    },
  );
  expect(valid.maxBatch).toBe(2);
  for (const level of [
    undefined,
    "inherit",
    "off",
    "minimal",
    "low",
    "medium",
  ]) {
    const config = readConfig({ PI_CURSOR_SDK_SUMMARY_THINKING: level }, () => {
      throw Error("Unexpected summary Thinking warning");
    });
    expect(config.summaryThinking).toBe(level ?? "inherit");
  }
});
