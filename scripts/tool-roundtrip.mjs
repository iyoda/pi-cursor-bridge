import assert from "node:assert/strict";
import { budgetDir, claim } from "./live-budget.mjs";
import { saveCheckpoint } from "./fake-checkpoint.mjs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const mode = process.argv[2];
const live = mode === "--live";
const variant =
  process.argv[3] === "--worker"
    ? (process.argv[4] ?? "")
    : (process.argv[3] ?? "baseline");
const rollover = variant === "rollover";
const parallelBatch = variant === "parallel";
const endurance = variant === "long-multi";
const capacityProbe = rollover || parallelBatch || endurance;
const recovery = rollover || ["steer", "tool-change"].includes(variant);
const stress = variant === "stress";
const textOnly = ["text-full", "text-default"].includes(variant);
const historical = ["tools-full", "tools-default"].includes(variant);
const compareDefaults = textOnly || historical;
assert.ok(
  ["baseline", "chain", "multi"].includes(variant) ||
    capacityProbe ||
    recovery ||
    compareDefaults ||
    (!live && stress),
);
const paired = endurance || variant === "chain" || variant === "multi";
const park =
  endurance || parallelBatch || variant === "multi" || stress || historical;
const rounds = stress ? 50 : textOnly ? 2 : 1,
  steps = endurance ? 12 : stress ? 3 : textOnly ? 0 : paired ? 2 : 1,
  width = stress || parallelBatch ? 2 : 1;
const statuses = recovery
  ? ["aborted", "finished"]
  : park || textOnly
    ? Array(rounds).fill("finished")
    : [...Array(steps).fill("tool-capture"), "finished"];
if (
  (mode !== "--live" && mode !== "--rehearse") ||
  (live && !process.env.CURSOR_API_KEY)
) {
  console.error(
    "Use --rehearse, or --live with an approved, billing-limited test CURSOR_API_KEY.",
  );
  process.exit(2);
}
if (process.argv[3] !== "--worker") {
  const root = mkdtempSync(join(tmpdir(), "pi-roundtrip-"));
  let passed = false;
  try {
    for (const dir of ["work", "tmp", "pi", "cursor"])
      mkdirSync(join(root, dir));
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), mode, "--worker", variant],
      {
        cwd: join(root, "work"),
        timeout: endurance ? 300_000 : 110_000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        env: {
          HOME: root,
          USERPROFILE: root,
          TMPDIR: join(root, "tmp"),
          TEMP: join(root, "tmp"),
          TMP: join(root, "tmp"),
          PATH: process.env.PATH,
          PI_CODING_AGENT_DIR: join(root, "pi"),
          CURSOR_DATA_DIR: join(root, "cursor"),
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
          PI_CURSOR_SDK_PAYLOAD_METRICS: "1",
          ...(live && { PI_CURSOR_PROBE_STATE: budgetDir }),
          ...(rollover && {
            PI_CURSOR_SDK_MAX_CALLS: "1",
            PI_CURSOR_SDK_MAX_ROLLOVERS: "1",
          }),
          ...(variant === "text-full" && {
            PI_CURSOR_SDK_REUSE_TEXT_AGENT: "0",
          }),
          ...(variant === "tools-full" && {
            PI_CURSOR_SDK_TRIM_TOOL_RESULTS: "0",
          }),
          ...(!stress &&
            !capacityProbe &&
            !recovery &&
            !compareDefaults && {
              PI_CURSOR_SDK_TRIM_TOOL_RESULTS: "0",
              PI_CURSOR_SDK_REUSE_TEXT_AGENT: "0",
              PI_CURSOR_SDK_PARK_TOOL: variant === "multi" ? "multi" : "0",
            }),
          CURSOR_API_KEY: live
            ? process.env.CURSOR_API_KEY
            : "offline-placeholder",
        },
      },
    );
    if (
      live &&
      result.status === 2 &&
      result.stdout?.trim() === "probe-budget-denied"
    ) {
      console.error(
        "Live authorization unavailable. Review the budget and scripts/live-budget.mjs approval before running.",
      );
      rmSync(root, { recursive: true, force: true });
      process.exit(2);
    }
    const events = (result.stderr ?? "").split("\n").flatMap((line) => {
      try {
        const e = JSON.parse(line);
        return e && ["cursor-sdk-send", "cursor-sdk-usage"].includes(e.event)
          ? [e]
          : [];
      } catch {
        return [];
      }
    });
    const sends = events.filter((e) => e.event === "cursor-sdk-send");
    const usage = events.filter((e) => e.event === "cursor-sdk-usage");
    if (capacityProbe) {
      const piTokens = Number(
        result.stdout?.match(/^probe-tokens=(\d+)$/m)?.[1],
      );
      const known = usage.filter((row) =>
        ["sdk-run", "sdk-model-calls"].includes(row.source),
      );
      const reportedTokens = known.reduce(
        (n, row) => n + Number(row.inputTokens) + Number(row.outputTokens),
        0,
      );
      const complete =
        usage.length === statuses.length && known.length === statuses.length;
      const repeated =
        rollover &&
        (result.stdout?.includes("probe-repeat=1") ||
          usage[1]?.performance?.toolCalls > 0);
      console.log(
        JSON.stringify({
          variant,
          sendCount: sends.length,
          missingReports: Math.max(0, statuses.length - known.length),
          modelCallReports: known.filter(
            (row) => row.source === "sdk-model-calls",
          ).length,
          piTokens,
          reportedTokens: known.length ? reportedTokens : null,
          usageMatches:
            complete && Number.isFinite(piTokens)
              ? piTokens === reportedTokens
              : null,
          repeated: rollover
            ? repeated
              ? true
              : usage[1]
                ? false
                : null
            : undefined,
        }),
      );
      if (repeated || !complete || piTokens !== reportedTokens)
        process.exitCode = 1;
    }
    passed =
      !process.exitCode &&
      sends.length === statuses.length &&
      usage.length === statuses.length &&
      (!recovery ||
        (sends[1].recovery === variant &&
          usage[1].recovery === variant &&
          sends[1].sendMode === "full-replay" &&
          usage[0].performance.toolCalls === 1 &&
          usage[1].performance.toolCalls === 0)) &&
      (!textOnly ||
        sends[1].sendMode ===
          (variant === "text-default" ? "delta" : "full-replay")) &&
      (!park ||
        usage.every(
          (row) =>
            Number.isFinite(row.performance?.parkMs) &&
            row.performance?.batches === steps &&
            row.performance?.toolCalls === steps * width,
        )) &&
      new Set(sends.map((e) => e.attemptId)).size === statuses.length &&
      usage.every(
        (e, i) =>
          e.attemptId === sends[i].attemptId && e.status === statuses[i],
      ) &&
      result.status === 0 &&
      !result.error &&
      !readdirSync(join(root, "tmp")).some((n) =>
        n.startsWith("pi-cursor-sdk-"),
      );
    console.log(
      `${live ? "Live" : "Offline rehearsal"}: ${passed ? `PASS (${statuses.length} SDK send${statuses.length === 1 ? "" : "s"}, ${rounds * steps * width} Pi tool execution${rounds * steps * width === 1 ? "" : "s"}, exact reply, no bridge workspace)` : "FAIL (no retry; raw SDK output withheld)"}`,
    );
    if (passed) {
      const costs = Array.from(
        result.stdout.matchAll(/^probe-cost=([0-9.e+-]+),([0-9.e+-]+)$/gm),
        (m) => [Number(m[1]), Number(m[2])],
      );
      const billed =
        costs.length === (variant === "text-default" ? 1 : statuses.length) &&
        costs.every((pair) => pair.every(Number.isFinite));
      const ms = Number(result.stdout.match(/^probe-ms=(\d+)$/m)?.[1]);
      const reported = usage.every((e) =>
        ["sdk-run", "sdk-model-calls"].includes(e.source),
      );
      /**
       * @template T
       * @param {T[]} rows
       * @param {(row: T) => unknown} fn
       */
      const sum = (rows, fn) => rows.reduce((n, e) => n + Number(fn(e)), 0);
      console.log(
        JSON.stringify({
          variant,
          roundTripMs: ms,
          ...(compareDefaults && {
            promptBytesPerSend: sends.map((e) => Number(e.promptBytes)),
            deltaSends: sends.filter((e) => e.sendMode === "delta").length,
            toolsBytes: Number(sends[0].promptBreakdown.promptToolsBytes),
            resultBytes: Number(sends[0].promptBreakdown.toolResultsBytes),
          }),
          billedAgents: costs.length,
          chargedCents: billed ? sum(costs, (p) => p[0]) : null,
          rawCostCents: billed ? sum(costs, (p) => p[1]) : null,
          observedModelCalls: sum(
            usage,
            (e) => e.performance.observedModelCalls,
          ),
          ...(!stress && {
            modelCallInputs: usage.map((e) =>
              e.performance.modelCallInputs.map(Number),
            ),
          }),
          schemaMs: Number(
            sum(usage, (e) => e.performance.schemaMs).toFixed(3),
          ),
          parkMs: park ? sum(usage, (e) => e.performance.parkMs) : null,
          quietTimeouts: usage.filter(
            (e) => e.performance.quietTimeout === true,
          ).length,
          promptBytes: sum(sends, (e) => e.promptBytes),
          agentCreateMs: Math.round(
            sum(usage, (e) => e.performance.agentCreateMs),
          ),
          ...(!stress && {
            firstTextMs: usage.map((e) =>
              e.firstTextMs === null ? null : Number(e.firstTextMs),
            ),
          }),
          input: reported ? sum(usage, (e) => e.inputTokens) : null,
          cacheRead: reported ? sum(usage, (e) => e.cacheReadTokens) : null,
          cacheWrite: reported ? sum(usage, (e) => e.cacheWriteTokens) : null,
          output: reported ? sum(usage, (e) => e.outputTokens) : null,
        }),
      );
    }
    process.exitCode = passed ? 0 : 1;
  } finally {
    if (passed || !live) rmSync(root, { recursive: true, force: true });
    else
      console.error(`Private probe directory retained after failure: ${root}`);
  }
} else {
  let release;
  if (live) {
    try {
      release = claim(process.env.PI_CURSOR_PROBE_STATE ?? budgetDir, variant);
    } catch {
      console.log("probe-budget-denied");
      process.exit(2);
    }
  }
  try {
    await probe();
  } finally {
    release?.();
  }
}

async function probe() {
  /** @param {string} pkg */
  const version = (pkg) =>
    JSON.parse(
      readFileSync(
        new URL(`../node_modules/${pkg}/package.json`, import.meta.url),
        "utf8",
      ),
    ).version;
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(
    version("@earendil-works/pi-coding-agent"),
    manifest.devDependencies["@earendil-works/pi-coding-agent"],
  );
  assert.equal(version("@cursor/sdk"), manifest.dependencies["@cursor/sdk"]);
  const { Agent } = await import("@cursor/sdk");
  const { InMemoryCredentialStore, InMemoryModelsStore, getCurrentTools } =
    await import("@earendil-works/pi-ai");
  const {
    createAgentSession,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
  } = await import("@earendil-works/pi-coding-agent");
  const { Type } = await import("typebox");
  const bundle = new URL("../dist/cursor-sdk-bridge/index.js", import.meta.url);
  /** @type {typeof import("../src/index.js")} */
  const { default: extension } = await import(bundle.href);
  const tool = "smoke_echo";
  /** @type {Set<number>} */
  const completed = new Set();
  let marker = "",
    challenge = "",
    turn = 0,
    sends = 0,
    executions = 0,
    requests = 0;
  /** @type {string[]} */
  const agents = [];
  if (live && (paired || compareDefaults || capacityProbe)) {
    const create = Agent.create.bind(Agent);
    Agent.create = async (options) => {
      assert.ok(agents.length < statuses.length);
      const agent = await create(options);
      agents.push(agent.agentId);
      return agent;
    };
  }
  const chain = Array.from({ length: steps }, () => `NEXT_${randomUUID()}`);
  /** @param {number} index */
  function chainToken(index) {
    const token = chain[index];
    assert.ok(token);
    return token;
  }
  /**
   * @param {number} step
   * @param {number} lane
   */
  const value = (step, lane) =>
    parallelBatch && lane === 0
      ? challenge
      : endurance && step < steps - 1
        ? chainToken(step)
        : stress
          ? `export const v${turn}_${step}_${lane} = ${step};\n` +
            "// synthetic fixture\n".repeat(24)
          : step === steps - 1
            ? marker
            : challenge;
  /** @param {number} step */
  const tokenFor = (step) =>
    !step ? "start" : endurance ? chainToken(step - 1) : challenge;
  function task() {
    if (parallelBatch)
      return "Call smoke_echo twice in the SAME parallel batch with step 0, lanes 0 and 1. Return only the lane 0 and lane 1 results joined by | in that order.";
    if (endurance)
      return `Call smoke_echo ${steps} times sequentially. Start with token start, then use each returned NEXT_ token exactly once. Stop at OK_ and return only that marker.`;
    if (textOnly)
      return turn === 0
        ? `Remember this synthetic marker. Reply with only the marker: ${marker}`
        : "Repeat the marker from my preceding message. Return only the marker.";
    if (historical)
      return "For this new request call smoke_echo exactly once to get a fresh marker. Return only its new result.";
    if (stress) return `Check fixture ${turn}`;
    if (paired)
      return 'Call smoke_echo with token "start". Then call it a second time using the exact token returned by the first call. Return only the second result.';
    return "Call smoke_echo exactly once. Return only its result.";
  }
  const expectedReply = () =>
    parallelBatch
      ? `${challenge}|${marker}`
      : variant === "steer"
        ? `STEERED_${marker}`
        : marker;
  if (!live) {
    const { mock } = await import("node:test");
    /** @type {{ prompt: string; answers: string[] }[]} */
    const stored = [];
    /** @type {import("../src/bridge.js").CompletionDependencies["createAgent"]} */
    const createFake = async (options) => ({
      agentId: "offline-agent",
      async send(prompt, callbacks) {
        if (historical && sends === 1) {
          const [json = ""] = prompt.split("\n", 1);
          /** @type {{ transcript: { toolCallId?: string; content: { text: string }[] }[] }} */
          const { transcript } = JSON.parse(json);
          const shortened = transcript.flatMap(({ toolCallId, content }) =>
            toolCallId?.startsWith("previous-")
              ? content.map(
                  ({ text }) =>
                    Buffer.byteLength(text) <= 4096 &&
                    text.includes("older tool output omitted"),
                )
              : [],
          );
          assert.deepEqual(shortened, [
            variant === "tools-default",
            ...Array(10).fill(false),
          ]);
        }
        /** @type {import("../src/run-contract.js").BridgeRun["status"]} */
        let status = "running";
        /** @param {number} step */
        async function batch(step) {
          assert.ok(callbacks?.onDelta);
          const pending = [];
          for (let lane = 0; lane < width; lane++) {
            const id = `tool-${turn}-${step}-${lane}`;
            /** @type {Record<string, number | string>} */
            const args =
              stress || parallelBatch
                ? { lane, step }
                : paired
                  ? { token: tokenFor(step) }
                  : {};
            const callback = options.local?.customTools?.smoke_echo;
            assert.ok(callback);
            const result = Promise.resolve(
              callback.execute(args, { toolCallId: id }),
            );
            void result.catch(() => {});
            pending.push(result);
            await callbacks.onDelta({
              update: {
                type: "tool-call-started",
                callId: id,
                modelCallId: `m-${step}`,
                toolCall: {
                  type: "mcp",
                  args: {
                    providerIdentifier: "custom-user-tools",
                    toolName: "smoke_echo",
                    args,
                  },
                },
              },
            });
          }
          if (rollover)
            await callbacks.onDelta({
              update: {
                type: "model-call-completed",
                modelCallId: "first",
                usage: {
                  inputTokens: 20,
                  outputTokens: 2,
                  cacheReadTokens: 3,
                  cacheWriteTokens: 1,
                },
              },
            });
          if (park) {
            const replies = await Promise.all(pending);
            for (const [lane, r] of replies.entries()) {
              assert.ok(
                r &&
                  typeof r === "object" &&
                  "content" in r &&
                  Array.isArray(r.content),
              );
              const item = r.content[0];
              assert.ok(item && typeof item === "object" && "text" in item);
              assert.equal(item.text, value(step, lane));
            }
          }
        }
        return {
          usage: undefined,
          get status() {
            return status;
          },
          async *stream() {},
          async cancel() {
            status = "cancelled";
          },
          async wait() {
            if (textOnly) {
              assert.ok(
                turn === 0 ||
                  variant === "text-default" ||
                  prompt.includes(marker),
              );
            } else if (park) {
              for (let step = 0; step < steps; step++) await batch(step);
            } else if (sends <= steps) {
              await batch(sends - 1);
              return new Promise(() => {});
            } else assert.ok(prompt.includes(marker));
            status = "finished";
            if (variant === "text-default") {
              stored.push({ prompt, answers: [expectedReply()] });
              await saveCheckpoint(options, "offline-agent", stored);
            }
            return {
              id: "offline-run",
              status,
              result: expectedReply(),
              ...(capacityProbe && {
                usage: {
                  inputTokens: 10,
                  outputTokens: 1,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  totalTokens: 11,
                },
              }),
            };
          },
        };
      },
      async [Symbol.asyncDispose]() {},
    });
    mock.method(Agent, "create", createFake);
  }
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  /** @type {Array<() => unknown>} */
  const shutdown = [];
  const activeTools = textOnly ? [] : [tool];
  const host = {
    /**
     * @param {string} event
     * @param {() => unknown} fn
     */
    on(event, fn) {
      if (event === "session_shutdown") shutdown.push(fn);
    },
    registerCommand() {},
    /**
     * @param {string} id
     * @param {import("@earendil-works/pi-coding-agent").ProviderConfig} config
     */
    registerProvider(id, config) {
      const stream = config.streamSimple;
      assert.ok(stream);
      runtime.registerProvider(id, {
        ...config,
        streamSimple(model, ctx, options) {
          assert.ok(sends <= steps);
          assert.deepEqual(
            getCurrentTools(ctx.messages).map((t) => t.name),
            variant === "tool-change" && sends === 1 ? [] : activeTools,
          );
          assert.equal(executions, sends * width);
          sends++;
          if (historical) {
            const messages = [...ctx.messages];
            const assistant = {
              role: /** @type {const} */ ("assistant"),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
              api: model.api,
              provider: model.provider,
              model: model.id,
              timestamp: 1,
            };
            const previous = [1440, ...Array(10).fill(286)];
            messages.splice(
              messages.findIndex((m) => m.role === "user"),
              0,
              {
                role: "user",
                content: "Previous task: collect synthetic data.",
                timestamp: 1,
              },
              ...[previous.slice(0, 1), previous.slice(1)].flatMap(
                (batch, at) => [
                  {
                    ...assistant,
                    stopReason: /** @type {const} */ ("toolUse"),
                    content: batch.map((_, i) => ({
                      type: /** @type {const} */ ("toolCall"),
                      id: `previous-${at + i}`,
                      name: tool,
                      arguments: {},
                    })),
                  },
                  ...batch.map((lines, i) => ({
                    role: /** @type {const} */ ("toolResult"),
                    toolName: tool,
                    toolCallId: `previous-${at + i}`,
                    isError: false,
                    content: [
                      {
                        type: /** @type {const} */ ("text"),
                        text: "synthetic sample data. ".repeat(lines),
                      },
                    ],
                    timestamp: 1,
                  })),
                ],
              ),
              {
                ...assistant,
                stopReason: "stop",
                content: [{ type: "text", text: "Previous task complete." }],
              },
            );
            ctx = { ...ctx, messages };
          }
          return stream(model, ctx, {
            ...options,
            timeoutMs: 40_000,
            ...(park &&
              sends > 1 && {
                onPayload(body) {
                  assert.ok(
                    body &&
                      typeof body === "object" &&
                      "prompt" in body &&
                      typeof body.prompt === "string",
                  );
                  const payload = JSON.parse(body.prompt);
                  if (parallelBatch) {
                    assert.ok(Array.isArray(payload));
                    assert.deepEqual(
                      payload.map((row) => row.result.content[0].text).sort(),
                      [challenge, marker].sort(),
                    );
                  } else if (stress) assert.equal(payload.length, width);
                  else
                    assert.equal(
                      payload.content?.[0]?.text,
                      value(sends - 2, 0),
                    );
                },
              }),
          });
        },
      });
    },
  };
  extension(
    /** @type {import("@earendil-works/pi-coding-agent").ExtensionAPI} */ (
      /** @type {unknown} */ (host)
    ),
  );
  const cwd = process.cwd(),
    agentDir = process.env.PI_CODING_AGENT_DIR;
  assert.ok(agentDir);
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "Follow the task exactly.",
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model: runtime.getModel("cursor-sdk", "auto"),
    thinkingLevel: "off",
    settingsManager,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd),
    tools: activeTools,
    customTools: textOnly
      ? []
      : [
          {
            name: tool,
            label: tool,
            description: endurance
              ? "Pass start, then each returned token once until the OK_ marker."
              : paired
                ? "Pass start to obtain a token. Pass that returned token once to obtain the final marker."
                : "Return a new synthetic marker without I/O.",
            parameters:
              stress || parallelBatch
                ? Type.Object({ step: Type.Integer(), lane: Type.Integer() })
                : paired
                  ? Type.Object({ token: Type.String() })
                  : Type.Object({}),
            async execute(_, args) {
              requests++;
              if (rollover && requests > 1) console.log("probe-repeat=1");
              assert.ok(args && typeof args === "object");
              const step = sends - 1,
                lane =
                  stress || parallelBatch ? "lane" in args && args.lane : 0;
              assert.ok(typeof lane === "number");
              assert.ok(step >= 0 && step < steps && lane >= 0 && lane < width);
              if (stress || parallelBatch)
                assert.equal("step" in args && args.step, step);
              if (paired)
                assert.equal("token" in args && args.token, tokenFor(step));
              const slot = step * width + lane;
              assert.ok(!completed.has(slot));
              completed.add(slot);
              executions++;
              if (variant === "steer")
                await session.steer(
                  "Use the result already returned by smoke_echo. Do not call any more tools. Prefix the marker with STEERED_ and return only that string.",
                );
              if (variant === "tool-change") session.setActiveToolsByName([]);
              return {
                content: [{ type: "text", text: value(step, lane) }],
                details: {},
              };
            },
          },
        ],
  });
  try {
    assert.deepEqual(session.getActiveToolNames(), activeTools);
    const started = performance.now();
    for (turn = 0; turn < rounds; turn++) {
      completed.clear();
      sends = executions = requests = 0;
      if (!textOnly || turn === 0) marker = `OK_${randomUUID()}`;
      challenge = `NEXT_${randomUUID()}`;
      await session.prompt(task());
      if (capacityProbe)
        console.log(`probe-tokens=${session.getSessionStats().tokens.total}`);
      assert.equal(sends, steps + 1);
      assert.equal(requests, steps * width);
      assert.equal(executions, steps * width);
      const last = session.messages.at(-1);
      assert.ok(last?.role === "assistant");
      assert.equal(last.stopReason, "stop");
      assert.equal(
        last.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("")
          .trim(),
        expectedReply(),
      );
    }
    console.log(`probe-ms=${Math.round(performance.now() - started)}`);
    if (live && (paired || compareDefaults || capacityProbe)) {
      await delay(5000);
      for (const agentId of agents) {
        try {
          const { cost, usage } = await Agent.getUsage(agentId, {
            apiKey: process.env.CURSOR_API_KEY,
          });
          if (
            usage?.totalTokens > 0 &&
            cost &&
            Number.isFinite(cost.rawCostCents) &&
            Number.isFinite(cost.chargedCents)
          )
            console.log(`probe-cost=${cost.chargedCents},${cost.rawCostCents}`);
        } catch {}
      }
    }
  } finally {
    for (const clear of shutdown) await clear();
    session.dispose();
  }
  const outlastWorkspaceSweepsMs = 1200;
  await delay(outlastWorkspaceSweepsMs);
}
