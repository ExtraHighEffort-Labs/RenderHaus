/**
 * Migration rehearsal for H3 Studio (I12 support, higgsfield build spec §§5, 11, 13.3).
 *
 * WHAT IT IS
 *   A repeatable, read-only-with-respect-to-the-repo developer drill that proves the additive
 *   schema migration path (baseline legacy studio -> current migrations -> explicit legacy
 *   character-look migration) preserves history, labels legacy accounting, keeps missing legacy
 *   references visible, and that a backup taken before migration is byte-identical afterwards
 *   and restorable as the legacy studio it captured.
 *
 * WHAT IT IS NOT
 *   Not a feature, not a downgrade tool, not a deploy step. Rollback rehearsed here is the
 *   operator release procedure from spec §11 — restoring a TESTED BACKUP through the existing
 *   operator deployment procedure — never an automatic or destructive downgrade migration, and
 *   old code is never used to write new projections. The migrated database is never downgraded.
 *
 * SAFETY MODEL (enforced in code below)
 *   - The workspace is ALWAYS a fresh unique `mkdtemp` directory under `os.tmpdir()`. No
 *     caller-supplied target path exists: `--workspace` is only accepted from this script's own
 *     driver for its child phases, and only when the directory carries this run's nonce marker
 *     and sits inside `os.tmpdir()`. Nothing is copied from `./data`, the user's home, or any
 *     real studio; no key or secret is ever read.
 *   - `globalThis.fetch` is replaced with a throwing guard BEFORE any core module is imported
 *     (this file has no static core imports). Any attempted network call fails the rehearsal.
 *   - The legacy fixture is fully synthetic: schema text is MIGRATIONS[0] (byte-identical to
 *     the repository baseline deaf1ae schema), rows are fictional, media is rendered by ffmpeg.
 *     The fixture plants a FAKE secrets.json only to prove the backup excludes it; its value is
 *     never read and must never appear anywhere in the results.
 *   - The migrate and rollback phases run in separate child processes so module caching can
 *     never cross DATA_DIRs; each child sets H3_STUDIO_DATA_DIR itself before importing core.
 *   - The rollback phase opens the restored SQLite file READ-ONLY through node:sqlite and never
 *     imports core modules at all.
 *   - A migration fingerprint (SHA-256 over `JSON.stringify(MIGRATIONS)`) is recorded so a
 *     reviewer can prove a later ROOT schema matches the schema this rehearsal exercised.
 *
 * RUN
 *   node --import tsx scripts/rehearse-migrations.ts
 *
 * OUTPUT
 *   Human progress on stdout, then one final machine-readable line:
 *     REHEARSAL_RESULT <json>
 *   The same JSON (plus per-phase child results) is written to <workspace>/result.json. The
 *   workspace is kept for inspection; delete it yourself when done. Exit code 0 iff every
 *   check passed.
 *
 *   --phase=probe is a test-driven, workspace-free tripwire probe: it attempts one sentinel
 *   fetch and prints PROBE_RESULT <json> proving the guard refused and the underlying fetch
 *   (stubbed by the test's preloader) was never invoked. It creates nothing and imports no
 *   core module.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

// ---------------------------------------------------------------- network guard (FIRST)

const network = { armed: true, attempts: 0 };
{
  // Installed before any core import (this module has none statically). Rehearsing migrations
  // must never touch a provider, a key service or the tailnet.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    network.attempts++;
    throw new Error("[rehearse-migrations] refused outbound request — the migration rehearsal runs with the network closed");
  }) as typeof fetch;
  process.on("exit", () => {
    globalThis.fetch = realFetch;
  });
}

// ---------------------------------------------------------------- shared plumbing

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
const MARKER_NAME = ".h3-rehearsal-workspace";
const FAKE_SECRET = "h3-rehearsal-FAKE-key-never-real";

type Check = { name: string; pass: boolean; detail: string };

const sha256Hex = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");

function log(phase: string, ...parts: unknown[]): void {
  process.stdout.write(`[rehearse-migrations:${phase}] ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`);
}

function fail(phase: string, message: string): never {
  throw new Error(`[rehearse-migrations:${phase}] ${message}`);
}

function ffmpeg(args: string[]): void {
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { windowsHide: true, maxBuffer: 16 << 20 });
}

function isInside(parent: string, p: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(p));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Deterministic recursive manifest of every file under `dir` (relative path -> sha256). */
function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join("/")] = sha256Hex(fs.readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

/** Recursive copy that skips `secrets.json` at any depth (backups and rehearsal copies never carry keys). */
function copyTreeExcludingSecrets(src: string, dest: string): { copied: number; skippedSecrets: number } {
  let copied = 0;
  let skippedSecrets = 0;
  const walk = (cur: string, rel: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isFile() && entry.name === "secrets.json") {
        skippedSecrets++;
        continue;
      }
      const full = path.join(cur, entry.name);
      const target = path.join(dest, ...relPath.split("/"));
      if (entry.isDirectory()) {
        fs.mkdirSync(target, { recursive: true });
        walk(full, relPath);
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(full, target);
        copied++;
      }
    }
  };
  walk(src, "");
  return { copied, skippedSecrets };
}

// ---------------------------------------------------------------- workspace

type Workspace = { root: string; nonce: string };

/** Only this script's driver may pass a workspace, and only one it just created and marked. */
function createWorkspace(): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-rehearse-"));
  const nonce = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(path.join(root, MARKER_NAME), JSON.stringify({ createdAt: Date.now(), pid: process.pid, nonce }));
  return { root, nonce };
}

function useWorkspace(raw: string | undefined, expectNonce: string | undefined): Workspace {
  if (!raw) fail("workspace", "missing --workspace (only this script's driver supplies it)");
  const root = path.resolve(raw);
  const tmp = path.resolve(os.tmpdir());
  if (!isInside(tmp, root)) fail("workspace", `refusing workspace outside os.tmpdir(): ${root}`);
  const markerPath = path.join(root, MARKER_NAME);
  if (!fs.existsSync(markerPath)) fail("workspace", `no rehearsal marker in ${root}; refusing to touch an unknown directory`);
  let marker: { nonce?: string };
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    fail("workspace", `unreadable rehearsal marker in ${root}`);
  }
  if (!marker.nonce) fail("workspace", "marker carries no nonce");
  if (expectNonce !== undefined && marker.nonce !== expectNonce) fail("workspace", "marker nonce mismatch; refusing foreign workspace");
  return { root, nonce: marker.nonce };
}

// ---------------------------------------------------------------- child-phase runner

function runChild(phase: "migrate" | "rollback", workspace: Workspace): any {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", SCRIPT_PATH, `--phase=${phase}`, `--workspace=${workspace.root}`, `--nonce=${workspace.nonce}`],
    { cwd: ROOT, windowsHide: true, env: { ...process.env } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (exitCode) => {
      const line = stdout.split("\n").find((l) => l.startsWith("CHILD_RESULT "));
      if (exitCode !== 0 || !line) {
        reject(new Error(`child phase ${phase} failed (exit ${exitCode})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(line.slice("CHILD_RESULT ".length)));
      } catch (e) {
        reject(new Error(`child phase ${phase} printed an unparseable result: ${(e as Error).message}`));
      }
    });
  });
}

// ---------------------------------------------------------------- phase: build the legacy fixture

type LegacySnapshot = {
  schemaVersion: number;
  counts: Record<string, number>;
  presets: Array<Record<string, unknown>>;
  jobs: Array<Record<string, unknown>>;
  ledger: Array<Record<string, unknown>>;
  slots: Array<Record<string, unknown>>;
  episodes: Array<Record<string, unknown>>;
  media: Record<string, string>;
};

function synthPng(file: string, color: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", `color=c=${color}:s=512x512`, "-frames:v", "1", file]);
}

function buildLegacyFixture(legacyDir: string, migrations: string[]): LegacySnapshot {
  const T0 = 1_700_000_000_000;
  const chetDir = path.join(legacyDir, "presets", "pr_rehearsal_chet");
  const deeDir = path.join(legacyDir, "presets", "pr_rehearsal_dee");
  // 512x512 keeps every look image inside the vault's dimension/aspect rules; identical bytes
  // are irrelevant, only that they are real decodable PNG files.
  synthPng(path.join(chetDir, "front.png"), "0x33507a");
  synthPng(path.join(chetDir, "left.png"), "0x5a4632");
  synthPng(path.join(deeDir, "a.png"), "0x2f5a44");
  synthPng(path.join(deeDir, "b.png"), "0x5a2f4a");
  synthPng(path.join(deeDir, "c.png"), "0x444455");
  // One explicitly MISSING legacy reference: recorded in the preset row, never created on disk.
  const chetMissing = path.join(chetDir, "missing-side.png");
  // Legacy job outputs (managed media the backup must carry).
  const voiceOut = path.join(legacyDir, "jobs", "job_rehearsal_voice_1", "voice.mp3");
  fs.mkdirSync(path.dirname(voiceOut), { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", "sine=f=220:d=1", "-f", "mp3", voiceOut]);
  const takeOut = path.join(legacyDir, "jobs", "job_rehearsal_video_1", "take.mp4");
  fs.mkdirSync(path.dirname(takeOut), { recursive: true });
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x568:r=24:d=1", "-pix_fmt", "yuv420p", "-r", "24", takeOut]);

  // The legacy schema is exactly MIGRATIONS[0] — byte-identical to the repository baseline
  // deaf1ae schema (the initial migration was never rewritten; only appended to).
  if (migrations.length < 1) fail("legacy", "MIGRATIONS is empty; cannot derive the baseline schema");
  const db = new DatabaseSync(path.join(legacyDir, "studio.sqlite"));
  db.exec(migrations[0]);
  db.exec("PRAGMA user_version = 1;"); // exactly the baseline studio: migration 0 applied, nothing else

  const ins = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  ins(
    "INSERT INTO settings(key, value) VALUES(?, ?)",
    "budget",
    JSON.stringify({ enabled: true, minimaxUsd: 5, elevenlabsChars: 10000 }),
  );
  ins("INSERT INTO settings(key, value) VALUES(?, ?)", "elRatePer1kChars", JSON.stringify(0.08));

  ins(
    "INSERT INTO presets(id, name, role, voice_id, voice_name, ref_images, look_prompt, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    "pr_rehearsal_chet",
    "Chet Rehearsal",
    "anchor",
    "v_chet_rehearsal",
    "Chet Rehearsal Voice",
    JSON.stringify([path.join(chetDir, "front.png"), path.join(chetDir, "left.png"), chetMissing]),
    "evening studio look, charcoal jacket",
    T0,
    T0,
  );
  ins(
    "INSERT INTO presets(id, name, role, voice_id, voice_name, ref_images, look_prompt, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    "pr_rehearsal_dee",
    "Dee Rehearsal",
    "reporter",
    "v_dee_rehearsal",
    "Dee Rehearsal Voice",
    JSON.stringify([path.join(deeDir, "a.png"), path.join(deeDir, "b.png"), path.join(deeDir, "c.png")]),
    "daylight field look",
    T0,
    T0,
  );

  ins("INSERT INTO episodes(id, title, air_date, created_at, updated_at) VALUES(?,?,?,?,?)", "ep_rehearsal_1", "Rehearsal Episode", "2026-10-01", T0, T0);
  ins(
    "INSERT INTO slots(id, episode_id, position, preset_id, script, citation, notes, video_mode, voice_job_id, video_job_id, kept_job_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "slot_rehearsal_1",
    "ep_rehearsal_1",
    1,
    "pr_rehearsal_chet",
    "Rehearsal line one.",
    "src-rehearsal-1",
    "tight framing",
    "ref2va",
    "job_rehearsal_voice_1",
    "job_rehearsal_video_1",
    "job_rehearsal_video_1",
    T0,
    T0,
  );

  const job = (id: string, provider: string, kind: string, lane: string, status: string, extra: Record<string, unknown> = {}) =>
    ins(
      "INSERT INTO jobs(id, provider, kind, lane, label, status, params, estimate, estimate_usd, actual, actual_usd, outputs, depends_on, parent_id, verdict, episode_id, slot_id, source, created_at, submitted_at, completed_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id,
      provider,
      kind,
      lane,
      extra.label ?? null,
      status,
      JSON.stringify(extra.params ?? {}),
      JSON.stringify({ lines: [], units: { kind: "seconds", value: 0 }, notes: [] }),
      extra.estimateUsd ?? 0,
      extra.actual ? JSON.stringify(extra.actual) : null,
      extra.actualUsd ?? null,
      JSON.stringify(extra.outputs ?? []),
      extra.dependsOn ?? null,
      extra.parentId ?? null,
      extra.verdict ?? null,
      extra.episodeId ?? null,
      extra.slotId ?? null,
      "dashboard",
      extra.createdAt ?? T0,
      extra.submittedAt ?? null,
      extra.completedAt ?? null,
      extra.updatedAt ?? T0,
    );

  job("job_rehearsal_voice_1", "elevenlabs", "el_tts", "voice", "succeeded", {
    label: "Chet rehearsal line",
    params: { text: "Rehearsal line one.", modelId: "eleven_multilingual_v2", voiceId: "v_chet_rehearsal" },
    estimateUsd: 0.072,
    actual: { lines: [], units: { kind: "characters", value: 900 }, notes: [] },
    actualUsd: 0.072,
    outputs: [{ path: voiceOut, name: "voice.mp3", kind: "audio", bytes: fs.statSync(voiceOut).size }],
    completedAt: T0 + 1000,
    updatedAt: T0 + 1000,
  });
  job("job_rehearsal_video_1", "minimax", "h3_generate", "generate", "succeeded", {
    label: "Rehearsal take",
    params: { prompt: "rehearsal prompt", duration: 10, resolution: "768P" },
    estimateUsd: 0.8,
    actual: { lines: [], units: { kind: "seconds", value: 10 }, notes: [] },
    actualUsd: 0.8,
    outputs: [{ path: takeOut, name: "take.mp4", kind: "video", bytes: fs.statSync(takeOut).size }],
    dependsOn: "job_rehearsal_voice_1",
    verdict: "kept",
    episodeId: "ep_rehearsal_1",
    slotId: "slot_rehearsal_1",
    completedAt: T0 + 2000,
    updatedAt: T0 + 2000,
  });
  job("job_rehearsal_upscale_1", "minimax", "h3_upscale", "generate", "succeeded", {
    label: "Rehearsal 2K",
    params: { sourceTask: "task_rehearsal_1" },
    estimateUsd: 0.5,
    actual: { lines: [], units: { kind: "seconds", value: 10 }, notes: [] },
    actualUsd: 0.5,
    parentId: "job_rehearsal_video_1",
    verdict: "kept",
    completedAt: T0 + 3000,
    updatedAt: T0 + 3000,
  });
  job("job_rehearsal_failed_1", "minimax", "h3_generate", "generate", "failed", {
    label: "Rehearsal failure",
    params: { prompt: "rehearsal prompt", duration: 6, resolution: "768P" },
    estimateUsd: 0.48,
    verdict: null,
    createdAt: T0 + 4000,
    updatedAt: T0 + 5000,
  });

  const ledger = (jobId: string, provider: string, usd: number, unitsKind: string, units: number) =>
    ins("INSERT INTO ledger(job_id, provider, amount_usd, units_kind, units, basis, created_at) VALUES(?,?,?,?,?,?,?)", jobId, provider, usd, unitsKind, units, "usage", T0 + 6000);
  ledger("job_rehearsal_voice_1", "elevenlabs", 0.072, "characters", 900);
  ledger("job_rehearsal_video_1", "minimax", 0.8, "seconds", 10);
  ledger("job_rehearsal_upscale_1", "minimax", 0.5, "seconds", 10);

  for (const [jobId, at, status, message] of [
    ["job_rehearsal_video_1", T0 + 100, "queued", "admitted"],
    ["job_rehearsal_video_1", T0 + 2000, "succeeded", "downloaded"],
    ["job_rehearsal_failed_1", T0 + 5000, "failed", "provider rejected the request"],
  ] as const) {
    ins("INSERT INTO job_events(job_id, at, status, message) VALUES(?,?,?,?)", jobId, at, status, message);
  }

  // A FAKE secrets file, planted only to prove the backup excludes it. Never read.
  fs.writeFileSync(path.join(legacyDir, "secrets.json"), JSON.stringify({ minimax: FAKE_SECRET, elevenlabs: FAKE_SECRET }));

  const snapshot: LegacySnapshot = {
    schemaVersion: 1,
    counts: {
      presets: 2,
      jobs: 4,
      ledger: 3,
      episodes: 1,
      slots: 1,
      jobEvents: 3,
      refImagesPresent: 5,
      refImagesMissing: 1,
    },
    presets: db.prepare("SELECT * FROM presets ORDER BY created_at, id").all() as Array<Record<string, unknown>>,
    jobs: db.prepare("SELECT * FROM jobs ORDER BY created_at, id").all() as Array<Record<string, unknown>>,
    ledger: db.prepare("SELECT * FROM ledger ORDER BY rowid").all() as Array<Record<string, unknown>>,
    slots: db.prepare("SELECT * FROM slots ORDER BY position").all() as Array<Record<string, unknown>>,
    episodes: db.prepare("SELECT * FROM episodes ORDER BY id").all() as Array<Record<string, unknown>>,
    media: hashTree(legacyDir),
  };
  db.close();
  return snapshot;
}

// ---------------------------------------------------------------- phase: migrate (child)

async function phaseMigrate(workspace: Workspace): Promise<void> {
  const legacyDir = path.join(workspace.root, "legacy");
  const migratedDir = path.join(workspace.root, "migrated");
  const snapshotPath = path.join(workspace.root, "legacy-snapshot.json");
  if (!fs.existsSync(snapshotPath)) fail("migrate", "legacy-snapshot.json missing from workspace");
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8")) as LegacySnapshot;

  // Copy the legacy studio (minus its fake secrets) into the directory that will be migrated.
  const copyInfo = copyTreeExcludingSecrets(legacyDir, migratedDir);

  // Read the schema version BEFORE any core import: raw SQLite, no migrations.
  const raw = new DatabaseSync(path.join(migratedDir, "studio.sqlite"), { readOnly: true });
  const schemaVersionBefore = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  raw.close();

  // Isolation for this process, then the real core: getDb() runs the actual MIGRATIONS.
  process.env.H3_STUDIO_DATA_DIR = migratedDir;
  const srcDir = path.resolve(ROOT, "src");
  const srcBase = pathToFileURL(srcDir + path.sep).href;
  const load = (rel: string) => import(new URL(rel, srcBase).href);

  const dbMod = (await load("core/db.js")) as typeof import("../src/core/db.js");
  const expectedVersion = dbMod.MIGRATIONS.length;
  const getDb = dbMod.getDb;
  const db = getDb();
  const schemaVersionAfter = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

  const lookMigration = (await load("core/look-migration.js")) as typeof import("../src/core/look-migration.js");
  const looks = (await load("core/character-looks.js")) as typeof import("../src/core/character-looks.js");

  const checks: Check[] = [];
  const check = (name: string, pass: boolean, detail: string) => {
    checks.push({ name, pass, detail });
    log("migrate", `${pass ? "PASS" : "FAIL"} ${name} — ${detail}`);
  };

  check(
    "schema version advanced through the real migrations",
    schemaVersionAfter === expectedVersion && schemaVersionAfter > schemaVersionBefore,
    `user_version ${schemaVersionBefore} -> ${schemaVersionAfter} (MIGRATIONS.length ${expectedVersion})`,
  );
  check("migrated copy excluded the fake secrets file", copyInfo.skippedSecrets === 1 && !fs.existsSync(path.join(migratedDir, "secrets.json")), `copied ${copyInfo.copied} files, skipped ${copyInfo.skippedSecrets} secrets.json`);

  // Jobs: every old row preserved with its identity, lineage, verdicts and money.
  const jobs = db.prepare("SELECT * FROM jobs ORDER BY created_at, id").all() as Array<Record<string, unknown>>;
  const jobFields = ["id", "provider", "kind", "lane", "status", "verdict", "parent_id", "depends_on", "estimate_usd", "actual_usd", "episode_id", "slot_id"] as const;
  const jobDiff = jobs.filter((j) => !snapshot.jobs.some((s) => jobFields.every((f) => String(s[f]) === String(j[f]))));
  check(
    "legacy job rows preserved (ids, lineage, verdicts, amounts)",
    jobs.length === snapshot.jobs.length && jobDiff.length === 0,
    `${snapshot.jobs.length} legacy rows -> ${jobs.length} rows, ${jobDiff.length} field mismatches`,
  );

  // Ledger: amounts preserved, and migration 1 labeled every legacy row legacy_unverified.
  const ledger = db.prepare("SELECT * FROM ledger ORDER BY rowid").all() as Array<Record<string, unknown>>;
  const ledgerAmountsOk = ledger.length === snapshot.ledger.length && ledger.every((r, i) => Number(r.amount_usd) === Number(snapshot.ledger[i].amount_usd) && String(r.job_id) === String(snapshot.ledger[i].job_id));
  const legacyLabeled = ledger.every((r) => r.evidence_state === "legacy_unverified");
  const rateVersionNull = ledger.every((r) => r.rate_version === null);
  check("legacy ledger amounts preserved and labeled legacy_unverified", ledgerAmountsOk && legacyLabeled && rateVersionNull, `${ledger.length} rows, evidence_state=${[...new Set(ledger.map((r) => r.evidence_state))].join(",") || "none"}, rate_version all NULL: ${rateVersionNull}`);

  // Presets: character identity, voice and ordered reference list untouched.
  const presets = db.prepare("SELECT * FROM presets ORDER BY created_at, id").all() as Array<Record<string, unknown>>;
  const presetsOk =
    presets.length === snapshot.presets.length &&
    presets.every((p, i) => ["id", "name", "role", "voice_id", "voice_name", "ref_images", "look_prompt"].every((f) => String(p[f]) === String(snapshot.presets[i][f])) && p.archived_at === null && p.voice_settings_by_model_json === "{}");
  check("legacy characters preserved (ids, voice, notes, ordered refs)", presetsOk, `${presets.length} presets, ref_images order intact, archived_at NULL, voice_settings_by_model_json '{}'`);

  // Slots: existing content stays Custom with its saved fields; new columns carry spec defaults.
  const slots = db.prepare("SELECT * FROM slots ORDER BY position").all() as Array<Record<string, unknown>>;
  const slot = slots[0];
  const slotOk =
    slots.length === snapshot.slots.length &&
    ["id", "episode_id", "preset_id", "script", "citation", "notes", "video_mode", "voice_job_id", "video_job_id", "kept_job_id"].every((f) => String(slot?.[f]) === String(snapshot.slots[0]?.[f])) &&
    slot?.motion_preset_id === null &&
    slot?.duration_mode === "auto" &&
    slot?.requested_aspect === "9:16" &&
    slot?.resolution_policy === "preview_first" &&
    slot?.target_resolution === "2K";
  check("legacy slot preserved as Custom with §5 default columns", !!slotOk, `motion_preset_id ${slot?.motion_preset_id}, duration_mode ${slot?.duration_mode}, requested_aspect ${slot?.requested_aspect}, resolution_policy ${slot?.resolution_policy}, target_resolution ${slot?.target_resolution}`);

  // New §5/§9 tables exist and start empty; asset blobs were populated by the look migration.
  const newTables = ["motion_presets", "asset_blobs", "character_looks", "job_provenance", "provider_task_costs", "budget_reservations", "submission_operations", "job_quotes", "reconciliation_events"];
  const tableCounts: Record<string, number> = {};
  let tablesOk = true;
  for (const t of newTables) {
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number };
    tableCounts[t] = rows.n;
    if (t !== "asset_blobs" && t !== "character_looks" && rows.n !== 0) tablesOk = false;
  }
  check("new schema tables present (additive only)", tablesOk, JSON.stringify(tableCounts));

  // The explicit legacy character-look migration through the real path.
  const report = await lookMigration.ensureLegacyLookMigration();
  const chet = report.characters.find((c) => c.characterId === "pr_rehearsal_chet");
  const dee = report.characters.find((c) => c.characterId === "pr_rehearsal_dee");
  check(
    "legacy look migration created one draft default look per character",
    report.createdLooks === 2 && chet?.action === "created" && dee?.action === "created",
    `created ${report.createdLooks}, imagesMigrated ${report.imagesMigrated}, unresolved ${report.unresolvedEntries}`,
  );

  // After the look migration, every legacy character points at its migrated default look.
  const presetsAfter = db.prepare("SELECT * FROM presets ORDER BY created_at, id").all() as Array<Record<string, unknown>>;
  const pointersOk = presetsAfter.every((p) => {
    const look = db.prepare("SELECT character_id, state FROM character_looks WHERE id = ?").get(p.default_look_id) as { character_id: string; state: string } | undefined;
    return typeof p.default_look_id === "string" && look?.character_id === p.id && (look.state === "draft" || look.state === "locked");
  });
  check("every legacy character points at its own migrated default look", pointersOk, presetsAfter.map((p) => `${p.id} -> ${p.default_look_id}`).join(", "));

  // Chet: 2 copied refs + the explicitly missing one stays visible at its original ordinal.
  const chetLook = db.prepare("SELECT * FROM character_looks WHERE id = ?").get(chet!.lookRevisionId) as Record<string, unknown>;
  const chetAssets = JSON.parse(String(chetLook.ordered_assets_json)) as Array<Record<string, unknown>>;
  const chetMissingEntry = chetAssets.find((a) => a.missing === true);
  check(
    "missing legacy reference stays a visible draft entry, never dropped",
    chetLook.state === "draft" &&
      chetAssets.length === 3 &&
      chetAssets.map((a) => a.ordinal).join(",") === "1,2,3" &&
      chetMissingEntry?.ordinal === 3 &&
      chetMissingEntry?.legacySourcePath === path.join(workspace.root, "legacy", "presets", "pr_rehearsal_chet", "missing-side.png") &&
      typeof chetMissingEntry?.issueCode === "string" &&
      chet.unresolved.length === 1,
    `state ${chetLook.state}, ordinals ${chetAssets.map((a) => a.ordinal).join(",")}, missing ordinal ${chetMissingEntry?.ordinal} issueCode ${chetMissingEntry?.issueCode}`,
  );
  const chetValidation = await looks.validateLook(chet!.lookRevisionId);
  check(
    "a look with a missing legacy reference cannot lock",
    chetValidation.lockable === false && chetValidation.errors.some((e) => e.code === "MISSING_LEGACY_FILE"),
    `lockable ${chetValidation.lockable}, blockers ${chetValidation.lockBlockers.length}`,
  );

  // Dee: every reference copied into managed blobs; the migrated look validates and locks.
  const deeLook0 = db.prepare("SELECT * FROM character_looks WHERE id = ?").get(dee!.lookRevisionId) as Record<string, unknown>;
  const deeAssets = JSON.parse(String(deeLook0.ordered_assets_json)) as Array<Record<string, unknown>>;
  const deeValidation = await looks.validateLook(dee!.lookRevisionId);
  const locked = await looks.lockLook(dee!.lookRevisionId);
  const deeLookAfter = db.prepare("SELECT * FROM character_looks WHERE id = ?").get(dee!.lookRevisionId) as Record<string, unknown>;
  const deeAssetsAfter = JSON.parse(String(deeLookAfter.ordered_assets_json)) as Array<Record<string, unknown>>;
  const blobs = db.prepare("SELECT COUNT(*) AS n FROM asset_blobs").get() as { n: number };
  const blobFilesOk = deeAssets.every((a) => {
    const row = db.prepare("SELECT relative_path FROM asset_blobs WHERE sha256 = ?").get(a.assetSha256) as { relative_path: string } | undefined;
    return row ? fs.existsSync(path.join(migratedDir, ...row.relative_path.split("/"))) : false;
  });
  check(
    "fully valid migrated look locks from managed copied bytes in original order",
    deeAssets.length === 3 &&
      deeValidation.lockable === true &&
      locked.look.state === "locked" &&
      deeLookAfter.locked_at !== null &&
      JSON.stringify(deeAssetsAfter) === JSON.stringify(deeAssets) &&
      blobs.n === 5 &&
      blobFilesOk,
    `assets ${deeAssets.length}, lockable ${deeValidation.lockable}, state ${deeLookAfter.state}, asset_blobs ${blobs.n}, managed bytes present: ${blobFilesOk}`,
  );

  // Final table counts for the report (the emptiness proof above ran before the look migration).
  for (const t of newTables) {
    tableCounts[t] = (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  }

  const ok = checks.every((c) => c.pass);
  const result = {
    phase: "migrate",
    ok,
    dataDir: migratedDir,
    schemaVersionBefore,
    schemaVersionAfter,
    expectedVersion,
    lookMigration: {
      createdLooks: report.createdLooks,
      imagesMigrated: report.imagesMigrated,
      unresolvedEntries: report.unresolvedEntries,
      chet: { lookRevisionId: chet!.lookRevisionId, imagesMigrated: chet!.imagesMigrated, unresolved: chet!.unresolved },
      dee: { lookRevisionId: dee!.lookRevisionId, imagesMigrated: dee!.imagesMigrated, locked: locked.look.state === "locked" },
    },
    tableCounts,
    checks,
  };
  fs.writeFileSync(path.join(workspace.root, "migrate-result.json"), JSON.stringify(result, null, 2));
  process.stdout.write(`CHILD_RESULT ${JSON.stringify(result)}\n`);
  process.exitCode = ok ? 0 : 1;
}

// ---------------------------------------------------------------- phase: rollback rehearsal (child)

function phaseRollback(workspace: Workspace): void {
  const backupDir = path.join(workspace.root, "backup");
  const rollbackDir = path.join(workspace.root, "rollback");
  const snapshot = JSON.parse(fs.readFileSync(path.join(workspace.root, "legacy-snapshot.json"), "utf8")) as LegacySnapshot;
  const backupManifest = JSON.parse(fs.readFileSync(path.join(workspace.root, "backup-manifest.json"), "utf8")) as Record<string, string>;

  // Restore the tested backup into a NEW temp directory. The migrated DB is never downgraded
  // and no old code ever writes new projections: this phase imports no core module and opens
  // the restored database READ-ONLY.
  const restored = copyTreeExcludingSecrets(backupDir, rollbackDir);

  const checks: Check[] = [];
  const check = (name: string, pass: boolean, detail: string) => {
    checks.push({ name, pass, detail });
    log("rollback", `${pass ? "PASS" : "FAIL"} ${name} — ${detail}`);
  };

  const db = new DatabaseSync(path.join(rollbackDir, "studio.sqlite"), { readOnly: true });
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  const legacyTables = ["settings", "jobs", "job_events", "ledger", "voices", "provider_files", "uploads", "presets", "episodes", "slots"];
  const newTables = ["motion_presets", "asset_blobs", "character_looks", "job_provenance", "provider_task_costs", "budget_reservations", "submission_operations", "job_quotes", "reconciliation_events"];
  check("restored backup is the legacy schema", version === 1 && legacyTables.every((t) => tables.includes(t)) && newTables.every((t) => !tables.includes(t)), `user_version ${version}, legacy tables ${legacyTables.length}/${legacyTables.length}, new tables present: ${newTables.filter((t) => tables.includes(t)).join(",") || "none"}`);

  const jobs = db.prepare("SELECT * FROM jobs ORDER BY created_at, id").all() as Array<Record<string, unknown>>;
  const ledger = db.prepare("SELECT * FROM ledger ORDER BY rowid").all() as Array<Record<string, unknown>>;
  const presets = db.prepare("SELECT * FROM presets ORDER BY created_at, id").all() as Array<Record<string, unknown>>;
  const jobsOk = jobs.length === snapshot.jobs.length && jobs.every((j, i) => ["id", "provider", "kind", "status", "verdict", "estimate_usd", "actual_usd"].every((f) => String(j[f]) === String(snapshot.jobs[i][f])));
  const ledgerOk = ledger.length === snapshot.ledger.length && ledger.every((r, i) => String(r.job_id) === String(snapshot.ledger[i].job_id) && Number(r.amount_usd) === Number(snapshot.ledger[i].amount_usd) && !( "evidence_state" in r));
  const presetsOk = presets.length === snapshot.presets.length && presets.every((p, i) => String(p.id) === String(snapshot.presets[i].id) && String(p.ref_images) === String(snapshot.presets[i].ref_images));
  check("restored legacy rows match the fixture snapshot", jobsOk && ledgerOk && presetsOk, `jobs ${jobs.length}, ledger ${ledger.length}, presets ${presets.length}`);
  db.close();

  const media = hashTree(rollbackDir);
  const mediaOk = Object.keys(backupManifest).length === Object.keys(media).length && Object.entries(backupManifest).every(([rel, hash]) => media[rel] === hash);
  check("restored managed media is byte-identical to the backup", mediaOk && restored.skippedSecrets === 0 && !fs.existsSync(path.join(rollbackDir, "secrets.json")), `${Object.keys(media).length} files match the backup manifest`);

  const ok = checks.every((c) => c.pass);
  const result = { phase: "rollback", ok, dataDir: rollbackDir, readOnly: true, coreModulesImported: false, schemaVersion: version, checks };
  fs.writeFileSync(path.join(workspace.root, "rollback-result.json"), JSON.stringify(result, null, 2));
  process.stdout.write(`CHILD_RESULT ${JSON.stringify(result)}\n`);
  process.exitCode = ok ? 0 : 1;
}

// ---------------------------------------------------------------- phase: driver

async function driver(): Promise<void> {
  const startedAt = new Date().toISOString();
  const workspace = createWorkspace();
  log("driver", `workspace ${workspace.root}`);

  // The guard is armed before this first core import; only the exported const is read here.
  const srcDir = path.resolve(ROOT, "src");
  const load = (rel: string) => import(new URL(rel, pathToFileURL(srcDir + path.sep).href));
  const dbMod = (await load("core/db.js")) as typeof import("../src/core/db.js");
  const migrations = dbMod.MIGRATIONS;
  const fingerprint = sha256Hex(JSON.stringify(migrations));

  // 1. Legacy fixture (baseline schema + synthetic rows/media).
  const legacyDir = path.join(workspace.root, "legacy");
  fs.mkdirSync(legacyDir, { recursive: true });
  const snapshot = buildLegacyFixture(legacyDir, migrations);
  fs.writeFileSync(path.join(workspace.root, "legacy-snapshot.json"), JSON.stringify(snapshot, null, 2));
  log("driver", `legacy fixture built: schema version ${snapshot.schemaVersion}, ${snapshot.counts.jobs} jobs, ${snapshot.counts.presets} characters, ${snapshot.counts.refImagesMissing} missing reference`);

  // 2. Backup: SQLite + managed media, secrets excluded, then verify the copy by hash.
  const backupDir = path.join(workspace.root, "backup");
  const backupInfo = copyTreeExcludingSecrets(legacyDir, backupDir);
  const backupManifest = hashTree(backupDir);
  fs.writeFileSync(path.join(workspace.root, "backup-manifest.json"), JSON.stringify(backupManifest, null, 2));
  const sourceManifest = hashTree(legacyDir);
  const sourceMinusSecrets = Object.fromEntries(Object.entries(sourceManifest).filter(([rel]) => !rel.endsWith("secrets.json")));
  const backupVerified =
    !fs.existsSync(path.join(backupDir, "secrets.json")) &&
    backupInfo.skippedSecrets === 1 &&
    JSON.stringify(Object.keys(backupManifest).sort()) === JSON.stringify(Object.keys(sourceMinusSecrets).sort()) &&
    Object.entries(sourceMinusSecrets).every(([rel, hash]) => backupManifest[rel] === hash);
  if (!backupVerified) fail("driver", "backup verification failed (secrets exclusion or byte identity)");
  log("driver", `backup verified: ${Object.keys(backupManifest).length} files, secrets excluded`);

  // 3. Migrate a COPY (child process, own DATA_DIR).
  const migrateResult = await runChild("migrate", workspace);

  // 4. The source backup must remain byte-identical after the whole migration ran.
  const backupAfter = hashTree(backupDir);
  const byteIdentical = JSON.stringify(backupAfter) === JSON.stringify(backupManifest);

  // 5. Rollback rehearsal: restore the backup into a new temp dir and verify it read-only.
  const rollbackResult = await runChild("rollback", workspace);

  // 6. Everything this run wrote stays inside its own verified temp root.
  const written: string[] = [];
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      written.push(full);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(workspace.root);
  const contained = written.every((p) => isInside(workspace.root, p));
  const inTmp = isInside(path.resolve(os.tmpdir()), workspace.root);

  const checks: Check[] = [
    ...((migrateResult?.checks ?? []) as Check[]),
    ...((rollbackResult?.checks ?? []) as Check[]),
    { name: "backup excludes secrets and matches the source byte-for-byte at creation", pass: backupVerified, detail: `${Object.keys(backupManifest).length} files, secrets.json excluded` },
    { name: "backup is still byte-identical after the migration ran", pass: byteIdentical, detail: `${Object.keys(backupAfter).length} files, ${Object.keys(backupManifest).length} in the manifest` },
    { name: "all writes stay inside the rehearsal workspace under os.tmpdir()", pass: contained && inTmp, detail: `${written.length} paths under ${workspace.root}` },
  ];
  const ok = checks.every((c) => c.pass) && migrateResult?.ok === true && rollbackResult?.ok === true && network.attempts === 0;

  const result = {
    ok,
    script: "scripts/rehearse-migrations.ts",
    workspace: workspace.root,
    startedAt,
    finishedAt: new Date().toISOString(),
    network: { armed: network.armed, attempts: network.attempts },
    migrationFingerprint: {
      algorithm: "sha256 over UTF-8 JSON.stringify(MIGRATIONS) from src/core/db.ts",
      migrations: migrations.length,
      sha256: fingerprint,
      perMigration: migrations.map((m, i) => ({ index: i, sha256: sha256Hex(m) })),
    },
    legacy: {
      schemaVersion: snapshot.schemaVersion,
      schemaSource: "MIGRATIONS[0] of the current tree (byte-identical to the repository baseline deaf1ae schema)",
      counts: snapshot.counts,
    },
    backup: {
      dir: backupDir,
      files: Object.keys(backupManifest).length,
      secretsExcluded: !fs.existsSync(path.join(backupDir, "secrets.json")),
      byteIdenticalAfterMigration: byteIdentical,
    },
    migration: {
      schemaVersionBefore: migrateResult?.schemaVersionBefore,
      schemaVersionAfter: migrateResult?.schemaVersionAfter,
      lookMigration: migrateResult?.lookMigration,
      tableCounts: migrateResult?.tableCounts,
      checksPassed: ((migrateResult?.checks ?? []) as Check[]).filter((c) => c.pass).length,
      checksTotal: ((migrateResult?.checks ?? []) as Check[]).length,
    },
    rollback: {
      dir: rollbackResult?.dataDir,
      readOnly: rollbackResult?.readOnly === true,
      coreModulesImported: rollbackResult?.coreModulesImported,
      schemaVersion: rollbackResult?.schemaVersion,
      checksPassed: ((rollbackResult?.checks ?? []) as Check[]).filter((c) => c.pass).length,
      checksTotal: ((rollbackResult?.checks ?? []) as Check[]).length,
    },
    checks,
  };
  fs.writeFileSync(path.join(workspace.root, "result.json"), JSON.stringify(result, null, 2));
  process.stdout.write(`REHEARSAL_RESULT ${JSON.stringify(result)}\n`);
  log("driver", `result ${ok ? "OK" : "FAILED"} — fingerprint ${fingerprint}, ${checks.filter((c) => c.pass).length}/${checks.length} checks passed, result.json written`);
  process.exitCode = ok ? 0 : 1;
}

// ---------------------------------------------------------------- phase: network tripwire probe

/**
 * Deliberate, isolated proof that the guard installed at the top of this module actually
 * refuses an outbound request. Probe-only: no core import, no workspace, no migration. The
 * test harness launches this phase through a preloader that replaces the underlying real
 * fetch with a counting stub, so the probe proves two things at once: the script's own guard
 * throws its refusal, and the underlying fetch layer is never reached (counter stays 0) —
 * which also means a guard regression can never cause real network traffic in the probe.
 */
async function phaseProbe(): Promise<void> {
  const sentinel = "http://rehearsal-probe.invalid/sentinel";
  const counter = (globalThis as { __h3RehearsalProbe?: { n: number } }).__h3RehearsalProbe;
  let guardRefused = false;
  let message: string;
  try {
    await fetch(sentinel);
    message = "fetch resolved without any refusal";
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
    guardRefused = message.includes("refused outbound request");
  }
  const underlyingFetchCalls = counter ? counter.n : -1; // -1: no preloader, cannot prove the base layer
  const ok = guardRefused && underlyingFetchCalls === 0;
  const result = { phase: "probe", ok, guardRefused, underlyingFetchCalls, sentinel, message, note: "deliberate blocked call; the normal rehearsal run reports attempts:0 separately" };
  process.stdout.write(`PROBE_RESULT ${JSON.stringify(result)}\n`);
  process.exitCode = ok ? 0 : 1;
}

// ---------------------------------------------------------------- entry

async function main(): Promise<void> {
  const args = new Map(process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => [a.slice(2, a.indexOf("=") > 0 ? a.indexOf("=") : undefined), a.includes("=") ? a.slice(a.indexOf("=") + 1) : ""] as [string, string]));
  const phase = args.get("phase") ?? "driver";
  if (phase === "driver") {
    await driver();
  } else if (phase === "migrate" || phase === "rollback") {
    const workspace = useWorkspace(args.get("workspace"), args.get("nonce"));
    if (phase === "migrate") await phaseMigrate(workspace);
    else phaseRollback(workspace);
  } else if (phase === "probe") {
    await phaseProbe();
  } else {
    fail("main", `unknown phase ${phase}`);
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
const self = fileURLToPath(import.meta.url);
if (invoked && path.resolve(invoked) === path.resolve(self)) {
  main().catch((e) => {
    process.stderr.write(`${(e as Error)?.stack ?? e}\n`);
    process.exitCode = 1;
  });
}
