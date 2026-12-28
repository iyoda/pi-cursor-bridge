import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  MessageEndEventResult,
} from "@earendil-works/pi-coding-agent";
import type { TokenUsage } from "@cursor/sdk";
import { expect, it, vi } from "vitest";
import { registerContextUsage } from "../src/context-usage.js";
import { emptyUsage, addUsage, type StageUsage } from "../src/usage.js";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import { withOfflinePiSession } from "./offline-session.js";

const earlier = {
  inputTokens: 110000,
  outputTokens: 3000,
  cacheReadTokens: 82000,
  cacheWriteTokens: 4000,
  reasoningTokens: 1800,
};
const latest = {
  inputTokens: 69000,
  outputTokens: 123,
  cacheReadTokens: 60000,
  cacheWriteTokens: 400,
  reasoningTokens: 45,
};
const contextWindow = 256000;
const reserveTokens = 64644;
const simulatedTrailingTokens = 10637;
const keepRecentTokens = 4000;
const replyBeyondKeptTokens = "x".repeat(4 * (keepRecentTokens + 100));
const combined: TokenUsage = {
  inputTokens: 179000,
  outputTokens: 3123,
  cacheReadTokens: 142000,
  cacheWriteTokens: 4400,
  reasoningTokens: 1845,
  totalTokens: 182123,
};

it.each([
  "threshold",
  "overflow",
  "at-limit",
  "listener-error",
  "real-threshold",
  "real-overflow",
  "off",
  "no-report",
  "partial",
  "duplicate",
  "different-cache",
  "different-output",
  "different-reasoning",
] as const)("uses Pi native compaction and stats with %s", async (mode) => {
  let stage: StageUsage | undefined;
  const reasons: string[] = [];
  const noteUsage = vi.fn();
  const extra =
    mode === "real-overflow"
      ? 200000
      : mode === "real-threshold"
        ? 130000
        : mode === "overflow"
          ? 90000
          : 0;
  const shiftEarlier = mode === "overflow" ? extra : 0;
  const first = { ...earlier, inputTokens: earlier.inputTokens + shiftEarlier };
  const last = {
    ...latest,
    inputTokens: latest.inputTokens + extra - shiftEarlier,
  };
  const usage = {
    ...combined,
    inputTokens: combined.inputTokens + extra,
    totalTokens: combined.totalTokens + extra,
  };
  let sends = 0;
  const createAgent: CompletionDependencies["createAgent"] = async () => ({
    async [Symbol.asyncDispose]() {},
    async send(_, opts) {
      sends++;
      return {
        status: "finished",
        usage: undefined,
        async cancel() {},
        async *stream() {},
        async wait() {
          const delta = (modelCallId: string, usage: typeof earlier) =>
            opts?.onDelta?.({
              update: { type: "model-call-completed", modelCallId, usage },
            });
          if (mode !== "partial") await delta("first", first);
          if (mode === "duplicate") await delta("last", last);
          await delta("last", {
            ...last,
            ...(mode === "different-cache"
              ? { cacheReadTokens: last.cacheReadTokens - 1 }
              : {}),
            ...(mode === "different-output" ? { outputTokens: 122 } : {}),
            ...(mode === "different-reasoning" ? { reasoningTokens: 44 } : {}),
          });
          return {
            id: "r",
            status: "finished",
            result: replyBeyondKeptTokens,
            usage: mode === "no-report" ? undefined : usage,
          };
        },
      };
    },
  });
  await withOfflinePiSession(
    "pi-split-",
    {
      stageUsage: (...args) => stage?.(...args),
      login: vi.fn(),
      complete: (req) => runCompletion(req, { createAgent, noteUsage }),
      listModels: async () => [
        {
          id: "grok-4.7",
          displayName: "Synthetic Grok",
          variants: [
            {
              displayName: "Default",
              isDefault: true,
              params: [{ id: "context", value: "256k" }],
            },
          ],
        },
      ],
    },
    async ({ runtime, start }) => {
      await runtime.refresh({ providers: ["cursor-sdk"], allowNetwork: true });
      const model = runtime.getModel("cursor-sdk", "grok-4.7-256k")!;
      expect(model.contextWindow).toBe(contextWindow);
      const { session, manager } = await start({
        model,
        thinkingLevel: "off",
        compaction: {
          enabled: true,
          reserveTokens:
            mode === "at-limit"
              ? contextWindow - 69123
              : mode.startsWith("real-")
                ? reserveTokens
                : reserveTokens + simulatedTrailingTokens,
          keepRecentTokens,
        },
        extension: (pi) => {
          if (mode !== "off") stage = registerContextUsage(pi);
          pi.on("session_before_compact", (event) => {
            reasons.push(event.reason);
            return { cancel: true };
          });
        },
      });
      if (mode === "listener-error")
        session.subscribe((event) => {
          if (event.type !== "entry_appended" || event.entry.type !== "usage")
            return;
          manager.appendCustomEntry("listener", {});
          throw Error("listener failed after another append");
        });
      await session.prompt("Check");
      expect(sends).toBe(1);
      const split = [
        "threshold",
        "overflow",
        "at-limit",
        "listener-error",
        "real-threshold",
        "real-overflow",
      ].includes(mode);
      const saved = manager.getEntries().filter((e) => e.type === "usage");
      expect(saved).toHaveLength(split ? 1 : 0);
      expect(reasons).toEqual(
        mode === "real-overflow"
          ? ["overflow"]
          : mode === "real-threshold" || (!split && mode !== "no-report")
            ? ["threshold"]
            : [],
      );
      const context =
        mode === "no-report"
          ? 0
          : split
            ? last.inputTokens + 123
            : usage.totalTokens;
      expect(session.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        usage: { totalTokens: context },
      });
      if (mode === "no-report") return;
      expect(session.getContextUsage()?.tokens).toBe(context);
      expect(session.getSessionStats().tokens).toEqual({
        input: 32600 + extra,
        output: 3123,
        cacheRead: 142000,
        cacheWrite: 4400,
        total: usage.totalTokens,
      });
      expect(noteUsage.mock.calls[0]![0]).toMatchObject({
        source: "sdk-run",
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      });
      if (split) {
        expect(saved[0]).toMatchObject({
          kind: "cursor-sdk-prior",
          model: model.id,
          provider: model.provider,
          usage: {
            input: 24000 + shiftEarlier,
            output: 3000,
            cacheRead: 82000,
            cacheWrite: 4000,
            reasoning: 1800,
            totalTokens: 113000 + shiftEarlier,
          },
        });
        expect(manager.buildSessionProjection().messages.at(-1)).toMatchObject({
          role: "assistant",
          usage: {
            input: last.inputTokens - 60400,
            output: 123,
            cacheRead: 60000,
            cacheWrite: 400,
            reasoning: 45,
            totalTokens: context,
          },
        });
      }
    },
    "extension",
  );
});

it.each([
  "normal",
  "no-api",
  "no-session",
  "foreign",
  "cloned",
  "changed",
  "cost",
  "length",
  "aborted",
  "error",
  "throw-before",
  "throw-after",
  "append-then-throw",
] as const)("requires a single matching Pi receipt: %s", (mode) => {
  const usage = emptyUsage();
  addUsage(usage, combined);
  const message: AssistantMessage = {
    role: "assistant",
    api: "cursor-sdk-api",
    provider: "cursor-sdk",
    model: "auto",
    timestamp: 1,
    stopReason:
      mode === "length" || mode === "aborted" || mode === "error"
        ? mode
        : "stop",
    usage,
    content: [],
  };
  let end!: (
    event: MessageEndEvent,
    ctx: ExtensionContext,
  ) => MessageEndEventResult | undefined;
  const entries: unknown[] = [];
  const appendUsage = vi.fn((e: { usage: Usage }) => {
    if (mode === "throw-before") throw Error("not written");
    entries.push({ type: "usage", usage: e.usage });
    if (mode === "append-then-throw") {
      entries.push({ type: "custom" });
      throw Error("listener failed after append");
    }
    if (mode === "throw-after") throw Error("listener failed");
  });
  const stage = registerContextUsage({
    appendUsage: mode === "no-api" ? undefined : appendUsage,
    on: (name: string, fn: typeof end) => {
      expect(name).toBe("message_end");
      end = fn;
    },
  } as unknown as ExtensionAPI);
  if (mode === "no-api") {
    expect(stage).toBeUndefined();
    return;
  }
  if (mode === "cost") usage.cost.total = 1;
  stage!(message, mode === "no-session" ? undefined : "owner", latest);
  expect(appendUsage).not.toHaveBeenCalled();
  expect(message.usage.totalTokens).toBe(182123);
  if (mode === "changed") usage.output++;
  const ctx = {
    sessionManager: {
      getSessionId: () => (mode === "foreign" ? "other" : "owner"),
      getLeafEntry: () => entries.at(-1),
      getEntries: () => entries,
    },
  } as unknown as ExtensionContext;
  const event: MessageEndEvent = {
    type: "message_end",
    message: mode === "cloned" ? structuredClone(message) : message,
  };
  const result = end(event, ctx);
  const written =
    mode === "normal" || mode === "throw-after" || mode === "append-then-throw";
  if (written)
    expect(result?.message).toMatchObject({ usage: { totalTokens: 69123 } });
  else expect(result).toBeUndefined();
  expect(end(event, ctx)).toBeUndefined();
  expect(appendUsage).toHaveBeenCalledTimes(
    written || mode === "throw-before" ? 1 : 0,
  );
});
