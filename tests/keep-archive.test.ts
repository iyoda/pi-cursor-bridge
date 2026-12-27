import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { keepArchive } from "../scripts/keep-archive.mjs";

it("keeps same-version candidates separate and reuses verified bytes", ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "pi-archives-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, ".pack");
  const archive = join(root, "test-1.0.0.tgz");
  function save(contents: string) {
    writeFileSync(archive, contents);
    return keepArchive(archive, directory);
  }
  const original = save("published");
  expect(original).toBe(join(directory, "test-1.0.0.tgz"));
  expect(save("published")).toBe(original);
  const first = save("first");
  const second = save("second");
  expect(save("first")).toBe(first);
  expect(readdirSync(join(directory, "candidates"))).toHaveLength(2);
  expect(
    [original, first, second].map((file) => readFileSync(file, "utf8")),
  ).toEqual(["published", "first", "second"]);
  writeFileSync(first, "changed");
  expect(() => save("first")).toThrow(/differs/);
  expect(readFileSync(first, "utf8")).toBe("changed");
});
