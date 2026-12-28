import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { BatchState } from "../src/batch-state.js";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const sdk = read("../package.json").dependencies["@cursor/sdk"] as string;
const root = "./fixtures/cursor-sdk/";
const versions = readdirSync(new URL(root, import.meta.url), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

it("requires a reviewed event fixture set for the exact SDK pin, lock and installation", () => {
  expect(
    read("../package-lock.json").packages["node_modules/@cursor/sdk"].version,
  ).toBe(sdk);
  expect(read("../node_modules/@cursor/sdk/package.json").version).toBe(sdk);
  expect(
    versions,
    "Review SDK event ordering before updating the pin",
  ).toContain(sdk);
  expect(readdirSync(new URL(`${root}${sdk}/`, import.meta.url))).toEqual(
    expect.arrayContaining(Object.keys(scenarios)),
  );
});

// Fixtures are normalized traces, never SDK payloads. Only ordering and widths
// can be observed. Identities, arguments and usage below are synthetic.
const fixture = z.strictObject({
  source: z.enum(["observed", "synthetic"]),
  steps: z
    .array(
      z.tuple([
        z.enum([
          "step",
          "list:1",
          "list:2",
          "list:3",
          "list:4",
          "usage",
          "end",
          "mcp",
          "call",
          "extend",
        ]),
        z.enum(["ready", "missing", "conflict"]),
      ]),
    )
    .nonempty(),
  announced: z.number().int().positive(),
  handoff: z.number().int().nonnegative(),
  failure: z
    .enum(["missing-marker", "missing-callbacks", "listing-conflict"])
    .nullable(),
});

// The JSON supplies the intermediate states, not the definition of its own
// scenario. Bind each required name to a distinct normalized event sequence
// and outcome. Keep extras replayable without making them mandatory.
type Failure = NonNullable<z.infer<typeof fixture>["failure"]>;
function dispatch(plan: number, width: number) {
  const events = `step/list:${plan}/usage/end/step/${"mcp/".repeat(width)}list:${width}${"/call".repeat(width)}`;
  return {
    events,
    announced: Math.max(plan, width),
    handoff: width,
    failure: null,
  };
}
function delayed(events: string, width: number) {
  return { events, announced: width, handoff: width, failure: null };
}
function withheld(events: string, announced: number, failure: Failure) {
  return { events, announced, handoff: 0, failure };
}
const scenarios = {
  "dispatch-grow.json": dispatch(2, 3),
  "dispatch-1-to-3.json": dispatch(1, 3),
  "dispatch-shrink.json": dispatch(3, 2),
  "rollover-prefix.json": withheld(
    "step/mcp/mcp/mcp/list:4/call/call/call",
    4,
    "missing-callbacks",
  ),
  "listed-prefix.json": withheld(
    "step/mcp/list:2/call",
    2,
    "missing-callbacks",
  ),
  "delayed-callback.json": delayed(
    "step/mcp/mcp/list:3/call/extend/call/mcp/call",
    3,
  ),
  "delayed-marker.json": delayed("step/mcp/list:2/call/extend/call/mcp", 2),
  "missing-callback.json": withheld(
    "step/mcp/mcp/call/extend",
    2,
    "missing-callbacks",
  ),
  "missing-marker.json": withheld(
    "step/mcp/list:2/call/call",
    2,
    "missing-marker",
  ),
  "conflicting-listing.json": withheld(
    "step/list:3/mcp/mcp/list:2/call/call",
    3,
    "listing-conflict",
  ),
};

it("keeps each required SDK scenario distinct even without its expected states", () => {
  const orders = Object.values(scenarios).map((scenario) => scenario.events);
  expect(new Set(orders).size).toBe(orders.length);
});

for (const version of versions) {
  const dir = `${root}${version}/`;
  for (const file of readdirSync(new URL(dir, import.meta.url)).filter((name) =>
    name.endsWith(".json"),
  )) {
    it(`SDK ${version}: ${file}`, () => {
      const record = fixture.parse(read(dir + file));
      if (Object.hasOwn(scenarios, file)) {
        const { announced, handoff, failure } = record;
        const events = record.steps.map(([event]) => event).join("/");
        expect({ events, announced, handoff, failure }).toEqual(
          scenarios[file as keyof typeof scenarios],
        );
      }
      const batch = new BatchState();
      let stepId = 0,
        starts = 0,
        calls = 0;
      for (const [index, [event, state]] of record.steps.entries()) {
        switch (event) {
          case "step":
            batch.observe({ type: "step-started", stepId: ++stepId }, calls);
            break;
          case "end":
            batch.observe(
              { type: "step-completed", stepId, stepDurationMs: 0 },
              calls,
            );
            break;
          case "usage":
            batch.observe(
              {
                type: "model-call-completed",
                modelCallId: "generation",
                usage: {
                  inputTokens: 1,
                  outputTokens: 1,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                },
              },
              calls,
            );
            break;
          case "mcp": {
            const n = starts++;
            batch.observe(
              {
                type: "tool-call-started",
                callId: `start-${n}`,
                modelCallId: "dispatch",
                toolCall: {
                  type: "mcp",
                  args: {
                    providerIdentifier: "custom-user-tools",
                    toolName: "pi_tool_0",
                    args: { n },
                  },
                },
              },
              calls,
            );
            break;
          }
          case "call":
            batch.capture(`callback-${calls}`, "pi_tool_0", { n: calls });
            calls++;
            break;
          case "extend":
            // A synthetic ordinary-grace boundary, not an SDK notification.
            expect(record.source).toBe("synthetic");
            expect(batch.extendMcpWait(calls)).toBe(true);
            break;
          default:
            batch.observe(
              {
                type: "tool-requests-listed",
                callCount: Number(event.slice(5)),
              },
              calls,
            );
        }
        // A growing dispatch may temporarily exceed the plan *before* the
        // fresh listing. Only the drained group is a handoff candidate.
        expect(batch.status(calls), `#${index + 1} ${event}`).toBe(state);
      }
      const error = batch.error(calls);
      expect(batch.announced).toBe(record.announced);
      expect(error ? 0 : calls).toBe(record.handoff);
      if (record.failure)
        expect(error?.detail.split(";")[0]).toBe(record.failure);
      else expect(error).toBeUndefined();
    });
  }
}
