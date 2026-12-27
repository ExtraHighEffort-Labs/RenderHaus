import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rh-dryrun-test-"));
process.env.H3_STUDIO_DATA_DIR = TMP;
process.env.H3_STUDIO_FAST_POLL = "1";

const { app } = await import("../src/server/app.js");
const { startRunner, stopRunnerAndDrain } = await import("../src/core/runner.js");
const { closeDb } = await import("../src/core/db.js");

const ORIGIN = "http://127.0.0.1:4310";

async function req(method: string, route: string, body?: unknown) {
  return app.request(`${ORIGIN}${route}`, {
    method,
    headers: {
      Host: "127.0.0.1:4310",
      Origin: ORIGIN,
      "X-H3-Studio": "1",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function waitForJob(jobId: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await req("GET", `/api/jobs/${jobId}`);
    const data = await res.json();
    if (["succeeded", "failed", "canceled"].includes(data.job.status)) {
      return data.job;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for dry-run job ${jobId}`);
}

test.before(() => {
  startRunner(100);
});

test.after(async () => {
  await stopRunnerAndDrain();
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("$0 Dry-Run Sandbox unlocks all 10 engines without API keys and settles MP4/PNG/MP3 at $0.00", async () => {
  const initialStatus = await (await req("GET", "/api/status")).json();
  assert.equal(initialStatus.ready, false);
  assert.equal(initialStatus.settings.dryRun, false);

  // Enable Dry-Run
  const toggleRes = await req("PATCH", "/api/settings", { dryRun: true });
  assert.equal(toggleRes.status, 200);
  const toggled = await toggleRes.json();
  assert.equal(toggled.settings.dryRun, true);

  const dryStatus = await (await req("GET", "/api/status")).json();
  assert.equal(dryStatus.ready, true);
  for (const p of ["minimax", "elevenlabs", "runway", "kling", "google", "xai", "luma", "openai", "bfl", "fal"]) {
    assert.equal(dryStatus.keys[p].present, true);
    assert.equal(dryStatus.keys[p].dryRun, true);
  }

  // Demo voices available without ElevenLabs key
  const voicesRes = await (await req("GET", "/api/voices")).json();
  assert.ok(voicesRes.voices.length >= 4);

  // 1. Keyframe Lab (OpenAI gpt-image-2.6-sunburst)
  const estImg = await (
    await req("POST", "/api/estimate/image", {
      provider: "openai",
      model: "gpt-image-2.6-sunburst",
      prompt: "Architectural daylight studio with concrete monoliths",
      aspect: "16:9",
      count: 1,
    })
  ).json();
  const subImg = await req("POST", "/api/jobs/image", {
    provider: "openai",
    model: "gpt-image-2.6-sunburst",
    prompt: "Architectural daylight studio with concrete monoliths",
    aspect: "16:9",
    count: 1,
    quoteId: estImg.quote.quoteId,
    idempotencyKey: "dryrun-img-1",
  });
  assert.equal(subImg.status, 200);
  const imgJob = await waitForJob((await subImg.json()).job.id);
  assert.equal(imgJob.status, "succeeded");
  assert.equal(imgJob.actual_usd, 0);
  assert.equal(imgJob.outputs.length, 1);
  assert.ok(fs.existsSync(imgJob.outputs[0].path));

  // 2. Multi-Provider Video (xAI grok-imagine-video-1.5)
  const estVid = await (
    await req("POST", "/api/estimate/provider-video", {
      provider: "xai",
      model: "grok-imagine-video-1.5",
      prompt: "Tracking drone shot along rainy Tokyo highway at dusk",
      duration: 5,
      aspect: "16:9",
    })
  ).json();
  const subVid = await req("POST", "/api/jobs/provider-video", {
    provider: "xai",
    model: "grok-imagine-video-1.5",
    prompt: "Tracking drone shot along rainy Tokyo highway at dusk",
    duration: 5,
    aspect: "16:9",
    quoteId: estVid.quote.quoteId,
    idempotencyKey: "dryrun-vid-1",
  });
  assert.equal(subVid.status, 200);
  const vidJob = await waitForJob((await subVid.json()).job.id);
  assert.equal(vidJob.status, "succeeded");
  assert.equal(vidJob.actual_usd, 0);
  assert.ok(vidJob.outputs.some((o: any) => o.kind === "video" && fs.existsSync(o.path)));

  // 3. Native MiniMax-H3 Video
  const estH3 = await (
    await req("POST", "/api/estimate/generate", {
      mode: "t2va",
      prompt: "Slow anamorphic push-in toward neon diner booth",
      duration: 5,
      resolution: "768P",
      ratio: "16:9",
    })
  ).json();
  const subH3 = await req("POST", "/api/jobs/generate", {
    mode: "t2va",
    prompt: "Slow anamorphic push-in toward neon diner booth",
    duration: 5,
    resolution: "768P",
    ratio: "16:9",
    quoteId: estH3.quote.quoteId,
    idempotencyKey: "dryrun-h3-1",
  });
  assert.equal(subH3.status, 200);
  const h3Job = await waitForJob((await subH3.json()).job.id);
  assert.equal(h3Job.status, "succeeded");
  assert.equal(h3Job.actual_usd, 0);
  assert.ok(h3Job.outputs.some((o: any) => o.name === "take.mp4" && fs.existsSync(o.path)));

  // 4. ElevenLabs v4 Voiceover
  const voiceId = voicesRes.voices[0].voice_id;
  const estVoice = await (
    await req("POST", "/api/estimate/voice", {
      text: "Welcome back to RenderHaus Studio in zero-dollar dry run mode.",
      voiceId,
      modelTier: "quality",
    })
  ).json();
  const subVoice = await req("POST", "/api/jobs/voice", {
    text: "Welcome back to RenderHaus Studio in zero-dollar dry run mode.",
    voiceId,
    modelTier: "quality",
    quoteId: estVoice.quote.quoteId,
    idempotencyKey: "dryrun-voice-1",
  });
  assert.equal(subVoice.status, 200);
  const voiceJob = await waitForJob((await subVoice.json()).job.id);
  assert.equal(voiceJob.status, "succeeded");
  assert.equal(voiceJob.actual_usd, 0);
  assert.ok(fs.existsSync(voiceJob.outputs[0].path));

  // Verify ledger spend stayed strictly $0.00
  const spend = await (await req("GET", "/api/spend?analytics=0")).json();
  assert.equal(spend.overall.spentUsd, 0);
});
