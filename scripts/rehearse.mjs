import { execFileSync } from "node:child_process";

// Never forward user-supplied arguments to the probe, which also has a live mode.
const all = process.argv[2] === "--all";
if (process.argv.length !== (all ? 3 : 2))
  throw new Error("Usage: npm run rehearse [-- --all]");

const core = ["baseline", "multi", "parallel", "rollover", "tool-change"];
const extra = [
  "prefix",
  "park",
  "chain",
  "stress",
  "tools-full",
  "tools-default",
  "text-full",
  "text-default",
  "steer",
  "long-multi",
];
for (const variant of all ? [...core, ...extra] : core) {
  console.log(`Rehearsing ${variant}`);
  execFileSync(
    process.execPath,
    ["scripts/tool-roundtrip.mjs", "--rehearse", variant],
    { stdio: "inherit" },
  );
}
