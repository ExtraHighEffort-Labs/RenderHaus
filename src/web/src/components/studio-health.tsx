import { CircleAlert } from "lucide-react";
import type { OpsCheck, OpsHealth } from "../../../shared/ops-contracts";
import { api, usePoll } from "../lib/api";
import { navigate } from "../lib/router";
import { Button, useStudio } from "./ui";
import { isCloudStatus } from "../lib/api";

const labels: Record<string, string> = {
  workload: "Workload", disk: "Disk space", process: "Process restarts", worker: "Worker", queue: "Queue",
  stuck: "Stuck jobs", unresolved: "Unresolved submissions", backup: "Backups", offsite: "Off-site copy",
  drill: "Restore drill", ffmpeg: "ffmpeg", ffprobe: "ffprobe",
};
const severity: Record<OpsCheck["status"], number> = { fail: 0, warn: 1, ok: 2 };
const tone: Record<OpsCheck["status"], string> = { ok: "success", warn: "warning", fail: "danger" };

async function loadHealth(): Promise<OpsHealth & { checkedAt: number }> {
  const health = await api<OpsHealth>("/api/ops/health");
  if (!health || !Array.isArray(health.checks)) throw new Error("Invalid health response");
  return { ...health, checkedAt: Date.now() };
}

type Release = { version?: string; revision?: string | null };

export function StudioHealth() {
  const { data, error } = usePoll(loadHealth, 15000);
  const release = usePoll(() => api<Release>("/api/health"), 60000).data;
  const cloud = isCloudStatus(useStudio().status);
  const checks = [...(data?.checks ?? [])].sort((a, b) => severity[a.status] - severity[b.status]);
  return (
    <section className="card">
      <div className="card-head">
        <div><h3 className="card-title">Studio health</h3><p className="card-desc">{cloud ? "Health of your RenderHaus Cloud workspace." : "Operational checks for this studio."}{release?.version && <> Running {release.version}{release.revision && !cloud ? ` (revision ${release.revision})` : ""}.</>}</p></div>
      </div>
      <div className="card-body stack">
        {error && <p className="small">Health checks unavailable: {error}</p>}
        {!data && !error && <p className="small">Loading health checks…</p>}
        {checks.map(check => (
          <div className="stack sm" key={check.id}>
            <div className="row between">
              <strong className="small">{labels[check.id] ?? check.id}</strong>
              <span className={`badge ${tone[check.status]}`}>{check.status}</span>
            </div>
            <span className="small">{check.message}</span>
            <span className="xs faint">Checked {new Date(data!.checkedAt).toLocaleTimeString()}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function HealthIndicator() {
  const { data, error } = usePoll(loadHealth, 60000);
  const status = error ? "fail" : data?.checks.reduce<OpsCheck["status"]>(
    (worst, check) => severity[check.status] < severity[worst] ? check.status : worst, "ok",
  );
  return (
    <Button variant="ghost" size="sm" icon={<CircleAlert />} className={status ? `badge ${tone[status]} health-pill` : "health-pill"}
      aria-label={`Studio health: ${status ?? "loading"}`} onClick={() => navigate("/settings/health")}>
      <span className="health-lbl">Health</span>
    </Button>
  );
}
