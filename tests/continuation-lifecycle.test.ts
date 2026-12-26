import { existsSync } from "node:fs";
import { Agent, type SDKAgent } from "@cursor/sdk";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeAgent, BridgeRun } from "../src/bridge.js";
import extension from "../src/index.js";
import { withOfflinePiSession } from "./offline-session.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Use Pi's actual queue, transcript projection, extension event runner and tool
// execution. Only the SDK Agent is fake. No real credentials or tool I/O.
it.each([
  "plain",
  "defaultCapacity",
  "rollover",
  "rolloverUnconfirmed",
  "rolloverFailedSend",
  "steer",
  "followUp",
  "abort",
  "deny",
  "terminate",
  "removeTools",
  "replaceTools",
  "unconfirmed",
  "failedSend",
  "textShutdown",
  "tree",
  "reload",
  "forkHook",
  "switchHook",
  "stress",
] as const)("runs the registered extension through Pi: %s", async (mode) => {
  vi.stubEnv("PI_CURSOR_SDK_PARK_TOOL", "multi");
  vi.stubEnv("PI_CURSOR_SDK_REUSE_TEXT_AGENT", "1");
  if (mode.startsWith("rollover")) vi.stubEnv("PI_CURSOR_SDK_MAX_CALLS", "1");
  const textOnly = [
    "textShutdown",
    "tree",
    "reload",
    "forkHook",
    "switchHook",
  ].includes(mode);
  const executed: number[] = [];
  const paths: string[] = [];
  const events: string[] = [];
  const sends: string[] = [];
  const loadouts: string[][] = [];
  vi.spyOn(Agent, "create").mockImplementation(async (options) => {
    const tools = options?.local?.customTools;
    paths.push(options!.local!.cwd!);
    const agent: BridgeAgent = {
      async [Symbol.asyncDispose]() {
        events.push("dispose");
      },
      async send(prompt, opts) {
        const first =
          mode === "stress" ? sends.length % 2 === 0 : !sends.length;
        sends.push(prompt);
        events.push("send");
        loadouts.push(
          Object.values(tools ?? {}).map((tool) => tool.description ?? ""),
        );
        if ((mode === "failedSend" || mode === "rolloverFailedSend") && !first)
          throw Error("connection reset by peer");
        let status: BridgeRun["status"] = "running";
        return {
          get status() {
            return status;
          },
          usage: undefined,
          async *stream() {},
          async cancel() {
            events.push("cancel");
            if (mode !== "unconfirmed" && mode !== "rolloverUnconfirmed")
              status = "cancelled";
          },
          async wait() {
            if (mode === "defaultCapacity") {
              let next = first ? 0 : 29;
              for (const width of first ? [2, 4, 6, 4, 8, 5] : [4]) {
                await Promise.all(
                  Array.from({ length: width }, async () => {
                    const index = next++;
                    const callId = `call-${index}`;
                    await opts?.onDelta?.({
                      update: {
                        type: "tool-call-started",
                        callId,
                        modelCallId: `m-${next}`,
                        toolCall: { type: "shell", args: { command: "true" } },
                      },
                    });
                    await tools!.pi_tool_0!.execute(
                      { index },
                      { toolCallId: callId },
                    );
                    events.push("returned");
                  }),
                );
              }
            } else if (first && !textOnly) {
              await opts?.onDelta?.({
                update: {
                  type: "model-call-completed",
                  modelCallId: "m",
                  usage: {
                    inputTokens: 101,
                    outputTokens: 3,
                    cacheReadTokens: 4,
                    cacheWriteTokens: 1,
                  },
                },
              });
              await opts?.onDelta?.({
                update: {
                  type: "tool-call-started",
                  callId: "call",
                  modelCallId: "m",
                  toolCall: { type: "shell", args: { command: "true" } },
                },
              });
              const result = await tools!.pi_tool_0!.execute(
                {},
                { toolCallId: "call" },
              );
              events.push(
                result &&
                  typeof result === "object" &&
                  "isError" in result &&
                  result.isError
                  ? "denied"
                  : "returned",
              );
            }
            status = "finished";
            return { id: "r", status: "finished", result: "done" };
          },
        };
      },
    };
    return agent as SDKAgent;
  });
  await withOfflinePiSession(
    "pi-lifetime-",
    {
      complete: async () => {
        throw Error("unexpected fallback");
      },
      login: vi.fn(),
      listModels: async () => [],
    },
    async ({ runtime, start }) => {
      const { session, manager } = await start({
        model: runtime.getModel("cursor-sdk", "auto")!,
        thinkingLevel: "off",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        extension: (pi) => {
          // Register against the in-memory ModelRuntime created by the test harness.
          extension({
            ...pi,
            registerProvider: ((id: string, config: ProviderConfig) =>
              runtime.registerProvider(
                id,
                config,
              )) as typeof pi.registerProvider,
          });
          if (mode === "deny")
            pi.on("tool_call", () => ({ block: true, reason: "denied" }));
        },
        customTools: textOnly
          ? undefined
          : [
              {
                name: "observe",
                label: "observe",
                description: "first",
                parameters: Type.Object({
                  index: Type.Optional(Type.Integer()),
                }),
                async execute(_, { index }) {
                  if (index !== undefined) executed.push(index);
                  events.push("execute");
                  if (
                    mode === "stress" ||
                    mode === "steer" ||
                    mode === "unconfirmed" ||
                    mode === "failedSend"
                  )
                    await session.steer("adjust course");
                  if (mode === "followUp") await session.followUp("next task");
                  if (mode === "abort") void session.abort();
                  if (mode === "removeTools") session.setActiveToolsByName([]);
                  if (mode === "replaceTools")
                    session.setActiveToolsByName(["other"]);
                  return {
                    content: [
                      {
                        type: "text",
                        text:
                          index === undefined
                            ? "observation"
                            : `seen-${index}.`,
                      },
                    ],
                    details: {},
                    terminate: mode === "terminate",
                  };
                },
              },
              {
                name: "other",
                label: "other",
                description: "second",
                parameters: Type.Object({}),
                async execute() {
                  throw Error("unexpected second tool");
                },
              },
            ],
      });
      if (mode === "stress") {
        for (let i = 0; i < 50; i++) {
          await session.prompt(`Observe ${i}`);
          expect(events.slice(i * 6)).toEqual([
            "send",
            "execute",
            "cancel",
            "dispose",
            "send",
            "dispose",
          ]);
          expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
          expect(paths.slice(-2).some((path) => existsSync(path))).toBe(false);
        }
        expect(new Set(paths).size).toBe(100);
        return;
      }
      await session.prompt("Observe");
      if (textOnly) {
        expect(events).toEqual(["send"]);
        if (mode === "reload") await session.reload();
        if (mode === "forkHook")
          await session.extensionRunner.emit({
            type: "session_before_fork",
            entryId: manager.getLeafId()!,
            position: "at",
          });
        if (mode === "switchHook")
          await session.extensionRunner.emit({
            type: "session_before_switch",
            reason: "new",
          });
        if (mode !== "textShutdown" && mode !== "tree")
          expect(events).toEqual(["send", "dispose"]);
        if (mode === "tree") {
          const first = manager.getLeafId()!;
          await session.prompt("side branch");
          expect(sends[1]).toBe("side branch");
          await session.navigateTree(first);
          expect(events.at(-1)).toBe("dispose");
          await session.prompt("new branch");
          expect(sends[2]).toContain("Observe");
          expect(sends[2]).not.toContain("side branch");
        }
        await session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
        expect(events.at(-1)).toBe("dispose");
        expect(events.filter((e) => e === "dispose")).toHaveLength(
          mode === "tree" ? 2 : 1,
        );
        return;
      }
      if (mode === "defaultCapacity") {
        expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
        expect(executed.sort((a, b) => a - b)).toEqual(
          Array.from({ length: 33 }, (_, n) => n),
        );
        expect(sends).toHaveLength(2);
        for (let i = 0; i < 29; i++)
          expect(sends[1]!.split(`seen-${i}.`)).toHaveLength(2);
        expect(events.filter((e) => e === "returned")).toHaveLength(28);
        expect(
          events.filter((e) => !["execute", "returned"].includes(e)),
        ).toEqual(["send", "cancel", "dispose", "send", "dispose"]);
        expect(paths.some((path) => existsSync(path))).toBe(false);
        return;
      }
      if (mode === "deny")
        expect(events).toEqual(["send", "denied", "dispose"]);
      else if (mode === "plain")
        expect(events).toEqual(["send", "execute", "returned", "dispose"]);
      else if (mode === "followUp")
        expect(events).toEqual([
          "send",
          "execute",
          "returned",
          "dispose",
          "send",
          "dispose",
        ]);
      else if (mode === "failedSend" || mode === "rolloverFailedSend") {
        expect(sends).toHaveLength(2);
        expect(session.messages.at(-1)).toMatchObject({
          stopReason: "error",
          errorMessage: expect.stringContaining(
            `${mode === "failedSend" ? "steer" : "rollover"} / dispatch / transport`,
          ),
          usage: { totalTokens: 104 },
        });
        return;
      } else if (
        mode === "abort" ||
        mode === "terminate" ||
        mode === "rolloverUnconfirmed" ||
        mode === "unconfirmed"
      ) {
        expect(events).toEqual(["send", "execute", "cancel", "dispose"]);
        if (mode === "unconfirmed" || mode === "rolloverUnconfirmed")
          expect(session.messages.at(-1)).toMatchObject({
            stopReason: "error",
          });
        return;
      } else {
        expect(events).toEqual([
          "send",
          "execute",
          "cancel",
          "dispose",
          "send",
          "dispose",
        ]);
        expect(sends[1]).toContain("observation");
        expect(session.messages.at(-1)).toMatchObject({
          usage: { totalTokens: 104 },
        });
        if (mode === "steer") expect(sends[1]).toContain("adjust course");
        if (mode === "removeTools") expect(loadouts[1]).toEqual([]);
        if (mode === "replaceTools")
          expect(loadouts[1]).toEqual(["other: second"]);
      }
      expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
    },
  );
});
