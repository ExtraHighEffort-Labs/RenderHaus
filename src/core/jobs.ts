import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { getDb, json, tx } from "./db.js";
import { newId } from "./ids.js";
import { redact } from "./log.js";
import { dataRelativePath, getDataDir } from "./paths.js";
import type { CostEstimate } from "./cost.js";
import type { ProviderId } from "./secrets.js";
import { publicJobDelivery } from "./delivery-availability.js";
import { resolveFrozenSlotValues } from "./frozen-slot.js";
import type { DeliverySoundtrackDto } from "../shared/delivery-contracts.js";

export type JobStatus =
  | "waiting" // blocked on depends_on (e.g. video waiting for its voice track)
  | "queued"
  | "submitting"
  | "submitted"
  | "processing"
  | "downloading"
  | "succeeded"
  | "failed"
  | "canceled";

export const ACTIVE_STATUSES: JobStatus[] = ["waiting", "queued", "submitting", "submitted", "processing", "downloading"];
export const RUNNABLE_STATUSES: JobStatus[] = ["waiting", "queued", "submitted", "processing", "downloading"];

export type JobKind = "h3_generate" | "h3_recast" | "h3_upscale" | "el_tts" | "el_sfx" | "img_generate" | "mp_video" | "mp_lipsync";
export type Lane = "recast" | "generate" | "voice" | "desk" | "image" | "lipsync";
export type Verdict = "kept" | "killed" | "superseded" | null;

export type JobOutput = {
  path: string; // absolute local path inside data/jobs/<id>/
  name: string;
  kind: "video" | "audio" | "image";
  mime: string;
  bytes: number;
  durationS: number | null;
  role?: "main" | "poster" | "segment" | "delivery";
  /** I11 local delivery variant identity (additive; absent on historical outputs). */
  variantId?: string;
  sha256?: string;
  soundtrack?: DeliverySoundtrackDto;
};

export type Job = {
  id: string;
  provider: ProviderId;
  kind: JobKind;
  lane: Lane;
  label: string | null;
  status: JobStatus;
  params: Record<string, any>;
  estimate: CostEstimate;
  estimateUsd: number;
  actual: (CostEstimate & { basis: string }) | null;
  actualUsd: number | null;
  providerTaskId: string | null;
  providerMeta: Record<string, unknown> | null;
  outputs: JobOutput[];
  dependsOn: string | null;
  parentId: string | null;
  verdict: Verdict;
  episodeId: string | null;
  slotId: string | null;
  source: "dashboard" | "mcp";
  error: string | null;
  attempts: number;
  nextRunAt: number;
  createdAt: number;
  submittedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
};

type Row = Record<string, any>;

export function jobFromRow(r: Row): Job { return fromRow(r); }

function fromRow(r: Row): Job {
  return {
    id: r.id,
    provider: r.provider,
    kind: r.kind,
    lane: r.lane,
    label: r.label,
    status: r.status,
    params: json(r.params, {}),
    estimate: json(r.estimate, {} as CostEstimate),
    estimateUsd: r.estimate_usd,
    actual: json(r.actual, null),
    actualUsd: r.actual_usd,
    providerTaskId: r.provider_task_id,
    providerMeta: json(r.provider_meta, null),
    outputs: json(r.outputs, []),
    dependsOn: r.depends_on,
    parentId: r.parent_id,
    verdict: r.verdict,
    episodeId: r.episode_id,
    slotId: r.slot_id,
    source: r.source,
    error: r.error,
    attempts: r.attempts,
    nextRunAt: r.next_run_at,
    createdAt: r.created_at,
    submittedAt: r.submitted_at,
    completedAt: r.completed_at,
    updatedAt: r.updated_at,
  };
}

export type NewJob = {
  provider: ProviderId;
  kind: JobKind;
  lane: Lane;
  label?: string;
  params: Record<string, unknown>;
  estimate: CostEstimate;
  dependsOn?: string | null;
  parentId?: string | null;
  episodeId?: string | null;
  slotId?: string | null;
  source: "dashboard" | "mcp";
};

export function createJob(n: NewJob): Job {
  const id = newId(n.provider === "minimax" ? "h3" : "el");
  const now = Date.now();
  const status: JobStatus = n.dependsOn ? "waiting" : "queued";
  getDb()
    .prepare(
      `INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, depends_on, parent_id,
        episode_id, slot_id, source, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, n.provider, n.kind, n.lane, n.label ?? null, status, JSON.stringify(n.params), JSON.stringify(n.estimate),
      n.estimate.totalUsd, n.dependsOn ?? null, n.parentId ?? null, n.episodeId ?? null, n.slotId ?? null, n.source, 0, now, now,
    );
  addEvent(id, status, n.dependsOn ? `Created; waiting on ${n.dependsOn}` : "Created and queued");
  return getJob(id)!;
}

export function getJob(id: string): Job | null {
  const r = getDb().prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Row | undefined;
  return r ? fromRow(r) : null;
}

export type JobFilter = {
  lane?: Lane;
  provider?: ProviderId;
  status?: JobStatus | "active";
  slotId?: string;
  episodeId?: string;
  kind?: JobKind;
  limit?: number;
};

export function listJobs(f: JobFilter = {}): Job[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.lane) (where.push("lane = ?"), args.push(f.lane));
  if (f.provider) (where.push("provider = ?"), args.push(f.provider));
  if (f.kind) (where.push("kind = ?"), args.push(f.kind));
  if (f.slotId) (where.push("slot_id = ?"), args.push(f.slotId));
  if (f.episodeId) (where.push("episode_id = ?"), args.push(f.episodeId));
  if (f.status === "active") where.push(`status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})`), args.push(...ACTIVE_STATUSES);
  else if (f.status) (where.push("status = ?"), args.push(f.status));
  const sql = `SELECT * FROM jobs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`;
  args.push(Math.min(f.limit ?? 200, 1000));
  return (getDb().prepare(sql).all(...args) as Row[]).map(fromRow);
}

const COLS: Record<string, string> = {
  status: "status", label: "label", params: "params", actual: "actual", actualUsd: "actual_usd", providerTaskId: "provider_task_id",
  providerMeta: "provider_meta", outputs: "outputs", verdict: "verdict", error: "error", attempts: "attempts",
  nextRunAt: "next_run_at", submittedAt: "submitted_at", completedAt: "completed_at", slotId: "slot_id", episodeId: "episode_id",
};
const JSON_COLS = new Set(["params", "actual", "providerMeta", "outputs"]);

export type JobPatch = Partial<Pick<Job, "status" | "label" | "params" | "actual" | "actualUsd" | "providerTaskId" | "providerMeta" |
  "outputs" | "verdict" | "error" | "attempts" | "nextRunAt" | "submittedAt" | "completedAt" | "slotId" | "episodeId">>;

/** A stale worker lost a status transition to cancellation or another worker. */
export class JobStateConflictError extends Error {
  constructor(id: string) {
    super(`Job ${id} changed state before the worker could advance it.`);
    this.name = "JobStateConflictError";
  }
}

/** A worker no longer owns a live lease and must stop before further side effects. */
export class LeaseLostError extends Error {
  constructor(id: string) {
    super(`Lease for job ${id} was lost.`);
    this.name = "LeaseLostError";
  }
}

const activeJobLease = new AsyncLocalStorage<{ jobId: string; owner: string }>();

/** Scope worker mutations to the lease claimed for this particular job and execution. */
export function runWithJobLease<T>(jobId: string, owner: string, fn: () => T): T {
  return activeJobLease.run({ jobId, owner }, fn);
}

function leaseFor(id: string): { jobId: string; owner: string } | undefined {
  const lease = activeJobLease.getStore();
  return lease?.jobId === id ? lease : undefined;
}

function leaseIsCurrent(id: string, owner: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM jobs WHERE id = ? AND lease_owner = ? AND lease_until >= ? AND status != 'canceled'")
    .get(id, owner, Date.now());
}

export function patchJob(id: string, patch: JobPatch, event?: string): Job {
  const before = patch.status && !event ? (getDb().prepare("SELECT status FROM jobs WHERE id = ?").get(id) as { status: string } | undefined)?.status : undefined;
  const sets: string[] = ["updated_at = ?"];
  const args: (string | number | null)[] = [Date.now()];
  for (const [k, v] of Object.entries(patch)) {
    const col = COLS[k];
    if (!col) continue;
    sets.push(`${col} = ?`);
    let val: any = JSON_COLS.has(k) ? (v == null ? null : JSON.stringify(v)) : (v ?? null);
    if (k === "error" && typeof val === "string") val = redact(val).slice(0, 2000);
    if (k === "providerMeta" && typeof val === "string") val = redact(val);
    args.push(val);
  }
  args.push(id);
  // The queued -> submitting transition is the dispatch boundary. A concurrent cancellation
  // can win only before this update; a stale worker must never send a paid request afterward.
  // Similarly, a stale waiting worker must not revive a job that was canceled while it ran.
  const guard = patch.status === "submitting" ? " AND status = 'queued'" : patch.status && patch.status !== "canceled" ? " AND status != 'canceled'" : "";
  const lease = leaseFor(id);
  const leaseGuard = lease ? " AND lease_owner = ? AND lease_until >= ? AND status != 'canceled'" : "";
  if (lease) args.push(lease.owner, Date.now());
  const result = getDb().prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?${guard}${leaseGuard}`).run(...args);
  if (Number(result.changes) !== 1 && lease && !leaseIsCurrent(id, lease.owner)) throw new LeaseLostError(id);
  if ((guard || lease) && Number(result.changes) !== 1) throw new JobStateConflictError(id);
  // Log explicit events and real status transitions only (polls re-assert the same status).
  if (event || (patch.status && patch.status !== before)) addEvent(id, patch.status ?? getJob(id)!.status, event ?? null);
  return getJob(id)!;
}

/** Compare-and-set cancellation; caller must release the reservation in the same transaction. */
export function cancelBeforeSubmission(id: string): Job | null {
  const now = Date.now();
  const result = getDb().prepare(`UPDATE jobs SET status = 'canceled', completed_at = ?, actual_usd = 0,
    error = NULL, updated_at = ? WHERE id = ? AND status IN ('waiting', 'queued')`).run(now, now, id);
  if (Number(result.changes) !== 1) return null;
  addEvent(id, "canceled", "Canceled before submission");
  return getJob(id)!;
}

/** Re-price a job before submit (e.g. duration bound to a voice take that just landed). */
export function setEstimate(id: string, est: CostEstimate): void {
  const lease = leaseFor(id);
  const args: (string | number)[] = [JSON.stringify(est), est.totalUsd, Date.now(), id];
  if (lease) args.push(lease.owner, Date.now());
  const result = getDb().prepare(`UPDATE jobs SET estimate = ?, estimate_usd = ?, updated_at = ? WHERE id = ?${lease ? " AND lease_owner = ? AND lease_until >= ? AND status != 'canceled'" : ""}`).run(...args);
  if (lease && Number(result.changes) !== 1) throw new LeaseLostError(id);
}

export function addEvent(jobId: string, status: string, message: string | null): void {
  getDb()
    .prepare("INSERT INTO job_events (job_id, at, status, message) VALUES (?, ?, ?, ?)")
    .run(jobId, Date.now(), status, message ? redact(message).slice(0, 2000) : null);
}

export function jobEvents(jobId: string): { at: number; status: string; message: string | null }[] {
  return getDb().prepare("SELECT at, status, message FROM job_events WHERE job_id = ? ORDER BY id").all(jobId) as any[];
}

export function setVerdict(id: string, verdict: Verdict): Job {
  const j = getJob(id);
  if (!j) throw new Error(`No job ${id}`);
  if (verdict && j.status !== "succeeded") throw new Error("Only finished takes can be kept or killed.");
  return patchJob(id, { verdict }, verdict ? `Marked ${verdict}` : "Verdict cleared");
}

// ---- leasing: lets the dashboard server and the MCP server both advance jobs safely ----

export function claimRunnable(owner: string, leaseMs: number, max: number): Job[] {
  const now = Date.now();
  const d = getDb();
  // A job stuck in "submitting" with an expired lease means a process died mid-submit. The
  // provider may or may not have accepted (and billed) it, so never resubmit automatically.
  const orphans = d
    .prepare("SELECT id FROM jobs WHERE status = 'submitting' AND lease_until IS NOT NULL AND lease_until < ?")
    .all(now) as { id: string }[];
  for (const o of orphans) {
    tx(() => {
      const error = "Submission was interrupted (process exited mid-request) — outcome unknown. Not resubmitted automatically to avoid double billing; the budget reservation stays held until reconciled. Check the provider console, then reroll deliberately if needed.";
      const updated = d.prepare(`UPDATE jobs SET status = 'failed', completed_at = ?, error = ?, updated_at = ?,
        lease_owner = NULL, lease_until = NULL WHERE id = ? AND status = 'submitting' AND lease_until IS NOT NULL AND lease_until < ?`)
        .run(now, error, now, o.id, now);
      if (Number(updated.changes) !== 1) return;
      addEvent(o.id, "failed", null);
      // A crash mid-submit has an unknown outcome; its reservation remains held.
      d.prepare("UPDATE provider_task_costs SET state = 'unknown', updated_at = ? WHERE job_id = ? AND state = 'submitting'").run(now, o.id);
    });
  }
  const candidates = d
    .prepare(
      `SELECT id FROM jobs WHERE status IN (${RUNNABLE_STATUSES.map(() => "?").join(",")})
       AND next_run_at <= ? AND (lease_until IS NULL OR lease_until < ?) ORDER BY created_at LIMIT ?`,
    )
    .all(...RUNNABLE_STATUSES, now, now, max * 2) as { id: string }[];
  const claimed: Job[] = [];
  for (const c of candidates) {
    if (claimed.length >= max) break;
    const res = tx(() =>
      d
        .prepare(`UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ? AND status IN (${RUNNABLE_STATUSES.map(() => "?").join(",")})
          AND next_run_at <= ? AND (lease_until IS NULL OR lease_until < ?)`)
        .run(owner, now + leaseMs, c.id, ...RUNNABLE_STATUSES, now, now),
    );
    if (Number(res.changes) === 1) claimed.push(getJob(c.id)!);
  }
  return claimed;
}

export function releaseLease(id: string, owner: string): void {
  // A failed worker may still be at the paid dispatch boundary. Keep its expiring lease
  // so the orphan sweep can fail it closed instead of leaving it invisible forever.
  getDb().prepare("UPDATE jobs SET lease_owner = NULL, lease_until = NULL WHERE id = ? AND lease_owner = ? AND status != 'submitting'").run(id, owner);
}

export function extendLease(id: string, owner: string, leaseMs: number): boolean {
  const now = Date.now();
  const result = getDb().prepare("UPDATE jobs SET lease_until = ? WHERE id = ? AND lease_owner = ? AND lease_until >= ? AND status != 'canceled'")
    .run(now + leaseMs, id, owner, now);
  return Number(result.changes) === 1;
}

// ---- public shape (dashboard + MCP). Paths become /files URLs; nothing secret is in a job. ----

export function fileUrl(abs: string): string {
  return "/files/" + dataRelativePath(abs).split(path.sep).map(encodeURIComponent).join("/");
}

export function publicJob(j: Job) {
  return {
    id: j.id,
    provider: j.provider,
    kind: j.kind,
    lane: j.lane,
    label: j.label,
    status: j.status,
    verdict: j.verdict,
    params: j.params,
    // Authoritative frozen script/citation for this take (read-only provenance resolution);
    // the Assembly table consumes this instead of guessing from the slot's current voice job.
    frozen_slot:
      j.provider === "minimax" && (j.kind === "h3_generate" || j.kind === "h3_recast" || j.kind === "h3_upscale")
        ? resolveFrozenSlotValues(j)
        : null,
    estimate_usd: j.estimateUsd,
    estimate: j.estimate,
    actual_usd: j.actualUsd,
    actual: j.actual,
    provider_task_id: j.providerTaskId,
    outputs: j.outputs.map((o) => ({ ...o, url: fileUrl(o.path), variant_id: o.variantId, soundtrack: o.soundtrack })),
    delivery: publicJobDelivery(j, fileUrl),
    depends_on: j.dependsOn,
    parent_id: j.parentId,
    episode_id: j.episodeId,
    slot_id: j.slotId,
    source: j.source,
    error: j.error,
    created_at: j.createdAt,
    submitted_at: j.submittedAt,
    completed_at: j.completedAt,
    updated_at: j.updatedAt,
  };
}
export type PublicJob = ReturnType<typeof publicJob>;
