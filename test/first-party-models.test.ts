import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-first-party-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const IMG_FIXTURE = path.join(TMP, "source-frame.png");
const IMG_TAIL_FIXTURE = path.join(TMP, "tail-frame.png");
const SILENT_VID_FIXTURE = path.join(TMP, "silent-clip.mp4");
const AUD_FIXTURE = path.join(TMP, "dialogue.mp3");

execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=darkslateblue:s=1280x720:r=24:d=1", "-frames:v", "1", IMG_FIXTURE]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=teal:s=1280x720:r=24:d=1", "-frames:v", "1", IMG_TAIL_FIXTURE]);
execFileSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-f", "lavfi", "-i", "color=c=darkslategray:s=640x360:r=24:d=2",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", SILENT_VID_FIXTURE,
]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=520:duration=2", "-c:a", "libmp3lame", AUD_FIXTURE]);

const IMG_BYTES = fs.readFileSync(IMG_FIXTURE);
const VID_BYTES = fs.readFileSync(SILENT_VID_FIXTURE);
const AUD_BYTES = fs.readFileSync(AUD_FIXTURE);

let oaiEditsHit = 0;
let bflKontextHit = 0;
let googleGeminiImgHit = 0;
let runwayI2vHit = 0;
let runwayActTwoHit = 0;
let klingI2vHit = 0;
let klingLipsyncHit = 0;
let googleVeoHit = 0;
let elevenTtsHit = 0;

let runwayPollCount = 0;
let klingPollCount = 0;
let veoPollCount = 0;
let bflPollCount = 0;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method ?? "GET").toUpperCase();

  // ---------------- Key check mocks
  if (url === "https://api.dev.runwayml.com/v1/organization") {
    return new Response(JSON.stringify({ creditBalance: 4200 }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.klingai.com/v1/videos/text2video?pageNum=1&pageSize=1") {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    assert.ok(auth.startsWith("Bearer eyJ"), `Expected HS256 JWT bearer token on Kling request, got ${auth}`);
    return new Response(JSON.stringify({ code: 0, message: "SUCCEED", data: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.bfl.ai/v1/credits") {
    return new Response(JSON.stringify({ credits: 950 }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1") {
    return new Response(JSON.stringify({ models: [{ name: "models/veo-3.1-generate-001" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.openai.com/v1/models") {
    return new Response(JSON.stringify({ data: [{ id: "gpt-image-2.6-sunburst" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }

  // ---------------- OpenAI GPT-Image 2.6 Sunburst multipart /v1/images/edits & /v1/images/generations
  if (url === "https://api.openai.com/v1/images/edits" && method === "POST") {
    oaiEditsHit += 1;
    assert.ok(init?.body instanceof FormData, "Expected FormData multipart body on /v1/images/edits");
    const form = init!.body as FormData;
    assert.equal(form.get("model"), "gpt-image-2.6-sunburst");
    assert.equal(form.get("quality"), "high");
    assert.equal(form.get("background"), "opaque");
    assert.ok(form.get("image") !== null, "Expected primary source image attached to multipart form");
    const n = Number(form.get("n") ?? 1);
    return new Response(
      JSON.stringify({
        created: 1762950000 + oaiEditsHit,
        data: Array.from({ length: n }, () => ({ b64_json: IMG_BYTES.toString("base64") })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url === "https://api.openai.com/v1/images/generations" && method === "POST") {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const n = Number(body.n ?? 1);
    return new Response(
      JSON.stringify({
        created: 1762950100,
        data: Array.from({ length: n }, () => ({ b64_json: IMG_BYTES.toString("base64") })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // ---------------- BFL FLUX.1 Kontext Pro submit + poll + delivery
  if (url === "https://api.bfl.ai/v1/flux-kontext-pro" && method === "POST") {
    bflKontextHit += 1;
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(typeof body.input_image, "string");
    assert.ok(body.input_image.length > 40);
    const id = `bfl_kon_${bflKontextHit}`;
    return new Response(
      JSON.stringify({ id, polling_url: `https://api.bfl.ai/v1/get_result?id=${id}` }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url.startsWith("https://api.bfl.ai/v1/get_result?id=")) {
    bflPollCount += 1;
    if (bflPollCount % 2 === 1) {
      return new Response(JSON.stringify({ status: "Pending" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(
      JSON.stringify({ status: "Ready", result: { sample: "https://delivery.bfl.ai/mock/flux-kontext-out.png" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url === "https://delivery.bfl.ai/mock/flux-kontext-out.png") {
    return new Response(IMG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
  }

  // ---------------- Google Gemini 3.1 Flash Image (:generateContent)
  if (url === "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image-preview:generateContent" && method === "POST") {
    googleGeminiImgHit += 1;
    const body = JSON.parse(String(init?.body ?? "{}"));
    const parts = body.contents?.[0]?.parts ?? [];
    assert.ok(parts.some((p: any) => p.inlineData?.data), "Expected inlineData reference image on Gemini 2.5 Flash Image");
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: "image/png", data: IMG_BYTES.toString("base64") } }],
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // ---------------- Runway Gen-4 Turbo & Act-Two
  if (url === "https://api.dev.runwayml.com/v1/image_to_video" && method === "POST") {
    runwayI2vHit += 1;
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.model, "gen4_turbo");
    return new Response(JSON.stringify({ id: `rw_i2v_${runwayI2vHit}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.dev.runwayml.com/v1/text_to_video" && method === "POST") {
    runwayI2vHit += 1;
    return new Response(JSON.stringify({ id: `rw_t2v_${runwayI2vHit}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.dev.runwayml.com/v1/character_performance" && method === "POST") {
    runwayActTwoHit += 1;
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.model, "act_two");
    assert.equal(body.character?.type, "image");
    assert.equal(body.reference?.type, "video");
    return new Response(JSON.stringify({ id: `rw_act2_${runwayActTwoHit}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.startsWith("https://api.dev.runwayml.com/v1/tasks/")) {
    runwayPollCount += 1;
    if (runwayPollCount % 2 === 1) {
      return new Response(JSON.stringify({ status: "RUNNING" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(
      JSON.stringify({ status: "SUCCEEDED", output: ["https://cdn.runway.mock/out.mp4"] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url === "https://cdn.runway.mock/out.mp4") {
    return new Response(VID_BYTES, { status: 200, headers: { "content-type": "video/mp4" } });
  }

  // ---------------- Kling Direct (image2video + lip-sync)
  if (url === "https://api.klingai.com/v1/videos/image2video" && method === "POST") {
    klingI2vHit += 1;
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.model_name, "kling-v2-5-turbo");
    assert.equal(typeof body.image, "string");
    assert.equal(typeof body.image_tail, "string");
    return new Response(
      JSON.stringify({ code: 0, message: "SUCCEED", data: { task_id: `kl_i2v_${klingI2vHit}` } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url === "https://api.klingai.com/v1/videos/lip-sync" && method === "POST") {
    klingLipsyncHit += 1;
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.input?.mode, "audio2video");
    assert.ok(String(body.input?.video_url ?? "").startsWith("data:video/mp4;base64,"));
    return new Response(
      JSON.stringify({ code: 0, message: "SUCCEED", data: { task_id: `kl_lip_${klingLipsyncHit}` } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url.startsWith("https://api.klingai.com/v1/videos/image2video/") || url.startsWith("https://api.klingai.com/v1/videos/lip-sync/")) {
    klingPollCount += 1;
    if (klingPollCount % 2 === 1) {
      return new Response(
        JSON.stringify({ code: 0, data: { task_status: "processing" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          task_status: "succeed",
          task_result: { videos: [{ url: "https://cdn.kling.mock/out.mp4" }] },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url === "https://cdn.kling.mock/out.mp4") {
    return new Response(VID_BYTES, { status: 200, headers: { "content-type": "video/mp4" } });
  }

  // ---------------- Google Veo 3.1 GA (:predictLongRunning + operation poll + download)
  if (url === "https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-generate-001:predictLongRunning" && method === "POST") {
    googleVeoHit += 1;
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.parameters?.generateAudio, true);
    assert.ok(Array.isArray(body.parameters?.referenceImages) && body.parameters.referenceImages.length === 1);
    assert.ok(body.parameters?.lastFrame?.bytesBase64Encoded);
    return new Response(
      JSON.stringify({ name: `operations/veo_op_${googleVeoHit}` }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/operations/veo_op_")) {
    veoPollCount += 1;
    if (veoPollCount % 2 === 1) {
      return new Response(JSON.stringify({ done: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(
      JSON.stringify({
        done: true,
        response: {
          generateVideoResponse: {
            generatedSamples: [
              { video: { uri: "https://generativelanguage.googleapis.com/v1beta/files/veo-mock-01:download?alt=media" } },
            ],
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url === "https://generativelanguage.googleapis.com/v1beta/files/veo-mock-01:download?alt=media") {
    return new Response(VID_BYTES, { status: 200, headers: { "content-type": "video/mp4" } });
  }

  // ---------------- ElevenLabs models & TTS for multi-model Episode slot voice -> video mux
  if (url === "https://api.elevenlabs.io/v1/models") {
    return new Response(
      JSON.stringify([
        { model_id: "eleven_v4", name: "Eleven v4", can_do_text_to_speech: true, maximum_text_length_per_request: 5000 },
        { model_id: "eleven_flash_v2_5", name: "Eleven Flash v2.5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url.startsWith("https://api.elevenlabs.io/v1/text-to-speech/") && method === "POST") {
    elevenTtsHit += 1;
    return new Response(
      JSON.stringify({
        audio_base64: AUD_BYTES.toString("base64"),
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "character-cost": "32",
          "request-id": `el_req_${elevenTtsHit}`,
        },
      },
    );
  }

  throw new Error(`Unexpected outbound fetch in first-party models test: ${method} ${url}`);
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { probe } = await import("../src/core/media.js");
const { buildKlingBearerToken } = await import("../src/core/providers/kling.js");
const { app } = await import("../src/server/app.js");
const { setKey } = await import("../src/core/secrets.js");
const { startRunner, stopRunner } = await import("../src/core/runner.js");

after(async () => {
  await stopRunner();
  globalThis.fetch = realFetch;
});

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

async function waitForJob(jobId: string, timeoutMs = 30_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await req("GET", `/api/jobs/${jobId}`);
    const data = await r.json();
    if (data.job?.status === "succeeded" || data.job?.status === "failed") return data.job;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test("1. Provider-flexible studio readiness & Kling HS256 ak:sk JWT signing", async () => {
  // Zero keys -> Studio is locked (ready: false)
  const initialStatus = await (await req("GET", "/api/status")).json();
  assert.equal(initialStatus.ready, false);

  // Connect ONLY Runway -> Studio unlocks immediately without requiring MiniMax + ElevenLabs!
  const saveRunway = await req("PUT", "/api/settings/keys/runway", { key: "key_runway_direct_123456" });
  assert.equal(saveRunway.status, 200);
  const testRunway = await req("POST", "/api/settings/keys/runway/test", {});
  assert.equal(testRunway.status, 200);
  assert.match((await testRunway.json()).test.summary, /4,200 credits/i);

  const unlockedStatus = await (await req("GET", "/api/status")).json();
  assert.equal(unlockedStatus.ready, true);
  assert.equal(unlockedStatus.keys.runway.present, true);
  assert.equal(unlockedStatus.keys.minimax.present, false);

  // Verify Kling HS256 JWT generation for ak:sk credentials
  const token = buildKlingBearerToken("ak_demo_001:sk_secret_999", 1_700_000_000);
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
  assert.equal(payload.iss, "ak_demo_001");
  assert.equal(payload.exp, 1_700_001_800);
  assert.equal(payload.nbf, 1_699_999_995);
  const expectedSig = crypto.createHmac("sha256", "sk_secret_999").update(`${parts[0]}.${parts[1]}`).digest("base64url");
  assert.equal(parts[2], expectedSig);

  // Save & test Kling, BFL, Google, OpenAI, and ElevenLabs keys for downstream tests
  assert.equal((await req("PUT", "/api/settings/keys/kling", { key: "ak_live_test:sk_live_secret" })).status, 200);
  assert.equal((await req("POST", "/api/settings/keys/kling/test", {})).status, 200);
  assert.equal((await req("PUT", "/api/settings/keys/bfl", { key: "bfl_live_key_12345" })).status, 200);
  assert.equal((await req("POST", "/api/settings/keys/bfl/test", {})).status, 200);
  assert.equal((await req("PUT", "/api/settings/keys/google", { key: "AIzaSyMockGoogleDirectKey123" })).status, 200);
  assert.equal((await req("POST", "/api/settings/keys/google/test", {})).status, 200);
  setKey("openai", "sk-proj-openai-direct-test-12345");
  setKey("elevenlabs", "sk-eleven-direct-test-12345");
});

test("2. First-party Keyframe Lab & In-Context Edit (OpenAI gpt-image-2.6-sunburst, BFL Kontext Pro, Gemini 3.1 Flash Image) + Handoff + Library Reroll/Reuse", async () => {
  // A. OpenAI gpt-image-2.6-sunburst in-context edit (multipart /v1/images/edits + quality + background)
  const estOai = await req("POST", "/api/estimate/image", {
    provider: "openai",
    model: "gpt-image-2.6-sunburst",
    prompt: "Relight scene to golden hour tungsten rim light while preserving wardrobe",
    aspect: "16:9",
    count: 2,
    sheetPreset: "edit",
    referenceImages: [IMG_FIXTURE],
    quality: "high",
    background: "opaque",
  });
  assert.equal(estOai.status, 200);
  const oaiQuote = await estOai.json();
  assert.ok(oaiQuote.estimate.totalUsd > 0);

  const subOai = await req("POST", "/api/jobs/image", {
    provider: "openai",
    model: "gpt-image-2.6-sunburst",
    prompt: "Relight scene to golden hour tungsten rim light while preserving wardrobe",
    aspect: "16:9",
    count: 2,
    sheetPreset: "edit",
    referenceImages: [IMG_FIXTURE],
    quality: "high",
    background: "opaque",
    quoteId: oaiQuote.quote.quoteId,
    idempotencyKey: "fp-oai-edit-1",
  });
  assert.equal(subOai.status, 200);
  const oaiJob = await waitForJob((await subOai.json()).job.id);
  assert.equal(oaiJob.status, "succeeded");
  assert.equal(oaiJob.outputs.length, 2);
  assert.equal(oaiEditsHit, 1);

  // Promote rendered variation #2 into uploads for 1-click Start Frame / End Frame / + Look / + @Element handoff
  const promRes = await req("POST", `/api/jobs/${oaiJob.id}/promote-upload`, { outputIndex: 1, kind: "image" });
  assert.equal(promRes.status, 200);
  const promoted = (await promRes.json()).upload;
  assert.equal(promoted.kind, "image");
  assert.ok(fs.existsSync(promoted.path));

  // Library Reuse Setup & Reroll on img_generate
  const reuseImgRes = await req("GET", `/api/jobs/${oaiJob.id}/reuse`);
  assert.equal(reuseImgRes.status, 200);
  const reuseImg = await reuseImgRes.json();
  assert.equal(reuseImg.provider, "openai");
  assert.equal(reuseImg.kind, "img_generate");
  assert.equal(reuseImg.template_request.sheetPreset, "edit");

  const rerollImgEstRes = await req("GET", `/api/estimate/reroll/${oaiJob.id}`);
  assert.equal(rerollImgEstRes.status, 200);
  const rerollImgEst = await rerollImgEstRes.json();
  const rerollImgSub = await req("POST", `/api/jobs/${oaiJob.id}/reroll`, {
    quoteId: rerollImgEst.quote.quoteId,
    idempotencyKey: "fp-oai-edit-reroll-1",
  });
  assert.equal(rerollImgSub.status, 200);
  const rerolledImgJob = await waitForJob((await rerollImgSub.json()).job.id);
  assert.equal(rerolledImgJob.status, "succeeded");
  assert.equal(oaiEditsHit, 2);

  // B. BFL FLUX.1 Kontext Pro in-context edit
  const estBfl = await req("POST", "/api/estimate/image", {
    provider: "bfl",
    model: "flux-kontext-pro",
    prompt: "Add wet rain reflections across asphalt",
    aspect: "16:9",
    count: 1,
    sheetPreset: "edit",
    referenceImages: [IMG_FIXTURE],
  });
  assert.equal(estBfl.status, 200);
  const bflQuote = await estBfl.json();
  const subBfl = await req("POST", "/api/jobs/image", {
    provider: "bfl",
    model: "flux-kontext-pro",
    prompt: "Add wet rain reflections across asphalt",
    aspect: "16:9",
    count: 1,
    sheetPreset: "edit",
    referenceImages: [IMG_FIXTURE],
    quoteId: bflQuote.quote.quoteId,
    idempotencyKey: "fp-bfl-kontext-1",
  });
  assert.equal(subBfl.status, 200);
  const bflJob = await waitForJob((await subBfl.json()).job.id);
  assert.equal(bflJob.status, "succeeded");
  assert.equal(bflKontextHit, 1);

  // C. Google Gemini 3.1 Flash Image (:generateContent)
  const estGem = await req("POST", "/api/estimate/image", {
    provider: "google",
    model: "gemini-3.1-flash-image-preview",
    prompt: "Swap jacket to distressed crimson leather",
    aspect: "16:9",
    count: 1,
    sheetPreset: "edit",
    referenceImages: [IMG_FIXTURE],
  });
  assert.equal(estGem.status, 200);
  const gemQuote = await estGem.json();
  const subGem = await req("POST", "/api/jobs/image", {
    provider: "google",
    model: "gemini-3.1-flash-image-preview",
    prompt: "Swap jacket to distressed crimson leather",
    aspect: "16:9",
    count: 1,
    sheetPreset: "edit",
    referenceImages: [IMG_FIXTURE],
    quoteId: gemQuote.quote.quoteId,
    idempotencyKey: "fp-gem-img-1",
  });
  assert.equal(subGem.status, 200);
  const gemJob = await waitForJob((await subGem.json()).job.id);
  assert.equal(gemJob.status, "succeeded");
  assert.equal(googleGeminiImgHit, 1);
});

test("3. First-party Video, Runway Act-Two & Kling Direct Lip-Sync + Library Keeper/Reroll/Reuse", async () => {
  // A. Runway Gen-4 Turbo (start + end + reference images)
  const estRw = await req("POST", "/api/estimate/provider-video", {
    provider: "runway",
    model: "gen4_turbo",
    prompt: "Steadicam push toward detective on rainy pier",
    duration: 5,
    aspect: "16:9",
    firstFrame: IMG_FIXTURE,
    lastFrame: IMG_TAIL_FIXTURE,
    referenceImages: [IMG_FIXTURE],
  });
  assert.equal(estRw.status, 200);
  const rwQuote = await estRw.json();
  assert.equal(rwQuote.estimate.totalUsd, 0.25); // 5s * $0.05/s

  const subRw = await req("POST", "/api/jobs/provider-video", {
    provider: "runway",
    model: "gen4_turbo",
    prompt: "Steadicam push toward detective on rainy pier",
    duration: 5,
    aspect: "16:9",
    firstFrame: IMG_FIXTURE,
    lastFrame: IMG_TAIL_FIXTURE,
    referenceImages: [IMG_FIXTURE],
    quoteId: rwQuote.quote.quoteId,
    idempotencyKey: "fp-rw-gen4-1",
  });
  assert.equal(subRw.status, 200);
  const rwJob = await waitForJob((await subRw.json()).job.id);
  assert.equal(rwJob.status, "succeeded");
  assert.equal(rwJob.kind, "mp_video");
  assert.equal(runwayI2vHit, 1);

  // Library Verdict ("kept"), Reuse Setup, and Reroll on mp_video
  const keepRes = await req("POST", `/api/jobs/${rwJob.id}/verdict`, { verdict: "kept" });
  assert.equal(keepRes.status, 200);
  assert.equal((await keepRes.json()).job.verdict, "kept");

  const reuseVid = await (await req("GET", `/api/jobs/${rwJob.id}/reuse`)).json();
  assert.equal(reuseVid.provider, "runway");
  assert.equal(reuseVid.kind, "mp_video");
  assert.equal(reuseVid.template_request.model, "gen4_turbo");

  const rwRerollEst = await (await req("GET", `/api/estimate/reroll/${rwJob.id}`)).json();
  const rwRerollSub = await req("POST", `/api/jobs/${rwJob.id}/reroll`, {
    quoteId: rwRerollEst.quote.quoteId,
    idempotencyKey: "fp-rw-gen4-reroll-1",
  });
  assert.equal(rwRerollSub.status, 200);
  const rwRerolled = await waitForJob((await rwRerollSub.json()).job.id);
  assert.equal(rwRerolled.status, "succeeded");
  assert.equal(runwayI2vHit, 2);

  // B. Runway Act-Two Character Performance
  const estAct2 = await req("POST", "/api/estimate/provider-video", {
    provider: "runway",
    model: "act_two",
    sourceVideo: SILENT_VID_FIXTURE,
    firstFrame: IMG_FIXTURE,
    aspect: "16:9",
    bodyControl: true,
    expressionIntensity: 4,
  });
  assert.equal(estAct2.status, 200);
  const act2Quote = await estAct2.json();
  const subAct2 = await req("POST", "/api/jobs/provider-video", {
    provider: "runway",
    model: "act_two",
    sourceVideo: SILENT_VID_FIXTURE,
    firstFrame: IMG_FIXTURE,
    aspect: "16:9",
    bodyControl: true,
    expressionIntensity: 4,
    quoteId: act2Quote.quote.quoteId,
    idempotencyKey: "fp-rw-act2-1",
  });
  assert.equal(subAct2.status, 200);
  const act2Job = await waitForJob((await subAct2.json()).job.id);
  assert.equal(act2Job.status, "succeeded");
  assert.equal(act2Job.lane, "recast");
  assert.equal(runwayActTwoHit, 1);

  // C. Kling Direct v2.5 Turbo (start + tail frame) & Kling Direct Lip-Sync
  const estKl = await req("POST", "/api/estimate/provider-video", {
    provider: "kling",
    model: "kling-v2-5-turbo",
    prompt: "Low-angle tracking shot down neon corridor",
    duration: 5,
    aspect: "16:9",
    firstFrame: IMG_FIXTURE,
    lastFrame: IMG_TAIL_FIXTURE,
  });
  assert.equal(estKl.status, 200);
  const klQuote = await estKl.json();
  const subKl = await req("POST", "/api/jobs/provider-video", {
    provider: "kling",
    model: "kling-v2-5-turbo",
    prompt: "Low-angle tracking shot down neon corridor",
    duration: 5,
    aspect: "16:9",
    firstFrame: IMG_FIXTURE,
    lastFrame: IMG_TAIL_FIXTURE,
    quoteId: klQuote.quote.quoteId,
    idempotencyKey: "fp-kl-v25-1",
  });
  assert.equal(subKl.status, 200);
  const klJob = await waitForJob((await subKl.json()).job.id);
  assert.equal(klJob.status, "succeeded");
  assert.equal(klingI2vHit, 1);

  const estKlLip = await req("POST", "/api/estimate/provider-video", {
    provider: "kling",
    model: "kling-lip-sync",
    sourceVideo: SILENT_VID_FIXTURE,
    audioPath: AUD_FIXTURE,
  });
  assert.equal(estKlLip.status, 200);
  const klLipQuote = await estKlLip.json();
  const subKlLip = await req("POST", "/api/jobs/provider-video", {
    provider: "kling",
    model: "kling-lip-sync",
    sourceVideo: SILENT_VID_FIXTURE,
    audioPath: AUD_FIXTURE,
    quoteId: klLipQuote.quote.quoteId,
    idempotencyKey: "fp-kl-lip-1",
  });
  assert.equal(subKlLip.status, 200);
  const klLipJob = await waitForJob((await subKlLip.json()).job.id);
  assert.equal(klLipJob.status, "succeeded");
  assert.equal(klLipJob.kind, "mp_lipsync");
  assert.equal(klLipJob.lane, "lipsync");
  assert.equal(klingLipsyncHit, 1);

  // D. Google Veo 3.1 GA (referenceImages + lastFrame + native audio flag)
  const estVeo = await req("POST", "/api/estimate/provider-video", {
    provider: "google",
    model: "veo-3.1-generate-001",
    prompt: "Handheld close-up inside rain-streaked taxi",
    duration: 6,
    aspect: "16:9",
    referenceImages: [IMG_FIXTURE],
    lastFrame: IMG_TAIL_FIXTURE,
    generateAudio: true,
  });
  assert.equal(estVeo.status, 200);
  const veoQuote = await estVeo.json();
  const subVeo = await req("POST", "/api/jobs/provider-video", {
    provider: "google",
    model: "veo-3.1-generate-001",
    prompt: "Handheld close-up inside rain-streaked taxi",
    duration: 6,
    aspect: "16:9",
    referenceImages: [IMG_FIXTURE],
    lastFrame: IMG_TAIL_FIXTURE,
    generateAudio: true,
    quoteId: veoQuote.quote.quoteId,
    idempotencyKey: "fp-veo31-1",
  });
  assert.equal(subVeo.status, 200);
  const veoJob = await waitForJob((await subVeo.json()).job.id);
  assert.equal(veoJob.status, "succeeded");
  assert.equal(googleVeoHit, 1);
});

test("4. Multi-Model Episode Slot: Runway Gen-4 Turbo slot renders ElevenLabs voice, muxes audio locally via FFmpeg, and exports kept take", async () => {
  const now = Date.now();
  getDb()
    .prepare(
      "INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_lead', 'Elena Vance', 'lead', '0SpgpJ4D3MpHCiWdyTg3', 'Elena Voice', ?, 'Charcoal trench coat', '{}', ?, ?)",
    )
    .run(JSON.stringify([IMG_FIXTURE]), now, now);

  const showRes = await req("POST", "/api/shows", {
    name: "Glass Harbor",
    format: "cinema",
  });
  assert.equal(showRes.status, 200);
  const show = (await showRes.json()).show;

  const epRes = await req("POST", "/api/episodes", {
    title: "Ep 1 — Pier 9",
    show_id: show.id,
    slots: 1,
  });
  assert.equal(epRes.status, 200);
  const createdEp = (await epRes.json()).episode;
  const epId = createdEp.id;
  const slotId = createdEp.slots[0].id;

  // Assign Runway Gen-4 Turbo directly on the Episode slot
  const patchSlot = await req("PATCH", `/api/slots/${slotId}`, {
    preset_id: "pr_lead",
    video_provider: "runway",
    video_model: "gen4_turbo",
    script: "Nobody leaves the harbor tonight.",
    notes: "Medium tracking shot through harbour fog",
  });
  assert.equal(patchSlot.status, 200);
  const updatedSlot = (await patchSlot.json()).episode.slots[0];
  assert.equal(updatedSlot.video_provider, "runway");
  assert.equal(updatedSlot.video_model, "gen4_turbo");
  assert.equal(updatedSlot.state, "ready");

  // Estimate slot run (ElevenLabs TTS + Runway Gen-4 Turbo ceiling)
  const estSlotRes = await req("POST", `/api/slots/${slotId}/estimate`, {
    customAction: "run",
  });
  assert.equal(estSlotRes.status, 200);
  const slotEst = await estSlotRes.json();
  assert.ok(slotEst.voice?.quote?.quoteId);
  assert.ok(slotEst.customVideo?.quote?.quoteId);

  // Produce slot (voice -> Runway Gen-4 Turbo video -> automatic FFmpeg voiceover mux!)
  const runSlotRes = await req("POST", `/api/slots/${slotId}/run`, {
    voiceQuoteId: slotEst.voice.quote.quoteId,
    customReviewQuoteId: slotEst.customVideo.quote.quoteId,
    idempotencyKey: "fp-ep-slot-run-1",
  });
  assert.equal(runSlotRes.status, 200);
  const runData = await runSlotRes.json();
  assert.ok(runData.voice?.id);
  assert.ok(runData.video?.id);
  assert.equal(runData.video.provider, "runway");
  assert.equal(runData.video.kind, "mp_video");

  const finishedVoice = await waitForJob(runData.voice.id);
  assert.equal(finishedVoice.status, "succeeded");
  const finishedVideo = await waitForJob(runData.video.id);
  assert.equal(finishedVideo.status, "succeeded");

  // Confirm SILENT_VID_FIXTURE had no audio originally, and the Episode Runway output WAS muxed with ElevenLabs audio!
  const silentProbe = await probe(SILENT_VID_FIXTURE);
  assert.equal(silentProbe.hasAudio, false);
  const renderedOutPath = finishedVideo.outputs[0].path;
  const muxedProbe = await probe(renderedOutPath);
  assert.equal(muxedProbe.hasAudio, true, "Expected Runway episode take to have ElevenLabs voiceover muxed into audio stream");

  // Mark the Runway take as Kept -> slot transitions to "kept" and Episode Export bundles it!
  const keepSlotTake = await req("POST", `/api/jobs/${finishedVideo.id}/verdict`, { verdict: "kept" });
  assert.equal(keepSlotTake.status, 200);

  const epAfterKeep = (await (await req("GET", `/api/episodes/${epId}`)).json()).episode;
  assert.equal(epAfterKeep.slots[0].state, "kept");
  assert.equal(epAfterKeep.slots[0].kept_job_id, finishedVideo.id);

  const exportRes = await req("POST", `/api/episodes/${epId}/export`, {});
  assert.equal(exportRes.status, 200);
  const exported = (await exportRes.json()).export;
  assert.equal(exported.items.length, 1);
  assert.ok(fs.existsSync(exported.items[0].file));
  assert.equal(exported.items[0].script, "Nobody leaves the harbor tonight.");
});
