import { getDb, json, tx } from "./db.js";
import { getStudioContext } from "./studio-context.js";
import { newId } from "./ids.js";
import { getJob, type JobKind } from "./jobs.js";
import type { CostEstimate } from "./cost.js";
import {
  finalizeManifest,
  getCharacterLook,
  manifestSha256,
  orderedAssetsViolations,
  persistedSubmission,
  type CharacterLookRow,
  type LookAssetEntry,
  type LookVoiceConfig,
  type PersistedSubmissionRecord,
  type SubmissionManifest,
  type UploadBinding,
} from "./submission-manifest.js";

// Durable records around jobs (higgsfield build spec §5): provenance manifests, per-task
// costs, budget reservations, idempotent submission operations and quotes. Money in these
// records is integer micro-USD; the legacy REAL ledger columns are read, never rewritten.

// ---------------------------------------------------------------- micro-USD (§5)

export const MICROS_PER_USD = 1_000_000;

/** Integer micro-USD (1 USD = 1,000,000 units). Always a nonnegative safe integer. */
export type MicroUsd = number;

export function usdToMicroUsd(usd: number, field = "amount"): MicroUsd {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`${field} must be a nonnegative finite USD value (got ${usd}).`);
  const micro = Math.round(usd * MICROS_PER_USD);
  if (!Number.isSafeInteger(micro)) throw new Error(`${field} $${usd} does not convert to a safe integer in micro-USD.`);
  return micro;
}

/** Convert a legacy REAL amount_usd value for aggregation only; the stored row is never changed. */
export function legacyUsdToMicroUsd(usd: number): MicroUsd {
  return usdToMicroUsd(usd, "legacy amount_usd");
}

export function microUsdToUsd(micro: MicroUsd): number {
  assertMicroUsd(micro);
  return micro / MICROS_PER_USD;
}

export function assertMicroUsd(micro: number, field = "amount"): void {
  if (!Number.isInteger(micro) || micro < 0 || !Number.isSafeInteger(micro)) {
    throw new Error(`${field} must be a nonnegative safe integer of micro-USD (got ${micro}).`);
  }
}

// ---------------------------------------------------------------- rate snapshots (§8.1)

/** A versioned MiniMax rate card snapshot. Values are micro-USD; versions are immutable. */
export type MiniMaxRateSnapshot = {
  provider: "minimax";
  version: string;
  sourceUrl: string;
  checkedAtIsoDate: string;
  rates: {
    outputPerSecondMicroUsd: Record<"768P" | "2K", MicroUsd>;
    inputVideoPerSecondMicroUsd: Record<"768P" | "2K", MicroUsd>;
    freeReferenceImages: number;
    extraReferenceImageMicroUsd: MicroUsd;
    regeneration: {
      outputPerSecondMicroUsd: MicroUsd;
      inputVideoPerSecondMicroUsd: MicroUsd;
      extraReferenceImageMicroUsd: MicroUsd;
    };
    audioReferenceMicroUsd: MicroUsd;
  };
};

export type ElevenLabsRateSnapshot = {
  provider: "elevenlabs";
  version: string;
  sourceUrl: string;
  checkedAtIsoDate: string;
  per1kCharsMicroUsdByModel: Record<string, MicroUsd>;
};

export type ImageModelRateSnapshot = {
  provider: string;
  version: string;
  sourceUrl: string;
  checkedAtIsoDate: string;
  perImageMicroUsdByModel: Record<string, MicroUsd>;
};

export type MultiProviderVideoRateSnapshot = {
  provider: string;
  version: string;
  sourceUrl: string;
  checkedAtIsoDate: string;
  perSecondMicroUsdByModel: Record<string, MicroUsd>;
};

export type RateSnapshot =
  | MiniMaxRateSnapshot
  | ElevenLabsRateSnapshot
  | ImageModelRateSnapshot
  | MultiProviderVideoRateSnapshot;

export const MINIMAX_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "minimax",
  version: "minimax-image-01-2026-10-24",
  sourceUrl: "https://platform.minimax.io/docs/pricing/overview",
  checkedAtIsoDate: "2026-10-24",
  perImageMicroUsdByModel: {
    "image-01": 3_500,
  },
};

export const MINIMAX_H3_RATE_V1: MiniMaxRateSnapshot = {
  provider: "minimax",
  version: "minimax-h3-base-2026-10-24",
  sourceUrl: "https://platform.minimax.io/docs/pricing/overview",
  checkedAtIsoDate: "2026-10-24",
  rates: {
    outputPerSecondMicroUsd: { "768P": 80_000, "2K": 130_000 },
    inputVideoPerSecondMicroUsd: { "768P": 80_000, "2K": 130_000 },
    freeReferenceImages: 5,
    extraReferenceImageMicroUsd: 40_000,
    regeneration: { outputPerSecondMicroUsd: 50_000, inputVideoPerSecondMicroUsd: 50_000, extraReferenceImageMicroUsd: 25_000 },
    audioReferenceMicroUsd: 0,
  },
};

export const ELEVENLABS_RATE_V1: ElevenLabsRateSnapshot = {
  provider: "elevenlabs",
  version: "elevenlabs-api-list-2026-10-24",
  sourceUrl: "https://elevenlabs.io/pricing/api",
  checkedAtIsoDate: "2026-10-24",
  per1kCharsMicroUsdByModel: {
    eleven_v4: 80_000,
    eleven_multilingual_v2: 80_000,
    eleven_v3: 80_000,
    eleven_flash_v2_5: 40_000,
    eleven_flash_v2: 40_000,
  },
};

/**
 * The immutable rate snapshot an admitted job carries in its frozen params (§8.1). Jobs admitted
 * before rates were captured fall back to the currently checked card; their settlement says so.
 */
export function rateSnapshotFromParams(
  params: Record<string, unknown> | null | undefined,
  provider: "minimax" | "elevenlabs",
): RateSnapshot {
  const snapshot = params?.costRateSnapshot as RateSnapshot | undefined;
  if (snapshot && typeof snapshot === "object" && snapshot.provider === provider && typeof snapshot.version === "string") return snapshot;
  return provider === "minimax" ? MINIMAX_H3_RATE_V1 : ELEVENLABS_RATE_V1;
}

/** True when the job's params actually recorded a rate snapshot (vs. the legacy fallback). */
export function hasCapturedRateSnapshot(params: Record<string, unknown> | null | undefined, provider: "minimax" | "elevenlabs"): boolean {
  const snapshot = params?.costRateSnapshot as RateSnapshot | undefined;
  return !!snapshot && typeof snapshot === "object" && snapshot.provider === provider && typeof snapshot.version === "string";
}

/** True when the value is a complete, capturable ElevenLabs rate snapshot. */
export function isElevenLabsRateSnapshot(value: unknown): value is ElevenLabsRateSnapshot {
  const v = value as Record<string, unknown> | null | undefined;
  return (
    !!v &&
    typeof v === "object" &&
    v.provider === "elevenlabs" &&
    typeof v.version === "string" &&
    typeof v.sourceUrl === "string" &&
    typeof v.checkedAtIsoDate === "string" &&
    !!v.per1kCharsMicroUsdByModel &&
    typeof v.per1kCharsMicroUsdByModel === "object"
  );
}

/**
 * The ONLY pricing basis a settled voice charge may use: the snapshot frozen with the job.
 * Params are checked first for I07B-compatible `costRateSnapshot`; the provenance record is
 * the fallback. Current Settings is never read here, and a legacy job without a captured
 * snapshot stays unpriced rather than being repriced at today's rate.
 */
export function capturedElevenLabsRateSnapshot(
  jobId: string,
  params: Record<string, unknown> | null | undefined,
): { snapshot: ElevenLabsRateSnapshot; source: "params" | "provenance" } | null {
  if (isElevenLabsRateSnapshot(params?.costRateSnapshot)) return { snapshot: params.costRateSnapshot, source: "params" };
  const provenanceSnapshot = getJobProvenance(jobId)?.rateSnapshot;
  if (isElevenLabsRateSnapshot(provenanceSnapshot)) return { snapshot: provenanceSnapshot, source: "provenance" };
  return null;
}

/**
 * Optional effective-plan estimate requires an ORIGINAL captured effective rate frozen with
 * the job at plan/admission. No such field means no effective-plan estimate; it never falls
 * back to the current Settings rate.
 */
export function capturedVoicePlanRateMicroUsd(params: Record<string, unknown> | null | undefined): number | null {
  if (!params) return null;
  for (const value of [params.capturedEffectivePlanRatePer1kCharsMicroUsd, params.effectivePlanRatePer1kCharsMicroUsd]) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  }
  for (const value of [params.capturedEffectivePlanRatePer1kCharsUsd, params.capturedEffectivePlanRatePer1kChars]) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      try {
        return usdToMicroUsd(value, "captured effective plan rate");
      } catch {
        return null;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- operations

export type JobOperation = "generate" | "recast" | "reroll" | "regenerate" | "voice";

export function jobKindToOperation(kind: JobKind): JobOperation {
  switch (kind) {
    case "h3_generate":
    case "img_generate":
    case "mp_video":
    case "mp_lipsync":
      return "generate";
    case "h3_recast":
      return "recast";
    case "h3_upscale":
      return "regenerate";
    case "el_tts":
    case "el_sfx":
      return "voice";
  }
}

// ---------------------------------------------------------------- legacy labeling (§5 migration step 1)

export type LedgerEvidenceState = "usage_calculated" | "confirmed_zero" | "partial" | "legacy_unverified";

export const LEGACY_EVIDENCE_STATE: LedgerEvidenceState = "legacy_unverified";

/** Evidence state of a ledger row; rows predating evidence tracking read as legacy_unverified. */
export function ledgerEvidenceState(row: { evidence_state?: string | null }): LedgerEvidenceState | null {
  return (row.evidence_state as LedgerEvidenceState | null) ?? null;
}

// ---------------------------------------------------------------- job_provenance

export type JobProvenanceRecord = {
  jobId: string;
  operation: JobOperation;
  rootJobId: string;
  retryOf: string | null;
  motionPresetId: string | null;
  motionPresetVersion: number | null;
  characterId: string | null;
  lookRevisionId: string | null;
  frozenSlot: Record<string, unknown> | null;
  compilerVersion: string;
  manifest: PersistedSubmissionRecord;
  manifestSha256: string;
  rateSnapshot: RateSnapshot;
  routeDecision: Record<string, unknown> | null;
  qualityReview: Record<string, unknown> | null;
  createdAt: number;
};

/** Walk jobs.parent_id to the lineage root; cycles are validation failures, never traversed forever. */
export function rootJobOf(jobId: string): string {
  const seen = new Set<string>();
  let current = jobId;
  for (;;) {
    if (seen.has(current)) throw new Error(`Lineage cycle detected at ${current}; ancestry is invalid.`);
    seen.add(current);
    const j = getJob(current);
    if (!j) throw new Error(`Missing ancestor job ${current}.`);
    if (!j.parentId) return current;
    current = j.parentId;
  }
}

export type NewJobProvenance = {
  jobId: string;
  parentJobId?: string | null;
  retryOf?: string | null;
  operation?: JobOperation; // derived from the job's kind when omitted
  motionPreset?: { id: string; version: number } | null;
  characterId?: string | null;
  lookRevisionId?: string | null;
  frozenSlot?: Record<string, unknown> | null;
  compilerVersion: string;
  manifest: SubmissionManifest;
  uploads?: UploadBinding[];
  rateSnapshot: RateSnapshot;
  routeDecision?: Record<string, unknown> | null;
  qualityReview?: Record<string, unknown> | null;
};

/** Freeze and persist a job's manifest/provenance. Immutable: there is deliberately no update path. */
export function createJobProvenance(input: NewJobProvenance): JobProvenanceRecord {
  const job = getJob(input.jobId);
  if (!job) throw new Error(`No job ${input.jobId}.`);
  const { manifest, manifestSha256: hash } = finalizeManifest(input.manifest);
  const now = Date.now();
  const record: JobProvenanceRecord = {
    jobId: input.jobId,
    operation: input.operation ?? jobKindToOperation(job.kind),
    rootJobId: rootJobOf(input.jobId),
    retryOf: input.retryOf ?? null,
    motionPresetId: input.motionPreset?.id ?? null,
    motionPresetVersion: input.motionPreset?.version ?? null,
    characterId: input.characterId ?? null,
    lookRevisionId: input.lookRevisionId ?? null,
    frozenSlot: input.frozenSlot ?? null,
    compilerVersion: input.compilerVersion,
    manifest: persistedSubmission(manifest, input.uploads ?? []),
    manifestSha256: hash,
    rateSnapshot: input.rateSnapshot,
    routeDecision: input.routeDecision ?? null,
    qualityReview: input.qualityReview ?? null,
    createdAt: now,
  };
  // A savepoint also works inside admission's transaction and makes deferred provenance atomic.
  const db = getDb();
  db.exec("SAVEPOINT create_job_provenance");
  try {
    db.prepare(
      `INSERT INTO job_provenance (job_id, operation, root_job_id, retry_of, motion_preset_id, motion_preset_version,
        character_id, look_revision_id, frozen_slot_json, compiler_version, request_manifest_json, manifest_sha256,
        rate_snapshot_json, route_decision_json, quality_review_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.jobId, record.operation, record.rootJobId, record.retryOf, record.motionPresetId, record.motionPresetVersion,
      record.characterId, record.lookRevisionId, record.frozenSlot ? JSON.stringify(record.frozenSlot) : null,
      record.compilerVersion, JSON.stringify(record.manifest), record.manifestSha256, JSON.stringify(record.rateSnapshot),
      record.routeDecision ? JSON.stringify(record.routeDecision) : null, record.qualityReview ? JSON.stringify(record.qualityReview) : null, now,
    );
    const insertCastLook = db.prepare(`INSERT INTO job_cast_looks
      (job_id, cast_index, character_id, look_revision_id, asset_sha256s_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const look of manifest.recast?.castLooks ?? []) {
      insertCastLook.run(record.jobId, look.castIndex, look.characterId, look.lookRevisionId,
        JSON.stringify(look.imageSha256s), now);
    }
    db.exec("RELEASE create_job_provenance");
  } catch (error) {
    db.exec("ROLLBACK TO create_job_provenance");
    db.exec("RELEASE create_job_provenance");
    throw error;
  }
  return record;
}

export function getJobProvenance(jobId: string): JobProvenanceRecord | null {
  const r = getDb().prepare("SELECT * FROM job_provenance WHERE job_id = ?").get(jobId) as Record<string, any> | undefined;
  if (!r) return null;
  return {
    jobId: r.job_id,
    operation: r.operation,
    rootJobId: r.root_job_id,
    retryOf: r.retry_of,
    motionPresetId: r.motion_preset_id,
    motionPresetVersion: r.motion_preset_version,
    characterId: r.character_id,
    lookRevisionId: r.look_revision_id,
    frozenSlot: json<Record<string, unknown> | null>(r.frozen_slot_json, null),
    compilerVersion: r.compiler_version,
    manifest: json<PersistedSubmissionRecord | null>(r.request_manifest_json, null)!,
    manifestSha256: r.manifest_sha256,
    rateSnapshot: json<RateSnapshot | null>(r.rate_snapshot_json, null)!,
    routeDecision: json<Record<string, unknown> | null>(r.route_decision_json, null),
    qualityReview: json<Record<string, unknown> | null>(r.quality_review_json, null),
    createdAt: r.created_at,
  };
}

// ---------------------------------------------------------------- motion_presets (raw record helpers)

export type MotionPresetRecord = {
  id: string;
  version: number;
  name: string;
  description: string;
  templateText: string;
  defaults: Record<string, unknown>;
  fieldSchema: Record<string, unknown>;
  active: boolean;
  createdAt: number;
};

/** Insert one catalog entry. Released rows are immutable, so no update helper exists. */
export function insertMotionPreset(input: Omit<MotionPresetRecord, "createdAt">): MotionPresetRecord {
  const record: MotionPresetRecord = { ...input, createdAt: Date.now() };
  getDb()
    .prepare(
      `INSERT INTO motion_presets (id, version, name, description, template_text, defaults_json, field_schema_json, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(record.id, record.version, record.name, record.description, record.templateText, JSON.stringify(record.defaults), JSON.stringify(record.fieldSchema), record.active ? 1 : 0, record.createdAt);
  return record;
}

export function getMotionPreset(id: string, version: number): MotionPresetRecord | null {
  const r = getDb().prepare("SELECT * FROM motion_presets WHERE id = ? AND version = ?").get(id, version) as Record<string, any> | undefined;
  if (!r) return null;
  return { id: r.id, version: r.version, name: r.name, description: r.description, templateText: r.template_text, defaults: json(r.defaults_json, {}), fieldSchema: json(r.field_schema_json, {}), active: !!r.active, createdAt: r.created_at };
}

export function listMotionPresets(opts: { includeInactive?: boolean } = {}): MotionPresetRecord[] {
  const rows = (opts.includeInactive
    ? getDb().prepare("SELECT * FROM motion_presets ORDER BY id, version")
    : getDb().prepare("SELECT * FROM motion_presets WHERE active = 1 ORDER BY id, version")
  ).all() as Record<string, any>[];
  return rows.map((r) => ({ id: r.id, version: r.version, name: r.name, description: r.description, templateText: r.template_text, defaults: json(r.defaults_json, {}), fieldSchema: json(r.field_schema_json, {}), active: !!r.active, createdAt: r.created_at }));
}

// ---------------------------------------------------------------- character_looks (raw record helpers)

export type NewCharacterLook = {
  id?: string;
  characterId: string;
  lookKey: string;
  revision: number;
  displayName: string;
  state: "draft" | "locked" | "archived";
  orderedAssets: LookAssetEntry[];
  continuityNotes?: string;
  visualLook?: string | null;
  voiceConfig?: LookVoiceConfig | null;
  lockedAt?: number | null;
};

/** Insert a look revision. Locked looks must have contiguous ordinals and unique digests. */
export function insertCharacterLook(input: NewCharacterLook): CharacterLookRow {
  const problems = orderedAssetsViolations(input.orderedAssets, { locked: input.state !== "draft" });
  if (problems.length) throw new Error(`Invalid look assets: ${problems.join("; ")}`);
  if (input.state === "locked" && input.lockedAt == null) throw new Error("A locked look requires lockedAt.");
  const id = input.id ?? newId("look");
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO character_looks (id, character_id, look_key, revision, display_name, state, ordered_assets_json,
        continuity_notes, visual_look, voice_config_json, created_at, updated_at, locked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.characterId, input.lookKey, input.revision, input.displayName, input.state, JSON.stringify(input.orderedAssets), input.continuityNotes ?? "", input.visualLook ?? null, input.voiceConfig ? JSON.stringify(input.voiceConfig) : null, now, now, input.lockedAt ?? null);
  return getCharacterLook(id)!;
}

// ---------------------------------------------------------------- provider_task_costs

export type TaskCostState = "prepared" | "submitting" | "accepted" | "terminal" | "unknown" | "rejected";
export type TaskCostEvidence = "usage" | "request_estimate" | "confirmed_zero" | "unknown";

export type ProviderTaskCostRecord = {
  jobId: string;
  segmentIndex: number;
  attemptIndex: number;
  providerTaskId: string | null;
  operation: JobOperation;
  state: TaskCostState;
  inputManifestSha256: string | null;
  reportedUsage: Record<string, unknown> | null;
  calculatedMicroUsd: MicroUsd | null;
  evidence: TaskCostEvidence;
  requestId: string | null;
  submittedAt: number | null;
  reconciledAt: number | null;
  createdAt: number;
  updatedAt: number;
};

export type NewProviderTaskCost = {
  jobId: string;
  segmentIndex: number;
  attemptIndex: number;
  operation: JobOperation;
  state: TaskCostState;
  providerTaskId?: string | null;
  inputManifestSha256?: string | null;
  reportedUsage?: Record<string, unknown> | null;
  calculatedMicroUsd?: MicroUsd | null;
  evidence?: TaskCostEvidence;
  requestId?: string | null;
  submittedAt?: number | null;
};

function taskCostRow(r: Record<string, any>): ProviderTaskCostRecord {
  return {
    jobId: r.job_id, segmentIndex: r.segment_index, attemptIndex: r.attempt_index, providerTaskId: r.provider_task_id,
    operation: r.operation, state: r.state, inputManifestSha256: r.input_manifest_sha256,
    reportedUsage: json(r.reported_usage_json, null), calculatedMicroUsd: r.calculated_microusd, evidence: r.evidence,
    requestId: r.request_id, submittedAt: r.submitted_at, reconciledAt: r.reconciled_at, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** Persist an attempt before any paid call (§5.1). Charged attempts are never deleted. */
export function recordProviderTaskCost(input: NewProviderTaskCost): ProviderTaskCostRecord {
  if (input.calculatedMicroUsd != null) assertMicroUsd(input.calculatedMicroUsd, "calculatedMicroUsd");
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO provider_task_costs (job_id, segment_index, attempt_index, provider_task_id, operation, state,
        input_manifest_sha256, reported_usage_json, calculated_microusd, evidence, request_id, submitted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.jobId, input.segmentIndex, input.attemptIndex, input.providerTaskId ?? null, input.operation, input.state,
      input.inputManifestSha256 ?? null, input.reportedUsage ? JSON.stringify(input.reportedUsage) : null,
      input.calculatedMicroUsd ?? null, input.evidence ?? "unknown", input.requestId ?? null, input.submittedAt ?? null, now, now,
    );
  return getProviderTaskCosts(input.jobId).find((c) => c.segmentIndex === input.segmentIndex && c.attemptIndex === input.attemptIndex)!;
}

/** Advance an attempt's lifecycle (acceptance, usage, reconciliation). Prior charged rows stay untouched. */
export function advanceProviderTaskCost(
  jobId: string,
  segmentIndex: number,
  attemptIndex: number,
  patch: { state?: TaskCostState; providerTaskId?: string; reportedUsage?: Record<string, unknown> | null; calculatedMicroUsd?: MicroUsd | null; evidence?: TaskCostEvidence; inputManifestSha256?: string | null; submittedAt?: number; reconciledAt?: number },
): void {
  if (patch.calculatedMicroUsd != null) assertMicroUsd(patch.calculatedMicroUsd, "calculatedMicroUsd");
  const sets: string[] = [];
  const args: (string | number | null)[] = [];
  const cols: Record<string, string> = {
    state: "state", providerTaskId: "provider_task_id", reportedUsage: "reported_usage_json", calculatedMicroUsd: "calculated_microusd", inputManifestSha256: "input_manifest_sha256",
    evidence: "evidence", submittedAt: "submitted_at", reconciledAt: "reconciled_at",
  };
  for (const [k, v] of Object.entries(patch)) {
    const col = cols[k];
    if (!col || v === undefined) continue;
    sets.push(`${col} = ?`);
    args.push(k === "reportedUsage" ? (v == null ? null : JSON.stringify(v)) : ((v as string | number | null) ?? null));
  }
  if (!sets.length) return;
  sets.push("updated_at = ?");
  args.push(Date.now(), jobId, segmentIndex, attemptIndex);
  getDb().prepare(`UPDATE provider_task_costs SET ${sets.join(", ")} WHERE job_id = ? AND segment_index = ? AND attempt_index = ?`).run(...args);
}

export function getProviderTaskCosts(jobId: string): ProviderTaskCostRecord[] {
  return (getDb().prepare("SELECT * FROM provider_task_costs WHERE job_id = ? ORDER BY segment_index, attempt_index").all(jobId) as Record<string, any>[]).map(taskCostRow);
}

/** True only when the durable job and every attempt rule out a chargeable submission.
 * Read this in the same transaction as a zero settlement and reservation release. */
export function isKnownNeverSubmitted(jobId: string): boolean {
  const job = getJob(jobId);
  if (!job || job.providerTaskId || job.submittedAt != null) return false;
  // Older jobs can have task IDs or uncertain outcomes only in their segment params. Do not
  // overwrite any prior accounting unless it already records a confirmed zero.
  const segments = Array.isArray(job.params.segments) ? job.params.segments : [];
  if (segments.some((segment: any) => segment?.taskId || segment?.outcome === "unknown")) return false;
  if (job.providerMeta?.accepted || (job.actualUsd != null && job.actualUsd !== 0)) return false;
  const ledger = getDb().prepare("SELECT amount_usd, evidence_state FROM ledger WHERE job_id = ?").get(jobId) as { amount_usd: number; evidence_state: string | null } | undefined;
  if (ledger && (ledger.amount_usd !== 0 || ledger.evidence_state !== "confirmed_zero")) return false;
  return getProviderTaskCosts(jobId).every((attempt) => {
    if (attempt.providerTaskId || attempt.calculatedMicroUsd) return false;
    return (attempt.state === "prepared" && attempt.submittedAt == null)
      || (attempt.state === "rejected" && attempt.evidence === "confirmed_zero");
  });
}

// ---------------------------------------------------------------- budget_reservations

export type BudgetReservationRecord = {
  jobId: string;
  originalQuoteMicroUsd: MicroUsd;
  remainingMicroUsd: MicroUsd;
  inputCharacters: number;
  characterState: "reserved" | "submitted" | "released";
  state: "open" | "released";
  reason: string | null;
  createdAt: number;
  updatedAt: number;
};

function reservationRow(r: Record<string, any>): BudgetReservationRecord {
  return {
    jobId: r.job_id, originalQuoteMicroUsd: r.original_quote_microusd, remainingMicroUsd: r.remaining_microusd,
    inputCharacters: r.input_characters, characterState: r.character_state, state: r.state, reason: r.reason,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function shouldUseCloudWalletForJob(jobId: string): { ctx: NonNullable<ReturnType<typeof getStudioContext>>; provider: string } | null {
  const ctx = getStudioContext();
  if (!ctx?.walletAdapter) return null;
  const j = getJob(jobId);
  const provider = j?.provider ?? "minimax";
  if (ctx.credentialBroker?.usesPlatformWallet && !ctx.credentialBroker.usesPlatformWallet(ctx.workspaceId, provider)) {
    return null;
  }
  return { ctx, provider };
}

/** Reserve the full validated estimate atomically with job admission (wired into the shared transaction in I02). */
export function createBudgetReservation(input: { jobId: string; quoteMicroUsd: MicroUsd; inputCharacters?: number; reason?: string }): BudgetReservationRecord {
  assertMicroUsd(input.quoteMicroUsd, "quoteMicroUsd");
  const chars = Math.max(0, Math.round(input.inputCharacters ?? 0));
  const walletTarget = shouldUseCloudWalletForJob(input.jobId);
  if (walletTarget) {
    walletTarget.ctx.walletAdapter!.hold({
      workspaceId: walletTarget.ctx.workspaceId,
      jobId: input.jobId,
      provider: walletTarget.provider,
      quoteMicroUsd: input.quoteMicroUsd,
      inputCharacters: chars,
    });
  }
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO budget_reservations (job_id, original_quote_microusd, remaining_microusd, input_characters, character_state, state, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'reserved', 'open', ?, ?, ?)`,
    )
    .run(input.jobId, input.quoteMicroUsd, input.quoteMicroUsd, chars, input.reason ?? null, now, now);
  return getBudgetReservation(input.jobId)!;
}

/** Settle part of a reservation (verified usage) or mark characters submitted. Amounts never go negative. */
export function adjustBudgetReservation(
  jobId: string,
  patch: { remainingMicroUsd?: MicroUsd; characterState?: "reserved" | "submitted" | "released"; reason?: string },
): BudgetReservationRecord | null {
  if (patch.remainingMicroUsd != null) assertMicroUsd(patch.remainingMicroUsd, "remainingMicroUsd");
  const sets: string[] = ["updated_at = ?"];
  const args: (string | number | null)[] = [Date.now()];
  if (patch.remainingMicroUsd !== undefined) (sets.push("remaining_microusd = ?"), args.push(patch.remainingMicroUsd));
  if (patch.characterState !== undefined) (sets.push("character_state = ?"), args.push(patch.characterState));
  if (patch.reason !== undefined) (sets.push("reason = ?"), args.push(patch.reason));
  args.push(jobId);
  getDb().prepare(`UPDATE budget_reservations SET ${sets.join(", ")} WHERE job_id = ?`).run(...args);
  if (patch.remainingMicroUsd !== undefined) {
    const walletTarget = shouldUseCloudWalletForJob(jobId);
    walletTarget?.ctx.walletAdapter?.adjustHold?.({
      workspaceId: walletTarget.ctx.workspaceId,
      jobId,
      remainingMicroUsd: patch.remainingMicroUsd,
    });
  }
  return getBudgetReservation(jobId);
}

/** Release the reservation of a fully resolved logical operation. Unknown outcomes must NOT call this. */
export function releaseBudgetReservation(jobId: string, reason: string): BudgetReservationRecord | null {
  getDb().prepare("UPDATE budget_reservations SET state = 'released', character_state = 'released', reason = ?, updated_at = ? WHERE job_id = ?").run(reason, Date.now(), jobId);
  const walletTarget = shouldUseCloudWalletForJob(jobId);
  walletTarget?.ctx.walletAdapter?.release({
    workspaceId: walletTarget.ctx.workspaceId,
    jobId,
    reason,
  });
  return getBudgetReservation(jobId);
}

export function getBudgetReservation(jobId: string): BudgetReservationRecord | null {
  const r = getDb().prepare("SELECT * FROM budget_reservations WHERE job_id = ?").get(jobId) as Record<string, any> | undefined;
  return r ? reservationRow(r) : null;
}

export function listOpenReservations(): BudgetReservationRecord[] {
  return (getDb().prepare("SELECT * FROM budget_reservations WHERE state = 'open' ORDER BY created_at").all() as Record<string, any>[]).map(reservationRow);
}

/** Budget exposure held by open reservations, per provider (joined through jobs). */
export function openReservationTotals(): { minimaxMicroUsd: number; elevenlabsMicroUsd: number; openInputCharacters: number; openCount: number } {
  const rows = getDb()
    .prepare(
      `SELECT j.provider provider, COALESCE(SUM(b.remaining_microusd),0) micro, COALESCE(SUM(b.input_characters),0) chars
       FROM budget_reservations b JOIN jobs j ON j.id = b.job_id WHERE b.state = 'open' GROUP BY j.provider`,
    )
    .all() as { provider: string; micro: number; chars: number }[];
  const mm = rows.find((r) => r.provider === "minimax");
  const el = rows.find((r) => r.provider === "elevenlabs");
  return {
    minimaxMicroUsd: mm?.micro ?? 0,
    elevenlabsMicroUsd: el?.micro ?? 0,
    openInputCharacters: (mm?.chars ?? 0) + (el?.chars ?? 0),
    openCount: listOpenReservations().length,
  };
}

// ---------------------------------------------------------------- submission_operations (idempotency)

export class IdempotencyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}

export type SubmissionOperationRecord = {
  id: string;
  requestHash: string;
  kind: JobOperation;
  parentJobId: string | null;
  jobId: string | null;
  releasedAt: number | null;
  releasedReason: string | null;
  createdAt: number;
};

function opRow(r: Record<string, any>): SubmissionOperationRecord {
  return { id: r.id, requestHash: r.request_hash, kind: r.kind, parentJobId: r.parent_job_id, jobId: r.job_id, releasedAt: r.released_at, releasedReason: r.released_reason, createdAt: r.created_at };
}

export function getSubmissionOperation(id: string): SubmissionOperationRecord | null {
  const r = getDb().prepare("SELECT * FROM submission_operations WHERE id = ?").get(id) as Record<string, any> | undefined;
  return r ? opRow(r) : null;
}

/**
 * Bind an idempotency key to a request hash, inside the caller's transaction when provided.
 * Same key + same hash returns the existing operation; same key + different hash is a conflict.
 */
export function bindSubmissionOperation(input: { id: string; requestHash: string; kind: JobOperation; parentJobId?: string | null; jobId?: string | null }): { created: boolean; record: SubmissionOperationRecord } {
  const existing = getSubmissionOperation(input.id);
  if (existing) {
    if (existing.requestHash !== input.requestHash) {
      throw new IdempotencyConflictError(`Idempotency key ${input.id} was already used with a different request body.`);
    }
    return { created: false, record: existing };
  }
  const now = Date.now();
  getDb()
    .prepare("INSERT INTO submission_operations (id, request_hash, kind, parent_job_id, job_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(input.id, input.requestHash, input.kind, input.parentJobId ?? null, input.jobId ?? null, now);
  return { created: true, record: getSubmissionOperation(input.id)! };
}

/** Attach the created job to its operation (the operation itself was persisted before dispatch). */
export function attachSubmissionOperationJob(id: string, jobId: string): void {
  getDb().prepare("UPDATE submission_operations SET job_id = ? WHERE id = ?").run(jobId, id);
}

/**
 * Mark an operation definitively rejected/failed so an explicit retry may open a new one
 * (§5.1). Unknown outcomes are never released.
 */
export function releaseSubmissionOperation(id: string, reason: string): void {
  getDb().prepare("UPDATE submission_operations SET released_at = ?, released_reason = ? WHERE id = ? AND released_at IS NULL").run(Date.now(), reason, id);
}

/** The still-active regeneration operation for a parent, if any (guards duplicate upgrades). */
export function getActiveRegenerationForParent(parentJobId: string): SubmissionOperationRecord | null {
  const r = getDb().prepare("SELECT * FROM submission_operations WHERE kind = 'regenerate' AND parent_job_id = ? AND released_at IS NULL ORDER BY created_at DESC LIMIT 1").get(parentJobId) as Record<string, any> | undefined;
  return r ? opRow(r) : null;
}

// ---------------------------------------------------------------- job_quotes (§6)

export type JobQuoteRecord = {
  id: string;
  requestHash: string;
  manifestHash: string;
  rateSnapshot: RateSnapshot;
  estimate: CostEstimate;
  expiresAt: number;
  createdAt: number;
};

export const DEFAULT_QUOTE_TTL_MS = 5 * 60 * 1000;

function quoteRow(r: Record<string, any>): JobQuoteRecord {
  return { id: r.id, requestHash: r.request_hash, manifestHash: r.manifest_hash, rateSnapshot: json<RateSnapshot | null>(r.rate_snapshot_json, null)!, estimate: json<CostEstimate | null>(r.estimate_json, null)!, expiresAt: r.expires_at, createdAt: r.created_at };
}

/** Persist a quote. Quotes hold no keys and are not reservations; expiry just forces re-estimation. */
export function createJobQuote(input: { requestHash: string; manifestHash: string; rateSnapshot: RateSnapshot; estimate: CostEstimate; ttlMs?: number }): JobQuoteRecord {
  const id = newId("quote");
  const now = Date.now();
  const expiresAt = now + (input.ttlMs ?? DEFAULT_QUOTE_TTL_MS);
  getDb()
    .prepare("INSERT INTO job_quotes (id, request_hash, manifest_hash, rate_snapshot_json, estimate_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, input.requestHash, input.manifestHash, JSON.stringify(input.rateSnapshot), JSON.stringify(input.estimate), expiresAt, now);
  return getJobQuote(id)!;
}

export function getJobQuote(id: string): JobQuoteRecord | null {
  const r = getDb().prepare("SELECT * FROM job_quotes WHERE id = ?").get(id) as Record<string, any> | undefined;
  return r ? quoteRow(r) : null;
}

export function quoteIsFresh(quote: JobQuoteRecord, now = Date.now()): boolean {
  return quote.expiresAt > now;
}

/** Fresh quotes only; an expired quote returns null so callers re-estimate (§9 QUOTE_STALE). */
export function getFreshJobQuote(id: string): JobQuoteRecord | null {
  const q = getJobQuote(id);
  return q && quoteIsFresh(q) ? q : null;
}

// ---------------------------------------------------------------- tx re-export convenience

/** Run record writes inside one immediate transaction (used by the I02 admission path). */
export function atomicWrite<T>(fn: () => T): T {
  return tx(fn);
}

/** Recompute and compare a stored manifest hash (restart/replay integrity check). */
export function verifyManifestHash(jobId: string): boolean {
  const p = getJobProvenance(jobId);
  if (!p) return false;
  return manifestSha256(p.manifest.manifest) === p.manifestSha256;
}
