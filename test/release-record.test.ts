import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { identity, recordPath, saveRecord, readPass, clearRecord, RELEASE_GATES } from "../scripts/release-record.mjs";

const names = RELEASE_GATES;
test("release records require all gates and a clean unchanged commit", () => {
  const cwd = process.cwd();
  const root = mkdtempSync(path.join(os.tmpdir(), "release-record-"));
  try {
    process.chdir(root);
    const git = (...args: string[]) => { const r = spawnSync("git", args, { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
    git("init"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test");
    writeFileSync("package.json", '{"version":"1.2.3"}\n'); git("add", "package.json"); git("commit", "-m", "test");
    const id = identity();
    const results = names.map((name) => ({ name, status: "PASS", seconds: "0.0" }));
    assert.equal(saveRecord(id, results.slice(0, -1)), false);
    assert.equal(saveRecord(id, results.map((r, i) => i === 2 ? { ...r, status: "FAIL" } : r)), false);
    const skipped = results.map((r, i) => i === 7 ? { ...r, status: "SKIP (Linux only)" } : r);
    assert.equal(saveRecord(id, skipped), process.platform !== "linux");
    clearRecord(id);
    assert.equal(saveRecord(id, results), true);
    const record = JSON.parse(readFileSync(recordPath(id), "utf8"));
    assert.equal(record.sha, id.sha); assert.equal(record.version, "1.2.3");
    assert.ok(!Number.isNaN(Date.parse(record.finishedAt))); assert.equal(record.node, process.version); assert.equal(record.platform, process.platform); assert.deepEqual(record.results, results);
    assert.ok(readPass(id));
    assert.equal(readPass({ ...id, sha: "0".repeat(40) }), null);
    assert.equal(readPass({ ...id, version: "other" }), null);
    writeFileSync("dirty", "x");
    assert.equal(readPass(identity()), null);
    clearRecord(id); assert.equal(saveRecord(id, results), false); assert.equal(readPass(id), null);
  } finally { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); }
});

test("the pass record expects exactly the gates the release check runs", () => {
  const source = readFileSync(path.join("scripts", "release-check.mjs"), "utf8");
  const named = [...source.matchAll(/\b(?:record|check|skip)\("([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(named)], RELEASE_GATES);
});
