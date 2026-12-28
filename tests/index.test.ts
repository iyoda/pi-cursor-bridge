import { write, writeSync } from "node:fs";
import { createTraceSink } from "../src/trace-sink.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, Cursor, type SDKAgent } from "@cursor/sdk";
import {
  normalizeContext,
  type AssistantMessageEvent,
  type Model,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import extension from "../src/index.js";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync: vi.fn(),
  write: vi.fn(),
}));

type AsyncWrite = (
  fd: number,
  line: string,
  position: null,
  encoding: "utf8",
  done: (
    error: NodeJS.ErrnoException | null,
    written: number,
    value: string,
  ) => void,
) => void;
const traceWrite = vi.mocked(write as AsyncWrite);

const model: Model<"cursor-sdk-api"> = {
  type: "chat",
  id: "auto",
  name: "Auto",
  api: "cursor-sdk-api",
  provider: "cursor-sdk",
  baseUrl: "https://api2.cursor.sh",
  reasoning: false,
  input: ["text"],
  contextWindow: 64000,
  maxTokens: 8192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function providerConfig(): ProviderConfig {
  const registerProvider = vi.fn<ExtensionAPI["registerProvider"]>();
  extension({
    registerProvider,
    on: vi.fn(),
    registerCommand: vi.fn(),
  } as unknown as ExtensionAPI);
  const provider = registerProvider.mock.calls[0]?.[1] as
    ProviderConfig | undefined;
  if (!provider) throw new Error("cursor-sdk provider was not registered");
  return provider;
}

describe("cursor-sdk extension wiring", () => {
  const dataDirs: string[] = [];
  let previousDataDir: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(writeSync).mockReset();
    traceWrite
      .mockReset()
      .mockImplementation((_fd, line, _position, _encoding, done) =>
        done(null, Buffer.byteLength(line), line),
      );
    vi.unstubAllEnvs();
    if (previousDataDir === undefined) delete process.env.CURSOR_DATA_DIR;
    else process.env.CURSOR_DATA_DIR = previousDataDir;
    await Promise.all(
      dataDirs
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  it.each([
    [undefined, "Request independent calls together"],
    ["multi", "Request independent calls together"],
    ["1", "Request at most one tool"],
    ["0", "Tools are capture-only"],
    ["unknown", "Tools are capture-only"],
  ] as const)(
    "selects the tool handoff at startup (flag %s)",
    async (flag, note) => {
      vi.stubEnv("PI_CURSOR_SDK_PARK_TOOL", flag);
      const create = vi
        .spyOn(Agent, "create")
        .mockRejectedValue(new Error("no network"));
      const onPayload = vi.fn(() => {
        throw new Error("stop before dispatch");
      });
      await providerConfig().streamSimple!(
        model,
        normalizeContext({
          tools: [
            {
              name: "echo",
              description: "echo",
              parameters: { type: "object" },
            },
          ],
          messages: [{ role: "user", content: "hello", timestamp: 1 }],
        }),
        { apiKey: "fixture-key", sessionId: "fixture-session", onPayload },
      ).result();
      expect(onPayload).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: expect.stringContaining(note) }),
        model,
      );
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("sends login and model listing through the official Cursor SDK", async () => {
    const login = vi.spyOn(Cursor.auth, "login").mockResolvedValue({
      apiKey: "wired-key",
      apiKeyExpiresAtMs: 123,
    });
    const list = vi
      .spyOn(Cursor.models, "list")
      .mockResolvedValue([{ id: "from-index", displayName: "From Index" }]);
    const config = providerConfig();
    const signal = new AbortController().signal;
    const onAuth = vi.fn();
    await expect(
      config.oauth!.login({
        signal,
        onAuth,
        onDeviceCode: vi.fn(),
        onPrompt: vi.fn(async () => ""),
        onSelect: vi.fn(async () => undefined),
      }),
    ).resolves.toMatchObject({ access: "wired-key", expires: 123 });
    expect(login).toHaveBeenCalledWith(
      expect.objectContaining({
        store: null,
        openBrowser: false,
        apiKeyName: "pi-cursor-sdk",
        signal,
      }),
    );
    const url = "https://cursor.example/login";
    const sent = login.mock.calls[0]?.[0];
    if (!sent?.onLoginUrl) throw new Error("login options were not passed");
    sent.onLoginUrl(url);
    expect(onAuth).toHaveBeenCalledWith(expect.objectContaining({ url }));

    const refreshed = await config.refreshModels!({
      credential: { type: "api_key", key: "test-key" },
      allowNetwork: true,
      signal,
      publish: async (publication) => {
        publication.update?.();
        return true;
      },
    });
    expect(list).toHaveBeenCalledWith({ apiKey: "test-key" });
    expect(refreshed.map((item) => item.id)).toEqual(["from-index", "auto"]);
  });

  it.each([undefined, "1"])(
    "passes only the current request's output budget to an enabled SDK run (flag %s)",
    async (flag) => {
      vi.stubEnv("PI_CURSOR_SDK_RUN_LIMITS", flag);
      const send = vi.fn(
        async (_prompt: string, options: Parameters<SDKAgent["send"]>[1]) => {
          const limited = options?.limits !== undefined;
          const status = limited ? "error" : "finished";
          return {
            status,
            stream: async function* () {},
            wait: async () => ({
              status,
              result: limited ? "partial answer" : "answer",
              usage: {
                inputTokens: 8,
                outputTokens: 6,
                cacheReadTokens: 2,
                cacheWriteTokens: 0,
                totalTokens: 14,
              },
              error: limited
                ? {
                    code: "run_limit_reached",
                    message: "Output budget reached.",
                  }
                : undefined,
            }),
          };
        },
      );
      vi.spyOn(Agent, "create").mockResolvedValue({
        send,
        async [Symbol.asyncDispose]() {},
      } as unknown as SDKAgent);
      const config = providerConfig();
      const invoke = (maxTokens?: number) =>
        config.streamSimple!(model, normalizeContext({ messages: [] }), {
          apiKey: "fixture-key",
          maxTokens,
        }).result();
      expect(await invoke(4)).toMatchObject({
        stopReason: flag ? "length" : "stop",
        content: [{ type: "text", text: flag ? "partial answer" : "answer" }],
        usage: { input: 6, cacheRead: 2, output: 6, totalTokens: 14 },
      });
      expect(send.mock.calls[0]![1]?.limits).toEqual(
        flag ? { maxOutputTokens: 4 } : undefined,
      );
      expect((await invoke()).stopReason).toBe("stop");
      expect(send.mock.calls[1]![1]).not.toHaveProperty("limits");
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["compaction", "session_compact"],
    ["compaction", "session_compact_failed"],
    ["branch", "session_tree"],
    ["branch", "session_shutdown"],
  ] as const)(
    "runs repeated %s summaries on disposable tool-free Agents until %s",
    async (kind, end) => {
      vi.stubEnv("PI_CURSOR_SDK_PAYLOAD_METRICS", "1");
      vi.stubEnv("PI_CURSOR_SDK_SUMMARY_TARGET_CHARS", "4500");
      vi.stubEnv("PI_CURSOR_SDK_REUSE_TEXT_AGENT", "1");
      const on = vi.fn();
      const registerProvider = vi.fn<ExtensionAPI["registerProvider"]>();
      extension({
        registerProvider,
        on,
        registerCommand: vi.fn(),
      } as unknown as ExtensionAPI);
      const config = registerProvider.mock.calls[0]![1] as ProviderConfig;
      const signal = new AbortController().signal;
      const fire = async (type: string) => {
        for (const [event, handler] of on.mock.calls)
          if (event === type)
            await handler(
              {
                signal,
                reason: "manual",
                preparation: {
                  userWantsSummary: true,
                  entriesToSummarize: [{}],
                },
              },
              { hasUI: false },
            );
      };
      const send = vi.fn(async (_prompt: string) => ({
        status: "finished",
        wait: async () => ({ status: "finished", result: "PRIVATE answer" }),
        stream: async function* () {},
      }));
      const dispose = vi.fn();
      const create = vi
        .spyOn(Agent, "create")
        .mockImplementation(
          async () =>
            ({ send, [Symbol.asyncDispose]: dispose }) as unknown as SDKAgent,
        );
      const context = normalizeContext({
        systemPrompt: "PRIVATE system",
        messages: [{ role: "user", content: "PRIVATE input", timestamp: 1 }],
      });
      const invoke = async (s: AbortSignal) => {
        const result = await config.streamSimple!(model, context, {
          signal: s,
          apiKey: "PRIVATE key",
          sessionId: "PRIVATE session",
          cacheRetention: "none",
        }).result();
        expect(result.stopReason).toBe("stop");
      };
      await fire(
        kind === "branch" ? "session_before_tree" : "session_before_compact",
      );
      await invoke(signal);
      await invoke(signal);
      expect(dispose).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledTimes(2);
      for (const [options] of create.mock.calls)
        expect(options).toMatchObject({
          tools: [],
          local: { settingSources: [], customTools: {} },
        });
      for (const [prompt] of send.mock.calls) {
        expect(prompt).toContain("4500 characters");
        expect(prompt).not.toContain("Harness notes");
      }
      const metrics = vi
        .mocked(writeSync)
        .mock.calls.map(([, line]) => JSON.parse(String(line)));
      expect(metrics).toHaveLength(4);
      for (const row of metrics)
        expect(row).toMatchObject({
          summary: true,
          summaryKind: kind,
          sendMode: "full-replay",
        });
      expect(JSON.stringify(metrics)).not.toContain("PRIVATE");
      await invoke(new AbortController().signal);
      await fire(end);
      await invoke(signal);
      expect(
        send.mock.calls
          .slice(2)
          .every(([prompt]) => prompt.includes("Harness notes")),
      ).toBe(true);
      await fire("session_shutdown");
      expect(dispose).toHaveBeenCalledTimes(4);
    },
  );

  it.each([undefined, "1", "0"])(
    "reuses a matching text successor by default (flag %s)",
    async (flag) => {
      vi.stubEnv("PI_CURSOR_SDK_REUSE_TEXT_AGENT", flag);
      const enabled = flag !== "0";
      vi.stubEnv("PI_CURSOR_SDK_PAYLOAD_METRICS", "1");
      vi.stubEnv("PI_CURSOR_SDK_TRACE", "1");
      const sends = vi.fn();
      const dispose = vi.fn();
      const create = vi.spyOn(Agent, "create").mockImplementation(
        async () =>
          ({
            async send(prompt: string) {
              sends(prompt);
              return {
                status: "finished",
                wait: async () => ({ status: "finished", result: "OK" }),
                stream: async function* () {},
                cancel: async () => {},
              };
            },
            [Symbol.asyncDispose]: dispose,
          }) as unknown as SDKAgent,
      );
      const on = vi.fn();
      const registerProvider = vi.fn<ExtensionAPI["registerProvider"]>();
      extension({
        registerProvider,
        on,
        registerCommand: vi.fn(),
      } as unknown as ExtensionAPI);
      const config = registerProvider.mock.calls[0]![1] as ProviderConfig;
      const first = {
        role: "user" as const,
        content: "original fixture",
        timestamp: 1,
      };
      const next = {
        role: "user" as const,
        content: "follow-up",
        timestamp: 2,
      };
      const onPayload = vi.fn();
      const options = {
        apiKey: "fixture-key",
        sessionId: "test-session",
        onPayload,
      };
      const answer = await config.streamSimple!(
        model,
        normalizeContext({ messages: [first] }),
        options,
      ).result();
      const result = await config.streamSimple!(
        model,
        normalizeContext({ messages: [first, answer, next] }),
        options,
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(sends).toHaveBeenCalledTimes(2);
      const diagnostics = vi
        .mocked(writeSync)
        .mock.calls.map(([, line]) => JSON.parse(String(line)));
      const sent = diagnostics.filter(
        (event) => event.event === "cursor-sdk-send",
      );
      const recorded = diagnostics.filter(
        (event) => event.event === "cursor-sdk-usage",
      );
      expect(sent.map((event) => event.sendMode)).toEqual([
        "full-replay",
        enabled ? "delta" : "full-replay",
      ]);
      expect(sent[0].attemptId).toEqual(expect.any(String));
      expect(sent[1].attemptId).not.toBe(sent[0].attemptId);
      expect(recorded.map((event) => event.attemptId)).toEqual(
        sent.map((event) => event.attemptId),
      );
      const traces = traceWrite.mock.calls.map(([, line]) => JSON.parse(line));
      expect(
        traces
          .filter((event) => event.phase === "terminal")
          .map(({ attemptId, sendMode }) => [attemptId, sendMode]),
      ).toEqual(sent.map(({ attemptId, sendMode }) => [attemptId, sendMode]));
      expect(
        traces.filter((event) => event.phase === "agent-retained"),
      ).toHaveLength(enabled ? 2 : 0);
      expect(recorded[1]).toMatchObject({
        status: "finished",
        firstTextMs: null,
        sendMode: sent[1].sendMode,
        performance: expect.objectContaining({
          promptMs: expect.any(Number),
          promptBytes: sent[1].promptBytes,
          totalMs: expect.any(Number),
          agentCreateMs: enabled ? null : expect.any(Number),
        }),
      });
      expect(JSON.stringify(diagnostics)).not.toMatch(
        /fixture-key|test-session|original fixture|follow-up/,
      );
      if (enabled) {
        expect(create).toHaveBeenCalledTimes(1);
        expect(sends).toHaveBeenLastCalledWith("follow-up");
        expect(onPayload).toHaveBeenLastCalledWith(
          { prompt: "follow-up" },
          model,
        );
        expect(
          vi
            .mocked(writeSync)
            .mock.calls.map(([, line]) => JSON.parse(String(line)))
            .filter((event) => event.event === "cursor-sdk-send")
            .at(-1),
        ).toMatchObject({ promptBytes: 9, promptBreakdown: null });
        expect(dispose).not.toHaveBeenCalled();
        await on.mock.calls.find(([name]) => name === "session_shutdown")![1]();
        expect(dispose).toHaveBeenCalledOnce();
      } else {
        expect(create).toHaveBeenCalledTimes(2);
        expect(sends.mock.lastCall![0]).toContain("original fixture");
        expect(dispose).toHaveBeenCalledTimes(2);
      }
    },
  );

  it.each([undefined, "true", "1", "broken-stderr"])(
    "gates the safe attempt trace with flag %s",
    async (flag) => {
      vi.stubEnv("PI_CURSOR_SDK_TRACE", flag === "broken-stderr" ? "1" : flag);
      vi.stubEnv("PI_CURSOR_SDK_PAYLOAD_METRICS", undefined);
      vi.stubEnv("PI_CURSOR_SDK_REUSE_TEXT_AGENT", undefined);
      const pending: Array<() => void> = [];
      traceWrite.mockImplementation((_fd, line, _pos, _encoding, done) => {
        pending.push(() =>
          done(
            flag === "broken-stderr" ? new Error("stderr closed") : null,
            Buffer.byteLength(line),
            line,
          ),
        );
      });
      const stream = vi.fn(async function* () {
        yield { type: "summary", text: "private-summary-fixture" };
      });
      vi.spyOn(Agent, "create").mockResolvedValue({
        async send(_prompt: string, options: Parameters<SDKAgent["send"]>[1]) {
          const delta = {
            update: { type: "text-delta", text: "private-delta-fixture" },
          } as Parameters<
            NonNullable<NonNullable<typeof options>["onDelta"]>
          >[0];
          await options?.onDelta?.(delta);
          await options?.onDelta?.(delta);
          return {
            status: "finished",
            wait: async () => ({
              status: "finished",
              result:
                "private-delta-fixture".repeat(2) + "private-answer-fixture",
            }),
            stream,
          };
        },
        async [Symbol.asyncDispose]() {},
      } as unknown as SDKAgent);
      const result = await providerConfig().streamSimple!(
        model,
        normalizeContext({
          messages: [
            { role: "user", content: "private-prompt-fixture", timestamp: 1 },
          ],
        }),
        { apiKey: "private-key-fixture", sessionId: "private-session-fixture" },
      ).result();
      expect(result.stopReason).toBe("stop");
      expect(stream).toHaveBeenCalledOnce();
      expect(writeSync).not.toHaveBeenCalled();
      if (flag !== "1" && flag !== "broken-stderr") {
        expect(traceWrite).not.toHaveBeenCalled();
        return;
      }
      expect(traceWrite).toHaveBeenCalledOnce();
      while (pending.length) pending.shift()!();
      if (flag === "broken-stderr") {
        expect(traceWrite).toHaveBeenCalledOnce();
        return;
      }
      const lines = traceWrite.mock.calls.map(([, line]) => line);
      expect(lines.join("")).not.toContain("private-");
      const rows = lines.map((line) => JSON.parse(line));
      expect(rows.map((row) => row.phase)).toEqual([
        "dispatch",
        "first-text",
        "run-acquired",
        "summary-observed",
        "agent-disposed",
        "terminal",
      ]);
      expect(new Set(rows.map((row) => row.attemptId)).size).toBe(1);
      expect(rows.at(-1)).toMatchObject({
        status: "finished",
        usageSource: "unreported",
        toolCalls: 0,
        modelCalls: 0,
      });
      for (const row of rows) {
        expect(row).toMatchObject({
          event: "cursor-sdk-trace",
          attemptId: expect.any(String),
          sendMode: "full-replay",
          elapsedMs: expect.any(Number),
        });
        expect(row.elapsedMs).toBeGreaterThanOrEqual(0);
      }
    },
  );

  it("bounds queued trace lines and writes them FIFO after stderr drains", () => {
    const pending: Array<() => void> = [];
    traceWrite.mockImplementation((_fd, line, _pos, _encoding, done) => {
      pending.push(() => done(null, Buffer.byteLength(line), line));
    });
    const trace = createTraceSink();
    for (let i = 0; i < 1000; i++) trace({ i });
    expect(traceWrite).toHaveBeenCalledOnce();
    while (pending.length) pending.shift()!();
    expect(traceWrite.mock.calls.map(([, line]) => JSON.parse(line).i)).toEqual(
      Array.from({ length: 64 }, (_unused, i) => i),
    );
    trace({ i: 1000 });
    expect(JSON.parse(traceWrite.mock.lastCall![1]).i).toBe(1000);
    pending.shift()!();
  });

  it.each(["off", "other", "on", "write-error"])(
    "creates the SDK agent and handles payload metrics mode %s",
    async (mode) => {
      vi.stubEnv(
        "PI_CURSOR_SDK_PAYLOAD_METRICS",
        mode === "off" ? undefined : mode === "other" ? "true" : "1",
      );
      const write = vi.mocked(writeSync);
      if (mode === "write-error") {
        write.mockImplementation(() => {
          throw Object.assign(new Error("closed stderr"), { code: "EPIPE" });
        });
      }
      previousDataDir = process.env.CURSOR_DATA_DIR;
      const dataDir = await mkdtemp(join(tmpdir(), "pi-cursor-sdk-index-"));
      dataDirs.push(dataDir);
      process.env.CURSOR_DATA_DIR = dataDir;
      const create = vi.spyOn(Agent, "create").mockResolvedValue({
        async send() {
          return {
            status: "finished",
            async wait() {
              return { status: "finished", result: "from-index" };
            },
            async cancel() {},
            stream: async function* () {},
          };
        },
        async [Symbol.asyncDispose]() {},
      } as unknown as SDKAgent);
      const config = providerConfig();
      const events: AssistantMessageEvent[] = [];
      for await (const event of config.streamSimple!(
        model,
        normalizeContext({ messages: [] }),
        { apiKey: "test-key" },
      )) {
        events.push(event);
      }
      expect(events.at(-1)?.type).toBe("done");
      if (mode === "off" || mode === "other") {
        expect(write).not.toHaveBeenCalled();
      } else {
        expect(write).toHaveBeenCalledTimes(2);
        const [usageFd, usageLine] = write.mock.calls[1]!;
        expect(usageFd).toBe(2);
        const resultMetric = JSON.parse(String(usageLine));
        expect(resultMetric).toEqual({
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
        const [fd, line] = write.mock.calls[0]!;
        expect(fd).toBe(2);
        expect(line).toMatch(/^[^\n]+\n$/u);
        expect(String(line)).not.toContain("test-key");
        expect(JSON.parse(String(line))).toEqual({
          event: "cursor-sdk-send",
          attemptId: resultMetric.attemptId,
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
      }
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: "test-key",
          model: { id: "auto" },
          local: expect.objectContaining({ enableAgentRetries: false }),
        }),
      );
    },
  );
});
