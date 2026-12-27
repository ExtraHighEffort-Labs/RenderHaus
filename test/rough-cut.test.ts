// Episode rough cuts: missing slots, canvas and frame rate, captions, sound levelling, source
// credits, the show package and the MCP finishing tools. Synthetic media, real ffmpeg,
// isolated H3 data dir, no keys and no network/provider calls.
import {
  TMP, MEDIA, ff, sha, shaFile, RAW, RAW_TAMPER, VOICE, VOICE_LOST, RED, GREEN,
  core, loadCore, makeBaseMedia, cleanupTmp, estimate, makeVideoJob, req, noNetwork,
} from "./helpers/studio-fixtures.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";

// Rough-cut finishing: a quiet and a loud take, and a show intro, outro and music bed.
const QUIET = path.join(MEDIA, "quiet-440.mp4");
const LOUD = path.join(MEDIA, "loud-660.mp4");
const INTRO = path.join(MEDIA, "intro-blue.mp4");
const OUTRO = path.join(MEDIA, "outro-yellow.mp4");
const MUSIC = path.join(MEDIA, "music-300.mp3");
const PEAKY = path.join(MEDIA, "peaky-440.mp4");
const HUSHED = path.join(MEDIA, "hushed.mp4");

before(() => makeBaseMedia());
before(() => {
  ff("-f", "lavfi", "-i", "color=c=red:s=320x240:r=24:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3,volume=-9dB", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", QUIET);
  ff("-f", "lavfi", "-i", "color=c=red:s=320x240:r=24:d=3", "-f", "lavfi", "-i", "sine=f=660:d=3,volume=12dB", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", LOUD);
  ff("-f", "lavfi", "-i", "color=c=blue:s=320x240:r=24:d=1", "-f", "lavfi", "-i", "sine=f=880:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", INTRO);
  ff("-f", "lavfi", "-i", "color=c=yellow:s=320x240:r=24:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", OUTRO);
  ff("-f", "lavfi", "-i", "sine=f=300:d=2", "-f", "mp3", MUSIC);
  // Leave enough headroom in the fixture for differences between AAC encoders.
  // At 0.48 the peaks need about 2 dB of limiting on FFmpeg 9.0.2 and 9.1.
  ff("-f", "lavfi", "-i", "color=c=red:s=320x240:r=24:d=3", "-f", "lavfi", "-i", "sine=f=440:d=3",
    "-f", "lavfi", "-i", "aevalsrc=0.48*lt(mod(t\\,0.5)\\,0.001):s=44100:d=3",
    "-filter_complex", "[1:a][2:a]amerge=inputs=2,pan=mono|c0=c0+c1[a]", "-map", "0:v", "-map", "[a]",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", PEAKY);
  // An audio stream that carries only silence.
  ff("-f", "lavfi", "-i", "color=c=red:s=320x240:r=24:d=2", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", HUSHED);
});
before(loadCore);
after(cleanupTmp);

test("rough cut blocks missing slots, renders skip and slate, and retains verified exports", { timeout: 180000 }, async () => {
  const rough = await import("../src/core/episode-rough-cut.js");
  const ep = core.desk.createEpisode("Rough cut", null, 3);
  const a = await makeVideoJob("rough red", { video: RED, episodeId: ep.id, slotId: ep.slots[0].id, voice: false, frozenSlot: { script: "Frozen", citation: "Source" } });
  const b = await makeVideoJob("rough green", { video: GREEN, episodeId: ep.id, slotId: ep.slots[2].id, voice: false });
  core.svc.verdict(a.id, "kept"); core.svc.verdict(b.id, "kept");
  await assert.rejects(rough.startRoughCut(ep.id, {}), (e: any) => e.code === "MISSING_OUTPUTS" && e.details.missing[0].position === 2);
  const forbidden = await core.app.fetch(new Request(`http://127.0.0.1:4310/api/episodes/${ep.id}/rough-cut`, { method: "POST", headers: { host: "127.0.0.1:4310", "content-type": "application/json" }, body: "{}" }));
  assert.equal(forbidden.status, 403);
  async function finish(options: any) {
    const start = await rough.startRoughCut(ep.id, options);
    const deadline = Date.now() + 160000;
    let state = rough.roughCutStatus(ep.id, start.id)!;
    while (state.state === "rendering" && Date.now() < deadline) { await new Promise(r => setTimeout(r, 250)); state = rough.roughCutStatus(ep.id, start.id)!; }
    assert.equal(state.state, "complete", state.error ?? "render timeout");
    const dir = path.join(core.paths.paths.exports, ep.id, start.id);
    return { dir, manifest: JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")), info: await core.media.probe(path.join(dir, "rough-cut.mp4")) };
  }
  const starting = rough.startRoughCut(ep.id, { missing: "skip", size: "720p" });
  const duplicate = await rough.startRoughCut(ep.id, { missing: "skip", size: "720p" });
  await assert.rejects(rough.startRoughCut(ep.id, { missing: "skip" }), (e: any) => e.code === "RENDER_BUSY");
  const first = await starting;
  assert.equal(duplicate.id, first.id);
  const other = core.desk.createEpisode("Busy", null, 1);
  await assert.rejects(rough.startRoughCut(other.id, { missing: "slate" }), (e: any) => e.code === "RENDER_BUSY");
  while (rough.roughCutStatus(ep.id, first.id)!.state === "rendering") await new Promise(r => setTimeout(r, 250));
  assert.equal(rough.roughCutStatus(ep.id, first.id)!.state, "complete");
  const skip = await finish({ missing: "skip", aspect: "9:16", mode: "fit", size: "720p" });
  assert.deepEqual(skip.manifest.entries.map((e: any) => e.position), [1, 3]);
  assert.equal(skip.manifest.skipped[0].position, 2);
  assert.equal(skip.manifest.entries[0].script, "Frozen");
  assert.equal(skip.manifest.entries[0].provenance.costBasis.amountUsd, 0.4);
  assert.equal(skip.info.hasAudio, true);
  assert.equal(skip.info.width, 720); assert.equal(skip.info.height, 1280);
  const slate = await finish({ missing: "slate", aspect: "16:9", mode: "fill", size: "720p", slateSeconds: 1 });
  assert.equal(slate.manifest.entries[1].slate, true);
  assert.ok(slate.manifest.entries[2].start_s > slate.manifest.entries[1].start_s);
  assert.equal(slate.info.width, 1280); assert.equal(slate.info.height, 720);
  const sar = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=sample_aspect_ratio", "-of", "default=nw=1:nk=1", path.join(slate.dir, "rough-cut.mp4")], { encoding: "utf8" });
  assert.equal(sar.trim(), "1:1");
  assert.ok(fs.existsSync(path.join(skip.dir, "rough-cut.mp4")));
  assert.equal(skip.manifest.canvas.fps, 24);
  assert.equal(skip.manifest.canvas.size, "720p");
  assert.equal(skip.manifest.entries[0].detected_aspect, "4:3");
  for (const file of skip.manifest.files) {
    assert.equal(file.bytes, fs.statSync(path.join(skip.dir, file.name)).size);
    assert.equal(file.sha256, shaFile(path.join(skip.dir, file.name)));
  }
  assert.equal(rough.listRoughCuts(ep.id).length, 3);
  assert.ok(rough.listRoughCuts(ep.id).every(item => item.videoUrl.startsWith("/files/")));

  fs.appendFileSync(core.jobs.getJob(a.id)!.outputs.find(o => o.role === "main")!.path, "tamper");
  await assert.rejects(rough.startRoughCut(ep.id, { missing: "skip" }), (e: any) => e.code === "TAMPERED_OUTPUT");
});

test("caption estimates and subtitle formats preserve timing, lines and escaped text", async () => {
  const { estimateCaptions, formatCaptions, breakCaptionLines } = await import("../src/core/caption-format.js");
  const cues = estimateCaptions("First sentence. Another sentence with <tags> & more words for a caption.", 8);
  assert.equal(cues[0].start, 0); assert.equal(cues.at(-1)!.end, 8);
  assert.ok(cues.every(c => c.end > c.start && c.text.split("\n").length <= 2));
  assert.ok(breakCaptionLines("One two three four five six seven eight nine ten eleven twelve").includes("\n"));
  assert.match(formatCaptions(cues, "srt"), /00:00:00,000 -->/);
  assert.match(formatCaptions(cues, "vtt"), /^WEBVTT\n\n00:00:00\.000 -->/);
  assert.match(formatCaptions(cues, "vtt"), /&lt;tags&gt; &amp;/);
  assert.throws(() => formatCaptions([{ start: 3, end: 4, text: "a" }, { start: 2, end: 3, text: "b" }], "srt"));
});

test("caption edits persist per take and burn into a rough cut", { timeout: 120000 }, async () => {
  const captions = await import("../src/core/episode-captions.js");
  const rough = await import("../src/core/episode-rough-cut.js");
  const ep = core.desk.createEpisode("Captions", null, 3);
  const job = await makeVideoJob("captions", { video: RED, episodeId: ep.id, slotId: ep.slots[0].id, frozenSlot: { script: "A short frozen sentence.", citation: "source" } });
  const second = await makeVideoJob("captions second", { video: RED, episodeId: ep.id, slotId: ep.slots[2].id, frozenSlot: { script: "Second voice.", citation: "source" } });
  core.svc.verdict(job.id, "kept");
  core.svc.verdict(second.id, "kept");
  const initial = await captions.captionsForTake(ep.slots[0].id, job.id);
  assert.equal(initial.source, "estimated");
  const edited = initial.cues.map(c => ({ ...c, text: "Changed caption" }));
  await captions.saveCaptions(ep.slots[0].id, job.id, edited);
  assert.equal((await captions.captionsForTake(ep.slots[0].id, job.id)).source, "edited");
  const start = await rough.startRoughCut(ep.id, { burnCaptions: true, missing: "slate", slateSeconds: 1 });
  let status = rough.roughCutStatus(ep.id, start.id)!;
  const deadline = Date.now() + 110000;
  while (status.state === "rendering" && Date.now() < deadline) { await new Promise(r => setTimeout(r, 250)); status = rough.roughCutStatus(ep.id, start.id)!; }
  assert.equal(status.state, "complete", status.error ?? "timeout");
  const dir = path.join(core.paths.paths.exports, ep.id, start.id);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.entries[0].captions.source, "edited");
  assert.match(manifest.entries[0].captions.sha256, /^[a-f0-9]{64}$/);
  assert.match(fs.readFileSync(path.join(dir, "episode.srt"), "utf8"), /Changed caption/);
  assert.match(fs.readFileSync(path.join(dir, "episode.srt"), "utf8"), /00:00:05,000 -->/);
  assert.equal(manifest.entries[2].start_s, 5);
  assert.ok((await core.media.probe(path.join(dir, "rough-cut.mp4"))).durationS);
  assert.equal(manifest.aspect, "4:3");
  const skipped = await rough.startRoughCut(ep.id, { missing: "skip" });
  let skipStatus = rough.roughCutStatus(ep.id, skipped.id)!;
  while (skipStatus.state === "rendering" && Date.now() < deadline) { await new Promise(r => setTimeout(r, 250)); skipStatus = rough.roughCutStatus(ep.id, skipped.id)!; }
  assert.equal(skipStatus.state, "complete", skipStatus.error ?? "timeout");
  const skipDir = path.join(core.paths.paths.exports, ep.id, skipped.id);
  assert.match(fs.readFileSync(path.join(skipDir, "episode.srt"), "utf8"), /00:00:04,000 -->/);
  assert.equal((await captions.resetCaptions(ep.slots[0].id, job.id)).source, "estimated");
});


test("caption estimates bound timing and line lengths", async () => {
  const { estimateCaptions } = await import("../src/core/caption-format.js");
  for (const [script, duration] of [
    ["A very long sentence with many words ".repeat(12), 30],
    ["Very short script", 30],
    ["one two three four five six seven eight nine ten eleven twelve", 7],
  ] as const) {
    const cues = estimateCaptions(script, duration);
    assert.equal(cues.at(-1)!.end, duration);
    for (const cue of cues) {
      assert.ok(cue.end - cue.start >= 0.8 - 1e-9);
      assert.ok(cue.end - cue.start <= 6 + 1e-9);
      assert.ok(cue.text.split("\n").length <= 2);
      assert.ok(cue.text.split("\n").every(line => line.length <= 42));
    }
  }
});

test("subtitle style uses canvas-scaled libass coordinates", async () => {
  const { subtitleFilter } = await import("../src/core/episode-rough-cut.js");
  const filter = subtitleFilter("test.srt", 720, 1280);
  assert.match(filter, /original_size=720x1280/);
  assert.match(filter, /FontSize=6\.16/);
  assert.match(filter, /MarginV=23/);
});


test("caption timing accepts only verified audio from the bound voice job", async () => {
  const captions = await import("../src/core/episode-captions.js");
  const ep = core.desk.createEpisode("Bound voice captions", null, 1);
  const slot = ep.slots[0];
  const voice = core.jobs.createJob({
    provider: "elevenlabs", kind: "el_tts", lane: "voice", label: "voice",
    params: { text: "Frozen voice words", slotFrozenSlot: { script: "Frozen voice words" } },
    estimate: { provider: "elevenlabs", totalUsd: 0, lines: [], units: { kind: "characters", value: 18 }, notes: [] },
    episodeId: ep.id, slotId: slot.id, source: "dashboard",
  });
  const audio = path.join(core.paths.jobDir(voice.id), "voice.mp3");
  fs.copyFileSync(VOICE, audio);
  core.jobs.patchJob(voice.id, { status: "succeeded", outputs: [{
    path: audio, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(audio).size,
    durationS: 3, role: "main", sha256: shaFile(audio),
  }] });
  const take = await makeVideoJob("bound-voice-captions", { video: RED, voice: false, episodeId: ep.id, slotId: slot.id });
  core.jobs.patchJob(take.id, { params: { ...(core.jobs.getJob(take.id)!.params as any), audioReference: { jobId: voice.id } } });
  assert.equal((await captions.captionsForTake(slot.id, take.id)).source, "estimated");
  fs.appendFileSync(audio, "tamper");
  await assert.rejects(captions.captionsForTake(slot.id, take.id), /failed verification/);
});


test("rough-cut source canvas, display aspect and history survive a render", { timeout: 180000 }, async () => {
  const rough = await import("../src/core/episode-rough-cut.js");
  const media = path.join(MEDIA, "portrait-source.mp4");
  ff("-f", "lavfi", "-i", "color=c=blue:s=1080x1920:r=24:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", media);
  const ep = core.desk.createEpisode("Source dimensions", null, 1);
  const take = await makeVideoJob("portrait-source", { video: media, voice: false, episodeId: ep.id, slotId: ep.slots[0].id });
  core.svc.verdict(take.id, "kept");
  const root = path.join(core.paths.paths.exports, ep.id);
  const stale = path.join(root, ".staging-exp_stale");
  fs.mkdirSync(stale, { recursive: true });
  fs.utimesSync(stale, new Date(Date.now() - 7200000), new Date(Date.now() - 7200000));
  const task = await rough.startRoughCut(ep.id, {});
  assert.equal(fs.existsSync(stale), false);
  const deadline = Date.now() + 170000;
  while (rough.roughCutStatus(ep.id, task.id)!.state === "rendering" && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
  assert.equal(rough.roughCutStatus(ep.id, task.id)!.state, "complete", rough.roughCutStatus(ep.id, task.id)!.error ?? "timeout");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, task.id, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.canvas, { width: 1080, height: 1920, fps: 24, aspect: "9:16", size: "source" });
  assert.equal(manifest.entries[0].detected_aspect, "9:16");
  assert.equal(rough.listRoughCuts(ep.id)[0].id, task.id);
});


test("aspect and frame-rate ties follow the first included slot", { timeout: 180000 }, async () => {
  const rough = await import("../src/core/episode-rough-cut.js");
  const portrait = path.join(MEDIA, "near-portrait.mp4");
  const landscape = path.join(MEDIA, "landscape-24.mp4");
  ff("-f", "lavfi", "-i", "color=blue:s=736x1280:r=25:d=0.4", "-c:v", "libx264", "-pix_fmt", "yuv420p", portrait);
  ff("-f", "lavfi", "-i", "color=red:s=1280x720:r=24:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", landscape);
  const ep = core.desk.createEpisode("Aspect tie", null, 2);
  const a = await makeVideoJob("aspect-first", { video: portrait, voice: false, episodeId: ep.id, slotId: ep.slots[0].id });
  const b = await makeVideoJob("aspect-second", { video: landscape, voice: false, episodeId: ep.id, slotId: ep.slots[1].id });
  core.svc.verdict(a.id, "kept"); core.svc.verdict(b.id, "kept");
  const task = await rough.startRoughCut(ep.id, {});
  const deadline = Date.now() + 170000;
  while (rough.roughCutStatus(ep.id, task.id)!.state === "rendering" && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
  const status = rough.roughCutStatus(ep.id, task.id)!;
  assert.equal(status.state, "complete", status.error ?? "timeout");
  const manifest = JSON.parse(fs.readFileSync(path.join(core.paths.paths.exports, ep.id, task.id, "manifest.json"), "utf8"));
  assert.equal(manifest.canvas.aspect, "9:16");
  assert.equal(manifest.canvas.fps, 25);
  assert.deepEqual(manifest.entries.map((entry: any) => entry.detected_aspect), ["9:16", "16:9"]);
});


test("slate filter remains usable when labels are unavailable", async () => {
  const { slateVideoFilter } = await import("../src/core/episode-rough-cut.js");
  const fallback = slateVideoFilter(720, 1280, "24", 2, 1, false, 0);
  assert.match(fallback, /^color=c=black/);
  assert.doesNotMatch(fallback, /drawtext/);
  assert.match(slateVideoFilter(720, 1280, "24", 2, 1, true, 0), /drawtext/);
});

test("bundled remote MCP finishes an episode with synthetic kept media", { timeout: 180000 }, async () => {
  const { serve } = await import("@hono/node-server");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const ep = core.desk.createEpisode("MCP finishing", null, 2);
  const job = await makeVideoJob("mcp captions", { video: RED, episodeId: ep.id, slotId: ep.slots[0].id, frozenSlot: { script: "A short frozen sentence.", citation: "source" } });
  core.svc.verdict(job.id, "kept");
  const server = serve({ fetch: core.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>(r => server.once("listening", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("dist/mcp-client/h3-studio-mcp.mjs"), "--server", `http://127.0.0.1:${port}`], stderr: "ignore" }));
  const call = async (name: string, args: any) => {
    const result = await client.callTool({ name, arguments: args });
    const body = (result.content as any)[0].text;
    assert.equal(result.isError, undefined, body);
    return JSON.parse(body);
  };
  const args = { slot_id: ep.slots[0].id, job_id: job.id };
  try {
    assert.equal((await call("desk_take_captions", { ...args, action: "get" })).captions.source, "estimated");
    const bad = await client.callTool({ name: "desk_take_captions", arguments: { ...args, action: "save", cues: [{ start: 2, end: 1, text: "bad" }] } });
    assert.equal(bad.isError, true);
    assert.match((bad.content as any)[0].text, /ordered/);
    const cues = [{ start: 0, end: 2, text: "Edited caption" }];
    assert.equal((await call("desk_take_captions", { ...args, action: "save", cues })).captions.source, "edited");
    assert.equal((await call("desk_take_captions", { ...args, action: "reset" })).captions.source, "estimated");
    await call("desk_take_captions", { ...args, action: "save", cues });
    const plan = await call("desk_rough_cut_plan", { episode_id: ep.id });
    assert.equal(plan.plan.slots[1].jobId, null);
    for (const missing of ["skip", "slate"]) {
      const start = await call("desk_render_rough_cut", { episode_id: ep.id, missing, shape: "fit", slate_seconds: 1 });
      let status: any;
      const deadline = Date.now() + 80000;
      do {
        await new Promise(r => setTimeout(r, 250));
        status = await call("desk_rough_cut_status", { episode_id: ep.id, task_id: start.task.id, download_to: path.join(TMP, `download-${missing}`) });
      } while (status.task.state === "rendering" && Date.now() < deadline);
      assert.equal(status.task.state, "complete", status.task.error);
      assert.equal(shaFile(status.saved.video.path), status.manifest.output.sha256);
    }
    for (const format of ["srt", "vtt"]) {
      const out = await call("desk_export_captions", { episode_id: ep.id, format, download_to: path.join(TMP, `captions.${format}`) });
      assert.match(fs.readFileSync(out.saved.path, "utf8"), /Edited caption/);
    }
    const out = await call("desk_export_episode", { episode_id: ep.id, download_to: path.join(TMP, "assets") });
    assert.equal(shaFile(out.saved[0].path), out.saved[0].sha256);
    assert.ok(fs.existsSync(out.manifest.path));

    // Looking at a take returns its frames as images after the JSON summary.
    const frames = await client.callTool({ name: "take_frames", arguments: { job_id: job.id, count: 3, size: 256 } });
    assert.equal(frames.isError, undefined, (frames.content as any)[0].text);
    const content = frames.content as any[];
    assert.equal(JSON.parse(content[0].text).frame_times_s.length, 3);
    assert.deepEqual(content.slice(1).map((c) => [c.type, c.mimeType]), Array(3).fill(["image", "image/jpeg"]));
    // The show intro is uploaded from this machine, shown in the plan, used, then cleared.
    assert.equal((await call("desk_show_package", { action: "set", part: "intro", path: INTRO })).showPackage.intro.kind, "video");
    assert.equal((await call("desk_rough_cut_plan", { episode_id: ep.id })).show_package.intro.durationS, 1);
    const withIntro = await call("desk_render_rough_cut", { episode_id: ep.id, missing: "skip", shape: "fit", intro: true, level_audio: false });
    let rendered: any;
    const until = Date.now() + 80000;
    do {
      await new Promise(r => setTimeout(r, 250));
      rendered = await call("desk_rough_cut_status", { episode_id: ep.id, task_id: withIntro.task.id, download_to: path.join(TMP, "download-intro") });
    } while (rendered.task.state === "rendering" && Date.now() < until);
    assert.equal(rendered.task.state, "complete", rendered.task.error);
    assert.equal(rendered.manifest.intro.duration_s, 1);
    assert.equal(rendered.manifest.options.levelAudio, false);
    assert.equal((await call("desk_show_package", { action: "clear", part: "intro" })).showPackage.intro, null);
    const both = await client.callTool({ name: "desk_show_package", arguments: { action: "set", part: "intro" } });
    assert.equal(both.isError, true);
  } finally {
    await client.close();
    await new Promise<void>(r => server.close(() => r()));
  }
});

// ---------------------------------------------------------------- finishing: frames, sound, credits, show package

async function renderRoughCut(episodeId: string, options: Record<string, unknown>) {
  const rough = await import("../src/core/episode-rough-cut.js");
  const start = await rough.startRoughCut(episodeId, options);
  const deadline = Date.now() + 170000;
  let status = rough.roughCutStatus(episodeId, start.id)!;
  while (status.state === "rendering" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    status = rough.roughCutStatus(episodeId, start.id)!;
  }
  assert.equal(status.state, "complete", status.error ?? "render timeout");
  const dir = path.join(core.paths.paths.exports, episodeId, start.id);
  return { dir, file: path.join(dir, "rough-cut.mp4"), manifest: JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) };
}

/** Integrated loudness of one stretch of a rendered file. */
async function stretchLoudness(file: string, start: number, duration: number): Promise<number> {
  const { measureLoudness } = await import("../src/core/episode-rough-cut.js");
  const out = path.join(MEDIA, `stretch-${crypto.randomUUID()}.wav`);
  ff("-ss", String(start), "-t", String(duration), "-i", file, "-vn", "-c:a", "pcm_s16le", out);
  const measured = await measureLoudness(out);
  assert.ok(measured, "stretch has sound");
  return measured.lufs;
}

function meanVolume(file: string, start: number, duration: number): number {
  const { stderr } = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(start), "-t", String(duration), "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  const found = stderr.match(/mean_volume: (-?[\d.]+|-inf) dB/);
  if (!found) return -Infinity; // no audio samples in the stretch at all
  return found[1] === "-inf" ? -Infinity : Number(found[1]);
}

/** Mean green channel of a cropped area of one frame. */
function meanGreen(file: string, t: number, crop: string): number {
  const buf = execFileSync("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", `crop=${crop}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 8 << 20 });
  let sum = 0;
  for (let i = 1; i < buf.length; i += 3) sum += buf[i];
  return sum / (buf.length / 3);
}

test("take frames show a take from its first frame to its last, locally and free", async () => {
  const { takeFrames, frameTimes } = await import("../src/core/take-frames.js");
  const moving = await makeVideoJob("frames moving", { video: RAW, voice: false });
  const portrait = await makeVideoJob("frames portrait", { video: GREEN, voice: false });
  const result = await noNetwork(() => takeFrames(moving.id, 4, 256));
  assert.equal(result.frames.length, 4);
  assert.equal(result.frames[0].t, 0.05);
  assert.ok(result.frames[3].t > 3.9 && result.frames[3].t < 4, `last frame at ${result.frames[3].t}`);
  for (const frame of result.frames) {
    const bytes = Buffer.from(frame.data, "base64");
    assert.deepEqual([bytes[0], bytes[1]], [0xff, 0xd8], "a JPEG");
  }
  assert.notEqual(result.frames[0].data, result.frames[3].data, "the first and last frames differ");
  const tall = await takeFrames(portrait.id, 2, 256);
  const saved = path.join(MEDIA, "frame-portrait.jpg");
  fs.writeFileSync(saved, Buffer.from(tall.frames[1].data, "base64"));
  const info = await core.media.probe(saved);
  assert.deepEqual([info.width, info.height], [192, 256], "longest side is the requested size");
  assert.deepEqual(frameTimes(10, 3, 25), [0.05, 4.995, 9.94]);
  await assert.rejects(takeFrames(moving.id, 1), /count must be/);
  await assert.rejects(takeFrames(moving.id, 6, 2000), /size must be/);

  const voice = core.jobs.createJob({ provider: "elevenlabs", kind: "el_tts", lane: "voice", label: "voice only", params: { text: "x" }, estimate: { provider: "elevenlabs", totalUsd: 0, lines: [], units: { kind: "characters", value: 1 }, notes: [] }, source: "dashboard" });
  const audio = path.join(core.paths.jobDir(voice.id), "voice.mp3");
  fs.copyFileSync(VOICE, audio);
  core.jobs.patchJob(voice.id, { status: "succeeded", outputs: [{ path: audio, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(audio).size, durationS: 3, role: "main" }] });
  await assert.rejects(takeFrames(voice.id), /no video/);

  const ok = await req("GET", `/api/jobs/${moving.id}/frames?count=3&size=256`);
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as any).frames.frames.length, 3);
  assert.equal((await req("GET", "/api/jobs/job_missing/frames")).status, 404);
  assert.equal((await req("GET", `/api/jobs/${moving.id}/frames?count=40`)).status, 400);
});

test("rough cut levels every slot to one loudness unless asked not to", { timeout: 240000 }, async () => {
  const { LOUDNESS } = await import("../src/core/episode-rough-cut.js");
  const ep = core.desk.createEpisode("Levelled sound", null, 2);
  const quiet = await makeVideoJob("quiet slot", { video: QUIET, voice: false, episodeId: ep.id, slotId: ep.slots[0].id });
  const loud = await makeVideoJob("loud slot", { video: LOUD, voice: false, episodeId: ep.id, slotId: ep.slots[1].id });
  core.svc.verdict(quiet.id, "kept");
  core.svc.verdict(loud.id, "kept");

  const levelled = await renderRoughCut(ep.id, { missing: "skip" });
  assert.equal(levelled.manifest.options.levelAudio, true, "levelling is on by default");
  assert.deepEqual(levelled.manifest.audio, { levelled: true, target_lufs: LOUDNESS.targetLufs, true_peak_ceiling_db: LOUDNESS.ceilingDbtp });
  const [first, second] = levelled.manifest.entries;
  assert.ok(first.audio_level.gain_db > 10, `quiet slot raised (${first.audio_level.gain_db} dB)`);
  assert.ok(second.audio_level.gain_db < 0, `loud slot lowered (${second.audio_level.gain_db} dB)`);
  const a = await stretchLoudness(levelled.file, 0.3, 2.4);
  const b = await stretchLoudness(levelled.file, 3.3, 2.4);
  assert.ok(Math.abs(a - LOUDNESS.targetLufs) < 1.5 && Math.abs(b - LOUDNESS.targetLufs) < 1.5, `slots at ${a} and ${b} LUFS`);

  const raw = await renderRoughCut(ep.id, { missing: "skip", levelAudio: false });
  assert.deepEqual(raw.manifest.audio, { levelled: false });
  assert.equal(raw.manifest.entries[0].audio_level, null);
  const gap = (await stretchLoudness(raw.file, 3.3, 2.4)) - (await stretchLoudness(raw.file, 0.3, 2.4));
  assert.ok(gap > 15, `without levelling the slots differ by ${gap} LU`);

  const rough = await import("../src/core/episode-rough-cut.js");
  await assert.rejects(rough.startRoughCut(ep.id, { levelAudio: "yes" as any }), (e: any) => e.code === "INVALID_SELECTION");
});

test("source credits show the frozen citation of each slot for its first seconds", { timeout: 180000 }, async () => {
  const { creditFilter, creditText } = await import("../src/core/episode-rough-cut.js");
  const { subtitleFilter } = await import("../src/core/rough-cut-graph.js");
  const ep = core.desk.createEpisode("Source credits", null, 2);
  const cited = await makeVideoJob("cited", { video: GREEN, voice: false, episodeId: ep.id, slotId: ep.slots[0].id, frozenSlot: { script: "Story", citation: "Reuters, 27 October 2026" } });
  const uncited = await makeVideoJob("uncited", { video: GREEN, voice: false, episodeId: ep.id, slotId: ep.slots[1].id });
  core.svc.verdict(cited.id, "kept");
  core.svc.verdict(uncited.id, "kept");
  // The live slot citation changes afterwards; the credit uses the frozen one on the take.
  core.desk.updateSlot(ep.slots[0].id, { citation: "Edited later" });

  const out = await renderRoughCut(ep.id, { missing: "skip", sourceCredits: true });
  const [first, second] = out.manifest.entries;
  assert.deepEqual(first.credit, { text: "Source: Reuters, 27\nOctober 2026", shown_s: 4, position: "top" });
  assert.equal(second.credit, null, "no frozen citation, no credit");
  // By default the credit sits in the headroom at the top, clear of a presenter's mouth.
  const top = "60:16:24:28";
  const bottom = "60:16:24:222";
  const during = meanGreen(out.file, 1, top);
  const after = meanGreen(out.file, 6, top);
  assert.ok(during < 140, `credit box darkens the top of the picture (${during})`);
  assert.ok(meanGreen(out.file, 1, bottom) > 170, "nothing is drawn at the bottom");
  assert.ok(after > 170, `credit is gone after 4 seconds (${after})`);
  assert.ok(meanGreen(out.file, 9, top) > 170, "the uncited slot has no credit");

  const lower = await renderRoughCut(ep.id, { missing: "skip", sourceCredits: true, creditPosition: "bottom" });
  assert.equal(lower.manifest.entries[0].credit.position, "bottom");
  assert.ok(meanGreen(lower.file, 1, bottom) < 140, "a lower-third credit darkens the bottom");
  assert.ok(meanGreen(lower.file, 1, top) > 170, "and leaves the top clear");

  const long = creditText("word ".repeat(80), 720, 1280);
  assert.equal(long.text.split("\n").length, 3);
  assert.ok(long.text.endsWith("…"));
  assert.equal(long.fontSize, 26);

  const trickyDir = path.join(TMP, "tricky'dir[1],a;b");
  fs.mkdirSync(trickyDir, { recursive: true });
  const creditFile = path.join(trickyDir, "credit's[1],a;b.txt");
  const srtFile = path.join(trickyDir, "episode's[1],a;b.srt");
  const trickyFrame = path.join(TMP, "tricky-frame.png");
  fs.writeFileSync(creditFile, "Source: O'Brien", "utf8");
  fs.writeFileSync(srtFile, "1\n00:00:00,000 --> 00:00:01,000\nQuoted path\n", "utf8");
  ff(
    "-f", "lavfi", "-i", "color=c=green:s=320x240:r=24:d=1",
    "-filter_complex", `[0:v]${creditFilter(creditFile, 320, 240, 14, 4)},${subtitleFilter(srtFile, 320, 240)}[v]`,
    "-map", "[v]", "-frames:v", "1", trickyFrame,
  );
  assert.ok(fs.existsSync(trickyFrame) && fs.statSync(trickyFrame).size > 0);
});

test("a peaky take reaches the target through the limiter, and the plan flags silent takes", { timeout: 240000 }, async () => {
  const rough = await import("../src/core/episode-rough-cut.js");
  const { LOUDNESS, measureLoudness } = rough;
  const ep = core.desk.createEpisode("Peaks and silence", null, 3);
  const peaky = await makeVideoJob("peaky slot", { video: PEAKY, voice: false, episodeId: ep.id, slotId: ep.slots[0].id });
  const hushed = await makeVideoJob("silent track", { video: HUSHED, voice: false, episodeId: ep.id, slotId: ep.slots[1].id });
  const mute = await makeVideoJob("no audio stream", { video: RED, voice: false, episodeId: ep.id, slotId: ep.slots[2].id });
  for (const job of [peaky, hushed, mute]) core.svc.verdict(job.id, "kept");

  const plan = await rough.roughCutPlan(ep.id);
  assert.deepEqual(plan.slots.map((s) => s.silent), [false, true, true], "silence and a missing audio stream are both flagged");

  const out = await renderRoughCut(ep.id, { missing: "skip" });
  const level = out.manifest.entries[0].audio_level;
  assert.ok(level.measured_true_peak_db + level.gain_db > LOUDNESS.ceilingDbtp, "static gain alone would clip this take");
  assert.ok(level.limited_db > 0 && level.limited_db <= LOUDNESS.maxLimitDb, `limited by ${level.limited_db} dB`);
  const wav = path.join(MEDIA, `peaky-out-${crypto.randomUUID()}.wav`);
  ff("-ss", "0.2", "-t", "2.6", "-i", out.file, "-vn", "-c:a", "pcm_s16le", wav);
  const measured = (await measureLoudness(wav))!;
  assert.ok(Math.abs(measured.lufs - LOUDNESS.targetLufs) < 1.5, `peaky slot at ${measured.lufs} LUFS`);
  assert.ok(measured.truePeakDb <= -1, `peaks held under the ceiling (${measured.truePeakDb} dBTP)`);
  assert.equal(out.manifest.entries[1].audio_level.measured_lufs, null, "a silent track is left alone");
  assert.equal(out.manifest.entries[1].audio_level.gain_db, 0);
});

test("the show intro, outro and music bed wrap every rough cut", { timeout: 240000 }, async () => {
  const put = async (part: string, body: unknown) => {
    const res = await req("PUT", `/api/show-package/${part}`, body);
    return { status: res.status, body: (await res.json()) as any };
  };
  assert.equal((await put("intro", { path: MUSIC })).status, 400, "an intro must be a video");
  assert.equal((await put("music", { path: INTRO })).status, 400, "music must be audio");
  assert.equal((await put("credits", { path: INTRO })).status, 400, "only intro, outro or music");
  assert.equal((await put("intro", { jobId: "job_missing" })).status, 400);
  const ep = core.desk.createEpisode("Show package", null, 2);
  const voiced = await makeVideoJob("show voiced", { video: RED, episodeId: ep.id, slotId: ep.slots[0].id, frozenSlot: { script: "A short frozen sentence.", citation: "source" } });
  const silent = await makeVideoJob("show silent", { video: GREEN, voice: false, episodeId: ep.id, slotId: ep.slots[1].id });
  core.svc.verdict(voiced.id, "kept");
  core.svc.verdict(silent.id, "kept");
  assert.equal((await put("music", { jobId: voiced.id })).status, 400, "music cannot be a take");
  const fromTake = await put("outro", { jobId: silent.id });
  assert.equal(fromTake.status, 200, "a finished take can be the outro");
  assert.equal(fromTake.body.showPackage.outro.jobId, silent.id);
  const deliveredTake = await makeVideoJob("show delivered", { video: RED });
  const delivered = await core.delivery.deliverJob(deliveredTake.id, "voice");
  const fromDelivered = await put("outro", { jobId: deliveredTake.id });
  assert.equal(fromDelivered.status, 200, "take-backed show part uses the active delivery variant");
  assert.equal(fromDelivered.body.showPackage.outro.hasAudio, true);
  assert.equal(fromDelivered.body.showPackage.outro.sha256, delivered.variant.sha256);
  const tamperedTake = await makeVideoJob("show tampered", { video: RED, voice: false });
  fs.appendFileSync(core.jobs.getJob(tamperedTake.id)!.outputs.find((o) => o.role === "main")!.path, "tamper");
  const fromTampered = await put("intro", { jobId: tamperedTake.id });
  assert.equal(fromTampered.status, 422);
  assert.equal(fromTampered.body.code, "TAMPERED_OUTPUT");
  assert.equal((await put("intro", { path: INTRO })).status, 200);
  assert.equal((await put("outro", { path: OUTRO })).status, 200, "replacing a part");
  const set = await put("music", { path: MUSIC });
  assert.equal(set.status, 200);
  assert.match(set.body.showPackage.intro.url, /^\/files\/assets\/[0-9a-f]{64}\/asset\.mp4$/);
  assert.equal(set.body.showPackage.outro.jobId, null);
  assert.equal(set.body.showPackage.music.kind, "audio");

  const out = await noNetwork(() => renderRoughCut(ep.id, { missing: "skip", intro: true, outro: true, music: true }));
  const m = out.manifest;
  assert.equal(m.intro.start_s, 0);
  assert.equal(m.intro.duration_s, 1);
  assert.deepEqual(m.entries.map((e: any) => [e.start_s, e.duration_s]), [[1, 4], [5, 8]]);
  assert.equal(m.outro.start_s, 13);
  assert.deepEqual([m.music.start_s, m.music.duration_s], [1, 12]);
  assert.ok(Math.abs(m.output.duration_s - 14) < 0.15, `output is ${m.output.duration_s}s`);
  assert.match(fs.readFileSync(path.join(out.dir, "episode.srt"), "utf8"), /^1\r?\n00:00:01,000 -->/, "captions move past the intro");
  assert.ok(meanVolume(out.file, 0.1, 0.7) > -30, "the intro keeps its own sound");
  assert.ok(meanVolume(out.file, 7, 3) > -45, "music plays under a silent slot");
  assert.ok(meanVolume(out.file, 13.3, 0.5) < -60, "the music stops before the outro");
  assert.deepEqual(fs.readdirSync(out.dir).filter((n) => /intro|outro|music|source-|credit-/.test(n)), [], "copied sources are not left in the export");

  const del = await req("DELETE", "/api/show-package/music", {});
  assert.equal(((await del.json()) as any).showPackage.music, null);
  const rough = await import("../src/core/episode-rough-cut.js");
  await assert.rejects(rough.startRoughCut(ep.id, { missing: "skip", music: true }), /No show music is set/);
});
