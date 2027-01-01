import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, JsonlLocalAgentStore } from "@cursor/sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createBatchState } from "../src/batch-state.js";
import { trail } from "./kit.js";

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

it("resolves mcp_tool_call to that tool alone", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sdk-contract-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  onTestFinished(() => void vi.unstubAllGlobals());
  const fetch = vi.fn().mockRejectedValue(new Error("network disabled"));
  vi.stubGlobal("fetch", fetch);
  const create = (tool: string) =>
    Agent.create({
      apiKey: "test",
      tools: [tool],
      local: {
        cwd,
        settingSources: [],
        store: new JsonlLocalAgentStore(join(cwd, "state")),
      },
    });
  const agent = await create("mcp_tool_call");
  onTestFinished(() => agent[Symbol.asyncDispose]());
  expect(agent).toMatchObject({
    options: { allowedProtoTools: ["mcp_tool_call"] },
  });
  await expect(create("unknown_tool")).rejects.toThrow("Unknown tool name");
  expect(fetch).not.toHaveBeenCalled();
});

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
          "call:0",
          "extend",
          "mcp*",
          "failed*",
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

const scenarios: Record<
  string,
  [
    events: string,
    announced: number,
    handoff: number,
    failure: z.infer<typeof fixture>["failure"],
  ]
> = {
  "dispatch-grow.json": [
    "step/list:2/usage/end/step/mcp/mcp/mcp/list:3/call/call/call",
    3,
    3,
    null,
  ],
  "dispatch-1-to-3.json": [
    "step/list:1/usage/end/step/mcp/mcp/mcp/list:3/call/call/call",
    3,
    3,
    null,
  ],
  "dispatch-after-two-plans.json": [
    "step/list:2/usage/end/step/list:2/usage/end/step/mcp/mcp/mcp/list:3/call/call/call",
    3,
    3,
    null,
  ],
  "dispatch-shrink.json": [
    "step/list:3/usage/end/step/mcp/mcp/list:2/call/call",
    3,
    2,
    null,
  ],
  "unknown-tool.json": ["step/mcp/mcp*/list:2/call:0/failed*", 2, 1, null],
  "rollover-prefix.json": [
    "step/mcp/mcp/mcp/list:4/call/call/call",
    4,
    0,
    "missing-callbacks",
  ],
  "listed-prefix.json": ["step/mcp/list:2/call", 2, 0, "missing-callbacks"],
  "delayed-callback.json": [
    "step/mcp/mcp/list:3/call/extend/call/mcp/call",
    3,
    3,
    null,
  ],
  "delayed-marker.json": ["step/mcp/list:2/call/extend/call/mcp", 2, 2, null],
  "missing-callback.json": [
    "step/mcp/mcp/call/extend",
    2,
    0,
    "missing-callbacks",
  ],
  "missing-marker.json": ["step/mcp/list:2/call/call", 2, 0, "missing-marker"],
  "conflicting-listing.json": [
    "step/list:3/mcp/mcp/list:2/call/call",
    3,
    0,
    "listing-conflict",
  ],
};

it("keeps each required SDK scenario distinct even without its expected states", () => {
  const orders = Object.values(scenarios).map(([events]) => events);
  expect(new Set(orders).size).toBe(orders.length);
});

const recorded = versions.flatMap((version) =>
  readdirSync(new URL(`${root}${version}/`, import.meta.url))
    .filter((name) => name.endsWith(".json"))
    .map((file) => [version, file] as const),
);
it.each(recorded)("SDK %s: %s", (version, file) => {
  const { source, steps, announced, handoff, failure } = fixture.parse(
    read(`${root}${version}/${file}`),
  );
  if (Object.hasOwn(scenarios, file)) {
    const events = steps.map(([event]) => event).join("/");
    expect([events, announced, handoff, failure]).toEqual(scenarios[file]);
  }
  const batch = createBatchState(new Set(["observe"]));
  let calls = 0;
  let ids = 0;
  const events = steps
    .map(([event]) => (event === "call" ? `call:cb${ids}=${ids++}` : event))
    .join("/");
  for (const [index, { update, call }] of [...trail(events)].entries()) {
    const [event, state] = steps[index]!;
    if (update) batch.observe(update);
    else if (call) {
      calls++;
      batch.capture(call.id, "observe", { n: call.n });
    } else {
      expect(source).toBe("synthetic");
      expect(batch.extendMcpWait()).toBe(true);
    }
    expect(batch.status(), `#${index + 1} ${event}`).toBe(state);
  }
  const error = batch.error();
  expect(batch.announced).toBe(announced);
  expect(error ? 0 : calls).toBe(handoff);
  expect(error?.detail.split(";")[0] ?? null).toBe(failure);
});
