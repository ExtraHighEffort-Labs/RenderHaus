import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-capacity-"));
process.env.H3_STUDIO_DATA_DIR = path.join(dir, "data");
const audio = path.join(dir, "audio.mp3");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=d=1", audio]);
let posts = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.host !== "api.elevenlabs.io") throw new Error(`Unexpected host: ${url.host}`);
  if (url.pathname === "/v1/models") return Response.json([{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
  if (url.pathname.startsWith("/v1/text-to-speech/") && init?.method === "POST") {
    posts++;
    return new Response(fs.readFileSync(audio), { headers: { "content-type": "audio/mpeg", "character-cost": "17" } });
  }
  throw new Error(`Unexpected request: ${url}`);
}) as typeof fetch;

const svc = await import("../src/core/services.js");
const jobs = await import("../src/core/jobs.js");
const prov = await import("../src/core/provenance.js");
const runner = await import("../src/core/runner.js");
const workload = await import("../src/core/workload.js");
const { setKey } = await import("../src/core/secrets.js");
const { updateSettings } = await import("../src/core/settings.js");
const { getDb } = await import("../src/core/db.js");

test("voice validation completes while a long render is held", async () => {
  const { withMediaProcess } = await import("../src/core/media-process.js");
  const { validateVoiceAudio } = await import("../src/core/voice-audio.js");
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  const render = withMediaProcess("render", async () => { started(); await gate; });
  await ready;
  try {
    const info = await validateVoiceAudio(audio);
    assert.equal(info.hasAudio, true);
  } finally { release(); await render; }
});

test("voice capacity failure reschedules saved response without another TTS", async () => {
  setKey("minimax", "mm-capacity-test-key-0123456789");
  setKey("elevenlabs", "el-capacity-test-key-0123456789");
  updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
  const job = await svc.submitVoice({ text: "Capacity test speech", voiceId: "voice1", modelTier: "fast" }, { source: "dashboard" });
  const reservation = prov.getBudgetReservation(job.id)!;
  const acquire = workload.mediaLimiter.acquire;
  let injected = false;
  workload.mediaLimiter.acquire = function (options) {
    if (options?.critical && !injected) { injected = true; return Promise.reject(new workload.WorkloadError("injected capacity")); }
    return acquire.call(this, options);
  };
  const waitFor = async (predicate: () => boolean) => {
    const end = Date.now() + 15_000;
    while (!predicate()) {
      if (Date.now() > end) throw new Error(`Timed out: ${JSON.stringify(jobs.getJob(job.id))}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  try {
    runner.startRunner(25);
    await waitFor(() => jobs.getJob(job.id)?.status === "submitted" && jobs.getJob(job.id)!.nextRunAt > Date.now());
    await runner.stopRunnerAndDrain();
    const waiting = jobs.getJob(job.id)!;
    assert.equal(waiting.status, "submitted");
    assert.equal(waiting.error, null);
    assert.equal(posts, 1);
    assert.deepEqual(prov.getBudgetReservation(job.id), reservation);
    assert.equal((getDb().prepare("SELECT lease_owner FROM jobs WHERE id = ?").get(job.id) as any).lease_owner, null);
    jobs.patchJob(job.id, { nextRunAt: 0 });
    runner.startRunner(25);
    await waitFor(() => ["succeeded", "failed"].includes(jobs.getJob(job.id)!.status));
    assert.equal(jobs.getJob(job.id)!.status, "succeeded", jobs.getJob(job.id)!.error ?? "");
    assert.equal(posts, 1);
  } finally {
    await runner.stopRunnerAndDrain();
    workload.mediaLimiter.acquire = acquire;
    globalThis.fetch = originalFetch;
    getDb().close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
