// The off-site copy check reads what the backup computer reported (scripts/backup-pull.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { offsiteCheck, OPS_THRESHOLDS, statusFileCheck } from "../src/core/ops-health.js";

const HOUR = 3_600_000;

test("off-site copy is ok when fresh, warns when late or failing, fails after a week", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-offsite-"));
  try {
    const file = path.join(dir, "offsite.json");
    const now = Date.parse("2026-10-28T12:00:00Z");
    assert.equal(offsiteCheck(file, now).status, "warn", "nothing reported yet");
    const write = (ageMs: number, extra: object = {}) => fs.writeFileSync(file, JSON.stringify({
      lastRun: new Date(now - ageMs).toISOString(), result: "ok", snapshot: "2026-10-28T06-30-00-000Z-abc", location: "the-pc D:/Backups", ...extra,
    }));
    write(HOUR);
    const ok = offsiteCheck(file, now);
    assert.equal(ok.status, "ok");
    assert.match(ok.message, /copied to the-pc D:\/Backups 60 minutes ago/);
    write(OPS_THRESHOLDS.offsiteWarnMs + HOUR);
    assert.equal(offsiteCheck(file, now).status, "warn");
    write(OPS_THRESHOLDS.offsiteFailMs + HOUR);
    assert.equal(offsiteCheck(file, now).status, "fail");
    write(HOUR, { result: "fail", error: "ssh exited 255" });
    const failed = offsiteCheck(file, now);
    assert.equal(failed.status, "warn");
    assert.match(failed.message, /failed 60 minutes ago: ssh exited 255/);
    write(60_000);
    assert.match(offsiteCheck(file, now).message, / 1 minute ago\.$/);
    write(HOUR * 2);
    assert.match(offsiteCheck(file, now).message, / 2 hours ago\.$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("backup messages count one minute in the singular", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-offsite-"));
  try {
    const file = path.join(dir, "backup.json");
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify({ lastRun: new Date(now - 90_000).toISOString(), result: "ok", offServer: "not_configured" }));
    assert.match(statusFileCheck("backup", file, now, OPS_THRESHOLDS.backupWarnMs, true).message, /last run 1 minute ago\./);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a pulled off-site copy stands in for a server-side push", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-offsite-"));
  try {
    const file = path.join(dir, "backup.json");
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify({ lastRun: new Date(now - HOUR).toISOString(), result: "ok", offServer: "not_configured" }));
    assert.equal(statusFileCheck("backup", file, now, OPS_THRESHOLDS.backupWarnMs).status, "warn");
    const pulled = statusFileCheck("backup", file, now, OPS_THRESHOLDS.backupWarnMs, true);
    assert.equal(pulled.status, "ok");
    assert.match(pulled.message, /pulled by the backup computer/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
