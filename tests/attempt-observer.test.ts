import { expect, it, vi } from "vitest";
import { createAttemptObserver } from "../src/attempt-observer.js";

it("does not measure the payload without a send sink", () => {
  const measure = vi.fn(() => {
    throw new Error("unexpected measurement");
  });
  const noteTrace = vi.fn();
  const observer = createAttemptObserver({ noteTrace });
  observer.dispatch(false, measure);
  observer.firstText();
  observer.firstText();
  observer.recordUsage("finished", "unreported", 0, 0);
  observer.trace({ phase: "cleanup-deferred" });
  expect(measure).not.toHaveBeenCalled();
  expect(noteTrace.mock.calls.map(([entry]) => entry.phase)).toEqual([
    "dispatch",
    "first-text",
    "terminal",
  ]);
});

it("measures from prompt start and excludes estimated usage from the cache ratio", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(110);
  try {
    const noteUsage = vi.fn();
    const observer = createAttemptObserver({ noteUsage }, 100, 2);
    observer.dispatch(true, () => {
      throw new Error("no send sink");
    });
    clock.mockReturnValue(127);
    observer.firstText();
    observer.trace({ phase: "tool-captured" });
    clock.mockReturnValue(1127);
    observer.mark("quiet");
    observer.mark("captured");
    observer.recordUsage("tool-capture", "estimate", 1, 0, {
      inputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1,
      totalTokens: 21,
    });
    expect(noteUsage.mock.calls[0]?.[1]).toMatchObject({
      firstTextMs: 17,
      performance: {
        promptMs: 2,
        agentCreateMs: null,
        promptToFirstTextMs: 27,
        toolWaitMs: 1000,
        quietTimeout: true,
        cacheReadRatio: null,
      },
    });
  } finally {
    clock.mockRestore();
  }
});
