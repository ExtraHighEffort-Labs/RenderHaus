import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { paths, ensureDirs } from "./paths.js";

// One SQLite file shared by the dashboard server and the MCP server (WAL + busy timeout
// so both processes can read and write concurrently).

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,              -- minimax | elevenlabs
    kind TEXT NOT NULL,                  -- h3_generate | h3_recast | h3_upscale | el_tts
    lane TEXT NOT NULL,                  -- recast | generate | voice | desk
    label TEXT,
    status TEXT NOT NULL,                -- waiting | queued | submitting | submitted | processing | downloading | succeeded | failed | canceled
    params TEXT NOT NULL,                -- JSON, local paths + request options (never secrets)
    estimate TEXT NOT NULL,              -- JSON cost breakdown computed before submit
    estimate_usd REAL NOT NULL,
    actual TEXT,                         -- JSON cost breakdown after completion
    actual_usd REAL,
    provider_task_id TEXT,
    provider_meta TEXT,                  -- JSON, last sanitized provider response
    outputs TEXT NOT NULL DEFAULT '[]',  -- JSON [{path,name,kind,mime,bytes,duration_s}]
    depends_on TEXT,                     -- job id whose output this job consumes (voice -> video)
    parent_id TEXT,                      -- e.g. the 768P take an upscale/2K job came from
    verdict TEXT,                        -- NULL | kept | killed
    episode_id TEXT,
    slot_id TEXT,
    source TEXT NOT NULL,                -- dashboard | mcp
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT,
    lease_until INTEGER,
    created_at INTEGER NOT NULL,
    submitted_at INTEGER,
    completed_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX jobs_status ON jobs(status, next_run_at);
  CREATE INDEX jobs_lane ON jobs(lane, created_at);
  CREATE INDEX jobs_slot ON jobs(slot_id);

  CREATE TABLE job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    status TEXT NOT NULL,
    message TEXT
  );
  CREATE INDEX job_events_job ON job_events(job_id, id);

  -- One spend ledger across both providers. One row per settled job (actual cost).
  CREATE TABLE ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    amount_usd REAL NOT NULL,
    units_kind TEXT,                     -- seconds | characters
    units REAL,
    basis TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE voices (
    voice_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT,
    description TEXT,
    labels TEXT,
    preview_url TEXT,
    cached_at INTEGER NOT NULL
  );

  -- Cache of local files already uploaded to a provider (sha256 -> provider file id).
  CREATE TABLE provider_files (
    sha256 TEXT NOT NULL,
    provider TEXT NOT NULL,
    purpose TEXT NOT NULL,
    file_id TEXT NOT NULL,
    meta TEXT,
    uploaded_at INTEGER NOT NULL,
    PRIMARY KEY (sha256, provider, purpose)
  );

  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,                  -- video | image | audio
    bytes INTEGER NOT NULL,
    meta TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    role TEXT,                           -- anchor | reporter | guest ...
    voice_id TEXT,
    voice_name TEXT,
    ref_images TEXT NOT NULL DEFAULT '[]',
    look_prompt TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE episodes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    air_date TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE slots (
    id TEXT PRIMARY KEY,
    episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    preset_id TEXT,
    script TEXT NOT NULL DEFAULT '',
    citation TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    video_mode TEXT NOT NULL DEFAULT 'ref2va',  -- ref2va | recast
    source_video TEXT,
    voice_job_id TEXT,
    video_job_id TEXT,
    kept_job_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX slots_episode ON slots(episode_id, position);
  `,

  // I01 (higgsfield build spec §5): immutable job records. Additive only — the original
  // migration above is never rewritten. All timestamps are epoch milliseconds; money in the
  // new tables is integer micro-USD (1 USD = 1,000,000 units). Legacy REAL amount_usd rows
  // are labeled legacy_unverified, never recomputed.
  `
  -- §5 motion_presets: versioned camera templates. Composite PK; released rows are immutable
  -- (no update path exists — changing text/defaults must insert version + 1). Seeded by the
  -- catalog module (I03), not by the migration.
  CREATE TABLE motion_presets (
    id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1),
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    template_text TEXT NOT NULL,
    defaults_json TEXT NOT NULL,
    field_schema_json TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (id, version)
  );

  -- §5 asset_blobs: content-addressed managed bytes. One canonical relative path per digest;
  -- original filenames are display metadata only. Byte copying arrives in I05.
  CREATE TABLE asset_blobs (
    sha256 TEXT PRIMARY KEY,
    relative_path TEXT NOT NULL UNIQUE,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    media_kind TEXT NOT NULL,              -- image | video | audio
    validated_meta_json TEXT,
    validated_at INTEGER,
    created_at INTEGER NOT NULL
  );

  -- §5 character_looks: immutable character look revisions once locked.
  CREATE TABLE character_looks (
    id TEXT PRIMARY KEY,
    character_id TEXT NOT NULL REFERENCES presets(id),
    look_key TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    display_name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'locked', 'archived')),
    ordered_assets_json TEXT NOT NULL DEFAULT '[]',  -- [{assetSha256,displayName,ordinal,viewKind?}] contiguous 1..n
    continuity_notes TEXT NOT NULL DEFAULT '',
    visual_look TEXT,
    voice_config_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    locked_at INTEGER,
    UNIQUE (character_id, look_key, revision)
  );
  CREATE INDEX character_looks_character ON character_looks(character_id, state, revision);

  -- §5 presets additions: legacy fields stay the compatibility projection of the default look.
  ALTER TABLE presets ADD COLUMN default_look_id TEXT REFERENCES character_looks(id);
  ALTER TABLE presets ADD COLUMN archived_at INTEGER;

  -- §5 job_provenance: one frozen provenance/manifest record per job. Immutable after insert.
  CREATE TABLE job_provenance (
    job_id TEXT PRIMARY KEY REFERENCES jobs(id),
    operation TEXT NOT NULL CHECK (operation IN ('generate', 'recast', 'reroll', 'regenerate', 'voice')),
    root_job_id TEXT NOT NULL,
    retry_of TEXT,
    motion_preset_id TEXT,
    motion_preset_version INTEGER,
    character_id TEXT REFERENCES presets(id),
    look_revision_id TEXT REFERENCES character_looks(id),
    frozen_slot_json TEXT,
    compiler_version TEXT NOT NULL,
    request_manifest_json TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL,
    rate_snapshot_json TEXT NOT NULL,
    route_decision_json TEXT,
    quality_review_json TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (motion_preset_id, motion_preset_version) REFERENCES motion_presets(id, version)
  );
  CREATE INDEX job_provenance_motion ON job_provenance(motion_preset_id, motion_preset_version);
  CREATE INDEX job_provenance_character ON job_provenance(character_id, look_revision_id);
  CREATE INDEX job_provenance_root ON job_provenance(root_job_id);

  -- §5 provider_task_costs: per provider task (job, segment, attempt). Charged attempts are
  -- never deleted; unknown outcomes stay until reconciled.
  CREATE TABLE provider_task_costs (
    job_id TEXT NOT NULL REFERENCES jobs(id),
    segment_index INTEGER NOT NULL CHECK (segment_index >= 1),
    attempt_index INTEGER NOT NULL CHECK (attempt_index >= 1),
    provider_task_id TEXT,
    operation TEXT NOT NULL CHECK (operation IN ('generate', 'recast', 'reroll', 'regenerate', 'voice')),
    state TEXT NOT NULL CHECK (state IN ('prepared', 'submitting', 'accepted', 'terminal', 'unknown', 'rejected')),
    input_manifest_sha256 TEXT,
    reported_usage_json TEXT,
    calculated_microusd INTEGER CHECK (calculated_microusd IS NULL OR calculated_microusd >= 0),
    evidence TEXT NOT NULL DEFAULT 'unknown' CHECK (evidence IN ('usage', 'request_estimate', 'confirmed_zero', 'unknown')),
    request_id TEXT,
    submitted_at INTEGER,
    reconciled_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (job_id, segment_index, attempt_index)
  );
  CREATE INDEX provider_task_costs_task ON provider_task_costs(provider_task_id, job_id);

  -- §5 budget_reservations: unresolved spend held against the caps. Unknown outcomes keep
  -- their reservation even after the job is failed.
  CREATE TABLE budget_reservations (
    job_id TEXT PRIMARY KEY REFERENCES jobs(id),
    original_quote_microusd INTEGER NOT NULL CHECK (original_quote_microusd >= 0),
    remaining_microusd INTEGER NOT NULL CHECK (remaining_microusd >= 0),
    input_characters INTEGER NOT NULL DEFAULT 0 CHECK (input_characters >= 0),
    character_state TEXT NOT NULL DEFAULT 'reserved' CHECK (character_state IN ('reserved', 'submitted', 'released')),
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'released')),
    reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX budget_reservations_active ON budget_reservations(character_state, updated_at) WHERE state = 'open';

  -- §5 submission_operations: client idempotency keys, persisted before async dispatch.
  -- released_at marks a definitively rejected/failed operation (§5.1) so an explicit retry
  -- may open a new one; the partial unique index below otherwise allows at most one
  -- not-yet-released regeneration per parent.
  CREATE TABLE submission_operations (
    id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('generate', 'recast', 'reroll', 'regenerate', 'voice')),
    parent_job_id TEXT,
    job_id TEXT UNIQUE,
    released_at INTEGER,
    released_reason TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX submission_operations_one_regen_per_parent
    ON submission_operations(parent_job_id) WHERE kind = 'regenerate' AND released_at IS NULL;

  -- §6 job_quotes: short-lived quotes. Quotes contain no keys and are not reservations;
  -- expired quotes are re-estimated rather than deleted.
  CREATE TABLE job_quotes (
    id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    rate_snapshot_json TEXT NOT NULL,
    estimate_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX job_quotes_expiry ON job_quotes(expires_at);

  -- §5 slots additions: existing slots stay Custom (motion_preset_id NULL) with their
  -- script/citation/notes untouched.
  ALTER TABLE slots ADD COLUMN motion_preset_id TEXT;
  ALTER TABLE slots ADD COLUMN motion_preset_version INTEGER;
  ALTER TABLE slots ADD COLUMN look_revision_id TEXT REFERENCES character_looks(id);
  ALTER TABLE slots ADD COLUMN shot_fields_json TEXT;
  ALTER TABLE slots ADD COLUMN duration_mode TEXT NOT NULL DEFAULT 'auto' CHECK (duration_mode IN ('auto', 'explicit'));
  ALTER TABLE slots ADD COLUMN requested_duration INTEGER;
  ALTER TABLE slots ADD COLUMN requested_aspect TEXT NOT NULL DEFAULT '9:16';
  ALTER TABLE slots ADD COLUMN resolution_policy TEXT NOT NULL DEFAULT 'preview_first' CHECK (resolution_policy IN ('preview_first', 'direct_2k'));
  ALTER TABLE slots ADD COLUMN target_resolution TEXT NOT NULL DEFAULT '2K' CHECK (target_resolution IN ('768P', '2K'));
  CREATE INDEX slots_motion ON slots(motion_preset_id, motion_preset_version);
  CREATE INDEX slots_look ON slots(look_revision_id);

  -- §5 ledger additions: legacy rows are labeled below, not recalculated. New rows written
  -- before the full settlement wiring (I07) leave the columns NULL rather than inventing
  -- evidence.
  ALTER TABLE ledger ADD COLUMN rate_version TEXT;
  ALTER TABLE ledger ADD COLUMN evidence_state TEXT CHECK (evidence_state IN ('usage_calculated', 'confirmed_zero', 'partial', 'legacy_unverified'));
  ALTER TABLE ledger ADD COLUMN attribution_json TEXT;
  UPDATE ledger SET evidence_state = 'legacy_unverified' WHERE evidence_state IS NULL;
  `,

  // I06c (§3.2): character-level voice defaults keyed by resolved model id —
  // {[modelId]: {stability?: number|null, similarity_boost?: number|null}}. Additive only;
  // prior migrations are never edited and no second character table exists. Legacy rows read
  // '{}' (provider defaults); a missing model entry or explicit null clears the override.
  `
  ALTER TABLE presets ADD COLUMN voice_settings_by_model_json TEXT NOT NULL DEFAULT '{}';
  `,

  // I09C (§5.1/§8.3/§9): immutable reconciliation audit. The existing job_events log stays the
  // primary activity timeline; this table adds structured, queryable evidence for read-only
  // provider verification, atomic task attachment and operator-recorded no-charge closures.
  // `dedupe_key` makes duplicate manual closures idempotent without touching the job, ledger,
  // attempts or reservation twice. Rows are append-only (no update/delete helper exists).
  `
  CREATE TABLE reconciliation_events (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id),
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('verify', 'attach', 'recovery', 'manual_zero')),
    outcome TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('minimax', 'elevenlabs')),
    provider_task_id TEXT,
    billing_reference TEXT,
    reason TEXT,
    actor TEXT NOT NULL,
    amount_before_microusd INTEGER CHECK (amount_before_microusd IS NULL OR amount_before_microusd >= 0),
    amount_released_microusd INTEGER CHECK (amount_released_microusd IS NULL OR amount_released_microusd >= 0),
    characters_before INTEGER CHECK (characters_before IS NULL OR characters_before >= 0),
    characters_released INTEGER CHECK (characters_released IS NULL OR characters_released >= 0),
    known_charge_microusd INTEGER CHECK (known_charge_microusd IS NULL OR known_charge_microusd >= 0),
    evidence_json TEXT,
    dedupe_key TEXT UNIQUE
  );
  CREATE INDEX reconciliation_events_job ON reconciliation_events(job_id, at);
  `,
  `
  CREATE TABLE episode_captions (
    slot_id TEXT NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    cues_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (slot_id, job_id)
  );
  `,
  `
  CREATE TABLE ops_boots (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL);
  CREATE TABLE ops_heartbeat (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `,
  // Immutable recast cast look references, alongside the job's provenance.
  `
  CREATE TABLE job_cast_looks (
    job_id TEXT NOT NULL REFERENCES jobs(id),
    cast_index INTEGER NOT NULL,
    character_id TEXT NOT NULL REFERENCES presets(id),
    look_revision_id TEXT NOT NULL REFERENCES character_looks(id),
    asset_sha256s_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (job_id, cast_index)
  );
  CREATE INDEX job_cast_looks_character_look ON job_cast_looks(character_id, look_revision_id);
  `,
  `
  CREATE TABLE take_notes (
    job_id TEXT PRIMARY KEY REFERENCES jobs(id),
    note TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE production_batches (
    id TEXT PRIMARY KEY, episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    cap_microusd INTEGER, state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX production_batches_episode ON production_batches(episode_id, created_at DESC);
  CREATE TABLE production_batch_items (
    batch_id TEXT NOT NULL REFERENCES production_batches(id) ON DELETE CASCADE, slot_id TEXT NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, quote_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
    estimate_json TEXT NOT NULL, exposure_microusd INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL, voice_job_id TEXT, video_job_id TEXT, reason TEXT, fresh_estimate_json TEXT,
    PRIMARY KEY(batch_id, slot_id)
  );
  `,
  // Undo records retain only verdict and slot keeper state, never provider or cost data.
  `
  CREATE TABLE verdict_undo (
    id TEXT PRIMARY KEY, slot_id TEXT NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL, prior_json TEXT NOT NULL, applied_json TEXT NOT NULL, used_at INTEGER
  );
  CREATE INDEX verdict_undo_slot ON verdict_undo(slot_id, created_at DESC);
  `,
  // Phase 1 finishing: ElevenLabs word-level alignments keyed by verified audio SHA-256,
  // and non-destructive per-take trim handles for episode rough cuts.
  `
  CREATE TABLE voice_alignments (
    audio_sha256 TEXT PRIMARY KEY,
    alignment_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE take_trims (
    slot_id TEXT NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    in_s REAL NOT NULL CHECK (in_s >= 0),
    out_s REAL NOT NULL CHECK (out_s > in_s),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (slot_id, job_id)
  );
  `,
  // Phase 2 DoP Camera & Optical Control Engine: custom user-saved DoP rig setups + slot optics.
  `
  ALTER TABLE slots ADD COLUMN dop_optics_json TEXT;
  CREATE TABLE custom_dop_presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    motion_preset_id TEXT NOT NULL,
    motion_preset_version INTEGER NOT NULL DEFAULT 1,
    optics_json TEXT NOT NULL DEFAULT '{}',
    fields_json TEXT NOT NULL DEFAULT '{}',
    aspect TEXT NOT NULL DEFAULT '16:9',
    duration INTEGER NOT NULL DEFAULT 8,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,

  // Phase 3: Universal Elements Vault (Locations, Props, Style / HEX Palettes) with
  // immutable draft -> lock -> fork revisions + slot element attachment.
  `
  CREATE TABLE studio_elements (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('location', 'prop', 'style')),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    default_revision_id TEXT,
    archived_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX studio_elements_kind ON studio_elements(kind, archived_at);

  CREATE TABLE studio_element_revisions (
    id TEXT PRIMARY KEY,
    element_id TEXT NOT NULL REFERENCES studio_elements(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    display_name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'locked', 'archived')),
    ordered_assets_json TEXT NOT NULL DEFAULT '[]',
    hex_palette_json TEXT NOT NULL DEFAULT '[]',
    continuity_notes TEXT NOT NULL DEFAULT '',
    visual_style TEXT,
    locked_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (element_id, revision)
  );
  CREATE INDEX studio_element_revisions_el ON studio_element_revisions(element_id, state, revision);

  ALTER TABLE slots ADD COLUMN element_revision_ids_json TEXT;
  `,
  `
  CREATE TABLE shows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    format TEXT NOT NULL DEFAULT 'general' CHECK (format IN ('news', 'cinema', 'ad', 'music_video', 'general')),
    description TEXT NOT NULL DEFAULT '',
    require_citations INTEGER NOT NULL DEFAULT 1,
    default_aspect TEXT NOT NULL DEFAULT '16:9',
    show_package_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX shows_updated ON shows(updated_at DESC);

  ALTER TABLE episodes ADD COLUMN show_id TEXT REFERENCES shows(id) ON DELETE SET NULL;
  ALTER TABLE episodes ADD COLUMN require_citations INTEGER NOT NULL DEFAULT 1;

  CREATE TABLE reconciliation_events_v2 (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id),
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('verify', 'attach', 'recovery', 'manual_zero')),
    outcome TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('minimax', 'elevenlabs', 'fal', 'openai', 'bfl', 'google')),
    provider_task_id TEXT,
    billing_reference TEXT,
    reason TEXT,
    actor TEXT NOT NULL,
    amount_before_microusd INTEGER CHECK (amount_before_microusd IS NULL OR amount_before_microusd >= 0),
    amount_released_microusd INTEGER CHECK (amount_released_microusd IS NULL OR amount_released_microusd >= 0),
    characters_before INTEGER CHECK (characters_before IS NULL OR characters_released >= 0 OR characters_before >= 0),
    characters_released INTEGER CHECK (characters_released IS NULL OR characters_released >= 0),
    known_charge_microusd INTEGER CHECK (known_charge_microusd IS NULL OR known_charge_microusd >= 0),
    evidence_json TEXT,
    dedupe_key TEXT UNIQUE
  );
  INSERT INTO reconciliation_events_v2 SELECT * FROM reconciliation_events;
  DROP TABLE reconciliation_events;
  ALTER TABLE reconciliation_events_v2 RENAME TO reconciliation_events;
  CREATE INDEX reconciliation_events_job ON reconciliation_events(job_id, at);
  `,

  // 15: Query-performance indexes for show-scoped episode lists & killed-take storage scans (1.0.0a audit).
  `
  CREATE INDEX IF NOT EXISTS episodes_show_created ON episodes(show_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS jobs_verdict_completed ON jobs(verdict, status, completed_at);
  `,

  // 16: Expand reconciliation_events provider constraint for direct first-party labs (runway, kling)
  //     and add per-slot multi-model video engine columns on slots.
  `
  ALTER TABLE slots ADD COLUMN video_provider TEXT;
  ALTER TABLE slots ADD COLUMN video_model TEXT;

  CREATE TABLE reconciliation_events_v3 (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id),
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('verify', 'attach', 'recovery', 'manual_zero')),
    outcome TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (length(provider) > 0),
    provider_task_id TEXT,
    billing_reference TEXT,
    reason TEXT,
    actor TEXT NOT NULL,
    amount_before_microusd INTEGER CHECK (amount_before_microusd IS NULL OR amount_before_microusd >= 0),
    amount_released_microusd INTEGER CHECK (amount_released_microusd IS NULL OR amount_released_microusd >= 0),
    characters_before INTEGER CHECK (characters_before IS NULL OR characters_released >= 0 OR characters_before >= 0),
    characters_released INTEGER CHECK (characters_released IS NULL OR characters_released >= 0),
    known_charge_microusd INTEGER CHECK (known_charge_microusd IS NULL OR known_charge_microusd >= 0),
    evidence_json TEXT,
    dedupe_key TEXT UNIQUE
  );
  INSERT INTO reconciliation_events_v3 SELECT * FROM reconciliation_events;
  DROP TABLE reconciliation_events;
  ALTER TABLE reconciliation_events_v3 RENAME TO reconciliation_events;
  CREATE INDEX reconciliation_events_job ON reconciliation_events(job_id, at);
  `,
  `
  CREATE TABLE production_revisions (
    id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
    name TEXT NOT NULL, document TEXT NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (id, revision)
  );
  CREATE INDEX production_kind ON production_revisions(kind, updated);
  CREATE TABLE production_media (
    digest TEXT PRIMARY KEY REFERENCES asset_blobs(sha256), name TEXT NOT NULL, added INTEGER NOT NULL
  );
  CREATE TABLE production_exports (
    id TEXT PRIMARY KEY, production_id TEXT NOT NULL, revision INTEGER NOT NULL,
    result TEXT NOT NULL, updated INTEGER NOT NULL,
    FOREIGN KEY(production_id, revision) REFERENCES production_revisions(id, revision)
  );
  CREATE INDEX production_delivery ON production_exports(production_id, updated);
  `,
  `
  CREATE TABLE production_fonts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL
  );
  `,
];

const MAX_OPEN_WORKSPACE_DBS = 64;
const dbPool = new Map<string, DatabaseSync>();

function openAndMigrateDb(dbFile: string): DatabaseSync {
  ensureDirs();
  const handle = new DatabaseSync(dbFile);
  handle.exec(
    "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 8000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;",
  );
  const version = (handle.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    handle.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have migrated while we waited for the write lock.
      const cur = (handle.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (cur > v) {
        handle.exec("COMMIT");
        continue;
      }
      handle.exec(MIGRATIONS[v]);
      handle.exec(`PRAGMA user_version = ${v + 1}`);
      handle.exec("COMMIT");
    } catch (e) {
      handle.exec("ROLLBACK");
      handle.close();
      throw e;
    }
  }
  return handle;
}

export function getDb(): DatabaseSync {
  const target = path.resolve(paths.db);
  const existing = dbPool.get(target);
  if (existing) {
    // Refresh LRU position
    dbPool.delete(target);
    dbPool.set(target, existing);
    return existing;
  }
  if (dbPool.size >= MAX_OPEN_WORKSPACE_DBS) {
    const oldestKey = dbPool.keys().next().value as string | undefined;
    if (oldestKey) {
      const oldest = dbPool.get(oldestKey);
      dbPool.delete(oldestKey);
      try {
        oldest?.close();
      } catch {
        /* ignore close errors on evicted handle */
      }
    }
  }
  const opened = openAndMigrateDb(target);
  dbPool.set(target, opened);
  return opened;
}

export function closeDb(onlyPath?: string): void {
  if (onlyPath) {
    const key = path.resolve(onlyPath);
    const h = dbPool.get(key);
    if (h) {
      dbPool.delete(key);
      h.close();
    }
    return;
  }
  for (const h of dbPool.values()) {
    try {
      h.close();
    } catch {
      /* ignore */
    }
  }
  dbPool.clear();
}

export function tx<T>(fn: () => T): T {
  const d = getDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    d.exec("COMMIT");
    return r;
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

export function json<T>(s: string | null | undefined, fallback: T): T {
  if (s == null) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
