import { existsSync } from "node:fs";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import {
  observeWithPi,
  range,
  sorted,
  tokens,
  usageEntries,
  skipWaits,
} from "./kit.js";

skipWaits();

const contextWindow = 256000;
const reserveTokens = 64644;
const retiredTokens = 522000;
const observation = (n: number) =>
  `result-${n}:` + "テスト".repeat(n === 0 ? 3400 : 870) + `:end-${n}.`;
const retired = [4, 5, 5, 5, 5, 5]
  .map((width) => `large/${"start/".repeat(width)}${"call/".repeat(width)}&/`)
  .join("");

it.each<
  [
    label: string,
    trail: string,
    stopReason: string,
    failure?: { stage: string; category: string },
  ]
>([
  ["a delayed call", "say/start:29/start:30/call:29/~20/call:30", "stop"],
  [
    "a failure after a delayed call",
    "say/usage:m-0/start:29/start:30/call:29/~20/call:30/&/say/fail",
    "error",
    { stage: "streaming", category: "transport" },
  ],
  [
    "a failure while streaming",
    "say/usage:m-0/fail",
    "error",
    { stage: "streaming", category: "transport" },
  ],
  [
    "a missing call",
    "say/usage:m-0/start:29/start:30/call:29",
    "error",
    { stage: "tool-handoff", category: "incomplete-batch" },
  ],
  ["an abort", "say/usage:m-0/start:29/start:30/call:29/~20/abort", "aborted"],
])(
  "handles a large rollover with %s",
  async (_, trail, stopReason, failure) => {
    const resumed = trail.includes("call:30");
    let session: AgentSession;
    await observeWithPi(
      {
        wait(turn) {
          let calls = 0;
          return turn.play(turn.n ? trail : retired, {
            large: () => turn.usage(`m-${calls++}`, tokens(86000, 1000, 65000)),
            async say() {
              await turn.think("plan");
              await turn.text("Checking.");
              await turn.think("verify");
            },
            fail() {
              throw Error("ECONNRESET 503 PRIVATE");
            },
            abort: () => void session.abort(),
          });
        },
      },
      {
        env: { PI_CURSOR_SDK_ROLLOVER_AT: "29" },
        grok: true,
        splitUsage: true,
        deps: {
          savings: { trimToolResults: true },
        },
        session: {
          thinkingLevel: "high",
          compaction: { enabled: true, reserveTokens, keepRecentTokens: 4000 },
        },
        prepare: (started) => void (session = started),
        execute: observation,
      },
      ({ session, manager, sdk, last, executed, usages, traces }) => {
        expect(session.model!.contextWindow).toBe(contextWindow);
        expect(sdk.count("send")).toBe(2);
        const { prompt } = sdk.turns[1]!;
        expect(JSON.parse(prompt.split("\n", 1)[0]!).tools).toMatchObject([
          {
            name: "observe",
            description: expect.any(String),
            parameters: { properties: { n: { type: "integer" } } },
          },
        ]);
        const { transcript } = JSON.parse(prompt.split("\n", 1)[0]!) as {
          transcript: { role: string; content: { text: string }[] }[];
        };
        const results = transcript.filter(({ role }) => role === "toolResult");
        expect(results).toHaveLength(29);
        for (const [n, { content }] of results.entries()) {
          const { text } = content[0]!;
          if (n >= 19) expect(text).toBe(observation(n));
          else {
            expect(text.startsWith(`result-${n}:テスト`)).toBe(true);
            expect(text.endsWith(`テスト:end-${n}.`)).toBe(true);
            expect(text).toContain("older tool output omitted");
            expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
          }
        }
        for (const { local } of sdk.agents)
          expect(existsSync(local!.cwd!)).toBe(false);
        const [first, second] = usages.map(([, attempt]) => attempt);
        expect(first!.performance).toMatchObject({
          modelCallInputs: Array(6).fill(86000),
          peakModelCallInput: 86000,
          callbackWaits: 0,
        });
        expect(second!.recovery).toBe("rollover");
        expect(sorted(executed)).toEqual(range(resumed ? 31 : 29));
        expect(sorted(sdk.returned())).toEqual([
          ...range(24),
          ...range(resumed ? 2 : 0, 29),
        ]);
        expect(
          manager.getEntries().filter((e) => e.type === "compaction"),
        ).toEqual([]);
        expect(usageEntries(manager)).toMatchObject(
          resumed
            ? [
                {
                  kind: "cursor-sdk-prior",
                  usage: { totalTokens: retiredTokens },
                },
              ]
            : [],
        );
        expect(session.getSessionStats().tokens.total).toBe(
          retiredTokens + (trail.includes("usage") ? 103 : 0),
        );
        expect(last.stopReason).toBe(stopReason);
        if (stopReason === "aborted") return;
        const context = session.getContextUsage()!.tokens!;
        expect(context).toBeGreaterThan(0);
        expect(context).toBeLessThan(
          contextWindow - (resumed ? reserveTokens : 0),
        );
        if (!failure) return;
        expect(JSON.stringify(last)).not.toContain("PRIVATE");
        expect(second!.failure).toMatchObject(failure);
        expect(traces.at(-1)![0]).toMatchObject({ phase: "terminal", failure });
        expect(last.errorMessage).toContain(
          `rollover / ${failure.stage} / ${failure.category}`,
        );
        if (resumed) return;
        const batch = failure.stage === "tool-handoff";
        expect(second!.performance.callbackWaits).toBe(Number(batch));
        expect(last.errorMessage!.includes("events=")).toBe(batch);
        if (batch)
          expect(last.errorMessage).toMatch(
            /missing-callbacks; listed=none, started=2, captured=1.*at=capture, waited=yes/,
          );
      },
    );
  },
);
