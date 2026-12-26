import { expect, it } from "vitest";
import {
  addUsage,
  emptyUsage,
  splitUsage,
  sumModelCallUsage,
  verifiedLastCall,
} from "../src/usage.js";

const prior = {
  inputTokens: 30,
  cacheReadTokens: 15,
  cacheWriteTokens: 3,
  outputTokens: 9,
  reasoningTokens: 5,
};
const last = {
  inputTokens: 13,
  cacheReadTokens: 8,
  cacheWriteTokens: 2,
  outputTokens: 3,
  reasoningTokens: 1,
};
const calls = new Map([
  ["first", prior],
  ["last", last],
]);

it("reconciles an ordered Run without charging cache or reasoning twice", () => {
  const run = sumModelCallUsage(calls)!;
  expect(run).toEqual({
    inputTokens: 43,
    cacheReadTokens: 23,
    cacheWriteTokens: 5,
    outputTokens: 12,
    reasoningTokens: 6,
    totalTokens: 55,
  });
  const current = verifiedLastCall(calls, run);
  expect(current).toEqual(last);
  const total = emptyUsage();
  addUsage(total, run);
  const before = structuredClone(total);
  const parts = splitUsage(total, current)!;
  expect(parts.anchor).toMatchObject({
    input: 3,
    cacheRead: 8,
    cacheWrite: 2,
    output: 3,
    reasoning: 1,
    totalTokens: 16,
  });
  expect(parts.earlier).toMatchObject({
    input: 12,
    cacheRead: 15,
    cacheWrite: 3,
    output: 9,
    reasoning: 5,
    totalTokens: 39,
  });
  expect(total).toEqual(before);
});

it("does not invent a current report when only a retired Run has usage", () => {
  const total = emptyUsage();
  addUsage(total, prior);
  expect(splitUsage(total, undefined)).toEqual({
    anchor: emptyUsage(),
    earlier: total,
  });
  expect(splitUsage(total, prior)).toBeUndefined();
});

it("rejects an impossible per-call breakdown even with a matching aggregate", () => {
  const invalid = new Map([
    ["first", prior],
    ["last", { ...last, cacheReadTokens: 12 }],
  ]);
  expect(
    verifiedLastCall(invalid, sumModelCallUsage(invalid)!),
  ).toBeUndefined();
});
