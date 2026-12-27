// The off-site pull (scripts/backup-pull.mjs) against real snapshots made by scripts/backup.mjs,
// with the SSH transport replaced by a local stand-in that speaks the same four operations.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../src/core/db.js";

const { pull, prune, localSegment, localSnapshots, validateManifest } = await import("../scripts/backup-pull.mjs");

function fixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rh-pull-test-"));
  const data = path.join(temp, "data");
  const server = path.join(temp, "server-backups");
  const dest = path.join(temp, "pc");
  fs.mkdirSync(path.join(data, "jobs", "one"), { recursive: true });
  const db = new DatabaseSync(path.join(data, "studio.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
  for (const migration of MIGRATIONS) db.exec(migration);
  db.exec(`PRAGMA user_version=${MIGRATIONS.length}`);
  db.close();
  fs.writeFileSync(path.join(data, "jobs", "one", "take.mp4"), "test media ".repeat(1000));
  fs.writeFileSync(path.join(data, "secrets.json"), "synthetic secret");
  const backup = () => {
    const env = { ...process.env, H3_STUDIO_DATA_DIR: data, H3_STUDIO_BACKUP_ROOT: server, H3_STUDIO_OPS_STATUS_DIR: path.join(temp, "status"), BACKUP_PUSH: "" };
    const result = spawnSync(process.execPath, ["scripts/backup.mjs"], { env, encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
  };
  const reports: any[] = [];
  let corrupt = false;
  // Mirrors the bash scripts in backup-pull.mjs, reading the fixture's server directory.
  const transport = async (_host: string, operation: string, args: string[], { input, onStdout }: { input?: string; onStdout?: (b: Buffer) => void } = {}) => {
    if (operation === "list") {
      return Buffer.from(fs.readdirSync(server).filter((d) => fs.existsSync(path.join(server, d, "COMPLETE"))).map((d) => `${d}\n`).join(""));
    }
    if (operation === "manifest") return fs.readFileSync(path.join(server, args[1], "manifest.json"));
    if (operation === "stream") {
      for (const file of input!.split("\0").filter(Boolean)) {
        const bytes = fs.readFileSync(path.join(server, args[1], file));
        if (corrupt) bytes[0] ^= 1;
        onStdout!(Buffer.from(`${bytes.length}\n`));
        // Uneven chunks exercise frame boundaries that fall mid-header and mid-file.
        for (let i = 0; i < bytes.length; i += 7) onStdout!(bytes.subarray(i, i + 7));
      }
      return Buffer.alloc(0);
    }
    if (operation === "report") { reports.push(JSON.parse(input!)); return Buffer.alloc(0); }
    throw new Error(`unexpected operation ${operation}`);
  };
  return { temp, data, dest, backup, transport, reports, setCorrupt: (v: boolean) => (corrupt = v), close: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

test("pulls the newest snapshot once, verified, as a complete tree, and reports it", async () => {
  const f = fixture();
  try {
    f.backup();
    const first = await pull({ host: "fake", dest: f.dest, transport: f.transport });
    assert.equal(first.result, "ok", first.error);
    assert.equal(first.reported, true);
    const [name] = localSnapshots(f.dest);
    assert.equal(name, first.snapshot);
    const snapshot = path.join(f.dest, "snapshots", name);
    for (const file of ["COMPLETE", "manifest.json", "studio.sqlite", "jobs/one/take.mp4"]) assert.ok(fs.existsSync(path.join(snapshot, file)), file);
    assert.equal(fs.readFileSync(path.join(snapshot, "jobs/one/take.mp4"), "utf8"), "test media ".repeat(1000));
    assert.ok(!fs.existsSync(path.join(snapshot, "secrets.json")));
    assert.equal(f.reports.at(-1).result, "ok");
    assert.equal(f.reports.at(-1).snapshot, name);

    const again = await pull({ host: "fake", dest: f.dest, transport: f.transport });
    assert.equal(again.result, "ok");
    assert.equal(again.fetchedFiles, undefined, "an existing snapshot is not fetched again");

    // A new snapshot fetches only content this computer does not already have.
    fs.writeFileSync(path.join(f.data, "jobs", "one", "extra.mp4"), "new take");
    await new Promise((resolve) => setTimeout(resolve, 5));
    f.backup();
    const third = await pull({ host: "fake", dest: f.dest, transport: f.transport });
    assert.equal(third.result, "ok", third.error);
    assert.notEqual(third.snapshot, name);
    assert.ok(third.fetchedFiles >= 1 && third.fetchedFiles < third.files, `${third.fetchedFiles} of ${third.files}`);
  } finally { f.close(); }
});

test("a corrupted transfer is refused and reported as a failure", async () => {
  const f = fixture();
  try {
    f.backup();
    f.setCorrupt(true);
    const status = await pull({ host: "fake", dest: f.dest, transport: f.transport });
    assert.equal(status.result, "fail");
    assert.match(status.error, /Hash mismatch/);
    assert.deepEqual(localSnapshots(f.dest), []);
    assert.equal(f.reports.at(-1).result, "fail");
    f.setCorrupt(false);
    assert.equal((await pull({ host: "fake", dest: f.dest, transport: f.transport })).result, "ok");
  } finally { f.close(); }
});

test("local retention keeps daily, weekly and monthly snapshots and drops unreferenced content", () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "rh-pull-prune-"));
  try {
    const make = (name: string, sha: string) => {
      const dir = path.join(dest, "snapshots", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ files: [{ path: "studio.sqlite", sha256: sha, size: 1 }] }));
      fs.writeFileSync(path.join(dir, "COMPLETE"), "");
      fs.mkdirSync(path.join(dest, "store", sha.slice(0, 2)), { recursive: true });
      fs.writeFileSync(path.join(dest, "store", sha.slice(0, 2), sha), "x");
    };
    make("2026-10-28T06-30-00-000Z-aaaaaaaa", "a".repeat(64));
    make("2026-10-28T00-30-00-000Z-bbbbbbbb", "b".repeat(64));
    make("2026-10-27T18-30-00-000Z-cccccccc", "c".repeat(64));
    const removed = prune(dest, { daily: 2, weekly: 0, monthly: 0 });
    assert.deepEqual(removed, ["2026-10-28T00-30-00-000Z-bbbbbbbb"]);
    assert.ok(!fs.existsSync(path.join(dest, "store", "bb", "b".repeat(64))), "content only the removed snapshot used is dropped");
    assert.ok(fs.existsSync(path.join(dest, "store", "cc", "c".repeat(64))));
  } finally { fs.rmSync(dest, { recursive: true, force: true }); }
});

test("manifests are validated and Windows-unsafe names are encoded reversibly", () => {
  assert.throws(() => validateManifest({ version: 1, files: [{ path: "../escape", sha256: "a".repeat(64), size: 1 }] }), /Unsafe manifest path/);
  assert.throws(() => validateManifest({ version: 1, files: [{ path: "jobs/x", sha256: "nope", size: 1 }] }), /invalid/);
  assert.throws(() => validateManifest({ version: 1, files: [{ path: "jobs/x", sha256: "a".repeat(64), size: 1 }] }), /no database/);
  assert.equal(localSegment("take:1?.mp4", "win32"), "take%3a1%3f.mp4");
  assert.equal(localSegment("trailing.", "win32"), "trailing%2e");
  assert.equal(localSegment("CON.txt", "win32"), "%43ON.txt");
  assert.equal(localSegment("front-portrait.png", "win32"), "front-portrait.png");
  assert.equal(localSegment("take:1.mp4", "linux"), "take:1.mp4");
});
