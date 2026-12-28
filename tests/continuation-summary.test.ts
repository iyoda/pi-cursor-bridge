import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { setImmediate as tick } from "node:timers/promises";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import { createParkLoop } from "../src/park-loop.js";
import { readConfig } from "../src/config.js";
import type { BridgeRun } from "../src/run-contract.js";
import { withOfflinePiSession } from "./offline-session.js";

const resourceFailures = new Map([
  ["high-load", "High Load We're experiencing high demand right now."],
  ["provider-connection", "Unable to reach the model provider"],
  ["quota", "You've hit your usage limit."],
  ["resource-exhausted", "Error"],
]);

// Reproduce the 34 + 13 boundary with synthetic Pi tools, including a replacement
// Run. Other cases exercise the ordinary same-Run continuation after one batch.
it.each([
  ...resourceFailures.keys(),
  "completed",
  "running",
  "observer",
  "fallback",
  "failed",
  "marker",
  "callback",
  "listing",
  "partial",
  "marker-first",
  "transport",
  "access",
  "stalled",
  "late-error",
  "empty",
  "full-success",
  "full-failure",
] as const)("post-resume %s", async (mode) => {
  const resource = resourceFailures.get(mode);
  const full = mode.startsWith("full-");
  const success = mode === "completed" || mode === "full-success";
  const usage = vi.fn();
  let interrupt!: () => void;
  const interrupted = new Promise<void>((done) => {
    interrupt = done;
  });
  const trace = vi.fn();
  const parkLoop = createParkLoop(true);
  const captureLimits = readConfig({});
  const exec: number[] = [];
  let sends = 0,
    cancels = 0,
    disposes = 0,
    delivered = 0;
  const createAgent: CompletionDependencies["createAgent"] = async (
    options,
  ) => ({
    async [Symbol.asyncDispose]() {
      disposes++;
    },
    async send(_, opts) {
      const initial = ++sends === 1 && full;
      let status: BridgeRun["status"] = "running";
      const marker = (n: number) =>
        opts?.onDelta?.({
          update: {
            type: "tool-call-started",
            modelCallId: "mock",
            callId: `id-${n}`,
            toolCall: {
              type: "mcp",
              args: {
                providerIdentifier: "custom-user-tools",
                toolName: "observe",
                args: { n },
              },
            },
          },
        });
      const call = async (n: number) => {
        await options.local!.customTools!.observe!.execute(
          { n },
          { toolCallId: `id-${n}` },
        );
        delivered++;
      };
      return {
        get status() {
          return status;
        },
        usage: undefined,
        async *stream() {
          if (initial || resource || mode === "transport" || mode === "access")
            return;
          await interrupted;
          const event = {
            type: "summary" as const,
            agent_id: "PRIVATE",
            run_id: "PRIVATE",
          };
          if (mode === "observer") throw new Error("PRIVATE 503 ECONNRESET");
          if (mode !== "completed")
            yield { ...event, status: "running" as const };
          if (mode === "running") return;
          yield {
            ...event,
            status:
              mode === "failed" ? ("error" as const) : ("completed" as const),
            fallback: mode === "fallback",
          };
          if (mode === "late-error") {
            await tick();
            throw new Error("PRIVATE 503");
          }
          if (mode === "stalled") await new Promise<never>(() => {});
        },
        async cancel() {
          status = "cancelled";
          cancels++;
        },
        async wait() {
          let i = initial || !full ? 0 : 34;
          for (const width of initial
            ? [2, 3, 2, 2, 3, 3, 3, 4, 3, 3, 3, 3]
            : full
              ? [3, 3, 4, 3]
              : [resource ? 2 : 3]) {
            await opts?.onDelta?.({
              update: {
                type: "model-call-completed",
                modelCallId: `m${i}`,
                usage: {
                  inputTokens: 1000,
                  outputTokens: 100,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                },
              },
            });
            const nums = Array.from({ length: width }, () => i++);
            for (const n of nums) await marker(n);
            await Promise.all(nums.map(call));
          }
          if (resource) {
            status = "error";
            return {
              id: "r",
              status,
              error: {
                code: "RESOURCE_EXHAUSTED",
                message: `${resource} PRIVATE 503 ECONNRESET`,
              },
            };
          }
          await opts?.onDelta?.({
            update: { type: "thinking-delta", text: "synthetic" },
          });
          await opts?.onDelta?.({
            update: { type: "text-delta", text: "synthetic" },
          });
          if (mode === "marker-first") await marker(48);
          interrupt();
          if (mode === "transport") throw new Error("PRIVATE ECONNRESET");
          if (mode === "access")
            return {
              id: "r",
              status: "error",
              error: { code: "permission_denied", message: "PRIVATE 503" },
            };
          await tick();
          if (mode === "marker") await marker(48);
          if (mode === "callback" || mode === "full-failure") await call(48);
          if (mode === "listing")
            await opts?.onDelta?.({
              update: { type: "tool-requests-listed", callCount: 1 },
            });
          if (mode === "partial")
            await opts?.onDelta?.({
              update: {
                type: "partial-tool-call",
                modelCallId: "PRIVATE",
                callId: "PRIVATE",
                toolCall: { type: "shell", args: { command: "dummy" } },
              },
            });
          if (status === "cancelled") return new Promise<never>(() => {});
          status = "finished";
          const n = full ? 4 : mode === "stalled" ? 2 : 1;
          return {
            id: "r",
            status: "finished",
            result: mode === "empty" ? "" : "synthetic done",
            usage: {
              inputTokens: n * 1000,
              outputTokens: n * 100,
              totalTokens: n * 1100,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          };
        },
      };
    },
  });
  await withOfflinePiSession(
    "pi-continuation-",
    {
      parkLoop,
      login: vi.fn(),
      listModels: async () => [],
      complete: (req) =>
        runCompletion(
          { ...req, captureLimits },
          { createAgent, noteTrace: trace, noteUsage: usage },
        ),
    },
    async ({ runtime, start: open }) => {
      const { session } = await open({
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
            description: "synthetic",
            parameters: Type.Object({ n: Type.Integer() }),
            async execute(_, args) {
              exec.push((args as { n: number }).n);
              return { content: [{ type: "text", text: "ok" }], details: {} };
            },
          },
        ],
      });
      await session.prompt("Synthetic verification");
      const last = session.messages.at(-1)!;
      if (last.role !== "assistant") throw Error("missing assistant");
      expect(sends).toBe(full ? 2 : 1);
      expect(disposes).toBe(sends);
      const count = full ? 47 : resource ? 2 : 3;
      expect(exec).toEqual(Array.from({ length: count }, (_, i) => i));
      expect(delivered).toBe(full ? 44 : count); // last batch on the retired Run is never delivered
      expect(session.getSessionStats().tokens.total).toBe(
        (full ? 16 : mode === "stalled" ? 2 : 1) * 1100,
      );
      expect(last.stopReason).toBe(success ? "stop" : "error");
      if (success) {
        expect(cancels).toBe(full ? 1 : 0);
        expect(last.content).toContainEqual({
          type: "text",
          text: "synthetic done",
        });
        return;
      }
      if (resource)
        expect(last.errorMessage).toContain(
          `continuation / awaiting-output / ${mode}`,
        );
      const category = resource
        ? mode
        : ["observer", "stalled", "late-error"].includes(mode)
          ? "observer"
          : mode === "transport" || mode === "access"
            ? mode
            : "summary";
      if (mode === "stalled")
        expect(usage.mock.calls.at(-1)![0].source).toBe("sdk-run");
      expect(last.errorMessage).toContain(category + ")");
      expect(last.errorMessage).not.toMatch(/PRIVATE|503|ECONNRESET/);
      expect(isRetryableAssistantError(last)).toBe(false);
      expect(usage.mock.calls.at(-1)![1].failure.category).toBe(category);
      expect(trace.mock.calls.at(-1)![0].failure.category).toBe(category);
    },
    "extension",
  );
});
