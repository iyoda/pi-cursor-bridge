import { setTimeout as delay } from "node:timers/promises";
import { InteractionUpdateSchema } from "@cursor/sdk";
import { Type } from "typebox";
import { it, expect, vi } from "vitest";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { BridgeRun } from "../src/run-contract.js";
import { readConfig } from "../src/config.js";
import { createParkLoop } from "../src/park-loop.js";
import { withOfflinePiSession } from "./offline-session.js";

// Either the second start and its callback lag a listing, or only the
// callback lags an unlisted start after a parked Run resumes.
it.each([
  "delayed",
  "disjoint",
  "missing",
  "wrong",
  "abort",
  "conflict",
  "late",
  "listed-pair",
  "listed-reverse",
  "listed-missing",
  "listed-marker-only",
  "listed-call-only",
  "listed-wrong",
  "listed-conflict",
  "listed-ineligible",
  "listed-disabled",
  "listed-fast-missing",
  "listed-fast-mismatch",
  "listed-fast-reverse",
  "listed-transition",
] as const)(
  "holds an incomplete MCP group until verified: %s",
  async (mode) => {
    const listed = mode.startsWith("listed-");
    let abort!: () => void,
      sends = 0,
      cancels = 0,
      released = false,
      premature = false;
    const executed: number[] = [],
      returned: number[] = [];
    const parkLoop = createParkLoop(true);
    const noteUsage = vi.fn();
    const createAgent: CompletionDependencies["createAgent"] = async (
      options,
    ) => ({
      async [Symbol.asyncDispose]() {},
      async send(_, opts) {
        sends++;
        let status: BridgeRun["status"] = "running";
        const delta = (update: unknown) =>
          opts?.onDelta?.({ update: InteractionUpdateSchema.parse(update) });
        const mark = (i: number, type = "tool-call-started") =>
          delta({
            type,
            callId: `id${i}`,
            modelCallId: i < 3 ? "before" : "after",
            toolCall: {
              type: "mcp",
              args: {
                providerIdentifier: "custom-user-tools",
                toolName: "observe",
                args: { i },
              },
            },
          });
        const call = async (i: number) => {
          await options.local!.customTools!.observe!.execute(
            {
              i:
                (mode === "wrong" && i === 5) ||
                (mode === "listed-wrong" && i === 1) ||
                (mode === "listed-fast-mismatch" && i === 0)
                  ? i - 1
                  : i,
            },
            { toolCallId: mode === "disjoint" && i >= 3 ? `cb${i}` : `id${i}` },
          );
          returned.push(i);
        };
        return {
          get status() {
            return status;
          },
          usage: undefined,
          async *stream() {},
          async cancel() {
            cancels++;
            status = "cancelled";
          },
          async wait() {
            await delta({ type: "step-started", stepId: 0 });
            if (listed) {
              await mark(0);
              if (mode === "listed-transition") {
                await mark(1);
                await delta({ type: "tool-requests-listed", callCount: 3 });
                // The wait starts with an outstanding callback, then needs
                // an entire pair. A temporary 2/2 is not an end condition.
                await Promise.all([
                  call(0),
                  delay(340).then(() => call(1)),
                  delay(460).then(async () => {
                    await mark(2);
                    released = true;
                    await call(2);
                  }),
                ]);
                status = "finished";
                return { id: "r", status, result: "done" };
              }
              await delta({ type: "tool-requests-listed", callCount: 2 });
              const rest = async () => {
                if (mode === "listed-missing") return;
                if (mode.startsWith("listed-fast-")) {
                  await delay(40);
                  const second = call(1);
                  if (mode === "listed-fast-reverse") {
                    await delay(50);
                    released = true;
                    await mark(1);
                  }
                  return second;
                }
                await delay(380);
                if (mode === "listed-ineligible")
                  return delta({
                    type: "tool-call-started",
                    callId: "foreign",
                    modelCallId: "before",
                    toolCall: {
                      type: "mcp",
                      args: {
                        providerIdentifier: "other",
                        toolName: "observe",
                        args: { i: 1 },
                      },
                    },
                  });
                if (mode === "listed-conflict")
                  return delta({ type: "tool-requests-listed", callCount: 1 });
                if (mode === "listed-reverse") {
                  const second = call(1);
                  await delay(15);
                  released = true;
                  await mark(1);
                  return second;
                }
                if (mode !== "listed-call-only") await mark(1);
                if (mode === "listed-marker-only") return;
                released = true;
                return call(1);
              };
              await Promise.all([call(0), rest()]);
              status = "finished";
              return { id: "r", status, result: "done" };
            }
            for (const i of [0, 1, 2]) await mark(i);
            await Promise.all([0, 1, 2].map(call));
            for (const i of [0, 1, 2]) await mark(i, "tool-call-completed");
            await delta({
              type: "model-call-completed",
              modelCallId: "prev",
              usage: {
                inputTokens: 100,
                outputTokens: 3,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
            });
            await delta({
              type: "step-completed",
              stepId: 0,
              stepDurationMs: 1,
            });
            await delta({ type: "step-started", stepId: 1 });
            await mark(3);
            await mark(4);
            const a = call(3),
              b = call(4);
            await mark(5);
            const finish = async () => {
              if (mode === "missing") return;
              await delay(mode === "late" ? 700 : 380);
              if (mode === "abort") return abort();
              if (mode === "conflict")
                return delta({ type: "tool-requests-listed", callCount: 2 });
              released = true;
              await call(5);
            };
            await Promise.all([a, b, finish()]);
            status = "finished";
            return { id: "r", status, result: "done" };
          },
        };
      },
    });
    await withOfflinePiSession(
      "mcp-wait-",
      {
        parkLoop,
        login: vi.fn(),
        listModels: async () => [],
        complete: (req) =>
          runCompletion(
            {
              ...req,
              captureLimits: readConfig({
                PI_CURSOR_SDK_MCP_WAIT_MS:
                  mode === "delayed" ||
                  mode === "listed-pair" ||
                  mode === "listed-transition"
                    ? undefined
                    : mode === "listed-disabled"
                      ? "250"
                      : "550",
              }),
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
              description: "Synthetic",
              label: "observe",
              parameters: Type.Object({ i: Type.Integer() }),
              async execute(_, { i }) {
                if ((listed || i >= 3) && !released) premature = true;
                executed.push(i);
                return {
                  content: [{ type: "text", text: `seen-${i}` }],
                  details: {},
                };
              },
            },
          ],
        });
        abort = () => {
          void session.abort();
        };
        await session.prompt("Observe");
        if (mode === "late") await delay(250);
        const ok = [
          "delayed",
          "disjoint",
          "listed-pair",
          "listed-reverse",
          "listed-fast-reverse",
          "listed-transition",
        ].includes(mode);
        const last = session.messages.at(-1)!;
        if (last.role !== "assistant") throw Error("Missing Pi response");
        expect(last.stopReason).toBe(
          ok ? "stop" : mode === "abort" ? "aborted" : "error",
        );
        expect(premature).toBe(false);
        expect(sends).toBe(1);
        expect(cancels).toBe(ok ? 0 : 1);
        const expected =
          mode === "listed-transition"
            ? [0, 1, 2]
            : listed
              ? ok
                ? [0, 1]
                : []
              : ok
                ? [0, 1, 2, 3, 4, 5]
                : [0, 1, 2];
        expect(executed).toEqual(expected);
        expect(returned).toEqual(executed);
        const metrics = noteUsage.mock.calls[0]![1].performance;
        expect(metrics.callbackWaits).toBe(1);
        expect(metrics.callbackWaitMs).toEqual([
          metrics.lastCallbackWait.elapsedMs,
        ]);
        if (ok) expect(metrics.lastCallbackWait.end).toBe("ready");
        if (mode === "abort")
          expect(metrics.lastCallbackWait.end).toBe("interrupted");
        if (mode === "listed-ineligible") {
          expect(metrics.lastCallbackWait.end).toBe("ineligible");
          expect(last.errorMessage).toContain("wait-end=ineligible");
        }
        if (mode === "listed-conflict" || mode === "wrong") {
          expect(metrics.lastCallbackWait.end).toBe("conflict");
          expect(last.errorMessage).toContain("wait-end=conflict");
        }
        if (mode === "listed-disabled" || mode === "listed-missing") {
          expect(metrics.lastCallbackWait.end).toBe("deadline");
          expect(last.errorMessage).toContain("wait-end=deadline");
        }
        if (listed && !ok) {
          if (mode === "listed-disabled" || mode.startsWith("listed-fast-"))
            expect(last.errorMessage).not.toContain("mcp-wait=yes");
          else expect(last.errorMessage).toContain("mcp-wait=yes");
          if (mode === "listed-disabled" || mode === "listed-missing")
            expect(last.errorMessage).toContain(
              "missing-callbacks; listed=2, started=1, captured=1; events=step/mcp/list:2/call; models=missing, paired=yes",
            );
          if (mode === "listed-marker-only")
            expect(last.errorMessage).toContain(
              "missing-callbacks; listed=2, started=2, captured=1",
            );
          if (mode === "listed-call-only" || mode.startsWith("listed-fast-"))
            expect(last.errorMessage).toContain(
              "missing-marker; listed=2, started=1, captured=2",
            );
          if (mode === "listed-wrong")
            expect(last.errorMessage).toContain("unverified-tools");
          if (mode === "listed-conflict")
            expect(last.errorMessage).toContain("listing-conflict");
        }
        if (mode === "missing" || mode === "late") {
          expect(last.errorMessage).toContain(
            "missing-callbacks; listed=none, started=3, captured=2; events=done/done/done/usage/end/step/mcp/mcp/call/call/mcp; models=missing, paired=no",
          );
          expect(last.errorMessage).toContain("mcp-wait=yes");
        }
        if (mode === "wrong")
          expect(last.errorMessage).toContain("unverified-tools");
        if (mode === "conflict")
          expect(last.errorMessage).toContain("count-exceeded");
      },
      "extension",
    );
  },
);
