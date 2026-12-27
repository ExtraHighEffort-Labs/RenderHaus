// I03 paid motion-template submission (higgsfield build spec §6): POST /api/jobs/preset and
// the MCP h3_generate_preset contract through the shared atomic admission. Real locked look,
// real managed assets, real voice jobs, fully mocked providers — no network, no spend. The
// free doors stay free (zero provider calls), idempotency replays before revalidation, quotes
// bind by identity/expiry, and a pending voice finalizes from frozen data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { freshQuoteFromStaleError, markQuoteStale, renewReview, submitReadyQuote } from "../src/web/src/lib/template-form-state.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-preset-submit-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);

const IMAGES = ["red", "green", "blue"].map((c, i) => {
  const p = path.join(MEDIA, `ref${i + 1}.png`);
  ff("-f", "lavfi", "-i", `color=c=${c}:s=768x1344:r=24:d=1`, "-frames:v", "1", p);
  return p;
});
const H3_OUT = path.join(MEDIA, "h3_out.mp4");

before(() => {
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=16", "-f", "lavfi", "-i", "sine=f=440:d=16", "-frames:v", "362", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

// ---------------------------------------------------------------- provider mocks (paid paths only)

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const videoCreates: any[] = [];
const tasks = new Map<string, { polls: number; body: any }>();
let taskSeq = 0;
let ttsGate: Promise<void> | null = null;
let releaseTts = () => {};
let ttsSeconds = 8.67;
let ttsSeq = 0;
let lastTts: { requestId: string; credits: number } | null = null;
const realFetch = globalThis.fetch;
const ttsMp3 = (seconds: number) => {
  // Temp-file render keeps the exact-duration tag so the §3.1 0.001 s rule sees the true line.
  const f = path.join(MEDIA, `tts-${seconds}-${Math.random().toString(36).slice(2, 8)}.mp3`);
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=f=220:d=${seconds}`, "-f", "mp3", f]);
  return fs.readFileSync(f);
};

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  calls.push({ method, url, body: body instanceof FormData ? "<form>" : body });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    if (new Headers(init.headers).get("authorization") !== "Bearer mm-test-key-0123456789abcd") return json({ type: "error", error: { type: "authorized_error", message: "invalid api key (1004)", http_code: "401" } }, 401);
    if (u.pathname === "/v1/files/upload") return new Response(`{"file":{"file_id":424010985738629123,"bytes":1,"created_at":1,"filename":"x","purpose":"video_generation_input"},"base_resp":{"status_code":0,"status_msg":"success"}}`, { status: 200 });
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      videoCreates.push(body);
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 5;
      return json({
        task: {
          id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur,
          usage: { total_seconds: dur, input_seconds: 0, output_seconds: dur, input_image_count: t.body.content.filter((c: any) => c.type === "image_url").length },
        },
      });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  if (u.host === "api.elevenlabs.io") {
    if (new Headers(init.headers).get("xi-api-key") !== "el-test-key-0123456789abcd") return json({ detail: { type: "authentication_error", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v1/user/subscription") return json({ tier: "creator", status: "active", character_count: 1200, character_limit: 40000 });
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "0SpgpJ4D3MpHCiWdyTg3", name: "Matthew Schmitz", category: "professional", labels: {} }], has_more: false });
    if (u.pathname === "/v1/models") return json([{ model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 }, { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      if (ttsGate) await ttsGate;
      lastTts = { requestId: `req_${++ttsSeq}`, credits: Math.ceil([...body.text].length / 2) };
      return new Response(ttsMp3(ttsSeconds), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": lastTts.requestId } });
    }
    if (u.pathname === "/v1/history") return json({ history: lastTts ? [{ history_item_id: `hist_${ttsSeq}`, request_id: lastTts.requestId, date_unix: 1, character_count_change_from: 1000, character_count_change_to: 1000 + lastTts.credits }] : [], has_more: false });
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

const providerCalls = () => calls.filter((c) => c.url.includes("api.minimax.io") || c.url.includes("api.elevenlabs.io") || c.url.includes("cdn.test"));
const videoCreateCount = () => videoCreates.length;

// ---------------------------------------------------------------- modules + fixtures

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const secrets = await import("../src/core/secrets.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook, getJobProvenance } = await import("../src/core/provenance.js");
const { getJob, patchJob } = await import("../src/core/jobs.js");
const { AUDIO_LINE } = await import("../src/core/motion-presets.js");

const now = Date.now();
getDb().prepare("INSERT INTO presets (id, name, role, ref_images, created_at, updated_at) VALUES ('pr_sub_chet', 'Chet Weights', 'anchor', '[]', ?, ?)").run(now, now);
const LOOK = insertCharacterLook({
  characterId: "pr_sub_chet",
  lookKey: "default",
  revision: 1,
  displayName: "Default On-Air v1",
  state: "locked",
  orderedAssets: await Promise.all(IMAGES.map(async (f, i) => ({ assetSha256: (await snapshotAsset(f)).sha256, displayName: path.basename(f), ordinal: i + 1 }))),
  continuityNotes: "Keep the felt-cutout look.",
  visualLook: "flat felt-cutout illustration",
  lockedAt: now,
});
getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_sub', 'News', ?, ?)").run(now, now);
getDb().prepare("INSERT INTO slots (id, episode_id, position, script, citation, created_at, updated_at) VALUES ('slot_sub', 'ep_sub', 1, 'Slot script v1.', 'https://example.com/src', ?, ?)").run(now, now);

secrets.setKey("minimax", "mm-test-key-0123456789abcd");
secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");

const runner = await import("../src/core/runner.js");
const svc = await import("../src/core/services.js");
runner.startRunner(100); // jobs advance as soon as they are admitted
// This suite settles ~$4.5 of mocked video plus a 15 s worst-case reservation; widen the
// test-dir cap so the later pending-voice cases stay admissible (budget logic itself is
// covered by the I02 suites).
(await import("../src/core/settings.js")).updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 10000 } });
after(async () => {
  runner.stopRunner();
  globalThis.fetch = realFetch;
});

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown, headers: Record<string, string> = H) =>
  app.fetch(new Request(`http://127.0.0.1:4312${p}`, { method, headers: { host: "127.0.0.1:4312", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }));

const SCRIPT = "Good evening. This is the resolved line.";
type Body = Record<string, unknown>;
const templateRequest = (over: Body = {}): Body => ({
  motionPreset: { id: "locked-presenter", version: 1 },
  lookRevisionId: LOOK.id,
  fields: {},
  script: SCRIPT,
  audioReference: { jobId: "" }, // replaced per test
  duration: "auto",
  aspect: "9:16",
  resolutionPolicy: "preview_first",
  deliverySoundtrack: "h3",
  ...over,
});

const voiceEstimate = { provider: "elevenlabs" as const, totalUsd: 0, lines: [], units: { kind: "characters" as const, value: 40 }, notes: [] };
const finishedVoice = (file: string, durationS: number) => {
  const id = `el_fix_${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(process.env.H3_STUDIO_DATA_DIR!, "jobs", id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, "voice.mp3");
  fs.copyFileSync(file, dest);
  getDb()
    .prepare("INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, outputs, source, next_run_at, created_at, updated_at) VALUES (?, 'elevenlabs', 'el_tts', 'voice', 'fixture', 'succeeded', ?, ?, 0, ?, 'mcp', 0, ?, ?)")
    .run(id, JSON.stringify({ text: SCRIPT, characters: [...SCRIPT].length, modelId: "eleven_v4", voiceId: "0SpgpJ4D3MpHCiWdyTg3" }), JSON.stringify(voiceEstimate),
      JSON.stringify([{ path: dest, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(dest).size, durationS, role: "main" }]), now, now);
  return id;
};
const AUDIO_8_67 = path.join(MEDIA, "voice-8_67.mp3");
ff("-f", "lavfi", "-i", "sine=f=440:d=8.67", "-f", "mp3", AUDIO_8_67);
const AUDIO_15_5 = path.join(MEDIA, "voice-15_5.mp3");
ff("-f", "lavfi", "-i", "sine=f=440:d=15.5", "-f", "mp3", AUDIO_15_5);

async function waitFor(jobId: string, until: (s: string) => boolean, ms = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const j = getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function estimate(body: Body) {
  const r = await req("POST", "/api/estimate/preset", body);
  const text = await r.text();
  assert.equal(r.status, 200, text);
  return JSON.parse(text);
}
async function submitPreset(body: Body, over: Body = {}) {
  return await req("POST", "/api/jobs/preset", { ...body, ...over });
}

// ---------------------------------------------------------------- gating: keys, flag, raw lanes

test("paid submit needs both keys (estimates stay free)", async () => {
  secrets.deleteKey("minimax");
  try {
  const est = await estimate(templateRequest({ audioReference: { jobId: finishedVoice(AUDIO_8_67, 8.672653) }, duration: 9, script: SCRIPT }));
  assert.equal(est.estimate.totalUsd, 0.72, "estimate works without keys");
  const noKeys = await submitPreset(templateRequest({ audioReference: { jobId: finishedVoice(AUDIO_8_67, 8.672653) }, duration: 9, script: SCRIPT }), { idempotencyKey: "k-nokeys" });
  assert.equal(noKeys.status, 412);
  assert.match((await noKeys.json()).error, /add keys in the RenderHaus dashboard Settings/);

  secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  assert.equal(providerCalls().length, 0, "no provider call for any free operation");
  } finally {
    secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  }
});

test("free compile/estimate doors make zero provider calls even with keys present", async () => {
  const before = providerCalls().length;
  const body = templateRequest({ audioReference: { jobId: finishedVoice(AUDIO_8_67, 8.672653) }, duration: 9, script: SCRIPT });
  await req("POST", "/api/presets/compile", body);
  await estimate(body);
  assert.equal(providerCalls().length, before);
});

// ---------------------------------------------------------------- submit: frozen record + provider body

test("submit admits through the shared transaction with the same manifest/hash as the estimate", async () => {
  const voiceId = finishedVoice(AUDIO_8_67, 8.672653);
  const body = templateRequest({ audioReference: { jobId: voiceId }, duration: "auto", label: "Take one" });
  const est = await estimate(body);

  const createsBefore = videoCreateCount();
  const r = await submitPreset(body, { idempotencyKey: "k-happy", quoteId: est.quote.id });
  assert.equal(r.status, 200);
  const { job: admitted } = await r.json();
  assert.equal(admitted.status, "queued");
  assert.equal(admitted.estimate_usd, 0.72);
  assert.equal(admitted.kind, "h3_generate");
  assert.equal(admitted.label, "Take one");
  assert.equal(admitted.depends_on, null);

  const provRec = getJobProvenance(admitted.id)!;
  assert.equal(provRec.operation, "generate");
  assert.deepEqual({ id: provRec.motionPresetId, version: provRec.motionPresetVersion }, { id: "locked-presenter", version: 1 });
  assert.equal(provRec.characterId, "pr_sub_chet");
  assert.equal(provRec.lookRevisionId, LOOK.id);
  assert.equal(provRec.compilerVersion, "h3studio-template-v1");
  assert.equal(provRec.manifestSha256, est.manifestHash, "submit persisted exactly the estimated manifest hash");
  assert.equal(provRec.manifest.manifest.finalPrompt.split(AUDIO_LINE).length - 1, 1, "dialogue instruction appended exactly once");
  assert.ok(provRec.manifest.manifest.finalPrompt.includes(`Line: ${JSON.stringify(SCRIPT)}`), "TTS script is the exact frozen line");
  assert.equal(provRec.routeDecision!.route, "motion-template");

  const reservation = getJob(admitted.id)!;
  void reservation;
  const { getBudgetReservation } = await import("../src/core/provenance.js");
  const res = getBudgetReservation(admitted.id)!;
  assert.equal(res.state, "open");
  assert.equal(res.remainingMicroUsd, 720_000);

  const done = await waitFor(admitted.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(done.actualUsd, 0.72);
  assert.equal(videoCreateCount(), createsBefore + 1);
  const create = videoCreates.at(-1)!;
  assert.equal(create.model, "MiniMax-H3");
  assert.equal(create.duration, 9, "max(4, ceil(8.672653 - 0.001))");
  assert.equal(create.ratio, "9:16");
  assert.equal(create.resolution, "768P");
  assert.deepEqual(create.content.map((c: any) => c.role ?? c.type), ["text", "reference_image", "reference_image", "reference_image", "reference_audio"]);
  const text = create.content[0].text as string;
  assert.ok(text.startsWith("9s, 9:16."));
  assert.equal(text.split(AUDIO_LINE).length - 1, 1);
  assert.equal(text.split("Line:").length - 1, 1);
  for (const banned of ["seed", "prompt_expansion_mode", "preset", "lens"]) assert.ok(!(banned in create), `no ${banned} field sent`);
  assert.equal(getBudgetReservation(admitted.id)!.state, "released", "settled from provider-reported usage");
});

// ---------------------------------------------------------------- HTTP / MCP parity

test("the MCP snake_case mapping submits the identical request: same hash, manifest and provider body", async () => {
  const { motionTemplateBody } = await import("../src/mcp/tools.js");
  const voiceId = finishedVoice(AUDIO_8_67, 8.672653);
  const snakeArgs = {
    motion_preset: { id: "locked-presenter", version: 1 },
    look_revision_id: LOOK.id,
    fields: { action: "presents the top story" },
    script: SCRIPT,
    audio_reference: voiceId,
    duration: "auto",
    aspect: "9:16",
    resolution_policy: "preview_first",
    delivery_soundtrack: "h3",
    label: "MCP take",
  };
  const mcpBody = motionTemplateBody(snakeArgs, { jobId: voiceId });
  const camelBody = templateRequest({ fields: { action: "presents the top story" }, audioReference: { jobId: voiceId } });

  const estMcp = await estimate(mcpBody);
  const estHttp = await estimate(camelBody);
  assert.equal(estMcp.requestHash, estHttp.requestHash);
  assert.equal(estMcp.manifestHash, estHttp.manifestHash);
  assert.equal(estMcp.estimate.totalUsd, estHttp.estimate.totalUsd);

  const createsBefore = videoCreateCount();
  const r = await submitPreset(mcpBody, { idempotencyKey: "k-mcp", quoteId: estMcp.quote.id, label: "MCP take" });
  assert.equal(r.status, 200);
  const { job: viaMcp } = await r.json();
  const done = await waitFor(viaMcp.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  const httpDone = getJob((await (await submitPreset(camelBody, { idempotencyKey: "k-http", label: "HTTP take" })).json()).job.id)!;
  const httpFinished = await waitFor(httpDone.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(getJobProvenance(viaMcp.id)!.manifestSha256, getJobProvenance(httpFinished.id)!.manifestSha256, "identical manifest hash across doors");
  assert.equal(getJob(viaMcp.id)!.params.finalPrompt, getJob(httpFinished.id)!.params.finalPrompt);
  const lastTwo = videoCreates.slice(-2);
  assert.equal(lastTwo[0].content[0].text, lastTwo[1].content[0].text);
  assert.equal(lastTwo[0].duration, lastTwo[1].duration);
  assert.equal(videoCreateCount(), createsBefore + 2);
});

// ---------------------------------------------------------------- idempotency + metadata

test("same key + same request replays the original job (even after completion); changed semantics is 409; metadata never retargets", async () => {
  const voiceId = finishedVoice(AUDIO_8_67, 8.672653);
  const body = templateRequest({ audioReference: { jobId: voiceId }, duration: 9, label: "First label" });
  const first = await (await submitPreset(body, { idempotencyKey: "k-retry" })).json();
  const done = await waitFor(first.job.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  const createsBefore = videoCreateCount();

  const retry = await submitPreset(body, { idempotencyKey: "k-retry" });
  assert.equal(retry.status, 200);
  const replayed = (await retry.json()).job;
  assert.equal(replayed.id, first.job.id, "same key returns the same job");
  assert.equal(replayed.label, "First label", "original label kept");
  assert.equal(videoCreateCount(), createsBefore, "no second provider task");

  // changed metadata (label + slot) under the same key: still the original job, not retargeted
  const meta = await submitPreset({ ...body, label: "Other label", slotId: "slot_sub", episodeId: "ep_sub" }, { idempotencyKey: "k-retry" });
  assert.equal(meta.status, 200);
  const metaJob = (await meta.json()).job;
  assert.equal(metaJob.id, first.job.id);
  assert.equal(metaJob.label, "First label");
  assert.equal(metaJob.slot_id, null, "the bound job is not retargeted to a new slot");

  // changed semantic request under the same key is a conflict, with nothing submitted
  const conflict = await submitPreset({ ...body, duration: 10 }, { idempotencyKey: "k-retry" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "IDEMPOTENCY_CONFLICT");
  assert.equal(videoCreateCount(), createsBefore);
});

// ---------------------------------------------------------------- quotes

test("stale, expired and mismatched quotes block submission with a fresh estimate and no paid call", async () => {
  const voiceId = finishedVoice(AUDIO_8_67, 8.672653);
  const body = templateRequest({ audioReference: { jobId: voiceId }, duration: 9 });
  const est = await estimate(body);
  getDb().prepare("UPDATE job_quotes SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, est.quote.id);

  const jobsBefore = (getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  const createsBefore = videoCreateCount();
  const stale = await submitPreset(body, { idempotencyKey: "k-stale", quoteId: est.quote.id });
  assert.equal(stale.status, 409);
  const staleBody = await stale.json();
  assert.equal(staleBody.code, "QUOTE_STALE");
  assert.equal(staleBody.currentEstimate.totalUsd, 0.72, "fresh estimate attached to the 409");
  const replacement = freshQuoteFromStaleError({ status: stale.status, body: staleBody });
  assert.ok(replacement, "the real HTTP error supplies the quote shape consumed by the form");
  assert.equal(replacement.quote.totalUsd, 0.72);
  assert.notEqual(replacement.quote.quoteId, est.quote.id);
  const staleFlow = markQuoteStale({ phase: "reviewed", requestKey: "same-form", quote: replacement.quote, notice: null }, replacement.quote, replacement.reason);
  assert.equal(submitReadyQuote(staleFlow, "same-form", Date.now()), null, "a replacement cannot submit before explicit review");
  assert.equal(submitReadyQuote(renewReview(staleFlow), "same-form", Date.now())?.quoteId, replacement.quote.quoteId);
  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, jobsBefore, "no job created");
  assert.equal(videoCreateCount(), createsBefore, "no paid call");

  // a quote bound to a different request identity is also stale
  const other = await estimate(templateRequest({ audioReference: { jobId: voiceId }, duration: 10 }));
  const mismatch = await submitPreset(body, { idempotencyKey: "k-mismatch", quoteId: other.quote.id });
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).code, "QUOTE_STALE");

  // a bound operation replays even after its quote expired (I02 replay-first)
  const fresh = await estimate(body);
  const ok = await submitPreset(body, { idempotencyKey: "k-quote-replay", quoteId: fresh.quote.id });
  assert.equal(ok.status, 200);
  const job = (await ok.json()).job;
  await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
  getDb().prepare("UPDATE job_quotes SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, fresh.quote.id);
  const replay = await submitPreset(body, { idempotencyKey: "k-quote-replay", quoteId: fresh.quote.id });
  assert.equal(replay.status, 200, "same key returns the job; the expired quote no longer matters");
  assert.equal((await replay.json()).job.id, job.id);
});

// ---------------------------------------------------------------- look archived after the fact

test("unchanged request fields cannot reuse a quote after its manifest, rates or prices change", async () => {
  const voiceId = finishedVoice(AUDIO_8_67, 8.672653);
  const body = templateRequest({ audioReference: { jobId: voiceId }, duration: 10 });
  for (const kind of ["manifest", "rate", "price"] as const) {
    const quoted = await estimate(body);
    const row = getDb().prepare("SELECT * FROM job_quotes WHERE id = ?").get(quoted.quote.id) as any;
    if (kind === "manifest") getDb().prepare("UPDATE job_quotes SET manifest_hash = ? WHERE id = ?").run("f".repeat(64), quoted.quote.id);
    if (kind === "rate") {
      const rate = JSON.parse(row.rate_snapshot_json);
      rate.rates.outputPerSecondMicroUsd["768P"] = 1;
      getDb().prepare("UPDATE job_quotes SET rate_snapshot_json = ? WHERE id = ?").run(JSON.stringify(rate), quoted.quote.id);
    }
    if (kind === "price") {
      const price = JSON.parse(row.estimate_json);
      price.totalUsd = 0.01;
      getDb().prepare("UPDATE job_quotes SET estimate_json = ? WHERE id = ?").run(JSON.stringify(price), quoted.quote.id);
    }
    const jobsBefore = (getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
    const callsBefore = calls.length;
    const result = await submitPreset(body, { idempotencyKey: `changed-${kind}`, quoteId: quoted.quote.id });
    const error = await result.json();
    assert.equal(result.status, 409, kind);
    assert.equal(error.code, "QUOTE_STALE", kind);
    assert.ok(freshQuoteFromStaleError({ status: result.status, body: error }), kind);
    assert.equal((getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, jobsBefore);
    assert.equal(calls.length, callsBefore, "refreshing a rejected quote is local and free");
  }
});

test("a mutable audio path needs a new reviewed manifest even when the request hash is unchanged", async () => {
  const audioPath = path.join(MEDIA, "quote-changing-audio.mp3");
  fs.writeFileSync(audioPath, ttsMp3(4));
  const body = templateRequest({ audioReference: { path: audioPath }, duration: "auto" });
  const quoted = await estimate(body);
  fs.writeFileSync(audioPath, ttsMp3(12));
  const before = calls.length;
  const result = await submitPreset(body, { idempotencyKey: "changed-audio-bytes", quoteId: quoted.quote.id });
  const error = await result.json();
  assert.equal(result.status, 409);
  assert.equal(error.currentQuote.requestHash, quoted.requestHash, "the caller fields have not changed");
  assert.notEqual(error.currentQuote.manifestHash, quoted.manifestHash);
  assert.equal(error.currentQuote.estimate.totalUsd, 0.96);
  assert.ok(freshQuoteFromStaleError({ status: result.status, body: error }));
  assert.equal(calls.length, before, "no upload or paid create for unreviewed new bytes");
});

test("a bound retry returns its job after the look is archived; only NEW submits see LOOK_ARCHIVED", async () => {
  const voiceId = finishedVoice(AUDIO_8_67, 8.672653);
  const body = templateRequest({ audioReference: { jobId: voiceId }, duration: 9 });
  const first = await (await submitPreset(body, { idempotencyKey: "k-arch" })).json();
  await waitFor(first.job.id, (s) => s === "succeeded" || s === "failed");

  getDb().prepare("UPDATE character_looks SET state = 'archived' WHERE id = ?").run(LOOK.id);
  try {
    const replay = await submitPreset(body, { idempotencyKey: "k-arch" });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).job.id, first.job.id);

    const fresh = await submitPreset(body, { idempotencyKey: "k-arch-fresh" });
    assert.equal(fresh.status, 422);
    assert.equal((await fresh.json()).code, "LOOK_ARCHIVED");
  } finally {
    getDb().prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(LOOK.id);
  }
});

// ---------------------------------------------------------------- pending voice: frozen finalization

test("pending voice: 15 s worst-case reservation, then exact 4-15 s resolution from frozen data", async () => {
  ttsGate = new Promise((r) => (releaseTts = r));
  ttsSeconds = 8.67;
  const voice = await svc.submitVoice({ text: SCRIPT, voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "quality" }, { source: "mcp", lane: "voice" });
  const body = templateRequest({ audioReference: { jobId: voice.id }, duration: "auto", slotId: "slot_sub", episodeId: "ep_sub", label: "Slot take" });
  const est = await estimate(body);
  assert.equal(est.estimate.totalUsd, +(15 * 0.08).toFixed(4), "worst-case 15 s reserved while the voice is pending");

  const r = await submitPreset(body, { idempotencyKey: "k-pending", quoteId: est.quote.id });
  assert.equal(r.status, 200);
  const { job: admitted } = await r.json();
  assert.equal(admitted.status, "waiting");
  assert.equal(admitted.depends_on, voice.id);
  assert.equal(admitted.estimate_usd, +(15 * 0.08).toFixed(4));
  assert.equal(admitted.lane, "desk", "slot-attached template jobs land in the desk lane");
  assert.equal(getJob(admitted.id)!.params.finalPrompt.startsWith("15s, 9:16."), true, "provisional prompt compiled at the worst case");
  const { getBudgetReservation } = await import("../src/core/provenance.js");
  assert.equal(getBudgetReservation(admitted.id)!.remainingMicroUsd, 1_200_000);
  assert.equal(getJobProvenance(admitted.id), null, "provenance is finalized at dispatch, not before");

  // the frozen slot snapshot is on the job; editing the slot now cannot change it
  getDb().prepare("UPDATE slots SET script = 'EDITED LATER', citation = 'edited' WHERE id = 'slot_sub'").run();
  getDb().prepare("UPDATE character_looks SET continuity_notes = 'EDITED NOTES' WHERE id = ?").run(LOOK.id);

  const createsBefore = videoCreateCount();
  releaseTts();
  const done = await waitFor(admitted.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(videoCreateCount(), createsBefore + 1);
  const create = videoCreates.at(-1)!;
  assert.equal(create.duration, 9, "resolved to max(4, ceil(audio - 0.001))");
  const text = create.content[0].text as string;
  assert.ok(text.startsWith("9s, 9:16."), `recompiled prompt prefix: ${text.slice(0, 12)}`);
  assert.ok(text.includes("Character notes: Keep the felt-cutout look."), "recompiled from the FROZEN look, not the edited row");
  assert.ok(!text.includes("EDITED"), "later edits never leak into the queued job");
  assert.equal(text.split(AUDIO_LINE).length - 1, 1);

  const finalJob = getJob(admitted.id)!;
  const main = finalJob.outputs.find((output) => output.role === "main")!;
  const { sha256File } = await import("../src/core/media.js");
  assert.equal(main.sha256, sha256File(main.path), "the finished take records the hash of its actual bytes");
  assert.equal(finalJob.estimateUsd, 0.72, "re-priced at the exact duration");
  const res = getBudgetReservation(admitted.id)!;
  assert.ok([ "released" ].includes(res.state), "reservation settled with the job");
  const provRec = getJobProvenance(admitted.id)!;
  assert.equal(provRec.manifest.manifest.request.durationS, 9);
  assert.equal(provRec.routeDecision!.provisionalManifestSha256, finalJob.params.provisionalManifest?.manifestSha256 ?? provRec.routeDecision!.provisionalManifestSha256, "provisional link recorded");
  assert.ok(provRec.routeDecision!.provisionalManifestSha256);
  assert.equal(provRec.manifest.manifest.voice!.audio!.durationS! > 8 && provRec.manifest.manifest.voice!.audio!.durationS! < 9, true);
  assert.deepEqual(provRec.frozenSlot!.id, "slot_sub");
  assert.equal(provRec.frozenSlot!.script, "Slot script v1.", "frozen slot script, not the later edit");
  const slot = getDb().prepare("SELECT video_job_id FROM slots WHERE id = 'slot_sub'").get() as any;
  assert.equal(slot.video_job_id, admitted.id, "the take attached to its slot");
});

test("audio over 15 s on landing blocks the video (never truncated); the unsubmitted reservation is released", async () => {
  ttsGate = new Promise((r) => (releaseTts = r));
  ttsSeconds = 15.5;
  const voice = await svc.submitVoice({ text: "This line runs past the fifteen second reference audio limit.", voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "quality" }, { source: "mcp", lane: "voice" });
  const body = templateRequest({ audioReference: { jobId: voice.id }, duration: "auto", script: "This line runs past the fifteen second reference audio limit." });
  const r = await submitPreset(body, { idempotencyKey: "k-toolong" });
  assert.equal(r.status, 200);
  const { job: admitted } = await r.json();
  const createsBefore = videoCreateCount();
  releaseTts();
  const done = await waitFor(admitted.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "failed");
  assert.match(done.error!, /AUDIO_DURATION_CONFLICT/);
  assert.match(done.error!, /never truncated/);
  assert.equal(done.actualUsd, 0, "not billed");
  assert.equal(videoCreateCount(), createsBefore, "no MiniMax task was created");
  const { getBudgetReservation } = await import("../src/core/provenance.js");
  assert.equal(getBudgetReservation(admitted.id)!.state, "released", "known-unsubmitted video reservation released");
});

test("explicit duration shorter than the landed line blocks; equal ceil(duration - 0.001) passes", async () => {
  ttsGate = new Promise((r) => (releaseTts = r));
  ttsSeconds = 8.67;
  const voice = await svc.submitVoice({ text: "An explicit duration test line.", voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "quality" }, { source: "mcp", lane: "voice" });
  const short = templateRequest({ audioReference: { jobId: voice.id }, duration: 8, script: "An explicit duration test line." });
  const r = await submitPreset(short, { idempotencyKey: "k-short" });
  assert.equal(r.status, 200);
  const { job: shortJob } = await r.json();
  const createsBefore = videoCreateCount();
  releaseTts();
  const failed = await waitFor(shortJob.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /AUDIO_DURATION_CONFLICT/);
  assert.match(failed.error!, /explicit duration 8 s is shorter/);
  assert.equal(failed.actualUsd, 0);
  // The failure is written inside async finalization. Wait for its worker to finish too:
  // observing the interim failed row alone would miss a continuation into paid submission.
  const deadline = Date.now() + 10_000;
  while ((getDb().prepare("SELECT lease_owner FROM jobs WHERE id = ?").get(shortJob.id) as { lease_owner: string | null }).lease_owner) {
    if (Date.now() > deadline) throw new Error("worker did not release the failed job");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(getJob(shortJob.id)!.status, "failed");
  assert.equal(videoCreateCount(), createsBefore, "no paid video create after finalization fails");
  assert.equal(getJobProvenance(shortJob.id), null, "no final manifest is recorded after the conflict");
  const { getBudgetReservation, getProviderTaskCosts } = await import("../src/core/provenance.js");
  assert.equal(getBudgetReservation(shortJob.id)!.state, "released");
  assert.deepEqual(getProviderTaskCosts(shortJob.id), [], "no paid attempt is recorded");

  ttsGate = new Promise((r) => (releaseTts = r));
  const voice2 = await svc.submitVoice({ text: "An explicit duration test line.", voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "quality" }, { source: "mcp", lane: "voice" });
  const exact = templateRequest({ audioReference: { jobId: voice2.id }, duration: 9, script: "An explicit duration test line." });
  const r2 = await submitPreset(exact, { idempotencyKey: "k-exact" });
  assert.equal(r2.status, 200);
  const { job: exactJob } = await r2.json();
  releaseTts();
  const okDone = await waitFor(exactJob.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(okDone.status, "succeeded", okDone.error ?? "");
  assert.equal(videoCreates.at(-1)!.duration, 9);
});

// ---------------------------------------------------------------- shared §3.1 boundary rules (h3plan)

test("voice-matched rounding boundaries: integers, 0.001 s allowance and the 15 s block", async () => {
  const { audioMatchedDuration, audioExceedsReferenceLimit, explicitDurationCoversAudio } = await import("../src/core/h3plan.js");
  assert.equal(audioMatchedDuration(4), 4);
  assert.equal(audioMatchedDuration(3.2), 4, "H3 minimum 4");
  assert.equal(audioMatchedDuration(4.001), 4, "within the rounding allowance");
  assert.equal(audioMatchedDuration(4.002), 5);
  assert.equal(audioMatchedDuration(9), 9, "integer lines stay integers");
  assert.equal(audioMatchedDuration(9.14), 10);
  assert.equal(audioMatchedDuration(14.999), 15);
  assert.equal(audioMatchedDuration(15), 15);
  assert.equal(audioMatchedDuration(15.001), 15, "last value the allowance still covers");
  assert.equal(audioExceedsReferenceLimit(15.001), false);
  assert.equal(audioExceedsReferenceLimit(15.002), true, "past the allowance the video blocks");
  assert.equal(explicitDurationCoversAudio(9, 9.001), true);
  assert.equal(explicitDurationCoversAudio(9, 9.002), false);
  assert.equal(explicitDurationCoversAudio(9, 8.672653), true);
  assert.equal(explicitDurationCoversAudio(8, 8.672653), false);
});

test("raw ref2va rejects a first/last-frame mix; near-15 s audio resolves without clipping", async () => {
  const { planGenerate, PlanError } = await import("../src/core/h3plan.js");
  await assert.rejects(
    planGenerate({ prompt: "Image 1.", mode: "ref2va", referenceImages: [IMAGES[0]], firstFrame: IMAGES[1], audioReference: { path: AUDIO_8_67 }, duration: "auto" } as never),
    (e: Error) => e instanceof PlanError && /can't mix first\/last frames with reference/i.test(e.message),
  );
  const AUDIO_14_9 = path.join(MEDIA, "voice-14_9.mp3");
  ff("-f", "lavfi", "-i", "sine=f=440:d=14.9", "-f", "mp3", AUDIO_14_9);
  const near15 = await planGenerate({ prompt: "Image 1 speaks.", mode: "ref2va", referenceImages: [IMAGES[0]], audioReference: { path: AUDIO_14_9 }, duration: "auto", aspect: "9:16" });
  assert.equal(near15.params.segments[0].durationParam, 15, "ceil(14.9 - 0.001) = 15, still within the limit");
  assert.equal(near15.estimate.totalUsd, +(15 * 0.08).toFixed(4));
  await assert.rejects(
    planGenerate({ prompt: "Image 1 speaks.", mode: "ref2va", referenceImages: [IMAGES[0]], audioReference: { path: AUDIO_14_9 }, duration: 14, aspect: "9:16" } as never),
    (e: Error) => e instanceof PlanError && /would cut the speech/.test(e.message),
  );
  const exact15 = await planGenerate({ prompt: "Image 1 speaks.", mode: "ref2va", referenceImages: [IMAGES[0]], audioReference: { path: AUDIO_14_9 }, duration: 15, aspect: "9:16" });
  assert.equal(exact15.params.segments[0].durationParam, 15, "an explicit 15 s covers a 14.9 s line");
});

// ---------------------------------------------------------------- canonical AUDIO_LINE is shared, not duplicated

test("h3plan and the template compiler share one AUDIO_LINE definition; raw suffix stays single", async () => {
  const { planGenerate } = await import("../src/core/h3plan.js");
  const AUDIO_4 = path.join(MEDIA, "voice-4.mp3");
  ff("-f", "lavfi", "-i", "sine=f=330:d=4", "-f", "mp3", AUDIO_4);
  const planned = await planGenerate({ prompt: "Image 1 speaks.", mode: "ref2va", referenceImages: [IMAGES[0]], audioReference: { path: AUDIO_4 }, duration: "auto" });
  assert.equal(planned.params.finalPrompt, `Image 1 speaks.\n\n${AUDIO_LINE}`, "raw lane appends the canonical line exactly once");
  assert.equal(planned.params.finalPrompt.split(AUDIO_LINE).length - 1, 1);
});
