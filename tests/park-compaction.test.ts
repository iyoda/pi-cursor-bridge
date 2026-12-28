import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { InteractionUpdateSchema } from "@cursor/sdk";
import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { registerContextUsage } from "../src/context-usage.js";
import type { StageUsage } from "../src/usage.js";
import { createCompactionRoute } from "../src/compaction.js";
import { readConfig } from "../src/config.js";
import { createParkLoop } from "../src/park-loop.js";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import type { BridgeRun } from "../src/run-contract.js";
import { withOfflinePiSession } from "./offline-session.js";

it.each([
  { width: 1, steer: false },
  { width: 4, steer: false },
  { width: 4, steer: true },
  { width: 4, steer: false, deficit: "callback" },
  { width: 4, steer: false, deficit: "marker" },
  { width: 4, steer: false, deficit: "terminal" },
  { width: 4, steer: false, deficit: "conflict" },
  { width: 32, steer: false },
  { width: 64, steer: true },
])(
  "handles real Pi compaction after $width tool calls (steer=$steer, deficit=$deficit)",
  async ({ width, steer, deficit }) => {
    let stage: StageUsage | undefined;
    const parkLoop = createParkLoop(width > 1);
    const compaction = createCompactionRoute(readConfig({}));
    const events: string[] = [];
    const noteSend = vi.fn(),
      noteUsage = vi.fn(),
      noteTrace = vi.fn();
    const output = "current observation " + "x".repeat(24000);
    const createAgent: CompletionDependencies["createAgent"] = async (
      options,
    ) => ({
      async [Symbol.asyncDispose]() {},
      async send(prompt, opts) {
        const isSummary = !options.local?.customTools?.observe;
        const resume = prompt.includes("current observation");
        if (isSummary)
          expect(prompt).not.toContain("Harness notes for the JSON transcript");
        if (resume && !isSummary) {
          expect(prompt).toContain("checkpoint");
          if (steer) expect(prompt).toContain("adjust after results");
          for (let i = 0; i < width; i++)
            expect(prompt).toContain(`${output}-${i}`);
        }
        events.push(isSummary ? "summary" : resume ? "resume" : "start");
        let status: BridgeRun["status"] = "running";
        return {
          get status() {
            return status;
          },
          usage: undefined,
          async *stream() {},
          async cancel() {
            events.push("cancel");
            status = "cancelled";
          },
          async wait() {
            if (!isSummary && resume && deficit) {
              // Synthetic replacement: distinguish an unanswered declaration at
              // terminal from a deficit after the first callback and grace wait.
              const delta = (update: unknown) =>
                opts?.onDelta?.({
                  update: InteractionUpdateSchema.parse(update),
                });
              await delta({ type: "step-started", stepId: 0 });
              await delta({ type: "thinking-delta", text: "thinking" });
              await delta({ type: "text-delta", text: "progress" });
              await delta({ type: "tool-requests-listed", callCount: 2 });
              await delta({
                type: "model-call-completed",
                modelCallId: "PRIVATE-503",
                usage: {
                  inputTokens: 41965,
                  outputTokens: 3,
                  cacheReadTokens: 10,
                  cacheWriteTokens: 1,
                },
              });
              await delta({
                type: "step-completed",
                stepId: 0,
                stepDurationMs: 1,
              });
              if (deficit !== "terminal") {
                await delta({ type: "step-started", stepId: 1 });
                if (deficit === "conflict")
                  await delta({ type: "tool-requests-listed", callCount: 1 });
                for (const index of deficit === "marker" ? [0] : [0, 1])
                  await delta({
                    type: "tool-call-started",
                    callId: `PRIVATE-${index}`,
                    modelCallId: "PRIVATE-marker",
                    toolCall: {
                      type: "mcp",
                      args: {
                        providerIdentifier: "custom-user-tools",
                        toolName: "observe",
                        args: { index },
                      },
                    },
                  });
                await Promise.all(
                  (deficit === "callback" ? [0] : [0, 1]).map(async (index) => {
                    await options.local!.customTools!.observe!.execute(
                      { index },
                      { toolCallId: `PRIVATE-${index}` },
                    );
                    events.push("unexpected delivery");
                  }),
                );
              }
            }
            if (!isSummary && !resume) {
              await opts?.onDelta?.({
                update: {
                  type: "model-call-completed",
                  modelCallId: "prior",
                  usage: {
                    inputTokens: 30,
                    outputTokens: 3,
                    cacheReadTokens: 4,
                    cacheWriteTokens: 1,
                  },
                },
              });
              await Promise.all(
                Array.from({ length: width }, async (_, index) => {
                  const id = `call-${index}`;
                  await opts?.onDelta?.({
                    update: {
                      type: "tool-call-started",
                      callId: id,
                      modelCallId: "m",
                      toolCall: { type: "shell", args: { command: "true" } },
                    },
                  });
                  await options.local!.customTools!.observe!.execute(
                    { index },
                    { toolCallId: id },
                  );
                }),
              );
              events.push("old callback");
            }
            status = "finished";
            return {
              id: "r",
              status: "finished",
              result: isSummary ? "checkpoint" : "done",
            };
          },
        };
      },
    });
    await withOfflinePiSession(
      "park-compact-",
      {
        parkLoop,
        compaction,
        stageUsage: (...args) => stage?.(...args),
        savings: { trimToolResults: true, compactToolDefinitions: true },
        login: vi.fn(),
        listModels: async () => [],
        complete: (req) =>
          runCompletion(
            {
              ...req,
              captureLimits: readConfig({ PI_CURSOR_SDK_MCP_WAIT_MS: "350" }),
            },
            { createAgent, noteSend, noteUsage, noteTrace },
          ),
      },
      async ({ runtime, start }) => {
        const { session, manager } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
          compaction: {
            enabled: true,
            reserveTokens: 60000,
            keepRecentTokens: 100,
          },
          extension: (pi) => {
            stage = registerContextUsage(pi);
            pi.on("session_before_compact", parkLoop.beforeCompact);
            pi.on("session_before_compact", compaction.begin);
            pi.on("session_compact", compaction.clear);
            pi.on("session_compact", parkLoop.afterCompact);
            pi.on("agent_end", parkLoop.clear);
          },
          customTools: [
            {
              name: "observe",
              label: "observe",
              description: "observe",
              parameters: Type.Object({ index: Type.Integer() }),
              async execute(_, args) {
                if (!args || typeof args !== "object" || !("index" in args))
                  throw new Error("Invalid fixture arguments");
                events.push("execute");
                if (steer && args.index === 0)
                  await session.steer("adjust after results");
                return {
                  content: [{ type: "text", text: `${output}-${args.index}` }],
                  details: {},
                };
              },
            },
          ],
        });
        await session.prompt("Observe once");
        expect(events.slice(0, width + 2)).toEqual([
          "start",
          ...Array(width).fill("execute"),
          "cancel",
        ]);
        expect(
          noteSend.mock.calls.filter(
            ([, attempt]) => attempt.recovery === "compaction",
          ),
        ).toHaveLength(1);
        expect(events).toContain("summary");
        expect(events).not.toContain("old callback");
        expect(events.filter((e) => e === "execute")).toHaveLength(width);
        expect(events.filter((e) => e === "resume")).toHaveLength(1);
        expect(session.getSessionStats().tokens.total).toBe(
          deficit ? 42001 : 33,
        );
        if (deficit) {
          const last = session.messages.at(-1)!;
          if (last.role !== "assistant")
            throw Error("Expected failed Pi reply");
          const detail =
            deficit === "terminal"
              ? "missing-callbacks; listed=2, started=0, captured=0"
              : deficit === "callback"
                ? "missing-callbacks; listed=2, started=2, captured=1"
                : deficit === "marker"
                  ? "missing-marker; listed=2, started=1, captured=2"
                  : "listing-conflict; listed=2, started=2, captured=2; changed=1";
          const category =
            deficit === "conflict" ? "ambiguous-handoff" : "incomplete-batch";
          const wait = deficit === "callback" || deficit === "marker";
          expect(events).not.toContain("unexpected delivery");
          expect(last).toMatchObject({
            stopReason: "error",
            usage: { totalTokens: 42001 },
          });
          expect(isRetryableAssistantError(last)).toBe(false);
          expect(last.errorMessage).toContain(
            `compaction / tool-handoff / ${category}`,
          );
          expect(last.errorMessage).toContain(detail);
          expect(last.errorMessage).toContain("events=step/list:2/usage/end");
          expect(last.errorMessage).toContain(
            `at=${deficit === "terminal" ? "terminal" : "capture"}, waited=${wait ? "yes" : "no"}`,
          );
          // Pi may run another summary after the failed reply; the last
          // metrics record does not necessarily describe this replacement.
          const attempts = noteUsage.mock.calls.filter(
            ([, entry]) => entry.recovery === "compaction",
          );
          expect(attempts).toHaveLength(1);
          const attempt = attempts[0]![1];
          expect(attempt.performance.callbackWaits).toBe(Number(wait));
          expect(attempt.failure.batch).toContain(detail);
          const terminal = noteTrace.mock.calls.find(
            ([e]) =>
              e.phase === "terminal" && e.attemptId === attempt.attemptId,
          );
          expect(terminal?.[0].failure).toEqual(attempt.failure);
          expect(
            JSON.stringify([last.errorMessage, attempt.failure]),
          ).not.toMatch(/PRIVATE|503|pi_tool_|\bobserve\b|ECONNRESET/);
          return;
        }
        expect(session.messages.at(-1)).toMatchObject({
          stopReason: "stop",
          usage: { totalTokens: 0 },
        });
        expect(
          manager.getEntries().filter((e) => e.type === "usage"),
        ).toMatchObject([
          {
            kind: "cursor-sdk-prior",
            usage: { input: 25, output: 3, totalTokens: 33 },
          },
        ]);
      },
      "extension",
    );
  },
);
