// Copies src/ into a Pi checkout as a built-in extension and runs Pi's own lint
// rules and type check on it. The copy is removed afterwards.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [checkout, ...extra] = process.argv.slice(2);
assert(
  checkout && extra.length === 0,
  "Usage: npm run port:check -- <Pi checkout with installed dependencies>",
);
// Biome ignores files that it reaches through a symlink such as macOS /tmp.
const pi = realpathSync(checkout);
const root = fileURLToPath(new URL("../", import.meta.url));
const extensions = "packages/coding-agent/src/extensions";
assert(
  existsSync(join(pi, extensions)) && existsSync(join(pi, "node_modules")),
  `${pi} is not a Pi checkout with installed dependencies.`,
);
const target = `${extensions}/cursor-sdk`;
const config = "tsconfig.cursor-sdk.json";
for (const path of [target, config])
  assert(!existsSync(join(pi, path)), `${path} already exists in ${pi}.`);

/** @param {string} bin @param {...string} args */
function run(bin, ...args) {
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [join(pi, "node_modules", bin), ...args],
    { cwd: pi, encoding: "utf8", timeout: 120_000 },
  );
  if (error) throw error;
  return { status, output: stdout + stderr };
}

// With a listener, a signal only ends the running tool, and `finally` still runs.
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {});
const created = [join(pi, target), join(pi, config)];
try {
  for (const name of ["@cursor/sdk", "zod"]) {
    const link = join(pi, "node_modules", name);
    if (existsSync(link)) continue;
    created.push(mkdirSync(join(link, ".."), { recursive: true }) ?? link);
    symlinkSync(join(root, "node_modules", name), link, "junction");
  }
  mkdirSync(join(pi, target));
  const files = readdirSync(join(root, "src"));
  for (const file of files)
    writeFileSync(
      join(pi, target, file),
      readFileSync(join(root, "src", file), "utf8")
        .replace(/(from "\.\/[^"]+)\.js"/g, '$1.ts"')
        .replaceAll(
          '"@earendil-works/pi-coding-agent"',
          '"../../core/extensions/types.ts"',
        ),
    );
  // Formatting is not part of the comparison. `check --write` would also hide
  // the lint errors that Biome can fix.
  const biome = "@biomejs/biome/bin/biome";
  run(biome, "format", "--write", target);
  const lint = run(
    biome,
    "lint",
    "--error-on-warnings",
    "--max-diagnostics=none",
    target,
  );
  assert(
    lint.output.includes(`Checked ${files.length} files`),
    `Biome did not check all ${files.length} files:\n${lint.output}`,
  );
  writeFileSync(
    join(pi, config),
    JSON.stringify({
      extends: "./tsconfig.json",
      include: [target],
      exclude: [],
    }),
  );
  const types = run("typescript/bin/tsc", "--noEmit", "-p", config);
  // A checkout without Pi's generated model data has errors of its own.
  const errors = types.output
    .split("\n")
    .filter((line) => line.startsWith(target) || line.startsWith("error TS"));
  assert(
    types.status === 0 || types.output.includes("error TS"),
    `tsc did not run:\n${types.output}`,
  );
  if (lint.status) console.error(lint.output);
  if (errors.length) console.error(errors.join("\n"));
  assert(!lint.status && !errors.length, "src/ does not pass Pi's checks.");
  console.log(`src/ passes Pi's lint rules and type check (${files.length}).`);
} finally {
  for (const path of created) rmSync(path, { recursive: true, force: true });
}
