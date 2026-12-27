import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "voice-settlement-remediation-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const audioFile = path.join(tmp, "valid.mp3");
const silentFile = path.join(tmp, "video.mp4");
const wavFile = path.join(tmp, "valid.wav");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=0.2", "-f", "mp3", audioFile]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=32x32:d=0.2", "-an", "-c:v", "mpeg4", silentFile]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=0.2", wavFile]);
const audio = fs.readFileSync(audioFile);
const video = fs.readFileSync(silentFile);
const wav = fs.readFileSync(wavFile);
const dataOffset = wav.indexOf(Buffer.from("data"));
assert.ok(dataOffset >= 0);
const truncatedAudio = wav.subarray(0, dataOffset + 8); // valid header, no audio samples
const originalFetch = globalThis.fetch;
let counters: [unknown, unknown] = [10, 20];
let payload = audio;
let bodyFailure = false;
let requestId = "request-remediation";
let posts = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  if (url.pathname === "/v1/models") return json([{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
  if (url.pathname.startsWith("/v1/text-to-speech/")) {
    posts++;
    if (bodyFailure) {
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error("broken stream")); } }), { headers: { "request-id": requestId, "character-cost": "10", "content-type": "audio/mpeg" } });
    }
    return new Response(payload, { headers: { "request-id": requestId, "content-type": "audio/mpeg" } });
  }
  if (url.pathname === "/v1/history") return json({ history: [{ request_id: requestId, history_item_id: "history-remediation", character_count_change_from: counters[0], character_count_change_to: counters[1] }], has_more: false });
  throw new Error(`Unexpected provider request: ${url}`);
}) as typeof fetch;

const svc = await import("../src/core/services.js");
const voice = await import("../src/core/voice.js");
const jobs = await import("../src/core/jobs.js");
const prov = await import("../src/core/provenance.js");
const db = await import("../src/core/db.js");
const secrets = await import("../src/core/secrets.js");
const settings = await import("../src/core/settings.js");
const runner = await import("../src/core/runner.js");
secrets.setKey("minimax", "mm-remediation-test-key-0123456789");
secrets.setKey("elevenlabs", "el-remediation-test-key-0123456789");
settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
after(() => { runner.stopRunner(); globalThis.fetch = originalFetch; db.closeDb(); });

async function submit() {
  return svc.submitVoice({ text: "Testing speech", voiceId: "voice1", modelTier: "fast" }, { source: "dashboard" });
}
function assertHeld(jobId: string) {
  assert.equal(prov.getBudgetReservation(jobId)!.state, "open");
  assert.equal(db.getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(jobId), undefined);
}

test("invalid history counters stay provisional and held", async () => {
  for (const invalid of [["10", 20], [20, 10], [null, 10], [0, 1e309], [-1, 1], [0.5, 1], [0, 1.5], [0, Number.MAX_SAFE_INTEGER + 1], [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1]] as [unknown, unknown][]) {
    counters = invalid;
    const job = await submit();
    await voice.advanceVoice(job);
    assert.equal(jobs.getJob(job.id)!.status, "succeeded");
    assert.equal((jobs.getJob(job.id)!.actual as any).provisional, true);
    assert.equal(prov.getProviderTaskCosts(job.id)[0].evidence, "request_estimate");
    assertHeld(job.id);
  }
  counters = [10, 20];
  const job = await submit();
  await voice.advanceVoice(job);
  assert.equal((jobs.getJob(job.id)!.actual as any).provisional, false);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.ok(db.getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(job.id));
});

test("success settlement rolls back if the attempt update fails", async () => {
  const job = await submit();
  db.getDb().exec(`CREATE TRIGGER fail_voice_terminal BEFORE UPDATE ON provider_task_costs WHEN NEW.job_id = '${job.id}' AND NEW.state = 'terminal' BEGIN SELECT RAISE(ABORT, 'test terminal failure'); END`);
  try { await voice.advanceVoice(job); }
  finally { db.getDb().exec("DROP TRIGGER fail_voice_terminal"); }
  const result = jobs.getJob(job.id)!;
  assert.equal(result.status, "failed");
  assert.deepEqual(result.outputs, []);
  assert.equal(result.actualUsd, null);
  assert.equal(prov.getProviderTaskCosts(job.id)[0].state, "accepted");
  assertHeld(job.id);
});

test("a readable file without an audio stream is not published", async () => {
  payload = video;
  try {
    const job = await submit();
    await voice.advanceVoice(job);
    assert.equal(jobs.getJob(job.id)!.status, "failed");
    assert.match(jobs.getJob(job.id)!.error!, /no audio stream/i);
    assert.deepEqual(jobs.getJob(job.id)!.outputs, []);
    assert.equal(prov.getProviderTaskCosts(job.id)[0].state, "accepted");
    assertHeld(job.id);
  } finally { payload = audio; }
});

test("an audio stream with no decodable samples is not published or settled", async () => {
  const fixture = path.join(tmp, "header-only.mp3");
  fs.writeFileSync(fixture, truncatedAudio);
  const stream = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", fixture], { encoding: "utf8" });
  assert.match(stream, /audio/, "the truncated file still passes a stream-only probe");
  payload = truncatedAudio;
  try {
    const job = await submit();
    await voice.advanceVoice(job);
    const result = jobs.getJob(job.id)!;
    assert.equal(result.status, "failed");
    assert.match(result.error!, /decoded/i);
    assert.deepEqual(result.outputs, []);
    assert.equal(prov.getProviderTaskCosts(job.id)[0].state, "accepted");
    assertHeld(job.id);
  } finally { payload = audio; }
});

test("2xx body read failure retains acceptance and request evidence", async () => {
  bodyFailure = true;
  requestId = "request-body-failed";
  try {
    const job = await submit();
    const before = posts;
    await voice.advanceVoice(job);
    const result = jobs.getJob(job.id)!;
    assert.equal(posts, before + 1);
    assert.equal(result.status, "failed");
    assert.equal(result.providerTaskId, requestId);
    assert.equal((result.providerMeta as any).characterCostHeader, 10);
    assert.equal(prov.getProviderTaskCosts(job.id)[0].state, "accepted");
    assertHeld(job.id);
  } finally { bodyFailure = false; }
});
