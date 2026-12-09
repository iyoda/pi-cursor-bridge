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
      [fileURLToPath(import.meta.url), mode, "--worker"],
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
      sends.length === 2 &&
      usage.length === 2 &&
      new Set(sends.map((e) => e.attemptId)).size === 2 &&
      usage.every(
        (e, i) =>
          e.attemptId === sends[i].attemptId &&
          e.status === ["tool-capture", "finished"][i],
      ) &&
      result.status === 0 &&
      !result.error &&
      !readdirSync(join(root, "tmp")).some((n) =>
        n.startsWith("pi-cursor-sdk-"),
      );
    console.log(
      `${live ? "Live" : "Offline rehearsal"}: ${passed ? "PASS (2 sends, 1 Pi execution, exact reply, no bridge workspace)" : "FAIL (no retry; raw SDK output withheld)"}`,
    );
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
  const tool = "smoke_echo",
    marker = `OK_${randomUUID()}`;
  let sends = 0,
    executions = 0,
    requests = 0;
  if (!live) {
    const { mock } = await import("node:test");
    // Only replace the external agent. Exercise the built bridge and real Pi tool loop.
    mock.method(Agent, "create", async (options) => ({
      async send(prompt, callbacks) {
        let status = "running";
        if (sends === 1) {
          void options.local.customTools.pi_tool_0
            .execute({}, { toolCallId: "test-call" })
            .catch(() => {});
          await callbacks.onDelta({
            update: { type: "tool-call-started", callId: "test-call" },
          });
        } else {
          assert.ok(prompt.includes(marker));
          status = "finished";
        }
        return {
          get status() {
            return status;
          },
          async *stream() {},
          async cancel() {
            status = "cancelled";
          },
          wait: () =>
            status === "finished"
              ? Promise.resolve({ status, result: marker })
              : new Promise(() => {}),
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
  extension({
    on() {},
    registerCommand() {},
    registerProvider(id, config) {
      runtime.registerProvider(id, {
        ...config,
        streamSimple(model, ctx, options) {
          // A third completion (including an unexpected Pi recovery) cannot reach Cursor.
          assert.ok(sends < 2);
          assert.deepEqual(
            getCurrentTools(ctx.messages).map((t) => t.name),
            [tool],
          );
          assert.equal(executions, sends);
          sends++;
          return config.streamSimple(model, ctx, {
            ...options,
            timeoutMs: 40_000,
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
    tools: [tool],
    customTools: [
      {
        name: tool,
        label: tool,
        description: "Return a new synthetic marker without I/O.",
        parameters: Type.Object({}),
        async execute() {
          requests++;
          assert.equal(requests, 1);
          assert.equal(sends, 1);
          executions++;
          return { content: [{ type: "text", text: marker }], details: {} };
        },
      },
    ],
  });
  try {
    assert.deepEqual(session.getActiveToolNames(), [tool]);
    await session.prompt(
      "Call smoke_echo exactly once. Return only its result.",
    );
    assert.equal(sends, 2);
    assert.equal(requests, 1);
    assert.equal(executions, 1);
    const last = session.messages.at(-1);
    assert.equal(last.role, "assistant");
    assert.equal(last.stopReason, "stop");
    assert.equal(
      last.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("")
        .trim(),
      marker,
    );
  } finally {
    session.dispose();
  }
  // Include the bridge's delayed sweeps for late SDK writes.
  await delay(1200);
}
