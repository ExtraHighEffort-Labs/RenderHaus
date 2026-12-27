import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-ops-test-"));
process.env.H3_STUDIO_DATA_DIR = dir;
const { getDb } = await import("../src/core/db.js");
const { getOpsHealth, recordServerBoot, recordWorkerHeartbeat, statusFileCheck, diskCheck, OPS_THRESHOLDS } = await import("../src/core/ops-health.js");
const { app } = await import("../src/server/app.js");
const db = getDb();
test.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test("boots are persistent and worker heartbeat fails when stale", () => {
  const now = Date.now();
  recordServerBoot(now - 100); recordServerBoot(now);
  recordWorkerHeartbeat(now);
  const check = (id: string, at: number) => getOpsHealth(at).checks.find(c => c.id === id)!;
  assert.equal((check("process", now).value as { bootCount: number }).bootCount, 2);
  assert.equal(check("worker", now).status, "ok");
  assert.equal(check("worker", now + OPS_THRESHOLDS.heartbeatFailMs + 1).status, "fail");
});

test("old queue and stale or expired leases are visible", () => {
  const now = Date.now();
  const insert = db.prepare(`INSERT INTO jobs(id, provider, kind, lane, status, params, estimate, estimate_usd, source, created_at, updated_at, lease_owner, lease_until) VALUES (?, 'minimax', 'test', 'generate', ?, '{}', '{}', 1, 'dashboard', ?, ?, ?, ?)`);
  insert.run("queue", "queued", now - OPS_THRESHOLDS.queueWarnMs - 1, now, null, null);
  insert.run("stuck", "processing", now, now, "worker", now - 1);
  const checks = getOpsHealth(now).checks;
  assert.equal(checks.find(c => c.id === "queue")?.status, "warn");
  assert.equal(checks.find(c => c.id === "stuck")?.value, 1);
  db.exec("DELETE FROM jobs WHERE id IN ('queue', 'stuck')");
});

test("status file missing, corrupt, stale, failed and off-server states", () => {
  const file = path.join(dir, "status.json"); const now = Date.now();
  const check = () => statusFileCheck("backup", file, now, 1000);
  assert.equal(check().status, "warn");
  fs.writeFileSync(file, "{"); assert.equal(check().status, "warn");
  fs.writeFileSync(file, JSON.stringify({ lastRun: new Date(now).toISOString(), result: "ok" }));
  assert.equal(check().status, "warn"); assert.match(check().message, /not configured/);
  fs.writeFileSync(file, JSON.stringify({ lastRun: new Date(now).toISOString(), result: "ok", offServer: "ok" })); assert.equal(check().status, "ok");
  fs.writeFileSync(file, JSON.stringify({ lastRun: new Date(now - 2000).toISOString(), result: "ok", offServer: "ok" })); assert.equal(check().status, "warn");
  fs.writeFileSync(file, JSON.stringify({ lastRun: new Date(now).toISOString(), result: "fail", offServer: "ok" })); assert.equal(check().status, "fail");
});

test("health endpoint retains its shape and detailed endpoint uses host guard", async () => {
  const response = await app.request("http://localhost/api/health", { headers: { host: "localhost" } });
  assert.deepEqual(Object.keys(await response.json()).sort(), ["displayName", "name", "ok", "publicUrl", "revision", "version"]);
  assert.equal((await app.request("http://evil.example/api/ops/health", { headers: { host: "evil.example" } })).status, 403);
  const detail = await app.request("http://localhost/api/ops/health", { headers: { host: "localhost" } });
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray((await detail.json() as { checks: unknown[] }).checks));
});


test("disk thresholds include both bytes and percentage", () => {
  const gb = 1_000_000_000;
  assert.equal(diskCheck(10 * gb, 10).status, "ok");
  assert.equal(diskCheck(10 * gb - 1, 10).status, "warn");
  assert.equal(diskCheck(10 * gb, 9.9).status, "warn");
  assert.equal(diskCheck(2 * gb, 5).status, "warn");
  assert.equal(diskCheck(2 * gb - 1, 20).status, "fail");
  assert.equal(diskCheck(20 * gb, 4.9).status, "fail");
});

test("dashboard heartbeat cannot be masked by MCP and boots are bounded", () => {
  const now = Date.now() + 500_000;
  for (let i = 0; i < 205; i++) recordServerBoot(now - i);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM ops_boots").get() as { count: number }).count, 200);
  recordWorkerHeartbeat(now - OPS_THRESHOLDS.heartbeatFailMs - 1, "worker:dashboard");
  recordWorkerHeartbeat(now, "worker:mcp:123");
  assert.equal(getOpsHealth(now).checks.find(c => c.id === "worker")?.status, "fail");
  recordWorkerHeartbeat(now, "worker:dashboard");
  recordWorkerHeartbeat(now + 1000, "worker:dashboard");
  assert.equal(getOpsHealth(now).checks.find(c => c.id === "worker")?.status, "ok");
  assert.equal((db.prepare("SELECT at FROM ops_heartbeat WHERE name = 'worker:dashboard'").get() as { at: number }).at, now);
});

test("status timestamps and off-server failures have distinct outcomes", () => {
  const file = path.join(dir, "status-extra.json");
  const now = Date.now();
  const put = (lastRun: number, offServer: unknown) => fs.writeFileSync(file, JSON.stringify({ lastRun: new Date(lastRun).toISOString(), result: "ok", offServer }));
  put(now + 1, "ok"); assert.equal(statusFileCheck("backup", file, now, 1000).status, "warn");
  put(now, "fail"); assert.equal(statusFileCheck("backup", file, now, 1000).status, "fail");
  put(now, "unknown"); assert.equal(statusFileCheck("backup", file, now, 1000).status, "warn");
  put(now - 1000, "ok"); assert.equal(statusFileCheck("backup", file, now, 1000).status, "ok");
});


test("unresolved health uses real recorded dollar and character reservations", () => {
  const now = Date.now();
  const insert = db.prepare(`INSERT INTO jobs(id, provider, kind, lane, status, params, estimate, estimate_usd, source, created_at, updated_at)
    VALUES (?, ?, 'test', 'generate', 'failed', '{}', '{}', 0, 'dashboard', ?, ?)`);
  insert.run("held-video", "minimax", now, now);
  insert.run("held-voice", "elevenlabs", now, now);
  const reservation = db.prepare(`INSERT INTO budget_reservations(job_id, original_quote_microusd, remaining_microusd, input_characters, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  reservation.run("held-video", 2500000, 2500000, 0, now, now);
  reservation.run("held-voice", 0, 0, 1234, now, now);
  try {
    const check = getOpsHealth(now).checks.find(c => c.id === "unresolved")!;
    assert.equal(check.status, "warn");
    assert.deepEqual(check.value, { count: 2, heldUsd: 2.5, heldCharacters: 1234, capped: false });
    assert.match(check.message, /1234 ElevenLabs characters held/);
  } finally {
    db.exec("DELETE FROM budget_reservations WHERE job_id IN ('held-video', 'held-voice')");
    db.exec("DELETE FROM jobs WHERE id IN ('held-video', 'held-voice')");
  }
});

test("queue and stale update boundaries", () => {
  const now = Date.now();
  db.prepare(`INSERT INTO jobs(id, provider, kind, lane, status, params, estimate, estimate_usd, source, created_at, updated_at)
    VALUES ('boundary', 'minimax', 'test', 'generate', 'queued', '{}', '{}', 0, 'dashboard', ?, ?)`)
    .run(now - OPS_THRESHOLDS.queueWarnMs, now);
  const check = (id: string) => getOpsHealth(now).checks.find(c => c.id === id)!;
  try {
    assert.equal(check("queue").status, "ok");
    db.prepare("UPDATE jobs SET created_at = ? WHERE id = 'boundary'").run(now - OPS_THRESHOLDS.queueWarnMs - 1);
    assert.equal(check("queue").status, "warn");
    db.prepare("UPDATE jobs SET status = 'processing', updated_at = ? WHERE id = 'boundary'").run(now - OPS_THRESHOLDS.stuckMs);
    assert.equal(check("stuck").status, "ok");
    db.prepare("UPDATE jobs SET updated_at = ? WHERE id = 'boundary'").run(now - OPS_THRESHOLDS.stuckMs - 1);
    assert.equal(check("stuck").status, "warn");
  } finally { db.exec("DELETE FROM jobs WHERE id = 'boundary'"); }
});

test("studio health includes the current workload check", async () => {
  const { dashboardUploadLimiter } = await import("../src/core/workload.js");
  const releases = await Promise.all(Array.from({ length: 3 }, () => dashboardUploadLimiter.acquire()));
  try {
    await assert.rejects(dashboardUploadLimiter.acquire(), /queue is full/);
    const check = getOpsHealth().checks.find(c => c.id === "workload")!;
    assert.equal(check.status, "warn");
    assert.match(check.message, /dashboard upload recently rejected/);
  } finally { releases.forEach(release => release()); }
});
