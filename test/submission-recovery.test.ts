// I02 recovery-gate tests (higgsfield build spec §§3.1, 5.1, 8.3, 9, 10 — "Unknown
// acceptance", "Ledger/restart", I02 definition of done). These exercise the real shared
// service/runner/admission paths (never mock copies of them) against throwing/misbehaving
// provider fetch mocks: unknown create outcomes (network reset, uncertain 5xx, missing task
// id after a possibly accepted response) hold funds with no $0 settlement, no automatic
// second paid create, and no release through replay, restart, cancel or reroll; definite
// rejections release exactly once; crash/stale-lease recovery preserves unknown; partial
// recast keeps unresolved segments reserved; usage-less success stays provisional and
// reserved; ElevenLabs raw characters reserve/release correctly and audio-duration conflicts
// block without clipping; frozen inputs fail closed on tamper/removal. No network, no spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-rec-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);

const PHOTO = path.join(MEDIA, "photo.png");
const CLIP = path.join(MEDIA, "clip.mp4"); // 3 hard-cut shots (8+6+6 s) -> recast chunks [0,14] [14,20]
const H3_OUT = path.join(MEDIA, "h3_out.mp4");
before(() => {
  ff("-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=8", "-f", "lavfi", "-i", "color=c=green:s=640x360:r=24:d=6", "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "sine=f=330:d=20", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP);
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=16", "-f", "lavfi", "-i", "sine=f=440:d=16", "-frames:v", "362", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

// ---------------------------------------------------------------- provider mocks (all throwing is deliberate)

const json500 = () => new Response(JSON.stringify({ type: "error", error: { type: "internal_error", message: "upstream blew up", http_code: "500" } }), { status: 500, headers: { "content-type": "application/json" } });
const json400 = () => new Response(JSON.stringify({ type: "error", error: { type: "bad_request_error", message: "duration_invalid", http_code: "400" } }), { status: 400, headers: { "content-type": "application/json" } });

let createCalls = 0;
let createGate: Promise<void> | null = null;
/** Per-create override queue; each entry handles exactly one POST /v2/video_generation. */
const createQueue: Array<() => Response> = [];
/** Creates whose requested `duration` matches get a definite 400 (per-segment control). */
const failCreateDurations = new Set<number>();
/** Tasks created with this `duration` report provider-side failure when polled. */
const failQueryDurations = new Set<number>();
/** Tasks created while set succeed with NO usage block (provisional settlement path). */
let noUsageCreates = false;

let ttsCalls = 0;
let ttsGate: Promise<void> | null = null;
let releaseTts = () => {};
let ttsAudioSecs = 4;
const ttsQueue: Array<() => Response> = [];
let ttsSeq = 0;
let lastTts: { requestId: string; credits: number } | null = null;

const tasks = new Map<string, { polls: number; body: any; kind: "gen" | "regen"; failQuery: boolean; noUsage: boolean }>();
let taskSeq = 0;
const uploads: { name: string; sha256: string }[] = [];
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const realFetch = globalThis.fetch;
const MP3 = (secs: number) => {
  // Render to a temp file (not stdout): a seekable output keeps the exact-duration tag, so
  // the §3.1 0.001 s rounding rule sees the true line length instead of piped-MP3 drift
  // (same intentional fixture change the I03c commit applied to admission/studio tests).
  const f = path.join(MEDIA, `mp3-${secs}-${Math.random().toString(36).slice(2, 8)}.mp3`);
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=f=220:d=${secs}`, "-f", "mp3", f]);
  return fs.readFileSync(f);
};

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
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
      createCalls++;
      if (createGate) await createGate; // holds the paid request in flight (crash tests)
      const override = createQueue.shift();
      if (override) return override();
      if (failCreateDurations.has(body.duration)) return json400();
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "gen", failQuery: failQueryDurations.has(body.duration), noUsage: noUsageCreates });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration") {
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "regen", failQuery: false, noUsage: noUsageCreates });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      if (t.failQuery) return json({ task: { id: m[1], model: "MiniMax-H3", status: "failed", error: { code: "internal_error", message: "render failed" } } });
      const dur = t.body.duration ?? 5;
      const usage = t.noUsage
        ? undefined
        : { total_seconds: dur * 2, input_seconds: t.body.content.some((c: any) => c.role === "reference_video") ? dur : 0, output_seconds: dur, input_image_count: t.body.content.filter((c: any) => c.type === "image_url").length };
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage } });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  if (u.host === "api.elevenlabs.io") {
    if (new Headers(init.headers).get("xi-api-key") !== "el-test-key-0123456789abcd") return json({ detail: { type: "authentication_error", code: "invalid_api_key", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v1/models") return json([{ model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 }, { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }, { model_id: "eleven_v4_turbo", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 }, { model_id: "eleven_flash_v2", can_do_text_to_speech: true, maximum_text_length_per_request: 30000 }]);
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "0SpgpJ4D3MpHCiWdyTg3", name: "Matthew Schmitz", category: "professional", labels: {} }], has_more: false });
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      ttsCalls++;
      if (ttsGate) await ttsGate;
      const override = ttsQueue.shift();
      if (override) return override();
      lastTts = { requestId: `req_${++ttsSeq}`, credits: Math.ceil([...body.text].length / 2) };
      return new Response(MP3(ttsAudioSecs), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": lastTts.requestId } });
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
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(jobId: string, until: (s: string) => boolean, ms = 60_000) {
  const { jobs } = await core();
  const t0 = Date.now();
  for (;;) {
    const j = jobs.getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await sleep(100);
  }
}

async function waitUntil(fn: () => boolean, ms = 15_000, what = "condition") {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(50);
  }
}

async function ledgerRow(jobId: string) {
  const { db } = await core();
  return (db.getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(jobId) as any) ?? null;
}

async function ledgerCount(jobId: string) {
  const { db } = await core();
  return (db.getDb().prepare("SELECT COUNT(*) n FROM ledger WHERE job_id = ?").get(jobId) as any).n;
}

async function setCaps(minimaxUsd: number, elevenlabsChars: number) {
  const { settings } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd, elevenlabsChars } });
}

before(async () => {
  const { secrets, runner } = await core();
  secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
  await setCaps(100, 100_000);
  runner.startRunner(100);
});

after(async () => {
  (await core()).runner.stopRunner();
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- 1. unknown create outcomes

test("unknown create outcomes (network reset, uncertain 5xx, missing task id) hold everything; no second paid create via replay/restart/poll/cancel/reroll", async () => {
  const { svc, prov, spend, jobs } = await core();
  const variants: Array<{ name: string; respond: () => Response }> = [
    { name: "network-reset", respond: () => { throw new TypeError("fetch failed"); } },
    { name: "uncertain-5xx", respond: json500 },
    { name: "no-task-id", respond: () => new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } }) }, // 200, possibly accepted, no task_id
  ];
  const held: string[] = [];
  for (const v of variants) {
    const createsBefore = createCalls;
    createQueue.push(v.respond);
    const input = { prompt: `Unknown outcome ${v.name}.`, mode: "t2va", aspect: "16:9", duration: 5 } as const;
    const job = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: `unk-${v.name}` });
    held.push(job.id);
    const done = await waitFor(job.id, (s) => s === "failed" || s === "succeeded");
    assert.equal(done.status, "failed", `${v.name}: job must fail`);
    assert.match(done.error ?? "", /SUBMISSION_UNKNOWN/, `${v.name}: SUBMISSION_UNKNOWN surfaced`);
    assert.equal(done.actualUsd, null, `${v.name}: nothing settled`);
    assert.equal(createCalls, createsBefore + 1, `${v.name}: exactly one paid create`);

    const r = prov.getBudgetReservation(job.id)!;
    assert.equal(r.state, "open", `${v.name}: reservation held`);
    assert.equal(r.remainingMicroUsd, 400_000, `${v.name}: full estimate still reserved`);
    assert.equal(await ledgerRow(job.id), null, `${v.name}: no $0 ledger row`);
    const op = prov.getSubmissionOperation(`unk-${v.name}`)!;
    assert.equal(op.releasedAt, null, `${v.name}: operation unreleased`);
    const attempt = prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!;
    assert.equal(attempt.state, "unknown", `${v.name}: attempt evidence unknown`);
    assert.equal(attempt.evidence, "unknown");

    // Retry with the same key replays the original job: no revalidation, no second create.
    const replay = await svc.submitGenerate(input as any, { source: "mcp" }, { idempotencyKey: `unk-${v.name}` });
    assert.equal(replay.id, job.id, `${v.name}: same key returns the original job`);
    assert.equal(createCalls, createsBefore + 1, `${v.name}: replay issued no create`);

    // Restart-style worker cycles never resubmit an unknown outcome.
    await sleep(350);
    assert.equal(createCalls, createsBefore + 1, `${v.name}: runner ticks issued no create`);
    const claimed = jobs.claimRunnable("restart-probe", 60_000, 4);
    assert.ok(!claimed.some((j) => j.id === job.id), `${v.name}: unknown job is not runnable again`);
    assert.equal(createCalls, createsBefore + 1);
    // Polling can't double charge either: no task id exists, and no ledger row ever appears.
    assert.equal(await ledgerRow(job.id), null, `${v.name}: still no ledger row after ticks`);
  }

  // Cancel cannot free a held reservation.
  const { svc: svcRef } = await core();
  const heldJob = held[0];
  await assert.rejects(() => svcRef.cancelJob(heldJob), /can't be canceled|cannot be canceled/);
  assert.equal(prov.getBudgetReservation(heldJob)!.state, "open", "cancel did not free the reservation");

  // A later tight-cap submit is blocked by the still-held exposure.
  const x = spend.providerExposure("minimax");
  await setCaps(+(x.totalUsd + 0.1).toFixed(4), 100_000);
  const createsBeforeTight = createCalls;
  await assert.rejects(
    svc.submitGenerate({ prompt: "Tight cap submit.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" }),
    (e: any) => e.code === "BUDGET_EXCEEDED" && /Budget guard/.test(e.message),
  );
  await assert.rejects(svc.reroll(heldJob, { source: "dashboard" }), (e: any) => e.code === "BUDGET_EXCEEDED", "reroll cannot bypass held exposure at the cap");
  assert.equal(createCalls, createsBeforeTight, "blocked submits issued no create");

  // An EXPLICIT reroll under a loose cap is a new paid operation, but never frees the held one
  // and never duplicates the unknown create automatically.
  await setCaps(100, 100_000);
  const rerun = await svc.reroll(heldJob, { source: "dashboard" });
  assert.notEqual(rerun.id, heldJob);
  await waitFor(rerun.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(createCalls, createsBeforeTight + 1, "the explicit reroll made exactly one create");
  assert.equal(prov.getBudgetReservation(heldJob)!.state, "open", "the unknown reservation stays held after an explicit reroll");
  await setCaps(100, 100_000);
});

// ---------------------------------------------------------------- 2. definite rejection

test("definite 400 rejection releases exactly once; retry needs an explicit new operation; the same key keeps returning the original job", async () => {
  const { svc, prov } = await core();
  const createsBefore = createCalls;
  createQueue.push(json400);
  const input = { prompt: "Definitely rejected.", mode: "t2va", aspect: "16:9", duration: 5 } as const;
  const job = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: "rej-1" });
  const done = await waitFor(job.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(done.status, "failed");
  assert.doesNotMatch(done.error ?? "", /SUBMISSION_UNKNOWN/);
  assert.match(done.error ?? "", /MiniMax 400/);
  assert.equal(done.actualUsd, 0, "definite rejection settles a known zero");
  assert.equal(createCalls, createsBefore + 1);

  const r = prov.getBudgetReservation(job.id)!;
  assert.equal(r.state, "released", "reservation released for the unaccepted attempt");
  const row = await ledgerRow(job.id);
  assert.ok(row, "known-zero ledger row exists");
  assert.equal(row.amount_usd, 0);
  assert.match(row.basis, /Rejected before acceptance — not billed/);
  const op = prov.getSubmissionOperation("rej-1")!;
  assert.ok(op.releasedAt, "operation released so an explicit retry may open a new one");
  const attempt = prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!;
  assert.equal(attempt.state, "rejected");
  assert.equal(attempt.evidence, "confirmed_zero");

  // Same key + same body: the original (failed) job, never a second paid create.
  const replay = await svc.submitGenerate(input as any, { source: "mcp" }, { idempotencyKey: "rej-1" });
  assert.equal(replay.id, job.id);
  assert.equal(createCalls, createsBefore + 1);
  // Same key + a different body conflicts.
  await assert.rejects(
    svc.submitGenerate({ prompt: "DIFFERENT body.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" }, { idempotencyKey: "rej-1" }),
    (e: any) => e.code === "IDEMPOTENCY_CONFLICT",
  );
  assert.equal(createCalls, createsBefore + 1);

  // Explicit retry under a new operation succeeds and is billed once on its own usage.
  const retry = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: "rej-2" });
  assert.notEqual(retry.id, job.id);
  const ok = await waitFor(retry.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(ok.status, "succeeded", ok.error ?? "");
  assert.equal(createCalls, createsBefore + 2, "only the explicit retry created a task");
  assert.equal((await ledgerRow(retry.id)).amount_usd, 0.4, "retry settles from usage (5 s x $0.08)");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released", "original reservation stays released exactly once");
  assert.equal(await ledgerCount(job.id), 1, "exactly one ledger row for the rejected job");
});

// ---------------------------------------------------------------- 3. crash mid-submit / stale lease

test("crash while an attempt is persisted submitting: stale-lease recovery preserves unknown, holds funds and never re-creates", async () => {
  const { svc, prov, jobs, runner, db } = await core();
  const createsBefore = createCalls;
  createGate = new Promise(() => {}); // the paid request never returns: the worker "dies" mid-submit
  const input = { prompt: "Crash mid-submit.", mode: "t2va", aspect: "16:9", duration: 5 } as const;
  const job = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: "crash-1" });
  await waitUntil(
    () => createCalls === createsBefore + 1 && prov.getProviderTaskCosts(job.id).some((c) => c.state === "submitting"),
    15_000,
    "submitting attempt persisted with the paid request in flight",
  );
  const manifestSha = prov.getJobProvenance(job.id)!.manifestSha256;
  const attempt = prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!;
  assert.equal(attempt.inputManifestSha256, manifestSha, "attempt bound to the frozen manifest hash");
  assert.equal(jobs.getJob(job.id)!.status, "submitting");

  // The process dies (worker stopped); its lease goes stale; a NEW process claims runnable work.
  runner.stopRunner();
  db.getDb().prepare("UPDATE jobs SET lease_until = 1 WHERE id = ?").run(job.id);
  const claimed = jobs.claimRunnable("new-process", 60_000, 4);
  assert.ok(!claimed.some((j) => j.id === job.id), "the unknown job is never handed to the worker again");

  const done = jobs.getJob(job.id)!;
  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /interrupted|outcome unknown/i);
  assert.equal(done.actualUsd, null, "no $0 settlement for a crash mid-submit");
  assert.equal(prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!.state, "unknown", "attempt preserved as unknown");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open", "reservation held after stale-lease recovery");
  assert.equal(await ledgerRow(job.id), null, "no ledger row");
  const op = prov.getSubmissionOperation("crash-1")!;
  assert.equal(op.releasedAt, null, "operation still held");
  assert.equal(createCalls, createsBefore + 1, "recovery issued no automatic second create");

  // Further restarts never re-create, and a replay returns the same failed job.
  for (let i = 0; i < 3; i++) jobs.claimRunnable(`new-process-${i}`, 60_000, 4);
  const replay = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: "crash-1" });
  assert.equal(replay.id, job.id);
  assert.equal(createCalls, createsBefore + 1);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  createGate = null; // later tests create normally; this dead request stays pending forever
  runner.startRunner(100);
});

// ---------------------------------------------------------------- 4. partial recast

test("partial recast: accepted-then-failed segment stays reserved; definite pre-accept rejection resolves zero; nothing charged is lost on restart", async () => {
  const { svc, prov, spend } = await core();
  const cast = [{ path: PHOTO, name: "Chet" }];

  // A) Segment 2 definitely rejected before acceptance: known zero, rest settles from usage.
  const createsBefore = createCalls;
  failCreateDurations.add(6);
  const rej = await svc.submitRecast({ sourceVideo: CLIP, cast, mappingPrompt: "The presenter becomes Image 1 (A)." }, { source: "dashboard" }, { idempotencyKey: "recast-rej" });
  const rejDone = await waitFor(rej.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(rejDone.status, "failed");
  assert.equal(createCalls, createsBefore + 2, "segment 1 created, segment 2 rejected once");
  const rejSegs = (rejDone.params as any).segments;
  assert.ok(rejSegs[0].taskId, "segment 1 was accepted");
  assert.ok(!rejSegs[1].taskId && rejSegs[1].error?.includes("MiniMax 400"), "segment 2 definitively rejected");
  const rejRow = await ledgerRow(rej.id);
  assert.equal(rejRow.amount_usd, +(2.24).toFixed(4), "segment 1 settled from usage (14 s out + 14 s in x $0.08)");
  assert.match(rejRow.basis, /MiniMax-reported usage/);
  assert.equal(prov.getBudgetReservation(rej.id)!.state, "released", "fully resolved: settled usage + known-zero rejection");
  const rejAttempts = prov.getProviderTaskCosts(rej.id);
  assert.equal(rejAttempts.find((c) => c.segmentIndex === 1)!.evidence, "usage");
  assert.equal(rejAttempts.find((c) => c.segmentIndex === 2)!.state, "rejected");
  assert.equal(rejAttempts.find((c) => c.segmentIndex === 2)!.evidence, "confirmed_zero");
  failCreateDurations.clear();

  // B) Both accepted; segment 2 fails at the provider after acceptance: unresolved, reserved.
  const x0 = spend.providerExposure("minimax");
  failQueryDurations.add(6);
  const part = await svc.submitRecast({ sourceVideo: CLIP, cast, mappingPrompt: "The presenter becomes Image 1 (B)." }, { source: "dashboard" }, { idempotencyKey: "recast-part" });
  const partDone = await waitFor(part.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(partDone.status, "failed");
  assert.equal(createCalls, createsBefore + 4, "both segments created exactly once");
  const partSegs = (partDone.params as any).segments;
  assert.ok(partSegs[0].taskId && partSegs[0].status === "succeeded", "segment 1 succeeded with usage");
  assert.ok(partSegs[1].taskId && partSegs[1].status === "failed", "segment 2 accepted then failed at the provider");
  const partRow = await ledgerRow(part.id);
  assert.ok(partRow, "confirmed portion is on the ledger");
  assert.equal(partRow.amount_usd, +(2.24).toFixed(4), "only the confirmed segment settled");
  assert.match(partRow.basis, /confirmed portion only/);
  const res = prov.getBudgetReservation(part.id)!;
  assert.equal(res.state, "open", "unresolved segment keeps the reservation open");
  assert.equal(res.remainingMicroUsd, 960_000, "segment 2's estimated portion (6 s out + 6 s in x $0.08) stays reserved");
  const partAttempts = prov.getProviderTaskCosts(part.id);
  assert.equal(partAttempts.find((c) => c.segmentIndex === 1)!.evidence, "usage");
  assert.equal(partAttempts.find((c) => c.segmentIndex === 2)!.state, "terminal");
  assert.equal(partAttempts.find((c) => c.segmentIndex === 2)!.evidence, "unknown", "accepted-then-failed with no confirmed zero stays unknown");
  const x1 = spend.providerExposure("minimax");
  assert.ok(Math.abs(x1.settledUsd - x0.settledUsd - 2.24) < 1e-6, "settled exposure grew by the confirmed segment");
  assert.ok(Math.abs(x1.reservedUsd - x0.reservedUsd - 0.96) < 1e-6, "reserved exposure still holds the unresolved segment");

  // Restart/poll idempotence: nothing double-charges and nothing already held is dropped.
  const ledgerBefore = (await ledgerRow(part.id)).amount_usd;
  const remainingBefore = prov.getBudgetReservation(part.id)!.remainingMicroUsd;
  await sleep(600);
  assert.equal(await ledgerCount(part.id), 1, "no second ledger row after further worker cycles");
  assert.equal((await ledgerRow(part.id)).amount_usd, ledgerBefore);
  assert.equal(prov.getBudgetReservation(part.id)!.remainingMicroUsd, remainingBefore, "held portion unchanged");
  failQueryDurations.clear();
});

// ---------------------------------------------------------------- 5. success without usage stays provisional

test("succeeded output with absent usage stays provisional: request-estimate evidence, reservation held, no double charge across polls/restart", async () => {
  const { svc, prov, spend } = await core();
  const createsBefore = createCalls;
  noUsageCreates = true;
  const x0 = spend.providerExposure("minimax");
  const job = await svc.submitGenerate({ prompt: "Usage never reported.", mode: "t2va", aspect: "16:9", duration: 5 }, { source: "dashboard" }, { idempotencyKey: "nousage-1" });
  const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
  noUsageCreates = false;
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(done.actualUsd, 0.4, "explicitly request-priced, never labeled a provider invoice");
  assert.match(done.actual!.basis, /priced from the requested duration/);
  const attempt = prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!;
  assert.equal(attempt.state, "terminal");
  assert.equal(attempt.evidence, "request_estimate", "provisional evidence recorded");
  assert.equal(attempt.calculatedMicroUsd, null, "no computed micro-USD claimed as confirmed");
  const res = prov.getBudgetReservation(job.id)!;
  assert.equal(res.state, "open", "missing usage keeps the reservation open");
  assert.equal(res.remainingMicroUsd, 400_000);
  assert.match(res.reason ?? "", /remain reserved/);
  assert.equal(await ledgerRow(job.id), null, "nothing settled to the ledger");
  const x1 = spend.providerExposure("minimax");
  assert.ok(Math.abs(x1.settledUsd - x0.settledUsd) < 1e-9, "not counted as settled");
  assert.ok(Math.abs(x1.reservedUsd - x0.reservedUsd - 0.4) < 1e-6, "counted as reserved exposure");

  // Repeated polls / worker restarts cannot turn the reservation into a second charge.
  await sleep(600);
  const { jobs: jobsRef } = await core();
  const claimed = jobsRef.claimRunnable("nousage-probe", 60_000, 4);
  assert.ok(!claimed.some((j) => j.id === job.id), "a succeeded job is never re-run");
  assert.equal(await ledgerRow(job.id), null, "still provisional after restart");
  assert.equal(prov.getBudgetReservation(job.id)!.remainingMicroUsd, 400_000);
  assert.equal(createCalls, createsBefore + 1, "no re-create");
});

// ---------------------------------------------------------------- 6. ElevenLabs characters + voice-pending video

test("ElevenLabs timeout holds reserved characters; later tight character cap blocks new voice jobs", async () => {
  const { svc, prov, spend } = await core();
  const script = "Timeout line!"; // 13 chars
  const ttsBefore = ttsCalls;
  ttsQueue.push(() => { throw new TypeError("fetch failed"); });
  const v = await svc.submitVoice({ text: script, voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: "elunk-1" });
  const done = await waitFor(v.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /SUBMISSION_UNKNOWN/);
  assert.equal(ttsCalls, ttsBefore + 1, "exactly one TTS request");
  const res = prov.getBudgetReservation(v.id)!;
  assert.equal(res.state, "open", "characters stay held");
  assert.equal(res.inputCharacters, [...script].length);
  assert.equal(res.characterState, "reserved");
  assert.equal(await ledgerRow(v.id), null, "no $0 settlement");
  assert.equal(prov.getSubmissionOperation("elunk-1")!.releasedAt, null);
  assert.equal(prov.getProviderTaskCosts(v.id)[0].state, "unknown");
  await sleep(300);
  assert.equal(ttsCalls, ttsBefore + 1, "no automatic retry");
  // The held characters block a later submit under a tight character cap.
  const x = spend.providerExposure("elevenlabs");
  await setCaps(100, x.totalChars + 5);
  await assert.rejects(
    svc.submitVoice({ text: "A longer script.", voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "dashboard" }),
    (e: any) => e.code === "BUDGET_EXCEEDED",
  );
  assert.equal(ttsCalls, ttsBefore + 1);
  await setCaps(100, 100_000);
});

test("ElevenLabs definite 400 releases characters once; explicit retry succeeds with raw characters and reported credits kept distinct", async () => {
  const { svc, prov } = await core();
  const ttsBefore = ttsCalls;
  ttsQueue.push(() => new Response(JSON.stringify({ detail: { type: "validation_error", code: "voice_not_found", message: "No voice found" } }), { status: 400, headers: { "content-type": "application/json" } }));
  const text = "Rejected.";
  const v1 = await svc.submitVoice({ text, voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: "elrej-1" });
  const done = await waitFor(v1.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(done.status, "failed");
  assert.doesNotMatch(done.error ?? "", /SUBMISSION_UNKNOWN/);
  assert.match(done.error ?? "", /ElevenLabs 400/);
  const res = prov.getBudgetReservation(v1.id)!;
  assert.equal(res.state, "released");
  assert.equal(res.characterState, "released", "definitely rejected input characters released");
  const row = await ledgerRow(v1.id);
  assert.ok(row && row.amount_usd === 0 && /rejected/i.test(row.basis), "known zero for a rejected request");
  assert.ok(prov.getSubmissionOperation("elrej-1")!.releasedAt);
  const same = await svc.submitVoice({ text, voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "mcp" }, { idempotencyKey: "elrej-1" });
  assert.equal(same.id, v1.id, "same key returns the original job");
  assert.equal(ttsCalls, ttsBefore + 1);

  const v2 = await svc.submitVoice({ text, voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: "elrej-2" });
  const ok = await waitFor(v2.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(ok.status, "succeeded", ok.error ?? "");
  assert.equal(ttsCalls, ttsBefore + 2, "exactly one explicit retry request");
  const row2 = await ledgerRow(v2.id);
  assert.equal(row2.units_kind, "characters");
  assert.equal(row2.units, [...text].length, "raw submitted characters on the ledger");
  const credits = Math.ceil([...text].length / 2);
  assert.equal((ok.providerMeta as any).creditsCharged, credits, "reported provider credits recorded separately");
  assert.notEqual(credits, [...text].length, "credits and raw characters are distinct numbers");
  assert.equal(prov.getBudgetReservation(v2.id)!.state, "released", "settled from reported usage");
  const attempt = prov.getProviderTaskCosts(v2.id)[0];
  assert.equal(attempt.evidence, "usage");
  assert.equal(attempt.providerTaskId, (ok.providerMeta as any).requestId);
  const voiceProv = prov.getJobProvenance(v2.id)!;
  assert.equal(attempt.inputManifestSha256, voiceProv.manifestSha256, "voice attempt bound to its frozen manifest hash");
});

test("pending voice: flat 15 s reservation regardless of script; provisional-to-final manifest linkage; resolved duration reprices and settles once", async () => {
  const { svc, prov, jobs } = await core();
  const createsBefore = createCalls;
  ttsGate = new Promise((r) => (releaseTts = r));
  ttsAudioSecs = 4;
  const script = "Hi."; // 3 chars — must NOT shrink the video reservation
  const voice = await svc.submitVoice({ text: script, voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: "elvap-1" });
  const video = await svc.submitGenerate(
    { prompt: "Anchor speaks.", mode: "ref2va", referenceImages: [PHOTO], audioReference: { jobId: voice.id }, duration: "auto" },
    { source: "dashboard" },
    { idempotencyKey: "vid-flat-1" },
  );
  assert.equal(video.status, "waiting");
  assert.equal(video.estimateUsd, 1.2, "always the flat 15 s worst case (15 x $0.08)");
  assert.equal(prov.getBudgetReservation(video.id)!.originalQuoteMicroUsd, 1_200_000);
  const provisional = (jobs.getJob(video.id)!.params as any).provisionalManifest;
  assert.ok(provisional?.manifestSha256, "provisional manifest persisted while the voice is pending");
  assert.equal(provisional.manifest.voice.jobId, voice.id);
  assert.equal(provisional.manifest.request.durationS, null);

  releaseTts();
  ttsGate = null;
  await waitFor(voice.id, (s) => s === "succeeded");
  const done = await waitFor(video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal((done.params as any).segments[0].durationParam, 4, "resolved from the 4 s take");
  assert.equal(jobs.getJob(video.id)!.estimateUsd, 0.32, "repriced to the exact duration");
  const vprov = prov.getJobProvenance(video.id)!;
  assert.equal((vprov.routeDecision as any).provisionalManifestSha256, provisional.manifestSha256, "final manifest links its provisional hash");
  const attempt = prov.getProviderTaskCosts(video.id).find((c) => c.segmentIndex === 1)!;
  assert.equal(attempt.inputManifestSha256, vprov.manifestSha256, "video attempt bound to the FINAL manifest hash");
  assert.equal(attempt.evidence, "usage");
  const row = await ledgerRow(video.id);
  assert.equal(row.amount_usd, 0.32, "settled once from usage");
  assert.equal(prov.getBudgetReservation(video.id)!.state, "released");
  assert.equal(createCalls, createsBefore + 1, "exactly one video create across polls/assembly");
});

test("audio-duration conflicts block the video without clipping: >15 s pending voice and explicit duration shorter than the landed line", async () => {
  const { svc, prov } = await core();
  const createsBefore = createCalls;

  // A ready 16 s audio file is refused at plan time — nothing admitted, nothing spent.
  const long16 = path.join(MEDIA, "voice16.mp3");
  ff("-f", "lavfi", "-i", "sine=f=330:d=16", "-f", "mp3", long16);
  const { db } = await core();
  const jobsBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  await assert.rejects(
    svc.submitGenerate({ prompt: "Too long.", mode: "ref2va", referenceImages: [PHOTO], audioReference: { path: long16 }, duration: "auto" }, { source: "dashboard" }),
    /2–15 s|Audio reference is 16/,
  );
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, jobsBefore, "no job admitted");

  // A pending voice that lands at 16 s blocks the waiting video at submit time: known zero,
  // reservation released, and no paid create — the line is never clipped.
  ttsGate = new Promise((r) => (releaseTts = r));
  ttsAudioSecs = 16;
  const voice16 = await svc.submitVoice({ text: "Sixteen second read.", voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: "el16-1" });
  const video16 = await svc.submitGenerate(
    { prompt: "Blocked long line.", mode: "ref2va", referenceImages: [PHOTO], audioReference: { jobId: voice16.id }, duration: "auto" },
    { source: "dashboard" },
    { idempotencyKey: "vid16-1" },
  );
  assert.equal(video16.status, "waiting");
  releaseTts();
  ttsGate = null;
  await waitFor(voice16.id, (s) => s === "succeeded");
  const blocked = await waitFor(video16.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(blocked.status, "failed");
  assert.match(blocked.error ?? "", /AUDIO_DURATION_CONFLICT/);
  assert.match(blocked.error ?? "", /16\.0 s/);
  assert.equal(blocked.actualUsd, 0, "never submitted settles a known zero");
  const row = await ledgerRow(video16.id);
  assert.ok(row && row.amount_usd === 0 && /Never submitted/.test(row.basis));
  assert.equal(prov.getBudgetReservation(video16.id)!.state, "released");
  assert.equal(createCalls, createsBefore, "no video create for the blocked take");

  // Explicit duration shorter than the line: admitted while the voice is pending (only a
  // warning at plan time), then blocked at submit time when the 6 s line lands — never cut.
  ttsGate = new Promise((r) => (releaseTts = r));
  ttsAudioSecs = 6;
  const voice6 = await svc.submitVoice({ text: "Six second line here.", voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: "el6-1" });
  const video6 = await svc.submitGenerate(
    { prompt: "Explicit short duration.", mode: "ref2va", referenceImages: [PHOTO], audioReference: { jobId: voice6.id }, duration: 4 },
    { source: "dashboard" },
    { idempotencyKey: "vid6-1" },
  );
  assert.equal(video6.status, "waiting", "admitted while pending (plan-time check only warns)");
  releaseTts();
  ttsGate = null;
  await waitFor(voice6.id, (s) => s === "succeeded");
  const short = await waitFor(video6.id, (s) => s === "failed" || s === "succeeded");
  assert.equal(short.status, "failed");
  assert.match(short.error ?? "", /AUDIO_DURATION_CONFLICT/);
  assert.match(short.error ?? "", /shorter than/);
  assert.equal(prov.getBudgetReservation(video6.id)!.state, "released");
  assert.equal(createCalls, createsBefore, "no video create for the short-duration take");
  ttsAudioSecs = 4;
});

// ---------------------------------------------------------------- 7. immutable inputs

test("frozen inputs: reroll sends the exact frozen bytes; tamper/removal fail closed; replay and fresh operations keep their own semantics", async () => {
  const { svc, prov } = await core();
  const genInput = { prompt: "Frozen reference take.", mode: "ref2va", referenceImages: [PHOTO], duration: 5 } as const;
  const gen = await svc.submitGenerate(genInput as any, { source: "dashboard" }, { idempotencyKey: "frozen-1" });
  await waitFor(gen.id, (s) => s === "succeeded" || s === "failed");
  const frozenSha = prov.getJobProvenance(gen.id)!.manifest.manifest.media[0].sha256;
  assert.match(frozenSha, /^[0-9a-f]{64}$/);

  // Replayed operation first (identical bytes): the original key returns the original job.
  const createsBefore = createCalls;
  const replay = await svc.submitGenerate(genInput as any, { source: "dashboard" }, { idempotencyKey: "frozen-1" });
  assert.equal(replay.id, gen.id);
  assert.equal(createCalls, createsBefore, "replay made no create");

  // Tamper the original file: the reroll still sends the frozen managed bytes.
  ff("-f", "lavfi", "-i", "testsrc=s=640x480:d=1", "-frames:v", "1", PHOTO);
  const mutatedSha = sha256(fs.readFileSync(PHOTO));
  const r1 = await svc.reroll(gen.id, { source: "dashboard" }, { idempotencyKey: "frozen-r1" });
  const r1Done = await waitFor(r1.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(r1Done.status, "succeeded", r1Done.error ?? "");
  assert.ok(uploads.some((u) => u.sha256 === frozenSha), "frozen bytes were used");
  assert.ok(!uploads.some((u) => u.sha256 === mutatedSha), "the mutated current file was never sent — no mutable-source fallback");

  // Fresh operation on the same body under a new key: allowed, snapshots the CURRENT bytes.
  const fresh = await svc.submitGenerate(genInput as any, { source: "dashboard" }, { idempotencyKey: "frozen-2" });
  assert.notEqual(fresh.id, gen.id);
  const freshDone = await waitFor(fresh.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(freshDone.status, "succeeded", freshDone.error ?? "");
  const freshSha = prov.getJobProvenance(fresh.id)!.manifest.manifest.media[0].sha256;
  assert.equal(freshSha, mutatedSha, "a fresh operation snapshots the current bytes");
  assert.notEqual(prov.getJobProvenance(fresh.id)!.manifestSha256, prov.getJobProvenance(gen.id)!.manifestSha256);

  // Removal of the frozen bytes: reroll fails closed, never falls back to current files.
  fs.rmSync(path.join(process.env.H3_STUDIO_DATA_DIR!, "assets", frozenSha), { recursive: true, force: true });
  await assert.rejects(svc.reroll(gen.id, { source: "dashboard" }), /not registered|failed verification|never substituted/);

  // Tampered managed bytes (same path, different content): hash verification fails closed.
  const freshRel = prov.getJobProvenance(fresh.id)!.manifest.manifest.media[0].relativePath;
  fs.writeFileSync(path.join(process.env.H3_STUDIO_DATA_DIR!, freshRel), Buffer.from("tampered bytes"));
  await assert.rejects(svc.reroll(fresh.id, { source: "dashboard" }), /failed verification|never substituted/);
});
