import { existsSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Agent } from "@cursor/sdk";
import type {
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultWorkspaceRemoval } from "../src/agent-owner.js";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { AgentOwner } from "../src/run-contract.js";
import { createTextReuse } from "../src/text-reuse.js";
import {
  delay,
  fakeSdk,
  gate,
  observeWithPi,
  openChat,
  piRetries,
  tool,
  user,
  type Script,
} from "./kit.js";

type Sdk = ReturnType<typeof fakeSdk>;
type Chat = ReturnType<typeof open>;

const answers: Script = {
  wait: async ({ n }) => ({ result: `answer-${n}` }),
  store: (stored) => stored,
};
const owners = ({ turns, agents }: Sdk) =>
  turns.map(({ options }) => agents.indexOf(options));
const kept = ({ agents }: Sdk) =>
  agents.map(({ local }) => existsSync(local!.cwd!));

function open(script?: Script) {
  const textReuse = createTextReuse();
  onTestFinished(textReuse.clear);
  const sdk = fakeSdk({ ...answers, ...script });
  return { ...openChat(sdk, {}, { textReuse }), textReuse, sdk };
}

describe("in a real Pi session", () => {
  const using = (textReuse: ReturnType<typeof createTextReuse>) => ({
    deps: { textReuse },
    session: { customTools: undefined },
  });

  it("retains a clean Agent and drops abandoned history", async () => {
    const textReuse = createTextReuse();
    await observeWithPi(
      answers,
      using(textReuse),
      async ({ session, manager, sdk }) => {
        const first = manager.getLeafId()!;
        await session.prompt("abandoned branch");
        expect(sdk.turns[1]!.prompt).toBe("abandoned branch");
        await session.navigateTree(first);
        await session.prompt("new branch");
        expect(owners(sdk)).toEqual([0, 0, 1]);
        expect(sdk.turns[2]!.prompt).toContain('"Observe"');
        expect(sdk.turns[2]!.prompt).not.toContain("abandoned branch");
        await vi.waitFor(() => expect(kept(sdk)).toEqual([false, true]));
        await textReuse.clear();
        expect(kept(sdk)).toEqual([false, false]);
        expect(sdk.count("dispose")).toBe(2);
      },
    );
  });

  it("does not let automatic retry replay an ambiguous reused send", async () => {
    await observeWithPi(
      {
        ...answers,
        send({ n }) {
          if (n) throw Error("503 Service Unavailable");
        },
      },
      using(createTextReuse()),
      async ({ session, sdk }) => {
        await session.prompt("might already be accepted");
        await session.waitForIdle();
        expect(owners(sdk)).toEqual([0, 0]);
        expect(sdk.log).toEqual(["send", "send", "dispose"]);
        expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
      },
    );
  });

  it("expires the idle owner after disposal without a shutdown event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    let idle!: Sdk;
    await observeWithPi(
      answers,
      using(createTextReuse(1000)),
      async ({ session, sdk }) => {
        idle = sdk;
        await vi.advanceTimersByTimeAsync(900);
        await session.prompt("second");
        expect(owners(sdk)).toEqual([0, 0]);
      },
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(idle.count("dispose")).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(idle.count("dispose")).toBe(1);
    vi.useRealTimers();
    await vi.waitFor(() => expect(kept(idle)).toEqual([false]));
  });
});

describe("a changed second request", () => {
  type Request = Chat & {
    options: SimpleStreamOptions;
    context: NonNullable<Parameters<Chat["ask"]>[2]>;
  };
  type Change = (request: Request) => unknown;
  async function second(chat: Chat, change: Change) {
    await chat.step();
    const request: Request = { ...chat, options: {}, context: {} };
    change(request);
    return chat.ask(
      [...chat.messages, user("new request")],
      request.options,
      request.context,
    );
  }

  it.each<[string, Change]>([
    ["tools", ({ context }) => (context.tools = [tool("synthetic")])],
    ["session", ({ options }) => (options.sessionId = "other")],
    ["instructions", ({ context }) => (context.systemPrompt = "changed")],
    [
      "answer",
      ({ messages }) =>
        Object.assign(messages[1]!, {
          content: [{ type: "text", text: "regenerated" }],
        }),
    ],
  ])(
    "replays the history to another Agent after new %s",
    async (changed, change) => {
      const chat = open();
      const reply = await second(chat, change);
      const { prompt } = chat.sdk.turns[1]!;
      expect(reply.stopReason).toBe("stop");
      expect(owners(chat.sdk)).toEqual([0, 1]);
      expect(prompt).toContain("run the fixture");
      expect(prompt).toContain(
        changed === "answer" ? "regenerated" : "answer-0",
      );
      if (changed === "answer") expect(prompt).not.toContain("answer-0");
    },
  );

  it.each<[string, Change, stopReason?: string]>([
    [
      "is aborted",
      ({ options }) => {
        const controller = new AbortController();
        options.signal = controller.signal;
        options.onPayload = () => controller.abort();
      },
      "aborted",
    ],
    [
      "has its payload replaced",
      ({ options }) => (options.onPayload = () => ({ prompt: "replacement" })),
    ],
    [
      "is invalidated",
      ({ options, textReuse }) => (options.onPayload = textReuse.clear),
    ],
    ["fails to send", () => {}],
  ])(
    "neither sends nor repeats a delta that %s",
    async (failure, change, stopReason = "error") => {
      const fails = failure === "fails to send";
      const chat = open({
        send({ n }) {
          if (fails && n === 1) throw Error("503 Service Unavailable");
        },
      });
      const reply = await second(chat, change);
      expect(reply.stopReason).toBe(stopReason);
      expect(piRetries(reply.errorMessage)).toBe(false);
      expect(chat.sdk.log).toEqual([
        "send",
        ...(fails ? ["send"] : []),
        "dispose",
      ]);
      await chat.step(user("after refusal"));
      expect(owners(chat.sdk).at(-1)).toBe(1);
      expect(chat.sdk.turns.at(-1)!.prompt).toContain("run the fixture");
    },
  );

  it("releases an undispatched Agent while its session is invalidated", async () => {
    const chat = open();
    let released: boolean[] | undefined;
    const reply = await second(chat, ({ options, textReuse, sdk }) => {
      options.onPayload = async () => {
        await textReuse.clear();
        released = kept(sdk);
      };
    });
    expect(released).toEqual([false]);
    expect(reply.stopReason).toBe("error");
    expect(chat.sdk.log).toEqual(["send", "dispose"]);
  });
});

it("leaves the Agent of the conversation alone when Pi opts out of continuation", async () => {
  const chat = open();
  await chat.step();
  const aside = [...chat.messages, user("aside")];
  const reply = await chat.ask(aside, { disableContinuation: true });
  expect(reply.stopReason).toBe("stop");
  expect(chat.sdk.turns[1]!.prompt).toContain("run the fixture");
  await chat.step(user("next"));
  expect(owners(chat.sdk)).toEqual([0, 1, 0]);
  expect(chat.sdk.turns[2]!.prompt).toBe("next");
});

it("disposes an Agent that no longer matches before the new answer is complete", async () => {
  const answering = gate();
  const chat = open({
    async wait({ n }) {
      if (n) await answering.pass();
      return { result: `answer-${n}` };
    },
  });
  await chat.step();
  const history = [...chat.messages, user("next")];
  const reply = chat.ask(history, { apiKey: "other" });
  await answering.reached;
  await vi.waitFor(() => expect(kept(chat.sdk)).toEqual([false, true]));
  answering.open();
  expect((await reply).stopReason).toBe("stop");
});

it("does not reuse an Agent after a stream hook failed", async () => {
  const chat = open({
    async wait(turn) {
      if (turn.n) return { result: "next" };
      await turn.text("A");
      await turn.text("lost").catch(() => {});
      await turn.think("thinking").catch(() => {});
      await turn.text("B");
      return { result: "B" };
    },
  });
  const reply = await chat.ask(chat.messages, {
    onProviderStreamEvent(event) {
      if (JSON.stringify(event).includes("lost")) throw Error("hook failed");
    },
  });
  expect(reply.stopReason).toBe("stop");
  expect(chat.sdk.log).toEqual(["send", "dispose"]);
});

describe.each([false, true])("with an Agent to reuse: %s", (reuse) => {
  async function opened() {
    const chat = open();
    if (reuse) await chat.step();
    else chat.messages.pop();
    return chat;
  }

  it("matches the sent transcript when a payload hook edits Pi history", async () => {
    const { sdk, messages, step, ask } = await opened();
    const part = { type: "text" as const, text: "sent text" };
    messages.push({ ...user(""), content: [part] });
    const reply = await ask(messages, {
      onPayload: () => void (part.text = "unsent edit"),
    });
    expect(reply.stopReason).toBe("stop");
    expect(sdk.turns.at(-1)!.prompt).toContain("sent text");
    expect(sdk.turns.at(-1)!.prompt).not.toContain("unsent edit");
    expect((await step(reply, user("follow-up"))).stopReason).toBe("stop");
    expect(owners(sdk).at(-1)).toBe(1);
    expect(sdk.turns.at(-1)!.prompt).toContain("unsent edit");
  });

  it("disposes the Agent if Pi aborts before publishing the completed turn", async () => {
    const { sdk, textReuse, messages, step, ask } = await opened();
    const controller = new AbortController();
    const { begin } = textReuse;
    vi.spyOn(textReuse, "begin").mockImplementationOnce((input) => {
      const lease = begin(input);
      const { finish } = lease;
      return Object.assign(lease, {
        async finish(content?: unknown) {
          const publish = await finish(content);
          controller.abort();
          return publish;
        },
      });
    });
    messages.push(user("aborted at completion"));
    const reply = await ask(messages, { signal: controller.signal });
    expect(reply.stopReason).toBe("aborted");
    expect(sdk.count("dispose")).toBe(1);
    await vi.waitFor(() => expect(kept(sdk)).toEqual([false]));
    const next = await step({ ...reply, stopReason: "stop" }, user("next"));
    expect(next.stopReason).toBe("stop");
    expect(owners(sdk).at(-1)).toBe(1);
  });
});

describe("when Cursor finishes a Run", () => {
  type Store = NonNullable<Script["store"]>;
  const edit =
    (n: number, change: (answers: string[]) => string[]): Store =>
    (stored) =>
      stored.map((turn, i) =>
        i === n ? { ...turn, answers: change(turn.answers) } : turn,
      );
  const replays: [string, Store][] = [
    ["nothing", () => []],
    ["the question only", edit(1, () => [])],
    ["the start of the answer", edit(1, () => ["yes"])],
    ["a later answer only", edit(0, () => [])],
    ["one turn less", (stored) => stored.slice(0, 1)],
    ["one turn more", (stored) => [...stored, stored[0]!]],
  ];
  it.each(replays)("replays the history if it stored %s", async (_, store) => {
    const { sdk, step } = open({
      wait: async () => ({ result: "yes, no, yes" }),
      store: (stored, turn) => (turn.n ? store(stored, turn) : stored),
    });
    await step();
    expect((await step(user("second"))).stopReason).toBe("stop");
    await vi.waitFor(() => expect(kept(sdk)).toEqual([false]));
    await step(user("third"));
    expect(owners(sdk)).toEqual([0, 0, 1]);
    expect(sdk.turns[2]!.prompt).toContain("run the fixture");
    expect(sdk.turns[2]!.prompt).toContain("yes, no, yes");
  });

  const thinking: Script = {
    async wait(turn) {
      await turn.text("first part.");
      await turn.think("hm");
      await turn.text("last part");
      return { result: "last part" };
    },
  };
  it.each([
    ["keeps", ["first part.", "last part"], [0, 0]],
    ["does not keep", ["last part"], [0, 1]],
  ])(
    "%s an Agent that stored %j around thinking",
    async (_, answers, expected) => {
      const { sdk, step } = open({
        ...thinking,
        store: (stored) => stored.map((turn) => ({ ...turn, answers })),
      });
      await step();
      await step(user("next"));
      expect(owners(sdk)).toEqual(expected);
    },
  );

  function holdRead() {
    const reading = gate();
    const { list } = Agent.messages;
    const spy = vi.spyOn(Agent.messages, "list");
    onTestFinished(() => spy.mockRestore());
    spy.mockImplementation(async (...args) => {
      await reading.pass();
      return list(...args);
    });
    return reading;
  }

  it("answers before it reads what was stored, and lets the next request wait for it", async () => {
    const reading = holdRead();
    const { sdk, step } = open();
    expect((await step()).stopReason).toBe("stop");
    await reading.reached;
    const next = step(user("next"));
    await nextTurn();
    expect(sdk.count("send")).toBe(1);
    reading.open();
    expect((await next).stopReason).toBe("stop");
    expect(owners(sdk)).toEqual([0, 0]);
  });

  it("replays the history after a second of waiting", async () => {
    holdRead();
    const { sdk, step } = open();
    await step();
    expect((await step(user("next"))).stopReason).toBe("stop");
    expect(owners(sdk)).toEqual([0, 1]);
    await vi.waitFor(() => expect(kept(sdk)[0]).toBe(false));
  });

  it("stops waiting when Pi aborts", async () => {
    holdRead();
    const { sdk, messages, step, ask } = open();
    await step();
    const controller = new AbortController();
    const { signal } = controller;
    const next = ask([...messages, user("next")], { signal });
    await nextTurn();
    const start = performance.now();
    controller.abort();
    expect((await next).stopReason).toBe("aborted");
    expect(performance.now() - start).toBeLessThan(500);
    expect(sdk.log).toEqual(["send", "dispose"]);
    await step(user("again"));
    expect(owners(sdk)).toEqual([0, 1]);
  });

  it("sends nothing after a session event during the read", async () => {
    const reading = holdRead();
    const { sdk, step, textReuse } = open();
    await step();
    const next = step(user("next"));
    await nextTurn();
    await textReuse.clear();
    expect(kept(sdk)).toEqual([false]);
    reading.open();
    const reply = await next;
    expect(reply.stopReason).toBe("error");
    expect(reply.errorMessage).toContain("invalidated before sending");
    expect(sdk.log).toEqual(["send", "dispose"]);
  });

  it("replays the history if another request overlaps before the end of a good read", async () => {
    const reading = holdRead();
    const disposal = gate();
    const { sdk, messages, step, ask } = open({ dispose: disposal.pass });
    await step();
    const waiting = ask([...messages, user("waiting")]);
    await nextTurn();
    const overlap = ask([...messages, user("overlap")]);
    await disposal.reached;
    reading.open();
    await vi.waitFor(() => expect(owners(sdk).sort()).toEqual([0, 1, 2]));
    disposal.open();
    for (const reply of [waiting, overlap])
      expect((await reply).stopReason).toBe("stop");
    // Either request can be sent first.
    const sent = sdk.turns.find(({ prompt }) => prompt.includes("waiting"));
    expect(sent!.prompt).toContain("run the fixture");
  });

  it("sends the text that Pi passed, even if Pi edits it during the read", async () => {
    const reading = holdRead();
    const { sdk, messages, step, ask } = open();
    await step();
    const message = user("intended");
    const next = ask([...messages, message]);
    await nextTurn();
    message.content = "changed";
    reading.open();
    await next;
    expect(sdk.turns[1]!.prompt).toBe("intended");
  });

  it.each(["session", "other"])(
    "starts a Run with tools during the read and leaves it alone (session %s)",
    async (sessionId) => {
      const reading = holdRead();
      const { sdk, messages, step, ask } = open({
        wait: (turn) =>
          turn.options.tools!.length
            ? turn.play("start:0/call:0")
            : Promise.resolve({ result: "answer" }),
      });
      await step();
      const waiting = ask([...messages, user("next")]);
      await nextTurn();
      const request = ask(
        [user("Observe")],
        { sessionId },
        { tools: [tool("observe")] },
      );
      expect((await request).stopReason).toBe("toolUse");
      expect(sdk.count("send")).toBe(2);
      const before = sdk.count("cancel");
      reading.open();
      expect((await waiting).stopReason).toBe("stop");
      expect(sdk.turns[2]!.prompt).toContain("run the fixture");
      expect(sdk.count("cancel")).toBe(before);
    },
  );

  function holdFirstDisposal(store: Store = () => []) {
    const disposal = gate();
    let count = 0;
    const script: Script = {
      wait: (turn) =>
        turn.options.tools!.length
          ? turn.play("start:0/call:0")
          : Promise.resolve({ result: "answer" }),
      store,
      dispose: () => (count++ ? undefined : disposal.pass()),
    };
    return { disposal, ...open(script) };
  }

  it("waits at a session event until all incomplete Agents are disposed", async () => {
    const { disposal, sdk, step, textReuse } = holdFirstDisposal();
    await step();
    await disposal.reached;
    await step(user("next"));
    await vi.waitFor(() => expect(kept(sdk)).toEqual([true, false]));
    const cleared = vi.fn();
    const clearing = textReuse.clear().then(cleared);
    await delay(20);
    expect(cleared).not.toHaveBeenCalled();
    disposal.open();
    await clearing;
    expect(kept(sdk)).toEqual([false, false]);
  });

  it("passes on tool calls while an incomplete Agent is still being disposed", async () => {
    const { disposal, sdk, step, ask } = holdFirstDisposal();
    await step();
    await disposal.reached;
    const tools = [tool("observe")];
    const reply = await ask([user("Observe")], {}, { tools });
    expect(reply.stopReason).toBe("toolUse");
    expect(kept(sdk)[0]).toBe(true);
    disposal.open();
  });

  type Held = ReturnType<typeof holdFirstDisposal>;
  const next = ({ messages }: Held) => [...messages, user("next")];
  it.each<[string, string, (chat: Held) => Promise<{ stopReason: string }>]>([
    [
      "that does not match",
      "stop",
      (chat) => chat.ask(next(chat), { apiKey: "other" }),
    ],
    [
      "with tools",
      "toolUse",
      ({ ask }) => ask([user("Observe")], {}, { tools: [tool("observe")] }),
    ],
    [
      "that fails",
      "error",
      (chat) =>
        chat.ask(next(chat), {
          onPayload: () => Promise.reject(Error("hook failed")),
        }),
    ],
    [
      "that overlaps another one",
      "stop",
      async (chat) => {
        const hook = gate();
        const first = chat.ask(next(chat), { onPayload: hook.pass });
        await hook.reached;
        const reply = await chat.ask(next(chat));
        hook.open();
        expect((await first).stopReason).toBe("error");
        return reply;
      },
    ],
  ])(
    "ends a request %s while an earlier Agent is still being disposed",
    async (_, stopReason, request) => {
      const chat = holdFirstDisposal((stored) => stored);
      const { disposal, sdk, step, textReuse } = chat;
      await step();
      const reply = await request(chat);
      await disposal.reached;
      expect(reply.stopReason).toBe(stopReason);
      expect(kept(sdk)[0]).toBe(true);
      const cleared = vi.fn();
      const clearing = textReuse.clear().then(cleared);
      await delay(20);
      expect(cleared).not.toHaveBeenCalled();
      disposal.open();
      await clearing;
      expect(kept(sdk)[0]).toBe(false);
    },
  );
});

it.each([true, false])(
  "registers a disposal before it starts (fails at once: %s)",
  async (fails) => {
    const textReuse = createTextReuse();
    const disposal = gate();
    const cleared = vi.fn();
    const dispose = vi.fn(() => {
      if (fails) throw Error("disposal failed");
      void textReuse.clear().then(cleared);
      return disposal.pass();
    });
    const messages = [user("hello")];
    const begin = () =>
      textReuse.begin({
        sessionId: "session",
        replay: { instructions: "", transcript: messages, tools: [] },
        context: { messages } as unknown as TranscriptContext,
        model: { provider: "cursor-sdk", id: "auto" },
        identity: [],
      });
    const lease = begin();
    lease.transport!.hold({ dispose } as unknown as AgentOwner);
    await lease.finish();
    await nextTurn();
    expect(dispose).toHaveBeenCalledOnce();
    expect(cleared).not.toHaveBeenCalled();
    expect(begin().transport).toBeDefined();
    disposal.open();
    await textReuse.clear();
  },
);

it.each<[string, string[], Script?, stuck?: boolean]>([
  ["is disposed", ["agent-disposed"]],
  [
    "cannot be disposed",
    ["cleanup-failed"],
    { dispose: () => Promise.reject(Error("disposal failed")) },
  ],
  ["leaves its workspace", ["agent-disposed", "cleanup-failed"], {}, true],
])(
  "traces that a retained Agent %s, for the last send that retained it",
  async (_, expected, script, stuck = false) => {
    const textReuse = createTextReuse();
    const sdk = fakeSdk({ ...answers, ...script });
    const noteTrace = vi.fn<NonNullable<CompletionDependencies["noteTrace"]>>();
    const workspaceRemoval = {
      ...defaultWorkspaceRemoval,
      remove(path: string) {
        if (!stuck) return defaultWorkspaceRemoval.remove(path);
        stuck = false;
        return Promise.reject(Error("removal failed"));
      },
    };
    const { step } = openChat(
      sdk,
      {},
      {
        textReuse,
        complete: (request) =>
          runCompletion(request, {
            createAgent: sdk.createAgent,
            noteTrace,
            workspaceRemoval,
          }),
      },
    );
    await step();
    expect((await step(user("next"))).stopReason).toBe("stop");
    expect(owners(sdk)).toEqual([0, 0]);
    await textReuse.clear();
    const rows = noteTrace.mock.calls.map(([entry]) => entry);
    const last = rows.findLast(({ phase }) => phase === "dispatch")!;
    const sent = ["dispatch", "run-acquired", "agent-retained", "terminal"];
    expect(rows.map(({ phase }) => phase)).toEqual([
      ...sent,
      ...sent,
      ...expected,
    ]);
    for (const { attemptId } of rows.slice(sent.length))
      expect(attemptId).toBe(last.attemptId);
    await vi.waitFor(() => expect(kept(sdk)).toEqual([false]));
  },
);

it("does not retain an Agent after the SDK reports a summary late", async () => {
  const { sdk, step } = open({
    async *stream({ n }) {
      if (n) return;
      await nextTurn();
      yield { type: "summary", status: "completed" };
    },
  });
  expect((await step()).stopReason).toBe("stop");
  expect(sdk.log).toEqual(["send", "dispose"]);
  await step(user("after SDK summary"));
  expect(owners(sdk)).toEqual([0, 1]);
  expect(sdk.turns[1]!.prompt).toContain("run the fixture");
});

it("does not let an overlapping request publish or borrow a stale continuation", async () => {
  const { sdk, messages, step, ask } = open();
  await step();
  const hook = gate();
  const held = ask([...messages, user("held")], { onPayload: hook.pass });
  await hook.reached;
  await step(user("overlap"));
  hook.open();
  expect((await held).stopReason).toBe("error");
  expect(owners(sdk)).toEqual([0, 1]);
  expect(sdk.turns[1]!.prompt).toContain("run the fixture");
  await step(user("after overlap"));
  expect(owners(sdk)).toEqual([0, 1, 2]);
});

it("does not retain a text continuation while an ineligible side request is pending", async () => {
  const { sdk, step, ask } = open();
  const hook = gate();
  const side = ask([user("auxiliary request")], {
    sessionId: undefined,
    onPayload: hook.pass,
  });
  await hook.reached;
  await step();
  await step(user("next"));
  expect(owners(sdk)).toEqual([0, 1]);
  expect(sdk.turns[1]!.prompt).toContain("run the fixture");
  hook.open();
  await side;
});
