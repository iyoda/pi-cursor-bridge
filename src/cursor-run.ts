import type { SDKCustomToolResult, TokenUsage } from "@cursor/sdk";
import { IncompleteBatchError } from "./batch-state.js";
import { interrupted, RecoveryFailure, recoveryCategory } from "./failures.js";
import type {
  Complete,
  CompletionRequest,
  CompletionResult,
  CursorRun,
  ParkClient,
  RunEnding,
} from "./run-contract.js";

const parked = (reason: RunEnding["reason"], detail?: string) =>
  interrupted(`parked/${reason}${detail ? (`; ${detail}` as const) : ""}`);

export function openRun(
  request: CompletionRequest,
  multi: boolean,
  complete: Complete,
): CursorRun {
  const controller = new AbortController();
  let turn = Promise.withResolvers<CompletionResult>();
  let results = Promise.withResolvers<SDKCustomToolResult[]>();
  let target = request;
  let waiting = false;
  let closed = false;
  let cancelled = false;
  let unstopped = false;
  let ending: RunEnding | undefined;
  let loss: Error | undefined;
  let usage: TokenUsage | undefined;

  function takeUsage() {
    const value = usage;
    usage = undefined;
    return value;
  }
  const abort = () => controller.abort(target.signal?.reason);
  function serve(next: CompletionRequest) {
    target.signal?.removeEventListener("abort", abort);
    target = next;
    target.signal?.addEventListener("abort", abort, { once: true });
  }
  serve(request);

  const park: ParkClient = {
    multi,
    invalidate(limit, reason, detail) {
      if (controller.signal.aborted) return;
      let error = interrupted();
      if (limit) {
        const { setting, maximum } = limit;
        const scope = setting === "MAX_BATCH" ? "batch" : "Run";
        error = new Error(
          `Cursor tool limit exceeded (PI_CURSOR_SDK_${setting}=${maximum}, at least ${maximum + 1} requested in this ${scope}); batch withheld, automatic replay suppressed. Check completed tools before continuing.`,
        );
        ending ??= {
          by: "limit",
          reason: "capacity",
          parked: parked("capacity", detail),
          limitError: error,
        };
      } else if (reason)
        ending ??= { by: "bridge", reason, parked: parked(reason, detail) };
      controller.abort(error);
    },
    failPending(reason, observed) {
      if (
        !waiting ||
        target.signal?.aborted ||
        (controller.signal.aborted && !ending)
      )
        return;
      ending ??= { by: "run", reason, parked: parked(reason) };
      loss = ending.parked;
      usage = observed;
    },
    get ending() {
      return ending;
    },
    recordUsage(observed) {
      usage = observed;
    },
    confirmCancellation() {
      cancelled = true;
    },
    recordUnstopped() {
      unstopped = true;
    },
    pause(calls, text, due) {
      controller.signal.throwIfAborted();
      waiting = true;
      turn.resolve({ calls: [...calls], text, rolloverDue: multi && due });
      return results.promise;
    },
  };
  const final = Promise.resolve()
    .then(() =>
      complete({
        ...request,
        signal: controller.signal,
        park,
        onDelta: (event, signal) => target.onDelta?.(event, signal),
      }),
    )
    .finally(() => {
      closed = true;
      target.signal?.removeEventListener("abort", abort);
    });
  function replyFor(consumer: CompletionRequest) {
    return Promise.race([turn.promise, final]).catch((error: unknown) => {
      const spent = takeUsage();
      if (spent) consumer.onRunUsage?.(spent);
      throw error;
    });
  }

  return {
    first: replyFor(request),
    get failure() {
      return ending?.parked;
    },
    get loss() {
      return loss;
    },
    get open() {
      return !closed && !controller.signal.aborted;
    },
    get closed() {
      return closed;
    },
    get unstopped() {
      return unstopped;
    },
    takeUsage,
    async stop() {
      park.invalidate();
      await final.catch(() => {});
      return cancelled;
    },
    async resume(batch, next) {
      waiting = false;
      serve(next);
      const delivered = results;
      results = Promise.withResolvers();
      turn = Promise.withResolvers();
      const reply = replyFor(next);
      delivered.resolve(batch);
      try {
        return await reply;
      } catch (error) {
        if (park.ending?.by === "limit") throw park.ending.limitError;
        if (
          error instanceof RecoveryFailure ||
          error instanceof IncompleteBatchError
        )
          throw error;
        if (park.ending) throw park.ending.parked;
        const category = recoveryCategory(error);
        throw new RecoveryFailure(
          "continuation",
          { stage: "awaiting-output", category },
          error,
        );
      }
    },
  };
}
