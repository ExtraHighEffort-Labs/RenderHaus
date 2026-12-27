// I03d shared H3 input validation (higgsfield build spec §§4.1, 9, 10). Real ffmpeg/ffprobe
// fixtures, no network/provider spend: fetch is replaced by a throwing counter in an isolated
// H3_STUDIO_DATA_DIR. These tests exercise the actual shared validators used by both the raw
// planner and the motion-template boundary, not a mirrored copy of the rules.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-input-validation-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";
const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });

let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any) => {
  fetchCalls++;
  throw new Error(`network disabled in h3-input-validation tests: ${typeof input === "string" ? input : input.url}`);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const media = (name: string) => path.join(MEDIA, name);
const sha = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// ---------------------------------------------------------------- real synthetic fixtures

const PNG = media("plate.png");
ff("-f", "lavfi", "-i", "color=c=red:s=768x1344:r=24:d=1", "-frames:v", "1", PNG);
const JPEG = media("plate.jpg");
ff("-f", "lavfi", "-i", "color=c=green:s=768x1344:r=24:d=1", "-frames:v", "1", JPEG);
const WEBP = media("plate.webp");
ff("-f", "lavfi", "-i", "color=c=blue:s=768x1344:r=24:d=1", "-frames:v", "1", WEBP);
const IMG_MIN = media("min.png");
ff("-f", "lavfi", "-i", "color=c=red:s=256x256:r=24:d=1", "-frames:v", "1", IMG_MIN);
const IMG_MAX = media("max.png");
ff("-f", "lavfi", "-i", "color=c=red:s=5760x5760:r=24:d=1", "-frames:v", "1", IMG_MAX);
const IMG_SIDE_OVER = media("side_over.png");
ff("-f", "lavfi", "-i", "color=c=red:s=5762x2304:r=24:d=1", "-frames:v", "1", IMG_SIDE_OVER);
const IMG_SIDE_UNDER = media("side_under.png");
ff("-f", "lavfi", "-i", "color=c=red:s=254x254:r=24:d=1", "-frames:v", "1", IMG_SIDE_UNDER);
const IMG_ASPECT_MIN = media("aspect_min.png");
ff("-f", "lavfi", "-i", "color=c=red:s=256x640:r=24:d=1", "-frames:v", "1", IMG_ASPECT_MIN);
const IMG_ASPECT_MAX = media("aspect_max.png");
ff("-f", "lavfi", "-i", "color=c=red:s=640x256:r=24:d=1", "-frames:v", "1", IMG_ASPECT_MAX);
const IMG_ASPECT_OVER = media("aspect_over.png");
ff("-f", "lavfi", "-i", "color=c=red:s=250x650:r=24:d=1", "-frames:v", "1", IMG_ASPECT_OVER);
const IMG_CORRUPT = media("corrupt.png");
fs.writeFileSync(IMG_CORRUPT, "this is not an image\n");
let IMG_RENAMED_MP4 = "";

const video = (name: string, size: string, seconds: number, args: string[] = []) => {
  const p = media(name);
  ff("-f", "lavfi", "-i", `color=c=gray:s=${size}:r=24:d=${seconds}`, ...args, p);
  return p;
};
const V_MIN = video("v_min.mp4", "256x256", 2);
const V_MAX = video("v_max.mp4", "5760x2304", 2, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_SIDE_OVER = video("v_side_over.mp4", "5762x2304", 2, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_ASPECT_MIN = video("v_aspect_min.mp4", "256x640", 2, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_ASPECT_MAX = video("v_aspect_max.mp4", "640x256", 2, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_2S = video("v_2s.mp4", "320x320", 2, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
IMG_RENAMED_MP4 = media("renamed_image.png");
fs.copyFileSync(V_2S, IMG_RENAMED_MP4);
const V_15S = video("v_15s.mp4", "320x320", 15, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_8S = video("v_8s.mp4", "320x320", 8, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_1_9S = video("v_1_9s.mp4", "320x320", 1.9, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_15_1S = video("v_15_1s.mp4", "320x320", 15.1, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
const V_H265 = video("v_h265.mp4", "320x320", 2, ["-c:v", "libx265", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"]);
const V_MPEG4 = video("v_mpeg4.mp4", "320x320", 2, ["-c:v", "mpeg4"]);

const fpsVideo = (name: string, rate: string) => {
  const p = media(name);
  ff("-f", "lavfi", "-i", `color=c=gray:s=256x256:r=${rate}:d=2`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", p);
  return p;
};
const V_FPS_MIN = fpsVideo("v_fps_min.mp4", "24000/1001");
const V_FPS_MAX = fpsVideo("v_fps_max.mp4", "60");
const V_FPS_LOW = fpsVideo("v_fps_low.mp4", "23");
const V_FPS_HIGH = fpsVideo("v_fps_high.mp4", "61");

const V_AAC = media("v_aac.mp4");
ff("-f", "lavfi", "-i", "color=c=gray:s=320x320:r=24:d=2", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", V_AAC);
const V_MP3A = media("v_mp3.mp4");
ff("-f", "lavfi", "-i", "color=c=gray:s=320x320:r=24:d=2", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "libmp3lame", "-shortest", V_MP3A);
const V_PCM_MOV = media("v_pcm.mov");
ff("-f", "lavfi", "-i", "color=c=gray:s=320x320:r=24:d=2", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-shortest", V_PCM_MOV);
const V_WEBM = media("v_vp9.webm");
ff("-f", "lavfi", "-i", "color=c=gray:s=320x320:r=24:d=2", "-c:v", "libvpx-vp9", "-b:v", "200k", V_WEBM);
const V_RENAMED_PNG = media("v_renamed_png.mp4");
fs.copyFileSync(PNG, V_RENAMED_PNG);
const V_CORRUPT = media("corrupt.mp4");
fs.writeFileSync(V_CORRUPT, "not a video\n");

const audio = (name: string, seconds: number, ext = "mp3") => {
  const p = media(name);
  ff("-f", "lavfi", "-i", `sine=f=440:d=${seconds}`, "-f", ext, p);
  return p;
};
const A_MP3 = audio("a.mp3", 2);
const A_WAV = media("a.wav");
ff("-f", "lavfi", "-i", "sine=f=440:d=2", A_WAV);
const A_SHORT_MP3 = audio("a_short.mp3", 1.2);
const A_SHORT_WAV = media("a_short.wav");
ff("-f", "lavfi", "-i", "sine=f=440:d=1.2", A_SHORT_WAV);
const A_LONG = audio("a_long.mp3", 15.2);
const A_M4A = media("a.m4a");
ff("-f", "lavfi", "-i", "sine=f=440:d=2", "-c:a", "aac", A_M4A);
const A_CORRUPT = media("corrupt.mp3");
fs.writeFileSync(A_CORRUPT, "not audio\n");

// ---------------------------------------------------------------- shared validator API

const V = await import("../src/core/h3-input-validation.js");
const { probe } = await import("../src/core/media.js");
const { planGenerate, PlanError, LIMITS } = await import("../src/core/h3plan.js");
const { getDb } = await import("../src/core/db.js");
const { createJob } = await import("../src/core/jobs.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook, getBudgetReservation } = await import("../src/core/provenance.js");
const { setKey } = await import("../src/core/secrets.js");
const { updateSettings } = await import("../src/core/settings.js");
const svc = await import("../src/core/services.js");
const { compileMotionTemplateRequest, TemplateRequestError, AudioDurationConflictError } = await import("../src/core/preset-services.js");

type Issue = { code: string; message: string };
const issuesOf = async (fn: (pr: any) => Issue[], file: string): Promise<Issue[]> => {
  try {
    return fn(await V.probeExistingFile(file, "Fixture"));
  } catch (e) {
    if (e instanceof V.H3InputValidationError) return e.issues;
    throw e;
  }
};
const messages = (issues: Issue[]) => issues.map((i) => i.message).join(" ");
const expectOk = async (file: string, fn: (pr: any) => Issue[]) => {
  assert.deepEqual(await issuesOf(fn, file), [], `${path.basename(file)} should be valid`);
};
const expectIssue = async (file: string, fn: (pr: any) => Issue[], re: RegExp) => {
  const issues = await issuesOf(fn, file);
  assert.ok(issues.length, `${path.basename(file)} should be rejected`);
  assert.match(messages(issues), re);
};

// ---------------------------------------------------------------- decimal byte limits

test("media byte limits are conservative decimal boundaries, inclusive", () => {
  assert.equal(LIMITS.imageBytes, 30_000_000);
  assert.equal(LIMITS.videoBytes, 50_000_000);
  assert.equal(LIMITS.audioBytes, 15_000_000);
  assert.equal(V.H3_MEDIA_LIMITS.imageBytes, 30_000_000);
  assert.equal(V.H3_MEDIA_LIMITS.videoBytes, 50_000_000);
  assert.equal(V.H3_MEDIA_LIMITS.audioBytes, 15_000_000);
});

test("exact decimal image/video/audio bytes pass; one byte over fails", async () => {
  // Size-only boundaries use controlled bytes over real probed metadata (no giant tracked fixtures).
  const img = await probe(PNG);
  assert.deepEqual(V.inspectImageProbe({ ...img, bytes: 30_000_000 }, "Image"), []);
  assert.match(messages(V.inspectImageProbe({ ...img, bytes: 30_000_001 }, "Image")), /30,000,000 bytes/);

  const vid = await probe(V_2S);
  assert.deepEqual(V.inspectReferenceVideoProbe({ ...vid, bytes: 50_000_000 }, "Video"), []);
  assert.match(messages(V.inspectReferenceVideoProbe({ ...vid, bytes: 50_000_001 }, "Video")), /50,000,000 bytes/);

  const aud = await probe(A_WAV);
  assert.deepEqual(V.inspectReferenceAudioProbe({ ...aud, bytes: 15_000_000 }, "Audio"), []);
  assert.match(messages(V.inspectReferenceAudioProbe({ ...aud, bytes: 15_000_001 }, "Audio")), /15,000,000 bytes/);
});

// ---------------------------------------------------------------- images

test("actual image type/dimensions/aspect: real JPG/PNG/WEBP and inclusive 256/5760 sides, 0.4/2.5 aspect", async () => {
  await expectOk(PNG, (pr) => V.inspectImageProbe(pr, "Image"));
  await expectOk(JPEG, (pr) => V.inspectImageProbe(pr, "Image"));
  await expectOk(WEBP, (pr) => V.inspectImageProbe(pr, "Image"));
  await expectOk(IMG_MIN, (pr) => V.inspectImageProbe(pr, "Image"));
  await expectOk(IMG_MAX, (pr) => V.inspectImageProbe(pr, "Image"));
  await expectOk(IMG_ASPECT_MIN, (pr) => V.inspectImageProbe(pr, "Image"));
  await expectOk(IMG_ASPECT_MAX, (pr) => V.inspectImageProbe(pr, "Image"));
  await expectIssue(IMG_SIDE_OVER, (pr) => V.inspectImageProbe(pr, "Image"), /256–5760 px/);
  await expectIssue(IMG_SIDE_UNDER, (pr) => V.inspectImageProbe(pr, "Image"), /256–5760 px/);
  await expectIssue(IMG_ASPECT_OVER, (pr) => V.inspectImageProbe(pr, "Image"), /aspect ratio must be 0\.4–2\.5/);
});

test("renamed/corrupt media is rejected by actual content, never by extension or missing dimensions", async () => {
  await expectIssue(IMG_CORRUPT, (pr) => V.inspectImageProbe(pr, "Image"), /decodable|actual JPG/);
  await expectIssue(IMG_RENAMED_MP4, (pr) => V.inspectImageProbe(pr, "Image"), /actual JPG, JPEG, PNG or WEBP/);
  await expectIssue(V_RENAMED_PNG, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /actual MP4 or MOV/);
  await expectIssue(V_CORRUPT, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /decodable|actual MP4 or MOV/);
  const pngAsImage = await probe(PNG);
  assert.match(
    messages(V.inspectReferenceVideoProbe({ ...pngAsImage, kind: "video" }, "Video")),
    /actual MP4 or MOV/,
    "sanity: programmatic mismatch is not silently accepted",
  );
});

test("pre-upload revalidation inspects the actual path about to be uploaded, not earlier metadata", async () => {
  const { validatePreparedInputs } = await import("../src/core/h3run.js");
  const params = (referenceImages: string[], referenceVideos: string[] = []): any => ({
    mode: "ref2va", prompt: "Preflight.", finalPrompt: "Preflight.", resolution: "768P", duration: 5, ratio: "16:9",
    referenceImages, referenceVideos, audioReference: null, soundtrack: "h3",
    segments: [{ index: 0, start: 0, end: 5, durationParam: 5, trimTo: null, status: "pending" }], warnings: [],
  });
  await validatePreparedInputs(params([PNG]));
  await assert.rejects(validatePreparedInputs(params([IMG_SIDE_UNDER])), /Reference image 1 must be 256–5760 px/);
  await assert.rejects(validatePreparedInputs(params([PNG], [V_MPEG4])), /H\.264 or H\.265/);
});

// ---------------------------------------------------------------- reference video

test("reference video: actual MP4/MOV + H264/H265, AAC/MP3 audio, sides/aspect, 23.976–60 fps", async () => {
  await expectOk(V_MIN, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_MAX, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_ASPECT_MIN, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_ASPECT_MAX, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_H265, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_AAC, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_MP3A, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_FPS_MIN, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));
  await expectOk(V_FPS_MAX, (pr) => V.inspectReferenceVideoProbe(pr, "Video"));

  await expectIssue(V_SIDE_OVER, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /256–5760 px/);
  await expectIssue(V_MPEG4, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /H\.264 or H\.265/);
  await expectIssue(V_PCM_MOV, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /audio codec must be AAC or MP3/);
  await expectIssue(V_WEBM, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /actual MP4 or MOV/);
  await expectIssue(V_FPS_LOW, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /23\.976–60 fps/);
  await expectIssue(V_FPS_HIGH, (pr) => V.inspectReferenceVideoProbe(pr, "Video"), /23\.976–60 fps/);
});

test("reference clips: inclusive 2/15 s, independent summed video total <=15 s", async () => {
  await expectOk(V_2S, (pr) => V.inspectReferenceClipDuration(pr.durationS, "Clip"));
  await expectOk(V_15S, (pr) => V.inspectReferenceClipDuration(pr.durationS, "Clip"));
  await expectIssue(V_1_9S, (pr) => V.inspectReferenceClipDuration(pr.durationS, "Clip"), /must be 2–15 s/);
  await expectIssue(V_15_1S, (pr) => V.inspectReferenceClipDuration(pr.durationS, "Clip"), /must be 2–15 s/);
  assert.deepEqual(V.inspectReferenceVideoTotal([7, 8]), []);
  assert.match(messages(V.inspectReferenceVideoTotal([8, 8])), /total 16\.0 s; H3 allows 15 s/);
});

test("raw planner shares the same video validators and enforces count/last-only/mix/independent totals", async () => {
  const base = { prompt: "Video reference.", mode: "ref2va" as const, duration: 5, aspect: "16:9" };
  await assert.rejects(
    planGenerate({ ...base, referenceVideos: [V_MPEG4] }),
    (e: Error) => e instanceof PlanError && /H\.264 or H\.265/.test(e.message),
  );
  await assert.rejects(
    planGenerate({ ...base, referenceVideos: [V_8S, V_8S] }),
    (e: Error) => e instanceof PlanError && /allows 15 s in total/.test(e.message),
  );
  await assert.rejects(
    planGenerate({ ...base, referenceVideos: [V_2S, V_2S, V_2S, V_2S] }),
    (e: Error) => e instanceof PlanError && /At most 3 reference videos/.test(e.message),
  );
  await assert.rejects(
    planGenerate({ prompt: "Last only.", mode: "fl2va", lastFrame: PNG, duration: 5 }),
    (e: Error) => e instanceof PlanError && /needs a first frame when a last frame/.test(e.message),
  );
  await assert.rejects(
    planGenerate({ ...base, referenceImages: [PNG], firstFrame: PNG }),
    (e: Error) => e instanceof PlanError && /can't mix first\/last frames/.test(e.message),
  );
  // Independent totals: 15 s of video plus 15 s of audio is within each separate cap.
  const both = await planGenerate({ ...base, duration: 15, referenceVideos: [V_15S], audioReference: { path: audio("a_15.mp3", 15) } });
  assert.equal(both.params.referenceVideos.length, 1);
  assert.equal(both.params.audioPath != null, true);
});

// ---------------------------------------------------------------- reference audio

test("reference audio: actual WAV/MP3 only; WAV PCM is valid; >15 s and invalid containers fail", async () => {
  await expectOk(A_MP3, (pr) => V.inspectReferenceAudioProbe(pr, "Audio"));
  await expectOk(A_WAV, (pr) => V.inspectReferenceAudioProbe(pr, "Audio"));
  await expectIssue(A_M4A, (pr) => V.inspectReferenceAudioProbe(pr, "Audio"), /audio file in actual WAV or MP3/);
  await expectIssue(A_LONG, (pr) => V.inspectReferenceAudioProbe(pr, "Audio"), /must be 2–15 s/);
  await expectIssue(A_CORRUPT, (pr) => V.inspectReferenceAudioProbe(pr, "Audio"), /decodable|audio file/);
});

test("short valid audio gains an explicit prepared >=2 s derivative; original+prepared facts differ", async () => {
  const prepared = await V.prepareReferenceAudio(A_SHORT_MP3, "Audio");
  assert.equal(prepared.derived, true);
  assert.ok(prepared.originalDurationS > 1.1 && prepared.originalDurationS < 1.4);
  assert.ok(prepared.durationS >= 2 - 1e-6 && prepared.durationS <= 2.01);
  assert.equal(prepared.originalSha256, sha(A_SHORT_MP3));
  assert.notEqual(prepared.sha256, prepared.originalSha256, "prepared derivative hash is recorded separately");
  assert.equal(prepared.bytes, fs.statSync(prepared.path).size);
  assert.match(prepared.path, /prepared[\\/]audio/);

  const wav = await V.prepareReferenceAudio(A_SHORT_WAV, "Audio");
  assert.equal(wav.derived, true);
  assert.match(wav.path, /\.wav$/);
  const wavProbe = await probe(wav.path);
  assert.equal(wavProbe.audioCodec, "pcm_s16le", "WAV padding stays PCM, not the video AAC/MP3 rule");
  assert.ok(wavProbe.durationS! >= 2);
});

test("raw planner rejects a >15 s ready reference and treats pending voice with durationS:null", async () => {
  await assert.rejects(
    planGenerate({ prompt: "Too long.", mode: "ref2va", referenceImages: [PNG], audioReference: { path: A_LONG }, duration: "auto" }),
    (e: Error) => e instanceof PlanError && /2–15 s/.test(e.message),
  );
});

// ---------------------------------------------------------------- output duration

test("explicit output duration requires a finite integer number 4–15; numeric strings/NaN/fractions fail", async () => {
  const base = { prompt: "Duration.", mode: "t2va" as const, aspect: "16:9" };
  for (const bad of ["5", NaN, 5.5, 3, 16, Infinity]) {
    await assert.rejects(
      planGenerate({ ...base, duration: bad as never }),
      (e: Error) => e instanceof PlanError && /whole number of seconds from 4 to 15/.test(e.message),
      `duration ${String(bad)} must fail`,
    );
  }
  assert.equal((await planGenerate({ ...base, duration: 4 })).params.segments[0].durationParam, 4);
  assert.equal((await planGenerate({ ...base, duration: 15 })).params.segments[0].durationParam, 15);
  const noDuration = await planGenerate({ ...base } as never);
  assert.equal(noDuration.params.segments[0].durationParam, 5, "existing undefined default stays compatible");
  assert.throws(() => V.assertOutputDuration("5"), (e: Error) => e instanceof V.H3InputValidationError);
});

// ---------------------------------------------------------------- long pending voice

test("long pending script has no chars/14 heuristic: free quote, admission and raw planner all use the 15 s worst case", async () => {
  getDb();
  const text = "A very long pending voice line. ".repeat(30); // >210 code points
  assert.ok([...text].length > 210);
  const estimate = { provider: "elevenlabs" as const, totalUsd: 0, lines: [], units: { kind: "characters" as const, value: [...text].length }, notes: [] };
  const voice = createJob({
    provider: "elevenlabs",
    kind: "el_tts",
    lane: "voice",
    params: { text, characters: [...text].length, modelId: "eleven_v4", voiceId: "0SpgpJ4D3MpHCiWdyTg3" },
    estimate,
    source: "mcp",
  });

  const input = { prompt: "Image 1 speaks.", mode: "ref2va" as const, referenceImages: [PNG], audioReference: { jobId: voice.id }, duration: "auto" as const };
  const planned = await planGenerate(input);
  assert.equal(planned.dependsOn, voice.id);
  assert.equal(planned.params.segments[0].durationParam, 15, "15 s worst case, not chars/14");
  assert.equal(planned.estimate.totalUsd, +(15 * 0.08).toFixed(4));
  assert.ok(planned.params.warnings.some((w) => /15 s worst case/.test(w)));

  const free = await svc.estimateGenerate(input);
  assert.equal(free.estimate.totalUsd, +(15 * 0.08).toFixed(4), "free quote reserves the same 15 s worst case");

  setKey("minimax", "mm-test-key-0123456789abcd");
  setKey("elevenlabs", "el-test-key-0123456789abcd");
  updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 10_000 } });
  const admitted = await svc.submitGenerate(input, { source: "dashboard" });
  assert.equal(admitted.status, "waiting");
  assert.equal(admitted.estimateUsd, +(15 * 0.08).toFixed(4), "admitted reservation uses 15 s too");
  assert.equal(getBudgetReservation(admitted.id)!.remainingMicroUsd, 1_200_000);
  assert.equal(fetchCalls, 0, "pending voice never triggers a provider call");
});

// ---------------------------------------------------------------- template boundary

test("template compile validates managed look images and prepares short audio before quote/manifest", async () => {
  getDb();
  const now = Date.now();
  getDb().prepare("INSERT INTO presets (id, name, role, ref_images, created_at, updated_at) VALUES ('pr_iv', 'Validation', 'anchor', '[]', ?, ?)").run(now, now);
  const imgSnap = await snapshotAsset(PNG);
  const look = insertCharacterLook({
    characterId: "pr_iv",
    lookKey: "default",
    revision: 1,
    displayName: "Valid 768×1344",
    state: "locked",
    orderedAssets: [{ assetSha256: imgSnap.sha256, displayName: "plate.png", ordinal: 1 }],
    continuityNotes: "",
    visualLook: "flat",
    lockedAt: now,
  });
  const badImgSnap = await snapshotAsset(IMG_SIDE_UNDER);
  const badLook = insertCharacterLook({
    characterId: "pr_iv",
    lookKey: "small",
    revision: 1,
    displayName: "Too small",
    state: "locked",
    orderedAssets: [{ assetSha256: badImgSnap.sha256, displayName: "small.png", ordinal: 1 }],
    continuityNotes: "",
    visualLook: "flat",
    lockedAt: now,
  });
  const req = (over: Record<string, unknown> = {}) => ({
    motionPreset: { id: "locked-presenter", version: 1 },
    lookRevisionId: look.id,
    fields: {},
    duration: "auto",
    aspect: "9:16",
    resolutionPolicy: "preview_first",
    deliverySoundtrack: "h3",
    ...over,
  });

  const compiled = await compileMotionTemplateRequest(req({ script: "Short line.", audioReference: { path: A_SHORT_MP3 } }));
  assert.equal(compiled.validation.audio.durationS, 2);
  assert.equal(compiled.validation.audio.preparation?.derived, true);
  assert.equal(compiled.validation.audio.preparation?.preparedDurationS, 2);
  assert.notEqual(compiled.validation.audio.preparation?.originalSha256, compiled.validation.audio.preparation?.preparedSha256);
  assert.ok(compiled.warnings.some((w) => /silence-padded 2\.00 s derivative/.test(w)));
  const p = await (await import("../src/core/preset-services.js")).prepareMotionTemplateRequest(req({ script: "Short line.", audioReference: { path: A_SHORT_MP3 } }));
  const audioMedia = p.manifest.media.find((m) => m.kind === "audio")!;
  assert.equal(audioMedia.sha256, p.audio.preparation!.sha256, "manifest points at the prepared bytes, not the original");
  assert.equal(audioMedia.probe!.durationS, 2);
  assert.equal(p.manifest.request.durationS, 4, "max(4, ceil(2 - 0.001))");
  assert.equal(p.audio.preparation!.originalSha256, sha(A_SHORT_MP3));

  await assert.rejects(
    compileMotionTemplateRequest(req({ lookRevisionId: badLook.id })),
    (e: Error) => e instanceof TemplateRequestError && /256–5760 px/.test(e.message),
  );
  await assert.rejects(
    compileMotionTemplateRequest(req({ script: "x", audioReference: { path: A_M4A } })),
    (e: Error) => e instanceof TemplateRequestError && /audio file in actual WAV or MP3/.test(e.message),
  );
  await assert.rejects(
    compileMotionTemplateRequest(req({ duration: "5" })),
    (e: Error) => e instanceof TemplateRequestError && /whole number of seconds from 4 to 15/.test(e.message),
  );
  await assert.rejects(
    compileMotionTemplateRequest(req({ script: "Too long.", audioReference: { path: A_LONG } })),
    (e: Error) => e instanceof AudioDurationConflictError && /at most 15 s of speech/.test(e.message),
  );
  assert.equal(fetchCalls, 0, "invalid/free template calls spend nothing");
});
