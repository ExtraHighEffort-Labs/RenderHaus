// Contained provenance fix: the exact frozen slot script/citation for a kept take must come
// from the take's own frozen provenance/params, then ONLY the voice job it authentically
// references (same slot, ElevenLabs TTS) — never the slot's current latest voice, the mutable
// slot row, or an invented fallback. Covers Custom ref2va and Recast runs, later-voice drift,
// reroll/2K descendants, foreign-slot voice rejection, legacy nulls, and the read-only
// contact-sheet/kept-assets exports agreeing with the publicJob DTO. Providers fully mocked;
// real ffmpeg renders local fixtures; no network, no live spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-frozen-slot-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);

const IMAGES = ["red", "green"].map((c, i) => {
  const p = path.join(MEDIA, `ref${i + 1}.png`);
  ff("-f", "lavfi", "-i", `color=c=${c}:s=768x1344:r=24:d=1`, "-frames:v", "1", p);
  return p;
});
const SOURCE_CLIP = path.join(MEDIA, "source.mp4");
const H3_OUT = path.join(MEDIA, "h3_out.mp4");
before(() => {
  ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=8", "-f", "lavfi", "-i", "sine=f=330:d=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", SOURCE_CLIP);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=15", "-f", "lavfi", "-i", "sine=f=440:d=15", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

// ---------------------------------------------------------------- provider mocks

const calls: { method: string; url: string; body: any }[] = [];
const tasks = new Map<string, { polls: number; body: any }>();
let taskSeq = 0;
const realFetch = globalThis.fetch;
const ttsMp3 = (seconds: number) => {
  const f = path.join(MEDIA, `tts-${seconds}-${Math.random().toString(36).slice(2, 8)}.mp3`);
  ff("-f", "lavfi", "-i", `sine=f=220:d=${seconds}`, "-f", "mp3", f);
  return fs.readFileSync(f);
};

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  calls.push({ method, url, body: body instanceof FormData ? "<form>" : body });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    if (new Headers(init.headers).get("authorization") !== "Bearer mm-test-key-0123456789abcd") return json({ type: "error", error: { type: "authorized_error", message: "invalid api key (1004)", http_code: "401" } }, 401);
    if (u.pathname === "/v1/files/upload") return new Response(`{"file":{"file_id":424010985738629123,"bytes":1,"created_at":1,"filename":"x","purpose":"video_generation_input"},"base_resp":{"status_code":0,"status_msg":"success"}}`, { status: 200 });
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration" && method === "POST") {
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body: { ...body, duration: body?.duration ?? body?.segments?.[0]?.duration ?? 5, content: [] } });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 5;
      return json({
        task: {
          id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur,
          usage: { total_seconds: dur, input_seconds: 0, output_seconds: dur, input_image_count: t.body.content.filter((c: any) => c.type === "image_url").length },
        },
      });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT), { status: 200 });
  if (u.host === "api.elevenlabs.io") {
    if (new Headers(init.headers).get("xi-api-key") !== "el-test-key-0123456789abcd") return json({ detail: { type: "authentication_error", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v1/user/subscription") return json({ tier: "creator", status: "active", character_count: 1200, character_limit: 40000 });
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "0SpgpJ4D3MpHCiWdyTg3", name: "Matthew Schmitz", category: "professional", labels: {} }], has_more: false });
    if (u.pathname === "/v1/models") return json([{ model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 }, { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
    if (u.pathname.startsWith("/v1/text-to-speech/")) return new Response(ttsMp3(6), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": `req_${++taskSeq}` } });
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------- fixtures

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const secrets = await import("../src/core/secrets.js");
const { getJob, createJob } = await import("../src/core/jobs.js");
const { updateSettings } = await import("../src/core/settings.js");

const now = Date.now();
getDb()
  .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_frozen', 'Frozen Anchor', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', '[]', NULL, '{}', ?, ?)")
  .run(now, now);
getDb().prepare("UPDATE presets SET ref_images = ? WHERE id = 'pr_frozen'").run(JSON.stringify(IMAGES));
getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_frozen', 'Frozen Provenance', ?, ?)").run(now, now);
const insertSlot = (id: string, position: number, script: string, mode: "ref2va" | "recast", sourceVideo: string | null) =>
  getDb()
    .prepare("INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, source_video, created_at, updated_at) VALUES (?, 'ep_frozen', ?, 'pr_frozen', ?, ?, '', ?, ?, ?, ?)")
    .run(id, position, script, "https://example.com/source — Fixture ledger 12-A", mode, sourceVideo, now, now);
insertSlot("slot_fs_ref2va", 1, "Good evening — the original frozen ref2va line.", "ref2va", null);
insertSlot("slot_fs_recast", 2, "The original frozen recast line.", "recast", SOURCE_CLIP);
insertSlot("slot_fs_later", 3, "First run line for the later-voice case.", "ref2va", null);
insertSlot("slot_fs_foreign", 4, "Foreign voice target slot.", "ref2va", null);

secrets.setKey("minimax", "mm-test-key-0123456789abcd");
secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
updateSettings({ budget: { enabled: true, minimaxUsd: 60, elevenlabsChars: 40000 } });

const runner = await import("../src/core/runner.js");
runner.startRunner(100);
after(async () => {
  runner.stopRunner();
  globalThis.fetch = realFetch;
});

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown) =>
  app.fetch(new Request(`http://127.0.0.1:4314${p}`, { method, headers: { host: "127.0.0.1:4314", ...H }, body: body === undefined ? undefined : JSON.stringify(body) }));
const bodyOf = async <T = any,>(r: Response): Promise<T> => JSON.parse(await r.text());
async function waitFor(jobId: string, until: (s: string) => boolean, ms = 90_000) {
  const t0 = Date.now();
  for (;;) {
    const j = getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 120));
  }
}
const done = (j: { id: string }) => waitFor(j.id, (s) => s === "succeeded" || s === "failed");

const rowsSnapshot = () => {
  const tables = ["jobs", "job_provenance", "budget_reservations", "provider_task_costs", "ledger"];
  const out: Record<string, string> = {};
  for (const t of tables) {
    try {
      out[t] = JSON.stringify((getDb().prepare(`SELECT * FROM ${t}`).all() as any[]).map((r) => ({ ...r, params: undefined, updated_at: undefined, lease_until: undefined })));
    } catch {
      /* table absent in this schema */
    }
  }
  return out;
};

async function runSlot(slotId: string, key: string) {
  const run = await bodyOf<any>(await req("POST", `/api/slots/${slotId}/run`, { idempotencyKey: key }));
  assert.ok(run.voice?.id && run.video?.id, JSON.stringify(run).slice(0, 800));
  const voice = await done(run.voice);
  const video = await done(run.video);
  assert.equal(voice.status, "succeeded", voice.error ?? "");
  assert.equal(video.status, "succeeded", video.error ?? "");
  return { voice, video };
}

// ---------------------------------------------------------------- Custom ref2va run

test("a Custom ref2va run freezes its exact script/citation on the take and both exports", async () => {
  const { video } = await runSlot("slot_fs_ref2va", "fs-ref2va-1");
  const expected = { script: "Good evening — the original frozen ref2va line.", citation: "https://example.com/source — Fixture ledger 12-A" };

  // The bound voice job carries the captured Custom base snapshot.
  const voiceParams = (getJob(video.dependsOn!)!.params as any);
  assert.equal(voiceParams.slotCustomVideoBase.slot.script, expected.script);
  assert.equal(voiceParams.slotCustomVideoBase.slot.citation, expected.citation);

  // publicJob DTO resolves the SAME frozen values for the video take itself.
  const jobDto = await bodyOf<any>(await req("GET", `/api/jobs/${video.id}`));
  assert.deepEqual(jobDto.job.frozen_slot, expected);

  // Slot edits after the take must not leak into the frozen values.
  await req("PATCH", "/api/slots/slot_fs_ref2va", { script: "EDITED AFTER THE FACT", citation: "https://edited.example/changed" });
  const jobDto2 = await bodyOf<any>(await req("GET", `/api/jobs/${video.id}`));
  assert.deepEqual(jobDto2.job.frozen_slot, expected, "frozen values survive slot edits");

  // Keep it, then verify BOTH exports record the exact original values and agree with the DTO.
  await req("POST", `/api/jobs/${video.id}/verdict`, { verdict: "kept" });
  const beforeRows = rowsSnapshot();
  const contact = await bodyOf<any>(await req("POST", "/api/episodes/ep_frozen/contact-sheet", { jobIds: [video.id] }));
  assert.equal(contact.export.slots.length, 1);
  assert.deepEqual({ script: contact.export.slots[0].script, citation: contact.export.slots[0].citation }, expected);
  const assets = await bodyOf<any>(await req("POST", "/api/episodes/ep_frozen/export"));
  const item = assets.export.items.find((i: any) => i.job_id === video.id);
  assert.ok(item);
  assert.deepEqual({ script: item.script, citation: item.citation }, expected);
  assert.equal(item.script, contact.export.slots[0].script, "contact JSON and kept-assets JSON carry the SAME script");
  assert.equal(item.citation, contact.export.slots[0].citation, "contact JSON and kept-assets JSON carry the SAME citation");

  // Read-only: the exports modified no job/provenance/ledger/reservation state.
  assert.deepEqual(rowsSnapshot(), beforeRows);
});

// ---------------------------------------------------------------- Custom Recast run

test("a Custom Recast run freezes its exact script/citation identically", async () => {
  const { video } = await runSlot("slot_fs_recast", "fs-recast-1");
  const expected = { script: "The original frozen recast line.", citation: "https://example.com/source — Fixture ledger 12-A" };
  const jobDto = await bodyOf<any>(await req("GET", `/api/jobs/${video.id}`));
  assert.deepEqual(jobDto.job.frozen_slot, expected);
  await req("POST", `/api/jobs/${video.id}/verdict`, { verdict: "kept" });
  const contact = await bodyOf<any>(await req("POST", "/api/episodes/ep_frozen/contact-sheet", { jobIds: [video.id] }));
  assert.deepEqual({ script: contact.export.slots[0].script, citation: contact.export.slots[0].citation }, expected);
});

// ---------------------------------------------------------------- later voice vs kept take

test("a later run's voice never relabels the earlier kept take's frozen values", async () => {
  const first = await runSlot("slot_fs_later", "fs-later-1");
  const expected = { script: "First run line for the later-voice case.", citation: "https://example.com/source — Fixture ledger 12-A" };
  await req("POST", `/api/jobs/${first.video.id}/verdict`, { verdict: "kept" });

  // A second run with a different script makes the slot's CURRENT voice a different job.
  await req("PATCH", "/api/slots/slot_fs_later", { script: "Second run line that must not relabel take one." });
  const second = await runSlot("slot_fs_later", "fs-later-2");
  assert.notEqual(second.voice.id, first.voice.id);

  const ep = await bodyOf<any>(await req("GET", "/api/episodes/ep_frozen"));
  const slot = ep.episode.slots.find((s: any) => s.id === "slot_fs_later");
  assert.equal(slot.voice_job.id, second.voice.id, "the slot's current voice is the later one");
  const keptTakeDto = slot.takes.find((t: any) => t.id === first.video.id);
  assert.deepEqual(keptTakeDto.frozen_slot, expected, "the kept take keeps ITS run's frozen values");
  const secondTakeDto = slot.takes.find((t: any) => t.id === second.video.id);
  assert.deepEqual(secondTakeDto.frozen_slot, { script: "Second run line that must not relabel take one.", citation: expected.citation });

  const contact = await bodyOf<any>(await req("POST", "/api/episodes/ep_frozen/contact-sheet", { jobIds: [first.video.id] }));
  assert.equal(contact.export.slots.length, 1);
  assert.equal(contact.export.slots[0].script, expected.script, "exports agree with the DTO");
});

// ---------------------------------------------------------------- reroll + 2K descendants

test("reroll and 2K descendants inherit the parent's captured slot snapshot", async () => {
  const ep0 = await bodyOf<any>(await req("GET", "/api/episodes/ep_frozen"));
  const slot = ep0.episode.slots.find((s: any) => s.id === "slot_fs_ref2va");
  const keptId = slot.kept_job_id;
  assert.ok(keptId);
  const expected = { script: "Good evening — the original frozen ref2va line.", citation: "https://example.com/source — Fixture ledger 12-A" };

  const rerollEst = await bodyOf<any>(await req("GET", `/api/estimate/reroll/${keptId}`));
  const rerollRun = await bodyOf<any>(await req("POST", `/api/jobs/${keptId}/reroll`, { idempotencyKey: "fs-reroll-1", quoteId: rerollEst.quote?.quoteId }));
  const rerolled = await done(rerollRun.job);
  assert.equal(rerolled.status, "succeeded", rerolled.error ?? "");
  const rerollDto = await bodyOf<any>(await req("GET", `/api/jobs/${rerolled.id}`));
  assert.deepEqual(rerollDto.job.frozen_slot, expected, "reroll inherits the exact frozen slot values");

  const upEst = await bodyOf<any>(await req("GET", `/api/estimate/upscale/${rerolled.id}`));
  const upRun = await bodyOf<any>(await req("POST", `/api/jobs/${rerolled.id}/upscale`, { idempotencyKey: "fs-2k-1", quoteId: upEst.quote.quoteId }));
  const upscale = await done(upRun.job);
  assert.equal(upscale.status, "succeeded", upscale.error ?? "");
  const upDto = await bodyOf<any>(await req("GET", `/api/jobs/${upscale.id}`));
  assert.deepEqual(upDto.job.frozen_slot, expected, "the 2K descendant inherits the exact frozen slot values");
});

// ---------------------------------------------------------------- guards: foreign voice + legacy null

test("a voice reused from another slot is not proof of this take's slot values", async () => {
  const foreign = await runSlot("slot_fs_foreign", "fs-foreign-1");
  // The ref2va slot-1 take's real video job, but referencing the foreign slot's voice job.
  const ep = await bodyOf<any>(await req("GET", "/api/episodes/ep_frozen"));
  const ref2vaSlot = ep.episode.slots.find((s: any) => s.id === "slot_fs_ref2va");
  const realVideoId = ref2vaSlot.kept_job_id!;
  const real = getJob(realVideoId)!;
  const synthetic = createJob({
    provider: "minimax",
    kind: "h3_generate",
    lane: "generate",
    label: "foreign-voice probe",
    params: { mode: "ref2va", prompt: real.params.prompt, referenceImages: real.params.referenceImages, audioReference: { jobId: foreign.voice.id } },
    estimate: { ...real.estimate },
    episodeId: real.episodeId,
    slotId: real.slotId,
    source: "dashboard",
  });
  const dto = await bodyOf<any>(await req("GET", `/api/jobs/${synthetic.id}`));
  assert.deepEqual(dto.job.frozen_slot, { script: null, citation: null }, "no citation/script is invented from a foreign-slot voice");
});

test("legacy records without any frozen source stay null", async () => {
  const legacy = createJob({
    provider: "minimax",
    kind: "h3_generate",
    lane: "generate",
    label: "legacy take",
    params: { mode: "ref2va", prompt: "old prompt" },
    estimate: { totalUsd: 0.1, lines: [], rateBasis: "test", precisionPolicy: "micro-usd" } as never,
    episodeId: "ep_frozen",
    slotId: "slot_fs_ref2va",
    source: "dashboard",
  });
  const dto = await bodyOf<any>(await req("GET", `/api/jobs/${legacy.id}`));
  assert.deepEqual(dto.job.frozen_slot, { script: null, citation: null });
  // And an el_tts job never carries a video frozen_slot.
  const ep = await bodyOf<any>(await req("GET", "/api/episodes/ep_frozen"));
  const anyVoice = ep.episode.slots.flatMap((s: any) => s.takes).find((t: any) => t.kind === "el_tts");
  assert.equal(anyVoice.frozen_slot, null);
});
