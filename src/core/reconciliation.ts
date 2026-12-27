import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDb, json, tx } from "./db.js";
import { ACTIVE_STATUSES, addEvent, getJob, patchJob, releaseLease, extendLease, type Job } from "./jobs.js";
import { newId } from "./ids.js";
import { jobDir } from "./paths.js";
import { probe } from "./media.js";
import { validateVoiceAudio } from "./voice-audio.js";
import { recordSpend } from "./spend.js";
import { settleVoice, type VoiceSettlementResult } from "./cost-accounting.js";
import { currentConnectionGeneration, getKey, type ProviderId } from "./secrets.js";
import { jobConnectionGeneration } from "./provider-connection.js";
import { releaseOperationForJob, operationForJob } from "./admission.js";
import { kickRunner } from "./runner.js";
import { redact } from "./log.js";
import { ProviderError } from "./providers/errors.js";
import * as mm from "./providers/minimax.js";
import * as el from "./providers/elevenlabs.js";
import {
  adjustBudgetReservation,
  advanceProviderTaskCost,
  capturedElevenLabsRateSnapshot,
  capturedVoicePlanRateMicroUsd,
  getBudgetReservation,
  getJobProvenance,
  getProviderTaskCosts,
  releaseBudgetReservation,
  type BudgetReservationRecord,
  type ProviderTaskCostRecord,
} from "./provenance.js";
import type { H3Params, H3Segment } from "./h3plan.js";
import type { VoiceParams } from "./voice.js";

// I09C: unresolved-submission reconciliation (higgsfield build spec §§5.1, 8.3, 9 and I09).
//
// Two deliberately separate operator doors:
//  - reconcile is READ-ONLY provider verification. It may attach an already-accepted task ID
//    and resume polling/downloading, but it never creates a paid task. A *new* task ID is
//    attached only when the provider's documented read response proves the original request
//    (model, account, creation window, requested duration and content identity). MiniMax's
//    query endpoint returns output metadata only, not the original prompt/media, so a new
//    MiniMax task ID cannot be proven and stays unresolved. ElevenLabs history does return the
//    frozen text/model/voice, so a verified voice request can be recovered by the documented
//    history-audio read. A task ID already persisted with this job's accepted attempt is
//    trusted as content-identified by that persisted acceptance.
//  - reconcile-zero is an operator-only audit record for a no-charge outcome. It never edits
//    the ledger, never deletes history and never frees ElevenLabs raw characters merely because
//    the plan invoice/refund was $0. Only the unresolved monetary remainder is closed.

export type ReconcileOutcome =
  | "recovered"
  | "attached"
  | "already_attached"
  | "unverifiable_content"
  | "unverifiable_metadata"
  | "mismatch_model"
  | "mismatch_task_type"
  | "mismatch_account"
  | "mismatch_window"
  | "mismatch_duration"
  | "mismatch_voice"
  | "mismatch_text"
  | "mismatch_settings"
  | "multiple_match"
  | "not_found"
  | "outside_provider_window"
  | "network_unverified"
  | "provider_unavailable"
  | "reused_task_id"
  | "not_resumable"
  | "recovery_failed";

export type ReconcileEvidence = {
  provider: ProviderId;
  providerTaskId: string;
  checkedAt: number;
  account: { verified: boolean; note: string };
  model: { expected: string | null; actual: string | null; verified: boolean };
  taskType: { expected: string | null; actual: string | null; verified: boolean };
  creationWindow: { startMs: number; endMs: number; actualMs: number | null; verified: boolean } | null;
  duration: { expectedS: number[]; actualS: number | null; segmentIndex: number | null; verified: boolean } | null;
  content: {
    verified: boolean;
    reason: string;
    scriptSha256?: string;
    scriptLength?: number;
    historyItemId?: string;
    requestId?: string;
    credits?: number | null;
    manifestSha256?: string;
  };
  status: string | null;
  usage: {
    outputSeconds?: number;
    inputSeconds?: number;
    credits?: number | null;
    characters?: number | null;
    characterCountChangeFrom?: number | null;
    characterCountChangeTo?: number | null;
    listCostMicroUsd?: number | null;
    rateVersion?: string | null;
    reportedCredits?: number | null;
    effectivePlanEstimateMicroUsd?: number | null;
  } | null;
};

export type ReconcileResult = {
  jobId: string;
  outcome: ReconcileOutcome;
  matched: boolean;
  reason: string;
  evidence: ReconcileEvidence | null;
};

export type ManualZeroAudit = {
  at: number;
  actor: string;
  reason: string;
  billingReference: string;
  amountReleasedUsd: number;
  charactersReleased: number;
  knownChargeUsd: number;
  /** Origin is audit attribution only; it never determines who may authorize a closure. */
  jobSource: "dashboard" | "mcp";
};

export type UnresolvedAttemptDto = {
  segmentIndex: number;
  attemptIndex: number;
  state: string;
  evidence: string;
  providerTaskId: string | null;
  calculatedMicroUsd: number | null;
  reconciledAt: number | null;
};

export type UnresolvedSubmissionDto = {
  jobId: string;
  provider: ProviderId;
  kind: string;
  lane: string;
  label: string | null;
  jobStatus: string;
  source: "dashboard" | "mcp";
  createdAt: number;
  submittedAt: number | null;
  completedAt: number | null;
  model: string | null;
  requestedDurationS: number | null;
  requestedDurationsS: number[];
  requestedCharacters: number | null;
  knownChargeUsd: number;
  reservedUsd: number;
  inputCharactersHeld: number;
  characterState: string | null;
  reservationState: "open" | "released" | null;
  moneyResolved: boolean;
  state: string;
  unresolvedAttempts: UnresolvedAttemptDto[];
  attachedTaskIds: string[];
  manualZero: ManualZeroAudit | null;
  canReconcile: boolean;
  canManualZero: boolean;
  blockers: string[];
};

export type ManualZeroResult = {
  jobId: string;
  idempotent: boolean;
  audit: ManualZeroAudit;
};

export type ReconciliationErrorCode =
  | "VALIDATION"
  | "NOT_FOUND"
  | "JOB_RUNNING"
  | "NOT_UNRESOLVED"
  | "MCP_FORBIDDEN"
  | "ALREADY_CLOSED";

export class ReconciliationError extends Error {
  constructor(
    public readonly code: ReconciliationErrorCode,
    message: string,
    public readonly status: 403 | 404 | 409 | 422,
    public readonly jobId?: string,
  ) {
    super(message);
    this.name = "ReconciliationError";
  }
}

type ReconciliationEventRecord = {
  id: string;
  jobId: string;
  at: number;
  kind: "verify" | "attach" | "recovery" | "manual_zero";
  outcome: string;
  provider: ProviderId;
  providerTaskId: string | null;
  billingReference: string | null;
  reason: string | null;
  actor: string;
  amountBeforeMicroUsd: number | null;
  amountReleasedMicroUsd: number | null;
  charactersBefore: number | null;
  charactersReleased: number | null;
  knownChargeMicroUsd: number | null;
  evidence: Record<string, unknown> | null;
  dedupeKey: string | null;
};

type TaskAttachment = { jobId: string; segmentIndex: number | null; attemptIndex: number | null; via: "attempt" | "job" };

const MANUAL_ZERO = "manual_zero" as const;
const ACTIVE = new Set<string>(ACTIVE_STATUSES);

const isActive = (status: string): boolean => ACTIVE.has(status);
const splitTaskIds = (value: string | null | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

function nowMs(): number {
  return Date.now();
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

// ---------------------------------------------------------------- validation

function validation(message: string): never {
  throw new ReconciliationError("VALIDATION", message, 422);
}

function requireTaskId(value: unknown): string {
  if (typeof value !== "string") validation("providerTaskId is required.");
  const taskId = value.trim();
  if (!taskId) validation("providerTaskId is required.");
  if (taskId.length > 200) validation("providerTaskId is longer than 200 characters.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(taskId)) {
    validation("providerTaskId may contain only letters, digits, dot, underscore, colon and hyphen.");
  }
  return taskId;
}

function requireLine(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") validation(`${field} is required.`);
  const text = value.trim();
  if (!text) validation(`${field} is required.`);
  if (text.length > max) validation(`${field} is longer than ${max} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(text)) validation(`${field} must be a single line without control characters.`);
  return text;
}

function requireReason(value: unknown): string {
  if (typeof value !== "string") validation("reason is required.");
  const text = value.trim();
  if (!text) validation("reason is required.");
  if (text.length > 1000) validation("reason is longer than 1,000 characters.");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) validation("reason contains unsupported control characters.");
  return text;
}

// ---------------------------------------------------------------- audit records

function insertReconciliationEvent(input: {
  job: Job;
  kind: "verify" | "attach" | "recovery" | "manual_zero";
  outcome: string;
  providerTaskId?: string | null;
  billingReference?: string | null;
  reason?: string | null;
  actor: string;
  amountBeforeMicroUsd?: number | null;
  amountReleasedMicroUsd?: number | null;
  charactersBefore?: number | null;
  charactersReleased?: number | null;
  knownChargeMicroUsd?: number | null;
  evidence?: Record<string, unknown> | null;
  dedupeKey?: string | null;
  /** Verify/attach/recovery retries may re-use a dedupe key; return the existing audit row. */
  idempotent?: boolean;
}): ReconciliationEventRecord {
  const id = newId("rec");
  const at = nowMs();
  const evidenceJson = input.evidence ? redact(JSON.stringify(input.evidence)).slice(0, 12_000) : null;
  getDb()
    .prepare(
      `INSERT ${input.idempotent ? "OR IGNORE " : ""}INTO reconciliation_events (id, job_id, at, kind, outcome, provider, provider_task_id, billing_reference,
        reason, actor, amount_before_microusd, amount_released_microusd, characters_before, characters_released,
        known_charge_microusd, evidence_json, dedupe_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.job.id,
      at,
      input.kind,
      input.outcome,
      input.job.provider,
      input.providerTaskId ?? null,
      input.billingReference ?? null,
      input.reason ? redact(input.reason).slice(0, 2000) : null,
      input.actor,
      input.amountBeforeMicroUsd ?? null,
      input.amountReleasedMicroUsd ?? null,
      input.charactersBefore ?? null,
      input.charactersReleased ?? null,
      input.knownChargeMicroUsd ?? null,
      evidenceJson,
      input.dedupeKey ?? null,
    );
  const inserted = getDb().prepare("SELECT * FROM reconciliation_events WHERE id = ?").get(id) as Record<string, any> | undefined;
  if (inserted) return eventRow(inserted)!;
  if (input.idempotent && input.dedupeKey) {
    const existing = getDb().prepare("SELECT * FROM reconciliation_events WHERE dedupe_key = ?").get(input.dedupeKey) as Record<string, any> | undefined;
    if (existing) return eventRow(existing)!;
  }
  throw new Error("Could not append the reconciliation audit row.");
}

function eventRow(r: Record<string, any> | undefined): ReconciliationEventRecord | null {
  if (!r) return null;
  return {
    id: r.id,
    jobId: r.job_id,
    at: r.at,
    kind: r.kind,
    outcome: r.outcome,
    provider: r.provider,
    providerTaskId: r.provider_task_id,
    billingReference: r.billing_reference,
    reason: r.reason,
    actor: r.actor,
    amountBeforeMicroUsd: r.amount_before_microusd,
    amountReleasedMicroUsd: r.amount_released_microusd,
    charactersBefore: r.characters_before,
    charactersReleased: r.characters_released,
    knownChargeMicroUsd: r.known_charge_microusd,
    evidence: json<Record<string, unknown> | null>(r.evidence_json, null),
    dedupeKey: r.dedupe_key,
  };
}

function latestManualZero(jobId: string): ReconciliationEventRecord | null {
  return eventRow(
    getDb()
      .prepare("SELECT * FROM reconciliation_events WHERE job_id = ? AND kind = 'manual_zero' ORDER BY at DESC, rowid DESC LIMIT 1")
      .get(jobId) as Record<string, any> | undefined,
  );
}

function manualZeroAudit(ev: ReconciliationEventRecord): ManualZeroAudit {
  const evidence = ev.evidence ?? {};
  return {
    at: ev.at,
    actor: ev.actor,
    reason: ev.reason ?? "",
    billingReference: ev.billingReference ?? "",
    amountReleasedUsd: (ev.amountReleasedMicroUsd ?? 0) / 1_000_000,
    charactersReleased: ev.charactersReleased ?? 0,
    knownChargeUsd: (ev.knownChargeMicroUsd ?? 0) / 1_000_000,
    jobSource: evidence.jobSource === "mcp" ? "mcp" : "dashboard",
  };
}

// ---------------------------------------------------------------- unresolved state

function attemptUnresolved(c: ProviderTaskCostRecord): boolean {
  if (c.state === "rejected") return false;
  if (c.state === "terminal") return c.evidence !== "usage" && c.evidence !== "confirmed_zero";
  return true;
}

function ledgerRow(jobId: string): { amount_usd: number; units_kind: string | null; units: number | null } | null {
  return (getDb().prepare("SELECT amount_usd, units_kind, units FROM ledger WHERE job_id = ?").get(jobId) as any) ?? null;
}

type JobReconcileState = {
  attempts: ProviderTaskCostRecord[];
  unresolvedAttempts: ProviderTaskCostRecord[];
  reservation: BudgetReservationRecord | null;
  ledger: ReturnType<typeof ledgerRow>;
  manualZero: ReconciliationEventRecord | null;
  charsHeld: number;
  reservedMicroUsd: number;
  knownChargeMicroUsd: number;
  moneyResolved: boolean;
  unresolved: boolean;
  running: boolean;
  canReconcile: boolean;
  canManualZero: boolean;
  blockers: string[];
  state: string;
};

export function describeJobReconciliation(job: Job): JobReconcileState {
  const attempts = getProviderTaskCosts(job.id);
  const unresolvedAttempts = attempts.filter(attemptUnresolved);
  const reservation = getBudgetReservation(job.id);
  const ledger = ledgerRow(job.id);
  const manualZero = latestManualZero(job.id);
  const charsHeld = reservation && reservation.state === "open" && reservation.characterState !== "released" ? reservation.inputCharacters : 0;
  const reservedMicroUsd = reservation && reservation.state === "open" ? reservation.remainingMicroUsd : 0;
  const knownChargeMicroUsd = ledger ? Math.round(Number(ledger.amount_usd) * 1_000_000) : 0;
  const moneyResolved =
    !!manualZero || (reservedMicroUsd === 0 && (!reservation || reservation.state === "released"));
  const running = isActive(job.status);

  let unresolved = unresolvedAttempts.length > 0 || reservedMicroUsd > 0 || charsHeld > 0;
  // A recorded operator closure resolves the monetary/unresolved attempts. Raw ElevenLabs
  // characters deliberately keep the item visible for as long as they remain held.
  if (manualZero && reservedMicroUsd === 0 && charsHeld === 0) unresolved = false;
  if (!unresolvedAttempts.length && reservedMicroUsd === 0 && charsHeld === 0) unresolved = false;

  const blockers: string[] = [];
  if (running) blockers.push("The job is still running; wait for a terminal job state.");
  if (manualZero) blockers.push("An operator-recorded no-charge closure already exists for this job.");
  if (!unresolved) blockers.push("Fully confirmed; there is no unresolved portion.");
  if (unresolved && charsHeld > 0 && reservedMicroUsd === 0) {
    blockers.push(`${charsHeld} raw ElevenLabs character${charsHeld === 1 ? "" : "s"} remain held; a $0 invoice/refund does not free the submitted-character meter.`);
  }
  if (unresolved && !getKey(job.provider)) {
    blockers.push(`No ${job.provider === "minimax" ? "MiniMax" : "ElevenLabs"} key is saved; add it in Settings → Providers before read verification.`);
  }

  const canReconcile = !running && unresolved;
  const canManualZero = !running && !manualZero && unresolved && (reservedMicroUsd > 0 || unresolvedAttempts.length > 0);

  let state: string;
  if (running) state = "running";
  else if (manualZero && charsHeld > 0) state = "operator_closed_characters_held";
  else if (manualZero) state = "operator_closed";
  else if (reservedMicroUsd > 0 && knownChargeMicroUsd > 0) state = "partial";
  else if (charsHeld > 0 && reservedMicroUsd === 0) state = "characters_held";
  else if (unresolvedAttempts.some((c) => c.state === "unknown" || c.evidence === "unknown" || c.evidence === "request_estimate")) state = "unknown";
  else state = "unresolved";

  return {
    attempts,
    unresolvedAttempts,
    reservation,
    ledger,
    manualZero,
    charsHeld,
    reservedMicroUsd,
    knownChargeMicroUsd,
    moneyResolved,
    unresolved,
    running,
    canReconcile,
    canManualZero,
    blockers,
    state,
  };
}

function durationsOf(job: Job): number[] {
  const p = job.params as Partial<H3Params>;
  if (Array.isArray(p.segments)) {
    return p.segments.map((s) => Number(s.durationParam)).filter((n) => Number.isFinite(n));
  }
  return [];
}

function modelOf(job: Job): string | null {
  if (job.provider === "elevenlabs") {
    const id = (job.params as Partial<VoiceParams>).modelId;
    return typeof id === "string" && id ? id : null;
  }
  return "MiniMax-H3";
}

function attachedTaskIds(job: Job, attempts: ProviderTaskCostRecord[]): string[] {
  const ids = new Set<string>(splitTaskIds(job.providerTaskId));
  for (const a of attempts) if (a.providerTaskId) ids.add(a.providerTaskId);
  return [...ids];
}

type LocalBinding = { attempt: ProviderTaskCostRecord; segmentIndex: number; manifestSha256: string };

/**
 * A local create binding is trusted only when the supplied ID exactly matches one accepted
 * attempt row AND that row carries the frozen inputManifestSha256 recorded at send time. That
 * is the acceptance record, not provider output metadata, and it is the only thing that can
 * establish original-content identity for a MiniMax task. A job/provider_task_id string alone,
 * an attempt without a hash, or a hash that differs from the job's frozen manifest is NOT a
 * trusted binding: the ID falls back to the full-proof path and otherwise stays unverifiable.
 */
function trustedLocalBinding(job: Job, taskId: string, st: JobReconcileState): LocalBinding | null {
  const matches = st.attempts.filter((c) => c.providerTaskId === taskId);
  if (matches.length !== 1) return null;
  const attempt = matches[0];
  const hash = attempt.inputManifestSha256;
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  const provenance = getJobProvenance(job.id);
  const provisional = (job.params as { provisionalManifest?: { manifestSha256?: string } }).provisionalManifest?.manifestSha256 ?? null;
  const knownManifest = provenance?.manifestSha256 ?? provisional;
  if (knownManifest && knownManifest.toLowerCase() !== hash.toLowerCase()) return null;
  return { attempt, segmentIndex: attempt.segmentIndex, manifestSha256: hash };
}

export function listUnresolvedSubmissions(limit = 500): UnresolvedSubmissionDto[] {
  const ids = getDb()
    .prepare(
      `SELECT DISTINCT j.id id, j.created_at created_at
       FROM jobs j
       LEFT JOIN budget_reservations b ON b.job_id = j.id
       LEFT JOIN provider_task_costs c ON c.job_id = j.id
       WHERE b.state = 'open'
          OR c.state IN ('prepared', 'submitting', 'accepted', 'unknown')
          OR (c.state = 'terminal' AND c.evidence IN ('unknown', 'request_estimate'))
       ORDER BY j.created_at DESC
       LIMIT ?`,
    )
    .all(Math.max(1, Math.min(limit, 1000))) as { id: string; created_at: number }[];

  const out: UnresolvedSubmissionDto[] = [];
  for (const row of ids) {
    const job = getJob(row.id);
    if (!job) continue;
    const st = describeJobReconciliation(job);
    if (!st.unresolved) continue;
    const p = job.params as Record<string, any>;
    const durations = durationsOf(job);
    out.push({
      jobId: job.id,
      provider: job.provider,
      kind: job.kind,
      lane: job.lane,
      label: job.label,
      jobStatus: job.status,
      source: job.source,
      createdAt: job.createdAt,
      submittedAt: job.submittedAt,
      completedAt: job.completedAt,
      model: modelOf(job),
      requestedDurationS: durations.length === 1 ? durations[0] : null,
      requestedDurationsS: durations,
      requestedCharacters: typeof p.characters === "number" ? p.characters : null,
      knownChargeUsd: st.knownChargeMicroUsd / 1_000_000,
      reservedUsd: st.reservedMicroUsd / 1_000_000,
      inputCharactersHeld: st.charsHeld,
      characterState: st.reservation?.characterState ?? null,
      reservationState: st.reservation?.state ?? null,
      moneyResolved: st.moneyResolved,
      state: st.state,
      unresolvedAttempts: st.unresolvedAttempts.map((c) => ({
        segmentIndex: c.segmentIndex,
        attemptIndex: c.attemptIndex,
        state: c.state,
        evidence: c.evidence,
        providerTaskId: c.providerTaskId,
        calculatedMicroUsd: c.calculatedMicroUsd,
        reconciledAt: c.reconciledAt,
      })),
      attachedTaskIds: attachedTaskIds(job, st.attempts),
      manualZero: st.manualZero ? manualZeroAudit(st.manualZero) : null,
      canReconcile: st.canReconcile,
      canManualZero: st.canManualZero,
      blockers: st.blockers,
    });
  }
  return out;
}

// ---------------------------------------------------------------- attachment lookup

function findTaskAttachments(taskId: string): TaskAttachment[] {
  const out: TaskAttachment[] = [];
  const attemptRows = getDb()
    .prepare("SELECT job_id, segment_index, attempt_index FROM provider_task_costs WHERE provider_task_id = ?")
    .all(taskId) as { job_id: string; segment_index: number; attempt_index: number }[];
  for (const r of attemptRows) out.push({ jobId: r.job_id, segmentIndex: r.segment_index, attemptIndex: r.attempt_index, via: "attempt" });
  const jobRows = getDb().prepare("SELECT id, provider_task_id FROM jobs WHERE provider_task_id IS NOT NULL AND provider_task_id <> ''").all() as {
    id: string;
    provider_task_id: string;
  }[];
  for (const r of jobRows) {
    if (splitTaskIds(r.provider_task_id).includes(taskId)) out.push({ jobId: r.id, segmentIndex: null, attemptIndex: null, via: "job" });
  }
  const seen = new Set<string>();
  return out.filter((a) => {
    const key = `${a.jobId}:${a.segmentIndex ?? ""}:${a.attemptIndex ?? ""}:${a.via}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------- verification helpers

function creationWindow(job: Job): { startMs: number; endMs: number } {
  const anchor = job.submittedAt ?? job.createdAt;
  const completed = job.completedAt ?? job.submittedAt ?? job.createdAt;
  const startMs = anchor - 5 * 60_000;
  let endMs = Math.min(nowMs() + 5 * 60_000, completed + 24 * 3600_000);
  if (endMs <= startMs) endMs = startMs + 60 * 60_000;
  // One bounded window; never scan the whole account history.
  const maxWindow = 7 * 24 * 3600_000;
  if (endMs - startMs > maxWindow) endMs = startMs + maxWindow;
  return { startMs, endMs };
}

function inWindow(actualMs: number, window: { startMs: number; endMs: number }): boolean {
  return actualMs >= window.startMs && actualMs <= window.endMs;
}

function baseEvidence(job: Job, taskId: string): ReconcileEvidence {
  return {
    provider: job.provider,
    providerTaskId: taskId,
    checkedAt: nowMs(),
    account: { verified: false, note: "" },
    model: { expected: modelOf(job), actual: null, verified: false },
    taskType: { expected: null, actual: null, verified: false },
    creationWindow: null,
    duration: null,
    content: { verified: false, reason: "" },
    status: null,
    usage: null,
  };
}

function fail(
  job: Job,
  taskId: string,
  outcome: ReconcileOutcome,
  reason: string,
  evidence: ReconcileEvidence,
  matched = false,
): ReconcileResult {
  recordVerification(job, outcome, reason, evidence, taskId);
  return { jobId: job.id, outcome, matched, reason, evidence };
}

function recordVerification(job: Job, outcome: ReconcileOutcome, reason: string, evidence: ReconcileEvidence, taskId: string): void {
  insertReconciliationEvent({
    job,
    kind: "verify",
    outcome,
    providerTaskId: taskId,
    reason,
    actor: "system:read-verification",
    evidence: evidence as unknown as Record<string, unknown>,
  });
  addEvent(job.id, "reconcile", `Read-only verification ${outcome}: ${reason}`.slice(0, 2000));
}

function providerReadFailure(job: Job, taskId: string, e: unknown, evidence: ReconcileEvidence): ReconcileResult {
  if (e instanceof ProviderError) {
    evidence.status = `http_${e.httpStatus}`;
    if (e.httpStatus === 401 || e.httpStatus === 403) {
      return fail(job, taskId, "mismatch_account", `The saved provider key cannot read this task (${e.message}). The task may belong to another account; no attachment was made.`, evidence);
    }
    if (e.httpStatus === 400 && /invalid task|not found|expired|task_id/i.test(e.message)) {
      return fail(job, taskId, "not_found", `The provider does not have a queryable task with this ID (${e.message}). Funds remain held.`, evidence);
    }
  }
  const msg = (e as Error)?.message ?? String(e);
  return fail(job, taskId, "network_unverified", `Provider read failed (${redact(msg)}). No attachment was made and funds remain held; retry later.`, evidence);
}

async function verifyVideo(
  job: Job,
  taskId: string,
  binding: LocalBinding | null,
  recordedHere: boolean,
  st: JobReconcileState,
): Promise<
  | { ok: true; target: H3Segment; evidence: ReconcileEvidence; taskStatus: string }
  | { ok: false; result: ReconcileResult }
> {
  const p = job.params as H3Params;
  const evidence = baseEvidence(job, taskId);
  const expectedTaskType = job.kind === "h3_upscale" ? "regeneration" : "generation";
  evidence.taskType.expected = expectedTaskType;

  const window = creationWindow(job);
  evidence.creationWindow = { ...window, actualMs: null, verified: false };

  // MiniMax only serves the last seven days. Do not even claim to have checked an older task.
  if (window.endMs < nowMs() - 7 * 24 * 3600_000) {
    return {
      ok: false,
      result: fail(
        job,
        taskId,
        "outside_provider_window",
        "This job is older than MiniMax's documented seven-day query window, so the task cannot be read. Funds remain held; use the provider console and manual operator closure if appropriate.",
        evidence,
      ),
    };
  }

  let task: mm.H3Task;
  try {
    task = await mm.queryTask(taskId, { attempts: 1 });
  } catch (e) {
    return { ok: false, result: providerReadFailure(job, taskId, e, evidence) };
  }
  if (!task || typeof task !== "object") {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "The provider returned no task object; nothing was attached and funds remain held.", evidence) };
  }

  evidence.status = typeof task.status === "string" ? task.status : null;
  evidence.model.actual = typeof task.model === "string" ? task.model : null;
  evidence.taskType.actual = typeof task.task_type === "string" ? task.task_type : null;
  evidence.account = {
    verified: true,
    note: "The task ID was readable with the current saved key; MiniMax task IDs are account-scoped.",
  };

  if (task.model == null) {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "MiniMax did not return the task model, so the original model cannot be established.", evidence) };
  }
  evidence.model.verified = task.model === "MiniMax-H3";
  if (!evidence.model.verified) {
    return { ok: false, result: fail(job, taskId, "mismatch_model", `Provider task model is ${task.model}; this job was submitted with MiniMax-H3.`, evidence) };
  }
  if (task.task_type == null) {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "MiniMax did not return task_type, so generation vs regeneration cannot be established.", evidence) };
  }
  evidence.taskType.verified = task.task_type === expectedTaskType;
  if (!evidence.taskType.verified) {
    return {
      ok: false,
      result: fail(job, taskId, "mismatch_task_type", `Provider task_type is ${task.task_type}; this job requires ${expectedTaskType}.`, evidence),
    };
  }

  if (typeof task.created_at !== "number" || !Number.isFinite(task.created_at)) {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "MiniMax did not return created_at, so the creation window cannot be established.", evidence) };
  }
  const actualMs = Math.round(task.created_at * 1000);
  evidence.creationWindow = { ...window, actualMs, verified: inWindow(actualMs, window) };
  if (!evidence.creationWindow.verified) {
    return {
      ok: false,
      result: fail(
        job,
        taskId,
        "mismatch_window",
        "The provider task was created outside this job's bounded submission window; it cannot be attached to this job.",
        evidence,
      ),
    };
  }

  const segments = Array.isArray(p.segments) ? p.segments : [];
  let target: H3Segment | null = null;
  if (binding) {
    const seg = segments.find((s) => s.index + 1 === binding.segmentIndex);
    if (!seg || seg.taskId !== taskId) {
      return {
        ok: false,
        result: fail(job, taskId, "unverifiable_metadata", "The locally bound attempt does not map to exactly one segment carrying this task ID; nothing was attached.", evidence),
      };
    }
    target = seg;
  } else if (recordedHere) {
    // The ID is recorded on this job, but its frozen manifest hash did not establish a trusted
    // local binding. Read metadata for the operator, but never attach from output alone.
    const matches = segments.filter((s) => s.taskId === taskId);
    if (matches.length !== 1) {
      return {
        ok: false,
        result: fail(job, taskId, "multiple_match", "The task ID is recorded on this job but not on exactly one segment; its local binding cannot be trusted.", evidence),
      };
    }
    target = matches[0];
  } else {
    const unresolvedIndexes = new Set(st.unresolvedAttempts.map((c) => c.segmentIndex));
    const candidates = segments.filter((s) => unresolvedIndexes.has(s.index + 1) && !s.taskId);
    const durationMatches = candidates.filter((s) => typeof task.duration === "number" && Math.abs(s.durationParam - task.duration) < 1e-9);
    evidence.duration = {
      expectedS: candidates.map((s) => s.durationParam),
      actualS: typeof task.duration === "number" ? task.duration : null,
      segmentIndex: durationMatches.length === 1 ? durationMatches[0].index + 1 : null,
      verified: durationMatches.length === 1,
    };
    if (typeof task.duration !== "number") {
      return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "MiniMax did not return the requested output duration, so this task cannot be matched to a segment.", evidence) };
    }
    if (durationMatches.length === 0) {
      return {
        ok: false,
        result: fail(job, taskId, "mismatch_duration", `Provider task duration ${task.duration}s does not match any unresolved segment of this job.`, evidence),
      };
    }
    if (durationMatches.length > 1) {
      return {
        ok: false,
        result: fail(job, taskId, "multiple_match", "More than one unresolved segment has this duration, so the task ID cannot be attached unambiguously.", evidence),
      };
    }
    target = durationMatches[0];
  }

  const targetAttempt = st.unresolvedAttempts.find((c) => c.segmentIndex === target!.index + 1);
  if (!targetAttempt) {
    return {
      ok: false,
      result: fail(job, taskId, "not_resumable", "The matched segment has no unresolved provider attempt row; there is nothing read-only to resume.", evidence),
    };
  }
  if (binding) {
    const bound = st.attempts.find((c) => c.segmentIndex === binding.segmentIndex);
    if (!bound || bound.providerTaskId !== taskId || bound.inputManifestSha256 !== binding.manifestSha256) {
      return {
        ok: false,
        result: fail(job, taskId, "unverifiable_metadata", "The frozen attempt/manifest binding changed or is incomplete; nothing was attached.", evidence),
      };
    }
  }
  if (target.status === "succeeded" && target.output) {
    return {
      ok: false,
      result: fail(job, taskId, "not_resumable", "The matched segment already has a downloaded output; resume would not recover anything. Accounting remains held without a verified usage record.", evidence),
    };
  }

  evidence.duration = {
    expectedS: segments.map((s) => s.durationParam),
    actualS: typeof task.duration === "number" ? task.duration : null,
    segmentIndex: target.index + 1,
    verified: typeof task.duration === "number" && Math.abs(target.durationParam - task.duration) < 1e-9,
  };
  if (!evidence.duration.verified) {
    return { ok: false, result: fail(job, taskId, "mismatch_duration", "The provider task duration does not match the selected segment.", evidence) };
  }
  evidence.usage = {
    outputSeconds: task.usage?.output_seconds,
    inputSeconds: task.usage?.input_seconds,
  };

  if (binding) {
    evidence.content = {
      verified: true,
      reason:
        "The supplied task ID exactly matches this job's accepted attempt row and its frozen inputManifestSha256. That local create binding establishes original-content identity; no undocumented provider payload field is required.",
      manifestSha256: binding.manifestSha256,
    };
    evidence.account.note = `${evidence.account.note} The task ID and frozen manifest hash were already persisted by this job's accepted attempt.`;
    return { ok: true, target, evidence, taskStatus: task.status };
  }
  if (recordedHere) {
    evidence.content = {
      verified: false,
      reason:
        "The task ID is recorded on this job, but the attempt has no matching frozen inputManifestSha256. The local create binding cannot be trusted, and MiniMax's read API cannot prove original content from output metadata.",
    };
    return {
      ok: false,
      result: fail(
        job,
        taskId,
        "unverifiable_content",
        "The task ID is recorded on this job, but its attempt/manifest binding is missing or differs. The local create binding cannot be trusted, so the job stays unresolved and funds remain held.",
        evidence,
      ),
    };
  }

  // A supplied ID with no local binding is an unknown-create claim: full proof is required.
  // The documented query response carries the output URL (or an H3-Context-IR enhanced prompt)
  // but never the original generation prompt/media, so it stays unverifiable.
  evidence.content = {
    verified: false,
    reason:
      "MiniMax's documented query response returns output metadata only; it does not return the original prompt or input media for generation/regeneration tasks. A task ID with no trusted local create binding cannot be proven to be this job's request.",
  };
  return {
    ok: false,
    result: fail(
      job,
      taskId,
      "unverifiable_content",
      "Model, task type, account, creation window and requested duration match, but the original content cannot be proven without a trusted local create binding. The job stays unresolved and funds remain held.",
      evidence,
    ),
  };
}

async function verifyVoice(job: Job, taskId: string, alreadyAttachedHere: boolean, st: JobReconcileState): Promise<
  | { ok: true; history: el.ElHistoryItem; evidence: ReconcileEvidence; credits: number | null }
  | { ok: false; result: ReconcileResult }
> {
  const p = job.params as VoiceParams;
  const evidence = baseEvidence(job, taskId);
  evidence.taskType.expected = "TTS";

  if (!p.voiceId || !p.modelId || typeof p.text !== "string" || !p.text) {
    return {
      ok: false,
      result: fail(job, taskId, "unverifiable_metadata", "This voice job has no frozen script/voice/model identity, so the original request cannot be established.", evidence),
    };
  }
  if (job.kind !== "el_tts" || job.provider !== "elevenlabs") {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "This job is not an ElevenLabs voice request.", evidence) };
  }

  const window = creationWindow(job);
  evidence.creationWindow = { ...window, actualMs: null, verified: false };

  let candidates: el.ElHistoryItem[] = [];
  try {
    let token: string | null = null;
    // Bounded: at most five pages of 100 inside this job's creation window.
    for (let page = 0; page < 5; page++) {
      const list = await el.listHistory(
        {
          pageSize: 100,
          startAfterHistoryItemId: token,
          voiceId: p.voiceId,
          modelId: p.modelId,
          dateAfterUnix: Math.floor(window.startMs / 1000),
          dateBeforeUnix: Math.ceil(window.endMs / 1000),
          source: "TTS",
        },
        1,
      );
      const pageMatches = (list.history ?? []).filter((h) => h.request_id === taskId || h.history_item_id === taskId);
      candidates.push(...pageMatches);
      if (candidates.length > 1) break;
      if (!list.has_more || !list.last_history_item_id) break;
      token = list.last_history_item_id;
    }
    if (!candidates.length) {
      // The operator may have pasted the history item ID itself. One documented read, and
      // the same model/voice/text/window checks below still have to pass.
      try {
        const item = await el.getHistoryItem(taskId, 1);
        if (item && item.history_item_id) candidates.push(item);
      } catch (e) {
        if (!(e instanceof ProviderError) || ![400, 404, 422].includes(e.httpStatus)) throw e;
      }
    }
  } catch (e) {
    return { ok: false, result: providerReadFailure(job, taskId, e, evidence) };
  }

  if (!candidates.length) {
    return {
      ok: false,
      result: fail(
        job,
        taskId,
        "not_found",
        "No ElevenLabs TTS history item with this request/history ID exists in the job's bounded creation window. Funds and raw characters remain held; retry later or record an operator closure with a billing reference.",
        evidence,
      ),
    };
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      result: fail(job, taskId, "multiple_match", "More than one ElevenLabs history item matches this ID in the creation window; nothing was attached.", evidence),
    };
  }

  const item = candidates[0];
  evidence.status = typeof item.source === "string" ? item.source : null;
  evidence.model.actual = item.model_id ?? null;
  evidence.taskType.actual = item.source ?? null;
  evidence.account = {
    verified: true,
    note: "The history item was readable with the current saved ElevenLabs key; history items are account-scoped.",
  };

  if (item.model_id == null) {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "ElevenLabs did not return model_id for this history item.", evidence) };
  }
  evidence.model.verified = item.model_id === p.modelId;
  if (!evidence.model.verified) {
    return { ok: false, result: fail(job, taskId, "mismatch_model", `History model is ${item.model_id}; this job was submitted with ${p.modelId}.`, evidence) };
  }
  if (item.voice_id == null) {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "ElevenLabs did not return voice_id for this history item.", evidence) };
  }
  if (item.voice_id !== p.voiceId) {
    return { ok: false, result: fail(job, taskId, "mismatch_voice", `History voice is ${item.voice_id}; this job used ${p.voiceId}.`, evidence) };
  }
  if (item.source != null && item.source !== "TTS") {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", `History source is ${item.source}; only a TTS item can match this job.`, evidence) };
  }
  if (item.content_type != null && !/^audio\//i.test(item.content_type)) {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", `History content_type is ${item.content_type}; this job produced audio.`, evidence) };
  }
  if (typeof item.date_unix !== "number" || !Number.isFinite(item.date_unix)) {
    return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "ElevenLabs did not return date_unix, so the creation window cannot be established.", evidence) };
  }
  const actualMs = Math.round(item.date_unix * 1000);
  evidence.creationWindow = { ...window, actualMs, verified: inWindow(actualMs, window) };
  if (!evidence.creationWindow.verified) {
    return {
      ok: false,
      result: fail(job, taskId, "mismatch_window", "The history item was created outside this job's bounded submission window; it cannot be attached.", evidence),
    };
  }
  if (typeof item.text !== "string") {
    return { ok: false, result: fail(job, taskId, "unverifiable_content", "ElevenLabs did not return the history item text, so the frozen script cannot be proven.", evidence) };
  }
  const scriptSha = sha256(p.text);
  evidence.content.scriptSha256 = scriptSha;
  evidence.content.scriptLength = [...p.text].length;
  evidence.content.historyItemId = item.history_item_id;
  evidence.content.requestId = item.request_id ?? undefined;
  if (item.text !== p.text) {
    return { ok: false, result: fail(job, taskId, "mismatch_text", "The history item text does not exactly match the job's frozen script; nothing was attached.", evidence) };
  }
  if (typeof p.characters === "number" && [...item.text].length !== p.characters) {
    return { ok: false, result: fail(job, taskId, "mismatch_text", "The history text length differs from the frozen raw character count; nothing was attached.", evidence) };
  }
  if (p.voiceSettings && Object.keys(p.voiceSettings).length) {
    if (!item.settings || typeof item.settings !== "object") {
      return { ok: false, result: fail(job, taskId, "unverifiable_metadata", "Frozen voice settings exist but ElevenLabs returned no settings block; the request identity cannot be proven.", evidence) };
    }
    for (const key of ["stability", "similarity_boost"] as const) {
      const expected = p.voiceSettings[key];
      if (typeof expected !== "number") continue;
      const actual = item.settings[key];
      if (typeof actual !== "number") {
        return { ok: false, result: fail(job, taskId, "unverifiable_metadata", `Frozen voice setting ${key} is missing from the history item; the request identity cannot be proven.`, evidence) };
      }
      if (Math.abs(actual - expected) > 1e-6) {
        return { ok: false, result: fail(job, taskId, "mismatch_settings", `History voice setting ${key} is ${actual}; this job used ${expected}.`, evidence) };
      }
    }
  }

  const from = typeof item.character_count_change_from === "number" ? item.character_count_change_from : NaN;
  const to = typeof item.character_count_change_to === "number" ? item.character_count_change_to : NaN;
  const delta = to - from;
  const credits = Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= from && Number.isSafeInteger(delta) ? delta : null;
  evidence.usage = { credits, characters: [...item.text].length };
  evidence.content.credits = credits;
  evidence.content.verified = true;
  evidence.content.reason = "Official history text, model, voice, settings and creation time match the job's frozen request.";
  evidence.taskType.verified = true;
  if (alreadyAttachedHere) evidence.account.note = `${evidence.account.note} The task ID was already recorded on this job's attempt row.`;
  return { ok: true, history: item, evidence, credits };
}

// ---------------------------------------------------------------- attach / recover

function attachVideo(
  job: Job,
  taskId: string,
  target: H3Segment,
  evidence: ReconcileEvidence,
  taskStatus: string,
  binding: LocalBinding | null,
): ReconcileResult {
  const st = describeJobReconciliation(job);
  // Other unresolved segments must already have a task ID; otherwise polling this one can
  // never complete the logical operation and we would be resuming only half of it.
  const blocking = st.unresolvedAttempts.filter((c) => {
    if (c.segmentIndex === target.index + 1) return false;
    const seg = (job.params as H3Params).segments.find((s) => s.index + 1 === c.segmentIndex);
    return !!seg && !seg.taskId;
  });
  if (blocking.length) {
    return fail(
      job,
      taskId,
      "not_resumable",
      "Another unresolved segment has no provider task ID. Attaching only this task would resume half of the logical operation; reconcile or close the residual deliberately.",
      evidence,
    );
  }

  let attached = false;
  tx(() => {
    const fresh = getJob(job.id);
    if (!fresh) throw new ReconciliationError("NOT_FOUND", `No job ${job.id}.`, 404, job.id);
    const freshState = describeJobReconciliation(fresh);
    if (freshState.running) throw new ReconciliationError("JOB_RUNNING", "The job started running again; no attachment was made.", 409, job.id);
    if (!freshState.unresolved) throw new ReconciliationError("NOT_UNRESOLVED", "The job is no longer unresolved; no attachment was made.", 409, job.id);
    const other = findTaskAttachments(taskId).filter((a) => a.jobId !== job.id);
    if (other.length) throw new ReconciliationError("NOT_UNRESOLVED", "The task ID became attached to another job; nothing was attached.", 409, job.id);
    const freshTarget = (fresh.params as H3Params).segments.find((s) => s.index === target.index);
    if (!freshTarget) throw new ReconciliationError("NOT_UNRESOLVED", "The matched segment disappeared; nothing was attached.", 409, job.id);
    if (freshTarget.status === "succeeded" && freshTarget.output) {
      throw new ReconciliationError("NOT_UNRESOLVED", "The matched segment already has a downloaded output; nothing was attached again.", 409, job.id);
    }
    if (binding) {
      const bound = freshState.attempts.find((c) => c.segmentIndex === binding.segmentIndex);
      if (!bound || bound.providerTaskId !== taskId || bound.inputManifestSha256 !== binding.manifestSha256 || freshTarget.taskId !== taskId) {
        throw new ReconciliationError(
          "NOT_UNRESOLVED",
          "The accepted task/frozen-manifest binding changed before attach; nothing was attached.",
          409,
          job.id,
        );
      }
    }
    const freshBlocking = freshState.unresolvedAttempts.filter((c) => {
      if (c.segmentIndex === target.index + 1) return false;
      const seg = (fresh.params as H3Params).segments.find((s) => s.index + 1 === c.segmentIndex);
      return !!seg && !seg.taskId;
    });
    if (freshBlocking.length) {
      throw new ReconciliationError(
        "NOT_UNRESOLVED",
        "Another unresolved segment has no provider task ID; attaching only this task would resume half of the logical operation.",
        409,
        job.id,
      );
    }

    const attempt = freshState.unresolvedAttempts.find((c) => c.segmentIndex === target.index + 1);
    if (!attempt) {
      throw new ReconciliationError("NOT_UNRESOLVED", "The target attempt is no longer unresolved; nothing was attached.", 409, job.id);
    }
    advanceProviderTaskCost(fresh.id, attempt.segmentIndex, attempt.attemptIndex, {
      state: "accepted",
      providerTaskId: taskId,
      evidence: "unknown",
      reconciledAt: nowMs(),
    });

    const p = fresh.params as H3Params;
    p.segments = p.segments.map((s) =>
      s.index === target.index ? { ...s, taskId, status: "submitted", error: undefined, outcome: undefined } : s,
    );
    const ids = p.segments.map((s) => s.taskId).filter(Boolean).join(",");
    patchJob(
      fresh.id,
      {
        params: p,
        status: "submitted",
        providerTaskId: ids || taskId,
        nextRunAt: 0,
        submittedAt: fresh.submittedAt ?? nowMs(),
        completedAt: null,
        error: null,
      },
      `Read-only reconciliation attached task ${taskId} (${taskStatus}); resuming polling/download only`,
    );
    insertReconciliationEvent({
      job: fresh,
      kind: "attach",
      outcome: "attached",
      providerTaskId: taskId,
      reason: evidence.content.reason,
      actor: "system:atomic-attach",
      evidence: evidence as unknown as Record<string, unknown>,
      dedupeKey: `attach:${fresh.id}:${taskId}`,
      idempotent: true,
    });
    attached = true;
  });

  if (attached) kickRunner();
  return {
    jobId: job.id,
    outcome: "attached",
    matched: true,
    reason: "Task ID verified against the persisted acceptance and provider metadata; polling/download resumed without creating a new paid task.",
    evidence,
  };
}

// ---------------------------------------------------------------- captured voice pricing (I09C2)

// The captured-basis readers live in provenance.ts (params.costRateSnapshot first, frozen
// provenance fallback, never current Settings) and are shared with the normal dispatch path
// in voice.ts so recovered and dispatched voices settle on identical semantics.

async function recoverVoice(
  job: Job,
  taskId: string,
  history: el.ElHistoryItem,
  credits: number | null,
  evidence: ReconcileEvidence,
  leaseOwner: string,
): Promise<ReconcileResult> {
  const p = job.params as VoiceParams;
  const st = describeJobReconciliation(job);
  if (st.unresolvedAttempts.length !== 1) {
    return fail(job, taskId, "not_resumable", "This voice job does not have exactly one unresolved provider attempt; it cannot be recovered unambiguously.", evidence);
  }
  const attempt = st.unresolvedAttempts[0];
  const attachIds = [...new Set([taskId, history.history_item_id, history.request_id].filter((v): v is string => typeof v === "string" && v.length > 0))];

  // Attach the verified history identity before downloading. The unique dedupe keys keep a
  // retry from duplicating the audit trail; the final transaction rechecks everything again.
  tx(() => {
    assertRecoveryLease(job.id, leaseOwner);
    const fresh = getJob(job.id);
    if (!fresh) throw new ReconciliationError("NOT_FOUND", `No job ${job.id}.`, 404, job.id);
    const freshState = describeJobReconciliation(fresh);
    if (freshState.running) throw new ReconciliationError("JOB_RUNNING", "The job started running again; no recovery was attempted.", 409, job.id);
    if (!freshState.unresolved) throw new ReconciliationError("NOT_UNRESOLVED", "The job is no longer unresolved; no recovery was attempted.", 409, job.id);
    for (const id of attachIds) {
      const other = findTaskAttachments(id).filter((a) => a.jobId !== job.id);
      if (other.length) throw new ReconciliationError("NOT_UNRESOLVED", "The task/request ID is attached to another job; nothing was attached.", 409, job.id);
    }
    const current = freshState.unresolvedAttempts.find((c) => c.segmentIndex === attempt.segmentIndex && c.attemptIndex === attempt.attemptIndex);
    if (!current) throw new ReconciliationError("NOT_UNRESOLVED", "The unresolved attempt changed; no recovery was attempted.", 409, job.id);
    advanceProviderTaskCost(fresh.id, current.segmentIndex, current.attemptIndex, {
      state: "accepted",
      providerTaskId: history.request_id ?? history.history_item_id,
      evidence: "unknown",
      reconciledAt: nowMs(),
    });
    insertReconciliationEvent({
      job: fresh,
      kind: "verify",
      outcome: "verified",
      providerTaskId: taskId,
      reason: evidence.content.reason,
      actor: "system:read-verification",
      evidence: evidence as unknown as Record<string, unknown>,
      dedupeKey: `verify:${fresh.id}:${history.history_item_id}`,
      idempotent: true,
    });
    addEvent(fresh.id, "reconcile", `ElevenLabs history ${history.history_item_id} verified for the frozen TTS request; recovering audio read-only`);
  });

  // A pre-existing output is reusable only after inspecting the actual file. Existence or
  // metadata alone does not establish that it contains playable audio.
  const existingOutput = job.status === "succeeded" ? job.outputs.find((output) => output.kind === "audio" && fs.existsSync(output.path)) : undefined;
  let validatedOutputs: typeof job.outputs | null = null;
  if (existingOutput) {
    try {
      const existingInfo = await validateVoiceAudio(existingOutput.path);
      if (existingInfo.hasAudio) validatedOutputs = job.outputs;
    } catch { /* Recover from history instead of trusting an invalid existing file. */ }
  }
  let audio: Buffer | null = null;
  if (!validatedOutputs) try {
    audio = (await el.getHistoryAudio(history.history_item_id, 1)).audio;
  } catch (e) {
    const msg = redact((e as Error)?.message ?? String(e));
    insertReconciliationEvent({
      job,
      kind: "recovery",
      outcome: "recovery_failed",
      providerTaskId: taskId,
      reason: `Audio download failed: ${msg}`,
      actor: "system:read-recovery",
      evidence: evidence as unknown as Record<string, unknown>,
      dedupeKey: `recovery-failed:${job.id}:${history.history_item_id}:${nowMs()}`,
    });
    addEvent(job.id, "reconcile", `History verified, but read-only audio download failed: ${msg}. Funds and characters remain held.`);
    return {
      jobId: job.id,
      outcome: "recovery_failed",
      matched: true,
      reason: `ElevenLabs history verified the request, but the read-only audio download failed (${msg}). Nothing was charged again; funds and raw characters remain held.`,
      evidence,
    };
  }

  const dir = jobDir(job.id);
  // Each recovery owns private files. Nothing overwrites a previously published voice.
  const suffix = crypto.randomUUID();
  const stagedFile = path.join(dir, `.voice-recovery-${suffix}.mp3`);
  const file = path.join(dir, `voice-recovered-${suffix}.mp3`);
  let info: Awaited<ReturnType<typeof probe>> | null = null;
  if (audio) try {
    fs.writeFileSync(stagedFile, audio, { flag: "wx" });
    info = await validateVoiceAudio(stagedFile);
    if (!info.hasAudio) throw new Error("Recovered file contains no audio stream.");
  } catch (e) {
    try { fs.unlinkSync(stagedFile); } catch { /* no staged file */ }
    const msg = redact((e as Error)?.message ?? String(e));
    insertReconciliationEvent({
      job,
      kind: "recovery",
      outcome: "recovery_failed",
      providerTaskId: taskId,
      reason: `Recovered audio could not be validated: ${msg}`,
      actor: "system:read-recovery",
      evidence: evidence as unknown as Record<string, unknown>,
      dedupeKey: `recovery-invalid:${job.id}:${history.history_item_id}:${nowMs()}`,
    });
    addEvent(job.id, "reconcile", `History verified, but recovered audio failed validation: ${msg}. Funds remain held.`);
    return {
      jobId: job.id,
      outcome: "recovery_failed",
      matched: true,
      reason: `ElevenLabs history verified the request, but recovered audio failed validation (${msg}). Funds remain held.`,
      evidence,
    };
  }

  const frozenCharacters = typeof p.characters === "number" ? p.characters : [...p.text].length;
  const capturedPricing = capturedElevenLabsRateSnapshot(job.id, job.params as Record<string, unknown>);
  const capturedPlanRate = capturedVoicePlanRateMicroUsd(job.params as Record<string, unknown>);
  const reportedConsumption = {
    source: "history",
    historyItemId: history.history_item_id,
    requestId: history.request_id ?? null,
    creditsCharged: credits,
    characterCountChangeFrom: typeof history.character_count_change_from === "number" && Number.isSafeInteger(history.character_count_change_from) && history.character_count_change_from >= 0 ? history.character_count_change_from : null,
    characterCountChangeTo: typeof history.character_count_change_to === "number" && Number.isSafeInteger(history.character_count_change_to) && history.character_count_change_to >= 0 ? history.character_count_change_to : null,
  };
  let settlement: VoiceSettlementResult | null = null;
  let pricingError: string | null = null;
  if (capturedPricing) {
    try {
      settlement = settleVoice({
        rateSnapshot: capturedPricing.snapshot,
        modelId: p.modelId,
        inputCharacters: frozenCharacters,
        inputText: p.text,
        reportedConsumption,
        effectivePlan:
          capturedPlanRate != null
            ? { ratePer1kCharsMicroUsd: capturedPlanRate, modelMultiplier: typeof p.costMultiplier === "number" ? p.costMultiplier : 1 }
            : undefined,
      });
    } catch (e) {
      pricingError = redact((e as Error)?.message ?? String(e));
    }
  } else {
    pricingError = "No captured ElevenLabs rate snapshot exists on this legacy job; current Settings cannot price a historical request.";
  }
  if (settlement && (settlement.listCostMicroUsd == null || settlement.compatibleEstimate == null)) {
    pricingError = "The frozen raw characters/model did not produce a verified list price; the reservation remains held.";
  }
  if (credits == null) pricingError = "The history item has no valid provider credit delta; the reservation remains held.";
  const listMicroUsd = settlement?.listCostMicroUsd ?? null;
  const listUsd = settlement?.listCostUsd ?? null;
  const outputs = info ? [
    { path: file, name: "voice.mp3", kind: "audio" as const, mime: "audio/mpeg", bytes: info.bytes, durationS: info.durationS, role: "main" as const },
  ] : null;
  const basis =
    settlement && listMicroUsd != null && credits != null
      ? `ElevenLabs list price at captured rate ${settlement.basis.rateVersion}: ${frozenCharacters} raw input characters × ${settlement.modelId} list rate (reported credits ${credits ?? "unknown"} kept as provider consumption only; read-only recovery, no new TTS request)`
      : `ElevenLabs history ${history.history_item_id} verified the frozen request, but accounting remains unresolved (${pricingError ?? "unknown"}). No current-Settings price or synthetic $0 was applied; the reservation remains held.`;
  evidence.usage = {
    ...(evidence.usage ?? {}),
    credits,
    characters: frozenCharacters,
    characterCountChangeFrom: reportedConsumption.characterCountChangeFrom,
    characterCountChangeTo: reportedConsumption.characterCountChangeTo,
    listCostMicroUsd: listMicroUsd,
    rateVersion: settlement?.basis.rateVersion ?? null,
    reportedCredits: credits,
    effectivePlanEstimateMicroUsd: settlement?.effectivePlanEstimate?.amountMicroUsd ?? null,
  };
  const recoveryAccounting: { value: "list_settled" | "known_preserved" | "legacy_unknown" | "manual_closed" } = { value: "legacy_unknown" };

  let published = false;
  try { tx(() => {
    assertRecoveryLease(job.id, leaseOwner);
    const fresh = getJob(job.id);
    if (!fresh) throw new ReconciliationError("NOT_FOUND", `No job ${job.id}.`, 404, job.id);
    const freshState = describeJobReconciliation(fresh);
    if (freshState.running) throw new ReconciliationError("JOB_RUNNING", "The job started running again; recovered audio was not attached.", 409, job.id);
    const still = freshState.unresolvedAttempts.find((c) => c.segmentIndex === attempt.segmentIndex && c.attemptIndex === attempt.attemptIndex);
    if (!still) throw new ReconciliationError("NOT_UNRESOLVED", "The unresolved attempt changed; recovered audio was not attached.", 409, job.id);
    for (const id of attachIds) {
      if (findTaskAttachments(id).some((a) => a.jobId !== job.id)) throw new ReconciliationError("NOT_UNRESOLVED", "The task/request ID is attached to another job; recovered audio was not attached.", 409, job.id);
    }
    // Reuse only the exact record that was probed above. Do not trust an output attached
    // while the history read was in flight.
    const recoveredOutputs = validatedOutputs && fresh.status === "succeeded" &&
      JSON.stringify(fresh.outputs) === JSON.stringify(validatedOutputs) &&
      existingOutput && fs.existsSync(existingOutput.path) ? validatedOutputs : outputs;
    if (!recoveredOutputs) throw new ReconciliationError("NOT_UNRESOLVED", "The published audio is no longer available; retry recovery.", 409, job.id);
    if (recoveredOutputs === outputs) {
      fs.renameSync(stagedFile, file);
      published = true;
    }

    // A manual no-charge closure owns the monetary decision, even if it was recorded
    // while the history audio download was in flight. Verified usage can be recorded,
    // but cannot debit the raw-character meter without a
    // monetary ledger entry. Keep the character hold and preserve the closure.
    if (freshState.manualZero) {
      recoveryAccounting.value = "manual_closed";
      patchJob(fresh.id, {
        status: "succeeded",
        outputs: recoveredOutputs,
        completedAt: nowMs(),
        error: null,
        providerTaskId: history.request_id ?? history.history_item_id,
        providerMeta: {
          ...(fresh.providerMeta ?? {}),
          requestId: history.request_id ?? null,
          historyItemId: history.history_item_id,
          creditsCharged: credits,
          characterCountChangeFrom: reportedConsumption.characterCountChangeFrom,
          characterCountChangeTo: reportedConsumption.characterCountChangeTo,
          characters: frozenCharacters,
          recoveredReadOnly: true,
          pricingBasis: "operator_closed",
        },
      }, `Voice recovered read-only; operator-recorded monetary closure and character hold preserved`);
      advanceProviderTaskCost(fresh.id, still.segmentIndex, still.attemptIndex, {
        state: "terminal",
        providerTaskId: history.request_id ?? history.history_item_id,
        reportedUsage: { characters: frozenCharacters, credits,
          characterCountChangeFrom: reportedConsumption.characterCountChangeFrom,
          characterCountChangeTo: reportedConsumption.characterCountChangeTo,
          historyItemId: history.history_item_id, requestId: history.request_id ?? null, source: "history" },
        // The quota remains held, so retain an unresolved attempt for future reconciliation.
        evidence: "unknown",
        reconciledAt: nowMs(),
      });
      insertReconciliationEvent({
        job: fresh, kind: "recovery", outcome: credits == null ? "recovered_provisional" : "recovered",
        providerTaskId: taskId,
        reason: "Audio recovered; operator monetary closure and raw-character hold preserved.",
        actor: "system:read-recovery", amountBeforeMicroUsd: freshState.reservedMicroUsd,
        amountReleasedMicroUsd: 0, charactersBefore: freshState.charsHeld,
        charactersReleased: 0,
        knownChargeMicroUsd: freshState.knownChargeMicroUsd,
        evidence: { ...(evidence as unknown as Record<string, unknown>), recovered: true, reportedConsumption, pricingBasis: "operator_closed" },
        dedupeKey: `recovery:${fresh.id}:${history.history_item_id}:operator-closed:${credits == null ? "provisional" : "verified"}`,
        idempotent: true,
      });
      return;
    }

    const existingLedger = ledgerRow(fresh.id);
    const existingKnownMicroUsd = existingLedger && Number(existingLedger.amount_usd) > 0 ? Math.round(Number(existingLedger.amount_usd) * 1_000_000) : null;
    const settledList = settlement && listMicroUsd != null && listUsd != null && credits != null;
    if (settledList) recoveryAccounting.value = existingKnownMicroUsd != null ? "known_preserved" : "list_settled";
    const knownMicroUsd = existingKnownMicroUsd ?? (settledList ? listMicroUsd! : 0);
    const knownUsd = existingKnownMicroUsd != null ? existingKnownMicroUsd / 1_000_000 : settledList ? listUsd! : null;
    let releasedReservation = false;

    const actual =
      settledList && settlement
        ? existingKnownMicroUsd != null
          ? {
              provider: "elevenlabs" as const,
              totalUsd: knownUsd!,
              lines: [
                {
                  label: "Known charge preserved (existing ledger row; no duplicate charge)",
                  qty: frozenCharacters,
                  unit: "chars",
                  rate: knownUsd! / Math.max(1, frozenCharacters),
                  usd: knownUsd!,
                },
              ],
              units: { kind: "characters" as const, value: frozenCharacters },
              notes: [
                ...settlement.compatibleEstimate!.notes,
                `Verified list cost at captured rate ${settlement.basis.rateVersion} is $${listUsd!.toFixed(5)}; the existing known charge remains the ledger amount and any residual stays reserved.`,
              ],
              basis,
              totalMicroUsd: knownMicroUsd,
              rateBasis: settlement.basis,
              precisionPolicy: settlement.precisionPolicy,
              evidence: "partial" as const,
              provisional: false,
              submittedInputCharacters: frozenCharacters,
              reportedConsumption,
              listCostMicroUsd: listMicroUsd,
              listCostUsd: listUsd,
              effectivePlanEstimateUsd: settlement.effectivePlanEstimate?.amountUsd ?? null,
              findings: settlement.findings,
            }
          : {
              ...settlement.compatibleEstimate!,
              totalUsd: knownUsd!,
              basis,
              totalMicroUsd: knownMicroUsd,
              rateBasis: settlement.basis,
              precisionPolicy: settlement.precisionPolicy,
              evidence: "usage_calculated" as const,
              provisional: false,
              submittedInputCharacters: frozenCharacters,
              reportedConsumption,
              listCostMicroUsd: listMicroUsd,
              listCostUsd: listUsd,
              effectivePlanEstimateUsd: settlement.effectivePlanEstimate?.amountUsd ?? null,
              findings: settlement.findings,
            }
        : {
            ...fresh.estimate,
            basis,
            evidence: "unknown" as const,
            provisional: true,
            submittedInputCharacters: frozenCharacters,
            reportedConsumption,
            listCostMicroUsd: null,
            listCostUsd: null,
            effectivePlanEstimateUsd: null,
            findings: [],
          };

    patchJob(
      fresh.id,
      {
        status: "succeeded",
        outputs: recoveredOutputs,
        completedAt: nowMs(),
        error: null,
        actualUsd: knownUsd,
        actual,
        providerTaskId: history.request_id ?? history.history_item_id,
        providerMeta: {
          requestId: history.request_id ?? null,
          historyItemId: history.history_item_id,
          creditsCharged: credits,
          characterCountChangeFrom: reportedConsumption.characterCountChangeFrom,
          characterCountChangeTo: reportedConsumption.characterCountChangeTo,
          characters: frozenCharacters,
          recoveredReadOnly: true,
          pricingBasis: settledList ? "captured_list" : capturedPricing ? "usage_unavailable" : "legacy_unavailable",
          rateVersion: settlement?.basis.rateVersion ?? null,
          listCostMicroUsd: listMicroUsd,
          effectivePlanEstimateMicroUsd: settlement?.effectivePlanEstimate?.amountMicroUsd ?? null,
          ...(pricingError ? { pricingUnavailableReason: pricingError } : {}),
        },
      },
      settledList
        ? `Voice recovered read-only from ElevenLabs history ${history.history_item_id}; list price settled at captured rate ${settlement!.basis.rateVersion}`
        : `Voice recovered read-only from ElevenLabs history ${history.history_item_id}; accounting unresolved, reservation held`,
    );

    advanceProviderTaskCost(fresh.id, still.segmentIndex, still.attemptIndex, {
      state: "terminal",
      providerTaskId: history.request_id ?? history.history_item_id,
      reportedUsage: {
        characters: frozenCharacters,
        credits,
        characterCountChangeFrom: reportedConsumption.characterCountChangeFrom,
        characterCountChangeTo: reportedConsumption.characterCountChangeTo,
        historyItemId: history.history_item_id,
        requestId: history.request_id ?? null,
        source: "history",
        listCostMicroUsd: listMicroUsd,
        rateVersion: settlement?.basis.rateVersion ?? null,
      },
      evidence: settledList ? "usage" : "unknown",
      calculatedMicroUsd: settledList ? knownMicroUsd : undefined,
      reconciledAt: nowMs(),
    });

    if (settledList && settlement) {
      if (existingKnownMicroUsd != null) {
        // Preserve the one known ledger row/amount. If the verified list price is higher, the
        // residual stays reserved for an operator decision instead of adding a second charge.
        if (existingKnownMicroUsd >= listMicroUsd!) {
          releaseBudgetReservation(fresh.id, "Recovered from ElevenLabs history; existing known charge preserved");
          releasedReservation = true;
        } else {
          adjustBudgetReservation(fresh.id, {
            characterState: "submitted",
            reason: "History verified; existing known charge preserved but verified list price exceeds it — residual remains held",
          });
        }
      } else {
        recordSpend(getJob(fresh.id)!, listUsd!, { kind: "characters", value: frozenCharacters }, basis, {
          rateVersion: settlement.basis.rateVersion,
          evidenceState: "usage_calculated",
          attribution: {
            provider: "elevenlabs",
            operation: "voice",
            modelId: p.modelId,
            submittedInputCharacters: frozenCharacters,
            reportedConsumption,
            listCostMicroUsd: listMicroUsd,
            effectivePlanEstimateMicroUsd: settlement.effectivePlanEstimate?.amountMicroUsd ?? null,
            rateVersion: settlement.basis.rateVersion,
            capturedRateSnapshot: true,
            capturedRateSnapshotSource: capturedPricing?.source ?? null,
            recovery: { historyItemId: history.history_item_id, requestId: history.request_id ?? null, readOnly: true },
          },
        });
        releaseBudgetReservation(fresh.id, "Recovered from ElevenLabs history list price at the captured rate");
        releasedReservation = true;
      }
    } else {
      // Execution is proven, but no captured pricing basis exists. Keep the reservation and raw
      // characters held; never substitute the current Settings rate or a synthetic zero.
      adjustBudgetReservation(fresh.id, {
        characterState: "submitted",
        reason: "History verified; pricing or provider usage unavailable — reservation remains held",
      });
    }

    insertReconciliationEvent({
      job: fresh,
      kind: "recovery",
      outcome: settledList ? "recovered" : "recovered_provisional",
      providerTaskId: taskId,
      reason: basis,
      actor: "system:read-recovery",
      amountBeforeMicroUsd: freshState.reservedMicroUsd,
      amountReleasedMicroUsd: releasedReservation ? freshState.reservedMicroUsd : 0,
      charactersBefore: freshState.charsHeld,
      charactersReleased: releasedReservation ? freshState.charsHeld : 0,
      knownChargeMicroUsd: knownMicroUsd,
      evidence: {
        ...(evidence as unknown as Record<string, unknown>),
        recovered: true,
        usd: knownUsd,
        listCostMicroUsd: listMicroUsd,
        reportedConsumption,
        pricingBasis: settledList ? "captured_list" : capturedPricing ? "usage_unavailable" : "legacy_unavailable",
        rateVersion: settlement?.basis.rateVersion ?? null,
      },
      dedupeKey: `recovery:${fresh.id}:${history.history_item_id}:${settledList ? "confirmed" : "provisional"}`,
      idempotent: true,
    });
  }); } catch (e) {
    if (published) { try { fs.unlinkSync(file); } catch { /* best-effort cleanup */ } }
    throw e;
  } finally {
    try { fs.unlinkSync(stagedFile); } catch { /* moved or already removed */ }
  }

  return {
    jobId: job.id,
    outcome: "recovered",
    matched: true,
    reason:
      recoveryAccounting.value === "manual_closed"
        ? "Audio was recovered read-only; the operator-recorded monetary closure and character hold are preserved."
        : recoveryAccounting.value === "list_settled"
        ? "ElevenLabs history matched the frozen script/model/voice/window; audio was recovered read-only and the model-specific list price at the captured rate was settled once. Reported credits remain consumption evidence, not money, and no new TTS request was made."
        : recoveryAccounting.value === "known_preserved"
          ? "ElevenLabs history matched the frozen request and verified a captured list price, but the existing known charge was preserved in one ledger row; no duplicate charge was written and any higher residual remains reserved. Reported credits remain consumption evidence only."
        : "ElevenLabs history matched the frozen request and audio was recovered read-only, but pricing or a valid provider credit delta could not be established. Accounting stays unknown/reserved; no synthetic zero or new TTS request was made.",
    evidence,
  };
}

// ---------------------------------------------------------------- public reconcile

const RECOVERY_LEASE_MS = 10 * 60_000;

function assertRecoveryLease(jobId: string, owner: string): void {
  const row = getDb().prepare("SELECT lease_owner, lease_until FROM jobs WHERE id = ?").get(jobId) as { lease_owner: string | null; lease_until: number | null } | undefined;
  if (!row || row.lease_owner !== owner || row.lease_until == null || row.lease_until <= nowMs()) {
    throw new ReconciliationError("JOB_RUNNING", "The recovery lease expired or changed; no recovered output was attached.", 409, jobId);
  }
}

export async function reconcileSubmission(jobId: string, rawTaskId: unknown): Promise<ReconcileResult> {
  const job = getJob(jobId);
  if (!job) throw new ReconciliationError("NOT_FOUND", `No job ${jobId}.`, 404, jobId);
  if (job.provider !== "elevenlabs") return reconcileSubmissionClaimed(jobId, rawTaskId);
  const owner = `reconcile:${process.pid}:${crypto.randomUUID()}`;
  const now = nowMs();
  // The status guard and lease claim must be one atomic update. In particular, never take
  // an expired submitting lease: the runner uses that expiry to detect a lost submission.
  const claim = getDb().prepare(`UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ?
    AND status NOT IN (${ACTIVE_STATUSES.map(() => "?").join(",")})
    AND (lease_until IS NULL OR lease_until < ?)`).run(owner, now + RECOVERY_LEASE_MS, jobId, ...ACTIVE_STATUSES, now);
  if (Number(claim.changes) !== 1) throw new ReconciliationError("JOB_RUNNING", "Another worker or recovery owns this job; retry after it finishes.", 409, jobId);
  const renewal = setInterval(() => extendLease(jobId, owner, RECOVERY_LEASE_MS), 30_000);
  renewal.unref();
  try { return await reconcileSubmissionClaimed(jobId, rawTaskId, owner); }
  finally { clearInterval(renewal); releaseLease(jobId, owner); }
}

async function reconcileSubmissionClaimed(jobId: string, rawTaskId: unknown, leaseOwner?: string): Promise<ReconcileResult> {
  const taskId = requireTaskId(rawTaskId);
  const job = getJob(jobId);
  if (!job) throw new ReconciliationError("NOT_FOUND", `No job ${jobId}.`, 404, jobId);

  const st = describeJobReconciliation(job);
  if (st.running) {
    throw new ReconciliationError("JOB_RUNNING", "This job is still running. Read-only polling already owns it; wait for a terminal job state.", 409, job.id);
  }
  if (!st.unresolved) {
    throw new ReconciliationError("NOT_UNRESOLVED", "This job has no unresolved portion; nothing was changed.", 409, job.id);
  }

  const attachments = findTaskAttachments(taskId);
  const elsewhere = attachments.filter((a) => a.jobId !== job.id);
  if (elsewhere.length) {
    const evidence = baseEvidence(job, taskId);
    const reason = `This provider task ID is already attached to another job (${[...new Set(elsewhere.map((a) => a.jobId))].join(", ")}). It was not attached again and no funds moved.`;
    recordVerification(job, "reused_task_id", reason, evidence, taskId);
    return {
      jobId: job.id,
      outcome: "reused_task_id",
      matched: false,
      reason,
      evidence,
    };
  }
  const recordedHere = attachments.some((a) => a.jobId === job.id) || attachedTaskIds(job, st.attempts).includes(taskId);
  const localBinding = job.provider === "minimax" ? trustedLocalBinding(job, taskId, st) : null;

  if (!getKey(job.provider)) {
    const evidence = baseEvidence(job, taskId);
    return fail(job, taskId, "provider_unavailable", `No ${job.provider === "minimax" ? "MiniMax" : "ElevenLabs"} key is saved. Add the existing key in Settings → Providers; keys are never entered in this component.`, evidence);
  }
  const savedGeneration = jobConnectionGeneration(job.params);
  const currentGeneration = currentConnectionGeneration(job.provider);
  if (savedGeneration && currentGeneration && savedGeneration !== currentGeneration) {
    const evidence = baseEvidence(job, taskId);
    evidence.account = {
      verified: false,
      note: "The job was admitted with a different saved connection generation. A replacement key may belong to another account, so read verification is refused.",
    };
    return fail(
      job,
      taskId,
      "mismatch_account",
      "The saved provider key was replaced after this job was admitted. The original account cannot be proven; nothing was attached and funds remain held.",
      evidence,
    );
  }

  if (job.provider === "elevenlabs") {
    const v = await verifyVoice(job, taskId, recordedHere, st);
    if (!v.ok) return v.result;
    return recoverVoice(job, taskId, v.history, v.credits, v.evidence, leaseOwner!);
  }
  const v = await verifyVideo(job, taskId, localBinding, recordedHere, st);
  if (!v.ok) return v.result;
  return attachVideo(job, taskId, v.target, v.evidence, v.taskStatus, localBinding);
}

// ---------------------------------------------------------------- manual zero

export function manualZero(
  jobId: string,
  input: { reason?: unknown; billingReference?: unknown },
  opts: { source: "dashboard" | "mcp"; actor?: string } = { source: "dashboard" },
): ManualZeroResult {
  const reason = requireReason(input.reason);
  const storedReason = redact(reason).slice(0, 1000);
  const billingReference = redact(requireLine(input.billingReference, "billingReference", 200)).slice(0, 200);
  const job = getJob(jobId);
  if (!job) throw new ReconciliationError("NOT_FOUND", `No job ${jobId}.`, 404, jobId);
  // Authorization is about the CALLER, not where the job originated. A dashboard operator may
  // close an MCP-origin job after recording a reason/billing reference; an MCP-tagged caller
  // (and the MCP door, which exposes no zero tool) remains forbidden.
  if (opts.source === "mcp") {
    throw new ReconciliationError(
      "MCP_FORBIDDEN",
      "Manual no-charge closure is an operator-only dashboard action. MCP callers cannot use it.",
      403,
      job.id,
    );
  }

  const prior = latestManualZero(job.id);
  if (prior) {
    if (prior.billingReference === billingReference) {
      return { jobId: job.id, idempotent: true, audit: manualZeroAudit(prior) };
    }
    throw new ReconciliationError("ALREADY_CLOSED", "A different operator-recorded no-charge closure already exists for this job; nothing was changed.", 409, job.id);
  }

  const st = describeJobReconciliation(job);
  if (st.running) throw new ReconciliationError("JOB_RUNNING", "A running job cannot be closed manually; wait for a terminal state.", 409, job.id);
  if (!st.unresolved || !st.canManualZero) {
    throw new ReconciliationError("NOT_UNRESOLVED", "This job has no unresolved monetary portion; nothing was changed.", 409, job.id);
  }

  const actor = requireLine(opts.actor ?? "dashboard-operator", "actor", 120);
  const dedupeKey = `manual_zero:${job.id}:${sha256(billingReference)}`;

  const result = tx(() => {
    const fresh = getJob(job.id);
    if (!fresh) throw new ReconciliationError("NOT_FOUND", `No job ${job.id}.`, 404, job.id);
    const freshPrior = latestManualZero(fresh.id);
    if (freshPrior) {
      if (freshPrior.billingReference === billingReference) return { jobId: fresh.id, idempotent: true as const, audit: manualZeroAudit(freshPrior) };
      throw new ReconciliationError("ALREADY_CLOSED", "A different operator-recorded no-charge closure already exists for this job; nothing was changed.", 409, fresh.id);
    }
    const freshState = describeJobReconciliation(fresh);
    if (freshState.running) throw new ReconciliationError("JOB_RUNNING", "A running job cannot be closed manually.", 409, fresh.id);
    if (!freshState.unresolved || !freshState.canManualZero) {
      throw new ReconciliationError("NOT_UNRESOLVED", "This job has no unresolved monetary portion; nothing was changed.", 409, fresh.id);
    }

    const reservationBefore = freshState.reservation;
    const amountBefore = freshState.reservedMicroUsd;
    const charsBefore = reservationBefore?.inputCharacters ?? 0;
    const knownCharge = freshState.knownChargeMicroUsd;

    // Operator-recorded closure is NOT a provider-confirmed zero. Attempts remain visibly
    // unknown/request-estimate; the audit row is the authority for this manual decision.
    const now = nowMs();
    for (const c of freshState.unresolvedAttempts) {
      advanceProviderTaskCost(fresh.id, c.segmentIndex, c.attemptIndex, { state: "terminal", reconciledAt: now });
    }

    // Keep known confirmed charges exactly as they are. Only the unresolved remainder is
    // closed. For ElevenLabs, raw submitted characters stay held: a $0 invoice/refund does not
    // prove that the TTS request never ran, and the test meter counts raw input characters.
    let charsHeld = 0;
    if (reservationBefore && reservationBefore.state === "open") {
      const keepCharacters = fresh.provider === "elevenlabs" && reservationBefore.inputCharacters > 0 && reservationBefore.characterState !== "released";
      if (keepCharacters) {
        adjustBudgetReservation(fresh.id, {
          remainingMicroUsd: 0,
          reason: `Operator-recorded no-charge closure: ${storedReason}`,
        });
        charsHeld = reservationBefore.inputCharacters;
      } else {
        releaseBudgetReservation(fresh.id, `Operator-recorded no-charge closure: ${storedReason}`);
      }
    }

    // Canonical successful-regeneration uniqueness: a successful 2K child keeps its
    // submission-operation guard even after the operator closes an accounting residual. The
    // existing admission index then prevents a duplicate child/final. Only a definitively
    // zero/rejected, fully resolved upgrade may release the guard for an explicit new attempt.
    const operationKind = operationForJob(fresh.id, fresh.kind);
    const successfulRegeneration =
      operationKind === "regenerate" && (fresh.status === "succeeded" || fresh.outputs.length > 0 || freshState.knownChargeMicroUsd > 0);
    const allDefinitivelyZero =
      freshState.attempts.length > 0 && freshState.attempts.every((c) => c.state === "rejected" || c.evidence === "confirmed_zero");
    const releaseOperation = operationKind !== "regenerate" || (!successfulRegeneration && allDefinitivelyZero);
    if (releaseOperation) {
      releaseOperationForJob(fresh.id, `Operator-recorded no-charge closure (${billingReference})`);
    }

    const event = insertReconciliationEvent({
      job: fresh,
      kind: MANUAL_ZERO,
      outcome: "operator_recorded_no_charge",
      billingReference,
      reason: storedReason,
      actor,
      amountBeforeMicroUsd: amountBefore,
      amountReleasedMicroUsd: amountBefore,
      charactersBefore: charsBefore,
      charactersReleased: 0,
      knownChargeMicroUsd: knownCharge,
      evidence: {
        note: "Operator-recorded no-charge closure; not a provider-confirmed zero and not a refund claim.",
        jobSource: fresh.source,
        jobStatus: fresh.status,
        reservationStateBefore: reservationBefore?.state ?? null,
        reservationOriginalMicroUsd: reservationBefore?.originalQuoteMicroUsd ?? null,
        reservationRemainingBeforeMicroUsd: amountBefore,
        characterStateBefore: reservationBefore?.characterState ?? null,
        inputCharactersBefore: charsBefore,
        charactersHeldAfter: charsHeld,
        knownChargeRetainedMicroUsd: knownCharge,
        operationKind,
        operationReleased: releaseOperation,
        attempts: freshState.unresolvedAttempts.map((c) => ({ segmentIndex: c.segmentIndex, attemptIndex: c.attemptIndex, state: c.state, evidence: c.evidence })),
      },
      dedupeKey,
    });
    addEvent(
      fresh.id,
      "reconcile_zero",
      `Operator-recorded no-charge closure (${billingReference}). Known charge $${(knownCharge / 1_000_000).toFixed(4)} retained${
        charsHeld ? `; ${charsHeld} raw ElevenLabs characters remain held` : ""
      }.`,
    );

    return { jobId: fresh.id, idempotent: false as const, audit: manualZeroAudit(event) };
  });

  return result;
}
