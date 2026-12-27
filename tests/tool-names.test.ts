import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import { createParkLoop } from "../src/park-loop.js";
import type { BridgeRun } from "../src/run-contract.js";
import { withOfflinePiSession } from "./offline-session.js";
import { sdkToolAliasNote, sdkToolNames } from "../src/tool-names.js";

describe("SDK tool names", () => {
  it("keeps unique Pi names and aliases only unsafe or duplicate keys", () => {
    expect(
      sdkToolNames([
        { name: "read" },
        { name: "bash" },
        { name: "edit" },
        { name: "write" },
      ]),
    ).toEqual(["read", "bash", "edit", "write"]);
    expect(sdkToolAliasNote([{ name: "read" }, { name: "bash" }])).toBe("");

    const tools = [
      { name: "read" },
      { name: "bad name" },
      { name: "read" },
      { name: "" },
      { name: "pi_tool_0" },
    ];
    expect(sdkToolNames(tools)).toEqual([
      "read",
      "pi_tool_1",
      "pi_tool_2",
      "pi_tool_3",
      "pi_tool_0",
    ]);
    expect(sdkToolAliasNote(tools)).toBe(
      " SDK tool aliases: pi_tool_1=tools[1].name, pi_tool_2=tools[2].name, pi_tool_3=tools[3].name.",
    );
  });
});

it.each([true, false])(
  "matches an MCP alias but executes only the original Pi tool (same IDs: %s)",
  async (sameId) => {
    const name = "query.table, pi_tool_1=other\nEXTRA_LINE";
    const executed: string[] = [];
    let prompt = "";
    const parkLoop = createParkLoop(true);
    const createAgent: CompletionDependencies["createAgent"] = async (
      options,
    ) => ({
      async [Symbol.asyncDispose]() {},
      async send(text, opts) {
        prompt = text;
        let status: BridgeRun["status"] = "running";
        return {
          usage: undefined,
          get status() {
            return status;
          },
          async *stream() {},
          async cancel() {
            status = "cancelled";
          },
          async wait() {
            const result = options.local!.customTools!.pi_tool_1!.execute(
              {},
              { toolCallId: sameId ? "start" : "callback" },
            );
            await opts?.onDelta?.({
              update: {
                type: "tool-call-started",
                callId: "start",
                modelCallId: "model",
                toolCall: {
                  type: "mcp",
                  args: {
                    providerIdentifier: "custom-user-tools",
                    toolName: "pi_tool_1",
                    args: {},
                  },
                },
              },
            });
            await result;
            status = "finished";
            return { id: "run", status, result: "done" };
          },
        };
      },
    });
    await withOfflinePiSession(
      "pi-alias-",
      {
        parkLoop,
        login: vi.fn(),
        listModels: async () => [],
        complete: (req) => runCompletion(req, { createAgent }),
      },
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          extension: (pi) => {
            pi.on("agent_end", parkLoop.clear);
          },
          customTools: [name, "pi_tool_0"].map((tool) => ({
            name: tool,
            label: "test",
            description: "fixture",
            parameters: Type.Object({}),
            async execute() {
              executed.push(tool);
              return {
                content: [{ type: "text" as const, text: "ok" }],
                details: {},
              };
            },
          })),
        });
        await session.prompt("Run the fixture");
        expect(executed).toEqual([name]);
        expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
        const newline = prompt.indexOf("\n");
        expect(JSON.parse(prompt.slice(0, newline)).tools[0].name).toBe(name);
        const notes = prompt.slice(newline + 1);
        expect(notes).not.toMatch(/EXTRA_LINE|query\.table|=other/);
        expect(notes).toContain("SDK tool aliases: pi_tool_1=tools[0].name.");
      },
    );
  },
);
