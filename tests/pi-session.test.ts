import { afterEach, expect, it, vi } from "vitest";
import { loadExtension, tokens, user, withReplies } from "./kit.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each(["0", "1"])("splits usage only if configured (split=%s)", (split) => {
  const { handlers } = loadExtension({ SPLIT_USAGE: split });
  expect(handlers.has("message_end")).toBe(split === "1");
});

it("lets Pi report context usage again after a compaction", async () => {
  await withReplies(
    () => ({ text: "offline reply", usage: tokens(1000, 20) }),
    async ({ runtime, start }) => {
      const { session, manager } = await start({
        model: runtime.getModel("cursor-sdk", "auto")!,
        thinkingLevel: "off",
      });
      const used = () => session.getContextUsage()!;
      await session.prompt("First reply");
      const answer = session.messages.at(-1)!;
      if (answer.role !== "assistant") throw Error("No assistant message");
      manager.appendMessage({
        ...answer,
        usage: { ...answer.usage, input: 522000, totalTokens: 522020 },
      });
      expect(used().tokens).toBe(522020);
      expect(used().percent).toBeGreaterThan(100);

      const kept = manager.appendMessage(user("Kept"));
      manager.appendCompaction("Summary", kept, 20_000);
      expect(used().percent).toBeNull();

      await session.prompt("Continue");
      expect(used().percent).toBeGreaterThan(0);
      expect(used().percent).toBeLessThan(100);
    },
  );
});

it("ends a tool loop with retries enabled and accepts fresh input", async () => {
  await withReplies(
    (_request, turn) =>
      turn <= 5
        ? { calls: [{ id: `call-${turn}`, name: "missing", arguments: {} }] }
        : { text: "resumed" },
    async ({ runtime, start, requests }) => {
      const { session } = await start({
        model: runtime.getModel("cursor-sdk", "auto")!,
        thinkingLevel: "off",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      });
      await session.prompt("Check status");
      expect(requests).toHaveLength(5);
      expect(requests[3]!.prompt.match(/Change approach/g)).toHaveLength(1);
      expect(session.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "error",
        errorMessage: expect.stringContaining("5 consecutive turns"),
      });
      await session.prompt("Summarize instead");
      expect(requests).toHaveLength(6);
      expect(requests[5]!.prompt).not.toContain("Change approach");
      expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
    },
  );
});

it("sends the model and Thinking that Pi selects", async () => {
  await withReplies(
    () => ({ text: "offline reply" }),
    async ({ runtime, start, requests }) => {
      const { errors } = await runtime.refresh({
        providers: ["cursor-sdk"],
        allowNetwork: true,
      });
      expect([...errors]).toEqual([]);
      const { session, manager } = await start({
        model: runtime.getModel("cursor-sdk", "test-model-fast")!,
        thinkingLevel: "high",
      });
      const reply = {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "offline reply" }],
      };
      await session.prompt("First reply");
      expect(session.messages.at(-1)).toMatchObject(reply);
      await session.setModel(runtime.getModel("cursor-sdk", "test-model")!);
      session.setThinkingLevel("medium");
      await session.prompt("Second reply");
      expect(session.messages.at(-1)).toMatchObject(reply);

      const selection = (fast: string, effort: string) => ({
        model: {
          id: "test-model",
          params: [
            { id: "context", value: "272k" },
            { id: "fast", value: fast },
            { id: "effort", value: effort },
          ],
          maxMode: false,
        },
      });
      expect(requests.map(({ model }) => ({ model }))).toEqual([
        selection("true", "high"),
        selection("false", "medium"),
      ]);
      const entries = manager.getBranch();
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "model_change",
            provider: "cursor-sdk",
            modelId: "test-model",
          }),
          expect.objectContaining({
            type: "thinking_level_change",
            thinkingLevel: "medium",
          }),
        ]),
      );
      expect(entries.map(({ type }) => type)).not.toContain("custom");
    },
    {
      listModels: async () => [
        {
          id: "test-model",
          displayName: "Test Model",
          variants: ["false", "true"].flatMap((fast) =>
            ["medium", "high"].map((effort) => ({
              displayName: effort,
              params: [
                { id: "context", value: "272k" },
                { id: "fast", value: fast },
                { id: "effort", value: effort },
              ],
            })),
          ),
        },
      ],
    },
  );
});
