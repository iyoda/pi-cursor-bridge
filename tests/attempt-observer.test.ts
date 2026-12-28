import { expect, it, vi } from "vitest";
import { createAttemptObserver } from "../src/attempt-observer.js";
import { range, tokens } from "./kit.js";

const finished = {
  status: "finished",
  source: "sdk-run",
  toolCalls: 0,
  modelCalls: new Map(),
} as const;

const unmeasured = () => {
  throw new Error("unexpected measurement");
};

it("does not measure the payload without a send sink", () => {
  const measure = vi.fn(unmeasured);
  const noteTrace = vi.fn();
  const observer = createAttemptObserver({ noteTrace });
  observer.dispatch(false, measure);
  observer.firstText();
  observer.firstText();
  observer.recordUsage(finished);
  observer.trace({ phase: "cleanup-deferred" });
  expect(measure).not.toHaveBeenCalled();
  expect(noteTrace.mock.calls.map(([entry]) => entry.phase)).toEqual([
    "dispatch",
    "first-text",
    "terminal",
  ]);
});

it("measures from prompt start and excludes estimated usage from the cache ratio", ({
  onTestFinished,
}) => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(110);
  onTestFinished(() => clock.mockRestore());
  const noteUsage = vi.fn();
  const observer = createAttemptObserver(
    { noteUsage },
    { promptStartedAt: 100, promptMs: 2 },
  );
  observer.dispatch(true, unmeasured);
  clock.mockReturnValue(127);
  observer.firstText();
  observer.start("toolWait");
  clock.mockReturnValue(1127);
  observer.measured.quietTimeout = true;
  observer.stop("toolWait");
  observer.recordUsage({
    ...finished,
    source: "estimate",
    usage: tokens(20, 1),
  });
  expect(noteUsage.mock.calls[0]![1]).toMatchObject({
    firstTextMs: 17,
    performance: {
      totalMs: 1027,
      promptBytes: null,
      promptMs: 2,
      agentCreateMs: null,
      promptToFirstTextMs: 27,
      toolWaitMs: 1000,
      quietTimeout: true,
      cacheReadRatio: null,
    },
  });
});

it("counts each wait once across phases and keeps a bounded per-batch distribution", () => {
  const noteUsage = vi.fn();
  const observer = createAttemptObserver({ noteUsage });
  observer.dispatch(false, unmeasured);
  for (const wait of range(65, 11)) {
    observer.measured.callbackWaits++;
    observer.noteWait({ end: "deadline", elapsedMs: 1 });
    observer.noteWait({ end: "ready", elapsedMs: wait });
    observer.start("park");
    observer.stop("park");
  }
  observer.recordUsage(finished);
  expect(noteUsage.mock.calls[0]![1].performance).toMatchObject({
    parks: 65,
    callbackWaits: 65,
    callbackWaitMs: range(64, 11),
    lastCallbackWait: { elapsedMs: 75, end: "ready" },
  });
});
