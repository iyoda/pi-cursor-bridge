import {
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { BatchState } from "../src/batch-state.js";
const listing = (callCount: number) => ({
  type: "tool-requests-listed" as const,
  callCount,
});
const marker = (id: string) => ({
  type: "tool-call-started" as const,
  callId: id,
  modelCallId: "m",
  toolCall: { type: "shell" as const, args: { command: "true" } },
});

it("counts distinct starts, never adds them to a step listing", () => {
  const b = new BatchState();
  b.observe(marker("a"), 0);
  b.observe(marker("a"), 1);
  b.capture("a", "pi_tool_0", { id: "a" });
  expect(b.status(1)).toBe("ready");
  b.observe(listing(2), 1);
  b.observe(listing(2), 1);
  expect(b.status(1)).toBe("missing");
  b.observe(marker("b"), 1);
  b.capture("b", "pi_tool_0", { id: "b" });
  expect(b.status(2)).toBe("ready");
  b.observe(marker("c"), 2);
  expect(b.status(3)).toBe("conflict");
});

it.each([-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  "rejects malformed listings (%s) even if corrected later",
  (count) => {
    const b = new BatchState();
    b.observe(listing(count), 0);
    b.observe(listing(1), 0);
    expect(b.status(1)).toBe("conflict");
  },
);

it("does not carry an empty step or erase an unresolved one", () => {
  const b = new BatchState();
  b.observe({ type: "step-started", stepId: 1 }, 0);
  b.observe(listing(0), 0);
  expect(b.status(0)).toBe("ready");
  b.observe({ type: "step-completed", stepId: 1, stepDurationMs: 0 }, 0);
  b.observe({ type: "step-started", stepId: 2 }, 0);
  b.observe(listing(3), 0);
  b.observe({ type: "step-completed", stepId: 2, stepDurationMs: 0 }, 1);
  expect(b.status(1)).toBe("missing");
  b.observe({ type: "step-started", stepId: 3 }, 1);
  expect(b.status(3)).toBe("conflict");
});

function split(advance = 1, modelCallId = "m", captured = 0, plan = 2) {
  const b = new BatchState();
  b.observe({ type: "step-started", stepId: 0 }, 0);
  b.observe(listing(plan), 0);
  if (captured) {
    b.observe(marker("a"), 0);
    b.capture("a", "pi_tool_0", { id: "a" });
  }
  b.observe(
    {
      type: "model-call-completed",
      modelCallId,
      usage: {
        inputTokens: 10,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    captured,
  );
  b.observe({ type: "step-completed", stepId: 0, stepDurationMs: 1 }, captured);
  b.observe({ type: "step-started", stepId: advance }, captured);
  return b;
}

it("preserves earlier markers and callbacks over one SDK step close, not two", () => {
  const b = split(1, "m", 1);
  expect(b.status(2)).toBe("missing");
  expect(b.error(2)?.message).toContain("missing-marker");
  b.observe(marker("b"), 1);
  expect(b.status(1)).toBe("missing");
  b.capture("b", "pi_tool_0", { id: "b" });
  expect(b.status(2)).toBe("ready");
  b.observe({ type: "step-completed", stepId: 1, stepDurationMs: 1 }, 2);
  b.observe({ type: "step-started", stepId: 2 }, 2);
  expect(b.status(2)).toBe("conflict");
});

it("rejects a skipped step even when every start has a matching callback", () => {
  const b = split(2);
  for (const id of ["a", "b"]) b.observe(marker(id), 0);
  for (const id of ["a", "b"]) b.capture(id, "pi_tool_0", { id });
  expect(b.status(2)).toBe("conflict");
  const message = b.error(2)?.message;
  expect(message).toContain("step-boundary; listed=2, started=2, captured=2");
  expect(message).toContain("paired=yes");
});

it.each(["", "private-model"])(
  "requires tool evidence across steps for usage ID '%s'",
  (modelCallId) => {
    for (const matched of [true, false]) {
      const b = split(1, modelCallId, 1);
      b.observe(marker("b"), 1);
      b.capture(matched ? "b" : "unrelated", "pi_tool_0", { id: "b" });
      expect(b.status(2)).toBe(matched ? "ready" : "conflict");
      if (!matched) {
        const message = b.error(2)?.message;
        expect(message).toContain(
          "unverified-tools; listed=2, started=2, captured=2",
        );
        expect(message).toContain("paired=no");
        expect(message).not.toMatch(/private-model|unrelated/);
      }
    }
  },
);

it("keeps public batch diagnostics bounded and non-retryable", () => {
  const b = new BatchState();
  b.observe(listing(503), 0);
  b.observe(marker("PRIVATE_TOKEN"), 0);
  const errorMessage = b.error(1)!.message;
  expect(errorMessage).toContain(
    "missing-callbacks; listed=over-64, started=1, captured=1",
  );
  expect(errorMessage).not.toMatch(/PRIVATE_TOKEN|503/);
  expect(
    isRetryableAssistantError({
      stopReason: "error",
      errorMessage,
    } as AssistantMessage),
  ).toBe(false);
});

function paired() {
  const b = split(1, "usage-channel");
  for (const id of ["a", "b"]) b.capture(id, "pi_tool_0", { id });
  return b;
}

it("waits for both actual markers even if the callbacks arrived first", () => {
  const b = paired();
  b.observe(marker("b"), 2);
  expect(b.status(2)).toBe("missing");
  b.observe(marker("a"), 2);
  expect(b.status(2)).toBe("ready");
});

it("will not merge another model completion or another declaration by count", () => {
  for (const extra of [
    listing(2),
    {
      type: "model-call-completed" as const,
      modelCallId: "new",
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
  ]) {
    const b = paired();
    b.observe(extra, 2);
    b.observe(marker("a"), 2);
    b.observe(marker("b"), 2);
    expect(b.status(2)).toBe("conflict");
  }
});

it.each(["provider", "name", "swapped-args", "duplicate"])(
  "does not use equal IDs to excuse contradictory MCP %s",
  (defect) => {
    const b = paired();
    for (const id of ["a", "b"]) {
      const start = {
        ...marker(id),
        toolCall: {
          type: "mcp" as const,
          args: {
            providerIdentifier:
              defect === "provider" ? "other" : "custom-user-tools",
            toolName: defect === "name" ? "pi_tool_1" : "pi_tool_0",
            args: {
              id: defect === "swapped-args" ? (id === "a" ? "b" : "a") : id,
            },
          },
        },
      };
      b.observe(start, 2);
      if (defect === "duplicate") b.observe(marker(id), 2);
    }
    expect(b.status(2)).toBe("conflict");
  },
);

it("keeps the first changed listing after the trail fills without leaking data or retry codes", () => {
  const b = new BatchState();
  b.observe(listing(3), 0);
  b.observe({ type: "thinking-delta", text: "private-thinking" }, 0);
  for (let i = 0; i < 200; i++) b.observe(marker("private-id"), 1);
  b.observe(listing(503), 1);
  b.observe(listing(2), 1);
  b.capture("private-id", "private-wire", { secret: "private-argument" });
  const errorMessage = b.error(1)!.message;
  expect(errorMessage).toContain("changed=over-64; events=list:3/");
  expect(errorMessage).toContain("/...;");
  expect(errorMessage.length).toBeLessThan(420);
  expect(errorMessage).not.toMatch(/private|503/i);
  expect(
    isRetryableAssistantError({
      stopReason: "error",
      errorMessage,
    } as AssistantMessage),
  ).toBe(false);
});

it("does not turn an invalid listing into a public raw value", () => {
  const b = new BatchState();
  b.observe(listing(3), 0);
  b.observe(listing(-503), 0);
  expect(b.error(0)?.message).toContain(
    "changed=invalid; events=list:3/list:invalid",
  );
});

it("does not require tool payloads just to describe a start marker", () => {
  const b = new BatchState();
  b.observe(listing(3), 0);
  b.observe(
    { type: "tool-call-started", callId: "one" } as ReturnType<typeof marker>,
    0,
  );
  b.capture("one", "pi_tool_0", {});
  expect(b.error(1)?.message).toContain(
    "events=list:3/start/call; models=missing, paired=no",
  );
});

const mcpStart = (n: number, modelCallId = "tools") => ({
  ...marker(`id-${n}`),
  modelCallId,
  toolCall: {
    type: "mcp" as const,
    args: {
      providerIdentifier: "custom-user-tools",
      toolName: "pi_tool_0",
      args: { n },
    },
  },
});

it("rejects a 1 → 3 listing before MCP starts even if all callbacks later pair", () => {
  const b = split(1, "usage", 0, 1);
  b.observe(listing(3), 0);
  for (const n of [0, 1, 2]) b.observe(mcpStart(n), 0);
  for (const n of [0, 1, 2]) b.capture(`id-${n}`, "pi_tool_0", { n });
  expect(b.status(3)).toBe("conflict");
  const message = b.error(3)?.message;
  expect(message).toContain(
    "listing-conflict; listed=1, started=3, captured=3; changed=3",
  );
  expect(message).toContain("models=different, paired=yes");
});

it.each([false, true])(
  "pairs a 2 → 3 dispatch across disjoint tool IDs, wrong multiplicity: %s",
  (wrongMultiplicity) => {
    const b = split(1, "usage");
    // Two indistinguishable payloads still require two separate callbacks.
    for (const [index, n] of [0, 0, 1].entries())
      b.observe({ ...mcpStart(n), callId: `start-${index}` }, 0);
    b.observe(listing(3), 0);
    for (const [index, n] of [1, 0, wrongMultiplicity ? 1 : 0].entries())
      b.capture(`callback-${index}`, "pi_tool_0", { n });
    expect(b.status(3)).toBe(wrongMultiplicity ? "conflict" : "ready");
    if (wrongMultiplicity)
      expect(b.error(3)?.message).toContain(
        "unverified-tools; listed=3, started=3, captured=3",
      );
  },
);

it("keeps a 65-call plan visible to capacity even after a complete 2-call dispatch", () => {
  const b = split(1, "usage", 0, 65);
  for (const n of [0, 1]) b.observe(mcpStart(n), 0);
  b.observe(listing(2), 0);
  for (const n of [0, 1]) b.capture(`id-${n}`, "pi_tool_0", { n });
  // BatchState checks completeness; Run admission is tested in listed-batch.
  expect(b.status(2)).toBe("ready");
  expect(b.announced).toBe(65);
});

it("separates a closed step listing from a verified dispatch, retaining the hard-limit width", () => {
  const b = split(1, "usage");
  b.observe(mcpStart(0), 0);
  b.observe(listing(1), 0);
  expect(b.announced).toBe(2);
  expect(b.narrowed).toBe(true);
  expect(b.status(0)).toBe("missing");
  b.capture("id-0", "pi_tool_0", { n: 0 });
  expect(b.status(1)).toBe("ready");
  b.observe(listing(2), 1);
  expect(b.status(1)).toBe("conflict");
});

it.each([
  "same-model",
  "non-mcp",
  "call-before-list",
  "list-before-start",
  "old-tool",
  "contradictory-list",
])("does not supersede an earlier listing on %s", (mode) => {
  let captured = mode === "old-tool" ? 1 : 0;
  const b = split(1, "usage", captured);
  if (mode === "list-before-start") b.observe(listing(1), 0);
  b.observe(
    mode === "non-mcp"
      ? marker("id-0")
      : mcpStart(0, mode === "same-model" ? "usage" : "tools"),
    captured,
  );
  if (mode === "contradictory-list") b.observe(listing(3), 0);
  const capture = () => {
    b.capture("id-0", "pi_tool_0", { n: 0 });
    captured++;
  };
  if (mode === "call-before-list") capture();
  b.observe(listing(1), captured);
  if (mode !== "call-before-list") capture();
  expect(b.status(captured)).toBe("conflict");
  expect(b.error(captured)?.message).toContain("listing-conflict");
});

it("uses the verified dispatch for completeness and the larger count for capacity in either direction", () => {
  for (let plan = 1; plan <= 64; plan++) {
    for (let width = 1; width <= 64; width++) {
      const b = split(1, "usage", 0, plan);
      for (let i = 0; i < width; i++) b.observe(mcpStart(i), 0);
      b.observe(listing(width), 0);
      if (b.announced !== Math.max(width, plan) || b.narrowed !== width < plan)
        throw Error(`invalid capacity ${plan} to ${width}`);
      for (let i = 0; i < width; i++) {
        if (b.status(i) !== "missing")
          throw Error(`premature ${plan} to ${width} at ${i}`);
        b.capture(`id-${i}`, "pi_tool_0", { n: i });
      }
      if (b.status(width) !== "ready")
        throw Error(`unmatched ${plan} to ${width}`);
    }
  }
});

it.each([
  "listing-only",
  "non-mcp",
  "foreign",
  "mixed-model",
  "conflict",
  "complete",
])("does not extend callback waiting on %s", (mode) => {
  const b = new BatchState();
  b.observe(mcpStart(0), 0);
  b.capture("id-0", "pi_tool_0", { n: 0 });
  if (mode === "listing-only") b.observe(listing(2), 1);
  else if (mode !== "complete") {
    const start = mcpStart(1, mode === "mixed-model" ? "other" : "tools");
    if (mode === "foreign") start.toolCall.args.providerIdentifier = "foreign";
    b.observe(mode === "non-mcp" ? marker("other") : start, 1);
    if (mode === "conflict") b.observe(listing(1), 1);
  }
  expect(b.extendMcpWait(1)).toBe(false);
});

it("requires one callback per MCP start even if an additional callback lacks an ID", () => {
  const b = new BatchState();
  for (const n of [0, 1]) b.observe(mcpStart(n), 0);
  b.capture("id-0", "pi_tool_0", { n: 0 });
  expect(b.extendMcpWait(1)).toBe(true);
  b.capture("id-1", "pi_tool_0", { n: 1 });
  expect(b.status(2)).toBe("ready");
  b.capture(undefined, "pi_tool_0", { n: 2 });
  expect(b.status(3)).toBe("conflict");
});

it.each([
  "paired",
  "separate-ids",
  "no-step",
  "wrong-args",
  "foreign",
  "no-id",
  "list-first",
  "call-first",
  "over-limit",
])(
  "extends a wider same-step declaration only for a verified MCP prefix: %s",
  (mode) => {
    const b = new BatchState();
    if (mode !== "no-step") b.observe({ type: "step-started", stepId: 0 }, 0);
    if (mode === "list-first") b.observe(listing(2), 0);
    const start = mcpStart(0);
    if (mode === "foreign") start.toolCall.args.providerIdentifier = "other";
    b.observe(start, 0);
    if (mode !== "call-first")
      b.observe(listing(mode === "over-limit" ? 65 : 2), 0);
    b.capture(
      mode === "no-id" ? undefined : mode === "separate-ids" ? "cb-0" : "id-0",
      "pi_tool_0",
      { n: mode === "wrong-args" ? 1 : 0 },
    );
    if (mode === "call-first") b.observe(listing(2), 1);
    const eligible = mode === "paired" || mode === "separate-ids";
    expect(b.extendMcpWait(1)).toBe(eligible);
    expect(b.status(1)).toBe("missing");
    if (eligible) {
      b.observe(mcpStart(1), 1);
      b.capture("id-1", "pi_tool_0", { n: 1 });
      expect(b.status(2)).toBe("ready");
    }
  },
);

it.each([
  ["matched", true],
  ["swapped-args", false],
  ["missing-id", false],
  ["shell-ids", true],
] as const)(
  "pairs a same-step batch when starts and callbacks are both present: %s",
  (mode, ready) => {
    const b = new BatchState();
    b.observe({ type: "step-started", stepId: 0 }, 0);
    b.observe(listing(2), 0);
    for (const n of [0, 1]) {
      if (mode === "shell-ids") b.observe(marker(`id-${n}`), 0);
      else b.observe(mcpStart(n), 0);
    }
    b.capture(mode === "missing-id" ? undefined : "id-0", "pi_tool_0", {
      n: mode === "swapped-args" ? 1 : 0,
    });
    b.capture("id-1", "pi_tool_0", { n: mode === "swapped-args" ? 0 : 1 });
    expect(b.status(2)).toBe(ready ? "ready" : "conflict");
    if (!ready) {
      const message = b.error(2)?.message;
      expect(message).toContain(
        "unverified-tools; listed=2, started=2, captured=2",
      );
      expect(message).toContain("paired=no");
    }
  },
);

it("pairs a listing-less same-step MCP batch and still rejects swapped arguments", () => {
  for (const swapped of [false, true]) {
    const b = new BatchState();
    for (const n of [0, 1]) b.observe(mcpStart(n), 0);
    b.capture("id-0", "pi_tool_0", { n: swapped ? 1 : 0 });
    b.capture("id-1", "pi_tool_0", { n: swapped ? 0 : 1 });
    expect(b.status(2)).toBe(swapped ? "conflict" : "ready");
  }
});

it("never borrows a later step to complete an extended listed prefix", () => {
  const b = new BatchState();
  b.observe({ type: "step-started", stepId: 0 }, 0);
  b.observe(mcpStart(0), 0);
  b.observe(listing(2), 0);
  b.capture("id-0", "pi_tool_0", { n: 0 });
  expect(b.extendMcpWait(1)).toBe(true);
  b.observe(
    {
      type: "model-call-completed",
      modelCallId: "tools",
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    1,
  );
  b.observe({ type: "step-completed", stepId: 0, stepDurationMs: 1 }, 1);
  b.observe({ type: "step-started", stepId: 1 }, 1);
  b.observe(mcpStart(1), 1);
  b.capture("id-1", "pi_tool_0", { n: 1 });
  expect(b.error(2)?.message).toContain("step-boundary");
});

it.each([true, false])(
  "requires the missing MCP marker before handoff (listed=%s)",
  (listed) => {
    const b = new BatchState();
    b.observe({ type: "step-started", stepId: 0 }, 0);
    b.observe(mcpStart(0), 0);
    if (listed) b.observe(listing(2), 0);
    b.capture("id-0", "pi_tool_0", { n: 0 });
    b.capture("id-1", "pi_tool_0", { n: 1 });
    expect(b.status(2)).toBe("missing");
    expect(b.error(2, true)?.message).toContain("missing-marker");
    b.observe(mcpStart(1), 2);
    expect(b.status(2)).toBe("ready");
  },
);

it("does not ignore unlisted MCP deficits in replay, but accepts callbacks with no marker stream", () => {
  const b = new BatchState();
  b.capture("id-0", "pi_tool_0", { n: 0 });
  expect(b.status(1)).toBe("ready");
  b.observe(mcpStart(0), 1);
  b.observe(mcpStart(1), 1);
  expect(b.error(1, true)?.message).toContain("missing-callbacks");
});

it("keeps measured waits out of HTTP retry patterns even for slow event loops", () => {
  const b = new BatchState();
  b.observe(listing(4), 0);
  for (const elapsedMs of [
    0,
    429,
    500,
    502,
    503,
    504,
    520,
    524,
    525,
    1503,
    6001,
    10000,
    99503,
    Number.MAX_SAFE_INTEGER,
  ]) {
    const { message: errorMessage } = b.error(0, false, {
      end: "deadline",
      elapsedMs,
    })!;
    expect(errorMessage).toContain("wait-end=deadline, elapsed=");
    expect(errorMessage).not.toMatch(/\d{3}/);
    expect(
      isRetryableAssistantError({
        stopReason: "error",
        errorMessage,
      } as AssistantMessage),
    ).toBe(false);
  }
});
