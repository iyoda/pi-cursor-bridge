import { DEFAULT_CONFIG } from "./config.js";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type {
  SDKCustomTool,
  SDKCustomToolResult,
  TokenUsage,
} from "@cursor/sdk";
import type { CompletionRequest, CapturedCall } from "./bridge.js";
import type { createAttemptObserver } from "./attempt-observer.js";
/**
 * Executes already queued behind the first marker still belong to this batch.
 * The wait restarts when another execute arrives, and stops after a few quiet
 * turns. The limit keeps a callback that never settles from holding the handoff.
 */
const QUEUED_CAPTURE_TURNS = 8;
const QUEUED_CAPTURE_LIMIT = 64;

/** Owns SDK callback promises, preamble delivery and tool batch boundaries for one Run. */
export function createToolCapture(
  request: CompletionRequest,
  signal: AbortSignal,
  observer: ReturnType<typeof createAttemptObserver>,
  refresh: () => void,
) {
  const { trace } = observer;
  const { preambleQuietMs, maxBatch, maxCalls } =
    request.captureLimits ?? DEFAULT_CONFIG;
  let accepting = true;
  let sawOutput = false;
  let hookFailed = false;
  let wakeBatch: (() => void) | undefined;
  const calls: CapturedCall[] = [];
  const capturedIds = new Map<string, CapturedCall>();
  let conflictingCall = false;
  let parked = false;
  const resolvers: ((value: SDKCustomToolResult) => void)[] = [];
  const releases: (() => void)[] = [];
  const deltaWaiters: (() => void)[] = [];
  const toolWaiters: (() => void)[] = [];
  const startedIds = new Set<string>();
  const modelCalls = new Map<string, Omit<TokenUsage, "totalTokens">>();
  let preamble = "";
  let pendingDeltas = 0;
  let drainScheduled = false;
  let preambleOpen = true;
  let armQuiet: () => void = () => {};
  let captured!: () => void;
  function nextBatch() {
    return new Promise<undefined>((resolve) => {
      captured = () => resolve(undefined);
    });
  }
  let handoff = nextBatch();
  async function textBeforeTools(): Promise<void> {
    // execute() can run before the SDK flushes the text that precedes the
    // tool call. That text stays ahead of tool-call-started in the delta
    // stream, so keep accepting until the first marker after capture starts.
    // A marker that already arrived for this toolCallId closes in execute(),
    // so that order does not wait out the quiet period. A different call's
    // earlier marker does not. A quiet interval without a later delta, or a delta
    // that never returns, closes the preamble anyway. The marker restarts
    // that interval so a delta already in flight can finish.
    if (!preambleOpen && !pendingDeltas) return;
    let quiet = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        observer.mark("quiet");
        quiet = true;
        preambleOpen = false;
        for (const waiter of toolWaiters.splice(0)) waiter();
        for (const waiter of deltaWaiters.splice(0)) waiter();
      }, preambleQuietMs);
    };
    armQuiet = arm;
    arm();
    try {
      while (preambleOpen && !quiet) {
        await new Promise<void>((resolve) => {
          if (!preambleOpen || quiet) resolve();
          else toolWaiters.push(resolve);
        });
      }
      while (pendingDeltas > 0 && !quiet) {
        await new Promise<void>((resolve) => {
          deltaWaiters.push(resolve);
          if (pendingDeltas === 0 || quiet) resolve();
        });
      }
    } finally {
      clearTimeout(timer);
      armQuiet = () => {};
      preambleOpen = false;
    }
  }

  function closePreamble(): void {
    if (!preambleOpen) return;
    preambleOpen = false;
    // In-flight deltas keep a full quiet budget after the marker.
    armQuiet();
    for (const waiter of toolWaiters.splice(0)) waiter();
  }

  // setImmediate turns can elapse before the SDK dispatches the next
  // announced callback. Wait only for a known deficit, never infer calls.
  function waitForAnnounced(ms: number): Promise<void> {
    return new Promise((resolve) => {
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        wakeBatch = undefined;
        resolve();
      }
      const timer = setTimeout(done, ms);
      wakeBatch = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }
  async function captureBatch(): Promise<void> {
    try {
      await textBeforeTools();
      // A later execute can be queued a few turns after the marker. Each new
      // call restarts the wait. Cleanup still cancels the run before those
      // promises reject, so the SDK does not see a tool failure first.
      let idleTurns = 0;
      let until: number | undefined;
      for (
        let turn = 0;
        idleTurns < QUEUED_CAPTURE_TURNS &&
        turn < QUEUED_CAPTURE_LIMIT &&
        accepting &&
        !signal.aborted;
        turn += 1
      ) {
        const seen = calls.length;
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        idleTurns = calls.length === seen ? idleTurns + 1 : 0;
        if (
          idleTurns === QUEUED_CAPTURE_TURNS &&
          request.park?.multi &&
          accepting &&
          !signal.aborted &&
          startedIds.size > calls.length &&
          startedIds.size <= maxBatch
        ) {
          // One shared deadline per batch, including any later announcements.
          if (until === undefined) {
            observer.mark("callback-wait");
            until = performance.now() + Math.min(250, preambleQuietMs);
          }
          const left = Math.ceil(until - performance.now());
          if (left <= 0) break;
          await waitForAnnounced(left);
          if (calls.length !== seen) idleTurns = 0;
        }
      }
    } finally {
      observer.mark("captured");
      captured();
    }
  }

  return {
    calls,
    modelCalls,
    get handoff() {
      return handoff;
    },
    get callCount() {
      return capturedIds.size;
    },
    get conflictingCall() {
      return conflictingCall;
    },
    get preamble() {
      return preamble;
    },
    get sawTool() {
      return !!startedIds.size;
    },

    get sawOutput() {
      return sawOutput;
    },
    get hookFailed() {
      return hookFailed;
    },
    get missingCallbacks() {
      return startedIds.size > calls.length;
    },
    get canPark() {
      return (
        resolvers.length === calls.length &&
        pendingDeltas === 0 &&
        calls.length > 0 &&
        startedIds.size <= calls.length
      );
    },
    pause() {
      parked = true;
      // Decide before releasing this batch: after resume the SDK may issue
      // another full batch synchronously, too late to split it safely.
      return request.park!.pause(
        calls,
        preamble,
        maxCalls - capturedIds.size < maxBatch,
      );
    },
    resume(values: SDKCustomToolResult[]) {
      if (values.length !== resolvers.length)
        throw new Error("Incomplete Cursor tool result batch.");
      const batch = resolvers.splice(0);
      releases.length = 0;
      calls.length = 0;
      handoff = nextBatch();
      startedIds.clear();
      preamble = "";
      parked = false;
      preambleOpen = true;
      drainScheduled = false;
      batch.forEach((resolve, i) => resolve(values[i]!));
    },
    close() {
      accepting = false;
      wakeBatch?.();
    },
    release() {
      for (const release of releases.splice(0)) release();
    },
    tools() {
      const customTools: Record<string, SDKCustomTool> = Object.fromEntries(
        request.tools.map((tool, index) => [
          `pi_tool_${index}`,
          {
            description: `${tool.name}: ${tool.description}`,
            inputSchema: JSON.parse(JSON.stringify(tool.parameters)),
            execute(
              args: CapturedCall["arguments"],
              context: { toolCallId?: string },
            ) {
              if (!accepting || signal.aborted)
                return Promise.reject(new Error("Cursor run is closed."));
              const toolCallId = context.toolCallId;
              const duplicate =
                toolCallId !== undefined && capturedIds.has(toolCallId);
              const limit =
                calls.length >= maxBatch
                  ? "MAX_BATCH"
                  : capturedIds.size >= maxCalls
                    ? "MAX_CALLS"
                    : undefined;
              if (
                request.park &&
                (parked ||
                  duplicate ||
                  limit ||
                  (!request.park.multi && capturedIds.size))
              ) {
                request.park.invalidate(
                  request.park.multi && !parked && !duplicate
                    ? limit
                    : undefined,
                );
                return Promise.reject(
                  new Error("Duplicate, late, or excess Cursor tool request."),
                );
              }
              const call = {
                id: toolCallId ?? `pi-sdk-${randomUUID()}`,
                name: tool.name,
                arguments: args,
              };
              const prior = capturedIds.get(call.id);
              if (prior) {
                // Keep both SDK waiters parked until cancellation, but never
                // hand the same ID to Pi twice or guess between conflicting calls.
                if (!isDeepStrictEqual(prior, call)) conflictingCall = true;
              } else {
                capturedIds.set(call.id, call);
                calls.push(call);
                if (calls.length >= startedIds.size) wakeBatch?.();
                if (calls.length === 1) trace({ phase: "tool-captured" });
              }
              // A marker for this call can arrive before execute(). Another
              // call's marker must not close the preamble.
              if (toolCallId !== undefined && startedIds.has(toolCallId))
                closePreamble();
              if (!drainScheduled) {
                drainScheduled = true;
                void captureBatch().catch(() => captured());
              }
              return new Promise<SDKCustomToolResult>((resolve, reject) => {
                if (request.park) resolvers.push(resolve);
                releases.push(() =>
                  reject(
                    new Error("Execution delegated to Pi; SDK run cancelled."),
                  ),
                );
              });
            },
          },
        ]),
      );
      return customTools;
    },
    onDelta: (
      event: Parameters<NonNullable<CompletionRequest["onDelta"]>>[0],
    ) => {
      pendingDeltas += 1;
      const update = event.update;
      // Usage can arrive after the tool marker closes text delivery.
      if (
        accepting &&
        !signal.aborted &&
        update.type === "model-call-completed"
      ) {
        modelCalls.set(update.modelCallId, update.usage);
      }
      const include = preambleOpen;
      if (accepting && update.type === "tool-call-started") {
        if (parked) request.park?.invalidate();
        startedIds.add(update.callId);
        // The first marker after capture closes the preamble. Its callId
        // can differ from toolCallId; a marker that arrived earlier is
        // matched in execute() instead.
        if (drainScheduled && preambleOpen) closePreamble();
      } else if (drainScheduled && preambleOpen) {
        armQuiet();
      }
      const delivery = (async () => {
        try {
          if (!accepting || signal.aborted || !include) return;
          if (
            (update.type === "text-delta" ||
              update.type === "thinking-delta") &&
            update.text.length
          )
            sawOutput = true;
          if (update.type === "text-delta" && update.text.length)
            observer.firstText();
          refresh();
          try {
            await request.onDelta?.(event, signal);
          } catch (error) {
            hookFailed = true;
            throw error;
          }
          if (update.type === "text-delta") preamble += update.text;
        } finally {
          pendingDeltas -= 1;
          if (pendingDeltas === 0) {
            for (const waiter of deltaWaiters.splice(0)) waiter();
          }
        }
      })();
      return delivery;
    },
  };
}
