import { createBatchState, type CallbackWait } from "./batch-state.js";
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
const PREAMBLE_QUIET_MS = 1000;
// Pi joins text blocks without a separator, for example for `/copy`.
const TEXT_GAP = "\n\n";
type DeltaEvent = Parameters<NonNullable<CompletionRequest["onDelta"]>>[0];
const TEXT_BREAKS = new Set<InteractionUpdate["type"]>([
  "thinking-delta",
  "tool-call-completed",
  "user-message-appended",
]);
const HELD = new Set<InteractionUpdate["type"]>([
  ...TEXT_BREAKS,
  "text-delta",
  "thinking-completed",
]);

export function createToolCapture(
  request: CompletionRequest,
  signal: AbortSignal,
  observer: ReturnType<typeof createAttemptObserver>,
  refresh: () => void,
) {
  const { park } = request;
  const limits = request.captureLimits ?? DEFAULT_CONFIG;
  const wireNames = sdkToolNames(request.tools);
  const offered = new Set(wireNames);
  const capturedIds = new Map<string, CapturedCall>();
  const startedIds = new Set<string>();
  const completedIds = new Set<string>();
  const reservedIds = new Set<string>();
  const modelCalls = new Map<string, Omit<TokenUsage, "totalTokens">>();
  let accepting = true;
  let textOnly = false;
  let resumed = false;
  let hookFailed = false;
  let conflictingCall = false;
  let repeatedModelCall = false;
  let pendingDeltas = 0;
  let pendingLimit: ReturnType<typeof setImmediate> | undefined;
  let wakeBatch: ((end: CallbackWait["end"]) => void) | undefined;
  let wakePreamble = () => {};
  let restartQuiet = () => {};

  const calls: CapturedCall[] = [];
  let pending: PromiseWithResolvers<SDKCustomToolResult>[] = [];
  let executing: typeof pending = [];
  let handoff: PromiseWithResolvers<undefined>;
  let evidence = createBatchState(offered);
  let wait: { start: number; result?: CallbackWait } | undefined;
  let preamble: string;
  // The SDK's final text holds only what follows the last of TEXT_BREAKS.
  let earlierText: string;
  // If the model writes nothing after the tool results, the SDK's final text is
  // the last text before them, which an earlier message showed.
  let lastText = "";
  let lastTextEnded = false;
  // Like lastText, but with text that Pi did not get.
  let sdkText = "";
  const held: DeltaEvent[] = [];
  let heldShown: Promise<void> | undefined;
  let showingHeld = false;
  let needsGap: boolean;
  let textSplit: boolean;
  let preambleOpen: boolean;
  let sawOutput: boolean;
  let collecting: boolean;
  let parked: boolean;
  let carried: boolean;
  // Held calls that were complete when their step closed.
  let verified = 0;
  let rejected = 0;
  function reserveIds() {
    for (const ids of [startedIds, capturedIds.keys()])
      for (const id of ids) reservedIds.add(id);
  }
  function startMessage() {
    preamble = earlierText = "";
    textSplit = sawOutput = needsGap = false;
  }
  function startBatch() {
    carried = calls.length > 0 || !evidence.settled;
    if (!carried) evidence = createBatchState(offered);
    handoff = Promise.withResolvers();
    wait = undefined;
    preambleOpen = !carried;
    collecting = parked = false;
  }
  startMessage();
  startBatch();

  const open = () => accepting && !signal.aborted;
  function limitFor(added = 0): number | undefined {
    const width = Math.max(
      verified + evidence.announced - evidence.handed,
      calls.length + added,
    );
    if (capturedIds.size + rejected - calls.length + width > limits.maxCalls)
      return limits.maxCalls;
  }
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
        if (showingHeld) return restartQuiet();
        observer.measured.quietTimeout = true;
        quiet = true;
        preambleOpen = false;
        wakePreamble();
      }, PREAMBLE_QUIET_MS);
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
    const ordinary = left(BATCH_GRACE_MS);
    if (ordinary > 0) await pause(ordinary);
    const extended = left(limits.mcpWaitMs);
    if (
      open() &&
      (park || evidence.awaitsRejection) &&
      limits.mcpWaitMs > BATCH_GRACE_MS &&
      extended > 0 &&
      evidence.extendMcpWait()
    )
      await pause(extended);
  }
  async function collectBatch() {
    collecting = true;
    observer.start("toolWait");
    if (calls.length) observer.trace({ phase: "tool-captured" });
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
          (park || evidence.hasListing) &&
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
    const limit = limitFor(1);
    const reserved = toolCallId !== undefined && reservedIds.has(toolCallId);
    conflictingCall ||= reserved;
    const late =
      toolCallId === undefined
        ? parked
        : reserved || capturedIds.has(toolCallId);
    if (park && (late || limit)) {
      evidence.noteCall();
      park.invalidate(late ? undefined : limit, "late-call", evidence.detail);
      throw new Error("Duplicate, late, or excess Cursor tool request.");
    }
    const id = toolCallId ?? `pi-sdk-${randomUUID()}`;
    const call = { id, name, arguments: args };
    const prior = capturedIds.get(id);
    if (prior) {
      evidence.noteCall(true);
      conflictingCall ||= !isDeepStrictEqual(prior, call);
    } else {
      capturedIds.set(id, call);
      calls.push(call);
      evidence.capture(toolCallId, wireName, args, parked && !evidence.handed);
      wakeIfSettled();
      if (parked && evidence.contradictory) {
        park?.invalidate(undefined, "late-call", evidence.detail);
        throw new Error("Inconsistent late Cursor tool request.");
      }
    }
    if (toolCallId !== undefined && evidence.hasMarker(toolCallId))
      closePreamble();
    if (!collecting && !parked) void collectBatch().catch(() => {});
  }

  function observeBatch(update: InteractionUpdate) {
    const marker = update.type === "tool-call-started";
    const listing = update.type === "tool-requests-listed";
    if (
      (parked || carried || evidence.settled) &&
      update.type === "step-started"
    ) {
      const next = evidence.nextStep(update.stepId);
      if (next) {
        reserveIds();
        evidence = next;
        verified = calls.length;
      }
    }
    const repeated =
      marker &&
      reservedIds.has(update.callId) &&
      !evidence.hasMarker(update.callId);
    const unexpected =
      marker &&
      (startedIds.has(update.callId) || !evidence.canHold(update.toolCall));
    conflictingCall ||= repeated;
    const seenId =
      marker &&
      (startedIds.has(update.callId) || completedIds.has(update.callId));
    if (marker) startedIds.add(update.callId);
    if (update.type === "tool-call-completed") completedIds.add(update.callId);
    const before = evidence.rejected;
    evidence.observe(update, seenId);
    rejected += evidence.rejected - before;
    const limit = park && (marker || listing) ? limitFor() : undefined;
    const state = evidence.status();
    if (textOnly && (marker || listing || update.type === "partial-tool-call"))
      park?.invalidate(undefined, "summary");
    else if (limit && listing && !parked && !calls.length)
      // The SDK can flush usage just after a listing.
      pendingLimit ??= setImmediate(() => park?.invalidate(limit));
    else if (
      limit ||
      repeated ||
      (parked && (unexpected || evidence.contradictory))
    )
      park?.invalidate(
        repeated ? undefined : limit,
        marker ? "late-marker" : "late-batch",
        evidence.detail,
      );
    wakeIfSettled(state);
    if (!collecting || !preambleOpen) return;
    if (marker) closePreamble();
    else restartQuiet();
  }

  async function deliver(event: DeltaEvent, wasHeld = false) {
    const { update } = event;
    const text =
      update.type === "text-delta" || update.type === "thinking-delta"
        ? update.text
        : "";
    let gap = "";
    if (TEXT_BREAKS.has(update.type)) lastTextEnded = true;
    if (text && update.type === "text-delta") {
      if (needsGap && textSplit && preamble.trim()) {
        gap = TEXT_GAP;
        event = { update: { ...update, text: gap + text } };
      }
      if (lastTextEnded) lastText = sdkText = "";
      lastTextEnded = false;
      sdkText += text;
      observer.firstText();
    }
    if (text) sawOutput = true;
    refresh();
    try {
      await request.onDelta?.(event, signal);
    } catch (error) {
      hookFailed = true;
      throw error;
    }
    if (TEXT_BREAKS.has(update.type)) textSplit = true;
    if (update.type === "user-message-appended") needsGap = true;
    if (text && update.type === "text-delta") {
      if (textSplit) earlierText = preamble + gap;
      if (text.trim()) needsGap = wasHeld;
      textSplit = false;
      preamble += gap + text;
      lastText += text;
    }
  }

  async function showHeld() {
    showingHeld = true;
    pendingDeltas++;
    try {
      for (let event of held.splice(0)) {
        if (!open()) return;
        const { update } = event;
        if (
          update.type === "text-delta" &&
          !preamble &&
          !lastTextEnded &&
          sdkText
        ) {
          if (!update.text.trim()) {
            sdkText += update.text;
            continue;
          }
          // The tool call cut this text. `pi -p` prints only the last message,
          // so show the text from its start.
          event = { update: { ...update, text: sdkText + update.text } };
          lastText = sdkText = "";
        }
        await deliver(event, true);
      }
    } catch (error) {
      handoff.reject(error);
      throw error;
    } finally {
      showingHeld = false;
      restartQuiet();
      if (!--pendingDeltas) wakePreamble();
    }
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
    reply(finalText = "") {
      if (!preamble && lastText.trim() && finalText === lastText)
        return { answered: true };
      return { text: finalText && earlierText + finalText };
    },
    get progress() {
      return {
        output: sawOutput,
        tool: parked || evidence.announced > 0 || calls.length > 0,
        hookFailed,
        missingCallbacks: evidence.missesCall,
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
      if (parked || calls.length || !evidence.settled)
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
      const results = park!.pause(
        calls,
        preamble,
        capturedIds.size + rejected >= limits.rolloverAt,
      );
      evidence.handOff();
      reserveIds();
      executing = pending;
      pending = [];
      calls.length = verified = 0;
      startMessage();
      return results;
    },
    get heldShown() {
      return heldShown;
    },
    get resumed() {
      return resumed;
    },
    resume(values: SDKCustomToolResult[]) {
      resumed = true;
      if (values.length !== executing.length)
        throw new Error("Incomplete Cursor tool result batch.");
      startBatch();
      executing.forEach(({ resolve }, i) => resolve(values[i]!));
      executing = [];
      heldShown = held.length ? showHeld() : undefined;
      heldShown?.catch(() => {});
      if (carried) void collectBatch().catch(() => {});
    },
    close() {
      accepting = false;
      clearImmediate(pendingLimit);
      wakeBatch?.("interrupted");
      wakePreamble();
    },
    release() {
      for (const { reject } of [...executing, ...pending])
        reject(new Error("Execution delegated to Pi; SDK run cancelled."));
    },
    tools(): Record<string, SDKCustomTool> {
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
    async onDelta(event: DeltaEvent) {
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
        if (!open()) return;
        if (!visible) {
          if (HELD.has(update.type)) held.push(event);
          return;
        }
        if (heldShown) {
          await heldShown;
          if (!open()) return;
        }
        await deliver(event);
      } finally {
        if (!--pendingDeltas) wakePreamble();
      }
    },
  };
}
