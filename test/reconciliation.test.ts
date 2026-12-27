// I09C unresolved-submission reconciliation tests (higgsfield build spec §§5.1, 8.3, 9, 10).
// Real HTTP routes, services, runner and SQLite rows against mocked READ-ONLY provider
// responses. No live provider/key calls, no paid task, no production data. Every unresolved
// path asserts that funds/characters stay held and that nothing silently becomes $0.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-reconcile-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const MP3_FILE = path.join(MEDIA, "voice.mp3");
const H3_OUT = path.join(MEDIA, "h3-out.mp4");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=2", "-f", "mp3", MP3_FILE]);
execFileSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=4",
  "-f", "lavfi", "-i", "sine=f=440:d=4",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT,
]);
const MP3 = fs.readFileSync(MP3_FILE);
const MP4 = fs.readFileSync(H3_OUT);

const MM_KEY = "mm-test-key-0123456789abcd";
const EL_KEY = "el-test-key-0123456789abcd";
const VOICE = "0SpgpJ4D3MpHCiWdyTg3";

// ---------------------------------------------------------------- mocked provider reads

let mmKeys = new Set([MM_KEY]);
let elKeys = new Set([EL_KEY]);
let mmCreateCalls = 0;
let mmQueryCalls = 0;
let ttsCalls = 0;
let historyListCalls = 0;
let historyAudioCalls = 0;
let mmCreateFailPrompt: string | null = null;
let mmQueryError: Error | null = null;
let ttsFailText: string | null = null;
let historyListError: Error | null = null;
let historyAudioError: Error | null = null;
let historyAudioGate: Promise<void> | null = null;
let historyAudioBytes: Buffer = MP3;
let historyItems: any[] = [];
let eventSeq = 0;
const mmTasks = new Map<string, any>();
let mmTaskSeq = 0;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  const u = new URL(url);
  const headers = new Headers(init.headers);
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

  if (u.host === "api.minimax.io") {
    const auth = (headers.get("authorization") ?? "").replace(/^Bearer\s+/, "");
    if (!mmKeys.has(auth)) return json({ type: "error", error: { type: "authorized_error", message: "invalid api key (1004)" } }, 401);
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      mmCreateCalls++;
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
      const prompt = (body.content ?? []).find((c: any) => c.type === "text")?.text ?? "";
      if (mmCreateFailPrompt && prompt.includes(mmCreateFailPrompt)) {
        mmCreateFailPrompt = null;
        throw new TypeError("fetch failed");
      }
      const id = `mmtask_${++mmTaskSeq}`;
      mmTasks.set(id, {
        id,
        model: "MiniMax-H3",
        status: "running",
        created_at: Math.floor(Date.now() / 1000),
        duration: body.duration,
        resolution: body.resolution,
        ratio: body.ratio ?? "16:9",
        task_type: "generation",
        content: { url: "https://cdn.test/h3.mp4" },
        usage: { output_seconds: body.duration, input_seconds: 0, input_image_count: 0 },
      });
      return json({ task_id: id });
    }
    const q = /^\/v2\/query\/video_generation\/([^/]+)$/.exec(u.pathname);
    if (q && method === "GET") {
      mmQueryCalls++;
      if (mmQueryError) throw mmQueryError;
      const task = mmTasks.get(decodeURIComponent(q[1]));
      if (!task) return json({ type: "error", error: { type: "bad_request_error", message: "invalid task_id (2013)" } }, 400);
      return json({ task });
    }
    if (u.pathname === "/v1/files/upload") return new Response(`{"file":{"file_id":1},"base_resp":{"status_code":0}}`, { status: 200 });
    return json({ type: "error", error: { type: "bad_request_error", message: "unmocked minimax route" } }, 400);
  }

  if (u.host === "api.elevenlabs.io") {
    const key = headers.get("xi-api-key") ?? "";
    if (!elKeys.has(key)) return json({ detail: { type: "authentication_error", code: "invalid_api_key", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v1/models") {
      return json([
        { model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 },
      ]);
    }
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: VOICE, name: "Test Voice", category: "premade", labels: {} }], has_more: false });
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      ttsCalls++;
      const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (ttsFailText && String(body.text ?? "").includes(ttsFailText)) {
        ttsFailText = null;
        throw new TypeError("fetch failed");
      }
      return new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg", "request-id": `req_live_${ttsCalls}` } });
    }
    const audioMatch = /^\/v1\/history\/([^/]+)\/audio$/.exec(u.pathname);
    if (audioMatch && method === "GET") {
      historyAudioCalls++;
      if (historyAudioError) throw historyAudioError;
      if (historyAudioGate) await historyAudioGate;
      return new Response(historyAudioBytes, { status: 200, headers: { "content-type": "audio/mpeg" } });
    }
    if (u.pathname === "/v1/history" && method === "GET") {
      historyListCalls++;
      if (historyListError) throw historyListError;
      return json({ history: historyItems, has_more: false, last_history_item_id: null });
    }
    const detail = /^\/v1\/history\/([^/]+)$/.exec(u.pathname);
    if (detail && method === "GET") {
      const id = decodeURIComponent(detail[1]);
      const found = historyItems.find((h) => h.history_item_id === id);
      return found ? json(found) : json({ detail: [{ loc: ["path", "history_item_id"], msg: "Not found", type: "value_error" }] }, 404);
    }
    return json({ detail: { type: "bad_request", code: "unmocked", message: "unmocked elevenlabs route" } }, 400);
  }

  if (u.host === "cdn.test") return new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------- modules + helpers

const db = await import("../src/core/db.js");
const secrets = await import("../src/core/secrets.js");
const settings = await import("../src/core/settings.js");
const jobs = await import("../src/core/jobs.js");
const svc = await import("../src/core/services.js");
const spend = await import("../src/core/spend.js");
const runner = await import("../src/core/runner.js");
const prov = await import("../src/core/provenance.js");
const cost = await import("../src/core/cost.js");
const { app } = await import("../src/server/app.js");

const HOST = "127.0.0.1:4310";
const H = { "x-h3-studio": "1" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.fetch(
    new Request(`http://${HOST}${p}`, {
      method,
      headers: { host: HOST, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { text };
  }
  return { status: res.status, body: json, text };
}

async function waitFor(jobId: string, until: (status: string) => boolean, ms = 30_000) {
  const t0 = Date.now();
  for (;;) {
    const j = jobs.getJob(jobId);
    if (j && until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j?.status}, error ${j?.error})`);
    await sleep(50);
  }
}

async function waitUntil(fn: () => boolean, ms = 15_000, what = "condition") {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(50);
  }
}

function ledgerRow(jobId: string) {
  return (db.getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(jobId) as any) ?? null;
}

function ledgerCount(jobId: string): number {
  return (db.getDb().prepare("SELECT COUNT(*) n FROM ledger WHERE job_id = ?").get(jobId) as { n: number }).n;
}

/** eleven_flash_v2_5 list rate in ELEVENLABS_RATE_V1: 40,000 micro-USD per 1,000 chars. */
function expectedVoiceListUsd(text: string): number {
  return Math.ceil(([...text].length * 40_000) / 1000) / 1_000_000;
}

function expectedVoiceListMicroUsd(text: string): number {
  return Math.ceil(([...text].length * 40_000) / 1000);
}

function events(jobId: string) {
  return db.getDb().prepare("SELECT * FROM reconciliation_events WHERE job_id = ? ORDER BY at, rowid").all(jobId) as any[];
}

function historyFor(job: any, taskId: string, overrides: Record<string, any> = {}) {
  const p = job.params as any;
  return {
    history_item_id: overrides.history_item_id ?? `hist_${++eventSeq}`,
    request_id: taskId,
    date_unix: Math.floor((job.submittedAt ?? job.createdAt) / 1000),
    character_count_change_from: 1000,
    character_count_change_to: 1005,
    voice_id: p.voiceId,
    model_id: p.modelId,
    text: p.text,
    source: "TTS",
    content_type: "audio/mpeg",
    settings: { stability: 0.5, similarity_boost: 0.75 },
    ...overrides,
  };
}

let idemSeq = 0;
async function unknownVoice(text: string) {
  ttsFailText = text;
  const job = await svc.submitVoice({ text, voiceId: VOICE, modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: `rv-${++idemSeq}` });
  await waitFor(job.id, (s) => s === "failed");
  return jobs.getJob(job.id)!;
}

async function unknownGenerate(prompt: string, duration = 4) {
  mmCreateFailPrompt = prompt;
  const job = await svc.submitGenerate({ prompt, mode: "t2va", aspect: "16:9", duration }, { source: "dashboard" }, { idempotencyKey: `rg-${++idemSeq}` });
  await waitFor(job.id, (s) => s === "failed");
  return jobs.getJob(job.id)!;
}

function syntheticJob(provider: "minimax" | "elevenlabs", label: string) {
  const estimate = provider === "minimax" ? cost.estimateH3({ resolution: "768P", outputSeconds: 4 }) : cost.estimateEl(20, 0.08);
  const job = jobs.createJob({
    provider,
    kind: provider === "minimax" ? "h3_generate" : "el_tts",
    lane: provider === "minimax" ? "generate" : "voice",
    label,
    params: provider === "minimax" ? { mode: "t2va", segments: [{ index: 0, durationParam: 4 }] } : { text: "synthetic", characters: 20, modelId: "eleven_flash_v2_5", voiceId: VOICE },
    estimate,
    source: "dashboard",
  });
  jobs.patchJob(job.id, { status: "failed", completedAt: Date.now(), nextRunAt: Date.now() + 3_600_000 });
  return jobs.getJob(job.id)!;
}

before(async () => {
  secrets.setKey("minimax", MM_KEY);
  secrets.setKey("elevenlabs", EL_KEY);
  mmKeys = new Set([MM_KEY]);
  elKeys = new Set([EL_KEY]);
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
  runner.startRunner(100);
});

after(async () => {
  runner.stopRunner();
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- MiniMax read verification

test("MiniMax: a new task ID cannot prove original content; model/window/duration/type/account mismatches are explicit and funds stay held", async () => {
  const job = await unknownGenerate("Reconcile metadata only.", 4);
  const attemptBefore = prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!;
  assert.equal(attemptBefore.state, "unknown");
  const creates = mmCreateCalls;
  const nowSec = Math.floor(Date.now() / 1000);

  const base = (id: string, over: Record<string, any> = {}) => {
    const task = {
      id,
      model: "MiniMax-H3",
      status: "succeeded",
      created_at: nowSec,
      duration: 4,
      resolution: "768P",
      ratio: "16:9",
      task_type: "generation",
      content: { url: "https://cdn.test/should-not-be-persisted.mp4" },
      usage: { output_seconds: 4, input_seconds: 0, input_image_count: 0 },
      ...over,
    };
    mmTasks.set(id, task);
    return task;
  };
  const reconcile = (id: string) => call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: id }, H);

  base("mm_meta_only");
  let r = await reconcile("mm_meta_only");
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "unverifiable_content");
  assert.equal(r.body.result.matched, false);
  assert.match(r.body.result.reason, /content cannot be proven|original content/i);
  assert.equal(r.body.result.evidence.model.verified, true);
  assert.equal(r.body.result.evidence.creationWindow.verified, true);
  assert.equal(r.body.result.evidence.duration.verified, true);
  assert.equal(r.body.result.evidence.content.verified, false);
  assert.doesNotMatch(r.text, /should-not-be-persisted|cdn\.test|Bearer|mm-test-key/i);
  assert.equal(jobs.getJob(job.id)!.providerTaskId, null, "nothing was attached");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  assert.equal(ledgerRow(job.id), null, "unknown never becomes $0 automatically");

  base("mm_wrong_model", { model: "MiniMax-H3-Pro" });
  r = await reconcile("mm_wrong_model");
  assert.equal(r.body.result.outcome, "mismatch_model");

  base("mm_wrong_type", { task_type: "regeneration" });
  r = await reconcile("mm_wrong_type");
  assert.equal(r.body.result.outcome, "mismatch_task_type");

  base("mm_old_window", { created_at: nowSec - 10 * 24 * 3600 });
  r = await reconcile("mm_old_window");
  assert.equal(r.body.result.outcome, "mismatch_window");

  base("mm_wrong_duration", { duration: 5 });
  r = await reconcile("mm_wrong_duration");
  assert.equal(r.body.result.outcome, "mismatch_duration");

  base("mm_missing_model", { model: undefined });
  r = await reconcile("mm_missing_model");
  assert.equal(r.body.result.outcome, "unverifiable_metadata");

  mmQueryError = new TypeError("fetch failed");
  r = await reconcile("mm_network");
  mmQueryError = null;
  assert.equal(r.body.result.outcome, "network_unverified");
  assert.match(r.body.result.reason, /remain held|funds remain held|retry later/i);

  // A provider task ID already attached to another job is never re-attached.
  const other = syntheticJob("minimax", "already has mm task");
  prov.recordProviderTaskCost({
    jobId: other.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: "generate",
    state: "unknown",
    evidence: "unknown",
    providerTaskId: "mm_meta_only",
  });
  r = await reconcile("mm_meta_only");
  assert.equal(r.body.result.outcome, "reused_task_id");
  assert.match(r.body.result.reason, new RegExp(other.id));

  assert.equal(mmCreateCalls, creates, "verification never created a paid task");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  assert.equal(ledgerRow(job.id), null);
  const listed = (await call("GET", "/api/reconciliation/unresolved")).body.jobs.find((j: any) => j.jobId === job.id);
  assert.ok(listed, "unresolved job is listed for the operator UI");
  assert.equal(listed.provider, "minimax");
  assert.equal(listed.model, "MiniMax-H3");
  assert.equal(listed.requestedDurationS, 4);
  assert.equal(listed.knownChargeUsd, 0);
  assert.equal(listed.reservedUsd, 0.32);
  assert.equal(listed.inputCharactersHeld, 0);
  assert.equal(listed.state, "unknown");
  assert.equal(listed.canReconcile, true);
  assert.equal(listed.canManualZero, true);
  assert.deepEqual(listed.attachedTaskIds, []);
  for (const ev of events(job.id)) {
    assert.doesNotMatch(ev.evidence_json ?? "", /cdn\.test|https?:\/\//i, "no signed URLs in audit evidence");
    assert.doesNotMatch(ev.evidence_json ?? "", /mm-test-key|Bearer/i, "no keys in audit evidence");
  }
});

// ---------------------------------------------------------------- ElevenLabs valid match

test("successful provisional voice reconciles its accounting and keeps a usable output", async () => {
  historyItems = [];
  const text = "A successful voice with delayed billing evidence.";
  const submitted = await svc.submitVoice({ text, voiceId: VOICE, modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: `rv-${++idemSeq}` });
  const done = await waitFor(submitted.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  await waitUntil(() => prov.getProviderTaskCosts(done.id)[0]?.state === "terminal");
  const before = jobs.getJob(done.id)!;
  assert.equal(before.actual?.provisional, true);
  assert.equal(ledgerRow(done.id), null);
  assert.equal(prov.getBudgetReservation(done.id)!.state, "open");
  const original = before.outputs.find((o) => o.kind === "audio")!;
  const originalBytes = fs.readFileSync(original.path);
  const taskId = before.providerMeta!.requestId as string;
  assert.ok(taskId);
  historyItems = [historyFor(before, taskId)];
  const ttsBefore = ttsCalls;

  const r = await call("POST", `/api/jobs/${done.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "recovered");
  const recovered = jobs.getJob(done.id)!;
  assert.equal(recovered.status, "succeeded");
  assert.equal(recovered.actual?.provisional, false);
  assert.equal(recovered.actualUsd, expectedVoiceListUsd(text));
  assert.equal(ledgerCount(done.id), 1);
  assert.equal(ledgerRow(done.id).amount_usd, expectedVoiceListUsd(text));
  assert.equal(prov.getBudgetReservation(done.id)!.state, "released");
  assert.equal(prov.getProviderTaskCosts(done.id)[0].evidence, "usage");
  const output = recovered.outputs.find((o) => o.kind === "audio")!;
  assert.deepEqual(fs.readFileSync(output.path), originalBytes);
  assert.equal(ttsCalls, ttsBefore, "reconciliation must not submit another paid TTS request");
});

test("matching voice history with invalid credit counters remains provisional and reserved", async () => {
  const invalid = [
    { name: "undefined", from: undefined, to: undefined },
    { name: "null", from: null, to: null },
    { name: "string", from: "1000", to: "1005" },
    { name: "decreasing", from: 1005, to: 1000 },
    { name: "negative", from: -5, to: 5 },
    { name: "nonfinite_delta", from: -Number.MAX_VALUE, to: Number.MAX_VALUE },
    { name: "fractional_equal_delta", from: 10.5, to: 15.5 },
    { name: "fractional_delta", from: 10, to: 15.5 },
    { name: "unsafe_from", from: Number.MAX_SAFE_INTEGER + 1, to: Number.MAX_SAFE_INTEGER + 1 },
    { name: "unsafe_to", from: Number.MAX_SAFE_INTEGER, to: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const { name, from, to } of invalid) {
    const job = await unknownVoice(`Invalid history usage counters: ${name}.`);
    const taskId = `req_invalid_counters_${name}`;
    historyItems = [historyFor(job, taskId, { character_count_change_from: from, character_count_change_to: to })];
    const result = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    assert.equal(result.status, 200, result.text);
    assert.equal(result.body.result.outcome, "recovered");
    assert.equal(result.body.result.evidence.usage.credits, null);
    const done = jobs.getJob(job.id)!;
    assert.equal(done.status, "succeeded");
    assert.equal(done.actual?.provisional, true, `${name} counters are not confirmed usage`);
    assert.equal(ledgerRow(job.id), null, "identity proof alone must not create a confirmed ledger row");
    const reservation = prov.getBudgetReservation(job.id)!;
    assert.equal(reservation.state, "open");
    assert.notEqual(reservation.characterState, "released");
    assert.notEqual(prov.getProviderTaskCosts(job.id)[0].evidence, "usage");
  }
});

test("reconcile leaves an expired submitting lease intact for the orphan sweep", async () => {
  runner.stopRunner();
  try {
    const job = syntheticJob("elevenlabs", "expired submission");
    const expired = Date.now() - 10_000;
    db.getDb().prepare("UPDATE jobs SET status = 'submitting', lease_owner = ?, lease_until = ? WHERE id = ?").run("crashed-worker", expired, job.id);
    prov.recordProviderTaskCost({ jobId: job.id, segmentIndex: 1, attemptIndex: 1, operation: "voice", state: "submitting", evidence: "unknown" });
    const r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: "req_expired" }, H);
    assert.equal(r.status, 409, r.text);
    assert.equal(r.body.code, "JOB_RUNNING");
    const beforeSweep = db.getDb().prepare("SELECT status, lease_owner, lease_until FROM jobs WHERE id = ?").get(job.id) as any;
    assert.deepEqual({ ...beforeSweep }, { status: "submitting", lease_owner: "crashed-worker", lease_until: expired });
    jobs.claimRunnable("test-orphan-sweep", 60_000, 0);
    assert.equal(jobs.getJob(job.id)!.status, "failed");
    assert.equal(prov.getProviderTaskCosts(job.id)[0].state, "unknown");
  } finally {
    runner.startRunner(100);
  }
});

test("provisional recovery followed by confirmed history records both accounting events", async () => {
  const job = await unknownVoice("Provisional history receives a later verified credit delta.");
  const taskId = "req_provisional_then_confirmed";
  const item = historyFor(job, taskId, { character_count_change_from: null, character_count_change_to: null });
  historyItems = [item];
  const first = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(first.status, 200, first.text);
  assert.equal(jobs.getJob(job.id)!.actual?.provisional, true);
  assert.equal(ledgerRow(job.id), null);
  const published = jobs.getJob(job.id)!.outputs.find((o) => o.kind === "audio")!;
  historyItems = [{ ...item, character_count_change_from: 1000, character_count_change_to: 1005 }];
  const second = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(second.status, 200, second.text);
  assert.equal(jobs.getJob(job.id)!.actual?.provisional, false);
  assert.equal(jobs.getJob(job.id)!.outputs.find((o) => o.kind === "audio")!.path, published.path);
  assert.equal(ledgerCount(job.id), 1);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  const recoveryEvents = events(job.id).filter((e) => e.kind === "recovery");
  assert.deepEqual(recoveryEvents.map((e) => e.outcome), ["recovered_provisional", "recovered"]);
  assert.equal(recoveryEvents[0].amount_released_microusd, 0);
  assert.ok(recoveryEvents[1].amount_released_microusd > 0);
});

test("invalid existing succeeded audio is replaced only after history audio validates", async () => {
  const job = await unknownVoice("A corrupt existing output must not authorize settlement.");
  const taskId = "req_invalid_existing_audio";
  historyItems = [historyFor(job, taskId)];
  const dir = path.join(process.env.H3_STUDIO_DATA_DIR!, "jobs", job.id);
  fs.mkdirSync(dir, { recursive: true });
  const existing = path.join(dir, "invalid-existing.mp3");
  fs.writeFileSync(existing, "not audio");
  jobs.patchJob(job.id, { status: "succeeded", outputs: [{ path: existing, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: 9, durationS: 0, role: "main" }] });
  historyAudioBytes = Buffer.from("also not audio");
  try {
    const failed = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    assert.equal(failed.status, 200, failed.text);
    assert.equal(failed.body.result.outcome, "recovery_failed");
    assert.equal(ledgerRow(job.id), null);
    assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
    assert.equal(fs.readFileSync(existing, "utf8"), "not audio");
  } finally {
    historyAudioBytes = MP3;
  }
  const recovered = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(recovered.body.result.outcome, "recovered");
  const output = jobs.getJob(job.id)!.outputs.find((o) => o.kind === "audio")!;
  assert.notEqual(output.path, existing);
  assert.deepEqual(fs.readFileSync(output.path), MP3);
  assert.equal(ledgerCount(job.id), 1);
});

test("successful provisional voice settles from history even when audio download is unavailable", async () => {
  historyItems = [];
  const text = "The existing voice remains when history audio is unavailable.";
  const submitted = await svc.submitVoice({ text, voiceId: VOICE, modelTier: "fast" }, { source: "dashboard" }, { idempotencyKey: `rv-${++idemSeq}` });
  const done = await waitFor(submitted.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  await waitUntil(() => prov.getProviderTaskCosts(done.id)[0]?.state === "terminal");
  const before = jobs.getJob(done.id)!;
  assert.equal(before.actual?.provisional, true);
  assert.equal(ledgerRow(done.id), null);
  const original = before.outputs.find((o) => o.kind === "audio")!;
  const originalBytes = fs.readFileSync(original.path);
  const taskId = before.providerMeta!.requestId as string;
  historyItems = [historyFor(before, taskId)];
  const ttsBefore = ttsCalls;
  historyAudioError = new Error("History audio temporarily unavailable");
  try {
    const r = await call("POST", `/api/jobs/${done.id}/reconcile`, { providerTaskId: taskId }, H);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.result.outcome, "recovered");
  } finally {
    historyAudioError = null;
  }
  const recovered = jobs.getJob(done.id)!;
  assert.equal(recovered.status, "succeeded");
  assert.equal(recovered.actual?.provisional, false);
  assert.equal(recovered.actualUsd, expectedVoiceListUsd(text));
  assert.equal(ledgerCount(done.id), 1);
  assert.equal(ledgerRow(done.id).amount_usd, expectedVoiceListUsd(text));
  assert.equal(prov.getBudgetReservation(done.id)!.state, "released");
  assert.equal(prov.getProviderTaskCosts(done.id)[0].evidence, "usage");
  const output = recovered.outputs.find((o) => o.kind === "audio")!;
  assert.equal(output.path, original.path);
  assert.deepEqual(fs.readFileSync(output.path), originalBytes);
  assert.equal(ttsCalls, ttsBefore);
});

test("concurrent recovery of the same voice cannot overwrite the published output or settle twice", async () => {
  const job = await unknownVoice("Concurrent recovery output must be safe.");
  const taskId = "req_same_job_race";
  historyItems = [historyFor(job, taskId)];
  let release!: () => void;
  historyAudioGate = new Promise<void>((resolve) => { release = resolve; });
  const readsBefore = historyAudioCalls;
  const ttsBefore = ttsCalls;
  let first: ReturnType<typeof call> | undefined;
  let second: ReturnType<typeof call> | undefined;
  try {
    first = call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    await waitUntil(() => historyAudioCalls === readsBefore + 1, 15_000, "first recovery download");
    second = call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    await sleep(150);
    assert.equal(historyAudioCalls, readsBefore + 1, "only one recovery can download while another owns the job");
  } finally {
    historyAudioGate = null;
    release();
  }
  const results = await Promise.all([first!, second!]);
  assert.equal(results.filter((r) => r.status === 200 && r.body.result?.outcome === "recovered").length, 1);
  const recovered = jobs.getJob(job.id)!;
  assert.equal(recovered.status, "succeeded");
  const output = recovered.outputs.find((o) => o.kind === "audio")!;
  assert.deepEqual(fs.readFileSync(output.path), MP3);
  assert.equal(ledgerCount(job.id), 1);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.equal(ttsCalls, ttsBefore);
});

test("invalid history audio never replaces an existing output and a later valid recovery succeeds", async () => {
  const job = await unknownVoice("Do not overwrite published audio on a failed recovery.");
  const taskId = "req_invalid_recovery_audio";
  historyItems = [historyFor(job, taskId)];
  const dir = path.join(process.env.H3_STUDIO_DATA_DIR!, "jobs", job.id);
  fs.mkdirSync(dir, { recursive: true });
  const existing = path.join(dir, "voice.mp3");
  fs.writeFileSync(existing, MP3);
  const output = { path: existing, name: "voice.mp3", kind: "audio" as const, mime: "audio/mpeg", bytes: MP3.length, durationS: 2, role: "main" as const };
  jobs.patchJob(job.id, { outputs: [output] });
  const ttsBefore = ttsCalls;
  historyAudioBytes = Buffer.from("this is not audio");
  try {
    const failed = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    assert.equal(failed.status, 200, failed.text);
    assert.equal(failed.body.result.outcome, "recovery_failed");
    assert.deepEqual(fs.readFileSync(existing), MP3, "failed validation must not modify an existing output");
    assert.deepEqual(jobs.getJob(job.id)!.outputs, [output]);
    assert.equal(ledgerRow(job.id), null);
    assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  } finally {
    historyAudioBytes = MP3;
  }

  const recovered = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(recovered.body.result.outcome, "recovered");
  assert.deepEqual(fs.readFileSync(existing), MP3, "successful publication must not overwrite the earlier output");
  const final = jobs.getJob(job.id)!;
  assert.equal(final.status, "succeeded");
  assert.deepEqual(fs.readFileSync(final.outputs.find((o) => o.kind === "audio")!.path), MP3);
  assert.equal(ledgerCount(job.id), 1);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.equal(ttsCalls, ttsBefore, "both attempts use read-only provider calls");
});

test("recovery rejects truncated audio even when ffprobe reports an audio stream", async () => {
  const truncated = MP3.subarray(0, 500);
  const fixture = path.join(MEDIA, "truncated.mp3");
  fs.writeFileSync(fixture, truncated);
  const probeResult = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", fixture], { encoding: "utf8" }));
  assert.ok(probeResult.streams.some((stream: any) => stream.codec_type === "audio"), "fixture has an audio stream header");

  const job = await unknownVoice("Reject the truncated history download.");
  const taskId = "req_truncated_history";
  historyItems = [historyFor(job, taskId)];
  historyAudioBytes = truncated;
  try {
    const result = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    assert.equal(result.status, 200, result.text);
    assert.equal(result.body.result.outcome, "recovery_failed");
    assert.equal(jobs.getJob(job.id)!.status, "failed");
    assert.equal(ledgerRow(job.id), null);
    assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  } finally { historyAudioBytes = MP3; }

  const existingJob = await unknownVoice("Replace a truncated existing voice output.");
  const existingTask = "req_truncated_existing";
  historyItems = [historyFor(existingJob, existingTask)];
  const existing = path.join(MEDIA, "existing-truncated.mp3");
  fs.writeFileSync(existing, truncated);
  jobs.patchJob(existingJob.id, { status: "succeeded", outputs: [{ path: existing, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: truncated.length, durationS: 2, role: "main" }] });
  const readsBefore = historyAudioCalls;
  const result = await call("POST", `/api/jobs/${existingJob.id}/reconcile`, { providerTaskId: existingTask }, H);
  assert.equal(result.status, 200, result.text);
  assert.equal(result.body.result.outcome, "recovered");
  assert.equal(historyAudioCalls, readsBefore + 1, "corrupt existing audio must be downloaded again");
  const output = jobs.getJob(existingJob.id)!.outputs.find((o) => o.kind === "audio")!;
  assert.notEqual(output.path, existing);
  assert.deepEqual(fs.readFileSync(output.path), MP3);
  assert.deepEqual(fs.readFileSync(existing), truncated);
});

test("ElevenLabs: official history text/model/voice/window proves the request; audio is recovered read-only, settles once and makes no new TTS request", async () => {
  const job = await unknownVoice("Recover this exact line.");
  const taskId = "req_recover_official";
  historyItems = [historyFor(job, taskId)];
  const ttsBefore = ttsCalls;
  const audiobefore = historyAudioCalls;

  const r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "recovered");
  assert.equal(r.body.result.matched, true);
  assert.match(r.body.result.reason, /matched|verified/i);
  assert.doesNotMatch(r.text, /cdn\.test|signed|X-Amz|token=|xi-api-key|Bearer/i, "no signed provider URL or key in the response/evidence");
  assert.equal(ttsCalls, ttsBefore, "no new TTS request");
  assert.equal(historyAudioCalls, audiobefore + 1, "one documented read-only audio download");

  const done = jobs.getJob(job.id)!;
  assert.equal(done.status, "succeeded");
  assert.ok(done.outputs.some((o) => o.name === "voice.mp3" && fs.existsSync(o.path)));
  assert.equal(done.providerTaskId, taskId);
  const expectedList = expectedVoiceListUsd((job.params as any).text);
  assert.equal(done.actualUsd, expectedList, "model-specific list price from frozen raw chars, not reported credits");
  const row = ledgerRow(job.id);
  assert.equal(row.amount_usd, expectedList);
  assert.equal(row.units_kind, "characters");
  assert.equal(row.units, [...(job.params as any).text].length, "raw input characters remain on the ledger");
  assert.equal(row.rate_version, "elevenlabs-api-list-2026-10-24");
  assert.equal(row.evidence_state, "usage_calculated");
  assert.match(row.basis, /list price|history/i);
  const attribution = JSON.parse(row.attribution_json);
  assert.equal(attribution.listCostMicroUsd, expectedVoiceListMicroUsd((job.params as any).text));
  assert.equal(attribution.submittedInputCharacters, [...(job.params as any).text].length);
  assert.equal(attribution.reportedConsumption.creditsCharged, 5);
  // Normal admission now captures the effective-plan basis with the job (Settings 0.08 →
  // 80,000 micro-USD/1k), so the optional estimate is exactly ceil(24 × 80,000/1000) = 1,920;
  // it is still never the settled amount and never derived from current Settings at recovery.
  assert.equal(attribution.effectivePlanEstimateMicroUsd, 1_920, "captured-at-admission plan basis on this job");
  assert.equal(row.attribution_json.includes("settings"), false);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  const attempt = prov.getProviderTaskCosts(job.id)[0];
  assert.equal(attempt.state, "terminal");
  assert.equal(attempt.evidence, "usage");
  assert.equal(attempt.providerTaskId, taskId);
  assert.equal((done.providerMeta as any).creditsCharged, 5, "reported credits remain usage evidence");
  assert.equal((done.providerMeta as any).pricingBasis, "captured_list");
  assert.ok(events(job.id).some((e) => e.kind === "recovery" && e.outcome === "recovered"));
  assert.ok(!(await call("GET", "/api/reconciliation/unresolved")).body.jobs.some((j: any) => j.jobId === job.id));
});

test("voice recovery keeps the frozen list rate/raw chars when Settings changes and reports provider credits separately", async () => {
  const text = "Frozen list price, not current settings.";
  const job = await unknownVoice(text);
  const raw = [...text].length;
  // Optional captured effective-plan basis, explicitly frozen with the job. Never Settings.
  jobs.patchJob(job.id, { params: { ...job.params, capturedEffectivePlanRatePer1kCharsMicroUsd: 80_000 } });
  const originalRate = settings.getSettings().elRatePer1kChars;
  settings.updateSettings({ elRatePer1kChars: 0.5 });
  historyItems = [historyFor(job, "req_frozen_list", { character_count_change_from: 1000, character_count_change_to: 1009 })];
  const ttsBefore = ttsCalls;
  try {
    const r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: "req_frozen_list" }, H);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.result.outcome, "recovered");
  } finally {
    settings.updateSettings({ elRatePer1kChars: originalRate });
  }
  assert.equal(ttsCalls, ttsBefore, "no extra TTS");

  const expectedListMicro = expectedVoiceListMicroUsd(text);
  const expectedPlanMicro = Math.ceil((raw * 80_000) / 1000);
  const done = jobs.getJob(job.id)!;
  assert.equal(done.actualUsd, expectedListMicro / 1_000_000, "frozen list cost, not current $0.5/1k");
  assert.notEqual(done.actualUsd, +(9 * 0.5 / 1000).toFixed(5), "reported credits never become money");
  const row = ledgerRow(job.id);
  assert.equal(row.amount_usd, expectedListMicro / 1_000_000);
  assert.equal(row.units, raw);
  assert.equal(row.rate_version, "elevenlabs-api-list-2026-10-24");
  assert.equal(row.evidence_state, "usage_calculated");
  const attr = JSON.parse(row.attribution_json);
  assert.equal(attr.listCostMicroUsd, expectedListMicro);
  assert.equal(attr.submittedInputCharacters, raw);
  assert.equal(attr.reportedConsumption.creditsCharged, 9);
  assert.equal(attr.reportedConsumption.characterCountChangeFrom, 1000);
  assert.equal(attr.reportedConsumption.characterCountChangeTo, 1009);
  assert.equal(attr.effectivePlanEstimateMicroUsd, expectedPlanMicro, "captured effective-plan basis used for the optional estimate");
  assert.equal((done.actual as any).effectivePlanEstimateUsd, expectedPlanMicro / 1_000_000);
  assert.equal((done.providerMeta as any).creditsCharged, 9);
  assert.equal((done.providerMeta as any).listCostMicroUsd, expectedListMicro);
});

test("legacy voice recovery without captured pricing never invents current-Settings money or a $0 charge", async () => {
  const job = await unknownVoice("Legacy pricing stays unknown.");
  db.getDb().prepare("DELETE FROM job_provenance WHERE job_id = ?").run(job.id);
  // Integrated base: I07B admission also freezes the rate snapshot into job params, so a true
  // pre-I07B legacy row has neither provenance nor params.costRateSnapshot. Strip both before
  // recovery; a job with either capture must settle at its captured list price instead.
  const legacyParams = { ...(job.params as Record<string, unknown>) };
  delete legacyParams.costRateSnapshot;
  db.getDb().prepare("UPDATE jobs SET params = ? WHERE id = ?").run(JSON.stringify(legacyParams), job.id);
  const legacyJob = jobs.getJob(job.id)!;
  historyItems = [historyFor(legacyJob, "req_legacy_pricing")];
  const reservationBefore = prov.getBudgetReservation(job.id)!;
  const exposureBefore = spend.providerExposure("elevenlabs");
  const ttsBefore = ttsCalls;

  const r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: "req_legacy_pricing" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "recovered");
  assert.match(r.body.result.reason, /captured pricing|could not be established/i);

  const done = jobs.getJob(job.id)!;
  assert.equal(done.status, "succeeded");
  assert.ok(done.outputs.some((o) => o.name === "voice.mp3" && fs.existsSync(o.path)));
  assert.equal(done.actualUsd, null, "no invented money and no current Settings price");
  assert.equal(ledgerRow(job.id), null, "no $0 ledger row");
  assert.match((done.actual as any).basis, /No captured ElevenLabs rate snapshot exists/i);
  assert.equal((done.providerMeta as any).pricingBasis, "legacy_unavailable");
  const reservation = prov.getBudgetReservation(job.id)!;
  assert.equal(reservation.state, "open");
  assert.equal(reservation.remainingMicroUsd, reservationBefore.remainingMicroUsd, "reservation remains held");
  assert.equal(reservation.characterState, "submitted");
  const exposureAfter = spend.providerExposure("elevenlabs");
  assert.equal(exposureAfter.totalChars, exposureBefore.totalChars, "raw characters remain counted");
  assert.equal(prov.getProviderTaskCosts(job.id)[0].evidence, "unknown");
  assert.equal(ttsCalls, ttsBefore, "no extra TTS");
  const listed = (await call("GET", "/api/reconciliation/unresolved")).body.jobs.find((j: any) => j.jobId === job.id);
  assert.ok(listed);
  assert.equal(listed.canManualZero, true);
});

test("an existing known voice charge is preserved with one ledger row and no extra TTS", async () => {
  const text = "Known partial voice charge.";
  const job = await unknownVoice(text);
  const raw = [...text].length;
  spend.recordSpend(job, 0.0001, { kind: "characters", value: raw }, "Synthetic known partial voice charge");
  const before = ledgerRow(job.id);
  const reservationBefore = prov.getBudgetReservation(job.id)!;
  historyItems = [historyFor(job, "req_partial_voice")];
  const ttsBefore = ttsCalls;

  const r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: "req_partial_voice" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "recovered");
  assert.equal(ttsCalls, ttsBefore, "no extra TTS");
  assert.equal(ledgerCount(job.id), 1, "no duplicated ledger row");
  const after = ledgerRow(job.id);
  assert.equal(after.amount_usd, before.amount_usd, "known charge unchanged");
  assert.equal(after.amount_usd, 0.0001);
  assert.equal(jobs.getJob(job.id)!.actualUsd, 0.0001, "known charge remains the job's known charge");
  const reservation = prov.getBudgetReservation(job.id)!;
  assert.equal(reservation.state, "open", "verified list price above the known charge leaves a residual held");
  assert.equal(reservation.remainingMicroUsd, reservationBefore.remainingMicroUsd);
  const attempt = prov.getProviderTaskCosts(job.id)[0];
  assert.equal(attempt.evidence, "usage");
  assert.equal(attempt.calculatedMicroUsd, 100, "0.0001 USD = 100 micro-USD remains the known charge");
  const recovery = events(job.id).find((e) => e.kind === "recovery")!;
  assert.equal(recovery.known_charge_microusd, 100);
  assert.equal(recovery.amount_released_microusd, 0);
});

// ---------------------------------------------------------------- ElevenLabs mismatches

test("ElevenLabs: wrong/missing content, model, voice, window, multiple matches and network reads leave the job unresolved with characters held", async () => {
  const job = await unknownVoice("Mismatch cases must not attach.");
  const taskId = "req_mismatch_cases";
  const ttsBefore = ttsCalls;
  const reconcile = (id = taskId) => call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: id }, H);
  const assertHeld = (label: string) => {
    const j = jobs.getJob(job.id)!;
    assert.equal(j.status, "failed", label);
    assert.equal(prov.getBudgetReservation(job.id)!.state, "open", `${label}: reservation held`);
    assert.equal(prov.getBudgetReservation(job.id)!.characterState, "reserved", `${label}: characters held`);
    assert.equal(ledgerRow(job.id), null, `${label}: no automatic $0`);
    assert.equal(ttsCalls, ttsBefore, `${label}: no new TTS`);
  };

  historyItems = [historyFor(job, taskId, { text: "different frozen line" })];
  let r = await reconcile();
  assert.equal(r.body.result.outcome, "mismatch_text");
  assertHeld("wrong text");

  historyItems = [historyFor(job, taskId, { text: null })];
  r = await reconcile();
  assert.equal(r.body.result.outcome, "unverifiable_content");
  assertHeld("missing text");

  historyItems = [historyFor(job, taskId, { model_id: "eleven_flash_v2" })];
  r = await reconcile();
  assert.equal(r.body.result.outcome, "mismatch_model");
  assertHeld("wrong model");

  historyItems = [historyFor(job, taskId, { voice_id: "another_voice_id" })];
  r = await reconcile();
  assert.equal(r.body.result.outcome, "mismatch_voice");
  assertHeld("wrong voice");

  historyItems = [historyFor(job, taskId, { date_unix: Math.floor(job.createdAt / 1000) - 10 * 24 * 3600 })];
  r = await reconcile();
  assert.equal(r.body.result.outcome, "mismatch_window");
  assertHeld("wrong window");

  historyItems = [historyFor(job, taskId, { history_item_id: "hist_one" }), historyFor(job, taskId, { history_item_id: "hist_two" })];
  r = await reconcile();
  assert.equal(r.body.result.outcome, "multiple_match");
  assertHeld("multiple match");

  historyItems = [];
  historyListError = new TypeError("fetch failed");
  r = await reconcile();
  historyListError = null;
  assert.equal(r.body.result.outcome, "network_unverified");
  assert.match(r.body.result.reason, /held|retry later/i);
  assertHeld("network");

  historyItems = [];
  r = await reconcile();
  assert.equal(r.body.result.outcome, "not_found");
  assertHeld("not found");

  // Same job, but the persisted connection generation no longer matches Settings.
  const p = jobs.getJob(job.id)!.params as any;
  jobs.patchJob(job.id, { params: { ...p, providerConnectionGeneration: "conn_other_account" } });
  historyItems = [historyFor(jobs.getJob(job.id)!, taskId)];
  r = await reconcile();
  assert.equal(r.body.result.outcome, "mismatch_account");
  assertHeld("account changed");
});

// ---------------------------------------------------------------- reuse / race

test("reused task IDs and racing attaches never double-apply; exactly one recovery and one ledger row", async () => {
  const a = await unknownVoice("Race the same provider request.");
  const taskId = "req_race_shared";
  historyItems = [historyFor(a, taskId)];
  const itemA = historyItems[0];
  const first = await call("POST", `/api/jobs/${a.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.result.outcome, "recovered");

  const b = await unknownVoice("Race the same provider request.");
  historyItems = [historyFor(b, taskId)];
  const reused = await call("POST", `/api/jobs/${b.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(reused.status, 200, reused.text);
  assert.equal(reused.body.result.outcome, "reused_task_id");
  assert.equal(ledgerRow(b.id), null);
  assert.equal(prov.getBudgetReservation(b.id)!.state, "open");

  // The same history item supplied by its history_item_id (instead of its request_id) is still
  // recognized as already attached to job A; no second recovery/double charge.
  historyItems = [itemA];
  const crossId = await call("POST", `/api/jobs/${b.id}/reconcile`, { providerTaskId: itemA.history_item_id }, H);
  assert.equal(crossId.status, 409, crossId.text);
  assert.equal(crossId.body.code, "NOT_UNRESOLVED");
  assert.equal(ledgerRow(b.id), null);
  assert.equal(prov.getBudgetReservation(b.id)!.state, "open");

  const c = await unknownVoice("Racing attach text.");
  const d = await unknownVoice("Racing attach text.");
  const raceTask = "req_race_pair";
  historyItems = [historyFor(c, raceTask)];
  const [rc, rd] = await Promise.all([
    call("POST", `/api/jobs/${c.id}/reconcile`, { providerTaskId: raceTask }, H),
    call("POST", `/api/jobs/${d.id}/reconcile`, { providerTaskId: raceTask }, H),
  ]);
  const ok = [rc, rd].filter((r) => r.status === 200 && r.body.result?.matched);
  assert.equal(ok.length, 1, `exactly one racing attach should win (${rc.status}/${rc.body.result?.outcome}, ${rd.status}/${rd.body.result?.outcome})`);
  const cLedger = ledgerRow(c.id);
  const dLedger = ledgerRow(d.id);
  assert.equal([cLedger, dLedger].filter(Boolean).length, 1, "exactly one ledger row across the racing jobs");
  assert.equal((cLedger ?? dLedger).amount_usd, expectedVoiceListUsd((c.params as any).text));
  const losing = cLedger ? d : c;
  assert.equal(jobs.getJob(losing.id)!.status, "failed");
  assert.equal(prov.getBudgetReservation(losing.id)!.state, "open");
  assert.equal(prov.getBudgetReservation(losing.id)!.characterState, "reserved");
});

// ---------------------------------------------------------------- verified but download fails

test("verified voice history with a failed audio download keeps funds/characters held; a later retry recovers without TTS", async () => {
  const job = await unknownVoice("Download retry line.");
  const taskId = "req_download_retry";
  historyItems = [historyFor(job, taskId)];
  const ttsBefore = ttsCalls;

  historyAudioError = new TypeError("fetch failed");
  let r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  historyAudioError = null;
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "recovery_failed");
  assert.equal(r.body.result.matched, true);
  assert.equal(jobs.getJob(job.id)!.status, "failed");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  assert.equal(prov.getBudgetReservation(job.id)!.remainingMicroUsd, 800, "held estimate unchanged: 20 raw chars × the Flash list rate (40000 µUSD/1k), the §8.1 quote/reservation basis");
  assert.equal(ledgerRow(job.id), null);
  assert.equal(ttsCalls, ttsBefore);
  assert.ok(events(job.id).some((e) => e.kind === "recovery" && e.outcome === "recovery_failed"));

  r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "recovered");
  assert.equal(jobs.getJob(job.id)!.status, "succeeded");
  assert.equal(ledgerRow(job.id).amount_usd, expectedVoiceListUsd((job.params as any).text));
  assert.equal(ttsCalls, ttsBefore, "recovery never calls TTS");
});

test("voice recovery preserves a prior operator no-charge closure and character exposure", async () => {
  for (const validUsage of [true, false]) {
    const job = await unknownVoice(`Closed voice recovery, valid usage ${validUsage}.`);
    const taskId = `req_closed_voice_${validUsage}`;
    historyItems = [historyFor(job, taskId, validUsage ? {} : { character_count_change_from: 10.5, character_count_change_to: 15.5 })];
    const close = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Provider recorded no charge.", billingReference: `EL-CLOSE-${validUsage}` }, H);
    assert.equal(close.status, 200, close.text);
    const before = prov.getBudgetReservation(job.id)!;
    const exposureBefore = spend.providerExposure("elevenlabs").totalChars;
    const actualBefore = jobs.getJob(job.id)!.actual;
    const response = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.result.outcome, "recovered");
    assert.equal(jobs.getJob(job.id)!.status, "succeeded");
    assert.deepEqual(jobs.getJob(job.id)!.actual, actualBefore);
    assert.equal(ledgerRow(job.id), null);
    const after = prov.getBudgetReservation(job.id)!;
    assert.equal(after.remainingMicroUsd, 0);
    assert.equal(after.state, "open");
    assert.equal(after.inputCharacters, before.inputCharacters);
    assert.notEqual(after.characterState, "released");
    assert.equal(spend.providerExposure("elevenlabs").totalChars, exposureBefore);
    assert.equal(prov.getProviderTaskCosts(job.id)[0].evidence, "unknown");
    assert.equal(events(job.id).find((e) => e.kind === "recovery")!.characters_released, 0);
  }
});

test("voice recovery after manual closure preserves an existing known charge", async () => {
  const job = await unknownVoice("Preserve the known charge and closed residual.");
  const raw = [...(job.params as any).text].length;
  spend.recordSpend(job, 0.0001, { kind: "characters", value: raw }, "Known partial provider charge");
  const existingLedger = ledgerRow(job.id);
  const actualBefore = jobs.getJob(job.id)!.actual;
  const actualUsdBefore = jobs.getJob(job.id)!.actualUsd;
  const close = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Residual has no charge.", billingReference: "EL-CLOSE-PARTIAL" }, H);
  assert.equal(close.status, 200, close.text);
  const exposureBefore = spend.providerExposure("elevenlabs").totalChars;
  const taskId = "req_close_partial";
  historyItems = [historyFor(job, taskId)];
  const recovery = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(recovery.status, 200, recovery.text);
  assert.equal(recovery.body.result.outcome, "recovered");
  assert.deepEqual(ledgerRow(job.id), existingLedger);
  assert.equal(ledgerCount(job.id), 1);
  assert.deepEqual(jobs.getJob(job.id)!.actual, actualBefore);
  assert.equal(jobs.getJob(job.id)!.actualUsd, actualUsdBefore);
  assert.equal(prov.getBudgetReservation(job.id)!.remainingMicroUsd, 0);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  assert.equal(spend.providerExposure("elevenlabs").totalChars, exposureBefore);
});

test("operator closure during awaited voice download remains authoritative", async () => {
  const job = await unknownVoice("Close while recovery awaits the audio download.");
  const taskId = "req_close_during_download";
  historyItems = [historyFor(job, taskId)];
  let release!: () => void;
  historyAudioGate = new Promise<void>((resolve) => { release = resolve; });
  const readsBefore = historyAudioCalls;
  let recovery!: ReturnType<typeof call>;
  let exposureBefore = 0;
  try {
    recovery = call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
    await waitUntil(() => historyAudioCalls === readsBefore + 1, 15_000, "recovery download");
    const close = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Provider recorded no charge.", billingReference: "EL-CLOSE-RACE" }, H);
    assert.equal(close.status, 200, close.text);
    exposureBefore = spend.providerExposure("elevenlabs").totalChars;
  } finally {
    historyAudioGate = null;
    release();
  }
  const result = await recovery;
  assert.equal(result.status, 200, result.text);
  assert.equal(result.body.result.outcome, "recovered");
  assert.equal(jobs.getJob(job.id)!.status, "succeeded");
  assert.equal(ledgerRow(job.id), null);
  const reservation = prov.getBudgetReservation(job.id)!;
  assert.equal(reservation.remainingMicroUsd, 0);
  assert.equal(reservation.state, "open");
  assert.notEqual(reservation.characterState, "released");
  assert.equal(spend.providerExposure("elevenlabs").totalChars, exposureBefore);
  assert.equal(events(job.id).filter((e) => e.kind === "manual_zero").length, 1);
  assert.equal(events(job.id).find((e) => e.kind === "recovery")!.characters_released, 0);
});

// ---------------------------------------------------------------- accepted MiniMax resume

test("accepted MiniMax task resume is read-only: polling/download continues with zero new creates", async () => {
  const createsBefore = mmCreateCalls;
  const job = await svc.submitGenerate(
    { prompt: "Accepted task should resume read-only.", mode: "t2va", aspect: "16:9", duration: 4 },
    { source: "dashboard" },
    { idempotencyKey: "resume-accepted-1" },
  );
  await waitUntil(() => prov.getProviderTaskCosts(job.id).some((c) => c.state === "accepted" && !!c.providerTaskId), 15_000, "accepted attempt persisted");
  await sleep(250);
  runner.stopRunner();
  await sleep(250);

  const attempt = prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!;
  const taskId = attempt.providerTaskId!;
  const frozenManifest = prov.getJobProvenance(job.id)!.manifestSha256;
  assert.equal(attempt.inputManifestSha256, frozenManifest, "accepted attempt is bound to the frozen input manifest");
  jobs.patchJob(job.id, { status: "failed", error: "SUBMISSION_UNKNOWN — simulated worker exit after acceptance", completedAt: Date.now() });
  prov.advanceProviderTaskCost(job.id, 1, 1, { state: "unknown", evidence: "unknown" });
  const task = mmTasks.get(taskId);
  task.status = "succeeded";
  runner.startRunner(100);

  const createsAtReconcile = mmCreateCalls;
  const r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "attached");
  assert.equal(r.body.result.matched, true);
  assert.equal(r.body.result.evidence.content.verified, true, "persisted acceptance supplies content identity");
  assert.equal(r.body.result.evidence.content.manifestSha256, frozenManifest, "the exact frozen inputManifestSha256 is the binding");
  assert.match(r.body.result.evidence.content.reason, /inputManifestSha256|local create binding/i);

  const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed", 30_000);
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(mmCreateCalls, createsAtReconcile, "resume created no new paid task");
  assert.equal(mmCreateCalls, createsBefore + 1, "only the original create happened");
  assert.equal(ledgerRow(job.id).amount_usd, 0.32);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.ok(events(job.id).some((e) => e.kind === "attach" && e.outcome === "attached"));
});

// ---------------------------------------------------------------- manual zero

test("an unknown-create task ID with a missing/mismatched frozen inputManifestSha256 is not a trusted local binding and is never recreated", async () => {
  const createsBefore = mmCreateCalls;
  const job = await svc.submitGenerate(
    { prompt: "Untrusted local binding must not resume.", mode: "t2va", aspect: "16:9", duration: 4 },
    { source: "dashboard" },
    { idempotencyKey: "untrusted-binding-1" },
  );
  await waitUntil(() => prov.getProviderTaskCosts(job.id).some((c) => c.state === "accepted" && !!c.providerTaskId), 15_000, "accepted attempt persisted");
  await sleep(250);
  runner.stopRunner();
  await sleep(250);

  const attempt = prov.getProviderTaskCosts(job.id).find((c) => c.segmentIndex === 1)!;
  const taskId = attempt.providerTaskId!;
  const frozenManifest = prov.getJobProvenance(job.id)!.manifestSha256;
  jobs.patchJob(job.id, { status: "failed", error: "SUBMISSION_UNKNOWN — simulated worker exit after acceptance", completedAt: Date.now() });
  prov.advanceProviderTaskCost(job.id, 1, 1, { state: "unknown", evidence: "unknown" });
  const task = mmTasks.get(taskId);
  task.status = "succeeded";
  runner.startRunner(100);

  // The ID is still recorded on the job, but the frozen binding no longer matches.
  db.getDb()
    .prepare("UPDATE provider_task_costs SET input_manifest_sha256 = ? WHERE job_id = ? AND segment_index = 1 AND attempt_index = 1")
    .run("f".repeat(64), job.id);
  const createsAtReconcile = mmCreateCalls;
  let r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "unverifiable_content");
  assert.equal(r.body.result.matched, false);
  assert.match(r.body.result.reason, /binding|cannot be trusted/i);
  assert.equal(jobs.getJob(job.id)!.status, "failed", "an untrusted binding is never resumed");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  assert.equal(ledgerRow(job.id), null);
  assert.equal(mmCreateCalls, createsAtReconcile, "no task was recreated");
  assert.equal(mmCreateCalls, createsBefore + 1, "only the original create happened");

  // A missing hash is equally untrusted.
  db.getDb()
    .prepare("UPDATE provider_task_costs SET input_manifest_sha256 = NULL WHERE job_id = ? AND segment_index = 1 AND attempt_index = 1")
    .run(job.id);
  r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(r.body.result.outcome, "unverifiable_content");
  assert.equal(jobs.getJob(job.id)!.status, "failed");

  // Restoring the exact frozen hash proves the local binding and resumes read-only.
  db.getDb()
    .prepare("UPDATE provider_task_costs SET input_manifest_sha256 = ? WHERE job_id = ? AND segment_index = 1 AND attempt_index = 1")
    .run(frozenManifest, job.id);
  r = await call("POST", `/api/jobs/${job.id}/reconcile`, { providerTaskId: taskId }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.outcome, "attached");
  assert.equal(r.body.result.evidence.content.manifestSha256, frozenManifest);
  const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed", 30_000);
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(mmCreateCalls, createsAtReconcile, "resume still created no new task");
  assert.equal(ledgerRow(job.id).amount_usd, 0.32);
});

test("manual zero closes only the unresolved remainder, preserves known charges and is idempotent", async () => {
  const job = await unknownGenerate("Operator closure line.", 4);
  const reservationBefore = prov.getBudgetReservation(job.id)!;
  const originalEvents = jobs.jobEvents(job.id).length;

  let r = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Provider console shows no charge for this task.", billingReference: "BILL-REF-001" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.idempotent, false);
  assert.equal(r.body.result.audit.amountReleasedUsd, reservationBefore.remainingMicroUsd / 1_000_000);
  assert.equal(r.body.result.audit.knownChargeUsd, 0);
  assert.equal(r.body.result.audit.charactersReleased, 0);
  assert.equal(r.body.result.audit.actor, "dashboard-operator");
  assert.ok(r.body.result.audit.at > 0);

  const done = jobs.getJob(job.id)!;
  assert.ok(done, "the job is retained");
  assert.equal(done.status, "failed");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.equal(ledgerRow(job.id), null, "manual zero does not create a ledger row");
  assert.ok(prov.getProviderTaskCosts(job.id).every((c) => c.state === "terminal"));
  assert.ok(jobs.jobEvents(job.id).length > originalEvents, "old events are retained and the audit event is appended");
  const evs = events(job.id);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, "manual_zero");
  assert.equal(evs[0].outcome, "operator_recorded_no_charge");
  assert.equal(evs[0].billing_reference, "BILL-REF-001");
  assert.equal(evs[0].characters_released, 0);
  assert.match(evs[0].evidence_json, /not a provider-confirmed zero/i);
  assert.ok(!(await call("GET", "/api/reconciliation/unresolved")).body.jobs.some((j: any) => j.jobId === job.id));

  // Duplicate is idempotent: no second event, no second release.
  const beforeReservation = prov.getBudgetReservation(job.id)!;
  r = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Provider console shows no charge for this task.", billingReference: "BILL-REF-001" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.idempotent, true);
  assert.equal(events(job.id).length, 1, "duplicate applied no second audit row");
  assert.deepEqual(prov.getBudgetReservation(job.id), beforeReservation, "duplicate released nothing twice");

  // A different reference cannot silently double-close the same job.
  r = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "A different claim.", billingReference: "BILL-REF-002" }, H);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "ALREADY_CLOSED");
  assert.equal(events(job.id).length, 1);

  // A synthetic partial outcome keeps its known confirmed charge; only the residual closes.
  const partial = syntheticJob("minimax", "partial known charge");
  prov.createBudgetReservation({ jobId: partial.id, quoteMicroUsd: 1_000_000, reason: "synthetic partial" });
  spend.recordSpend(partial, 0.4, { kind: "seconds", value: 5 }, "Synthetic confirmed partial usage");
  prov.recordProviderTaskCost({
    jobId: partial.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: "generate",
    state: "unknown",
    evidence: "unknown",
    providerTaskId: "mm_partial_task",
  });
  r = await call("POST", `/api/jobs/${partial.id}/reconcile-zero`, { reason: "Billing shows the first segment only.", billingReference: "BILL-PARTIAL-1" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.audit.knownChargeUsd, 0.4);
  assert.equal(r.body.result.audit.amountReleasedUsd, 1);
  assert.equal(ledgerRow(partial.id).amount_usd, 0.4, "known confirmed charge was not zeroed");
  assert.equal(prov.getBudgetReservation(partial.id)!.state, "released");
  assert.ok(jobs.getJob(partial.id), "job history retained");
});

test("after an operator closure the old idempotency key still replays the old job, a new explicit operation can be opened and nothing auto-regenerates", async () => {
  const key = "closure-idem-1";
  const input = { prompt: "Closure idempotency.", mode: "t2va" as const, aspect: "16:9" as const, duration: 4 };
  mmCreateFailPrompt = input.prompt;
  const job = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: key });
  await waitFor(job.id, (s) => s === "failed");
  const creates = mmCreateCalls;

  const zero = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Operator closed the unknown task.", billingReference: "BILL-IDEM-1" }, H);
  assert.equal(zero.status, 200, zero.text);
  assert.ok(prov.getSubmissionOperation(key)!.releasedAt, "the closed operation may be followed by an explicit new one");

  const replay = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: key });
  assert.equal(replay.id, job.id, "the old key still returns the old job, never a new provider task");
  assert.equal(mmCreateCalls, creates, "replay made no create");

  const next = await svc.submitGenerate(input as any, { source: "dashboard" }, { idempotencyKey: "closure-idem-2" });
  assert.notEqual(next.id, job.id, "a new explicit operation is possible after closure");
  await waitUntil(() => mmCreateCalls === creates + 1, 15_000, "the explicit new operation created exactly one task");
  await waitUntil(() => prov.getProviderTaskCosts(next.id).some((c) => c.providerTaskId), 15_000, "new explicit task accepted");
  const task = mmTasks.get(prov.getProviderTaskCosts(next.id).find((c) => c.providerTaskId)!.providerTaskId!);
  task.status = "succeeded";
  await waitFor(next.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(jobs.getJob(job.id)!.status, "failed", "the closed job was not regenerated automatically");
});

test("canonical successful-regeneration parent uniqueness survives read-only closure; only definitively zero/rejected upgrades release", async () => {
  const parent = syntheticJob("minimax", "successful regeneration parent");
  const regenEstimate = cost.estimateH3Upscale(4);
  const regen = jobs.createJob({
    provider: "minimax",
    kind: "h3_upscale",
    lane: "generate",
    label: "successful 2K child",
    params: { mode: "upscale", parentJobId: parent.id, segments: [{ index: 0, durationParam: 4 }] },
    estimate: regenEstimate,
    parentId: parent.id,
    source: "dashboard",
  });
  jobs.patchJob(regen.id, { status: "succeeded", completedAt: Date.now(), nextRunAt: Date.now() + 3_600_000 });
  prov.createBudgetReservation({ jobId: regen.id, quoteMicroUsd: 500_000, reason: "synthetic regeneration residual" });
  prov.recordProviderTaskCost({
    jobId: regen.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: "regenerate",
    state: "terminal",
    evidence: "request_estimate",
  });
  spend.recordSpend(jobs.getJob(regen.id)!, 0.4, { kind: "seconds", value: 4 }, "Synthetic confirmed regeneration usage");
  prov.bindSubmissionOperation({ id: "op-regen-success", requestHash: "hash-regen-success", kind: "regenerate", parentJobId: parent.id, jobId: regen.id });
  assert.equal(prov.getActiveRegenerationForParent(parent.id)!.id, "op-regen-success");

  let r = await call("POST", `/api/jobs/${regen.id}/reconcile-zero`, { reason: "Residual usage unavailable; known segment charge stays.", billingReference: "BILL-REGEN-1" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.audit.knownChargeUsd, 0.4, "known regeneration charge retained");
  assert.equal(ledgerRow(regen.id).amount_usd, 0.4, "ledger was not zeroed");
  assert.equal(prov.getBudgetReservation(regen.id)!.state, "released");
  assert.equal(prov.getSubmissionOperation("op-regen-success")!.releasedAt, null, "a successful 2K child keeps its canonical parent guard");
  assert.equal(prov.getActiveRegenerationForParent(parent.id)!.id, "op-regen-success");
  assert.throws(
    () => prov.bindSubmissionOperation({ id: "op-regen-duplicate", requestHash: "hash-regen-dup", kind: "regenerate", parentJobId: parent.id, jobId: null }),
    /UNIQUE/,
    "the existing partial unique index still prevents a duplicate child/final",
  );
  const successEvent = db.getDb().prepare("SELECT evidence_json FROM reconciliation_events WHERE job_id = ? AND kind = 'manual_zero'").get(regen.id) as any;
  assert.match(successEvent.evidence_json, /"operationReleased":false/);

  // A definitively zero/rejected, fully resolved upgrade may release its guard for an explicit
  // new attempt; this is the only regeneration case that does.
  const parent2 = syntheticJob("minimax", "zero regeneration parent");
  const regen2 = jobs.createJob({
    provider: "minimax",
    kind: "h3_upscale",
    lane: "generate",
    label: "definitively zero 2K child",
    params: { mode: "upscale", parentJobId: parent2.id, segments: [{ index: 0, durationParam: 4 }] },
    estimate: regenEstimate,
    parentId: parent2.id,
    source: "dashboard",
  });
  jobs.patchJob(regen2.id, { status: "failed", completedAt: Date.now(), nextRunAt: Date.now() + 3_600_000 });
  prov.createBudgetReservation({ jobId: regen2.id, quoteMicroUsd: 500_000, reason: "legacy residual with a rejected upgrade attempt" });
  prov.recordProviderTaskCost({
    jobId: regen2.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: "regenerate",
    state: "rejected",
    evidence: "confirmed_zero",
  });
  prov.bindSubmissionOperation({ id: "op-regen-zero", requestHash: "hash-regen-zero", kind: "regenerate", parentJobId: parent2.id, jobId: regen2.id });
  r = await call("POST", `/api/jobs/${regen2.id}/reconcile-zero`, { reason: "Upgrade was definitively rejected.", billingReference: "BILL-REGEN-ZERO" }, H);
  assert.equal(r.status, 200, r.text);
  assert.ok(prov.getSubmissionOperation("op-regen-zero")!.releasedAt, "definitively zero/rejected upgrade may be retried explicitly");
  assert.equal(prov.getActiveRegenerationForParent(parent2.id), null);
  assert.equal(ledgerRow(regen2.id), null, "no $0 ledger row was invented");
  assert.equal(prov.getBudgetReservation(regen2.id)!.state, "released");
});

test("dashboard operator can audit-close an MCP-origin unresolved job; MCP callers remain forbidden", async () => {
  const mcpJob = await unknownGenerate("MCP-origin unresolved job.", 4);
  db.getDb().prepare("UPDATE jobs SET source = 'mcp' WHERE id = ?").run(mcpJob.id);
  const listed = (await call("GET", "/api/reconciliation/unresolved")).body.jobs.find((j: any) => j.jobId === mcpJob.id);
  assert.ok(listed);
  assert.equal(listed.source, "mcp", "origin is still shown as audit attribution");
  assert.equal(listed.canManualZero, true, "dashboard authorization is about the caller, not job origin");
  assert.ok(!listed.blockers.some((b: string) => /MCP-sourced|origin/i.test(b)));

  let r = await call("POST", `/api/jobs/${mcpJob.id}/reconcile-zero`, { reason: "Operator verified the MCP-origin task on the provider console.", billingReference: "MCP-ORIGIN-BILL-1" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.audit.jobSource, "mcp");
  assert.equal(r.body.result.audit.actor, "dashboard-operator");
  const done = jobs.getJob(mcpJob.id)!;
  assert.equal(done.source, "mcp", "origin is preserved");
  assert.equal(prov.getBudgetReservation(mcpJob.id)!.state, "released");
  assert.ok(jobs.getJob(mcpJob.id), "job history is retained");
  const audit = events(mcpJob.id).find((e) => e.kind === "manual_zero")!;
  assert.match(audit.evidence_json, /"jobSource":"mcp"/);

  // The MCP-tagged CALLER remains forbidden against any job, dashboard- or MCP-origin.
  const dashboardJob = await unknownGenerate("MCP caller must not close this either.", 4);
  r = await call("POST", `/api/jobs/${dashboardJob.id}/reconcile-zero`, { reason: "x", billingReference: "y" }, { ...H, "x-h3-source": "mcp" });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "MCP_FORBIDDEN");
  assert.equal(prov.getBudgetReservation(dashboardJob.id)!.state, "open");

  const mcpJob2 = await unknownGenerate("MCP-origin second job.", 4);
  db.getDb().prepare("UPDATE jobs SET source = 'mcp' WHERE id = ?").run(mcpJob2.id);
  r = await call("POST", `/api/jobs/${mcpJob2.id}/reconcile-zero`, { reason: "x", billingReference: "y" }, { ...H, "x-h3-source": "mcp" });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "MCP_FORBIDDEN");
  assert.equal(prov.getBudgetReservation(mcpJob2.id)!.state, "open");
});

test("manual zero refuses running/fully-confirmed targets and MCP callers, and validates reason/reference + guard headers", async () => {
  // Running job (never claimed by the runner because next_run_at is in the future).
  const running = syntheticJob("minimax", "synthetic running");
  jobs.patchJob(running.id, { status: "submitted", nextRunAt: Date.now() + 3_600_000 });
  let r = await call("POST", `/api/jobs/${running.id}/reconcile-zero`, { reason: "x", billingReference: "y" }, H);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "JOB_RUNNING");

  // Fully confirmed job (no unresolved portion).
  const confirmed = syntheticJob("minimax", "fully confirmed");
  spend.recordSpend(confirmed, 0.32, { kind: "seconds", value: 4 }, "Synthetic confirmed");
  r = await call("POST", `/api/jobs/${confirmed.id}/reconcile-zero`, { reason: "x", billingReference: "y" }, H);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "NOT_UNRESOLVED");

  // MCP-tagged CALLER is forbidden against any target, including an ordinary dashboard job.
  const target = await unknownGenerate("MCP caller must not close this.", 4);
  r = await call("POST", `/api/jobs/${target.id}/reconcile-zero`, { reason: "x", billingReference: "y" }, { ...H, "x-h3-source": "mcp" });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "MCP_FORBIDDEN");
  assert.equal(prov.getBudgetReservation(target.id)!.state, "open");

  // Reason and billing reference are required, non-empty and bounded.
  r = await call("POST", `/api/jobs/${target.id}/reconcile-zero`, { reason: "", billingReference: "y" }, H);
  assert.equal(r.status, 422);
  assert.equal(r.body.code, "VALIDATION");
  assert.equal(r.body.retryable, false);
  r = await call("POST", `/api/jobs/${target.id}/reconcile-zero`, { reason: "ok", billingReference: "   " }, H);
  assert.equal(r.status, 422);
  r = await call("POST", `/api/jobs/${target.id}/reconcile-zero`, { reason: "ok" }, H);
  assert.equal(r.status, 422);

  // Same Host/Origin/X-H3-Studio guards as every other mutation.
  r = await call("POST", `/api/jobs/${target.id}/reconcile-zero`, { reason: "ok", billingReference: "ref" });
  assert.equal(r.status, 403);
  r = await call("POST", `/api/jobs/${target.id}/reconcile-zero`, { reason: "ok", billingReference: "ref" }, { ...H, origin: "http://evil.example" });
  assert.equal(r.status, 403);
  r = await call("POST", `/api/jobs/${target.id}/reconcile-zero`, { reason: "ok", billingReference: "ref" }, { ...H, host: "evil.example" });
  assert.equal(r.status, 403);
  assert.equal(prov.getBudgetReservation(target.id)!.state, "open", "refused attempts changed nothing");
});

test("ElevenLabs manual zero never frees the raw-character meter for a $0 invoice/refund or a failed/cancelled status", async () => {
  const job = await unknownVoice("Characters stay held after a no-charge record.");
  const reservationBefore = prov.getBudgetReservation(job.id)!;
  const exposureBefore = spend.providerExposure("elevenlabs");
  const chars = reservationBefore.inputCharacters;
  assert.ok(chars > 0);

  const r = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Provider invoice shows $0 for this request.", billingReference: "EL-BILL-0" }, H);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.audit.charactersReleased, 0);

  const reservationAfter = prov.getBudgetReservation(job.id)!;
  assert.equal(reservationAfter.state, "open", "the character meter keeps the reservation open");
  assert.equal(reservationAfter.remainingMicroUsd, 0, "only the monetary remainder is closed");
  assert.equal(reservationAfter.inputCharacters, chars, "raw characters were not freed");
  assert.notEqual(reservationAfter.characterState, "released");
  assert.equal(ledgerRow(job.id), null, "no $0 ledger row and no refund claim");
  const exposureAfter = spend.providerExposure("elevenlabs");
  assert.equal(exposureAfter.totalChars, exposureBefore.totalChars, "the char meter still counts the submitted characters");

  const listed = (await call("GET", "/api/reconciliation/unresolved")).body.jobs.find((j: any) => j.jobId === job.id);
  assert.ok(listed, "the job stays visible while characters are held");
  assert.equal(listed.state, "operator_closed_characters_held");
  assert.equal(listed.moneyResolved, true);
  assert.equal(listed.inputCharactersHeld, chars);
  assert.equal(listed.canManualZero, false);
  assert.ok(listed.blockers.some((b: string) => /characters? remain held|does not free/i.test(b)));
  assert.equal(events(job.id)[0].characters_released, 0);
  assert.equal(jobs.getJob(job.id)!.status, "failed", "a failed status was not turned into a refund claim");
});
