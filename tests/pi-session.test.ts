import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import extension from "../src/index.js";
import type { ProviderDependencies } from "../src/provider.js";
import { withOfflinePiSession } from "./offline-session.js";

describe("real Pi request compatibility", () => {
  it.each(["0", "1"])("post-compact estimate (split=%s)", async (split) => {
    const deps: ProviderDependencies = {
      complete: vi.fn(async () => ({
        calls: [],
        text: "offline reply",
        usage: {
          inputTokens: 1000,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 1020,
        },
      })),
      listModels: vi.fn(async () => []),
      login: vi.fn(),
    };
    await withOfflinePiSession(
      "pi-cursor-post-compact-",
      deps,
      async ({ runtime, start }) => {
        const { session, manager } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
        });
        // Pi registers both the context indicator and Run lifecycle callbacks.
        type Handler = (
          event: unknown,
          ctx: ExtensionContext,
        ) => void | Promise<void>;
        const handlers = new Map<string, Handler[]>();
        vi.stubEnv("PI_CURSOR_SDK_SPLIT_USAGE", split);
        try {
          extension({
            appendUsage: vi.fn(),
            on(event: string, handler: Handler) {
              const listeners = handlers.get(event) ?? [];
              listeners.push(handler);
              handlers.set(event, listeners);
            },
            registerCommand() {},
            registerProvider() {},
          } as unknown as ExtensionAPI);
        } finally {
          vi.unstubAllEnvs();
        }
        expect(handlers.has("message_end")).toBe(split === "1");
        const setStatus = vi.fn();
        const ctx = {
          hasUI: true,
          model: session.model,
          ui: { setStatus },
          sessionManager: manager,
          getContextUsage: () => session.getContextUsage(),
        } as unknown as ExtensionContext;
        const fire = async (event: string) => {
          for (const handler of handlers.get(event) ?? [])
            await handler({ type: event }, ctx);
        };

        await session.prompt("A".repeat(64_000));
        expect(session.getContextUsage()?.percent).not.toBeNull();
        const answer = session.messages.at(-1)!;
        if (answer.role !== "assistant") throw Error("No assistant message");
        manager.appendMessage({
          ...answer,
          usage: { ...answer.usage, input: 522000, totalTokens: 522020 },
        });
        expect(session.getContextUsage()?.percent).toBeGreaterThan(100);
        await fire("agent_end");
        expect(setStatus).toHaveBeenLastCalledWith(
          "cursor-sdk-context",
          expect.stringMatching(/^Pi history ≈\d+\.\d%$/),
        );
        expect(session.getContextUsage()?.tokens).toBe(522020);
        const kept = manager.appendMessage({
          role: "user",
          content: "B".repeat(2560),
          timestamp: 1,
        });
        manager.appendCompaction("S".repeat(2560), kept, 20_000);
        expect(session.getContextUsage()?.percent).toBeNull();
        await fire("session_compact");
        expect(setStatus).toHaveBeenLastCalledWith(
          "cursor-sdk-context",
          "Pi context ≈2.1%",
        );

        await session.prompt("Continue");
        expect(session.getContextUsage()?.percent).not.toBeNull();
        await fire("agent_end");
        expect(setStatus).toHaveBeenLastCalledWith(
          "cursor-sdk-context",
          undefined,
        );
      },
    );
  });
  it("ends a real Pi tool loop with retries enabled and accepts fresh input", async () => {
    const prompts: string[] = [];
    await withOfflinePiSession(
      "pi-loop-",
      {
        listModels: async () => [],
        login: vi.fn(),
        async complete({ prompt }) {
          prompts.push(prompt);
          // Pi supplies the same missing-tool error each time. Bound even a broken guard.
          return prompts.length <= 5
            ? {
                calls: [
                  {
                    id: `call-${prompts.length}`,
                    name: "missing",
                    arguments: {},
                  },
                ],
              }
            : { calls: [], text: "resumed" };
        },
      },
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        });
        await session.prompt("Check status");
        expect(prompts).toHaveLength(5);
        expect(prompts[3]?.match(/Change approach/g)).toHaveLength(1);
        expect(session.messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "error",
          errorMessage: expect.stringContaining("5 consecutive turns"),
        });
        await session.prompt("Summarize instead");
        expect(prompts).toHaveLength(6);
        expect(prompts[5]).not.toContain("Change approach");
        expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
      },
      "extension",
    );
  });
  it("runs an ordinary Pi turn without inventing an explicit maxTokens limit", async () => {
    const deps: ProviderDependencies = {
      useRunLimits: true,
      complete: vi.fn(async () => ({ calls: [], text: "offline reply" })),
      listModels: vi.fn(async () => []),
      login: vi.fn(),
    };
    await withOfflinePiSession(
      "pi-cursor-sdk-session-test-",
      deps,
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
        });
        await session.prompt("Say hello");
        expect(deps.complete).toHaveBeenCalledTimes(1);
        expect(
          vi.mocked(deps.complete).mock.calls[0]![0].maxOutputTokens,
        ).toBeUndefined();
        const final = session.messages.at(-1);
        expect(final?.role === "assistant" && final.stopReason).toBe("stop");
        expect(final?.role === "assistant" && final.content).toEqual([
          { type: "text", text: "offline reply" },
        ]);
      },
    );
  });
});
