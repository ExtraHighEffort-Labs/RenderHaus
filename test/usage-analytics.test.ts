// I09a contract tests (higgsfield build spec §3.3, §8.3, §10, §13 I09): full-history SQLite
// aggregation, the one-slot acceptance fixture, killed spend, live verdict changes, frozen
// attribution, unknown/partial/legacy/zero accounting, kept-second provenance and safe CSV.
// Real isolated SQLite data only; deterministic synthetic jobs/media; no provider calls, no
// network, no keys and no tracked media fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-usage-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

// This slice is read-only and must never touch a provider. Fail loudly if any code path tries.
globalThis.fetch = (async () => {
  throw new Error("usage analytics tests must not make network/provider calls");
}) as typeof fetch;

// Imported only after the isolated data dir env is in place.
const { getDb } = await import("../src/core/db.js");
const jobs = await import("../src/core/jobs.js");
const prov = await import("../src/core/provenance.js");
const spend = await import("../src/core/spend.js");
const analytics = await import("../src/core/usage-analytics.js");

const db = getDb();
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const BASE_TIME = Date.UTC(2024, 0, 1);
const sha = (n: number): string => n.toString(16).padStart(64, "0");

const CHARACTER_ID = "pr_usage_chet";
const LOOK_ID = "look_usage_chet_v1";
const LOOK_ID_2 = "look_usage_chet_v2";
const EPISODE_ID = "ep_usage_fixture";
const SLOT_ID = "slot_usage_fixture";

function insertEpisode(id: string): void {
  db.prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, `Episode ${id}`, NOW, NOW);
}

function insertSlot(id: string, episodeId: string, position: number): void {
  db.prepare(
    `INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', '', '', 'ref2va', ?, ?)`,
  ).run(id, episodeId, position, CHARACTER_ID, NOW, NOW);
}

function seedReference(): void {
  db.prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, created_at, updated_at) VALUES (?, ?, 'anchor', 'voice-1', 'Fixture Voice', ?, ?)")
    .run(CHARACTER_ID, "Chet Weights", NOW, NOW);
  db.prepare(
    `INSERT INTO motion_presets (id, version, name, description, template_text, defaults_json, field_schema_json, active, created_at)
     VALUES ('locked-presenter', 1, 'Locked Presenter', 'Fixture template', 'template', '{}', '{}', 1, ?)`,
  ).run(NOW);
  prov.insertCharacterLook({
    id: LOOK_ID,
    characterId: CHARACTER_ID,
    lookKey: "default",
    revision: 1,
    displayName: "Default On-Air",
    state: "locked",
    orderedAssets: [{ assetSha256: sha(1), displayName: "front.png", ordinal: 1, viewKind: "front_portrait" }],
    continuityNotes: "Frozen fixture look.",
    visualLook: "flat illustration",
    voiceConfig: { voiceId: "voice-1", settingsByModel: {} },
    lockedAt: NOW,
  });
  prov.insertCharacterLook({
    id: LOOK_ID_2,
    characterId: CHARACTER_ID,
    lookKey: "default",
    revision: 2,
    displayName: "Renamed Default",
    state: "locked",
    orderedAssets: [{ assetSha256: sha(2), displayName: "front-2.png", ordinal: 1, viewKind: "front_portrait" }],
    continuityNotes: "Later look that must not reattribute old jobs.",
    visualLook: "flat illustration",
    voiceConfig: { voiceId: "voice-1", settingsByModel: {} },
    lockedAt: NOW + 1,
  });
}

type ManifestOptions = {
  characterName?: string;
  lookName?: string;
  lookRevisionId?: string;
  templateId?: string;
  templateVersion?: number;
};

function videoManifest(opts: ManifestOptions = {}): Record<string, unknown> {
  const lookRevisionId = opts.lookRevisionId ?? LOOK_ID;
  return {
    manifestVersion: 1,
    compiler: { version: "usage-test-compiler-v1", motionPreset: { id: opts.templateId ?? "locked-presenter", version: opts.templateVersion ?? 1 } },
    provider: "minimax",
    model: "MiniMax-H3",
    mode: "ref2va",
    finalPrompt: "Frozen test prompt.",
    request: { durationS: 10, ratio: "9:16", resolution: "768P" },
    character: { id: CHARACTER_ID, displayName: opts.characterName ?? "Chet Weights" },
    look: {
      lookRevisionId,
      characterId: CHARACTER_ID,
      characterDisplayName: opts.characterName ?? "Chet Weights",
      lookKey: "default",
      revision: lookRevisionId === LOOK_ID ? 1 : 2,
      displayName: opts.lookName ?? "Default On-Air",
      continuityNotes: "Frozen fixture look.",
      visualLook: "flat illustration",
      voiceConfig: null,
      assets: [{ assetSha256: sha(3), displayName: "front.png", ordinal: 1 }],
      lockedAt: NOW,
    },
    media: [],
    voice: null,
    recast: null,
    delivery: null,
    outputs: null,
  };
}

function voiceManifest(text: string, characters: number): Record<string, unknown> {
  return {
    manifestVersion: 1,
    compiler: { version: "usage-test-compiler-v1", motionPreset: null },
    provider: "elevenlabs",
    model: "eleven_v4",
    mode: "tts",
    finalPrompt: "",
    request: { durationS: null, ratio: null, resolution: null },
    character: null,
    look: null,
    media: [],
    voice: { jobId: null, script: text, modelId: "eleven_v4", settings: null, inputCharacters: characters, audio: null },
    recast: null,
    delivery: null,
    outputs: null,
  };
}

function estimate(provider: "minimax" | "elevenlabs", totalUsd: number, units: { kind: "seconds" | "characters"; value: number }) {
  return { provider, totalUsd, lines: [], units, notes: [] };
}

function videoOutput(jobId: string, durationS: number | null) {
  return [{ path: path.join(DATA, "jobs", jobId, "take.mp4"), name: "take.mp4", kind: "video" as const, mime: "video/mp4", bytes: 10, durationS, role: "main" as const }];
}

type SeedJobOptions = {
  provider?: "minimax" | "elevenlabs";
  kind?: jobs.JobKind;
  lane?: jobs.Lane;
  label?: string;
  params?: Record<string, unknown>;
  totalUsd?: number;
  units?: { kind: "seconds" | "characters"; value: number };
  parentId?: string | null;
  episodeId?: string | null;
  slotId?: string | null;
  status?: jobs.JobStatus;
  verdict?: jobs.Verdict;
  outputs?: unknown[];
  withOutputFile?: boolean;
  createdAt?: number;
};

function makeJob(opts: SeedJobOptions = {}): jobs.Job {
  const provider = opts.provider ?? "minimax";
  const kind = opts.kind ?? "h3_generate";
  const units = opts.units ?? (provider === "minimax" ? { kind: "seconds" as const, value: 10 } : { kind: "characters" as const, value: 150 });
  const job = jobs.createJob({
    provider,
    kind,
    lane: opts.lane ?? (provider === "elevenlabs" ? "voice" : "desk"),
    label: opts.label ?? "usage fixture",
    params: opts.params ?? { duration: 10 },
    estimate: estimate(provider, opts.totalUsd ?? 0.8, units),
    parentId: opts.parentId ?? null,
    episodeId: opts.episodeId ?? null,
    slotId: opts.slotId ?? null,
    source: "dashboard",
  });
  const status = opts.status ?? "succeeded";
  const outputs = (opts.outputs ?? []).map((entry) => {
    const output = entry as Record<string, unknown>;
    if (typeof output.path !== "string") return entry;
    const outputPath = output.path.replace("__JOB__", job.id);
    if (opts.withOutputFile) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, "deterministic synthetic media placeholder");
    }
    return { ...output, path: outputPath };
  });
  jobs.patchJob(
    job.id,
    {
      status,
      completedAt: status === "succeeded" || status === "failed" || status === "canceled" ? NOW : null,
      outputs,
      actualUsd: status === "succeeded" ? opts.totalUsd ?? 0.8 : null,
    },
    "usage fixture",
  );
  if (opts.verdict !== undefined) jobs.patchJob(job.id, { verdict: opts.verdict });
  if (opts.createdAt !== undefined) db.prepare("UPDATE jobs SET created_at = ? WHERE id = ?").run(opts.createdAt, job.id);
  return jobs.getJob(job.id)!;
}

function addVideoProvenance(job: jobs.Job, opts: { operation?: prov.JobOperation; parent?: jobs.Job | null; frozenSlot?: Record<string, unknown> | null; manifest?: Record<string, unknown> } = {}): void {
  prov.createJobProvenance({
    jobId: job.id,
    parentJobId: opts.parent?.id ?? null,
    operation: opts.operation ?? prov.jobKindToOperation(job.kind),
    motionPreset: { id: "locked-presenter", version: 1 },
    characterId: CHARACTER_ID,
    lookRevisionId: LOOK_ID,
    frozenSlot: opts.frozenSlot ?? { id: SLOT_ID, episodeId: EPISODE_ID, position: 1, presetId: CHARACTER_ID },
    compilerVersion: "usage-test-compiler-v1",
    manifest: (opts.manifest ?? videoManifest()) as any,
    rateSnapshot: prov.MINIMAX_H3_RATE_V1,
  });
}

function addVoiceProvenance(job: jobs.Job, text: string, characters: number): void {
  prov.createJobProvenance({
    jobId: job.id,
    operation: "voice",
    characterId: null,
    lookRevisionId: null,
    frozenSlot: null,
    compilerVersion: "usage-test-compiler-v1",
    manifest: voiceManifest(text, characters) as any,
    rateSnapshot: prov.ELEVENLABS_RATE_V1,
  });
}

// I11 selected-delivery fixtures stay out of the locked-presenter/Chet filter groups.
function addBareVideoProvenance(job: jobs.Job, frozenSlot: Record<string, unknown>): void {
  prov.createJobProvenance({
    jobId: job.id,
    operation: "generate",
    motionPreset: null,
    characterId: null,
    lookRevisionId: null,
    frozenSlot,
    compilerVersion: "usage-test-compiler-v1",
    manifest: { ...videoManifest(), character: null, look: null, compiler: { version: "usage-test-compiler-v1", motionPreset: null } } as any,
    rateSnapshot: prov.MINIMAX_H3_RATE_V1,
  });
}

function addUsage(job: jobs.Job, microUsd: number, reportedUsage: Record<string, unknown> = {}): void {
  prov.recordProviderTaskCost({
    jobId: job.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: prov.jobKindToOperation(job.kind),
    state: "terminal",
    evidence: "usage",
    calculatedMicroUsd: microUsd,
    reportedUsage,
  });
}

function addTask(job: jobs.Job, evidence: prov.TaskCostEvidence, state: prov.TaskCostState, microUsd: number | null = null, reportedUsage: Record<string, unknown> | null = null): void {
  prov.recordProviderTaskCost({
    jobId: job.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: prov.jobKindToOperation(job.kind),
    state,
    evidence,
    calculatedMicroUsd: microUsd,
    reportedUsage,
  });
}

function addLedger(job: jobs.Job, usd: number, units: { kind: "seconds" | "characters"; value: number }, opts: { evidence?: string; basis?: string } = {}): void {
  spend.recordSpend(job, usd, units, opts.basis ?? "fixture ledger basis");
  if (opts.evidence) db.prepare("UPDATE ledger SET evidence_state = ? WHERE job_id = ?").run(opts.evidence, job.id);
}

function reserve(job: jobs.Job, microUsd: number, remainingMicroUsd = microUsd): void {
  prov.createBudgetReservation({ jobId: job.id, quoteMicroUsd: microUsd });
  if (remainingMicroUsd !== microUsd) prov.adjustBudgetReservation(job.id, { remainingMicroUsd });
}

// ---------------------------------------------------------------- acceptance fixture (§8.3)

seedReference();
insertEpisode(EPISODE_ID);
insertSlot(SLOT_ID, EPISODE_ID, 1);

const voice = makeJob({
  provider: "elevenlabs",
  kind: "el_tts",
  lane: "voice",
  label: "Slot voice",
  params: { text: "Fixture line", characters: 150, voiceId: "voice-1", modelTier: "fast", modelId: "eleven_v4" },
  totalUsd: 0.012,
  units: { kind: "characters", value: 150 },
  episodeId: EPISODE_ID,
  slotId: SLOT_ID,
});
addVoiceProvenance(voice, "Fixture line", 150);
addUsage(voice, 12_000, { characters: 150, credits: 150, source: "history" });
addLedger(voice, 0.012, { kind: "characters", value: 150 }, { evidence: "usage_calculated", basis: "ElevenLabs history: 150 credits" });

const base = makeJob({
  label: "Original 768P preview",
  totalUsd: 0.8,
  episodeId: EPISODE_ID,
  slotId: SLOT_ID,
  outputs: videoOutput("__JOB__", 10),
});
addVideoProvenance(base, { operation: "generate" });
addUsage(base, 800_000, { output_seconds: 10 });
addLedger(base, 0.8, { kind: "seconds", value: 10 }, { evidence: "usage_calculated", basis: "MiniMax output 10 s @ 768P" });
jobs.setVerdict(base.id, "superseded");

const killedReroll = makeJob({
  label: "=Killed reroll",
  totalUsd: 0.8,
  parentId: base.id,
  episodeId: EPISODE_ID,
  slotId: SLOT_ID,
  outputs: videoOutput("__JOB__", 10),
});
addVideoProvenance(killedReroll, { operation: "reroll", parent: base });
addUsage(killedReroll, 800_000, { output_seconds: 10 });
addLedger(killedReroll, 0.8, { kind: "seconds", value: 10 }, { evidence: "usage_calculated" });
jobs.setVerdict(killedReroll.id, "killed");

const replacement = makeJob({
  label: "Replacement preview",
  totalUsd: 0.8,
  parentId: base.id,
  episodeId: EPISODE_ID,
  slotId: SLOT_ID,
  outputs: videoOutput("__JOB__", 10),
});
addVideoProvenance(replacement, { operation: "generate", parent: base });
addUsage(replacement, 800_000, { output_seconds: 10 });
addLedger(replacement, 0.8, { kind: "seconds", value: 10 }, { evidence: "usage_calculated" });
jobs.setVerdict(replacement.id, "superseded");

const final2k = makeJob({
  kind: "h3_upscale",
  label: "=2K final",
  totalUsd: 0.5,
  parentId: replacement.id,
  episodeId: EPISODE_ID,
  slotId: SLOT_ID,
  outputs: videoOutput("__JOB__", 10),
});
addVideoProvenance(final2k, { operation: "regenerate", parent: replacement });
addUsage(final2k, 500_000, { output_seconds: 10 });
addLedger(final2k, 0.5, { kind: "seconds", value: 10 }, { evidence: "usage_calculated" });
jobs.setVerdict(final2k.id, "kept");

// The voice is deliberately shared by every video attempt; its charge must appear once.
db.prepare(`UPDATE jobs SET depends_on = ? WHERE id IN (?, ?, ?, ?)`).run(voice.id, base.id, killedReroll.id, replacement.id, final2k.id);

// ---------------------------------------------------------------- accounting-state fixtures

function bucketJob(episode: string, label: string, totalUsd: number, status: jobs.JobStatus = "succeeded"): jobs.Job {
  insertEpisode(episode);
  return makeJob({ label, totalUsd, episodeId: episode, status, params: { duration: 10 } });
}

const unknownJob = bucketJob("ep_usage_unknown", "Unknown outcome", 0.5, "failed");
addTask(unknownJob, "unknown", "unknown", null);

const partialJob = bucketJob("ep_usage_partial", "Partially settled", 0.05);
addUsage(partialJob, 30_000, { output_seconds: 1 });
addLedger(partialJob, 0.03, { kind: "seconds", value: 1 }, { evidence: "partial" });
reserve(partialJob, 50_000, 20_000);

const legacyJob = bucketJob("ep_usage_legacy", "Legacy baseline", 0.07);
addLedger(legacyJob, 0.07, { kind: "seconds", value: 2 }, { evidence: "legacy_unverified", basis: "legacy basis https://provider.example/long-lived?view=full" });

const zeroJob = bucketJob("ep_usage_zero", "Explicit zero", 0.0, "failed");
addTask(zeroJob, "confirmed_zero", "rejected", 0);
addLedger(zeroJob, 0, { kind: "seconds", value: 0 }, { evidence: "confirmed_zero", basis: "Rejected before acceptance" });

const provisionalJob = bucketJob("ep_usage_provisional", "Provisional output", 0.05);
addTask(provisionalJob, "request_estimate", "terminal", 50_000, { output_seconds: 1 });
addLedger(provisionalJob, 0.05, { kind: "seconds", value: 1 }, { basis: "Request estimate - no provider usage" });

const missingUsageJob = bucketJob("ep_usage_missingusage", "Missing accepted usage", 0.8);
addTask(missingUsageJob, "request_estimate", "terminal", null);

const chargedFailure = bucketJob("ep_usage_failed", "Charged failure", 0.2, "failed");
addUsage(chargedFailure, 200_000, { output_seconds: 2 });
addLedger(chargedFailure, 0.2, { kind: "seconds", value: 2 }, { evidence: "usage_calculated", basis: "Accepted then failed; billed" });

// I07B alignment: voice ledger.units is the raw character quantity; history credits and the
// captured rate snapshot can live in ledger.attribution_json, never as raw characters.
const EP_I07B = "ep_usage_i07b";
insertEpisode(EP_I07B);
const i07bVoice = makeJob({
  provider: "elevenlabs",
  kind: "el_tts",
  lane: "voice",
  label: "I07B voice",
  params: { text: "No params characters here", voiceId: "voice-1", modelTier: "fast", modelId: "eleven_v4" },
  totalUsd: 0.012,
  units: { kind: "characters", value: 150 },
  episodeId: EP_I07B,
});
addUsage(i07bVoice, 12_000, { characters: 150 });
addLedger(i07bVoice, 0.012, { kind: "characters", value: 150 }, { evidence: "usage_calculated", basis: "I07B ledger" });
db.prepare("UPDATE ledger SET attribution_json = ? WHERE job_id = ?").run(
  JSON.stringify({
    operation: "voice",
    rateVersion: "i07b-voice-rate",
    capturedRateSnapshot: { version: "i07b-voice-rate", checkedAtIsoDate: "2026-10-24" },
    reportedConsumption: { credits: 140, from: 1000, to: 1140 },
  }),
  i07bVoice.id,
);

// No-slot lineage family: two kept takes in one family must contribute one current final only.
const EP_FAMILY = "ep_usage_family";
insertEpisode(EP_FAMILY);
const familyPreview = makeJob({ label: "Family preview", totalUsd: 0.1, episodeId: EP_FAMILY, outputs: videoOutput("__JOB__", 4) });
addUsage(familyPreview, 100_000, { output_seconds: 4 });
addLedger(familyPreview, 0.1, { kind: "seconds", value: 4 }, { evidence: "usage_calculated" });
jobs.setVerdict(familyPreview.id, "kept");
const familyFinal = makeJob({ label: "Family final", totalUsd: 0.1, parentId: familyPreview.id, episodeId: EP_FAMILY, outputs: videoOutput("__JOB__", 9) });
addUsage(familyFinal, 100_000, { output_seconds: 9 });
addLedger(familyFinal, 0.1, { kind: "seconds", value: 9 }, { evidence: "usage_calculated" });
jobs.setVerdict(familyFinal.id, "kept");

// ---------------------------------------------------------------- null/probed kept duration fixtures

const EP_NODUR = "ep_usage_nodur";
insertEpisode(EP_NODUR);
insertSlot("slot_usage_nodur", EP_NODUR, 2);
const noDurationJob = makeJob({
  label: "Kept but undelivered duration",
  totalUsd: 0.1,
  episodeId: EP_NODUR,
  slotId: "slot_usage_nodur",
  params: { duration: 10 },
  outputs: videoOutput("__JOB__", null),
});
addVideoProvenance(noDurationJob, { operation: "generate", frozenSlot: { id: "slot_usage_nodur", episodeId: EP_NODUR, position: 2 } });
addUsage(noDurationJob, 100_000, { output_seconds: 1 });
addLedger(noDurationJob, 0.1, { kind: "seconds", value: 1 }, { evidence: "usage_calculated" });
jobs.setVerdict(noDurationJob.id, "kept");

// A second kept job with a missing stored duration but a local file: a probe is allowed.
const EP_PROBED = "ep_usage_probed";
insertEpisode(EP_PROBED);
insertSlot("slot_usage_probed", EP_PROBED, 3);
const probedJob = makeJob({
  label: "Kept with local file",
  totalUsd: 0.2,
  episodeId: EP_PROBED,
  slotId: "slot_usage_probed",
  params: { duration: 10 },
  outputs: videoOutput("__JOB__", null),
  withOutputFile: true,
});
addVideoProvenance(probedJob, { operation: "generate", frozenSlot: { id: "slot_usage_probed", episodeId: EP_PROBED, position: 3 } });
addUsage(probedJob, 200_000, { output_seconds: 2 });
addLedger(probedJob, 0.2, { kind: "seconds", value: 2 }, { evidence: "usage_calculated" });
jobs.setVerdict(probedJob.id, "kept");

// ---------------------------------------------------------------- CSV injection/quoting fixture

const EP_CSV = "ep_usage_csv";
insertEpisode(EP_CSV);
const csvLabels = ["=SUM(A1:A2)", "  @cmd", "hello, \"world\"\nsecond line", "-2", "+1"];
const csvJobs: jobs.Job[] = [];
for (const [i, label] of csvLabels.entries()) {
  const job = makeJob({ label, totalUsd: 0.01, episodeId: EP_CSV, createdAt: BASE_TIME + 10_000 + i, outputs: [] });
  addLedger(job, 0.01, { kind: "seconds", value: 1 }, { evidence: "legacy_unverified", basis: "CSV fixture" });
  csvJobs.push(job);
}

// ---------------------------------------------------------------- >1000 historical rows (direct, deterministic)

const BULK_COUNT = 1005;
{
  const estimateJson = JSON.stringify({ provider: "minimax", totalUsd: 0.01, lines: [], units: { kind: "seconds", value: 1 }, notes: [] });
  const insJob = db.prepare(
    `INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, actual, actual_usd, outputs, source, attempts, next_run_at, created_at, submitted_at, completed_at, updated_at)
     VALUES (?, 'minimax', 'h3_recast', 'recast', ?, 'succeeded', '{}', ?, 0.01, ?, 0.01, '[]', 'dashboard', 1, 0, ?, ?, ?, ?)`,
  );
  const insLedger = db.prepare(
    `INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, evidence_state)
     VALUES (?, 'minimax', 0.01, 'seconds', 1, 'Bulk legacy fixture', ?, 'legacy_unverified')`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let i = 0; i < BULK_COUNT; i++) {
      const id = `h3_bulk_${String(i).padStart(4, "0")}`;
      const at = BASE_TIME + i * 1000;
      insJob.run(id, `Bulk recast ${i}`, estimateJson, JSON.stringify({ provider: "minimax", totalUsd: 0.01, lines: [], units: { kind: "seconds", value: 1 }, notes: [], basis: "bulk" }), at, at, at, at);
      insLedger.run(id, at);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ---------------------------------------------------------------- tests

test("§8.3 one-slot fixture: confirmed production, killed spend, one voice charge and kept seconds", async () => {
  const report = await analytics.queryUsageAnalytics({ slotId: SLOT_ID });
  assert.equal(report.completeness.counts.jobs, 5);
  assert.equal(report.production.confirmedMicroUsd, 2_912_000);
  assert.ok(Math.abs(report.production.confirmedUsd - 2.912) < 1e-12);
  assert.equal(report.production.killedMicroUsd, 800_000);
  assert.ok(Math.abs(report.production.killedUsd - 0.8) < 1e-12);
  assert.equal(report.production.reservedMicroUsd, 0);
  assert.equal(report.production.provisionalMicroUsd, 0);
  assert.equal(report.production.unknownMicroUsd, 0);
  assert.equal(report.voice.jobs, 1);
  assert.equal(report.voice.confirmedMicroUsd, 12_000);
  assert.equal(report.kept.finalVideos, 1);
  assert.equal(report.kept.finals[0].jobId, final2k.id);
  assert.equal(report.kept.totalSeconds, 10);
  assert.equal(report.kept.unknownDurations, 0);
  assert.ok(Math.abs((report.kept.costPerKeptVideoSecondUsd ?? 0) - 0.2912) < 1e-12);
  assert.equal(report.kept.ratioExact, true);
  assert.equal(report.inputQuantities.rawInputCharacters, 150);
  assert.equal(report.inputQuantities.reportedConsumptionCredits, 150);
  assert.equal(report.inputQuantities.reportedConsumptionEvidence, "usage");
  assert.equal(report.inputQuantities.reportedConsumptionAttempts, 1);
  assert.equal(report.inputQuantities.legacyLedgerCharacters, 0);
  assert.equal(report.groups.byCharacter.find((g) => g.label === "Chet Weights")?.jobs, 4);
  assert.equal(report.groups.byCharacter.find((g) => g.label === "Unassigned")?.jobs, 1);
  assert.equal(report.groups.bySlot.find((g) => g.key === SLOT_ID)?.label, "Slot 1");
  assert.equal(report.groups.byTemplateVersion.find((g) => g.key === "locked-presenter")?.version, 1);

  const rows = await analytics.exportUsageCsv({ slotId: SLOT_ID });
  assert.equal(rows.data.length, 5);
  const byId = new Map(rows.data.map((r) => [r.jobId, r]));
  assert.equal(byId.get(base.id)?.lineage.chainConfirmedMicroUsd, 2_900_000);
  assert.equal(byId.get(base.id)?.lineage.jobConfirmedMicroUsd, 800_000);
  assert.equal(byId.get(killedReroll.id)?.lineage.chainConfirmedMicroUsd, 2_900_000);
  assert.equal(byId.get(voice.id)?.lineage.chainConfirmedMicroUsd, 12_000);
  assert.equal(byId.get(final2k.id)?.durations.keptSeconds, 10);
  assert.equal(byId.get(killedReroll.id)?.durations.keptSecondsSource, "not_kept");
  assert.equal(byId.get(base.id)?.cost.rateVersion, "minimax-h3-base-2026-10-24");
  assert.equal(byId.get(base.id)?.cost.rateCheckedAtIsoDate, "2026-10-24");
  assert.equal(byId.get(base.id)?.compilerVersion, "usage-test-compiler-v1");
  assert.ok((byId.get(base.id)?.manifestSha256 ?? "").length === 64);
  assert.equal(byId.get(voice.id)?.cost.rateVersion, "elevenlabs-api-list-2026-10-24");
  assert.ok(rows.text.includes("rate_version"));
  assert.ok(rows.text.includes("minimax-h3-base-2026-10-24"));
  assert.ok(rows.text.includes("768P"));
  assert.equal(byId.get(base.id)?.cost.rateSnapshotRates?.outputPerSecondMicroUsd != null, true);
});

test("killed spend is live: clearing the verdict removes the killed view, never the charge", async () => {
  const before = await analytics.queryUsageAnalytics({ slotId: SLOT_ID });
  assert.equal(before.production.killedMicroUsd, 800_000);
  jobs.setVerdict(killedReroll.id, null);
  const cleared = await analytics.queryUsageAnalytics({ slotId: SLOT_ID });
  assert.equal(cleared.production.killedMicroUsd, 0);
  assert.equal(cleared.production.confirmedMicroUsd, 2_912_000);
  const rows = await analytics.exportUsageCsv({ slotId: SLOT_ID });
  assert.equal(rows.data.find((r) => r.jobId === killedReroll.id)?.cost.confirmedMicroUsd, 800_000);
  jobs.setVerdict(killedReroll.id, "killed");
});

test("current character name/default look changes do not reattribute frozen jobs", async () => {
  const before = await analytics.queryUsageAnalytics({ slotId: SLOT_ID });
  const frozenCharacter = before.groups.byCharacter.find((g) => g.key === CHARACTER_ID);
  const frozenLook = before.groups.byLook.find((g) => g.key === LOOK_ID);
  assert.equal(frozenCharacter?.label, "Chet Weights");
  assert.equal(frozenLook?.label, "Default On-Air");

  db.prepare("UPDATE presets SET name = ?, default_look_id = ? WHERE id = ?").run("Chet Renamed", LOOK_ID_2, CHARACTER_ID);
  const after = await analytics.queryUsageAnalytics({ slotId: SLOT_ID });
  assert.equal(after.groups.byCharacter.find((g) => g.key === CHARACTER_ID)?.label, "Chet Weights");
  assert.equal(after.groups.byLook.find((g) => g.key === LOOK_ID)?.label, "Default On-Air");
  assert.equal(after.groups.byLook.some((g) => g.key === LOOK_ID_2), false);
  assert.equal(after.completeness.counts.jobs, 5);

  const oldLook = await analytics.queryUsageAnalytics({ lookRevisionId: LOOK_ID });
  assert.equal(oldLook.completeness.counts.jobs, 6);
  const newLook = await analytics.queryUsageAnalytics({ lookRevisionId: LOOK_ID_2 });
  assert.equal(newLook.completeness.counts.jobs, 0);
});

test("unknown, partial, legacy, provisional and explicit-zero states stay distinct", async () => {
  const unknown = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_unknown" });
  assert.equal(unknown.production.confirmedMicroUsd, 0);
  assert.equal(unknown.production.unknownMicroUsd, 500_000);
  assert.equal(unknown.production.reservedMicroUsd, 0);
  assert.equal(unknown.completeness.counts.unknownJobs, 1);
  assert.equal(unknown.completeness.confirmedComplete, false);

  const partial = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_partial" });
  assert.equal(partial.production.confirmedMicroUsd, 30_000);
  assert.equal(partial.production.reservedMicroUsd, 20_000);
  assert.equal(partial.completeness.counts.partialJobs, 1);
  assert.equal(partial.completeness.exact, false);

  const legacy = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_legacy" });
  assert.equal(legacy.production.confirmedMicroUsd, 70_000);
  assert.equal(legacy.production.legacyBaselineMicroUsd, 70_000);
  assert.equal(legacy.completeness.counts.legacyJobs, 1);
  assert.equal(legacy.completeness.counts.confirmedUsageJobs, 0);
  assert.equal(legacy.groups.byCharacter[0].label, "Unknown/Legacy");
  assert.equal(legacy.groups.byLook[0].label, "Unknown/Legacy");
  const legacyCsv = await analytics.exportUsageCsv({ episodeId: "ep_usage_legacy" });
  assert.equal(legacyCsv.text.includes("provider.example"), false);
  assert.ok(legacyCsv.text.includes("[provider-url-redacted]"));

  const provisional = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_provisional" });
  assert.equal(provisional.production.confirmedMicroUsd, 0);
  assert.equal(provisional.production.provisionalMicroUsd, 50_000);
  assert.equal(provisional.completeness.counts.provisionalJobs, 1);
  assert.equal(provisional.completeness.exact, false);

  const missingUsage = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_missingusage" });
  assert.equal(missingUsage.production.confirmedMicroUsd, 0);
  assert.equal(missingUsage.production.provisionalMicroUsd, 800_000);
  assert.equal(missingUsage.completeness.counts.missingUsageJobs, 1);
  assert.equal(missingUsage.completeness.exact, false);

  const zero = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_zero" });
  assert.equal(zero.production.confirmedMicroUsd, 0);
  assert.equal(zero.production.unknownMicroUsd, 0);
  assert.equal(zero.completeness.counts.confirmedZeroJobs, 1);
  assert.equal(zero.completeness.confirmedComplete, true);
  assert.equal(zero.completeness.counts.missingUsageJobs, 0);

  const failed = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_failed" });
  assert.equal(failed.production.confirmedMicroUsd, 200_000);
  assert.equal(failed.completeness.counts.jobs, 1);
});

test("full history: >1000 jobs aggregate in SQL and CSV is complete, filtered and untruncated", async () => {
  const report = await analytics.queryUsageAnalytics({ provider: "minimax", lane: "recast" });
  assert.equal(report.completeness.counts.jobs, BULK_COUNT);
  assert.equal(report.production.confirmedMicroUsd, BULK_COUNT * 10_000);
  assert.equal(report.production.legacyBaselineMicroUsd, BULK_COUNT * 10_000);
  assert.equal(report.groups.byLane.length, 1);
  assert.equal(report.groups.byLane[0].jobs, BULK_COUNT);

  const exported = await analytics.exportUsageCsv({ provider: "minimax", lane: "recast" });
  assert.equal(exported.data.length, BULK_COUNT);
  const lines = [...exported.iterator()];
  assert.equal(lines.length, BULK_COUNT + 1);
  assert.equal(lines[0], analytics.usageCsvHeaderLine());
  assert.equal(exported.text.includes(DATA), false);
  assert.equal(exported.text.includes("deterministic synthetic media placeholder"), false);

  const streamed: string[] = [];
  for await (const line of analytics.iterateUsageCsv({ provider: "minimax", lane: "recast" })) streamed.push(line);
  assert.equal(streamed.length, BULK_COUNT + 1);

  const typedRows: string[] = [];
  for await (const row of analytics.iterateUsageRows({ provider: "minimax", lane: "recast" })) typedRows.push(row.jobId);
  assert.equal(typedRows.length, BULK_COUNT);

  const windowed = await analytics.queryUsageAnalytics({
    lane: "recast",
    createdFrom: new Date(BASE_TIME).toISOString(),
    createdTo: new Date(BASE_TIME + 100 * 1000).toISOString(),
  });
  assert.equal(windowed.completeness.counts.jobs, 100);
  assert.equal(windowed.window.toExclusive, true);
});

test("filters intersect provider/lane/status/verdict/template/character/look/episode/slot/time", async () => {
  const killedOnly = await analytics.queryUsageAnalytics({ slotId: SLOT_ID, verdict: "killed" });
  assert.equal(killedOnly.completeness.counts.jobs, 1);
  assert.equal(killedOnly.production.confirmedMicroUsd, 800_000);
  assert.equal(killedOnly.kept.finalVideos, 0);
  assert.equal(killedOnly.kept.costPerKeptVideoSecondUsd, null);

  const voiceOnly = await analytics.queryUsageAnalytics({ slotId: SLOT_ID, provider: "elevenlabs" });
  assert.equal(voiceOnly.completeness.counts.jobs, 1);
  assert.equal(voiceOnly.production.confirmedMicroUsd, 12_000);

  const succeeded = await analytics.queryUsageAnalytics({ slotId: SLOT_ID, status: "succeeded" });
  assert.equal(succeeded.completeness.counts.jobs, 5);
  const failedStatus = await analytics.queryUsageAnalytics({ episodeId: "ep_usage_unknown", status: "failed" });
  assert.equal(failedStatus.completeness.counts.jobs, 1);

  const byTemplate = await analytics.queryUsageAnalytics({ motionPresetId: "locked-presenter", motionPresetVersion: 1 });
  assert.equal(byTemplate.completeness.counts.jobs, 6);
  const wrongTemplate = await analytics.queryUsageAnalytics({ motionPresetId: "locked-presenter", motionPresetVersion: 2 });
  assert.equal(wrongTemplate.completeness.counts.jobs, 0);

  const byCharacter = await analytics.queryUsageAnalytics({ characterId: CHARACTER_ID, provider: "minimax" });
  assert.equal(byCharacter.completeness.counts.jobs, 6);
});

test("safe CSV quotes newlines and neutralizes formula-leading user strings", async () => {
  assert.equal(analytics.usageCsvCell("=1+1"), '"\'=1+1"');
  assert.equal(analytics.usageCsvCell("  @cmd"), '"\'  @cmd"');
  assert.equal(analytics.usageCsvCell("+1"), '"\'+1"');
  assert.equal(analytics.usageCsvCell("-2"), '"\'-2"');
  assert.equal(analytics.usageCsvCell('a,"b"\nc'), '"a,""b""\nc"');

  const exported = await analytics.exportUsageCsv({ episodeId: EP_CSV });
  assert.equal(exported.data.length, csvLabels.length);
  assert.ok(exported.text.includes('"\'=SUM(A1:A2)"'));
  assert.ok(exported.text.includes('"\'  @cmd"'));
  assert.ok(exported.text.includes('"hello, ""world""\nsecond line"'));
  assert.ok(exported.text.includes('"\'-2"'));
  assert.ok(exported.text.includes('"\'+1"'));
  assert.equal(exported.text.includes(DATA), false);
});

test("I07B voice sources: ledger.units is raw chars; attribution credits/rate stay separate", async () => {
  const report = await analytics.queryUsageAnalytics({ episodeId: EP_I07B });
  assert.equal(report.inputQuantities.rawInputCharacters, 150);
  assert.equal(report.inputQuantities.reportedConsumptionCredits, 140);
  assert.equal(report.inputQuantities.reportedConsumptionEvidence, "usage");
  assert.equal(report.inputQuantities.reportedConsumptionAttempts, 1);
  const row = (await analytics.exportUsageCsv({ episodeId: EP_I07B })).data[0];
  assert.equal(row.cost.rateVersion, "i07b-voice-rate");
  assert.equal(row.cost.rateCheckedAtIsoDate, "2026-10-24");
  assert.equal(row.quantities.rawInputCharacters, 150);
  assert.equal(row.quantities.reportedConsumptionCredits, 140);
  assert.equal(row.quantities.legacyLedgerCharacters, null);
});

test("no-slot lineage family contributes only its current final video", async () => {
  const report = await analytics.queryUsageAnalytics({ episodeId: EP_FAMILY });
  assert.equal(report.production.confirmedMicroUsd, 200_000);
  assert.equal(report.kept.finalVideos, 1);
  assert.equal(report.kept.finals[0].jobId, familyFinal.id);
  assert.equal(report.kept.totalSeconds, 9);
  assert.equal(report.lineages.length, 1);
  assert.equal(report.lineages[0].rootJobId, familyPreview.id);
  assert.equal(report.lineages[0].chainConfirmedMicroUsd, 200_000);
  assert.equal(report.lineages[0].keptFinalVideoId, familyFinal.id);
});

test("kept seconds are null when actual duration is unknown, never requested seconds; local probe is bounded", async () => {
  const missing = await analytics.queryUsageAnalytics({ slotId: "slot_usage_nodur" });
  assert.equal(missing.kept.finalVideos, 1);
  assert.equal(missing.kept.unknownDurations, 1);
  assert.equal(missing.kept.totalSeconds, 0);
  assert.equal(missing.kept.costPerKeptVideoSecondUsd, null);
  assert.equal(missing.kept.ratioExact, false);
  assert.equal(missing.completeness.keptDurationsComplete, false);
  const missingCsv = await analytics.exportUsageCsv({ slotId: "slot_usage_nodur" });
  assert.equal(missingCsv.data[0].durations.requestedSeconds, 10);
  assert.equal(missingCsv.data[0].durations.keptSeconds, null);
  assert.equal(missingCsv.data[0].durations.keptSecondsSource, "unknown");

  let probedPath: string | null = null;
  const probed = await analytics.queryUsageAnalytics(
    { slotId: "slot_usage_probed" },
    {
      durationProbe: async (file) => {
        probedPath = file;
        return 7.5;
      },
    },
  );
  assert.ok(probedPath && probedPath.endsWith(path.join("jobs", probedJob.id, "take.mp4")));
  assert.equal(probed.kept.totalSeconds, 7.5);
  assert.equal(probed.kept.finals[0].durationSource, "probed_output");
  assert.ok(Math.abs((probed.kept.costPerKeptVideoSecondUsd ?? 0) - 0.2 / 7.5) < 1e-12);

  let called = false;
  const stored = await analytics.queryUsageAnalytics(
    { slotId: SLOT_ID },
    {
      durationProbe: async () => {
        called = true;
        return 1;
      },
    },
  );
  assert.equal(called, false);
  assert.equal(stored.kept.totalSeconds, 10);
});

// ---------------------------------------------------------------- I11 selected-delivery fixtures

const EP_SELECTED = "ep_usage_selected";
const EP_SELECTED_MISSING = "ep_usage_selected_missing";
const EP_UNSELECTED = "ep_usage_unselected";
insertEpisode(EP_SELECTED);
insertSlot("slot_usage_selected", EP_SELECTED, 4);
insertEpisode(EP_SELECTED_MISSING);
insertSlot("slot_usage_selected_missing", EP_SELECTED_MISSING, 5);
insertEpisode(EP_UNSELECTED);
insertSlot("slot_usage_unselected", EP_UNSELECTED, 6);

function deliveryOutput(jobId: string, variantId: string, durationS: number) {
  return [
    { path: path.join(DATA, "jobs", jobId, "take.mp4"), name: "take.mp4", kind: "video" as const, mime: "video/mp4", bytes: 10, durationS: 10, role: "main" as const },
    { path: path.join(DATA, "jobs", jobId, "delivery", variantId, `take-h3-${variantId}.mp4`), name: `take-h3-${variantId}.mp4`, kind: "video" as const, mime: "video/mp4", bytes: 10, durationS, role: "delivery" as const, variantId },
  ];
}

const selectedJob = makeJob({
  label: "Kept with selected delivery",
  totalUsd: 0.6,
  episodeId: EP_SELECTED,
  slotId: "slot_usage_selected",
  params: { duration: 10, selectedDeliveryId: "del_sel_a" },
  outputs: deliveryOutput("__JOB__", "del_sel_a", 6),
});
addBareVideoProvenance(selectedJob, { id: "slot_usage_selected", episodeId: EP_SELECTED, position: 4 });
addUsage(selectedJob, 600_000, { output_seconds: 6 });
addLedger(selectedJob, 0.6, { kind: "seconds", value: 6 }, { evidence: "usage_calculated" });
jobs.setVerdict(selectedJob.id, "kept");

const selectedMissingJob = makeJob({
  label: "Kept whose selected delivery output is missing",
  totalUsd: 0.1,
  episodeId: EP_SELECTED_MISSING,
  slotId: "slot_usage_selected_missing",
  params: { duration: 10, selectedDeliveryId: "del_gone" },
  outputs: videoOutput("__JOB__", 10),
});
addBareVideoProvenance(selectedMissingJob, { id: "slot_usage_selected_missing", episodeId: EP_SELECTED_MISSING, position: 5 });
addUsage(selectedMissingJob, 100_000, { output_seconds: 1 });
addLedger(selectedMissingJob, 0.1, { kind: "seconds", value: 1 }, { evidence: "usage_calculated" });
jobs.setVerdict(selectedMissingJob.id, "kept");

const unselectedJob = makeJob({
  label: "Kept without any selection (historical main)",
  totalUsd: 0.1,
  episodeId: EP_UNSELECTED,
  slotId: "slot_usage_unselected",
  params: { duration: 10 },
  outputs: deliveryOutput("__JOB__", "del_ignored", 6),
});
addBareVideoProvenance(unselectedJob, { id: "slot_usage_unselected", episodeId: EP_UNSELECTED, position: 6 });
addUsage(unselectedJob, 100_000, { output_seconds: 1 });
addLedger(unselectedJob, 0.1, { kind: "seconds", value: 1 }, { evidence: "usage_calculated" });
jobs.setVerdict(unselectedJob.id, "kept");

test("kept seconds and cost-per-kept-second use the exact selected delivery, never a fallback to main", async () => {
  const fingerprint = () =>
    db
      .prepare(
        `SELECT (SELECT COUNT(*) || ':' || COALESCE(SUM(updated_at), 0) FROM jobs) AS jobs,
                (SELECT COUNT(*) FROM ledger) AS ledger,
                (SELECT COUNT(*) || ':' || COALESCE(SUM(updated_at), 0) FROM provider_task_costs) AS tasks,
                (SELECT COUNT(*) || ':' || COALESCE(SUM(updated_at), 0) FROM budget_reservations) AS reservations`,
      )
      .get();
  const before = fingerprint();

  let probeCalled = false;
  const selected = await analytics.queryUsageAnalytics(
    { slotId: "slot_usage_selected" },
    { durationProbe: async () => ((probeCalled = true), 99) },
  );
  assert.equal(probeCalled, false, "stored selected-delivery duration is used; no probe is attempted");
  assert.equal(selected.kept.finalVideos, 1);
  assert.equal(selected.kept.finals[0].jobId, selectedJob.id);
  assert.equal(selected.kept.finals[0].durationSeconds, 6, "main duration 10 must lose to the selected delivery's 6");
  assert.equal(selected.kept.finals[0].durationSource, "stored_output");
  assert.equal(selected.kept.totalSeconds, 6);
  assert.equal(selected.kept.unknownDurations, 0);
  assert.ok(Math.abs((selected.kept.costPerKeptVideoSecondUsd ?? 0) - 0.6 / 6) < 1e-12);
  assert.equal(selected.kept.ratioExact, true);

  const missing = await analytics.queryUsageAnalytics({ slotId: "slot_usage_selected_missing" });
  assert.equal(missing.kept.finalVideos, 1);
  assert.equal(missing.kept.finals[0].durationSeconds, null, "a missing selected output is unknown, never main's 10 s");
  assert.equal(missing.kept.finals[0].durationSource, "unknown");
  assert.equal(missing.kept.unknownDurations, 1);
  assert.equal(missing.kept.costPerKeptVideoSecondUsd, null, "primary ratio is null when the selected duration is unknown");
  assert.equal(missing.kept.ratioExact, false);
  assert.equal(missing.completeness.keptDurationsComplete, false);
  const missingCsv = await analytics.exportUsageCsv({ slotId: "slot_usage_selected_missing" });
  assert.equal(missingCsv.data[0].durations.keptSeconds, null);
  assert.equal(missingCsv.data[0].durations.keptSecondsSource, "unknown");
  assert.equal(missingCsv.data[0].durations.deliveredSeconds, null);

  const unselected = await analytics.queryUsageAnalytics({ slotId: "slot_usage_unselected" });
  assert.equal(unselected.kept.finals[0].durationSeconds, 10, "no selection keeps the historical main-output duration");
  assert.equal(unselected.kept.totalSeconds, 10);

  assert.deepEqual(fingerprint(), before, "analytics reads never mutate jobs, ledger, task costs or reservations");
});

test("filter validation rejects unknown enums, inverted windows and version without id", () => {
  assert.equal(analytics.normalizeUsageFilter({ provider: "openai" }).provider, "openai");
  assert.throws(() => analytics.normalizeUsageFilter({ provider: "unknown_provider" }), analytics.UsageAnalyticsFilterError);
  assert.throws(() => analytics.normalizeUsageFilter({ status: "rendering" }), analytics.UsageAnalyticsFilterError);
  assert.throws(() => analytics.normalizeUsageFilter({ motionPresetVersion: 2 }), analytics.UsageAnalyticsFilterError);
  assert.throws(
    () => analytics.normalizeUsageFilter({ createdFrom: "2026-01-02T00:00:00.000Z", createdTo: "2026-01-01T00:00:00.000Z" }),
    analytics.UsageAnalyticsFilterError,
  );
  const normalized = analytics.normalizeUsageFilter({ createdFrom: "2026-01-01T05:00:00+05:00" });
  assert.equal(normalized.createdFrom, "2026-01-01T00:00:00.000Z");
  const aliased = analytics.normalizeUsageFilter({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" });
  assert.equal(aliased.createdFrom, "2026-01-01T00:00:00.000Z");
  assert.equal(aliased.createdTo, "2026-01-02T00:00:00.000Z");
});
