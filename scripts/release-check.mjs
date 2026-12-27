// One local gate for a release candidate: clean tree, version and release notes, lockfile sync, build, typecheck, the
// full suite, the migration rehearsal and (on Linux) the deploy simulations. Every step runs
// against a disposable data directory and temp root, removed afterwards; nothing here deploys.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { identity, clearRecord, saveRecord } from "./release-record.mjs";

const start = identity();
clearRecord(start);

const temp = mkdtempSync(path.join(os.tmpdir(), "renderhaus-release-"));
const env = {
  ...process.env,
  H3_STUDIO_DATA_DIR: path.join(temp, "data"),
  ...(process.platform === "win32" ? {} : { TMPDIR: temp, TMP: temp, TEMP: temp }),
};
// Run npm through its own JS entry point when `npm run` provides it, so Windows needs no shell
// (spawning npm.cmd requires shell: true, which Node deprecates for argument arrays).
const npmCli = process.env.npm_execpath && process.env.npm_execpath.endsWith(".js") ? process.env.npm_execpath : null;
const npm = npmCli ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
const npmArgs = (args) => (npmCli ? [npmCli, ...args] : args);
const results = [];

function record(name, status, startedAt) {
  results.push({ name, status, seconds: ((Date.now() - startedAt) / 1000).toFixed(1) });
  return status;
}

function check(name, command, args, { warning = false, cwd = process.cwd() } = {}) {
  const startedAt = Date.now();
  console.log(`\n== ${name} ==`);
  const viaNpm = command === "npm";
  const program = viaNpm ? npm : command;
  const result = spawnSync(program, viaNpm ? npmArgs(args) : args, { env, cwd, stdio: "inherit", shell: viaNpm && !npmCli && process.platform === "win32" });
  if (result.error) console.error(result.error.message);
  return record(name, result.status === 0 ? "PASS" : warning ? "WARN" : "FAIL", startedAt);
}

function skip(name, reason) {
  return record(name, `SKIP (${reason})`, Date.now());
}

try {
  // A dirty tree is a warning locally (work in progress) and a failure in CI. `git status`
  // also catches untracked files, which `git diff` alone would miss.
  const treeStartedAt = Date.now();
  const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8", env });
  const dirty = status.status !== 0 || status.stdout.trim() !== "";
  if (dirty && status.stdout.trim()) console.log(status.stdout);
  record("Clean tree", dirty ? (process.env.CI ? "FAIL" : "WARN") : "PASS", treeStartedAt);
  check("Version and release notes", process.execPath, ["--import", "tsx", "scripts/check-release-version.ts"]);

  // `npm ci --dry-run` deletes node_modules in the directory it runs in on some npm versions,
  // so the lockfile check runs on a copy of the two manifests in the temp root.
  const lockCheck = path.join(temp, "lock-check");
  mkdirSync(lockCheck);
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(file, path.join(lockCheck, file));
  check("Lockfile in sync", "npm", ["ci", "--dry-run", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: lockCheck });

  // The MCP tests load dist/, so nothing after a failed build can produce a meaningful result.
  if (check("Build", "npm", ["run", "build"]) === "PASS") {
    check("Typecheck", "npm", ["run", "typecheck"]);
    check("Full test suite (includes premium scan)", "npm", ["test"]);
  } else {
    skip("Typecheck", "build failed");
    skip("Full test suite (includes premium scan)", "build failed");
  }
  check("Migration rehearsal", process.execPath, ["--import", "tsx", "scripts/rehearse-migrations.ts"]);
  if (process.platform === "linux") check("Linux deploy simulations", process.execPath, ["--import", "tsx", "--test", "test/deploy-atomic.test.ts"]);
  else skip("Linux deploy simulations", "Linux only");
} finally {
  rmSync(temp, { recursive: true, force: true });
  console.log("\nRelease check summary");
  console.table(results);
}

if (!saveRecord(start, results)) {
  console.error("Release check did not produce a pass record.");
  process.exitCode = 1;
}
