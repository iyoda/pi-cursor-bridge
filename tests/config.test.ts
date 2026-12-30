import { expect, it, onTestFinished } from "vitest";
import {
  DEFAULT_CONFIG,
  readConfig,
  type BridgeConfig,
} from "../src/config.js";

function read(settings: Record<string, string | undefined>) {
  const env = Object.entries(settings).map(([name, value]) => [
    `PI_CURSOR_SDK_${name}`,
    value,
  ]);
  const invalid: string[] = [];
  const unknown: string[] = [];
  const config = readConfig(
    Object.fromEntries(env),
    (name) => invalid.push(name),
    (name) => unknown.push(name),
  );
  return { config, invalid: invalid.sort(), unknown };
}

it("uses a frozen snapshot of only supported settings", () => {
  const env: NodeJS.ProcessEnv = { CURSOR_API_KEY: "not part of config" };
  const config = readConfig(env);
  env.PI_CURSOR_SDK_TRIM_TOOL_RESULTS = "0";
  expect(Object.isFrozen(config)).toBe(true);
  expect(config).toEqual(DEFAULT_CONFIG);
  expect(config).toEqual({
    parkTool: "multi",
    trimToolResults: true,
    payloadMetrics: false,
    trace: false,
    splitUsage: true,
    summaryThinking: "inherit",
    summaryTargetChars: 6000,
    toolResultLimit: 4096,
    rolloverAt: 32,
    maxCalls: 64,
    maxRollovers: 3,
    mcpWaitMs: 6000,
  });
});

it.each([
  ["TOOL_RESULT_LIMIT", "toolResultLimit", 1024, 262144],
  ["SUMMARY_TARGET_CHARS", "summaryTargetChars", 1000, 32000],
  ["MAX_CALLS", "maxCalls", 1, 64, 32],
  ["MAX_ROLLOVERS", "maxRollovers", 0, 16],
  ["ROLLOVER_AT", "rolloverAt", 1, 64],
  ["MCP_WAIT_MS", "mcpWaitMs", 250, 10000],
] as const)(
  "validates decimal %s independently",
  (name, field, min, max, fallback?: number) => {
    for (const n of [min, max])
      expect(read({ [name]: String(n) })).toMatchObject({
        config: { [field]: n },
        invalid: [],
        unknown: [],
      });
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
      expect(read({ [name]: value }), value).toMatchObject({
        config: { [field]: fallback ?? DEFAULT_CONFIG[field] },
        invalid: [name],
        unknown: [],
      });
  },
);

it.each([
  [
    "linux",
    ["pi_cursor_sdk_payload_metrics", "PI_CURSOR_SDK_OLD", "pi_cursor_sdk_old"],
  ],
  ["win32", ["PI_CURSOR_SDK_OLD", "pi_cursor_sdk_old"]],
])("reports every setting without effect on %s", (platform, expected) => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  onTestFinished(() => {
    Object.defineProperty(process, "platform", original);
  });
  Object.defineProperty(process, "platform", { ...original, value: platform });
  const unknown: string[] = [];
  const env = Object.fromEntries(
    [
      "PI_CURSOR_SDK_MAX_CALLS",
      "pi_cursor_sdk_payload_metrics",
      "PI_CURSOR_SDK_OLD",
      "pi_cursor_sdk_old",
      "PI_CURSOR_SDK_OLD\nWarning: forged",
      "CURSOR_API_KEY",
      "MY_PI_CURSOR_SDK_OLD",
    ].map((name) => [name, "1"]),
  );
  readConfig(env, undefined, (name) => unknown.push(name));
  expect(unknown).toEqual(expected);
});

it.each([
  [64, 32],
  [3, 2],
  [1, 1],
])("reserves half of a %i-call Run", (maxCalls, rolloverAt) => {
  expect(read({ MAX_CALLS: String(maxCalls) }).config).toMatchObject({
    maxCalls,
    rolloverAt,
  });
});

it.each<
  [
    rule: string,
    settings: Record<string, string>,
    config: Partial<BridgeConfig>,
    invalid?: string[],
  ]
>([
  [
    "individual overrides and diagnostic flags",
    {
      PARK_TOOL: "0",
      TRIM_TOOL_RESULTS: "0",
      TRACE: "1",
      SPLIT_USAGE: "0",
      PAYLOAD_METRICS: "1",
    },
    {
      parkTool: "0",
      trimToolResults: false,
      trace: true,
      splitUsage: false,
      payloadMetrics: true,
    },
  ],
  [
    "only recognized invalid settings, with conservative fallbacks",
    {
      PARK_TOOL: "1",
      SUMMARY_THINKING: "high",
      TRACE: "true",
      MAX_CALLS: "1e2",
      UNKNOWN: "not a setting",
    },
    {
      parkTool: "0",
      summaryThinking: "inherit",
      trace: false,
      maxCalls: 32,
    },
    ["MAX_CALLS", "PARK_TOOL", "SUMMARY_THINKING", "TRACE"],
  ],
  [
    "a rollover setting clamped to the hard Run limit",
    { MAX_CALLS: "3", ROLLOVER_AT: "48" },
    { maxCalls: 3, rolloverAt: 3 },
  ],
  [
    "the automatic threshold despite an invalid override",
    { MAX_CALLS: "32", ROLLOVER_AT: "bad" },
    { rolloverAt: 16 },
    ["ROLLOVER_AT"],
  ],
  [
    "a rollover override of the automatic threshold",
    { MAX_CALLS: "32", ROLLOVER_AT: "30" },
    { rolloverAt: 30 },
  ],
])("reads %s", (_, settings, config, invalid = []) => {
  expect(read(settings)).toMatchObject({
    config,
    invalid,
    unknown: "UNKNOWN" in settings ? ["PI_CURSOR_SDK_UNKNOWN"] : [],
  });
});

it("accepts 0 as no summary target", () => {
  expect(read({ SUMMARY_TARGET_CHARS: "0" })).toMatchObject({
    config: { summaryTargetChars: 0 },
    invalid: [],
  });
});

it.each([undefined, "inherit", "off", "minimal", "low", "medium"])(
  "accepts summary Thinking %s",
  (level) => {
    expect(read({ SUMMARY_THINKING: level })).toMatchObject({
      config: { summaryThinking: level ?? "inherit" },
      invalid: [],
    });
  },
);
