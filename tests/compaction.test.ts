import { normalizeContext } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createCompactionRoute } from "../src/compaction.js";
import { DEFAULT_CONFIG, type BridgeConfig } from "../src/config.js";
import { createParkLoop } from "../src/park-loop.js";
import type {
  CompletionRequest,
  CompletionResult,
} from "../src/run-contract.js";
import { createTextReuse } from "../src/text-reuse.js";
import { tokens, tool, user, withReplies } from "./kit.js";

type OfflinePi = Parameters<Parameters<typeof withReplies>[1]>[0];
type Pi = Awaited<ReturnType<OfflinePi["start"]>>;

const route = (config: Partial<BridgeConfig> = {}) =>
  createCompactionRoute({ ...DEFAULT_CONFIG, ...config });
const summaries = (requests: CompletionRequest[]) =>
  requests.filter(({ summary }) => summary);
const saved = (manager: Pi["manager"], type: string) =>
  manager.getBranch().filter((entry) => entry.type === type);

async function withSummaries(
  reply: (
    request: CompletionRequest,
    session: Pi["session"],
  ) => Partial<CompletionResult>,
  run: (pi: Pi & OfflinePi) => Promise<void>,
  automatic = false,
) {
  const summary = route({ summaryThinking: "low" });
  const parkLoop = createParkLoop(true);
  const textReuse = createTextReuse(1000);
  const prepare = vi.spyOn(parkLoop, "prepare");
  const begin = vi.spyOn(textReuse, "begin");
  let started: Pi;
  await withReplies(
    (request) => ({
      usage: tokens(100, 20),
      ...reply(request, started.session),
    }),
    async (pi) => {
      const { runtime, start, requests } = pi;
      await runtime.refresh({ providers: ["cursor-sdk"], allowNetwork: true });
      started = await start({
        model: runtime.getModel("cursor-sdk", "model")!,
        thinkingLevel: "high",
        compaction: {
          enabled: automatic,
          reserveTokens: 10_000,
          keepRecentTokens: 1,
        },
        extension(pi) {
          pi.on("session_before_compact", summary.begin);
          pi.on("session_compact", summary.clear);
          pi.on("session_compact_failed", summary.clear);
          pi.on("session_before_tree", summary.beginTree);
          pi.on("session_tree", summary.endTree);
        },
      });
      await run({ ...pi, ...started });
      const normal = requests.length - summaries(requests).length;
      expect(prepare).toHaveBeenCalledTimes(normal);
      expect(begin).toHaveBeenCalledTimes(normal);
      for (const { prompt, model, summary, ...request } of requests) {
        const { tools, park, textReuse, maxOutputTokens } = request;
        expect(model.params).toEqual([
          { id: "effort", value: summary ? "low" : "high" },
        ]);
        expect(prompt.includes("6000 characters")).toBe(!!summary);
        expect(prompt.includes("Harness notes")).toBe(!summary);
        if (summary)
          expect({ tools, park, textReuse, maxOutputTokens }).toEqual({
            tools: [],
          });
      }
    },
    {
      compaction: summary,
      parkLoop,
      textReuse,
      useRunLimits: true,
      listModels: async () => [
        {
          id: "model",
          displayName: "Offline",
          variants: ["low", "high"].map((value) => ({
            displayName: value,
            isDefault: value === "high",
            params: [{ id: "effort", value }],
          })),
        },
      ],
    },
  );
}

const checkpoint = "Offline checkpoint" + "x".repeat(8000) + " end";

describe("in real Pi", () => {
  it.each<
    [string, "threshold" | "overflow", () => Partial<CompletionResult>, string?]
  >([
    [
      "a nearly full context",
      "threshold",
      () => ({ text: "Step two remains.", usage: tokens(60_000, 20) }),
    ],
    [
      "an overflow error",
      "overflow",
      () => {
        throw new Error("This request exceeds the context window.");
      },
    ],
    [
      "an answer cut off by its limit",
      "overflow",
      () => ({
        text: "Partial answer",
        stopReason: "length",
        usage: tokens(100, 102),
      }),
      "Partial answer",
    ],
  ])(
    "continues from an automatic checkpoint after %s",
    async (_label, reason, work, cutOff) => {
      await withSummaries(
        ({ summary, prompt }) => {
          if (summary) return { text: checkpoint };
          if (prompt.includes(checkpoint)) return { text: "Step two done." };
          return prompt.includes("step two")
            ? work()
            : { text: "Step one done." };
        },
        async ({ runtime, session, manager, requests }) => {
          const ends: object[] = [];
          session.subscribe((event) => {
            if (event.type === "compaction_end" && event.result)
              ends.push({ reason: event.reason, willRetry: event.willRetry });
          });
          await session.prompt("Finish step one.");
          const stream = runtime.streamSimple.bind(runtime);
          vi.spyOn(runtime, "streamSimple").mockImplementationOnce(
            (model, context, options) =>
              stream(model, context, { ...options, maxTokens: 64 }),
          );
          await session.prompt("Perform step two.");
          await session.waitForIdle();
          const willRetry = reason === "overflow";
          expect(ends).toEqual([{ reason, willRetry }]);
          expect(saved(manager, "compaction")).toHaveLength(1);
          if (!willRetry) await session.prompt("Continue step two.");
          const steps = requests.map(({ summary, prompt, maxOutputTokens }) => {
            if (summary) return summary;
            if (maxOutputTokens === 64) return "limited";
            return prompt.includes(checkpoint) ? "resumed" : "fresh";
          });
          // Pi can summarize both the history and the prefix of a split turn.
          expect(steps.join(" ")).toMatch(
            /^fresh limited( compaction)+ resumed$/,
          );
          expect(session.messages.at(-1)).toMatchObject({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Step two done." }],
          });
          if (!cutOff) return;
          expect(manager.getBranch()).toContainEqual(
            expect.objectContaining({
              message: expect.objectContaining({
                stopReason: "length",
                content: [{ type: "text", text: cutOff }],
              }),
            }),
          );
          for (const { prompt } of requests)
            expect(prompt).not.toContain(cutOff);
          expect(
            JSON.stringify(manager.buildSessionProjection().messages),
          ).not.toContain(cutOff);
        },
        true,
      );
    },
  );

  it.each(["whole", "split", "cut off"])(
    "saves a requested checkpoint only when it is complete: %s",
    async (mode) => {
      const previous = "previous checkpoint " + "古".repeat(40059);
      await withSummaries(
        ({ summary }) => ({
          text: summary ? checkpoint : "ok",
          ...(summary && mode === "cut off" && { stopReason: "length" }),
        }),
        async ({ session, manager, requests }) => {
          await session.prompt("Initial task");
          await session.prompt("Next task");
          if (mode === "split") {
            const { id } = manager
              .getBranch()
              .find((entry) => entry.type === "message")!;
            manager.appendCompaction(previous, id, 123456);
            await session.prompt("task in progress");
          }
          const compacting = session.compact("Preserve my focus");
          if (mode === "cut off")
            await expect(compacting).rejects.toThrow(/incomplete/);
          else await compacting;
          await session.waitForIdle();
          const prompts = summaries(requests).map(({ prompt }) => prompt);
          expect(prompts).not.toEqual([]);
          for (const prompt of prompts)
            expect(prompt).toContain("Preserve my focus");
          if (mode === "split")
            expect(prompts).toEqual([
              expect.stringContaining(previous),
              expect.stringContaining("task in progress"),
            ]);
          const checkpoints = saved(manager, "compaction");
          expect(checkpoints).toHaveLength(
            mode === "cut off" ? 0 : mode === "split" ? 2 : 1,
          );
          if (mode !== "cut off")
            expect(checkpoints.at(-1)).toMatchObject({
              summary: expect.stringContaining(checkpoint),
            });
          await session.prompt("Continue");
        },
      );
    },
  );

  it.each(["success", "replace", "no-summary", "cancel", "failure"])(
    "summarizes the branch that a tree navigation leaves: %s",
    async (mode) => {
      await withSummaries(
        ({ summary, signal }, session) => {
          if (summary && mode === "failure")
            throw new Error("synthetic failure");
          if (summary && mode === "cancel") {
            session.abortBranchSummary();
            signal!.throwIfAborted();
          }
          return { text: summary ? "branch checkpoint" : "ordinary answer" };
        },
        async ({ session, manager, requests }) => {
          await session.prompt("seed");
          const target = manager.getLeafId()!;
          await session.prompt("branch task");
          const navigation = session.navigateTree(target, {
            summarize: mode !== "no-summary",
            customInstructions: "preserve branch focus",
            replaceInstructions: mode === "replace",
          });
          if (mode === "failure") await expect(navigation).rejects.toThrow();
          else expect((await navigation).cancelled).toBe(mode === "cancel");
          expect(summaries(requests).map(({ summary }) => summary)).toEqual(
            mode === "no-summary" ? [] : ["branch"],
          );
          for (const { prompt } of summaries(requests)) {
            expect(prompt).toContain("branch task");
            expect(prompt).toContain("preserve branch focus");
          }
          const kept = mode === "success" || mode === "replace";
          expect(saved(manager, "branch_summary")).toHaveLength(kept ? 1 : 0);
          await session.prompt("next task");
          const next = requests.at(-1)!;
          expect(next.summary).toBeUndefined();
          expect(next.prompt.includes("branch checkpoint")).toBe(kept);
          expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
        },
      );
    },
  );
});

describe("route", () => {
  const { signal } = new AbortController();
  const options = { signal, cacheRetention: "none" as const };
  const other = { ...options, signal: new AbortController().signal };
  const tree = (
    userWantsSummary: boolean,
    ...entriesToSummarize: object[]
  ) => ({
    signal,
    preparation: { userWantsSummary, entriesToSummarize },
  });
  type Route = ReturnType<typeof route>;

  it.each<[string, (to: Route) => void, (to: Route) => void]>([
    ["compaction", (to) => to.begin({ signal }), (to) => to.clear()],
    ["branch", (to) => to.beginTree(tree(true, {})), (to) => to.endTree()],
  ])(
    "claims only uncached requests with the announced %s signal",
    (kind, begin, end) => {
      const to = route();
      expect(to.kind(options)).toBeUndefined();
      begin(to);
      expect(to.kind(options)).toBe(kind);
      expect(to.kind({ signal })).toBeUndefined();
      expect(to.kind(other)).toBeUndefined();
      end(to);
      expect(to.kind(options)).toBeUndefined();
    },
  );

  it("forgets a navigation that Pi did not finish, but not when a compaction ends", () => {
    const to = route();
    for (const next of [tree(false, {}), tree(true)]) {
      to.beginTree(tree(true, {}));
      to.beginTree(next);
      expect(to.kind(options)).toBeUndefined();
    }
    to.beginTree(tree(true, {}));
    to.begin(other);
    to.clear();
    expect(to.kind(other)).toBeUndefined();
    expect(to.kind(options)).toBe("branch");
  });

  it.each(["off", "minimal", "low", "medium", "inherit"] as const)(
    "lowers Thinking to a supported limit only: %s",
    (limit) => {
      const { thinking } = route({ summaryThinking: limit });
      const selection = { id: "mock" };
      const model = {
        defaultSelection: selection,
        byThinking: { [limit]: selection },
      };
      expect(thinking(model, "high")).toBe(
        limit === "inherit" ? "high" : limit,
      );
      expect(thinking(model, "off")).toBe("off");
      expect(thinking(model, undefined)).toBeUndefined();
      expect(thinking({ ...model, byThinking: {} }, "high")).toBe("high");
    },
  );

  it("sends the whole request without a target and rejects tools", () => {
    const { prompt } = route({ summaryTargetChars: 0 });
    const content = "履歴".repeat(24000);
    const messages = [user(content)];
    expect(prompt(normalizeContext({ systemPrompt: "system", messages }))).toBe(
      `system\n\n${content}`,
    );
    expect(() =>
      prompt(normalizeContext({ tools: [tool("echo")], messages })),
    ).toThrow(/without tools/);
  });
});
