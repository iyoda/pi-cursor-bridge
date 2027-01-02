import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { createCompactionRoute } from "../src/compaction.js";
import { createParkLoop } from "../src/park-loop.js";
import {
  observeWithPi,
  piRetries,
  range,
  usageEntries,
  type Turn,
  skipWaits,
} from "./kit.js";

skipWaits();

const output = "current observation " + "x".repeat(24000);
const kind = ({ options, prompt }: Turn) =>
  !options.local!.customTools!.observe
    ? "summary"
    : prompt.includes(output)
      ? "resume"
      : "start";

it.each<
  [
    label: string,
    width: number,
    steered?: boolean,
    trail?: string,
    failure?: [category: string, batch: string, end: string],
  ]
>([
  ["1 call", 1],
  ["4 calls", 4],
  ["4 calls and a steer", 4, true],
  ["32 calls", 32],
  ["64 calls and a steer", 64, true],
  [
    "4 calls and a missing callback",
    4,
    ,
    "step/mcp/mcp/call",
    [
      "incomplete-batch",
      "missing-callbacks; listed=2, started=2, captured=1",
      "at=capture, waited=yes",
    ],
  ],
  [
    "4 calls and a missing start",
    4,
    ,
    "step/mcp/call/call",
    [
      "incomplete-batch",
      "missing-marker; listed=2, started=1, captured=2",
      "at=capture, waited=yes",
    ],
  ],
  [
    "4 calls and an early end",
    4,
    ,
    "finish",
    [
      "incomplete-batch",
      "missing-callbacks; listed=2, started=0, captured=0",
      "at=terminal, waited=no",
    ],
  ],
  [
    "4 calls and a changed listing",
    4,
    ,
    "step/list:1/mcp/mcp/call/call",
    [
      "ambiguous-handoff",
      "listing-conflict; listed=2, started=2, captured=2; changed=1",
      "at=capture, waited=no",
    ],
  ],
])(
  "starts a new Run when Pi compacts after %s",
  async (_, width, steered, trail, failure) => {
    const parkLoop = createParkLoop();
    const compaction = createCompactionRoute();
    const events: string[] = [];
    let session: AgentSession;
    await observeWithPi(
      {
        send: (turn) => void events.push(kind(turn)),
        cancel(turn) {
          if (!turn.n) events.push("cancel");
          turn.status = "cancelled";
        },
        async wait(turn) {
          if (kind(turn) === "summary") return { result: "checkpoint" };
          if (!turn.n)
            await turn.play(
              `usage${"/start".repeat(width)}${"/call".repeat(width)}`,
            );
          else if (trail)
            await turn.play(`step/say/list:2/usage:PRIVATE-503/end/${trail}`, {
              async say() {
                await turn.think("thinking");
                await turn.text("progress");
              },
            });
        },
      },
      {
        env: { PI_CURSOR_SDK_MCP_WAIT_MS: "350" },
        parkLoop,
        splitUsage: true,
        deps: {
          compaction,
          savings: { trimToolResults: true },
        },
        session: {
          compaction: {
            enabled: true,
            reserveTokens: 60000,
            keepRecentTokens: 100,
          },
        },
        extend(pi) {
          pi.on("session_before_compact", parkLoop.beforeCompact);
          pi.on("session_before_compact", compaction.begin);
          pi.on("session_compact", compaction.clear);
          pi.on("session_compact", parkLoop.afterCompact);
        },
        prepare: (started) => void (session = started),
        async execute(n) {
          events.push("execute");
          if (steered && !n) await session.steer("adjust after results");
          return `${output}-${n}`;
        },
      },
      ({ session, manager, sdk, last, usages, traces }) => {
        const summaries = sdk.turns.filter((turn) => kind(turn) === "summary");
        expect(summaries).not.toHaveLength(0);
        for (const { prompt } of summaries)
          expect(prompt).not.toContain("Harness notes for the JSON transcript");
        expect(events.filter((event) => event !== "summary")).toEqual([
          "start",
          ...Array(width).fill("execute"),
          "cancel",
          "resume",
        ]);
        expect(sdk.returned()).toEqual([]);
        const { prompt } = sdk.turns.find((turn) => kind(turn) === "resume")!;
        expect(JSON.parse(prompt.split("\n", 1)[0]!).tools).toMatchObject([
          {
            name: "observe",
            description: expect.any(String),
            parameters: { properties: { n: { type: "integer" } } },
          },
        ]);
        for (const part of [
          "checkpoint",
          steered ? "adjust after results" : "",
          ...range(width).map((n) => `${output}-${n}`),
        ])
          expect(prompt).toContain(part);
        const attempts = usages
          .map(([, attempt]) => attempt)
          .filter(({ recovery }) => recovery === "compaction");
        expect(attempts).toHaveLength(1);
        if (!failure) {
          expect(last).toMatchObject({
            stopReason: "stop",
            usage: { totalTokens: 0 },
          });
          expect(usageEntries(manager)).toMatchObject([
            {
              kind: "cursor-sdk-prior",
              usage: { input: 85, output: 3, totalTokens: 103 },
            },
          ]);
          expect(session.getSessionStats().tokens.total).toBe(103);
          return;
        }
        expect(last).toMatchObject({
          stopReason: "error",
          usage: { totalTokens: 206 },
        });
        expect(session.getSessionStats().tokens.total).toBe(206);
        const [category, batch, end] = failure;
        const { errorMessage } = last;
        for (const part of [
          `compaction / tool-handoff / ${category}`,
          batch,
          "events=step/list:2/usage/end",
          end,
        ])
          expect(errorMessage).toContain(part);
        expect(piRetries(errorMessage)).toBe(false);
        const attempt = attempts[0]!;
        expect(attempt.performance.callbackWaits).toBe(
          Number(end.endsWith("yes")),
        );
        expect(attempt.failure!.batch).toContain(batch);
        const terminal = traces.find(
          ([trace]) =>
            trace.phase === "terminal" && trace.attemptId === attempt.attemptId,
        );
        expect(terminal![0]).toMatchObject({ failure: attempt.failure });
        expect(JSON.stringify([errorMessage, attempt.failure])).not.toMatch(
          /PRIVATE|503|pi_tool_|\bobserve\b|id-/,
        );
      },
    );
  },
);

it("counts the usage of a Run once if Pi compacts and the Run cannot be stopped", async () => {
  const parkLoop = createParkLoop();
  const compaction = createCompactionRoute();
  await observeWithPi(
    {
      cancel() {},
      async wait(turn) {
        if (kind(turn) === "summary") return { result: "checkpoint" };
        await turn.play("usage/start/call");
      },
    },
    {
      parkLoop,
      splitUsage: true,
      deps: { compaction },
      session: {
        compaction: {
          enabled: true,
          reserveTokens: 60000,
          keepRecentTokens: 100,
        },
      },
      extend(pi) {
        pi.on("session_before_compact", parkLoop.beforeCompact);
        pi.on("session_before_compact", compaction.begin);
        pi.on("session_compact", compaction.clear);
        pi.on("session_compact", parkLoop.afterCompact);
      },
      execute: () => output,
    },
    ({ session, sdk, last }) => {
      // Pi may start to compact again after the turn.
      const [start, ...others] = sdk.turns.map(kind);
      expect(start).toBe("start");
      expect(new Set(others)).toEqual(new Set(["summary"]));
      expect(last).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("(unconfirmed)"),
        usage: { totalTokens: 103 },
      });
      expect(session.getSessionStats().tokens.total).toBe(103);
    },
  );
});
