// Local authorizations for maintainer probes only. No SDK, credentials or HTTP.
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const fixedCents = 500;
const ttlMs = 10 * 60_000;
export const budgetDir = join(
  homedir(),
  ".local",
  "state",
  "pi-cursor-bridge",
  "live-validation",
);
/** @typedef {{version: 1, initial: number, remaining: number, cap: number, variant: string, at: number, used: boolean}} Budget */
/** @param {number} n */
const positive = (n) => Number.isSafeInteger(n) && n > 0;
/**
 * @param {unknown} ok
 * @param {string} reason
 * @returns {asserts ok}
 */
function requireBudget(ok, reason) {
  if (!ok) throw new Error(reason);
}
/**
 * @param {string} dir
 * @param {(prior: Budget | undefined) => Budget} update
 */
function transact(dir, update) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "budget.json"),
    lock = join(dir, "lock");
  // Hold across the live worker. A crashed worker requires manual review.
  mkdirSync(lock, { mode: 0o700 });
  try {
    /** @type {Budget | undefined} */
    let prior;
    try {
      prior = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ))
        throw error;
    }
    if (prior !== undefined) {
      requireBudget(
        prior?.version === 1 &&
          positive(prior.initial) &&
          positive(prior.remaining) &&
          prior.initial >= prior.remaining &&
          positive(prior.cap) &&
          prior.cap <=
            Math.min(
              prior.remaining,
              fixedCents - (prior.initial - prior.remaining),
            ) &&
          typeof prior.used === "boolean" &&
          typeof prior.variant === "string" &&
          positive(prior.at),
        "Invalid budget record.",
      );
    }
    const next = update(prior);
    const tmp = join(lock, "next");
    writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
    return () => rmdirSync(lock);
  } catch (error) {
    rmdirSync(lock);
    throw error;
  }
}

/**
 * @param {string} dir
 * @param {string[]} args
 */
export function approve(dir, args, now = Date.now()) {
  const [variant = "", balance = "", limit = "", overage, settled] = args;
  requireBudget(
    args.length <= 5 &&
      /^[a-z][a-z-]{0,30}$/.test(variant) &&
      /^\d+$/.test(balance) &&
      /^\d+$/.test(limit) &&
      overage === "--overage-disabled",
    "Usage: approve VARIANT REMAINING_CENTS ENFORCED_CAP_CENTS --overage-disabled [--settled]",
  );
  const remaining = Number(balance),
    cap = Number(limit);
  requireBudget(
    positive(remaining) && positive(cap),
    "Positive whole cents required.",
  );
  let available = 0;
  const unlock = transact(dir, (prior) => {
    if (prior) {
      requireBudget(
        prior.used ? settled === "--settled" : settled === undefined,
        "Confirm the previous probe has settled before continuing.",
      );
      requireBudget(
        remaining <= prior.remaining,
        "Balance increased; review the account and billing period.",
      );
      if (prior.used)
        requireBudget(
          prior.remaining - remaining <= prior.cap,
          "Previous spend exceeded the declared cap. Stop for review.",
        );
    } else
      requireBudget(settled === undefined, "No previous budget to settle.");
    // Use the change in settled subscription balance, not raw token cost or
    // chargedCents (which may be zero for subscription-covered inference).
    const initial = prior?.initial ?? remaining;
    available = Math.min(remaining, fixedCents - (initial - remaining));
    requireBudget(
      cap <= available,
      "Cap exceeds the remaining validation budget or subscription balance.",
    );
    return {
      version: 1,
      initial,
      remaining,
      cap,
      variant,
      at: now,
      used: false,
    };
  });
  unlock();
  return { fixedCents, availableCents: available, approvedCents: cap };
}

/**
 * @param {string} dir
 * @param {string} variant
 */
export function claim(dir, variant, now = Date.now()) {
  return transact(dir, (prior) => {
    requireBudget(
      prior &&
        !prior.used &&
        prior.variant === variant &&
        now >= prior.at &&
        now - prior.at < ttlMs,
      "Missing, expired or consumed live authorization.",
    );
    return { ...prior, used: true };
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    requireBudget(process.argv[2] === "approve", "Expected approve.");
    console.log(JSON.stringify(approve(budgetDir, process.argv.slice(3))));
  } catch (error) {
    console.error(
      !(error instanceof Error) ||
        "code" in error ||
        error instanceof SyntaxError
        ? "Budget unavailable or locked. Stop and review."
        : error.message,
    );
    process.exitCode = 2;
  }
}
