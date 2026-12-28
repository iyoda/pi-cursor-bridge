import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultWorkspaceRemoval } from "../src/agent-owner.js";
import { runCompletion } from "../src/bridge.js";
import type { CompletionRequest } from "../src/run-contract.js";

const fs = vi.hoisted(() => ({ mkdtemp: vi.fn(), rm: vi.fn(), stat: vi.fn() }));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  ...fs,
}));

const workspace = "/virtual/private-workspace";
const errno = (code: string) => Object.assign(Error(code), { code });
const createAgent = vi.fn();
const complete = (request: Partial<CompletionRequest>) =>
  runCompletion(
    {
      apiKey: "test-key",
      model: { id: "auto" },
      prompt: "hello",
      tools: [],
      ...request,
    },
    {
      createAgent,
      workspaceRemoval: {
        ...defaultWorkspaceRemoval,
        schedule: (callback, ms) => setTimeout(callback, ms),
      },
    },
  );
async function drain() {
  for (let turn = 0; turn < 10; turn++) await nextTurn();
}

beforeEach(() => {
  vi.useFakeTimers();
  fs.mkdtemp.mockReset().mockResolvedValue(workspace);
  fs.rm.mockReset().mockResolvedValue(undefined);
  fs.stat.mockReset().mockRejectedValue(errno("ENOENT"));
});
afterEach(async () => {
  await drain();
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();
  expect(createAgent).not.toHaveBeenCalled();
});

it.each(["cancelled", "timed out"])(
  "removes a workspace that arrives late (request %s)",
  async (reason) => {
    const { promise, resolve } = Promise.withResolvers<string>();
    fs.mkdtemp.mockReturnValue(promise);
    const controller = new AbortController();
    const { signal } = controller;
    const rejected = expect(
      complete({ timeoutMs: 20, signal }),
    ).rejects.toThrow(reason);
    if (reason === "cancelled") controller.abort(Error(reason));
    else await vi.advanceTimersByTimeAsync(20);
    await rejected;
    expect(fs.rm).not.toHaveBeenCalled();
    resolve(workspace);
    await drain();
    expect(fs.rm).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fs.rm.mock.calls.map(([path]) => path)).toEqual(
      Array(4).fill(workspace),
    );
  },
);

it("observes a workspace failure after an abort", async () => {
  const { promise, reject } = Promise.withResolvers<string>();
  fs.mkdtemp.mockReturnValue(promise);
  const controller = new AbortController();
  const rejected = expect(
    complete({ signal: controller.signal }),
  ).rejects.toThrow("cancelled");
  controller.abort(Error("cancelled"));
  await rejected;
  reject(Error("late filesystem failure"));
  await drain();
  expect(fs.rm).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("clears the deadline when it gets no workspace", async () => {
  fs.mkdtemp.mockRejectedValue(errno("ENOSPC"));
  await expect(complete({})).rejects.toThrow("ENOSPC");
  expect(fs.rm).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each<[label: string, removals: number, store?: () => void]>([
  ["is idle", 1],
  ["still writes", 2, () => fs.rm.mockRejectedValueOnce(errno("ENOTEMPTY"))],
  ["recreates it", 2, () => fs.stat.mockResolvedValueOnce({})],
])(
  "removes the workspace and sweeps it later when the SDK store %s",
  async (_, removals, store) => {
    store?.();
    const parameters: Record<string, unknown> = { type: "object" };
    parameters.circular = parameters;
    await expect(
      complete({ tools: [{ name: "read", description: "read", parameters }] }),
    ).rejects.toThrow(/circular/i);
    expect(vi.getTimerCount()).toBe(3);
    for (const [ms, sweeps] of [
      [29, 0],
      [1, 1],
      [169, 1],
      [1, 2],
      [799, 2],
      [1, 3],
    ] as const) {
      await vi.advanceTimersByTimeAsync(ms);
      expect(fs.rm).toHaveBeenCalledTimes(removals + sweeps);
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(fs.rm.mock.calls).toEqual(
      Array(removals + 3).fill([
        workspace,
        { recursive: true, force: true, maxRetries: 5, retryDelay: 20 },
      ]),
    );
  },
);
