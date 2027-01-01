import type { InteractionUpdate } from "@cursor/sdk";
import { isDeepStrictEqual } from "node:util";

type ToolCall = Extract<
  InteractionUpdate,
  { type: "tool-call-started" }
>["toolCall"];
const CUSTOM_TOOLS = "custom-user-tools";
const MAX_WIDTH = 64;
const MAX_EVENTS = 16;

export interface CallbackWait {
  end: "deadline" | "ready" | "conflict" | "ineligible" | "interrupted";
  elapsedMs: number;
}

type BatchIssue =
  | "step-boundary"
  | "mixed-marker-models"
  | "unverified-tools"
  | "multiple-completions"
  | "listing-conflict"
  | "count-exceeded"
  | "missing-marker"
  | "missing-callbacks";

export class IncompleteBatchError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(
      `Cursor tool batch incomplete or inconsistent (${detail}); batch withheld, automatic replay suppressed. Check completed tools before continuing.`,
    );
    this.detail = detail;
  }
}

// Bound public counts: Pi also searches error text for retryable HTTP codes.
function count(n: number | undefined) {
  if (n === undefined) return "none";
  if (!Number.isSafeInteger(n) || n < 0) return "invalid";
  return n > MAX_WIDTH ? "over-64" : String(n);
}

type Trail = { events: string[]; late?: string[] };

export function createBatchState(
  toolNames: ReadonlySet<string>,
  { events, late }: Trail = { events: [] },
) {
  const started = new Map<string, ToolCall>();
  const callbacks = new Map<
    string,
    { wireName: string; args: Record<string, unknown> }
  >();
  let captured = 0;
  let handed = 0;
  let rejected = 0;
  let needsStarts = false;
  let followed = false;
  // The current step began in this evidence and has not reported usage or end.
  let stepOpen = false;
  let exact = true;
  let changed: string | undefined;
  let listed: number | undefined;
  let plan: number | undefined;
  let step: number | undefined;
  let conflict: BatchIssue | undefined;
  let extended = false;
  let listedAfterStarts = false;
  let completionId: string | null | undefined;
  let markerId: string | null | undefined;
  // A listing in the step after a plan: another plan if that step closes
  // without tools, otherwise the listing of the step itself.
  let relisted: number | undefined;
  let planId: string | null | undefined;
  let stepCompletionId: string | null | undefined;
  const replacedPlans = new Set<string>();
  let listingScope: "step" | "carried" | "plan" | "dispatch" = "step";
  let phase: "open" | "reported" | "closed" | "awaiting-marker" | "continued" =
    "open";

  const note = (event: string) => {
    const list = late ?? events;
    if (list.length >= MAX_EVENTS) return;
    if (event !== "partial" || list.at(-1) !== event) list.push(event);
  };
  const joined = (list: string[]) =>
    (list.length < MAX_EVENTS
      ? list
      : [...list.slice(0, MAX_EVENTS - 1), "..."]
    ).join("/");
  const sameId = (seen: string | null | undefined, id: string) =>
    seen === undefined || seen === id ? id : null;
  const announced = () =>
    Math.max(plan ?? 0, listed ?? 0, relisted ?? 0, started.size);
  const allStarts = (test: (tool: ToolCall) => boolean) =>
    [...started.values()].every(test);

  // The local SDK emits MCP starts and dispatches custom callbacks through
  // separate channels.
  function paired() {
    if (started.size !== callbacks.size) return false;
    const pending = new Map(callbacks);
    for (const [id, tool] of started) {
      const call = pending.get(id);
      if (!call) continue;
      if (!tool) return false;
      if (tool.type === "mcp") {
        const {
          providerIdentifier = rejected ? undefined : CUSTOM_TOOLS,
          toolName = rejected ? undefined : call.wireName,
          args = rejected ? {} : call.args,
        } = tool.args;
        if (
          providerIdentifier !== CUSTOM_TOOLS ||
          toolName !== call.wireName ||
          !isDeepStrictEqual(args, call.args)
        )
          return false;
      }
      pending.delete(id);
    }
    for (const [id, tool] of started) {
      if (callbacks.has(id)) continue;
      if (tool?.type !== "mcp" || tool.args.providerIdentifier !== CUSTOM_TOOLS)
        return false;
      const { toolName, args } = tool.args;
      const match = [...pending].find(
        ([, call]) =>
          call.wireName === toolName && isDeepStrictEqual(args, call.args),
      );
      if (!match) return false;
      pending.delete(match[0]);
    }
    return pending.size === 0;
  }

  function list(width: number) {
    note(`list:${count(width)}`);
    exact &&= stepOpen;
    // It can count the calls of either step.
    if (followed) {
      changed ??= count(width);
      conflict ??= "listing-conflict";
      return;
    }
    if (
      listed === undefined &&
      step !== undefined &&
      phase === "open" &&
      captured === handed &&
      !rejected &&
      started.size > 0 &&
      started.size < width &&
      width <= MAX_WIDTH
    )
      listedAfterStarts = true;
    // The adjacent step can declare more OR fewer tools than generation.
    if (
      phase === "continued" &&
      listingScope === "plan" &&
      captured === handed &&
      completionId &&
      markerId &&
      completionId !== markerId &&
      !replacedPlans.has(markerId) &&
      width > 0 &&
      width === started.size &&
      allStarts((tool) => tool?.type === "mcp")
    ) {
      plan = Math.max(plan ?? 0, listed!);
      listed = width;
      listingScope = "dispatch";
      return;
    }
    if (
      phase === "awaiting-marker" &&
      listingScope === "plan" &&
      !conflict &&
      !started.size &&
      !captured &&
      planId &&
      Number.isSafeInteger(width) &&
      width > 0
    ) {
      relisted = width;
      listingScope = "step";
      if (width !== listed) changed ??= count(width);
      return;
    }
    if (relisted) {
      if (relisted !== width) {
        changed ??= count(width);
        conflict ??= "listing-conflict";
      }
      return;
    }
    if (
      listingScope !== "dispatch" &&
      (phase === "awaiting-marker" || phase === "continued")
    )
      listingScope = "step";
    if (
      !Number.isSafeInteger(width) ||
      width < 0 ||
      (listed !== undefined && listed !== width)
    ) {
      changed ??= count(width);
      conflict ??= "listing-conflict";
    } else listed = width;
  }

  const isCustomMcp = (tool: ToolCall) =>
    tool?.type === "mcp" &&
    tool.args != null &&
    [undefined, CUSTOM_TOOLS].includes(tool.args.providerIdentifier);
  // The local SDK may hold MCP execution for a checkpoint after emitting its
  // start.
  const isCustomMcpGroup = () =>
    markerId !== null && started.size <= MAX_WIDTH && allStarts(isCustomMcp);
  function hasPendingMcp() {
    if ((!captured && !late) || !isCustomMcpGroup()) return false;
    if (started.size > captured) return true;
    if (!listedAfterStarts || started.size >= (listed ?? 0)) return false;
    return (
      extended || (phase === "open" && started.size === captured && paired())
    );
  }

  // The SDK answers a call to a tool that Pi did not offer without a callback.
  function unknownCall(id: string) {
    if (late || !stepOpen) return;
    const tool = started.get(id);
    if (tool?.type !== "mcp" || !isCustomMcp(tool) || callbacks.has(id)) return;
    const { toolName, args = {} } = tool.args;
    if (toolName && !toolNames.has(toolName))
      return { wireName: toolName, args };
  }
  const awaitsRejection = () =>
    listed === started.size &&
    started.size > captured &&
    [...started.keys()].filter(unknownCall).length === started.size - captured;
  function rejects(id: string, completed: ToolCall, modelCallId: string) {
    const call = unknownCall(id);
    if (
      !call ||
      completed?.type !== "mcp" ||
      completed.result?.status !== "error" ||
      modelCallId !== markerId ||
      !isDeepStrictEqual(completed.args, started.get(id)!.args)
    )
      return false;
    callbacks.set(id, call);
    captured++;
    handed++;
    rejected++;
    return true;
  }

  function startStep(stepId: number) {
    note("step");
    if (step === stepId) return;
    stepOpen = !late && !announced() && !captured;
    exact ||= stepOpen;
    if (!announced() && !(captured && (listed ?? step) !== undefined))
      listed = undefined;
    // Local SDK 1.7 closes a synthetic step at model-call-completed.
    else if (
      rejected ||
      (extended && listedAfterStarts) ||
      phase !== "closed" ||
      stepId !== step! + 1
    )
      conflict ??= "step-boundary";
    else {
      if (listed !== undefined)
        listingScope = started.size || captured ? "carried" : "plan";
      phase = "awaiting-marker";
      planId = completionId;
      stepCompletionId = undefined;
    }
    step = stepId;
  }

  function endStep(stepId: number) {
    note("end");
    if (!announced() && !captured) {
      listed = step = completionId = undefined;
      phase = "open";
      return;
    }
    if (step !== undefined && step !== stepId) conflict ??= "step-boundary";
    step = stepId;
    if (
      relisted &&
      planId &&
      stepCompletionId &&
      !conflict &&
      !started.size &&
      !captured
    ) {
      replacedPlans.add(planId);
      completionId = stepCompletionId;
      plan = Math.max(plan ?? 0, listed!, relisted);
      listed = relisted;
      relisted = undefined;
      phase = "closed";
    }
    if (phase === "reported") phase = "closed";
  }

  function issue(): BatchIssue | undefined {
    if (relisted && relisted !== listed) return "listing-conflict";
    if (conflict) return conflict;
    if (replacedPlans.size && captured && listingScope !== "dispatch")
      return "step-boundary";
    if (listed !== undefined && Math.max(started.size, captured) > listed)
      return "count-exceeded";
    if (phase === "awaiting-marker") return "missing-marker";
    if (
      Math.max(listed ?? 0, started.size) > captured ||
      (rejected && listed === undefined)
    )
      return "missing-callbacks";
    if (started.size || (needsStarts && captured)) {
      if (callbacks.size !== captured) return "unverified-tools";
      if (started.size < captured) return "missing-marker";
      if ((extended && !isCustomMcpGroup()) || !paired())
        return "unverified-tools";
    }
    if (rejected && (!exact || !markerId || !isCustomMcpGroup()))
      return "unverified-tools";
    if (phase !== "continued") return;
    if (completionId === null) return "multiple-completions";
    if (markerId === null) return "mixed-marker-models";
    if (completionId && completionId === markerId) return;
    if (
      listingScope === "step" ||
      !listed ||
      listed !== captured ||
      listed > MAX_WIDTH
    )
      return "unverified-tools";
    if (started.size < listed) return "missing-marker";
  }

  const isMissing = (found: BatchIssue | undefined) =>
    found === "missing-callbacks" || found === "missing-marker";
  // A plan can be narrower than its dispatch, whose listing follows the starts.
  const awaitsDispatch = () =>
    handed > 0 &&
    captured === handed &&
    phase === "continued" &&
    listingScope === "plan";
  function status(): "ready" | "missing" | "conflict" {
    const found = issue();
    if (found === "count-exceeded" && awaitsDispatch()) return "missing";
    // Crossed pairs can still complete each other.
    if (found === "unverified-tools" && late && captured > handed && !conflict)
      return "missing";
    return !found ? "ready" : isMissing(found) ? "missing" : "conflict";
  }

  function describe(found = issue(), wait?: CallbackWait) {
    const models =
      completionId === null || markerId === null
        ? "mixed"
        : !completionId || !markerId
          ? "missing"
          : completionId === markerId
            ? "same"
            : "different";
    const verified =
      started.size > 0 &&
      started.size === captured &&
      captured <= MAX_WIDTH &&
      paired();
    return [
      ...(found ? [found] : []),
      `listed=${count(listed)}, started=${count(started.size)}, captured=${count(captured - rejected)}${rejected ? `, rejected=${count(rejected)}` : ""}`,
      ...(changed ? [`changed=${changed}`] : []),
      `events=${joined(events) || "none"}`,
      ...(late?.length ? [`late=${joined(late)}`] : []),
      `models=${models}, paired=${verified ? "yes" : "no"}`,
      ...(extended ? ["mcp-wait=yes"] : []),
      ...(wait
        ? [
            `wait-end=${wait.end}, elapsed=${wait.elapsedMs >= 99000 ? "99s+" : `${(wait.elapsedMs / 1000).toFixed(2)}s`}`,
          ]
        : []),
    ].join("; ");
  }

  return {
    get announced() {
      return announced();
    },
    get narrowed() {
      return plan !== undefined && plan > listed!;
    },
    get hasListing() {
      return listed !== undefined;
    },
    get extended() {
      return extended;
    },
    get handed() {
      return handed;
    },
    get rejected() {
      return rejected;
    },
    get awaitsRejection() {
      return awaitsRejection();
    },
    get settled() {
      return captured === handed && status() === "ready";
    },
    // No later event can resolve these.
    get contradictory() {
      return (
        conflict !== undefined ||
        (phase === "awaiting-marker" && !started.size) ||
        status() === "conflict"
      );
    },
    get missesCall() {
      return isMissing(issue());
    },
    get detail() {
      return describe();
    },
    handOff() {
      handed = captured;
      late = [];
      extended = false;
    },
    // The SDK closes a step when its model call completes, even while a call is
    // outstanding, and opens the next one on any later output.
    nextStep(stepId: number) {
      if (phase !== "closed" || !started.size || stepId !== step! + 1) return;
      const found = issue();
      if (!found) return createBatchState(toolNames, { events, late });
      if (found === "missing-callbacks" && started.size >= (listed ?? 0)) {
        step = stepId;
        followed = true;
      }
    },
    // Without starts for the handed-off calls, a start can be one of theirs.
    canHold: (tool: ToolCall) =>
      isCustomMcp(tool) && (!handed || started.size > 0),
    noteCall(repeated = false) {
      note("call");
      exact &&= !repeated;
    },
    hasMarker: (id: string) => started.has(id),
    hasPendingMcp,
    extendMcpWait() {
      if (status() !== "missing" || !hasPendingMcp()) return false;
      extended = true;
      return true;
    },
    capture(
      id: string | undefined,
      wireName: string,
      args: Record<string, unknown>,
      needsStart = false,
    ) {
      note("call");
      needsStarts ||= needsStart;
      captured++;
      exact &&= stepOpen && id !== undefined && started.has(id);
      if (id) callbacks.set(id, { wireName, args });
    },
    observe(update: InteractionUpdate, seenId = false) {
      switch (update.type) {
        case "partial-tool-call":
          return note("partial");
        case "tool-call-completed": {
          const { callId, toolCall, modelCallId } = update;
          if (rejects(callId, toolCall, modelCallId)) return note("rejected");
          exact &&= !started.has(callId);
          return note(
            toolCall?.type === "mcp" && toolCall.result?.status === "error"
              ? "failed"
              : "done",
          );
        }
        case "model-call-completed": {
          note("usage");
          completionId = sameId(completionId, update.modelCallId);
          stepCompletionId = sameId(stepCompletionId, update.modelCallId);
          if (phase === "open") phase = "reported";
          stepOpen = false;
          return;
        }
        case "step-started":
          return startStep(update.stepId);
        case "step-completed":
          stepOpen = false;
          return endStep(update.stepId);
        case "tool-requests-listed":
          return list(update.callCount);
        case "tool-call-started": {
          const { callId, toolCall, modelCallId } = update;
          note(toolCall?.type === "mcp" ? "mcp" : "start");
          exact &&= !seenId;
          markerId = sameId(markerId, modelCallId);
          const previous = started.get(callId);
          if (previous && !isDeepStrictEqual(previous, toolCall))
            conflict ??= "unverified-tools";
          else started.set(callId, toolCall);
          if (phase === "awaiting-marker") phase = "continued";
        }
      }
    },
    status,
    error(replay = false, wait?: CallbackWait) {
      const found = issue();
      if (
        !found ||
        (replay &&
          listed === undefined &&
          phase !== "awaiting-marker" &&
          isMissing(found) &&
          allStarts((tool) => tool?.type !== "mcp"))
      )
        return;
      return new IncompleteBatchError(describe(found, wait));
    },
  };
}
