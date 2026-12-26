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
    textAgentIdleMs: 300000,
    toolResultLimit: 16384,
    maxBatch: 8,
    maxCalls: 32,
    maxRollovers: 3,
    preambleQuietMs: 1000,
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
  ["MAX_CALLS", "maxCalls", 1, 64],
  ["MAX_ROLLOVERS", "maxRollovers", 0, 16],
  ["MAX_BATCH", "maxBatch", 1, 16],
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
    expect(read(value)).toBe(DEFAULT_CONFIG[field]);
});
it("caps the batch to the run budget", () => {
  expect(
    readConfig({ PI_CURSOR_SDK_MAX_BATCH: "16", PI_CURSOR_SDK_MAX_CALLS: "3" }),
  ).toMatchObject({ maxBatch: 3, maxCalls: 3 });
});
