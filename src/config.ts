export interface BridgeConfig {
  parkTool: "0" | "1" | "multi";
  compactToolDefinitions: boolean;
  trimToolResults: boolean;
  reuseTextAgent: boolean;
  stablePrefix: boolean;
  runLimits: boolean;
  payloadMetrics: boolean;
  trace: boolean;
  textAgentIdleMs: number;
  toolResultLimit: number;
  maxBatch: number;
  maxCalls: number;
  maxRollovers: number;
  preambleQuietMs: number;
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
  textAgentIdleMs: 300_000,
  toolResultLimit: 16_384,
  maxBatch: 8,
  maxCalls: 32,
  maxRollovers: 3,
  preambleQuietMs: 1_000,
  cleanupTimeoutMs: 5_000,
});

// Read once per extension instance. Never log environment values or credentials.
export function readConfig(
  env: NodeJS.ProcessEnv = process.env,
): Readonly<BridgeConfig> {
  const get = (name: string) => env[`PI_CURSOR_SDK_${name}`];
  const flag = (name: string, fallback: boolean) => {
    const raw = get(name);
    return raw === undefined ? fallback : raw === "1";
  };
  const integer = (
    name: string,
    fallback: number,
    min: number,
    max: number,
  ) => {
    const raw = get(name);
    if (raw === undefined || !/^\d+$/.test(raw)) return fallback;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
  };
  const d = DEFAULT_CONFIG;
  const mode = get("PARK_TOOL") ?? d.parkTool;
  const maxCalls = integer("MAX_CALLS", d.maxCalls, 1, 64);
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
    maxBatch: Math.min(maxCalls, integer("MAX_BATCH", d.maxBatch, 1, 16)),
    maxCalls,
    maxRollovers: integer("MAX_ROLLOVERS", d.maxRollovers, 0, 16),
    preambleQuietMs: integer("PREAMBLE_QUIET_MS", d.preambleQuietMs, 100, 5000),
    cleanupTimeoutMs: integer(
      "CLEANUP_TIMEOUT_MS",
      d.cleanupTimeoutMs,
      1000,
      30000,
    ),
  });
}
