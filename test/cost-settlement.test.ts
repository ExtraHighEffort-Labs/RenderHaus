// I07B: versioned quotes + settlement acceptance (higgsfield build spec §8.1/§8.3/§5.1).
//
// Mixes the pure §8 arithmetic with real HTTP estimates, real service admission, the real
// runner and real SQLite rows. Providers are mocked at fetch: no keys, no network, $0 spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3cost-test-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const PHOTO = path.join(MEDIA, "photo.png");
const CLIP10 = path.join(MEDIA, "clip10.mp4");
const CLIP_6 = path.join(MEDIA, "clip6.mp4");
const CLIP_5_5 = path.join(MEDIA, "clip5_5.mp4");
const CLIP_3_2 = path.join(MEDIA, "clip3_2.mp4");
const H3_OUT = path.join(MEDIA, "h3_out.mp4");
const MP3 = path.join(MEDIA, "voice.mp3");
before(async () => {
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);  const clip = (file: string, seconds: number) =>
    ff("-f", "lavfi", "-i", `testsrc=s=640x360:r=24:d=${seconds}`, "-f", "lavfi", "-i", `sine=d=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file);
  clip(CLIP10, 10);
  clip(CLIP_6, 6);
  clip(CLIP_5_5, 5.5);
  clip(CLIP_3_2, 3.2);
  // 362 decoded frames = the documented 107 + 17k eligibility grid; 768x1344 (/32) with audio.
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=20", "-f", "lavfi", "-i", "sine=f=440:d=20", "-frames:v", "362", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
  ff("-f", "lavfi", "-i", "sine=f=220:d=4", "-f", "mp3", MP3);
  // Synthetic test keys: the mock provider validates nothing but presence (never real keys).
  const { setKey } = await import("../src/core/secrets.js");
  setKey("minimax", "mm-cost-test-key-0123456789");
  setKey("elevenlabs", "el-cost-test-key-0123456789");
});

// ---------------------------------------------------------------- provider mocks

type UsagePlan = "normal" | "none" | "fractional";
type MockTask = { body: any; kind: "gen" | "regen"; polls: number; plan: UsagePlan };
const calls: { method: string; url: string; body: any }[] = [];
const tasks = new Map<string, MockTask>();
let usagePlan: UsagePlan = "normal";
let taskSeq = 0;
let historyCredits: number | null = null;
let regenRefusal: "whitelist" | "network" | null = null;
let regenCreates = 0;
let lastTts: { requestId: string; credits: number } | null = null;
let ttsSeq = 0;
let ttsGate: Promise<void> | null = null;
let ttsRequestIdHeader = true;
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  calls.push({ method, url, body: body instanceof FormData ? "form" : body });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    if (u.pathname === "/v2/query/video_generation") return json({ items: [], total: 1 });
    if (u.pathname === "/v1/files/upload") return new Response(`{"file":{"file_id":424010985738629123},"base_resp":{"status_code":0,"status_msg":"success"}}`, { status: 200 });
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      const id = `t${++taskSeq}`;
      tasks.set(id, { body, kind: "gen", polls: 0, plan: usagePlan });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration") {
      regenCreates++;
      if (body.source_task_id && regenRefusal === "whitelist") {
        return json({ type: "error", error: { type: "bad_request_error", message: "source_task_id requires whitelist (2013)", http_code: "400" } }, 400);
      }
      if (body.source_task_id && regenRefusal === "network") throw new TypeError("fetch failed");
      const id = `r${++taskSeq}`;
      tasks.set(id, { body, kind: "regen", polls: 0, plan: usagePlan });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const images = (t.body.content ?? []).filter((c: any) => c.type === "image_url").length;
      const hasVideo = (t.body.content ?? []).some((c: any) => c.role === "reference_video");
      const dur = t.body.duration ?? 5;
      let usage: any;
      if (t.plan === "none") usage = undefined;
      else if (t.plan === "fractional") usage = { total_seconds: dur, output_seconds: 4.5, input_seconds: hasVideo ? 2.25 : 0, input_image_count: images };
      else if (t.kind === "regen") usage = { output_seconds: 5, input_seconds: 6, input_image_count: 1 };
      else if (t.kind === "regen") usage = { total_tokens: 97645, completion_tokens: 97645, prompt_tokens: 0 };
      else usage = { total_seconds: dur * 2, input_seconds: hasVideo ? Math.ceil(dur) : 0, output_seconds: dur, input_image_count: images };
      const task: any = { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur };
      if (usage) task.usage = usage;
      return json({ task });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  if (u.host === "api.elevenlabs.io") {
    if (u.pathname === "/v1/user/subscription") return json({ tier: "creator", status: "active", character_count: 0, character_limit: 100000 });
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "voice1", name: "Voice One", category: "premade", labels: {} }], has_more: false });
    if (u.pathname === "/v1/models")
      return json([
        { model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_multilingual_v2", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_v3", can_do_text_to_speech: true, maximum_text_length_per_request: 5000 },
        { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 },
        { model_id: "eleven_flash_v2", can_do_text_to_speech: true, maximum_text_length_per_request: 30000 },
      ]);
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      if (ttsGate) await ttsGate;
      const credits = historyCredits ?? Math.ceil([...body.text].length / 2);
      lastTts = { requestId: `req_${++ttsSeq}`, credits };
      return new Response(fs.readFileSync(MP3), { status: 200, headers: { "content-type": "audio/mpeg", ...(ttsRequestIdHeader ? { "request-id": lastTts.requestId } : {}) } });
    }
    if (u.pathname === "/v1/history")
      return json({
        history: lastTts && historyCredits != null
          ? [{ history_item_id: `hist_${ttsSeq}`, request_id: lastTts.requestId, date_unix: 1, character_count_change_from: 1000, character_count_change_to: 1000 + lastTts.credits }]
          : [],
        has_more: false,
      });
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

const core = async () => ({
  cost: await import("../src/core/cost.js"),
  prov: await import("../src/core/provenance.js"),
  jobs: await import("../src/core/jobs.js"),
  svc: await import("../src/core/services.js"),
  runner: await import("../src/core/runner.js"),
  settings: await import("../src/core/settings.js"),
  h3run: await import("../src/core/h3run.js"),
  db: await import("../src/core/db.js"),
  app: (await import("../src/server/app.js")).app,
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

const req = async (method: string, p: string, body?: unknown) => {
  const { app } = await core();
  return app.fetch(
    new Request(`http://127.0.0.1:4310${p}`, {
      method,
      headers: { host: "127.0.0.1:4310", "x-h3-studio": "1", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
};

const ledger = async (jobId: string) => {
  const { db } = await core();
  return db.getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(jobId) as Record<string, any> | undefined;
};
const ledgerCount = async (jobId: string) => {
  const { db } = await core();
  return (db.getDb().prepare("SELECT COUNT(*) n FROM ledger WHERE job_id = ?").get(jobId) as { n: number }).n;
};

after(async () => {
  (await core()).runner.stopRunner();
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- §8.1 arithmetic

test("§8.1 numeric paths: every documented case, per-clip rounding, both regeneration routes", async () => {
  const { cost, prov } = await core();
  const snap = prov.MINIMAX_H3_RATE_V1;
  const q = (operation: any, tasks: any[]) => cost.quoteMiniMax({ rateSnapshot: snap, operation, tasks });
  const one = (outputSeconds: number, resolution: any, imageCount = 0, clips: number[] = [], baseVideoSeconds = 0) =>
    q("generate", [{ segmentIndex: 0, resolution, outputSeconds, imageCount, originalInputVideoClipsSeconds: clips, baseVideoSeconds }]);

  // t2va / fl2va / ref2va at the checked list rates.
  assert.equal(one(10, "768P").totalMicroUsd, 800_000);
  assert.equal(one(10, "2K").totalMicroUsd, 1_300_000);
  assert.equal(one(10, "768P", 1).totalMicroUsd, 800_000, "first frame is I=1, E=0");
  assert.equal(one(10, "768P", 2).totalMicroUsd, 800_000, "first+last frames are I=2, E=0");
  assert.equal(one(10, "768P", 9).totalMicroUsd, 960_000, "nine images: four beyond the free five");
  assert.equal(one(10, "2K", 9).totalMicroUsd, 1_460_000);
  assert.equal(one(10, "768P", 5, [10]).totalMicroUsd, 1_600_000, "≤5 images + 10 s original video");
  assert.equal(one(10, "2K", 5, [10]).totalMicroUsd, 2_600_000);
  assert.equal(one(10, "768P", 9, [10]).totalMicroUsd, 1_760_000, "nine images + 10 s video: V and E both apply");
  assert.equal(one(10, "2K", 9, [10]).totalMicroUsd, 2_760_000);
  // Each original clip is rounded up separately, never their aggregate (5.5 + 3.2 → 6 + 4 = 10).
  assert.equal(one(10, "768P", 0, [5.5, 3.2]).totalMicroUsd, 1_600_000);

  // Recast: the same ref2va formula per prepared chunk, each with its own image allowance.
  const recastTasks = [0, 1].map((i) => ({ segmentIndex: i, resolution: "768P" as const, outputSeconds: 10, imageCount: 9, originalInputVideoClipsSeconds: [10] }));
  assert.equal(q("recast", recastTasks).totalMicroUsd, 3_520_000, "2×(0.08×20+0.04×4)");
  const regenTasks = recastTasks.map((t) => ({ ...t, resolution: "2K" as const }));
  assert.equal(q("regenerate", regenTasks).totalMicroUsd, 2_200_000, "2×(0.05×20+0.025×4)");
  // Source-task and base-video are the same documented basis; base_video is excluded from V.
  const byTask = cost.quoteMiniMax({ rateSnapshot: snap, operation: "regenerate", regenerationRoute: "source_task_id", tasks: [{ segmentIndex: 0, resolution: "2K", outputSeconds: 10, imageCount: 9, originalInputVideoClipsSeconds: [10], baseVideoSeconds: 10 }] });
  const fallback = cost.quoteMiniMax({ rateSnapshot: snap, operation: "regenerate", regenerationRoute: "base_video", tasks: [{ segmentIndex: 0, resolution: "2K", outputSeconds: 10, imageCount: 9, originalInputVideoClipsSeconds: [10], baseVideoSeconds: 10 }] });
  assert.equal(byTask.totalMicroUsd, 1_100_000, "0.05×(10+10)+0.025×4");
  assert.equal(fallback.totalMicroUsd, byTask.totalMicroUsd);
  assert.equal(fallback.tasks[0].baseVideoSecondsExcluded, 10, "base_video stays evidence, not V");
  // Reroll is a fresh complete create at current rates (nine refs, 768P, 10 s).
  assert.equal(q("reroll", [{ segmentIndex: 0, resolution: "768P", outputSeconds: 10, imageCount: 9 }]).totalMicroUsd, 960_000);

  // Settlement preserves provider fractions and never fabricates zero.
  const fractional = cost.settleMiniMax({
    rateSnapshot: snap,
    operation: "generate",
    tasks: [{ segmentIndex: 0, resolution: "768P", requestedOutputSeconds: 5, usage: { outputSeconds: 4.5, inputVideoSeconds: 2.25, imageCount: 0 } }],
  });
  assert.equal(fractional.tasks[0].normalizedUsage.outputSeconds, 4.5, "fraction preserved");
  assert.equal(fractional.tasks[0].lines[0].amountMicroUsd, 360_000, "4.5 s × 80,000 µUSD exactly");
  assert.equal(fractional.tasks[0].lines[1].amountMicroUsd, 180_000, "2.25 s × 80,000 µUSD exactly");
  const missing = cost.settleMiniMax({ rateSnapshot: snap, operation: "generate", tasks: [{ segmentIndex: 0, resolution: "768P", requestedOutputSeconds: 5 }] });
  assert.equal(missing.confirmedMicroUsd, null, "missing usage is not a zero charge");
  assert.equal(missing.tasks[0].amountMicroUsd, null);
  assert.equal(missing.provisional, true);
  const partial = cost.settleMiniMax({
    rateSnapshot: snap,
    operation: "generate",
    tasks: [
      { segmentIndex: 0, resolution: "768P", requestedOutputSeconds: 5, usage: { outputSeconds: 5, inputVideoSeconds: 0, imageCount: 0 } },
      { segmentIndex: 1, resolution: "768P", requestedOutputSeconds: 5, usage: { outputSeconds: null, inputVideoSeconds: null, imageCount: null } },
    ],
  });
  assert.equal(partial.confirmedMicroUsd, 400_000, "only the confirmed task is priced");
  assert.deepEqual(partial.unresolvedSegments, [1]);
  assert.equal(partial.amountMicroUsd, null, "a partial job has no single confirmed total");
});

test("§8.1 voice and episode fixtures: list price, raw characters and one voice charge", async () => {
  const { cost, prov } = await core();
  const text900 = "a".repeat(900);
  const effective = { ratePer1kCharsMicroUsd: 80_000 };
  const v4 = cost.quoteVoice({ rateSnapshot: prov.ELEVENLABS_RATE_V1, modelId: "eleven_v4", inputText: text900, effectivePlan: effective });
  const flash = cost.quoteVoice({ rateSnapshot: prov.ELEVENLABS_RATE_V1, modelId: "eleven_flash_v2_5", inputText: text900, effectivePlan: effective });
  assert.equal(v4.listCostUsd, 0.072);
  assert.equal(flash.listCostUsd, 0.036);
  assert.equal(v4.inputCharacters, 900);
  // A captured model multiplier belongs to the effective-plan estimate only, never the list USD.
  const multiplied = cost.quoteVoice({ rateSnapshot: prov.ELEVENLABS_RATE_V1, modelId: "eleven_v4", inputText: text900, effectivePlan: { ...effective, modelMultiplier: 4 } });
  assert.equal(multiplied.listCostUsd, 0.072, "list price is already model-specific");
  assert.equal(multiplied.effectivePlanEstimate?.amountMicroUsd, 288_000);
  // Unicode raw input is counted by code point, not UTF-16 code units.
  const unicode = cost.quoteVoice({ rateSnapshot: prov.ELEVENLABS_RATE_V1, modelId: "eleven_v4", inputText: "a😀é" });
  assert.equal(unicode.inputCharacters, 3);

  // Six-shot 60 s episode, ≤5 refs/no video, one 900-char quality pass.
  const six = (resolution: "768P" | "2K") =>
    cost.quoteMiniMax({
      rateSnapshot: prov.MINIMAX_H3_RATE_V1,
      operation: "generate",
      tasks: Array.from({ length: 6 }, (_, i) => ({ segmentIndex: i, resolution, outputSeconds: 10, imageCount: 3 })),
    });
  const regenSix = cost.quoteMiniMax({
    rateSnapshot: prov.MINIMAX_H3_RATE_V1,
    operation: "regenerate",
    tasks: Array.from({ length: 6 }, (_, i) => ({ segmentIndex: i, resolution: "2K", outputSeconds: 10, imageCount: 3 })),
  });
  const usd = (micro: number) => micro / 1_000_000;
  assert.equal(usd(six("768P").totalMicroUsd + v4.listCostMicroUsd), 4.872);
  assert.equal(usd(six("2K").totalMicroUsd + v4.listCostMicroUsd), 7.872);
  assert.equal(usd(12 * 800_000 + regenSix.totalMicroUsd + v4.listCostMicroUsd), 12.672, "two 768P takes/slot + six upgrades + one voice");
  assert.equal(usd(12 * 800_000 + 4 * 500_000 + v4.listCostMicroUsd), 11.672, "four upgraded keepers, still one voice charge");
});

// ---------------------------------------------------------------- HTTP quotes

test("HTTP estimates expose the rate basis and the three I08 amounts under one context signature", async () => {
  const est = await (await req("POST", "/api/estimate/generate", { prompt: "Cost basis.", mode: "t2va", aspect: "16:9", duration: 10 })).json();
  assert.equal(est.estimate.totalUsd, 0.8);
  assert.equal(est.basis.rateVersion, "minimax-h3-base-2026-10-24");
  assert.equal(typeof est.basis.contextSignature, "string");
  assert.match(est.manifestHash, /^[0-9a-f]{64}$/);
  const alt = est.costAlternatives;
  assert.equal(alt.preview768.totalMicroUsd, 800_000);
  assert.equal(alt.direct2K.totalMicroUsd, 1_300_000);
  assert.equal(alt.conditionalRegeneration.totalMicroUsd, 500_000);
  assert.equal(alt.contextSignature, est.basis.contextSignature, "all three share the request/rate context");
  assert.equal(alt.preview768.estimate.rateBasis.rateVersion, alt.direct2K.estimate.rateBasis.rateVersion);
  assert.equal(est.quoteContext.manifestHash, est.manifestHash, "the quote carries frozen manifest identity");

  // 9 reference images + 10 s original video, quoted end to end through HTTP.
  const nine = await (
    await req("POST", "/api/estimate/generate", {
      prompt: "Nine refs plus video.",
      mode: "ref2va",
      duration: 10,
      referenceImages: Array.from({ length: 9 }, () => PHOTO),
      referenceVideos: [CLIP10],
      aspect: "16:9",
    })
  ).json();
  assert.equal(nine.estimate.totalUsd, 1.76, "0.08×(10+10) + 0.04×4");
  assert.equal(nine.costAlternatives.direct2K.totalMicroUsd, 2_760_000);

  // Each original clip is quoted separately (5.5 s + 3.2 s → 6 + 4 = 10 input seconds).
  const clips = await (
    await req("POST", "/api/estimate/generate", {
      prompt: "Two clips.",
      mode: "ref2va",
      duration: 10,
      referenceImages: [PHOTO],
      referenceVideos: [CLIP_5_5, CLIP_3_2],
      aspect: "16:9",
    })
  ).json();
  assert.equal(clips.estimate.totalUsd, 1.6, "0.08×(10+10)");
});

// ---------------------------------------------------------------- runner + DB

test("runner settles fractional provider seconds once, with the rate snapshot frozen at admission", async () => {
  const { svc, runner, prov, settings, jobs } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
  runner.stopRunner();
  usagePlan = "fractional";
  const job = await svc.submitGenerate({ prompt: "Fractional usage.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" });
  assert.equal(job.estimateUsd, 0.4);
  const saved = prov.MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"];
  try {
    // A reviewed rate change after admission must NOT reprice the admitted job.
    prov.MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"] = 1_000_000;
    runner.startRunner(100);
    const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    const row = await ledger(job.id);
    assert.ok(row);
    assert.equal(row.amount_usd, 0.36, "4.5 s × the SAVED $0.08 second");
    assert.equal(row.rate_version, "minimax-h3-base-2026-10-24");
    assert.equal(row.evidence_state, "usage_calculated");
    assert.equal(row.units_kind, "seconds");
    assert.ok(Math.abs(row.units - 4.5) < 1e-9, "fractional provider seconds preserved");
    assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
    const attempt = prov.getProviderTaskCosts(job.id)[0];
    assert.equal(attempt.calculatedMicroUsd, 360_000);
    // Re-assembly / restart settlement upserts the same single row. The background runner is
    // paused so it cannot assemble the same take concurrently with this deterministic probe.
    runner.stopRunner();
    jobs.patchJob(job.id, { status: "downloading" });
    const { h3run } = await core();
    await h3run.advanceH3(jobs.getJob(job.id)!, { extend: () => {} });
    await h3run.advanceH3(jobs.getJob(job.id)!, { extend: () => {} });
    runner.startRunner(100);
    assert.equal(await ledgerCount(job.id), 1, "one logical job → one ledger row");
    assert.equal((await ledger(job.id))!.amount_usd, 0.36);
  } finally {
    prov.MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"] = saved;
    usagePlan = "normal";
  }
});

test("missing usage keeps the reservation and shows a request-priced amount (never an invoice)", async () => {
  const { svc, prov, settings } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
  usagePlan = "none";
  try {
    const job = await svc.submitGenerate({ prompt: "No usage.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" });
    const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded");
    assert.equal(done.actualUsd, 0.4, "request-priced display");
    assert.match(done.actual!.basis, /priced from the requested duration/);
    assert.equal(done.actual!.evidence, "request_estimate");
    assert.equal(await ledger(job.id), undefined, "nothing labeled confirmed");
    const res = prov.getBudgetReservation(job.id)!;
    assert.equal(res.state, "open");
    assert.equal(res.remainingMicroUsd, 400_000);
    assert.match(res.reason ?? "", /remain reserved/);
    assert.equal(prov.getProviderTaskCosts(job.id)[0].calculatedMicroUsd, null);
  } finally {
    usagePlan = "normal";
  }
});

test("generic ref2va regeneration with no usage counts the ORIGINAL reference videos", async () => {
  const { svc, h3run, settings } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
  usagePlan = "none";
  try {
    const parent = await svc.submitGenerate({ prompt: "Ref video source.", mode: "ref2va", referenceImages: [PHOTO], referenceVideos: [CLIP_6], duration: 5, aspect: "16:9" }, { source: "dashboard" });
    const done = await waitFor(parent.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    assert.equal((done.params as any).segments[0].usage, undefined, "parent usage genuinely missing");

    const est = await svc.estimateUpscale(parent.id);
    // 0.05 × (D=5 + V=6) — the old fallback recognized only Recast and under-counted this to $0.25.
    assert.equal(est.estimate.totalMicroUsd, 550_000);
    assert.equal(est.costAlternatives.conditionalRegeneration.totalMicroUsd, 550_000, "base_video is excluded from V");
    assert.equal(est.routeDecision.availability, "unconfirmed", "no route is promised");
  } finally {
    usagePlan = "normal";
  }
});

// ---------------------------------------------------------------- regeneration attempt audit

test("source-task refusal then successful fallback: both audit rows kept, one confirmed ledger charge, repeated settle idempotent", async () => {
  const { svc, prov, jobs, settings, h3run, runner } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
  const parent = await svc.submitGenerate(
    { prompt: "Regeneration parent.", mode: "ref2va", referenceImages: [PHOTO], referenceVideos: [CLIP_6], duration: 5, aspect: "16:9" },
    { source: "dashboard" },
  );
  const parentDone = await waitFor(parent.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(parentDone.status, "succeeded", parentDone.error ?? "");

  regenRefusal = "whitelist";
  const before = regenCreates;
  const est = await svc.estimateUpscale(parent.id);
  assert.equal(est.eligibility.fallback.available, true);
  const child = await svc.submitUpscale(parent.id, { source: "dashboard" }, { quoteId: est.quote.quoteId, idempotencyKey: "regen-audit-1" });
  const done = await waitFor(child.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(regenCreates - before, 2, "source-task attempt + exactly one exact fallback");

  const attempts = prov.getProviderTaskCosts(child.id).filter((c) => c.segmentIndex === 1).sort((a, b) => a.attemptIndex - b.attemptIndex);
  assert.equal(attempts.length, 2, "both attempts retained");
  assert.equal(attempts[0].attemptIndex, 1);
  assert.equal(attempts[0].state, "rejected", "refused source-task attempt is audited, never overwritten");
  assert.equal(attempts[0].evidence, "confirmed_zero");
  assert.equal(attempts[0].calculatedMicroUsd, null);
  assert.equal(attempts[1].attemptIndex, 2);
  assert.equal(attempts[1].state, "terminal");
  assert.equal(attempts[1].evidence, "usage", "the ACTIVE fallback attempt carries the usage");
  assert.equal(attempts[1].calculatedMicroUsd, 550_000, "0.05x(5 s output + 6 s original V), image within five");

  const row = await ledger(child.id);
  assert.ok(row, "the confirmed fallback charge is on the single ledger row");
  assert.equal(row.amount_usd, 0.55);
  assert.equal(row.rate_version, "minimax-h3-base-2026-10-24");
  assert.equal(prov.getBudgetReservation(child.id)!.state, "released");

  // Re-assembly/restart settlement upserts the same one row and never re-opens the refusal.
  // Pause the worker so it cannot assemble concurrently with this deterministic probe.
  runner.stopRunner();
  jobs.patchJob(child.id, { status: "downloading" });
  await h3run.advanceH3(jobs.getJob(child.id)!, { extend: () => {} });
  await h3run.advanceH3(jobs.getJob(child.id)!, { extend: () => {} });
  runner.startRunner(100);
  assert.equal(await ledgerCount(child.id), 1, "still one logical-job ledger row");
  assert.equal((await ledger(child.id))!.amount_usd, 0.55);
  const after = prov.getProviderTaskCosts(child.id).filter((c) => c.segmentIndex === 1);
  assert.equal(after.length, 2, "no third attempt row appears on settle");
  assert.equal(after.find((c) => c.attemptIndex === 1)!.evidence, "confirmed_zero");

  // Ambiguous source-task outcome on a fresh parent (a parent keeps one succeeded finalization):
  // no fallback, nothing charged, reservation held.
  regenRefusal = "network";
  const parent2 = await svc.submitGenerate(
    { prompt: "Ambiguous regeneration parent.", mode: "ref2va", referenceImages: [PHOTO], referenceVideos: [CLIP_6], duration: 5, aspect: "16:9" },
    { source: "dashboard" },
  );
  await waitFor(parent2.id, (s) => s === "succeeded" || s === "failed");
  const beforeAmbiguous = regenCreates;
  const est2 = await svc.estimateUpscale(parent2.id);
  const ambiguous = await svc.submitUpscale(parent2.id, { source: "dashboard" }, { quoteId: est2.quote.quoteId, idempotencyKey: "regen-audit-unknown" });
  const failed = await waitFor(ambiguous.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /SUBMISSION_UNKNOWN/);
  assert.equal(regenCreates - beforeAmbiguous, 1, "ambiguous refusal never triggers the fallback create");
  const ambAttempts = prov.getProviderTaskCosts(ambiguous.id).filter((c) => c.segmentIndex === 1);
  assert.equal(ambAttempts.length, 1, "no fallback attempt row for an ambiguous outcome");
  assert.equal(ambAttempts[0].state, "unknown");
  assert.equal(await ledger(ambiguous.id), undefined, "nothing settled to zero");
  assert.equal(prov.getBudgetReservation(ambiguous.id)!.state, "open", "funds stay held");
  regenRefusal = null;
});

// ---------------------------------------------------------------- voice

test("voice: raw characters, reported credits, model list price and one charge across rerolls", async () => {
  const { svc, runner, prov, settings, db } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
  runner.startRunner(100);

  // 900 raw characters at the model-specific list rate (quality vs Fast) — no multiplier applied.
  const text = "a".repeat(900);
  const quality = await (await req("POST", "/api/estimate/voice", { text, voiceId: "voice1", modelTier: "quality" })).json();
  assert.equal(quality.characters, 900);
  assert.equal(quality.listCostUsd, 0.072);
  assert.equal(quality.listCostMicroUsd, 72_000);
  assert.equal(quality.estimate.totalUsd, 0.072, "the quote/reservation basis is the model LIST price");
  const fast = await (await req("POST", "/api/estimate/voice", { text, voiceId: "voice1", modelTier: "fast" })).json();
  assert.equal(fast.modelId, "eleven_flash_v2_5");
  assert.equal(fast.listCostUsd, 0.036);
  assert.equal(fast.estimate.totalUsd, 0.036, "Fast quote is the Flash list rate on the same raw chars");

  // Settlement: provider credits (450) and raw input characters (900) stay distinct.
  historyCredits = 450;
  const voice = await svc.submitVoice({ text, voiceId: "voice1", modelTier: "quality" }, { source: "dashboard" });
  const vDone = await waitFor(voice.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(vDone.status, "succeeded", vDone.error ?? "");
  assert.equal(vDone.actual!.submittedInputCharacters, 900);
  assert.equal(vDone.actual!.listCostUsd, 0.072);
  assert.equal((vDone.actual!.reportedConsumption as any).creditsCharged, 450);
  // §8.1 spec correction (was 0.036 = 450 credits × the Settings rate — the defect): the
  // DISPATCHED ledger amount is the model-specific LIST price on the 900 raw submitted
  // characters (900/1000 × $0.08 = $0.072), never credits × current Settings and never a
  // multiplier on an already model-specific list rate.
  assert.equal(vDone.actualUsd, 0.072, "dispatched actual = quality list price on 900 raw chars");
  assert.notEqual(vDone.actualUsd, 0.036, "reported credits never become the settled USD");
  assert.equal(vDone.actual!.evidence, "usage_calculated");
  assert.equal(vDone.actual!.totalMicroUsd, 72_000);
  const vrow = await ledger(voice.id);
  assert.equal(vrow!.amount_usd, 0.072, "the ACTUAL dispatched ledger row carries the list price");
  assert.equal(vrow!.rate_version, "elevenlabs-api-list-2026-10-24");
  assert.equal(vrow!.units, 900, "raw submitted characters on the ledger");
  assert.equal(vrow!.units_kind, "characters");
  assert.equal(vrow!.evidence_state, "usage_calculated");
  const vAttr = JSON.parse(vrow!.attribution_json);
  assert.equal(vAttr.listCostMicroUsd, 72_000);
  assert.equal(vAttr.submittedInputCharacters, 900);
  assert.equal(vAttr.reportedConsumption.creditsCharged, 450, "reported credits retained as opaque consumption");
  assert.equal(vAttr.rateVersion, "elevenlabs-api-list-2026-10-24");
  assert.equal(vAttr.effectivePlanEstimateMicroUsd, 72_000, "optional plan estimate from the captured 0.08 basis");
  const vAttempt = prov.getProviderTaskCosts(voice.id)[0];
  assert.equal(vAttempt.calculatedMicroUsd, 72_000, "provider_task_costs gets the same list micro-USD");
  assert.equal(vAttempt.evidence, "usage");
  assert.equal(prov.getBudgetReservation(voice.id)!.state, "released");

  // One voice used by several rerolls adds no second ElevenLabs job or charge.
  const video = await svc.submitGenerate({ prompt: "Uses the voice.", mode: "ref2va", referenceImages: [PHOTO], audioReference: { jobId: voice.id }, duration: 4 }, { source: "dashboard" });
  await waitFor(video.id, (s) => s === "succeeded" || s === "failed");
  const r1 = await svc.reroll(video.id, { source: "dashboard" });
  await waitFor(r1.id, (s) => s === "succeeded" || s === "failed");
  const r2 = await svc.reroll(video.id, { source: "dashboard" });
  await waitFor(r2.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(
    (db.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE provider = 'elevenlabs'").get() as { n: number }).n,
    1,
    "reused voice file creates no new voice job",
  );
  assert.equal(
    (db.getDb().prepare("SELECT COUNT(*) n FROM ledger WHERE provider = 'elevenlabs'").get() as { n: number }).n,
    1,
    "one voice charge across rerolls",
  );
  historyCredits = null;
});

test("voice dispatch: mutable Settings after admission cannot alter the settled list USD or the captured plan estimate", async () => {
  const { svc, prov, settings } = await core();
  // A plan rate that differs from the v4 list rate so list and plan estimates are distinguishable.
  settings.updateSettings({ elRatePer1kChars: 0.03 });
  let releaseTts: (() => void) | null = null;
  ttsGate = new Promise<void>((r) => (releaseTts = r));
  historyCredits = 450; // deliberately different from the 900 raw submitted characters
  try {
    const voice = await svc.submitVoice({ text: "a".repeat(900), voiceId: "voice1", modelTier: "quality" }, { source: "dashboard" });
    // Settings mutated AFTER admission, while the paid request is still in flight.
    settings.updateSettings({ elRatePer1kChars: 0.5 });
    releaseTts!();
    const done = await waitFor(voice.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    assert.equal((done.params as any).capturedEffectivePlanRatePer1kCharsMicroUsd, 30_000, "admission captured the 0.03 plan basis");
    assert.equal(done.actualUsd, 0.072, "list USD from the captured snapshot — immune to the mid-flight 0.5 Settings edit");
    assert.notEqual(done.actualUsd, 0.036, "never 450 reported credits × a rate");
    assert.notEqual(done.actualUsd, +(450 * 0.5 / 1000).toFixed(6), "never credits × the mutated Settings rate");
    assert.equal(done.actual!.effectivePlanEstimateUsd, 0.027, "optional plan estimate uses the captured 0.03 basis (900/1000 × 0.03)");
    assert.equal(done.actual!.evidence, "usage_calculated");
    const row = await ledger(voice.id);
    assert.equal(row!.amount_usd, 0.072);
    const attr = JSON.parse(row!.attribution_json);
    assert.equal(attr.listCostMicroUsd, 72_000);
    assert.equal(attr.effectivePlanEstimateMicroUsd, 27_000);
    assert.equal(attr.capturedRateSnapshotSource, "params");
    assert.equal(prov.getProviderTaskCosts(voice.id)[0].calculatedMicroUsd, 72_000);
    assert.equal(prov.getBudgetReservation(voice.id)!.state, "released");
  } finally {
    ttsGate = null;
    historyCredits = null;
    settings.updateSettings({ elRatePer1kChars: 0.08 });
  }
});

test("voice dispatch: Fast 900 raw chars settle at the Flash list rate ($0.036) with credits kept separate", async () => {
  const { svc, prov } = await core();
  historyCredits = 210; // deliberately different from both the 900 raw chars and any multiplier
  try {
    const fast = await svc.submitVoice({ text: "b".repeat(900), voiceId: "voice1", modelTier: "fast" }, { source: "dashboard" });
    const done = await waitFor(fast.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    assert.equal(done.params.modelId, "eleven_flash_v2_5");
    assert.equal(done.actualUsd, 0.036, "900/1000 × $0.04 Flash list on raw chars");
    assert.notEqual(done.actualUsd, +(210 * 0.08 / 1000).toFixed(6), "never 210 credits × the Settings rate");
    const row = await ledger(fast.id);
    assert.equal(row!.amount_usd, 0.036);
    assert.equal(row!.units, 900);
    assert.equal(row!.units_kind, "characters");
    const attr = JSON.parse(row!.attribution_json);
    assert.equal(attr.listCostMicroUsd, 36_000);
    assert.equal(attr.reportedConsumption.creditsCharged, 210, "reported credits retained as opaque consumption");
    assert.equal(attr.submittedInputCharacters, 900);
    assert.equal(prov.getProviderTaskCosts(fast.id)[0].calculatedMicroUsd, 36_000);
    assert.equal(prov.getBudgetReservation(fast.id)!.state, "released");
  } finally {
    historyCredits = null;
  }
});

test("voice dispatch falls back to the frozen provenance snapshot when params carry none", async () => {
  const { svc, prov, jobs } = await core();
  historyCredits = 450;
  try {
    const voice = await svc.submitVoice({ text: "c".repeat(900), voiceId: "voice1", modelTier: "quality" }, { source: "dashboard" });
    // Hold the runner away while the params are rewritten. This block is synchronous, so the
    // 50 ms submit kick cannot fire during it; dispatch then resolves pricing from the frozen
    // provenance record instead (same precedence as recovered-voice settlement).
    jobs.patchJob(voice.id, { nextRunAt: Date.now() + 60_000 });
    const stripped = { ...(jobs.getJob(voice.id)!.params as Record<string, unknown>) };
    delete stripped.costRateSnapshot;
    jobs.patchJob(voice.id, { params: stripped, nextRunAt: 0 });
    const done = await waitFor(voice.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    assert.equal(done.actualUsd, 0.072, "the provenance-frozen snapshot prices the same list USD");
    assert.match(done.actual!.basis, /frozen provenance/);
    const row = await ledger(voice.id);
    assert.equal(row!.amount_usd, 0.072);
    const attr = JSON.parse(row!.attribution_json);
    assert.equal(attr.listCostMicroUsd, 72_000);
    assert.equal(attr.capturedRateSnapshotSource, "provenance");
    assert.equal(prov.getBudgetReservation(voice.id)!.state, "released");
  } finally {
    historyCredits = null;
  }
});

test("voice dispatch without any captured pricing stays unknown and held — no today's-rate fabrication", async () => {
  const { svc, prov, jobs, db } = await core();
  historyCredits = 450; // usage would be confirmable; captured pricing is not
  try {
    const voice = await svc.submitVoice({ text: "d".repeat(900), voiceId: "voice1", modelTier: "quality" }, { source: "dashboard" });
    jobs.patchJob(voice.id, { nextRunAt: Date.now() + 60_000 });
    const legacyParams = { ...(jobs.getJob(voice.id)!.params as Record<string, unknown>) };
    delete legacyParams.costRateSnapshot;
    db.getDb().prepare("DELETE FROM job_provenance WHERE job_id = ?").run(voice.id);
    jobs.patchJob(voice.id, { params: legacyParams, nextRunAt: 0 });
    const done = await waitFor(voice.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "", "the audio still lands");
    assert.equal(done.actualUsd, null, "no invented money and no current-Settings price");
    assert.equal(await ledger(voice.id), undefined, "no ledger row — and never a synthetic $0");
    assert.equal((done.actual as any).evidence, "unknown");
    assert.equal((done.providerMeta as any).pricingBasis, "legacy_unavailable");
    const res = prov.getBudgetReservation(voice.id)!;
    assert.equal(res.state, "open", "reservation stays held");
    assert.equal(res.characterState, "reserved");
    const attempt = prov.getProviderTaskCosts(voice.id)[0];
    assert.equal(attempt.state, "terminal");
    assert.equal(attempt.evidence, "unknown");
    assert.equal(attempt.calculatedMicroUsd, null);
  } finally {
    historyCredits = null;
  }
});

test("a ready voice with no request id stays provisional and reserved (never an invoice)", async () => {
  const { svc, prov } = await core();
  ttsRequestIdHeader = false;
  try {
    const voice = await svc.submitVoice({ text: "e".repeat(900), voiceId: "voice1", modelTier: "quality" }, { source: "dashboard" });
    const done = await waitFor(voice.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    assert.equal(done.actual!.evidence, "request_estimate");
    assert.equal(done.actual!.provisional, true);
    assert.equal(done.actual!.listCostUsd, 0.072, "request-priced display at the captured list rate");
    assert.equal(done.actualUsd, 0.072);
    assert.equal(await ledger(voice.id), undefined, "nothing is labeled confirmed");
    const res = prov.getBudgetReservation(voice.id)!;
    assert.equal(res.state, "open", "reserved characters stay held");
    assert.equal(res.characterState, "reserved");
    const attempt = prov.getProviderTaskCosts(voice.id)[0];
    assert.equal(attempt.evidence, "request_estimate");
    assert.equal(attempt.calculatedMicroUsd, null);
  } finally {
    ttsRequestIdHeader = true;
  }
});

test("a voice reroll admits at the list price, captures its own plan basis, and settles once more at list", async () => {
  const { svc, settings, prov } = await core();
  settings.updateSettings({ elRatePer1kChars: 0.03 });
  historyCredits = 480;
  try {
    const first = await svc.submitVoice({ text: "f".repeat(500), voiceId: "voice1", modelTier: "fast" }, { source: "dashboard" });
    const done1 = await waitFor(first.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done1.status, "succeeded", done1.error ?? "");
    assert.equal(done1.actualUsd, 0.02, "500/1000 × $0.04 Flash list");
    settings.updateSettings({ elRatePer1kChars: 0.06 });
    const second = await svc.reroll(first.id, { source: "dashboard" });
    assert.equal(second.estimateUsd, 0.02, "the reroll quote uses the list price, not the optional 0.06 plan estimate");
    assert.equal(prov.getBudgetReservation(second.id)!.originalQuoteMicroUsd, 20_000, "the admitted reservation matches the reviewed list quote");
    const done2 = await waitFor(second.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done2.status, "succeeded", done2.error ?? "");
    assert.equal(second.parentId, first.id);
    assert.equal(done2.actualUsd, 0.02, "two renders of the same script are two charges, both at list");
    assert.equal((done2.params as any).capturedEffectivePlanRatePer1kCharsMicroUsd, 60_000, "the reroll admission captured the current 0.06 plan basis");
    assert.equal(done2.actual!.effectivePlanEstimateUsd, 0.03, "500/1000 × the captured 0.06 plan basis");
    assert.equal(await ledgerCount(second.id), 1, "one ledger row for the reroll job");
  } finally {
    historyCredits = null;
    settings.updateSettings({ elRatePer1kChars: 0.08 });
  }
});
