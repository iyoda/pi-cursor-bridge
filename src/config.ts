const integerIn = (min: number, max: number) => (raw: string) => {
  const n = Number(raw);
  return /^\d+$/.test(raw) && n >= min && n <= max ? n : undefined;
};

export function readConfig(
  env: NodeJS.ProcessEnv = process.env,
  onInvalid?: (name: string) => void,
  onUnknown?: (name: string) => void,
) {
  const known = new Set<string>();
  function read<T>(
    name: string,
    fallback: T,
    parse: (raw: string) => T | undefined,
    invalid = fallback,
  ): T {
    known.add(`PI_CURSOR_SDK_${name}`);
    const raw = env[`PI_CURSOR_SDK_${name}`];
    if (raw === undefined) return fallback;
    const value = parse(raw);
    if (value === undefined) onInvalid?.(name);
    return value ?? invalid;
  }
  const flag = (name: string, fallback: boolean) =>
    read(
      name,
      fallback,
      (raw) => (raw === "1" ? true : raw === "0" ? false : undefined),
      false,
    );
  const oneOf = <T extends string>(
    name: string,
    values: readonly [T, ...T[]],
    invalid?: T,
  ) => read(name, values[0], (raw) => values.find((v) => v === raw), invalid);

  const parkTool = oneOf("PARK_TOOL", ["multi", "1", "0"], "0");
  const summaryThinking = oneOf("SUMMARY_THINKING", [
    "inherit",
    "off",
    "minimal",
    "low",
    "medium",
  ]);
  const maxCalls = read("MAX_CALLS", 64, integerIn(1, 64), 32);
  const config = Object.freeze({
    parkTool,
    trimToolResults: flag("TRIM_TOOL_RESULTS", true),
    reuseTextAgent: flag("REUSE_TEXT_AGENT", true),
    payloadMetrics: flag("PAYLOAD_METRICS", false),
    trace: flag("TRACE", false),
    splitUsage: flag("SPLIT_USAGE", true),
    summaryThinking,
    summaryTargetChars: read("SUMMARY_TARGET_CHARS", 6000, (raw) =>
      raw === "0" ? 0 : integerIn(1000, 32000)(raw),
    ),
    textAgentIdleMs: read(
      "TEXT_AGENT_IDLE_MS",
      300_000,
      integerIn(1000, 3_600_000),
    ),
    toolResultLimit: read("TOOL_RESULT_LIMIT", 4096, integerIn(1024, 262_144)),
    rolloverAt: Math.min(
      maxCalls,
      read("ROLLOVER_AT", Math.ceil(maxCalls / 2), integerIn(1, 64)),
    ),
    maxCalls,
    maxRollovers: read("MAX_ROLLOVERS", 3, integerIn(0, 16)),
    mcpWaitMs: read("MCP_WAIT_MS", 6000, integerIn(250, 10_000)),
  });
  const isKnown = (name: string) =>
    known.has(process.platform === "win32" ? name.toUpperCase() : name);
  for (const name of Object.keys(env))
    if (/^PI_CURSOR_SDK_\w+$/i.test(name) && !isKnown(name)) onUnknown?.(name);
  return config;
}

export type BridgeConfig = ReturnType<typeof readConfig>;
export const DEFAULT_CONFIG = readConfig({});
