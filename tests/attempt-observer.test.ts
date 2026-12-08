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
