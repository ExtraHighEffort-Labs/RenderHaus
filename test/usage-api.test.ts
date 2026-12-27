import { getRegisteredToolNames } from "../src/mcp/tools.js";
// I09B HTTP/MCP read integration tests (higgsfield build spec §3.3, §6, §8.3, §10):
// GET /api/spend with complete-history filters, GET /api/spend.csv, additive status rate
// cards, the real MCP spend_summary read tool, guards/filenames/formula safety, and proof
// that read calls change no keys, caps or money rows. Isolated synthetic data;
// no provider network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-usage-api-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

globalThis.fetch = (async () => {
  throw new Error("network disabled in usage-api tests");
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const jobs = await import("../src/core/jobs.js");
const prov = await import("../src/core/provenance.js");
const spend = await import("../src/core/spend.js");
const settings = await import("../src/core/settings.js");
const secrets = await import("../src/core/secrets.js");

const db = getDb();
const NOW = Date.UTC(2026, 1, 2, 3, 4, 5);
const BASE_TIME = Date.UTC(2024, 0, 1);
const sha = (n: number): string => n.toString(16).padStart(64, "0");
const CHARACTER_ID = "pr_usage_api_chet";
const LOOK_ID = "look_usage_api_v1";
const EPISODE_ID = "ep_usage_api";
const SLOT_ID = "slot_usage_api";
const H = { host: "127.0.0.1:4310", "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, headers: Record<string, string> = H) =>
  app.fetch(new Request(`http://127.0.0.1:4310${p}`, { method, headers }));
const json = async <T = any>(method: string, p: string, headers?: Record<string, string>): Promise<{ status: number; body: T; text: string }> => {
  const res = await req(method, p, headers);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : ({} as T), text };
};

function estimate(provider: "minimax" | "elevenlabs", totalUsd: number, units: { kind: "seconds" | "characters"; value: number }) {
  return { provider, totalUsd, lines: [], units, notes: [] };
}

type JobOptions = {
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
  actual?: Record<string, unknown> | null;
  time?: number;
};

function makeJob(opts: JobOptions = {}): jobs.Job {
  const provider = opts.provider ?? "minimax";
  const kind = opts.kind ?? "h3_generate";
  const units = opts.units ?? (provider === "minimax" ? { kind: "seconds" as const, value: 10 } : { kind: "characters" as const, value: 150 });
  const job = jobs.createJob({
    provider,
    kind,
    lane: opts.lane ?? (provider === "elevenlabs" ? "voice" : "desk"),
    label: opts.label ?? "usage api fixture",
    params: opts.params ?? { duration: 10 },
    estimate: estimate(provider, opts.totalUsd ?? 0.8, units),
    parentId: opts.parentId ?? null,
    episodeId: opts.episodeId ?? null,
    slotId: opts.slotId ?? null,
    source: "dashboard",
  });
  const status = opts.status ?? "succeeded";
  const outputs = (opts.outputs ?? []).map((raw) => {
    const o = raw as Record<string, unknown>;
    return typeof o.path === "string" ? { ...o, path: o.path.replace("__JOB__", job.id) } : o;
  });
  jobs.patchJob(
    job.id,
    {
      status,
      completedAt: status === "succeeded" || status === "failed" || status === "canceled" ? NOW : null,
      outputs,
      actualUsd: status === "succeeded" ? opts.totalUsd ?? 0.8 : null,
      actual: opts.actual ?? null,
    },
    "usage api fixture",
  );
  if (opts.verdict !== undefined) jobs.patchJob(job.id, { verdict: opts.verdict });
  if (opts.time !== undefined) db.prepare("UPDATE jobs SET created_at = ? WHERE id = ?").run(opts.time, job.id);
  return jobs.getJob(job.id)!;
}

function videoOutput(jobId: string, durationS: number | null) {
  return [{ path: path.join(DATA, "jobs", jobId, "take.mp4"), name: "take.mp4", kind: "video" as const, mime: "video/mp4", bytes: 10, durationS, role: "main" as const }];
}

function videoManifest(characterName = "Chet Weights", lookName = "Default On-Air"): Record<string, unknown> {
  return {
    manifestVersion: 1,
    compiler: { version: "usage-api-compiler-v1", motionPreset: { id: "locked-presenter", version: 1 } },
    provider: "minimax",
    model: "MiniMax-H3",
    mode: "ref2va",
    finalPrompt: "Frozen usage API prompt.",
    request: { durationS: 10, ratio: "9:16", resolution: "768P" },
    character: { id: CHARACTER_ID, displayName: characterName },
    look: {
      lookRevisionId: LOOK_ID,
      characterId: CHARACTER_ID,
      characterDisplayName: characterName,
      lookKey: "default",
      revision: 1,
      displayName: lookName,
      continuityNotes: "",
      visualLook: null,
      voiceConfig: null,
      assets: [{ assetSha256: sha(1), displayName: "front.png", ordinal: 1 }],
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
    compiler: { version: "usage-api-compiler-v1", motionPreset: null },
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

function addVideoProvenance(job: jobs.Job, parent?: jobs.Job | null, operation: prov.JobOperation = "generate", frozenSlot: Record<string, unknown> | null = { id: SLOT_ID, episodeId: EPISODE_ID, position: 1, presetId: CHARACTER_ID }): void {
  prov.createJobProvenance({
    jobId: job.id,
    parentJobId: parent?.id ?? null,
    operation,
    motionPreset: { id: "locked-presenter", version: 1 },
    characterId: CHARACTER_ID,
    lookRevisionId: LOOK_ID,
    frozenSlot,
    compilerVersion: "usage-api-compiler-v1",
    manifest: videoManifest() as any,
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

function addLedger(job: jobs.Job, usd: number, units: { kind: "seconds" | "characters"; value: number }, evidence?: string, basis = "fixture ledger basis"): void {
  spend.recordSpend(job, usd, units, basis);
  if (evidence) db.prepare("UPDATE ledger SET evidence_state = ? WHERE job_id = ?").run(evidence, job.id);
}

function addEpisodeSlot(episodeId: string, slotId: string, position = 1): void {
  db.prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(episodeId, episodeId, NOW, NOW);
  db.prepare(
    `INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', '', '', 'ref2va', ?, ?)`,
  ).run(slotId, episodeId, position, CHARACTER_ID, NOW, NOW);
}

// ---------------------------------------------------------------- frozen reference + acceptance fixture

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
  orderedAssets: [{ assetSha256: sha(2), displayName: "front.png", ordinal: 1 }],
  continuityNotes: "",
  visualLook: null,
  voiceConfig: null,
  lockedAt: NOW,
});
addEpisodeSlot(EPISODE_ID, SLOT_ID, 1);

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
  actual: { reportedConsumption: { creditsCharged: 140, changeFrom: 1000, changeTo: 1140 } },
});
prov.createJobProvenance({
  jobId: voice.id,
  operation: "voice",
  characterId: null,
  lookRevisionId: null,
  frozenSlot: null,
  compilerVersion: "usage-api-compiler-v1",
  manifest: voiceManifest("Fixture line", 150) as any,
  rateSnapshot: prov.ELEVENLABS_RATE_V1,
});
addUsage(voice, 12_000, { characters: 150 });
addLedger(voice, 0.012, { kind: "characters", value: 150 }, "usage_calculated", "ElevenLabs history credits");
db.prepare("UPDATE ledger SET attribution_json = ? WHERE job_id = ?").run(
  JSON.stringify({ reportedConsumption: { creditsCharged: 140, changeFrom: 1000, changeTo: 1140 }, rateVersion: "elevenlabs-api-list-2026-10-24" }),
  voice.id,
);

const base = makeJob({ label: "Original 768P preview", totalUsd: 0.8, episodeId: EPISODE_ID, slotId: SLOT_ID, outputs: videoOutput("__JOB__", 10) });
addVideoProvenance(base);
addUsage(base, 800_000, { output_seconds: 10 });
addLedger(base, 0.8, { kind: "seconds", value: 10 }, "usage_calculated");
jobs.setVerdict(base.id, "superseded");

const killedReroll = makeJob({ label: "=Killed reroll", totalUsd: 0.8, parentId: base.id, episodeId: EPISODE_ID, slotId: SLOT_ID, outputs: videoOutput("__JOB__", 10) });
addVideoProvenance(killedReroll, base, "reroll");
addUsage(killedReroll, 800_000, { output_seconds: 10 });
addLedger(killedReroll, 0.8, { kind: "seconds", value: 10 }, "usage_calculated");
jobs.setVerdict(killedReroll.id, "killed");

const replacement = makeJob({ label: "Replacement preview", totalUsd: 0.8, parentId: base.id, episodeId: EPISODE_ID, slotId: SLOT_ID, outputs: videoOutput("__JOB__", 10) });
addVideoProvenance(replacement, base, "generate");
addUsage(replacement, 800_000, { output_seconds: 10 });
addLedger(replacement, 0.8, { kind: "seconds", value: 10 }, "usage_calculated");
jobs.setVerdict(replacement.id, "superseded");

const final2k = makeJob({ kind: "h3_upscale", label: "2K final", totalUsd: 0.5, parentId: replacement.id, episodeId: EPISODE_ID, slotId: SLOT_ID, outputs: videoOutput("__JOB__", 10) });
addVideoProvenance(final2k, replacement, "regenerate");
addUsage(final2k, 500_000, { output_seconds: 10 });
addLedger(final2k, 0.5, { kind: "seconds", value: 10 }, "usage_calculated");
jobs.setVerdict(final2k.id, "kept");
db.prepare("UPDATE jobs SET depends_on = ? WHERE id IN (?, ?, ?, ?)").run(voice.id, base.id, killedReroll.id, replacement.id, final2k.id);

// Kept final with no stored duration and no local file: primary ratio must be Unknown/null.
addEpisodeSlot("ep_usage_api_unknown_duration", "slot_usage_api_unknown_duration", 2);
const noDuration = makeJob({
  label: "Kept without actual duration",
  totalUsd: 0.1,
  episodeId: "ep_usage_api_unknown_duration",
  slotId: "slot_usage_api_unknown_duration",
  params: { duration: 10 },
  outputs: videoOutput("__JOB__", null),
});
addVideoProvenance(noDuration, null, "generate", { id: "slot_usage_api_unknown_duration", episodeId: "ep_usage_api_unknown_duration", position: 2 });
addUsage(noDuration, 100_000, { output_seconds: 1 });
addLedger(noDuration, 0.1, { kind: "seconds", value: 1 }, "usage_calculated");
jobs.setVerdict(noDuration.id, "kept");

// Mixed known + unknown kept durations in one selected scope: primary ratio must be null even
// though a known-subset denominator exists.
addEpisodeSlot("ep_usage_api_mixed", "slot_usage_api_mixed_known", 1);
db.prepare(
  `INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, created_at, updated_at)
   VALUES ('slot_usage_api_mixed_unknown', 'ep_usage_api_mixed', 2, ?, '', '', '', 'ref2va', ?, ?)`,
).run(CHARACTER_ID, NOW, NOW);
const mixedKnown = makeJob({
  label: "Mixed known kept",
  totalUsd: 0.1,
  episodeId: "ep_usage_api_mixed",
  slotId: "slot_usage_api_mixed_known",
  outputs: videoOutput("__JOB__", 5),
});
addVideoProvenance(mixedKnown, null, "generate", { id: "slot_usage_api_mixed_known", episodeId: "ep_usage_api_mixed", position: 1 });
addUsage(mixedKnown, 100_000, { output_seconds: 5 });
addLedger(mixedKnown, 0.1, { kind: "seconds", value: 5 }, "usage_calculated");
jobs.setVerdict(mixedKnown.id, "kept");
const mixedUnknown = makeJob({
  label: "Mixed unknown kept",
  totalUsd: 0.1,
  episodeId: "ep_usage_api_mixed",
  slotId: "slot_usage_api_mixed_unknown",
  outputs: videoOutput("__JOB__", null),
});
addVideoProvenance(mixedUnknown, null, "generate", { id: "slot_usage_api_mixed_unknown", episodeId: "ep_usage_api_mixed", position: 2 });
addUsage(mixedUnknown, 100_000, { output_seconds: 1 });
addLedger(mixedUnknown, 0.1, { kind: "seconds", value: 1 }, "usage_calculated");
jobs.setVerdict(mixedUnknown.id, "kept");

// ---------------------------------------------------------------- >1000 complete-history rows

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
      const id = `h3_api_bulk_${String(i).padStart(4, "0")}`;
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

const snapshot = () => ({
  settings: settings.getSettings(),
  keys: secrets.allKeyStatus(),
  jobs: (db.prepare("SELECT COUNT(*) n, COALESCE(SUM(actual_usd),0) usd FROM jobs").get() as { n: number; usd: number }),
  ledger: (db.prepare("SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) usd FROM ledger").get() as { n: number; usd: number }),
  tasks: (db.prepare("SELECT COUNT(*) n, COALESCE(SUM(calculated_microusd),0) micro FROM provider_task_costs").get() as { n: number; micro: number }),
  reservations: (db.prepare("SELECT COUNT(*) n, COALESCE(SUM(remaining_microusd),0) micro FROM budget_reservations").get() as { n: number; micro: number }),
});
const before = snapshot();

const children: import("node:child_process").ChildProcess[] = [];
after(() => children.forEach((c) => c.kill()));

// ---------------------------------------------------------------- HTTP read routes

test("GET /api/spend preserves legacy fields and adds complete-history analytics/filter options", async () => {
  const r = await json("GET", `/api/spend?slotId=${encodeURIComponent(SLOT_ID)}`);
  assert.equal(r.status, 200);
  const d = r.body;
  for (const key of ["overall", "byProvider", "byLane", "budget", "jobs", "settledJobs", "jobsTotal", "jobsTruncated", "daily", "unresolved", "filterOptions", "analytics", "filter", "window"]) assert.ok(key in d, key);
  assert.equal(d.overall.jobs, 5);
  assert.equal(d.jobsTotal, 5);
  assert.equal(d.jobsTruncated, false);
  assert.equal(d.overall.spentUsd, 2.912);
  assert.equal(d.analytics.production.confirmedMicroUsd, 2_912_000);
  assert.equal(d.analytics.production.killedMicroUsd, 800_000);
  assert.equal(d.analytics.kept.finalVideos, 1);
  assert.equal(d.analytics.kept.totalSeconds, 10);
  assert.ok(Math.abs(d.analytics.kept.costPerKeptVideoSecondUsd - 0.2912) < 1e-12);
  assert.equal(d.analytics.voice.jobs, 1);
  assert.equal(d.analytics.voice.confirmedMicroUsd, 12_000);
  assert.equal(d.analytics.inputQuantities.rawInputCharacters, 150);
  assert.equal(d.analytics.inputQuantities.reportedConsumptionCredits, 140);
  assert.equal(d.analytics.inputQuantities.reportedConsumptionEvidence, "usage");
  assert.equal(d.filterOptions.characters.some((c: any) => c.id === CHARACTER_ID), true);
  assert.equal(d.filter.slotId, SLOT_ID);
  assert.equal(d.unresolvedTotal, 0);
});

test("filters intersect and keep >1000 rows complete while the diagnostic array is bounded", async () => {
  const r = await json("GET", "/api/spend?provider=minimax&lane=recast");
  assert.equal(r.status, 200);
  const d = r.body;
  assert.equal(d.overall.jobs, BULK_COUNT);
  assert.equal(d.jobsTotal, BULK_COUNT);
  assert.equal(d.jobs.length, 1000);
  assert.equal(d.jobsTruncated, true);
  assert.equal(d.analytics.production.confirmedMicroUsd, BULK_COUNT * 10_000);
  assert.equal(d.analytics.production.legacyBaselineMicroUsd, BULK_COUNT * 10_000);
  assert.equal(d.analytics.completeness.counts.jobs, BULK_COUNT);

  const exact = await json("GET", `/api/spend?slotId=${encodeURIComponent(SLOT_ID)}&verdict=killed`);
  assert.equal(exact.body.analytics.production.confirmedMicroUsd, 800_000);
  assert.equal(exact.body.analytics.kept.finalVideos, 0);

  const light = await json("GET", "/api/spend?analytics=0");
  assert.equal(light.status, 200);
  assert.equal("analytics" in light.body, false);
  assert.equal(light.body.overall.jobs > 0, true);
  assert.equal(light.body.jobsTruncated, true);
});

test("GET /api/spend.csv returns the complete filtered UTF-8 download with safe filename and columns", async () => {
  const res = await req("GET", "/api/spend.csv?provider=minimax&lane=recast");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/csv; charset=utf-8/i);
  assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="h3-studio-usage-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const text = await res.text();
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, BULK_COUNT + 1);
  assert.ok(text.startsWith('"job_id",'));
  for (const col of ["lineage_chain_confirmed_micro_usd", "job_confirmed_micro_usd", "rate_snapshot_rates", "cost_basis", "evidence_state"]) assert.ok(text.includes(col), col);
  assert.equal(text.includes(DATA), false);

  const slot = await req("GET", `/api/spend.csv?slotId=${encodeURIComponent(SLOT_ID)}`);
  const slotText = await slot.text();
  assert.ok(slotText.includes('"\'=Killed reroll"'));
  assert.ok(slotText.includes('"2900000"'));
  assert.ok(slotText.includes('"1000","1140"'), "I07B creditsCharged changeFrom/changeTo survives into CSV");
});

test("unknown kept duration makes the primary ratio NULL; guards and invalid filters fail safely", async () => {
  const r = await json("GET", "/api/spend?slotId=slot_usage_api_unknown_duration");
  assert.equal(r.status, 200);
  assert.equal(r.body.analytics.kept.finalVideos, 1);
  assert.equal(r.body.analytics.kept.unknownDurations, 1);
  assert.equal(r.body.analytics.kept.totalSeconds, 0);
  assert.equal(r.body.analytics.kept.costPerKeptVideoSecondUsd, null);
  assert.equal(r.body.analytics.kept.ratioExact, false);

  const mixed = await json("GET", "/api/spend?episodeId=ep_usage_api_mixed");
  assert.equal(mixed.body.analytics.kept.finalVideos, 2);
  assert.equal(mixed.body.analytics.kept.totalSeconds, 5);
  assert.equal(mixed.body.analytics.kept.knownDurations, 1);
  assert.equal(mixed.body.analytics.kept.unknownDurations, 1);
  assert.equal(mixed.body.analytics.kept.costPerKeptVideoSecondUsd, null, "any unknown selected duration nulls the primary ratio, even with known seconds");
  assert.equal(mixed.body.analytics.kept.ratioExact, false);

  const badHost = await req("GET", "/api/spend", { host: "evil.example" });
  assert.equal(badHost.status, 403);
  const badCsvHost = await req("GET", "/api/spend.csv", { host: "evil.example" });
  assert.equal(badCsvHost.status, 403);
  const bad = await json("GET", "/api/spend?motionPresetVersion=abc");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "invalid_filter");
  const badDate = await json("GET", "/api/spend?from=not-a-date");
  assert.equal(badDate.status, 400);
  assert.equal(badDate.body.code, "invalid_filter");
});

test("GET /api/status exposes pinned rate cards without changing caps or keys", async () => {
  const r = await json("GET", "/api/status");
  assert.equal(r.status, 200);
  assert.equal(r.body.rateCards.minimax.version, prov.MINIMAX_H3_RATE_V1.version);
  assert.equal(r.body.rateCards.elevenlabs.version, prov.ELEVENLABS_RATE_V1.version);
  assert.equal(r.body.rateCards.minimax.checkedAtIsoDate, "2026-10-24");
  assert.ok(r.body.rateCards.minimax.rates.outputPerSecondMicroUsd["768P"] === 80_000);
  assert.ok(r.body.rateCards.elevenlabs.per1kCharsMicroUsdByModel.eleven_v4 === 80_000);
  assert.equal(r.body.settings.budget.minimaxUsd, 5);
});

// ---------------------------------------------------------------- real MCP read tool + no mutation

test("MCP spend_summary reads filtered full-history analytics and mutates nothing", async () => {
  const entry = path.resolve("dist/mcp/index.js");
  assert.ok(fs.existsSync(entry), "run npm run build first");
  const client = new Client({ name: "usage-api-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...(process.env as Record<string, string>), H3_STUDIO_DATA_DIR: DATA }, stderr: "ignore" }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.deepEqual([...names].sort(), [...getRegisteredToolNames()].sort());
    assert.ok(names.includes("spend_summary"));
    // §6 hard gate: no MCP zero-charge reconciliation, cap-reset or credential tool exists.
    assert.ok(!names.some((n) => /reconcile|zero|^set_.*cap|reset_.*cap|.*credential/.test(n)), `forbidden MCP mutation tool present: ${names.join(",")}`);
    const r = await client.callTool({ name: "spend_summary", arguments: { slot_id: SLOT_ID } });
    assert.equal(r.isError, undefined);
    const text = (r.content as any)[0].text as string;
    const out = JSON.parse(text);
    assert.equal(out.analytics.production.confirmedMicroUsd, 2_912_000);
    assert.equal(out.analytics.production.killedMicroUsd, 800_000);
    assert.equal(out.analytics.voice.jobs, 1);
    assert.equal(out.analytics.inputQuantities.reportedConsumptionCredits, 140);
    assert.equal(out.groups.byTemplateVersion[0].key, "locked-presenter");
    assert.equal(out.jobs_total, 5);
    assert.equal(out.jobs_truncated, false);
  } finally {
    await client.close();
  }
  assert.deepEqual(snapshot(), before, "read routes and MCP spend_summary must not mutate keys, caps, flags, money rows or reservations");
});
