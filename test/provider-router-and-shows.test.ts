import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-phase4-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const IMG_FIXTURE = path.join(TMP, "frame.png");
const VID_FIXTURE = path.join(TMP, "clip.mp4");
const AUD_FIXTURE = path.join(TMP, "voice.mp3");

execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=darkslateblue:s=1280x720:r=24:d=1", "-frames:v", "1", IMG_FIXTURE]);
execFileSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-f", "lavfi", "-i", "color=c=darkslategray:s=640x360:r=24:d=2",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", VID_FIXTURE,
]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=520:duration=2", "-c:a", "libmp3lame", AUD_FIXTURE]);

const IMG_BYTES = fs.readFileSync(IMG_FIXTURE);
const VID_BYTES = fs.readFileSync(VID_FIXTURE);

let falPollCount = 0;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

  // Key tests
  if (url === "https://api.fal.ai/v1/models?limit=1") {
    return new Response(JSON.stringify({ models: [{ id: "fal-ai/flux-pro/v1.1" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.openai.com/v1/models") {
    return new Response(JSON.stringify({ data: [{ id: "gpt-image-1" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }

  // fal.ai sync image run
  if (url === "https://fal.run/fal-ai/flux-pro/v1.1") {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const n = Number(body.num_images ?? 1);
    return new Response(
      JSON.stringify({
        request_id: "fal_img_req_01",
        images: Array.from({ length: n }, (_, i) => ({ url: `https://cdn.fal.mock/img-${i + 1}.png` })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // OpenAI base64 image generation
  if (url === "https://api.openai.com/v1/images/generations") {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const n = Number(body.n ?? 1);
    return new Response(
      JSON.stringify({
        created: 1762900000,
        data: Array.from({ length: n }, () => ({ b64_json: IMG_BYTES.toString("base64") })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // fal.ai async video/lipsync queue submit
  if (url.startsWith("https://queue.fal.run/") && (init?.method ?? "GET").toUpperCase() === "POST") {
    const reqId = `fal_q_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    return new Response(
      JSON.stringify({
        request_id: reqId,
        status_url: `https://queue.fal.run/mock/requests/${reqId}/status`,
        response_url: `https://queue.fal.run/mock/requests/${reqId}`,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // fal.ai async queue status & result
  if (url.startsWith("https://queue.fal.run/mock/requests/") && url.endsWith("/status")) {
    falPollCount += 1;
    const status = falPollCount % 2 === 1 ? "IN_PROGRESS" : "COMPLETED";
    return new Response(JSON.stringify({ status }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.startsWith("https://queue.fal.run/mock/requests/")) {
    return new Response(
      JSON.stringify({ video: { url: "https://cdn.fal.mock/video-out.mp4" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // xAI Grok Imagine Video 1.5 submit / poll
  if (url === "https://api.x.ai/v1/models") {
    return new Response(JSON.stringify({ data: [{ id: "grok-imagine-video-1.5" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.x.ai/v1/videos/generations" && (init?.method ?? "GET").toUpperCase() === "POST") {
    return new Response(JSON.stringify({ request_id: "xai_vid_001", status: "pending" }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.x.ai/v1/videos/xai_vid_001") {
    return new Response(JSON.stringify({ status: "done", video: { url: "https://cdn.fal.mock/video-out.mp4" } }), { status: 200, headers: { "content-type": "application/json" } });
  }

  // Luma Ray 3.2 submit / poll
  if (url === "https://api.lumalabs.ai/dream-machine/v1/credits") {
    return new Response(JSON.stringify({ available_credits: 1200 }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.lumalabs.ai/dream-machine/v1/generations" && (init?.method ?? "GET").toUpperCase() === "POST") {
    return new Response(JSON.stringify({ id: "luma_vid_001", state: "queued" }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.lumalabs.ai/dream-machine/v1/generations/luma_vid_001") {
    return new Response(
      JSON.stringify({ id: "luma_vid_001", state: "completed", assets: { video: "https://cdn.fal.mock/video-out.mp4" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // Mock CDN downloads
  if (url.startsWith("https://cdn.fal.mock/img-")) {
    return new Response(IMG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
  }
  if (url === "https://cdn.fal.mock/video-out.mp4") {
    return new Response(VID_BYTES, { status: 200, headers: { "content-type": "video/mp4" } });
  }

  throw new Error(`Unexpected outbound fetch in Phase 4 test: ${url}`);
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { setKey } = await import("../src/core/secrets.js");
const { startRunner, stopRunner } = await import("../src/core/runner.js");

after(async () => {
  await stopRunner();
  globalThis.fetch = realFetch;
});

setKey("minimax", "sk-test-minimax-key-1234567890");
setKey("elevenlabs", "sk-test-eleven-key-1234567890");
startRunner();

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown) =>
  app.fetch(
    new Request(`http://127.0.0.1:4310${p}`, {
      method,
      headers: { host: "127.0.0.1:4310", ...H },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

async function waitForJob(jobId: string, timeoutMs = 8000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await req("GET", `/api/jobs/${jobId}`);
    const data = await r.json();
    if (data.job?.status === "succeeded" || data.job?.status === "failed") return data.job;
    await new Promise((res) => setTimeout(res, 60));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test("Multi-provider catalog, BYOK key connect/test, and per-provider monthly budget caps", async () => {
  const capRes = await req("GET", "/api/providers/capabilities");
  assert.equal(capRes.status, 200);
  const caps = await capRes.json();
  assert.equal(Object.keys(caps.providers).length, 10);
  assert.ok(caps.models.some((m: any) => m.provider === "fal" && m.model === "fal-ai/kling-video/v2/master/image-to-video"));
  assert.ok(caps.models.some((m: any) => m.provider === "fal" && m.model === "fal-ai/sync-lipsync"));
  assert.ok(caps.models.some((m: any) => m.provider === "xai" && m.model === "grok-imagine-video-1.5"));
  assert.ok(caps.models.some((m: any) => m.provider === "luma" && m.model === "ray-3-2"));
  assert.ok(caps.models.some((m: any) => m.provider === "openai" && m.model === "gpt-image-2.6-sunburst"));
  assert.equal(caps.models.some((m: any) => m.provider === "openai" && m.kind === "video"), false, "Sora retired; OpenAI only exposes GPT-Image models");

  // Save & test fal + openai + xai + luma keys via HTTP settings endpoints
  const saveXai = await req("PUT", "/api/settings/keys/xai", { key: "xai-live-test-key-12345" });
  assert.equal(saveXai.status, 200);
  assert.equal((await req("POST", "/api/settings/keys/xai/test", {})).status, 200);
  const saveLuma = await req("PUT", "/api/settings/keys/luma", { key: "luma-live-test-key-12345" });
  assert.equal(saveLuma.status, 200);
  assert.equal((await req("POST", "/api/settings/keys/luma/test", {})).status, 200);
  const saveFal = await req("PUT", "/api/settings/keys/fal", { key: "fal_live_test_key_12345" });
  assert.equal(saveFal.status, 200);
  const testFal = await req("POST", "/api/settings/keys/fal/test", {});
  assert.equal(testFal.status, 200);
  assert.match((await testFal.json()).test.summary, /fal\.ai unified gateway ready/i);

  const saveOai = await req("PUT", "/api/settings/keys/openai", { key: "sk-proj-openai-test-12345" });
  assert.equal(saveOai.status, 200);
  const testOai = await req("POST", "/api/settings/keys/openai/test", {});
  assert.equal(testOai.status, 200);

  // Set per-provider monthly caps
  const saveBudget = await req("PATCH", "/api/settings", {
    budget: {
      monthlyCapUsd: 50,
      providerCapsUsd: { fal: 20, openai: 25 },
    },
  });
  assert.equal(saveBudget.status, 200);
  const statusRes = await req("GET", "/api/status");
  const statusJson = await statusRes.json();
  assert.equal(statusJson.settings.budget.providerCapsUsd.fal, 20);
  assert.equal(statusJson.settings.budget.providerCapsUsd.openai, 25);
  assert.equal(statusJson.keys.fal.present, true);
  assert.equal(statusJson.keys.openai.present, true);
});

test("Multi-provider Keyframe Lab: fal.ai FLUX.1.1 Pro & OpenAI gpt-image-1 (base64) with ledger settlement", async () => {
  // 1. fal.ai FLUX.1.1 Pro
  const estFal = await req("POST", "/api/estimate/image", {
    provider: "fal",
    model: "fal-ai/flux-pro/v1.1",
    prompt: "Cinematic rooftop silhouette in pouring rain",
    aspect: "16:9",
    count: 2,
  });
  assert.equal(estFal.status, 200);
  const falQuote = await estFal.json();
  assert.equal(falQuote.estimate.totalUsd, 0.08);

  const subFal = await req("POST", "/api/jobs/image", {
    provider: "fal",
    model: "fal-ai/flux-pro/v1.1",
    prompt: "Cinematic rooftop silhouette in pouring rain",
    aspect: "16:9",
    count: 2,
    quoteId: falQuote.quote.quoteId,
    idempotencyKey: "fal-img-idem-1",
  });
  assert.equal(subFal.status, 200);
  const falJob = await waitForJob((await subFal.json()).job.id);
  assert.equal(falJob.status, "succeeded");
  assert.equal(falJob.outputs.length, 2);
  assert.equal(falJob.actual_usd, 0.08);

  // 2. OpenAI gpt-image-1 (base64 buffer output)
  const estOai = await req("POST", "/api/estimate/image", {
    provider: "openai",
    model: "gpt-image-1",
    prompt: "Architectural brutalist studio interior",
    aspect: "1:1",
    count: 1,
  });
  assert.equal(estOai.status, 200);
  const oaiQuote = await estOai.json();
  assert.equal(oaiQuote.estimate.totalUsd, 0.04);

  const subOai = await req("POST", "/api/jobs/image", {
    provider: "openai",
    model: "gpt-image-1",
    prompt: "Architectural brutalist studio interior",
    aspect: "1:1",
    count: 1,
    quoteId: oaiQuote.quote.quoteId,
    idempotencyKey: "oai-img-idem-1",
  });
  assert.equal(subOai.status, 200);
  const oaiJob = await waitForJob((await subOai.json()).job.id);
  assert.equal(oaiJob.status, "succeeded");
  assert.equal(oaiJob.outputs.length, 1);
  assert.equal(oaiJob.actual_usd, 0.04);
});

test("Multi-provider Video & Sync Lipsync queue router: Kling 2.0, Sync Lipsync, and Sora 2", async () => {
  // 1. Kling 2.0 Master via fal.ai queue
  const estKling = await req("POST", "/api/estimate/provider-video", {
    provider: "fal",
    model: "fal-ai/kling-video/v2/master/image-to-video",
    prompt: "Camera pushes through neon fog toward the protagonist",
    duration: 5,
    aspect: "16:9",
    firstFrame: IMG_FIXTURE,
  });
  assert.equal(estKling.status, 200);
  const klingQuote = await estKling.json();
  assert.equal(klingQuote.estimate.totalUsd, 1.4); // 5s * $0.28/s

  const subKling = await req("POST", "/api/jobs/provider-video", {
    provider: "fal",
    model: "fal-ai/kling-video/v2/master/image-to-video",
    prompt: "Camera pushes through neon fog toward the protagonist",
    duration: 5,
    aspect: "16:9",
    firstFrame: IMG_FIXTURE,
    quoteId: klingQuote.quote.quoteId,
    idempotencyKey: "kling-vid-idem-1",
  });
  assert.equal(subKling.status, 200);
  const klingJob = await waitForJob((await subKling.json()).job.id);
  assert.equal(klingJob.status, "succeeded");
  assert.equal(klingJob.kind, "mp_video");
  // VID_FIXTURE probes at 2.0s, so actual ledger settlement is 2s * $0.28/s = $0.56
  assert.equal(klingJob.actual_usd, 0.56);

  // 2. Sync Lipsync via fal.ai queue
  const estLip = await req("POST", "/api/estimate/provider-video", {
    provider: "fal",
    model: "fal-ai/sync-lipsync",
    sourceVideo: VID_FIXTURE,
    audioPath: AUD_FIXTURE,
  });
  assert.equal(estLip.status, 200);
  const lipQuote = await estLip.json();
  assert.ok(lipQuote.estimate.totalUsd > 0);

  const subLip = await req("POST", "/api/jobs/provider-video", {
    provider: "fal",
    model: "fal-ai/sync-lipsync",
    sourceVideo: VID_FIXTURE,
    audioPath: AUD_FIXTURE,
    quoteId: lipQuote.quote.quoteId,
    idempotencyKey: "sync-lip-idem-1",
  });
  assert.equal(subLip.status, 200);
  const lipJob = await waitForJob((await subLip.json()).job.id);
  assert.equal(lipJob.status, "succeeded");
  assert.equal(lipJob.kind, "mp_lipsync");
  assert.equal(lipJob.lane, "lipsync");

  // 3. Direct xAI Grok Imagine Video 1.5 + Luma Ray 3.2
  const estXai = await req("POST", "/api/estimate/provider-video", {
    provider: "xai",
    model: "grok-imagine-video-1.5",
    prompt: "Wide crane shot of waves crashing against volcanic cliffs",
    duration: 5,
    aspect: "16:9",
  });
  assert.equal(estXai.status, 200);
  const xaiQuote = await estXai.json();
  assert.equal(xaiQuote.estimate.totalUsd, 0.25); // 5s * $0.05/s

  const subXai = await req("POST", "/api/jobs/provider-video", {
    provider: "xai",
    model: "grok-imagine-video-1.5",
    prompt: "Wide crane shot of waves crashing against volcanic cliffs",
    duration: 5,
    aspect: "16:9",
    quoteId: xaiQuote.quote.quoteId,
    idempotencyKey: "xai-vid-idem-1",
  });
  assert.equal(subXai.status, 200);
  const xaiJob = await waitForJob((await subXai.json()).job.id);
  assert.equal(xaiJob.status, "succeeded");
  // VID_FIXTURE probes at 2.0s, so actual ledger settlement is 2s * $0.05/s = $0.10
  assert.equal(xaiJob.actual_usd, 0.10);

  const estLuma = await req("POST", "/api/estimate/provider-video", {
    provider: "luma",
    model: "ray-3-2",
    prompt: "Anamorphic tracking shot across misty pine valley",
    duration: 5,
    aspect: "16:9",
  });
  assert.equal(estLuma.status, 200);
  const lumaQuote = await estLuma.json();
  assert.equal(lumaQuote.estimate.totalUsd, 0.45); // 5s * $0.09/s

  const subLuma = await req("POST", "/api/jobs/provider-video", {
    provider: "luma",
    model: "ray-3-2",
    prompt: "Anamorphic tracking shot across misty pine valley",
    duration: 5,
    aspect: "16:9",
    quoteId: lumaQuote.quote.quoteId,
    idempotencyKey: "luma-vid-idem-1",
  });
  assert.equal(subLuma.status, 200);
  const lumaJob = await waitForJob((await subLuma.json()).job.id);
  assert.equal(lumaJob.status, "succeeded");
  assert.equal(lumaJob.actual_usd, 0.18); // 2s * $0.09/s
});

test("General Cinema Shows bypass newsroom citation gate while News Shows preserve strict citation enforcement", async () => {
  const now = Date.now();
  getDb()
    .prepare(
      "INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_actor', 'Julian Sterling', 'lead', '0SpgpJ4D3MpHCiWdyTg3', 'Julian Voice', ?, NULL, '{}', ?, ?)",
    )
    .run(JSON.stringify([IMG_FIXTURE]), now, now);

  // 1. Create a Cinema show (require_citations defaults to false)
  const cinemaRes = await req("POST", "/api/shows", {
    name: "Midnight Protocol",
    format: "cinema",
    description: "Neo-noir narrative short",
  });
  assert.equal(cinemaRes.status, 200);
  const cinemaShow = (await cinemaRes.json()).show;
  assert.equal(cinemaShow.require_citations, false);

  // Create an episode inside the Cinema show
  const epCinemaRes = await req("POST", "/api/episodes", {
    title: "Scene 1 — Rainy Alley",
    show_id: cinemaShow.id,
    slots: 2,
  });
  assert.equal(epCinemaRes.status, 200);
  const epCinema = (await epCinemaRes.json()).episode;
  assert.equal(epCinema.require_citations, false);
  assert.equal(epCinema.show_id, cinemaShow.id);

  // Configure slot 1 WITHOUT citation -> should immediately reach "ready" with zero blockers!
  const cinemaSlotId = epCinema.slots[0].id;
  const patchCinemaSlot = await req("PATCH", `/api/slots/${cinemaSlotId}`, {
    preset_id: "pr_actor",
    script: "They never checked the second vault.",
    citation: "",
  });
  assert.equal(patchCinemaSlot.status, 200);
  const updatedCinemaSlot = (await patchCinemaSlot.json()).episode.slots[0];
  assert.deepEqual(updatedCinemaSlot.blockers, []);
  assert.equal(updatedCinemaSlot.state, "ready");

  // 2. Create a Newsroom show (require_citations defaults to true)
  const newsRes = await req("POST", "/api/shows", {
    name: "Tokens at Ten",
    format: "news",
  });
  assert.equal(newsRes.status, 200);
  const newsShow = (await newsRes.json()).show;
  assert.equal(newsShow.require_citations, true);

  const epNewsRes = await req("POST", "/api/episodes", {
    title: "Evening Broadcast",
    show_id: newsShow.id,
    slots: 1,
  });
  const epNews = (await epNewsRes.json()).episode;
  assert.equal(epNews.require_citations, true);

  const newsSlotId = epNews.slots[0].id;
  const patchNewsSlot = await req("PATCH", `/api/slots/${newsSlotId}`, {
    preset_id: "pr_actor",
    script: "Quarterly revenue climbed twelve percent.",
    citation: "",
  });
  const updatedNewsSlot = (await patchNewsSlot.json()).episode.slots[0];
  assert.ok(updatedNewsSlot.blockers.includes("citation"));
  assert.equal(updatedNewsSlot.state, "empty");
});
