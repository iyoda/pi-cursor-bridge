import { expect, it } from "vitest";
import { Type } from "typebox";
import { sdkToolAliasNote, sdkToolNames } from "../src/tool-names.js";
import { observeWithPi, tool } from "./kit.js";

it("keeps unique Pi names and aliases only unsafe or duplicate keys", () => {
  const safe = ["read", "bash", "edit", "write"];
  expect(sdkToolNames(safe.map(tool))).toEqual(safe);
  expect(sdkToolAliasNote(safe.map(tool))).toBe("");

  const tools = ["read", "bad name", "read", "", "pi_tool_0"].map(tool);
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

it.each([true, false])(
  "matches an MCP alias but executes only the original Pi tool (same IDs: %s)",
  async (sameId) => {
    const name = "query.table, pi_tool_1=other\nEXTRA_LINE";
    const executed: string[] = [];
    await observeWithPi(
      {
        async wait(turn) {
          const callId = sameId ? "start" : "callback";
          const result = turn.call("pi_tool_1", {}, callId);
          await turn.delta({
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
          });
          await result;
        },
      },
      {
        session: {
          customTools: [name, "pi_tool_0"].map((name) => ({
            name,
            label: "test",
            description: "fixture",
            parameters: Type.Object({}),
            async execute() {
              executed.push(name);
              return { content: [{ type: "text", text: "ok" }], details: {} };
            },
          })),
        },
      },
      ({ sdk, last }) => {
        expect(executed).toEqual([name]);
        expect(last.stopReason).toBe("stop");
        const { prompt } = sdk.turns.at(-1)!;
        const newline = prompt.indexOf("\n");
        expect(JSON.parse(prompt.slice(0, newline)).tools[0].name).toBe(name);
        const notes = prompt.slice(newline + 1);
        expect(notes).not.toMatch(/EXTRA_LINE|query\.table|=other/);
        expect(notes).toContain("SDK tool aliases: pi_tool_1=tools[0].name.");
      },
    );
  },
);
