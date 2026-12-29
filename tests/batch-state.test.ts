import { expect, it } from "vitest";
import { createBatchState } from "../src/batch-state.js";
import { piRetries, trail } from "./kit.js";

function batch(text: string) {
  const state = createBatchState();
  for (const { update, call, token } of trail(text)) {
    if (update) state.observe(update);
    else if (call) state.capture(call.id, "observe", { n: call.n });
    else if (token === "extend") expect(state.extendMcpWait()).toBe(true);
    else expect(state.status(), `${token} in ${text}`).toBe(token);
  }
  return state;
}
const brief = (detail?: string) =>
  detail &&
  detail.replace(
    /^([\w-]+); listed=([\w-]+), started=([\w-]+), captured=([\w-]+);.* models=(\w+), paired=(\w+).*$/,
    "$1 $2/$3/$4 $5 $6",
  );

it.each<[string, string, string?]>([
  ["one callback without markers", "call"],
  [
    "repeated markers count once",
    "start:a/start:a/call:a/ready/list:2/list:2/missing/start:b/call:b",
  ],
  [
    "more starts than listed",
    "list:2/start/start/call/call/ready/start/call",
    "count-exceeded 2/3/3 missing yes",
  ],
  ...["-1", "1.5", "9007199254740992"].map(
    (width): [string, string, string] => [
      "a malformed listing corrected later",
      `list:${width}/list:1/call`,
      "listing-conflict 1/0/1 missing no",
    ],
  ),
  [
    "an empty step is not carried",
    "step/list:0/ready/end/step/list:3/call/end",
    "missing-callbacks 3/0/1 missing no",
  ],
  [
    "an unresolved step is not erased",
    "step/list:3/call/end/step",
    "step-boundary 3/0/1 missing no",
  ],
  [
    "a call in a step listing none",
    "step/list:0/call/step",
    "step-boundary 0/0/1 missing no",
  ],
  [
    "a carried listing awaits its marker",
    "step/list:2/start:a@m/call:a/usage:m/end/step/call:b",
    "missing-marker 2/1/2 same no",
  ],
  [
    "a carried listing completes",
    "step/list:2/start:a@m/call:a/usage:m/end/step/missing/start:b@m/missing/call:b",
  ],
  [
    "a listing carried over two steps",
    "step/list:2/start:a@m/call:a/usage:m/end/step/start:b@m/call:b/ready/end/step",
    "step-boundary 2/2/2 same yes",
  ],
  [
    "a skipped step",
    "step/list:2/usage/end/step:2/start/start/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a new step without a completed model call",
    "step/list:2/end/step/start/start/call/call",
    "step-boundary 2/2/2 missing yes",
  ],
  [
    "another step's end",
    "step/list:1/step:0/end/step:7/end",
    "step-boundary 1/0/0 missing no",
  ],
  [
    "usage without an ID, paired",
    "step/list:2/start:a/call:a/usage:/end/step/start:b/call:b",
  ],
  [
    "usage without an ID, unrelated call",
    "step/list:2/start:a/call:a/usage:/end/step/start:b/call:c",
    "unverified-tools 2/2/2 missing no",
  ],
  [
    "markers after both callbacks",
    "step/list:2/usage/end/step/call:a/call:b/start:b/missing/start:a",
  ],
  [
    "a repeated declaration after the callbacks",
    "step/list:2/usage/end/step/call/call/list:2/start/start",
    "unverified-tools 2/2/2 different yes",
  ],
  [
    "a second model completion",
    "step/list:2/usage/end/step/call/call/usage:new/start/start",
    "multiple-completions 2/2/2 mixed yes",
  ],
  [
    "markers of two models",
    "step/list:2/usage/end/step/start/start@other/call/call",
    "mixed-marker-models 2/2/2 mixed yes",
  ],
  [
    "equal IDs from another provider",
    "step/list:1/usage/end/step/call/mcp!other",
    "unverified-tools 1/1/1 different no",
  ],
  [
    "equal IDs with swapped arguments",
    "step/list:2/usage/end/step/call/call/mcp:0=1/mcp:1=0",
    "unverified-tools 2/2/2 different no",
  ],
  [
    "one ID with two payloads",
    "step/list:1/usage/end/step/call:a/mcp:a/start:a",
    "unverified-tools 1/1/1 different yes",
  ],
  [
    "a plan replaced before any start",
    "step/list:1/usage/end/step/list:3/mcp/mcp/mcp/call/call/call",
    "listing-conflict 1/3/3 different yes",
  ],
  [
    "a plan replaced by a changed list",
    "step/list:3/usage/end/step/list:2/start/start/call/call",
    "listing-conflict 3/2/2 different yes",
  ],
  [
    "a plan with the wrong shell IDs",
    "step/list:2/usage/end/step/start:a/start:b/call/call",
    "unverified-tools 2/2/2 different no",
  ],
  [
    "a grown dispatch with disjoint IDs",
    "step/list:2/usage/end/step/mcp:a=0/mcp:b=0/mcp:c=1/list:3/call:x=1/call:y=0/call:z=0",
  ],
  [
    "a grown dispatch with wrong multiplicity",
    "step/list:2/usage/end/step/mcp:a=0/mcp:b=0/mcp:c=1/list:3/call:x=1/call:y=0/call:z=1",
    "unverified-tools 3/3/3 different no",
  ],
  [
    "a dispatch listed twice",
    "step/list:2/usage/end/step/mcp/list:1/missing/call/ready/list:2",
    "listing-conflict 1/1/1 different yes",
  ],
  [
    "a dispatch of the planning model",
    "step/list:2/usage:m/end/step/mcp@m/list:1/call",
    "listing-conflict 2/1/1 same yes",
  ],
  [
    "a dispatch of another tool type",
    "step/list:2/usage/end/step/start/list:1/call",
    "listing-conflict 2/1/1 different yes",
  ],
  [
    "a call before its dispatch listing",
    "step/list:2/usage/end/step/mcp/call/list:1",
    "listing-conflict 2/1/1 different yes",
  ],
  [
    "a dispatch listed before its start",
    "step/list:2/usage/end/step/list:1/mcp/list:1/call",
    "listing-conflict 2/1/1 different yes",
  ],
  [
    "a dispatch after an older call",
    "step/list:2/start:a/call:a/usage/end/step/mcp/list:1/call",
    "listing-conflict 2/2/2 different yes",
  ],
  [
    "a dispatch listing other than its starts",
    "step/list:2/usage/end/step/mcp/list:3/list:1/call",
    "listing-conflict 3/1/1 different yes",
  ],
  [
    "a dispatch listed after some of its starts",
    "step/list:2/usage/end/step/mcp/mcp/list:3/missing/call/call/missing/extend/mcp/missing/call/ready",
  ],
  [
    "a dispatch listing that is not a count",
    "step/list:2/usage/end/step/mcp/mcp/list:2.5/call/call",
    "listing-conflict 2/2/2 different yes",
  ],
  [
    "a dispatch listing with fewer calls than its starts",
    "step/list:3/usage/end/step/mcp/mcp/list:1/call/call",
    "listing-conflict 3/2/2 different yes",
  ],
  [
    "a dispatch listing without starts of its own",
    "step/list:2/usage/end/step/mcp/mcp/list:3/call/call/call:c",
    "missing-marker 3/2/3 different no",
  ],
  [
    "a repeated plan and its dispatch",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step/mcp/mcp/mcp/list:3/call/call/call",
  ],
  [
    "three plans of different widths",
    "step/list:2/usage:a/end/step/list:3/usage:b/end/step/list:1/usage:c/end/step/mcp/mcp/list:2/call/call/ready",
  ],
  [
    "a repeated plan without a dispatch listing",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step/mcp/mcp/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a repeated plan answered without a dispatch step",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/call/call",
    "step-boundary 2/0/2 missing no",
  ],
  [
    "a repeated plan answered by the first model",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/mcp@a/mcp@a/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a repeated plan answered by shell tools",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/start/start/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a repeated plan answered in its own step",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/mcp/mcp/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a narrower repeated plan answered without a dispatch step",
    "step/list:3/usage:a/end/step/list:2/usage:b/end/call/call",
    "step-boundary 2/0/2 missing no",
  ],
  [
    "a repeated plan and a call before the dispatch listing",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step/mcp/mcp/call",
    "step-boundary 2/2/1 different no",
  ],
  [
    "a repeated plan whose model call completes before its listing",
    "step/list:2/usage:a/end/step/usage:b/list:2/end/step/mcp/mcp/list:2/call/call",
  ],
  [
    "a repeated plan of the same model call, completed before its listing",
    "step/list:2/usage:a/end/step/usage:a/list:2/end/step/mcp/mcp/mcp/list:3/call/call/call",
  ],
  [
    "two repeated plans, each completed before its listing",
    "step/list:2/usage:a/end/step/usage:b/list:3/end/step/usage:c/list:2/end/step/mcp/list:1/call",
  ],
  [
    "a repeated plan completed before and after its listing",
    "step/list:2/usage:a/end/step/usage:b/list:2/usage:b/end/step/mcp/mcp/list:2/call/call",
  ],
  [
    "a repeated plan of two model calls around its listing",
    "step/list:2/usage:a/end/step/usage:b/list:2/usage:c/end/step/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a repeated plan of the first model call and another one",
    "step/list:2/usage:a/end/step/usage:a/list:2/usage:c/end/step/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a repeated plan without a model-call ID before its listing",
    "step/list:2/usage:a/end/step/usage:/list:2/end/step/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a completed step without a listing after a plan",
    "step/list:2/usage:a/end/step/usage:b/end/step/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a first plan of two model calls",
    "step/list:2/usage:a/usage:x/end/step/usage:b/list:2/end/step/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a dispatch by a plan completed before its listing",
    "step/list:2/usage:a/end/step/usage:b/list:2/end/step/mcp@b/mcp@b/list:2/call/call",
    "step-boundary 2/2/2 same yes",
  ],
  [
    "a repeated plan and a missing call",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step/mcp/mcp/mcp/list:3/call/call",
    "missing-callbacks 3/3/2 different no",
  ],
  [
    "a repeated plan and wrong arguments",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step/mcp/mcp/list:2/call:0=1/call:1=0",
    "unverified-tools 2/2/2 different no",
  ],
  [
    "a repeated plan and a dispatch of the first model",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step/mcp@a/mcp@a/mcp@a/list:3/call/call/call",
    "listing-conflict 2/3/3 different yes",
  ],
  [
    "a repeated plan and a dispatch of another tool type",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step/start/start/list:2/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a repeated plan and a skipped step",
    "step/list:2/usage:a/end/step/list:2/usage:b/end/step:3/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a repeated plan with a start",
    "step/list:2/usage:a/end/step/list:2/mcp/usage:b/end/step/mcp/list:2/call/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a repeated plan with a call",
    "step/list:2/usage:a/end/step/list:2/call/usage:b/end/step/mcp/mcp/list:2/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a repeated plan without usage",
    "step/list:2/usage:a/end/step/list:2/end/step/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "a repeated plan listed twice",
    "step/list:2/usage:a/end/step/list:3/list:2/usage:b/end/step/mcp/mcp/list:2/call/call",
    "listing-conflict 2/2/2 mixed yes",
  ],
  [
    "a repeated plan of two models",
    "step/list:2/usage:a/end/step/list:2/usage:b/usage:c/end/step/mcp/mcp/list:2/call/call",
    "step-boundary 2/2/2 mixed yes",
  ],
  [
    "a listed prefix that extends",
    "step/mcp/list:2/call/missing/extend/mcp/call",
  ],
  [
    "an extended prefix with disjoint IDs",
    "step/mcp/list:2/call:cb=0/extend/mcp/call:1",
  ],
  [
    "an extended prefix completed in a later step",
    "step/mcp/list:2/call/extend/usage/end/step/mcp/call",
    "step-boundary 2/2/2 different yes",
  ],
  [
    "an extended group joined by a shell tool",
    "mcp/mcp/call/extend/start/call/call",
    "unverified-tools none/3/3 missing yes",
  ],
  [
    "one listed step, swapped arguments",
    "step/list:2/mcp/mcp/call:0=1/call:1=0",
    "unverified-tools 2/2/2 missing no",
  ],
  [
    "one listed step, a call without an ID",
    "step/list:2/mcp/mcp/call:?=0/call:1",
    "unverified-tools 2/2/2 missing no",
  ],
  ["one listed step, shell tools by ID", "step/list:2/start/start/call/call"],
  [
    "an unlisted step, swapped arguments",
    "mcp/mcp/call:0=1/call:1=0",
    "unverified-tools none/2/2 missing no",
  ],
  [
    "an unlisted step and an extra call without an ID",
    "mcp/mcp/call/extend/call/ready/call:?=2",
    "unverified-tools none/2/3 missing no",
  ],
  ["a listed call without its marker", "step/mcp/list:2/call/call/missing/mcp"],
  [
    "an unlisted call without its marker",
    "step/mcp/call/call",
    "missing-marker none/1/2 missing no",
  ],
  [
    "an unlisted MCP deficit",
    "call/ready/mcp/mcp",
    "missing-callbacks none/2/1 missing no",
  ],
])("%s", (_label, text, expected) => {
  const state = batch(text);
  expect(brief(state.error()?.detail)).toBe(expected);
  expect(state.status()).toBe(
    !expected
      ? "ready"
      : expected.startsWith("missing-")
        ? "missing"
        : "conflict",
  );
});

it.each([
  ["shell markers without a listing", "start/start/call", false],
  ["shell calls without a marker", "start/call/call", false],
  ["MCP markers", "mcp/mcp/call", true],
  ["a listing", "list:2/call", true],
  ["a step without its marker", "start/usage/end/step/call", true],
  ["contradictory tools", "mcp/call:0=1", true],
])("replay withholds a deficit of %s: %s", (_label, text, withheld) => {
  expect(!!batch(text).error(true)).toBe(withheld);
});

it.each([
  ["a pending MCP start", "mcp/mcp/call", true],
  ["a listed prefix", "step/mcp/list:2/call", true],
  ["a listed prefix with disjoint IDs", "step/mcp/list:2/call:cb=0", true],
  ["a wider listing after a complete MCP group", "mcp/call/list:2", false],
  ["a shell start", "mcp/call/start", false],
  ["another provider's start", "mcp/call/mcp!foreign", false],
  ["another model's start", "mcp/call/mcp@other", false],
  ["a conflict", "mcp/call/mcp/list:1", false],
  ["a complete group", "mcp/call", false],
  ["no callback", "mcp/mcp", false],
  ["a listed prefix outside a step", "mcp/list:2/call", false],
  ["a listed prefix with wrong arguments", "step/mcp/list:2/call:0=1", false],
  [
    "a listed prefix from another provider",
    "step/mcp!other/list:2/call",
    false,
  ],
  ["a listed prefix without a call ID", "step/mcp/list:2/call:?=0", false],
  ["a listing before the prefix", "step/list:2/mcp/call", false],
  ["a callback before the listing", "step/mcp/call/list:2", false],
  ["a listing over the limit", "step/mcp/list:65/call", false],
  [
    "a listed prefix of a finished model call",
    "step/mcp/list:2/call/usage",
    false,
  ],
])("extends the callback wait for %s: %s", (_label, text, extended) => {
  expect(batch(text).extendMcpWait()).toBe(extended);
});

it("uses the verified dispatch for completeness and the larger count for capacity in either direction", () => {
  for (const plan of [1, 2, 3, 32, 63, 64, 65])
    for (const width of [1, 2, 3, 32, 63, 64]) {
      const state = batch(
        `step/list:${plan}/usage/end/step/${"mcp/".repeat(width)}list:${width}${"/missing/call".repeat(width)}/ready`,
      );
      expect(state).toMatchObject({
        announced: Math.max(width, plan),
        narrowed: width < plan,
      });
    }
});

it("counts the largest repeated plan for capacity before and after its dispatch", () => {
  const plans = "step/list:2/usage:a/end/step/list:65";
  expect(batch(plans).announced).toBe(65);
  expect(
    batch(`${plans}/usage:b/end/step/mcp/list:1/missing/call/ready`),
  ).toMatchObject({ announced: 65, narrowed: true });
});

it.each([
  ["list:3/list:-503", "changed=invalid; events=list:3/list:invalid; "],
  [
    `list:3/${"start:private-id/".repeat(200)}list:503/list:2/call:private-id`,
    `changed=over-64; events=list:3/${"start/".repeat(14)}...; `,
  ],
  [
    "list:503/start:private-token@private",
    "missing-callbacks; listed=over-64, started=1, captured=0; events=list:over-64/start; ",
  ],
  ["list:1", "events=list:1; "],
  [
    "step/list:2/usage:a/end/step/list:2/list:3",
    "listing-conflict; listed=2, started=0, captured=0; changed=3; ",
  ],
  [
    "mcp/partial/partial/done/partial/mcp/call/extend",
    "events=mcp/partial/done/partial/mcp/call; models=missing, paired=no; mcp-wait=yes",
  ],
])("bounds the public diagnostics of %.40s", (text, expected) => {
  const { message } = batch(text).error()!;
  expect(message).toContain(expected);
  expect(message).not.toMatch(/private|503/);
  expect(message.length).toBeLessThan(420);
  expect(piRetries(message)).toBe(false);
});

it("does not require tool payloads just to describe a start marker", () => {
  const state = batch("list:3");
  state.observe({ type: "tool-call-started", callId: "one" } as never);
  state.capture("one", "observe", {});
  expect(state.error()?.message).toContain(
    "events=list:3/start/call; models=missing, paired=no",
  );
});

it("keeps measured waits out of HTTP retry patterns even for slow event loops", () => {
  for (const [elapsedMs, text] of [
    [0, "0.00s"],
    [429, "0.43s"],
    [1503, "1.50s"],
    [98999, "99.00s"],
    [99503, "99s+"],
    [Number.MAX_SAFE_INTEGER, "99s+"],
  ] as const) {
    const { message } = batch("list:4").error(false, {
      end: "deadline",
      elapsedMs,
    })!;
    expect(message).toContain(`wait-end=deadline, elapsed=${text})`);
    expect(message).not.toMatch(/\d{3}/);
    expect(piRetries(message)).toBe(false);
  }
});
