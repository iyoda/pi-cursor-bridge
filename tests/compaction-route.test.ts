import { expect, it, vi } from "vitest";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createCompactionRoute } from "../src/compaction.js";
import { readConfig } from "../src/config.js";
import { createParkLoop } from "../src/park-loop.js";
import { createTextReuse } from "../src/text-reuse.js";
import type { CompletionRequest } from "../src/run-contract.js";
import { withOfflinePiSession } from "./offline-session.js";

it.each(["manual", "threshold", "length", "split"] as const)(
  "isolates real Pi compaction: %s",
  async (mode) => {
    const compaction = createCompactionRoute(
      readConfig({ PI_CURSOR_SDK_SUMMARY_THINKING: "low" }),
    );
    const requests: CompletionRequest[] = [];
    const parkLoop = createParkLoop(true);
    const textReuse = createTextReuse(1000);
    const prepare = vi.spyOn(parkLoop, "prepare");
    const begin = vi.spyOn(textReuse, "begin");
    const summary = "complete checkpoint" + "x".repeat(8000) + " end";
    await withOfflinePiSession(
      "pi-summary-",
      {
        parkLoop,
        textReuse,
        compaction,
        login: vi.fn(),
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
        async complete(req) {
          requests.push(req);
          const inputTokens =
            mode === "threshold" && requests.length === 2 ? 60000 : 100;
          return {
            calls: [],
            text: req.summary ? summary : "ok",
            ...(req.summary && mode === "length"
              ? { stopReason: "length" as const }
              : {}),
            usage: {
              inputTokens,
              outputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalTokens: inputTokens + 20,
            },
          };
        },
      },
      async ({ runtime, start }) => {
        await runtime.refresh({
          providers: ["cursor-sdk"],
          allowNetwork: true,
        });
        const model = runtime.getModel("cursor-sdk", "model")!;
        const { session, manager } = await start({
          model,
          thinkingLevel: "high",
          compaction: {
            enabled: mode === "threshold",
            reserveTokens: 10000,
            keepRecentTokens: 1,
          },
          extension: (pi) => {
            pi.on("session_before_compact", compaction.begin);
            pi.on("session_compact", compaction.clear);
            pi.on("session_compact_failed", compaction.clear);
          },
        });
        await session.prompt("Initial task");
        await session.prompt("Next task");
        if (mode === "split") {
          manager.appendCompaction(
            "previous checkpoint " + "古".repeat(40059),
            manager.getBranch().find((e) => e.type === "message")!.id,
            123456,
          );
          await session.prompt("task in progress");
        }
        if (mode === "length")
          await expect(session.compact("Preserve my focus")).rejects.toThrow(
            /incomplete/,
          );
        else if (mode !== "threshold")
          await session.compact("Preserve my focus");
        await session.waitForIdle();
        const summaries = requests.filter((r) => r.summary);
        expect(summaries.length).toBeGreaterThan(0);
        if (mode === "split") {
          expect(summaries).toHaveLength(2);
          expect(summaries[0]!.prompt).toContain(
            "previous checkpoint " + "古".repeat(40059),
          );
          expect(summaries[1]!.prompt).toContain("task in progress");
        }
        for (const req of summaries) {
          expect(req.prompt).toContain("6000 characters");
          expect(req.prompt).not.toContain("Harness notes");
          if (mode !== "threshold")
            expect(req.prompt).toContain("Preserve my focus");
          expect(req.model.params).toEqual([{ id: "effort", value: "low" }]);
          expect(req.tools).toEqual([]);
          expect(req.textReuse).toBeUndefined();
          expect(req.park).toBeUndefined();
        }
        const checkpoints = manager
          .getBranch()
          .filter((e) => e.type === "compaction");
        expect(checkpoints).toHaveLength(
          mode === "length" ? 0 : mode === "split" ? 2 : 1,
        );
        if (mode !== "length")
          expect(checkpoints.at(-1)!.summary).toContain(summary);
        await session.prompt("Continue");
        const normal = requests.filter((r) => !r.summary);
        expect(prepare).toHaveBeenCalledTimes(normal.length);
        expect(begin).toHaveBeenCalledTimes(normal.length);
        for (const req of normal) {
          expect(req.model.params).toEqual([{ id: "effort", value: "high" }]);
          expect(req.prompt).not.toContain("6000 characters");
        }
      },
      "extension",
    );
  },
);

it("requires a matching signal, does not raise Thinking or invent routes, and never clips the prompt", () => {
  const config = readConfig({
    PI_CURSOR_SDK_SUMMARY_THINKING: "low",
    PI_CURSOR_SDK_SUMMARY_TARGET_CHARS: "0",
  });
  const route = createCompactionRoute(config);
  const signal = new AbortController().signal;
  const opts = { signal, cacheRetention: "none" as const };
  expect(route.kind(opts)).toBeUndefined();
  route.begin({ signal });
  expect(route.kind(opts)).toBe("compaction");
  expect(route.kind({ signal })).toBeUndefined();
  expect(
    route.kind({ ...opts, signal: new AbortController().signal }),
  ).toBeUndefined();
  const entry = {
    defaultSelection: { id: "mock" },
    byThinking: { low: { id: "mock" } },
  };
  expect(route.thinking(entry, "minimal")).toBe("minimal");
  expect(route.thinking(entry, undefined)).toBeUndefined();
  expect(route.thinking({ ...entry, byThinking: {} }, "high")).toBe("high");
  const body = "履歴".repeat(24000);
  const user = { role: "user" as const, content: body, timestamp: 1 };
  expect(
    route.prompt(
      normalizeContext({ systemPrompt: "system", messages: [user] }),
    ),
  ).toBe("system\n\n" + body);
  expect(() =>
    route.prompt(
      normalizeContext({
        tools: [{ name: "echo", description: "echo", parameters: {} }],
        messages: [user],
      }),
    ),
  ).toThrow(/without tools/);
  route.clear();
  expect(route.kind(opts)).toBeUndefined();
});

it.each(["off", "minimal", "low", "medium", "inherit", "invalid"])(
  "applies summary Thinking %s only to supported lower variants",
  (level) => {
    const route = createCompactionRoute(
      readConfig({ PI_CURSOR_SDK_SUMMARY_THINKING: level }),
    );
    const entry = {
      defaultSelection: { id: "mock" },
      byThinking: { [level]: { id: "mock" } },
    };
    expect(route.thinking(entry, "high")).toBe(
      level === "inherit" || level === "invalid" ? "high" : level,
    );
    expect(route.thinking(entry, "off")).toBe("off");
  },
);

it.each(["success", "replace", "no-summary", "cancel", "failure"])(
  "isolates a real Pi tree navigation: %s",
  async (mode) => {
    const compaction = createCompactionRoute(
      readConfig({ PI_CURSOR_SDK_SUMMARY_TARGET_CHARS: "4200" }),
    );
    const requests: CompletionRequest[] = [];
    let abort: () => void;
    await withOfflinePiSession(
      "pi-tree-summary-",
      {
        compaction,
        parkLoop: createParkLoop(true),
        textReuse: createTextReuse(),
        login: vi.fn(),
        listModels: async () => [],
        async complete(req) {
          requests.push(req);
          if (req.summary && mode === "failure")
            throw new Error("synthetic failure");
          if (req.summary && mode === "cancel") {
            abort();
            req.signal!.throwIfAborted();
          }
          return {
            calls: [],
            text: req.summary ? "branch checkpoint" : "ordinary answer",
          };
        },
      },
      async ({ runtime, start }) => {
        const { session, manager } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          thinkingLevel: "off",
          extension(pi) {
            pi.on("session_before_tree", compaction.beginTree);
            pi.on("session_tree", compaction.endTree);
          },
        });
        abort = () => session.abortBranchSummary();
        await session.prompt("seed");
        const target = manager.getLeafId()!;
        await session.prompt("branch task");
        const nav = session.navigateTree(target, {
          summarize: mode !== "no-summary",
          customInstructions: "preserve branch focus",
          replaceInstructions: mode === "replace",
        });
        if (mode === "failure") await expect(nav).rejects.toThrow();
        else expect((await nav).cancelled).toBe(mode === "cancel");
        const summaries = requests.filter((req) => req.summary);
        expect(summaries).toHaveLength(mode === "no-summary" ? 0 : 1);
        for (const req of summaries) {
          expect(req.summary).toBe("branch");
          expect(req.prompt).toContain("branch task");
          expect(req.prompt).toContain("preserve branch focus");
          expect(req.prompt).toContain("4200 characters");
          expect(req.prompt).not.toContain("Harness notes");
          expect(req.tools).toEqual([]);
          expect(req.park).toBeUndefined();
          expect(req.textReuse).toBeUndefined();
        }
        const saved = manager
          .getBranch()
          .filter((e) => e.type === "branch_summary");
        expect(saved).toHaveLength(
          mode === "success" || mode === "replace" ? 1 : 0,
        );
        await session.prompt("next task");
        const next = requests.at(-1)!;
        expect(next.summary).toBeUndefined();
        expect(next.prompt).toContain("Harness notes");
        expect(next.prompt.includes("branch checkpoint")).toBe(
          saved.length === 1,
        );
        expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
      },
      "extension",
    );
  },
);

it("forgets incomplete tree navigations and ignores unrelated or uncached-only calls", () => {
  const route = createCompactionRoute(readConfig({}));
  const signal = new AbortController().signal;
  const options = { signal, cacheRetention: "none" as const };
  const preparation = { userWantsSummary: true, entriesToSummarize: [{}] };
  route.beginTree({ signal, preparation });
  expect(route.kind(options)).toBe("branch");
  expect(route.kind({ signal })).toBeUndefined();
  expect(
    route.kind({ ...options, signal: new AbortController().signal }),
  ).toBeUndefined();
  route.beginTree({
    signal,
    preparation: { ...preparation, userWantsSummary: false },
  });
  expect(route.kind(options)).toBeUndefined();
  route.beginTree({
    signal,
    preparation: { ...preparation, entriesToSummarize: [] },
  });
  expect(route.kind(options)).toBeUndefined();
  route.beginTree({ signal, preparation });
  const compact = { ...options, signal: new AbortController().signal };
  route.begin(compact);
  route.clear();
  expect(route.kind(compact)).toBeUndefined();
  expect(route.kind(options)).toBe("branch");
  route.endTree();
  expect(route.kind(options)).toBeUndefined();
});
