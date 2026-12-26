import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { registerContextUsage } from "../src/context-usage.js";
import type { StageUsage } from "../src/usage.js";
import { readConfig } from "../src/config.js";
import { createParkLoop } from "../src/park-loop.js";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { BridgeRun } from "../src/run-contract.js";
import { withOfflinePiSession } from "./offline-session.js";

// Synthetic payload only: same batch widths as the reported review turn.
const widths = [4, 5, 5, 5, 5, 5];
const observation = (n: number) =>
  `result-${n}:` + "テスト".repeat(n === 0 ? 3400 : 870) + `:end-${n}.`;
it.each(["delayed", "missing", "stream", "afterResume", "abort"] as const)(
  "handles large rollover with %s response in Pi",
  async (mode) => {
    let abort: () => void;
    let stage: StageUsage | undefined;
    const resumed = mode === "delayed" || mode === "afterResume";
    const paths: string[] = [],
      executed: number[] = [],
      deliveries: number[] = [],
      sends: string[] = [];
    const noteUsage = vi.fn(),
      noteTrace = vi.fn();
    // Keep the original 29-call recovery fixture independent of the default threshold.
    const captureLimits = readConfig({ PI_CURSOR_SDK_ROLLOVER_AT: "29" });
    const parkLoop = createParkLoop(true);
    const createAgent: CompletionDependencies["createAgent"] = async (
      options,
    ) => {
      paths.push(options.local!.cwd!);
      return {
        async [Symbol.asyncDispose]() {},
        async send(prompt, opts) {
          const first = !sends.length;
          sends.push(prompt);
          let status: BridgeRun["status"] = "running";
          const marker = (n: number) =>
            opts?.onDelta?.({
              update: {
                type: "tool-call-started",
                callId: `id-${n}`,
                modelCallId: "m",
                toolCall: { type: "shell", args: { command: "true" } },
              },
            });
          const call = async (n: number) => {
            await options.local!.customTools!.pi_tool_0!.execute(
              { n },
              { toolCallId: `id-${n}` },
            );
            deliveries.push(n);
          };
          return {
            get status() {
              return status;
            },
            usage: undefined,
            async *stream() {},
            async cancel() {
              status = "cancelled";
            },
            async wait() {
              if (first) {
                let index = 0;
                for (const width of widths) {
                  await opts?.onDelta?.({
                    update: {
                      type: "model-call-completed",
                      modelCallId: `m-${index}`,
                      usage: {
                        inputTokens: 86000,
                        outputTokens: 1000,
                        cacheReadTokens: 65000,
                        cacheWriteTokens: 0,
                      },
                    },
                  });
                  await Promise.all(
                    Array.from({ length: width }, async () => {
                      const n = index++;
                      await marker(n);
                      await call(n);
                    }),
                  );
                }
              } else {
                await opts?.onDelta?.({
                  update: { type: "thinking-delta", text: "plan" },
                });
                await opts?.onDelta?.({
                  update: { type: "text-delta", text: "Checking." },
                });
                await opts?.onDelta?.({
                  update: { type: "thinking-delta", text: "verify" },
                });
                // Reuse an ID from the retired Run. Deduplication is per Run.
                if (mode !== "delayed")
                  await opts?.onDelta?.({
                    update: {
                      type: "model-call-completed",
                      modelCallId: "m-0",
                      usage: {
                        inputTokens: 100,
                        outputTokens: 3,
                        cacheReadTokens: 0,
                        cacheWriteTokens: 0,
                      },
                    },
                  });
                if (mode === "stream")
                  throw Error("ECONNRESET 503 PRIVATE_METADATA");
                await marker(29);
                await marker(30);
                const batch = [call(29)];
                if (mode === "abort") setTimeout(abort, 20);
                if (resumed)
                  batch.push(
                    new Promise<void>((resolve) =>
                      setTimeout(resolve, 20),
                    ).then(() => call(30)),
                  );
                await Promise.all(batch);
                if (mode === "afterResume") {
                  await opts?.onDelta?.({
                    update: { type: "text-delta", text: "more" },
                  });
                  throw Error("PRIVATE_METADATA ECONNRESET");
                }
              }
              status = "finished";
              return { id: "r", status: "finished", result: "done" };
            },
          };
        },
      };
    };
    await withOfflinePiSession(
      "pi-review-",
      {
        parkLoop,
        stageUsage: (...args) => stage?.(...args),
        login: vi.fn(),
        listModels: async () => [
          {
            id: "grok-4.7",
            displayName: "Synthetic Grok",
            variants: [
              {
                displayName: "Default",
                isDefault: true,
                params: [
                  { id: "context", value: "256k" },
                  { id: "effort", value: "high" },
                ],
              },
            ],
          },
        ],
        savings: { trimToolResults: true, compactToolDefinitions: true },
        complete: (req) =>
          runCompletion(
            { ...req, captureLimits },
            { createAgent, noteUsage, noteTrace },
          ),
      },
      async ({ runtime, start }) => {
        // Only the injected listModels fixture is consulted, never the service.
        const refresh = await runtime.refresh({
          providers: ["cursor-sdk"],
          allowNetwork: true,
        });
        expect([...refresh.errors]).toEqual([]);
        const model = runtime.getModel("cursor-sdk", "grok-4.7-256k")!;
        expect(model.contextWindow).toBe(256000);
        const { session, manager } = await start({
          model,
          thinkingLevel: "high",
          compaction: {
            enabled: true,
            reserveTokens: 64644,
            keepRecentTokens: 4000,
          },
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
          extension: (pi) => {
            stage = registerContextUsage(pi);
            pi.on("agent_end", parkLoop.clear);
          },
          customTools: [
            {
              name: "observe",
              label: "observe",
              description: "Synthetic observation",
              parameters: Type.Object({ n: Type.Integer() }),
              async execute(_, args) {
                const { n } = args as { n: number };
                executed.push(n);
                return {
                  content: [{ type: "text", text: observation(n) }],
                  details: {},
                };
              },
            },
          ],
        });
        abort = () => {
          void session.abort();
        };
        await session.prompt("Review");
        const last = session.messages.at(-1)!;
        if (last.role !== "assistant") throw Error("Expected a Pi reply");
        expect(sends).toHaveLength(2);
        expect(Buffer.byteLength(sends[1]!)).toBeGreaterThan(249000);
        for (let n = 0; n < 29; n++)
          expect(sends[1]!.includes(observation(n))).toBe(true);
        expect(paths.some((path) => existsSync(path))).toBe(false);
        expect(noteUsage.mock.calls[1]![1].recovery).toBe("rollover");
        // A successful replacement handoff must not anchor Pi at the
        // retired Run's 522k tokens or trigger a second compaction.
        const context = session.getContextUsage()!.tokens!;
        expect(noteUsage.mock.calls[0]![1].performance.modelCallInputs).toEqual(
          Array(6).fill(86000),
        );
        expect(noteUsage.mock.calls[0]![1].performance).toMatchObject({
          peakModelCallInput: 86000,
          callbackWaits: 0,
        });
        expect(session.getSessionStats().tokens.total).toBe(
          mode === "delayed" ? 522000 : 522103,
        );
        expect(
          manager.getEntries().filter((e) => e.type === "compaction"),
        ).toHaveLength(0);
        const prior = manager.getEntries().filter((e) => e.type === "usage");
        expect(prior).toHaveLength(resumed ? 1 : 0);
        if (resumed) {
          if (mode === "delayed")
            expect(last).toMatchObject({ stopReason: "stop" });
          else
            expect(last).toMatchObject({
              stopReason: "error",
              errorMessage: expect.stringContaining(
                "rollover / streaming / transport",
              ),
            });
          expect(prior[0]).toMatchObject({
            kind: "cursor-sdk-prior",
            usage: { totalTokens: 522000 },
          });
          expect(context).toBeGreaterThan(0);
          expect(context).toBeLessThan(191356);
        } else if (mode === "abort") {
          expect(last).toMatchObject({ stopReason: "aborted" });
        } else {
          expect(context).toBeGreaterThan(0);
          expect(context).toBeLessThan(256000);
          const failure =
            mode === "stream"
              ? { stage: "streaming", category: "transport" }
              : { stage: "tool-handoff", category: "incomplete-batch" };
          expect(last).toMatchObject({
            stopReason: "error",
            usage: { totalTokens: 522103 },
            errorMessage: expect.stringContaining(
              `rollover / ${failure.stage} / ${failure.category}`,
            ),
          });
          if (mode === "missing") {
            expect(last.errorMessage).toContain(
              "missing-callbacks; listed=none, started=2, captured=1",
            );
            expect(last.errorMessage).toContain("at=capture, waited=yes");
          } else expect(last.errorMessage).not.toContain("events=");
          expect(JSON.stringify(last)).not.toContain("PRIVATE_METADATA");
          expect(noteUsage.mock.calls[1]![1]).toMatchObject({
            failure,
            performance: { callbackWaits: mode === "missing" ? 1 : 0 },
          });
          expect(noteTrace.mock.calls.at(-1)![0]).toMatchObject({
            phase: "terminal",
            failure,
          });
        }
        expect(executed.sort((a, b) => a - b)).toEqual(
          Array.from({ length: resumed ? 31 : 29 }, (_, n) => n),
        );
        expect(deliveries.sort((a, b) => a - b)).toEqual([
          ...Array.from({ length: 24 }, (_, n) => n),
          ...(resumed ? [29, 30] : []),
        ]);
      },
      "extension",
    );
  },
);
