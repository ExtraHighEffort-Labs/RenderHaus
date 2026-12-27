// I02D follow-up integration tests (higgsfield build spec §§5.1, 9, 10): connection identity
// persisted at admission and enforced before every paid send, including queued text video,
// queued voice, inline-upload fallback, source_task regeneration and 429 retries. Also covers
// legacy jobs without identity, explicit new operations after a key change, idempotent replay,
// and partial recast preserving already-accepted segments. All provider traffic is mocked in
// an isolated H3_STUDIO_DATA_DIR; no live key, account, network or spend.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-conn-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const PHOTO = path.join(MEDIA, "cast.png");
const CLIP = path.join(MEDIA, "clip.mp4");
const H3_OUT = path.join(MEDIA, "h3_out.mp4");
const MP3 = (secs = 4) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=f=220:d=${secs}`, "-f", "mp3", "-"]);

before(() => {
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);
  // Three shots 8+6+6 = 20 s -> recast chunks [0,14] and [14,20].
  ff(
    "-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=8",
    "-f", "lavfi", "-i", "color=c=green:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "sine=f=330:d=20",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP,
  );
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=16", "-f", "lavfi", "-i", "sine=f=440:d=16", "-frames:v", "362", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

const KEY_MM_A = "mm-test-account-a-0123456789";
const KEY_MM_B = "mm-test-account-b-0123456789";
const KEY_EL_A = "el-test-account-a-0123456789";
const KEY_EL_B = "el-test-account-b-0123456789";

// ---------------------------------------------------------------- provider mock

type Deferred = { promise: Promise<void>; resolve: () => void };
function defer(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

let createAttempts = 0;
let regenAttempts = 0;
let ttsAttempts = 0;
let uploadAttempts = 0;
let uploadEntered = defer();
let uploadGate: Deferred | null = null;
let onFirstCreate: (() => Promise<void>) | null = null;
let return429Once = false;
let on429: (() => Promise<void>) | null = null;
let taskSeq = 0;
const createAuth: (string | null)[] = [];
const regenAuth: (string | null)[] = [];
const ttsAuth: (string | null)[] = [];
const uploadAuth: (string | null)[] = [];
const tasks = new Map<string, { polls: number; body: any; kind: "gen" | "regen" }>();
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  const u = new URL(url);
  const headers = new Headers(init.headers);
  const json = (o: unknown, status = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...extra } });
  if (u.host === "api.minimax.io") {
    if (u.pathname === "/v1/files/upload" && method === "POST") {
      uploadAttempts++;
      const form = init.body as FormData;
      uploadAuth.push(headers.get("authorization"));
      const fileId = String(430000000000000000n + BigInt(uploadAttempts));
      uploadEntered.resolve();
      if (uploadGate) await uploadGate.promise;
      return new Response(
        `{"file":{"file_id":${fileId},"bytes":1,"created_at":1,"filename":"x","purpose":"${String(form.get("purpose"))}"},"base_resp":{"status_code":0,"status_msg":"success"}}`,
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      createAttempts++;
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      createAuth.push(headers.get("authorization"));
      if (return429Once) {
        return429Once = false;
        const hook = on429;
        on429 = null;
        if (hook) await hook();
        return json({ type: "error", error: { type: "rate_limit_error", message: "rate limited", http_code: "429" } }, 429);
      }
      const hook = onFirstCreate;
      onFirstCreate = null;
      if (hook) await hook();
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "gen" });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration" && method === "POST") {
      regenAttempts++;
      regenAuth.push(headers.get("authorization"));
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body: typeof init.body === "string" ? JSON.parse(init.body) : null, kind: "regen" });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 5;
      const usage =
        t.kind === "gen"
          ? { total_seconds: dur, input_seconds: t.body.content.some((c: any) => c.role === "reference_video") ? dur : 0, output_seconds: dur, input_image_count: t.body.content.filter((c: any) => c.type === "image_url").length }
          : { total_tokens: 1000, completion_tokens: 1000, prompt_tokens: 0 };
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage } });
    }
    throw new Error(`unmocked minimax request: ${method} ${url}`);
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  if (u.host === "api.elevenlabs.io") {
    if (u.pathname === "/v1/models") {
      return json([
        { model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 },
      ]);
    }
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "voice_test", name: "Test Voice", category: "premade", labels: {} }], has_more: false });
    if (u.pathname.startsWith("/v1/text-to-speech/") && method === "POST") {
      ttsAttempts++;
      ttsAuth.push(headers.get("xi-api-key"));
      return new Response(MP3(), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": `req_${ttsAttempts}`, "character-cost": "5" } });
    }
    if (u.pathname === "/v1/history") {
      return json({ history: [{ history_item_id: `hist_${ttsAttempts}`, request_id: `req_${ttsAttempts}`, date_unix: 1, character_count_change_from: 1000, character_count_change_to: 1005 }] });
    }
    throw new Error(`unmocked elevenlabs request: ${method} ${url}`);
  }
  throw new Error(`unmocked host: ${method} ${url}`);
}) as typeof fetch;

const core = async () => ({
  secrets: await import("../src/core/secrets.js"),
  settings: await import("../src/core/settings.js"),
  jobs: await import("../src/core/jobs.js"),
  svc: await import("../src/core/services.js"),
  spend: await import("../src/core/spend.js"),
  prov: await import("../src/core/provenance.js"),
  db: await import("../src/core/db.js"),
  h3run: await import("../src/core/h3run.js"),
  voice: await import("../src/core/voice.js"),
  minimax: await import("../src/core/providers/minimax.js"),
  connection: await import("../src/core/provider-connection.js"),
  app: (await import("../src/server/app.js")).app,
});

const H = { "x-h3-studio": "1", host: "127.0.0.1:4320", "content-type": "application/json" };
async function setKeyViaRoute(provider: "minimax" | "elevenlabs", key: string): Promise<void> {
  const { app } = await core();
  const res = await app.fetch(
    new Request(`http://127.0.0.1:4320/api/settings/keys/${provider}`, { method: "PUT", headers: H, body: JSON.stringify({ key }) }),
  );
  assert.equal(res.status, 200, `${provider} key save via Settings succeeded`);
}

const ctx = { extend: () => {} };

before(async () => {
  const { settings } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 50, elevenlabsChars: 100_000 } });
});

beforeEach(async () => {
  const { db, jobs, secrets } = await core();
  // Deterministic starting key for every test; the route-based tests replace it explicitly.
  secrets.setKey("minimax", KEY_MM_A);
  secrets.setKey("elevenlabs", KEY_EL_A);
  db.getDb().prepare("DELETE FROM provider_files").run();
  // Park any queued leftovers from earlier tests so a stray kick cannot dispatch them.
  const queued = db.getDb().prepare("SELECT id FROM jobs WHERE status IN ('queued','waiting')").all() as { id: string }[];
  for (const j of queued) jobs.patchJob(j.id, { nextRunAt: Date.now() + 3_600_000 });
  createAttempts = 0;
  regenAttempts = 0;
  ttsAttempts = 0;
  uploadAttempts = 0;
  uploadAuth.length = 0;
  createAuth.length = 0;
  regenAuth.length = 0;
  ttsAuth.length = 0;
  tasks.clear();
  uploadGate = null;
  uploadEntered = defer();
  onFirstCreate = null;
  return429Once = false;
  on429 = null;
});

after(() => {
  globalThis.fetch = realFetch;
});

function authIs(actual: string | null, key: string): boolean {
  return actual === `Bearer ${key}`;
}

// ---------------------------------------------------------------- admission identity + queued guards

test("queued text video: key replaced before dispatch blocks the paid create with a known zero", async () => {
  const { svc, secrets, jobs, prov, h3run } = await core();
  const genA = secrets.currentConnectionGeneration("minimax")!;
  const job = await svc.submitGenerate(
    { prompt: "Queued text take.", mode: "t2va", aspect: "16:9", duration: 4 },
    { source: "dashboard" },
    { idempotencyKey: "text-queued-1" },
  );
  jobs.patchJob(job.id, { nextRunAt: Date.now() + 3_600_000 }); // deterministic: parked before the kick
  assert.equal((job.params as any).providerConnectionGeneration, genA, "admission persisted the non-secret generation");

  await setKeyViaRoute("minimax", KEY_MM_B);
  await h3run.advanceH3(jobs.getJob(job.id)!, ctx);

  const done = jobs.getJob(job.id)!;
  assert.equal(createAttempts, 0, "no paid create reached the provider");
  assert.equal(done.status, "failed");
  assert.equal(done.actualUsd, 0);
  assert.match(done.error ?? "", /connection changed/i);
  const attempt = prov.getProviderTaskCosts(job.id)[0];
  assert.equal(attempt.state, "rejected");
  assert.equal(attempt.evidence, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.ok(prov.getSubmissionOperation("text-queued-1")!.releasedAt, "the never-sent operation is released");
  const { db } = await core();
  const row = db.getDb().prepare("SELECT amount_usd FROM ledger WHERE job_id = ?").get(job.id) as { amount_usd: number };
  assert.equal(row.amount_usd, 0);
  assert.equal(String(done.error).includes(KEY_MM_A), false);
  assert.equal(String(done.error).includes(KEY_MM_B), false);
});

test("queued voice: key replaced before dispatch blocks the paid TTS send and releases the character reservation", async () => {
  const { svc, secrets, jobs, prov, voice, db } = await core();
  const genA = secrets.currentConnectionGeneration("elevenlabs")!;
  const job = await svc.submitVoice(
    { text: "Hello from a queued voice job.", voiceId: "voice_test", modelTier: "fast" },
    { source: "dashboard" },
    { idempotencyKey: "voice-queued-1" },
  );
  jobs.patchJob(job.id, { nextRunAt: Date.now() + 3_600_000 });
  assert.equal((job.params as any).providerConnectionGeneration, genA);

  await setKeyViaRoute("elevenlabs", KEY_EL_B);
  await voice.advanceVoice(jobs.getJob(job.id)!);

  const done = jobs.getJob(job.id)!;
  assert.equal(ttsAttempts, 0, "no paid TTS request reached the provider");
  assert.equal(done.status, "failed");
  assert.equal(done.actualUsd, 0);
  assert.match(done.error ?? "", /connection changed/i);
  const attempt = prov.getProviderTaskCosts(job.id)[0];
  assert.equal(attempt.state, "rejected");
  assert.equal(attempt.evidence, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  const row = db.getDb().prepare("SELECT amount_usd FROM ledger WHERE job_id = ?").get(job.id) as { amount_usd: number };
  assert.equal(row.amount_usd, 0);
});

test("voice worker losing its lease cannot settle an in-flight response or overwrite accepted state", async () => {
  const { svc, jobs, prov, voice, db } = await core();
  for (const [id, failOnGuard, expectedAttempt] of [
    ["voice-fence-response", 2, "submitting"],
    ["voice-fence-history", 4, "accepted"],
  ] as const) {
    const job = await svc.submitVoice(
      { text: "A voice request held while its worker loses ownership.", voiceId: "voice_test", modelTier: "fast" },
      { source: "dashboard" },
      { idempotencyKey: id },
    );
    jobs.patchJob(job.id, { nextRunAt: Date.now() + 3_600_000 });
    const lost = new Error("lease lost");
    let guards = 0;
    await assert.rejects(voice.advanceVoice(jobs.getJob(job.id)!, {
      extend: () => { if (++guards >= failOnGuard) throw lost; },
    }), (e) => e === lost);

    assert.equal(jobs.getJob(job.id)!.status, "submitting", "stale worker does not fail or complete the job");
    assert.equal(prov.getProviderTaskCosts(job.id)[0].state, expectedAttempt);
    assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
    assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM ledger WHERE job_id = ?").get(job.id)!.n, 0);
  }
  assert.equal(ttsAttempts, 2, "one paid request for each job, with no retries");
});

test("mediaUrl refuses a connection change before inline fallback: no data-URI create on the new account", async () => {
  const { svc, secrets, jobs, prov, h3run } = await core();
  uploadGate = defer();
  const job = await svc.submitGenerate(
    { prompt: "Reference take with a small image.", mode: "ref2va", referenceImages: [PHOTO], duration: 4 },
    { source: "dashboard" },
    { idempotencyKey: "inline-1" },
  );
  jobs.patchJob(job.id, { nextRunAt: Date.now() + 3_600_000 });
  const generation = (job.params as any).providerConnectionGeneration;
  assert.equal(generation, secrets.currentConnectionGeneration("minimax"));

  const pending = h3run.advanceH3(jobs.getJob(job.id)!, ctx);
  await uploadEntered.promise; // the upload is in flight under account A
  const uploadAuthBefore = uploadAuth[0];
  assert.equal(authIs(uploadAuthBefore, KEY_MM_A), true);

  await setKeyViaRoute("minimax", KEY_MM_B);
  uploadGate.resolve();
  await pending;

  const done = jobs.getJob(job.id)!;
  assert.equal(uploadAttempts, 1);
  assert.equal(createAttempts, 0, "the refused preparation never became an inline-URI paid create");
  assert.equal(done.status, "failed");
  assert.equal(done.actualUsd, 0);
  assert.match(done.error ?? "", /connection changed/i);
  assert.equal(prov.getProviderTaskCosts(job.id)[0].evidence, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
});

test("source_task regeneration attempt is blocked before the provider when the key changed", async () => {
  const { svc, secrets, jobs, h3run, prov } = await core();
  // A completed 768P parent with a raw segment output and task id.
  const parent = jobs.createJob({
    provider: "minimax",
    kind: "h3_generate",
    lane: "generate",
    label: "parent",
    params: {
      mode: "t2va", prompt: "parent", finalPrompt: "parent", resolution: "768P", duration: 4, ratio: "16:9",
      referenceImages: [], referenceVideos: [], audioReference: null, soundtrack: "h3", warnings: [],
      segments: [{ index: 0, start: 0, end: 4, durationParam: 4, trimTo: null, status: "succeeded", taskId: "parent_task_1", output: H3_OUT }],
    },
    estimate: { provider: "minimax", totalUsd: 0.32, lines: [], units: { kind: "seconds", value: 4 }, notes: [] },
    source: "dashboard",
  });
  jobs.patchJob(parent.id, { status: "succeeded" });

  const child = await svc.submitUpscale(parent.id, { source: "dashboard" }, { idempotencyKey: "up-queued-1" });
  jobs.patchJob(child.id, { nextRunAt: Date.now() + 3_600_000 });
  const generation = (child.params as any).providerConnectionGeneration;
  assert.equal(generation, secrets.currentConnectionGeneration("minimax"));

  await setKeyViaRoute("minimax", KEY_MM_B);
  await h3run.advanceH3(jobs.getJob(child.id)!, ctx);

  const done = jobs.getJob(child.id)!;
  assert.equal(regenAttempts, 0, "no regeneration request was sent");
  assert.equal(done.status, "failed");
  assert.equal(done.actualUsd, 0);
  assert.match(done.error ?? "", /connection changed/i);
  assert.equal(prov.getProviderTaskCosts(child.id)[0].evidence, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(child.id)!.state, "released");
  assert.equal(jobs.getJob(parent.id)!.status, "succeeded", "the parent take is untouched");
});

// ---------------------------------------------------------------- explicit new operation vs replay

test("a new operation after a key change captures the current generation; same-key replay keeps the original", async () => {
  const { svc, secrets, jobs } = await core();
  const genA = secrets.currentConnectionGeneration("minimax");
  const input = { prompt: "Replay and reroll.", mode: "t2va" as const, aspect: "16:9", duration: 4 };
  const original = await svc.submitGenerate(input, { source: "dashboard" }, { idempotencyKey: "new-op-original" });
  jobs.patchJob(original.id, { nextRunAt: Date.now() + 3_600_000 });
  assert.equal((original.params as any).providerConnectionGeneration, genA);

  await setKeyViaRoute("minimax", KEY_MM_B);
  const genB = secrets.currentConnectionGeneration("minimax")!;
  assert.notEqual(genB, genA);

  const replay = await svc.submitGenerate(input, { source: "mcp" }, { idempotencyKey: "new-op-original" });
  assert.equal(replay.id, original.id, "same idempotency key returns the original job");
  assert.equal((replay.params as any).providerConnectionGeneration, genA, "replay does not recapture the generation");

  const rerolled = await svc.reroll(original.id, { source: "dashboard" }, { idempotencyKey: "new-op-reroll" });
  jobs.patchJob(rerolled.id, { nextRunAt: Date.now() + 3_600_000 });
  assert.notEqual(rerolled.id, original.id);
  assert.equal((rerolled.params as any).providerConnectionGeneration, genB, "a deliberate new operation captures the current generation");
  assert.equal((jobs.getJob(original.id)!.params as any).providerConnectionGeneration, genA, "the parent keeps its own identity");
});

// ---------------------------------------------------------------- partial recast

test("a later blocked recast segment never frees or zeroes an already-accepted segment", async () => {
  const { svc, secrets, jobs, h3run, prov, db } = await core();
  const job = await svc.submitRecast(
    { sourceVideo: CLIP, cast: [{ path: PHOTO }], mappingPrompt: "The presenter becomes Image 1." },
    { source: "dashboard" },
    { idempotencyKey: "recast-partial-1" },
  );
  jobs.patchJob(job.id, { nextRunAt: Date.now() + 3_600_000 });
  assert.equal((job.params as any).segments.length, 2, "fixture splits into two recast segments");
  const generation = (job.params as any).providerConnectionGeneration;
  assert.equal(generation, secrets.currentConnectionGeneration("minimax"));

  // The first paid create is accepted; the key is replaced before segment 2 is attempted.
  onFirstCreate = async () => {
    await setKeyViaRoute("minimax", KEY_MM_B);
  };
  await h3run.advanceH3(jobs.getJob(job.id)!, ctx);

  let mid = jobs.getJob(job.id)!;
  const mp = mid.params as any;
  assert.equal(createAttempts, 1, "only the first segment was sent");
  assert.ok(mp.segments[0].taskId, "the accepted first segment keeps its provider task id");
  assert.equal(mp.segments[1].status, "submit_failed");
  assert.match(mp.segments[1].error ?? "", /connection changed/i);
  assert.equal(mid.status, "submitted", "the job continues polling the accepted segment");

  // Poll the accepted segment to completion; it must stay billed while the blocked one is zero.
  await h3run.advanceH3(jobs.getJob(job.id)!, ctx);
  await h3run.advanceH3(jobs.getJob(job.id)!, ctx);
  const done = jobs.getJob(job.id)!;
  assert.equal(done.status, "failed");
  assert.equal(createAttempts, 1, "the blocked segment was never retried");
  const dp = done.params as any;
  assert.ok(dp.segments[0].taskId, "accepted task evidence is preserved");
  const attempts = prov.getProviderTaskCosts(job.id);
  const seg1 = attempts.find((a: any) => a.segmentIndex === 1)!;
  const seg2 = attempts.find((a: any) => a.segmentIndex === 2)!;
  assert.equal(seg1.state, "terminal");
  assert.equal(seg1.evidence, "usage");
  assert.equal(seg2.state, "rejected");
  assert.equal(seg2.evidence, "confirmed_zero");
  const ledger = db.getDb().prepare("SELECT amount_usd FROM ledger WHERE job_id = ?").get(job.id) as { amount_usd: number };
  assert.ok(ledger.amount_usd > 0, "the accepted portion remains charged, not freed");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
});

// ---------------------------------------------------------------- legacy jobs

test("a legacy queued job without generation identity is blocked readably and never stamped", async () => {
  const { svc, secrets, jobs, prov, h3run, db } = await core();
  assert.ok(secrets.currentConnectionGeneration("minimax"));
  const job = await svc.submitGenerate(
    { prompt: "Legacy-shaped queued take.", mode: "t2va", aspect: "16:9", duration: 4 },
    { source: "dashboard" },
    { idempotencyKey: "legacy-queued-1" },
  );
  jobs.patchJob(job.id, { nextRunAt: Date.now() + 3_600_000 });
  const params = structuredClone(job.params) as any;
  delete params.providerConnectionGeneration;
  db.getDb().prepare("UPDATE jobs SET params = ? WHERE id = ?").run(JSON.stringify(params), job.id);

  await h3run.advanceH3(jobs.getJob(job.id)!, ctx);
  const done = jobs.getJob(job.id)!;
  assert.equal(createAttempts, 0, "legacy identity fails closed before any paid send");
  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /no saved provider-connection identity|can't be submitted safely/i);
  assert.equal((done.params as any).providerConnectionGeneration, undefined, "no assumed generation is stamped");
  assert.equal(prov.getProviderTaskCosts(job.id)[0].evidence, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.ok(jobs.getJob(job.id), "the legacy job row remains readable");
});

// ---------------------------------------------------------------- 429 retry

test("a 429 response is not resent after a key change", async () => {
  const { minimax, secrets, connection } = await core();
  const generation = secrets.currentConnectionGeneration("minimax")!;
  return429Once = true;
  on429 = async () => {
    await setKeyViaRoute("minimax", KEY_MM_B);
  };
  const err = await minimax
    .createVideoTask({ model: "MiniMax-H3", content: [{ type: "text", text: "retry guard" }], resolution: "768P", duration: 4 }, { expectedGeneration: generation })
    .then(() => null, (e) => e);
  assert.equal(err.httpStatus, 429, "the ambiguous response is retained for reconciliation");
  assert.equal(createAttempts, 1, "the first request happened; no retry was sent");
  assert.equal(String(err.message).includes(KEY_MM_A), false);
  assert.equal(String(err.message).includes(KEY_MM_B), false);
});
