import { setTimeout as delay } from "node:timers/promises";
import { InteractionUpdateSchema } from "@cursor/sdk";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { BridgeRun } from "../src/run-contract.js";
import { readConfig } from "../src/config.js";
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
  { width: 1, mode: "sdk-split" },
  { width: 2, mode: "sdk-split" },
  { width: 64, mode: "sdk-split" },
  { width: 12, mode: "sdk-late" },
  { width: 3, mode: "sdk-missing" },
  { width: 3, mode: "sdk-other-model" },
  { width: 2, mode: "sdk-separate-ids" },
  { width: 2, mode: "sdk-changed" },
  { width: 2, mode: "sdk-dispatch" },
  { width: 2, mode: "sdk-dispatch-oversized-plan" },
  { width: 3, mode: "sdk-dispatch-grow" },
  { width: 32, mode: "sdk-dispatch-grow" },
  { width: 64, mode: "sdk-dispatch-grow" },
  { width: 65, mode: "sdk-dispatch-grow" },
  { width: 3, mode: "sdk-dispatch-grow-missing" },
  { width: 3, mode: "sdk-dispatch-grow-mismatch" },
  { width: 3, mode: "sdk-dispatch-grow-resume" },
  { width: 2, mode: "sdk-dispatch-same-count" },
  { width: 2, mode: "sdk-dispatch-resume" },
  { width: 2, mode: "sdk-dispatch-late-third" },
  { width: 2, mode: "sdk-dispatch-missing" },
  { width: 2, mode: "sdk-dispatch-mismatch" },
  { width: 2, mode: "sdk-dispatch-no-relist" },
  { width: 2, mode: "sdk-changed-early" },
  { width: 64, mode: "sdk-separate-ids" },
  { width: 2, mode: "sdk-empty-start" },
  { width: 2, mode: "sdk-empty-usage" },
  { width: 2, mode: "sdk-mcp" },
  { width: 2, mode: "sdk-mcp-wrong-args" },
  { width: 2, mode: "mcp" },
  { width: 2, mode: "mcp-wrong-args" },
  { width: 2, mode: "sdk-unrelated" },
  { width: 3, mode: "sdk-resume" },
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
    mode === "overflow-after-14"
      ? 14
      : mode === "two-steps" ||
          mode === "sdk-resume" ||
          mode === "sdk-dispatch-resume" ||
          mode === "sdk-dispatch-grow-resume"
        ? 2
        : 0;
  const success =
    (mode === "late" && width <= 64) ||
    mode === "complete" ||
    mode === "sdk-split" ||
    mode === "sdk-late" ||
    mode === "sdk-resume" ||
    mode === "sdk-dispatch" ||
    (mode === "sdk-dispatch-grow" && width <= 64) ||
    mode === "sdk-dispatch-grow-resume" ||
    mode === "sdk-dispatch-same-count" ||
    mode === "sdk-dispatch-resume" ||
    mode === "sdk-separate-ids" ||
    mode === "sdk-empty-start" ||
    mode === "sdk-empty-usage" ||
    mode === "sdk-mcp" ||
    mode === "mcp" ||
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
        const split = mode.startsWith("sdk-");
        const dispatch = mode.startsWith("sdk-dispatch");
        const modelCallId = `PRIVATE_MODEL_${stepId}`;
        // Local SDK 1.7.0 closes the synthetic step on model-call-completed.
        // Tool starts may open the adjacent step for that same model call.
        if (!split || start === 0)
          await opts?.onDelta?.({ update: { type: "step-started", stepId } });
        if (mode === "sdk-dispatch-oversized-plan") await listed(65);
        else if (dispatch)
          await listed(
            mode.startsWith("sdk-dispatch-grow") ||
              mode === "sdk-dispatch-same-count" ||
              !last
              ? 2
              : 3,
          );
        else if (mode === "sdk-changed" || mode === "sdk-changed-early") {
          await listed(3);
          if (mode === "sdk-changed-early") await listed(1);
        } else
          await listed(
            mode === "understated" ? size - 1 : mode === "zero" ? 0 : size,
          );
        // A single usage event may be repeated. It must not transfer twice.
        for (let i = 0; i < (dispatch ? 1 : 2); i++)
          await opts?.onDelta?.({
            update: {
              type: "model-call-completed",
              modelCallId: mode === "sdk-empty-usage" ? "" : modelCallId,
              usage: {
                inputTokens: 100,
                outputTokens: 3,
                cacheReadTokens: 10,
                cacheWriteTokens: 5,
                reasoningTokens: 2,
              },
            },
          });
        if (split) {
          await opts?.onDelta?.({
            update: { type: "step-completed", stepId, stepDurationMs: 1 },
          });
          await opts?.onDelta?.({
            update: { type: "step-started", stepId: stepId + 1 },
          });
        }
        if (dispatch) {
          // SDK 1.7 reported both 3 → 2 and 2 → 3. The dispatch listing
          // follows the MCP starts, before any custom tool callback.
          const mark = (n: number) =>
            opts?.onDelta?.({
              update: InteractionUpdateSchema.parse({
                type: "tool-call-started",
                callId: `id-${n}`,
                modelCallId: "PRIVATE_DISPATCH",
                toolCall: {
                  type: "mcp",
                  args: {
                    providerIdentifier: "custom-user-tools",
                    toolName: "pi_tool_0",
                    args: { n },
                  },
                },
              }),
            });
          const indices = Array.from({ length: size }, (_, i) => start + i);
          for (const n of indices) await mark(n);
          if (mode !== "sdk-dispatch-no-relist") await listed(size);
          const callback = async (n: number) => {
            await options.local!.customTools!.pi_tool_0!.execute(
              { n: mode.endsWith("-mismatch") ? 0 : n },
              { toolCallId: `id-${n}` },
            );
            delivered.push(n);
          };
          if (mode.endsWith("-missing")) indices.pop();
          const waiting = indices.map(callback);
          if (mode === "sdk-dispatch-late-third")
            waiting.push(
              (async () => {
                await delay(25);
                premature = events.length > 0;
                await mark(2);
                await callback(2);
              })(),
            );
          await Promise.all(waiting);
          return;
        }
        if (mode === "sdk-changed") await listed(2);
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
              if (mode === "missing" || mode === "sdk-missing") return;
              if (mode === "late" || mode === "sdk-late") {
                await delay(25);
                premature = events.length > start;
              }
            }
            const callId = `id-${n}`;
            const mcp = mode.startsWith("sdk-mcp") || mode.startsWith("mcp");
            const separate =
              mcp || mode === "sdk-unrelated" || mode === "sdk-separate-ids";
            const markerModel =
              mode === "sdk-empty-start"
                ? ""
                : separate || (mode === "sdk-other-model" && i === 1)
                  ? "PRIVATE_OTHER"
                  : modelCallId;
            await opts?.onDelta?.({
              update: InteractionUpdateSchema.parse({
                type: "tool-call-started",
                callId:
                  mcp || mode === "sdk-unrelated" ? `marker-${n}` : callId,
                modelCallId: markerModel,
                toolCall: mcp
                  ? {
                      type: "mcp",
                      args: {
                        providerIdentifier: "custom-user-tools",
                        toolName: "pi_tool_0",
                        args: {
                          n:
                            mode === "sdk-mcp-wrong-args" ||
                            mode === "mcp-wrong-args"
                              ? 0
                              : size - 1 - i,
                        },
                      },
                    }
                  : { type: "shell", args: { command: "true" } },
              }),
            });
            await options.local!.customTools!.pi_tool_0!.execute(
              { n },
              { toolCallId: callId },
            );
            delivered.push(n);
          }),
        );
        if (!split)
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
      complete: (req) =>
        runCompletion(
          {
            ...req,
            captureLimits: readConfig({ PI_CURSOR_SDK_MCP_WAIT_MS: "350" }),
          },
          { createAgent, noteUsage },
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
      if (
        mode === "sdk-dispatch" ||
        mode === "sdk-dispatch-same-count" ||
        mode === "sdk-dispatch-resume"
      ) {
        expect(noteUsage.mock.calls[0]![1].performance.callbackWaits).toBe(
          mode === "sdk-dispatch-same-count" ? 0 : 1,
        );
      }
      if (mode === "sdk-dispatch-grow-missing")
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining(
            "missing-callbacks; listed=3, started=3, captured=2",
          ),
        });
      if (mode === "sdk-dispatch-grow-mismatch")
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining(
            "unverified-tools; listed=3, started=3, captured=3",
          ),
        });
      if (mode === "sdk-dispatch-late-third")
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining(
            "count-exceeded; listed=2, started=3",
          ),
        });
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
      if (mode === "sdk-other-model" || mode === "sdk-missing") {
        const detail =
          mode === "sdk-other-model"
            ? "mixed-marker-models; listed=3, started=3, captured=3"
            : "missing-callbacks; listed=3, started=2, captured=2";
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining(detail),
        });
        expect(JSON.stringify(last)).not.toContain("PRIVATE_");
      }
      if (
        mode === "sdk-mcp-wrong-args" ||
        mode === "mcp-wrong-args" ||
        mode === "sdk-unrelated"
      ) {
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining(
            "unverified-tools; listed=2, started=2, captured=2",
          ),
        });
        expect(JSON.stringify(last)).not.toContain("PRIVATE_");
      }
      if (mode === "sdk-changed" || mode === "sdk-changed-early") {
        const events =
          mode === "sdk-changed"
            ? "step/list:3/usage/usage/end/step/list:2"
            : "step/list:3/list:1/usage/usage/end/step";
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining(
            "listing-conflict; listed=3, started=2, captured=2",
          ),
        });
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining(
            `events=${events}/start/start/call/call`,
          ),
        });
        expect(JSON.stringify(last)).not.toContain("PRIVATE_");
      }
      if (width + prior > 64 || mode === "sdk-dispatch-oversized-plan")
        expect(last).toMatchObject({
          errorMessage: expect.stringContaining("PI_CURSOR_SDK_MAX_CALLS=64"),
        });
    },
    "extension",
  );
});
