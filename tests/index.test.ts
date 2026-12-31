import { write, writeSync } from "node:fs";
import { configureCursorSdk, Cursor, type ModelListItem } from "@cursor/sdk";
import {
  normalizeContext,
  type ModelsRefreshResult,
  type OAuthLoginCallbacks,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CatalogRefreshError } from "../src/catalog.js";
import extension from "../src/index.js";
import { createTraceSink } from "../src/trace-sink.js";
import {
  loadExtension,
  model,
  range,
  stubSdk,
  tokens,
  tool,
  user,
} from "./kit.js";
import { withOfflinePiSession } from "./offline-session.js";

type Write = (
  fd: number,
  line: string,
  position: null,
  encoding: "utf8",
  done: (error: Error | null) => void,
) => void;

vi.mock("node:fs", async (load) => ({
  ...(await load<typeof import("node:fs")>()),
  writeSync: vi.fn(),
  write: vi.fn<Write>((_fd, _line, _position, _encoding, done) => done(null)),
}));
vi.mock("@cursor/sdk", async (load) => ({
  ...(await load<typeof import("@cursor/sdk")>()),
  configureCursorSdk: vi.fn(),
}));

const traceWrite = vi.mocked(write as Write);
const metricWrite = vi.mocked(writeSync);
const traces = () => traceWrite.mock.calls.map(([, line]) => JSON.parse(line));
const metrics = () =>
  metricWrite.mock.calls.map(([, line]) => JSON.parse(String(line)));

function holdTraces() {
  const pending: Parameters<Write>[4][] = [];
  traceWrite.mockImplementation((_fd, _line, _position, _encoding, done) => {
    pending.push(done);
  });
  return (error: Error | null = null) => {
    while (pending.length) pending.shift()!(error);
  };
}

function load(settings?: Parameters<typeof loadExtension>[0]) {
  const pi = loadExtension(settings);
  return {
    ...pi,
    ask: (
      options: SimpleStreamOptions = {},
      context: Parameters<typeof normalizeContext>[0] = { messages: [] },
    ) =>
      pi.provider.streamSimple!(model, normalizeContext(context), {
        apiKey: "test-key",
        ...options,
      }).result(),
    refreshModels: (accepted = true) =>
      pi.provider.refreshModels!({
        credential: { type: "api_key", key: "test-key" },
        allowNetwork: true,
        signal: new AbortController().signal,
        async publish({ update }) {
          if (accepted) update?.();
          return accepted;
        },
      }),
  };
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("registration", () => {
  it("adds one provider and one command under its own names", () => {
    const { providers, commands } = load();
    expect([...providers.keys(), ...commands.keys()]).toEqual([
      "cursor-sdk",
      "cursor-sdk-refresh",
    ]);
    expect(providers.get("cursor-sdk")!.name).toBe("Cursor SDK");
  });

  it("sends login and model listing through the official Cursor SDK", async () => {
    const url = "https://cursor.example/login";
    const login = vi
      .spyOn(Cursor.auth, "login")
      .mockImplementation(async (options) => {
        options!.onLoginUrl!(url);
        return { apiKey: "wired-key", apiKeyExpiresAtMs: 123 };
      });
    const list = vi
      .spyOn(Cursor.models, "list")
      .mockResolvedValue([{ id: "from-index", displayName: "From Index" }]);
    const { provider, refreshModels } = load();
    const { signal } = new AbortController();
    const onAuth = vi.fn();
    expect(
      await provider.oauth!.login({
        signal,
        onAuth,
      } as unknown as OAuthLoginCallbacks),
    ).toMatchObject({ access: "wired-key", expires: 123 });
    expect(login).toHaveBeenCalledWith(
      expect.objectContaining({
        store: null,
        openBrowser: false,
        apiKeyName: "pi-cursor-sdk",
        signal,
      }),
    );
    expect(onAuth).toHaveBeenCalledWith(expect.objectContaining({ url }));
    expect(await refreshModels()).toMatchObject([
      { id: "from-index" },
      { id: "auto" },
    ]);
    expect(list).toHaveBeenCalledWith({ apiKey: "test-key" });
  });

  const invalidWarning =
    "invalid settings; using fallbacks for PI_CURSOR_SDK_PARK_TOOL, PI_CURSOR_SDK_SUMMARY_THINKING, PI_CURSOR_SDK_MAX_CALLS.";
  const unknownWarning =
    "unknown or removed settings ignored: PI_CURSOR_SDK_REMOVED.";
  const invalidSettings = {
    PARK_TOOL: "PRIVATE_VALUE",
    MAX_CALLS: "0",
    SUMMARY_THINKING: "PRIVATE_VALUE_LEVEL",
  };
  it.each([
    ["no", { MAX_CALLS: "3" }, undefined],
    ["invalid", invalidSettings, invalidWarning],
    ["unknown", { REMOVED: "PRIVATE_VALUE" }, unknownWarning],
    [
      "invalid and unknown",
      { ...invalidSettings, REMOVED: "PRIVATE_VALUE" },
      `${invalidWarning} ${unknownWarning}`,
    ],
  ])(
    "warns about %s setting names only on TUI startup or reload",
    async (_, settings, warning) => {
      for (const name of Object.keys(process.env))
        if (name.startsWith("PI_CURSOR_SDK_")) vi.stubEnv(name, undefined);
      const { fire } = load(settings);
      const notify = vi.fn();
      const start = (mode: string, reason: string, hasUI = true) =>
        fire(
          "session_start",
          { reason },
          { mode, hasUI, ui: { notify, setStatus() {} } },
        );
      for (const mode of ["rpc", "json", "print"]) await start(mode, "startup");
      await start("tui", "startup", false);
      for (const reason of ["resume", "new", "fork"])
        await start("tui", reason);
      expect(notify).not.toHaveBeenCalled();
      for (const reason of ["startup", "reload"]) await start("tui", reason);
      const call = [`Cursor SDK: ${warning}`, "warning"];
      expect(notify.mock.calls).toEqual(warning ? [call, call] : []);
    },
  );

  it.each([
    [undefined, "Request independent calls together"],
    ["multi", "Request independent calls together"],
    ["1", "Request at most one tool"],
    ["0", "Tools are capture-only"],
    ["unknown", "Tools are capture-only"],
  ])("selects the tool handoff at startup (flag %s)", async (flag, note) => {
    const sdk = stubSdk();
    const onPayload = vi.fn(() => {
      throw new Error("stop before dispatch");
    });
    await load({ PARK_TOOL: flag }).ask(
      { sessionId: "fixture-session", onPayload },
      { tools: [tool("echo")], messages: [user("hello")] },
    );
    expect(onPayload).toHaveBeenCalledWith(
      { prompt: expect.stringContaining(note) },
      model,
    );
    expect(sdk.agents).toEqual([]);
  });
});

describe("requests", () => {
  it.each([undefined, "1"])(
    "passes only the current request's output budget to an enabled SDK run (flag %s)",
    async (flag) => {
      const usage = tokens(8, 6, 2);
      const sdk = stubSdk({
        wait: async ({ sent }) =>
          sent?.limits
            ? {
                status: "error",
                result: "partial answer",
                usage,
                error: {
                  code: "run_limit_reached",
                  message: "Output budget reached.",
                },
              }
            : { result: "answer", usage },
      });
      const { ask } = load({ RUN_LIMITS: flag });
      expect(await ask({ maxTokens: 4 })).toMatchObject({
        stopReason: flag ? "length" : "stop",
        content: [{ type: "text", text: flag ? "partial answer" : "answer" }],
        usage: { input: 6, cacheRead: 2, output: 6, totalTokens: 14 },
      });
      expect(await ask()).toMatchObject({ stopReason: "stop" });
      const [limited, free, ...rest] = sdk.turns.map(({ sent }) => sent);
      expect(limited?.limits).toEqual(
        flag ? { maxOutputTokens: 4 } : undefined,
      );
      expect(free).not.toHaveProperty("limits");
      expect(rest).toEqual([]);
    },
  );

  it.each([
    ["compaction", "session_compact"],
    ["compaction", "session_compact_failed"],
    ["branch", "session_tree"],
    ["branch", "session_shutdown"],
  ])(
    "runs repeated %s summaries on disposable tool-free Agents until %s",
    async (kind, end) => {
      const sdk = stubSdk({
        wait: async () => ({ result: "PRIVATE answer" }),
      });
      const { ask, fire } = load({
        PAYLOAD_METRICS: "1",
        SUMMARY_TARGET_CHARS: "4500",
        REUSE_TEXT_AGENT: "1",
      });
      const { signal } = new AbortController();
      const event = {
        signal,
        reason: "manual",
        preparation: { userWantsSummary: true, entriesToSummarize: [{}] },
      };
      const send = async (using = signal) => {
        const reply = await ask(
          {
            signal: using,
            apiKey: "PRIVATE key",
            sessionId: "PRIVATE session",
            cacheRetention: "none",
          },
          { systemPrompt: "PRIVATE system", messages: [user("PRIVATE input")] },
        );
        expect(reply.stopReason).toBe("stop");
      };
      await fire(
        kind === "branch" ? "session_before_tree" : "session_before_compact",
        event,
      );
      await send();
      await send();
      expect(sdk.log).toEqual(["send", "dispose", "send", "dispose"]);
      for (const { prompt, options } of sdk.turns) {
        expect(options).toMatchObject({
          tools: [],
          local: { settingSources: [], customTools: {} },
        });
        expect(prompt).toContain("4500 characters");
        expect(prompt).not.toContain("Harness notes");
      }
      const row = { summary: true, summaryKind: kind, sendMode: "full-replay" };
      expect(metrics()).toMatchObject([row, row, row, row]);
      expect(JSON.stringify(metrics())).not.toContain("PRIVATE");

      await send(new AbortController().signal);
      await fire(end, event);
      await send();
      for (const { prompt } of sdk.turns.slice(2))
        expect(prompt).toContain("Harness notes");
      await fire("session_shutdown");
      expect(sdk.count("dispose")).toBe(4);
    },
  );

  it.each([undefined, "1", "0"])(
    "reuses a matching text successor by default (flag %s)",
    async (flag) => {
      const reused = flag !== "0";
      const sdk = stubSdk({ wait: async () => ({ result: "OK" }) });
      const { ask, fire } = load({
        REUSE_TEXT_AGENT: flag,
        PAYLOAD_METRICS: "1",
        TRACE: "1",
      });
      const onPayload = vi.fn();
      const options = {
        apiKey: "fixture-key",
        sessionId: "test-session",
        onPayload,
      };
      const first = user("original fixture");
      const answer = await ask(options, { messages: [first] });
      const reply = await ask(options, {
        messages: [first, answer, user("follow-up")],
      });
      expect(reply.stopReason).toBe("stop");

      const attempts = (rows: ReturnType<typeof metrics>) =>
        rows.map(({ attemptId, sendMode }) => [attemptId, sendMode]);
      const named = (name: string) =>
        metrics().filter(({ event }) => event === name);
      const sends = named("cursor-sdk-send");
      const usages = named("cursor-sdk-usage");
      const id = expect.any(String);
      expect(attempts(sends)).toEqual([
        [id, "full-replay"],
        [id, reused ? "delta" : "full-replay"],
      ]);
      expect(sends[1].attemptId).not.toBe(sends[0].attemptId);
      expect(attempts(usages)).toEqual(attempts(sends));
      expect(
        attempts(traces().filter(({ phase }) => phase === "terminal")),
      ).toEqual(attempts(sends));
      expect(
        traces().filter(({ phase }) => phase === "agent-retained"),
      ).toHaveLength(reused ? 2 : 0);
      expect(usages[1]).toMatchObject({
        status: "finished",
        firstTextMs: null,
        performance: {
          promptMs: expect.any(Number),
          promptBytes: sends[1].promptBytes,
          totalMs: expect.any(Number),
          agentCreateMs: reused ? null : expect.any(Number),
        },
      });
      expect(JSON.stringify(metrics())).not.toMatch(
        /fixture-key|test-session|original fixture|follow-up/,
      );

      const { prompt } = sdk.turns[1]!;
      expect(sdk.agents).toHaveLength(reused ? 1 : 2);
      expect(sdk.count("dispose")).toBe(reused ? 0 : 2);
      if (!reused) return expect(prompt).toContain("original fixture");
      expect(prompt).toBe("follow-up");
      expect(onPayload).toHaveBeenLastCalledWith({ prompt }, model);
      expect(sends[1]).toMatchObject({ promptBytes: 9, promptBreakdown: null });
      await fire("session_shutdown");
      expect(sdk.count("dispose")).toBe(1);
    },
  );
});

describe("diagnostics", () => {
  it.each([
    ["1", [[{ local: { diagnosticLogs: true } }]]],
    [undefined, []],
    ["0", []],
    ["true", []],
  ])(
    "enables the SDK's own diagnostics only with trace flag %s",
    (flag, calls) => {
      load({ TRACE: flag, PAYLOAD_METRICS: "1" });
      expect(vi.mocked(configureCursorSdk).mock.calls).toEqual(calls);
    },
  );

  const phases = [
    "dispatch",
    "first-text",
    "run-acquired",
    "summary-observed",
    "agent-disposed",
    "terminal",
  ];
  it.each<[string, string | undefined, string[], Error?]>([
    ["no flag", undefined, []],
    ["an unknown flag", "true", []],
    ["the flag", "1", phases],
    ["a closed stderr", "1", ["dispatch"], new Error("stderr closed")],
  ])(
    "writes a safe attempt trace with %s",
    async (_label, flag, expected, error) => {
      const drain = holdTraces();
      const delta = "private-delta-fixture";
      const stream = vi.fn(async function* () {
        yield { type: "summary", text: "private-summary-fixture" };
      });
      stubSdk({
        async send(turn) {
          await turn.text(delta);
          await turn.text(delta);
        },
        stream,
        wait: async () => ({ result: `${delta}${delta}private-answer` }),
      });
      const reply = await load({
        TRACE: flag,
        PAYLOAD_METRICS: undefined,
        REUSE_TEXT_AGENT: undefined,
      }).ask(
        { apiKey: "private-key-fixture", sessionId: "private-session-fixture" },
        { messages: [user("private-prompt-fixture")] },
      );
      expect(reply.stopReason).toBe("stop");
      expect(stream).toHaveBeenCalledOnce();
      expect(metrics()).toEqual([]);
      expect(traces()).toHaveLength(Math.min(1, expected.length));
      drain(error);
      const rows = traces();
      expect(rows.map(({ phase }) => phase)).toEqual(expected);
      expect(JSON.stringify(rows)).not.toContain("private-");
      for (const row of rows) {
        expect(row).toMatchObject({
          event: "cursor-sdk-trace",
          attemptId: expect.any(String),
          sendMode: "full-replay",
        });
        expect(row.attemptId).toBe(rows[0].attemptId);
        expect(row.elapsedMs).toBeGreaterThanOrEqual(0);
      }
      if (expected === phases)
        expect(rows.at(-1)).toMatchObject({
          status: "finished",
          usageSource: "unreported",
          toolCalls: 0,
          modelCalls: 0,
        });
    },
  );

  it("bounds queued trace lines and writes them FIFO after stderr drains", () => {
    const drain = holdTraces();
    const trace = createTraceSink();
    for (let i = 0; i < 1000; i++) trace({ i });
    expect(traceWrite).toHaveBeenCalledOnce();
    drain();
    expect(traces().map(({ i }) => i)).toEqual(range(64));
    trace({ i: 1000 });
    expect(traces().at(-1).i).toBe(1000);
    drain();
  });

  it.each<[string, string | undefined, (() => never)?]>([
    ["no flag", undefined],
    ["an unknown flag", "true"],
    ["the flag", "1"],
    [
      "a closed stderr",
      "1",
      () => {
        throw Object.assign(new Error("closed stderr"), { code: "EPIPE" });
      },
    ],
  ])(
    "answers and writes payload metrics with %s",
    async (_label, flag, closed) => {
      if (closed) metricWrite.mockImplementation(closed);
      const sdk = stubSdk();
      const reply = await load({ PAYLOAD_METRICS: flag }).ask();
      expect(reply.stopReason).toBe("stop");
      expect(sdk.agents).toMatchObject([
        {
          apiKey: "test-key",
          model: { id: "auto" },
          local: { enableAgentRetries: false },
        },
      ]);
      if (flag !== "1") return expect(metrics()).toEqual([]);
      const [sent, used] = metrics();
      expect(sent).toEqual({
        event: "cursor-sdk-send",
        attemptId: used.attemptId,
        sendMode: "full-replay",
        promptBytes: expect.any(Number),
        promptBreakdown: {
          instructionsBytes: expect.any(Number),
          historyBytes: 0,
          toolResultsBytes: 0,
          promptToolsBytes: 2,
          harnessNotesBytes: expect.any(Number),
          framingBytes: expect.any(Number),
        },
        sdkCustomToolsJsonBytes: 2,
        toolCount: 0,
      });
      expect(used).toEqual({
        event: "cursor-sdk-usage",
        source: "unreported",
        attemptId: expect.any(String),
        sendMode: "full-replay",
        firstTextMs: null,
        performance: expect.objectContaining({
          promptMs: expect.any(Number),
          cacheReadRatio: null,
          promptToFirstTextMs: null,
        }),
        status: "finished",
      });
      const line = [2, expect.stringMatching(/^[^\n]+\n$/u)];
      expect(metricWrite.mock.calls).toEqual([line, line]);
      expect(JSON.stringify(sent)).not.toContain("test-key");
    },
  );
});

describe("cursor-sdk-refresh", () => {
  const catalog = (...unroutable: string[]): ModelListItem[] => [
    { id: "good", displayName: "Good" },
    ...unroutable.map((id) => ({
      id,
      displayName: "Bad",
      parameters: [{ id: "effort", values: [{ value: "high" }] }],
    })),
  ];
  function listing(...catalogs: ModelListItem[][]) {
    const list = vi.spyOn(Cursor.models, "list");
    for (const items of catalogs) list.mockResolvedValueOnce(items);
  }
  const failed = (error: Error): Partial<ModelsRefreshResult> => ({
    errors: new Map([["cursor-sdk", error]]),
  });

  function command() {
    const { commands, refreshModels } = load();
    return {
      refreshModels,
      async run(
        work: () => unknown = refreshModels,
        result: Partial<ModelsRefreshResult> = {},
      ) {
        const notify = vi.fn();
        await commands.get("cursor-sdk-refresh")!.handler("", {
          modelRegistry: {
            async refresh() {
              await work();
              return { errors: new Map(), aborted: false, ...result };
            },
          },
          ui: { notify },
        } as never);
        expect(notify).toHaveBeenCalledOnce();
        return notify.mock.calls[0]!;
      },
    };
  }

  it("does not access the old command UI when Pi reloads during refresh", async () => {
    await withOfflinePiSession(
      "pi-refresh-reload-",
      { login: vi.fn(), listModels: async () => [], complete: vi.fn() },
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          extension,
        });
        async function notices(result: () => Promise<ModelsRefreshResult>) {
          const runner = session.extensionRunner;
          const ctx = runner.createCommandContext();
          const notify = vi.spyOn(ctx.ui, "notify");
          vi.spyOn(ctx.modelRegistry, "refresh").mockImplementationOnce(result);
          await runner.getCommand("cursor-sdk-refresh")!.handler("", ctx);
          return notify.mock.calls;
        }
        const result = { errors: new Map(), aborted: true };
        const old = session.extensionRunner;
        expect(
          await notices(async () => {
            // reload invalidates the old context: even reading ctx.ui now throws.
            await session.reload();
            return result;
          }),
        ).toEqual([]);
        expect(session.extensionRunner).not.toBe(old);
        expect(await notices(async () => result)).toEqual([
          ["Cursor SDK model refresh cancelled.", "info"],
        ]);
      },
    );
  });

  it.each([false, true])(
    "keeps concurrent omission notices separate (background discovery: %s)",
    async (background) => {
      listing(
        catalog("first"),
        catalog("second", "third", "fourth"),
        catalog("background"),
      );
      const { run, refreshModels } = command();
      // Pi may still be refreshing availability after the catalog was published.
      const published = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = run(async () => {
        await refreshModels();
        published.resolve();
        await release.promise;
      });
      await published.promise;
      const second = await run();
      if (background) await refreshModels();
      release.resolve();
      const omitted = (id: string) =>
        `Parameterized model ${id} has no variants`;
      expect(await first).toEqual([
        `Cursor SDK model catalog refreshed. 1 SDK model ID omitted. ${omitted("first")}`,
        "warning",
      ]);
      expect(second).toEqual([
        `Cursor SDK model catalog refreshed. 3 SDK model IDs omitted. ${["second", "third", "fourth"].map(omitted).join(" ")}`,
        "warning",
      ]);
    },
  );

  it.each<
    [string, string[], boolean, Partial<ModelsRefreshResult>, string, string]
  >([
    [
      "a clean refresh",
      [],
      true,
      {},
      "Cursor SDK model catalog refreshed.",
      "info",
    ],
    [
      "a cancellation",
      ["omitted"],
      true,
      { aborted: true },
      "Cursor SDK model refresh cancelled.",
      "info",
    ],
    [
      "a superseded publication",
      ["omitted"],
      false,
      {},
      "Cursor SDK model catalog was not updated.",
      "info",
    ],
    [
      "an invalid catalog",
      ["omitted"],
      false,
      failed(new CatalogRefreshError("Invalid catalog: empty")),
      "Invalid catalog: empty Previous catalog retained.",
      "error",
    ],
    [
      "a network error",
      ["omitted"],
      false,
      failed(new Error("secret-network-response")),
      "Cursor SDK model refresh failed. Check authentication and connectivity.",
      "error",
    ],
  ])(
    "reports %s after an earlier warning",
    async (_label, unroutable, accepted, result, message, level) => {
      listing(catalog("earlier"), catalog(...unroutable));
      const { run, refreshModels } = command();
      expect((await run())[1]).toBe("warning");
      expect(await run(() => refreshModels(accepted), result)).toEqual([
        message,
        level,
      ]);
    },
  );

  it("lists the first omissions without secrets or control characters", async () => {
    listing([
      ...catalog("bad-test-key\u001b\nmodel"),
      { id: "second", displayName: "One" },
      { id: "second", displayName: "Two" },
      { id: "third", displayName: "One" },
      { id: "third", displayName: "Two" },
      ...catalog("fourth").slice(1),
    ]);
    expect(await command().run()).toEqual([
      [
        "Cursor SDK model catalog refreshed.",
        "4 SDK model IDs omitted.",
        "Duplicate SDK model id with different data: second",
        "Duplicate SDK model id with different data: third",
        "Parameterized model bad-[REDACTED]  model has no variants",
        "1 more omitted.",
      ].join(" "),
      "warning",
    ]);
  });
});

it("starts a Run beside one that may still work only after Pi announces a new prompt", async () => {
  const sdk = stubSdk({
    cancel() {},
    wait: (turn) =>
      turn.n ? Promise.resolve() : turn.play("start:0/call:0/&/finish"),
  });
  const { provider, fire } = loadExtension({ PARK_TOOL: "multi" });
  const ask = () =>
    provider.streamSimple!(
      model,
      normalizeContext({
        messages: [user("Observe")],
        tools: [tool("observe")],
      }),
      { apiKey: "fake", sessionId: "session" },
    ).result();
  expect((await ask()).stopReason).toBe("toolUse");
  await fire("agent_end");
  expect((await ask()).errorMessage).toContain("(unconfirmed)");
  expect(sdk.count("send")).toBe(1);
  await fire("before_agent_start");
  expect((await ask()).stopReason).toBe("stop");
  expect(sdk.count("send")).toBe(2);
});
