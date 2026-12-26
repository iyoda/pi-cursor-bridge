import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const config = ts.getParsedCommandLineOfConfigFile(
  join(root, "../tsconfig.json"),
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(error) {
      throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
    },
  },
);
if (!config || config.errors.length)
  throw new Error("Cannot load tsconfig.json for the dependency check");

const options = { ...config.options, types: [], noLib: true };

// Observe TypeScript's import requests, including type-only edges. Let NodeNext
// select the target for each use (.mjs -> .mts, .cjs -> .cts, aliases, etc.).
// This graph-only program stops at package boundaries; tsc checks their types.
function sourceGraph(directory: string, rootNames: string[]) {
  const host = ts.createCompilerHost(options);
  const graph = new Map<string, string[]>();
  const key = (file: string) => relative(directory, file).split(sep).join("/");
  host.resolveModuleNameLiterals = (imports, file, ref, opts, source) => {
    const deps: string[] = [];
    graph.set(key(file), deps);
    return imports.map((spec) => {
      const mode = ts.getModeForUsageLocation(source, spec, opts);
      const result = ts.resolveModuleName(
        spec.text,
        file,
        opts,
        host,
        undefined,
        ref,
        mode,
      );
      const target = result.resolvedModule;
      if (!target || target.isExternalLibraryImport) {
        if (!target && spec.text.startsWith("."))
          throw new Error(`Unresolved ${spec.text} in ${key(file)}`);
        deps.push(target?.packageId?.name ?? spec.text);
        return { resolvedModule: undefined };
      }
      deps.push(key(target.resolvedFileName));
      return result;
    });
  };
  const program = ts.createProgram({ rootNames, options, host });
  return { graph, program };
}

const { graph, program } = sourceGraph(
  root,
  config.fileNames.filter(
    (file) => !relative(root, file).startsWith(`..${sep}`),
  ),
);

function dependencies(entry: string, edges = graph) {
  const found = new Set<string>();
  function visit(name: string) {
    for (const dep of edges.get(name) ?? []) {
      if (found.has(dep)) continue;
      found.add(dep);
      visit(dep);
    }
  }
  visit(entry);
  return found;
}

it("follows type-only NodeNext edges to a host import and back to the entry", () => {
  const dir = fileURLToPath(
    new URL("./fixtures/architecture/", import.meta.url),
  );
  const { graph: edges } = sourceGraph(dir, [join(dir, "entry.ts")]);
  const reachable = dependencies("entry.ts", edges);
  expect(reachable).toContain("adapter.mts");
  expect(reachable).toContain("@earendil-works/pi-coding-agent");
  expect(reachable).toContain("entry.ts");
});

it("keeps host APIs and extension policy outside the provider and adapter", () => {
  const host = new Set([
    "index.ts",
    "registration.ts",
    "context-usage.ts",
    "loop-guard.ts",
    "trace-sink.ts",
  ]);
  for (const name of graph.keys()) {
    if (host.has(name)) continue;
    const forbidden = [...dependencies(name)].filter(
      (dep) =>
        host.has(dep) || /^@earendil-works\/pi-coding-agent(?:\/|$)/.test(dep),
    );
    expect(forbidden, name).toEqual([]);
  }
});

it("keeps source dependencies acyclic, including type-only edges", () => {
  for (const name of graph.keys())
    expect(dependencies(name).has(name), name).toBe(false);
});

it("keeps the Run contract type-only and its consumers independent", () => {
  const contract = "run-contract.ts";
  const file = program.getSourceFile(join(root, contract))!;
  for (const node of file.statements) {
    expect(
      ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly),
      node.getText(file),
    ).toBe(true);
  }
  for (const name of [
    "bridge.ts",
    "park-loop.ts",
    "provider.ts",
    "tool-capture.ts",
  ]) {
    const deps = dependencies(name);
    expect(deps, name).toContain(contract);
    expect(deps, name).not.toContain("bridge.ts");
    if (name !== "provider.ts")
      expect(deps, name).not.toContain("park-loop.ts");
  }
  for (const name of [contract, "usage.ts"]) {
    const allowed = ["@cursor/sdk", "@earendil-works/pi-ai"];
    if (name === contract) allowed.push("run-capacity.ts");
    for (const dep of graph.get(name)!) expect(allowed, name).toContain(dep);
  }
});
