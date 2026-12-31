import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { keepArchive } from "./keep-archive.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const keep = process.argv[2] === "--keep";
if (process.argv.length !== (keep ? 3 : 2))
  throw new Error("Expected only optional --keep.");
const expectedName = "@iyoda/pi-cursor-bridge";
const archiveStem = expectedName.slice(1).replace("/", "-");
const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
if (name !== expectedName) throw new Error(`Expected package ${expectedName}.`);
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run through npm run pack:check.");
const destination = mkdtempSync(join(tmpdir(), "pi-cursor-pack-"));
process.once("exit", () =>
  rmSync(destination, { recursive: true, force: true }),
);
execFileSync(
  process.execPath,
  [
    npm,
    "pack",
    "--offline",
    "--ignore-scripts",
    "--no-dry-run", // Even an outer npm pack --dry-run needs a temporary archive.
    "--silent",
    "--pack-destination",
    destination,
  ],
  {
    stdio: ["ignore", "ignore", "inherit"],
  },
);
const archive = join(destination, `${archiveStem}-${version}.tgz`);
const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.startsWith("package/") && !line.endsWith("/"))
  .map((line) => line.slice("package/".length));
/** @param {string} path */
const packed = (path) =>
  execFileSync("tar", ["-xOf", archive, `package/${path}`], {
    encoding: "utf8",
  });
const expected = [
  "CHANGELOG.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "THIRD_PARTY_NOTICES.md",
  "dist/cursor-sdk-bridge/index.d.ts",
  "dist/cursor-sdk-bridge/index.js",
  "examples/smoke-tools.ts",
  "examples/cursor-budget-settings.json",
  "package.json",
];
const missing = expected.filter((path) => !entries.includes(path));
const extra = entries.filter((path) => !expected.includes(path));
if (missing.length || extra.length) {
  console.error("Tarball file list does not match the published set.");
  if (missing.length) console.error(`Missing: ${missing.join(", ")}`);
  if (extra.length) console.error(`Unexpected: ${extra.join(", ")}`);
  process.exit(1);
}

const manifest = JSON.parse(packed("package.json"));
assert.equal(manifest.name, expectedName);
assert.equal(manifest.version, version);
const peers = manifest.peerDependencies ?? {};
const dependencies = manifest.dependencies ?? {};
assert(
  manifest.license === "MIT" && manifest.private !== true,
  "Published package must stay MIT and public.",
);
for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"])
  assert(
    peers[name] === "*" && !dependencies[name],
    `${name} must be a peer dependency with range *.`,
  );
assert(
  dependencies["@cursor/sdk"],
  "@cursor/sdk must remain a runtime dependency.",
);
// `pi install npm:` uses --legacy-peer-deps, so required peers of runtime
// dependencies are never installed unless this package depends on them.
for (const runtime of Object.keys(dependencies)) {
  const { peerDependencies = {}, peerDependenciesMeta = {} } = JSON.parse(
    readFileSync(join("node_modules", runtime, "package.json"), "utf8"),
  );
  for (const peer of Object.keys(peerDependencies))
    assert(
      peerDependenciesMeta[peer]?.optional || dependencies[peer],
      `${runtime} requires peer ${peer}; add it to dependencies.`,
    );
}

const bundle = packed("dist/cursor-sdk-bridge/index.js");
assert(
  /from (["'])@cursor\/sdk\1/.test(bundle),
  "dist/cursor-sdk-bridge/index.js does not import @cursor/sdk as an external module.",
);
assert(
  !bundle.includes("node_modules/@cursor/sdk") && bundle.length <= 200_000,
  "dist/cursor-sdk-bridge/index.js looks like it vendors @cursor/sdk.",
);
assert(
  !/["']\.{1,2}\//.test(packed("dist/cursor-sdk-bridge/index.d.ts")),
  "dist/cursor-sdk-bridge/index.d.ts refers to a file that is not published.",
);

console.log(`Verified ${entries.length} files; @cursor/sdk stays external.`);
if (keep) {
  const path = keepArchive(archive, ".pack");
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `archive=${path}\n`);
  console.log(path);
}
