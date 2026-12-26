import { readConfig } from "../src/config.js";
import { expect, it, vi } from "vitest";
import {
  normalizeContext,
  type TranscriptContext,
  type Model,
} from "@earendil-works/pi-ai";
import { createCursorSdkRegistration } from "../src/registration.js";
import { createParkLoop } from "../src/park-loop.js";
import {
  runCompletion,
  type CompletionDependencies,
  type BridgeRun,
} from "../src/bridge.js";
const model = {
  id: "auto",
  provider: "cursor-sdk",
  api: "cursor-sdk-api",
} as Model<"cursor-sdk-api">;
const user = {
  role: "user" as const,
  content: "run the fixture",
  timestamp: 0,
};
const tools = ["read", "test"].map((name) => ({
  name,
  description: name,
  parameters: { type: "object" },
}));
const result = (n: number) => ({
  role: "toolResult" as const,
  toolName: tools[n % 2]!.name,
  toolCallId: `call-${n}`,
  timestamp: n + 1,
  isError: n === 1,
  content: [{ type: "text" as const, text: `value-${n}` }],
});
function fixture(
  batches: number[][],
  env: NodeJS.ProcessEnv = {},
  repeat = false,
  replacements: number[][][] = [],
  report = true,
) {
  const parkLoop = createParkLoop(true, readConfig(env).maxRollovers);
  const send = vi.fn(),
    receive = vi.fn(),
    noteUsage = vi.fn();
  const dispose = vi.fn(async () => {});
  let status: BridgeRun["status"] = "running";
  const cancel = vi.fn(async () => {
    status = "cancelled";
  });
  const createAgent: CompletionDependencies["createAgent"] = async (
    options,
  ) => ({
    [Symbol.asyncDispose]: dispose,
    async send(prompt, opts) {
      const plan = send.mock.calls.length
        ? (replacements.shift() ?? [])
        : batches;
      status = "running";
      send(prompt);
      return {
        cancel,
        usage: undefined,
        get status() {
          return status;
        },
        async *stream() {},
        async wait() {
          for (const [index, batch] of plan.entries()) {
            await opts?.onDelta?.({
              update: { type: "text-delta", text: `batch-${index}` },
            });
            const callbacks = batch.map((n) => {
              const id = `call-${n}`;
              void opts?.onDelta?.({
                update: {
                  type: "tool-call-started",
                  callId: id,
                  modelCallId: `m${index}`,
                  toolCall: { type: "shell", args: { command: "true" } },
                },
              });
              return Promise.resolve(
                options.local!.customTools![`pi_tool_${n % 2}`]!.execute(
                  { n: repeat ? n % 2 : n },
                  { toolCallId: id },
                ),
              ).then((v) => receive(n, v));
            });
            const usage = {
              inputTokens: 100 + index,
              outputTokens: 1,
              cacheReadTokens: 10,
              cacheWriteTokens: 2,
              reasoningTokens: 1,
            };
            for (let i = 0; report && i < 2; i++)
              await opts?.onDelta?.({
                update: {
                  type: "model-call-completed",
                  modelCallId: `m${index}`,
                  usage,
                },
              });
            await Promise.all(callbacks);
          }
          status = "finished";
          return {
            status: "finished",
            result: "done",
            id: "r",
            usage: report
              ? {
                  inputTokens: 50,
                  outputTokens: 6,
                  cacheReadTokens: 5,
                  cacheWriteTokens: 3,
                  reasoningTokens: 2,
                  totalTokens: 56,
                }
              : undefined,
          };
        },
      };
    },
  });
  const provider = createCursorSdkRegistration({
    parkLoop,
    login: vi.fn(),
    listModels: async () => [],
    complete: (req) =>
      runCompletion(
        { ...req, captureLimits: readConfig(env) },
        { createAgent, noteUsage },
      ),
  });
  const messages: TranscriptContext["messages"] = [user];
  async function step() {
    const answer = await provider.streamSimple!(
      model,
      normalizeContext({ messages, tools }),
      {
        apiKey: "fake",
        sessionId: "session",
        timeoutMs: 2000,
      },
    ).result();
    messages.push(answer);
    return answer;
  }
  return {
    step,
    messages,
    receive,
    cancel,
    send,
    dispose,
    noteUsage,
    parkLoop,
  };
}

it("routes out-of-order parallel results and a subsequent call without another SDK send", async () => {
  const h = fixture([[0, 1], [2]]);
  expect((await h.step()).stopReason).toBe("toolUse");
  h.messages.push(result(1), result(0));
  const second = await h.step();
  expect(second.content).toMatchObject([
    { type: "text", text: "batch-1" },
    { type: "toolCall", id: "call-2" },
  ]);
  h.messages.push(result(2));
  expect((await h.step()).stopReason).toBe("stop");
  for (const n of [0, 1, 2])
    expect(h.receive).toHaveBeenCalledWith(n, {
      content: result(n).content,
      isError: n === 1,
    });
  expect(h.receive).toHaveBeenCalledTimes(3);
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.dispose).toHaveBeenCalledOnce();
  expect(h.cancel).not.toHaveBeenCalled();
  expect(h.noteUsage.mock.calls[0]![1].performance).toMatchObject({
    observedModelCalls: 2,
    modelCallInputs: [100, 101],
    batches: 2,
    toolCalls: 3,
    parkMs: expect.any(Number),
  });
});

it.each(["missing", "duplicate", "wrongName", "extra", "stale"])(
  "rejects the entire %s result set before releasing even one callback",
  async (mode) => {
    const h = fixture([[0, 1]]);
    await h.step();
    h.messages.push(result(0));
    if (mode !== "missing")
      h.messages.push(
        mode === "duplicate"
          ? result(0)
          : mode === "wrongName"
            ? { ...result(1), toolName: "read" }
            : result(1),
      );
    if (mode === "extra") h.messages.push(result(2));
    if (mode === "stale") h.messages[0] = { ...user, content: "other" };
    expect((await h.step()).stopReason).toBe("error");
    expect(h.receive).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.dispose).toHaveBeenCalledOnce();
  },
);
it("rejects a repeated SDK id after resume", async () => {
  const h = fixture([[0], [0]]);
  await h.step();
  h.messages.push(result(0));
  expect((await h.step()).stopReason).toBe("error");
  expect(h.receive).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
});
it("limits a batch before handoff", async () => {
  const h = fixture([Array.from({ length: 9 }, (_, i) => i)]);
  expect((await h.step()).stopReason).toBe("error");
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.cancel).toHaveBeenCalledOnce();
});
it("bounds a 33-step loop to 32 completed tools without another send", async () => {
  const h = fixture(
    Array.from({ length: 33 }, (_, i) => [i]),
    { PI_CURSOR_SDK_MAX_ROLLOVERS: "0" },
  );
  for (let n = 0; n < 32; n++) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(result(n));
  }
  expect((await h.step()).stopReason).toBe("error");
  expect(h.receive).toHaveBeenCalledTimes(32);
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
});

it("rejects edited prior results even after an intervening successful batch", async () => {
  const h = fixture([[0], [1], [2]]);
  await h.step();
  h.messages.push(result(0));
  expect((await h.step()).stopReason).toBe("toolUse");
  h.messages[2] = {
    ...result(0),
    content: [{ type: "text", text: "replaced" }],
  };
  h.messages.push(result(1));
  expect((await h.step()).stopReason).toBe("error");
  expect(h.receive).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.dispose).toHaveBeenCalledOnce();
});

it("resolves an entire eight-call batch exactly once and rejects the next stale turn", async () => {
  const ids = Array.from({ length: 8 }, (_, i) => i);
  const h = fixture([ids]);
  expect((await h.step()).stopReason).toBe("toolUse");
  h.messages.push(...ids.toReversed().map(result));
  expect((await h.step()).stopReason).toBe("stop");
  h.messages.pop();
  expect((await h.step()).stopReason).toBe("error");
  expect(h.receive).toHaveBeenCalledTimes(8);
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.dispose).toHaveBeenCalledOnce();
});

it("enforces a smaller configured batch and Run limit before the next handoff", async () => {
  const parallel = fixture([[0, 1]], { PI_CURSOR_SDK_MAX_BATCH: "1" });
  expect((await parallel.step()).errorMessage).toContain(
    "PI_CURSOR_SDK_MAX_BATCH",
  );
  expect(parallel.receive).not.toHaveBeenCalled();
  const consecutive = fixture([[0], [1]], {
    PI_CURSOR_SDK_MAX_CALLS: "1",
    PI_CURSOR_SDK_MAX_ROLLOVERS: "0",
  });
  expect((await consecutive.step()).stopReason).toBe("toolUse");
  consecutive.messages.push(result(0));
  expect((await consecutive.step()).errorMessage).toContain(
    "PI_CURSOR_SDK_MAX_CALLS",
  );
  expect(consecutive.receive).toHaveBeenCalledOnce();
  expect(consecutive.cancel).toHaveBeenCalledOnce();
});

it("warns once per repeated multi batch, stops before fifth delivery and stays paused", async () => {
  const batches = Array.from({ length: 6 }, (_, i) => [2 * i, 2 * i + 1]);
  const h = fixture(batches, {}, true);
  for (let i = 0; i < 5; i++) {
    expect((await h.step()).stopReason).toBe("toolUse");
    for (const n of batches[i]!.slice().reverse())
      h.messages.push({
        ...result(n),
        content: result(n % 2).content,
        isError: n % 2 === 1,
      });
  }
  for (let i = 0; i < 2; i++)
    expect(await h.step()).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("5 consecutive turns"),
    });
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.receive).toHaveBeenCalledTimes(8);
  for (const [n, callback] of h.receive.mock.calls) {
    expect(
      JSON.stringify(callback).match(/Change approach/g) ?? [],
    ).toHaveLength(n === 5 || n === 7 ? 1 : 0);
    expect(callback.isError).toBe(n % 2 === 1);
  }
  expect(JSON.stringify(h.messages)).not.toContain("Change approach");
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.dispose).toHaveBeenCalledOnce();
});

it("rejects steering when earlier results were edited between batches", async () => {
  const h = fixture([[0], [1]]);
  await h.step();
  const prior = result(0);
  h.messages.push(prior);
  expect((await h.step()).stopReason).toBe("toolUse");
  prior.content[0]!.text = "changed";
  h.messages.push(result(1), { ...user, content: "adjust" });
  expect((await h.step()).stopReason).toBe("error");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.receive).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
});

it("rolls over at 29 after 2,4,6,4,8,5 calls and completes a fresh batch of four", async () => {
  let id = 0;
  const batches = [2, 4, 6, 4, 8, 5].map((width) =>
    Array.from({ length: width }, () => id++),
  );
  const next = [29, 30, 31, 32];
  const h = fixture(batches, {}, false, [[next]]);
  for (const batch of [...batches, next]) {
    const reply = await h.step();
    expect(reply.stopReason).toBe("toolUse");
    expect(
      reply.content.filter((p) => p.type === "toolCall").map((p) => p.id),
    ).toEqual(batch.map((n) => `call-${n}`));
    h.messages.push(...batch.map(result).reverse());
  }
  expect((await h.step()).stopReason).toBe("stop");
  expect(h.send).toHaveBeenCalledTimes(2);
  const replay = h.send.mock.calls[1]![0];
  for (let i = 0; i < 29; i++)
    expect(replay.split(`"value-${i}"`)).toHaveLength(2);
  expect(h.receive.mock.calls.map(([n]) => n)).toEqual([
    ...Array.from({ length: 24 }, (_, i) => i),
    ...next,
  ]);
  expect(h.cancel).toHaveBeenCalledOnce();
  expect(h.dispose).toHaveBeenCalledTimes(2);
  expect(h.noteUsage.mock.calls[1]![1].recovery).toBe("rollover");
});

it("does not start a new Run with incomplete results at low capacity", async () => {
  const h = fixture([[0, 1]], { PI_CURSOR_SDK_MAX_CALLS: "2" });
  await h.step();
  h.messages.push(result(0));
  expect((await h.step()).stopReason).toBe("error");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.receive).not.toHaveBeenCalled();
});

it("keeps the last Run usable after the rollover budget, then blocks excess calls", async () => {
  const h = fixture([[0]], { PI_CURSOR_SDK_MAX_CALLS: "1" }, false, [
    [[1]],
    [[2]],
    [[3], [4]],
  ]);
  for (let i = 0; i < 4; i++) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(result(i));
  }
  const final = await h.step();
  expect(final.errorMessage).toContain("PI_CURSOR_SDK_MAX_CALLS");
  expect(h.send).toHaveBeenCalledTimes(4);
  expect(h.receive).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledTimes(4);
});

it("keeps the repeated operation guard across rollovers", async () => {
  const h = fixture(
    [[0]],
    { PI_CURSOR_SDK_MAX_CALLS: "1", PI_CURSOR_SDK_MAX_ROLLOVERS: "8" },
    true,
    [[[2]], [[4]], [[6]], [[8]]],
  );
  for (let i = 0; i < 5; i++) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push({ ...result(2 * i), content: result(0).content });
  }
  expect((await h.step()).errorMessage).toContain("5 consecutive turns");
  expect(h.send).toHaveBeenCalledTimes(5);
  expect(h.receive).not.toHaveBeenCalled();
  expect(h.send.mock.calls[3]![0]).toContain("Change approach");
});

it("never splits an oversized batch after a successful handoff", async () => {
  const h = fixture([[0], [1, 2, 3]], { PI_CURSOR_SDK_MAX_BATCH: "2" });
  expect((await h.step()).stopReason).toBe("toolUse");
  h.messages.push(result(0));
  expect((await h.step()).errorMessage).toContain("PI_CURSOR_SDK_MAX_BATCH");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.receive).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
});

it("counts unique retired model calls once, then adds final Run totals including cache and reasoning", async () => {
  const h = fixture([[0], [1]], {
    PI_CURSOR_SDK_MAX_CALLS: "2",
    PI_CURSOR_SDK_MAX_BATCH: "1",
  });
  for (let i = 0; i < 2; i++) {
    expect((await h.step()).usage.totalTokens).toBe(0);
    h.messages.push(result(i));
  }
  expect((await h.step()).usage).toMatchObject({
    input: 219,
    output: 8,
    cacheRead: 25,
    cacheWrite: 7,
    reasoning: 4,
    totalTokens: 259,
  });
  expect(
    h.noteUsage.mock.calls.map(([metrics]) => [
      metrics.source,
      metrics.inputTokens,
    ]),
  ).toEqual([
    ["sdk-model-calls", 201],
    ["sdk-run", 50],
  ]);
});
it("accounts across two rollovers even when model IDs repeat across Runs", async () => {
  const h = fixture([[0]], { PI_CURSOR_SDK_MAX_CALLS: "1" }, false, [[[1]]]);
  expect((await h.step()).usage.totalTokens).toBe(0);
  h.messages.push(result(0));
  expect((await h.step()).usage.totalTokens).toBe(101);
  h.messages.push(result(1));
  expect((await h.step()).usage.totalTokens).toBe(157);
});
it("never fabricates retired usage when SDK usage is missing", async () => {
  const h = fixture([[0]], { PI_CURSOR_SDK_MAX_CALLS: "1" }, false, [], false);
  await h.step();
  h.messages.push(result(0));
  expect((await h.step()).usage.totalTokens).toBe(0);
  expect(h.noteUsage.mock.calls.map(([metrics]) => metrics.source)).toEqual([
    "unreported",
    "unreported",
  ]);
});
it("never adds observed calls on top of a completed same-Run total", async () => {
  const h = fixture([[0]]);
  await h.step();
  h.messages.push(result(0));
  expect((await h.step()).usage.totalTokens).toBe(56);
});
