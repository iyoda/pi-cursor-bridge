import {
  AuthenticationError,
  NetworkError,
  RateLimitError,
  RunLimitReachedError,
} from "@cursor/sdk";
import {
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type {
  RecoveryDiagnostic,
  RecoveryReason,
  RunEnding,
} from "./run-contract.js";

const CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PREFIX = /^\[([A-Za-z][A-Za-z0-9_]{0,63})\]\s*/;

const leadingCode = (text: string) => PREFIX.exec(text.trimStart())?.[1];

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

export function sdkFailure(error: unknown, maxLength?: number) {
  const record = error as {
    code?: unknown;
    message?: unknown;
    status?: unknown;
  } | null;
  const rawCode = record?.code;
  const text = typeof error === "string" ? error : record?.message;
  const status = record?.status;
  let original =
    typeof rawCode === "string" && CODE.test(rawCode) ? rawCode : undefined;
  let message = typeof text === "string" ? text.slice(0, maxLength).trim() : "";
  while (message.startsWith("Error:")) message = message.slice(6).trimStart();
  const prefix = PREFIX.exec(message);
  if (
    prefix &&
    (!original || original.toLowerCase() === prefix[1]!.toLowerCase())
  ) {
    original ??= prefix[1];
    message = message.slice(prefix[0].length);
  }
  const code = original?.toLowerCase();
  // RESOURCE_EXHAUSTED itself can produce a RateLimitError.
  const window = error instanceof RateLimitError ? error.rateLimit : undefined;
  const limited =
    status === 429 ||
    (error instanceof RateLimitError && code !== "resource_exhausted") ||
    [window?.limit, window?.remaining, window?.reset].some(
      (n) => count(n) !== undefined,
    );
  return {
    original,
    code,
    message,
    status,
    issue: resourceIssue(code, message, limited),
  } as const;
}

const quotaCodes = new Set([
  "quota_exceeded",
  "insufficient_quota",
  "free_user_usage_limit",
  "pro_user_usage_limit",
  "usage_limit",
  "usage_limit_exceeded",
  "free_user_rate_limit_exceeded",
  "pro_user_rate_limit_exceeded",
  "generic_rate_limit_exceeded",
  "openai_rate_limit_exceeded",
  "rate_limit_exceeded",
  "rate_limited",
  "rate_limited_changeable",
  "api_key_rate_limit",
]);

const headings = [
  [
    "high-load",
    /^(?:high load|(?:we're |we are )?(?:currently )?experiencing high demand)\b/i,
  ],
  [
    "provider-connection",
    /^(?:unable to reach the model provider|(?:we're |we are )?having trouble connecting to the model provider)\b/i,
  ],
  [
    "quota",
    /^(?:too many requests|rate limit(?:ed)?|quota exceeded|cursor request or usage limit|(?:you(?:'ve| have) (?:hit|reached|exceeded) your |monthly )?(?:usage|request) limit)\b/i,
  ],
] as const;

function resourceIssue(
  code: string | undefined,
  message: string,
  limited: boolean,
) {
  if (code && quotaCodes.has(code)) return "quota";
  if (!code || code === "resource_exhausted" || code === "unknown") {
    const title = message.slice(0, 256).replace(/\s+/g, " ");
    const known = headings.find(([, pattern]) => pattern.test(title));
    if (known) return known[0];
  }
  if (limited) return "quota";
  if (code === "resource_exhausted") return "resource-exhausted";
}

// These fixed messages must not match Pi's automatic retry patterns.
export const resourceMessages = {
  "high-load": "High load at the model provider.",
  "provider-connection": "Unable to reach the model provider.",
  "resource-exhausted":
    "Cursor reported resource exhaustion; cause unspecified.",
  quota: "Cursor request or usage limit reached.",
};

function piAlreadyRetries(message: string): boolean {
  return isRetryableAssistantError({
    stopReason: "error",
    errorMessage: message,
  } as AssistantMessage);
}

export function formatFailure(
  value: unknown,
  fallback = "Cursor request failed.",
): string {
  const { code, original, message: detail, issue } = sdkFailure(value);
  let message = detail;
  let label = original;
  if (issue) {
    label = code === "resource_exhausted" ? code : undefined;
    message =
      issue === "quota" &&
      /^(?:too many requests|rate limit)/i.test(message) &&
      piAlreadyRetries(message)
        ? "Too many requests"
        : resourceMessages[issue];
  } else if (!message || message.toLowerCase() === "error") message = fallback;
  const prefix = label ? `[${label}] ` : "";
  const text = message.startsWith(prefix) ? message : `${prefix}${message}`;
  const details = rateLimitDetails(value);
  if (!details || text.endsWith(details)) return text;
  const detailed = `${text} ${details}`;
  // Pi reads bare numbers such as 500 as HTTP statuses; never flip its decision.
  return piAlreadyRetries(detailed) === piAlreadyRetries(text)
    ? detailed
    : text;
}

export const redact = (value: unknown, secret: string) =>
  formatFailure(value).split(secret).join("[REDACTED]");

export function rateLimitDetails(value: unknown): string | undefined {
  if (!(value instanceof RateLimitError)) return undefined;
  const { retryAfterMs, rateLimit } = value;
  const parts: string[] = [];
  if (Number.isFinite(retryAfterMs) && retryAfterMs! >= 0)
    parts.push(`retry after ${Math.ceil(retryAfterMs! / 1000)} s`);
  const limit = count(rateLimit?.limit);
  const remaining = count(rateLimit?.remaining);
  const reset = count(rateLimit?.reset);
  if (remaining !== undefined)
    parts.push(
      limit === undefined
        ? `${remaining} requests left`
        : `${remaining} of ${limit} requests left`,
    );
  else if (limit !== undefined) parts.push(`limit ${limit} requests`);
  if (reset !== undefined && reset * 1000 <= 8.64e15)
    parts.push(`window resets ${new Date(reset * 1000).toISOString()}`);
  return parts.length ? `(${parts.join("; ")})` : undefined;
}

// Pi matches the literal "network error" to decide whether to retry.
const RETRYABLE_TRANSPORT_NOTE = " (Cursor network error; retryable)";

const TRANSPORT_SIGNATURES = [
  "NGHTTP2",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "socket hang up",
  "Premature close",
  "UND_ERR_SOCKET",
  "ERR_STREAM",
  "protocol error",
  "http/2 stream",
  "ERR_HTTP2_SESSION_ERROR",
  "Session closed with error code",
  "connection aborted",
  "PING timed out",
  "HTTP/2 session not established",
  "HTTP/2 peer not answering",
];

const NETWORK_CODES = [
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "ENODATA",
  "ESERVFAIL",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ECONNABORTED",
];
const NETWORK_CODE_PATTERN = new RegExp(`\\b(?:${NETWORK_CODES.join("|")})\\b`);

const BLOCKED_CODES = [
  "resource_exhausted",
  "unauthenticated",
  "permission_denied",
  "unauthorized",
];

const BLOCKED_TEXT = [
  "SDK cleanup failed",
  "SDK cleanup timed out",
  "not confirmed",
  "Deadline values must be",
  "Unsupported Cursor SDK request control",
  "image input and image tool results are not supported",
  "onPayload must return",
];
const BLOCKED_PATTERN =
  /rate limit|usage limit|\bunauthori[sz]ed\b|\bunauthenticated\b|permission denied|not logged in|sign in required|\bauthentication\b|\bauth token\b|invalid api key|bad api key/i;

export function isTransientCursorTransportFailure(
  message: string,
  code?: string,
): boolean {
  const resolved = leadingCode(message) ?? code ?? "";
  return (
    resolved === "connection_stalled" ||
    NETWORK_CODES.includes(resolved) ||
    NETWORK_CODE_PATTERN.test(message) ||
    TRANSPORT_SIGNATURES.some(
      (signature) =>
        message.includes(signature) || resolved.includes(signature),
    )
  );
}

export function markRetryableTransportFailure(
  message: string,
  code?: string,
): string {
  const resolved = leadingCode(message) ?? code ?? "";
  return message.includes(RETRYABLE_TRANSPORT_NOTE) ||
    BLOCKED_CODES.includes(resolved.toLowerCase()) ||
    BLOCKED_TEXT.some((text) => message.includes(text)) ||
    BLOCKED_PATTERN.test(message) ||
    piAlreadyRetries(message) ||
    !isTransientCursorTransportFailure(message, code)
    ? message
    : `${message}${RETRYABLE_TRANSPORT_NOTE}`;
}

export function recoveryCategory(
  error: unknown,
): RecoveryDiagnostic["category"] {
  try {
    const { code, message: text, status, issue } = sdkFailure(error, 2048);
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
    if (issue) return issue;
    if (
      error instanceof NetworkError ||
      code === "connection_stalled" ||
      isTransientCursorTransportFailure(text, code?.toUpperCase()) ||
      /connection reset by peer|fetch failed/i.test(text)
    )
      return "transport";
  } catch {}
  return "sdk";
}

export class RecoveryFailure extends Error {
  constructor(
    reason: RecoveryReason | "continuation",
    detail: RecoveryDiagnostic,
    cause: unknown,
  ) {
    const batch = detail.batch ? ` (${detail.batch})` : "";
    const label =
      reason === "continuation"
        ? "tool continuation failed"
        : "recovery stopped";
    super(
      `Cursor ${label} (${reason} / ${detail.stage} / ${detail.category})${batch}; automatic replay suppressed. Check completed tools before continuing.`,
      { cause },
    );
  }
}

type Interruption =
  | `parked/${RunEnding["reason"]}${"" | `; ${string}`}`
  | "no-owner"
  | "session"
  | "identity"
  | "history"
  | "handoff"
  | "batch"
  | "inactive"
  | "disabled"
  | "restart"
  | "checkpoint"
  | "unconfirmed"
  | "lifecycle";
export const interrupted = (reason: Interruption = "lifecycle") =>
  new Error(
    `Cursor tool continuation invalidated (${reason}); automatic replay suppressed. Check completed tools and send a new instruction to continue.`,
  );
