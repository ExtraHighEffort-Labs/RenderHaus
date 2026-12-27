// I10: server-side library queries, lineage, reuse preview and reroll planning.
//
// No cost arithmetic, no settlement, no recommendation. Money values are read from the I07
// ledger/provider_task_costs records exactly as stored; unknown stays unknown (never 0).
// Lineage walks are bounded and cycle-safe; reuse verifies frozen managed bytes and never
// substitutes a current/latest file.

import path from "node:path";
import { newId } from "./ids.js";
import type { TakeNotesDto } from "../shared/take-notes-contracts.js";
import { getAssetSnapshot, verifyAssetSnapshot } from "./asset-store.js";
import { COST_PRECISION_POLICY, microUsdToUsd, type CostEstimate } from "./cost.js";
import { getDb, tx } from "./db.js";
import { fileUrl, getJob, jobFromRow, patchJob, publicJob, type Job, type JobKind } from "./jobs.js";
import { resolveImageRate } from "./images.js";
import { resolveVideoSpec } from "./providers/registry.js";
import {
  getJobProvenance,
  jobKindToOperation,
  MINIMAX_H3_RATE_V1,
  ELEVENLABS_RATE_V1,
  type JobOperation,
  type JobProvenanceRecord,
  type RateSnapshot,
} from "./provenance.js";
import { getDataDir } from "./paths.js";
import { PlanError, stripDeliveryOutputState, type H3Params, type H3Segment } from "./h3plan.js";
import { reestimateH3FromParams, reestimateVoiceFromParams, remapFrozenJobInputs, hashRerollRequest } from "./admission.js";
import { finalizeManifest, type ManifestMediaEntry, type SubmissionManifest } from "./submission-manifest.js";

// ---------------------------------------------------------------- pagination (§3.4/§6)

export type JobSearchQuery = {
  provider?: string;
  status?: string;
  verdict?: string;
  lane?: string;
  kind?: string;
  motionPresetId?: string;
  motionPresetVersion?: number;
  characterId?: string;
  lookRevisionId?: string;
  episodeId?: string;
  slotId?: string;
  q?: string;
  cursor?: string;
  limit?: number;
};

export type GalleryProvenanceSummary = {
  operation: JobOperation;
  rootJobId: string;
  retryOf: string | null;
  motionPresetId: string | null;
  motionPresetVersion: number | null;
  characterId: string | null;
  characterName: string | null;
  lookRevisionId: string | null;
  lookName: string | null;
  lookRevision: number | null;
  compilerVersion: string;
  manifestSha256: string;
  rateVersion: string | null;
};

export type GalleryJobDto = ReturnType<typeof import("./jobs.js").publicJob> & {
  provenance: GalleryProvenanceSummary | null;
  castLooks: CastLookDto[];
  is_current_keeper: boolean;
  review_notes: TakeNotes;
};

export type JobSearchPage = {
  jobs: GalleryJobDto[];
  total: number;
  limit: number;
  next_cursor: string | null;
};

const PROVIDERS = ["minimax", "elevenlabs", "runway", "kling", "google", "xai", "luma", "openai", "bfl", "fal"];
const LANES = ["recast", "generate", "voice", "desk", "image", "lipsync"];
const KINDS = ["h3_generate", "h3_recast", "h3_upscale", "el_tts", "el_sfx", "img_generate", "mp_video", "mp_lipsync"];
const VIDEO_TAKE_KINDS_SQL = "('h3_generate', 'h3_recast', 'h3_upscale', 'mp_video', 'mp_lipsync')";
const VIDEO_TAKE_KINDS: ReadonlySet<JobKind> = new Set(["h3_generate", "h3_recast", "h3_upscale", "mp_video", "mp_lipsync"]);
export function isVideoTakeKind(kind: string): boolean {
  return VIDEO_TAKE_KINDS.has(kind as JobKind);
}
export function isVideoTakeJob(job: { provider: string; kind: string }): boolean {
  return job.provider !== "elevenlabs" && isVideoTakeKind(job.kind);
}
const VERDICTS = ["kept", "killed", "superseded", "none"];
const ACTIVE = ["waiting", "queued", "submitting", "submitted", "processing", "downloading"];
const STATUSES = [...ACTIVE, "succeeded", "failed", "canceled"];

function bad(message: string): never {
  throw new PlanError(message);
}

function validateEnum(value: string | undefined, allowed: readonly string[], field: string): string | undefined {
  if (value == null || value === "") return undefined;
  if (!allowed.includes(value)) bad(`${field} must be one of ${allowed.join(", ")}.`);
  return value;
}

/** Opaque stable cursor: `<created_at>:<id>` (base64url). */
export function encodeJobCursor(createdAt: number, id: string): string {
  return Buffer.from(`${createdAt}:${id}`, "utf8").toString("base64url");
}

export function decodeJobCursor(cursor: string): { createdAt: number; id: string } {
  let text: string;
  try {
    text = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    bad("Invalid cursor.");
  }
  const m = /^(\d{1,20}):(.+)$/.exec(text);
  const createdAt = m ? Number(m[1]) : NaN;
  if (!m || !Number.isSafeInteger(createdAt) || createdAt < 0) bad("Invalid cursor.");
  return { createdAt, id: m![2] };
}

const MAX_PAGE = 100;
const DEFAULT_PAGE = 50;

function filterSql(f: JobSearchQuery): { where: string[]; args: (string | number)[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const provider = validateEnum(f.provider, PROVIDERS, "provider");
  if (provider) (where.push("j.provider = ?"), args.push(provider));
  const lane = validateEnum(f.lane, LANES, "lane");
  if (lane) (where.push("j.lane = ?"), args.push(lane));
  const kind = validateEnum(f.kind, KINDS, "kind");
  if (kind) (where.push("j.kind = ?"), args.push(kind));
  if (f.status === "review") {
    where.push("j.status = 'succeeded' AND j.verdict IS NULL");
  } else {
    const status = validateEnum(f.status, [...STATUSES, "active"], "status");
    if (status === "active") where.push(`j.status IN (${ACTIVE.map(() => "?").join(",")})`), args.push(...ACTIVE);
    else if (status) (where.push("j.status = ?"), args.push(status));
  }
  if (f.verdict === "none") where.push("j.verdict IS NULL");
  else {
    const verdict = validateEnum(f.verdict, VERDICTS, "verdict");
    if (verdict) (where.push("j.verdict = ?"), args.push(verdict));
  }
  if (f.motionPresetId) (where.push("p.motion_preset_id = ?"), args.push(f.motionPresetId));
  if (f.motionPresetVersion != null) {
    if (!Number.isInteger(f.motionPresetVersion) || f.motionPresetVersion < 1) bad("motionPresetVersion must be a positive integer.");
    where.push("p.motion_preset_version = ?");
    args.push(f.motionPresetVersion);
  }
  if (f.characterId) {
    where.push(`(p.character_id = ? OR EXISTS (SELECT 1 FROM job_cast_looks cl WHERE cl.job_id = j.id AND cl.character_id = ?)
      OR (p.job_id IS NULL AND EXISTS (SELECT 1 FROM json_each(j.params, '$.provisionalManifest.manifest.recast.castLooks') cl
        WHERE json_extract(cl.value, '$.characterId') = ?)))`);
    args.push(f.characterId, f.characterId, f.characterId);
  }
  if (f.lookRevisionId) {
    where.push(`(p.look_revision_id = ? OR EXISTS (SELECT 1 FROM job_cast_looks cl WHERE cl.job_id = j.id AND cl.look_revision_id = ?)
      OR (p.job_id IS NULL AND EXISTS (SELECT 1 FROM json_each(j.params, '$.provisionalManifest.manifest.recast.castLooks') cl
        WHERE json_extract(cl.value, '$.lookRevisionId') = ?)))`);
    args.push(f.lookRevisionId, f.lookRevisionId, f.lookRevisionId);
  }
  if (f.episodeId) (where.push("j.episode_id = ?"), args.push(f.episodeId));
  if (f.slotId) (where.push("j.slot_id = ?"), args.push(f.slotId));
  if (f.q && f.q.trim()) {
    const like = `%${f.q.trim().replace(/[%_]/g, (c) => `\\${c}`)}%`;
    where.push("(j.label LIKE ? ESCAPE '\\' OR j.params LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM take_notes n WHERE n.job_id = j.id AND (n.note LIKE ? ESCAPE '\\' OR n.tags_json LIKE ? ESCAPE '\\')))" );
    args.push(like, like, like, like);
  }
  return { where, args };
}

const provenanceSelect = `
  p.operation AS prov_operation, p.root_job_id AS prov_root_job_id, p.retry_of AS prov_retry_of,
  p.motion_preset_id AS prov_motion_preset_id, p.motion_preset_version AS prov_motion_preset_version,
  p.character_id AS prov_character_id, p.look_revision_id AS prov_look_revision_id,
  pc.name AS prov_character_name, pl.display_name AS prov_look_name, pl.revision AS prov_look_revision,
  p.compiler_version AS prov_compiler_version, p.manifest_sha256 AS prov_manifest_sha256,
  p.rate_snapshot_json AS prov_rate_snapshot_json
`;

function provenanceOfRow(r: Record<string, any>): GalleryProvenanceSummary | null {
  if (!r.prov_operation) return null;
  let rateVersion: string | null = null;
  try {
    const snapshot = r.prov_rate_snapshot_json ? JSON.parse(r.prov_rate_snapshot_json) : null;
    rateVersion = typeof snapshot?.version === "string" ? snapshot.version : null;
  } catch {
    rateVersion = null;
  }
  return {
    operation: r.prov_operation,
    rootJobId: r.prov_root_job_id,
    retryOf: r.prov_retry_of ?? null,
    motionPresetId: r.prov_motion_preset_id ?? null,
    motionPresetVersion: r.prov_motion_preset_version ?? null,
    characterId: r.prov_character_id ?? null,
    characterName: r.prov_character_name ?? null,
    lookRevisionId: r.prov_look_revision_id ?? null,
    lookName: r.prov_look_name ?? null,
    lookRevision: r.prov_look_revision ?? null,
    compilerVersion: r.prov_compiler_version,
    manifestSha256: r.prov_manifest_sha256,
    rateVersion,
  };
}

export type CastLookDto = {
  castIndex: number;
  characterId: string;
  characterName: string;
  lookRevisionId: string;
  lookName: string;
  revision: number;
  imageCount: number;
};

/** Names and revision are read from the immutable manifest, never the current look. */
export function castLooksForJob(jobId: string): CastLookDto[] {
  const provenance = getJobProvenance(jobId);
  // Pending voice jobs carry their frozen provisional manifest until provenance is finalized.
  const params = getJob(jobId)?.params as { provisionalManifest?: { manifest: SubmissionManifest } } | undefined;
  const manifest = provenance?.manifest.manifest ?? params?.provisionalManifest?.manifest;
  const looks = manifest?.recast?.castLooks ?? [];
  return looks.map(({ imageSha256s, ...look }) => ({ ...look, imageCount: imageSha256s.length }));
}

/** Stable (created_at DESC, id DESC) parameterized pagination. */
export function searchJobs(f: JobSearchQuery = {}): JobSearchPage {
  const limit = f.limit == null ? DEFAULT_PAGE : f.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) bad(`limit must be an integer from 1 to ${MAX_PAGE}.`);
  const { where, args } = filterSql(f);
  const baseWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const db = getDb();
  const total = (db.prepare(`SELECT COUNT(*) n FROM jobs j LEFT JOIN job_provenance p ON p.job_id = j.id ${baseWhere}`).get(...args) as { n: number }).n;

  const pageWhere = [...where];
  const pageArgs = [...args];
  if (f.cursor) {
    const c = decodeJobCursor(f.cursor);
    pageWhere.push("(j.created_at < ? OR (j.created_at = ? AND j.id < ?))");
    pageArgs.push(c.createdAt, c.createdAt, c.id);
  }
  const sql = `SELECT j.*, ${provenanceSelect}, n.note AS notes_note, n.tags_json AS notes_tags_json,
      n.updated_at AS notes_updated_at
    FROM jobs j LEFT JOIN job_provenance p ON p.job_id = j.id
    LEFT JOIN presets pc ON pc.id = p.character_id
    LEFT JOIN character_looks pl ON pl.id = p.look_revision_id
    LEFT JOIN take_notes n ON n.job_id = j.id
    ${pageWhere.length ? "WHERE " + pageWhere.join(" AND ") : ""}
    ORDER BY j.created_at DESC, j.id DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...pageArgs, limit + 1) as Record<string, any>[];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const slotKeeper = new Map<string, string>();
  for (const row of pageRows) {
    if (!row.slot_id || slotKeeper.has(row.slot_id)) continue;
    const slot = db.prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(row.slot_id) as { kept_job_id: string | null } | undefined;
    if (slot?.kept_job_id) slotKeeper.set(row.slot_id, slot.kept_job_id);
  }
  const jobs = pageRows.map((row) => {
    const job = jobFromRow(row);
    return {
      ...publicJob(job),
      review_notes: notesFromRow(row.notes_note, row.notes_tags_json, row.notes_updated_at),
      provenance: provenanceOfRow(row),
      castLooks: castLooksForJob(job.id),
      is_current_keeper: job.slotId ? slotKeeper.get(job.slotId) === job.id : job.verdict === "kept",
    };
  });
  const last = pageRows[pageRows.length - 1];
  return {
    jobs,
    total,
    limit,
    next_cursor: hasMore && last ? encodeJobCursor(Number(last.created_at), String(last.id)) : null,
  };
}


export type TakeNotes = TakeNotesDto;

export class TakeNotesError extends Error {
  readonly code = "INVALID_TAKE_NOTES";

  constructor(message: string) {
    super(message);
    this.name = "TakeNotesError";
  }
}

export function validateTakeNotes(value: unknown): Pick<TakeNotes, "note" | "tags"> {
  if (!value || typeof value !== "object") throw new TakeNotesError("Provide a note and tags.");
  const { note, tags } = value as Record<string, unknown>;
  if (typeof note !== "string" || [...note].length > 280) {
    throw new TakeNotesError("Note must be at most 280 characters.");
  }
  if (!Array.isArray(tags) || tags.length > 20 || tags.some(
    (tag) => typeof tag !== "string" || !tag.trim() || [...tag].length > 40,
  )) {
    throw new TakeNotesError("Use at most 20 tags, each 1–40 characters.");
  }
  const clean = tags.map((tag: string) => tag.trim());
  if (new Set(clean.map((tag: string) => tag.toLowerCase())).size !== clean.length) {
    throw new TakeNotesError("Tags must be unique.");
  }
  return { note, tags: clean };
}

function notesFromRow(note: string | null, tagsJson: string | null, updatedAt: number | null): TakeNotes {
  return note == null
    ? { note: "", tags: [], updated_at: null }
    : { note, tags: JSON.parse(tagsJson!), updated_at: updatedAt };
}

export function getTakeNotes(jobId: string): TakeNotes {
  const row = getDb().prepare("SELECT note, tags_json, updated_at FROM take_notes WHERE job_id = ?")
    .get(jobId) as { note: string; tags_json: string; updated_at: number } | undefined;
  return notesFromRow(row?.note ?? null, row?.tags_json ?? null, row?.updated_at ?? null);
}

export function saveTakeNotes(jobId: string, value: unknown): TakeNotes {
  const notes = validateTakeNotes(value);
  if (!getJob(jobId)) throw new LineageError("LINEAGE_NOT_FOUND", "Take not found.");
  const updatedAt = Date.now();
  getDb().prepare(`INSERT INTO take_notes (job_id, note, tags_json, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(job_id) DO UPDATE SET note = excluded.note, tags_json = excluded.tags_json,
      updated_at = excluded.updated_at`).run(jobId, notes.note, JSON.stringify(notes.tags), updatedAt);
  return { ...notes, updated_at: updatedAt };
}

// ---------------------------------------------------------------- lineage (§3.4/§6/§5 step 4–5)

export class LineageError extends Error {
  readonly code: string;
  constructor(code: "LINEAGE_CYCLE" | "LINEAGE_NOT_FOUND" | "LINEAGE_TOO_DEEP", message: string) {
    super(message);
    this.code = code;
    this.name = "LineageError";
  }
}

const MAX_FAMILY_NODES = 500;

export type LineageCostDto = {
  estimated_usd: number;
  actual_usd: number | null;
  /** Confirmed debit only; null when usage/evidence is unknown (never 0 as a guess). */
  confirmed_usd: number | null;
  evidence: string | null;
  rate_version: string | null;
  basis: string | null;
  unknown: boolean;
};

export type LineageNodeDto = {
  id: string;
  missing: boolean;
  reason: string | null;
  label: string | null;
  kind: string | null;
  provider: string | null;
  operation: JobOperation | null;
  status: string;
  verdict: "kept" | "killed" | "superseded" | null;
  created_at: number | null;
  parent_id: string | null;
  root_job_id: string | null;
  slot_id: string | null;
  resolution: string | null;
  duration_s: number | null;
  versions: GalleryProvenanceSummary | null;
  identity: { template: string | null; character: string | null; look: string | null };
  legacy: boolean;
  replay_eligible: boolean;
  is_current_keeper: boolean;
  cost: LineageCostDto;
  outputs: {
    main: { url: string; duration_s: number | null } | null;
    poster: { url: string } | null;
    raw: { url: string; segment_index: number; sha256: string | null; duration_s: number | null }[];
  };
};

export type LineageDto = {
  job_id: string;
  root_job_id: string | null;
  keeper_job_id: string | null;
  ancestors: LineageNodeDto[];
  descendants: LineageNodeDto[];
  chain: {
    confirmed_usd: number | null;
    known_jobs: number;
    unknown_jobs: number;
    complete: boolean;
    per_job: { job_id: string; confirmed_usd: number | null; evidence: string | null }[];
  };
  node_count: number;
  truncated: boolean;
  legacy: boolean;
  note: string;
};

function costOf(job: Job): LineageCostDto {
  const db = getDb();
  const ledger = db
    .prepare("SELECT amount_usd, evidence_state, rate_version, basis FROM ledger WHERE job_id = ?")
    .get(job.id) as { amount_usd: number; evidence_state: string | null; rate_version: string | null; basis: string } | undefined;
  const tasks = db
    .prepare("SELECT COUNT(*) n, SUM(CASE WHEN evidence IN ('usage','confirmed_zero') THEN 1 ELSE 0 END) known FROM provider_task_costs WHERE job_id = ?")
    .get(job.id) as { n: number; known: number | null } | undefined;
  const evidence = ledger?.evidence_state ?? (job.actual?.evidence as string | undefined) ?? null;
  let confirmed: number | null = null;
  if (ledger) {
    if (ledger.evidence_state === "usage_calculated" || ledger.evidence_state === "partial" || ledger.evidence_state === "confirmed_zero") confirmed = ledger.amount_usd;
    else if (ledger.evidence_state === null && (tasks?.n ?? 0) === 0) confirmed = null; // unclassified legacy row
    else if (ledger.evidence_state === "legacy_unverified") confirmed = null;
  }
  const unknown = confirmed == null && job.actualUsd != null;
  return {
    estimated_usd: job.estimateUsd,
    actual_usd: job.actualUsd,
    confirmed_usd: confirmed,
    evidence,
    rate_version: ledger?.rate_version ?? (job.actual?.rateBasis?.rateVersion ?? null),
    basis: ledger?.basis ?? job.actual?.basis ?? null,
    unknown,
  };
}

function managedAbs(relativePath: string): string {
  return path.join(getDataDir(), ...relativePath.split("/"));
}

function nodeOf(job: Job, prov: JobProvenanceRecord | null, isCurrentKeeper: boolean): LineageNodeDto {
  const manifest = prov?.manifest.manifest ?? null;
  const cost = costOf(job);
  const main = job.outputs.find((o) => o.role === "main") ?? null;
  const poster = job.outputs.find((o) => o.role === "poster") ?? null;
  const raw: LineageNodeDto["outputs"]["raw"] = [];
  for (const seg of (job.params as H3Params)?.segments ?? []) {
    const record = (seg as H3Segment & { rawOutputMedia?: { relativePath?: string; sha256?: string; durationS?: number | null; bytes?: number } }).rawOutputMedia;
    if (!record?.relativePath) continue;
    try {
      raw.push({ url: fileUrl(managedAbs(record.relativePath)), segment_index: seg.index + 1, sha256: record.sha256 ?? null, duration_s: record.durationS ?? null });
    } catch {
      /* an unresolvable legacy path is simply not exposed */
    }
  }
  return {
    id: job.id,
    missing: false,
    reason: null,
    label: job.label,
    kind: job.kind,
    provider: job.provider,
    operation: prov?.operation ?? jobKindToOperation(job.kind),
    status: job.status,
    verdict: job.verdict,
    created_at: job.createdAt,
    parent_id: job.parentId,
    root_job_id: prov?.rootJobId ?? null,
    slot_id: job.slotId,
    resolution: manifest?.request.resolution ?? ((job.params as H3Params).resolution ?? null),
    duration_s: main?.durationS ?? null,
    versions: prov
      ? {
          operation: prov.operation,
          rootJobId: prov.rootJobId,
          retryOf: prov.retryOf,
          motionPresetId: prov.motionPresetId,
          motionPresetVersion: prov.motionPresetVersion,
          characterId: prov.characterId,
          characterName: manifest?.character?.displayName ?? null,
          lookRevisionId: prov.lookRevisionId,
          lookName: manifest?.look?.displayName ?? null,
          lookRevision: manifest?.look?.revision ?? null,
          compilerVersion: prov.compilerVersion,
          manifestSha256: prov.manifestSha256,
          rateVersion: prov.rateSnapshot?.version ?? null,
        }
      : null,
    identity: {
      template: prov?.motionPresetId ? `${prov.motionPresetId} v${prov.motionPresetVersion ?? "?"}` : null,
      character: prov?.characterId ?? null,
      look: prov?.lookRevisionId ?? null,
    },
    legacy: !prov,
    replay_eligible: !!prov?.manifest,
    is_current_keeper: isCurrentKeeper,
    cost,
    outputs: {
      main: main ? { url: fileUrl(main.path), duration_s: main.durationS } : null,
      poster: poster ? { url: fileUrl(poster.path) } : null,
      raw,
    },
  };
}

function missingNode(id: string, reason: string): LineageNodeDto {
  return {
    id,
    missing: true,
    reason,
    label: null,
    kind: null,
    provider: null,
    operation: null,
    status: "unknown",
    verdict: null,
    created_at: null,
    parent_id: null,
    root_job_id: null,
    slot_id: null,
    resolution: null,
    duration_s: null,
    versions: null,
    identity: { template: null, character: null, look: null },
    legacy: true,
    replay_eligible: false,
    is_current_keeper: false,
    cost: { estimated_usd: 0, actual_usd: null, confirmed_usd: null, evidence: null, rate_version: null, basis: null, unknown: true },
    outputs: { main: null, poster: null, raw: [] },
  };
}

/** Bounded ancestry walk that never loops; a repeated id is an explicit validation error. */
function ancestorsOf(job: Job): { nodes: LineageNodeDto[]; rootId: string | null; legacy: boolean } {
  const nodes: LineageNodeDto[] = [];
  const seen = new Set<string>([job.id]);
  let current = job;
  let rootId: string | null = null;
  let legacy = false;
  for (let depth = 0; depth < MAX_FAMILY_NODES; depth++) {
    const parentId = current.parentId;
    if (!parentId) {
      rootId = current.id;
      break;
    }
    if (seen.has(parentId)) throw new LineageError("LINEAGE_CYCLE", `Lineage cycle detected at ${parentId}; ancestry is invalid.`);
    seen.add(parentId);
    const parent = getJob(parentId);
    if (!parent) {
      nodes.push(missingNode(parentId, "unavailable_ancestor"));
      rootId = null;
      legacy = true;
      break;
    }
    const prov = getJobProvenance(parent.id);
    if (!prov) legacy = true;
    nodes.push(nodeOf(parent, prov, false));
    rootId = prov?.rootJobId ?? null;
    current = parent;
  }
  return { nodes, rootId, legacy };
}

export function jobLineage(jobId: string): LineageDto {
  const job = getJob(jobId);
  if (!job) throw new LineageError("LINEAGE_NOT_FOUND", `No job ${jobId}.`);
  const prov = getJobProvenance(job.id);
  const ancestorResult = ancestorsOf(job);
  const slots = new Set<string>();
  if (job.slotId) slots.add(job.slotId);
  for (const a of ancestorResult.nodes) if (a.slot_id) slots.add(a.slot_id);
  let keeperJobId: string | null = null;
  for (const slotId of slots) {
    const slot = getDb().prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(slotId) as { kept_job_id: string | null } | undefined;
    if (slot?.kept_job_id) {
      keeperJobId = slot.kept_job_id;
      break;
    }
  }

  // Descendants of the requested job, breadth-first, cycle-safe and bounded.
  const descendants: LineageNodeDto[] = [];
  const seen = new Set<string>([job.id]);
  let frontier = [job.id];
  let truncated = false;
  let legacy = ancestorResult.legacy || !prov;
  while (frontier.length) {
    const next: string[] = [];
    for (const id of frontier) {
      const children = getDb().prepare("SELECT id FROM jobs WHERE parent_id = ? ORDER BY created_at, id").all(id) as { id: string }[];
      for (const child of children) {
        if (seen.has(child.id)) throw new LineageError("LINEAGE_CYCLE", `Lineage cycle detected at ${child.id}; ancestry is invalid.`);
        seen.add(child.id);
        if (seen.size > MAX_FAMILY_NODES) {
          truncated = true;
          break;
        }
        const childJob = getJob(child.id);
        if (!childJob) continue;
        const childProv = getJobProvenance(child.id);
        if (!childProv) legacy = true;
        descendants.push(nodeOf(childJob, childProv, keeperJobId === child.id));
        next.push(child.id);
      }
      if (truncated) break;
    }
    if (truncated) break;
    frontier = next;
  }

  const self = nodeOf(job, prov, keeperJobId === job.id);
  const ancestors = ancestorResult.nodes.reverse(); // root → nearest parent
  if (!keeperJobId && job.verdict === "kept") keeperJobId = job.id;
  if (keeperJobId === job.id) self.is_current_keeper = true;
  for (const a of ancestors) a.is_current_keeper = keeperJobId === a.id;
  for (const d of descendants) d.is_current_keeper = keeperJobId === d.id;

  const all = [...ancestors.filter((n) => !n.missing), self, ...descendants];
  if (!keeperJobId) {
    const kept = all.filter((n) => n.verdict === "kept").sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0) || (a.id < b.id ? 1 : -1));
    keeperJobId = kept[0]?.id ?? null;
    for (const n of all) n.is_current_keeper = n.id === keeperJobId;
  }
  const perJob = all.map((n) => ({ job_id: n.id, confirmed_usd: n.cost.confirmed_usd, evidence: n.cost.evidence }));
  const known = perJob.filter((p) => p.confirmed_usd != null);
  const unknownJobs = perJob.length - known.length;
  const chainConfirmed = known.length ? known.reduce((a, p) => a + (p.confirmed_usd ?? 0), 0) : null;

  return {
    job_id: job.id,
    root_job_id: prov?.rootJobId ?? ancestorResult.rootId,
    keeper_job_id: keeperJobId,
    ancestors,
    descendants,
    chain: {
      confirmed_usd: chainConfirmed,
      known_jobs: known.length,
      unknown_jobs: unknownJobs,
      complete: unknownJobs === 0,
      per_job: perJob,
    },
    node_count: ancestors.length + 1 + descendants.length,
    truncated,
    legacy,
    note:
      "Chain confirmed cost sums only debits with usage/known-zero evidence; unknown jobs stay unknown and are never counted as 0. Legacy nodes keep their saved params and are not replay-eligible unless original hashes were established.",
  };
}

// ---------------------------------------------------------------- reuse (§3.4/§6)

export type ReuseMediaDto = {
  role: string;
  kind: string;
  ordinal: number;
  sha256: string;
  bytes: number;
  duration_s: number | null;
  present: boolean;
  url: string | null;
  path: string | null;
  reason: string | null;
};

export type ReuseSetupDto = {
  job_id: string;
  root_job_id: string | null;
  parent_job_id: string | null;
  available: boolean;
  unavailable_reason: string | null;
  legacy: boolean;
  operation: JobOperation;
  provider: string;
  kind: JobKind;
  mode: string | null;
  model: string | null;
  resolution: string | null;
  duration_s: number | null;
  aspect: string | null;
  prompt: string | null;
  template: { id: string; version: number } | null;
  template_request: Record<string, unknown> | null;
  character: { id: string; displayName: string } | null;
  look: { lookRevisionId: string; displayName: string; revision: number; characterId: string } | null;
  script: string | null;
  voice: { jobId: string | null; modelId: string | null; voiceId: string | null; settings: Record<string, unknown> | null; inputCharacters: number | null } | null;
  media: ReuseMediaDto[];
  cast: Array<{ castIndex: number; name: string | null; images: ReuseMediaDto[]; frozenFrom: { lookRevisionId: string; lookName: string; revision: number } | null }>;
  rate: { version: string; sourceUrl: string; checkedAtIsoDate: string } | null;
  legacy_estimate_usd: number;
  note: string;
};

/** Group the verified manifest media using the original cast order and frozen look identity. */
function reuseCast(params: Record<string, any>, manifest: SubmissionManifest | null, media: ReuseMediaDto[]): ReuseSetupDto["cast"] {
  const cast = Array.isArray(params.cast) ? params.cast as Array<{ name?: string; paths?: string[] }> : [];
  const images = media.filter((entry) => entry.role === "reference_image");
  let offset = 0;
  return cast.map((member, castIndex) => {
    const count = member.paths?.length ?? 1;
    const selected = images.slice(offset, offset + count);
    offset += count;
    const look = manifest?.recast?.castLooks?.find((entry) => entry.castIndex === castIndex);
    return {
      castIndex,
      name: member.name ?? null,
      images: selected,
      frozenFrom: look ? { lookRevisionId: look.lookRevisionId, lookName: look.lookName, revision: look.revision } : null,
    };
  });
}

/** Local-only "Reuse setup" preview. Verifies frozen bytes; never probes/creates provider work. */
export async function reuseSetup(jobId: string): Promise<ReuseSetupDto> {
  const job = getJob(jobId);
  if (!job) throw new PlanError(`No job ${jobId}.`);
  const prov = getJobProvenance(job.id);
  const manifest = prov?.manifest.manifest ?? null;
  const params = job.params as Record<string, any>;
  const route = (prov?.routeDecision ?? {}) as Record<string, any>;
  const templateRequest =
    (route.templateRequest as Record<string, unknown> | undefined) ??
    (job.kind === "img_generate"
      ? {
          sheetPreset: params.sheetPreset ?? "single",
          count: params.count ?? 1,
          quality: params.quality ?? "auto",
          background: params.background ?? "auto",
          elementRevisionIds: Array.isArray(params.elementRevisionIds) ? params.elementRevisionIds : [],
        }
      : job.kind === "mp_video" || job.kind === "mp_lipsync"
        ? {
            model: params.model ?? manifest?.model ?? null,
            generateAudio: params.generateAudio,
            bodyControl: params.bodyControl,
            expressionIntensity: params.expressionIntensity,
            elementRevisionIds: Array.isArray(params.elementRevisionIds) ? params.elementRevisionIds : [],
            voiceJobIdForMux: params.voiceJobIdForMux ?? null,
          }
        : null);
  const template = prov?.motionPresetId != null && prov.motionPresetVersion != null ? { id: prov.motionPresetId, version: prov.motionPresetVersion } : null;

  const media: ReuseMediaDto[] = [];
  let missing = 0;
  for (const entry of (manifest?.media ?? []).filter((m: ManifestMediaEntry) => m.role !== "base_video")) {
    const snapshot = getAssetSnapshot(entry.sha256);
    let present = !!snapshot;
    let reason: string | null = snapshot ? null : "Frozen asset is not registered in the managed store.";
    if (snapshot) {
      try {
        await verifyAssetSnapshot(snapshot);
      } catch (e) {
        present = false;
        reason = `Frozen asset failed verification: ${(e as Error).message}`;
      }
    }
    if (!present) missing++;
    media.push({
      role: entry.role,
      kind: entry.kind,
      ordinal: entry.ordinal,
      sha256: entry.sha256,
      bytes: entry.bytes,
      duration_s: entry.probe?.durationS ?? null,
      present,
      url: present && snapshot ? fileUrl(snapshot.path) : null,
      path: present && snapshot ? snapshot.path : null,
      reason,
    });
  }
  const legacy = !prov || !manifest;
  const available = !legacy && missing === 0;
  const unavailableReason = legacy
    ? "This take predates frozen input records, so its original inputs cannot be established. Current or latest files are never substituted."
    : missing > 0
      ? `Original inputs unavailable (${missing} frozen asset${missing === 1 ? "" : "s"} missing or tampered). Current or latest files are never substituted.`
      : null;

  return {
    job_id: job.id,
    root_job_id: prov?.rootJobId ?? null,
    parent_job_id: job.parentId,
    available,
    unavailable_reason: unavailableReason,
    legacy,
    operation: prov?.operation ?? jobKindToOperation(job.kind),
    provider: job.provider,
    kind: job.kind,
    mode: manifest?.mode ?? (typeof params.mode === "string" ? params.mode : null),
    model: manifest?.model ?? (typeof params.model === "string" ? params.model : null),
    resolution: (manifest?.request.resolution ?? params.resolution ?? null) as string | null,
    duration_s: manifest?.request.durationS ?? (typeof params.duration === "number" ? params.duration : null),
    aspect: manifest?.request.ratio ?? (typeof params.ratio === "string" ? params.ratio : typeof params.aspect === "string" ? params.aspect : null),
    prompt:
      typeof params.rawPrompt === "string" && params.rawPrompt.length > 0
        ? params.rawPrompt
        : typeof params.prompt === "string"
          ? params.prompt
          : manifest?.finalPrompt ?? null,
    template,
    template_request: templateRequest,
    character: manifest?.character ?? null,
    look: manifest?.look
      ? { lookRevisionId: manifest.look.lookRevisionId, displayName: manifest.look.displayName, revision: manifest.look.revision, characterId: manifest.look.characterId }
      : null,
    script: manifest?.voice?.script ?? (typeof params.text === "string" ? params.text : null),
    voice: manifest?.voice
      ? {
          jobId: manifest.voice.jobId,
          modelId: manifest.voice.modelId,
          voiceId: manifest.voice.voiceId ?? null,
          settings: (manifest.voice.settings as Record<string, unknown> | null) ?? null,
          inputCharacters: manifest.voice.inputCharacters,
        }
      : null,
    media,
    cast: reuseCast(params, manifest, media),
    rate: prov?.rateSnapshot
      ? { version: prov.rateSnapshot.version, sourceUrl: prov.rateSnapshot.sourceUrl, checkedAtIsoDate: prov.rateSnapshot.checkedAtIsoDate }
      : null,
    legacy_estimate_usd: job.estimateUsd,
    note: available
      ? "Local preview of the frozen setup: no provider call was made. Reroll uses these exact saved inputs at current rates; editing a new form is separate."
      : "Local preview only. Missing or tampered originals block reroll; a new editable setup must be chosen explicitly.",
  };
}

// ---------------------------------------------------------------- reroll planning

export type RerollPlan = {
  job: Job;
  params: Record<string, unknown>;
  manifest: SubmissionManifest;
  manifestHash: string;
  estimate: CostEstimate;
  requestHash: string;
  rateSnapshot: RateSnapshot;
  jobKind: JobKind;
  parentId: string;
  dependsOn: string | null;
  route: "reroll" | "reroll-2k-create";
  originalBase: { jobId: string; operation: JobOperation; resolution: "768P" | "2K" } | null;
  note: string;
};

const RUNTIME_SEGMENT_KEYS = [
  "taskId",
  "output",
  "usage",
  "error",
  "regenMode",
  "sourceChunk",
  "audioSlice",
  "outcome",
  "rawOutputMedia",
  "attemptIndex",
  "sourceTaskRefusal",
  "sourceChunkMedia",
  "audioSliceMedia",
] as const;

function resetSegments(p: H3Params): void {
  for (const seg of p.segments) {
    for (const key of RUNTIME_SEGMENT_KEYS) delete (seg as unknown as Record<string, unknown>)[key];
    seg.status = "pending";
  }
}

/** Walk from a 2K final to its original generation/recast base (bounded, cycle-safe). */
function originalBaseOf(job: Job): Job {
  const seen = new Set<string>([job.id]);
  let current = job;
  for (let depth = 0; depth < MAX_FAMILY_NODES; depth++) {
    if (current.kind !== "h3_upscale") return current;
    const parentId = current.parentId;
    if (!parentId) break;
    if (seen.has(parentId)) throw new LineageError("LINEAGE_CYCLE", `Lineage cycle detected at ${parentId}; ancestry is invalid.`);
    seen.add(parentId);
    const parent = getJob(parentId);
    if (!parent) throw new PlanError(`The original take behind ${job.id} is missing; reroll is blocked and current files are never substituted.`);
    current = parent;
  }
  throw new LineageError("LINEAGE_CYCLE", `The regeneration chain behind ${job.id} could not be resolved.`);
}

/**
 * The single reroll plan used by the free estimate and the paid submit. Saved/frozen inputs are
 * reused exactly; the price is a NEW create at current rates. Rerolling a 2K regeneration is a
 * fresh 2K CREATE from the ORIGINAL base inputs (never another regeneration request).
 */
export async function buildRerollPlan(jobId: string, probeFile: (file: string) => Promise<number>): Promise<RerollPlan> {
  const job = getJob(jobId);
  if (!job) throw new PlanError(`No job ${jobId}.`);
  const requestHash = hashRerollRequest(jobId);

  if (job.kind === "el_sfx") throw new PlanError("Quote a new sound effect in Product Studio.");
  if (job.provider === "elevenlabs") {
    const params = structuredClone(job.params);
    const prov = getJobProvenance(job.id);
    if (!prov?.manifest) throw new PlanError("This voice take predates frozen records, so reroll is unavailable.");
    const estimate = reestimateVoiceFromParams(params as { characters: number; costMultiplier?: number });
    // The reroll is a NEW admission: it captures its own effective-plan basis at the current
    // Settings plan rate instead of inheriting the parent take's captured rate (R16/8b6d269).
    (params as Record<string, unknown>).capturedEffectivePlanRatePer1kCharsMicroUsd = estimate.capturedEffectivePlanRatePer1kCharsMicroUsd;
    return {
      job,
      params,
      manifest: prov.manifest.manifest,
      manifestHash: prov.manifestSha256,
      estimate,
      requestHash,
      rateSnapshot: ELEVENLABS_RATE_V1,
      jobKind: "el_tts",
      parentId: job.id,
      dependsOn: null,
      route: "reroll",
      originalBase: null,
      note: "Voice reroll reuses the frozen script/voice/settings and reserves the same raw characters at current rates.",
    };
  }

  if (job.kind === "img_generate") {
    const prov = getJobProvenance(job.id);
    if (!prov?.manifest) {
      throw new PlanError(
        "This keyframe predates frozen input records; its original inputs were never frozen, so reroll is unavailable.",
      );
    }
    const manifest = structuredClone(prov.manifest.manifest);
    const params = structuredClone(job.params) as Record<string, unknown>;
    delete params.providerConnectionGeneration;
    const verifiedReferencePaths: string[] = [];
    for (const entry of manifest.media) {
      const snap = getAssetSnapshot(entry.sha256);
      if (!snap) {
        throw new PlanError("Original frozen reference image is missing from the managed asset store; reroll is blocked.");
      }
      await verifyAssetSnapshot(snap);
      verifiedReferencePaths.push(snap.path);
    }
    params.referenceImages = verifiedReferencePaths;
    const rate = resolveImageRate(job.provider, String(params.model ?? manifest.model ?? ""));
    const count = Math.max(1, Number(params.count ?? 1));
    const totalMicroUsd = rate.perImageMicroUsd * count;
    const perImageUsd = microUsdToUsd(rate.perImageMicroUsd);
    const totalUsd = microUsdToUsd(totalMicroUsd);
    const estimate: CostEstimate = {
      provider: rate.provider,
      totalUsd,
      totalMicroUsd,
      lines: [
        {
          label: `${rate.model} keyframe${count > 1 ? "s" : ""}`,
          qty: count,
          unit: count === 1 ? "image" : "images",
          rate: perImageUsd,
          usd: totalUsd,
        },
      ],
      units: { kind: "images", value: count },
      notes: [`${rate.provider} ${rate.model} list rate ($${perImageUsd}/image, snapshot ${rate.rateSnapshot.version}).`],
      rateBasis: {
        provider: rate.provider as any,
        rateVersion: rate.rateSnapshot.version,
        sourceUrl: rate.rateSnapshot.sourceUrl,
        checkedAtIsoDate: rate.rateSnapshot.checkedAtIsoDate,
      },
      precisionPolicy: COST_PRECISION_POLICY,
    };
    const { manifest: frozen, manifestSha256: manifestHash } = finalizeManifest(manifest);
    return {
      job,
      params,
      manifest: frozen,
      manifestHash,
      estimate,
      requestHash,
      rateSnapshot: rate.rateSnapshot,
      jobKind: "img_generate",
      parentId: job.id,
      dependsOn: null,
      route: "reroll",
      originalBase: null,
      note: "Keyframe reroll reuses the exact frozen prompt and reference bytes at current image rates.",
    };
  }

  if (job.kind === "mp_video" || job.kind === "mp_lipsync") {
    const prov = getJobProvenance(job.id);
    if (!prov?.manifest) {
      throw new PlanError(
        "This take predates frozen input records; its original inputs were never frozen, so reroll is unavailable.",
      );
    }
    const manifest = structuredClone(prov.manifest.manifest);
    const params = structuredClone(job.params) as Record<string, unknown>;
    for (const key of [
      "remoteSubmitted",
      "acceptedAttemptIndex",
      "falTicket",
      "openAiTaskId",
      "googleOperationName",
      "runwayTaskId",
      "klingTaskId",
      "klingEndpoint",
      "providerConnectionGeneration",
    ]) {
      delete params[key];
    }
    stripDeliveryOutputState(params as unknown as H3Params);

    let firstFrame: string | null = null;
    let lastFrame: string | null = null;
    const referenceImages: string[] = [];
    let sourceVideo: string | null = null;
    let audioPath: string | null = typeof params.audioPath === "string" ? params.audioPath : null;

    for (const entry of manifest.media) {
      const snap = getAssetSnapshot(entry.sha256);
      if (!snap) {
        throw new PlanError(`Original frozen ${entry.role} asset is missing from the managed asset store; reroll is blocked.`);
      }
      await verifyAssetSnapshot(snap);
      if (entry.role === "first_frame") firstFrame = snap.path;
      else if (entry.role === "last_frame") lastFrame = snap.path;
      else if (entry.role === "reference_image") referenceImages.push(snap.path);
      else if (entry.role === "base_video" || entry.role === "reference_video") sourceVideo = snap.path;
      else if (entry.role === "reference_audio") audioPath = snap.path;
    }
    params.firstFrame = firstFrame;
    params.lastFrame = lastFrame;
    params.referenceImages = referenceImages;
    params.sourceVideo = sourceVideo;
    params.audioPath = audioPath;

    const spec = resolveVideoSpec(job.provider, String(params.model ?? manifest.model ?? ""));
    const durationS = Math.max(1, Number(params.duration ?? manifest.request.durationS ?? spec.defaultDuration));
    const totalMicroUsd = spec.perSecondMicroUsd * durationS;
    const rateUsd = microUsdToUsd(spec.perSecondMicroUsd);
    const totalUsd = microUsdToUsd(totalMicroUsd);
    const estimate: CostEstimate = {
      provider: spec.provider,
      totalUsd,
      totalMicroUsd,
      lines: [
        {
          label: spec.label,
          qty: durationS,
          unit: "seconds",
          rate: rateUsd,
          usd: totalUsd,
        },
      ],
      units: { kind: "seconds", value: durationS },
      notes: [`${spec.label} list rate ($${rateUsd}/s, snapshot ${spec.rateSnapshot.version}).`],
      rateBasis: {
        provider: spec.provider as any,
        rateVersion: spec.rateSnapshot.version,
        sourceUrl: spec.rateSnapshot.sourceUrl,
        checkedAtIsoDate: spec.rateSnapshot.checkedAtIsoDate,
      },
      precisionPolicy: COST_PRECISION_POLICY,
    };
    const dep = job.dependsOn ? getJob(job.dependsOn) : null;
    const dependsOn = dep && dep.status !== "succeeded" ? dep.id : null;
    const { manifest: frozen, manifestSha256: manifestHash } = finalizeManifest(manifest);
    return {
      job,
      params,
      manifest: frozen,
      manifestHash,
      estimate,
      requestHash,
      rateSnapshot: spec.rateSnapshot,
      jobKind: job.kind,
      parentId: job.id,
      dependsOn,
      route: "reroll",
      originalBase: null,
      note: "Reroll reuses the exact frozen manifest inputs and prices a complete new render at current rates.",
    };
  }

  const is2kFinal = job.kind === "h3_upscale";
  const source = is2kFinal ? originalBaseOf(job) : job;
  if (source.provider !== "minimax" || (source.kind !== "h3_generate" && source.kind !== "h3_recast")) {
    throw new PlanError("Only H3 video takes can be rerolled.");
  }
  const prov = getJobProvenance(source.id);
  if (!prov?.manifest) {
    throw new PlanError(
      "This take predates frozen input records; its original inputs were never frozen, so reroll is unavailable. Re-create the shot with a new setup instead — current files are never substituted.",
    );
  }
  const params = structuredClone(source.params) as H3Params;
  resetSegments(params);
  // Delivery variants/selection are OUTPUT state owned by the take that created them; a newly
  // planned reroll (or 2K-final reroll from the original base) starts at its own main output.
  stripDeliveryOutputState(params);
  params.warnings = [];
  if (is2kFinal) {
    params.resolution = "2K";
    params.parentJobId = undefined;
  }
  // Reuse the exact frozen bytes (fail closed when missing/tampered).
  await remapFrozenJobInputs(source, params);
  const dep = job.dependsOn ? getJob(job.dependsOn) : null;
  const dependsOn = dep && dep.status !== "succeeded" ? dep.id : null;
  const estimate = await reestimateH3FromParams(params, dependsOn, probeFile);

  let manifest: SubmissionManifest = structuredClone(prov.manifest.manifest);
  if (is2kFinal) {
    if (typeof params.duration === "number") {
      // The 2K create uses the requested/recorded duration exactly as the original.
    }
    manifest = { ...manifest, request: { ...manifest.request, resolution: "2K" } };
  }
  const { manifest: frozen, manifestSha256: manifestHash } = finalizeManifest(manifest);

  return {
    job,
    params,
    manifest: frozen,
    manifestHash,
    estimate,
    requestHash,
    rateSnapshot: MINIMAX_H3_RATE_V1,
    jobKind: source.kind,
    parentId: job.id,
    dependsOn,
    route: is2kFinal ? "reroll-2k-create" : "reroll",
    originalBase: is2kFinal ? { jobId: source.id, operation: prov.operation, resolution: "2K" } : null,
    note: is2kFinal
      ? "Rerolling a 2K regeneration creates a NEW 2K take from the original frozen generation inputs at current rates; no regeneration request or extra voice job is made."
      : "Reroll reuses the exact frozen manifest inputs and prices a complete new create at current rates.",
  };
}


// ---------------------------------------------------------------- keeper (§3.4/§5.1)

export class KeeperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeeperError";
  }
}

function ancestorIds(job: Job): string[] {
  const out: string[] = [];
  const seen = new Set<string>([job.id]);
  let current = job;
  for (let i = 0; i < MAX_FAMILY_NODES; i++) {
    const pid = current.parentId;
    if (!pid) break;
    if (seen.has(pid)) throw new LineageError("LINEAGE_CYCLE", `Lineage cycle detected at ${pid}; verdicts cannot be applied.`);
    seen.add(pid);
    out.push(pid);
    const parent = getJob(pid);
    if (!parent) break;
    current = parent;
  }
  if (current.parentId && !seen.has(current.parentId)) {
    throw new LineageError(
      "LINEAGE_TOO_DEEP",
      `The ancestry of ${job.id} is deeper than the ${MAX_FAMILY_NODES}-node safety bound, so its lineage family cannot be established; the verdict was not applied.`,
    );
  }
  return out;
}

/**
 * The structural family for keeper uniqueness. Known parent_id links are sufficient even when
 * media identity is legacy/unverified: the bounded, cycle-safe walk includes ancestors, the
 * common root (which may be a missing row id) and every sibling/descendant reachable from them.
 * Provenance root_job_id is used as the authoritative root when present. Unrelated roots are
 * never merged, and no manifest/hash/replay identity is fabricated here.
 *
 * When the complete family cannot be established within the safety bound, this FAILS CLOSED
 * instead of returning a truncated family: a partial id set could silently hide the current
 * keeper and leave two keepers in one family. Display lineage stays separately bounded.
 */
function structuralFamily(job: Job): { rootId: string; ids: Set<string> } {
  const failClosed = () =>
    new KeeperError(
      `The lineage family of ${job.id} exceeds the ${MAX_FAMILY_NODES}-node safety bound, so one-keeper uniqueness cannot be verified. ` +
        `Split the takes into slots or explicitly clear the existing keeper first; nothing was changed.`,
    );
  const provRoot = getJobProvenance(job.id)?.rootJobId ?? null;
  const ancestry = ancestorIds(job); // nearest → root; includes a missing parent id
  const structuralRoot = ancestry.length ? ancestry[ancestry.length - 1] : job.id;
  const rootId = provRoot ?? structuralRoot;
  const ids = new Set<string>([job.id, ...ancestry, rootId]);
  const visited = new Set<string>(ids);
  let frontier = [...ids];
  const db = getDb();
  for (let depth = 0; depth < MAX_FAMILY_NODES && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      const children = db.prepare("SELECT id FROM jobs WHERE parent_id = ?").all(id) as { id: string }[];
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        ids.add(child.id);
        next.push(child.id);
        if (ids.size >= MAX_FAMILY_NODES) throw failClosed();
      }
    }
    frontier = next;
  }
  if (frontier.length) throw failClosed();
  return { rootId, ids };
}

/**
 * A replaced keeper is only marked "superseded" when it is the 768 preview ancestor being
 * finalized by a kept 2K regeneration. Any other take in the family is simply cleared, so a
 * reroll sibling never turns into a second keeper or a misleading preview.
 */
function isPreviewAncestorOf(otherId: string, job: Job, ancestors: Set<string>): boolean {
  if (job.kind !== "h3_upscale" || !ancestors.has(otherId)) return false;
  const other = getJob(otherId);
  return !!other && other.kind !== "h3_upscale";
}

/**
 * Apply a verdict in one SQLite transaction. Exactly one current kept VIDEO per slot/lineage:
 * a replaced keeper is cleared, unless it is the preview ancestor of the new keeper (then it is
 * superseded, never a second keeper). A voice job may be kept for the Voice picker but never
 * becomes slots.kept_job_id and never clears a video keeper. No amount is altered.
 */
function applyVerdictInTransaction(jobId: string, verdict: "kept" | "killed" | "superseded" | null): Job {
    const job = getJob(jobId);
    if (!job) throw new KeeperError(`No job ${jobId}.`);
    if (verdict && job.status !== "succeeded") throw new KeeperError("Only finished takes can be kept or killed.");

    if (!isVideoTakeJob(job)) {
      // Voice and keyframe verdicts stay in their own lanes; slots/video keepers are untouched.
      return patchJob(job.id, { verdict }, verdict ? `Marked ${verdict}` : "Verdict cleared");
    }

    const db = getDb();
    if (verdict === "kept") {
      const ancestors = new Set(ancestorIds(job));
      const slot = job.slotId ? (db.prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(job.slotId) as { kept_job_id: string | null } | undefined) : undefined;
      const previousKeeper = slot?.kept_job_id && slot.kept_job_id !== job.id ? slot.kept_job_id : null;
      if (previousKeeper) {
        const prev = getJob(previousKeeper);
        if (prev && isVideoTakeJob(prev)) {
          if (isPreviewAncestorOf(prev.id, job, ancestors)) patchJob(prev.id, { verdict: "superseded" }, `Superseded by kept final ${job.id}`);
          else patchJob(prev.id, { verdict: null }, `Keeper replaced by ${job.id}`);
        }
      }
      // One current keeper per slot, even when legacy records have no provenance root.
      if (job.slotId) {
        const siblings = db
          .prepare(`SELECT id FROM jobs WHERE slot_id = ? AND provider != 'elevenlabs' AND kind IN ${VIDEO_TAKE_KINDS_SQL} AND verdict = 'kept' AND id != ?`)
          .all(job.slotId, job.id) as { id: string }[];
        for (const other of siblings) {
          if (isPreviewAncestorOf(other.id, job, ancestors)) patchJob(other.id, { verdict: "superseded" }, `Superseded by kept final ${job.id}`);
          else patchJob(other.id, { verdict: null }, `Slot keeper moved to ${job.id}`);
        }
      }
      // One current keeper per lineage family. Structural parent_id links are enough even when the
      // records/media are legacy; unrelated roots stay untouched.
      const { rootId, ids } = structuralFamily(job);
      const familyIds = [...ids].filter((id) => id !== job.id);
      const placeholders = familyIds.map(() => "?").join(",");
      const family = (
        placeholders
          ? db
              .prepare(
                `SELECT j.id FROM jobs j LEFT JOIN job_provenance p ON p.job_id = j.id
                 WHERE j.provider != 'elevenlabs' AND j.kind IN ${VIDEO_TAKE_KINDS_SQL} AND j.verdict = 'kept' AND j.id != ?
                   AND (j.id IN (${placeholders}) OR p.root_job_id = ?)`,
              )
              .all(job.id, ...familyIds, rootId)
          : db
              .prepare(
                `SELECT j.id FROM jobs j LEFT JOIN job_provenance p ON p.job_id = j.id
                 WHERE j.provider != 'elevenlabs' AND j.kind IN ${VIDEO_TAKE_KINDS_SQL} AND j.verdict = 'kept' AND j.id != ? AND p.root_job_id = ?`,
              )
              .all(job.id, rootId)
      ) as { id: string }[];
      for (const other of family) {
        if (isPreviewAncestorOf(other.id, job, ancestors)) {
          patchJob(other.id, { verdict: "superseded" }, `Superseded by kept final ${job.id}`);
        } else if (!previousKeeper || previousKeeper !== other.id) {
          patchJob(other.id, { verdict: null }, `Lineage keeper moved to ${job.id}`);
        }
      }
      // A kept 2K final marks its own preview ancestor superseded (existing semantics).
      if (job.kind === "h3_upscale" && job.parentId) {
        const parent = getJob(job.parentId);
        if (parent && parent.provider === "minimax" && parent.verdict !== "killed" && parent.verdict !== "superseded") {
          patchJob(parent.id, { verdict: "superseded" }, `Superseded by 2K final ${job.id}`);
        }
      }
      const kept = patchJob(job.id, { verdict: "kept" }, "Marked kept");
      if (job.slotId) db.prepare("UPDATE slots SET kept_job_id = ?, updated_at = ? WHERE id = ?").run(job.id, Date.now(), job.slotId);
      return kept;
    }

    const updated = patchJob(job.id, { verdict }, verdict ? `Marked ${verdict}` : "Verdict cleared");
    if (job.slotId) {
      const slot = db.prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(job.slotId) as { kept_job_id: string | null } | undefined;
      if (slot?.kept_job_id === job.id) db.prepare("UPDATE slots SET kept_job_id = NULL, updated_at = ? WHERE id = ?").run(Date.now(), job.slotId);
    }
    return updated;
}

export function applyVerdict(jobId: string, verdict: "kept" | "killed" | "superseded" | null): Job {
  return applyVerdictWithUndo(jobId, verdict).job;
}

type VerdictState = { keeper: string | null; verdicts: Record<string, string | null> };
type VerdictPlan = { prior: VerdictState; applied: VerdictState };
const UNDO_WINDOW_MS = 10 * 60 * 1000;

function verdictSnapshot(slotId: string): VerdictState {
  const db = getDb();
  const slot = db.prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(slotId) as { kept_job_id: string | null } | undefined;
  if (!slot) throw new KeeperError("Slot no longer exists.");
  const rows = db.prepare("SELECT id, verdict FROM jobs ORDER BY id").all() as { id: string; verdict: string | null }[];
  return { keeper: slot.kept_job_id, verdicts: Object.fromEntries(rows.map((row) => [row.id, row.verdict])) };
}

/** Simulate the same verdict code under a savepoint, including lineage and preview rules. */
function planSlotKeep(jobId: string, slotId: string): VerdictPlan {
  const job = getJob(jobId);
  if (!job || job.slotId !== slotId || !isVideoTakeJob(job)) throw new KeeperError("The take is not a video in this slot.");
  const db = getDb();
  const before = verdictSnapshot(slotId);
  db.exec("SAVEPOINT preview_keep");
  let after: VerdictState;
  try {
    applyVerdictInTransaction(jobId, "kept");
    after = verdictSnapshot(slotId);
  } finally {
    db.exec("ROLLBACK TO preview_keep; RELEASE preview_keep");
  }
  const ids = Object.keys(after.verdicts).filter((id) => before.verdicts[id] !== after.verdicts[id]);
  // Include the target even for a repeated keep, so the comparison covers its verdict.
  if (!ids.includes(jobId)) ids.push(jobId);
  const select = (state: VerdictState): VerdictState => ({ keeper: state.keeper, verdicts: Object.fromEntries(ids.sort().map((id) => [id, state.verdicts[id]])) });
  return { prior: select(before), applied: select(after) };
}

export function previewSlotKeep(slotId: string, jobId: string): VerdictPlan {
  return tx(() => planSlotKeep(jobId, slotId));
}

/** All slot keeps use the ordinary verdict transaction and record its reversible changes. */
export function applyVerdictWithUndo(
  jobId: string, verdict: "kept" | "killed" | "superseded" | null,
  reviewed?: { slotId: string; plan: VerdictPlan },
): { job: Job; undoId: string | null } {
  return tx(() => {
    const existing = getJob(jobId);
    const slotId = existing && isVideoTakeJob(existing) && verdict === "kept" ? existing.slotId : null;
    const slotExists = slotId && getDb().prepare("SELECT id FROM slots WHERE id = ?").get(slotId);
    if (reviewed && (!slotExists || slotId !== reviewed.slotId)) throw new KeeperError("The take is not a video in this slot.");
    if (!slotId || !slotExists) return { job: applyVerdictInTransaction(jobId, verdict), undoId: null };
    const plan = planSlotKeep(jobId, slotId);
    if (reviewed && JSON.stringify(plan) !== JSON.stringify(reviewed.plan)) throw new KeeperError("The keeper or affected verdicts changed. Review the keep again.");
    const job = applyVerdictInTransaction(jobId, verdict);
    if (JSON.stringify(plan.prior) === JSON.stringify(plan.applied)) return { job, undoId: null };
    const undoId = newId("undo");
    getDb().prepare("INSERT INTO verdict_undo (id, slot_id, created_at, prior_json, applied_json) VALUES (?, ?, ?, ?, ?)")
      .run(undoId, slotId, Date.now(), JSON.stringify(plan.prior), JSON.stringify(plan.applied));
    return { job, undoId };
  });
}

export function keepSlotTake(slotId: string, jobId: string, expected: VerdictPlan): { job: Job; undoId: string | null } {
  return applyVerdictWithUndo(jobId, "kept", { slotId, plan: expected });
}

function matchesVerdictState(current: VerdictState, applied: VerdictState): boolean {
  return current.keeper === applied.keeper && Object.entries(applied.verdicts)
    .every(([id, value]) => id in current.verdicts && current.verdicts[id] === value);
}

export function latestVerdictUndo(slotId: string): { id: string; expiresAt: number } | null {
  const rows = getDb().prepare("SELECT id, created_at, applied_json FROM verdict_undo WHERE slot_id = ? AND used_at IS NULL AND created_at > ? ORDER BY created_at DESC, rowid DESC")
    .all(slotId, Date.now() - UNDO_WINDOW_MS) as { id: string; created_at: number; applied_json: string }[];
  if (!rows.length) return null;
  const current = verdictSnapshot(slotId);
  const row = rows.find((item) => matchesVerdictState(current, JSON.parse(item.applied_json) as VerdictState));
  return row ? { id: row.id, expiresAt: row.created_at + UNDO_WINDOW_MS } : null;
}

export function undoSlotVerdict(slotId: string, undoId: string): void {
  tx(() => {
    const db = getDb();
    const row = db.prepare("SELECT * FROM verdict_undo WHERE id = ? AND slot_id = ?").get(undoId, slotId) as { created_at: number; used_at: number | null; prior_json: string; applied_json: string } | undefined;
    if (!row) throw new KeeperError("Undo record not found for this slot.");
    if (row.used_at != null) throw new KeeperError("This undo has already been used.");
    if (Date.now() - row.created_at >= UNDO_WINDOW_MS) throw new KeeperError("The undo window has expired.");
    const prior = JSON.parse(row.prior_json) as VerdictState;
    const applied = JSON.parse(row.applied_json) as VerdictState;
    const current = verdictSnapshot(slotId);
    if (!matchesVerdictState(current, applied)) {
      throw new KeeperError("The slot keeper or an affected verdict changed since this keep; undo was not applied.");
    }
    for (const [id, verdict] of Object.entries(prior.verdicts)) {
      patchJob(id, { verdict: verdict as Job["verdict"] }, "Keep undone");
    }
    db.prepare("UPDATE slots SET kept_job_id = ?, updated_at = ? WHERE id = ?").run(prior.keeper, Date.now(), slotId);
    db.prepare("UPDATE verdict_undo SET used_at = ? WHERE id = ?").run(Date.now(), undoId);
  });
}
