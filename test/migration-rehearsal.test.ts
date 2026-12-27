// I12 migration-rehearsal contract (higgsfield build spec §§5, 11, 13.3): the rehearsal script
// must run end to end in a fully isolated subprocess — unique temp workspace, network closed
// before any core import, secrets excluded from the backup, backup byte-identical after the
// migration, rollback restored read-only — and record a migration fingerprint a reviewer can
// compare against a later ROOT schema. Real SQLite + ffmpeg synthetic fixtures; no provider
// calls, no production data, no repo writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "rehearse-migrations.ts");
const FAKE_SECRET = "h3-rehearsal-FAKE-key-never-real";

// Reading the exported const imports no data dir and runs no migration; the rehearsal itself
// always executes in the subprocess below so module caching can never cross DATA_DIRs.
const { MIGRATIONS } = await import("../src/core/db.js");

function isInside(parent: string, p: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(p));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Fingerprint of the repository's CURRENT dirty state: every `git status --porcelain` entry
 * plus a content digest of the file it names. Comparing two fingerprints proves a subprocess
 * neither created, deleted nor modified anything in the repo — without requiring the checkout
 * to have been clean in the first place (legitimate in-progress work must not fail this test).
 */
function repoDirtSnapshot(): string {
  const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  return porcelain
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      // `XY path`, or `XY orig -> path` for renames; paths with special characters are quoted.
      const entry = line.slice(3);
      const target = entry.includes(" -> ") ? entry.split(" -> ").pop()! : entry;
      const file = target.startsWith('"') && target.endsWith('"') ? target.slice(1, -1) : target;
      let digest = "absent";
      try {
        digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, file))).digest("hex");
      } catch {
        // Deleted or unreadable entries keep their stable marker.
      }
      return `${line} ${digest}`;
    })
    .join("\n");
}

function runRehearsal(): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", SCRIPT], { cwd: ROOT, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

test("migration rehearsal: isolated end-to-end run, closed network, verified backup and rollback", { timeout: 120_000 }, async () => {
  // The rehearsal must leave the repository exactly as it found it, whatever the developer's
  // in-progress state: snapshot the dirty tree (status entries + content digests) BEFORE the
  // subprocess runs and require it unchanged after. Requiring an already-clean checkout here
  // would fail on any legitimate uncommitted work, which is not what this contract checks.
  const dirtBefore = repoDirtSnapshot();
  const { code, stdout, stderr } = await runRehearsal();
  const line = stdout.split("\n").find((l) => l.startsWith("REHEARSAL_RESULT "));
  assert.ok(line, `no REHEARSAL_RESULT line\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.equal(code, 0, `rehearsal exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  const r = JSON.parse(line.slice("REHEARSAL_RESULT ".length));

  // Overall verdict and per-phase counts come from the run itself — never restated by hand.
  assert.equal(r.ok, true);
  assert.ok(Array.isArray(r.checks) && r.checks.length > 0 && r.checks.every((c: { pass: boolean }) => c.pass === true), "every recorded check passed");
  assert.equal(r.migration.checksTotal, 12);
  assert.equal(r.migration.checksPassed, 12);
  assert.equal(r.rollback.checksTotal, 3);
  assert.equal(r.rollback.checksPassed, 3);

  // The fingerprint proves which exact ordered migration definitions were exercised; recompute
  // it independently here and require the script's reported value to match.
  const expectedFingerprint = crypto.createHash("sha256").update(JSON.stringify(MIGRATIONS), "utf8").digest("hex");
  assert.equal(r.migrationFingerprint.migrations, MIGRATIONS.length);
  assert.match(r.migrationFingerprint.sha256, /^[0-9a-f]{64}$/);
  assert.equal(r.migrationFingerprint.sha256, expectedFingerprint);
  assert.equal(r.migrationFingerprint.perMigration.length, MIGRATIONS.length);

  // Schema movement is reported, not assumed: baseline legacy studio -> current migrations.
  assert.equal(r.legacy.schemaVersion, 1);
  assert.equal(r.migration.schemaVersionBefore, 1);
  assert.equal(r.migration.schemaVersionAfter, MIGRATIONS.length);
  assert.deepEqual(r.legacy.counts, { presets: 2, jobs: 4, ledger: 3, episodes: 1, slots: 1, jobEvents: 3, refImagesPresent: 5, refImagesMissing: 1 });
  assert.equal(r.migration.lookMigration.createdLooks, 2);
  assert.equal(r.migration.lookMigration.imagesMigrated, 5);
  assert.equal(r.migration.lookMigration.unresolvedEntries, 1);
  assert.equal(r.migration.lookMigration.dee.locked, true);
  assert.equal(r.migration.tableCounts.asset_blobs, 5);
  assert.equal(r.migration.tableCounts.character_looks, 2);

  // Isolation: unique workspace under os.tmpdir(), network armed before core imports, zero attempts.
  assert.ok(typeof r.workspace === "string" && isInside(os.tmpdir(), r.workspace), `workspace ${r.workspace} is inside os.tmpdir()`);
  assert.equal(r.network.armed, true);
  assert.equal(r.network.attempts, 0, "no outbound request was attempted");

  // Backup: secrets excluded on disk and by content, byte-identical after the migration ran.
  assert.equal(r.backup.secretsExcluded, true);
  assert.equal(r.backup.byteIdenticalAfterMigration, true);
  assert.ok(isInside(r.workspace, r.backup.dir));
  assert.equal(fs.existsSync(path.join(r.backup.dir, "secrets.json")), false, "secrets.json absent from the backup");
  let secretLeak = "";
  const scan = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) scan(full);
      else if (fs.readFileSync(full).includes(FAKE_SECRET)) secretLeak = full;
    }
  };
  scan(r.backup.dir);
  assert.equal(secretLeak, "", `fake secret leaked into the backup at ${secretLeak}`);

  // Rollback: restored read-only, no core modules, legacy schema and rows intact.
  assert.equal(r.rollback.readOnly, true);
  assert.equal(r.rollback.coreModulesImported, false);
  assert.equal(r.rollback.schemaVersion, 1);
  assert.ok(isInside(r.workspace, r.rollback.dir));

  // No writes outside the verified temp roots: the repository's dirty state — the same
  // entries, and byte-identical contents for each — is exactly what it was before the run.
  const dirtAfter = repoDirtSnapshot();
  assert.equal(dirtAfter, dirtBefore, `rehearsal wrote into the repository:\n${dirtAfter}`);

  // Source contract: the throwing fetch guard precedes the first dynamic core import, and the
  // script has no static core imports whose evaluation would precede the guard.
  const src = fs.readFileSync(SCRIPT, "utf8");
  const guardAt = src.indexOf("globalThis.fetch = (async");
  const firstLoadAt = src.indexOf("await load(");
  assert.ok(guardAt >= 0 && firstLoadAt > guardAt, "network guard is installed before the first core import");
  assert.ok(!/^import .+from "\.\.\/src\//m.test(src), "no static core import can hoist above the guard");

  // The workspace is inspectable evidence; remove it only once every assertion has passed.
  fs.rmSync(r.workspace, { recursive: true, force: true });
});

test("network tripwire probe: a deliberate fetch is refused by the script's own guard and the underlying fetch layer is never reached", { timeout: 60_000 }, async () => {
  // Test-owned preloader: replace the underlying real fetch with a counting stub BEFORE the
  // script module loads, so the probe cannot cause real network traffic even if the guard
  // regresses — and so we can prove the guard, not the network stack, did the refusing.
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-rehearsal-probe-"));
  const preloader = path.join(probeDir, "probe-preloader.mjs");
  fs.writeFileSync(
    preloader,
    [
      "const counter = { n: 0 };",
      "globalThis.__h3RehearsalProbe = counter;",
      "globalThis.fetch = async () => {",
      "  counter.n++;",
      "  throw new Error('[probe-preloader] underlying fetch invoked — the network layer was reached');",
      "};",
      "",
    ].join("\n"),
  );
  try {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", pathToFileURL(preloader).href, SCRIPT, "--phase=probe"],
      { cwd: ROOT, windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c) => resolve(c ?? -1));
    });
    const line = stdout.split("\n").find((l) => l.startsWith("PROBE_RESULT "));
    assert.ok(line, `no PROBE_RESULT line\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    assert.equal(code, 0, `probe exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    const probe = JSON.parse(line.slice("PROBE_RESULT ".length));

    assert.equal(probe.guardRefused, true, `guard did not refuse: ${probe.message}`);
    assert.equal(probe.underlyingFetchCalls, 0, "the underlying (stubbed) fetch was invoked — the guard no longer wraps the base layer");
    assert.match(probe.message, /refused outbound request/);
    assert.equal(probe.message.includes("[probe-preloader]"), false, "the refusal came from the script guard, not the counting stub");
    assert.equal(typeof probe.sentinel, "string");
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
});
