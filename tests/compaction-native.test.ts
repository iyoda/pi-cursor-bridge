import { expect, it, vi } from "vitest";
import { createCompactionRoute } from "../src/compaction.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { CompletionRequest } from "../src/run-contract.js";
import { withOfflinePiSession } from "./offline-session.js";

const checkpoint = "Offline checkpoint: step two remains.";
const usage = (inputTokens: number, outputTokens = 20) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: inputTokens + outputTokens,
});

it.each(["threshold", "overflow", "length"] as const)(
  "replays compacted context with native Pi: %s",
  async (reason) => {
    const compaction = createCompactionRoute(DEFAULT_CONFIG);
    const steps: string[] = [];
    const partial = "Partial answer from the limited run.";
    let sawCheckpoint = false;
    const complete = vi.fn(
      async ({
        prompt,
        maxOutputTokens,
        summary,
        tools,
        park,
        textReuse,
      }: CompletionRequest) => {
        expect(prompt).not.toContain(partial);
        if (summary === "compaction") {
          expect(prompt).not.toContain("Harness notes");
          expect(tools).toEqual([]);
          expect(park).toBeUndefined();
          expect(textReuse).toBeUndefined();
          steps.push("summary");
          expect(maxOutputTokens).toBeUndefined();
          return { calls: [], text: checkpoint, usage: usage(100) };
        }
        if (prompt.includes(checkpoint)) {
          sawCheckpoint = true;
          steps.push("resumed");
          expect(maxOutputTokens).toBeUndefined();
          return { calls: [], text: "Step two done.", usage: usage(100) };
        }
        if (steps.length === 0) {
          steps.push("seed");
          return { calls: [], text: "Step one done.", usage: usage(100) };
        }
        steps.push("work");
        if (reason === "overflow") {
          throw new Error("This request exceeds the context window.");
        }
        if (reason === "length") {
          expect(maxOutputTokens).toBe(64);
          return {
            calls: [],
            text: partial,
            stopReason: "length" as const,
            usage: usage(100, 102),
          };
        }
        return { calls: [], text: "Step two remains.", usage: usage(60_000) };
      },
    );
    await withOfflinePiSession(
      "pi-cursor-native-compact-",
      {
        complete,
        compaction,
        useRunLimits: true,
        listModels: vi.fn(async () => []),
        login: vi.fn(),
      },
      async ({ runtime, start }) => {
        const { session, manager } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
          extension(pi) {
            pi.on("session_before_compact", compaction.begin);
            pi.on("session_compact", compaction.clear);
            pi.on("session_compact_failed", compaction.clear);
          },
          compaction: {
            enabled: true,
            reserveTokens: 10_000,
            keepRecentTokens: 1,
          },
        });
        const completed: { reason: string; willRetry: boolean }[] = [];
        const unsubscribe = session.subscribe((event) => {
          if (event.type === "compaction_end" && event.result) {
            completed.push({
              reason: event.reason,
              willRetry: event.willRetry,
            });
          }
        });
        try {
          await session.prompt("Finish step one.");
          if (reason === "length") {
            // Simulate a caller setting a budget for this request only.
            const stream = runtime.streamSimple.bind(runtime);
            vi.spyOn(runtime, "streamSimple").mockImplementationOnce(
              (model, context, options) =>
                stream(model, context, { ...options, maxTokens: 64 }),
            );
          }
          await session.prompt("Perform step two.");
          await session.waitForIdle();
          expect(completed).toEqual([
            {
              reason: reason === "length" ? "overflow" : reason,
              willRetry: reason !== "threshold",
            },
          ]);
          expect(
            manager.getBranch().filter((entry) => entry.type === "compaction"),
          ).toHaveLength(1);
          expect(steps.slice(0, 2)).toEqual(["seed", "work"]);
          if (reason === "threshold") {
            // Pi can summarize both the history and the prefix of a split turn.
            expect(steps.slice(2)).not.toHaveLength(0);
            expect(steps.slice(2).every((step) => step === "summary")).toBe(
              true,
            );
            expect(sawCheckpoint).toBe(false);
            await session.prompt("Continue step two.");
          }
          expect(steps.at(-1)).toBe("resumed");
          expect(steps.slice(2, -1)).not.toHaveLength(0);
          expect(steps.slice(2, -1).every((step) => step === "summary")).toBe(
            true,
          );
          expect(sawCheckpoint).toBe(true);
          if (reason === "length") {
            expect(manager.getBranch()).toContainEqual(
              expect.objectContaining({
                type: "message",
                message: expect.objectContaining({
                  stopReason: "length",
                  content: [{ type: "text", text: partial }],
                }),
              }),
            );
            expect(
              JSON.stringify(manager.buildSessionProjection().messages),
            ).not.toContain(partial);
          }
          expect(session.messages.at(-1)).toMatchObject({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Step two done." }],
          });
        } finally {
          unsubscribe();
        }
      },
    );
  },
);
