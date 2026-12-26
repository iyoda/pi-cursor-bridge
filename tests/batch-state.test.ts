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
  expect(b.status(1)).toBe("ready");
  b.observe(listing(2), 1);
  b.observe(listing(2), 1);
  expect(b.status(1)).toBe("missing");
  b.observe(marker("b"), 1);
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
