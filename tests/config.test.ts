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
    compactToolDefinitions: false,
    reuseTextAgent: true,
    stablePrefix: false,
    runLimits: false,
    payloadMetrics: false,
    trace: false,
    splitUsage: true,
    summaryThinking: "inherit",
    summaryTargetChars: 6000,
    textAgentIdleMs: 300000,
    toolResultLimit: 4096,
    maxBatch: null,
    rolloverAt: 32,
    maxCalls: 64,
    maxRollovers: 3,
    preambleQuietMs: 1000,
    mcpWaitMs: 6000,
    cleanupTimeoutMs: 5000,
  });
});

it.each([
  ["TEXT_AGENT_IDLE_MS", "textAgentIdleMs", 1000, 3600000],
  ["TOOL_RESULT_LIMIT", "toolResultLimit", 1024, 262144],
  ["SUMMARY_TARGET_CHARS", "summaryTargetChars", 1000, 32000],
  ["MAX_CALLS", "maxCalls", 1, 64, 32],
  ["MAX_ROLLOVERS", "maxRollovers", 0, 16],
  ["MAX_BATCH", "maxBatch", 1, 64, 8],
  ["ROLLOVER_AT", "rolloverAt", 1, 64],
  ["MCP_WAIT_MS", "mcpWaitMs", 250, 10000],
  ["PREAMBLE_QUIET_MS", "preambleQuietMs", 100, 5000],
  ["CLEANUP_TIMEOUT_MS", "cleanupTimeoutMs", 1000, 30000],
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
])(
  "reserves half of a %i-call Run without capping batches",
  (maxCalls, rolloverAt) => {
    expect(read({ MAX_CALLS: String(maxCalls) }).config).toMatchObject({
      maxCalls,
      rolloverAt,
      maxBatch: null,
    });
  },
);

const paired = { MAX_BATCH: "8", MAX_CALLS: "32" };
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
      COMPACT_TOOL_DEFINITIONS: "1",
      TRIM_TOOL_RESULTS: "0",
      REUSE_TEXT_AGENT: "0",
      STABLE_PROMPT_PREFIX: "1",
      RUN_LIMITS: "1",
      TRACE: "1",
      SPLIT_USAGE: "0",
      PAYLOAD_METRICS: "1",
    },
    {
      parkTool: "0",
      compactToolDefinitions: true,
      trimToolResults: false,
      reuseTextAgent: false,
      stablePrefix: true,
      runLimits: true,
      trace: true,
      splitUsage: false,
      payloadMetrics: true,
    },
  ],
  [
    "only recognized invalid settings, with conservative fallbacks",
    {
      PARK_TOOL: "invalid",
      REUSE_TEXT_AGENT: "yes",
      SUMMARY_THINKING: "high",
      TRACE: "true",
      MAX_BATCH: "0",
      MAX_CALLS: "1e2",
      UNKNOWN: "not a setting",
    },
    {
      parkTool: "0",
      reuseTextAgent: false,
      summaryThinking: "inherit",
      trace: false,
      maxBatch: 8,
      maxCalls: 32,
    },
    [
      "MAX_BATCH",
      "MAX_CALLS",
      "PARK_TOOL",
      "REUSE_TEXT_AGENT",
      "SUMMARY_THINKING",
      "TRACE",
    ],
  ],
  [
    "batch and rollover settings clamped to the hard Run limit",
    { MAX_BATCH: "16", MAX_CALLS: "3", ROLLOVER_AT: "48" },
    { maxBatch: 3, maxCalls: 3, rolloverAt: 3 },
  ],
  [
    "a batch cap with the default Run limits",
    { MAX_BATCH: "8" },
    { maxBatch: 8, rolloverAt: 32, maxCalls: 64 },
  ],
  ["a full-batch reserve for paired limits", paired, { rolloverAt: 25 }],
  [
    "the paired-limit reserve despite an invalid override",
    { ...paired, ROLLOVER_AT: "bad" },
    { rolloverAt: 25 },
    ["ROLLOVER_AT"],
  ],
  [
    "a rollover override of the paired-limit reserve",
    { ...paired, ROLLOVER_AT: "30" },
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
