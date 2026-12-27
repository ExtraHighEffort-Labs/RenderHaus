import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createCanvas } from "@napi-rs/canvas";
import { execFileSync } from "node:child_process";
import { compose, duration, sceneSchema, soundCues } from "../src/shared/production.js";
import { camera, ease } from "../src/shared/stage.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-cut-"));
process.env.RENDERHAUS_DATA_DIR = dir;
const { app } = await import("../src/server/app.js");
const { stopRunner } = await import("../src/core/runner.js");
stopRunner(); // Each job is advanced explicitly under its test's transport.
const { closeDb } = await import("../src/core/db.js");
const { ffmpeg, probe, countVideoFrames } = await import("../src/core/media.js");
const { saveUpload } = await import("../src/core/services.js");
const { updateSettings } = await import("../src/core/settings.js");
const { runWithStudioContext } = await import("../src/core/studio-context.js");
const { getJob } = await import("../src/core/jobs.js");
const { advanceDryRunJob } = await import("../src/core/dry-run.js");
const { demoPage } = await import("../src/core/production-pages.js");
const { saveVoiceAlignment } = await import("../src/core/voice.js");
const { detectFocus } = await import("../src/core/productions.js");
after(() => { closeDb(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

async function api(route: string, body?: unknown, status = 200) {
  const res = await app.request("http://localhost/api/productions" + route, {
    method: body ? "POST" : "GET", headers: { Host: "localhost", "X-H3-Studio": "1", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  assert.equal(res.status, status, text.slice(0, 300));
  return JSON.parse(text);
}

test("launch timing, contextual zoom and aspect overrides", () => {
  const p = compose({ name: "Notebook", feature: "Knowledge", marks: [{ at: 1, x: 0.9, y: 0.2 }] });
  assert.equal(duration(p), 30);
  assert.ok(camera(p.scenes[1], 1, "tiktok", "linear").zoom > camera(p.scenes[1], 1, "youtube", "linear").zoom);
  assert.equal(ease(0.5, "ease-in"), 0.125);
  const s = sceneSchema.parse({ frames: [{ at: 0, x: 0, y: 0, zoom: 1 }, { at: 2, x: 1, y: 1, zoom: 2 }],
    variants: { instagram: { x: 0.3 } } });
  assert.equal(camera(s, 1, "instagram", "smooth").x, 0.3);
  assert.equal(camera(s, 1, "youtube", "smooth").x, 0.5);
  const diff = Buffer.alloc(96 * 54 * 2);
  diff.fill(255, 96 * 54 + 15, 96 * 54 + 38);
  assert.equal(detectFocus(diff)[0].kind, "focus");
  assert.equal(detectFocus(Buffer.alloc(96 * 54 * 2)).length, 0);
  // A far, unrelated blinking caret must not drag the focus across the image.
  diff.fill(255,diff.length-5);
  assert.deepEqual(detectFocus(diff)[0].region,[15/96,0,23/96,1/54]);
  diff.fill(255,96*54);
  assert.deepEqual(detectFocus(diff),[]);
  diff.fill(0,96*54+2000);
  assert.deepEqual(detectFocus(diff),[]);
  assert.ok(detectFocus(diff,96,54,[.12])[0].region![2]>=.5);
});

test("stable kit snapshots, revision conflicts, invalid media and workspace isolation", async () => {
  const kit = await api("/documents", { kind: "kit", value: { name: "Labs", accent: "#abcdef" } });
  const cut = await api("/compose", { name: "Demo", feature: "Feature", kitId: kit.id });
  const edit = { kind: "kit", id: kit.id, revision: 1, value: { name: "Labs", accent: "#112233" } };
  await api("/documents", edit);
  await api("/documents", edit, 409);
  assert.equal((await api("/documents/production/" + cut.id)).value.kit.accent, "#abcdef");
  await api("/documents", { kind: "kit", value: { name: "Bad", logo: "../file.png" } }, 422);
  await api("/documents", { kind: "component", value: { source: "f".repeat(64) } }, 400);
  await api("/documents", { kind: "component", value: { masks: [{ x: 0.99, y: 0, width: 0.2, height: 0.2 }] } }, 422);
  await runWithStudioContext({ workspaceId: "other", dataDir: path.join(dir, "other") }, async () => {
    await api("/documents/production/" + cut.id, undefined, 400);
    assert.deepEqual((await api("")).kits, []);
  });
});

test("sound is quote-bound, idempotent and reusable with captions", async () => {
  updateSettings({ dryRun: true });
  const p = await api("/documents", { kind: "production", value: {
    name: "Narrated", scenes: [{}], script: "Hi", kit: { voiceId: "rh_dryrun_aria", stability: 0.35 },
  } });
  const input = { id: p.id, revision: 1, step: "estimate" };
  const voice = await api("/audio", input);
  assert.equal(voice.voiceSettings.stability, 0.35);
  const effect = { text: "Soft mechanical switch", seconds: 0.5 };
  const q = await api("/audio", { ...input, effect });
  assert.equal(q.estimate.units.kind, "seconds");
  assert.equal(q.estimate.totalMicroUsd, 1000);
  const request = { ...input, step: "submit", effect, quoteId: q.quote.quoteId, idempotencyKey: "effect-first" };
  await api("/audio", { ...request, quoteId: undefined }, 400);
  await api("/audio", { ...request, effect: { ...effect, seconds: 2 } }, 409);
  const { job } = await api("/audio", request);
  assert.equal((await api("/audio", request)).job.id, job.id);
  assert.equal(job.kind, "el_sfx");
  await advanceDryRunJob(getJob(job.id)!, { extend() {} });
  assert.equal(getJob(job.id)?.actualUsd, 0);
  const audio = await api("/media", { jobId: job.id });
  const captions = { narration: audio.id, script: "Hi", length: 1 };
  await api("/captions", captions, 400);
  assert.equal((await api("/captions", { ...captions, narration: null })).timing, "estimated");
  saveVoiceAlignment(audio.id, { characters: ["H", "i"], characterStartTimesSeconds: [0.04, 0.2], characterEndTimesSeconds: [0.19, 0.36] });
  assert.equal((await api("/captions", captions)).timing, "aligned");
});

test("real FFmpeg cut from browser footage, still, mix and masks to landscape, portrait and Pages", { timeout: 120000 }, async () => {
  const file = path.join(dir, "screen.webm");
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=15:duration=0.55", "-f", "lavfi", "-i",
    "sine=frequency=400:duration=0.55", "-c:v", "libvpx", "-c:a", "libopus", file], "quick");
  const video = await api("/media", { uploadId: (await saveUpload("record.webm", fs.readFileSync(file))).id });
  const still = createCanvas(160, 90);
  const g = still.getContext("2d"); g.fillStyle = "#ff0000"; g.fillRect(0, 0, 160, 90);
  const image = await api("/media", { uploadId: (await saveUpload("still.png", still.toBuffer("image/png"))).id });
  const promo = await api("/compose", { name: "Launch", feature: "Short capture", source: video.id });
  assert.ok(promo.value.scenes[1].marks.some((m: { kind: string; at: number }) => m.kind === "focus" && m.at > video.duration));
  const reveal = await api("/compose", { name: "Launch", feature: "Still", source: image.id });
  assert.equal(reveal.value.scenes[1].frames.length, 2);
  const effectFile = path.join(dir, "effect.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=700:duration=0.45", effectFile], "quick");
  const audio = await api("/media", { uploadId: (await saveUpload("effect.wav", fs.readFileSync(effectFile))).id });
  const cut = await api("/documents", { kind: "production", value: {
    name: "Docs </title><script>", kit: { name: "Lab", logo: image.id, mascot: video.id, clickSound: audio.id },
    bed: audio.id, narration: audio.id, captions: [{ start: 0.1, end: 0.45, text: "Look here" }],
    scenes: [
      { source: video.id, duration: 0.7, masks: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
        marks: [{ at: 0.3, x: 0.8, y: 0.25, label: "Try <this>" }] },
      { source: image.id, duration: 0.5, transition: "cut", masks: [{ mode: "cover", x: 0.3, y: 0.3, width: 0.4, height: 0.4 }] },
    ],
  } });
  assert.equal(soundCues(cut.value.scenes[0], cut.value.kit, true)[0].at, 0.3);
  const html = demoPage(cut.value, "youtube");
  assert.match(html, /Try &lt;this&gt;/);
  assert.doesNotMatch(html, /<script>|\/files\/|voiceId/);
  let task = await api("/export", { id: cut.id, revision: 1, formats: ["youtube","tiktok","instagram","square","x"], pages: true }, 202);
  const replacement = structuredClone(cut.value);
  replacement.scenes[0].source = image.id;
  await api("/documents", { kind: "production", id: cut.id, revision: 1, value: replacement });
  while (task.state === "rendering") { await wait(150); task = await api("/export/" + task.id); }
  assert.equal(task.state, "ready", task.error);
  assert.equal(task.revision, 1);
  const output = path.join(dir, "exports", task.id);
  assert.equal((await probe(path.join(output, "tiktok.mp4"))).height, 1920);
  assert.equal((await probe(path.join(output, "instagram.mp4"))).height, 1350);
  assert.equal((await probe(path.join(output, "x.mp4"))).width, 1600);
  assert.equal((await probe(path.join(output, "square.mp4"))).width, 1080);
  assert.equal(await countVideoFrames(path.join(output, "youtube.mp4")), 36);
  for (const name of ["youtube", "tiktok"]) {
    // Check real encoded pixels, not the editable document. The center of the red
    // source is covered, and the unmasked part stays red in both frames.
    const rgb = execFileSync("ffmpeg", ["-v", "error", "-ss", "1", "-i", path.join(output, name + ".mp4"),
      "-frames:v", "1", "-vf", "scale=100:100", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { windowsHide: true });
    const pixel = (x: number) => [...rgb.subarray((47 * 100 + x) * 3, (47 * 100 + x) * 3 + 3)];
    assert.ok(pixel(50).every(c => c < 50), name + " mask " + pixel(50));
    assert.ok(pixel(20)[0] > 210 && pixel(20)[1] < 35, name + " source " + pixel(20));
  }
  const samples = execFileSync("ffmpeg", ["-v", "error", "-i", path.join(output, "youtube.mp4"), "-vn", "-ac", "1",
    "-ar", "8000", "-f", "s16le", "pipe:1"], { windowsHide: true });
  assert.ok(samples.some((_, i) => i % 2 === 0 && Math.abs(samples.readInt16LE(i)) > 200), "non-silent mix");
  assert.ok(fs.statSync(path.join(output, "github-pages.zip")).size > 10000);
  assert.match(fs.readFileSync(path.join(output, "captions.vtt"), "utf8"), /Look here/);
  assert.equal(task.reusedScenes, 0);
  let swapped = await api("/export", { id: cut.id, revision: 2, formats: ["youtube"] }, 202);
  while (swapped.state === "rendering") { await wait(150); swapped = await api("/export/" + swapped.id); }
  assert.equal(swapped.state, "ready", swapped.error);
  assert.equal(swapped.reusedScenes, 1);
  assert.equal(await countVideoFrames(path.join(dir, "exports", swapped.id, "youtube.mp4")), 36);
  fs.writeFileSync(path.join(dir, "scene-cache", cut.id, "youtube", "youtube-1.mp4"), "invalid cache");
  let repaired = await api("/export", { id: cut.id, revision: 2, formats: ["youtube"] }, 202);
  while (repaired.state === "rendering") { await wait(150); repaired = await api("/export/" + repaired.id); }
  assert.equal(repaired.state, "ready", repaired.error);
  assert.equal(repaired.reusedScenes, 1, "tampered segment must be repainted");
});

test("fixed-duration effect uses one provider POST, accounts seconds and honors the dollar guard", async () => {
  const { setKey } = await import("../src/core/secrets.js");
  const { advanceVoice } = await import("../src/core/voice.js");
  const { providerExposure, providerTotals } = await import("../src/core/spend.js");
  const { getDb } = await import("../src/core/db.js");
  const file = path.join(dir, "fixture.mp3");
  await ffmpeg(["-f","lavfi","-i","anoisesrc=d=1:color=pink",file], "quick");
  let attempts = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    attempts++;
    assert.equal(new URL(String(url)).pathname, "/v1/sound-generation");
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(String(init?.body)), { text: "Quiet paper turn", duration_seconds: 1, model_id: "eleven_text_to_sound_v2" });
    return new Response(fs.readFileSync(file), { headers: { "Content-Type": "audio/mpeg", "character-cost": "40" } });
  };
  try {
    setKey("elevenlabs", "synthetic-audio-test-key-123456789");
    const budget = { enabled: true, minimaxUsd: 1, elevenlabsChars: 0, providerCapsUsd: { elevenlabs: 0 } };
    updateSettings({ dryRun: false, budget });
    const saved = await api("/compose", { name: "Notes", feature: "Research" });
    const input = { id: saved.id, revision: 1, effect: { text: "Quiet paper turn", seconds: 1 } };
    const { quote } = await api("/audio", { ...input, step: "estimate" });
    const submit = { ...input, step: "submit", quoteId: quote.quoteId, idempotencyKey: "sfx-test-one" };
    await api("/audio", submit, 409);
    assert.equal(attempts, 0);
    updateSettings({ budget: { ...budget, providerCapsUsd: { elevenlabs: 0.002 } } });
    const { job } = await api("/audio", submit);
    assert.equal(providerExposure("elevenlabs").reservedUsd, 0.002);
    await advanceVoice(getJob(job.id)!);
    assert.equal(getJob(job.id)?.status, "succeeded", getJob(job.id)?.error ?? "");
    assert.equal(providerExposure("elevenlabs").reservedUsd, 0);
    assert.equal(providerTotals("elevenlabs").units, 0);
    assert.equal(getDb().prepare("SELECT units_kind FROM ledger WHERE job_id=?").get(job.id)?.units_kind, "seconds");
    assert.equal(providerTotals("elevenlabs").spentUsd, 0.002);
    assert.equal((await api("/audio", submit)).job.id, job.id);
    assert.equal(attempts, 1);
  } finally { globalThis.fetch = real; }
});
