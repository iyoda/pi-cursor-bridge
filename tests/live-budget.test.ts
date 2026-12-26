import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
// Exercise the maintainer-only JS module with no SDK or user state.
const script = "./scripts/live-budget.mjs";
const modulePath = "../scripts/live-budget.mjs";
const { approve, claim } = await import(modulePath);
const roots: string[] = [];
function root() {
  const dir = mkdtempSync(join(tmpdir(), "pi-live-budget-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const args = (
  remaining: number | string,
  cap: number | string,
  settled = false,
) => [
  "parallel",
  String(remaining),
  String(cap),
  "--overage-disabled",
  ...(settled ? ["--settled"] : []),
];

it("uses the smaller of the verified balance and $5 for the whole campaign", () => {
  const dir = root();
  expect(() => approve(dir, args(8500, 501))).toThrow();
  expect(approve(dir, args(8500, 500))).toEqual({
    fixedCents: 500,
    availableCents: 500,
    approvedCents: 500,
  });
  claim(dir, "parallel")();
  expect(() => approve(dir, args(8300, 301, true))).toThrow();
  expect(approve(dir, args(8300, 300, true)).availableCents).toBe(300);
  claim(dir, "parallel")();
  expect(() => approve(dir, args(8000, 1, true))).toThrow();
  const small = root();
  expect(() => approve(small, args(100, 101))).toThrow();
  expect(approve(small, args(100, 90)).availableCents).toBe(100);
  claim(small, "parallel")();
  expect(approve(small, args(10, 10, true)).availableCents).toBe(10);
});
it("blocks overlap, reuse, stale approvals and mismatched probes", () => {
  const dir = root();
  expect(() => claim(dir, "parallel")).toThrow();
  approve(dir, args(900, 50), 1000);
  expect(() => claim(dir, "parallel", 601000)).toThrow();
  expect(() => claim(dir, "rollover", 1010)).toThrow();
  const release = claim(dir, "parallel", 1010);
  expect(() => approve(dir, args(890, 20, true))).toThrow();
  release();
  expect(() => claim(dir, "parallel", 1020)).toThrow();
  expect(() => approve(dir, args(890, 20))).toThrow();
  expect(() => approve(dir, args(901, 20, true))).toThrow();
  expect(() => approve(dir, args(840, 20, true))).toThrow();
});
it.each(["", "0", "-1", "0.5", "1e2", "NaN", "9007199254740992"])(
  "fails closed on invalid cents %s",
  (bad) => {
    const dir = root();
    expect(() => approve(dir, args(bad, 1))).toThrow();
    expect(() => approve(dir, args(100, bad))).toThrow();
  },
);
it("requires confirmation of disabled overage and persists across processes", () => {
  const env = { HOME: root() };
  const cmd = [script, "approve", ...args(1100, 500)];
  expect(spawnSync(process.execPath, cmd.slice(0, -1), { env }).status).toBe(2);
  expect(
    JSON.parse(execFileSync(process.execPath, cmd, { env, encoding: "utf8" }))
      .approvedCents,
  ).toBe(500);
  expect(
    spawnSync(process.execPath, [script, "approve", ...args(1500, 500)], {
      env,
    }).status,
  ).toBe(2);
});
