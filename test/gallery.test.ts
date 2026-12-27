// I10: server-side gallery pagination, lineage, reuse preview, reroll planning and keeper
// semantics. Real SQLite/HTTP + a mocked provider for the paid reroll; no live traffic.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3gallery-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const PHOTO = path.join(MEDIA, "photo.png");
const CLIP = path.join(MEDIA, "clip6.mp4");
const H3_OUT = path.join(MEDIA, "h3_out.mp4");

const core = async () => ({
  gallery: await import("../src/core/gallery.js"),
  jobs: await import("../src/core/jobs.js"),
  prov: await import("../src/core/provenance.js"),
  db: await import("../src/core/db.js"),
  svc: await import("../src/core/services.js"),
  runner: await import("../src/core/runner.js"),
  secrets: await import("../src/core/secrets.js"),
  settings: await import("../src/core/settings.js"),
  media: await import("../src/core/media.js"),
  admission: await import("../src/core/admission.js"),
  app: (await import("../src/server/app.js")).app,
});

before(async () => {
  const { ensureMotionPresetsSeeded } = await import("../src/core/preset-services.js");
  ensureMotionPresetsSeeded();
  const { settings } = await core();
  settings.updateSettings({ budget: { enabled: false, minimaxUsd: 100, elevenlabsChars: 100000 } });
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "testsrc=s=640x360:r=24:d=6", "-f", "lavfi", "-i", "sine=d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=20", "-f", "lavfi", "-i", "sine=f=440:d=20", "-frames:v", "362", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

// ---------------------------------------------------------------- mocked provider (paid reroll only)

let creates: any[] = [];
let regenCreates = 0;
let taskSeq = 0;
const tasks = new Map<string, { polls: number; body: any }>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    if (u.pathname === "/v2/query/video_generation") return json({ items: [], total: 1 });
    if (u.pathname === "/v1/files/upload") return new Response('{"file":{"file_id":424010985738629123},"base_resp":{"status_code":0,"status_msg":"success"}}', { status: 200 });
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      creates.push(body);
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration") {
      regenCreates++;
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 5;
      const images = (t.body.content ?? []).filter((c: any) => c.type === "image_url").length;
      const hasVideo = (t.body.content ?? []).some((c: any) => c.role === "reference_video");
      return json({
        task: {
          id: m[1],
          model: "MiniMax-H3",
          status: "succeeded",
          content: { url: `https://cdn.test/${m[1]}.mp4` },
          resolution: t.body.resolution,
          duration: dur,
          usage: { output_seconds: dur, input_seconds: hasVideo ? 6 : 0, input_image_count: images },
        },
      });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

after(async () => {
  (await core()).runner.stopRunner();
  globalThis.fetch = realFetch;
});

async function waitFor(jobId: string, until: (s: string) => boolean, ms = 60_000) {
  const { jobs } = await core();
  const t0 = Date.now();
  for (;;) {
    const j = jobs.getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (${j.status}: ${j.error})`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

const req = async (p: string) => {
  const { app } = await core();
  return app.fetch(new Request(`http://127.0.0.1:4310${p}`, { headers: { host: "127.0.0.1:4310", "x-h3-studio": "1" } }));
};

// ---------------------------------------------------------------- seed helpers

let seedBase = Date.now() - 5_000_000;
const est = { provider: "minimax" as const, totalUsd: 0.4, lines: [], units: { kind: "seconds" as const, value: 5 }, notes: [] };

function insertJobRow(i: number, opts: { id?: string; parentId?: string | null; status?: string; verdict?: string | null; provider?: string; kind?: string; lane?: string; createdAt?: number } = {}) {
  const { db } = require0();
  const id = opts.id ?? `h3_pg_${String(i).padStart(5, "0")}`;
  const createdAt = opts.createdAt ?? seedBase + i;
  db.getDb()
    .prepare(
      `INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, parent_id, verdict, source, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dashboard', 0, ?, ?)`,
    )
    .run(
      id,
      opts.provider ?? "minimax",
      opts.kind ?? "h3_generate",
      opts.lane ?? "generate",
      `take ${i}`,
      opts.status ?? "succeeded",
      JSON.stringify({ prompt: `take ${i}` }),
      JSON.stringify(est),
      0.4,
      opts.parentId ?? null,
      opts.verdict ?? null,
      createdAt,
      createdAt,
    );
  return id;
}

// Node's require is unavailable in ESM; lazily resolve the module set synchronously is not
// possible, so the bulk seed test awaits core() once and inserts through the same helper below.
let dbMod: any = null;
let frozenJobId: string | null = null;
function require0() {
  if (!dbMod) throw new Error("db module not ready");
  return { db: dbMod };
}

// ---------------------------------------------------------------- pagination/filters

test("server pagination is stable, parameterized and never duplicates across cursors (>1000 jobs)", async () => {
  const { gallery, jobs, db } = await core();
  dbMod = db;
  for (let i = 0; i < 1005; i++) insertJobRow(i);
  // A distinguishable subset for filters.
  const special = insertJobRow(2000, { id: "h3_special", lane: "recast", kind: "h3_recast" });
  jobs.patchJob(special, { params: { prompt: "special recast" } });

  const first = gallery.searchJobs({ limit: 100 });
  assert.equal(first.total, 1006);
  assert.equal(first.jobs.length, 100);
  assert.equal(first.limit, 100);
  assert.ok(first.next_cursor);
  const seen = new Set<string>();
  let cursor: string | null = first.next_cursor;
  let pages = 1;
  for (const j of first.jobs) seen.add(j.id);
  while (cursor) {
    const page = gallery.searchJobs({ limit: 100, cursor });
    assert.equal(page.total, 1006, "total is stable across pages");
    assert.ok(page.jobs.length <= 100);
    for (const j of page.jobs) {
      assert.equal(seen.has(j.id), false, "no duplicate job across cursors");
      seen.add(j.id);
    }
    pages++;
    cursor = page.next_cursor;
  }
  assert.equal(seen.size, 1006, "every job appears exactly once");
  assert.equal(pages, 11);

  // A filter that matches one row still reports the filtered total.
  const filtered = gallery.searchJobs({ lane: "recast", kind: "h3_recast" });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.jobs[0].id, "h3_special");
  assert.equal(filtered.jobs[0].provenance, null, "no provenance is fabricated");

  // Provenance filters are parameterized SQL and only match frozen identities.
  const charId = "char_filter";
  const preset = "locked-presenter";
  const jobId = insertJobRow(3000, { id: "h3_with_prov" });
  const { prov } = await core();
  prov.createJobProvenance({
    jobId,
    operation: "generate",
    motionPreset: { id: preset, version: 1 },
    characterId: null,
    compilerVersion: "test",
    manifest: {
      manifestVersion: 1,
      compiler: { version: "test", motionPreset: { id: preset, version: 1 } },
      provider: "minimax",
      model: "MiniMax-H3",
      mode: "ref2va",
      finalPrompt: "x",
      request: { durationS: 5, ratio: "9:16", resolution: "768P" },
      character: null,
      look: null,
      media: [],
      voice: null,
      recast: null,
      delivery: null,
      outputs: null,
    },
    rateSnapshot: prov2MiniMax(prov),
  });
  // character_id is FK-bound; filter by preset/version instead (no character row needed).
  const byPreset = gallery.searchJobs({ motionPresetId: preset, motionPresetVersion: 1 });
  assert.equal(byPreset.total, 1);
  assert.equal(byPreset.jobs[0].provenance?.motionPresetVersion, 1);
  db.getDb().prepare("INSERT INTO presets (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)").run(charId, "Marlow");
  db.getDb().prepare("INSERT INTO character_looks (id, character_id, look_key, revision, display_name, state, created_at, updated_at) VALUES (?, ?, ?, 2, ?, 'draft', 1, 1)").run("look_filter", charId, "felt", "Felt anchor");
  db.getDb().prepare("UPDATE job_provenance SET character_id = ?, look_revision_id = ? WHERE job_id = ?").run(charId, "look_filter", jobId);
  const named = gallery.searchJobs({ motionPresetId: preset }).jobs[0].provenance!;
  assert.equal(named.characterName, "Marlow");
  assert.equal(named.lookName, "Felt anchor");
  assert.equal(named.lookRevision, 2);
  assert.equal(named.characterId, charId);
  assert.equal(named.lookRevisionId, "look_filter");
  assert.equal(gallery.searchJobs({ motionPresetId: preset, motionPresetVersion: 2 }).total, 0);
  assert.throws(() => gallery.searchJobs({ limit: 101 } as any), /limit must be/i);
  assert.throws(() => gallery.searchJobs({ status: "bogus" }), /status must be/i);
});

function prov2MiniMax(prov: any) {
  return prov.MINIMAX_H3_RATE_V1;
}

// ---------------------------------------------------------------- lineage

test("lineage exposes bounded ancestry/descendants, missing ancestors, cycles and chain cost evidence", async () => {
  const { gallery, jobs, db } = await core();
  const root = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "root", params: {}, estimate: est, source: "dashboard" });
  jobs.patchJob(root.id, { status: "succeeded", verdict: "superseded" });
  const reroll = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "reroll", params: {}, estimate: est, parentId: root.id, source: "dashboard" });
  jobs.patchJob(reroll.id, { status: "succeeded", verdict: "kept" });
  const final = jobs.createJob({ provider: "minimax", kind: "h3_upscale", lane: "generate", label: "2k", params: {}, estimate: est, parentId: root.id, source: "dashboard" });
  jobs.patchJob(final.id, { status: "succeeded", verdict: "kept" });

  db.getDb().prepare("INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, rate_version, evidence_state) VALUES (?, 'minimax', 0.4, 'seconds', 5, 'usage', ?, 'minimax-h3-base-2026-10-24', 'usage_calculated')").run(root.id, Date.now());
  db.getDb().prepare("INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, evidence_state) VALUES (?, 'minimax', 1.2, 'seconds', 10, 'legacy', ?, 'legacy_unverified')").run(reroll.id, Date.now());

  const line = gallery.jobLineage(reroll.id);
  assert.equal(line.job_id, reroll.id);
  assert.deepEqual(line.ancestors.map((a) => a.id), [root.id]);
  assert.equal(line.ancestors[0].verdict, "superseded");
  assert.equal(line.keeper_job_id, reroll.id, "a kept raw take is the current keeper");
  assert.equal(line.ancestors[0].is_current_keeper, false);
  assert.equal(line.ancestors[0].cost.confirmed_usd, 0.4, "confirmed usage debit is shown");
  assert.equal(line.ancestors[0].cost.unknown, false);
  assert.equal(line.chain.confirmed_usd, 0.4, "legacy unknown is not counted as zero");
  assert.equal(line.chain.unknown_jobs >= 1, true);
  assert.equal(line.chain.complete, false);
  assert.equal(line.legacy, true, "legacy nodes are labelled");
  assert.equal(line.ancestors[0].replay_eligible, false);

  // Missing ancestor becomes an explicit node instead of a crash.
  const orphan = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "orphan", params: {}, estimate: est, parentId: "h3_missing_parent", source: "dashboard" });
  const orphanLine = gallery.jobLineage(orphan.id);
  assert.equal(orphanLine.ancestors.length, 1);
  assert.equal(orphanLine.ancestors[0].missing, true);
  assert.equal(orphanLine.ancestors[0].reason, "unavailable_ancestor");

  // A cycle is an explicit validation error, never an infinite loop.
  const a = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "cycle a", params: {}, estimate: est, source: "dashboard" });
  const b = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "cycle b", params: {}, estimate: est, parentId: a.id, source: "dashboard" });
  db.getDb().prepare("UPDATE jobs SET parent_id = ? WHERE id = ?").run(b.id, a.id);
  assert.throws(
    () => gallery.jobLineage(a.id),
    (e: any) => e instanceof gallery.LineageError && e.code === "LINEAGE_CYCLE",
  );

  // Bounded family traversal.
  const big = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "big root", params: {}, estimate: est, source: "dashboard" });
  for (let i = 0; i < 505; i++) {
    const child = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: `child ${i}`, params: {}, estimate: est, parentId: big.id, source: "dashboard" });
    jobs.patchJob(child.id, { status: "succeeded" });
  }
  const bigLine = gallery.jobLineage(big.id);
  assert.equal(bigLine.truncated, true, "family traversal is bounded");
  assert.ok(bigLine.node_count <= 501);
});

// ---------------------------------------------------------------- reuse

test("reuse preview is local, shows frozen identity/rate basis and never substitutes current files", async () => {
  const { gallery, svc, runner, secrets, settings } = await core();
  secrets.setKey("minimax", "mm-gallery-key-0123456789");
  secrets.setKey("elevenlabs", "el-gallery-key-0123456789");
  settings.updateSettings({ budget: { enabled: false, minimaxUsd: 100, elevenlabsChars: 100000 } });
  runner.startRunner(100);

  const beforeCalls = creates.length;
  const parent = await svc.submitGenerate({ prompt: "Reuse me.", mode: "ref2va", referenceImages: [PHOTO], referenceVideos: [CLIP], duration: 5, aspect: "16:9" }, { source: "dashboard" });
  await waitFor(parent.id, (s) => s === "succeeded" || s === "failed");
  frozenJobId = parent.id;
  const reuse = await gallery.reuseSetup(parent.id);
  assert.equal(reuse.available, true);
  assert.equal(reuse.provider, "minimax");
  assert.equal(reuse.resolution, "768P");
  assert.equal(reuse.prompt, "Reuse me.");
  assert.equal(reuse.rate?.version, "minimax-h3-base-2026-10-24");
  assert.deepEqual(reuse.media.map((m) => m.role), ["reference_video", "reference_image"]);
  assert.ok(reuse.media.every((m) => m.present && m.sha256 && m.path));
  assert.equal(creates.length, beforeCalls + 1, "reuse preview makes no provider call");

  // Mutating the current source files cannot change the frozen preview.
  const frozenSha = reuse.media[0].sha256;
  ff("-f", "lavfi", "-i", "testsrc=s=320x320:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", CLIP);
  const reuse2 = await gallery.reuseSetup(parent.id);
  assert.equal(reuse2.media[0].sha256, frozenSha, "frozen hash is unchanged");
  assert.equal(creates.length, beforeCalls + 1);

  // Deleting the managed frozen bytes blocks reuse with an explicit reason.
  const frozenBytes = fs.readFileSync(reuse2.media[0].path!);
  fs.rmSync(reuse2.media[0].path!, { force: true });
  const blocked = await gallery.reuseSetup(parent.id);
  assert.equal(blocked.available, false);
  assert.match(blocked.unavailable_reason ?? "", /Original inputs unavailable/);
  assert.equal(blocked.media[0].present, false);
  assert.equal(blocked.media[0].path, null, "no current-file substitution");
  fs.writeFileSync(reuse2.media[0].path!, frozenBytes); // restore for later tests

  // A legacy job yields an explicit unavailable preview, not invented identity.
  const { jobs } = await core();
  const legacy = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "legacy", params: { prompt: "old" }, estimate: est, source: "dashboard" });
  const legacyReuse = await gallery.reuseSetup(legacy.id);
  assert.equal(legacyReuse.available, false);
  assert.equal(legacyReuse.legacy, true);
  assert.match(legacyReuse.unavailable_reason ?? "", /predates frozen input records/);
});

// ---------------------------------------------------------------- reroll

test("reroll quotes the exact frozen inputs at current rates; a 2K final rerolls as a NEW 2K create", async () => {
  const { gallery, svc, jobs, prov, admission } = await core();
  // Restore a clean 6 s reference clip (an earlier test deliberately mutated the current file).
  ff("-f", "lavfi", "-i", "testsrc=s=640x360:r=24:d=6", "-f", "lavfi", "-i", "sine=d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP);
  const probeFile = async (f: string) => (await (await core()).media.probe(f)).durationS ?? 0;
  const parent = await svc.submitGenerate({ prompt: "Reroll me.", mode: "ref2va", referenceImages: [PHOTO], referenceVideos: [CLIP], duration: 5, aspect: "16:9" }, { source: "dashboard" });
  await waitFor(parent.id, (s) => s === "succeeded" || s === "failed");
  const provRec = prov.getJobProvenance(parent.id)!;

  const plan = await gallery.buildRerollPlan(parent.id, probeFile);
  assert.equal(plan.route, "reroll");
  assert.equal(plan.manifestHash, provRec.manifestSha256, "the saved manifest identity is reused");
  assert.equal(plan.estimate.totalMicroUsd, 5 * 80_000 + 6 * 80_000, "current 768P create: 5 s output + 6 s original video");
  assert.equal(plan.rateSnapshot.version, "minimax-h3-base-2026-10-24");

  const estimate = await svc.estimateReroll(parent.id);
  assert.equal(estimate.estimate.totalUsd, plan.estimate.totalUsd);
  assert.equal(estimate.quoteContext.manifestHash, plan.manifestHash);

  // Paid reroll: one create, exact saved prompt/media, new quote/key binding.
  const before = creates.length;
  const child = await svc.reroll(parent.id, { source: "dashboard" }, { quoteId: estimate.quote.quoteId, idempotencyKey: "reroll-1" });
  const done = await waitFor(child.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(creates.length, before + 1, "a reroll is one paid create");
  const create = creates[creates.length - 1];
  assert.equal(create.content[0].text, provRec.manifest.manifest.finalPrompt, "frozen prompt bytes");
  assert.equal(create.duration, 5);
  assert.equal(create.resolution, "768P");
  assert.equal(prov.getJobProvenance(child.id)!.manifest.manifest.media.map((m) => m.sha256).join(","), provRec.manifest.manifest.media.map((m) => m.sha256).join(","));

  // A 2K regeneration final rerolls as a fresh 2K CREATE from the original inputs.
  const up = await svc.submitUpscale(parent.id, { source: "dashboard" });
  const final = await waitFor(up.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(final.status, "succeeded", final.error ?? "");
  const regenBefore = regenCreates;
  const createsBefore = creates.length;
  const plan2 = await gallery.buildRerollPlan(final.id, probeFile);
  assert.equal(plan2.route, "reroll-2k-create");
  assert.equal(plan2.originalBase?.jobId, parent.id);
  assert.equal(plan2.estimate.totalMicroUsd, 5 * 130_000 + 6 * 130_000, "2K create: 5 s output + 6 s original video");
  const estimate2 = await svc.estimateReroll(final.id);
  const reroll2 = await svc.reroll(final.id, { source: "dashboard" }, { quoteId: estimate2.quote.quoteId, idempotencyKey: "reroll-2k-1" });
  const done2 = await waitFor(reroll2.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done2.status, "succeeded", done2.error ?? "");
  assert.equal(regenCreates, regenBefore, "no new regeneration request");
  assert.equal(creates.length, createsBefore + 1, "exactly one new create");
  assert.equal(creates[creates.length - 1].resolution, "2K");
  const reroll2Prov = prov.getJobProvenance(reroll2.id)!;
  assert.equal(reroll2Prov.manifest.manifest.request.resolution, "2K");
  assert.equal(reroll2Prov.manifest.manifest.media.some((m) => m.role === "base_video"), false, "no base_video in a create");
  assert.equal(reroll2.parentId, final.id, "lineage keeps the 2K final as parent");
});

test("voice reroll reuses the frozen script/voice identity and creates no extra TTS work in the quote", async () => {
  const { gallery, jobs, prov } = await core();
  const voice = jobs.createJob({
    provider: "elevenlabs",
    kind: "el_tts",
    lane: "voice",
    label: "vo reroll",
    params: { text: "Frozen line.", characters: 12, voiceId: "voice1", modelId: "eleven_v4", costMultiplier: 1 },
    estimate: { provider: "elevenlabs", totalUsd: 0.001, lines: [], units: { kind: "characters", value: 12 }, notes: [] },
    source: "dashboard",
  });
  jobs.patchJob(voice.id, { status: "succeeded" });
  prov.createJobProvenance({
    jobId: voice.id,
    operation: "voice",
    compilerVersion: "test",
    manifest: {
      manifestVersion: 1,
      compiler: { version: "test", motionPreset: null },
      provider: "elevenlabs",
      model: "eleven_v4",
      mode: "tts",
      finalPrompt: "",
      request: { durationS: null, ratio: null, resolution: null },
      character: null,
      look: null,
      media: [],
      voice: { jobId: null, script: "Frozen line.", modelId: "eleven_v4", voiceId: "voice1", settings: null, inputCharacters: 12, audio: null },
      recast: null,
      delivery: null,
      outputs: null,
    },
    rateSnapshot: prov.ELEVENLABS_RATE_V1,
  });
  const plan = await gallery.buildRerollPlan(voice.id, async () => 0);
  assert.equal(plan.route, "reroll");
  assert.equal(plan.jobKind, "el_tts");
  assert.equal(plan.manifest.voice?.script, "Frozen line.");
  assert.equal(plan.manifest.voice?.voiceId, "voice1");
  assert.equal(plan.estimate.units.value, 12);
  assert.equal(plan.rateSnapshot.provider, "elevenlabs");
});

// ---------------------------------------------------------------- keeper

test("keeper: one current video per slot/lineage, preview superseded, audio never a slot keeper, charges untouched", async () => {
  const { gallery, svc, jobs, db, prov } = await core();
  const slotId = "slot_keeper";
  db.getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_keeper', 'Keeper', ?, ?)").run(Date.now(), Date.now());
  db.getDb().prepare(
    "INSERT INTO slots (id, episode_id, position, script, citation, notes, video_mode, created_at, updated_at) VALUES (?, 'ep_keeper', 1, 'x', 'c', '', 'ref2va', ?, ?)",
  ).run(slotId, Date.now(), Date.now());

  const makeVideo = async (label: string, parentId: string | null = null, kind: "h3_generate" | "h3_upscale" = "h3_generate") => {
    const j = jobs.createJob({ provider: "minimax", kind, lane: "desk", label, params: {}, estimate: est, parentId, slotId, source: "dashboard" });
    jobs.patchJob(j.id, { status: "succeeded" });
    return j;
  };
  const a = await makeVideo("take A");
  const b = await makeVideo("take B");
  const final = await makeVideo("2K final", a.id, "h3_upscale");

  db.getDb().prepare("INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, evidence_state) VALUES (?, 'minimax', 0.4, 'seconds', 5, 'x', ?, 'usage_calculated')").run(a.id, Date.now());
  const chargesBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM ledger").get() as { n: number }).n;
  const upscalesBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE kind = 'h3_upscale'").get() as { n: number }).n;

  // Keep A, then B: B is current, A is cleared (not an ancestor of B).
  svc.verdict(a.id, "kept");
  svc.verdict(b.id, "kept");
  assert.equal(jobs.getJob(a.id)!.verdict, null, "previous keeper is cleared");
  assert.equal(jobs.getJob(b.id)!.verdict, "kept");
  assert.equal((db.getDb().prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(slotId) as any).kept_job_id, b.id);

  // Keeping the 2K final supersedes its own preview ancestor and becomes the single keeper.
  svc.verdict(final.id, "kept");
  assert.equal(jobs.getJob(a.id)!.verdict, "superseded", "preview ancestor is superseded, not a second keeper");
  assert.equal(jobs.getJob(b.id)!.verdict, null, "the other take stops being the slot keeper");
  assert.equal((db.getDb().prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(slotId) as any).kept_job_id, final.id);

  // Keeping never upgrades and never touches charges.
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM ledger").get() as { n: number }).n, chargesBefore, "charges unchanged");
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE kind = 'h3_upscale'").get() as { n: number }).n, upscalesBefore, "keep did not create an upgrade");

  // A voice job may be kept for the picker but never becomes the slot keeper or clears the video.
  const voice = jobs.createJob({ provider: "elevenlabs", kind: "el_tts", lane: "voice", label: "vo", params: { text: "hi" }, estimate: { ...est, provider: "elevenlabs", units: { kind: "characters", value: 2 } }, slotId, source: "dashboard" });
  jobs.patchJob(voice.id, { status: "succeeded" });
  svc.verdict(voice.id, "kept");
  assert.equal(jobs.getJob(voice.id)!.verdict, "kept");
  assert.equal((db.getDb().prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(slotId) as any).kept_job_id, final.id, "audio never replaces the video keeper");
  svc.verdict(final.id, null);
  assert.equal((db.getDb().prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(slotId) as any).kept_job_id, null, "clearing the video keeper clears the slot pointer");
  assert.equal(jobs.getJob(voice.id)!.verdict, "kept", "audio verdict survives video clearing");

  // Deterministic under repeated/concurrent keeps: exactly one kept video and one slot pointer.
  svc.verdict(a.id, "kept");
  await Promise.all([Promise.resolve(svc.verdict(a.id, "kept")), Promise.resolve(svc.verdict(b.id, "kept"))]);
  const keptVideos = db.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE slot_id = ? AND provider='minimax' AND verdict='kept'").get(slotId) as { n: number };
  assert.equal(keptVideos.n, 1);
  assert.ok((db.getDb().prepare("SELECT kept_job_id FROM slots WHERE id = ?").get(slotId) as any).kept_job_id);
});

// ---------------------------------------------------------------- legacy structural keeper

test("legacy parent_id families enforce one video keeper outside slots (known root, missing root, cycles, unrelated roots)", async () => {
  const { svc, jobs, db, gallery } = await core();
  const make = (label: string, opts: { parentId?: string | null; kind?: "h3_generate" | "h3_recast" | "h3_upscale"; provider?: "minimax" | "elevenlabs" } = {}) => {
    const j = jobs.createJob({
      provider: opts.provider ?? "minimax",
      kind: opts.kind ?? "h3_generate",
      lane: opts.provider === "elevenlabs" ? "voice" : "generate",
      label,
      params: opts.provider === "elevenlabs" ? { text: "vo" } : { prompt: label },
      estimate: opts.provider === "elevenlabs"
        ? { provider: "elevenlabs", totalUsd: 0.001, lines: [], units: { kind: "characters", value: 2 }, notes: [] }
        : est,
      parentId: opts.parentId ?? null,
      source: "dashboard",
    });
    jobs.patchJob(j.id, { status: "succeeded" });
    return j;
  };
  const charges = (db.getDb().prepare("SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) usd FROM ledger").get() as { n: number; usd: number });

  // Known root, no provenance: two siblings + a descendant; keeping one clears the other.
  const root = make("legacy root");
  const a = make("legacy A", { parentId: root.id });
  const b = make("legacy B", { parentId: root.id });
  const child = make("legacy child", { parentId: b.id });
  db.getDb().prepare("INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, evidence_state) VALUES (?, 'minimax', 0.4, 'seconds', 5, 'usage', ?, 'usage_calculated')").run(a.id, Date.now());
  const ledgerAfterInsert = (db.getDb().prepare("SELECT COUNT(*) n FROM ledger").get() as { n: number }).n;

  svc.verdict(a.id, "kept");
  svc.verdict(b.id, "kept");
  assert.equal(jobs.getJob(a.id)!.verdict, null, "legacy sibling keeper is cleared");
  assert.equal(jobs.getJob(b.id)!.verdict, "kept");
  assert.equal(jobs.getJob(root.id)!.verdict, null, "the known root itself is part of the family");

  // Keeping a descendant clears the ancestor keeper (not a 2K preview relationship).
  svc.verdict(child.id, "kept");
  assert.equal(jobs.getJob(b.id)!.verdict, null, "descendant keeper replaces the sibling");
  assert.equal(jobs.getJob(child.id)!.verdict, "kept");

  // No-slot 2K final: its own preview ancestor is superseded, never a second keeper.
  const preview = make("legacy preview");
  const final = make("legacy 2K final", { parentId: preview.id, kind: "h3_upscale" });
  svc.verdict(preview.id, "kept");
  svc.verdict(final.id, "kept");
  assert.equal(jobs.getJob(preview.id)!.verdict, "superseded", "preview ancestor superseded outside slots");
  assert.equal(jobs.getJob(final.id)!.verdict, "kept");

  // Missing common parent id: the structural relationship is still sufficient.
  const m1 = make("missing-parent A", { parentId: "h3_never_existed" });
  const m2 = make("missing-parent B", { parentId: "h3_never_existed" });
  svc.verdict(m1.id, "kept");
  svc.verdict(m2.id, "kept");
  assert.equal(jobs.getJob(m1.id)!.verdict, null, "missing-root siblings are still one family");
  assert.equal(jobs.getJob(m2.id)!.verdict, "kept");

  // Video vs voice sibling: the audio verdict never replaces or clears a video keeper.
  const vroot = make("video/voice root");
  const video = make("video sibling", { parentId: vroot.id });
  const voice = make("voice sibling", { parentId: vroot.id, provider: "elevenlabs" });
  svc.verdict(video.id, "kept");
  svc.verdict(voice.id, "kept");
  assert.equal(jobs.getJob(video.id)!.verdict, "kept", "voice keep does not clear the video keeper");
  assert.equal(jobs.getJob(voice.id)!.verdict, "kept", "voice verdict is independent");
  const otherVideo = make("video sibling 2", { parentId: vroot.id });
  svc.verdict(otherVideo.id, "kept");
  assert.equal(jobs.getJob(video.id)!.verdict, null, "a later video keeper replaces the previous one");
  assert.equal(jobs.getJob(voice.id)!.verdict, "kept", "video keep does not clear the voice verdict");

  // Unrelated legacy roots stay independent.
  const r1 = make("root one");
  const r1a = make("root one child", { parentId: r1.id });
  const r2 = make("root two");
  const r2a = make("root two child", { parentId: r2.id });
  svc.verdict(r1a.id, "kept");
  svc.verdict(r2a.id, "kept");
  assert.equal(jobs.getJob(r1a.id)!.verdict, "kept", "another family's keeper is untouched");
  assert.equal(jobs.getJob(r2a.id)!.verdict, "kept");
  const r1Kept = db.getDb()
    .prepare("SELECT COUNT(*) n FROM jobs WHERE provider='minimax' AND verdict='kept' AND (id = ? OR parent_id = ?)")
    .get(r1a.id, r1.id) as { n: number };
  assert.equal(r1Kept.n, 1, "exactly one keeper in family one");

  // Concurrent keeps are deterministic and leave exactly one keeper per family.
  const croot = make("concurrent root");
  const c1 = make("concurrent 1", { parentId: croot.id });
  const c2 = make("concurrent 2", { parentId: croot.id });
  await Promise.all([Promise.resolve(svc.verdict(c1.id, "kept")), Promise.resolve(svc.verdict(c2.id, "kept"))]);
  const concurrentKept = db.getDb()
    .prepare("SELECT id FROM jobs WHERE provider='minimax' AND verdict='kept' AND id IN (?, ?)")
    .all(c1.id, c2.id) as { id: string }[];
  assert.equal(concurrentKept.length, 1, "exactly one concurrent keeper survives");

  // A cycle fails clearly and applies no partial verdict.
  const x = make("cycle X");
  const y = make("cycle Y", { parentId: x.id });
  db.getDb().prepare("UPDATE jobs SET parent_id = ? WHERE id = ?").run(y.id, x.id);
  const before = jobs.getJob(x.id)!.verdict;
  assert.throws(
    () => svc.verdict(x.id, "kept"),
    (e: any) => e instanceof gallery.LineageError && e.code === "LINEAGE_CYCLE",
  );
  assert.equal(jobs.getJob(x.id)!.verdict, before, "cyclic verdict changed nothing");

  // Charges are never altered by keeper changes (beyond the explicit seed row).
  const after = db.getDb().prepare("SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) usd FROM ledger").get() as { n: number; usd: number };
  assert.equal(after.n, ledgerAfterInsert, "keeper changes add no ledger row");
  assert.ok(Math.abs(after.usd - (charges.usd + 0.4)) < 1e-9, "keeper changes alter no amount");
});

test("oversized structural families fail closed: no second keeper, refusal preserves verdicts/pointer/ledger; display lineage stays bounded", async () => {
  const { svc, jobs, db, gallery } = await core();
  const make = (label: string, parentId: string | null) => {
    const j = jobs.createJob({
      provider: "minimax", kind: "h3_generate", lane: "generate", label,
      params: { prompt: label }, estimate: est, parentId, source: "dashboard",
    });
    jobs.patchJob(j.id, { status: "succeeded" });
    return j;
  };

  // A legacy no-slot root with 601 children: wider than the 500-node family bound. A prior
  // keeper is planted directly, as legacy data that predates the guard would be.
  const root = make("wide root", null);
  const kids: string[] = [];
  for (let i = 0; i < 601; i++) kids.push(make(`wide child ${i}`, root.id).id);
  db.getDb().prepare("UPDATE jobs SET verdict = 'kept' WHERE id = ?").run(kids[598]);
  const familyKept = () =>
    (db.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE provider = 'minimax' AND verdict = 'kept' AND (id = ? OR parent_id = ?)").get(root.id, root.id) as { n: number }).n;
  const ledgerBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM ledger").get() as { n: number }).n;

  // Keeping any member of a family that cannot be fully established within the bound is
  // refused BEFORE any write: never a silent truncated family with two keepers.
  assert.throws(
    () => svc.verdict(kids[599], "kept"),
    (e: any) => e instanceof gallery.KeeperError && /500-node safety bound/.test(e.message),
    "the oversized family must fail closed, not keep partially",
  );
  assert.throws(
    () => svc.verdict(kids[600], "kept"),
    (e: any) => e instanceof gallery.KeeperError && /500-node safety bound/.test(e.message),
  );
  assert.equal(jobs.getJob(kids[599])!.verdict, null, "the refused keep left no verdict behind");
  assert.equal(jobs.getJob(kids[600])!.verdict, null);
  assert.equal(familyKept(), 1, "exactly the pre-existing keeper remains — never two");
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM ledger").get() as { n: number }).n, ledgerBefore, "the refusal altered no charge");

  // Display lineage for the same oversized family stays bounded and readable, not an error.
  const view = gallery.jobLineage(root.id);
  assert.equal(view.truncated, true, "display lineage reports the bound instead of failing");

  // A chain deeper than the bound is refused the same way (ancestry cannot be established).
  let deep = make("deep 0", null);
  for (let i = 1; i <= 501; i++) deep = make(`deep ${i}`, deep.id);
  assert.throws(
    () => svc.verdict(deep.id, "kept"),
    (e: any) => e instanceof gallery.LineageError && e.code === "LINEAGE_TOO_DEEP",
  );
  assert.equal(jobs.getJob(deep.id)!.verdict, null, "the deep refusal changed nothing");

  // Normal-size families still keep exactly one keeper after the refusals above.
  const smallRoot = make("small root", null);
  const s1 = make("small A", smallRoot.id);
  const s2 = make("small B", smallRoot.id);
  svc.verdict(s1.id, "kept");
  svc.verdict(s2.id, "kept");
  assert.equal(jobs.getJob(s1.id)!.verdict, null);
  assert.equal(jobs.getJob(s2.id)!.verdict, "kept");
});

// ---------------------------------------------------------------- HTTP + lineage cost

test("HTTP gallery routes expose filters, lineage, reuse and the free reroll quote", async () => {
  const { jobs } = await core();
  const page = await (await req("/api/jobs?limit=5&provider=minimax")).json();
  assert.equal(page.jobs.length, 5);
  assert.equal(typeof page.total, "number");
  assert.ok(page.next_cursor);
  const second = await (await req(`/api/jobs?limit=5&provider=minimax&cursor=${encodeURIComponent(page.next_cursor)}`)).json();
  assert.equal(second.jobs.some((j: any) => page.jobs.some((p: any) => p.id === j.id)), false, "cursor does not repeat rows");

  const job = frozenJobId ? jobs.getJob(frozenJobId)! : jobs.listJobs({ limit: 1 })[0];
  const lineage = await (await req(`/api/jobs/${encodeURIComponent(job.id)}/lineage`)).json();
  assert.equal(lineage.job_id, job.id);
  assert.ok(Array.isArray(lineage.ancestors) && Array.isArray(lineage.descendants));
  assert.equal(typeof lineage.chain.confirmed_usd === "number" || lineage.chain.confirmed_usd === null, true);

  const reuse = await (await req(`/api/jobs/${encodeURIComponent(job.id)}/reuse`)).json();
  assert.equal(reuse.job_id, job.id);
  assert.equal(typeof reuse.note, "string");

  const rerollEstimate = await (await req(`/api/estimate/reroll/${encodeURIComponent(job.id)}`)).json();
  assert.ok(rerollEstimate.quote.quoteId);
  assert.ok(rerollEstimate.manifestHash);
});

test("missing/cyclic lineage is a structured 404/409 over HTTP", async () => {
  const missing = await req("/api/jobs/h3_no_such_job/lineage");
  assert.equal(missing.status, 404);
  const body = await missing.json();
  assert.equal(body.code, "LINEAGE_NOT_FOUND");

  const { jobs, db } = await core();
  const a = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "http cycle a", params: {}, estimate: est, source: "dashboard" });
  const b = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "http cycle b", params: {}, estimate: est, parentId: a.id, source: "dashboard" });
  db.getDb().prepare("UPDATE jobs SET parent_id = ? WHERE id = ?").run(b.id, a.id);
  const cyclic = await req(`/api/jobs/${a.id}/lineage`);
  assert.equal(cyclic.status, 409);
  assert.equal((await cyclic.json()).code, "LINEAGE_CYCLE");
});
