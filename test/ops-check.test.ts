import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

const { decideAlert } = await import("../scripts/ops-check.mjs");
test("alert state changes, reminders, and recovery", () => {
  const check = (id: string) => [{ id, alert: true }];
  const first = decideAlert(check("disk"), null, 100);
  assert.equal(first.alert, true);
  assert.equal(decideAlert(check("disk"), first.state, 101).alert, false);
  assert.equal(decideAlert(check("disk"), first.state, 100 + 6 * 3600_000).alert, true);
  assert.equal(decideAlert(check("worker"), first.state, 101).alert, true);
  const recovery = decideAlert([], first.state, 102);
  assert.equal(recovery.recovered, true);
  assert.equal(recovery.alert, false);
});

test("CLI warns without alert, strict mode alerts once, and prints recovery", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-cli-"));
  let status = "warn";
  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ checks: [{ id: "disk", status, message: "Disk" }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const run = (...args: string[]) => new Promise<{ code: number | null; output: string }>(resolve => {
    const child = spawn(process.execPath, ["scripts/ops-check.mjs", ...args], {
      env: { ...process.env, H3_STUDIO_PORT: String(port), H3_OPS_CHECK_STATE_DIR: dir },
    });
    let output = ""; child.stdout.on("data", data => output += data); child.stderr.on("data", data => output += data);
    child.on("close", code => resolve({ code, output }));
  });
  try {
    assert.equal((await run()).code, 0);
    assert.equal((await run("--strict")).code, 1);
    assert.equal((await run("--strict")).code, 0);
    status = "ok";
    assert.match((await run()).output, /recovered/);
    status = "fail";
    assert.equal((await run()).code, 1);
    assert.equal((await run()).code, 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(dir, { recursive: true, force: true }); }
});

const { alertmanagerAlerts } = await import("../scripts/ops-check.mjs");
const { unitFailurePayload } = await import("../scripts/alert-notify.mjs");

test("only alerting checks become Alertmanager alerts that expire unless re-sent", () => {
  const alerts = alertmanagerAlerts([
    { id: "disk", status: "fail", message: "1.0 GB free", alert: true },
    { id: "queue", status: "warn", message: "Old job", alert: false },
  ], Date.parse("2026-10-28T00:00:00Z"), "https://renderhaus.example/");
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0].labels, { alertname: "StudioHealthFailed", project: "RenderHaus", environment: "production", severity: "critical", name: "disk" });
  assert.equal(alerts[0].annotations.summary, "1.0 GB free");
  assert.equal(alerts[0].endsAt, "2026-10-28T00:15:00.000Z");
  assert.equal(alerts[0].generatorURL, "https://renderhaus.example/settings/health");
  assert.deepEqual(alertmanagerAlerts([{ id: "disk", status: "ok", message: "fine", alert: false }], 0), []);
});

test("with Alertmanager configured, failures are reported there and exit cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-am-"));
  const posts: unknown[] = [];
  let amStatus = 200;
  const server = http.createServer((req, res) => {
    if (req.url === "/api/ops/health") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ checks: [{ id: "worker", status: "fail", message: "Worker heartbeat missing." }] }));
      return;
    }
    let body = ""; req.on("data", chunk => body += chunk);
    req.on("end", () => { posts.push({ url: req.url, body: JSON.parse(body) }); res.statusCode = amStatus; res.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const run = () => new Promise<number | null>(resolve => {
    const env: NodeJS.ProcessEnv = { ...process.env, H3_STUDIO_PORT: String(port), H3_OPS_CHECK_STATE_DIR: dir, ALERTMANAGER_URL: `http://127.0.0.1:${port}`, RENDERHAUS_URL: "https://renderhaus.example" };
    spawn(process.execPath, ["scripts/ops-check.mjs"], { env, stdio: "ignore" }).on("close", resolve);
  });
  try {
    assert.equal(await run(), 0);
    assert.equal(await run(), 0);
    assert.equal(posts.length, 2, "every run re-asserts the failing check");
    const first = posts[0] as { url: string; body: { labels: { name: string } }[] };
    assert.equal(first.url, "/api/v2/alerts");
    assert.equal(first.body[0].labels.name, "worker");
    // Alertmanager down: fall back to the OnFailure email path, still de-duplicated.
    amStatus = 500;
    fs.rmSync(path.join(dir, "state.json"));
    assert.equal(await run(), 1);
    assert.equal(await run(), 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a failed unit becomes one firing notice for the email relay", () => {
  const payload = unitFailurePayload({ unit: "h3-studio-backup.service", now: new Date("2026-10-28T06:30:00Z"), baseUrl: "https://renderhaus.example" });
  assert.equal(payload.status, "firing");
  assert.equal(payload.alerts.length, 1);
  assert.equal(payload.commonLabels.alertname, "BackupUnitFailed");
  assert.equal(payload.alerts[0].labels.project, "RenderHaus");
  assert.match(payload.alerts[0].annotations.description, /journalctl -u h3-studio-backup\.service/);
  assert.match(payload.alerts[0].annotations.description, /renderhaus\.example\/settings\/health/);
  const health = unitFailurePayload({ unit: "h3-studio-ops-check.service", summary: "FAIL: disk: 1.0 GB free\n" });
  assert.equal(health.commonLabels.alertname, "StudioHealthFailed");
  assert.match(health.alerts[0].annotations.description, /FAIL: disk: 1\.0 GB free/);
  assert.equal(unitFailurePayload({ unit: "other.service" }).commonLabels.alertname, "HostSystemdUnitFailed");
  const delivery = unitFailurePayload({ unit: "alert-notify --test", test: true });
  assert.equal(delivery.commonLabels.alertname, "AlertDeliveryTest");
  assert.equal(delivery.commonLabels.severity, "info");
  assert.match(delivery.alerts[0].annotations.summary, /^Test:/);
});
