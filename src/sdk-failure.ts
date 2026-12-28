import { RateLimitError } from "@cursor/sdk";

// Run errors can carry a string code, a bracket prefix, or both. A structured
// code wins over a conflicting prefix. Keep the original spelling for display.
const CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PREFIX = /^\[([A-Za-z][A-Za-z0-9_]{0,63})\]\s*/;

export function leadingCode(text: string) {
  return PREFIX.exec(text.trimStart())?.[1];
}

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
  // RESOURCE_EXHAUSTED itself can produce a RateLimitError. The wrapper
  // alone is not independent evidence that a quota was reached.
  const window = error instanceof RateLimitError ? error.rateLimit : undefined;
  const limited =
    status === 429 ||
    (error instanceof RateLimitError && code !== "resource_exhausted") ||
    (!!window &&
      [window.limit, window.remaining, window.reset].some(
        (n) => n !== undefined && Number.isSafeInteger(n) && n >= 0,
      ));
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

// The SDK can wrap upstream outages in RateLimitError. Prefer a recognized
// heading over that wrapper; never infer a cause from incidental log text.
function resourceIssue(
  code: string | undefined,
  message: string,
  limited: boolean,
) {
  if (code && quotaCodes.has(code)) return "quota";
  if (!code || code === "resource_exhausted" || code === "unknown") {
    const title = message.slice(0, 256).replace(/\s+/g, " ");
    if (
      /^(?:high load|(?:we're |we are )?(?:currently )?experiencing high demand)\b/i.test(
        title,
      )
    )
      return "high-load";
    if (
      /^(?:unable to reach the model provider|(?:we're |we are )?having trouble connecting to the model provider)\b/i.test(
        title,
      )
    )
      return "provider-connection";
    if (
      /^(?:too many requests|rate limit(?:ed)?|quota exceeded|cursor request or usage limit)\b/i.test(
        title,
      ) ||
      /^(?:you(?:'ve| have) (?:hit|reached|exceeded) your |monthly )?(?:usage|request) limit\b/i.test(
        title,
      )
    )
      return "quota";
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
