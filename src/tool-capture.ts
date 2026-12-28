import { createBatchState, type CallbackWait } from "./batch-state.js";
import { exceedsCapacity, rolloverDue } from "./run-capacity.js";
import { DEFAULT_CONFIG } from "./config.js";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type {
  InteractionUpdate,
  SDKCustomTool,
  SDKCustomToolResult,
  TokenUsage,
} from "@cursor/sdk";
import type { CompletionRequest, CapturedCall } from "./run-contract.js";
import type { createAttemptObserver } from "./attempt-observer.js";
import { sdkToolNames } from "./tool-names.js";
const QUEUED_CAPTURE_TURNS = 8;
const QUEUED_CAPTURE_LIMIT = 64;
const BATCH_GRACE_MS = 250;

export function createToolCapture(
  request: CompletionRequest,
  signal: AbortSignal,
  observer: ReturnType<typeof createAttemptObserver>,
  refresh: () => void,
) {
  const { park } = request;
  const limits = request.captureLimits ?? DEFAULT_CONFIG;
  const { preambleQuietMs, mcpWaitMs = DEFAULT_CONFIG.mcpWaitMs } = limits;
  const capturedIds = new Map<string, CapturedCall>();
  const modelCalls = new Map<string, Omit<TokenUsage, "totalTokens">>();
  let accepting = true;
  let textOnly = false;
  let hookFailed = false;
  let conflictingCall = false;
  let repeatedModelCall = false;
  let pendingDeltas = 0;
  let pendingLimit: ReturnType<typeof setImmediate> | undefined;
  let wakeBatch: ((end: CallbackWait["end"]) => void) | undefined;
  let wakePreamble = () => {};
  let restartQuiet = () => {};

  const calls: CapturedCall[] = [];
  let pending: PromiseWithResolvers<SDKCustomToolResult>[];
  let handoff: PromiseWithResolvers<undefined>;
  let evidence: ReturnType<typeof createBatchState>;
  let wait: { start: number; result?: CallbackWait } | undefined;
  let preamble: string;
  let preambleOpen: boolean;
  let sawOutput: boolean;
  let collecting: boolean;
  let parked: boolean;
  function startBatch() {
    calls.length = 0;
    pending = [];
    handoff = Promise.withResolvers();
    evidence = createBatchState();
    wait = undefined;
    preamble = "";
    preambleOpen = true;
    sawOutput = collecting = parked = false;
  }
  startBatch();

  const open = () => accepting && !signal.aborted;
  const limitFor = (width: number) =>
    exceedsCapacity(limits, capturedIds.size - calls.length, width);
  const needsGrace = (state = evidence.status()) =>
    state === "missing" || (state === "ready" && evidence.narrowed);
  function wakeIfSettled(state = evidence.status()) {
    if (
      evidence.extended
        ? state !== "missing" || !evidence.hasPendingMcp()
        : !needsGrace(state)
    )
      wakeBatch?.(state === "missing" ? "ineligible" : state);
  }

  async function textBeforeTools() {
    // execute() can run before the SDK flushes the text that precedes the
    // tool call.
    if (!preambleOpen && !pendingDeltas) return;
    let quiet = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    restartQuiet = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        observer.measured.quietTimeout = true;
        quiet = true;
        preambleOpen = false;
        wakePreamble();
      }, preambleQuietMs);
    };
    restartQuiet();
    while (accepting && !quiet && (preambleOpen || pendingDeltas))
      await new Promise<void>((resolve) => {
        wakePreamble = resolve;
      });
    clearTimeout(timer);
    restartQuiet = () => {};
    preambleOpen = false;
  }
  function closePreamble() {
    if (!preambleOpen) return;
    preambleOpen = false;
    restartQuiet();
    wakePreamble();
  }

  function finishWait(end: CallbackWait["end"]) {
    if (wait && !wait.result) {
      wait.result = {
        end,
        elapsedMs: Math.round(performance.now() - wait.start),
      };
      observer.noteWait(wait.result);
    }
    return wait?.result;
  }
  async function waitForCallbacks() {
    if (!wait) {
      observer.measured.callbackWaits++;
      wait = { start: performance.now() };
    }
    const current = wait;
    const left = (ms: number) =>
      Math.ceil(current.start + ms - performance.now());
    async function pause(ms: number) {
      current.result = undefined;
      const { promise, resolve } = Promise.withResolvers<void>();
      const end = (reason: CallbackWait["end"]) => {
        finishWait(reason);
        resolve();
      };
      const interrupt = () => end("interrupted");
      const timer = setTimeout(end, ms, "deadline");
      wakeBatch = end;
      signal.addEventListener("abort", interrupt, { once: true });
      await promise;
      clearTimeout(timer);
      signal.removeEventListener("abort", interrupt);
      wakeBatch = undefined;
    }
    const ordinary = left(Math.min(BATCH_GRACE_MS, preambleQuietMs));
    if (ordinary > 0) await pause(ordinary);
    const extended = left(mcpWaitMs);
    if (
      open() &&
      park?.multi &&
      mcpWaitMs > BATCH_GRACE_MS &&
      extended > 0 &&
      evidence.extendMcpWait()
    )
      await pause(extended);
  }
  async function collectBatch() {
    try {
      await textBeforeTools();
      let idle = 0;
      for (
        let turn = 1;
        idle < QUEUED_CAPTURE_TURNS && turn <= QUEUED_CAPTURE_LIMIT && open();
        turn++
      ) {
        const seen = calls.length;
        await new Promise((resolve) => setImmediate(resolve));
        idle = calls.length === seen ? idle + 1 : 0;
        if (
          (idle === QUEUED_CAPTURE_TURNS || turn === QUEUED_CAPTURE_LIMIT) &&
          (park?.multi || evidence.hasListing) &&
          open() &&
          needsGrace()
        ) {
          await waitForCallbacks();
          if (calls.length !== seen) idle = 0;
        }
      }
    } finally {
      observer.stop("toolWait");
      handoff.resolve(undefined);
    }
  }

  function capture(
    wireName: string,
    name: string,
    args: CapturedCall["arguments"],
    toolCallId: string | undefined,
  ) {
    if (!open()) throw new Error("Cursor run is closed.");
    if (textOnly) {
      park?.invalidate(undefined, "summary");
      throw new Error("Cursor run is text only.");
    }
    const limit = limitFor(Math.max(evidence.announced, calls.length + 1));
    const late =
      parked || (toolCallId !== undefined && capturedIds.has(toolCallId));
    if (park && (late || limit || (!park.multi && capturedIds.size))) {
      park.invalidate(park.multi && !late ? limit : undefined, "late-call");
      throw new Error("Duplicate, late, or excess Cursor tool request.");
    }
    const id = toolCallId ?? `pi-sdk-${randomUUID()}`;
    const call = { id, name, arguments: args };
    const prior = capturedIds.get(id);
    if (prior) conflictingCall ||= !isDeepStrictEqual(prior, call);
    else {
      capturedIds.set(id, call);
      calls.push(call);
      evidence.capture(toolCallId, wireName, args);
      wakeIfSettled();
      if (calls.length === 1) {
        observer.start("toolWait");
        observer.trace({ phase: "tool-captured" });
      }
    }
    if (toolCallId !== undefined && evidence.hasMarker(toolCallId))
      closePreamble();
    if (!collecting) {
      collecting = true;
      void collectBatch().catch(() => {});
    }
  }

  function observeBatch(update: InteractionUpdate) {
    evidence.observe(update);
    const marker = update.type === "tool-call-started";
    const listing = update.type === "tool-requests-listed";
    const limit =
      park?.multi && (marker || listing)
        ? limitFor(evidence.announced)
        : undefined;
    const state = evidence.status();
    if (textOnly && (marker || listing || update.type === "partial-tool-call"))
      park?.invalidate(undefined, "summary");
    else if (limit && listing && !calls.length)
      // The SDK can flush usage just after a listing.
      pendingLimit ??= setImmediate(() => park?.invalidate(limit));
    else if (limit || (parked && (marker || state !== "ready")))
      park?.invalidate(limit, marker ? "late-marker" : "late-batch");
    wakeIfSettled(state);
    if (!collecting || !preambleOpen) return;
    if (marker) closePreamble();
    else restartQuiet();
  }

  return {
    calls,
    modelCalls,
    get handoff() {
      return handoff.promise;
    },
    get callCount() {
      return capturedIds.size;
    },
    get conflictingCall() {
      return conflictingCall;
    },
    get repeatedModelCall() {
      return repeatedModelCall;
    },
    get preamble() {
      return preamble;
    },
    get progress() {
      return {
        output: sawOutput,
        tool: evidence.announced > 0 || calls.length > 0,
        hookFailed,
        missingCallbacks: evidence.status() === "missing",
      };
    },
    checkBatch(at: "capture" | "terminal") {
      const error = evidence.error(!park, finishWait("interrupted"));
      return (
        error && {
          error,
          batch: `${error.detail}; at=${at}, waited=${wait ? "yes" : "no"}`,
        }
      );
    },
    restrictToText() {
      textOnly = true;
      if (parked || calls.length || evidence.announced)
        park?.invalidate(undefined, "summary");
    },
    get canPark() {
      return (
        pending.length === calls.length &&
        pendingDeltas === 0 &&
        calls.length > 0 &&
        evidence.status() === "ready"
      );
    },
    pause() {
      parked = true;
      return park!.pause(
        calls,
        preamble,
        rolloverDue(limits, capturedIds.size),
      );
    },
    resume(values: SDKCustomToolResult[]) {
      if (values.length !== pending.length)
        throw new Error("Incomplete Cursor tool result batch.");
      const batch = pending;
      startBatch();
      batch.forEach(({ resolve }, i) => resolve(values[i]!));
    },
    close() {
      accepting = false;
      clearImmediate(pendingLimit);
      wakeBatch?.("interrupted");
      wakePreamble();
    },
    release() {
      for (const { reject } of pending)
        reject(new Error("Execution delegated to Pi; SDK run cancelled."));
    },
    tools(): Record<string, SDKCustomTool> {
      const wireNames = sdkToolNames(request.tools);
      return Object.fromEntries(
        request.tools.map((tool, index) => [
          wireNames[index]!,
          {
            description: tool.description,
            inputSchema: JSON.parse(JSON.stringify(tool.parameters)),
            execute(
              args: CapturedCall["arguments"],
              { toolCallId }: { toolCallId?: string },
            ) {
              const result = Promise.withResolvers<SDKCustomToolResult>();
              try {
                capture(wireNames[index]!, tool.name, args, toolCallId);
                pending.push(result);
              } catch (error) {
                result.reject(error);
              }
              return result.promise;
            },
          },
        ]),
      );
    },
    async onDelta(
      event: Parameters<NonNullable<CompletionRequest["onDelta"]>>[0],
    ) {
      const { update } = event;
      const visible = preambleOpen;
      pendingDeltas++;
      if (open()) {
        if (update.type === "model-call-completed") {
          repeatedModelCall ||= modelCalls.has(update.modelCallId);
          modelCalls.set(update.modelCallId, update.usage);
        }
        observeBatch(update);
      }
      try {
        if (!open() || !visible) return;
        const text =
          update.type === "text-delta" || update.type === "thinking-delta"
            ? update.text
            : "";
        if (text) sawOutput = true;
        if (text && update.type === "text-delta") observer.firstText();
        refresh();
        try {
          await request.onDelta?.(event, signal);
        } catch (error) {
          hookFailed = true;
          throw error;
        }
        if (update.type === "text-delta") preamble += text;
      } finally {
        if (!--pendingDeltas) wakePreamble();
      }
    },
  };
}
