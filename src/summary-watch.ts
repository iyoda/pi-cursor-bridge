import { bounded, type abortAfter } from "./async.js";
import type { createAttemptObserver } from "./attempt-observer.js";
import type { BridgeRun, ParkClient } from "./run-contract.js";
import type { createToolCapture } from "./tool-capture.js";

export function createSummaryWatch(
  park: ParkClient | undefined,
  {
    signal,
    refresh,
  }: Pick<ReturnType<typeof abortAfter>, "signal" | "refresh">,
  { trace }: Pick<ReturnType<typeof createAttemptObserver>, "trace">,
  capture: Pick<
    ReturnType<typeof createToolCapture>,
    "resumed" | "restrictToText"
  >,
) {
  let status: "running" | "completed" | "error" | undefined;
  let observing = true;
  let observation = Promise.resolve(false);

  async function observe(run: BridgeRun): Promise<boolean> {
    // onDelta does not receive summary updates.
    try {
      for await (const message of run.stream()) {
        if (!observing || signal.aborted) return false;
        if (message.type !== "summary") continue;
        if (!status) trace({ phase: "summary-observed" });
        status = message.status ?? "error";
        if (
          !capture.resumed ||
          message.fallback ||
          (status !== "running" && status !== "completed")
        )
          park?.invalidate(undefined, "summary");
        else capture.restrictToText();
        refresh();
      }
      if (status === "running") park?.invalidate(undefined, "summary");
      return true;
    } catch {
      if (observing && !signal.aborted) park?.invalidate(undefined, "observer");
      return false;
    }
  }

  return {
    get status() {
      return status;
    },
    watch(run: BridgeRun) {
      observation = observe(run);
    },
    drain: () => bounded(observation, 100).catch(() => false),
    stop() {
      observing = false;
    },
  };
}
