import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { never, observeWithPi, piRetries, range } from "./kit.js";

type Row = [
  label: string,
  trail: string,
  runs: number,
  error?: string[],
  metrics?: { callbackWaits?: number; end?: string; wait?: string },
];

const wide = (events: string, width: number) => `/${events}`.repeat(width);
const listed = (width: number) => `step/list:${width}/usage/usage`;
const split = (width: number) => `${listed(width)}/end/step`;
const dispatch = (plan: number, width: number, id = "usage") =>
  `list:${plan}/usage:${id}/end/step${wide("mcp", width)}/list:${width}`;
const own = "start@usage/call";
const capacity = ["PI_CURSOR_SDK_MAX_CALLS=64"];

const listedRows: Row[] = [
  ...[2, 12, 32, 64].map((n): Row => [
    `${n} calls, the last one late`,
    `${listed(n)}${wide("start/call", n - 1)}/~25/start/call`,
    n,
  ]),
  ["all calls at once", listed(12) + wide("start/call", 12), 12],
  [
    "a missing call",
    listed(33) + wide("start/call", 32),
    0,
    ["missing-callbacks"],
  ],
  ["65 calls", listed(65) + wide("start/call", 65), 0, capacity],
  ["65 calls, one missing", listed(65) + wide("start/call", 64), 0, capacity],
  ["65 calls, none arrived", `${listed(65)}/stuck`, 0, capacity],
  [
    "51 calls after 14",
    `step/list:14/usage:a/usage:a${wide("start/call", 14)}/&/end/${listed(51)}${wide("start/call", 51)}`,
    14,
    capacity,
  ],
  [
    "two steps",
    `step/list:2/usage:a/usage:a${wide("start/call", 2)}/&/end/${listed(3)}${wide("start/call", 3)}/&/end`,
    5,
  ],
  [
    "calls in a step listing none",
    listed(0) + wide("start/call", 12),
    0,
    ["count-exceeded"],
  ],
  [
    "more calls than listed",
    listed(11) + wide("start/call", 12),
    0,
    ["count-exceeded"],
  ],
  [
    "a changed listing",
    `${listed(12)}/list:11${wide("start/call", 12)}`,
    0,
    ["listing-conflict"],
  ],
  [
    "an unfinished step",
    `${listed(12)}/step${wide("start/call", 12)}`,
    0,
    ["step-boundary"],
  ],
  [
    "a finished run without calls",
    `${listed(12)}/finish`,
    0,
    ["missing-callbacks"],
  ],
  ["MCP starts with other IDs", `${listed(2)}/mcp:a=1/mcp:b=0/call/call`, 2],
  [
    "MCP starts with wrong arguments",
    `${listed(2)}/mcp:a=0/mcp:b=0/call/call`,
    0,
    ["unverified-tools; listed=2, started=2, captured=2"],
  ],
];
const splitRows: Row[] = [
  ...[1, 2, 64].map((n): Row => [`${n} calls`, split(n) + wide(own, n), n]),
  ["a late call", `${split(12)}${wide(own, 11)}/~25/${own}`, 12],
  [
    "a missing call",
    split(3) + wide(own, 2),
    0,
    ["missing-callbacks; listed=3, started=2, captured=2"],
  ],
  [
    "a start of another model",
    `${split(3)}/${own}/start@other/call/${own}`,
    0,
    ["mixed-marker-models; listed=3, started=3, captured=3"],
  ],
  ...[2, 64].map((n): Row => [
    `${n} calls of another model`,
    split(n) + wide("start/call", n),
    n,
  ]),
  ["starts without a model", split(2) + wide("start@/call", 2), 2],
  ["usage without a model", `step/list:2/usage:/end/step${wide(own, 2)}`, 2],
  ["MCP starts with other IDs", `${split(2)}/mcp:a=1/mcp:b=0/call/call`, 2],
  [
    "MCP starts with wrong arguments",
    `${split(2)}/mcp:a=0/mcp:b=0/call/call`,
    0,
    ["unverified-tools; listed=2, started=2, captured=2"],
  ],
  [
    "unrelated starts",
    `${split(2)}/start:a/start:b/call/call`,
    0,
    ["unverified-tools; listed=2, started=2, captured=2"],
  ],
  [
    "a listing that changed before the starts",
    `${split(3)}/list:2/start/start/call/call`,
    0,
    [
      "listing-conflict; listed=3, started=2, captured=2",
      "events=step/list:3/usage/usage/end/step/list:2/start/start/call/call",
    ],
  ],
  [
    "a listing that changed before the usage report",
    "step/list:3/list:1/usage/usage/end/step/start/start/call/call",
    0,
    ["listing-conflict; listed=3, started=2, captured=2"],
  ],
  [
    "a resumed run",
    `step/list:2/usage:a/end/step${wide("start@a/call", 2)}/&/list:3/usage/end/step${wide(own, 3)}`,
    5,
  ],
];
const dispatchRows: Row[] = [
  ["3 to 2", `step/${dispatch(3, 2)}/call/call`, 2, , { callbackWaits: 1 }],
  ["2 to 2", `step/${dispatch(2, 2)}/call/call`, 2, , { callbackWaits: 0 }],
  ...[3, 32, 64].map((n): Row => [
    `2 to ${n}`,
    `step/${dispatch(2, n)}${wide("call", n)}`,
    n,
  ]),
  ["2 to 65", `step/${dispatch(2, 65)}${wide("call", 65)}`, 0, capacity],
  ["65 to 2", `step/${dispatch(65, 2)}/call/call`, 0, capacity],
  [
    "2 to 3 with a missing call",
    `step/${dispatch(2, 3)}/call/call`,
    0,
    ["missing-callbacks; listed=3, started=3, captured=2"],
  ],
  [
    "2 to 3 with wrong arguments",
    `step/${dispatch(2, 3)}/call:0=0/call:1=0/call:2=0`,
    0,
    ["unverified-tools; listed=3, started=3, captured=3"],
  ],
  [
    "3 to 2 with a missing call",
    `step/${dispatch(3, 2)}/call`,
    0,
    ["missing-callbacks"],
  ],
  [
    "3 to 2 with wrong arguments",
    `step/${dispatch(3, 2)}/call:0=0/call:1=0`,
    0,
    ["unverified-tools"],
  ],
  [
    "3 to 2 and a late third call",
    `step/${dispatch(3, 2)}/call/call/~25/mcp/call`,
    0,
    ["count-exceeded; listed=2, started=3"],
  ],
  [
    "2, 2 again, then 3",
    `step/list:2/usage:a/end/step/${dispatch(2, 3)}/call/call/call`,
    3,
  ],
  [
    "2, 2 again, then 3 with a missing call",
    `step/list:2/usage:a/end/step/${dispatch(2, 3)}/call/call`,
    0,
    ["missing-callbacks; listed=3, started=3, captured=2"],
  ],
  [
    "2, 2 again and calls without a dispatch",
    `step/list:2/usage:a/end/${listed(2)}/end/call/call`,
    0,
    ["step-boundary; listed=2, started=0, captured=2"],
  ],
  [
    "2, then 65, then 2",
    `step/list:2/usage:a/end/step/${dispatch(65, 2)}/call/call`,
    0,
    capacity,
  ],
  [
    "3 to an unlisted 2",
    `${split(3)}/mcp/mcp/call/call`,
    0,
    ["missing-callbacks; listed=3, started=2, captured=2"],
  ],
  [
    "2 to 3 in a resumed run",
    `step/${dispatch(2, 2, "a")}/call/call/&/${dispatch(2, 3)}/call/call/call`,
    5,
  ],
  [
    "3 to 2 in a resumed run",
    `step/${dispatch(2, 2, "a")}/call/call/&/${dispatch(3, 2)}/call/call`,
    4,
    ,
    { callbackWaits: 1 },
  ],
];

const first =
  "step/mcp@a/mcp@a/mcp@a/call/call/call/&/done:0/done:1/done:2/usage/end/step/mcp/mcp/call";
const prefix = "step/mcp/list:2/call";
const unlisted =
  "missing-callbacks; listed=none, started=3, captured=2; events=done/done/done/usage/end/step/mcp/mcp/call/call/mcp; models=missing, paired=no; mcp-wait=yes";
const waitRows: Row[] = [
  [
    "a delayed call",
    `${first}/call/mcp/~380/call`,
    6,
    ,
    { end: "ready", wait: "" },
  ],
  [
    "a delayed call with other IDs",
    `${first.replace(/call$/, "call:cb3=3")}/call:cb4=4/mcp/~380/call:cb5=5`,
    6,
    ,
    { end: "ready" },
  ],
  ["a missing call", `${first}/call/mcp`, 3, [unlisted], { end: "deadline" }],
  [
    "a call after the deadline",
    `${first}/call/mcp/~700/call`,
    3,
    [unlisted],
    { end: "deadline" },
  ],
  [
    "a delayed call with wrong arguments",
    `${first}/call/mcp/~380/call:5=4`,
    3,
    ["unverified-tools", "wait-end=conflict"],
    { end: "conflict" },
  ],
  [
    "a smaller listing",
    `${first}/call/mcp/~380/list:2`,
    3,
    ["count-exceeded"],
    { end: "conflict" },
  ],
  ["an abort", `${first}/call/mcp/~380/abort`, 3, [], { end: "interrupted" }],
  [
    "a listed start and call",
    `${prefix}/~380/mcp/call`,
    2,
    ,
    { end: "ready", wait: "" },
  ],
  [
    "a listed call before its start",
    `${prefix}/~380/call/~15/mcp`,
    2,
    ,
    { end: "ready" },
  ],
  [
    "a third call after a complete pair",
    "step/mcp/mcp/list:3/call/~340/call/~120/mcp/call",
    3,
    ,
    { end: "ready", wait: "" },
  ],
  [
    "a listed call without a start",
    `${prefix}/~380/call`,
    0,
    ["missing-marker; listed=2, started=1, captured=2", "mcp-wait=yes"],
  ],
  [
    "a listed start without a call",
    `${prefix}/~380/mcp`,
    0,
    ["missing-callbacks; listed=2, started=2, captured=1", "mcp-wait=yes"],
  ],
  [
    "a listed call that never comes",
    prefix,
    0,
    [
      "missing-callbacks; listed=2, started=1, captured=1; events=step/mcp/list:2/call; models=missing, paired=yes; mcp-wait=yes; wait-end=deadline",
    ],
    { end: "deadline" },
  ],
  [
    "a listed call after the disabled extension",
    `${prefix}/~380/mcp/call`,
    0,
    [
      "missing-callbacks; listed=2, started=1, captured=1; events=step/mcp/list:2/call; models=missing, paired=yes; wait-end=deadline",
    ],
    { end: "deadline", wait: "250" },
  ],
  [
    "a listed call with wrong arguments",
    `${prefix}/~380/mcp/call:1=0`,
    0,
    ["unverified-tools", "mcp-wait=yes"],
  ],
  [
    "a listing that changes",
    `${prefix}/~380/list:1`,
    0,
    ["listing-conflict", "mcp-wait=yes; wait-end=conflict"],
    { end: "conflict" },
  ],
  [
    "a start of another provider",
    `${prefix}/~380/mcp!other`,
    0,
    ["mcp-wait=yes; wait-end=ineligible"],
    { end: "ineligible" },
  ],
  [
    "a prompt call before its start",
    `${prefix}/~40/call/~50/mcp`,
    2,
    ,
    { end: "ready" },
  ],
  [
    "a prompt call without a start",
    `${prefix}/~40/call`,
    0,
    ["missing-marker; listed=2, started=1, captured=2", "paired=no; wait-end"],
  ],
  [
    "a prompt call beside wrong arguments",
    "step/mcp/list:2/call:0=7/~40/call",
    0,
    ["missing-marker; listed=2, started=1, captured=2", "paired=no; wait-end"],
  ],
].map(([label, trail, runs, error, metrics]) => [
  label,
  trail,
  runs,
  error,
  { callbackWaits: 1, wait: "550", ...(metrics as object) },
]) as Row[];

describe.concurrent.each([
  ["one step", listedRows],
  ["split step", splitRows],
  ["dispatch", dispatchRows],
  ["callback wait", waitRows],
])("%s", (_group, rows) => {
  it.each(rows)("%s", async (label, trail, runs, error, metrics = {}) => {
    const { callbackWaits, end, wait = "350" } = metrics;
    let abort!: () => unknown;
    await observeWithPi(
      {
        wait: async (turn) => {
          if (!turn.n)
            await turn.play(trail, { stuck: never, abort: () => void abort() });
        },
      },
      {
        env: { PI_CURSOR_SDK_MCP_WAIT_MS: wait || undefined },
        prepare: (session) => {
          abort = () => session.abort();
        },
      },
      async ({ sdk, last, executed, usages }) => {
        if (trail.includes("~700")) await delay(250);
        const rolledOver = !error && runs >= 32;
        const sorted = (ids: number[]) => ids.toSorted((a, b) => a - b);
        expect(sorted(executed)).toEqual(range(runs));
        expect(sorted(sdk.returned())).toEqual(range(rolledOver ? 0 : runs));
        expect(sdk.count("send")).toBe(rolledOver ? 2 : 1);
        expect(sdk.count("cancel")).toBe(
          rolledOver || (error && !trail.endsWith("finish")) ? 1 : 0,
        );
        expect(last.stopReason).toBe(
          !error ? "stop" : label === "an abort" ? "aborted" : "error",
        );
        for (const part of error ?? [])
          expect(last.errorMessage).toContain(part);
        const [usage, attempt] = usages[0]!;
        if (error) expect(attempt.status).toBe(last.stopReason);
        const reports = new Set(trail.match(/usage(:\w*)?/g)).size;
        if (reports && (error || rolledOver)) {
          expect(usage).toMatchObject({
            source: "sdk-model-calls",
            inputTokens: 100 * reports,
            outputTokens: 3 * reports,
          });
          expect(last.usage).toMatchObject({
            input: 85 * reports,
            output: 3 * reports,
            cacheRead: 10 * reports,
            cacheWrite: 5 * reports,
            reasoning: 2 * reports,
            totalTokens: 103 * reports,
          });
        }
        const { performance } = attempt;
        if (callbackWaits !== undefined)
          expect(performance.callbackWaits).toBe(callbackWaits);
        if (end) {
          expect(performance.lastCallbackWait!.end).toBe(end);
          expect(performance.callbackWaitMs).toEqual([
            performance.lastCallbackWait!.elapsedMs,
          ]);
        }
      },
    );
  });
});

it.each([
  ["delayed", "/~380/mcp:4/call:4", "ready"],
  ["missing", "", "deadline"],
  ["terminal", "/~380/finish", "interrupted"],
])(
  "withholds the prefix of a rollover whose last call is %s",
  async (_, rest, end) => {
    await observeWithPi(
      {
        wait: (turn) =>
          turn.play(
            turn.n
              ? `step/mcp:1/mcp:2/mcp:3/list:4/call:1/call:2/call:3${rest}`
              : "mcp/call",
          ),
      },
      {
        env: {
          PI_CURSOR_SDK_ROLLOVER_AT: "1",
          PI_CURSOR_SDK_MCP_WAIT_MS: end === "deadline" ? "400" : "2000",
          PI_CURSOR_SDK_MAX_ROLLOVERS: "1",
        },
      },
      async ({ sdk, last, executed, usages, traces }) => {
        expect(sdk.count("send")).toBe(2);
        expect(sdk.count("dispose")).toBe(2);
        const attempt = usages[1]![1];
        expect(attempt).toMatchObject({
          recovery: "rollover",
          performance: { callbackWaits: 1, lastCallbackWait: { end } },
        });
        const { elapsedMs } = attempt.performance.lastCallbackWait!;
        expect(elapsedMs).toBeGreaterThanOrEqual(250);
        if (end === "ready") {
          expect(sdk.count("cancel")).toBe(1);
          expect(last.stopReason).toBe("stop");
          expect(executed).toEqual([0, 1, 2, 3, 4]);
          expect(sdk.returned()).toEqual([1, 2, 3, 4]);
          return;
        }
        const { errorMessage } = last;
        expect(piRetries(errorMessage)).toBe(false);
        for (const part of [
          "rollover / tool-handoff / incomplete-batch",
          "missing-callbacks; listed=4, started=3, captured=3; events=step/mcp/mcp/mcp/list:4/call/call/call; models=missing, paired=yes; mcp-wait=yes",
          `wait-end=${end}, elapsed=${(elapsedMs / 1000).toFixed(2)}s; at=${rest ? "terminal" : "capture"}, waited=yes`,
          attempt.failure!.batch,
        ])
          expect(errorMessage).toContain(part);
        expect(traces.at(-1)![0]).toMatchObject({ failure: attempt.failure });
        expect(sdk.count("cancel")).toBe(2);
        await expect(sdk.turns[1]!.call("observe", { n: 4 })).rejects.toThrow(
          "closed",
        );
        expect(executed).toEqual([0]);
        expect(sdk.returned()).toEqual([]);
      },
    );
  },
);
