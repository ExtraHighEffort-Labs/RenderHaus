// ALERT_COMMAND for h3-studio-alert@<unit>.service: email the owner that a RenderHaus unit
// failed, through the server's alert relay (an Alertmanager-format webhook that sends mail).
// A failed unit is a one-off event, so this sends one "firing" notice and no resolution.
// `node alert-notify.mjs --test` sends a clearly labelled delivery test instead.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const ALERT_NAMES = {
  "h3-studio-backup.service": ["BackupUnitFailed", "The scheduled RenderHaus backup did not finish."],
  "h3-studio-restore-drill.service": ["RestoreDrillFailed", "The weekly RenderHaus restore drill did not pass."],
  "h3-studio-ops-check.service": ["StudioHealthFailed", "RenderHaus health checks are failing and Alertmanager could not be reached."],
};

export function unitFailurePayload({ unit, summary = "", now = new Date(), baseUrl = "", test = false }) {
  const [alertname, headline] = test ? ["AlertDeliveryTest", "Test: RenderHaus alerts reach this inbox."]
    : ALERT_NAMES[unit] ?? ["HostSystemdUnitFailed", `RenderHaus unit ${unit} failed.`];
  const health = baseUrl ? `${baseUrl.replace(/\/$/, "")}/settings/health` : "Settings → Health";
  const details = test ? "Sent by hand to confirm delivery; no action is needed."
    : summary.trim() && summary.trim() !== "Studio health OK" ? summary.trim() : `On the studio host run: journalctl -u ${unit} -n 100`;
  const labels = { alertname, project: "RenderHaus", environment: "production", severity: test ? "info" : "critical", unit };
  const alert = {
    status: "firing", labels,
    annotations: { summary: headline, description: `${details} · Studio health: ${health}` },
    startsAt: now.toISOString(), endsAt: "0001-01-01T00:00:00Z", generatorURL: "", fingerprint: "",
  };
  return {
    version: "4", status: "firing", receiver: "renderhaus", groupKey: `renderhaus:${unit}`,
    groupLabels: { alertname }, commonLabels: labels, commonAnnotations: alert.annotations,
    externalURL: "", truncatedAlerts: 0, alerts: [alert],
  };
}

export async function main() {
  const url = process.env.ALERT_WEBHOOK_URL;
  const test = process.argv.includes("--test");
  const unit = test ? "alert-notify --test" : process.env.H3_ALERT_UNIT || "unknown unit";
  if (!url) throw new Error("ALERT_WEBHOOK_URL is not set");
  let summary = "";
  try { summary = fs.readFileSync(process.env.H3_ALERT_SUMMARY_FILE || "", "utf8"); } catch { /* no recent health summary */ }
  // Health summaries describe ops-check runs; other units get the journal hint instead.
  if (unit !== "h3-studio-ops-check.service") summary = "";
  const payload = unitFailurePayload({ unit, summary, baseUrl: process.env.RENDERHAUS_URL, test });
  const response = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Alert relay answered HTTP ${response.status}`);
  console.log(`Emailed alert for ${unit}.`);
}

// Run only when invoked directly. /opt/h3-studio is a symlink to the release, and Node gives
// import.meta.url the real path, so compare real paths.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
