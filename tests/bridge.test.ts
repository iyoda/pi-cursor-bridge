import { access, rm } from "node:fs/promises";
import { setImmediate as tick } from "node:timers/promises";
import { RateLimitError } from "@cursor/sdk";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  formatFailure,
  markRetryableTransportFailure,
} from "../src/failures.js";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { CompletionRequest } from "../src/run-contract.js";
import {
  fakeSdk,
  never,
  piRetries,
  tokens,
  tool,
  type Turn,
  skipWaits,
} from "./kit.js";

const usage = tokens(10, 4, 2);
const { totalTokens, ...counts } = usage;
const args = { path: "a.ts" };
const captured = { id: "id", name: "read", arguments: args };
const user = new Error("user aborted");
type Sdk = ReturnType<typeof fakeSdk>;

const complete = (
  sdk: Sdk,
  request: Partial<CompletionRequest> = {},
  hooks: Partial<CompletionDependencies> = {},
) => {
  onTestFinished(async () => {
    for (const { local } of sdk.agents)
      await rm(local!.cwd!, { recursive: true, force: true });
  });
  return runCompletion(
    {
      apiKey: "test-key",
      model: { id: "test-model" },
      prompt: "hello",
      tools: [],
      ...request,
    },
    { createAgent: sdk.createAgent, ...hooks },
  );
};
const finish = async () => ({ result: "hello", usage });
const hello = (script: Parameters<typeof fakeSdk>[0] = {}) =>
  fakeSdk({ send: (turn) => turn.text("hello"), wait: finish, ...script });
const capturing = (
  send: (turn: Turn) => unknown,
  script: Parameters<typeof fakeSdk>[0] = {},
) => fakeSdk({ send, wait: never, ...script });
const tools = [tool("read")];
const read = (turn: Turn, id = "id", input = args) =>
  turn.call("read", input, id);
const removed = (sdk: Sdk, agent = 0) =>
  access(sdk.agents[agent]!.local!.cwd!).then(
    () => false,
    () => true,
  );
const failure = (pending: Promise<unknown>): Promise<AggregateError> =>
  pending.then(
    () => Promise.reject(new Error("unexpected success")),
    (error) => error,
  );
const phases = (noteTrace: ReturnType<typeof vi.fn>) =>
  noteTrace.mock.calls.map(([entry]) => entry.phase);

function fakeTimers() {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

describe("finished runs", () => {
  skipWaits();

  it("streams text, closes the isolated agent and removes its workspace", async () => {
    const sdk = hello({
      async send(turn) {
        await turn.text("hello");
        await turn.usage("call-a", usage);
      },
    });
    const onDelta = vi.fn(),
      noteUsage = vi.fn();
    expect(await complete(sdk, { onDelta }, { noteUsage })).toEqual({
      calls: [],
      text: "hello",
      usage,
    });
    expect(onDelta.mock.calls[0]![0]).toEqual({
      update: { type: "text-delta", text: "hello" },
    });
    expect(noteUsage).toHaveBeenCalledExactlyOnceWith(
      { source: "sdk-run", ...counts },
      {
        attemptId: expect.any(String),
        sendMode: "full-replay",
        status: "finished",
        firstTextMs: expect.any(Number),
        performance: expect.objectContaining({
          agentCreateMs: expect.any(Number),
          toolWaitMs: null,
          cacheReadRatio: 0.2,
        }),
      },
    );
    expect(sdk.agents).toMatchObject([
      {
        tools: [],
        mcpServers: {},
        agents: {},
        local: { settingSources: [], enableAgentRetries: false },
      },
    ]);
    expect(sdk.agents[0]!.systemPrompt).toBeUndefined();
    expect(sdk.log).toEqual(["send", "dispose"]);
    expect(await removed(sdk)).toBe(true);
  });

  it.each<[string, Parameters<typeof fakeSdk>[0]]>([
    ["disposal never ends", { dispose: never }],
    [
      "summary observation fails",
      {
        stream: async function* () {
          throw new Error("summary stream failed");
        },
      },
    ],
    [
      "the summary stream stays open",
      {
        stream: async function* () {
          await never();
        },
      },
    ],
  ])("keeps the answer when %s", async (_label, script) => {
    const sdk = hello(script);
    const reply = await complete(sdk);
    expect(reply).toEqual({ calls: [], text: "hello", usage });
    expect(await removed(sdk)).toBe(true);
  });

  it("clears the inference deadline before disposing the Agent", async () => {
    let signal: AbortSignal | undefined;
    const sdk = hello({
      dispose: () => new Promise((resolve) => setTimeout(resolve, 150)),
    });
    await complete(sdk, {
      timeoutMs: 100,
      onDelta: (_, sdkSignal) => {
        signal = sdkSignal;
      },
    });
    expect(signal?.aborted).toBe(false);
  });

  it("takes an independent JSON snapshot of mutable schemas on each send", async () => {
    const sdk = hello();
    const field = { type: "string" };
    const mutable = {
      ...tool("read"),
      parameters: { type: "object", properties: { field } },
    };
    await complete(sdk, { tools: [mutable] });
    field.type = "number";
    await complete(sdk, { tools: [mutable] });
    expect(sdk.agents.map(({ local }) => local!.customTools!.read)).toEqual(
      ["string", "number"].map((type) => ({
        description: mutable.description,
        inputSchema: { type: "object", properties: { field: { type } } },
        execute: expect.any(Function),
      })),
    );
  });
});

describe("attempt metrics", () => {
  it("records one metadata-only event per send, including a failed send", async () => {
    const noteSend = vi.fn(),
      noteUsage = vi.fn();
    const prompt = "秘密-looking-prompt";
    const request = {
      prompt,
      promptBreakdown: null,
      tools: ["private-tool", "private-other"].map((name) => ({
        ...tool(name),
        description: "private-description",
      })),
    };
    const sdk = hello({
      send: () => Promise.reject(new Error("private-error")),
    });
    await expect(
      complete(sdk, request, { noteSend, noteUsage }),
    ).rejects.toThrow("private-error");
    const [metrics, attempt] = noteSend.mock.calls[0]!;
    expect(metrics).toEqual({
      promptBytes: Buffer.byteLength(prompt),
      promptBreakdown: null,
      sdkCustomToolsJsonBytes: Buffer.byteLength(
        JSON.stringify(sdk.agents[0]!.local!.customTools),
      ),
      toolCount: 2,
    });
    expect(attempt).toEqual({
      attemptId: expect.any(String),
      sendMode: "full-replay",
    });
    expect(noteUsage).toHaveBeenCalledExactlyOnceWith(
      { source: "unreported" },
      {
        ...attempt,
        performance: expect.any(Object),
        status: "error",
        firstTextMs: null,
      },
    );
    expect(
      JSON.stringify([noteSend.mock.calls, noteUsage.mock.calls]),
    ).not.toMatch(/private|秘密|test-key/);
    await complete(hello(), {}, { noteSend });
    expect(noteSend).toHaveBeenCalledTimes(2);
  });

  it("correlates overlapping attempts and times only the first nonempty text delta", async () => {
    const noteSend = vi.fn(),
      noteUsage = vi.fn();
    const entered = Promise.withResolvers<void>(),
      blocked = Promise.withResolvers<void>();
    let time = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => time);
    try {
      const slow = complete(
        hello({
          async send(turn) {
            time = 110;
            await turn.think("not visible text");
            await turn.text("");
            entered.resolve();
            await blocked.promise;
            time = 175;
            await turn.text("first");
            time = 200;
            await turn.text("later");
          },
        }),
        {},
        { noteSend, noteUsage },
      );
      await entered.promise;
      await complete(hello(), {}, { noteSend, noteUsage });
      blocked.resolve();
      await slow;
    } finally {
      clock.mockRestore();
    }
    const [first, second] = noteSend.mock.calls.map(([, attempt]) => attempt);
    expect(first.attemptId).not.toBe(second.attemptId);
    expect(noteUsage.mock.calls.map(([, attempt]) => attempt)).toMatchObject([
      { ...second, status: "finished", firstTextMs: 0 },
      { ...first, status: "finished", firstTextMs: 75 },
    ]);
  });
});

describe("interrupted acquisition", () => {
  skipWaits();

  it.each(["create", "send"] as const)(
    "returns on abort during %s, then cleans up a late success or failure",
    async (phase) => {
      for (const late of ["success", "failure"]) {
        const entered = Promise.withResolvers<void>(),
          held = Promise.withResolvers<void>();
        const hold = () => {
          entered.resolve();
          return held.promise;
        };
        const sdk = hello(phase === "send" ? { send: hold } : {});
        const { createAgent } = sdk;
        const controller = new AbortController();
        const noteSend = vi.fn(),
          noteUsage = vi.fn(),
          noteTrace = vi.fn();
        const pending = failure(
          complete(
            sdk,
            { signal: controller.signal },
            {
              noteSend,
              noteUsage,
              noteTrace,
              createAgent: async (options) => {
                const agent = await createAgent(options);
                if (phase === "create") await hold();
                return agent;
              },
            },
          ),
        );
        await entered.promise;
        controller.abort(user);
        expect(await pending).toBe(user);
        expect(await removed(sdk)).toBe(false);
        expect(sdk.log).toEqual(phase === "send" ? ["send", "dispose"] : []);
        if (late === "success") held.resolve();
        else held.reject(new Error("late failure"));
        await vi.waitFor(async () => expect(await removed(sdk)).toBe(true));
        expect(sdk.log).toEqual(
          phase === "send"
            ? ["send", "dispose", ...(late === "success" ? ["cancel"] : [])]
            : late === "success"
              ? ["dispose"]
              : [],
        );
        expect(noteSend).toHaveBeenCalledTimes(phase === "send" ? 1 : 0);
        if (phase === "create") continue;
        expect(noteUsage).toHaveBeenCalledExactlyOnceWith(
          { source: "unreported" },
          expect.objectContaining({ status: "aborted", firstTextMs: null }),
        );
        expect(phases(noteTrace)).toEqual([
          "dispatch",
          "cleanup-deferred",
          "agent-disposed",
          "terminal",
        ]);
      }
    },
  );

  it("traces a late Run that cannot be cancelled after the terminal entry", async () => {
    const held = Promise.withResolvers<void>();
    const noteTrace = vi.fn();
    const sdk = hello({
      send: () => held.promise,
      cancel: () => Promise.reject(new Error("cancel failed")),
    });
    await failure(complete(sdk, { timeoutMs: 50 }, { noteTrace }));
    expect(phases(noteTrace).at(-1)).toBe("terminal");
    held.resolve();
    await vi.waitFor(() =>
      expect(phases(noteTrace).slice(-2)).toEqual([
        "terminal",
        "cleanup-failed",
      ]),
    );
    const attempts = noteTrace.mock.calls.map(([entry]) => entry.attemptId);
    expect(new Set(attempts).size).toBe(1);
  });

  it("suppresses retries after an idle deadline while send is pending", async () => {
    const held = Promise.withResolvers<void>();
    const noteUsage = vi.fn();
    const sdk = hello({
      send: () => held.promise,
      cancel: () => Promise.reject(new Error("cancel failed")),
    });
    const error = await failure(
      complete(sdk, { timeoutMs: 50 }, { noteUsage }),
    );
    expect(error).toMatchObject({
      message: "SDK run termination could not be confirmed.",
      cause: { message: "Cursor completion timed out." },
    });
    expect(piRetries(markRetryableTransportFailure(error.message))).toBe(false);
    expect(noteUsage.mock.calls).toMatchObject([
      [{ source: "unreported" }, { status: "timeout", firstTextMs: null }],
    ]);
    held.resolve();
    await vi.waitFor(() => expect(sdk.count("cancel")).toBe(1));
    expect(await removed(sdk)).toBe(false);
  });

  it("does not acquire an SDK agent for a pre-aborted request", async () => {
    const sdk = hello();
    await expect(
      complete(sdk, { signal: AbortSignal.abort(user) }),
    ).rejects.toBe(user);
    expect(sdk.agents).toEqual([]);
  });

  it("cancels and disposes when aborted during inference", async () => {
    const controller = new AbortController();
    const sdk = hello({
      wait() {
        controller.abort(user);
        return never();
      },
    });
    await expect(complete(sdk, { signal: controller.signal })).rejects.toBe(
      user,
    );
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
  });
});

describe("idle timeout", () => {
  fakeTimers();
  const wake = {
    delta: (turn: Turn) => turn.think("."),
    summary: () => tick(),
  };
  it.each(["delta", "summary"] as const)(
    "measures the limit from the latest %s",
    async (kind) => {
      let alive: boolean | undefined;
      const steps: PromiseWithResolvers<void>[] = Array.from(
        { length: 5 },
        () => Promise.withResolvers<void>(),
      );
      const sdk = fakeSdk({
        async *stream() {
          for (const step of kind === "summary" ? steps : []) {
            await step.promise;
            yield { type: "summary", status: "running" };
          }
        },
        async wait(turn) {
          for (const step of steps) {
            await vi.advanceTimersByTimeAsync(90);
            step.resolve();
            await wake[kind](turn);
          }
          await vi.advanceTimersByTimeAsync(99);
          alive = !sdk.count("cancel");
          await vi.advanceTimersByTimeAsync(1);
          return never();
        },
      });
      await expect(complete(sdk, { timeoutMs: 100 })).rejects.toThrow(
        "Cursor completion timed out.",
      );
      expect(alive).toBe(true);
      expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
    },
  );
});

describe("failed runs", () => {
  skipWaits();

  it("rejects with the SDK RateLimitError itself so its details reach Pi", async () => {
    const limited = new RateLimitError("Too many requests", {
      code: "resource_exhausted",
      retryAfterMs: 2_000,
    });
    const sdk = hello({ send: () => Promise.reject(limited) });
    await expect(complete(sdk)).rejects.toBe(limited);
  });

  const exhausted =
    "[resource_exhausted] Cursor reported resource exhaustion; cause unspecified.";
  it.each([
    [{ message: "Error", code: "resource_exhausted" }, exhausted],
    [
      { message: "[resource_exhausted] Error", code: "resource_exhausted" },
      exhausted,
    ],
    [undefined, "Cursor run did not finish."],
  ])("reports an unfinished run (%o)", async (error, message) => {
    const sdk = fakeSdk({
      wait: async () => ({ status: "error", error, usage }),
    });
    expect((await failure(complete(sdk))).message).toBe(message);
    expect(sdk.count("dispose")).toBe(1);
  });

  it.each<[string, string, Parameters<typeof fakeSdk>[0], boolean]>([
    [
      "cancel rejects",
      "cancel failed: timeout at /synthetic/private",
      {
        cancel: () =>
          Promise.reject(
            new Error("cancel failed: timeout at /synthetic/private"),
          ),
      },
      true,
    ],
    ["cancel never ends", "SDK cleanup timed out.", { cancel: never }, true],
    [
      "an unconfirmed cancel is followed by a failed disposal",
      "network error during disposal",
      {
        cancel: () => {},
        dispose: () =>
          Promise.reject(new Error("network error during disposal")),
      },
      false,
    ],
  ])(
    "does not hand off or retry when %s",
    async (_label, detail, script, retained) => {
      const sdk = capturing((turn) => {
        read(turn);
        return turn.start("id");
      }, script);
      const error = await failure(complete(sdk, { tools }));
      const cwd = sdk.agents[0]!.local!.cwd!;
      expect(error).toBeInstanceOf(AggregateError);
      expect(error.errors).toMatchObject([{ message: detail }]);
      const text = markRetryableTransportFailure(formatFailure(error));
      expect(piRetries(text)).toBe(false);
      expect(text).not.toContain(cwd);
      expect(text).not.toContain(detail);
      expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
      expect(error.cause).toEqual(
        retained ? { retainedWorkspace: cwd } : undefined,
      );
      expect(await removed(sdk)).toBe(!retained);
    },
  );

  it("waits five seconds for a cancel that never ends", async () => {
    let cancelledAt = 0;
    const sdk = capturing(
      (turn) => {
        read(turn);
        return turn.start("id");
      },
      {
        cancel() {
          cancelledAt = performance.now();
          return never();
        },
      },
    );
    await failure(complete(sdk, { tools }));
    expect(performance.now() - cancelledAt).toBeCloseTo(5000);
  });

  it("keeps the cleanup failure on the run error when cancellation also fails", async () => {
    const sdk = hello({
      wait: () => Promise.reject(new Error("Premature close")),
      cancel: () => Promise.reject(new Error("cancel failed")),
    });
    const error = await failure(complete(sdk));
    expect(piRetries(markRetryableTransportFailure(error.message))).toBe(false);
    expect(error).toMatchObject({
      message: "SDK run termination could not be confirmed.",
      cause: {
        message: "Premature close",
        cause: {
          errors: [{ message: "cancel failed" }],
          cause: { retainedWorkspace: sdk.agents[0]!.local!.cwd },
        },
      },
    });
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
    expect(await removed(sdk)).toBe(false);
  });

  it("keeps an explicit null cause when disposal fails", async () => {
    const sdk = hello({
      wait: () => Promise.reject(new Error("Premature close", { cause: null })),
      dispose: () => Promise.reject(new Error("dispose failed")),
    });
    expect((await failure(complete(sdk))).cause).toBeNull();
  });

  it("disposes the Agent when the Run status cannot be read", async () => {
    const sdk = capturing((turn) => void read(turn), {
      cancel(turn) {
        Object.defineProperty(turn, "status", {
          get() {
            throw new Error("status unavailable");
          },
        });
      },
    });
    await expect(complete(sdk, { tools })).rejects.toThrow(
      "status unavailable",
    );
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
    expect(await removed(sdk)).toBe(true);
  });

  it("fails at once when tool evidence cannot be read", async () => {
    const sdk = capturing(async (turn) => {
      await turn.delta({ type: "tool-requests-listed", callCount: 1 });
      read(turn);
      const toolCall = { type: "mcp" };
      await expect(
        turn.delta({
          type: "tool-call-started",
          callId: "id",
          modelCallId: "tools",
          toolCall,
        }),
      ).rejects.toThrow(TypeError);
    });
    await expect(complete(sdk, { tools })).rejects.toThrow(TypeError);
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
  });
});

describe("tool handoff", () => {
  skipWaits();

  const start = async (turn: Turn) => {
    read(turn);
    await turn.start("id");
  };

  it.each(["finished", "error", "running"] as const)(
    "does not return captured calls when the run ends %s instead of cancelled",
    async (status) => {
      const noteTrace = vi.fn();
      const sdk = capturing(start, {
        cancel(turn) {
          turn.status = status;
        },
      });
      await expect(complete(sdk, { tools }, { noteTrace })).rejects.toThrow(
        `not confirmed cancelled (status: ${status})`,
      );
      expect(phases(noteTrace)).toEqual([
        "dispatch",
        "tool-captured",
        "run-acquired",
        "cancel-requested",
        "cancel-result",
        "agent-disposed",
        "terminal",
      ]);
      expect(
        noteTrace.mock.calls.slice(-3).map(([entry]) => entry),
      ).toMatchObject([
        { outcome: "unconfirmed" },
        {},
        { status: "error", usageSource: "unreported", toolCalls: 1 },
      ]);
    },
  );

  it.each([false, true])(
    "hands off after a confirmed cancel (disposal fails: %s)",
    async (disposalFails) => {
      const noteTrace = vi.fn();
      const sdk = capturing(start, {
        dispose() {
          if (disposalFails) throw new Error("network error during disposal");
        },
      });
      const { calls } = await complete(sdk, { tools }, { noteTrace });
      expect(calls).toEqual([captured]);
      expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
      expect(phases(noteTrace).slice(3)).toEqual([
        "cancel-requested",
        "cancel-result",
        disposalFails ? "cleanup-failed" : "agent-disposed",
        "terminal",
      ]);
      expect(noteTrace).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: "cancel-result",
          outcome: "confirmed",
        }),
      );
      expect(noteTrace.mock.lastCall![0]).toMatchObject({
        status: "tool-capture",
        usageSource: "estimate",
        toolCalls: 1,
      });
      expect(JSON.stringify(noteTrace.mock.calls)).not.toMatch(
        /a\.ts|network error/,
      );
      expect(sdk.agents[0]).toMatchObject({
        tools: ["mcp_tool_call"],
        local: { customTools: { read: { inputSchema: { type: "object" } } } },
      });
      expect(await removed(sdk)).toBe(true);
      await expect(sdk.turns[0]!.call("read")).rejects.toThrow(/closed/);
    },
  );

  it("withholds an incomplete listed batch in cancel-and-replay mode", async () => {
    const sdk = capturing(async (turn) => {
      await turn.delta({ type: "tool-requests-listed", callCount: 2 });
      await start(turn);
    });
    await expect(complete(sdk, { tools })).rejects.toThrow(
      "batch withheld, automatic replay suppressed",
    );
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
  });

  it("assigns distinct fallback IDs across completions without changing SDK IDs", async () => {
    const complete3 = async () => {
      const sdk = capturing((turn) => {
        for (const id of [undefined, "sdk-call", undefined])
          turn.call("read", {}, id);
      });
      return (await complete(sdk, { tools })).calls.map(({ id }) => id);
    };
    const ids = [...(await complete3()), ...(await complete3())];
    expect(ids.filter((id) => id === "sdk-call")).toHaveLength(2);
    expect(new Set(ids).size).toBe(5);
  });

  it.each([1, 2])(
    "guards duplicate IDs within a run (arguments 1 and %s)",
    async (second) => {
      const calls: Promise<unknown>[] = [];
      const sdk = capturing(async (turn) => {
        for (const n of [1, second])
          calls.push(turn.call("read", { n }, "same"));
        await turn.start("same");
      });
      const reply = complete(sdk, { tools });
      if (second === 2)
        await expect(reply).rejects.toThrow(/conflicting calls/);
      else
        expect((await reply).calls).toEqual([
          { id: "same", name: "read", arguments: { n: 1 } },
        ]);
      expect(await Promise.allSettled(calls)).toMatchObject([
        { status: "rejected" },
        { status: "rejected" },
      ]);
      expect(sdk.count("cancel")).toBe(1);
    },
  );

  it.each([false, true])(
    "distinguishes estimated and SDK-reported usage (reported: %s)",
    async (reported) => {
      const noteUsage = vi.fn();
      const sdk = capturing(async (turn) => {
        await turn.think("z".repeat(400));
        await turn.text("abcd");
        read(turn, "id", { path: "ab" });
        await turn.start("id");
        for (let i = 0; reported && i < 2; i++)
          await turn.usage("call-a", usage);
      });
      const reply = await complete(
        sdk,
        { prompt: "x".repeat(10), tools },
        { noteUsage },
      );
      const expected = reported ? usage : tokens(3, 5);
      expect(reply).toEqual({
        text: "abcd",
        calls: [{ ...captured, arguments: { path: "ab" } }],
        usage: expected,
      });
      const { totalTokens, ...counts } = expected;
      expect(noteUsage).toHaveBeenCalledExactlyOnceWith(
        { source: reported ? "sdk-model-calls" : "estimate", ...counts },
        expect.objectContaining({
          status: "tool-capture",
          firstTextMs: expect.any(Number),
          performance: expect.objectContaining({
            toolWaitMs: expect.any(Number),
            cancelMs: expect.any(Number),
            cleanupMs: expect.any(Number),
          }),
        }),
      );
    },
  );

  it.each<[string, (turn: Turn, release: () => void) => unknown, string?]>([
    [
      "text in flight at the call",
      async (turn, release) => {
        await turn.text("Before ");
        read(turn);
        const held = turn.text("held");
        setImmediate(release);
        await held;
        await turn.start("id");
      },
      "Before held",
    ],
    [
      "text in flight at the marker",
      async (turn, release) => {
        read(turn);
        const held = turn.text("held");
        await turn.start("id");
        release();
        await held;
      },
      "held",
    ],
    [
      "text between the call and its marker, none after",
      async (turn) => {
        read(turn);
        await turn.text("Run echo. ");
        await turn.delta({
          type: "thinking-completed",
          thinkingDurationMs: 20,
        });
        await turn.text("Now.");
        await turn.start("id");
        await turn.text(" hidden");
      },
      "Run echo. Now.",
    ],
    [
      "text after an earlier marker",
      async (turn) => {
        await turn.start("earlier");
        read(turn);
        await turn.text("after earlier marker");
        await turn.start("different-id");
        await turn.text(" hidden");
      },
      "after earlier marker",
    ],
    [
      "no text once a call follows its own marker",
      async (turn) => {
        await turn.text("before ");
        await turn.start("id");
        read(turn);
        await turn.text("after");
      },
      "before ",
    ],
  ])("hands off promptly with %s", async (_label, send, text) => {
    const startedAt = Date.now();
    const held = Promise.withResolvers<void>();
    const sdk = capturing((turn) => send(turn, held.resolve));
    const reply = await complete(sdk, {
      tools,
      onDelta: async ({ update }) => {
        if (update.type === "text-delta" && update.text === "held")
          await held.promise;
      },
    });
    expect(reply).toMatchObject({ text, calls: [captured] });
    expect(Date.now() - startedAt).toBeLessThan(800);
    expect(sdk.count("cancel")).toBe(1);
  });

  it("captures a call queued after the first marker", async () => {
    const sdk = capturing(async (turn) => {
      read(turn, "first");
      await turn.start("first");
      await tick();
      read(turn, "second");
    });
    const { calls } = await complete(sdk, { tools });
    expect(calls).toEqual([
      { ...captured, id: "first" },
      { ...captured, id: "second" },
    ]);
  });
});

describe("without a marker", () => {
  fakeTimers();
  it.each<[string, (turn: Turn) => unknown, string]>([
    [
      "a delta that never returns",
      async (turn) => {
        await turn.text("Before ");
        read(turn);
        void turn.text("stalled");
      },
      "Before ",
    ],
    [
      "text after the call",
      async (turn) => {
        read(turn);
        await vi.advanceTimersByTimeAsync(900);
        await turn.text("late");
      },
      "late",
    ],
  ])("hands off one second after %s", async (_label, send, text) => {
    const ready = Promise.withResolvers<void>();
    const sdk = capturing(async (turn) => {
      await send(turn);
      ready.resolve();
    });
    let settled = false;
    const pending = complete(sdk, {
      tools,
      onDelta: async ({ update }) => {
        if (update.type === "text-delta" && update.text === "stalled")
          await never();
      },
    }).finally(() => {
      settled = true;
    });
    await ready.promise;
    for (let i = 0; i < 20; i++) await tick();
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ text, calls: [captured] });
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
  });
});

describe("replacement failures", () => {
  skipWaits();

  it("classifies the failure before cleanup, even if the user aborts during it", async () => {
    const controller = new AbortController();
    const sdk = hello({
      wait: () => Promise.reject(new Error("Premature close")),
      cancel(turn) {
        controller.abort(user);
        turn.status = "cancelled";
      },
    });
    const { message } = await failure(
      complete(sdk, { recovery: "compaction", signal: controller.signal }),
    );
    expect(message).toContain("compaction / streaming / transport");
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
  });

  const secret = "PRIVATE: 503 rate limit; overloaded; trace id";
  it.each([
    ["dispatch", "transport", "ECONNRESET"],
    ["awaiting-output", "access", "unauthenticated"],
    ["awaiting-output", "quota", "PRO_USER_USAGE_LIMIT"],
    ["awaiting-output", "context", "CONTEXT_WINDOW_EXCEEDED"],
    ["awaiting-output", "sdk", "private_unknown_code"],
    ["streaming", "transport", "connection_stalled"],
    ["streaming", "stream-hook", "private_hook"],
  ] as const)(
    "reports %s / %s without exposing %s or enabling Pi retries",
    async (stage, category, code) => {
      const noteUsage = vi.fn(),
        noteTrace = vi.fn();
      const sdk = fakeSdk({
        async send(turn) {
          if (stage === "dispatch")
            throw Object.assign(Error(secret), { code });
          if (stage === "streaming") await turn.think("PRIVATE");
        },
        wait: async () => ({
          status: "error",
          error: Object.assign({ message: secret, code }, { batch: "PRIVATE" }),
        }),
      });
      const { message } = await failure(
        complete(
          sdk,
          {
            recovery: "compaction",
            onDelta() {
              if (category === "stream-hook") throw Error(secret);
            },
          },
          { noteUsage, noteTrace },
        ),
      );
      expect(message).toContain(`compaction / ${stage} / ${category}`);
      expect(message).toContain("automatic replay suppressed");
      expect(message).not.toContain(code);
      expect(piRetries(markRetryableTransportFailure(message))).toBe(false);
      expect(noteUsage.mock.calls[0]![1].failure).toEqual({ stage, category });
      expect(
        JSON.stringify([message, noteUsage.mock.calls, noteTrace.mock.calls]),
      ).not.toContain("PRIVATE");
      expect(sdk.count("send")).toBe(1);
      expect(sdk.count("dispose")).toBe(1);
    },
  );

  it("keeps a malformed SDK error private even when cleanup fails", async () => {
    const noteTrace = vi.fn();
    const malformed = Object.defineProperty(Error("PRIVATE"), "code", {
      get() {
        throw Error("PRIVATE 503");
      },
    });
    const sdk = fakeSdk({
      send: () => Promise.reject(malformed),
      dispose: () => Promise.reject(Error("PRIVATE disposal failed")),
    });
    await expect(
      complete(sdk, { recovery: "rollover" }, { noteTrace }),
    ).rejects.toThrow("rollover / dispatch / sdk");
    expect(phases(noteTrace)).toContain("cleanup-failed");
    expect(JSON.stringify(noteTrace.mock.calls)).not.toContain("PRIVATE");
  });

  it("does not expose a retryable idle deadline after the Run was acquired", async () => {
    const sdk = fakeSdk({ wait: never });
    await expect(
      complete(sdk, { recovery: "tool-change", timeoutMs: 100 }),
    ).rejects.toThrow("tool-change / awaiting-output / idle");
    expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
  });
});
