import { access } from "node:fs/promises";
import {
  normalizeContext,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import { createCursorSdkProvider } from "../src/provider.js";
import { createTextReuse } from "../src/text-reuse.js";
import { withOfflinePiSession } from "./offline-session.js";

function fixture(idleMs?: number) {
  const cache = createTextReuse(idleMs);
  const sent: { id: number; prompt: string }[] = [];
  const disposed: number[] = [];
  const workspaces: string[] = [];
  const fail = vi.fn<(count: number) => void>();
  const summarize = vi.fn<(count: number) => boolean>();
  const createAgent: CompletionDependencies["createAgent"] = async (
    options,
  ) => {
    const id = workspaces.push(options.local!.cwd!);
    return {
      async send(prompt) {
        sent.push({ id, prompt });
        fail(sent.length);
        const turn = sent.length;
        return {
          status: "finished",
          usage: undefined,
          wait: async () => ({
            id: String(turn),
            status: "finished",
            result: `answer-${turn}`,
          }),
          cancel: async () => {},
          stream: async function* () {
            if (summarize(turn)) {
              await new Promise<void>((resolve) => setImmediate(resolve));
              yield {
                type: "summary" as const,
                agent_id: String(id),
                run_id: String(turn),
                status: "completed" as const,
              };
            }
          },
        };
      },
      async [Symbol.asyncDispose]() {
        disposed.push(id);
      },
    };
  };
  const deps = {
    textReuse: cache,
    listModels: vi.fn(async () => []),
    login: vi.fn(),
    complete: (request: Parameters<typeof runCompletion>[0]) =>
      runCompletion(request, { createAgent }),
  };
  return {
    cache,
    sent,
    disposed,
    fail,
    workspaces,
    summarize,
    deps,
    provider: createCursorSdkProvider(deps),
  };
}

it("retains a clean Agent in a real offline Pi session and drops abandoned history", async () => {
  const h = fixture();
  try {
    await withOfflinePiSession(
      "pi-cursor-reuse-",
      h.deps,
      async ({ runtime, start }) => {
        const { session, manager } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
        });
        await session.prompt("first");
        const first = manager.getLeafId()!;
        await session.prompt("abandoned branch");
        expect(h.sent[1]).toEqual({ id: 1, prompt: "abandoned branch" });
        await session.navigateTree(first);
        await session.prompt("new branch");
        expect(h.sent.map(({ id }) => id)).toEqual([1, 1, 2]);
        expect(h.sent[2]!.prompt).toContain("first");
        expect(h.sent[2]!.prompt).not.toContain("abandoned branch");
        expect(h.disposed).toEqual([1]);
      },
    );
  } finally {
    await h.cache.clear();
  }
  expect(h.disposed).toEqual([1, 2]);
  for (const path of h.workspaces)
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not retain an Agent after the SDK reports a summary late", async () => {
  const h = fixture();
  h.summarize.mockImplementation((turn) => turn === 1);
  try {
    const first = user("seed");
    const answer = await h.provider
      .streamSimple(model, normalizeContext({ messages: [first] }), options)
      .result();
    expect(answer.stopReason).toBe("stop");
    expect(h.disposed).toEqual([1]);
    await h.provider
      .streamSimple(
        model,
        normalizeContext({
          messages: [first, answer, user("after SDK summary")],
        }),
        options,
      )
      .result();
    expect(h.sent.map((x) => x.id)).toEqual([1, 2]);
    expect(h.sent[1]!.prompt).toContain("seed");
  } finally {
    await h.cache.clear();
  }
});

it("does not let real Pi automatic retry replay an ambiguous reused send", async () => {
  const h = fixture();
  h.fail.mockImplementation((turn) => {
    if (turn === 2) throw new Error("503 Service Unavailable");
  });
  try {
    await withOfflinePiSession(
      "pi-cursor-reuse-retry-",
      h.deps,
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        });
        await session.prompt("first");
        await session.prompt("might already be accepted");
        await session.waitForIdle();
        expect(h.sent.map((x) => x.id)).toEqual([1, 1]);
        expect(h.disposed).toEqual([1]);
        expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
      },
    );
  } finally {
    await h.cache.clear();
  }
});

function user(content: string) {
  return { role: "user" as const, content, timestamp: 1 };
}
const model: Model<"cursor-sdk-api"> = {
  type: "chat",
  id: "auto",
  name: "Auto",
  reasoning: false,
  api: "cursor-sdk-api",
  provider: "cursor-sdk",
  baseUrl: "https://example.invalid",
  input: ["text"],
  contextWindow: 64000,
  maxTokens: 8192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const options = { apiKey: "fixture-key", sessionId: "fixture-session" };

it("does not let an overlapping request publish or borrow a stale continuation", async () => {
  const h = fixture();
  const initial = user("seed");
  const run = (
    context: TranscriptContext,
    extra: Parameters<typeof h.provider.streamSimple>[2] = {},
  ) =>
    h.provider.streamSimple(model, context, { ...options, ...extra }).result();
  let entered!: () => void;
  const atHook = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  try {
    const answer = await run(normalizeContext({ messages: [initial] }));
    const first = run(
      normalizeContext({ messages: [initial, answer, user("held")] }),
      {
        onPayload: async () => {
          entered();
          await blocked;
        },
      },
    );
    await atHook;
    const next = user("overlap");
    const overlap = await run(
      normalizeContext({ messages: [initial, answer, next] }),
    );
    unblock();
    expect((await first).stopReason).toBe("error");
    expect(h.sent.map((x) => x.id)).toEqual([1, 2]);
    expect(h.sent[1]!.prompt).toContain("seed");
    await run(
      normalizeContext({
        messages: [initial, answer, next, overlap, user("after overlap")],
      }),
    );
    expect(h.sent.map((x) => x.id)).toEqual([1, 2, 3]);
  } finally {
    unblock();
    await h.cache.clear();
  }
});

it("replays a same-session regenerated assistant answer instead of resuming the old answer", async () => {
  const h = fixture();
  const seed = user("unchanged user turn");
  try {
    const first = await h.provider
      .streamSimple(model, normalizeContext({ messages: [seed] }), options)
      .result();
    const regenerated = {
      ...first,
      content: [{ type: "text" as const, text: "replacement answer" }],
    };
    const next = await h.provider
      .streamSimple(
        model,
        normalizeContext({ messages: [seed, regenerated, user("follow-up")] }),
        options,
      )
      .result();
    expect(next.stopReason).toBe("stop");
    expect(h.sent.map(({ id }) => id)).toEqual([1, 2]);
    expect(h.sent[1]!.prompt).toContain("replacement answer");
    expect(h.sent[1]!.prompt).not.toContain("answer-1");
  } finally {
    await h.cache.clear();
  }
});

it.each([false, true])(
  "matches the sent transcript when a payload hook mutates Pi history (delta: %s)",
  async (delta) => {
    const h = fixture();
    const content = [{ type: "text" as const, text: "sent text" }];
    const editable = { ...user(""), content };
    const run = (
      messages: Parameters<typeof normalizeContext>[0]["messages"],
      onPayload?: () => void,
    ) =>
      h.provider
        .streamSimple(model, normalizeContext({ messages }), {
          ...options,
          onPayload,
        })
        .result();
    try {
      const seed = user("seed turn");
      const prefix = delta ? [seed, await run([seed])] : [];
      const answer = await run([...prefix, editable], () => {
        content[0]!.text = "unsent edit";
      });
      expect(answer.stopReason).toBe("stop");
      expect(h.sent.at(-1)!.prompt).toContain("sent text");
      expect(h.sent.at(-1)!.prompt).not.toContain("unsent edit");
      const next = await run([...prefix, editable, answer, user("follow-up")]);
      expect(next.stopReason).toBe("stop");
      expect(h.sent.at(-1)).toMatchObject({ id: 2 });
      expect(h.sent.at(-1)!.prompt).toContain("unsent edit");
    } finally {
      await h.cache.clear();
    }
  },
);

it.each([false, true])(
  "disposes the Agent if Pi aborts before publishing the completed turn (delta: %s)",
  async (delta) => {
    const h = fixture();
    const controller = new AbortController();
    const run = (
      messages: Parameters<typeof normalizeContext>[0]["messages"],
      signal?: AbortSignal,
    ) =>
      h.provider
        .streamSimple(model, normalizeContext({ messages }), {
          ...options,
          signal,
        })
        .result();
    try {
      const seed = user("prior request");
      const prefix = delta ? [seed, await run([seed])] : [];
      const begin = h.cache.begin.bind(h.cache);
      vi.spyOn(h.cache, "begin").mockImplementationOnce((input) => {
        const lease = begin(input);
        if (!lease.transport) return lease;
        const finish = lease.finish.bind(lease);
        vi.spyOn(lease, "finish").mockImplementation(async (...args) => {
          const result = await finish(...args);
          controller.abort();
          return result;
        });
        return lease;
      });
      const request = user("request aborted at completion");
      const result = await run([...prefix, request], controller.signal);
      expect(result.stopReason).toBe("aborted");
      expect(h.disposed).toEqual([1]);
      await expect(access(h.workspaces[0]!)).rejects.toMatchObject({
        code: "ENOENT",
      });
      const retry = await run([
        ...prefix,
        request,
        { ...result, stopReason: "stop" },
        user("new request"),
      ]);
      expect(retry.stopReason).toBe("stop");
      expect(h.sent.at(-1)).toMatchObject({ id: 2 });
    } finally {
      await h.cache.clear();
    }
  },
);

it("releases an undispatched Agent during session invalidation", async () => {
  const h = fixture();
  const seed = user("seed");
  const run = (
    messages: Parameters<typeof normalizeContext>[0]["messages"],
    onPayload?: () => Promise<void>,
  ) =>
    h.provider
      .streamSimple(model, normalizeContext({ messages }), {
        ...options,
        onPayload,
      })
      .result();
  const answer = await run([seed]);
  let disposedAtInvalidation: number[] = [];
  try {
    const result = await run([seed, answer, user("second")], async () => {
      await h.cache.clear();
      disposedAtInvalidation = [...h.disposed];
    });
    expect(disposedAtInvalidation).toEqual([1]);
    expect(result.stopReason).toBe("error");
    expect(h.sent).toHaveLength(1);
    expect(h.disposed).toEqual([1]);
    await expect(access(h.workspaces[0]!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await h.cache.clear();
  }
});

it("does not retain a text continuation while an ineligible side request is pending", async () => {
  const h = fixture();
  let entered!: () => void;
  const atHook = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const side = h.provider
    .streamSimple(
      model,
      normalizeContext({ messages: [user("auxiliary request")] }),
      {
        apiKey: options.apiKey,
        onPayload: async () => {
          entered();
          await blocked;
        },
      },
    )
    .result();
  try {
    await atHook;
    const seed = user("seed");
    const answer = await h.provider
      .streamSimple(model, normalizeContext({ messages: [seed] }), options)
      .result();
    await h.provider
      .streamSimple(
        model,
        normalizeContext({ messages: [seed, answer, user("next")] }),
        options,
      )
      .result();
    expect(h.sent.map(({ id }) => id)).toEqual([1, 2]);
    expect(h.sent[1]!.prompt).toContain("seed");
  } finally {
    unblock();
    await side;
    await h.cache.clear();
  }
});

it.each([
  "tools",
  "session",
  "instructions",
  "abort",
  "replace",
  "invalidate",
  "503",
] as const)(
  "does not dispatch a delta into the wrong history or repeat an uncertain send: %s",
  async (scenario) => {
    const h = fixture();
    const first = user("seed context");
    const next = user("new request");
    const run = (
      context: TranscriptContext,
      extra: Parameters<typeof h.provider.streamSimple>[2] = {},
    ) =>
      h.provider
        .streamSimple(model, context, { ...options, ...extra })
        .result();
    try {
      const answer = await run(normalizeContext({ messages: [first] }));
      const abort = new AbortController();
      if (scenario === "503")
        h.fail.mockImplementation((count) => {
          if (count === 2) throw new Error("503 Service Unavailable");
        });
      const result = await run(
        normalizeContext({
          messages: [first, answer, next],
          ...(scenario === "tools"
            ? {
                tools: [
                  {
                    name: "synthetic",
                    description: "fixture",
                    parameters: { type: "object" },
                  },
                ],
              }
            : {}),
          ...(scenario === "instructions"
            ? { systemPrompt: "changed instructions" }
            : {}),
        }),
        {
          ...(scenario === "session" ? { sessionId: "another-session" } : {}),
          ...(scenario === "replace"
            ? { onPayload: () => ({ prompt: "replacement" }) }
            : {}),
          ...(scenario === "invalidate"
            ? {
                onPayload: async () => {
                  await h.cache.clear();
                },
              }
            : {}),
          ...(scenario === "abort"
            ? {
                signal: abort.signal,
                onPayload: () => {
                  abort.abort();
                },
              }
            : {}),
        },
      );
      if (["tools", "session", "instructions"].includes(scenario)) {
        expect(result.stopReason).toBe("stop");
        expect(h.sent.map((x) => x.id)).toEqual([1, 2]);
        expect(h.sent[1]!.prompt).toContain("seed context");
      } else {
        expect(result.stopReason).toBe(
          scenario === "abort" ? "aborted" : "error",
        );
        expect(h.sent.map((x) => x.id)).toEqual(
          scenario === "503" ? [1, 1] : [1],
        );
        expect(h.disposed).toContain(1);
        if (scenario === "503")
          expect(isRetryableAssistantError(result)).toBe(false);
        await run(
          normalizeContext({
            messages: [first, answer, user("after refusal")],
          }),
        );
        expect(h.sent.at(-1)).toMatchObject({ id: 2 });
        expect(h.sent.at(-1)!.prompt).toContain("seed context");
      }
    } finally {
      await h.cache.clear();
    }
  },
);

it("expires the idle owner after raw Pi disposal without a shutdown event", async () => {
  const h = fixture(1000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await withOfflinePiSession(
      "pi-idle-expire-",
      h.deps,
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
        });
        await session.prompt("first");
        await vi.advanceTimersByTimeAsync(900);
        await session.prompt("second");
        expect(h.sent.map((s) => s.id)).toEqual([1, 1]);
      },
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(h.disposed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.disposed).toEqual([1]);
  } finally {
    vi.useRealTimers();
    await h.cache.clear();
  }
  expect(h.disposed).toEqual([1]);
  await vi.waitFor(async () => {
    await expect(access(h.workspaces[0]!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
