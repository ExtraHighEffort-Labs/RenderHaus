// PARENT-REVIEW contract fix: ONE validated effective action snapshot per slot action
// (higgsfield build spec §3.1/§6). Explicit TemplateRequest overrides (HTTP body or the
// desk_run_slot MCP mapping) must drive the SAME script/look/fields for the free estimate,
// the generated voice and the frozen video — old voice + new line/look is the defect this
// file locks out. Also covers: partial-retry base under overrides, same-key replay rules,
// pre-TTS rejection of invalid/cross-character/audio-on-run overrides, and the free
// desk_run_slot step=estimate parity over the same HTTP door. Providers fully mocked; real
// ffmpeg renders local fixtures. No keys from production, no network, no live spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-slot-ovr-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);

const IMAGES_A = ["red", "green", "blue"].map((c, i) => {
  const p = path.join(MEDIA, `a${i + 1}.png`);
  ff("-f", "lavfi", "-i", `color=c=${c}:s=768x1344:r=24:d=1`, "-frames:v", "1", p);
  return p;
});
const IMAGES_B = ["yellow", "purple"].map((c, i) => {
  const p = path.join(MEDIA, `b${i + 1}.png`);
  ff("-f", "lavfi", "-i", `color=c=${c}:s=768x1344:r=24:d=1`, "-frames:v", "1", p);
  return p;
});
const H3_OUT = path.join(MEDIA, "h3_out.mp4");
before(() => {
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=15", "-f", "lavfi", "-i", "sine=f=440:d=15", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
});

// ---------------------------------------------------------------- provider mocks

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const videoCreates: any[] = [];
const tasks = new Map<string, { polls: number; body: any }>();
let taskSeq = 0;
let ttsGate: Promise<void> | null = null;
let releaseTts = () => {};
let ttsSeconds = 8.67;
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
      videoCreates.push(body);
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body });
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
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      if (ttsGate) await ttsGate;
      return new Response(ttsMp3(ttsSeconds), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": `req_${++taskSeq}` } });
    }
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

const ttsCallCount = () => calls.filter((c) => c.url.includes("/v1/text-to-speech/")).length;
const ttsBodies = () => calls.filter((c) => c.url.includes("/v1/text-to-speech/")).map((c) => c.body);
const videoCreateCount = () => videoCreates.length;

// ---------------------------------------------------------------- fixtures

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const secrets = await import("../src/core/secrets.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook } = await import("../src/core/provenance.js");
const { getJob } = await import("../src/core/jobs.js");
const { updateSettings } = await import("../src/core/settings.js");
const { slotActionBody, voiceToolBody } = await import("../src/mcp/tools.js");

const now = Date.now();
getDb()
  .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_ov_chet', 'Chet Weights', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', '[]', NULL, ?, ?, ?)")
  .run(JSON.stringify({ eleven_flash_v2_5: { stability: 0.35 } }), now, now);
getDb()
  .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_ov_other', 'Other Presenter', 'reporter', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', '[]', NULL, '{}', ?, ?)")
  .run(now, now);

const makeLook = async (characterId: string, key: string, images: string[], voiceConfig: unknown = null) =>
  insertCharacterLook({
    characterId,
    lookKey: key,
    revision: 1,
    displayName: `${key} v1`,
    state: "locked",
    orderedAssets: await Promise.all(images.map(async (f, i) => ({ assetSha256: (await snapshotAsset(f)).sha256, displayName: path.basename(f), ordinal: i + 1 }))),
    continuityNotes: "Keep the felt-cutout look.",
    visualLook: "flat felt-cutout illustration",
    voiceConfig: voiceConfig as never,
    lockedAt: now,
  });

const LOOK_A = await makeLook("pr_ov_chet", "main", IMAGES_A);
// A non-default locked look whose voiceConfig pins a different voice id + per-model settings.
const LOOK_VOICE = await makeLook("pr_ov_chet", "voiceover", IMAGES_B, { voiceId: "lkVoiceB0123456789abcdef", settingsByModel: { eleven_flash_v2_5: { similarity_boost: 0.8 } } });
const LOOK_OTHER = await makeLook("pr_ov_other", "main", IMAGES_B);
getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = ?").run(LOOK_A.id, "pr_ov_chet");
getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = ?").run(LOOK_OTHER.id, "pr_ov_other");

getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_ov', 'Override News', ?, ?)").run(now, now);
const SAVED_SCRIPT = "Saved desk line for the override suite.";
const FIELD_DEFAULTS = { action: "speaks to camera", setting: "a modern news desk", lighting: "soft studio illumination", look: "preserve the felt texture" };
const insertSlot = (id: string, position: number) =>
  getDb()
    .prepare("INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, source_video, motion_preset_id, motion_preset_version, look_revision_id, shot_fields_json, duration_mode, requested_duration, requested_aspect, resolution_policy, target_resolution, created_at, updated_at) VALUES (?, 'ep_ov', ?, 'pr_ov_chet', ?, ?, '', 'ref2va', NULL, 'context-reveal', 1, ?, ?, 'explicit', 9, '16:9', 'preview_first', '2K', ?, ?)")
    .run(id, position, SAVED_SCRIPT, "https://example.com/source — Publisher, 2026-10-21", LOOK_A.id, JSON.stringify(FIELD_DEFAULTS), now, now);
for (const [i, id] of ["slot_ov1", "slot_ov2", "slot_ov3", "slot_ov4", "slot_ov5"].entries()) insertSlot(id, i + 1);

secrets.setKey("minimax", "mm-test-key-0123456789abcd");
secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });

const runner = await import("../src/core/runner.js");
runner.startRunner(100);
after(async () => {
  runner.stopRunner();
  globalThis.fetch = realFetch;
});

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown) =>
  app.fetch(new Request(`http://127.0.0.1:4313${p}`, { method, headers: { host: "127.0.0.1:4313", ...H }, body: body === undefined ? undefined : JSON.stringify(body) }));
const bodyOf = async <T = any,>(r: Response): Promise<T> => JSON.parse(await r.text());
const slotOf = async (id: string) => (await bodyOf<{ episode: any }>(await req("GET", "/api/episodes/ep_ov"))).episode.slots.find((s: any) => s.id === id);
async function waitFor(jobId: string, until: (s: string) => boolean, ms = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const j = getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

// An override script with CRLF endings and decomposed (NFD) Unicode: the canonical action
// form is NFC + LF + trim, and BOTH the TTS text and the frozen video script use that form.
const RAW_OVERRIDE_SCRIPT = "  Overridden line — here is a cafe\u0301 with accents.\r\nSecond sentence.  ";
const NORMALIZED_OVERRIDE_SCRIPT = "Overridden line — here is a café with accents.\nSecond sentence.";

// ---------------------------------------------------------------- effective action consistency

test("an explicit script/field override drives the estimate, the TTS body and the frozen video identically", async () => {
  const ttsBefore = ttsCallCount();
  const videoBefore = videoCreateCount();

  // 1) The free estimate prices the OVERRIDE (issued quote hashes the effective action).
  const estBody = slotActionBody({ model_tier: "fast", script: RAW_OVERRIDE_SCRIPT, fields: { action: "OVERRIDE ACTION" }, look_revision_id: LOOK_VOICE.id, expected_keep_rate: 0.5 });
  assert.ok(estBody.template, "the MCP mapping carries the template body");
  const est = await bodyOf<any>(await req("POST", "/api/slots/slot_ov1/estimate", estBody));
  assert.ok(est.voice?.quote?.quoteId, "the override script is priced");
  assert.equal(est.voice.characters, [...NORMALIZED_OVERRIDE_SCRIPT].length, "voice characters count the normalized override script");
  assert.ok(est.video, "template video ceiling priced");
  assert.equal(videoCreateCount(), videoBefore, "the estimate made no paid call");
  const jobCountBefore = (getDb().prepare("SELECT COUNT(*) c FROM jobs").get() as any).c;
  const resCountBefore = (getDb().prepare("SELECT COUNT(*) c FROM budget_reservations").get() as any).c;

  // 2) The Run admits with the SAME override + the issued voice quote (hash parity: not stale).
  const run = await bodyOf<any>(await req("POST", "/api/slots/slot_ov1/run", {
    ...slotActionBody({ model_tier: "fast", idempotency_key: "ovr-consistent-1", voice_quote_id: est.voice.quote.quoteId, script: RAW_OVERRIDE_SCRIPT, fields: { action: "OVERRIDE ACTION" }, look_revision_id: LOOK_VOICE.id, expected_keep_rate: 0.5 }),
  }));
  assert.ok(run.voice?.id, JSON.stringify(run).slice(0, 2000));
  assert.ok(run.video?.id);
  assert.equal((getDb().prepare("SELECT COUNT(*) c FROM jobs").get() as any).c, jobCountBefore + 2);
  assert.equal((getDb().prepare("SELECT COUNT(*) c FROM budget_reservations").get() as any).c, resCountBefore + 2);

  const voice = await waitFor(run.voice.id, (s) => s === "succeeded" || s === "failed");
  const video = await waitFor(run.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(voice.status, "succeeded", voice.error ?? "");
  assert.equal(video.status, "succeeded", video.error ?? "");

  // Actual TTS text: the normalized override, once, for both providers of the line.
  const tts = ttsBodies().slice(ttsBefore).find((b) => b.text === NORMALIZED_OVERRIDE_SCRIPT);
  assert.ok(tts, `TTS text must be the normalized override; got ${JSON.stringify(ttsBodies().slice(ttsBefore).map((b) => b.text))}`);
  const vp = voice.params as any;
  assert.equal(vp.text, NORMALIZED_OVERRIDE_SCRIPT);
  assert.equal(vp.lookRevisionId, LOOK_VOICE.id, "the non-default look override drives the voice");
  assert.equal(vp.voiceId, "lkVoiceB0123456789abcdef", "the look's own voice id is used");
  assert.equal(vp.voiceSettings?.stability, 0.35, "character default still applies where the look omits it");
  assert.equal(vp.voiceSettings?.similarity_boost, 0.8, "the look's per-model setting overrides");

  const pp = video.params as any;
  assert.equal(pp.motionTemplate.request.script, NORMALIZED_OVERRIDE_SCRIPT, "the frozen video script equals the TTS text");
  assert.equal(pp.motionTemplate.request.fields.action, "OVERRIDE ACTION");
  assert.equal(pp.motionTemplate.request.fields.setting, FIELD_DEFAULTS.setting, "omitted fields inherit the saved values (no wholesale swap)");
  assert.equal(pp.motionTemplate.request.fields.lighting, FIELD_DEFAULTS.lighting);
  assert.equal(pp.motionTemplate.request.fields.look, FIELD_DEFAULTS.look);
  assert.equal(pp.motionTemplate.lookRevisionId, LOOK_VOICE.id, "the video uses the override look");
  assert.equal(pp.motionTemplate.request.expectedKeepRate, 0.5);
  assert.match(pp.finalPrompt, /Overridden line/);
  assert.doesNotMatch(pp.finalPrompt, /Saved desk line/);
  assert.equal(pp.referenceImages.length, IMAGES_B.length, "the override look's ordered references are used");

  // 3) The saved slot is NOT mutated by the action's overrides.
  const saved = await slotOf("slot_ov1");
  assert.equal(saved.script, SAVED_SCRIPT);
  assert.equal(saved.look_revision_id, LOOK_A.id);
  assert.equal(saved.shot_fields.action, FIELD_DEFAULTS.action);
  assert.equal(ttsCallCount(), ttsBefore + 1, "exactly one new TTS");
  assert.equal(videoCreateCount(), videoBefore + 1, "exactly one new video create");
});

test("edits landing while the override run's voice renders cannot retarget the frozen video", async () => {
  const ttsBefore = ttsCallCount();
  const videoBefore = videoCreateCount();
  ttsGate = new Promise((resolve) => (releaseTts = resolve));
  try {
    const run = await bodyOf<any>(await req("POST", "/api/slots/slot_ov2/run", {
      ...slotActionBody({ model_tier: "fast", idempotency_key: "ovr-inflight-1", script: "Override spoken while edits land." }),
    }));
    assert.ok(run.voice?.id && run.video?.id);

    // Every live input the frozen action must not reread.
    const edit = await req("PATCH", "/api/slots/slot_ov2", {
      script: "EDITED DURING AWAIT",
      look_revision_id: LOOK_VOICE.id,
      shot_fields: { ...FIELD_DEFAULTS, action: "EDITED DURING AWAIT" },
      requested_duration: 4,
    });
    assert.equal(edit.status, 200, await edit.clone().text());

    releaseTts();
    const voice = await waitFor(run.voice.id, (s) => s === "succeeded" || s === "failed");
    const video = await waitFor(run.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(voice.status, "succeeded", voice.error ?? "");
    assert.equal(video.status, "succeeded", video.error ?? "");
    const vp = voice.params as any;
    const pp = video.params as any;
    assert.equal(vp.text, "Override spoken while edits land.");
    assert.equal(pp.motionTemplate.request.script, "Override spoken while edits land.");
    assert.equal(pp.motionTemplate.request.fields.action, FIELD_DEFAULTS.action);
    assert.equal(pp.motionTemplate.lookRevisionId, LOOK_A.id, "the captured look is used, not the edited one");
    assert.equal(pp.motionTemplate.request.duration, 9);
    assert.doesNotMatch(pp.finalPrompt, /EDITED DURING AWAIT/);
    assert.equal(ttsCallCount(), ttsBefore + 1);
    assert.equal(videoCreateCount(), videoBefore + 1);
  } finally {
    releaseTts();
    ttsGate = null;
  }
});

test("a budget-blocked partial Run retries the video from the stored OVERRIDE base with zero new TTS", async () => {
  const ttsBefore = ttsCallCount();
  const videoBefore = videoCreateCount();
  const overrides = slotActionBody({ model_tier: "fast", idempotency_key: "ovr-partial-1", script: "Partial retry override line.", fields: { action: "PARTIAL OVERRIDE ACTION" }, look_revision_id: LOOK_VOICE.id });
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 10000 } });
  try {
    const first = await bodyOf<any>(await req("POST", "/api/slots/slot_ov3/run", overrides));
    assert.ok(first.voice?.id, "voice admitted before the video budget block");
    assert.equal(first.video, null);
    assert.match(first.videoError?.code ?? "", /BUDGET|budget/i);
    await waitFor(first.voice.id, (s) => s === "succeeded" || s === "failed");
    const storedBase = (getJob(first.voice.id)!.params as any).slotVideoBase;
    assert.equal(storedBase.script, "Partial retry override line.", "the stored partial-retry base is the EFFECTIVE override base");
    assert.equal(storedBase.fields.action, "PARTIAL OVERRIDE ACTION");
    assert.equal(storedBase.lookRevisionId, LOOK_VOICE.id);
    assert.equal(storedBase.fields.setting, FIELD_DEFAULTS.setting, "omitted fields inherit into the stored base too");
    assert.equal(ttsCallCount(), ttsBefore + 1);

    // The retry must not reread these.
    await req("PATCH", "/api/slots/slot_ov3", { script: "EDITED PARTIAL SCRIPT", shot_fields: { ...FIELD_DEFAULTS, action: "EDITED PARTIAL ACTION" } });

    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    const second = await bodyOf<any>(await req("POST", "/api/slots/slot_ov3/run", overrides));
    assert.equal(second.voice.id, first.voice.id, "the voice operation replays");
    assert.ok(second.video?.id, "the missing video is retried");
    const video = await waitFor(second.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(video.status, "succeeded", video.error ?? "");
    const pp = video.params as any;
    assert.equal(pp.motionTemplate.request.script, "Partial retry override line.");
    assert.equal(pp.motionTemplate.request.fields.action, "PARTIAL OVERRIDE ACTION");
    assert.equal(pp.motionTemplate.lookRevisionId, LOOK_VOICE.id);
    assert.doesNotMatch(pp.finalPrompt, /EDITED PARTIAL/);
    assert.equal(ttsCallCount(), ttsBefore + 1, "0 new TTS on the partial retry");
    assert.equal(videoCreateCount(), videoBefore + 1, "only the missing video is admitted");

    // Same key + same override replays both jobs; a changed override conflicts with no spend.
    const replay = await bodyOf<any>(await req("POST", "/api/slots/slot_ov3/run", overrides));
    assert.equal(replay.voice.id, first.voice.id);
    assert.equal(replay.video.id, second.video.id);
    const changed = await req("POST", "/api/slots/slot_ov3/run", { ...slotActionBody({ model_tier: "fast", idempotency_key: "ovr-partial-1", script: "A different line under the same key." }) });
    assert.equal(changed.status, 409);
    assert.equal((await bodyOf<any>(changed)).code, "IDEMPOTENCY_CONFLICT");
    assert.equal(ttsCallCount(), ttsBefore + 1);
    assert.equal(videoCreateCount(), videoBefore + 1);
  } finally {
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
  }
});

// ---------------------------------------------------------------- pre-TTS rejection

test("cross-character, invalid and audio-on-run overrides fail before any paid work", async () => {
  const ttsBefore = ttsCallCount();
  const videoBefore = videoCreateCount();

  const cross = await req("POST", "/api/slots/slot_ov4/run", { ...slotActionBody({ idempotency_key: "ovr-cross-1", look_revision_id: LOOK_OTHER.id }) });
  assert.equal(cross.status, 400);
  assert.match(await cross.text(), /another character|cross-character/i);

  const badField = await req("POST", "/api/slots/slot_ov4/run", { ...slotActionBody({ idempotency_key: "ovr-badfield-1", fields: { action: "line one\nline two" } }) });
  assert.equal(badField.status, 422);

  const unknownField = await req("POST", "/api/slots/slot_ov4/estimate", { ...slotActionBody({ fields: { nonsense: "x" } }) });
  assert.equal(unknownField.status, 422);

  const badDuration = await req("POST", "/api/slots/slot_ov4/run", { ...slotActionBody({ idempotency_key: "ovr-baddur-1", duration: 16 }) });
  assert.equal(badDuration.status, 422);

  const badPolicy = await req("POST", "/api/slots/slot_ov4/run", { ...slotActionBody({ idempotency_key: "ovr-badpol-1", target_resolution: "768P", resolution_policy: "direct_2k" }) });
  assert.equal(badPolicy.status, 422);

  // §3.1: a Run generates one NEW voice; an explicit existing-audio override is rejected
  // before paid work with the video-step instruction (video keeps free reuse, see below).
  const audioOnRun = await req("POST", "/api/slots/slot_ov4/run", { ...slotActionBody({ idempotency_key: "ovr-audio-1", audio_reference: "el_20260101000000_abcdef" }, { jobId: "el_20260101000000_abcdef" }) });
  assert.equal(audioOnRun.status, 400);
  assert.match(await audioOnRun.text(), /video step/i);
  const audioOnVoice = await req("POST", "/api/slots/slot_ov4/voice", { ...slotActionBody({ idempotency_key: "ovr-audio-2", audio_reference: "el_20260101000000_abcdef" }, { jobId: "el_20260101000000_abcdef" }) });
  assert.equal(audioOnVoice.status, 400);
  const audioOnEstimate = await req("POST", "/api/slots/slot_ov4/estimate", { ...slotActionBody({ audio_reference: "el_20260101000000_abcdef" }, { jobId: "el_20260101000000_abcdef" }) });
  assert.equal(audioOnEstimate.status, 400);

  // A rejected run binds no operation: the same key still admits afterwards.
  const ok = await bodyOf<any>(await req("POST", "/api/slots/slot_ov4/run", { ...slotActionBody({ idempotency_key: "ovr-cross-1" }) }));
  assert.ok(ok.voice?.id && ok.video?.id, "the previously rejected key admits with the saved action");
  await waitFor(ok.voice.id, (s) => s === "succeeded" || s === "failed");
  await waitFor(ok.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(ttsCallCount(), ttsBefore + 1, "exactly one TTS: every rejection happened pre-paid");
  assert.equal(videoCreateCount(), videoBefore + 1, "exactly one video: every rejection happened pre-paid");
});

// ---------------------------------------------------------------- MCP parity: free estimate step

test("desk_run_slot step=estimate maps to the free HTTP estimate with 0 jobs/reservations, then run binds the issued quote", async () => {
  const ttsBefore = ttsCallCount();
  const jobsBefore = (getDb().prepare("SELECT COUNT(*) c FROM jobs").get() as any).c;
  const resBefore = (getDb().prepare("SELECT COUNT(*) c FROM budget_reservations").get() as any).c;

  const mcpEstimateBody = slotActionBody({ model_tier: "fast", script: "MCP estimate then run line.", fields: { look: "MCP OVERRIDE LOOK" }, look_revision_id: LOOK_VOICE.id });
  const est = await bodyOf<any>(await req("POST", "/api/slots/slot_ov5/estimate", mcpEstimateBody));
  assert.ok(est.voice?.quote?.quoteId, "a free voice quote is issued");
  assert.equal(est.voice.lookRevisionId, LOOK_VOICE.id, "the quote prices the override look's voice");
  assert.equal(est.video.provisional, true);
  assert.equal(est.video.worstCaseSeconds, 15);
  assert.equal(est.totalUsd > 0, true);
  assert.equal((getDb().prepare("SELECT COUNT(*) c FROM jobs").get() as any).c, jobsBefore, "estimate created no job");
  assert.equal((getDb().prepare("SELECT COUNT(*) c FROM budget_reservations").get() as any).c, resBefore, "estimate reserved nothing");
  assert.equal(ttsCallCount(), ttsBefore, "estimate made no TTS");

  const run = await bodyOf<any>(await req("POST", "/api/slots/slot_ov5/run", {
    ...slotActionBody({ model_tier: "fast", idempotency_key: "ovr-mcp-1", voice_quote_id: est.voice.quote.quoteId, script: "MCP estimate then run line.", fields: { look: "MCP OVERRIDE LOOK" }, look_revision_id: LOOK_VOICE.id }),
  }));
  assert.ok(run.voice?.id && run.video?.id, "the estimate-issued quote admits the run (scoped hash parity)");
  const voice = await waitFor(run.voice.id, (s) => s === "succeeded" || s === "failed");
  const video = await waitFor(run.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(voice.status, "succeeded", voice.error ?? "");
  assert.equal(video.status, "succeeded", video.error ?? "");
  assert.equal((voice.params as any).text, "MCP estimate then run line.");
  assert.equal((video.params as any).motionTemplate.request.script, "MCP estimate then run line.");
  assert.equal((video.params as any).motionTemplate.request.fields.look, "MCP OVERRIDE LOOK");
  assert.equal((video.params as any).motionTemplate.request.fields.action, FIELD_DEFAULTS.action);
  assert.equal((video.params as any).motionTemplate.lookRevisionId, LOOK_VOICE.id);
});

test("the shared voice tool mapping exposes the locked-look voice lane", async () => {
  const body = voiceToolBody({ text: "hello", preset: "Chet Weights", look_revision_id: LOOK_VOICE.id, model_tier: "fast" });
  assert.deepEqual(body, { text: "hello", voiceId: undefined, preset: "Chet Weights", lookRevisionId: LOOK_VOICE.id, modelTier: "fast" });
  const omitted = voiceToolBody({ text: "hello", voice_id: "x" });
  assert.equal("lookRevisionId" in omitted, true);
  assert.equal((omitted as any).lookRevisionId, undefined, "omitting the look keeps the character default lane");
});
