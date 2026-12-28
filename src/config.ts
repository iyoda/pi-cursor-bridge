import { automaticThreshold, type RunCapacity } from "./run-capacity.js";

export interface BridgeConfig extends RunCapacity {
  parkTool: "0" | "1" | "multi";
  compactToolDefinitions: boolean;
  trimToolResults: boolean;
  reuseTextAgent: boolean;
  stablePrefix: boolean;
  runLimits: boolean;
  payloadMetrics: boolean;
  trace: boolean;
  splitUsage: boolean;
  summaryThinking: "inherit" | "off" | "minimal" | "low" | "medium";
  summaryTargetChars: number;
  textAgentIdleMs: number;
  toolResultLimit: number;
  maxRollovers: number;
  preambleQuietMs: number;
  mcpWaitMs: number;
  cleanupTimeoutMs: number;
}
export const DEFAULT_CONFIG: Readonly<BridgeConfig> = Object.freeze({
  parkTool: "multi",
  compactToolDefinitions: true,
  trimToolResults: true,
  reuseTextAgent: true,
  stablePrefix: false,
  runLimits: false,
  payloadMetrics: false,
  trace: false,
  splitUsage: true,
  summaryThinking: "inherit",
  summaryTargetChars: 6000,
  textAgentIdleMs: 300_000,
  toolResultLimit: 16_384,
  maxBatch: null,
  rolloverAt: 32,
  maxCalls: 64,
  maxRollovers: 3,
  preambleQuietMs: 1_000,
  mcpWaitMs: 6_000,
  cleanupTimeoutMs: 5_000,
});

// Read once per extension instance. Never log environment values or credentials.
export function readConfig(
  env: NodeJS.ProcessEnv = process.env,
  onInvalid?: (name: string) => void,
): Readonly<BridgeConfig> {
  const get = (name: string) => env[`PI_CURSOR_SDK_${name}`];
  const flag = (name: string, fallback: boolean) => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    if (raw !== "0" && raw !== "1") onInvalid?.(name);
    return raw === "1";
  };
  const integer = (
    name: string,
    fallback: number,
    min: number,
    max: number,
  ): number => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (/^\d+$/.test(raw) && Number.isSafeInteger(n) && n >= min && n <= max)
      return n;
    onInvalid?.(name);
    return fallback;
  };
  const d = DEFAULT_CONFIG;
  const mode = get("PARK_TOOL") ?? d.parkTool;
  if (mode !== "multi" && mode !== "1" && mode !== "0")
    onInvalid?.("PARK_TOOL");
  const thinking = get("SUMMARY_THINKING") ?? d.summaryThinking;
  const summaryThinking =
    thinking === "off" ||
    thinking === "minimal" ||
    thinking === "low" ||
    thinking === "medium"
      ? thinking
      : d.summaryThinking;
  if (thinking !== summaryThinking) onInvalid?.("SUMMARY_THINKING");
  // Never turn a malformed explicit safety limit into the wider new default.
  const explicitRun = get("MAX_CALLS") !== undefined;
  const maxCalls = explicitRun ? integer("MAX_CALLS", 32, 1, 64) : d.maxCalls;
  const maxBatch =
    get("MAX_BATCH") === undefined
      ? null
      : Math.min(maxCalls, integer("MAX_BATCH", 8, 1, 64));
  const threshold = explicitRun
    ? automaticThreshold(maxCalls, maxBatch)
    : d.rolloverAt;
  return Object.freeze({
    parkTool: mode === "multi" || mode === "1" ? mode : "0",
    compactToolDefinitions: flag(
      "COMPACT_TOOL_DEFINITIONS",
      d.compactToolDefinitions,
    ),
    trimToolResults: flag("TRIM_TOOL_RESULTS", d.trimToolResults),
    reuseTextAgent: flag("REUSE_TEXT_AGENT", d.reuseTextAgent),
    stablePrefix: flag("STABLE_PROMPT_PREFIX", d.stablePrefix),
    runLimits: flag("RUN_LIMITS", d.runLimits),
    payloadMetrics: flag("PAYLOAD_METRICS", d.payloadMetrics),
    trace: flag("TRACE", d.trace),
    splitUsage: flag("SPLIT_USAGE", d.splitUsage),
    summaryThinking,
    summaryTargetChars:
      get("SUMMARY_TARGET_CHARS") === "0"
        ? 0
        : integer("SUMMARY_TARGET_CHARS", d.summaryTargetChars, 1000, 32000),
    textAgentIdleMs: integer(
      "TEXT_AGENT_IDLE_MS",
      d.textAgentIdleMs,
      1000,
      3600000,
    ),
    toolResultLimit: integer(
      "TOOL_RESULT_LIMIT",
      d.toolResultLimit,
      1024,
      262144,
    ),
    maxBatch,
    rolloverAt: Math.min(maxCalls, integer("ROLLOVER_AT", threshold, 1, 64)),
    maxCalls,
    maxRollovers: integer("MAX_ROLLOVERS", d.maxRollovers, 0, 16),
    preambleQuietMs: integer("PREAMBLE_QUIET_MS", d.preambleQuietMs, 100, 5000),
    mcpWaitMs: integer("MCP_WAIT_MS", d.mcpWaitMs, 250, 10_000),
    cleanupTimeoutMs: integer(
      "CLEANUP_TIMEOUT_MS",
      d.cleanupTimeoutMs,
      1000,
      30000,
    ),
  });
}
