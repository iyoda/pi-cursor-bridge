import { setImmediate as nextTurn } from "node:timers/promises";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { BridgeRun } from "../src/run-contract.js";
import { createParkLoop } from "../src/park-loop.js";
import { withOfflinePiSession } from "./offline-session.js";

// Real Pi, synthetic SDK. Only the last tool is running when the Run is lost.
// No commands, API calls or actual session data.
it.each([
  "healthy",
  "ended",
  "ended/context",
  "ended/high-load",
  "wait-rejected/provider-connection",
  "summary",
  "late-marker",
  "late-call",
  "observer",
  "wait-rejected",
] as const)("accounts for 6/6/6/1 when parked: %s", async (mode) => {
  const parkLoop = createParkLoop(true);
  let interrupt!: () => void, released!: () => void;
  const interruption = new Promise<void>((done) => {
    interrupt = done;
  });
  const disposed = new Promise<void>((done) => {
    released = done;
  });
  let sends = 0;
  const executed: number[] = [],
    delivered: number[] = [];
  const createAgent: CompletionDependencies["createAgent"] = async (
    options,
  ) => ({
    async [Symbol.asyncDispose]() {
      released();
    },
    async send(prompt, opts) {
      const fresh = ++sends > 1;
      let status: BridgeRun["status"] = "running";
      const mark = (index: number) =>
        opts?.onDelta?.({
          update: {
            type: "tool-call-started",
            callId: `private-${index}`,
            modelCallId: "tools",
            toolCall: { type: "shell", args: { command: "dummy" } },
          },
        });
      const call = async (index: number) => {
        await options.local!.customTools!.observe!.execute(
          { index },
          { toolCallId: `private-${index}` },
        );
        delivered.push(index);
      };
      return {
        get status() {
          return status;
        },
        usage: undefined,
        async cancel() {
          status = "cancelled";
        },
        async *stream() {
          if (fresh) return;
          await interruption;
          if (mode === "summary")
            yield {
              type: "summary" as const,
              agent_id: "private",
              run_id: "private",
              status: "completed" as const,
            };
          if (mode === "observer") throw Error("private 503 ECONNRESET");
          if (mode === "late-marker") await mark(19);
          if (mode === "late-call") await call(19);
        },
        async wait() {
          if (fresh) {
            expect(prompt).toContain("Summarize completed observations");
            status = "finished";
            return { id: "fresh", status, result: "fresh answer" };
          }
          let index = 0;
          for (const width of [6, 6, 6, 1]) {
            await opts?.onDelta?.({
              update: { type: "thinking-delta", text: "synthetic" },
            });
            if (index === 0 || index === 12)
              await opts?.onDelta?.({
                update: { type: "text-delta", text: "progress" },
              });
            if (!index) {
              await opts?.onDelta?.({
                update: { type: "thinking-delta", text: "synthetic" },
              });
              await opts?.onDelta?.({
                update: { type: "text-delta", text: "progress" },
              });
            }
            await opts?.onDelta?.({
              update: {
                type: "model-call-completed",
                modelCallId: `private-${index}`,
                usage: {
                  inputTokens: 101,
                  outputTokens: 3,
                  cacheReadTokens: 10,
                  cacheWriteTokens: 2,
                  reasoningTokens: 1,
                },
              },
            });
            const batch = Array.from({ length: width }, () => index++);
            for (const i of batch) await mark(i);
            const waiting = Promise.all(batch.map(call));
            if (
              width === 1 &&
              (mode.startsWith("ended") || mode.startsWith("wait-rejected"))
            ) {
              void waiting.catch(() => {});
              await interruption;
              if (mode === "ended/high-load")
                return {
                  id: "private",
                  status: "error",
                  error: {
                    code: "RESOURCE_EXHAUSTED",
                    message: "High Load PRIVATE 503",
                  },
                };
              if (mode === "wait-rejected/provider-connection")
                throw Error(
                  "[Resource_Exhausted] Unable to reach the model provider PRIVATE 503",
                );
              if (mode === "ended/context")
                return {
                  id: "private",
                  status: "error",
                  error: {
                    code: "context_length_exceeded",
                    message: "PRIVATE 503",
                  },
                };
              if (mode === "wait-rejected")
                throw Error("PRIVATE 503 ECONNRESET");
              break;
            }
            await waiting;
          }
          status = "finished";
          return {
            id: "private",
            status,
            result: "done",
            usage: {
              inputTokens: 404,
              outputTokens: 12,
              cacheReadTokens: 40,
              cacheWriteTokens: 8,
              reasoningTokens: 4,
              totalTokens: 416,
            },
          };
        },
      };
    },
  });
  await withOfflinePiSession(
    "park-loss-",
    {
      parkLoop,
      login: vi.fn(),
      listModels: async () => [],
      complete: (req) => runCompletion(req, { createAgent }),
    },
    async ({ runtime, start }) => {
      const { session } = await start({
        model: runtime.getModel("cursor-sdk", "auto")!,
        thinkingLevel: "off",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        extension: (pi) => {
          pi.on("agent_end", parkLoop.clear);
        },
        customTools: [
          {
            name: "observe",
            description: "synthetic",
            label: "observe",
            parameters: Type.Object({ index: Type.Integer() }),
            async execute(_, { index }) {
              executed.push(index);
              if (index === 18) {
                interrupt();
                if (mode !== "healthy") await disposed;
                await nextTurn();
              }
              return {
                content: [
                  { type: "text", text: "x".repeat(index === 18 ? 265 : 4200) },
                ],
                details: {},
              };
            },
          },
        ],
      });
      await session.prompt("Observe");
      const messages = session.messages.filter((m) => m.role === "assistant");
      const last = messages.at(-1)!;
      expect(sends).toBe(1);
      expect(executed).toEqual(Array.from({ length: 19 }, (_, i) => i));
      expect(delivered).toEqual(
        executed.slice(0, mode === "healthy" ? 19 : 18),
      );
      expect(last.stopReason).toBe(mode === "healthy" ? "stop" : "error");
      if (mode !== "healthy") {
        expect(last.errorMessage).not.toMatch(/private|503|ECONNRESET/i);
        expect(isRetryableAssistantError(last)).toBe(false);
        expect(last.errorMessage).toContain(
          mode === "wait-rejected"
            ? "parked/wait-rejected/transport"
            : `parked/${mode}`,
        );
      }
      expect(last.usage).toMatchObject({
        totalTokens: 416,
        output: 12,
        cacheRead: 40,
        cacheWrite: 8,
        reasoning: 4,
      });
      expect(messages.reduce((n, m) => n + m.usage.totalTokens, 0)).toBe(416);
      if (mode !== "healthy") {
        await session.prompt("Summarize completed observations");
        expect(session.messages.at(-1)).toMatchObject({
          stopReason: "stop",
          content: [{ type: "text", text: "fresh answer" }],
        });
        expect(sends).toBe(2);
        expect(executed).toHaveLength(19);
        expect(delivered).toEqual(executed.slice(0, 18));
      }
    },
  );
});
