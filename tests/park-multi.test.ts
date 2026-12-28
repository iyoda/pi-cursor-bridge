import { readConfig } from "../src/config.js";
import { expect, it, vi } from "vitest";
import {
  normalizeContext,
  type TranscriptContext,
  type Model,
} from "@earendil-works/pi-ai";
import { createCursorSdkRegistration } from "../src/registration.js";
import { createParkLoop } from "../src/park-loop.js";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { BridgeRun } from "../src/run-contract.js";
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
                options.local!.customTools![tools[n % 2]!.name]!.execute(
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
    parks: 2,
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
const range = (length: number, start = 0) =>
  Array.from({ length }, (_, i) => i + start);

it.each([9, 16, 31, 32, 33, 64])(
  "accepts a full %i-call batch and rolls over only at or above 32",
  async (width) => {
    const ids = range(width);
    const h = fixture([ids]);
    const batch = await h.step();
    expect(batch.stopReason).toBe("toolUse");
    expect(
      batch.content.filter((p) => p.type === "toolCall").map((p) => p.id),
    ).toEqual(ids.map((n) => `call-${n}`));
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.cancel).not.toHaveBeenCalled();
    h.messages.push(...ids.toReversed().map(result));
    expect((await h.step()).stopReason).toBe("stop");
    const rolled = width >= 32;
    expect(h.send).toHaveBeenCalledTimes(rolled ? 2 : 1);
    expect(h.cancel).toHaveBeenCalledTimes(rolled ? 1 : 0);
    expect(h.receive.mock.calls.map(([n]) => n)).toEqual(rolled ? [] : ids);
    if (rolled)
      for (const n of ids)
        expect(h.send.mock.calls[1]![0].split(`"value-${n}"`)).toHaveLength(2);
    expect(h.dispose).toHaveBeenCalledTimes(rolled ? 2 : 1);
  },
);

it.each([0, 14, 31])(
  "withholds the entire batch that would exceed 64 Run calls after %i completed calls",
  async (prior) => {
    const h = fixture([
      ...(prior ? [range(prior)] : []),
      range(65 - prior, prior),
    ]);
    if (prior) {
      expect((await h.step()).stopReason).toBe("toolUse");
      h.messages.push(...range(prior).map(result));
    }
    const last = await h.step();
    expect(last.stopReason).toBe("error");
    expect(last.errorMessage).toContain(
      "PI_CURSOR_SDK_MAX_CALLS=64, at least 65 requested in this Run",
    );
    expect(last.content.some((p) => p.type === "toolCall")).toBe(false);
    expect(h.receive.mock.calls.map(([n]) => n)).toEqual(range(prior));
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.dispose).toHaveBeenCalledOnce();
  },
);

it("keeps the Run usable up to 64 with rollovers disabled, never beyond", async () => {
  const h = fixture([range(32), range(32, 32), [64]], {
    PI_CURSOR_SDK_MAX_ROLLOVERS: "0",
  });
  for (const base of [0, 32]) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(...range(32, base).toReversed().map(result));
  }
  expect((await h.step()).errorMessage).toContain("PI_CURSOR_SDK_MAX_CALLS");
  expect(h.receive.mock.calls.map(([n]) => n)).toEqual(range(64));
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.cancel).toHaveBeenCalledOnce();
});

it("does not reserve an explicit batch cap against the soft threshold", async () => {
  const batches = [
    [0, 1],
    [2, 3, 4],
  ];
  const h = fixture(batches, {
    PI_CURSOR_SDK_MAX_BATCH: "5",
    PI_CURSOR_SDK_ROLLOVER_AT: "4",
    PI_CURSOR_SDK_MAX_CALLS: "6",
  });
  for (const ids of batches) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(...ids.map(result));
  }
  expect((await h.step()).stopReason).toBe("stop");
  expect(h.receive.mock.calls.map(([n]) => n)).toEqual([0, 1]);
  expect(h.send).toHaveBeenCalledTimes(2);
});

it("does not add capacity settings to the model prompt", async () => {
  const standard = fixture([[0]]);
  const custom = fixture([[0]], {
    PI_CURSOR_SDK_MAX_BATCH: "9",
    PI_CURSOR_SDK_ROLLOVER_AT: "17",
    PI_CURSOR_SDK_MAX_CALLS: "40",
  });
  for (const h of [standard, custom]) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(result(0));
    expect((await h.step()).stopReason).toBe("stop");
  }
  expect(standard.send.mock.calls).toEqual(custom.send.mock.calls);
});

it("keeps an explicit 32-call limit across sequential turns with rollovers off", async () => {
  const h = fixture(
    range(33).map((i) => [i]),
    { PI_CURSOR_SDK_MAX_CALLS: "32", PI_CURSOR_SDK_MAX_ROLLOVERS: "0" },
  );
  for (const n of range(32)) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(result(n));
  }
  expect((await h.step()).errorMessage).toContain("PI_CURSOR_SDK_MAX_CALLS=32");
  expect(h.receive.mock.calls.map(([n]) => n)).toEqual(range(32));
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
    "PI_CURSOR_SDK_MAX_BATCH=1, at least 2 requested in this batch",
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

it("preserves the 0.2.4 reserve policy for paired explicit caps", async () => {
  let id = 0;
  const batches = [2, 4, 6, 4, 8, 5].map((width) =>
    Array.from({ length: width }, () => id++),
  );
  const next = [29, 30, 31, 32];
  const h = fixture(
    batches,
    {
      PI_CURSOR_SDK_MAX_BATCH: "8",
      PI_CURSOR_SDK_MAX_CALLS: "32",
    },
    false,
    [[next]],
  );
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

it("leaves room for the next batch under a small explicit Run cap", async () => {
  const first = range(4),
    next = range(5, 4);
  const h = fixture([first], { PI_CURSOR_SDK_MAX_CALLS: "8" }, false, [[next]]);
  for (const ids of [first, next]) {
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(...ids.map(result));
  }
  expect((await h.step()).stopReason).toBe("stop");
  expect(h.send).toHaveBeenCalledTimes(3);
  expect(h.receive).not.toHaveBeenCalled();
});

it("does not remove a malformed explicit batch cap", async () => {
  const h = fixture([range(14)], { PI_CURSOR_SDK_MAX_BATCH: "8 " });
  expect((await h.step()).errorMessage).toContain("PI_CURSOR_SDK_MAX_BATCH=8");
  expect(h.receive).not.toHaveBeenCalled();
});

it("charges retired and failed Run usage to the owning replies exactly once", async () => {
  const h = fixture(
    [[0]],
    { PI_CURSOR_SDK_MAX_CALLS: "1", PI_CURSOR_SDK_MAX_ROLLOVERS: "1" },
    false,
    [[[1], [2]]],
  );
  const first = await h.step();
  h.messages.push(result(0));
  const second = await h.step();
  h.messages.push(result(1));
  const last = await h.step();
  expect(last.stopReason).toBe("error");
  expect([first, second, last].map((m) => m.usage.totalTokens)).toEqual([
    0, 101, 101,
  ]);
  expect(
    h.noteUsage.mock.calls.map(([m, r]) => [m.inputTokens, r.status]),
  ).toEqual([
    [100, "aborted"],
    [100, "error"],
  ]);
  expect(h.send).toHaveBeenCalledTimes(2);
});

it.each(["unchanged", "earlier user", "earlier result", "earlier arguments"])(
  "rechecks the entire Pi prefix after reversed Unicode results: %s",
  async (change) => {
    const h = fixture([[0, 1], [2], [3]]);
    const original = {
      ...user,
      content: '日本語🙂\n"\\] , [\ud800'.repeat(1024),
    };
    h.messages[0] = original;
    const first = await h.step();
    const prior = result(1);
    prior.content[0]!.text = '🤔\n] , ["\\\udfff';
    h.messages.push(prior, result(0));
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(result(2));
    expect((await h.step()).stopReason).toBe("toolUse");
    h.messages.push(result(3));
    if (change === "earlier user") original.content += "!";
    if (change === "earlier result") prior.content[0]!.text += "!";
    if (change === "earlier arguments") {
      const call = first.content.find((p) => p.type === "toolCall")!;
      call.arguments.n = 9;
    }
    const reply = await h.step();
    expect(reply.stopReason).toBe(change === "unchanged" ? "stop" : "error");
    if (change !== "unchanged")
      expect(reply.errorMessage).toContain("(history)");
    expect(h.receive).toHaveBeenCalledTimes(change === "unchanged" ? 4 : 3);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.dispose).toHaveBeenCalledOnce();
  },
);
