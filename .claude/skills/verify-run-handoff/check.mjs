// node .claude/skills/verify-run-handoff/check.mjs [--self-test]
import { execFile, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "tsup";
import { cover, readGraph } from "./graph.mjs";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const cache = join(root, "node_modules/.cache/verify-run-handoff");
const workers = Math.max(2, Math.min(8, availableParallelism() >> 1));
const JAR = {
  url: "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar",
  sha256: "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88",
};

async function findJar() {
  if (process.env.TLA2TOOLS) return process.env.TLA2TOOLS;
  const jar = join(cache, "tla2tools-1.7.4.jar");
  if (existsSync(jar)) return jar;
  const response = await fetch(JAR.url);
  if (!response.ok) throw new Error(`${JAR.url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== JAR.sha256) throw new Error(`${JAR.url}: wrong checksum`);
  await writeFile(jar, bytes);
  return jar;
}

async function findJava() {
  const { JAVA, JAVA_HOME } = process.env;
  const candidates = [
    JAVA,
    JAVA_HOME && join(JAVA_HOME, "bin/java"),
    "java",
    "/opt/homebrew/opt/openjdk/bin/java",
    "/opt/homebrew/opt/openjdk@21/bin/java",
  ];
  for (const java of candidates)
    if (java && (await run(java, ["-version"]).catch(() => undefined)))
      return java;
  throw new Error("Java 11 or later is needed. Set JAVA to its path.");
}

const FINDINGS = [];

let tools;
/** Run TLC and return the promise that broke, if any, with its steps. */
async function tlc(
  config,
  { broken = "none", dump, small, threads = workers } = {},
) {
  tools ??= Promise.all([findJava(), findJar()]);
  const [java, jar] = await tools;
  const work = await mkdtemp(join(tmpdir(), "run-handoff-"));
  try {
    let text = await readFile(join(here, config), "utf8");
    text = text.replace(/Break = .*/, `Break = "${broken}"`);
    if (small) text = text.replace("MaxAsks = 4", "MaxAsks = 3");
    await cp(join(here, "RunHandoff.tla"), join(work, "RunHandoff.tla"));
    await writeFile(join(work, "Model.cfg"), text);
    const args = [
      `-Djava.io.tmpdir=${work}`,
      "-XX:+UseParallelGC",
      ...["-cp", jar, "tlc2.TLC", "-config", "Model.cfg"],
      ...["-workers", String(threads), "-metadir", join(work, "states")],
      ...(dump ? ["-dump", "dot,actionlabels", dump] : []),
      "RunHandoff.tla",
    ];
    const { stdout } = await run(java, args, {
      cwd: work,
      maxBuffer: 1 << 28,
    }).catch((error) => error);
    const states = /([\d,]+) distinct states found, 0 states left/.exec(stdout);
    const violated = /Invariant (\w+) is violated/.exec(stdout)?.[1];
    if (!violated && !(states && stdout.includes("No error has been found")))
      throw new Error(`TLC did not finish on ${config}:\n${stdout}`);
    const steps = [...stdout.matchAll(/^\/\\ last = <<(.*)>>$/gm)]
      .map(([, step]) => step.replaceAll('"', "").replaceAll(",", ""))
      .slice(1);
    return {
      config,
      violated,
      steps,
      states: Number(states?.[1].replaceAll(",", "")),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function bundle(project, outDir) {
  await build({
    entry: { replay: join(project, relative(root, here), "replay.ts") },
    config: false,
    outDir,
    format: "esm",
    target: "node22",
    silent: true,
    tsconfig: join(root, "tsconfig.json"),
    outExtension: () => ({ js: ".mjs" }),
  });
  return join(outDir, "replay.mjs");
}

/** Choose the paths and write one share of them for each process. */
async function preparePaths(work) {
  const dump = join(work, "graph.dot");
  await tlc("Replay.cfg", { dump });
  const { paths, covered } = cover(await readGraph(dump));
  const taken = new Set(paths.flat().map(({ last }) => last[0]));
  const source = await readFile(join(here, "RunHandoff.tla"), "utf8");
  const events = [...source.matchAll(/last' = <<"(\w+)"/g)];
  const missing = events.map(([, event]) => event).filter((e) => !taken.has(e));
  if (!events.length || missing.length)
    throw new Error(`No path takes these events: ${missing.join() || "all"}`);
  await rm(dump);
  const shares = Array.from({ length: workers }, (_, i) =>
    join(work, `paths-${i}.jsonl`),
  );
  await Promise.all(
    shares.map(async (file, share) => {
      const out = createWriteStream(file);
      for (let i = share; i < paths.length; i += workers)
        if (!out.write(`${JSON.stringify(paths[i].map(visible))}\n`))
          await once(out, "drain");
      out.end();
      await finished(out);
    }),
  );
  return { shares, paths: paths.length, covered };
}
/** The part of a model state that the replay compares. */
const visible = ({ last, run, slot, batches, retry }) => ({
  last,
  run: run.map(({ phase, sdk }) => ({ phase, sdk })),
  slot: slot.map(({ st, run }) => ({ st, run })),
  batches: batches.map(({ run, delivered }) => ({ run, delivered })),
  retry: { kind: retry.kind },
});

/** Replay the paths on the bundled code; return the shortest difference. */
async function replayAll({ shares }, code, extent = "all") {
  const results = await Promise.all(
    shares.map(
      (share) =>
        new Promise((resolve, reject) => {
          const child = fork(fileURLToPath(import.meta.url), [
            ...["--share", share, code, extent],
          ]);
          let result;
          child.on("message", (message) => (result = message));
          child.on("exit", (status) =>
            result && !status
              ? resolve(result.difference)
              : reject(new Error(`A replay process stopped with ${status}.`)),
          );
        }),
    ),
  );
  return results
    .filter(Boolean)
    .sort((a, b) => a.steps.length - b.steps.length)[0];
}
async function replayShare(share, code, extent) {
  const { replay } = await import(pathToFileURL(code).href);
  let difference;
  for await (const line of createInterface({
    input: createReadStream(share),
  })) {
    const found = await replay(JSON.parse(line));
    if (found && !(difference?.steps.length <= found.steps.length))
      difference = found;
    if (difference && extent === "first") break;
  }
  process.send({ difference }, () => process.exit(0));
}

const show = (steps) => steps.map((step, i) => `    ${i + 1}. ${step}`);
let failed = false;
function report(ok, text, ...details) {
  failed ||= !ok;
  console.log([`${ok ? "ok  " : "FAIL"} ${text}`, ...details].join("\n"));
}

async function check(paths) {
  const [first, ...rest] = await Promise.all(
    ["Promises.cfg", "PromisesEvents.cfg", ...FINDINGS].map((config) =>
      tlc(config, { threads: Math.max(1, workers >> 1) }),
    ),
  );
  const [events, ...findings] = rest;
  for (const { violated, steps, states, config } of [first, events])
    report(
      !violated,
      violated
        ? `The model breaks ${violated} (${config}):`
        : `Every promise holds in all ${states} states of ${config}.`,
      ...show(steps),
    );
  const difference = await replayAll(paths, await bundle(root, cache));
  report(
    !difference,
    difference
      ? "The code and the model differ after these steps:"
      : `The code does what the model says in ${paths.covered} different situations (${paths.paths} paths).`,
    ...(difference
      ? [
          ...show(difference.steps),
          ...difference.found.map((line) => `    -> ${line}`),
        ]
      : []),
  );
  for (const { violated, steps, config } of findings)
    report(
      Boolean(violated),
      violated
        ? `Known finding, still open: ${violated} is broken by`
        : `${config} no longer fails. Move its promise to Promises.cfg.`,
      ...show(steps),
    );
  return !difference;
}

// Each guard that the promises need, in the model and in the code.
const BREAKS = [
  {
    guard: "the end of an Agent turn clears the loop",
    file: "src/index.ts",
    from: 'pi.on("agent_end", parkLoop.clear);',
    to: "",
  },
  {
    guard: "a new prompt may start beside an unstopped Run",
    file: "src/index.ts",
    from: 'pi.on("before_agent_start", parkLoop.beginPrompt);',
    to: "",
  },
  {
    guard: "a tool update is not an instruction",
    model: "tools",
    from: 'messages.findLast(({ role }) => role !== "system")?.role',
    to: "messages.at(-1)?.role",
  },
  {
    guard: "only a new prompt starts beside a Run that has closed unstopped",
    model: "unstopped",
    from: `if (unstopped && (last === "toolResult" || update || replay.tools.length))
        throw interrupted("unconfirmed");`,
    to: "",
  },
  {
    guard: "a parked batch is reserved by one request",
    model: "claim",
    from: "if (chain.claimed || !run.open || !batch)",
    to: "if (!run.open || !batch)",
  },
  {
    guard: "every call of a batch gets its result",
    file: "src/tool-capture.ts",
    from: "for (const [i, { resolve }] of executing.entries()) resolve(values[i]!);",
    to: "executing[0]!.resolve(values[0]!);",
  },
  {
    guard: "a session event makes waiting requests stale",
    model: "epoch",
    from: "generation !== epoch ||",
    to: "",
  },
  {
    guard: "a replacement needs a confirmed stop",
    model: "confirm",
    from: 'if (!confirmed) throw interrupted("unconfirmed");',
    to: "",
  },
  {
    guard: "the old Run stops before its replacement starts",
    from: "const confirmed = retiring ? await retiring.stop() : true;",
    to: "const confirmed = true; void retiring?.stop();",
  },
  {
    guard: "a compaction checkpoint is used once",
    from: "if (snapshot) checkpoint = undefined;\n",
    to: "",
    also: ["return;\n      checkpoint = undefined;", "return;"],
  },
];
async function selfTest(paths) {
  const broken = await Promise.all(
    BREAKS.map(
      ({ model }) =>
        model &&
        tlc("Promises.cfg", { broken: model, small: true, threads: 2 }),
    ),
  );
  for (const [
    i,
    { guard, file: changed = "src/park-loop.ts", from, to, also },
  ] of BREAKS.entries()) {
    if (broken[i])
      report(
        Boolean(broken[i].violated),
        `Model without "${guard}": ${broken[i].violated ?? "nothing fails"}`,
      );
    const copy = await mkdtemp(join(root, "node_modules/.cache/run-handoff-"));
    try {
      for (const part of ["src", relative(root, here), "package.json"])
        await cp(join(root, part), join(copy, part), { recursive: true });
      const file = join(copy, changed);
      let source = await readFile(file, "utf8");
      for (const [old, replacement] of [[from, to], also ?? []])
        if (old !== undefined) {
          if (source.split(old).length !== 2)
            throw new Error(`The self-test no longer matches the code: ${old}`);
          source = source.replace(old, replacement);
        }
      await writeFile(file, source);
      const difference = await replayAll(
        paths,
        await bundle(copy, join(copy, "out")),
        "first",
      );
      report(
        Boolean(difference),
        `Code without "${guard}": ${difference ? `noticed after ${difference.steps.length} steps, ${difference.found[0]}` : "nothing differs"}`,
      );
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  }
}

if (process.argv[2] === "--share")
  await replayShare(process.argv[3], process.argv[4], process.argv[5]);
else {
  await mkdir(cache, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), "run-handoff-paths-"));
  try {
    const paths = await preparePaths(work);
    const same = await check(paths);
    if (process.argv[2] === "--self-test") {
      if (same) await selfTest(paths);
      else report(false, "No self-test: the unchanged code already differs.");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  process.exitCode = failed ? 1 : 0;
}
