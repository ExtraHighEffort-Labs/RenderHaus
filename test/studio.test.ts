// End-to-end tests of the shared core + HTTP door against MOCKED provider APIs.
// No real keys, no network, no spend. Real ffmpeg is used for media.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-test-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);

// 20 s clip with hard cuts at 8 s and 14 s (three solid-colour shots) + a tone.
const CLIP = path.join(MEDIA, "clip.mp4");
const PHOTO = path.join(MEDIA, "photo.png");
const H3_OUT = path.join(MEDIA, "h3_out.mp4"); // what the mocked CDN returns for every task
before(() => {
  ff("-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=8", "-f", "lavfi", "-i", "color=c=green:s=640x360:r=24:d=6", "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "sine=f=330:d=20", "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP);
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=16", "-f", "lavfi", "-i", "sine=f=440:d=16", "-frames:v", "362", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

// ---------------------------------------------------------------- provider mocks

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const tasks = new Map<string, { polls: number; body: any; kind: "gen" | "regen" }>();
let taskSeq = 0;
let regenByTaskAllowed = false;
let ttsSeq = 0;
let ttsGate: Promise<void> | null = null;
let releaseTts = () => {};
let lastTts: { requestId: string; credits: number } | null = null;
const realFetch = globalThis.fetch; // restored after the suite; never called by the mock
const MP3 = () => {
  // Temp-file render keeps the exact-duration tag (piped MP3 over-reports by an encoder
  // frame, which the §3.1 0.001 s rounding rule would round up a whole second).
  const f = path.join(MEDIA, `mp3-${Math.random().toString(36).slice(2, 8)}.mp3`);
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=4", "-f", "mp3", f]);
  return fs.readFileSync(f);
};

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  calls.push({ method, url, body: body instanceof FormData ? Object.fromEntries([...body.keys()].map((k) => [k, String(body.get(k)).slice(0, 40)])) : body });
  const json = (o: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...headers } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    const auth = new Headers(init.headers).get("authorization");
    if (auth !== "Bearer mm-test-key-0123456789abcd") return json({ type: "error", error: { type: "authorized_error", message: "invalid api key (1004)", http_code: "401" } }, 401);
    if (u.pathname === "/v2/query/video_generation") return json({ items: [], total: 3 });
    if (u.pathname === "/v1/files/upload") return new Response(`{"file":{"file_id":424010985738629123,"bytes":1,"created_at":1,"filename":"x","purpose":"video_generation_input"},"base_resp":{"status_code":0,"status_msg":"success"}}`, { status: 200 });
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "gen" });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration") {
      if (body.source_task_id && !regenByTaskAllowed) return json({ type: "error", error: { type: "bad_request_error", message: "source_task_id requires whitelist (2013)", http_code: "400" } }, 400);
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "regen" });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 5;
      const usage = t.kind === "gen" ? { total_seconds: dur * 2, input_seconds: t.body.content.some((c: any) => c.role === "reference_video") ? dur : 0, output_seconds: dur, input_image_count: t.body.content.filter((c: any) => c.type === "image_url").length } : { total_tokens: 97645, completion_tokens: 97645, prompt_tokens: 0 };
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage, task_type: t.kind === "gen" ? "generation" : "regeneration" } });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  if (u.host === "api.elevenlabs.io") {
    if (new Headers(init.headers).get("xi-api-key") !== "el-test-key-0123456789abcd") return json({ detail: { type: "authentication_error", code: "invalid_api_key", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v1/user/subscription") return json({ tier: "creator", status: "active", character_count: 1200, character_limit: 40000, next_character_count_reset_unix: 1793000000 });
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "0SpgpJ4D3MpHCiWdyTg3", name: "Matthew Schmitz", category: "professional", labels: {} }, { voice_id: "clone1", name: "My Clone", category: "cloned", labels: {} }], has_more: false, total_count: 2, next_page_token: null });
    if (u.pathname === "/v1/models")
      return json([
        { model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_v4_turbo", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
        { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 },
        { model_id: "eleven_flash_v2", can_do_text_to_speech: true, maximum_text_length_per_request: 30000 },
      ]);
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      if (ttsGate) await ttsGate; // lets a test hold a voice take "in flight" deterministically
      lastTts = { requestId: `req_${++ttsSeq}`, credits: Math.ceil([...body.text].length / 2) };
      return new Response(MP3(), { status: 200, headers: { "content-type": "audio/mpeg", "character-cost": "1", "request-id": lastTts.requestId } });
    }
    if (u.pathname === "/v1/history") return json({ history: lastTts ? [{ history_item_id: `hist_${ttsSeq}`, request_id: lastTts.requestId, date_unix: 1, character_count_change_from: 1000, character_count_change_to: 1000 + lastTts.credits }] : [], has_more: false });
  }
  // Tests never touch the network: an unmocked route is a test bug.
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

// Modules are imported after the env + mocks are in place.
const core = async () => ({
  cost: await import("../src/core/cost.js"),
  plan: await import("../src/core/h3plan.js"),
  secrets: await import("../src/core/secrets.js"),
  log: await import("../src/core/log.js"),
  jobs: await import("../src/core/jobs.js"),
  svc: await import("../src/core/services.js"),
  desk: await import("../src/core/desk.js"),
  runner: await import("../src/core/runner.js"),
  settings: await import("../src/core/settings.js"),
  app: (await import("../src/server/app.js")).app,
});

async function waitFor(jobId: string, until: (s: string) => boolean, ms = 60_000) {
  const { jobs } = await core();
  const t0 = Date.now();
  for (;;) {
    const j = jobs.getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const req = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const { app } = await core();
  return app.fetch(new Request(`http://127.0.0.1:4310${p}`, { method, headers: { host: "127.0.0.1:4310", ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
};
const H = { "x-h3-studio": "1" };

after(async () => {
  (await core()).runner.stopRunner();
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- pure logic

test("cost engine follows the MiniMax-H3 rate card", async () => {
  const { cost } = await core();
  assert.equal(cost.estimateH3({ resolution: "768P", outputSeconds: 5 }).totalUsd, 0.4);
  assert.equal(cost.estimateH3({ resolution: "2K", outputSeconds: 5 }).totalUsd, 0.65);
  assert.equal(cost.estimateH3({ resolution: "768P", outputSeconds: 5, inputVideoSeconds: 5 }).totalUsd, 0.8);
  assert.equal(cost.estimateH3({ resolution: "2K", outputSeconds: 4, inputVideoSeconds: 3.2 }).totalUsd, +(4 * 0.13 + 4 * 0.13).toFixed(4));
  assert.equal(cost.estimateH3({ resolution: "768P", outputSeconds: 5, referenceImages: 5, audioReferences: 1 }).totalUsd, 0.4);
  assert.equal(cost.estimateH3({ resolution: "768P", outputSeconds: 5, referenceImages: 7 }).totalUsd, 0.48);
  assert.equal(cost.estimateH3Upscale(5).totalUsd, 0.25);
  assert.equal(cost.estimateEl(1000, 0.08).totalUsd, 0.08);
});

test("recast chunking respects the 15 s reference-video limit and never splits a shot", async () => {
  const { plan } = await core();
  assert.deepEqual(plan.chunkShots([8, 6, 6]), [{ start: 0, end: 14 }, { start: 14, end: 20 }]);
  assert.deepEqual(plan.chunkShots([5]), [{ start: 0, end: 5 }]);
  // a 1 s tail can't stand alone (2 s minimum) and won't fit the previous chunk: borrow 1 s at the boundary
  assert.deepEqual(plan.chunkShots([10, 5, 1]), [{ start: 0, end: 14 }, { start: 14, end: 16 }]);
  assert.deepEqual(plan.chunkShots([1, 6]), [{ start: 0, end: 7 }]);
  assert.throws(() => plan.chunkShots([16]), /15 s or shorter/);
});

// ---------------------------------------------------------------- keys, settings, guard

test("app boots with no keys; generation is refused with the Settings message", async () => {
  const r = await req("GET", "/api/status");
  const s = await r.json();
  assert.equal(s.ready, false);
  assert.equal(s.keys.minimax.present, false);
  const g = await req("POST", "/api/jobs/generate", { prompt: "x", mode: "t2va", aspect: "16:9" }, H);
  assert.equal(g.status, 412);
  assert.match((await g.json()).error, /add keys in the RenderHaus dashboard Settings/);
  const e = await req("POST", "/api/estimate/generate", { prompt: "x", mode: "t2va", aspect: "16:9", duration: 5 }, H);
  assert.equal((await e.json()).estimate.totalUsd, 0.4, "estimates work without keys");
});

test("localhost guard: host allowlist, custom header, same-origin", async () => {
  assert.equal((await req("GET", "/api/status", undefined, { host: "evil.example:4310" })).status, 403);
  assert.equal((await req("PUT", "/api/settings/keys/minimax", { key: "x".repeat(20) })).status, 403, "no X-H3-Studio header");
  assert.equal((await req("PUT", "/api/settings/keys/minimax", { key: "x".repeat(20) }, { ...H, origin: "http://localhost:5555" })).status, 403, "other origin");
});

test("keys: saved via the API, masked everywhere, owner-only file, redacted from logs", async () => {
  const { secrets, log } = await core();
  const mmKey = "mm-test-key-0123456789abcd";
  const elKey = "el-test-key-0123456789abcd";
  for (const [p, k] of [["minimax", mmKey], ["elevenlabs", elKey]] as const) {
    const r = await req("PUT", `/api/settings/keys/${p}`, { key: k }, H);
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.ok(!text.includes(k), "key never echoed");
    assert.match(text, /••••abcd/);
  }
  const status = await (await req("GET", "/api/status")).text();
  assert.ok(!status.includes(mmKey) && !status.includes(elKey));
  assert.equal(JSON.parse(status).ready, true);
  assert.equal(secrets.getKey("minimax"), mmKey);
  const prot = secrets.storeProtection();
  assert.ok(prot === "posix-0600" || prot === "windows-acl-owner-only", prot);
  if (process.platform === "win32") {
    const acl = execFileSync("icacls", [path.join(process.env.H3_STUDIO_DATA_DIR!, "secrets.json")], { encoding: "utf8" });
    assert.equal(acl.split(/\r?\n/).filter((l) => l.includes(":(")).length, 1, acl);
  }
  assert.equal(log.redact(`Authorization: Bearer ${mmKey} and ${elKey}`).includes("0123456789abcd"), false);
  // never served
  assert.equal((await req("GET", "/files/secrets.json")).status, 404);
  assert.equal((await req("GET", "/files/studio.sqlite")).status, 404);
});

test("test connection: MiniMax key check + ElevenLabs quota", async () => {
  const mm = await (await req("POST", "/api/settings/keys/minimax/test", {}, H)).json();
  assert.equal(mm.test.ok, true);
  assert.match(mm.test.summary, /balance isn't exposed/);
  const el = await (await req("POST", "/api/settings/keys/elevenlabs/test", {}, H)).json();
  assert.equal(el.test.ok, true);
  assert.equal(el.test.details.remaining, 38800);
  const voices = await (await req("GET", "/api/voices")).json();
  assert.equal(voices.voices.length, 2);
});

// ---------------------------------------------------------------- pipeline

test("voice → recast with the voice attached: 3-shot 20 s clip → 2 H3 tasks → stitched take, actual cost from usage", async () => {
  const { svc, runner, jobs } = await core();
  runner.startRunner(100);
  ttsGate = new Promise((r) => (releaseTts = r));
  const voice = await svc.submitVoice({ text: "Good evening. This is a test line.", voiceId: "0SpgpJ4D3MpHCiWdyTg3", modelTier: "fast" }, { source: "mcp", lane: "voice" });
  // §4.4: the fast REST tier prefers eleven_flash_v2_5; v4_turbo is never auto-picked from the model list.
  assert.equal(voice.params.modelId, "eleven_flash_v2_5");
  const recast = await svc.submitRecast({ sourceVideo: CLIP, cast: [{ path: PHOTO, name: "Chet" }], mappingPrompt: "The presenter becomes Image 1 (Chet).", audioReference: { jobId: voice.id } }, { source: "mcp" });
  assert.equal(recast.status, "waiting", "video waits for its voice");
  ttsGate = null;
  releaseTts();
  assert.equal(recast.params.segments.length, 2);
  assert.deepEqual(recast.params.segments.map((s: any) => [s.start, s.end, s.durationParam]), [[0, 14, 14], [14, 20, 6]]);
  // estimate: seg1 14 out + 14 in, seg2 6 out + 6 in at $0.08
  assert.equal(recast.estimateUsd, +((14 + 14 + 6 + 6) * 0.08).toFixed(4));

  const v = await waitFor(voice.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(v.status, "succeeded", v.error ?? "");
  // §8.1: dispatched settlement is the model LIST price on the 34 raw characters at the
  // Flash rate (34/1000 × $0.04), not the 17 reported history credits × the Settings rate.
  assert.equal(v.actualUsd, +((34 * 0.04) / 1000).toFixed(6));
  assert.match(v.actual!.basis, /list price/);
  assert.match(v.actual!.basis, /34 raw input characters/);
  assert.match(v.actual!.basis, /eleven_flash_v2_5 list rate/);
  assert.match(v.actual!.basis, /reported credits 17 kept as provider consumption only/);
  const r = await waitFor(recast.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(r.status, "succeeded", r.error ?? "");
  const main = r.outputs.find((o) => o.role === "main")!;
  assert.ok(Math.abs((main.durationS ?? 0) - 20) < 0.3, `stitched duration ${main.durationS}`);

  const creates = calls.filter((c) => c.url.endsWith("/v2/video_generation") && c.method === "POST");
  const last2 = creates.slice(-2);
  // The 4 s voice sits at t=0 of the source timeline: segment 1 (0–14 s) carries it, segment 2 (14–20 s) has none.
  assert.deepEqual(last2[0].body.content.map((x: any) => x.role ?? x.type), ["text", "reference_video", "reference_image", "reference_audio"]);
  assert.deepEqual(last2[1].body.content.map((x: any) => x.role ?? x.type), ["text", "reference_video", "reference_image"]);
  for (const c of last2) {
    assert.equal(c.body.model, "MiniMax-H3");
    assert.ok(c.body.content.every((x: any) => x.type === "text" || /^mm_file:\/\/424010985738629123$/.test(Object.values(x).find((y: any) => y?.url) ? (Object.values(x).find((y: any) => y?.url) as any).url : "")), "media sent as mm_file:// with full int64 precision");
  }
  assert.deepEqual(last2.map((c) => c.body.duration), [14, 6]);
  // actual = usage (out + in) x $0.08, images within the free 5
  assert.equal(r.actualUsd, +((14 + 14 + 6 + 6) * 0.08).toFixed(4));
  assert.match(r.actual!.basis, /MiniMax-reported usage/);
  const spend = svc.spendSummary();
  assert.equal(spend.byProvider.minimax.jobs, 1);
  assert.ok(jobs.publicJob(r).outputs[0].url.startsWith("/files/jobs/"));
  // the take file is served with range support
  const range = await req("GET", jobs.publicJob(r).outputs[0].url, undefined, { range: "bytes=0-99" });
  assert.equal(range.status, 206);
});

test("768P → 2K: by-task mode refused → base_video mode, priced per regeneration card", async () => {
  const { svc, jobs } = await core();
  const g = await svc.submitGenerate({ prompt: "Image 1 at the anchor desk.", mode: "ref2va", referenceImages: [PHOTO], duration: 5 }, { source: "dashboard" });
  const done = await waitFor(g.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  // the mocked H3 output is 768x1344 @24 fps with audio -> eligible base_video
  const up = await svc.submitUpscale(g.id, { source: "dashboard" });
  assert.equal(up.estimateUsd, 0.25);
  const u = await waitFor(up.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(u.status, "succeeded", u.error ?? "");
  const regen = calls.filter((c) => c.url.endsWith("/v2/video_regeneration"));
  assert.ok(regen[0].body.source_task_id, "tries by-task first");
  assert.equal(regen.at(-1)!.body.content.at(-1).role, "base_video");
  assert.equal(regen.at(-1)!.body.resolution, "2K");
  assert.equal(u.actualUsd, 0.25);
  assert.equal(jobs.getJob(up.id)!.params.segments[0].regenMode, "base_video");
});

test("budget guard refuses submissions past the cap", async () => {
  const { svc, settings } = await core();
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 3.5, elevenlabsChars: 10000 } });
  await assert.rejects(
    svc.submitGenerate({ prompt: "Wide shot.", mode: "t2va", aspect: "16:9", duration: 15, resolution: "2K" }, { source: "dashboard" }),
    /Budget guard/,
  );
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 5, elevenlabsChars: 10000 } });
});

test("desk: citation gates 'ready'; slot flow voice → video lands in the slot; keep → kept; export", async () => {
  const { desk, svc, settings } = await core();
  // I02 §3.1: while a voice take is pending, the video reserves the mandated 15 s worst case,
  // so this synthetic fixture's cap is widened to keep the slot flow affordable next to the
  // earlier settled spend (budget enforcement itself is unchanged and tested above).
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 6, elevenlabsChars: 10000 } });
  const p = desk.savePreset({ name: "Chet Weights", role: "anchor", voice_id: "0SpgpJ4D3MpHCiWdyTg3" });
  desk.addPresetImage(p.id, PHOTO);
  const ep = desk.createEpisode("Test episode");
  assert.equal(ep.slots.length, 6);
  const slot = ep.slots[0];
  desk.updateSlot(slot.id, { preset_id: p.id, script: "Good evening." });
  assert.equal(desk.getEpisode(ep.id)!.slots[0].ready, false);
  await assert.rejects(desk.runSlot(slot.id, { source: "dashboard" }), /citation/);
  desk.updateSlot(slot.id, { citation: "https://example.com/source — 'quote'" });
  assert.equal(desk.getEpisode(ep.id)!.slots[0].state, "ready");
  const { voice, video } = await desk.runSlot(slot.id, { source: "dashboard" });
  assert.equal(video.dependsOn, voice.id);
  const v = await waitFor(video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(v.status, "succeeded", v.error ?? "");
  assert.equal(v.params.segments[0].durationParam, 4, "duration auto-bound to the 4 s voice take (H3 minimum 4)");
  assert.equal(desk.getEpisode(ep.id)!.slots[0].state, "review");
  svc.verdict(video.id, "kept");
  const after = desk.getEpisode(ep.id)!;
  assert.equal(after.slots[0].state, "kept");
  assert.equal(after.progress.kept, 1);
  const ex = await desk.exportEpisode(ep.id);
  assert.equal(ex.items.length, 1);
  assert.ok(fs.existsSync(ex.items[0].file));
  const { fromEpisode, saveDocument } = await import("../src/core/productions.js");
  const { saveTakeTrim } = await import("../src/core/episode-trims.js");
  await saveTakeTrim(slot.id, video.id, 0.25, 2.75);
  const kit = saveDocument("kit", { name: "Series", voiceId: p.voice_id });
  const promo = await fromEpisode(ep.id, kit.id);
  assert.equal(promo.value.episodeId, ep.id);
  assert.equal(promo.value.kit.name, "Series");
  assert.equal(promo.value.scenes[0].duration, 2.5);
  assert.equal(promo.value.scenes[0].trim, 0.25);
  assert.equal(desk.getEpisode(ep.id)!.slots[0].kept_job_id, video.id);
  const spend = svc.spendSummary();
  assert.ok(spend.overall.costPerKeptUsd! > 0);
});

test("no premium H3 variant anywhere in the source", () => {
  const banned = new RegExp(["H3", "Max"].join("[-_ ]?"), "i");
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(path.resolve("src"));
  const hits = files.filter((f) => banned.test(fs.readFileSync(f, "utf8")));
  assert.deepEqual(hits, []);
  assert.ok(!calls.some((c) => banned.test(c.url) || banned.test(JSON.stringify(c.body ?? ""))));
});
