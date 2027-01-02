import { setImmediate as nextTurn } from "node:timers/promises";
import type { SDKCustomToolResult } from "@cursor/sdk";
import { type AssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { buildPrompt, shortenOldResults } from "../src/prompt.js";
import type { ProviderDependencies } from "../src/provider.js";
import {
  fakeSdk,
  gate,
  never,
  openChat,
  piRetries,
  range,
  tokens,
  tool,
  user,
  type Script,
  skipWaits,
} from "./kit.js";

skipWaits();

type Pi = ReturnType<typeof open>;
type Ask = Parameters<Pi["ask"]>;
type Settings = Parameters<typeof openChat>[1];

const oneCall = [[[0]]];
const finished = ["send", "dispose"];
const interrupted = ["send", "cancel", "dispose"];
const tools = ["read", "test"].map(tool);
const result = (n: number) => ({
  role: "toolResult" as const,
  toolName: tools[n % 2]!.name,
  toolCallId: `call-${n}`,
  timestamp: n + 1,
  isError: n % 2 === 1,
  content: [{ type: "text" as const, text: `value-${n}` }],
});
const callsOf = ({ content }: AssistantMessage) =>
  content.filter((part) => part.type === "toolCall");

function open(
  runs: number[][][],
  settings: Settings = {},
  script: Script = {},
  args = (n: number) => ({ n }),
  deps: Partial<ProviderDependencies> = {},
) {
  const received: [n: number, result: SDKCustomToolResult][] = [];
  const sdk = fakeSdk({
    async wait(turn) {
      for (const [i, ids] of (runs[turn.n] ?? []).entries()) {
        await turn.text(`batch-${i}`);
        const calls = ids.map(async (n) => {
          void turn.start(`call-${n}`, `m${i}`);
          const { name } = tools[n % 2]!;
          received.push([n, await turn.call(name, args(n), `call-${n}`)]);
        });
        for (let report = 0; report < 2; report++)
          await turn.usage(`m${i}`, tokens(100 + i, 1, 10, 2, 1));
        await Promise.all(calls);
      }
      return { usage: tokens(50, 6, 5, 3, 2) };
    },
    ...script,
  });
  return {
    ...openChat(sdk, settings, { tools, ...deps }),
    sdk,
    received,
    answered: () => received.map(([n]) => n),
  };
}

async function exhaust({ step }: Pi, batches: number[][], answer = result) {
  let answers: Ask[0] = [];
  for (const ids of batches) {
    const reply = await step(...answers);
    expect(reply.stopReason).toBe("toolUse");
    expect(callsOf(reply).map(({ id }) => id)).toEqual(
      ids.map((n) => `call-${n}`),
    );
    answers = ids.map(answer).reverse();
  }
  return step(...answers);
}

it("reports the usage of a replaced Run once when the tool-free replacement fails", async () => {
  const pi = open(
    oneCall,
    {},
    {
      send(turn) {
        if (turn.n) throw Error("replacement failed");
      },
    },
  );
  await pi.step();
  const removal = {
    role: "system" as const,
    content: "",
    timestamp: 0,
    toolsRemoved: tools.map(({ name }) => ({ name })),
  };
  const reply = await pi.step(result(0), removal);
  expect(reply.stopReason).toBe("error");
  expect(reply.usage.totalTokens).toBe(101);
});

describe("a request without tools that fails after a later Run started", () => {
  type Hold = () => Promise<void>;
  async function overtake(options: (hold: Hold) => Ask[1], refused = false) {
    const held = gate();
    const controller = new AbortController();
    const pi = open([[[0]], [[0]]], undefined, {
      async send(turn) {
        if (!refused || turn.options.tools!.length) return;
        await held.pass();
        throw Error("refused");
      },
    });
    const { signal } = controller;
    const aside = { signal, ...options(held.pass) };
    const older = pi.ask([user("summarize")], aside, { tools: [] });
    await held.reached;
    return {
      ...pi,
      async failOlder() {
        if (!refused) controller.abort();
        held.open();
        const { stopReason } = await older;
        expect(stopReason).toBe(refused ? "error" : "aborted");
      },
    };
  }

  it.each<[string, (hold: Hold) => Ask[1], refused?: boolean]>([
    ["aborted while it runs", (hold) => ({ onProviderStreamEvent: hold })],
    ["aborted in its payload hook", (hold) => ({ onPayload: hold })],
    [
      "aborted without a session",
      (hold) => ({ onProviderStreamEvent: hold, sessionId: undefined }),
    ],
    ["refused by Cursor", () => ({}), true],
  ])("leaves that Run alone when it is %s", async (_, options, refused) => {
    const pi = await overtake(options, refused);
    expect((await pi.step()).stopReason).toBe("toolUse");
    await pi.failOlder();
    expect((await pi.step(result(0))).stopReason).toBe("stop");
    expect(pi.answered()).toEqual([0]);
    expect(pi.sdk.turns.at(-1)!.status).toBe("finished");
  });

  it("does not keep a later request from starting its Run", async () => {
    const pi = await overtake((hold) => ({ onProviderStreamEvent: hold }));
    const hook = gate();
    const later = pi.ask(pi.messages, { onPayload: () => hook.pass() });
    await hook.reached;
    await pi.failOlder();
    hook.open();
    expect((await later).stopReason).toBe("toolUse");
    await pi.parkLoop.clear();
  });
});

describe("mismatched continuations", () => {
  type Parked = Awaited<ReturnType<typeof park>>;
  async function park(script?: Script, options?: Ask[1]) {
    const pi = open(oneCall, {}, script);
    const controller = new AbortController();
    const { signal } = controller;
    const first = await pi.ask(pi.messages, { signal, ...options });
    expect(first.stopReason).toBe("toolUse");
    return { ...pi, controller, first };
  }
  const edits: Record<
    string,
    (turn: {
      pi: Parked;
      messages: Ask[0];
      reply: AssistantMessage;
      options: NonNullable<Ask[1]>;
      context: NonNullable<Ask[2]>;
    }) => unknown
  > = {
    history: ({ messages }) => (messages[0] = user("different")),
    "dropped history": ({ messages }) => messages.shift(),
    model: ({ reply }) => (reply.model = "other"),
    arguments: ({ reply }) => (callsOf(reply)[0]!.arguments = { other: true }),
    result: ({ messages }) => (messages[2] = { ...result(0), toolCallId: "x" }),
    "missing result": ({ messages }) => messages.splice(2, 1),
    credential: ({ options }) => (options.apiKey = "other"),
    session: ({ options }) => (options.sessionId = "other"),
    tool: ({ context }) =>
      (context.tools = [{ ...tools[0]!, description: "other" }, tools[1]!]),
    payload: ({ options }) =>
      (options.onPayload = () => ({ prompt: "changed" })),
    "late clear": ({ options, pi }) => (options.onPayload = pi.parkLoop.clear),
    "tool choice none": ({ options }) => (options.toolChoice = "none"),
    "no tools": ({ context }) => (context.tools = []),
    clear: ({ pi }) => pi.parkLoop.clear(),
    overlap: ({ pi, messages }) => pi.ask(messages.slice(0, 1)),
    aborted: ({ pi }) => pi.controller.abort(),
    "aborted late": ({ options, pi }) =>
      (options.onPayload = () => pi.controller.abort()),
  };
  const broken: Record<string, Script> = {
    unconfirmed: { cancel() {} },
    cleanup: { dispose: () => Promise.reject(Error("disposal failed")) },
  };
  async function resume(
    pi: Parked,
    edit: string,
    opening = "run the fixture",
    ...added: Ask[0]
  ) {
    const reply = structuredClone(pi.first);
    const messages: Ask[0] = [user(opening), reply, result(0), ...added];
    const turn = { pi, messages, reply, options: {}, context: {} };
    await edits[edit]?.(turn);
    return pi.ask(messages, turn.options, turn.context);
  }

  it.each([
    ["history", "(history)", 101],
    ["dropped history", "(history)", 101],
    ["model", "(batch)", 101],
    ["arguments", "(handoff)", 101],
    ["result", "(batch)", 101],
    ["credential", "(identity)", 101],
    ["session", "(session)", 0],
    ["tool", "(identity)", 101],
    ["payload", "onPayload changed a Cursor tool continuation", 101],
    ["clear", "(no-owner)", 0],
    ["overlap", "(no-owner)", 0],
    ["aborted", "(inactive)", 101],
  ])(
    "never forwards results after a changed %s",
    async (edit, reason, totalTokens) => {
      const pi = await park();
      const reply = await resume(pi, edit);
      expect(reply.stopReason).toBe("error");
      expect(reply.usage.totalTokens).toBe(totalTokens);
      expect(reply.errorMessage).toContain(reason);
      await pi.parkLoop.clear();
      expect(pi.received).toEqual([]);
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it.each([
    "credential",
    "history",
    "result",
    "arguments",
    "payload",
    "late clear",
    "tool choice none",
    "missing result",
    "unconfirmed",
    "cleanup",
  ])("does not restart steering after %s failure", async (edit) => {
    const pi = await park(broken[edit]);
    const reply = await resume(pi, edit, undefined, user("adjust"));
    expect(reply.stopReason).toBe("error");
    expect(pi.received).toEqual([]);
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it.each([
    "session",
    "credential",
    "tool",
    "arguments",
    "result",
    "payload",
    "clear",
    "unconfirmed",
    "cleanup",
    "manual",
    "overflow",
    "failed",
    "aborted",
    "aborted late",
  ])("does not restart a compacted Run on %s mismatch", async (edit) => {
    const pi = await park(broken[edit]);
    const reason = ["manual", "overflow"].includes(edit) ? edit : "threshold";
    await pi.parkLoop.beforeCompact({ reason });
    if (edit !== "failed") await pi.parkLoop.afterCompact({ reason });
    for (const change of [edit, "nothing"])
      expect(await resume(pi, change, "checkpoint")).toMatchObject({
        stopReason: "error",
      });
    expect(pi.received).toEqual([]);
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it.each([
    "nothing",
    "history",
    "result",
    "session",
    "credential",
    "clear",
    "arguments",
  ])("reports an idle loss at most once, with %s changed", async (edit) => {
    const pi = await park(undefined, { timeoutMs: 100 });
    await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
    const reply = await resume(pi, edit);
    expect(reply.stopReason).toBe("error");
    expect(reply.usage.totalTokens).toBe(
      ["session", "clear"].includes(edit) ? 0 : 101,
    );
    if (edit === "nothing")
      expect(reply.errorMessage).toContain("(parked/idle)");
    expect(await resume(pi, "nothing")).toMatchObject({
      stopReason: "error",
      usage: { totalTokens: edit === "session" ? 101 : 0 },
    });
    expect(pi.received).toEqual([]);
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it.each([
    ["nothing", "(parked/idle)", 101],
    ["tools", "(parked/idle)", 101],
    ["instructions", "(parked/idle)", 101],
    ["instructions before steering", "(parked/idle)", 101],
    ["instructions after steering", "(parked/idle)", 101],
    ["history", "(history)", 101],
    ["result", "(batch)", 101],
    ["credential", "(identity)", 101],
  ])(
    "reports the loss to a new instruction or tool during cleanup, with %s changed",
    async (edit, reason, totalTokens) => {
      const cleaning = gate();
      const pi = await park({ dispose: cleaning.pass }, { timeoutMs: 100 });
      await cleaning.reached;
      const patch = { role: "system" as const, content: "new", timestamp: 0 };
      const updates: Record<string, Ask[0]> = {
        tools: [{ ...patch, content: "", toolsAdded: [tool("extra")] }],
        instructions: [patch],
        "instructions before steering": [patch, user("adjust")],
        "instructions after steering": [user("adjust"), patch],
      };
      const added = updates[edit] ?? [user("adjust")];
      const steered = resume(pi, edit, undefined, ...added);
      const repeated = resume(pi, "nothing", undefined, user("adjust"));
      await nextTurn();
      cleaning.open();
      const reply = await steered;
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toContain(reason);
      expect(reply.usage.totalTokens).toBe(totalTokens);
      expect(await repeated).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("(parked/idle)"),
        usage: { totalTokens: 0 },
      });
      expect(pi.received).toEqual([]);
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it.each<[string, string, ...Ask[0]]>([
    ["results", "(parked/idle)"],
    ["steering", "(parked/idle)", user("adjust")],
    ["results before a late call", "(parked/late-call"],
  ])(
    "reports the usage of a Run lost once %s reserved it",
    async (label, reason, ...added) => {
      const cleaning = Promise.withResolvers<void>();
      const pi = await park({ dispose: cleaning.resolve }, { timeoutMs: 100 });
      const reply = await pi.ask(
        [...pi.messages, pi.first, result(0), ...added],
        {
          async onPayload() {
            if (label.endsWith("late call"))
              void pi.sdk.turns[0]!.call("read", {}, "call-0");
            else await cleaning.promise;
          },
        },
      );
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toContain(reason);
      expect(reply.usage.totalTokens).toBe(101);
      expect(await resume(pi, "nothing")).toMatchObject({
        stopReason: "error",
        usage: { totalTokens: 0 },
      });
      expect(pi.received).toEqual([]);
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it.each<
    [string, string, (pi: Parked, controller: AbortController) => unknown]
  >([
    ["the session changes", "error", (pi) => pi.parkLoop.clear()],
    ["the user aborts", "aborted", (_, controller) => controller.abort()],
  ])(
    "reports the usage of a Run being replaced when %s",
    async (_, stopReason, interrupt) => {
      const cleaning = gate();
      const pi = await park({ dispose: cleaning.pass });
      const controller = new AbortController();
      const reply = pi.ask(
        [...pi.messages, pi.first, result(0), user("adjust")],
        { signal: controller.signal },
      );
      await cleaning.reached;
      const interrupting = interrupt(pi, controller);
      cleaning.open();
      await interrupting;
      expect(await reply).toMatchObject({
        stopReason,
        usage: { totalTokens: 101 },
      });
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it.each<[string, number, ...Ask[0]]>([
    ["results", 0],
    ["steering", 56, user("adjust")],
  ])(
    "reports the usage of a Run once when the payload hook for %s fails",
    async (_, repeatedTokens, ...added) => {
      const pi = await park();
      const history = [...pi.messages, pi.first, result(0), ...added];
      const reply = await pi.ask(history, { timeoutMs: 20, onPayload: never });
      expect(reply).toMatchObject({
        stopReason: "error",
        usage: { totalTokens: 101 },
      });
      const repeated = await pi.ask(history);
      expect(repeated.usage.totalTokens).toBe(repeatedTokens);
      expect(pi.received).toEqual([]);
    },
  );

  it("reports the usage of a compacted Run once when its replacement is refused", async () => {
    const pi = await park();
    await pi.parkLoop.beforeCompact({ reason: "threshold" });
    await pi.parkLoop.afterCompact({ reason: "threshold" });
    const reply = await resume(pi, "late clear", "checkpoint");
    expect(reply).toMatchObject({
      stopReason: "error",
      usage: { totalTokens: 101 },
    });
    expect((await resume(pi, "nothing")).usage.totalTokens).toBe(0);
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it.each([
    ["results", 56],
    ["steering", 157],
  ])(
    "reports all usage when the user aborts %s after the answer",
    async (label, totalTokens) => {
      const cleaning = gate();
      let agents = label === "results" ? 1 : 0;
      const pi = await park({
        dispose: () => (agents++ ? cleaning.pass() : undefined),
      });
      const controller = new AbortController();
      const added = label === "results" ? [] : [user("adjust")];
      const reply = pi.ask([...pi.messages, pi.first, result(0), ...added], {
        signal: controller.signal,
      });
      await cleaning.reached;
      controller.abort();
      cleaning.open();
      expect(await reply).toMatchObject({
        stopReason: "aborted",
        usage: { totalTokens },
      });
    },
  );

  it("reports the usage of a compacted Run once when the results do not match", async () => {
    const pi = await park();
    await pi.parkLoop.beforeCompact({ reason: "threshold" });
    await pi.parkLoop.afterCompact({ reason: "threshold" });
    for (const totalTokens of [101, 0])
      expect(await resume(pi, "credential", "checkpoint")).toMatchObject({
        stopReason: "error",
        usage: { totalTokens },
      });
  });

  const image = {
    ...result(0),
    content: [{ type: "image" as const, data: "", mimeType: "image/png" }],
  };
  it.each<[string, string, Ask[1]?, ...Ask[0]]>([
    ["parked", "results"],
    ["lost", "results", { timeoutMs: 100 }],
    ["lost", "results with steering", { timeoutMs: 100 }, user("adjust")],
    ["compacted", "results"],
  ])(
    "reports the usage of a %s Run once when the %s cannot be sent",
    async (state, _, options, ...added) => {
      const pi = await park(undefined, options);
      if (state === "lost")
        await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
      if (state === "compacted") {
        await pi.parkLoop.beforeCompact({ reason: "threshold" });
        await pi.parkLoop.afterCompact({ reason: "threshold" });
      }
      for (const totalTokens of [101, 0])
        expect(
          await pi.ask([...pi.messages, pi.first, image, ...added]),
        ).toMatchObject({
          stopReason: "error",
          errorMessage: expect.stringContaining("text-only"),
          usage: { totalTokens },
        });
      expect(pi.received).toEqual([]);
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it("reports the usage to the request that holds the Run, not to one that fails beside it", async () => {
    const pi = await park();
    const hook = gate();
    const holder = pi.ask([...pi.messages, pi.first, result(0)], {
      onPayload: () => hook.pass(),
    });
    await hook.reached;
    const signal = AbortSignal.abort();
    expect(await pi.ask([user("other")], { signal })).toMatchObject({
      stopReason: "aborted",
      usage: { totalTokens: 0 },
    });
    hook.open();
    expect(await holder).toMatchObject({
      stopReason: "error",
      usage: { totalTokens: 101 },
    });
  });

  it.each(["parked", "compacted"])(
    "does not report the usage of a %s Run to a request without a session",
    async (state) => {
      const pi = await park();
      if (state === "compacted") {
        await pi.parkLoop.beforeCompact({ reason: "threshold" });
        await pi.parkLoop.afterCompact({ reason: "threshold" });
      }
      const options = { sessionId: undefined, signal: AbortSignal.abort() };
      expect(await pi.ask([user("other")], options)).toMatchObject({
        stopReason: "aborted",
        usage: { totalTokens: 0 },
      });
    },
  );

  function holdReply(held: number) {
    const finishing = gate();
    let replies = 0;
    const textReuse: ProviderDependencies["textReuse"] = {
      clear: async () => {},
      begin: () => ({
        checking: undefined,
        delta: undefined,
        transport: undefined,
        finish: async () => {
          if (replies++ === held) await finishing.pass();
        },
      }),
    };
    return { finishing, textReuse };
  }
  async function parkUnfinished(script?: Script, options?: Ask[1]) {
    const { first } = await park();
    const { finishing, textReuse } = holdReply(0);
    const pi = open(oneCall, {}, script, undefined, { textReuse });
    const controller = new AbortController();
    const { signal } = controller;
    const opening = pi.ask(pi.messages, { signal, ...options });
    await finishing.reached;
    return {
      ...pi,
      results: [...pi.messages, first, result(0)],
      abortOpening() {
        controller.abort();
        finishing.open();
        return opening;
      },
    };
  }

  it("reports a loss once when the opening reply is aborted after the results took it", async () => {
    const cleaning = gate();
    const pi = await parkUnfinished(
      { dispose: cleaning.pass },
      { timeoutMs: 100 },
    );
    await cleaning.reached;
    const reply = pi.ask(pi.results);
    await nextTurn();
    cleaning.open();
    expect((await reply).usage.totalTokens).toBe(101);
    expect(await pi.abortOpening()).toMatchObject({
      stopReason: "aborted",
      usage: { totalTokens: 0 },
    });
  });

  it.each([
    ["results", []],
    ["steering", [user("adjust")]],
  ])(
    "reports the usage to the %s that hold the Run when the opening reply is aborted",
    async (_, added) => {
      const pi = await parkUnfinished();
      const hook = gate();
      const holder = pi.ask([...pi.results, ...added], {
        onPayload: () => hook.pass(),
      });
      await hook.reached;
      expect(await pi.abortOpening()).toMatchObject({
        stopReason: "aborted",
        usage: { totalTokens: 0 },
      });
      hook.open();
      expect(await holder).toMatchObject({
        stopReason: "error",
        usage: { totalTokens: 101 },
      });
    },
  );

  it("reports the usage to the results that hold the Run when an earlier batch's reply is aborted", async () => {
    const batches = [[[0], [1]]];
    const settings = { PARK_TOOL: "multi" };
    const twin = open(batches, settings);
    const first = await twin.step();
    const second = await twin.step(result(0));
    const { finishing, textReuse } = holdReply(1);
    const pi = open(batches, settings, {}, undefined, { textReuse });
    await pi.ask(pi.messages);
    const controller = new AbortController();
    const history = [...pi.messages, first, result(0)];
    const earlier = pi.ask(history, { signal: controller.signal });
    await finishing.reached;
    const hook = gate();
    const holder = pi.ask([...history, second, result(1)], {
      onPayload: () => hook.pass(),
    });
    await hook.reached;
    controller.abort();
    finishing.open();
    expect(await earlier).toMatchObject({
      stopReason: "aborted",
      usage: { totalTokens: 0 },
    });
    hook.open();
    expect(await holder).toMatchObject({
      stopReason: "error",
      usage: { totalTokens: 203 },
    });
    await twin.parkLoop.clear();
  });

  it("reports the usage on the opening reply when nothing else holds the Run", async () => {
    const pi = await parkUnfinished();
    expect(await pi.abortOpening()).toMatchObject({
      stopReason: "aborted",
      usage: { totalTokens: 101 },
    });
    expect((await pi.ask(pi.results)).usage.totalTokens).toBe(0);
  });

  describe("after threshold compaction", () => {
    const threshold = { reason: "threshold" };
    const next = (pi: Parked) => pi.ask([user("checkpoint"), user("next")]);
    async function lost({ usages }: Pi) {
      await vi.waitFor(() => expect(usages).toHaveLength(1));
      await nextTurn(); // The Run closes after its metrics.
    }

    it.each<[string, Script?, Ask[1]?, failed?: boolean]>([
      ["was stopped, and compaction failed", {}, {}, true],
      ["could not be stopped", broken.unconfirmed],
      [
        "could not be stopped, and compaction failed",
        broken.unconfirmed,
        {},
        true,
      ],
      ["had been lost before", {}, { timeoutMs: 100 }],
    ])(
      "reports the usage of a Run once if it %s",
      async (_, script, options, failed) => {
        const pi = await park(script, options);
        if (options?.timeoutMs) await lost(pi);
        await pi.parkLoop.beforeCompact(threshold);
        await (failed
          ? pi.parkLoop.clear()
          : pi.parkLoop.afterCompact(threshold));
        expect(await resume(pi, "nothing", "checkpoint")).toMatchObject({
          stopReason: "error",
          usage: { totalTokens: 101 },
        });
        pi.parkLoop.beginPrompt();
        expect(await next(pi)).toMatchObject({
          stopReason: "stop",
          usage: { totalTokens: 56 },
        });
        expect(pi.received).toEqual([]);
      },
    );

    const answered = { stopReason: "stop", usage: { totalTokens: 56 } };
    const aborted = { stopReason: "aborted", usage: { totalTokens: 101 } };
    const failed = (totalTokens: number) => ({
      stopReason: "error",
      usage: { totalTokens },
    });
    const withUsage = { stopReason: "stop", usage: { totalTokens: 157 } };
    it.each<[string, object, object, object, Ask[1], Ask[2]?]>([
      ["has no tools", answered, withUsage, failed(101), {}, { tools: [] }],
      [
        "is of another session",
        answered,
        withUsage,
        failed(101),
        { sessionId: "other" },
        { tools: [] },
      ],
      [
        "fails at once",
        aborted,
        failed(0),
        failed(0),
        { signal: AbortSignal.abort() },
      ],
    ])(
      "reports the usage once beside a request during compaction that %s",
      async (_, aside, confirmed, unconfirmed, options, context) => {
        for (const [script, resumed] of [
          [{}, confirmed],
          [broken.unconfirmed, unconfirmed],
        ] as const) {
          const pi = await park(script);
          await pi.parkLoop.beforeCompact(threshold);
          const reply = await pi.ask([user("aside")], options, context);
          expect(reply).toMatchObject(aside);
          await pi.parkLoop.afterCompact(threshold);
          expect(await resume(pi, "nothing", "checkpoint")).toMatchObject(
            resumed,
          );
        }
      },
    );

    it.each<[string, ...Ask[0]]>([
      ["no tools"],
      ["tool choice none"],
      ["no tools", user("adjust")],
      ["tool choice none", user("adjust")],
    ])(
      "reports the usage on results that Pi returns with %s",
      async (edit, ...steering) => {
        const pi = await park();
        await pi.parkLoop.beforeCompact(threshold);
        await pi.parkLoop.clear();
        expect(await resume(pi, edit, "checkpoint", ...steering)).toMatchObject(
          withUsage,
        );
        expect(await next(pi)).toMatchObject(answered);
      },
    );

    it.each([{}, { disableContinuation: true }])(
      "leaves the usage if a prepared request without tools fails (%o)",
      async (options) => {
        const pi = await park();
        await pi.parkLoop.beforeCompact(threshold);
        await pi.parkLoop.clear();
        const aside = { ...options, ...failing() };
        expect(
          await pi.ask([user("aside")], aside, { tools: [] }),
        ).toMatchObject(failed(0));
        expect(await next(pi)).toMatchObject(withUsage);
      },
    );

    it("reports the usage on results that arrive right after the Run has closed", async () => {
      const pi = await park({}, { timeoutMs: 100 });
      await lost(pi);
      const compacting = pi.parkLoop.beforeCompact(threshold);
      expect(await resume(pi, "nothing")).toMatchObject(failed(101));
      await compacting;
      await pi.parkLoop.afterCompact(threshold);
      expect(await next(pi)).toMatchObject(answered);
    });

    it("reports the usage on results that arrive while the Run is being stopped", async () => {
      const cleaning = gate();
      const pi = await park({
        dispose: () => (pi.sdk.turns.length > 1 ? undefined : cleaning.pass()),
      });
      const compacting = pi.parkLoop.beforeCompact(threshold);
      await cleaning.reached;
      const reply = resume(pi, "nothing");
      cleaning.open();
      await compacting;
      const later = next(pi);
      expect(await reply).toMatchObject(failed(101));
      expect(await later).toMatchObject(answered);
    });

    it("reports the usage on the first of two requests, even if it fails", async () => {
      const pi = await park();
      await pi.parkLoop.beforeCompact(threshold);
      await pi.parkLoop.afterCompact(threshold);
      const signal = AbortSignal.abort();
      const first = pi.ask([user("checkpoint"), user("first")], { signal });
      const second = next(pi);
      expect(await first).toMatchObject(aborted);
      expect(await second).toMatchObject(answered);
    });

    it("reports the usage although another session has a Run", async () => {
      const pi = open([[[0]], [[2]]]);
      const first = await pi.ask(pi.messages);
      await pi.parkLoop.beforeCompact(threshold);
      await pi.parkLoop.clear();
      const other = { sessionId: "other" };
      const { stopReason } = await pi.ask([user("other")], other);
      expect(stopReason).toBe("toolUse");
      const results = [user("checkpoint"), first, result(0)];
      expect(await pi.ask(results)).toMatchObject(failed(101));
      expect(pi.sdk.count("cancel")).toBe(1);
      await pi.parkLoop.clear();
      expect(await pi.ask([user("next")])).toMatchObject(answered);
    });

    it.each<[string, object, Ask[1]?]>([
      ["a new prompt", withUsage],
      [
        "a request that fails at once",
        aborted,
        { signal: AbortSignal.abort() },
      ],
    ])(
      "keeps the usage of two Runs apart for %s",
      async (_, expected, options) => {
        const pi = open([[[0]], [[2]]]);
        await pi.ask(pi.messages, { timeoutMs: 100 });
        await lost(pi);
        const compacting = pi.parkLoop.beforeCompact(threshold);
        const second = await pi.ask([user("second")]);
        expect(second).toMatchObject({
          stopReason: "toolUse",
          usage: { totalTokens: 101 },
        });
        await compacting;
        if (!options) await pi.parkLoop.beforeCompact(threshold);
        expect(await pi.ask([user("next")], options)).toMatchObject(expected);
        expect(await pi.ask([user("next")])).toMatchObject(answered);
      },
    );

    it.each(["before", "after"])(
      "reports the usage on the results that hold the Run %s they reach it",
      async (when) => {
        const hook = gate();
        const pi = await park({
          async wait(turn) {
            if (turn.n) return { usage: tokens(50, 6, 5, 3, 2) };
            void turn.start("call-0", "m0");
            const call = turn.call(tools[0]!.name, { n: 0 }, "call-0");
            await turn.usage("m0", tokens(100, 1, 10, 2, 1));
            await call;
            await hook.pass();
            return never();
          },
        });
        const holder = pi.ask([...pi.messages, pi.first, result(0)], {
          onPayload: () => (when === "before" ? hook.pass() : undefined),
        });
        await hook.reached;
        await pi.parkLoop.beforeCompact(threshold);
        await pi.parkLoop.afterCompact(threshold);
        expect(await next(pi)).toMatchObject(answered);
        hook.open();
        expect(await holder).toMatchObject(failed(101));
      },
    );

    it("does not report the usage of a Run that a session event had ended", async () => {
      const pi = await park(broken.unconfirmed);
      await pi.parkLoop.clear();
      await pi.parkLoop.beforeCompact(threshold);
      await pi.parkLoop.afterCompact(threshold);
      pi.parkLoop.beginPrompt();
      expect(await next(pi)).toMatchObject(answered);
    });
  });

  it("does not report the usage of a compacted Run to another session", async () => {
    const pi = await park();
    await pi.parkLoop.beforeCompact({ reason: "threshold" });
    await pi.parkLoop.afterCompact({ reason: "threshold" });
    const results = [user("checkpoint"), pi.first, result(0)];
    const options = { sessionId: "other", apiKey: "other" };
    expect(await pi.ask(results, options)).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("(checkpoint)"),
      usage: { totalTokens: 0 },
    });
  });

  it("reports the usage of a compacted Run and of its failed replacement", async () => {
    const pi = await park({
      async wait(turn) {
        const { n } = turn;
        const call = `call-${n}`;
        void turn.start(call, `m${n}`);
        const answer = n === 0 && turn.call(tools[0]!.name, { n }, call);
        await turn.usage(`m${n}`, tokens(n ? 1000 : 100, 1));
        await answer;
        throw Error("replacement failed");
      },
    });
    await pi.parkLoop.beforeCompact({ reason: "threshold" });
    await pi.parkLoop.afterCompact({ reason: "threshold" });
    expect(await resume(pi, "nothing", "checkpoint")).toMatchObject({
      stopReason: "error",
      usage: { totalTokens: 1102 },
    });
  });

  it("answers the results of another provider's tools while a lost Run is recorded", async () => {
    const pi = await park(undefined, { timeoutMs: 100 });
    await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
    const caller = { ...pi.first, provider: "other", model: "other" };
    const reply = await pi.ask([...pi.messages, caller, result(0)]);
    expect(reply).toMatchObject({
      stopReason: "stop",
      usage: { totalTokens: 56 },
    });
  });

  const failing = () => ({
    onPayload: () => Promise.reject(Error("hook failed")),
  });
  it.each<[string, string, () => Ask[1], Ask[2]?]>([
    ["without tools", "stop", () => ({}), { tools: [] }],
    ["without a session", "stop", () => ({ sessionId: undefined })],
    ["that fails", "error", failing, { tools: [] }],
    ["that is aborted", "aborted", () => ({ signal: AbortSignal.abort() })],
    [
      "of another session that is aborted",
      "aborted",
      () => ({ signal: AbortSignal.abort(), sessionId: "other" }),
    ],
  ])(
    "still reports a lost Run after a separate request %s",
    async (_, stopReason, options, context) => {
      const pi = await park(undefined, { timeoutMs: 100 });
      await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
      const aside = await pi.ask([user("summarize")], options(), context);
      expect(aside).toMatchObject({
        stopReason,
        usage: { totalTokens: stopReason === "stop" ? 56 : 0 },
      });
      const reply = await resume(pi, "nothing");
      expect(reply.errorMessage).toContain("(parked/idle)");
      expect(reply.usage.totalTokens).toBe(101);
      expect(pi.received).toEqual([]);
    },
  );

  it("still reports a lost Run after steering without tools fails", async () => {
    const pi = await park(undefined, { timeoutMs: 100 });
    await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
    const steered = [...pi.messages, pi.first, result(0), user("adjust")];
    expect(await pi.ask(steered, failing(), { tools: [] })).toMatchObject({
      stopReason: "error",
      usage: { totalTokens: 0 },
    });
    expect(await resume(pi, "nothing")).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("(parked/idle)"),
      usage: { totalTokens: 101 },
    });
  });

  it("stops the parked Run for a request that is aborted before it is prepared", async () => {
    const pi = await park();
    const signal = AbortSignal.abort();
    expect(await pi.ask([user("other")], { signal })).toMatchObject({
      stopReason: "aborted",
      usage: { totalTokens: 101 },
    });
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it("still reports a lost Run after a separate request during its cleanup", async () => {
    const cleaning = gate();
    const pi = await park({ dispose: cleaning.pass }, { timeoutMs: 100 });
    await cleaning.reached;
    const aside = pi.ask([user("summarize")], {}, { tools: [] });
    await nextTurn();
    cleaning.open();
    expect(await aside).toMatchObject({
      stopReason: "error",
      usage: { totalTokens: 0 },
    });
    const reply = await resume(pi, "nothing");
    expect(reply.errorMessage).toContain("(parked/idle)");
    expect(reply.usage.totalTokens).toBe(101);
  });

  it("still reports a lost Run after another provider's results are aborted", async () => {
    const pi = await park(undefined, { timeoutMs: 100 });
    await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
    const caller = { ...pi.first, provider: "other", model: "other" };
    const signal = AbortSignal.abort();
    const aside = [...pi.messages, caller, result(0)];
    expect(await pi.ask(aside, { signal })).toMatchObject({
      stopReason: "aborted",
      usage: { totalTokens: 0 },
    });
    expect((await resume(pi, "nothing")).usage.totalTokens).toBe(101);
  });

  it.each(["tool choice none", "no tools"])(
    "reports a lost Run after a separate request to results with %s",
    async (edit) => {
      const pi = await park(undefined, { timeoutMs: 100 });
      await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
      await pi.ask([user("summarize")], {}, { tools: [] });
      expect(await resume(pi, edit)).toMatchObject({
        stopReason: "error",
        usage: { totalTokens: 101 },
      });
      expect(pi.sdk.log).toEqual([...interrupted, ...finished]);
    },
  );

  it("answers the tool results of a request without a session after a lost Run", async () => {
    const pi = await park(undefined, { timeoutMs: 100 });
    await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
    const aside = [user("sub task"), pi.first, result(0)];
    expect(await pi.ask(aside, { sessionId: undefined })).toMatchObject({
      stopReason: "stop",
      usage: { totalTokens: 56 },
    });
    const reply = await resume(pi, "nothing");
    expect(reply.errorMessage).toContain("(parked/idle)");
    expect(reply.usage.totalTokens).toBe(101);
  });

  const added = { role: "system" as const, content: "", timestamp: 0 };
  const extra = { ...added, toolsAdded: [tool("extra")] };
  const removed = { ...added, toolsRemoved: [{ name: "test" }] };
  it.each<[string, Ask[0][number], string, number]>([
    ["added tools", extra, "nothing", 101],
    ["removed tools", removed, "nothing", 101],
    ["changed instructions", { ...added, content: "new" }, "nothing", 101],
    ["added tools and a changed history", extra, "history", 101],
  ])(
    "starts nothing for results with %s after the lost Run is cleaned up",
    async (_, update, edit, totalTokens) => {
      const pi = await park(undefined, { timeoutMs: 100 });
      await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
      const reply = await resume(pi, edit, undefined, update);
      expect(reply.stopReason).toBe("error");
      expect(reply.errorMessage).toContain(
        edit === "history" ? "(history)" : "(parked/idle)",
      );
      expect(reply.usage.totalTokens).toBe(totalTokens);
      expect(await resume(pi, "nothing", undefined, update)).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("(no-owner)"),
        usage: { totalTokens: 0 },
      });
      expect(pi.received).toEqual([]);
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it("starts nothing for results with added tools when no Run is known", async () => {
    const pi = await park();
    await pi.parkLoop.clear();
    const reply = await resume(pi, "nothing", undefined, extra);
    expect(reply.stopReason).toBe("error");
    expect(reply.errorMessage).toContain("(no-owner)");
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it("continues an instruction that is followed by added tools", async () => {
    const pi = open(oneCall);
    const asked = [...pi.messages, extra];
    const first = await pi.ask(asked);
    expect(first.stopReason).toBe("toolUse");
    expect(pi.sdk.log).toEqual(["send"]);
    expect(await pi.ask([...asked, first, result(0)])).toMatchObject({
      stopReason: "stop",
    });
    expect(pi.answered()).toEqual([0]);
    expect(pi.sdk.log).toEqual(finished);
  });

  it.each<[string, ...Ask[0]]>([
    ["nothing"],
    ["changed instructions", { ...added, content: "new" }],
    ["added tools", extra],
  ])(
    "continues the tool results of another provider, followed by %s",
    async (_, ...update) => {
      const { first } = await park();
      const pi = open(oneCall);
      const history: Ask[0] = [
        ...pi.messages,
        { ...first, provider: "other", model: "other" },
        result(0),
        ...update,
      ];
      const reply = await pi.ask(history);
      expect(reply.stopReason).toBe("toolUse");
      expect(await pi.ask([...history, reply, result(0)])).toMatchObject({
        stopReason: "stop",
      });
      expect(pi.answered()).toEqual([0]);
      expect(pi.sdk.log).toEqual(finished);
    },
  );

  it.each<[string, (first: AssistantMessage) => Ask[0]]>([
    ["no reply", () => []],
    ["a reply without tools", (first) => [{ ...first, content: [] }]],
    [
      "a request for another call",
      (first) => [
        {
          ...first,
          content: callsOf(first).map((call) => ({ ...call, id: "x" })),
        },
      ],
    ],
    [
      "a request for another tool",
      (first) => [
        {
          ...first,
          content: callsOf(first).map((call) => ({ ...call, name: "test" })),
        },
      ],
    ],
  ])(
    "starts nothing for results that follow %s of another provider",
    async (_, reply) => {
      const pi = await park();
      await pi.parkLoop.clear();
      const caller = reply({ ...pi.first, provider: "other", model: "other" });
      for (const update of [[], [extra]]) {
        const history = [...pi.messages, ...caller, result(0), ...update];
        const refused = await pi.ask(history);
        expect(refused.stopReason).toBe("error");
        expect(refused.errorMessage).toContain("(no-owner)");
      }
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  const adjusted = (pi: Parked): Ask[0] => [
    ...pi.messages,
    pi.first,
    result(0),
    user("adjust"),
  ];
  const unstopped: [string, Script][] = [
    ["ignored", { cancel() {} }],
    ["rejected", { cancel: () => Promise.reject(Error("cancel failed")) }],
  ];
  it.each(unstopped)(
    "waits for a new instruction after a lost Run whose cancellation is %s",
    async (_, script) => {
      const pi = await park(script, { timeoutMs: 100 });
      await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
      const steered = adjusted(pi);
      const reply = await pi.ask(steered);
      expect(reply.errorMessage).toContain("(parked/idle)");
      expect(reply.usage.totalTokens).toBe(101);
      expect(await pi.ask(steered, { toolChoice: "none" })).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("(unconfirmed)"),
        usage: { totalTokens: 0 },
      });
      expect(pi.sdk.log).toEqual(interrupted);
      pi.parkLoop.beginPrompt();
      expect(await pi.ask([...steered, reply, user("continue")])).toMatchObject(
        { stopReason: "stop" },
      );
      expect(pi.received).toEqual([]);
      expect(pi.sdk.log).toEqual([...interrupted, ...finished]);
    },
  );

  it.each(unstopped)(
    "does not repeat steering after a hook timeout when the cancellation is %s",
    async (_, script) => {
      const pi = await park(script);
      const steered = adjusted(pi);
      const reply = await pi.ask(steered, { timeoutMs: 20, onPayload: never });
      expect(piRetries(reply.errorMessage)).toBe(true);
      await pi.parkLoop.clear();
      const repeated = await pi.ask(steered);
      expect(repeated.stopReason).toBe("error");
      expect(repeated.errorMessage).toContain("(unconfirmed)");
      expect(piRetries(repeated.errorMessage)).toBe(false);
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it("does not start steering with changed instructions beside a Run that may still work", async () => {
    const pi = await park({ cancel() {} });
    await pi.parkLoop.clear();
    const steered = adjusted(pi).toSpliced(3, 0, { ...added, content: "new" });
    const reply = await pi.ask(steered);
    expect(reply.errorMessage).toContain("(unconfirmed)");
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it.each(["manual", "threshold"])(
    "does not start steering after %s compaction could not stop the Run",
    async (reason) => {
      const pi = await park({ cancel() {} });
      await pi.parkLoop.beforeCompact({ reason });
      await pi.parkLoop.afterCompact({ reason });
      const reply = await pi.ask(adjusted(pi));
      expect(reply.errorMessage).toContain("(unconfirmed)");
      expect(pi.sdk.log).toEqual(interrupted);
    },
  );

  it("answers a request without tools while an unstopped Run is remembered", async () => {
    const pi = await park({ cancel() {} });
    await pi.parkLoop.clear();
    const alone = [user("summarize")];
    const refused = await pi.ask(alone, { toolChoice: "none" });
    expect(refused.errorMessage).toContain("(unconfirmed)");
    expect((await pi.ask(alone, {}, { tools: [] })).stopReason).toBe("stop");
    for (const messages of [adjusted(pi), adjusted(pi).slice(0, -1)]) {
      const steered = await pi.ask(messages, {}, { tools: [] });
      expect(steered.errorMessage).toContain("(unconfirmed)");
    }
    expect(pi.sdk.log).toEqual([...interrupted, ...finished]);
  });

  it("does not start steering while a send that was aborted may still arrive", async () => {
    const sending = gate();
    const pi = await park({ send: (turn) => turn.n && sending.pass() });
    const controller = new AbortController();
    const reply = pi.ask(adjusted(pi), { signal: controller.signal });
    await sending.reached;
    controller.abort();
    expect((await reply).stopReason).toBe("aborted");
    const repeated = await pi.ask(adjusted(pi));
    expect(repeated.errorMessage).toContain("(unconfirmed)");
    expect(pi.sdk.count("send")).toBe(2);
    sending.open();
    await vi.waitFor(() => expect(pi.sdk.count("cancel")).toBe(2));
  });

  it.each<[string, (pi: Parked) => Ask[0]]>([
    ["directly after the tool results", adjusted],
    [
      "after a summary of the tool results",
      () => [user("checkpoint"), user("adjust")],
    ],
    [
      "after the results of another provider's tools",
      (pi) => adjusted({ ...pi, first: { ...pi.first, provider: "other" } }),
    ],
    [
      "after an answer",
      (pi) => [...pi.messages, { ...pi.first, content: [] }, user("next")],
    ],
  ])(
    "starts a Run beside an unstopped one only for a new prompt, %s",
    async (_, history) => {
      const pi = await park({ cancel() {} });
      await pi.parkLoop.beforeCompact({ reason: "threshold" });
      const steered = await pi.ask(history(pi));
      expect(steered.errorMessage).toContain("(unconfirmed)");
      expect(pi.sdk.log).toEqual(interrupted);
      pi.parkLoop.beginPrompt();
      expect((await pi.ask(history(pi))).stopReason).toBe("stop");
      expect(pi.sdk.log).toEqual([...interrupted, ...finished]);
    },
  );

  it.each<[string, Script, Ask[1]?]>([
    ["only the disposal failed", broken.cleanup!],
    ["another session sends it", { cancel() {} }, { sessionId: "other" }],
  ])("starts a new Run for steering when %s", async (_, script, options) => {
    const pi = await park(script);
    await pi.parkLoop.clear();
    const reply = await pi.ask(adjusted(pi), options);
    expect(reply.stopReason).toBe("stop");
    expect(pi.sdk.log).toEqual([...interrupted, ...finished]);
  });

  it("starts a new Run for steering that arrives after a lost Run is cleaned up", async () => {
    const pi = await park(undefined, { timeoutMs: 100 });
    await vi.waitFor(() => expect(pi.usages).toHaveLength(1));
    const reply = await resume(pi, "nothing", undefined, user("adjust"));
    expect(reply.stopReason).toBe("stop");
    expect(pi.received).toEqual([]);
    expect(pi.sdk.log).toEqual([...interrupted, ...finished]);
  });
});

it.each([false, true])(
  "routes only the matching Pi delta to the SDK and returns a separate answer (error: %s)",
  async (isError) => {
    const { step, ask, messages, received, sdk } = open(oneCall);
    expect((await step()).stopReason).toBe("toolUse");
    expect(received).toEqual([]);
    expect(sdk.log).toEqual(["send"]);
    const onPayload = vi.fn();
    const output = { ...result(0), isError };
    expect(await ask([...messages, output], { onPayload })).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "done" }],
    });
    const delta = { content: output.content, isError };
    expect(JSON.parse(onPayload.mock.calls[0]![0].prompt)).toEqual(delta);
    expect(received).toEqual([[0, delta]]);
    expect(sdk.log).toEqual(finished);
  },
);

it.each<[string, number[][], Settings?, Script?]>([
  [
    "a summary",
    [[0]],
    {},
    {
      async *stream() {
        yield { type: "summary", status: "completed" };
      },
    },
  ],
  ["a parallel call with the same ID", [[0, 0]]],
  ["a repeated ID after a resume", [[0], [0]]],
])("fails closed on %s", async (_, batches, settings, script) => {
  const { step, answered, sdk } = open([batches], settings, script);
  const resumed = batches.length > 1;
  if (resumed) expect((await step()).stopReason).toBe("toolUse");
  const reply = await step(...(resumed ? [result(0)] : []));
  expect(reply.stopReason).toBe("error");
  expect(answered()).toEqual(resumed ? [0] : []);
  expect(sdk.log).toEqual(interrupted);
});

it("cancels a reserved continuation when two Pi results race", async () => {
  const { step, ask, messages, received, sdk } = open(oneCall);
  await step();
  messages.push(result(0));
  const hook = gate();
  const slow = ask(messages, { onPayload: hook.pass });
  await hook.reached;
  expect((await ask(messages)).stopReason).toBe("error");
  hook.open();
  expect((await slow).stopReason).toBe("error");
  expect(received).toEqual([]);
  expect(sdk.log).toEqual(interrupted);
});

it.each(["aborted", "error"])(
  "keeps the owner alive when a different session is %s",
  async (stopReason) => {
    const { step, ask, answered, sdk } = open(oneCall);
    await step();
    const side = await ask([user("run the fixture")], {
      sessionId: "foreign",
      signal: stopReason === "aborted" ? AbortSignal.abort() : undefined,
    });
    expect(side.stopReason).toBe(stopReason);
    expect((await step(result(0))).stopReason).toBe("stop");
    expect(answered()).toEqual([0]);
    expect(sdk.log).toEqual(finished);
  },
);

it("does not dispatch a replacement if the session changes during cancellation", async () => {
  const cancelling = gate();
  const { step, parkLoop, received, sdk } = open(
    oneCall,
    {},
    {
      async cancel(turn) {
        await cancelling.pass();
        turn.status = "cancelled";
      },
    },
  );
  await step();
  const reply = step(result(0), user("adjust"));
  await cancelling.reached;
  const clearing = parkLoop.clear();
  cancelling.open();
  await clearing;
  expect((await reply).stopReason).toBe("error");
  expect(received).toEqual([]);
  expect(sdk.log).toEqual(interrupted);
});

describe("parallel batches", () => {
  it("routes out-of-order results and a subsequent call without another SDK send", async () => {
    const { step, received, usages, sdk } = open([[[0, 1], [2]]]);
    expect((await step()).stopReason).toBe("toolUse");
    expect((await step(result(1), result(0))).content).toMatchObject([
      { type: "text", text: "batch-1" },
      { type: "toolCall", id: "call-2" },
    ]);
    const last = await step(result(2));
    expect(last.stopReason).toBe("stop");
    expect(last.usage.totalTokens).toBe(56);
    expect(received).toEqual(
      [0, 1, 2].map((n) => {
        const { content, isError } = result(n);
        return [n, { content, isError }];
      }),
    );
    expect(sdk.log).toEqual(finished);
    expect(usages[0]![1].performance).toMatchObject({
      observedModelCalls: 2,
      modelCallInputs: [100, 101],
      batches: 2,
      parks: 2,
      toolCalls: 3,
      parkMs: expect.any(Number),
    });
  });

  it.each<[string, Ask[0], Settings?]>([
    ["missing", [result(0)]],
    ["missing at the Run limit", [result(0)], { MAX_CALLS: 2 }],
    ["duplicate", [result(0), result(0)]],
    ["wrongly named", [result(0), { ...result(1), toolName: "read" }]],
    ["extra", [0, 1, 2].map(result)],
  ])(
    "rejects the entire %s result set before releasing even one callback",
    async (_, added, settings) => {
      const { step, received, sdk } = open([[[0, 1]]], settings);
      await step();
      expect((await step(...added)).stopReason).toBe("error");
      expect(received).toEqual([]);
      expect(sdk.log).toEqual(interrupted);
    },
  );

  it.each(["unchanged", "edited", "reordered"])(
    "matches a preamble split by thinking: %s",
    async (change) => {
      const { step, answered, sdk } = open(
        oneCall,
        {},
        {
          async send(turn) {
            await turn.text("before");
            await turn.think("plan");
          },
        },
      );
      const { content } = await step();
      expect(content.map(({ type }) => type)).toEqual([
        "text",
        "thinking",
        "text",
        "toolCall",
      ]);
      if (change === "edited") content[2] = { type: "text", text: "changed" };
      if (change === "reordered") content.push(...content.splice(2, 1));
      const matches = change === "unchanged";
      const reply = await step(result(0));
      expect(reply.stopReason).toBe(matches ? "stop" : "error");
      expect(answered()).toEqual(matches ? [0] : []);
      expect(sdk.log).toEqual(matches ? finished : interrupted);
    },
  );

  it.each([
    ["nothing", undefined],
    ["user", "(history)"],
    ["arguments", "(history)"],
    ["result", "(history)"],
    ["result and steering", "(restart)"],
  ])(
    "rechecks the entire Pi prefix after reversed Unicode results: %s changed",
    async (change, reason) => {
      const { step, messages, answered, sdk } = open([[[0, 1], [2], [3]]]);
      const opening = user('日本語🙂\n"\\] , [\ud800'.repeat(1024));
      messages[0] = opening;
      const first = await step();
      const prior = result(1);
      prior.content[0]!.text = '🤔\n] , ["\\\udfff';
      await step(prior, result(0));
      expect((await step(result(2))).stopReason).toBe("toolUse");
      if (change === "user") opening.content += "!";
      if (change === "arguments") callsOf(first)[0]!.arguments.n = 9;
      if (change.startsWith("result")) prior.content[0]!.text += "!";
      const steering = change.endsWith("steering") ? [user("adjust")] : [];
      const reply = await step(result(3), ...steering);
      expect(reply.stopReason).toBe(reason ? "error" : "stop");
      if (reason) expect(reply.errorMessage).toContain(reason);
      expect(answered()).toEqual(range(reason ? 3 : 4));
      expect(sdk.log).toEqual(reason ? interrupted : finished);
    },
  );

  it("resolves an entire batch exactly once and rejects the next stale turn", async () => {
    const ids = range(8);
    const pi = open([[ids]]);
    expect((await exhaust(pi, [ids])).stopReason).toBe("stop");
    pi.messages.pop();
    expect((await pi.step()).stopReason).toBe("error");
    expect(pi.answered()).toEqual(ids);
    expect(pi.sdk.log).toEqual(finished);
  });
});

describe("repeated operations", () => {
  const warning = "Change approach";
  const alike = (n: number) => ({ n: n % 2 });
  const same = (n: number) => ({
    ...result(n),
    content: result(n % 2).content,
  });

  it("warn once per batch, stop before the fifth delivery and stay paused", async () => {
    const batches = range(6).map((i) => [2 * i, 2 * i + 1]);
    const pi = open([batches], {}, {}, alike);
    const fifth = await exhaust(pi, batches.slice(0, 5), same);
    for (const reply of [fifth, await pi.step()])
      expect(reply).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("5 consecutive turns"),
      });
    expect(
      pi.received.map(([n, value]) => [
        n,
        (value as { isError: boolean }).isError,
        JSON.stringify(value).split(warning).length - 1,
      ]),
    ).toEqual(
      range(8).map((n) => [n, n % 2 === 1, n === 5 || n === 7 ? 1 : 0]),
    );
    expect(JSON.stringify(pi.messages)).not.toContain(warning);
    expect(pi.sdk.log).toEqual(interrupted);
  });

  it("are still counted across rollovers", async () => {
    const batches = [[0], [2], [4], [6], [8]];
    const pi = open(
      batches.map((batch) => [batch]),
      { MAX_CALLS: 1, MAX_ROLLOVERS: 8 },
      {},
      alike,
    );
    const fifth = await exhaust(pi, batches, same);
    expect(fifth.errorMessage).toContain("5 consecutive turns");
    expect(pi.received).toEqual([]);
    expect(pi.sdk.turns).toHaveLength(5);
    expect(pi.sdk.turns[3]!.prompt).toContain(warning);
  });
});

describe("Run capacity", () => {
  it.each<[string, Settings, number[][][], number[]]>([
    ["31 calls", {}, [[range(31)]], range(31)],
    ["32 calls", {}, [[range(32)], []], []],
    ["64 calls", {}, [[range(64)], []], []],
    [
      "an explicit threshold",
      { ROLLOVER_AT: 4, MAX_CALLS: 6 },
      [[range(2), range(3, 2)], []],
      [0, 1],
    ],
    [
      "room for the next batch under a small Run cap",
      { MAX_CALLS: 8 },
      [[range(4)], [range(5, 4)], []],
      [],
    ],
  ])("finishes with %s", async (_, settings, runs, answered) => {
    const pi = open(runs, settings);
    expect((await exhaust(pi, runs.flat())).stopReason).toBe("stop");
    expect(pi.answered()).toEqual(answered);
    expect(pi.sdk.log).toEqual([
      ...runs.slice(1).flatMap(() => interrupted),
      ...finished,
    ]);
    for (const [i, { prompt }] of pi.sdk.turns.slice(1).entries()) {
      expect(pi.usages[i + 1]![1].recovery).toBe("rollover");
      for (const n of runs.slice(0, i + 1).flat(2))
        expect(prompt.split(`"value-${n}"`)).toHaveLength(2);
    }
  });

  const savings = { trimToolResults: true };
  const long = (n: number) => {
    const pad = "x".repeat(5000);
    const text = `first-${n} ${pad} middle-${n} ${pad} last-${n}`;
    return { ...result(n), content: [{ type: "text" as const, text }] };
  };

  it("sends unread results in full when a held call ends the Run", async () => {
    const { name } = tools[1]!;
    const { step, sdk } = open(
      [],
      { ROLLOVER_AT: 14 },
      {
        async wait(turn) {
          if (turn.n) return { result: "done" };
          const call = async (n: number) => {
            await turn.delta({
              type: "tool-call-started",
              callId: `call-${n}`,
              modelCallId: "m0",
              toolCall: {
                type: "mcp",
                args: {
                  providerIdentifier: "custom-user-tools",
                  toolName: name,
                  args: { n },
                },
              },
            });
            return turn.call(name, { n }, `call-${n}`);
          };
          held = () => void call(13).catch(() => {});
          await Promise.all(range(13).map(call));
          return new Promise(() => {});
        },
      },
      undefined,
      { savings },
    );
    let held = () => {};
    const answer = (n: number) => ({ ...long(n), toolName: name });
    expect(callsOf(await step())).toHaveLength(13);
    held();
    const late = await step(...range(13).map(answer));
    expect(callsOf(late).map(({ id }) => id)).toEqual(["call-13"]);
    expect((await step(answer(13))).stopReason).toBe("stop");
    const { prompt } = sdk.turns[1]!;
    for (const n of range(14)) expect(prompt).toContain(` middle-${n} `);
  });

  it.each([
    ["nothing", "stop", ""],
    ["a shortened result", "error", "(history)"],
    ["a shortened result and steering", "error", "(restart)"],
  ])(
    "compares full results with %s changed",
    async (change, stopReason, reason) => {
      const batches = [range(13), [13], [14], [15]];
      const pi = open([batches], {}, {}, undefined, { savings });
      const old = long(12);
      const parked = await exhaust(pi, batches.slice(0, 3), (n) =>
        n === 12 ? old : long(n),
      );
      expect(callsOf(parked).map(({ id }) => id)).toEqual(["call-15"]);
      const { transcript } = buildPrompt(
        normalizeContext({ messages: pi.messages }),
      );
      expect(JSON.stringify(transcript)).toContain("middle-12");
      expect(JSON.stringify(shortenOldResults(transcript, 4096))).not.toContain(
        "middle-12",
      );
      if (change !== "nothing") {
        const [part] = old.content;
        part!.text = part!.text.replace("middle", "MIDDLE");
      }
      const steering = change.endsWith("steering") ? [user("adjust")] : [];
      const reply = await pi.step(long(15), ...steering);
      expect(reply.stopReason).toBe(stopReason);
      expect(reply.errorMessage ?? "").toContain(reason);
    },
  );

  const over64 =
    "PI_CURSOR_SDK_MAX_CALLS=64, at least 65 requested in this Run";
  it.each<[string, Settings, number[][][], excess: number[], string]>([
    ["65 calls at once", {}, [[]], range(65), over64],
    ["34 calls after 31", {}, [[range(31)]], range(34, 31), over64],
    [
      "one call after 64 without rollovers",
      { MAX_ROLLOVERS: 0 },
      [[range(32), range(32, 32)]],
      [64],
      over64,
    ],
    [
      "one call after an explicit 32",
      { MAX_ROLLOVERS: 0, MAX_CALLS: 32 },
      [range(32).map((n) => [n])],
      [32],
      "PI_CURSOR_SDK_MAX_CALLS=32",
    ],
    [
      "a second call after the last rollover",
      { MAX_CALLS: 1 },
      [[[0]], [[1]], [[2]], [[3]]],
      [4],
      "PI_CURSOR_SDK_MAX_CALLS=1, at least 2 requested in this Run",
    ],
  ])("withholds %s", async (_, settings, runs, excess, message) => {
    const last = runs.at(-1)!;
    const pi = open([...runs.slice(0, -1), [...last, excess]], settings);
    const reply = await exhaust(pi, runs.flat());
    expect(reply.stopReason).toBe("error");
    expect(reply.errorMessage).toContain(message);
    expect(callsOf(reply)).toEqual([]);
    expect(pi.answered()).toEqual(last.flat());
    expect(pi.sdk.log).toEqual(runs.flatMap(() => interrupted));
  });

  it("does not add capacity settings to the model prompt", async () => {
    const custom = { ROLLOVER_AT: 17, MAX_CALLS: 40 };
    const [standard, changed] = [open(oneCall), open(oneCall, custom)];
    for (const pi of [standard, changed]) await exhaust(pi, [[0]]);
    const prompts = ({ sdk }: Pi) => sdk.turns.map(({ prompt }) => prompt);
    expect(prompts(changed)).toEqual(prompts(standard));
  });
});

describe("usage of retired Runs", () => {
  const retired = (inputTokens: number, status = "aborted") => [
    { source: "sdk-model-calls", inputTokens },
    { status },
  ];
  const completed = [
    { source: "sdk-run", inputTokens: 50 },
    { status: "finished" },
  ];

  it("counts each model call once and adds the final Run totals", async () => {
    const { step, usages } = open([[[0], [1]]], {
      MAX_CALLS: 2,
      ROLLOVER_AT: 2,
    });
    expect((await step()).usage.totalTokens).toBe(0);
    expect((await step(result(0))).usage.totalTokens).toBe(0);
    expect((await step(result(1))).usage).toMatchObject({
      input: 219,
      output: 8,
      cacheRead: 25,
      cacheWrite: 7,
      reasoning: 4,
      totalTokens: 259,
    });
    expect(usages).toMatchObject([retired(201), completed]);
  });

  it.each<[string, Settings, number[][][], totals: number[], object[][]]>([
    [
      "two rollovers with the same model call IDs",
      {},
      [[[0]], [[1]]],
      [0, 101, 157],
      [retired(100), retired(100), completed],
    ],
    [
      "a rollover and a failed Run",
      { MAX_ROLLOVERS: 1 },
      [[[0]], [[1], [2]]],
      [0, 101, 101],
      [retired(100), retired(100, "error")],
    ],
  ])(
    "is charged once to the reply that follows %s",
    async (_, settings, runs, totals, reports) => {
      const { step, usages } = open(runs, { MAX_CALLS: 1, ...settings });
      const replies = [
        await step(),
        await step(result(0)),
        await step(result(1)),
      ];
      expect(replies.map(({ usage }) => usage.totalTokens)).toEqual(totals);
      expect(usages).toMatchObject(reports);
    },
  );

  it("is never fabricated when the SDK reports none", async () => {
    const { step, usages } = open(
      oneCall,
      { MAX_CALLS: 1 },
      {
        async wait(turn) {
          if (turn.n) return;
          await turn.start("call-0");
          await turn.call("read", {}, "call-0");
        },
      },
    );
    await step();
    expect((await step(result(0))).usage.totalTokens).toBe(0);
    expect(usages).toMatchObject([
      [{ source: "unreported" }, {}],
      [{ source: "unreported" }, {}],
    ]);
  });
});
