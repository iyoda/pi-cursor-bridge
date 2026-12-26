import { it, expect, vi } from "vitest";
import {
  normalizeContext,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { BridgeRun } from "../src/run-contract.js";
import { createParkLoop } from "../src/park-loop.js";
import { createCursorSdkProvider } from "../src/provider.js";

const model = {
  id: "auto",
  provider: "cursor-sdk",
  api: "cursor-sdk-api",
} as Model<"cursor-sdk-api">;
const user = { role: "user" as const, content: "call once", timestamp: 1 };
const tool = {
  name: "echo",
  description: "echo",
  parameters: { type: "object" },
};
const output = {
  role: "toolResult" as const,
  toolName: "echo",
  toolCallId: "id",
  content: [{ type: "text" as const, text: "result" }],
  isError: false,
  timestamp: 3,
};
const opts = { apiKey: "fake", sessionId: "test", timeoutMs: 2000 };
function fixture(mode = "normal") {
  const parkLoop = createParkLoop(mode === "split");
  const receive = vi.fn();
  const dispose = vi.fn(async () => {
    if (mode === "cleanup") throw new Error("disposal failed");
  });
  let status: BridgeRun["status"] = "running";
  const cancel = vi.fn(async () => {
    if (mode !== "unconfirmed") status = "cancelled";
  });
  const send = vi.fn();
  const createAgent: CompletionDependencies["createAgent"] = async (
    options,
  ) => ({
    [Symbol.asyncDispose]: dispose,
    async send(prompt, opts) {
      send(prompt);
      const invoke = () =>
        Promise.resolve(
          options.local!.customTools!.pi_tool_0!.execute(
            {},
            { toolCallId: "id" },
          ),
        );
      await opts?.onDelta?.({ update: { type: "text-delta", text: "before" } });
      if (mode === "split") {
        await opts?.onDelta?.({
          update: { type: "thinking-delta", text: "plan" },
        });
        await opts?.onDelta?.({ update: { type: "text-delta", text: "more" } });
      }
      if (mode === "idle-usage")
        await opts?.onDelta?.({
          update: {
            type: "model-call-completed",
            modelCallId: "private",
            usage: {
              inputTokens: 100,
              outputTokens: 2,
              cacheReadTokens: 10,
              cacheWriteTokens: 0,
            },
          },
        });
      const pending = invoke();
      void pending.catch(() => {});
      if (mode === "parallel") void invoke().catch(() => {});
      await opts?.onDelta?.({
        update: {
          type: "tool-call-started",
          callId: "id",
          modelCallId: "m",
          toolCall: { type: "shell", args: { command: "true" } },
        },
      });
      return {
        get status() {
          return status;
        },
        usage: undefined,
        cancel,
        async *stream() {
          if (mode === "summary")
            yield {
              type: "summary" as const,
              agent_id: "a",
              run_id: "r",
              status: "completed" as const,
            };
        },
        async wait() {
          receive(await pending);
          if (mode === "repeat") await invoke();
          await opts?.onDelta?.({
            update: { type: "text-delta", text: "after" },
          });
          status = "finished";
          return { status: "finished", id: "r", result: "after" };
        },
      };
    },
  });
  const finished = vi.fn();
  const provider = createCursorSdkProvider({
    parkLoop,
    listModels: async () => [],
    login: vi.fn(),
    complete: (req) => runCompletion(req, { createAgent }).finally(finished),
  });
  const run = (
    messages: TranscriptContext["messages"],
    extra: Partial<
      NonNullable<Parameters<typeof provider.streamSimple>[2]>
    > = {},
    tools = [tool],
  ) =>
    provider
      .streamSimple(model, normalizeContext({ messages, tools }), {
        ...opts,
        ...extra,
      })
      .result();
  return { parkLoop, run, receive, send, cancel, dispose, finished };
}

it.each([false, true])(
  "routes only the matching Pi delta to the SDK and streams a separate answer (error: %s)",
  async (isError) => {
    const h = fixture();
    const first = await h.run([user]);
    expect(first.stopReason).toBe("toolUse");
    expect(h.receive).not.toHaveBeenCalled();
    expect(h.dispose).not.toHaveBeenCalled();
    const onPayload = vi.fn();
    const answer = await h.run([user, first, { ...output, isError }], {
      onPayload,
    });
    expect(answer).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "after" }],
    });
    expect(JSON.parse(onPayload.mock.calls[0]![0].prompt)).toEqual({
      content: output.content,
      isError,
    });
    expect(h.receive).toHaveBeenCalledExactlyOnceWith({
      content: output.content,
      isError,
    });
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.dispose).toHaveBeenCalledOnce();
  },
);

it.each([
  "fork",
  "model",
  "credential",
  "session",
  "tool",
  "id",
  "payload",
  "lifecycle",
  "abort",
  "overlap",
  "arguments",
  "compaction",
])("never forwards stale results after %s", async (change) => {
  const h = fixture();
  const abort = new AbortController();
  const first = await h.run([user], { signal: abort.signal });
  if (change === "lifecycle") await h.parkLoop.clear();
  if (change === "abort") abort.abort();
  if (change === "model") first.model = "other";
  if (change === "arguments") {
    const call = first.content.at(-1)!;
    if (call.type === "toolCall") call.arguments = { other: true };
  }
  if (change === "overlap")
    expect((await h.run([user])).stopReason).toBe("error");
  const history =
    change === "compaction"
      ? []
      : [change === "fork" ? { ...user, content: "different" } : user];
  const answer = await h.run(
    [
      ...history,
      first,
      change === "id" ? { ...output, toolCallId: "other" } : output,
    ],
    {
      ...(change === "credential" ? { apiKey: "another" } : {}),
      ...(change === "session" ? { sessionId: "other" } : {}),
      ...(change === "payload"
        ? { onPayload: () => ({ prompt: "changed" }) }
        : {}),
    },
    change === "tool" ? [{ ...tool, description: "other" }] : [tool],
  );
  expect(answer.stopReason).toBe("error");
  const reasons: Record<string, string> = {
    fork: "history",
    session: "session",
    credential: "identity",
    tool: "identity",
    arguments: "handoff",
    id: "batch",
    lifecycle: "no-owner",
  };
  if (reasons[change])
    expect(answer.errorMessage).toContain(`invalidated (${reasons[change]})`);
  await h.parkLoop.clear();
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.dispose).toHaveBeenCalledOnce();
});
it.each(["summary", "parallel", "repeat"])(
  "fails closed on %s",
  async (mode) => {
    const h = fixture(mode);
    const first = await h.run([user]);
    const answer =
      mode === "repeat" ? await h.run([user, first, output]) : first;
    expect(answer.stopReason).toBe("error");
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.dispose).toHaveBeenCalledOnce();
  },
);

it("expires an abandoned Pi turn without resending an already executed tool", async () => {
  const h = fixture();
  const first = await h.run([user], { timeoutMs: 150 });
  expect(first.stopReason).toBe("toolUse");
  await vi.waitFor(() => expect(h.dispose).toHaveBeenCalledOnce());
  expect((await h.run([user, first, output])).stopReason).toBe("error");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.receive).not.toHaveBeenCalled();
});

it("cancels a reserved continuation when two Pi results race", async () => {
  const h = fixture();
  const first = await h.run([user]);
  let enter!: () => void, release!: () => void;
  const started = new Promise<void>((done) => {
    enter = done;
  });
  const block = new Promise<void>((done) => {
    release = done;
  });
  const messages = [user, first, output];
  const slow = h.run(messages, {
    onPayload: async () => {
      enter();
      await block;
    },
  });
  await started;
  try {
    expect((await h.run(messages)).stopReason).toBe("error");
  } finally {
    release();
  }
  expect((await slow).stopReason).toBe("error");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.dispose).toHaveBeenCalledOnce();
});

it.each(["unchanged", "edited", "reordered"])(
  "matches a preamble split by thinking: %s",
  async (change) => {
    const h = fixture("split");
    const first = await h.run([user]);
    expect(first.content.map((p) => p.type)).toEqual([
      "text",
      "thinking",
      "text",
      "toolCall",
    ]);
    if (change === "edited")
      first.content[2] = { type: "text", text: "changed" };
    if (change === "reordered")
      first.content.push(...first.content.splice(2, 1));
    const answer = await h.run([user, first, output]);
    expect(answer.stopReason).toBe(change === "unchanged" ? "stop" : "error");
    expect(h.receive).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.dispose).toHaveBeenCalledOnce();
  },
);

it.each([
  "unconfirmed",
  "cleanup",
  "overflow",
  "lateAbort",
  "aborted",
  "manual",
  "failed",
  "lifecycle",
  "session",
  "credential",
  "tools",
  "arguments",
  "result",
  "delivery",
])("does not restart a compacted Run on %s mismatch", async (change) => {
  const h = fixture(change);
  const controller = new AbortController();
  const first = await h.run([user], { signal: controller.signal });
  const event = {
    reason: ["manual", "overflow"].includes(change) ? change : "threshold",
  };
  await h.parkLoop.beforeCompact(event);
  if (change !== "failed") await h.parkLoop.afterCompact(event);
  if (change === "lifecycle") await h.parkLoop.clear();
  if (change === "aborted") controller.abort();
  const call = first.content.at(-1)!;
  if (change === "arguments" && call.type === "toolCall")
    call.arguments = { different: true };
  const history = [
    { ...user, content: "checkpoint" },
    first,
    change === "result" ? { ...output, toolCallId: "different" } : output,
  ];
  const answer = await h.run(
    history,
    change === "session"
      ? { sessionId: "another" }
      : change === "credential"
        ? { apiKey: "another" }
        : change === "lateAbort"
          ? { onPayload: () => controller.abort() }
          : change === "delivery"
            ? { onPayload: () => ({ prompt: "edited" }) }
            : {},
    change === "tools" ? [{ ...tool, description: "different" }] : [tool],
  );
  expect(answer.stopReason).toBe("error");
  expect(
    (await h.run([{ ...user, content: "checkpoint" }, first, output]))
      .stopReason,
  ).toBe("error");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.receive).not.toHaveBeenCalled();
});

it.each(["aborted", "overlap"])(
  "keeps the owner alive when a different session is %s",
  async (mode) => {
    const h = fixture();
    const first = await h.run([user]);
    const side = await h.run([user], {
      sessionId: "foreign",
      signal: mode === "aborted" ? AbortSignal.abort() : undefined,
    });
    expect(side.stopReason).toBe(mode === "aborted" ? "aborted" : "error");
    expect(h.cancel).not.toHaveBeenCalled();
    expect((await h.run([user, first, output])).stopReason).toBe("stop");
    expect(h.receive).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenCalledOnce();
  },
);

it.each([
  "cleanup",
  "unconfirmed",
  "credential",
  "history",
  "result",
  "arguments",
  "payload",
  "invalidate",
  "limit",
  "missing",
])("does not restart steering after %s failure", async (mode) => {
  const h = fixture(mode);
  const first = await h.run([user]);
  const call = first.content.at(-1)!;
  if (mode === "arguments" && call.type === "toolCall")
    call.arguments = { other: true };
  const answer = await h.run(
    [
      mode === "history" ? { ...user, content: "wrong" } : user,
      first,
      ...(mode === "missing"
        ? []
        : [mode === "result" ? { ...output, toolCallId: "wrong" } : output]),
      { ...user, content: "adjust" },
    ],
    {
      ...(mode === "credential" && { apiKey: "changed" }),
      ...(mode === "limit" && { toolChoice: "none" as const }),
      ...(mode === "payload" && { onPayload: () => ({ prompt: "edited" }) }),
      ...(mode === "invalidate" && { onPayload: () => h.parkLoop.clear() }),
    },
  );
  expect(answer.stopReason).toBe("error");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.cancel).toHaveBeenCalledOnce();
});

it("does not dispatch a replacement if the session changes during cancellation", async () => {
  const h = fixture();
  const first = await h.run([user]);
  const cancel = h.cancel.getMockImplementation()!;
  let entered!: () => void, release!: () => void;
  const cancelling = new Promise<void>((done) => (entered = done));
  const blocked = new Promise<void>((done) => (release = done));
  h.cancel.mockImplementationOnce(async () => {
    entered();
    await blocked;
    await cancel();
  });
  const answer = h.run([user, first, output, { ...user, content: "adjust" }]);
  await cancelling;
  const clearing = h.parkLoop.clear();
  release();
  await clearing;
  expect((await answer).stopReason).toBe("error");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.dispose).toHaveBeenCalledOnce();
});

it.each([
  "match",
  "history",
  "id",
  "session",
  "credential",
  "clear",
  "arguments",
])("consumes an idle failure at most once, with %s", async (mode) => {
  const h = fixture("idle-usage");
  const first = await h.run([user], { timeoutMs: 100 });
  expect(first.stopReason).toBe("toolUse");
  await vi.waitFor(() => expect(h.finished).toHaveBeenCalledOnce());
  if (mode === "clear") await h.parkLoop.clear();
  const changed = structuredClone(first);
  const call = changed.content.at(-1)!;
  if (mode === "arguments" && call.type === "toolCall")
    call.arguments = { other: true };
  const answer = await h.run(
    [
      mode === "history" ? { ...user, content: "other" } : user,
      changed,
      mode === "id" ? { ...output, toolCallId: "other" } : output,
    ],
    {
      ...(mode === "session" ? { sessionId: "other" } : {}),
      ...(mode === "credential" ? { apiKey: "other" } : {}),
    },
  );
  expect(answer.stopReason).toBe("error");
  expect(answer.usage.totalTokens).toBe(mode === "match" ? 102 : 0);
  if (mode === "match") expect(answer.errorMessage).toContain("parked/idle");
  const again = await h.run([user, first, output]);
  expect(again).toMatchObject({
    stopReason: "error",
    usage: { totalTokens: 0 },
  });
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
});
