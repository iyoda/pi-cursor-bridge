import {
  InteractionUpdateSchema,
  type RunResult,
  type SDKCustomToolResult,
} from "@cursor/sdk";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createParkLoop } from "../src/park-loop.js";
import {
  delay,
  gate,
  never,
  observeWithPi,
  piRetries,
  range,
  skipWaits,
  sorted,
  type Script,
} from "./kit.js";

skipWaits();

type Turn = Parameters<NonNullable<Script["wait"]>>[0];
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
const settled = "step/A/mcp:0/list:1/call/&/done:0/usage/end";
const appended = {
  type: "user-message-appended",
  userMessage: { type: "user_message", session_id: "s", text: "u" },
};
const replies = ({ messages }: AgentSession) =>
  messages.flatMap((message) =>
    message.role === "assistant"
      ? [
          message.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join(""),
        ]
      : [],
  );

const listedRows: Row[] = [
  ...[2, 32, 64].map((n): Row => [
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
  ...[3, 64].map((n): Row => [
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

const alone = (id: string) =>
  `step/mcp*:${id}/list:1/failed*:${id}/usage:${id}/end`;
const unknownRows: Row[] = [
  [
    "beside a call",
    "step/mcp/mcp*:x/list:2/call/~300/failed*:x",
    1,
    ,
    { callbackWaits: 1, end: "ready", wait: "" },
  ],
  ["before a call", "step/mcp*:x/mcp:0/list:2/failed*:x/call", 1],
  ["before the listing", "step/mcp/mcp*:x/failed*:x/list:2/call", 1],
  [
    "between two calls",
    "step/mcp:0/mcp*:x/mcp:1/list:3/call/failed*:x/~20/call",
    2,
  ],
  ["alone before a call", `${alone("x")}/step/mcp:0/list:1/call`, 1],
  [
    "alone in two steps before a wider batch",
    `${alone("x")}/${alone("y")}/step/mcp:0/mcp:1/list:2/call/call`,
    2,
  ],
  ["alone before the reply", `${alone("x")}/step`, 0],
  [
    "alone before a Pi tool that fails without a call",
    `${alone("x")}/step/mcp:0/mcp:1/list:2/call/failed:1`,
    0,
    ["missing-callbacks; ", "captured=1; ", "/call/failed; "],
  ],
  [
    "in the batch after a result",
    "step/mcp/list:1/call/&/usage/end/step/mcp:1/mcp*:x/list:2/call/failed*:x",
    2,
  ],
  [
    "after a step whose empty listing came late",
    "step/usage/list:0/end/step/mcp/mcp*:x/list:2/call/failed*:x",
    1,
  ],
  [
    "beside a missing call",
    "step/mcp/mcp*:x/mcp:1/list:3/call/failed*:x",
    0,
    [
      "missing-callbacks; listed=3, started=3, captured=1, rejected=1; events=step/mcp/mcp/mcp/list:3/call/rejected;",
    ],
  ],
  [
    "that has not failed",
    "step/mcp/mcp*:x/list:2/call",
    0,
    ["missing-callbacks; listed=2, started=2, captured=1; "],
  ],
  [
    "that succeeds",
    "step/mcp/mcp*:x/list:2/call/done*:x",
    0,
    ["missing-callbacks; ", "/list:2/call/done; "],
  ],
  [
    "that fails under another provider",
    "step/mcp/mcp*:x!other/list:2/call/failed*:x!other",
    0,
    ["missing-callbacks; ", "/list:2/call/failed; "],
  ],
  [
    "that fails without a start",
    "step/mcp/list:2/call/failed*:x",
    0,
    ["missing-callbacks; ", "/list:2/call/failed; "],
  ],
  [
    "that fails twice",
    "step/mcp/mcp*:x/mcp:1/list:3/call/failed*:x/failed*:x",
    0,
    ["captured=1, rejected=1; ", "/rejected/failed; "],
  ],
  [
    "whose failure names a Pi tool",
    "step/mcp/mcp*:x/list:2/call/failed:x",
    0,
    ["missing-callbacks; ", "/list:2/call/failed; "],
  ],
];
const withheldRows: Row[] = [
  [
    "a repeated start",
    "step/mcp/mcp*:x/mcp*:x/list:2/call/failed*:x",
    0,
    ["unverified-tools; "],
  ],
  [
    "a success after the error",
    "step/mcp/mcp*:x/list:2/call/failed*:x/done*:x",
    0,
    ["unverified-tools; "],
  ],
  [
    "a success before the error",
    "step/mcp/mcp*:x/list:2/call/done*:x/failed*:x",
    0,
    ["unverified-tools; "],
  ],
  [
    "the ID of a tool that completed before",
    "step/done:0/usage:a/end/step/mcp:1/mcp*:0/list:2/call:1/failed*:0",
    0,
    ["unverified-tools; "],
  ],
  [
    "a marker of another tool type",
    "step/start:0/mcp*:x/list:2/call:0/failed*:x",
    0,
    ["unverified-tools; "],
  ],
  [
    "no model-call ID",
    "step/mcp@/mcp*:x@/list:2/call/failed*:x@",
    0,
    ["unverified-tools; "],
  ],
  ["no step", "mcp/mcp*:x/list:2/call/failed*:x", 0, ["missing-callbacks; "]],
  [
    "a call after the end of its step",
    "step/mcp/mcp*:x/list:2/failed*:x/usage/end/call",
    0,
    ["unverified-tools; "],
  ],
  [
    "a listing after the usage of its step",
    "step/mcp/mcp*:x/call/failed*:x/usage/list:2",
    0,
    ["unverified-tools; "],
  ],
  [
    "a start after the usage of its step",
    "step/mcp*:x/failed*:x/usage/mcp:0/list:2/call",
    0,
    ["unverified-tools; "],
  ],
  [
    "a dispatch that continues after the results",
    "step/list:1/usage:a/end/step/mcp:0@b/list:1/call:0/&/done:0@b/mcp*:x@b/failed*:x@b/mcp:1@b/list:2/call:1",
    1,
    ["missing-callbacks; "],
  ],
  [
    "a pair that follows a long wait after an error",
    "step/mcp*:x/failed*:x/list:3/mcp:0/call:0/~290/mcp:1/call:1",
    0,
    ["missing-callbacks; "],
  ],
  ["no listing", "step/mcp/mcp*:x/call/failed*:x", 0, ["listed=none, "]],
  [
    "a start after the listed ones",
    "step/mcp:0/mcp*:x/list:2/call/~290/failed*:x/mcp:1/~15/call",
    0,
    ["count-exceeded; "],
  ],
  [
    "a call of another model call",
    "step/mcp:0@a/mcp*:x@b/list:2/call/failed*:x@b",
    0,
    ["missing-callbacks; "],
  ],
  [
    "an earlier error of another model call",
    "step/mcp*:x@b/failed*:x@b/mcp:0@a/list:2/call",
    0,
    ["unverified-tools; "],
  ],
  [
    "a start of two model calls",
    "step/mcp*:x@a/mcp*:x@b/failed*:x@b/mcp:0@b/list:2/call",
    0,
    ["missing-callbacks; "],
  ],
  [
    "a call before its start",
    "step/call/mcp*:x/failed*:x/mcp/list:2",
    0,
    ["unverified-tools; "],
  ],
  [
    "a call with another ID",
    "step/mcp/mcp*:x/list:2/call:cb=0/failed*:x",
    0,
    ["unverified-tools; "],
  ],
  [
    "a listing repeated in the next step",
    "step/mcp*:x/list:2/failed*:x/usage/end/step/mcp:0/list:2/call",
    0,
    ["step-boundary; "],
  ],
  [
    "an error after a usage report without starts",
    "step/usage:a/mcp*:x/failed*:x/mcp:0/list:2/call",
    0,
    ["missing-callbacks; "],
  ],
  [
    "a repeated start after a long wait",
    "step/mcp:0/call:0/&/done:0/usage:a/end/step/mcp*:x/failed*:x/list:3/mcp:1/call:1/~410/mcp:0/call:cb=0",
    1,
    ["missing-callbacks; "],
  ],
  [
    "an error after the usage of its step",
    "step/mcp/mcp*:x/list:2/call/usage/failed*:x/end",
    0,
    ["missing-callbacks; "],
  ],
  [
    "an error after the end of its step",
    "step/mcp/mcp*:x/list:2/call/end/failed*:x",
    0,
    ["missing-callbacks; "],
  ],
  [
    "a dispatch",
    "step/list:2/usage:a/end/step/mcp/mcp*:x/list:2/call/failed*:x",
    0,
    ["missing-callbacks; "],
  ],
  [
    "a dispatch with fewer calls",
    "step/list:3/usage:a/end/step/mcp:0@b/mcp*:x@b/failed*:x@b/list:2/call",
    0,
    ["missing-callbacks; "],
  ],
  [
    "a dispatch before a start in the next step",
    "step/list:2/usage:a/end/step/mcp*:x@b/failed*:x@b/call:0/usage:a/end/step/mcp:0@b",
    0,
    ["step-boundary; "],
  ],
  [
    "a dispatch in two steps",
    "step/list:2/usage:a/end/step/mcp*:x@b/failed*:x@b/usage:b/end/step/mcp*:y@b/failed*:y@b/usage:c/end/step/mcp:0/call:0",
    0,
    ["step-boundary; "],
  ],
  [
    "an error in the next step",
    "step/mcp/mcp*:x/list:2/call/usage/end/step/failed*:x",
    0,
    ["missing-marker; ", "captured=1; "],
  ],
  [
    "an error in the next step without a call",
    "step/mcp*:x/list:1/usage/end/step/failed*:x/usage:b/end/finish",
    0,
    ["missing-marker; ", "captured=0; "],
  ],
  [
    "an error in the next step between its calls",
    "step/mcp*:x/usage/end/step/mcp:0/call/failed*:x/mcp:1/list:1/call",
    0,
    ["count-exceeded; "],
  ],
  [
    "an error in the next step before a repeated start",
    "step/mcp:0/mcp*:x/list:2/call/usage/end/step/failed*:x/mcp:0/list:1/call:cb=0",
    0,
    ["listing-conflict; "],
  ],
  [
    "an error in the next step between crossed calls",
    "step/mcp:0/mcp*:x/call:1/usage/end/step/failed*:x/mcp:1/call:0",
    0,
    ["missing-callbacks; "],
  ],
  [
    "an error two steps later",
    "step/mcp:0/mcp*:x/list:2/call/usage:a/end/step/usage:b/end/step/failed*:x",
    0,
    ["step-boundary; "],
  ],
  [
    "errors for starts of two models",
    "step/list:2/usage:a/end/step/mcp*:x@b/mcp*:y@c/failed*:x@b/failed*:y@c/usage:d/end/step/mcp:0/call",
    0,
    ["step-boundary; "],
  ],
  ...["!other", "@other", "=9"].map((change): Row => [
    `an error that differs from its start: ${change}`,
    `step/mcp/mcp*:x=1/list:2/call/failed*:x${change}${change === "=9" ? "" : "=1"}`,
    0,
    ["missing-callbacks; ", "/list:2/call/failed; "],
  ]),
];
const failedRows: Row[] = [
  [
    "that never reached the bridge",
    "step/mcp/mcp:1/list:2/call/failed:1",
    0,
    ["missing-callbacks; ", "/list:2/call/failed; "],
  ],
];

describe.each([
  ["an unknown tool", unknownRows],
  ["withheld with an unknown tool", withheldRows],
  ["a failed Pi tool", failedRows],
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

const pair = "mcp/mcp/call/call";
const held: [
  label: string,
  before: string,
  during: string,
  after: string,
  runs: number,
  error?: string,
  env?: Record<string, string>,
][] = [
  ["a start and its call", pair, "mcp/call", "", 3],
  ["a call before its start", pair, "call/mcp", "", 3],
  ["a call without starts", "call/call", "call", "", 3],
  ["two calls", pair, "mcp/mcp/call/call", "", 4],
  ["a start whose call follows the results", pair, "mcp", "~20/call", 3],
  ["a call with another ID", pair, "mcp:s2=2/call:cb=2", "", 3],
  ["a listing of the whole step", pair, "mcp/list:3/call", "", 3],
  [
    "a listing of the late call only",
    pair,
    "mcp/list:1",
    "",
    2,
    "parked/late-batch; count-exceeded; ",
  ],
  ["a listing before the start", pair, "list:3/mcp/call", "", 3],
  ["the end of the step", pair, "mcp/usage/end/call", "", 3],
  ["the next step", `step/${pair}`, "usage/end/step/mcp/call", "", 3],
  ["an empty next step", `step/${pair}`, "usage/end/step", "end/mcp/call", 3],
  [
    "a dispatch after a finished plan",
    `${split(2)}/${pair}`,
    "mcp/list:3/call",
    "",
    3,
  ],
  [
    "a call before the listing of that dispatch",
    `${split(2)}/${pair}`,
    "mcp/call",
    "",
    2,
    "parked/late-call; count-exceeded; ",
  ],
  [
    "that dispatch without a listing",
    `${split(2)}/${pair}`,
    "mcp",
    "&/finish",
    2,
    "count-exceeded; listed=2, started=3, captured=2; ",
  ],
  [
    "a start after a complete dispatch",
    `step/${dispatch(2, 2)}/call/call`,
    "mcp",
    "",
    2,
    "parked/late-marker; count-exceeded; ",
  ],
  [
    "a start in a skipped step",
    `step/${pair}`,
    "usage/end/step:2/mcp",
    "",
    2,
    "parked/late-batch; step-boundary; ",
  ],
  [
    "a call without a start in the next step",
    `step/${pair}`,
    "usage/end/step/call",
    "",
    2,
    "missing-marker; listed=none, started=0, captured=1; events=step/mcp/mcp/call/call; late=usage/end/step/call; ",
  ],
  [
    "a handed-off start in the next step",
    `step/${pair}`,
    "usage/end/step/mcp:1",
    "",
    2,
    "parked/late-marker; missing-callbacks; listed=none, started=1, captured=0; events=step/mcp/mcp/call/call; late=usage/end/step/mcp; ",
  ],
  [
    "a start that nothing follows",
    pair,
    "mcp",
    "&/stay",
    2,
    "missing-callbacks; listed=none, started=3, captured=2; events=mcp/mcp/call/call; late=mcp; models=missing, paired=no; mcp-wait=yes; wait-end=deadline",
  ],
  [
    "a listing that nothing follows",
    pair,
    "list:3",
    "&/stay",
    2,
    "missing-callbacks; listed=3, started=2, captured=2; events=mcp/mcp/call/call; late=list:3; models=missing, paired=yes; wait-end=deadline",
  ],
  [
    "a start completed without a call",
    pair,
    "mcp/done:2",
    "&/stay",
    2,
    "missing-callbacks; ",
  ],
  [
    "a start in the next step that nothing follows",
    `step/${pair}`,
    "usage/end/step/mcp",
    "&/stay",
    2,
    "missing-callbacks; listed=none, started=1, captured=0; events=step/mcp/mcp/call/call; late=usage/end/step/mcp; models=missing, paired=no; mcp-wait=yes; wait-end=deadline",
  ],
  [
    "a call whose step closes",
    `step/${pair}`,
    "mcp/call/usage/end",
    "step/done:0/done:1",
    3,
  ],
  [
    "a call after its step closed",
    `step/${pair}`,
    "mcp/usage/end/call",
    "step/done:0/done:1",
    3,
  ],
  [
    "a call whose next step opens first",
    `step/${pair}`,
    "mcp/call/usage/end/step",
    "done:0/done:1",
    3,
  ],
  [
    "a listed call whose step closes",
    `step/${pair}`,
    "list:3/mcp/call/usage/end/step",
    "done:0/done:1",
    3,
  ],
  [
    "a call that follows into the next step",
    `step/${pair}`,
    "mcp/usage/end",
    "step/done:0/done:1/call",
    3,
  ],
  [
    "a call in each of two steps",
    `step/${pair}`,
    "mcp/call/usage/end/step/mcp/call",
    "",
    4,
  ],
  [
    "a call of a closed step and a lone start",
    `step/${pair}`,
    "mcp/call/usage/end/step/mcp",
    "&/stay",
    2,
    "missing-callbacks; listed=none, started=1, captured=0; ",
  ],
  ["crossed starts and calls", pair, "mcp:2/call:3/mcp:3/call:2", "", 4],
  [
    "a call without a start after an empty next step",
    `step/${pair}`,
    "usage/end/step",
    "&/call",
    3,
  ],
  [
    "a next step after calls without starts",
    "step/call/call",
    "usage/end/step",
    "",
    2,
    "parked/late-batch; missing-marker; ",
  ],
  [
    "a listing after a call followed into the next step",
    `step/${pair}`,
    "mcp/usage/end/step/list:4/mcp:3/call:3/call:2",
    "",
    2,
    "parked/late-batch; listing-conflict; listed=none, started=3, captured=2; changed=4; ",
  ],
  [
    "that listing after the results",
    `step/${pair}`,
    "mcp/usage/end",
    "&/step/list:4/mcp@b/call:3/call:2",
    2,
    "listing-conflict; listed=none, ",
  ],
  [
    "a delayed call beside a held one",
    `step/${pair}`,
    "mcp/call/usage/end/step",
    "returned/mcp/~350/call",
    4,
    ,
    { MCP_WAIT_MS: "1500" },
  ],
  [
    "crossed pairs that end after the results",
    pair,
    "mcp:2/call:3",
    "~60/mcp:3/call:2",
    4,
  ],
  ["a late call of the next batch", pair, "mcp/call", "&/mcp/call", 4],
  [
    "a listing that needs another call",
    pair,
    "mcp/list:4/call",
    "",
    2,
    "missing-callbacks",
  ],
  [
    "a call with wrong arguments",
    pair,
    "mcp:2=9/call:2",
    "",
    2,
    "unverified-tools",
  ],
  ["a start without a call", pair, "mcp", "&/finish", 2, "missing-callbacks"],
  [
    "a start of a handed-off call",
    pair,
    "mcp:1",
    "",
    2,
    "parked/late-marker; listed=none, started=2, captured=2; events=mcp/mcp/call/call; late=mcp; models=missing, paired=yes",
  ],
  ["a handed-off call", pair, "call:1", "", 2, "parked/late-call; "],
  ["a call without an ID", pair, "call:?=2", "", 2, "parked/late-call; "],
  [
    "a start after calls without starts",
    "call/call",
    "mcp",
    "",
    2,
    "parked/late-marker; ",
  ],
  ["a shell start", pair, "start", "", 2, "parked/late-marker; "],
  [
    "a shell start after many events",
    pair,
    `${wide("done", 20).slice(1)}/start`,
    "",
    2,
    `events=mcp/mcp/call/call; late=${wide("done", 15).slice(1)}/...; `,
  ],
  [
    "another provider's start",
    pair,
    "mcp!other",
    "",
    2,
    "parked/late-marker; ",
  ],
  [
    "a listing after a plan without a model-call ID",
    `step/list:2/usage:/end/step/${pair}`,
    "list:2",
    "",
    2,
    "parked/late-batch; unverified-tools; ",
  ],
  ["a listing below the batch", pair, "list:1", "", 2, "parked/late-batch; "],
  [
    "a changed listing",
    `step/list:2/${pair}`,
    "list:3",
    "",
    2,
    "parked/late-batch; ",
  ],
  [
    "a repeated held call",
    pair,
    "mcp/call:2/call:2",
    "",
    2,
    "parked/late-call; ",
  ],
  [
    "an unknown tool",
    pair,
    "mcp*:x/failed*:x",
    "",
    2,
    "missing-callbacks; listed=none, started=3, captured=2; ",
  ],
  [
    "an unknown tool and a call in the step of the batch",
    "step/mcp/call",
    "mcp/mcp*:x/list:3/call/failed*:x",
    "",
    1,
    "missing-callbacks; listed=3, started=3, captured=2; ",
  ],
  [
    "an unknown tool with text around its error",
    `step/${pair}`,
    "usage/end/step/mcp*:x",
    "~25/text/failed*:x/usage:b/end/step/text",
    2,
    "missing-callbacks; ",
  ],
  [
    "an unknown tool and a repeated start",
    `step/${pair}`,
    "usage/end/step/mcp:2/mcp*:x/call:2",
    "~20/failed*:x/usage:b/end/step/mcp:2/call:cb=2",
    2,
    "unverified-tools; ",
  ],
  [
    "an unknown tool and calls crossed over two steps",
    `step/${pair}`,
    "usage/end/step/mcp:2@b/mcp:4@b/mcp*:x@b/failed*:x@b/call:3/usage:b/end",
    "step/mcp:3@c/call:2/call:4",
    2,
    "missing-callbacks; ",
  ],
  [
    "an unknown tool in a step that ends during execution",
    `step/list:2/${pair}`,
    "usage/end",
    "returned/mcp:2/mcp*:x/list:2/call:2/failed*:x",
    2,
    "missing-callbacks; ",
  ],
  [
    "an unknown tool in a step that starts during execution",
    `step/${pair}`,
    "usage/end/step",
    "returned/mcp:2/mcp*:x/list:2/call:2/failed*:x",
    2,
    "missing-callbacks; ",
  ],
  [
    "an unknown tool that never fails",
    pair,
    "mcp*:x",
    "&/stay",
    2,
    "missing-callbacks; listed=none, started=3, captured=2; ",
  ],
  [
    "a call over the Run limit",
    pair,
    "mcp/call",
    "",
    2,
    "parked/capacity; missing-callbacks; listed=none, ",
    { MAX_CALLS: "2", ROLLOVER_AT: "2", MAX_ROLLOVERS: "0" },
  ],
  [
    "more calls than the Run has left",
    pair,
    "mcp/mcp/mcp/call/call/call",
    "",
    2,
    "parked/capacity; missing-callbacks; listed=none, ",
    { MAX_CALLS: "4", ROLLOVER_AT: "4", MAX_ROLLOVERS: "0" },
  ],
];
describe("late while Pi executes", () => {
  it.each(held)(
    "%s",
    async (_label, before, during, after, runs, error, env = {}) => {
      const settings = Object.fromEntries(
        Object.entries(env).map(([k, v]) => [`PI_CURSOR_SDK_${k}`, v]),
      );
      const late = gate();
      await observeWithPi(
        {
          wait: (turn) =>
            turn.play(
              `${before}/late/${during}/open${after && `/${after}`}`.replaceAll(
                "//",
                "/",
              ),
              {
                late: () => {
                  turn.batchComplete = true;
                  return late.reached;
                },
                open: late.open,
                stay: never,
                text: () => turn.text("text"),
                returned: async () => {
                  while (!turn.returned.length) await nextTurn();
                },
              },
            ),
        },
        {
          env: { PI_CURSOR_SDK_MCP_WAIT_MS: "300", ...settings },
          parkLoop: createParkLoop(env.MAX_ROLLOVERS ? 0 : undefined),
          execute: (n) => (n === 0 ? late.pass() : "ok"),
        },
        ({ sdk, last, executed, usages }) => {
          expect(sorted(executed)).toEqual(range(runs));
          expect(sdk.count("send")).toBe(1);
          expect(last.stopReason).toBe(error ? "error" : "stop");
          if (!error) expect(sorted(sdk.returned())).toEqual(range(runs));
          else {
            expect(last.errorMessage).toContain(error);
            if (error.startsWith("unverified-tools"))
              expect(usages[0]![1].failure?.category).toBe("ambiguous-handoff");
            expect(piRetries(last.errorMessage)).toBe(false);
          }
        },
      );
    },
  );

  it.each([
    ["a start", "mcp/call:cb=0/&/step/mcp:0/call:cc=0", [0], "marker"],
    [
      "a start and its call",
      "mcp/call:cb=0/&/step/mcp:0/call:0",
      [0],
      "marker",
    ],
    [
      "a start beside a new call",
      "mcp/call:cb=0/&/step/mcp:1/call:1/mcp:0/call:cc=0",
      [0],
      "marker",
    ],
    [
      "a start with the ID of a callback",
      "mcp/call:cb=0/&/step/mcp:cb=0/call:cc=0",
      [0],
      "marker",
    ],
    ["a callback", "mcp/call:cb=0/&/step/call:0", [0], "call"],
    [
      "a start from two batches before",
      "mcp/call/&/step/mcp/call/&/step/mcp:0/call:cc=0",
      [0, 1],
      "marker",
    ],
    [
      "a start held during execution",
      "mcp/call/late/usage/end/step/mcp/call/usage/end/open/returned/step/mcp:1/call:cb=1",
      [0],
      "marker",
    ],
    [
      "a callback ID as a start in an unfinished step",
      "mcp/call:cb=0/late/list:2/open/returned/mcp:cb=0/call:cc=0",
      [0],
      "marker",
    ],
    [
      "a start ID as a callback in an unfinished step",
      "mcp/call:cb=0/late/list:2/open/returned/mcp:b=0/call:0",
      [0],
      "call",
    ],
    [
      "a start ID as a callback beside a held call",
      "mcp/call:cb=0/late/mcp/call/open/returned/mcp:b=0/call:0",
      [0],
      "call",
    ],
  ])(
    "stops when %s repeats after the results",
    async (_label, events, runs, reason) => {
      const late = gate();
      await observeWithPi(
        {
          wait: (turn) =>
            turn.play(`step/${events}`, {
              late: () => {
                turn.batchComplete = true;
                return late.reached;
              },
              open: late.open,
              returned: async () => {
                while (!turn.returned.length) await nextTurn();
              },
            }),
        },
        {
          execute: () => (events.includes("late") ? late.pass() : "ok"),
        },
        ({ sdk, last, executed }) => {
          expect(executed).toEqual(runs);
          expect(sdk.count("send")).toBe(1);
          expect(last.stopReason).toBe("error");
          expect(last.errorMessage).toContain(`/ late-${reason})`);
          expect(piRetries(last.errorMessage)).toBe(false);
        },
      );
    },
  );

  it("names the repeat when it also exceeds the Run limit", () =>
    observeWithPi(
      { wait: (turn) => turn.play("step/mcp/call/&/step/mcp:0/call:cc=0") },
      {
        env: {
          PI_CURSOR_SDK_MAX_CALLS: "1",
          PI_CURSOR_SDK_MAX_ROLLOVERS: "0",
        },
      },
      ({ last, executed }) => {
        expect(executed).toEqual([0]);
        expect(last.errorMessage).toContain("/ late-marker)");
      },
    ));

  it("counts a repeated start once while its step is unfinished", async () => {
    const late = gate();
    await observeWithPi(
      {
        wait: (turn) =>
          turn.play("step/mcp/call/late/mcp/open/returned/mcp:0/call", {
            late: () => {
              turn.batchComplete = true;
              return late.reached;
            },
            open: late.open,
            returned: async () => {
              while (!turn.returned.length) await nextTurn();
            },
          }),
      },
      { execute: (n) => (n ? "ok" : late.pass()) },
      ({ last, executed }) => {
        expect(executed).toEqual([0, 1]);
        expect(last.stopReason).toBe("stop");
      },
    );
  });

  it("runs the same operation again under a new ID", () =>
    observeWithPi(
      {
        wait: (turn) =>
          turn.play("step/mcp:a=0/call:cb=0/&/step/mcp:b=0/call:cc=0"),
      },
      {},
      ({ last, executed }) => {
        expect(executed).toEqual([0, 0]);
        expect(last.stopReason).toBe("stop");
      },
    ));

  const replaced = ["send", "cancel", "dispose", "send", "dispose"];
  it.each<[string, string[], string, ((session: AgentSession) => unknown)?]>([
    ["a rollover", replaced, "stop"],
    ["a steer", replaced, "stop", (session) => session.steer("adjust course")],
    [
      "an abort",
      ["send", "cancel", "dispose"],
      "aborted",
      (session) => void session.abort(),
    ],
  ])("never runs a held call after %s", async (_, log, stopReason, during) => {
    const late = gate();
    let session: AgentSession;
    let held: Promise<unknown> | undefined;
    await observeWithPi(
      {
        wait: async (turn) => {
          if (turn.n) return { result: "fresh answer" };
          await turn.play(`${pair}/late/mcp/hold`, {
            late: () => {
              turn.batchComplete = true;
              return late.reached;
            },
            hold() {
              held = turn.call("observe", { n: 2 }, "id-2");
              late.open();
            },
          });
        },
      },
      {
        env: { PI_CURSOR_SDK_ROLLOVER_AT: during ? undefined : "2" },
        prepare: (created) => (session = created),
        async execute(n) {
          if (n) return "ok";
          await late.pass();
          await during?.(session);
          return "ok";
        },
      },
      async ({ sdk, last, executed }) => {
        expect(executed).toEqual([0, 1]);
        expect(sdk.returned()).toEqual([]);
        await expect(held).rejects.toThrow("Execution delegated to Pi");
        expect(sdk.log).toEqual(log);
        expect(last.stopReason).toBe(stopReason);
      },
    );
  });
});

it.each([
  [
    "text before and after it",
    "step/A/mcp*:x/list:1/failed*:x/usage/end/step/B/usage:b/end",
    "B",
    ["AB"],
  ],
  ["no text after it", "step/A/mcp*:x/list:1/failed*:x/usage/end", "A", ["A"]],
  [
    "text around two of them",
    `step/A/mcp*:x/list:1/failed*:x/usage/end/step/B/mcp*:y/list:1/failed*:y/usage:b/end/step/C/usage:c/end`,
    "C",
    ["ABC"],
  ],
  [
    "two of them after the text",
    `step/A/mcp*:x/mcp*:y/list:2/failed*:x/failed*:y/usage/end/step/B/usage:b/end`,
    "B",
    ["AB"],
  ],
  [
    "text after a result",
    "step/mcp:0/list:1/call/&/usage/end/step/A/mcp*:x/list:1/failed*:x/usage:b/end/step/B/usage:c/end",
    "B",
    ["", "AB"],
  ],
  [
    "text in several parts",
    "step/A/mcp*:x/list:1/failed*:x/usage/end/step/B/C/usage:b/end",
    "BC",
    ["ABC"],
  ],
  [
    "a call between the texts",
    "step/A/mcp*:x/list:1/failed*:x/usage/end/step/B/mcp:0/list:1/call/&/usage:b/end/step/C/usage:c/end",
    "C",
    ["AB", "C"],
  ],
  [
    "thinking between the texts",
    "step/A/mcp*:x/list:1/failed*:x/usage/end/step/B/think/C/usage:b/end",
    "C",
    ["ABC"],
  ],
  ["thinking without a tool", "step/A/think/B/usage/end", "B", ["AB"]],
  ["a user message before the first text", "step/user/A/usage/end", "A", ["A"]],
  [
    "a blank text and a user message before the first text",
    "step/blank/user/A/usage/end",
    "A",
    [" A"],
  ],
  [
    "a user message between the texts",
    "step/A/user/B/usage/end",
    "B",
    ["A\n\nB"],
  ],
  [
    "thinking after the last text",
    "step/A/think/B/think/usage/end",
    "B",
    ["AB"],
  ],
  [
    "an empty text at the end",
    "step/A/think/B/think/empty/usage/end",
    "",
    ["AB"],
  ],
  [
    "thinking before a user message",
    "step/A/think/user/B/usage/end",
    "B",
    ["A\n\nB"],
  ],
  [
    "only thinking after a result",
    "step/A/mcp:0/list:1/call/&/done:0/usage/end/step/think/usage:b/end",
    "A",
    ["A", ""],
  ],
  [
    "only thinking after a result and an unknown tool",
    "step/A/mcp:0/mcp*:x/list:2/call/failed*:x/&/done:0/usage/end/step/think/usage:b/end",
    "A",
    ["A", ""],
  ],
  [
    "nothing after two results",
    "step/A/mcp:0/list:1/call/&/done:0/usage/end/step/mcp:1/list:1/call/&/done:1/usage:b/end/step/usage:c/end",
    "A",
    ["A", "", ""],
  ],
  [
    "the same text after a result",
    "step/A/mcp:0/list:1/call/&/done:0/usage/end/step/A/usage:b/end",
    "A",
    ["A", "A"],
  ],
  [
    "a text whose end arrived while a call waited",
    "step/A/mcp:0/list:1/call/B/&/done:0/usage/end/step/think/usage:b/end",
    "AB",
    ["A", "AB"],
  ],
  [
    "nothing after text that thinking split",
    "step/A/think/B/mcp:0/list:1/call/&/done:0/usage/end/step/think/usage:b/end",
    "B",
    ["AB", ""],
  ],
  [
    "nothing after text that a user message split",
    "step/A/user/B/mcp:0/list:1/call/&/done:0/usage/end/step/think/usage:b/end",
    "B",
    ["A\n\nB", ""],
  ],
  [
    "text that starts like an earlier one while a call waited",
    "step/A/mcp:0/list:1/call/think/A/B/&/done:0/usage/end/step/think/usage:b/end",
    "AB",
    ["A", "AB"],
  ],
  [
    "a longer text that starts like the one before the result",
    "step/A/mcp:0/list:1/call/&/done:0/usage/end/step/A/B/usage:b/end",
    "AB",
    ["A", "AB"],
  ],
  [
    "nothing after the second of two texts",
    "step/A/mcp:0/list:1/call/&/done:0/usage/end/step/B/mcp:1/list:1/call/&/done:1/usage:b/end/step/usage:c/end",
    "B",
    ["A", "B", ""],
  ],
  [
    "nothing after a text in several parts",
    "step/think/A/B/mcp:0/list:1/call/&/done:0/usage/end/step/think/usage:b/end",
    "AB",
    ["AB", ""],
  ],
  [
    "text that only the result contains",
    "step/A/mcp:0/list:1/call/&/done:0/usage/end/step/think/usage:b/end",
    "B",
    ["A", "B"],
  ],
])("keeps the whole reply: %s", async (_, trail, result, texts) => {
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play(trail, {
          ...Object.fromEntries(
            ["A", "B", "C"].map((t) => [t, () => turn.text(t)]),
          ),
          think: () => turn.think("hm"),
          blank: () => turn.text(" "),
          empty: () => turn.text(""),
          user: () => turn.delta(appended),
        });
        return { result };
      },
    },
    {},
    async ({ session, last }) => {
      expect(last.errorMessage).toBeUndefined();
      expect(replies(session)).toEqual(texts);
    },
  );
});

it.each([
  ["call", `${alone("x")}/step/mcp:0/call:x=0`],
  ["start", `${alone("x")}/step/mcp:x=0/call`],
  ["repeated unknown tool", `${alone("x")}/${alone("x")}/step`],
])("stops a %s that reuses the ID of an unknown tool", async (_, trail) => {
  await observeWithPi(
    { wait: (turn) => turn.play(trail) },
    {},
    ({ sdk, last, executed }) => {
      expect(executed).toEqual([]);
      expect(sdk.count("send")).toBe(1);
      expect(sdk.count("cancel")).toBe(1);
      expect(last.stopReason).toBe("error");
      expect(last.errorMessage).toContain("continuation invalidated");
    },
  );
});

it.each([
  ["call", "step/call:0"],
  ["start", "step/mcp:0/call:cb=0"],
])("stops an unknown tool with the ID of an earlier %s", async (_, first) => {
  await observeWithPi(
    {
      wait: (turn) =>
        turn.play(
          `${first}/&/usage/end/step/mcp*:0/failed*:0/mcp:1/list:2/call:1`,
        ),
    },
    {},
    ({ sdk, last, executed }) => {
      expect(executed).toEqual([0]);
      expect(sdk.count("send")).toBe(1);
      expect(last.stopReason).toBe("error");
      expect(last.errorMessage).toContain("late-marker");
    },
  );
});

const overloaded = {
  status: "error" as const,
  error: { code: "RESOURCE_EXHAUSTED", message: "High Load" },
};
const disagreed = "Cursor final text disagreed with streamed text.";
it.each<[string, string, string, string[], string?]>([
  ["at the end", "step/A/lost", "A-", ["A-"]],
  ["as the only text", "step/lost", "-", ["-"]],
  ["after a result", `${settled}/step/lost`, "-", ["A", "-"]],
  [
    "before the last result",
    "step/A/lost/mcp:0/list:1/call/&/done:0/step/think",
    "A-",
    ["A", "A-"],
  ],
  [
    "before text that arrives while a call waits",
    "step/A/lost/mcp:0/list:1/call/B/&/done:0/step/think",
    "A-B",
    ["A", "A-B"],
  ],
  ["twice at the end", "step/A/lost/lost", "A--", ["A--"]],
  ["before thinking", "step/A/lost/think", "A-", ["A-"]],
  [
    "before a result",
    "step/lost/mcp:0/list:1/call/&/done:0/step/A",
    "A",
    ["", "A"],
  ],
  ["inside a text", "step/A/lost/B", "A-B", ["AB"], disagreed],
  ["in two texts", "step/A/lost/think/lost", "-", ["A"], disagreed],
  [
    "in two texts after a user message",
    "step/A/lost/user/lost",
    "-",
    ["A"],
    disagreed,
  ],
  ["in a repeated text", "step/A/think/lost/B", "-B", ["AB"], disagreed],
  [
    "inside a text after a result",
    `${settled}/step/B/lost/C`,
    "B-C",
    ["A", "BC"],
    disagreed,
  ],
  ["in thinking after a result", `${settled}/step/lostThought`, "A", ["A", ""]],
  ["in later thinking", "step/A/think/lostThought/B", "B", ["AB"]],
])("keeps text if a hook fails %s", async (_, trail, result, texts, error) => {
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play(trail, {
          ...Object.fromEntries(
            ["A", "B", "C"].map((t) => [t, () => turn.text(t)]),
          ),
          think: () => turn.think("hm"),
          user: () => turn.delta(appended),
          lost: () => expect(turn.text("-")).rejects.toThrow("hook failed"),
          lostThought: () =>
            expect(turn.think("-")).rejects.toThrow("hook failed"),
        });
        return { result };
      },
    },
    {
      prepare({ agent }) {
        const stream = agent.streamFunction;
        agent.streamFunction = (model, context, options) =>
          stream(model, context, {
            ...options,
            onProviderStreamEvent(event) {
              if ((event as { text?: string }).text?.trim() === "-")
                throw new Error("hook failed");
            },
          });
      },
    },
    ({ session, last }) => {
      expect(last.errorMessage).toBe(error);
      expect(replies(session)).toEqual(texts);
    },
  );
});

const waiting = "step/A/mcp:0/list:1/call";
it.each<[string, string, string, string[], string?]>([
  ["a new text follows", "B/&/done:0/usage/end/step/C", "C", ["A", "AB\n\nC"]],
  ["the text goes on", "B/&/C/done:0", "ABC", ["A", "ABC"]],
  ["it goes on like it began", "B/&/A/done:0", "ABA", ["A", "ABA"]],
  ["nothing follows", "B/&/done:0/step/think", "AB", ["A", "AB"]],
  ["thinking is between", "think/B/&/done:0/step/C", "C", ["A", "B\n\nC"]],
  ["thinking follows", "B/think/C/&/done:0/step/D", "D", ["A", "AB\n\nC\n\nD"]],
  ["thinking is last", "B/think/&/done:0/step/C", "C", ["A", "AB\n\nC"]],
  ["it has parts", "B/C/&/done:0/step/D", "D", ["A", "ABC\n\nD"]],
  [
    "its first part is blank",
    "blank/B/&/done:0/step/C",
    "C",
    ["A", "A B\n\nC"],
  ],
  ["it is blank", "blank/&/done:0/step/C", "C", ["A", "C"]],
  ["it is blank and last", "blank/&/done:0/step/think", "A ", ["A", "A "]],
  [
    "another call follows",
    "B/&/done:0/usage/end/step/mcp:1/list:1/call/&/done:1/step/C",
    "C",
    ["A", "AB", "C"],
  ],
  [
    "another call and nothing else follow",
    "B/&/done:0/usage/end/step/mcp:1/list:1/call/&/done:1/step",
    "AB",
    ["A", "AB", ""],
  ],
  [
    "another call follows before the first completes",
    "B/&/mcp:1/list:1/call/C/&/done:0/done:1/step/D",
    "D",
    ["A", "AB", "ABC\n\nD"],
  ],
  [
    "it arrives at two calls",
    "B/&/done:0/usage/end/step/mcp:1/list:1/call/C/&/done:1/step/D",
    "D",
    ["A", "AB", "C\n\nD"],
  ],
  [
    "a user message follows",
    "B/&/done:0/usage/end/step/C/user/D",
    "D",
    ["A", "AB\n\nC\n\nD"],
  ],
  [
    "thinking and a blank text come first",
    "think/blank/&/done:0/step/C",
    "C",
    ["A", " C"],
  ],
  [
    "a blank text is last",
    "B/think/blank/&/done:0/step/think",
    " ",
    ["A", "AB\n\n "],
  ],
  ["it is empty", "empty/&/done:0/step/C/think/D", "D", ["A", "CD"]],
  ["only thinking arrives", "think/&/done:0/step/C/think/D", "D", ["A", "CD"]],
  [
    "the answer has thinking inside",
    "B/&/done:0/step/C/think/D",
    "D",
    ["A", "AB\n\nCD"],
  ],
  [
    "the answer goes on with it and has a tool inside",
    "B/&/C/done:0/step/D",
    "D",
    ["A", "ABCD"],
  ],
  [
    "the answer goes on with a blank one and has thinking inside",
    "think/blank/&/C/think/D/done:0",
    "D",
    ["A", " CD"],
  ],
  [
    "the answer starts with a blank text and has thinking inside",
    "B/think/&/blank/think/C/think/D/done:0",
    "D",
    ["A", "AB\n\n \n\nCD"],
  ],
  [
    "a user message splits the answer that goes on with it",
    "B/&/C/user/D/done:0",
    "D",
    ["A", "ABC\n\nD"],
  ],
  [
    "the next answer goes on before its tool completes",
    "B/&/done:0/usage/end/step/C/mcp:1/list:1/call/&/D/done:1",
    "CD",
    ["A", "AB\n\nC", "D"],
    disagreed,
  ],
])(
  "keeps text that arrives while a call waits if %s",
  async (_, trail, result, texts, error) => {
    await observeWithPi(
      {
        wait: async (turn) => {
          await turn.play(`${waiting}/${trail}`, {
            ...Object.fromEntries(
              ["A", "B", "C", "D"].map((t) => [t, () => turn.text(t)]),
            ),
            blank: () => turn.text(" "),
            empty: () => turn.text(""),
            think: () => turn.think("hm"),
            user: () => turn.delta(appended),
          });
          return { result };
        },
      },
      {},
      ({ session, last }) => {
        expect(last.errorMessage).toBe(error);
        expect(replies(session)).toEqual(texts);
        if (!error)
          expect(session.getLastAssistantText() ?? "").toBe(
            texts.at(-1)!.trim(),
          );
      },
    );
  },
);

it("shows held output in order before it returns the results", async () => {
  const seen: string[] = [];
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play(
          "step/mcp:0/call/started/A/mcp:1/call/think/thought/think/B/finished/&/done:0/done:1",
          {
            A: () => turn.text("A"),
            B: () => turn.text("B"),
            think: () => turn.think("hm"),
            thought: () =>
              turn.delta({ type: "thinking-completed", thinkingDurationMs: 1 }),
            started: () => {
              turn.batchComplete = true;
              return started.promise;
            },
            finished: () => finished.resolve(),
          },
        );
        return { result: "B" };
      },
    },
    {
      prepare({ agent }) {
        const stream = agent.streamFunction;
        agent.streamFunction = (model, context, options) =>
          stream(model, context, {
            ...options,
            async onProviderStreamEvent(event) {
              const { type, text } = event as { type: string; text?: string };
              if (!text) return;
              await delay(5);
              seen.push(`${type} ${text}`);
            },
          });
      },
      execute: async (n) => {
        seen.push(`execute ${n}`);
        started.resolve();
        await finished.promise;
        return "";
      },
    },
    ({ session, last }) => {
      expect(last.errorMessage).toBeUndefined();
      expect(seen).toEqual([
        "execute 0",
        "text-delta A",
        "thinking-delta hm",
        "thinking-delta hm",
        "text-delta \n\nB",
        "execute 1",
      ]);
      const content = session.messages.flatMap((m) =>
        m.role === "assistant" ? [m.content.map(({ type }) => type)] : [],
      );
      expect(content).toEqual([
        ["toolCall"],
        ["text", "thinking", "thinking", "text", "toolCall"],
        [],
      ]);
    },
  );
});

it("keeps text that arrives at any moment while held text is shown", async () => {
  for (const ticks of range(40)) {
    const sent = Promise.withResolvers<void>();
    let run: Turn;
    await observeWithPi(
      {
        wait: async (turn) => {
          run = turn;
          await turn.play("step/mcp:0/list:1/call/B/&/sent/done:0/step/D", {
            B: () => turn.text("B"),
            D: () => turn.text("D"),
            sent: () => sent.promise,
          });
          return { result: "D" };
        },
      },
      {
        prepare({ agent }) {
          const stream = agent.streamFunction;
          agent.streamFunction = (model, context, options) =>
            stream(model, context, {
              ...options,
              onProviderStreamEvent(event) {
                if ((event as { text?: string }).text !== "B") return;
                void (async () => {
                  for (const _ of range(ticks)) await Promise.resolve();
                  sent.resolve(run.text("C"));
                })();
              },
            });
        },
      },
      ({ session, last }) => {
        expect(last.errorMessage).toBeUndefined();
        const texts = replies(session).map((t) => t.replace("\n\n", ""));
        expect(texts).toEqual(["", "BCD"]);
      },
    );
  }
});

it("starts no hook for held text after the Run failed at any moment", async () => {
  for (const ticks of range(40)) {
    let run: Turn;
    const failed = Promise.withResolvers<Partial<RunResult>>();
    const states: string[] = [];
    await observeWithPi(
      {
        wait: async (turn) => {
          run = turn;
          const played = turn.play("step/mcp:0/list:1/call/B/C/&", {
            B: () => turn.text("B"),
            C: () => turn.text("C"),
          });
          await Promise.race([played, failed.promise]);
          return failed.promise;
        },
      },
      {
        prepare({ agent }) {
          const stream = agent.streamFunction;
          agent.streamFunction = (model, context, options) =>
            stream(model, context, {
              ...options,
              onProviderStreamEvent(event) {
                const { text } = event as { text?: string };
                if (!text) return;
                states.push(run.status);
                if (text !== "B") return;
                void (async () => {
                  for (const _ of range(ticks)) await Promise.resolve();
                  run.status = "error";
                  setTimeout(failed.resolve, 5, overloaded);
                })();
              },
            });
        },
      },
      ({ last }) => {
        expect(last.errorMessage).toContain("high-load");
        expect(new Set(states)).toEqual(new Set(["running"]));
      },
    );
  }
});

it.each([
  ["a hook fails", "error", "stream-hook"],
  ["the user aborts", "aborted", ""],
  ["a call repeats", "error", "late-call"],
  ["the Run ends", "error", "tool-handoff / sdk"],
  ["the Run fails", "error", "high-load"],
  ["the Run fails and reports it later", "error", "high-load"],
])(
  "keeps the results if %s while held text is shown",
  async (event, stop, message) => {
    let run: Turn;
    const failed = Promise.withResolvers<Partial<RunResult>>();
    await observeWithPi(
      {
        wait: async (turn) => {
          run = turn;
          const played = turn.play("step/A/mcp:0/list:1/call/B/&", {
            A: () => turn.text("A"),
            B: () => turn.text("B"),
          });
          return Promise.race([played, failed.promise]);
        },
      },
      {
        prepare({ agent }) {
          const stream = agent.streamFunction;
          agent.streamFunction = (model, context, options) =>
            stream(model, context, {
              ...options,
              onProviderStreamEvent(data) {
                if ((data as { text?: string }).text !== "AB") return;
                if (event === "a hook fails") throw new Error("hook failed");
                if (event === "a call repeats")
                  void run.call("observe", { n: 0 }, "id-0");
                if (event === "the Run ends") run.status = "finished";
                if (event === "the Run fails and reports it later") {
                  run.status = "error";
                  setTimeout(failed.resolve, 30, overloaded);
                }
                if (event === "the Run fails") failed.resolve(overloaded);
                else if (event === "the user aborts") agent.abort();
                else return;
                return never();
              },
            });
        },
      },
      ({ sdk, last, executed }) => {
        expect(executed).toEqual([0]);
        expect(sdk.count("send")).toBe(1);
        expect(sdk.returned()).toEqual([]);
        expect(last.stopReason).toBe(stop);
        expect(last.errorMessage).toContain(message);
      },
    );
  },
);

it("leaves an answer as it is if only an unknown tool ended while a call waits", async () => {
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play(
          "step/mcp:0/mcp*:x/list:2/call/failed*:x/&/done:0/usage/end/step/A/think/B",
          {
            A: () => turn.text('{"id":"account-'),
            think: () => turn.think("hm"),
            B: () => turn.text('42"}'),
          },
        );
        return { result: '42"}' };
      },
    },
    {},
    ({ session, last, executed }) => {
      expect(executed).toEqual([0]);
      expect(last.errorMessage).toBeUndefined();
      expect(session.getLastAssistantText()).toBe('{"id":"account-42"}');
    },
  );
});

it.each([
  ["failed", [""]],
  ["failed but has not reported why", ["B"]],
])("shows no more held text after the Run %s", async (state, shown) => {
  let run: Turn;
  const failed = Promise.withResolvers<Partial<RunResult>>();
  const hook = Promise.withResolvers<void>();
  const seen: string[] = [];
  await observeWithPi(
    {
      wait: async (turn) => {
        run = turn;
        const played = turn.play("step/mcp:0/list:1/call/B/C/&", {
          B: () => turn.text("B"),
          C: () => turn.text("C"),
        });
        return Promise.race([played, failed.promise]);
      },
      async dispose() {
        hook.resolve();
        await delay(20);
      },
    },
    {
      prepare({ agent }) {
        const stream = agent.streamFunction;
        agent.streamFunction = (model, context, options) =>
          stream(model, context, {
            ...options,
            onProviderStreamEvent(event) {
              const { text } = event as { text?: string };
              if (!text) return;
              seen.push(text);
              if (state === "failed") {
                failed.resolve(overloaded);
                return hook.promise;
              }
              run.status = "error";
              setTimeout(failed.resolve, 30, overloaded);
              return delay(10);
            },
          });
      },
    },
    ({ session, last }) => {
      expect(last.errorMessage).toContain("high-load");
      expect(seen).toEqual(["B"]);
      expect(replies(session)).toEqual(["", ...shown]);
    },
  );
});

it("does not count the time of a hook on held text as idle time", async () => {
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play("step/mcp:0/list:1/call/B/&/~200/done:0/step/C", {
          B: () => turn.text("B"),
          C: () => turn.text("C"),
        });
        return { result: "C" };
      },
    },
    {
      prepare({ agent }) {
        const stream = agent.streamFunction;
        agent.streamFunction = (model, context, options) =>
          stream(model, context, {
            ...options,
            timeoutMs: 300,
            onProviderStreamEvent(event) {
              if ((event as { text?: string }).text === "B") return delay(200);
            },
          });
      },
    },
    ({ session, last }) => {
      expect(last.errorMessage).toBeUndefined();
      expect(replies(session)).toEqual(["", "B\n\nC"]);
    },
  );
});

it.each(["", " "])("reports a Run that wrote only %j", async (text) => {
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play("step/A/mcp:0/list:1/call/&/done:0/usage/end/step", {
          A: () => turn.text(text),
        });
        await turn.think("hm");
        return { result: text };
      },
    },
    {},
    ({ last, executed }) => {
      expect(executed).toEqual([0]);
      expect(last.errorMessage).toBe(
        "Cursor finished without an answer or tool call.",
      );
    },
  );
});

it("stops a reply after a reused ID without a kept Run", async () => {
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play(`${alone("x")}/${alone("x")}/step`);
        await turn.text("A");
        return { result: "A" };
      },
    },
    { deps: { parkLoop: undefined } },
    ({ sdk, last }) => {
      expect(sdk.count("send")).toBe(1);
      expect(last.stopReason).toBe("error");
      expect(last.errorMessage).toContain("step-boundary; ");
    },
  );
});

it("returns each result to its own call beside an unknown tool", async () => {
  const results: Record<string, Promise<SDKCustomToolResult>> = {};
  await observeWithPi(
    {
      wait: async (turn) => {
        const call = (n: number) => () => {
          results[n] = turn.call("observe", { n }, `id-${n}`);
        };
        await turn.play("step/mcp:0/mcp*:x/mcp:1/list:3/c1/failed*:x/c0", {
          c0: call(0),
          c1: call(1),
        });
        await Promise.all(Object.values(results));
      },
    },
    { execute: (n) => `value-${n}` },
    async ({ executed }) => {
      expect(executed).toEqual([1, 0]);
      for (const n of [0, 1])
        expect(JSON.stringify(await results[n])).toContain(`value-${n}`);
    },
  );
});

it.each([
  ["a listed unknown tool", "step/mcp/mcp*:x/list:2/call/~500/failed*:x", [0]],
  ["an unlisted unknown tool", "step/mcp/mcp*:x/call/~500/failed*:x", []],
  [
    "calls crossed over two steps",
    "step/list:4/mcp:0/mcp:1/mcp*:x/call:0/call:2/~410/failed*:x/usage/end/step/mcp:2/call:1",
    [],
  ],
  [
    "a call with the ID of an unknown tool",
    `${alone("x")}/step/mcp:0/call:x=0`,
    [],
  ],
  [
    "a start with the ID of an unknown tool",
    `${alone("x")}/step/mcp:x=0/call`,
    [],
  ],
  [
    "a call repeated after its step",
    "step/mcp:0/mcp*:x/list:2/call:0/~480/failed*:x/usage/end/call:0",
    [],
  ],
  ["a Pi tool", "step/mcp/mcp/list:2/call/~500/call", []],
  [
    "a Pi tool that joins an unknown one",
    "step/mcp:0/mcp*:x/list:2/call/~290/mcp:1/failed*:x/~60/call",
    [],
  ],
  [
    "a listed Pi tool that joins an unknown one",
    "step/mcp:0/mcp*:x/list:3/call/~290/mcp:1/failed*:x/~60/call",
    [],
  ],
  [
    "a listed Pi tool after an unknown one",
    "step/mcp:0/mcp*:x/list:3/call/~290/failed*:x/~60/mcp:1/call",
    [],
  ],
])("cancel and replay with a late answer: %s", async (_, trail, runs) => {
  await observeWithPi(
    {
      wait: async (turn) => {
        if (turn.n) return { result: "fresh answer" };
        await turn.play(trail);
      },
    },
    { deps: { parkLoop: undefined } },
    async ({ sdk, last, executed }) => {
      expect(sdk.returned()).toEqual([]);
      expect(executed).toEqual(runs);
      expect(last.stopReason).toBe(runs.length ? "stop" : "error");
    },
  );
});

const mcpArgs = (toolName: string) => ({
  providerIdentifier: "custom-user-tools",
  toolName,
  args: { n: 0 },
});
describe.each([
  ["multi", {}],
  ["cancel and replay", { parkLoop: undefined }],
])("an unknown tool in %s", (_mode, deps) => {
  it.each([
    ["every field", {}, {}, [0]],
    [
      "no provider in the other start",
      { providerIdentifier: undefined },
      {},
      [],
    ],
    ["no name in the other start", { toolName: undefined }, {}, []],
    ["no arguments in the other start", { args: undefined }, {}, []],
    ["no provider in its own start", {}, { providerIdentifier: undefined }, []],
    ["no arguments in its own start", {}, { args: undefined }, [0]],
  ])("with %s", async (_label, known, unknown, runs) => {
    await observeWithPi(
      {
        wait: async (turn) => {
          if (turn.n) return { result: "fresh answer" };
          const update = (
            type: string,
            callId: string,
            args: object,
            result?: object,
          ) =>
            turn.delta(
              InteractionUpdateSchema.parse({
                type,
                callId,
                modelCallId: "tools",
                toolCall: { type: "mcp", args, ...(result && { result }) },
              }),
            );
          const lost = { ...mcpArgs("unknown"), ...unknown };
          await turn.play("step/starts/list:2/call/error", {
            starts: async () => {
              await update("tool-call-started", "id-0", {
                ...mcpArgs("observe"),
                ...known,
              });
              await update("tool-call-started", "x", lost);
            },
            error: () =>
              update("tool-call-completed", "x", lost, {
                status: "error",
                error: { message: "Tool execution error" },
              }),
          });
        },
      },
      { deps },
      async ({ last, executed }) => {
        expect(executed).toEqual(runs);
        expect(last.stopReason).toBe(runs.length ? "stop" : "error");
        if (!runs.length)
          expect(last.errorMessage).toContain("unverified-tools; ");
      },
    );
  });
});

it("accepts an SDK summary after an unknown tool", async () => {
  const summary = gate();
  await observeWithPi(
    {
      wait: async (turn) => {
        await turn.play(
          "step/mcp/list:1/call/&/usage/end/step/mcp*:x/list:1/failed*:x/usage:b/end/summary/~20/step/B/usage:c/end",
          { summary: summary.open, B: () => turn.text("B") },
        );
        return { result: "B" };
      },
      async *stream() {
        await summary.pass();
        yield { type: "summary", status: "completed" };
      },
    },
    {},
    async ({ last, executed }) => {
      expect(executed).toEqual([0]);
      expect(last.errorMessage).toBeUndefined();
      expect(last.content.at(-1)).toMatchObject({ type: "text", text: "B" });
    },
  );
});

it("counts unknown tools towards the replacement of a Run", async () => {
  await observeWithPi(
    {
      wait: async (turn) => {
        if (turn.n) return { result: "fresh answer" };
        await turn.play("step/mcp/mcp*:x/list:2/call/failed*:x");
      },
    },
    { env: { PI_CURSOR_SDK_ROLLOVER_AT: "2" } },
    async ({ sdk, last, executed }) => {
      expect(executed).toEqual([0]);
      expect(sdk.returned()).toEqual([]);
      expect(sdk.log).toEqual(["send", "cancel", "dispose", "send", "dispose"]);
      expect(last.stopReason).toBe("stop");
    },
  );
});

it("stops a Run that only calls unknown tools", async () => {
  await observeWithPi(
    {
      wait: (turn) =>
        turn.play([1, 2, 3, 4].map((n) => alone(`x${n}`)).join("/")),
    },
    {
      env: {
        PI_CURSOR_SDK_MAX_CALLS: "3",
        PI_CURSOR_SDK_ROLLOVER_AT: "3",
        PI_CURSOR_SDK_MAX_ROLLOVERS: "0",
      },
    },
    async ({ sdk, last, executed }) => {
      expect(executed).toEqual([]);
      expect(sdk.count("send")).toBe(1);
      expect(sdk.count("cancel")).toBe(1);
      expect(last.errorMessage).toContain("PI_CURSOR_SDK_MAX_CALLS=3");
      expect(piRetries(last.errorMessage)).toBe(false);
    },
  );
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
