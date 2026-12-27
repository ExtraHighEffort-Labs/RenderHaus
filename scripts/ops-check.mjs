import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REMINDER_MS = 6 * 60 * 60 * 1000;
// Alertmanager forgets an alert that is not re-sent before it ends; the timer runs every five
// minutes, so a failing check survives two missed runs before it counts as resolved.
const ALERT_TTL_MS = 15 * 60 * 1000;

/** Firing Alertmanager alerts for the checks that alert; an empty list lets them resolve. */
export function alertmanagerAlerts(checks, now, baseUrl = "") {
  const health = baseUrl ? `${baseUrl.replace(/\/$/, "")}/settings/health` : "";
  return checks.filter(check => check.alert).map(check => ({
    labels: {
      alertname: "StudioHealthFailed", project: "RenderHaus", environment: "production",
      severity: check.status === "fail" ? "critical" : "warning", name: check.id,
    },
    annotations: {
      summary: check.message,
      description: health ? `Open ${health} for every check.` : "See Settings → Health for every check.",
    },
    endsAt: new Date(now + ALERT_TTL_MS).toISOString(),
    ...(health ? { generatorURL: health } : {}),
  }));
}

async function postAlerts(url, alerts) {
  const response = await fetch(`${url.replace(/\/$/, "")}/api/v2/alerts`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(alerts),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Alertmanager answered HTTP ${response.status}`);
}

export function decideAlert(checks, previous, now, reminderMs = REMINDER_MS) {
  const failures = checks.filter(check => check.alert).map(check => check.id).sort();
  const old = Array.isArray(previous?.failures) ? previous.failures : [];
  const changed = JSON.stringify(failures) !== JSON.stringify(old);
  const alert = failures.length > 0 && (changed || !Number.isFinite(previous?.lastAlert) ||
    now < previous.lastAlert || now - previous.lastAlert >= reminderMs);
  return {
    alert,
    recovered: old.length > 0 && failures.length === 0,
    state: { failures, lastAlert: alert ? now : previous?.lastAlert ?? null },
  };
}

export async function main() {
  const port = Number(process.env.H3_STUDIO_PORT || 4310);
  const strict = process.argv.includes("--strict");
  const stateDir = process.env.H3_OPS_CHECK_STATE_DIR || process.env.STATE_DIRECTORY ||
    path.join(os.tmpdir(), "h3-studio-ops-check");
  const statePath = path.join(stateDir, "state.json");
  const summaryPath = path.join(stateDir, "summary.txt");
  let checks;
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid H3_STUDIO_PORT");
    const response = await fetch(`http://127.0.0.1:${port}/api/ops/health`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body.checks) || !body.checks.length || body.checks.some(check =>
      typeof check.id !== "string" || !["ok", "warn", "fail"].includes(check.status) || typeof check.message !== "string")) {
      throw new Error("Invalid health response");
    }
    checks = body.checks.map(check => ({ ...check, alert: check.status === "fail" || (strict && check.status === "warn") }));
  } catch (error) {
    checks = [{ id: "health-endpoint", status: "fail", message: `Health check failed: ${error.message}`, alert: true }];
  }
  const problems = checks.filter(check => check.status !== "ok");
  const summary = problems.length ? problems.map(check => `${check.status.toUpperCase()}: ${check.id}: ${check.message}`).join("\n") : "Studio health OK";
  console.log(summary);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch { /* first run or invalid state */ }
  const decision = decideAlert(checks, previous, Date.now());
  if (decision.recovered) console.log("Studio health recovered: failures cleared.");
  fs.writeFileSync(summaryPath, `${summary}\n`, { mode: 0o600 });
  const temp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(decision.state), { mode: 0o600 });
  fs.renameSync(temp, statePath);
  // With Alertmanager configured it owns notification: onset, daily reminders and recovery.
  // Exiting non-zero is then reserved for "could not tell Alertmanager"; the OnFailure fallback
  // (h3-studio-alert@) emails directly, de-duplicated like the plain alert path.
  const alertmanager = process.env.ALERTMANAGER_URL;
  if (alertmanager) {
    const alerts = alertmanagerAlerts(checks, Date.now(), process.env.RENDERHAUS_URL);
    if (alerts.length) {
      try {
        await postAlerts(alertmanager, alerts);
        console.log(`Reported ${alerts.length} failing check(s) to Alertmanager.`);
      } catch (error) {
        console.error(`Alertmanager unavailable: ${error.message}`);
        if (decision.alert) process.exitCode = 1;
      }
    }
  } else if (decision.alert) process.exitCode = 1;
}

// Run only when invoked directly. /opt/h3-studio is a symlink to the release, and Node gives
// import.meta.url the real path, so compare real paths.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
