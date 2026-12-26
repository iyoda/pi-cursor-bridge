import type { InteractionUpdate } from "@cursor/sdk";
import { isDeepStrictEqual } from "node:util";

type ToolStart = Extract<InteractionUpdate, { type: "tool-call-started" }>;
type Callback = { wireName: string; args: Record<string, unknown> };

// The local SDK emits MCP starts and dispatches custom callbacks through
// separate channels. Match exact IDs first. Never reassign a matching ID to
// fix a contradictory payload. Distinct ID spaces require full MCP evidence.
function matchTools(
  starts: ReadonlyMap<string, ToolStart["toolCall"]>,
  callbacks: ReadonlyMap<string, Callback>,
) {
  if (starts.size !== callbacks.size) return false;
  const pending = new Map(callbacks);
  for (const [id, tool] of starts) {
    const call = pending.get(id);
    if (!call) continue;
    if (!tool) return false;
    if (tool.type === "mcp") {
      const { providerIdentifier, toolName, args } = tool.args;
      if (
        (providerIdentifier !== undefined &&
          providerIdentifier !== "custom-user-tools") ||
        (toolName !== undefined && toolName !== call.wireName) ||
        (args !== undefined && !isDeepStrictEqual(args, call.args))
      )
        return false;
    }
    pending.delete(id);
  }
  for (const [id, tool] of starts) {
    if (callbacks.has(id)) continue;
    if (
      tool?.type !== "mcp" ||
      tool.args.providerIdentifier !== "custom-user-tools"
    )
      return false;
    const { toolName, args } = tool.args;
    if (!toolName || !args) return false;
    const pair = Array.from(pending).find(
      ([, call]) =>
        call.wireName === toolName && isDeepStrictEqual(args, call.args),
    );
    if (!pair) return false;
    pending.delete(pair[0]);
  }
  return pending.size === 0;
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

// Only labels from this list and bounded counters may reach the error.
// No payloads, IDs or SDK text. A new capture starts with an empty trail.
type BatchEvent =
  | "step"
  | "end"
  | "usage"
  | "start"
  | "mcp"
  | "done"
  | "partial"
  | "call"
  | "list";
class BatchTrail {
  private readonly events: string[] = [];
  private changed?: string;
  note(event: BatchEvent, n?: number) {
    if (this.events.length >= 16) return;
    if (event === "partial" && this.events.at(-1) === "partial") return;
    this.events.push(event === "list" ? `list:${count(n)}` : event);
  }
  change(n: number) {
    // Keep the first divergent value even if the event window is full.
    this.changed ??= count(n);
  }
  describe() {
    const change =
      this.changed === undefined ? "" : `changed=${this.changed}; `;
    const events =
      this.events.length < 16
        ? this.events.join("/")
        : this.events.slice(0, 15).join("/") + "/...";
    return `${change}events=${events || "none"}`;
  }
}

/** Evidence for one pending batch. Only execute() supplies calls and arguments.
 * SDK marker IDs need not equal custom-tool IDs. A listing is a consistency
 * check, never authority to synthesize or silently discard a tool request. */
export class BatchState {
  private readonly trail = new BatchTrail();
  private readonly started = new Map<string, ToolStart["toolCall"]>();
  private readonly callbacks = new Map<string, Callback>();
  private listed?: number;
  private step?: number;
  private conflict?: BatchIssue;
  // One ID per channel, not necessarily the same ID across channels.
  // null indicates a genuine conflict within a channel.
  private completionId?: string | null;
  // A plan is a carried listing with no concrete tool activity in its step.
  private listingScope: "step" | "carried" | "plan" | "dispatch" = "step";
  private planWidth?: number;
  private markerId?: string | null;
  private phase:
    "open" | "reported" | "closed" | "awaiting-marker" | "continued" = "open";

  get announced() {
    // Check the larger width against capacity. Never sum two declarations.
    return Math.max(this.planWidth ?? 0, this.listed ?? 0, this.started.size);
  }
  get narrowed() {
    return (
      this.planWidth !== undefined &&
      this.listed !== undefined &&
      this.planWidth > this.listed
    );
  }

  private list(width: number, captured: number) {
    this.trail.note("list", width);
    // The adjacent step can declare more OR fewer tools than generation.
    // Its own MCP starts determine the expected width; the previous step
    // must have no calls to discard. issue() still verifies every callback.
    if (
      this.phase === "continued" &&
      this.listingScope === "plan" &&
      !captured &&
      this.completionId &&
      this.markerId &&
      this.completionId !== this.markerId &&
      width > 0 &&
      this.listed !== undefined &&
      width === this.started.size &&
      [...this.started.values()].every((tool) => tool?.type === "mcp")
    ) {
      this.planWidth = this.listed;
      this.listed = width;
      this.listingScope = "dispatch";
      return;
    }
    if (
      this.listingScope !== "dispatch" &&
      (this.phase === "awaiting-marker" || this.phase === "continued")
    )
      this.listingScope = "step";
    if (
      !Number.isSafeInteger(width) ||
      width < 0 ||
      (this.listed !== undefined && this.listed !== width)
    ) {
      this.trail.change(width);
      this.conflict ??= "listing-conflict";
    } else this.listed = width;
  }
  hasMarker(id: string) {
    return this.started.has(id);
  }
  get hasListing() {
    return this.listed !== undefined;
  }

  capture(
    id: string | undefined,
    wireName: string,
    args: Record<string, unknown>,
  ) {
    this.trail.note("call");
    if (id) this.callbacks.set(id, { wireName, args });
  }

  observe(update: InteractionUpdate, captured: number) {
    switch (update.type) {
      case "partial-tool-call":
        this.trail.note("partial");
        break;
      case "tool-call-completed":
        this.trail.note("done");
        break;
      case "model-call-completed":
        this.trail.note("usage");
        if (this.completionId === undefined)
          this.completionId = update.modelCallId;
        else if (this.completionId !== update.modelCallId)
          this.completionId = null;
        if (this.phase === "open") this.phase = "reported";
        break;
      case "step-started":
        this.trail.note("step");
        if (this.step === update.stepId) break;
        if (
          this.announced ||
          (captured && (this.hasListing || this.step !== undefined))
        ) {
          // Local SDK 1.7 closes a synthetic step at model-call-completed.
          // Preserve the entire batch across ONE adjacent boundary, but
          // don't release it without a matching marker on the other side.
          if (
            this.phase !== "closed" ||
            this.step === undefined ||
            update.stepId !== this.step + 1
          )
            this.conflict ??= "step-boundary";
          else {
            if (this.hasListing)
              this.listingScope =
                this.started.size === 0 && captured === 0 ? "plan" : "carried";
            this.phase = "awaiting-marker";
          }
        } else this.listed = undefined;
        this.step = update.stepId;
        break;
      case "step-completed":
        this.trail.note("end");
        if (!this.announced && !captured) {
          this.listed = undefined;
          this.step = undefined;
          this.completionId = undefined;
          this.phase = "open";
        } else {
          if (this.step !== undefined && this.step !== update.stepId)
            this.conflict ??= "step-boundary";
          this.step = update.stepId;
          if (this.phase === "reported") this.phase = "closed";
        }
        break;
      case "tool-requests-listed":
        this.list(update.callCount, captured);
        break;
      case "tool-call-started": {
        this.trail.note(update.toolCall?.type === "mcp" ? "mcp" : "start");
        if (this.markerId === undefined) this.markerId = update.modelCallId;
        else if (this.markerId !== update.modelCallId) this.markerId = null;
        const previous = this.started.get(update.callId);
        if (previous && !isDeepStrictEqual(previous, update.toolCall))
          this.conflict ??= "unverified-tools";
        else this.started.set(update.callId, update.toolCall);
        if (this.phase === "awaiting-marker") this.phase = "continued";
        break;
      }
    }
  }

  private issue(captured: number): BatchIssue | undefined {
    if (this.conflict) return this.conflict;
    if (
      this.listed !== undefined &&
      Math.max(this.started.size, captured) > this.listed
    )
      return "count-exceeded";
    if (this.phase === "awaiting-marker") return "missing-marker";
    if (Math.max(this.listed ?? 0, this.started.size) > captured)
      return "missing-callbacks";
    if (this.phase !== "continued") return;
    if (this.completionId === null) return "multiple-completions";
    if (this.markerId === null) return "mixed-marker-models";
    if (this.completionId && this.completionId === this.markerId) return;
    // No cross-channel key: require an exact declared batch, with each
    // actual callback paired to a distinct marker, never just equal counts.
    if (
      this.listingScope === "step" ||
      !this.listed ||
      this.listed !== captured ||
      this.listed > 64
    )
      return "unverified-tools";
    if (this.started.size < this.listed) return "missing-marker";
    if (!matchTools(this.started, this.callbacks)) return "unverified-tools";
  }

  status(captured: number): "conflict" | "missing" | "ready" {
    const issue = this.issue(captured);
    if (!issue) return "ready";
    return issue === "missing-callbacks" || issue === "missing-marker"
      ? "missing"
      : "conflict";
  }

  error(captured: number, allowUnlistedStarts = false) {
    const issue = this.issue(captured);
    if (
      allowUnlistedStarts &&
      !this.hasListing &&
      issue === "missing-callbacks"
    )
      return;
    if (issue)
      return new IncompleteBatchError(
        issue,
        this.listed,
        this.started.size,
        captured,
        this.trail,
        this.completionId === null || this.markerId === null
          ? "mixed"
          : !this.completionId || !this.markerId
            ? "missing"
            : this.completionId === this.markerId
              ? "same"
              : "different",
        this.started.size > 0 &&
          this.started.size === captured &&
          captured <= 64 &&
          matchTools(this.started, this.callbacks),
      );
  }
}

// Bound public counts: Pi also searches error text for retryable HTTP codes.
function count(n: number | undefined) {
  if (n === undefined) return "none";
  if (!Number.isSafeInteger(n) || n < 0) return "invalid";
  return n > 64 ? "over-64" : String(n);
}
export class IncompleteBatchError extends Error {
  constructor(
    issue: BatchIssue,
    listed: number | undefined,
    started: number,
    captured: number,
    trail: BatchTrail,
    models: "mixed" | "missing" | "same" | "different",
    paired: boolean,
  ) {
    super(
      `Cursor tool batch incomplete or inconsistent (${issue}; listed=${count(listed)}, started=${count(started)}, captured=${count(captured)}; ${trail.describe()}; models=${models}, paired=${paired ? "yes" : "no"}); batch withheld, automatic replay suppressed. Check completed tools before continuing.`,
    );
  }
}
