// I01 migration tests (higgsfield build spec §5/§10): forward migration on a fresh DB and on
// a representative copied legacy DB, preservation of every legacy record, constraint
// enforcement, and restart/readback. No network, no provider calls, isolated temp data dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-mig-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

// Imported only after the data dir env is in place.
const { MIGRATIONS, getDb, closeDb } = await import("../src/core/db.js");

const userVersion = (): number => (getDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const tableNames = (): string[] => (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
const columnsOf = (t: string): string[] => (getDb().prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
const row = (sql: string, ...args: (string | number)[]) => getDb().prepare(sql).get(...args) as Record<string, any>;

// IDs below are the §12 starter-fixture identifiers, used as representative legacy data.
const LEGACY = {
  preset: "pr_20261024051548_024f9a",
  jobs: [
    { id: "h3_20261024050048_b294cd", provider: "minimax", kind: "h3_generate", actualUsd: 1.2, taskId: "pose_task_1", verdict: null },
    { id: "h3_20261024050659_a952f2", provider: "minimax", kind: "h3_generate", actualUsd: 0.4, taskId: "rej_task_2", verdict: "killed" },
    { id: "h3_20261024051220_8962c1", provider: "minimax", kind: "h3_generate", actualUsd: 0.32, taskId: "turn_task_3", verdict: null },
    { id: "el_20261024050124_c04739", provider: "elevenlabs", kind: "el_tts", actualUsd: 0.01008, taskId: null, verdict: null },
  ],
  refImages: ["data/presets/pr_20261024051548_024f9a/01-front-portrait.png", "data/presets/pr_20261024051548_024f9a/02-left-three-quarter.png", "data/presets/pr_20261024051548_024f9a/03-right-three-quarter.png", "data/presets/pr_20261024051548_024f9a/04-waist-up.png", "data/presets/pr_20261024051548_024f9a/05-full-body.png"],
  episode: "ep_20261024060000_legacy1",
  slot: "slot_20261024060001_legacy1",
};

function buildLegacyDb(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(MIGRATIONS[0]);
  const now = Date.now();
  const paramsJson = JSON.stringify({ mode: "ref2va", prompt: "Chet at the news desk.", finalPrompt: "Chet at the news desk.\nLine: \"Good evening.\"", resolution: "768P", duration: 15, ratio: "9:16", segments: [] });
  const estimate = { provider: "minimax", totalUsd: 1.2, lines: [{ label: "Output video @768P", qty: 15, unit: "s", rate: 0.08, usd: 1.2 }], units: { kind: "seconds", value: 15 }, notes: ["MiniMax-H3 official rate card; seconds rounded up."] };
  const insJob = db.prepare(
    `INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, actual, actual_usd, provider_task_id, verdict, source, attempts, next_run_at, created_at, submitted_at, completed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?, 'dashboard', 1, 0, ?, ?, ?, ?)`,
  );
  for (const [i, j] of LEGACY.jobs.entries()) {
    insJob.run(
      j.id, j.provider, j.kind, j.provider === "elevenlabs" ? "voice" : "generate", `Legacy ${i}`, paramsJson, JSON.stringify(estimate),
      j.actualUsd, JSON.stringify({ ...estimate, basis: "legacy basis" }), j.actualUsd, j.taskId, j.verdict, now - 90000000 + i, now - 89000000 + i, now - 88000000 + i, now - 88000000 + i,
    );
  }
  const insLedger = db.prepare("INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  insLedger.run(LEGACY.jobs[0].id, "minimax", 1.2, "seconds", 30, "MiniMax-reported usage", now - 88000000);
  insLedger.run(LEGACY.jobs[1].id, "minimax", 0.4, "seconds", 10, "MiniMax-reported usage", now - 87000000);
  insLedger.run(LEGACY.jobs[2].id, "minimax", 0.32, "seconds", 4, "MiniMax-reported usage", now - 86000000);
  insLedger.run(LEGACY.jobs[3].id, "elevenlabs", 0.01008, "characters", 126, "history item: 126 credits", now - 85000000);
  db.prepare(
    `INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, created_at, updated_at)
     VALUES (?, 'Chet Weights', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', ?, 'flat felt cutout', ?, ?)`,
  ).run(LEGACY.preset, JSON.stringify(LEGACY.refImages), now - 84000000, now);
  db.prepare("INSERT INTO episodes (id, title, air_date, created_at, updated_at) VALUES (?, 'Legacy episode', '2026-10-24', ?, ?)").run(LEGACY.episode, now - 83000000, now);
  db.prepare(
    `INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, voice_job_id, video_job_id, kept_job_id, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'Good evening. This is the legacy line.', 'https://example.com/source', 'hold the framing', 'ref2va', ?, ?, ?, ?, ?)`,
  ).run(LEGACY.slot, LEGACY.episode, LEGACY.preset, LEGACY.jobs[3].id, LEGACY.jobs[0].id, LEGACY.jobs[0].id, now - 82000000, now);
  db.prepare("INSERT INTO job_events (job_id, at, status, message) VALUES (?, ?, 'succeeded', 'done')").run(LEGACY.jobs[0].id, now - 88000000);
  db.exec("PRAGMA user_version = 1;");
  db.close();
}

function swapInLegacyDb(): void {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = path.join(DATA, `studio.sqlite${suffix}`);
    if (fs.existsSync(p)) fs.rmSync(p);
  }
  buildLegacyDb(path.join(TMP, "legacy.sqlite"));
  fs.copyFileSync(path.join(TMP, "legacy.sqlite"), path.join(DATA, "studio.sqlite"));
}

// ---------------------------------------------------------------- fresh database

test("fresh database migrates forward with all §5 and batch objects", () => {
  getDb();
  assert.ok(MIGRATIONS.length >= 4, "additive migrations only are appended; no down migration exists");
  assert.equal(userVersion(), MIGRATIONS.length);
  for (const t of ["motion_presets", "asset_blobs", "character_looks", "job_provenance", "provider_task_costs", "budget_reservations", "submission_operations", "job_quotes", "reconciliation_events", "episode_captions", "ops_boots", "ops_heartbeat", "job_cast_looks", "take_notes", "production_batches", "production_batch_items", "verdict_undo"]) {
    assert.ok(tableNames().includes(t), `${t} exists`);
  }
  for (const c of ["slot_id", "job_id", "cues_json", "updated_at"]) assert.ok(columnsOf("episode_captions").includes(c), `episode_captions.${c}`);
  for (const c of ["job_id", "cast_index", "character_id", "look_revision_id", "asset_sha256s_json", "created_at"]) {
    assert.ok(columnsOf("job_cast_looks").includes(c), `job_cast_looks.${c}`);
  }
  for (const c of ["default_look_id", "archived_at", "voice_settings_by_model_json"]) assert.ok(columnsOf("presets").includes(c), `presets.${c}`);
  for (const c of ["motion_preset_id", "motion_preset_version", "look_revision_id", "shot_fields_json", "duration_mode", "requested_duration", "requested_aspect", "resolution_policy", "target_resolution"]) {
    assert.ok(columnsOf("slots").includes(c), `slots.${c}`);
  }
  for (const c of ["rate_version", "evidence_state", "attribution_json"]) assert.ok(columnsOf("ledger").includes(c), `ledger.${c}`);
  for (const c of ["kind", "outcome", "provider_task_id", "billing_reference", "actor", "amount_before_microusd", "characters_released", "known_charge_microusd", "evidence_json", "dedupe_key"]) {
    assert.ok(columnsOf("reconciliation_events").includes(c), `reconciliation_events.${c}`);
  }
});

test("restart on the fresh DB: schema stable, migration does not re-run", () => {
  closeDb();
  getDb();
  assert.ok(tableNames().includes("job_quotes"));
  assert.ok(tableNames().includes("production_batch_items"));
});

// ---------------------------------------------------------------- representative copied legacy DB

test("representative copied legacy DB migrates forward preserving every legacy record exactly", () => {
  swapInLegacyDb();
  getDb();
  assert.ok(tableNames().includes("episode_captions"));
  assert.ok(tableNames().includes("production_batches"), "legacy database gains the batch schema");

  const jobs = getDb().prepare("SELECT id, provider, kind, actual_usd, provider_task_id, verdict, params FROM jobs ORDER BY created_at").all() as Record<string, any>[];
  assert.deepEqual(jobs.map((j) => j.id), LEGACY.jobs.map((j) => j.id), "job IDs and order preserved");
  assert.deepEqual(jobs.map((j) => j.actual_usd), [1.2, 0.4, 0.32, 0.01008], "legacy REAL amounts untouched");
  assert.equal(jobs[0].provider_task_id, "pose_task_1");
  assert.equal(jobs[1].verdict, "killed");
  assert.equal(jobs[0].params, JSON.stringify({ mode: "ref2va", prompt: "Chet at the news desk.", finalPrompt: "Chet at the news desk.\nLine: \"Good evening.\"", resolution: "768P", duration: 15, ratio: "9:16", segments: [] }), "params JSON byte-identical");
  assert.equal((row("SELECT COUNT(*) n FROM job_events") as any).n, 1);

  const ledger = getDb().prepare("SELECT * FROM ledger ORDER BY id").all() as Record<string, any>[];
  assert.deepEqual(ledger.map((l) => l.amount_usd), [1.2, 0.4, 0.32, 0.01008]);
  assert.deepEqual(ledger.map((l) => l.units), [30, 10, 4, 126]);
  for (const l of ledger) {
    assert.equal(l.evidence_state, "legacy_unverified", `job ${l.job_id} accounting is labeled legacy_unverified`);
    assert.equal(l.rate_version, null, "no fabricated rate version");
    assert.equal(l.attribution_json, null, "no fabricated attribution");
    assert.equal(l.basis.includes("usage") || l.basis.includes("credits"), true, "original basis text preserved");
  }

  const preset = row("SELECT * FROM presets WHERE id = ?", LEGACY.preset)!;
  assert.equal(preset.name, "Chet Weights");
  assert.equal(preset.voice_id, "0SpgpJ4D3MpHCiWdyTg3");
  assert.deepEqual(JSON.parse(preset.ref_images), LEGACY.refImages, "legacy image order preserved");
  assert.equal(preset.look_prompt, "flat felt cutout");
  assert.equal(preset.default_look_id, null, "no default look fabricated before the vault migration (I05)");
  assert.equal(preset.archived_at, null);
  assert.equal(preset.voice_settings_by_model_json, "{}", "legacy rows default to provider-default voice settings (I06c)");

  const slot = row("SELECT * FROM slots WHERE id = ?", LEGACY.slot)!;
  assert.equal(slot.script, "Good evening. This is the legacy line.");
  assert.equal(slot.citation, "https://example.com/source");
  assert.equal(slot.notes, "hold the framing");
  assert.equal(slot.preset_id, LEGACY.preset);
  assert.equal(slot.motion_preset_id, null, "existing slot stays Custom");
  assert.equal(slot.duration_mode, "auto");
  assert.equal(slot.resolution_policy, "preview_first");
  assert.equal(slot.target_resolution, "2K");
  assert.equal(slot.requested_aspect, "9:16");
});

test("restart/readback on the migrated legacy DB is stable", () => {
  closeDb();
  getDb();
  assert.ok(tableNames().includes("production_batch_items"));
  assert.deepEqual(
    (getDb().prepare("SELECT amount_usd FROM ledger ORDER BY id").all() as any[]).map((r) => r.amount_usd),
    [1.2, 0.4, 0.32, 0.01008],
  );
  assert.equal((row("SELECT evidence_state FROM ledger WHERE job_id = ?", LEGACY.jobs[0].id) as any).evidence_state, "legacy_unverified");
});

// ---------------------------------------------------------------- §5 constraints and guards

test("§5 checked constraints and uniqueness are enforced by the schema", () => {
  const d = getDb();
  const now = Date.now();
  const throws = (fn: () => unknown, re: RegExp) => assert.throws(fn, re);

  // motion_presets: composite PK, version >= 1, active 0/1
  const insPreset = d.prepare(
    "INSERT INTO motion_presets (id, version, name, description, template_text, defaults_json, field_schema_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insPreset.run("locked-presenter", 1, "Held presenter", "d", "body v1", "{}", "{}", 1, now);
  insPreset.run("locked-presenter", 2, "Held presenter", "d", "body v2", "{}", "{}", 0, now);
  throws(() => insPreset.run("locked-presenter", 1, "dup", "d", "b", "{}", "{}", 1, now), /UNIQUE constraint failed/);
  throws(() => insPreset.run("bad-version", 0, "n", "d", "b", "{}", "{}", 1, now), /CHECK constraint failed/);
  throws(() => insPreset.run("bad-active", 1, "n", "d", "b", "{}", "{}", 2, now), /CHECK constraint failed/);

  // asset_blobs: one canonical relative path per digest
  const insBlob = d.prepare("INSERT INTO asset_blobs (sha256, relative_path, bytes, media_kind, created_at) VALUES (?, ?, ?, ?, ?)");
  insBlob.run("a".repeat(64), "assets/" + "a".repeat(64) + "/01.png", 1000, "image", now);
  throws(() => insBlob.run("b".repeat(64), "assets/" + "a".repeat(64) + "/01.png", 1000, "image", now), /UNIQUE constraint failed/, "one canonical relative path per digest");
  throws(() => insBlob.run("c".repeat(64), "x", -1, "image", now), /CHECK constraint failed/);

  // character_looks: FK to presets, unique (character, look_key, revision), state enum
  d.prepare("INSERT INTO presets (id, name, created_at, updated_at) VALUES ('pr_constraint', 'Constraint Char', ?, ?)").run(now, now);
  const insLook = d.prepare(
    "INSERT INTO character_looks (id, character_id, look_key, revision, display_name, state, ordered_assets_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)",
  );
  insLook.run("look_c1", "pr_constraint", "default", 1, "Default", "draft", now, now);
  throws(() => insLook.run("look_c2", "pr_constraint", "default", 1, "Default", "draft", now, now), /UNIQUE constraint failed/);
  throws(() => insLook.run("look_c3", "pr_constraint", "alt", 1, "Alt", "bogus", now, now), /CHECK constraint failed/);
  throws(() => insLook.run("look_c4", "pr_missing", "default", 1, "X", "draft", now, now), /FOREIGN KEY constraint failed/);

  // job_provenance: FK to jobs, operation enum, immutable PK
  const parentJob = LEGACY.jobs[0].id;
  throws(
    () =>
      d.prepare(
        "INSERT INTO job_provenance (job_id, operation, root_job_id, compiler_version, request_manifest_json, manifest_sha256, rate_snapshot_json, created_at) VALUES ('h3_missing', 'generate', 'h3_missing', 'v', '{}', 'x', '{}', ?)",
      ).run(now),
    /FOREIGN KEY constraint failed/,
  );
  throws(
    () =>
      d.prepare(
        "INSERT INTO job_provenance (job_id, operation, root_job_id, compiler_version, request_manifest_json, manifest_sha256, rate_snapshot_json, created_at) VALUES (?, 'bogus', ?, 'v', '{}', 'x', '{}', ?)",
      ).run(parentJob, parentJob, now),
    /CHECK constraint failed/,
  );

  // provider_task_costs: state/evidence enums, PK
  const insCost = d.prepare(
    "INSERT INTO provider_task_costs (job_id, segment_index, attempt_index, operation, state, created_at, updated_at) VALUES (?, ?, ?, 'generate', ?, ?, ?)",
  );
  insCost.run(parentJob, 1, 1, "prepared", now, now);
  throws(() => insCost.run(parentJob, 1, 1, "prepared", now, now), /UNIQUE constraint failed/);
  throws(() => insCost.run(parentJob, 2, 1, "bogus", now, now), /CHECK constraint failed/);
  throws(
    () => d.prepare("INSERT INTO provider_task_costs (job_id, segment_index, attempt_index, operation, state, evidence, created_at, updated_at) VALUES (?, 2, 1, 'generate', 'accepted', 'bogus', ?, ?)").run(parentJob, now, now),
    /CHECK constraint failed/,
  );

  // budget_reservations: nonnegative amounts, job FK
  const insRes = d.prepare("INSERT INTO budget_reservations (job_id, original_quote_microusd, remaining_microusd, created_at, updated_at) VALUES (?, ?, ?, ?, ?)");
  insRes.run(LEGACY.jobs[1].id, 400000, 400000, now, now);
  throws(() => insRes.run(LEGACY.jobs[2].id, -1, 0, now, now), /CHECK constraint failed/);
  throws(() => insRes.run(LEGACY.jobs[2].id, 1, -1, now, now), /CHECK constraint failed/);
  throws(() => insRes.run("h3_missing", 1, 1, now, now), /FOREIGN KEY constraint failed/);

  // submission_operations: at most one unreleased regeneration per parent (§5.1)
  const insOp = d.prepare("INSERT INTO submission_operations (id, request_hash, kind, parent_job_id, created_at) VALUES (?, ?, ?, ?, ?)");
  insOp.run("op-a", "hash-a", "regenerate", parentJob, now);
  throws(() => insOp.run("op-b", "hash-b", "regenerate", parentJob, now), /UNIQUE constraint failed/);
  insOp.run("op-c", "hash-c", "generate", null, now); // non-regeneration kinds are unaffected
  d.prepare("UPDATE submission_operations SET released_at = ? WHERE id = 'op-a'").run(now);
  insOp.run("op-b", "hash-b", "regenerate", parentJob, now); // explicit retry after release is allowed

  // ledger: evidence_state enum still constrained after the additive column
  throws(
    () => d.prepare("INSERT INTO ledger (job_id, provider, amount_usd, basis, evidence_state, created_at) VALUES (?, 'minimax', 1, 'x', 'bogus', ?)").run(LEGACY.jobs[3].id, now),
    /CHECK constraint failed/,
  );

  // reconciliation_events (I09C): append-only audit, kind enum and unique dedupe key
  const insRec = d.prepare(
    "INSERT INTO reconciliation_events (id, job_id, at, kind, outcome, provider, actor, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insRec.run("rec_c1", parentJob, now, "manual_zero", "operator_recorded_no_charge", "minimax", "test", "dedupe-c1");
  throws(() => insRec.run("rec_c2", parentJob, now, "manual_zero", "operator_recorded_no_charge", "minimax", "test", "dedupe-c1"), /UNIQUE constraint failed/);
  throws(() => insRec.run("rec_c3", parentJob, now, "bogus", "operator_recorded_no_charge", "minimax", "test", "dedupe-c3"), /CHECK constraint failed/);
  throws(() => insRec.run("rec_c4", "h3_missing", now, "verify", "network_unverified", "minimax", "test", "dedupe-c4"), /FOREIGN KEY constraint failed/);

  // slots: new enum columns constrain new writes; legacy rows keep their defaults
  const insSlot = d.prepare("INSERT INTO slots (id, episode_id, position, duration_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  insSlot.run("slot_c1", LEGACY.episode, 9, "explicit", now, now);
  throws(() => insSlot.run("slot_c2", LEGACY.episode, 10, "weird", now, now), /CHECK constraint failed/);
  throws(
    () => d.prepare("INSERT INTO slots (id, episode_id, position, resolution_policy, created_at, updated_at) VALUES (?, ?, 11, 'bogus', ?, ?)").run("slot_c3", LEGACY.episode, now, now),
    /CHECK constraint failed/,
  );
  throws(
    () => d.prepare("INSERT INTO slots (id, episode_id, position, target_resolution, created_at, updated_at) VALUES (?, ?, 12, '4K', ?, ?)").run("slot_c4", LEGACY.episode, now, now),
    /CHECK constraint failed/,
  );
});

test("legacy rows remain readable and unmodified in kind after the constraint objects exist", () => {
  const slot = row("SELECT * FROM slots WHERE id = ?", LEGACY.slot)!;
  assert.equal(slot.duration_mode, "auto");
  assert.equal(slot.resolution_policy, "preview_first");
  assert.equal(slot.target_resolution, "2K");
  const preset = row("SELECT * FROM presets WHERE id = ?", LEGACY.preset)!;
  assert.deepEqual(JSON.parse(preset.ref_images), LEGACY.refImages);
});
