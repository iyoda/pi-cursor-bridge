import { appendFileSync } from "node:fs";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentOptions } from "@cursor/sdk";
import type { BridgeAgent, BridgeRun } from "../../../src/run-contract.js";

// Only fixed event names leave the mock. No SDK, credentials or real tools.
const mark = (event: string) => appendFileSync("events", `${event}\n`);
export class AuthenticationError extends Error {}
export class NetworkError extends Error {}
export class RateLimitError extends Error {}
export class RunLimitReachedError extends Error {}
export class JsonlLocalAgentStore {}
export const Cursor = { models: { list: async () => [] } };
export const configureCursorSdk = () => {};
export const Agent = {
  async create(options: AgentOptions): Promise<BridgeAgent> {
    mark("create");
    return {
      async [Symbol.asyncDispose]() {
        mark("dispose");
      },
      async send(prompt, opts) {
        const last = JSON.parse(prompt.split("\n")[0]!).transcript.at(-1);
        const mode = JSON.stringify(last.content).match(/deny|hold|allow/)?.[0];
        if (last.role !== "user" || !mode) throw new Error("Unexpected replay");
        let status: BridgeRun["status"] = "running";
        return {
          get status() {
            return status;
          },
          usage: undefined,
          async *stream() {},
          async cancel() {
            mark("cancel");
            status = "cancelled";
          },
          async wait() {
            await opts?.onDelta?.({
              update: {
                type: "tool-call-started",
                callId: mode,
                modelCallId: "m",
                toolCall: {
                  type: "mcp",
                  args: {
                    providerIdentifier: "custom-user-tools",
                    toolName: "probe",
                    args: { mode },
                  },
                },
              },
            });
            const result = await options.local!.customTools!.probe!.execute(
              { mode },
              { toolCallId: mode },
            );
            mark(
              result &&
                typeof result === "object" &&
                "isError" in result &&
                result.isError
                ? "denied"
                : "returned",
            );
            status = "finished";
            return { id: "r", status, result: "done" };
          },
        };
      },
    };
  },
};
export default function probe(pi: ExtensionAPI) {
  pi.on("tool_call", (event) => {
    if (event.toolName === "probe" && event.input.mode === "deny")
      return { block: true, reason: "denied" };
  });
  pi.registerTool({
    name: "probe",
    label: "Probe",
    description: "Offline",
    parameters: Type.Object({ mode: Type.String() }),
    async execute(_, args, signal, _update, ctx) {
      mark("execute");
      if (args.mode === "hold") {
        if (!signal) throw new Error("Expected a cancellable tool");
        signal.throwIfAborted();
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          ctx.ui.notify("parked", "info");
        });
        mark("aborted");
      }
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  });
}
