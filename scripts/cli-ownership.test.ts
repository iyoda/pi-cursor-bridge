import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { RpcCommand } from "@earendil-works/pi-coding-agent";
import { it, expect } from "vitest";

// Classify selected startup failures without echoing stderr, paths or RPC payloads.
function diagnostic(text: string) {
  const hints = [];
  if (/extension.*(?:error|fail)|fail.*extension/i.test(text))
    hints.push("extension load failed");
  if (/cannot find (?:package|module)|MODULE_NOT_FOUND/i.test(text))
    hints.push("module not found");
  if (/unknown (?:option|argument|flag)/i.test(text))
    hints.push("invalid CLI option");
  if (/model .*not found|unknown model/i.test(text))
    hints.push("model not found");
  const code = text.match(
    /\b(?:ENOENT|EACCES|EPERM|SyntaxError|TypeError|ReferenceError)\b/,
  )?.[0];
  if (code) hints.push(code);
  return (
    hints.join(", ") ||
    (text.trim() ? "unclassified diagnostics withheld" : "no diagnostics")
  );
}

it("reports CLI startup categories without reflecting arbitrary output", () => {
  expect(
    diagnostic("Failed to load extension: Cannot find module PRIVATE\nEACCES"),
  ).toBe("extension load failed, module not found, EACCES");
  expect(diagnostic("PRIVATE")).toBe("unclassified diagnostics withheld");
});

it("owns parked tools across CLI RPC denial, fork and session switch", async ({
  onTestFinished,
}) => {
  // Fail before starting Pi if any SDK import survives in the temporary bundle.
  const build = readFileSync("dist/cursor-sdk-bridge/index.js", "utf8");
  const fixture = build.replaceAll('"@cursor/sdk"', '"./fake.ts"');
  expect(fixture !== build && !fixture.includes("@cursor/sdk")).toBe(true);
  const cwd = mkdtempSync(join(tmpdir(), "pi-cli-ownership-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const fake = join(cwd, "fake.ts"),
    bridge = join(cwd, "bridge.js");
  copyFileSync("tests/fixtures/cli/fake.ts", fake);
  writeFileSync(bridge, fixture);
  // zod is a direct dependency, so a real install resolves it next to the bundle.
  mkdirSync(join(cwd, "node_modules"));
  symlinkSync(
    resolve("node_modules/zod"),
    join(cwd, "node_modules/zod"),
    "junction",
  );
  const cli = resolve(
    "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  );
  const child = spawn(
    process.execPath,
    [
      cli,
      "--offline",
      "--mode",
      "rpc",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--tools",
      "probe",
      "-e",
      bridge,
      "-e",
      fake,
      "--provider",
      "cursor-sdk",
      "--model",
      "auto",
    ],
    {
      cwd,
      env: {
        HOME: cwd,
        USERPROFILE: cwd,
        PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
        TMPDIR: cwd,
        TEMP: cwd,
        TMP: cwd,
        PI_CODING_AGENT_DIR: join(cwd, "agent"),
        PI_TELEMETRY: "0",
        PI_OFFLINE: "1",
        CURSOR_API_KEY: "offline-placeholder",
      },
      timeout: 15000,
      killSignal: "SIGKILL",
    },
  );
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    // Keep both the initial error and the code following a long minified line.
    stderr += chunk;
    if (stderr.length > 8192)
      stderr = stderr.slice(0, 4096) + stderr.slice(-4096);
  });
  let phase = "startup";
  function failure(reason: string, detail = "") {
    const exit = child.signalCode ?? child.exitCode ?? "running";
    return new Error(
      `Pi CLI ${phase}: ${reason} (exit=${exit}; ${diagnostic(stderr + "\n" + detail.slice(0, 4096))})`,
    );
  }
  // One RPC at a time. Wait on real lifecycle events, not sleeps or model text.
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  async function until(type: string) {
    while (true) {
      const { done, value } = await lines.next();
      if (done) {
        await closed;
        throw failure(`closed before ${type}`);
      }
      let event;
      try {
        event = JSON.parse(value);
      } catch {
        throw failure("invalid RPC JSON");
      }
      if (
        event.type === type &&
        (type !== "extension_ui_request" || event.message === "parked")
      )
        return event;
    }
  }
  async function command(request: RpcCommand) {
    phase = request.type;
    child.stdin.write(JSON.stringify(request) + "\n");
    const res = await until("response");
    if (res.command !== request.type) throw failure("unexpected RPC response");
    if (!res.success)
      throw failure("RPC request rejected", String(res.error ?? ""));
    return res.data;
  }
  const events = () => {
    try {
      return readFileSync(join(cwd, "events"), "utf8").trim().split("\n");
    } catch {
      throw failure("missing fixture events");
    }
  };
  try {
    const allowed = ["create", "execute", "returned", "dispose"];
    const expected = [...allowed];
    await command({ type: "prompt", message: "allow" });
    await until("agent_settled");
    expect(events()).toEqual(expected);
    await command({ type: "prompt", message: "deny" });
    await until("agent_settled");
    expected.push("create", "denied", "dispose");
    expect(events()).toEqual(expected);
    const old = await command({ type: "get_state" });
    const { entryId } = (await command({ type: "get_fork_messages" }))
      .messages[1];
    for (const request of [
      { type: "fork", entryId },
      { type: "switch_session", sessionPath: old.sessionFile },
    ] as const) {
      await command({ type: "prompt", message: "hold" });
      await until("extension_ui_request");
      expected.push("create", "execute");
      expect(events()).toEqual(expected);
      expect((await command(request)).cancelled).toBe(false);
      expected.push("cancel", "dispose", "aborted");
      expect(events()).toEqual(expected);
      const current = await command({ type: "get_state" });
      expect(current.sessionId === old.sessionId).toBe(
        request.type === "switch_session",
      );
    }
    await command({ type: "prompt", message: "allow" });
    await until("agent_settled");
    expect(events()).toEqual([...expected, ...allowed]);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}, 20000);
