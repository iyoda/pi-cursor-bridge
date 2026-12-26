import type { InteractionUpdate } from "@cursor/sdk";

/** Evidence for one pending batch. Only execute() supplies calls and arguments.
 * SDK marker IDs need not equal custom-tool IDs. A listing is a consistency
 * check, never authority to synthesize or silently discard a tool request. */
export class BatchState {
  private readonly started = new Set<string>();
  private listed?: number;
  private step?: number;
  private conflicted = false;

  get announced() {
    return Math.max(this.listed ?? 0, this.started.size);
  }
  hasMarker(id: string) {
    return this.started.has(id);
  }
  get hasListing() {
    return this.listed !== undefined;
  }

  observe(update: InteractionUpdate, captured: number) {
    switch (update.type) {
      case "step-started":
        if (this.step !== update.stepId) {
          if (
            this.announced ||
            (captured && (this.hasListing || this.step !== undefined))
          )
            this.conflicted = true;
          else this.listed = undefined;
        }
        this.step = update.stepId;
        break;
      case "step-completed":
        // Some SDK streams flush the end of the previous step after resume.
        // Never erase a positive declaration before matching its callbacks.
        if (
          this.step !== undefined &&
          this.step !== update.stepId &&
          (this.announced || captured)
        )
          this.conflicted = true;
        if (!this.announced && !captured) {
          this.listed = undefined;
          this.step = undefined;
        } else this.step = update.stepId;
        break;
      case "tool-requests-listed":
        if (
          !Number.isSafeInteger(update.callCount) ||
          update.callCount < 0 ||
          (this.listed !== undefined && update.callCount !== this.listed)
        )
          this.conflicted = true;
        else this.listed = update.callCount;
        break;
      case "tool-call-started":
        this.started.add(update.callId);
        break;
    }
  }

  status(captured: number): "conflict" | "missing" | "ready" {
    if (
      this.conflicted ||
      (this.listed !== undefined &&
        Math.max(this.started.size, captured) > this.listed)
    )
      return "conflict";
    return this.announced > captured ? "missing" : "ready";
  }
}

// Fixed local text: a failed batch is never a transport-retry invitation.
export class IncompleteBatchError extends Error {
  constructor() {
    super(
      "Cursor tool batch incomplete or inconsistent; batch withheld, automatic replay suppressed. Check completed tools before continuing.",
    );
  }
}
