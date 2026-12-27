import os from "node:os";
import crypto from "node:crypto";
import { claimRunnable, extendLease, getJob, patchJob, releaseLease, runWithJobLease, LeaseLostError, type Job } from "./jobs.js";
import { advanceH3 } from "./h3run.js";
import { advanceVoice } from "./voice.js";
import { advanceImage } from "./images.js";
import { advanceProviderVideo } from "./providers/registry.js";
import { advanceDryRunJob } from "./dry-run.js";
import { log } from "./log.js";
import { MissingKeyError } from "./secrets.js";
import { isRetryableProviderReadError, ProviderError, retryAfterMs } from "./providers/errors.js";
import { recordSpend } from "./spend.js";
import { releaseOperationForJob, releaseReservationIfOpen } from "./admission.js";
import { atomicWrite, isKnownNeverSubmitted } from "./provenance.js";
import { recordWorkerHeartbeat } from "./ops-health.js";
import { getCloudGateway, getStudioContext, runWithStudioContext, type StudioContext } from "./studio-context.js";
import { WorkloadError } from "./workload.js";

// Background worker. Runs inside BOTH the dashboard server and the MCP server; SQLite leases
// make sure exactly one process advances a given job at a time, and a job started from
// Claude Code keeps progressing in the dashboard after the MCP session ends (and vice versa).

const OWNER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(2).toString("hex")}`;
const LEASE_MS = 10 * 60_000;
const inFlight = new Set<Promise<void>>();
let timer: NodeJS.Timeout | null = null;
let enabled = true;
let heartbeatName = "worker:dashboard";
const kicks = new Set<NodeJS.Timeout>();

/** Settle a definite pre-submit failure as one transaction. When durable evidence cannot
 * rule out a paid request, fail closed and retain the reservation for reconciliation. */
function failBeforeSubmission(jobId: string, error: string, reason: string): void {
  atomicWrite(() => {
    if (!isKnownNeverSubmitted(jobId)) {
      patchJob(jobId, { status: "failed", error: `SUBMISSION_UNKNOWN — ${error}`, completedAt: Date.now() });
      return;
    }
    const failed = patchJob(jobId, { status: "failed", error, completedAt: Date.now(), actualUsd: 0 });
    recordSpend(failed, 0, null, `${reason}.`, { evidenceState: "confirmed_zero" });
    releaseReservationIfOpen(jobId, reason);
    releaseOperationForJob(jobId, reason);
  });
}

async function step(job: Job, owner: string): Promise<void> {
  let lost = false;
  const extend = () => {
    if (lost || !extendLease(job.id, owner, LEASE_MS)) {
      lost = true;
      throw new LeaseLostError(job.id);
    }
  };
  // Keep the lease alive during provider requests, downloads and media processing. An
  // expired or replaced lease is never revived; continuations must call extend before writes.
  const heartbeat = setInterval(() => {
    try { extend(); } catch (e) {
      lost = true;
      log("warn", "runner", `lease heartbeat failed for ${job.id}: ${(e as Error).message}`);
    }
  }, Math.floor(LEASE_MS / 3));
  heartbeat.unref?.();
  try {
    extend();
    if (job.status === "waiting") {
      const dep = job.dependsOn ? getJob(job.dependsOn) : null;
      if (!dep) {
        failBeforeSubmission(job.id, `Dependency ${job.dependsOn} not found.`, "Never submitted (dependency missing)");
      } else if (dep.status === "succeeded") {
        patchJob(job.id, { status: "queued", nextRunAt: 0 }, `Dependency ${dep.id} ready`);
      } else if (dep.status === "failed" || dep.status === "canceled") {
        failBeforeSubmission(job.id, `Voice job ${dep.id} ${dep.status}: ${dep.error ?? ""}`.trim(), "Never submitted (dependency failed)");
      } else {
        patchJob(job.id, { nextRunAt: Date.now() + 2000 });
      }
      return;
    }
    if (Boolean((job.params as Record<string, unknown> | null)?.dryRun)) {
      await advanceDryRunJob(job, { extend });
    } else if (job.provider === "elevenlabs") await advanceVoice(job, { extend });
    else if (job.kind === "img_generate") await advanceImage(job, { extend });
    else if (job.kind === "mp_video" || job.kind === "mp_lipsync") await advanceProviderVideo(job, { extend });
    else await advanceH3(job, { extend });
  } catch (e) {
    // Never let a stale worker overwrite the new owner or a cancellation.
    try { extend(); } catch { return; }
    if (e instanceof LeaseLostError) return;
    const msg = (e as Error).message;
    const cur = getJob(job.id);
    if (!cur || cur.status === "canceled") return;
    // If the dependency transition failed, its transaction has rolled back. Leave the job
    // waiting so a later worker can retry instead of writing a partial terminal result.
    if (job.status === "waiting") throw e;
    // Transient trouble while polling/downloading: back off and retry later.
    const transient = isRetryableProviderReadError(e);
    // Local capacity is not a provider failure. Keep accepted work runnable without
    // consuming its bounded provider-error retry budget.
    if (e instanceof WorkloadError && ["submitted", "processing", "downloading"].includes(cur.status)) {
      patchJob(job.id, { nextRunAt: Date.now() + 5000 }, `Waiting for workload capacity: ${msg}`);
      return;
    }
    if (transient && ["submitted", "processing", "downloading"].includes(cur.status) && cur.attempts < 30) {
      const backoff = Math.min(120_000, 5000 * 2 ** Math.min(cur.attempts, 5));
      const retryAfter = e instanceof ProviderError ? retryAfterMs(e.retryAfter) : 0;
      patchJob(job.id, { attempts: cur.attempts + 1, nextRunAt: Date.now() + Math.max(backoff, retryAfter) }, `Retrying after: ${msg}`);
      return;
    }
    if (cur.status === "submitting" || cur.status === "queued") {
      // The job-level task ID can lag durable per-attempt evidence after a write failure.
      failBeforeSubmission(job.id, e instanceof MissingKeyError ? e.message : msg, "Not submitted — not billed");
      return;
    }
    log("error", "runner", `job ${job.id} failed in ${cur.status}: ${msg}`);
    patchJob(job.id, { status: "failed", error: msg, completedAt: Date.now() });
  } finally {
    clearInterval(heartbeat);
    releaseLease(job.id, owner);
  }
}

function tickCurrentContext(): void {
  if (!enabled) return;
  try { recordWorkerHeartbeat(Date.now(), heartbeatName); } catch (e) { log("warn", "runner", `heartbeat failed: ${(e as Error).message}`); }
  const free = 4 - inFlight.size;
  if (free <= 0) return;
  let jobs: Job[];
  try {
    // Each claim has a unique token, including across stop/start cycles in this process.
    const owner = `${OWNER}:${crypto.randomUUID()}`;
    jobs = claimRunnable(owner, LEASE_MS, free);
    const activeCtx = getStudioContext();
    for (const j of jobs) {
      const execStep = () => runWithJobLease(j.id, owner, () => step(j, owner));
      const work = (activeCtx ? runWithStudioContext(activeCtx, execStep) : execStep()).catch((e) => {
        log("error", "runner", `job ${j.id} worker error: ${(e as Error).message}`);
      }).finally(() => inFlight.delete(work));
      inFlight.add(work);
    }
  } catch (e) {
    log("warn", "runner", `claim failed: ${(e as Error).message}`);
    return;
  }
}

function tick(): void {
  if (!enabled) return;
  const activeCtx = getStudioContext();
  if (activeCtx) {
    tickCurrentContext();
    return;
  }
  const gateway = getCloudGateway();
  if (gateway?.listActiveContexts) {
    const contexts: StudioContext[] = gateway.listActiveContexts();
    for (const ctx of contexts) {
      if (inFlight.size >= 4) break;
      runWithStudioContext(ctx, () => tickCurrentContext());
    }
    return;
  }
  tickCurrentContext();
}

export function startRunner(intervalMs = 1500, role: "dashboard" | "mcp" = "dashboard"): void {
  if (timer) return;
  enabled = true;
  heartbeatName = role === "mcp" ? `worker:mcp:${process.pid}` : "worker:dashboard";
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
  log("info", "runner", `worker ${OWNER} started`);
}

export function stopRunner(): void {
  enabled = false;
  if (timer) clearInterval(timer);
  timer = null;
  for (const kick of kicks) clearTimeout(kick);
  kicks.clear();
}

/** Stop claiming synchronously, then wait until every running step has released its lease. */
export async function stopRunnerAndDrain(): Promise<void> {
  stopRunner();
  while (inFlight.size) await Promise.all([...inFlight]);
}

/** Nudge the worker right after a submit instead of waiting for the next interval. */
export function kickRunner(): void {
  if (!enabled) return;
  const kick = setTimeout(() => {
    kicks.delete(kick);
    tick();
  }, 50);
  kicks.add(kick);
}
