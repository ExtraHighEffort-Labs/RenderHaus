import fs from "node:fs";
import { getWorkloadStats, workloadHealth } from "./workload.js";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getDb } from "./db.js";
import { getDataDir } from "./paths.js";
import { listUnresolvedSubmissions } from "./reconciliation.js";
import type { OpsCheck, OpsHealth } from "../shared/ops-contracts.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const OPS_THRESHOLDS = {
  diskWarn: 10, diskFail: 5, diskWarnBytes: 10 * 1_000_000_000, diskFailBytes: 2 * 1_000_000_000,
  heartbeatFailMs: 60_000, queueWarnMs: 30 * MINUTE, stuckMs: 60 * MINUTE,
  backupWarnMs: 2 * DAY, drillWarnMs: 14 * DAY, offsiteWarnMs: 2 * DAY, offsiteFailMs: 7 * DAY,
};

export function diskCheck(bytes: number, percent: number): OpsCheck {
  let status: OpsCheck["status"] = "ok";
  if (bytes < OPS_THRESHOLDS.diskFailBytes || percent < OPS_THRESHOLDS.diskFail) status = "fail";
  else if (bytes < OPS_THRESHOLDS.diskWarnBytes || percent < OPS_THRESHOLDS.diskWarn) status = "warn";
  return {
    id: "disk", status, value: { bytes, percent },
    threshold: { warnBelowBytes: OPS_THRESHOLDS.diskWarnBytes, failBelowBytes: OPS_THRESHOLDS.diskFailBytes,
      warnBelowPercent: OPS_THRESHOLDS.diskWarn, failBelowPercent: OPS_THRESHOLDS.diskFail },
    message: `${(bytes / 1_000_000_000).toFixed(1)} GB free (${percent.toFixed(1)}%).`,
  };
}

export function recordServerBoot(now = Date.now()): void {
  const db = getDb();
  db.prepare("INSERT INTO ops_boots(started_at) VALUES (?)").run(now);
  db.exec("DELETE FROM ops_boots WHERE id NOT IN (SELECT id FROM ops_boots ORDER BY id DESC LIMIT 200)");
}
const lastHeartbeat = new Map<string, number>();
let mediaTools: { at: number; checks: OpsCheck[] } | null = null;
export function recordWorkerHeartbeat(now = Date.now(), name = "worker:dashboard"): void {
  const hbKey = `${getDataDir()}:${name}`;
  const last = lastHeartbeat.get(hbKey);
  if (last !== undefined && now - last < 5000 && now >= last) return;
  getDb().prepare("INSERT INTO ops_heartbeat(name, at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at")
    .run(name, now);
  lastHeartbeat.set(hbKey, now);
}

// pulledOffsite: a backup computer pulls snapshots and reports in offsite.json (see
// scripts/backup-pull.mjs), so the server itself pushes nothing off-site.
export function statusFileCheck(id: "backup" | "drill", file: string, now: number, maxAge: number, pulledOffsite = false): OpsCheck {
  let value: { lastRun?: unknown; result?: unknown; offServer?: unknown };
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || typeof value.lastRun !== "string" ||
        !Number.isFinite(Date.parse(value.lastRun)) || !["ok", "fail"].includes(String(value.result))) {
      throw new Error("invalid status");
    }
  } catch {
    const label = id === "backup" ? "Backup" : "Restore drill";
    return { id, status: "warn", value: null, threshold: maxAge, message: `${label} status missing or invalid.` };
  }
  const age = now - Date.parse(value.lastRun as string);
  const badTime = age < 0;
  let status: OpsCheck["status"] = "ok";
  if (value.result === "fail" || (id === "backup" && value.offServer === "fail")) status = "fail";
  else if (badTime || age > maxAge || (id === "backup" && value.offServer !== "ok" && !pulledOffsite)) status = "warn";
  let offServer = "";
  if (id === "backup") {
    if (value.offServer === "ok") offServer = "Off-server copy succeeded.";
    else if (value.offServer === "fail") offServer = "Off-server copy failed.";
    else if (pulledOffsite) offServer = "Off-site copies are pulled by the backup computer.";
    else offServer = "Off-server copy not configured or status unknown.";
  }
  const label = id === "backup" ? "Backup" : "Restore drill";
  const time = badTime ? "timestamp is in the future." : `last run ${count(Math.floor(age / MINUTE), "minute")} ago.`;
  return { id, status, value, threshold: maxAge, message: `${label}: ${value.result}; ${time} ${offServer}`.trim() };

}

/** "1 minute", "2 minutes". */
function count(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function ago(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  return minutes < 120 ? `${count(minutes, "minute")} ago` : `${count(Math.floor(minutes / 60), "hour")} ago`;
}

export function offsiteCheck(file: string, now: number): OpsCheck {
  const threshold = { warnAfterMs: OPS_THRESHOLDS.offsiteWarnMs, failAfterMs: OPS_THRESHOLDS.offsiteFailMs };
  let value: { lastRun: string; result: string; snapshot?: unknown; location?: unknown; error?: unknown };
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value.lastRun !== "string" || !Number.isFinite(Date.parse(value.lastRun)) || !["ok", "fail"].includes(value.result)) {
      throw new Error("invalid status");
    }
  } catch {
    return { id: "offsite", status: "warn", value: null, threshold, message: "No off-site copy has reported yet." };
  }
  const age = now - Date.parse(value.lastRun);
  const where = typeof value.location === "string" ? value.location : "the backup computer";
  let status: OpsCheck["status"] = "ok";
  if (age > OPS_THRESHOLDS.offsiteFailMs) status = "fail";
  else if (age < 0 || age > OPS_THRESHOLDS.offsiteWarnMs || value.result === "fail") status = "warn";
  const when = age < 0 ? "with a timestamp in the future" : ago(age);
  const message = value.result === "ok"
    ? `Snapshot ${String(value.snapshot ?? "unknown")} copied to ${where} ${when}.`
    : `Last copy to ${where} failed ${when}: ${String(value.error ?? "unknown error")}`;
  return { id: "offsite", status, value, threshold, message };
}

export function getOpsHealth(now = Date.now()): OpsHealth {
  const db = getDb();
  const checks: OpsCheck[] = [];
  const curDataDir = getDataDir();
  try {
    const s = fs.statfsSync(curDataDir);
    const percent = s.blocks ? Number(s.bavail) / Number(s.blocks) * 100 : 0;
    checks.push(diskCheck(Number(s.bavail) * Number(s.bsize), percent));
  } catch {
    checks.push({ id: "disk", status: "warn", value: null, threshold: null, message: "Disk space could not be read." });
  }
  const boot = db.prepare("SELECT COUNT(*) count FROM ops_boots").get() as { count: number };
  const recent = db.prepare("SELECT started_at FROM ops_boots ORDER BY id DESC LIMIT 10")
    .all() as { started_at: number }[];
  const recentStarts = recent.filter(x => x.started_at <= now && x.started_at >= now - 10 * MINUTE).length;
  const uptime = process.uptime();
  checks.push({
    id: "process", status: recentStarts >= 3 ? "warn" : "ok",
    value: { uptimeSeconds: uptime, bootCount: boot.count, restartCount: Math.max(0, boot.count - 1),
      recentBoots: recent.map(x => x.started_at) },
    threshold: { startsInTenMinutes: 3 },
    message: `Process uptime ${count(Math.floor(uptime), "second")}; ${count(boot.count, "recorded dashboard start")} (${recentStarts} in ten minutes).`,
  });
  const heartbeat = db.prepare("SELECT at FROM ops_heartbeat WHERE name = 'worker:dashboard'")
    .get() as { at: number } | undefined;
  const age = heartbeat ? now - heartbeat.at : null;
  // MCP workers can help process jobs, but they cannot stand in for the dashboard worker.
  const mcpWorkers = db.prepare("SELECT name, at FROM ops_heartbeat WHERE name LIKE 'worker:mcp:%'")
    .all() as { name: string; at: number }[];
  checks.push({
    id: "worker", status: age === null || age < 0 || age > OPS_THRESHOLDS.heartbeatFailMs ? "fail" : "ok",
    value: { dashboardAgeMs: age, mcpWorkers }, threshold: OPS_THRESHOLDS.heartbeatFailMs,
    message: age === null ? "Worker heartbeat missing." : `Worker heartbeat ${count(Math.floor(age / 1000), "second")} ago.`,
  });
  const oldest = db.prepare("SELECT MIN(created_at) oldest FROM jobs WHERE status = 'queued'")
    .get() as { oldest: number | null };
  const queueAge = oldest.oldest === null ? 0 : Math.max(0, now - oldest.oldest);
  checks.push({
    id: "queue", status: queueAge > OPS_THRESHOLDS.queueWarnMs ? "warn" : "ok",
    value: queueAge, threshold: OPS_THRESHOLDS.queueWarnMs,
    message: oldest.oldest === null ? "No queued jobs." : `Oldest queued job is ${count(Math.floor(queueAge / MINUTE), "minute")} old.`,
  });
  const stuck = db.prepare(`SELECT COUNT(*) count FROM jobs
    WHERE status IN ('submitting', 'processing', 'downloading')
      AND (updated_at < ? OR (lease_owner IS NOT NULL AND lease_until IS NOT NULL AND lease_until < ?))`)
    .get(now - OPS_THRESHOLDS.stuckMs, now) as { count: number };
  checks.push({
    id: "stuck", status: stuck.count ? "warn" : "ok", value: stuck.count,
    threshold: OPS_THRESHOLDS.stuckMs, message: `${stuck.count} jobs have a stale update or expired lease.`,
  });
  const unresolved = listUnresolvedSubmissions(1000);
  const held = unresolved.reduce((sum, x) => sum + x.reservedUsd, 0);
  const characters = unresolved.reduce((sum, x) => sum + x.inputCharactersHeld, 0);
  const capped = unresolved.length === 1000;
  const money = held > 0 ? `$${held.toFixed(2)} in recorded reservations` :
    "no recorded monetary reservation; outcomes may still be unknown";
  checks.push({
    id: "unresolved", status: unresolved.length ? "warn" : "ok", threshold: 0,
    value: { count: unresolved.length, heldUsd: held, heldCharacters: characters, capped },
    message: `${capped ? "At least " : ""}${unresolved.length} unresolved submissions; ${money}; ` +
      `${characters} ElevenLabs characters held${capped ? " in the first 1,000" : ""}.`,
  });
  const statusDir = process.env.H3_STUDIO_OPS_STATUS_DIR || path.join(curDataDir, "ops-status");
  const offsiteFile = path.join(statusDir, "offsite.json");
  const pulledOffsite = fs.existsSync(offsiteFile);
  checks.push(statusFileCheck("backup", path.join(statusDir, "backup.json"), now, OPS_THRESHOLDS.backupWarnMs, pulledOffsite));
  if (pulledOffsite) checks.push(offsiteCheck(offsiteFile, now));
  checks.push(statusFileCheck("drill", path.join(statusDir, "drill.json"), now, OPS_THRESHOLDS.drillWarnMs));
  if (!mediaTools || now < mediaTools.at || now - mediaTools.at >= MINUTE) {
    mediaTools = { at: now, checks: ["ffmpeg", "ffprobe"].map(binary => {
      const result = spawnSync(binary, ["-version"], { timeout: 5000, windowsHide: true, stdio: "ignore" });
      const available = result.status === 0;
      return { id: binary, status: available ? "ok" : "fail", value: available, threshold: true,
        message: `${binary} ${available ? "available" : "unavailable"}.` };
    }) };
  }
  checks.push(...mediaTools.checks);
  checks.push(workloadHealth(getWorkloadStats(), now));
  return { checks };
}
