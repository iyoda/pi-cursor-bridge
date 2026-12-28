import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";

const read = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

it("documents every configuration default exactly once", () => {
  const rows = read("README.md")
    .split("\n")
    .filter((line) => /^\|\s*`PI_CURSOR_SDK_/.test(line))
    .map((line) =>
      line
        .split("|")
        .slice(1, 3)
        .map((cell) => cell.trim().replace(/^`(.*)`$/, "$1")),
    );
  const expected = Object.entries(DEFAULT_CONFIG).map(([key, value]) => {
    const name =
      key === "stablePrefix"
        ? "STABLE_PROMPT_PREFIX"
        : key.replace(/[A-Z]/g, "_$&").toUpperCase();
    const label =
      key === "rolloverAt"
        ? `auto (${value})`
        : value === null
          ? "unset"
          : typeof value === "boolean"
            ? String(Number(value))
            : String(value);
    return [`PI_CURSOR_SDK_${name}`, label];
  });
  expect(rows.sort()).toEqual(expected.sort());
});

it("directs contributors and PRs to the first changelog section", () => {
  expect(read("CHANGELOG.md").match(/^## .+$/m)?.[0]).toBe("## Unreleased");
  for (const path of ["CONTRIBUTING.md", ".github/PULL_REQUEST_TEMPLATE.md"]) {
    expect(read(path), path).toMatch(/\bUnreleased\b.*CHANGELOG\.md/);
  }
});

it("uses the current package and toolchain versions in the bug report example", () => {
  const { version, engines, dependencies, devDependencies } = JSON.parse(
    read("package.json"),
  );
  const example = [
    `Node ${engines.node.replace(/^>=/, "")}`,
    `Pi ${devDependencies["@earendil-works/pi-coding-agent"]}`,
    `pi-cursor-bridge ${version}`,
    `@cursor/sdk ${dependencies["@cursor/sdk"]}`,
  ].join(" / ");
  expect(read(".github/ISSUE_TEMPLATE/bug_report.yml")).toContain(
    `placeholder: ${example}`,
  );
});
