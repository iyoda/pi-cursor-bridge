import { BatchState, type CallbackWait } from "./batch-state.js";
import { exceedsCapacity, rolloverDue } from "./run-capacity.js";
import { DEFAULT_CONFIG } from "./config.js";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type {
  SDKCustomTool,
  SDKCustomToolResult,
  TokenUsage,
} from "@cursor/sdk";
import type { CompletionRequest, CapturedCall } from "./run-contract.js";
import type { createAttemptObserver } from "./attempt-observer.js";
import { sdkToolNames } from "./tool-names.js";
/**
 * Executes already queued behind the first marker still belong to this batch.
 * The wait restarts when another execute arrives, and stops after a few quiet
 * turns. The limit keeps a callback that never settles from holding the handoff.
 */
const QUEUED_CAPTURE_TURNS = 8;
const QUEUED_CAPTURE_LIMIT = 64;
const BATCH_GRACE_MS = 250;

export function createToolCapture(
  request: CompletionRequest,
  signal: AbortSignal,
  observer: ReturnType<typeof createAttemptObserver>,
  refresh: () => void,
) {
  const { trace } = observer;
  const limits = request.captureLimits ?? DEFAULT_CONFIG;
  const { preambleQuietMs, mcpWaitMs = DEFAULT_CONFIG.mcpWaitMs } = limits;
  let accepting = true;
  let pendingLimit: ReturnType<typeof setImmediate> | undefined;
  let sawOutput = false;
  let hookFailed = false;
  let wait: { start: number; result?: CallbackWait } | undefined;
  let wakeBatch: ((end: CallbackWait["end"]) => void) | undefined;
  const calls: CapturedCall[] = [];
  const capturedIds = new Map<string, CapturedCall>();
  let evidence = new BatchState();
  const batchStatus = () => evidence.status(calls.length);
  // A contracted MCP group keeps the same bounded grace period as a
  // deficit. A late extra start or callback must invalidate the whole group.
  const needsGrace = (state = batchStatus()) =>
    state === "missing" || (state === "ready" && evidence.narrowed);
  function wakeIfSettled(state = batchStatus()) {
    if (!wakeBatch) return;
    if (
      evidence.extendedMcpWait
        ? state !== "missing" || !evidence.hasPendingMcp(calls.length)
        : !needsGrace(state)
    )
      wakeBatch(state === "missing" ? "ineligible" : state);
  }
  const limitFor = (width: number) =>
    exceedsCapacity(limits, capturedIds.size - calls.length, width);
  let conflictingCall = false;
  let parked = false;
  let textOnly = false;
  const resolvers: ((value: SDKCustomToolResult) => void)[] = [];
  const releases: (() => void)[] = [];
  const deltaWaiters: (() => void)[] = [];
  const toolWaiters: (() => void)[] = [];
  let repeatedModelCall = false;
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
      while (accepting && preambleOpen && !quiet) {
        await new Promise<void>((resolve) => {
          if (!preambleOpen || quiet) resolve();
          else toolWaiters.push(resolve);
        });
      }
      while (accepting && pendingDeltas > 0 && !quiet) {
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

  // The Run can finish while waiting. Freeze the same snapshot for the
  // public error and metrics before cleanup wakes the timer.
  function finishWait(end: CallbackWait["end"]) {
    if (!wait) return;
    if (!wait.result) {
      wait.result = {
        end,
        elapsedMs: Math.round(performance.now() - wait.start),
      };
      observer.noteWait(wait.result);
    }
    return wait.result;
  }

  // setImmediate turns can elapse before the SDK dispatches the next
  // announced callback. Never infer calls from notifications.
  function waitForAnnounced(ms: number): Promise<void> {
    // Grace and MCP extension share a clock. Record what actually woke the
    // last phase, not whether the clock happens to be past its deadline.
    if (wait) wait.result = undefined;
    return new Promise((resolve) => {
      const interrupt = () => done("interrupted");
      function done(end: CallbackWait["end"]) {
        clearTimeout(timer);
        signal.removeEventListener("abort", interrupt);
        wakeBatch = undefined;
        finishWait(end);
        resolve();
      }
      const timer = setTimeout(() => done("deadline"), ms);
      wakeBatch = done;
      signal.addEventListener("abort", interrupt, { once: true });
    });
  }
  async function captureBatch(): Promise<void> {
    try {
      await textBeforeTools();
      // A later execute can be queued a few turns after the marker. Each new
      // call restarts the wait. Cleanup still cancels the run before those
      // promises reject, so the SDK does not see a tool failure first.
      let idleTurns = 0;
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
        // A wide, staggered batch may exhaust the turn budget without
        // ever going quiet. Give it the same bounded wait, not another drain.
        if (
          (idleTurns === QUEUED_CAPTURE_TURNS ||
            turn + 1 === QUEUED_CAPTURE_LIMIT) &&
          (request.park?.multi || evidence.hasListing) &&
          accepting &&
          !signal.aborted &&
          needsGrace()
        ) {
          // Both windows share one origin. More notifications never restart
          // the clock. A complete ordinary group never incurs the longer wait.
          if (!wait) {
            observer.mark("callback-wait");
            wait = { start: performance.now() };
          }
          const ordinary = Math.min(BATCH_GRACE_MS, preambleQuietMs);
          const left = Math.ceil(wait.start + ordinary - performance.now());
          if (left > 0) await waitForAnnounced(left);
          const remaining = Math.ceil(
            wait.start + mcpWaitMs - performance.now(),
          );
          if (
            accepting &&
            !signal.aborted &&
            request.park?.multi &&
            mcpWaitMs > BATCH_GRACE_MS &&
            remaining > 0 &&
            evidence.extendMcpWait(calls.length)
          ) {
            await waitForAnnounced(remaining);
          }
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
    get repeatedModelCall() {
      return repeatedModelCall;
    },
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
      return evidence.announced > 0;
    },

    get sawOutput() {
      return sawOutput;
    },
    get hookFailed() {
      return hookFailed;
    },
    get waitedForBatch() {
      return !!wait;
    },
    get missingCallbacks() {
      return batchStatus() === "missing";
    },
    checkBatch() {
      // Only replay tolerates unrelated, unlisted non-MCP markers.
      return evidence.error(
        calls.length,
        !request.park,
        finishWait("interrupted"),
      );
    },
    // An SDK summary can finish the current reply, never start a new batch.
    restrictToText() {
      textOnly = true;
      if (parked || calls.length || evidence.announced)
        request.park?.invalidate(undefined, "summary");
    },
    get canPark() {
      return (
        resolvers.length === calls.length &&
        pendingDeltas === 0 &&
        calls.length > 0 &&
        batchStatus() === "ready"
      );
    },
    pause() {
      parked = true;
      // The soft threshold never splits a batch. Only after Pi returns the
      // complete results may the owner replace this Run instead of resuming.
      return request.park!.pause(
        calls,
        preamble,
        rolloverDue(limits, capturedIds.size),
      );
    },
    resume(values: SDKCustomToolResult[]) {
      if (values.length !== resolvers.length)
        throw new Error("Incomplete Cursor tool result batch.");
      const batch = resolvers.splice(0);
      releases.length = 0;
      calls.length = 0;
      handoff = nextBatch();
      evidence = new BatchState();
      wait = undefined;
      preamble = "";
      sawOutput = false;
      parked = false;
      preambleOpen = true;
      drainScheduled = false;
      batch.forEach((resolve, i) => resolve(values[i]!));
    },
    close() {
      accepting = false;
      clearImmediate(pendingLimit);
      wakeBatch?.("interrupted");
      for (const waiter of toolWaiters.splice(0)) waiter();
      for (const waiter of deltaWaiters.splice(0)) waiter();
    },
    release() {
      for (const release of releases.splice(0)) release();
    },
    tools(): Record<string, SDKCustomTool> {
      if (!request.tools.length) return {};
      const wireNames = sdkToolNames(request.tools);
      return Object.fromEntries(
        request.tools.map((tool, index) => [
          wireNames[index]!,
          {
            description: tool.description,
            inputSchema: JSON.parse(JSON.stringify(tool.parameters)),
            execute(
              args: CapturedCall["arguments"],
              context: { toolCallId?: string },
            ) {
              if (!accepting || signal.aborted)
                return Promise.reject(new Error("Cursor run is closed."));
              if (textOnly) {
                request.park?.invalidate(undefined, "summary");
                return Promise.reject(new Error("Cursor run is text only."));
              }
              const toolCallId = context.toolCallId;
              const duplicate =
                toolCallId !== undefined && capturedIds.has(toolCallId);
              const limit = limitFor(
                Math.max(evidence.announced, calls.length + 1),
              );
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
                  "late-call",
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
                evidence.capture(toolCallId, wireNames[index]!, args);
                wakeIfSettled();
                if (calls.length === 1) trace({ phase: "tool-captured" });
              }
              // A marker for this call can arrive before execute(). Another
              // call's marker must not close the preamble.
              if (toolCallId !== undefined && evidence.hasMarker(toolCallId))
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
        if (modelCalls.has(update.modelCallId)) repeatedModelCall = true;
        modelCalls.set(update.modelCallId, update.usage);
      }
      const include = preambleOpen;
      if (accepting && !signal.aborted) {
        evidence.observe(update, calls.length);
        const marker = update.type === "tool-call-started";
        const listing = update.type === "tool-requests-listed";
        const limit =
          request.park?.multi && (marker || listing)
            ? limitFor(evidence.announced)
            : undefined;
        const state = batchStatus();
        if (
          textOnly &&
          (marker || listing || update.type === "partial-tool-call")
        ) {
          request.park?.invalidate(undefined, "summary");
        } else if (limit && listing && !calls.length) {
          // The SDK can flush usage just after a listing. Allow this burst,
          // but reject at the first marker/execute or next turn, whichever
          // comes first. No callback is required to enforce the hard cap.
          pendingLimit ??= setImmediate(() => request.park?.invalidate(limit));
        } else if (limit || (parked && (marker || state !== "ready"))) {
          request.park?.invalidate(
            limit,
            marker ? "late-marker" : "late-batch",
          );
        }
        wakeIfSettled(state);
        if (drainScheduled && preambleOpen) {
          if (marker) closePreamble();
          else armQuiet();
        }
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
