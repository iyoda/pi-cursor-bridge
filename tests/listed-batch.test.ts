import { setTimeout as delay } from "node:timers/promises";
import { InteractionUpdateSchema } from "@cursor/sdk";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import {
  runCompletion,
  type BridgeRun,
  type CompletionDependencies,
} from "../src/bridge.js";
import { createParkLoop } from "../src/park-loop.js";
import { withOfflinePiSession } from "./offline-session.js";

// Real Pi loop, synthetic SDK. In particular, delay the last marker AND the
// last callback: counting tool-call-started alone used to execute the prefix.
it.each([
  { width: 2, mode: "late" },
  { width: 12, mode: "late" },
  { width: 32, mode: "late" },
  { width: 64, mode: "late" },
  { width: 33, mode: "missing" },
  { width: 65, mode: "late" },
  { width: 65, mode: "missing" },
  { width: 65, mode: "listing-only" },
  { width: 12, mode: "complete" },
  { width: 12, mode: "zero" },
  { width: 12, mode: "understated" },
  { width: 12, mode: "conflict" },
  { width: 12, mode: "cross-step" },
  { width: 12, mode: "no-callbacks" },
  { width: 51, mode: "overflow-after-14" },
  { width: 3, mode: "two-steps" },
] as const)("listed $width SDK requests: $mode", async ({ width, mode }) => {
  const parkLoop = createParkLoop(true);
  const events: number[] = [];
  const delivered: number[] = [];
  const noteUsage = vi.fn();
  let sends = 0,
    cancellations = 0,
    premature = false;
  const prior =
    mode === "overflow-after-14" ? 14 : mode === "two-steps" ? 2 : 0;
  const success =
    (mode === "late" && width <= 64) ||
    mode === "complete" ||
    mode === "two-steps";
  const rolls = success && prior + width >= 32;
  const createAgent: CompletionDependencies["createAgent"] = async (
    options,
  ) => ({
    async [Symbol.asyncDispose]() {},
    async send(_, opts) {
      const first = ++sends === 1;
      let status: BridgeRun["status"] = "running";
      const listed = (count: number) =>
        opts?.onDelta?.({
          update: InteractionUpdateSchema.parse({
            type: "tool-requests-listed",
            callCount: count,
          }),
        });
      async function batch(
        stepId: number,
        start: number,
        size: number,
        last: boolean,
      ) {
        await opts?.onDelta?.({ update: { type: "step-started", stepId } });
        await listed(
          mode === "understated" ? size - 1 : mode === "zero" ? 0 : size,
        );
        // A single usage event may be repeated. It must not transfer twice.
        for (let i = 0; i < 2; i++)
          await opts?.onDelta?.({
            update: {
              type: "model-call-completed",
              modelCallId: `m${stepId}`,
              usage: {
                inputTokens: 100,
                outputTokens: 3,
                cacheReadTokens: 10,
                cacheWriteTokens: 5,
                reasoningTokens: 2,
              },
            },
          });
        if (mode === "no-callbacks") return;
        if (mode === "listing-only") return new Promise<void>(() => {});
        if (mode === "conflict") await listed(size - 1);
        if (mode === "cross-step")
          await opts?.onDelta?.({
            update: { type: "step-started", stepId: stepId + 1 },
          });
        await Promise.all(
          Array.from({ length: size }, async (_, i) => {
            const n = start + i;
            if (last && i === size - 1) {
              if (mode === "missing") return;
              if (mode === "late") {
                await delay(25);
                premature = events.length > start;
              }
            }
            const callId = `id-${n}`;
            await opts?.onDelta?.({
              update: {
                type: "tool-call-started",
                callId,
                modelCallId: `m${stepId}`,
                toolCall: { type: "shell", args: { command: "true" } },
              },
            });
            await options.local!.customTools!.pi_tool_0!.execute(
              { n },
              { toolCallId: callId },
            );
            delivered.push(n);
          }),
        );
        await opts?.onDelta?.({
          update: { type: "step-completed", stepId, stepDurationMs: 1 },
        });
      }
      return {
        get status() {
          return status;
        },
        usage: undefined,
        async *stream() {},
        async cancel() {
          status = "cancelled";
          cancellations++;
        },
        async wait() {
          if (first) {
            if (prior) await batch(1, 0, prior, false);
            await batch(2, prior, width, true);
          }
          status = "finished";
          return { id: "r", status: "finished", result: "done" };
        },
      };
    },
  });
  await withOfflinePiSession(
    "pi-listed-",
    {
      parkLoop,
      login: vi.fn(),
      listModels: async () => [],
      complete: (req) => runCompletion(req, { createAgent, noteUsage }),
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
            description: "Synthetic",
            parameters: Type.Object({ n: Type.Integer() }),
            async execute(_, { n }) {
              events.push(n);
              return { content: [{ type: "text", text: "ok" }], details: {} };
            },
          },
        ],
      });
      await session.prompt("Observe");
      const ids = (length: number) => Array.from({ length }, (_, i) => i);
      expect(premature).toBe(false);
      expect(events.sort((a, b) => a - b)).toEqual(
        ids(prior + (success ? width : 0)),
      );
      expect(delivered.sort((a, b) => a - b)).toEqual(
        ids(prior + (success && !rolls ? width : 0)),
      );
      expect(sends).toBe(rolls ? 2 : 1);
      // A finished Run with an unanswered listing is rejected, not cancelled again.
      expect(cancellations).toBe(
        (success && !rolls) || mode === "no-callbacks" ? 0 : 1,
      );
      const last = session.messages.at(-1)!;
      expect(last).toMatchObject({ stopReason: success ? "stop" : "error" });
      if (!success || rolls) {
        const count = prior ? 2 : 1;
        expect(last).toMatchObject({
          usage: {
            input: 85 * count,
            output: 3 * count,
            cacheRead: 10 * count,
            cacheWrite: 5 * count,
            reasoning: 2 * count,
            totalTokens: 103 * count,
          },
        });
        expect(noteUsage.mock.calls[0]![0]).toMatchObject({
          source: "sdk-model-calls",
          inputTokens: 100 * count,
          outputTokens: 3 * count,
        });
        if (!success) expect(noteUsage.mock.calls[0]![1].status).toBe("error");
      }
      if (width + prior > 64)
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining("PI_CURSOR_SDK_MAX_CALLS=64"),
        });
    },
    "extension",
  );
});
