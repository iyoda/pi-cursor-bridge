import { setTimeout as delay } from "node:timers/promises";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { it, expect, vi } from "vitest";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import { readConfig } from "../src/config.js";
import { createParkLoop } from "../src/park-loop.js";
import type { BridgeRun } from "../src/run-contract.js";
import { withOfflinePiSession } from "./offline-session.js";

// Force rollover with one completed operation. The replacement reproduces
// the observed 4/3/3 ordering; only the timing of the final pair is synthetic.
it.each(["missing", "delayed", "terminal"] as const)(
  "withholds a rollover prefix: %s",
  async (mode) => {
    const parkLoop = createParkLoop(true, 1);
    const captureLimits = readConfig({
      PI_CURSOR_SDK_ROLLOVER_AT: "1",
      PI_CURSOR_SDK_MCP_WAIT_MS: mode === "missing" ? "400" : "2000",
    });
    const executed: number[] = [],
      returned: number[] = [];
    let sends = 0,
      disposed = 0,
      cancelled = 0,
      fourthArrived = false,
      premature = false;
    let fourth!: () => Promise<void>;
    const noteUsage = vi.fn(),
      noteTrace = vi.fn();
    const createAgent: CompletionDependencies["createAgent"] = async (
      options,
    ) => ({
      async [Symbol.asyncDispose]() {
        disposed++;
      },
      async send(_, opts) {
        const initial = ++sends === 1;
        let status: BridgeRun["status"] = "running";
        const marker = (n: number) =>
          opts?.onDelta?.({
            update: {
              type: "tool-call-started",
              modelCallId: "PRIVATE",
              callId: `id-${n}`,
              toolCall: {
                type: "mcp",
                args: {
                  providerIdentifier: "custom-user-tools",
                  toolName: "observe",
                  args: { n },
                },
              },
            },
          });
        async function call(n: number) {
          await options.local!.customTools!.observe!.execute(
            { n },
            { toolCallId: `id-${n}` },
          );
          returned.push(n);
        }
        return {
          get status() {
            return status;
          },
          usage: undefined,
          async *stream() {},
          async cancel() {
            status = "cancelled";
            cancelled++;
          },
          async wait() {
            if (initial) {
              await marker(0);
              await call(0);
            } else {
              await opts?.onDelta?.({
                update: { type: "step-started", stepId: 0 },
              });
              for (const n of [1, 2, 3]) await marker(n);
              await opts?.onDelta?.({
                update: { type: "tool-requests-listed", callCount: 4 },
              });
              fourth = async () => {
                await marker(4);
                fourthArrived = true;
                await call(4);
              };
              const prefix = Promise.all([1, 2, 3].map(call));
              if (mode === "missing") await prefix;
              else {
                // SDK termination may abandon its outstanding callback promises.
                void prefix.catch(() => {});
                await delay(380);
                if (mode === "delayed") await Promise.all([prefix, fourth()]);
              }
            }
            status = "finished";
            return { id: "r", status, result: "done" };
          },
        };
      },
    });
    await withOfflinePiSession(
      "pi-rollover-prefix-",
      {
        parkLoop,
        login: vi.fn(),
        listModels: async () => [],
        complete: (req) =>
          runCompletion(
            { ...req, captureLimits },
            { createAgent, noteUsage, noteTrace },
          ),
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
              label: "observe",
              description: "synthetic",
              parameters: Type.Object({ n: Type.Integer() }),
              async execute(_, { n }) {
                if (n !== 0 && !fourthArrived) premature = true;
                executed.push(n);
                return { content: [{ type: "text", text: "ok" }], details: {} };
              },
            },
          ],
        });
        await session.prompt("Observe");
        const last = session.messages.at(-1)!;
        if (last.role !== "assistant") throw Error("Missing Pi response");
        expect(sends).toBe(2);
        expect(disposed).toBe(2);
        expect(premature).toBe(false);
        const attempt = noteUsage.mock.calls[1]![1];
        expect(attempt.recovery).toBe("rollover");
        expect(attempt.performance.callbackWaits).toBe(1);
        const { end, elapsedMs } = attempt.performance.lastCallbackWait;
        expect(elapsedMs).toBeGreaterThanOrEqual(250);
        if (mode === "delayed") {
          expect(end).toBe("ready");
          expect(cancelled).toBe(1);
          expect(last.stopReason).toBe("stop");
          expect(executed).toEqual([0, 1, 2, 3, 4]);
          expect(returned).toEqual([1, 2, 3, 4]);
          return;
        }
        expect(end).toBe(mode === "missing" ? "deadline" : "interrupted");
        expect(last.stopReason).toBe("error");
        expect(isRetryableAssistantError(last)).toBe(false);
        expect(last.errorMessage).toContain(
          "rollover / tool-handoff / incomplete-batch",
        );
        expect(last.errorMessage).toContain(
          "missing-callbacks; listed=4, started=3, captured=3; events=step/mcp/mcp/mcp/list:4/call/call/call; models=missing, paired=yes; mcp-wait=yes",
        );
        expect(last.errorMessage).toContain(
          `wait-end=${end}, elapsed=${(elapsedMs / 1000).toFixed(2)}s; at=${mode === "missing" ? "capture" : "terminal"}, waited=yes`,
        );
        expect(last.errorMessage).not.toContain("PRIVATE");
        expect(last.errorMessage).toContain(attempt.failure.batch);
        expect(noteTrace.mock.calls.at(-1)![0].failure).toEqual(
          attempt.failure,
        );
        expect(cancelled).toBe(2);
        await expect(fourth()).rejects.toThrow("closed");
        expect(executed).toEqual([0]);
        expect(returned).toEqual([]);
      },
      "extension",
    );
  },
);
