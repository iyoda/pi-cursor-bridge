import type { TokenUsage } from "@cursor/sdk";
import { expect, it } from "vitest";
import {
  addUsage,
  emptyUsage,
  splitUsage,
  sumModelCallUsage,
  verifiedLastCall,
} from "../src/usage.js";
import { tokens } from "./kit.js";

const prior = tokens(30, 9, 15, 3, 5);
const last = tokens(13, 3, 8, 2, 1);
const calls = new Map([
  ["first", prior],
  ["last", last],
]);
const added = (usage: TokenUsage) => {
  const total = emptyUsage();
  addUsage(total, usage);
  return total;
};

it("reconciles an ordered Run without charging cache or reasoning twice", () => {
  const run = sumModelCallUsage(calls)!;
  expect(run).toEqual(tokens(43, 12, 23, 5, 6));
  expect(verifiedLastCall(calls, run)).toEqual(last);
  const total = added(run);
  expect(splitUsage(total, last)).toMatchObject({
    anchor: {
      input: 3,
      cacheRead: 8,
      cacheWrite: 2,
      output: 3,
      reasoning: 1,
      totalTokens: 16,
    },
    earlier: {
      input: 12,
      cacheRead: 15,
      cacheWrite: 3,
      output: 9,
      reasoning: 5,
      totalTokens: 39,
    },
  });
  expect(total).toEqual(added(run));
});

it("does not invent a current report when only a retired Run has usage", () => {
  const total = added(prior);
  expect(splitUsage(total, undefined)).toEqual({
    anchor: emptyUsage(),
    earlier: total,
  });
  expect(splitUsage(total, prior)).toBeUndefined();
});

it("rejects an impossible per-call breakdown even with a matching aggregate", () => {
  const invalid = new Map(calls).set("last", tokens(13, 3, 12, 2, 1));
  expect(
    verifiedLastCall(invalid, sumModelCallUsage(invalid)!),
  ).toBeUndefined();
});
