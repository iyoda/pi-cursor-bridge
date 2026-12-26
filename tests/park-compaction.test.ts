import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { createParkLoop } from "../src/park-loop.js";
import {
  runCompletion,
  type BridgeRun,
  type CompletionDependencies,
} from "../src/bridge.js";
import { withOfflinePiSession } from "./offline-session.js";

it.each([
  { width: 1, steer: false },
  { width: 4, steer: false },
  { width: 4, steer: true },
  { width: 32, steer: false },
  { width: 64, steer: true },
])(
  "continues a real Pi turn across automatic compaction after $width tool calls (steer=$steer)",
  async ({ width, steer }) => {
    const parkLoop = createParkLoop(width > 1);
    const events: string[] = [];
    const noteSend = vi.fn();
    const output = "current observation " + "x".repeat(24000);
    const createAgent: CompletionDependencies["createAgent"] = async (
      options,
    ) => ({
      async [Symbol.asyncDispose]() {},
      async send(prompt, opts) {
        const isSummary = !options.local?.customTools?.pi_tool_0;
        const resume = prompt.includes("current observation");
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
                  await options.local!.customTools!.pi_tool_0!.execute(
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
        savings: { trimToolResults: true, compactToolDefinitions: true },
        login: vi.fn(),
        listModels: async () => [],
        complete: (req) => runCompletion(req, { createAgent, noteSend }),
      },
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
          compaction: {
            enabled: true,
            reserveTokens: 60000,
            keepRecentTokens: 100,
          },
          extension: (pi) => {
            pi.on("session_before_compact", parkLoop.beforeCompact);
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
        expect(session.messages.at(-1)).toMatchObject({
          stopReason: "stop",
          usage: { input: 25, output: 3, totalTokens: 33 },
        });
      },
      "extension",
    );
  },
);
