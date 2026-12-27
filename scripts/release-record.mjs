import { spawnSync } from "node:child_process";
import { readFileSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

function git(...args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return result.stdout.trim();
}
export function identity() {
  return { sha: git("rev-parse", "HEAD"), version: JSON.parse(readFileSync("package.json", "utf8")).version,
    clean: git("status", "--porcelain") === "", common: path.resolve(git("rev-parse", "--git-common-dir")) };
}
export function recordPath(id) { return path.join(id.common, "renderhaus", "release-check", `${id.sha}.json`); }
export function clearRecord(id) { rmSync(recordPath(id), { force: true }); }
// Every gate scripts/release-check.mjs runs, in order. A gate added there must be added here,
// or no run can produce a pass record.
export const RELEASE_GATES = ["Clean tree", "Version and release notes", "Lockfile in sync", "Build", "Typecheck", "Full test suite (includes premium scan)", "Migration rehearsal", "Linux deploy simulations"];
function complete(results, platform) {
  return Array.isArray(results) && results.length === RELEASE_GATES.length && results.every((r, i) => r.name === RELEASE_GATES[i] && (r.status === "PASS" || (platform !== "linux" && r.name === "Linux deploy simulations" && r.status === "SKIP (Linux only)")));
}
export function saveRecord(start, results) {
  const end = identity();
  if (!start.clean || !end.clean || start.sha !== end.sha || start.version !== end.version ||
      !complete(results, process.platform)) return false;
  const file = recordPath(end);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ sha: end.sha, version: end.version, finishedAt: new Date().toISOString(), node: process.version, platform: process.platform, results }, null, 2) + "\n");
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
  return true;
}
export function readPass(id) {
  try {
    const record = JSON.parse(readFileSync(recordPath(id), "utf8"));
    if (!id.clean || record.sha !== id.sha || record.version !== id.version || typeof record.node !== "string" || !record.node || typeof record.platform !== "string" || !record.platform || typeof record.finishedAt !== "string" || !Number.isFinite(Date.parse(record.finishedAt)) || !complete(record.results, record.platform)) return null;
    return record;
  } catch { return null; }
}
// Run only when invoked directly; compare real paths, as the other release scripts do.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const record = readPass(identity());
  if (!record) { console.error("Run npm run release-check on this commit first (with a clean tree)."); process.exitCode = 1; }
  else console.log(`Release check finished: ${record.finishedAt}\n${record.results.map((r) => `${r.name}: ${r.status}`).join("\n")}`);
}
