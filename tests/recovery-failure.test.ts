import { AuthenticationError, NetworkError, RateLimitError } from "@cursor/sdk";
import {
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { it, expect } from "vitest";
import { formatFailure, markRetryableTransportFailure } from "../src/async.js";
import { recoveryCategory, RecoveryFailure } from "../src/recovery-failure.js";

const high =
  "High Load We're experiencing high demand right now. Please try again in a few moments.";
const connection =
  "Unable to reach the model provider We're having trouble connecting to the model provider. This might be temporary - please try again in a moment.";
const exhausted = "RESOURCE_EXHAUSTED";
const retry = (errorMessage: string) =>
  isRetryableAssistantError({
    stopReason: "error",
    errorMessage,
  } as AssistantMessage);

it.each<[unknown, string]>([
  [{ code: exhausted, message: high }, "high-load"],
  [
    {
      code: "Resource_Exhausted",
      message: `[RESOURCE_EXHAUSTED] ${connection}`,
    },
    "provider-connection",
  ],
  [new RateLimitError(high, { code: exhausted, status: 429 }), "high-load"],
  [new RateLimitError(connection, { status: 429 }), "provider-connection"],
  [new Error(`Error: [resource_exhausted] ${high}`), "high-load"],
  [
    Object.assign(Error(`[${exhausted}] ${connection}`), { code: 8 }),
    "provider-connection",
  ],
  [
    "[RESOURCE_EXHAUSTED] We're experiencing high demand right now.",
    "high-load",
  ],
  [
    {
      code: exhausted,
      message: "We're having trouble connecting to the model provider.",
    },
    "provider-connection",
  ],
  [{ code: exhausted, message: "You've hit your usage limit." }, "quota"],
  [{ code: exhausted, message: "Too many requests" }, "quota"],
  [{ code: exhausted, message: "Rate limit exceeded" }, "quota"],
  [{ code: exhausted, message: "Quota exceeded" }, "quota"],
  [{ code: exhausted, message: "You have reached your usage limit." }, "quota"],
  [{ code: "PRO_USER_USAGE_LIMIT" }, "quota"],
  [{ code: "INSUFFICIENT_QUOTA" }, "quota"],
  [
    new RateLimitError("Error", { code: exhausted, rateLimit: {} }),
    "resource-exhausted",
  ],
  [{ status: 429 }, "quota"],
  [new RateLimitError("Error"), "quota"],
  [new RateLimitError("Error", { code: exhausted }), "resource-exhausted"],
  [
    new RateLimitError("Error", {
      code: exhausted,
      rateLimit: { remaining: 0 },
    }),
    "quota",
  ],
  [{ code: exhausted }, "resource-exhausted"],
  [{ code: "resource_exhausted", message: "Error" }, "resource-exhausted"],
  [
    { code: exhausted, message: "private ".repeat(400) + high },
    "resource-exhausted",
  ],
  [new AuthenticationError(high, { status: 403 }), "access"],
  [{ code: "PERMISSION_DENIED", message: `[${exhausted}] ${high}` }, "access"],
  [{ code: "RUN_LIMIT_REACHED", message: high }, "run-budget"],
  [new Error("[CONTEXT_WINDOW_EXCEEDED] Error"), "context"],
  [{ code: "CONNECTION_STALLED" }, "transport"],
  [{ code: "econnreset" }, "transport"],
  [new NetworkError("failed"), "transport"],
  [{ message: "private: high load or quota exceeded" }, "sdk"],
  [
    { code: "private_unknown_code", message: "private provider failure" },
    "sdk",
  ],
])("maps failure %# to a non-retryable local category", (error, expected) => {
  const category = recoveryCategory(error);
  expect(category).toBe(expected);
  const publicText = new RecoveryFailure(
    "continuation",
    { stage: "awaiting-output", category },
    error,
  ).message;
  expect(retry(markRetryableTransportFailure(publicText))).toBe(false);
  expect(publicText).not.toMatch(/private|\[RESOURCE_EXHAUSTED\]/i);
});

it.each([
  [high, "High load"],
  [connection, "Unable to reach the model provider"],
  ["You've hit your usage limit.", "usage limit"],
  ["Error", "cause unspecified"],
] as const)(
  "formats a fixed, stable resource diagnostic for %s",
  (message, hint) => {
    const raw = {
      code: exhausted,
      message: `Error: [resource_exhausted] ${message} PRIVATE 503 ECONNRESET`,
    };
    const line = formatFailure(raw);
    expect(line).toContain(hint);
    expect(line.match(/\[resource_exhausted\]/gi)).toHaveLength(1);
    expect(line).not.toMatch(/PRIVATE|503|ECONNRESET/);
    expect(formatFailure(new Error(line))).toBe(line);
    expect(retry(markRetryableTransportFailure(line, raw.code))).toBe(false);
  },
);
