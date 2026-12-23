// Explicitly invoked by a maintainer, never loaded by the extension or npm test.
import assert from "node:assert/strict";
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
    ? process.argv[4]
    : (process.argv[3] ?? "baseline");
const recovery = ["steer", "tool-change"].includes(variant);
const stress = variant === "stress";
const textOnly = ["text-full", "text-default"].includes(variant);
const historical = ["tools-full", "tools-default"].includes(variant);
const compareDefaults = textOnly || historical;
assert.ok(
  ["baseline", "prefix", "park", "chain", "multi"].includes(variant) ||
    recovery ||
    compareDefaults ||
    (!live && stress),
);
const paired = variant === "chain" || variant === "multi";
const park = variant === "park" || variant === "multi" || stress || historical;
const rounds = stress ? 50 : textOnly ? 2 : 1,
  steps = stress ? 3 : textOnly ? 0 : paired ? 2 : 1,
  width = stress ? 2 : 1;
const statuses = recovery
  ? ["aborted", "finished"]
  : park || textOnly
    ? Array(rounds).fill("finished")
    : [...Array(steps).fill("tool-capture"), "finished"];
if (
  !["--live", "--rehearse"].includes(mode) ||
  (live && !process.env.CURSOR_API_KEY)
) {
  console.error(
    "Use --rehearse, or --live with an approved, billing-limited test CURSOR_API_KEY.",
  );
  process.exit(2);
}
// Set private paths before Pi and the SDK are imported. No inherited Pi settings or auth.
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
        timeout: 110_000,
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
          // Historical probes must not silently inherit new savings defaults.
          ...(variant === "text-full" && {
            PI_CURSOR_SDK_REUSE_TEXT_AGENT: "0",
          }),
          ...(variant === "tools-full" && {
            PI_CURSOR_SDK_TRIM_TOOL_RESULTS: "0",
            PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS: "0",
          }),
          ...(!stress &&
            !recovery &&
            !compareDefaults && {
              PI_CURSOR_SDK_TRIM_TOOL_RESULTS: "0",
              PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS: "0",
              PI_CURSOR_SDK_REUSE_TEXT_AGENT: "0",
              PI_CURSOR_SDK_PARK_TOOL:
                variant === "multi" ? "multi" : park ? "1" : "0",
            }),
          PI_CURSOR_SDK_STABLE_PROMPT_PREFIX: variant === "prefix" ? "1" : "0",
          CURSOR_API_KEY: live
            ? process.env.CURSOR_API_KEY
            : "offline-placeholder",
        },
      },
    );
    // Do not relay arbitrary SDK output, prompts, credentials or error details.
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
    passed =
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
  await probe();
}

async function probe() {
  const version = (pkg) =>
    JSON.parse(
      readFileSync(
        new URL(`../node_modules/${pkg}/package.json`, import.meta.url),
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
  const { default: extension } =
    await import("../dist/cursor-sdk-bridge/index.js");
  const tool = "smoke_echo";
  let marker,
    challenge,
    completed,
    turn = 0,
    sends = 0,
    executions = 0,
    requests = 0;
  const agents = [];
  // The live worker records only agents it creates, never other account activity.
  if (live && (paired || compareDefaults)) {
    const create = Agent.create.bind(Agent);
    Agent.create = async (options) => {
      assert.ok(agents.length < statuses.length);
      const agent = await create(options);
      agents.push(agent.agentId);
      return agent;
    };
  }
  const value = (step, lane) =>
    stress
      ? `export const v${turn}_${step}_${lane} = ${step};\n` +
        "// synthetic fixture\n".repeat(24)
      : step === steps - 1
        ? marker
        : challenge;
  if (!live) {
    const { mock } = await import("node:test");
    mock.method(Agent, "create", async (options) => ({
      async send(prompt, callbacks) {
        let status = "running";
        async function batch(step) {
          const pending = [];
          for (let lane = 0; lane < width; lane++) {
            const id = `tool-${turn}-${step}-${lane}`;
            const args = stress
              ? { lane, step }
              : paired
                ? { token: step ? challenge : "start" }
                : {};
            const result = options.local.customTools.pi_tool_0.execute(args, {
              toolCallId: id,
            });
            void result.catch(() => {});
            pending.push(result);
            await callbacks.onDelta({
              update: { type: "tool-call-started", callId: id },
            });
          }
          if (park) {
            const replies = await Promise.all(pending);
            for (const [lane, r] of replies.entries())
              assert.equal(r.content[0].text, value(step, lane));
          }
        }
        return {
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
            return {
              status,
              result: variant === "steer" ? `STEERED_${marker}` : marker,
            };
          },
        };
      },
      async [Symbol.asyncDispose]() {},
    }));
  }
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const shutdown = [];
  const activeTools = textOnly ? [] : [tool];
  extension({
    on(event, fn) {
      if (event === "session_shutdown") shutdown.push(fn);
    },
    registerCommand() {},
    registerProvider(id, config) {
      runtime.registerProvider(id, {
        ...config,
        streamSimple(model, ctx, options) {
          // No unexpected recovery may reach Cursor.
          assert.ok(sends <= steps);
          assert.deepEqual(
            getCurrentTools(ctx.messages).map((t) => t.name),
            variant === "tool-change" && sends === 1 ? [] : activeTools,
          );
          assert.equal(executions, sends * width);
          sends++;
          if (historical) {
            // Inject the same completed synthetic turn into both Pi projections.
            const messages = [...ctx.messages];
            const assistant = {
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              timestamp: 1,
            };
            messages.splice(
              messages.findIndex((m) => m.role === "user"),
              0,
              {
                role: "user",
                content: "Previous task: collect synthetic data.",
                timestamp: 1,
              },
              {
                ...assistant,
                stopReason: "toolUse",
                content: [
                  {
                    type: "toolCall",
                    id: "previous",
                    name: tool,
                    arguments: {},
                  },
                ],
              },
              {
                role: "toolResult",
                toolName: tool,
                toolCallId: "previous",
                isError: false,
                content: [
                  {
                    type: "text",
                    text: "synthetic sample data. ".repeat(1440),
                  },
                ],
                timestamp: 1,
              },
              {
                ...assistant,
                stopReason: "stop",
                content: [{ type: "text", text: "Previous task complete." }],
              },
            );
            ctx = { ...ctx, messages };
          }
          return config.streamSimple(model, ctx, {
            ...options,
            timeoutMs: 40_000,
            ...(park &&
              sends > 1 && {
                onPayload({ prompt }) {
                  const payload = JSON.parse(prompt);
                  if (stress) assert.equal(payload.length, width);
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
  });
  const cwd = process.cwd(),
    agentDir = process.env.PI_CODING_AGENT_DIR;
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
            description: paired
              ? "Pass start to obtain a token. Pass that returned token once to obtain the final marker."
              : "Return a new synthetic marker without I/O.",
            parameters: stress
              ? Type.Object({ step: Type.Integer(), lane: Type.Integer() })
              : paired
                ? Type.Object({ token: Type.String() })
                : Type.Object({}),
            async execute(_, args) {
              requests++;
              const step = sends - 1,
                lane = stress ? args.lane : 0;
              assert.ok(step >= 0 && step < steps && lane >= 0 && lane < width);
              if (stress) assert.equal(args.step, step);
              if (paired) assert.equal(args.token, step ? challenge : "start");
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
      completed = new Set();
      sends = executions = requests = 0;
      if (!textOnly || turn === 0) marker = `OK_${randomUUID()}`;
      challenge = `NEXT_${randomUUID()}`;
      await session.prompt(
        textOnly
          ? turn === 0
            ? `Remember this synthetic marker. Reply with only the marker: ${marker}`
            : "Repeat the marker from my preceding message. Return only the marker."
          : historical
            ? "For this new request call smoke_echo exactly once to get a fresh marker. Return only its new result."
            : stress
              ? `Check fixture ${turn}`
              : paired
                ? 'Call smoke_echo with token "start". Then call it a second time using the exact token returned by the first call. Return only the second result.'
                : "Call smoke_echo exactly once. Return only its result.",
      );
      assert.equal(sends, steps + 1);
      assert.equal(requests, steps * width);
      assert.equal(executions, steps * width);
      const last = session.messages.at(-1);
      assert.equal(last.role, "assistant");
      assert.equal(last.stopReason, "stop");
      assert.equal(
        last.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("")
          .trim(),
        variant === "steer" ? `STEERED_${marker}` : marker,
      );
    }
    console.log(`probe-ms=${Math.round(performance.now() - started)}`);
    if (live && (paired || compareDefaults)) {
      await delay(5000);
      for (const agentId of agents) {
        try {
          const { cost, usage } = await Agent.getUsage(agentId, {
            apiKey: process.env.CURSOR_API_KEY,
          });
          if (
            usage?.totalTokens > 0 &&
            Number.isFinite(cost?.rawCostCents) &&
            Number.isFinite(cost?.chargedCents)
          )
            console.log(`probe-cost=${cost.chargedCents},${cost.rawCostCents}`);
        } catch {
          /* Costs can be unavailable; never print SDK messages or agent IDs. */
        }
      }
    }
  } finally {
    for (const clear of shutdown) await clear();
    session.dispose();
  }
  // Include the bridge's delayed sweeps for late SDK writes.
  await delay(1200);
}
