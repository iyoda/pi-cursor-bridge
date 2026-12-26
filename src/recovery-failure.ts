import {
  AuthenticationError,
  NetworkError,
  RateLimitError,
  RunLimitReachedError,
} from "@cursor/sdk";
import { isTransientCursorTransportFailure } from "./async.js";
import type { RecoveryReason } from "./attempt-observer.js";

export interface RecoveryDiagnostic {
  /** Only supplied by the bridge's own rejected-batch path, never an SDK error. */
  batch?: string;
  stage: "dispatch" | "awaiting-output" | "streaming" | "tool-handoff";
  category:
    | "access"
    | "quota"
    | "transport"
    | "run-budget"
    | "context"
    | "sdk"
    | "idle"
    | "incomplete-batch"
    | "ambiguous-handoff"
    | "stream-hook";
}

// Only local labels may cross into Pi history, metrics or trace. Pi scans the
// displayed text itself to decide whether to resend, even for non-retryable RPCs.
export function recoveryCategory(
  error: unknown,
): RecoveryDiagnostic["category"] {
  try {
    const { code, status, message } = (error ?? {}) as {
      code?: unknown;
      status?: unknown;
      message?: unknown;
    };
    if (
      error instanceof RateLimitError ||
      status === 429 ||
      code === "resource_exhausted"
    )
      return "quota";
    if (
      error instanceof AuthenticationError ||
      status === 401 ||
      status === 403 ||
      code === "unauthenticated" ||
      code === "permission_denied" ||
      code === "unauthorized"
    )
      return "access";
    if (error instanceof RunLimitReachedError || code === "run_limit_reached")
      return "run-budget";
    if (
      code === "context_length_exceeded" ||
      code === "context_window_exceeded"
    )
      return "context";
    const text = typeof message === "string" ? message.slice(0, 2048) : "";
    if (
      error instanceof NetworkError ||
      isTransientCursorTransportFailure(
        text,
        typeof code === "string" ? code : undefined,
      ) ||
      /connection reset by peer|fetch failed/i.test(text)
    )
      return "transport";
  } catch {
    /* A malformed SDK error must not replace the safe message. */
  }
  return "sdk";
}

// Snapshot progress before cleanup can change Run state. SDK deltas can arrive
// even before send() returns a Run, so observed activity takes precedence.
export function describeRecoveryFailure(
  error: unknown,
  progress: {
    acquired: boolean;
    output: boolean;
    tool: boolean;
    idle: boolean;
    hookFailed: boolean;
    ambiguous: boolean;
    missingCallbacks: boolean;
  },
): RecoveryDiagnostic {
  let stage: RecoveryDiagnostic["stage"] = progress.acquired
    ? "awaiting-output"
    : "dispatch";
  if (progress.tool) stage = "tool-handoff";
  else if (progress.output) stage = "streaming";
  if (progress.idle) return { stage, category: "idle" };
  if (progress.hookFailed) return { stage, category: "stream-hook" };
  if (progress.ambiguous)
    return {
      stage,
      category: progress.missingCallbacks
        ? "incomplete-batch"
        : "ambiguous-handoff",
    };
  return { stage, category: recoveryCategory(error) };
}

export class RecoveryFailure extends Error {
  constructor(
    reason: RecoveryReason,
    detail: RecoveryDiagnostic,
    cause: unknown,
  ) {
    const batch = detail.batch ? ` (${detail.batch})` : "";
    super(
      `Cursor recovery stopped (${reason} / ${detail.stage} / ${detail.category})${batch}; automatic replay suppressed. Check completed tools before continuing.`,
      { cause },
    );
  }
}
