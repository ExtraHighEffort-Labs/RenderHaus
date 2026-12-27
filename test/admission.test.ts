// I02 admission tests (higgsfield build spec §§5.1, 6, 9): the single shared transaction both
// doors use. Tight-cap concurrency admits only affordable work; a same-key retry replays its
// job before any revalidation; conflicting bodies conflict; quotes bind by request identity
// and expire into a fresh estimate; duplicate upgrades are impossible; rerolls reuse frozen
// bytes or fail closed. Fully mocked providers — no network, no spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-adm-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);

const PHOTO = path.join(MEDIA, "photo.png");
const H3_OUT = path.join(MEDIA, "h3_out.mp4");
before(() => {
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=16", "-f", "lavfi", "-i", "sine=f=440:d=16", "-frames:v", "362", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

// ---------------------------------------------------------------- provider mocks

type Call = { method: string; url: string; body?: any };
const calls: Call[] = [];
const uploads: { name: string; sha256: string }[] = [];
const tasks = new Map<string, { polls: number; body: any; kind: "gen" | "regen" }>();
let taskSeq = 0;
let ttsSeq = 0;
let lastTts: { requestId: string; credits: number } | null = null;
let ttsGate: Promise<void> | null = null;
let releaseTts = () => {};
const realFetch = globalThis.fetch;
const MP3 = (secs = 4) => {
  // Render to a temp file (not stdout): a seekable output keeps the exact-duration tag, so
  // the §3.1 0.001 s rounding rule sees the true line length instead of piped-MP3 drift.
  const f = path.join(MEDIA, `mp3-${secs}-${Math.random().toString(36).slice(2, 8)}.mp3`);
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=f=220:d=${secs}`, "-f", "mp3", f]);
  return fs.readFileSync(f);
};
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  calls.push({ method, url, body: body instanceof FormData ? "<form>" : body });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    if (new Headers(init.headers).get("authorization") !== "Bearer mm-test-key-0123456789abcd") return json({ type: "error", error: { type: "authorized_error", message: "invalid api key (1004)" } }, 401);
    if (u.pathname === "/v1/files/upload") {
      const file = body.get("file") as File;
      const buf = Buffer.from(await file.arrayBuffer());
      uploads.push({ name: file.name, sha256: sha256(buf) });
      return new Response(`{"file":{"file_id":424010985738629123,"bytes":1,"created_at":1,"filename":"x","purpose":"video_generation_input"},"base_resp":{"status_code":0,"status_msg":"success"}}`, { status: 200 });
    }
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "gen" });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration") {
      if (body.source_task_id) return json({ type: "error", error: { type: "bad_request_error", message: "source_task_id requires whitelist (2013)", http_code: "400" } }, 400);
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "regen" });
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
          ? { total_seconds: dur * 2, input_seconds: t.body.content.some((c: any) => c.role === "reference_video") ? dur : 0, output_seconds: dur, input_image_count: t.body.content.filter((c: any) => c.type === "image_url").length }
          : { total_tokens: 97645, completion_tokens: 97645, prompt_tokens: 0 };
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage, task_type: t.kind === "gen" ? "generation" : "regeneration" } });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  if (u.host === "api.elevenlabs.io") {
    if (new Headers(init.headers).get("xi-api-key") !== "el-test-key-0123456789abcd") return json({ detail: { type: "authentication_error", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "0SpgpJ4D3MpHCiWdyTg3", name: "Matthew Schmitz", category: "professional", labels: {} }], has_more: false, next_page_token: null });
    if (u.pathname === "/v1/models")
      return json([
        { model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_v4_turbo", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 },
        { model_id: "eleven_flash_v2", can_do_text_to_speech: true, maximum_text_length_per_request: 30000 },
      ]);
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      if (ttsGate) await ttsGate;
      lastTts = { requestId: `req_${++ttsSeq}`, credits: Math.ceil([...body.text].length / 2) };
      return new Response(MP3(), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": lastTts.requestId } });
    }
    if (u.pathname === "/v1/history") return json({ history: lastTts ? [{ history_item_id: `hist_${ttsSeq}`, request_id: lastTts.requestId, date_unix: 1, character_count_change_from: 1000, character_count_change_to: 1000 + lastTts.credits }] : [], has_more: false });
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------- modules + helpers

const core = async () => ({
  secrets: await import("../src/core/secrets.js"),
  settings: await import("../src/core/settings.js"),
  jobs: await import("../src/core/jobs.js"),
  svc: await import("../src/core/services.js"),
  spend: await import("../src/core/spend.js"),
  runner: await import("../src/core/runner.js"),
  prov: await import("../src/core/provenance.js"),
  db: await import("../src/core/db.js"),
  admission: await import("../src/core/admission.js"),
  app: (await import("../src/server/app.js")).app,
});

const req = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const { app } = await core();
  return app.fetch(new Request(`http://127.0.0.1:4311${p}`, { method, headers: { host: "127.0.0.1:4311", ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
};
const H = { "x-h3-studio": "1" };

async function waitFor(jobId: string, until: (s: string) => boolean, ms = 60_000) {
  const { jobs } = await core();
  const t0 = Date.now();
  for (;;) {
    const j = jobs.getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

before(async () => {
  const { secrets } = await core();
  secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
});

after(async () => {
  (await core()).runner.stopRunner();
  globalThis.fetch = realFetch;

  // keep the tmp dir for inspection on failure; the runner's last timers are unref'd/cleared
});

// ---------------------------------------------------------------- tests

test("tight cap: concurrent HTTP and MCP-style submits admit only affordable work", async () => {
  const { svc, settings, db, prov } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 2.0, elevenlabsChars: 10000 } });
  const before = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;

  const http = req("POST", "/api/jobs/generate", { prompt: "Concurrent take A.", mode: "t2va", aspect: "16:9", duration: 15, resolution: "2K" }, H);
  const mcpStyle = svc.submitGenerate({ prompt: "Concurrent take B.", mode: "t2va", aspect: "16:9", duration: 15, resolution: "2K" }, { source: "mcp" });
  const [httpRes, mcpRes] = await Promise.allSettled([http, mcpStyle]);

  const httpOk = httpRes.status === "fulfilled" && httpRes.value.status === 200;
  const httpRejected = httpRes.status === "fulfilled" && httpRes.value.status === 409;
  const mcpOk = mcpRes.status === "fulfilled";
  assert.ok(httpOk !== mcpOk, "exactly one of the two racing submits is admitted");
  assert.ok(httpRejected || mcpRes.status === "rejected", "the other is refused at the cap");
  if (mcpRes.status === "rejected") {
    const err = mcpRes.reason;
    assert.ok(err instanceof (await core()).admission.AdmissionError);
    assert.equal(err.code, "BUDGET_EXCEEDED");
    assert.match(err.message, /Budget guard/);
    assert.equal((err.details as any).capUsd, 2.0);
  }
  const after = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  assert.equal(after - before, 1, "only one job row was created");
  assert.equal(prov.openReservationTotals().minimaxMicroUsd, 1_950_000, "the admitted job reserved its full estimate (15 s × $0.13)");
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 10000 } });
});

test("idempotency: same key + same request replays the job before any revalidation; a different body conflicts", async () => {
  const { svc, db, prov, admission } = await core();
  const input = { prompt: "Replayable take.", mode: "t2va", aspect: "16:9", duration: 5 } as const;
  const j1 = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: "client-key-A" });
  const op = prov.getSubmissionOperation("client-key-A")!;
  assert.equal(op.jobId, j1.id);

  // Same key + same body: the existing job comes back without a second job or operation.
  const j2 = await svc.submitGenerate(input as any, { source: "mcp" }, { idempotencyKey: "client-key-A" });
  assert.equal(j2.id, j1.id);
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE label = ? OR id = ?").get("Replayable take.".slice(0, 80), j1.id) as any).n, 1);
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM submission_operations WHERE id = ?").get("client-key-A") as any).n, 1);

  // Different body under the same key is a 409 conflict, and nothing new is created.
  const jobsBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  await assert.rejects(
    svc.submitGenerate({ prompt: "CHANGED body.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" }, { idempotencyKey: "client-key-A" }),
    (e: any) => e instanceof admission.AdmissionError && e.code === "IDEMPOTENCY_CONFLICT",
  );
  const httpConflict = await req("POST", "/api/jobs/generate", { prompt: "CHANGED body.", mode: "t2va", aspect: "16:9", duration: 5, idempotencyKey: "client-key-A" }, H);
  assert.equal(httpConflict.status, 409);
  assert.equal((await httpConflict.json()).code, "IDEMPOTENCY_CONFLICT");
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, jobsBefore, "no job created by the conflicting attempt");

  // Replay wins even with an expired quote attached to the same key/body.
  const est = await svc.estimateGenerate(input as any);
  db.getDb().prepare("UPDATE job_quotes SET expires_at = 1 WHERE id = ?").run(est.quote.quoteId);
  const j3 = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: "client-key-A", quoteId: est.quote.quoteId });
  assert.equal(j3.id, j1.id, "bound same-key retry returns its job even after quote expiry");
});

test("quotes bind by request identity; stale quotes are 409 with the current estimate and no spend", async () => {
  const { svc, db, admission } = await core();
  const input = { prompt: "Quoted take.", mode: "t2va", aspect: "16:9", duration: 5 };

  const est = await svc.estimateGenerate(input as any);
  assert.ok(est.quote.quoteId.startsWith("quote_"));
  assert.ok(est.quote.expiresAt > Date.now(), "fresh quote returned by the estimate");
  const job = await svc.submitGenerate(input as any, { source: "dashboard" }, { quoteId: est.quote.quoteId });
  assert.ok(job.id);

  // Expired quote → structured 409 with the current estimate, and no paid call or job.
  const est2 = await svc.estimateGenerate({ prompt: "Quoted take 2.", mode: "t2va", aspect: "16:9", duration: 5 } as any);
  db.getDb().prepare("UPDATE job_quotes SET expires_at = 1 WHERE id = ?").run(est2.quote.quoteId);
  const jobsBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  const createsBefore = calls.filter((c) => c.url.endsWith("/v2/video_generation")).length;
  await assert.rejects(
    svc.submitGenerate({ prompt: "Quoted take 2.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" }, { quoteId: est2.quote.quoteId }),
    (e: any) => {
      assert.equal(e instanceof admission.AdmissionError, true);
      assert.equal(e.code, "QUOTE_STALE");
      assert.equal((e.details as any).currentEstimate.totalUsd, 0.4, "fresh estimate attached without secrets");
      return true;
    },
  );
  const httpStale = await req("POST", "/api/jobs/generate", { prompt: "Quoted take 2.", mode: "t2va", aspect: "16:9", duration: 5, quoteId: est2.quote.quoteId }, H);
  assert.equal(httpStale.status, 409);
  const staleBody = await httpStale.json();
  assert.equal(staleBody.code, "QUOTE_STALE");
  assert.ok(staleBody.currentEstimate, "fresh estimate attached to the stale-quote error");
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, jobsBefore, "stale quote created no job");
  assert.equal(calls.filter((c) => c.url.endsWith("/v2/video_generation")).length, createsBefore, "no provider create call for a stale quote");

  // A quote issued for a different request does not authorize this body.
  const est3 = await svc.estimateGenerate({ prompt: "Quoted take 3.", mode: "t2va", aspect: "16:9", duration: 5 } as any);
  await assert.rejects(
    svc.submitGenerate({ prompt: "A DIFFERENT request.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" }, { quoteId: est3.quote.quoteId }),
    (e: any) => e.code === "QUOTE_STALE",
  );
});

test("duplicate upgrade guard: two clients produce one child; killed/non-H3/already-2K parents are rejected server-side", async () => {
  const { svc, runner, db, prov, jobs } = await core();
  (await core()).settings.updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 10000 } });
  runner.startRunner(100);
  const gen = await svc.submitGenerate({ prompt: "Upgrade me.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" });
  const done = await waitFor(gen.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");

  // Two concurrent upgrade clients: exactly one child job and one regeneration operation.
  const [a, b] = await Promise.all([svc.submitUpscale(gen.id, { source: "dashboard" }), svc.submitUpscale(gen.id, { source: "mcp" })]);
  assert.equal(a.id, b.id, "both clients get the same upgrade job");
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE kind = 'h3_upscale' AND parent_id = ?").get(gen.id) as any).n, 1);
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM submission_operations WHERE kind = 'regenerate' AND parent_job_id = ?").get(gen.id) as any).n, 1);
  const up = await waitFor(a.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(up.status, "succeeded", up.error ?? "");
  // The upgrade manifest froze the parent's inputs plus its raw 768P output as base_video.
  const upProv = prov.getJobProvenance(a.id)!;
  assert.ok(upProv.manifest.manifest.media.some((m) => m.role === "base_video"), "base_video recorded from the parent's raw output");
  assert.equal(upProv.manifest.manifest.request.resolution, "2K");

  // A second upgrade after success returns the existing child, never a new provider call.
  const regenCallsBefore = calls.filter((c) => c.url.endsWith("/v2/video_regeneration")).length;
  const again = await svc.submitUpscale(gen.id, { source: "dashboard" });
  assert.equal(again.id, a.id);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(calls.filter((c) => c.url.endsWith("/v2/video_regeneration")).length, regenCallsBefore, "no second regeneration call");

  // Killed parent: rejected before any admission work.
  const gen2 = await svc.submitGenerate({ prompt: "Then killed.", mode: "t2va", aspect: "16:9", duration: 4 }, { source: "dashboard" });
  await waitFor(gen2.id, (s) => s === "succeeded" || s === "failed");
  jobs.setVerdict(gen2.id, "killed");
  await assert.rejects(svc.submitUpscale(gen2.id, { source: "dashboard" }), /killed take can't be regenerated/);

  // Non-H3 parent and already-2K parent are rejected too.
  const voice = await svc.submitVoice({ text: "Not a video.", voiceId: "0SpgpJ4D3MpHCiWdyTg3" }, { source: "dashboard" });
  await waitFor(voice.id, (s) => s === "succeeded" || s === "failed");
  await assert.rejects(svc.submitUpscale(voice.id, { source: "dashboard" }), /Only H3 video takes/);
  await assert.rejects(svc.submitUpscale(a.id, { source: "dashboard" }), /Only H3 video takes/);
});

test("reroll reuses frozen bytes; removed frozen assets and legacy jobs fail closed", async () => {
  const { svc, runner, prov, jobs, settings } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 10000 } });
  runner.startRunner(100);
  const gen = await svc.submitGenerate({ prompt: "Image 1 at the desk.", mode: "ref2va", referenceImages: [PHOTO], duration: 5 }, { source: "dashboard" });
  await waitFor(gen.id, (s) => s === "succeeded" || s === "failed");
  const originalSha = prov.getJobProvenance(gen.id)!.manifest.manifest.media[0].sha256;
  assert.match(originalSha, /^[0-9a-f]{64}$/);

  // Mutate the original file: the reroll must still send the exact frozen bytes.
  ff("-f", "lavfi", "-i", "testsrc=s=640x480:d=1", "-frames:v", "1", PHOTO);
  const rerolled = await svc.reroll(gen.id, { source: "dashboard" });
  assert.equal(rerolled.parentId, gen.id);
  const rerollDone = await waitFor(rerolled.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(rerollDone.status, "succeeded", jobs.getJob(rerolled.id)!.error ?? "");
  const uploadedShas = uploads.map((u) => u.sha256);
  assert.ok(uploadedShas.includes(originalSha), "the managed original bytes were uploaded, not the mutated file");
  assert.ok(!uploadedShas.includes(sha256(fs.readFileSync(PHOTO))), "the mutated current file was never sent");

  // Corrupt/removed frozen bytes: reroll fails closed with an actionable message.
  fs.rmSync(path.join(process.env.H3_STUDIO_DATA_DIR!, "assets", originalSha), { recursive: true, force: true });
  await assert.rejects(svc.reroll(gen.id, { source: "dashboard" }), /Frozen reference_image 1 .*never substituted|failed verification/);

  // Legacy job without a frozen record: explicitly not replayable, with guidance.
  const legacy = jobs.createJob({
    provider: "minimax", kind: "h3_generate", lane: "generate", label: "legacy",
    params: { mode: "ref2va", prompt: "old take", finalPrompt: "old take", resolution: "768P", duration: 5, ratio: "9:16", referenceImages: [PHOTO], referenceVideos: [], segments: [{ index: 0, start: 0, end: 5, durationParam: 5, trimTo: null, status: "pending" }], soundtrack: "h3", warnings: [] },
    estimate: { provider: "minimax", totalUsd: 0.4, lines: [], units: { kind: "seconds", value: 5 }, notes: [] },
    source: "dashboard",
  });
  await assert.rejects(svc.reroll(legacy.id, { source: "dashboard" }), /predates frozen input records/);
});

test("reroll replay answers by idempotency key before any frozen-asset or key work", async () => {
  const { svc, runner, prov, jobs, settings, secrets, db } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 10000 } });
  runner.startRunner(100);
  const gen = await svc.submitGenerate({ prompt: "Replay my reroll.", mode: "ref2va", referenceImages: [PHOTO], duration: 5 }, { source: "dashboard" });
  await waitFor(gen.id, (s) => s === "succeeded" || s === "failed");
  const originalSha = prov.getJobProvenance(gen.id)!.manifest.manifest.media[0].sha256;

  const key = "reroll-replay-key";
  const rerolled = await svc.reroll(gen.id, { source: "dashboard" }, { idempotencyKey: key });
  const done = await waitFor(rerolled.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", jobs.getJob(rerolled.id)!.error ?? "");
  const createsBefore = calls.filter((c) => c.url.endsWith("/v2/video_generation")).length;
  const ledgerBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM ledger WHERE job_id = ?").get(rerolled.id) as { n: number }).n;
  const opsBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM submission_operations").get() as { n: number }).n;

  // The frozen managed input disappears AND the key is removed: a same-key retry needs no new
  // operation, so it must still answer with the bound job instead of failing closed.
  const assetDir = path.join(process.env.H3_STUDIO_DATA_DIR!, "assets", originalSha);
  const backup = path.join(MEDIA, `asset-backup-${originalSha.slice(0, 8)}`);
  fs.cpSync(assetDir, backup, { recursive: true });
  fs.rmSync(assetDir, { recursive: true, force: true });
  secrets.deleteKey("minimax");
  try {
    const replay = await svc.reroll(gen.id, { source: "dashboard" }, { idempotencyKey: key });
    assert.equal(replay.id, rerolled.id, "the stable key returns the bound reroll job");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(calls.filter((c) => c.url.endsWith("/v2/video_generation")).length, createsBefore, "replay made no new create call");
    assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM ledger WHERE job_id = ?").get(rerolled.id) as { n: number }).n, ledgerBefore, "replay added no ledger row or reservation");
    assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM submission_operations").get() as { n: number }).n, opsBefore, "replay opened no new operation");

    // Keys restored, asset still missing: a genuinely NEW key fails closed on the frozen bytes.
    secrets.setKey("minimax", "mm-test-key-0123456789abcd");
    await assert.rejects(
      svc.reroll(gen.id, { source: "dashboard" }, { idempotencyKey: "reroll-replay-key-2" }),
      /Frozen reference_image 1 .*never substituted|failed verification/,
    );
  } finally {
    if (!fs.existsSync(assetDir) && fs.existsSync(backup)) fs.cpSync(backup, assetDir, { recursive: true });
    secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  }
});

test("pending voice freezes the request and always reserves the mandated 15 s worst case; raw characters drive the ElevenLabs cap", async () => {
  const { svc, runner, prov, spend, jobs, settings } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 10000 } });
  runner.startRunner(100);
  ttsGate = new Promise((r) => (releaseTts = r));
  const script = "Hi."; // a very short pending script still reserves the full 15 s (§3.1)
  const voice = await svc.submitVoice({ text: script, voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "quality" }, { source: "dashboard" }, { idempotencyKey: "voice-key-1" });
  assert.equal(spend.providerExposure("elevenlabs").reservedChars, [...script].length, "raw input characters reserved before dispatch");

  const video = await svc.submitGenerate(
    { prompt: "Anchor speaks.", mode: "ref2va", referenceImages: [PHOTO], audioReference: { jobId: voice.id }, duration: "auto" },
    { source: "dashboard" },
    { idempotencyKey: "video-key-1" },
  );
  assert.equal(video.status, "waiting", "video waits on the voice take");
  assert.equal(video.estimateUsd, 1.2, "15 s worst case (768P) reserved regardless of script length");
  assert.equal(prov.getBudgetReservation(video.id)!.originalQuoteMicroUsd, 1_200_000);
  const provisional = (jobs.getJob(video.id)!.params as any).provisionalManifest;
  assert.ok(provisional, "provisional manifest persisted while the voice is pending");
  assert.equal(provisional.manifest.voice.jobId, voice.id);
  assert.equal(provisional.manifest.request.durationS, null, "duration unresolved until the audio lands");
  assert.equal(provisional.manifest.media[0].role, "reference_image");
  assert.match(provisional.manifestSha256, /^[0-9a-f]{64}$/);

  ttsGate = null;
  releaseTts();
  const done = await waitFor(video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal((done.params as any).segments[0].durationParam, 4, "resolved from the 4 s voice take");
  assert.equal(jobs.getJob(video.id)!.estimateUsd, 0.32, "re-priced to the exact duration");
  // Raw characters (not credits) settled on the ledger for the voice.
  const voiceLedger = (await core()).db.getDb().prepare("SELECT units FROM ledger WHERE job_id = ?").get(voice.id) as any;
  assert.equal(voiceLedger.units, [...script].length);
});

test("exposure math: legacy in-flight jobs count once; reservations replace estimates without double counting", async () => {
  const { svc, spend, db, settings, admission } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 1.0, elevenlabsChars: 10000 } });
  const now = Date.now();
  // A legacy active job with no reservation and no ledger row.
  db.getDb()
    .prepare(
      `INSERT INTO jobs (id, provider, kind, lane, status, params, estimate, estimate_usd, source, next_run_at, created_at, updated_at)
       VALUES ('h3_legacy_active_1', 'minimax', 'h3_generate', 'generate', 'submitted', '{}', ?, 0.3, 'dashboard', 99999999999, ?, ?)`,
    )
    .run(JSON.stringify({ provider: "minimax", totalUsd: 0.3, lines: [], units: { kind: "seconds", value: 4 }, notes: [] }), now, now);

  const x = spend.providerExposure("minimax");
  assert.equal(x.legacyActiveUsd, 0.3, "legacy active estimate included");
  assert.ok(Math.abs(x.totalUsd - (x.settledUsd + x.reservedUsd + x.legacyActiveUsd)) < 1e-9);

  // 0.3 legacy + this 0.5 job would pass a naive settled-only check but must fail here.
  await assert.rejects(
    svc.submitGenerate({ prompt: "Would double count.", mode: "t2va", aspect: "16:9", duration: 5, resolution: "2K" }, { source: "dashboard" }),
    (e: any) => e instanceof admission.AdmissionError && e.code === "BUDGET_EXCEEDED",
  );
  // A reserved job counts once via its reservation, never via its estimate too.
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 8, elevenlabsChars: 10000 } });
  await svc.submitGenerate({ prompt: "Counted once.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" });
  const after = spend.providerExposure("minimax");
  assert.ok(Math.abs(after.reservedUsd - (x.reservedUsd + 0.4)) < 1e-6, "the new job added exactly its reservation");
  assert.ok(Math.abs(after.totalUsd - (after.settledUsd + after.reservedUsd + after.legacyActiveUsd)) < 1e-9, "no double count between reservation and estimate");
  db.getDb().prepare("DELETE FROM jobs WHERE id = 'h3_legacy_active_1'").run();
});

test("planning boundaries: last frame needs a first frame; explicit duration shorter than a ready voice line blocks", async () => {
  const { svc } = await core();
  await assert.rejects(
    svc.submitGenerate({ prompt: "x", mode: "fl2va", lastFrame: PHOTO } as any, { source: "dashboard" }),
    /first frame when a last frame is supplied/,
  );
  // A ready voice file longer than the requested duration is a hard block, never a clip.
  const audio6 = path.join(MEDIA, "voice6.mp3");
  ff("-f", "lavfi", "-i", "sine=f=220:d=6", "-f", "mp3", audio6);
  await assert.rejects(
    svc.submitGenerate({ prompt: "Short take.", mode: "ref2va", referenceImages: [PHOTO], audioReference: { path: audio6 }, duration: 4 }, { source: "dashboard" }),
    /shorter than the .* voice line|would cut the speech/,
  );
});
