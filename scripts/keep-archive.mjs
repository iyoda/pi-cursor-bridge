import { createHash } from "node:crypto";
import { writeFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Preserve the release filename. A different build of the same version lives
 * outside the release glob and repeated builds reuse the same candidate.
 * @param {string} archive
 * @param {string} directory
 */
export function keepArchive(archive, directory) {
  const name = basename(archive);
  const bytes = readFileSync(archive);
  let target = join(directory, name);
  if (existsSync(target) && !readFileSync(target).equals(bytes)) {
    const digest = createHash("sha256").update(bytes).digest("hex");
    target = join(directory, "candidates", digest, name);
  }
  mkdirSync(dirname(target), { recursive: true });
  if (!existsSync(target)) writeFileSync(target, bytes, { flag: "wx" });
  if (!readFileSync(target).equals(bytes))
    throw new Error("Retained archive differs from verified contents.");
  return target;
}
