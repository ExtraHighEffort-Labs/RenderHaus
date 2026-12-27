// I04b Episode template integration (higgsfield build spec §3.1/§5/§6/§9): the real slot DTO,
// update guards, frozen voice→video snapshot, exact estimates, operation replay and the shared
// HTTP/MCP slot path. Providers are fully mocked; real ffmpeg renders local fixtures. No keys
// from production, no network and no live spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-episode-tpl-"));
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
const CLIP = path.join(MEDIA, "clip.mp4");
const CUSTOM_REFS = ["orange", "cyan"].map((c, i) => {
  const p = path.join(MEDIA, `custom-ref${i + 1}.png`);
  ff("-f", "lavfi", "-i", `color=c=${c}:s=768x1344:r=24:d=1`, "-frames:v", "1", p);
  return p;
});
const CUSTOM_CAST = ["magenta", "olive"].map((c, i) => {
  const p = path.join(MEDIA, `custom-cast${i + 1}.png`);
  ff("-f", "lavfi", "-i", `color=c=${c}:s=512x512:r=24:d=1`, "-frames:v", "1", p);
  return p;
});
const CUSTOM_SOURCE = path.join(MEDIA, "custom-source.mp4");

before(() => {
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=15", "-f", "lavfi", "-i", "sine=f=440:d=15", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=6", "-f", "lavfi", "-i", "sine=f=330:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=6", "-f", "lavfi", "-i", "sine=f=550:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CUSTOM_SOURCE);
});

// ---------------------------------------------------------------- provider mocks

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const videoCreates: any[] = [];
const tasks = new Map<string, { polls: number; body: any }>();
let taskSeq = 0;
let ttsSeq = 0;
let ttsGate: Promise<void> | null = null;
let releaseTts = () => {};
let ttsSeconds = 8.67;
let lastTts: { requestId: string; credits: number } | null = null;
let modelsGate: Promise<void> | null = null;
let releaseModels = () => {};
let modelsHitResolve: (() => void) | null = null;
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
    if (u.pathname === "/v1/models") {
      modelsHitResolve?.();
      modelsHitResolve = null;
      if (modelsGate) await modelsGate;
      return json([{ model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 }, { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
    }
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      if (ttsGate) await ttsGate;
      lastTts = { requestId: `req_${++ttsSeq}`, credits: Math.ceil([...body.text].length / 2) };
      return new Response(ttsMp3(ttsSeconds), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": lastTts.requestId } });
    }
    if (u.pathname === "/v1/history") return json({ history: lastTts ? [{ history_item_id: `hist_${ttsSeq}`, request_id: lastTts.requestId, date_unix: 1, character_count_change_from: 1000, character_count_change_to: 1000 + lastTts.credits }] : [], has_more: false });
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

const paidCalls = () => calls.filter((c) => c.url.includes("/v1/files/upload") || c.url.includes("/v2/video_generation") || c.url.includes("/v1/text-to-speech/") || c.url.includes("cdn.test"));
const ttsCallCount = () => calls.filter((c) => c.url.includes("/v1/text-to-speech/")).length;
const videoCreateCount = () => videoCreates.length;

// ---------------------------------------------------------------- fixtures

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const secrets = await import("../src/core/secrets.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook, getJobProvenance } = await import("../src/core/provenance.js");
const { getJob } = await import("../src/core/jobs.js");
const { updateSettings } = await import("../src/core/settings.js");
const { slotActionBody } = await import("../src/mcp/tools.js");

const now = Date.now();
const insertPreset = (id: string, name: string, voiceId: string | null, settings: Record<string, unknown> = {}) =>
  getDb()
    .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES (?, ?, 'anchor', ?, 'Matthew Schmitz', '[]', NULL, ?, ?, ?)")
    .run(id, name, voiceId, JSON.stringify(settings), now, now);

insertPreset("pr_ep_chet", "Chet Weights", "0SpgpJ4D3MpHCiWdyTg3", { eleven_flash_v2_5: { stability: 0.35 } });
insertPreset("pr_ep_other", "Other Presenter", "0SpgpJ4D3MpHCiWdyTg3");
insertPreset("pr_ep_custom", "Custom Presenter", "0SpgpJ4D3MpHCiWdyTg3");
getDb().prepare("UPDATE presets SET ref_images = ? WHERE id = 'pr_ep_custom'").run(JSON.stringify(CUSTOM_REFS));
insertPreset("pr_ep_custom_recast", "Recast Presenter", "0SpgpJ4D3MpHCiWdyTg3");
getDb().prepare("UPDATE presets SET ref_images = ? WHERE id = 'pr_ep_custom_recast'").run(JSON.stringify(CUSTOM_CAST));
// A legacy character with raw images and no look: the FIRST looks response must migrate it and
// already report the default/is_default (I04b seam).
getDb()
  .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_ep_legacy', 'Legacy Presenter', 'reporter', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', ?, 'flat felt cutout', '{}', ?, ?)")
  .run(JSON.stringify(IMAGES_A), now, now);

const makeLook = async (characterId: string, key: string, images: string[], voiceConfig: unknown = null, state: "locked" | "draft" = "locked") =>
  insertCharacterLook({
    characterId,
    lookKey: key,
    revision: 1,
    displayName: `${key} v1`,
    state,
    orderedAssets: await Promise.all(images.map(async (f, i) => ({ assetSha256: (await snapshotAsset(f)).sha256, displayName: path.basename(f), ordinal: i + 1 }))),
    continuityNotes: "Keep the felt-cutout look.",
    visualLook: "flat felt-cutout illustration",
    voiceConfig: voiceConfig as never,
    lockedAt: state === "locked" ? now : null,
  });

const LOOK_A = await makeLook("pr_ep_chet", "main", IMAGES_A, { voiceId: null, settingsByModel: { eleven_flash_v2_5: { similarity_boost: 0.6 } } });
const LOOK_B = await makeLook("pr_ep_chet", "alt", IMAGES_B);
const DRAFT_LOOK = await makeLook("pr_ep_chet", "draft", [IMAGES_A[0]], null, "draft");
const OTHER_LOOK = await makeLook("pr_ep_other", "main", IMAGES_B);
getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = ?").run(LOOK_A.id, "pr_ep_chet");
getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = ?").run(OTHER_LOOK.id, "pr_ep_other");

getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_tpl', 'Template News', ?, ?)").run(now, now);
const insertSlot = (id: string, position: number, over: { script?: string; citation?: string; notes?: string; preset?: string | null; videoMode?: string; sourceVideo?: string | null } = {}) =>
  getDb()
    .prepare("INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, source_video, created_at, updated_at) VALUES (?, 'ep_tpl', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      id, position, over.preset === undefined ? "pr_ep_chet" : over.preset,
      over.script ?? "Good evening. This is the original line.",
      over.citation ?? "https://example.com/source — Publisher, 2026-10-21",
      over.notes ?? "", over.videoMode ?? "ref2va", over.sourceVideo ?? null, now, now,
    );

insertSlot("slot_custom", 1, { notes: "Custom desk direction" });
insertSlot("slot_notes", 2, { notes: "Slow push-in from the left." });
insertSlot("slot_tpl", 3);
insertSlot("slot_run", 4);
insertSlot("slot_long", 5);
insertSlot("slot_replay", 6);
insertSlot("slot_parity", 7);
insertSlot("slot_guard", 8);
insertSlot("slot_mcp", 9);
insertSlot("slot_recast", 10, { videoMode: "recast", sourceVideo: CLIP });
insertSlot("slot_inflight", 11);
insertSlot("slot_partial", 12);
insertSlot("slot_legacy", 13);
insertSlot("slot_custom_run", 14, { preset: "pr_ep_custom", notes: "Original custom direction." });
insertSlot("slot_custom_recast", 15, { preset: "pr_ep_custom_recast", notes: "Original recast direction.", videoMode: "recast", sourceVideo: CUSTOM_SOURCE });
insertSlot("slot_custom_legacy", 16, { preset: "pr_ep_custom" });
insertSlot("slot_stale", 17);
insertSlot("slot_assumed", 18);
insertSlot("slot_desk", 19, { preset: null });

const FIELD_DEFAULTS = { action: "speaks to camera", setting: "a modern news desk", lighting: "soft studio illumination", look: "preserve the felt texture" };
const configureTemplate = (
  slotId: string,
  over: { look?: string; presetId?: string; fields?: Record<string, string>; duration?: number | null; mode?: string; aspect?: string; policy?: string; target?: string } = {},
) =>
  getDb()
    .prepare(
      `UPDATE slots SET preset_id = ?, motion_preset_id = 'context-reveal', motion_preset_version = 1, look_revision_id = ?,
        shot_fields_json = ?, duration_mode = ?, requested_duration = ?, requested_aspect = ?, resolution_policy = ?, target_resolution = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      over.presetId ?? "pr_ep_chet", over.look ?? LOOK_A.id, JSON.stringify(over.fields ?? FIELD_DEFAULTS),
      over.mode ?? "explicit", over.duration === undefined ? 9 : over.duration, over.aspect ?? "16:9",
      over.policy ?? "preview_first", over.target ?? "2K", now, slotId,
    );

for (const id of ["slot_tpl", "slot_run", "slot_long", "slot_replay", "slot_parity", "slot_guard", "slot_mcp", "slot_inflight", "slot_partial", "slot_legacy", "slot_stale", "slot_assumed"]) configureTemplate(id);
configureTemplate("slot_recast", { look: LOOK_A.id });
// A characterless desk-topview: valid silent template shot with an unknown keep-rate identity.
getDb()
  .prepare(
    `UPDATE slots SET motion_preset_id = 'desk-topview', motion_preset_version = 1, look_revision_id = NULL, shot_fields_json = ?,
      duration_mode = 'explicit', requested_duration = 9, resolution_policy = 'preview_first', target_resolution = '2K', updated_at = ? WHERE id = 'slot_desk'`,
  )
  .run(JSON.stringify({ action: "hands arrange the papers on the desk" }), now);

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
const req = (method: string, p: string, body?: unknown, headers: Record<string, string> = H) =>
  app.fetch(new Request(`http://127.0.0.1:4312${p}`, { method, headers: { host: "127.0.0.1:4312", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }));

async function bodyOf<T = any>(r: Response): Promise<T> {
  const t = await r.text();
  try {
    return JSON.parse(t) as T;
  } catch {
    throw new Error(`Expected JSON (${r.status}): ${t.slice(0, 300)}`);
  }
}
const getEpisode = async () => (await bodyOf<{ episode: any }>(await req("GET", "/api/episodes/ep_tpl"))).episode;

const slotOf = async (id: string) => (await getEpisode()).slots.find((s: any) => s.id === id);
const patchSlot = (id: string, body: unknown) => req("PATCH", `/api/slots/${id}`, body);
async function waitFor(jobId: string, until: (s: string) => boolean, ms = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const j = getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

const SCRIPT = "Good evening. This is the original line.";
const templatePatch = (over: Record<string, unknown> = {}) => ({
  preset_id: "pr_ep_chet",
  motion_preset_id: "context-reveal",
  motion_preset_version: 1,
  look_revision_id: LOOK_A.id,
  shot_fields: { ...FIELD_DEFAULTS },
  duration_mode: "explicit",
  requested_duration: 9,
  requested_aspect: "16:9",
  resolution_policy: "preview_first",
  target_resolution: "2K",
  script: SCRIPT,
  ...over,
});

const finishedVoice = (file: string, durationS: number, script = SCRIPT) => {
  const id = `el_fix_${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(process.env.H3_STUDIO_DATA_DIR!, "jobs", id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, "voice.mp3");
  fs.copyFileSync(file, dest);
  getDb()
    .prepare("INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, outputs, source, next_run_at, created_at, updated_at) VALUES (?, 'elevenlabs', 'el_tts', 'voice', 'fixture', 'succeeded', ?, ?, 0, ?, 'mcp', 0, ?, ?)")
    .run(
      id,
      JSON.stringify({ text: script, characters: [...script].length, modelId: "eleven_v4", voiceId: "0SpgpJ4D3MpHCiWdyTg3", voiceSettings: { stability: 0.35 } }),
      JSON.stringify({ provider: "elevenlabs", totalUsd: 0, lines: [], units: { kind: "characters", value: [...script].length }, notes: [] }),
      JSON.stringify([{ path: dest, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(dest).size, durationS, role: "main" }]),
      now, now,
    );
  return id;
};

// ---------------------------------------------------------------- seam: first looks response

test("first looks response reports the migrated default look immediately", async () => {
  const r = await req("GET", "/api/presets/pr_ep_legacy/looks");
  assert.equal(r.status, 200);
  const body = await bodyOf<{ character: any; looks: any[] }>(r);
  assert.ok(body.character.default_look_id, "the lazy migration wrote the default in this response");
  const def = body.looks.find((l) => l.id === body.character.default_look_id);
  assert.ok(def, "the migrated default is in the list");
  assert.equal(def.is_default, true, "no second poll is needed for is_default");
  assert.equal(body.looks.length, 1);
});

// ---------------------------------------------------------------- save/reload + free config

test("slot template columns round-trip through the real episode DTO and save for free", async () => {
  const before = paidCalls().length;
  const r = await patchSlot("slot_tpl", templatePatch({ notes_choice: "keep_record" }));
  const text = await r.text();
  assert.equal(r.status, 200, text);
  const saved = JSON.parse(text).episode.slots.find((s: any) => s.id === "slot_tpl");
  assert.equal(saved.motion_preset_id, "context-reveal");
  assert.equal(saved.motion_preset_version, 1);
  assert.equal(saved.look_revision_id, LOOK_A.id);
  assert.deepEqual(saved.shot_fields, FIELD_DEFAULTS);
  assert.equal(saved.duration_mode, "explicit");
  assert.equal(saved.requested_duration, 9);
  assert.equal(saved.requested_aspect, "16:9");
  assert.equal(saved.resolution_policy, "preview_first");
  assert.equal(saved.target_resolution, "2K");
  assert.equal(saved.template.id, "context-reveal");
  assert.equal(saved.template.name, "Context reveal");
  assert.equal(saved.script, SCRIPT);
  assert.equal(saved.citation, "https://example.com/source — Publisher, 2026-10-21");

  const reloaded = await slotOf("slot_tpl");
  assert.deepEqual(reloaded.shot_fields, FIELD_DEFAULTS);
  assert.equal(reloaded.look_revision_id, LOOK_A.id);

  const custom = await slotOf("slot_custom");
  assert.equal(custom.template, null);
  assert.equal(custom.motion_preset_id, null);
  assert.equal(custom.duration_mode, "auto");

  const estimate = await req("POST", "/api/slots/slot_tpl/estimate", { modelTier: "fast" });
  assert.equal(estimate.status, 200);
  const est = await bodyOf<any>(estimate);
  assert.ok(est.voice, "voice is priced");
  assert.ok(est.video, "template video ceiling is priced");
  assert.equal(est.video.provisional, true);
  assert.equal(est.video.worstCaseSeconds, 15);
  assert.ok(est.totalUsd > 0);
  assert.equal(paidCalls().length, before, "configuration/preview made no paid provider call");
});

// ---------------------------------------------------------------- guards and Custom compat

test("template update rejects catalog/field/enum/look/recast violations without touching a paid path", async () => {
  const cases: [string, unknown, number, RegExp][] = [
    ["unknown version", templatePatch({ motion_preset_version: 99 }), 422, /not available|version/i],
    ["unknown id", templatePatch({ motion_preset_id: "not-a-template" }), 422, /Unknown motion preset/i],
    ["CR/LF field", templatePatch({ shot_fields: { ...FIELD_DEFAULTS, action: "one\ntwo" } }), 422, /single line|control characters/i],
    ["over cap", templatePatch({ shot_fields: { ...FIELD_DEFAULTS, action: "x".repeat(601) } }), 422, /600 code-point limit/i],
    ["foreground on non-prop", templatePatch({ shot_fields: { ...FIELD_DEFAULTS, foreground: "a cup" } }), 422, /not a field|Only Prop to presenter/i],
    ["prop missing foreground", templatePatch({ motion_preset_id: "prop-attention", shot_fields: { ...FIELD_DEFAULTS } }), 422, /foreground object/i],
    ["duration 3", templatePatch({ requested_duration: 3 }), 422, /4 to 15/],
    ["aspect adaptive", templatePatch({ requested_aspect: "adaptive" }), 422, /requested_aspect/],
    ["768P direct", templatePatch({ resolution_policy: "direct_2k", target_resolution: "768P" }), 422, /768P-only|2K target/i],
    ["draft look", templatePatch({ look_revision_id: DRAFT_LOOK.id }), 422, /draft|lock/i],
    ["cross-character look", templatePatch({ look_revision_id: OTHER_LOOK.id }), 409, /belongs to character|another character/i],
  ];
  const before = paidCalls().length;
  for (const [label, body, status, re] of cases) {
    const r = await patchSlot("slot_guard", body);
    const out = await r.text();
    assert.equal(r.status, status, `${label}: ${out}`);
    assert.match(out, re, label);
  }
  const paid = paidCalls().length;
  assert.equal(paid, before, "rejected configuration performs no provider work");

  // Recast and a template cannot share one slot; the rejection is explicit, not a silent drop.
  const conflict = await patchSlot("slot_recast", templatePatch({ look_revision_id: LOOK_A.id }));
  assert.equal(conflict.status, 422);
  assert.match(await conflict.text(), /INPUT_MODE_CONFLICT|Recast and a camera template/i);
});

test("existing notes need an explicit keep/use choice and are never silently mixed", async () => {
  const missing = await patchSlot("slot_notes", templatePatch());
  assert.equal(missing.status, 422);
  assert.match(await missing.text(), /notes_choice|existing camera notes/i);

  const keep = await patchSlot("slot_notes", templatePatch({ notes_choice: "keep_record" }));
  assert.equal(keep.status, 200, await keep.clone().text());
  let slot = await slotOf("slot_notes");
  assert.equal(slot.notes, "Slow push-in from the left.");
  assert.equal(slot.shot_fields?.action, FIELD_DEFAULTS.action, "keep_record does not inject the notes");

  const use = await patchSlot("slot_notes", templatePatch({ shot_fields: { ...FIELD_DEFAULTS, action: "Slow push-in from the left." }, notes_choice: "use_action" }));
  assert.equal(use.status, 200, await use.clone().text());
  slot = await slotOf("slot_notes");
  assert.equal(slot.shot_fields?.action, "Slow push-in from the left.");
  assert.equal(slot.notes, "Slow push-in from the left.", "notes stay in the slot record");

  // Clearing returns to Custom without deleting script/citation/notes or recast source.
  const clear = await patchSlot("slot_notes", { motion_preset_id: null });
  assert.equal(clear.status, 200);
  slot = await slotOf("slot_notes");
  assert.equal(slot.template, null);
  assert.equal(slot.duration_mode, "auto");
  assert.equal(slot.script, SCRIPT);
  assert.equal(slot.citation, "https://example.com/source — Publisher, 2026-10-21");
  assert.equal(slot.notes, "Slow push-in from the left.");
});

test("citation still gates every paid slot action before a job or provider call", async () => {
  getDb().prepare("UPDATE slots SET citation = '' WHERE id = 'slot_run'").run();
  const before = paidCalls().length;
  const r = await req("POST", "/api/slots/slot_run/run", { idempotencyKey: "no-citation" });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /citation/i);
  assert.equal(paidCalls().length, before, "no voice/video provider call");
  getDb().prepare("UPDATE slots SET citation = 'https://example.com/source — Publisher, 2026-10-21' WHERE id = 'slot_run'").run();
});

// ---------------------------------------------------------------- frozen snapshot

test("Run freezes one slot/character/look/template snapshot before the held voice and ignores later edits", async () => {
  const originalVoice = "0SpgpJ4D3MpHCiWdyTg3";
  const beforeVideo = videoCreateCount();
  ttsGate = new Promise((resolve) => (releaseTts = resolve));
  ttsSeconds = 8.67;

  const runRes = await req("POST", "/api/slots/slot_run/run", { idempotencyKey: "run-snapshot-1", modelTier: "fast" });
  const runText = await runRes.text();
  assert.equal(runRes.status, 200, runText);
  const run = JSON.parse(runText);
  assert.ok(run.voice?.id, "voice admitted before the video waits");
  assert.ok(run.video?.id, "video admitted with a pending voice dependency");
  assert.equal(run.video.depends_on, run.voice.id);

  const waiting = await slotOf("slot_run");
  const frozen = waiting.waiting_videos.find((w: any) => w.job_id === run.video.id);
  assert.ok(frozen, "the waiting video is exposed on the slot DTO");
  assert.equal(frozen.script, SCRIPT);
  assert.equal(frozen.motion_preset.id, "context-reveal");
  assert.equal(frozen.look_revision_id, LOOK_A.id);
  assert.equal(frozen.voice_job_id, run.voice.id);
  assert.ok(["waiting", "queued", "submitting", "submitted"].includes(frozen.voice_job.status), "the planned voice job is visible");

  // Edit the slot, the script, and the character's default look while the voice is held.
  const edit = await patchSlot("slot_run", {
    script: "EDITED AFTER QUEUE — this must not reach the queued video.",
    shot_fields: { ...FIELD_DEFAULTS, action: "EDITED ACTION", look: "EDITED LOOK" },
    look_revision_id: LOOK_B.id,
    motion_preset_id: "quarter-arc",
    motion_preset_version: 1,
    duration_mode: "explicit",
    requested_duration: 4,
  });
  assert.equal(edit.status, 200, await edit.clone().text());
  const setDefault = await req("POST", "/api/presets/pr_ep_chet/default-look", { lookRevisionId: LOOK_B.id });
  assert.equal(setDefault.status, 200, await setDefault.clone().text());

  releaseTts();
  ttsGate = null;
  const voiceDone = await waitFor(run.voice.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(voiceDone.status, "succeeded", voiceDone.error ?? "");
  const videoDone = await waitFor(run.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(videoDone.status, "succeeded", videoDone.error ?? "");
  assert.equal(videoCreateCount(), beforeVideo + 1, "one video create for the frozen action");

  const voiceParams = voiceDone.params as any;
  assert.equal(voiceParams.text, SCRIPT, "voice used the original script");
  assert.equal(voiceParams.voiceId, originalVoice);
  assert.equal(voiceParams.lookRevisionId, LOOK_A.id);
  assert.equal(voiceParams.voiceSettings?.stability, 0.35);
  assert.equal(voiceParams.voiceSettings?.similarity_boost, 0.6);

  const videoParams = videoDone.params as any;
  assert.equal(videoParams.motionTemplate.request.script, SCRIPT);
  assert.equal(videoParams.motionTemplate.request.fields.action, FIELD_DEFAULTS.action);
  assert.equal(videoParams.motionTemplate.request.fields.look, FIELD_DEFAULTS.look);
  assert.equal(videoParams.motionTemplate.request.motionPreset.id, "context-reveal");
  assert.equal(videoParams.motionTemplate.lookRevisionId, LOOK_A.id);
  assert.equal(videoParams.motionTemplate.frozenSlot.script, SCRIPT);
  assert.equal(videoParams.motionTemplate.frozenSlot.requestedDuration, 9);
  assert.equal(videoParams.motionTemplate.frozenSlot.requestedAspect, "16:9");
  assert.match(videoParams.finalPrompt, /original line/);
  assert.doesNotMatch(videoParams.finalPrompt, /EDITED/);

  const expectedOrder = [...LOOK_A.orderedAssets].sort((a, b) => a.ordinal - b.ordinal).map((a) => a.assetSha256);
  const actualOrder = (videoParams.referenceImages as string[]).map((p) => p.split(path.sep).slice(-2)[0]);
  assert.deepEqual(actualOrder, expectedOrder, "the original locked look order is preserved");

  const prov = getJobProvenance(run.video.id)!;
  assert.equal(prov.motionPresetId, "context-reveal");
  assert.equal(prov.lookRevisionId, LOOK_A.id);
  assert.equal(prov.frozenSlot?.script, SCRIPT);
  assert.equal(prov.manifest.manifest.voice?.jobId, run.voice.id);
  assert.equal(prov.manifest.manifest.voice?.voiceId, originalVoice, "manifest carries the referenced voice id");
  assert.equal(prov.manifest.manifest.voice?.settings?.stability, 0.35, "manifest carries effective settings");
  assert.equal(prov.manifest.manifest.voice?.settings?.similarity_boost, 0.6);

  // Restore the default for later tests.
  await req("POST", "/api/presets/pr_ep_chet/default-look", { lookRevisionId: LOOK_A.id });
});

test("in-flight rename/default/archive cannot retarget the authorized snapshot", async () => {
  getDb().prepare("DELETE FROM settings WHERE key = 'cache.elModels'").run();
  modelsGate = new Promise((resolve) => (releaseModels = resolve));
  const modelsHit = new Promise<void>((resolve) => (modelsHitResolve = resolve));
  const beforeVideo = videoCreateCount();

  const runPromise = req("POST", "/api/slots/slot_inflight/run", { idempotencyKey: "inflight-1", modelTier: "fast" });
  await Promise.race([
    modelsHit,
    new Promise((_, reject) => setTimeout(() => reject(new Error("model lookup was not reached")), 10_000)),
  ]);

  // The snapshot is already captured; now mutate everything the live resolvers used to read.
  getDb().prepare("UPDATE presets SET name = 'Renamed After Capture', voice_settings_by_model_json = ? WHERE id = 'pr_ep_chet'").run(
    JSON.stringify({ eleven_flash_v2_5: { stability: 0.95 } }),
  );
  getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = 'pr_ep_chet'").run(LOOK_B.id);
  getDb().prepare("UPDATE character_looks SET state = 'archived' WHERE id = ?").run(LOOK_A.id);
  getDb().prepare("UPDATE slots SET script = 'EDITED IN FLIGHT', look_revision_id = ?, shot_fields_json = ? WHERE id = 'slot_inflight'").run(
    LOOK_B.id,
    JSON.stringify({ ...FIELD_DEFAULTS, action: "EDITED IN FLIGHT" }),
  );

  releaseModels();
  modelsGate = null;
  const runRes = await runPromise;
  assert.equal(runRes.status, 200, await runRes.clone().text());
  const run = await bodyOf<any>(runRes);
  const voice = await waitFor(run.voice.id, (s) => s === "succeeded" || s === "failed");
  const video = await waitFor(run.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(voice.status, "succeeded", voice.error ?? "");
  assert.equal(video.status, "succeeded", video.error ?? "archived look must not block an already-authorized snapshot");

  const vp = voice.params as any;
  assert.equal(vp.text, SCRIPT);
  assert.equal(vp.voiceId, "0SpgpJ4D3MpHCiWdyTg3");
  assert.equal(vp.lookRevisionId, LOOK_A.id);
  assert.equal(vp.voiceSettings?.stability, 0.35, "the captured character defaults are used, not the later 0.95");
  assert.equal(vp.voiceSettings?.similarity_boost, 0.6);

  const pp = video.params as any;
  assert.equal(pp.motionTemplate.request.script, SCRIPT);
  assert.equal(pp.motionTemplate.request.fields.action, FIELD_DEFAULTS.action);
  assert.equal(pp.motionTemplate.lookRevisionId, LOOK_A.id);
  assert.match(pp.finalPrompt, /Chet Weights/);
  assert.doesNotMatch(pp.finalPrompt, /Renamed After Capture|EDITED IN FLIGHT/);
  assert.equal(videoCreateCount(), beforeVideo + 1);

  // Restore fixtures for later tests.
  getDb().prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(LOOK_A.id);
  getDb().prepare("UPDATE presets SET name = 'Chet Weights', default_look_id = ?, voice_settings_by_model_json = ? WHERE id = 'pr_ep_chet'").run(
    LOOK_A.id,
    JSON.stringify({ eleven_flash_v2_5: { stability: 0.35 } }),
  );
  configureTemplate("slot_inflight");
});

test("audio over 15 s blocks the video with zero video creates", async () => {
  ttsSeconds = 16.2;
  const before = videoCreateCount();
  const r = await req("POST", "/api/slots/slot_long/run", { idempotencyKey: "run-too-long" });
  assert.equal(r.status, 200, await r.clone().text());
  const run = await bodyOf<any>(r);
  assert.ok(run.voice?.id, JSON.stringify(run).slice(0, 3000));
  const voice = await waitFor(run.voice.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(voice.status, "succeeded", voice.error ?? "");
  if (run.video?.id) {
    const video = await waitFor(run.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(video.status, "failed");
    assert.match(video.error ?? "", /AUDIO_DURATION_CONFLICT|at most 15/);
    const res = getDb().prepare("SELECT state FROM budget_reservations WHERE job_id = ?").get(run.video.id) as any;
    assert.equal(res?.state, "released", "the unsubmitted video reservation is released");
  } else {
    assert.match(run.videoError?.message ?? "", /AUDIO_DURATION_CONFLICT|at most 15/);
    assert.ok(run.videoError?.code, "the pre-admission block is a structured error");
  }
  assert.equal(videoCreateCount(), before, "no MiniMax create for the blocked video");
  ttsSeconds = 8.67;
});

// ---------------------------------------------------------------- operation keys

test("the same operation key replays both jobs; a changed frozen action conflicts with no duplicates", async () => {
  ttsSeconds = 8.67;
  const beforeVideo = videoCreateCount();
  const first = await bodyOf<any>(await req("POST", "/api/slots/slot_replay/run", { idempotencyKey: "replay-base-1" }));
  const firstVoice = await waitFor(first.voice.id, (s) => s === "succeeded" || s === "failed");
  const firstVideo = await waitFor(first.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(firstVoice.status, "succeeded", firstVoice.error ?? "");
  assert.equal(firstVideo.status, "succeeded", firstVideo.error ?? "");
  assert.equal(videoCreateCount(), beforeVideo + 1);

  // A keyed replay must win over later slot edits, before any current-slot validation.
  getDb().prepare("UPDATE slots SET citation = '', script = 'EDITED AFTER SUCCESS', look_revision_id = ?, shot_fields_json = ? WHERE id = 'slot_replay'").run(
    LOOK_B.id,
    JSON.stringify({ ...FIELD_DEFAULTS, action: "EDITED AFTER SUCCESS" }),
  );
  const replay = await req("POST", "/api/slots/slot_replay/run", { idempotencyKey: "replay-base-1" });
  assert.equal(replay.status, 200, await replay.clone().text());
  const again = await bodyOf<any>(replay);
  assert.equal(again.voice.id, first.voice.id, "the same key replays the voice even after slot edits");
  assert.equal(again.video.id, first.video.id, "the same key replays the video even after slot edits");
  assert.equal(videoCreateCount(), beforeVideo + 1, "a double click/replay cannot pay twice");

  const changed = await req("POST", "/api/slots/slot_replay/run", {
    idempotencyKey: "replay-base-1",
    template: { script: "A different line under the same key." },
  });
  assert.equal(changed.status, 409);
  assert.equal((await bodyOf<any>(changed)).code, "IDEMPOTENCY_CONFLICT");
  assert.equal(videoCreateCount(), beforeVideo + 1, "a conflicting body creates nothing");
});

// ---------------------------------------------------------------- partial replay + legacy no-key

test("a partially admitted Run retries the video from its stored snapshot, not edited slots", async () => {
  const before = videoCreateCount();
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 10000 } });
  try {
    const first = await bodyOf<any>(await req("POST", "/api/slots/slot_partial/run", { idempotencyKey: "partial-1" }));
    assert.ok(first.voice?.id, "voice admitted before the video budget block");
    assert.equal(first.video, null);
    assert.match(first.videoError?.code ?? "", /BUDGET|budget/i);
    const voice = await waitFor(first.voice.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(voice.status, "succeeded", voice.error ?? "");

    // Edit every live input the retry must not reread.
    configureTemplate("slot_partial", { look: LOOK_B.id, fields: { ...FIELD_DEFAULTS, action: "EDITED PARTIAL ACTION" } });
    getDb().prepare("UPDATE slots SET motion_preset_id = 'quarter-arc', motion_preset_version = 1, script = 'EDITED PARTIAL SCRIPT' WHERE id = 'slot_partial'").run();

    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    const second = await bodyOf<any>(await req("POST", "/api/slots/slot_partial/run", { idempotencyKey: "partial-1" }));
    assert.equal(second.voice.id, first.voice.id, "the voice operation replays");
    assert.ok(second.video?.id, "the un-admitted video is retried");
    const video = await waitFor(second.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(video.status, "succeeded", video.error ?? "");
    const pp = video.params as any;
    assert.equal(pp.motionTemplate.request.motionPreset.id, "context-reveal");
    assert.equal(pp.motionTemplate.lookRevisionId, LOOK_A.id);
    assert.equal(pp.motionTemplate.request.script, SCRIPT);
    assert.equal(pp.motionTemplate.request.fields.action, FIELD_DEFAULTS.action);
    assert.equal(videoCreateCount(), before + 1);
  } finally {
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    configureTemplate("slot_partial");
  }
});

test("a legacy no-key Run creates a fresh operation per explicit action", async () => {
  const before = videoCreateCount();
  const a = await bodyOf<any>(await req("POST", "/api/slots/slot_legacy/run", {}));
  const av = await waitFor(a.voice.id, (s) => s === "succeeded" || s === "failed");
  const ap = await waitFor(a.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(av.status, "succeeded", av.error ?? "");
  assert.equal(ap.status, "succeeded", ap.error ?? "");
  const b = await bodyOf<any>(await req("POST", "/api/slots/slot_legacy/run", {}));
  const bv = await waitFor(b.voice.id, (s) => s === "succeeded" || s === "failed");
  const bp = await waitFor(b.video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(bv.status, "succeeded", bv.error ?? "");
  assert.equal(bp.status, "succeeded", bp.error ?? "");
  assert.notEqual(a.voice.id, b.voice.id, "no deterministic key caching for a legacy caller");
  assert.notEqual(a.video.id, b.video.id);
  assert.equal(videoCreateCount(), before + 2, "each explicit no-key action is a fresh paid operation");
});

// ---------------------------------------------------------------- Custom Run frozen video base

test("Custom ref2va partial Run completes from frozen managed bytes after edits; one voice, one video", async () => {
  const ttsBefore = ttsCallCount();
  const videoBefore = videoCreateCount();
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 10000 } });
  try {
    const first = await bodyOf<any>(await req("POST", "/api/slots/slot_custom_run/run", { idempotencyKey: "custom-ref2va-1" }));
    assert.ok(first.voice?.id, "voice admitted before the video budget block");
    assert.equal(first.video, null);
    assert.match(first.videoError?.code ?? "", /BUDGET|budget/i);
    const voice = await waitFor(first.voice.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(voice.status, "succeeded", voice.error ?? "");
    assert.equal(ttsCallCount(), ttsBefore + 1, "the initial voice is the only TTS request");

    const voiceParams = getJob(first.voice.id)!.params as any;
    const base = voiceParams.slotCustomVideoBase as any;
    assert.ok(base, "the admitted Custom voice carries a frozen video base");
    assert.equal(base.mode, "ref2va");
    assert.equal(base.referenceMedia.length, CUSTOM_REFS.length);
    assert.deepEqual(base.referenceMedia.map((m: any) => m.ordinal), [1, 2]);
    assert.match(base.prompt, /Original custom direction\./);
    assert.match(base.prompt, /Custom Presenter/);
    assert.match(base.prompt, /original line/);

    // Mutate every live input the retry must not reread.
    ff("-f", "lavfi", "-i", "color=c=black:s=384x384:r=24:d=1", "-frames:v", "1", CUSTOM_REFS[0]);
    const mutated = await snapshotAsset(CUSTOM_REFS[0]);
    assert.notEqual(mutated.sha256, base.referenceMedia[0].sha256, "the original file really changed");
    getDb().prepare("UPDATE presets SET name = 'Renamed Custom', role = 'renamed', look_prompt = 'changed', ref_images = ? WHERE id = 'pr_ep_custom'").run(JSON.stringify(IMAGES_B));
    getDb().prepare("UPDATE slots SET script = 'EDITED CUSTOM SCRIPT', notes = 'EDITED CUSTOM NOTES' WHERE id = 'slot_custom_run'").run();

    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    const second = await bodyOf<any>(await req("POST", "/api/slots/slot_custom_run/run", { idempotencyKey: "custom-ref2va-1" }));
    assert.equal(second.voice.id, first.voice.id, "the same operation replays the one voice");
    assert.ok(second.video?.id, "the un-admitted video is retried");
    const video = await waitFor(second.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(video.status, "succeeded", video.error ?? "");
    const vp = video.params as any;
    assert.equal(vp.prompt, base.prompt, "exact frozen ref2va prompt");
    assert.deepEqual(vp.referenceImages, base.referenceImages, "exact frozen managed reference order");
    assert.match(vp.prompt, /Original custom direction\./);
    assert.match(vp.prompt, /Custom Presenter/);
    assert.doesNotMatch(vp.prompt, /EDITED CUSTOM|Renamed Custom/);
    assert.equal(ttsCallCount(), ttsBefore + 1, "the retry never re-renders/recharges the voice");
    assert.equal(videoCreateCount(), videoBefore + 1, "only the missing video is admitted");

    const replay = await bodyOf<any>(await req("POST", "/api/slots/slot_custom_run/run", { idempotencyKey: "custom-ref2va-1" }));
    assert.equal(replay.voice.id, first.voice.id);
    assert.equal(replay.video.id, video.id);
    assert.equal(ttsCallCount(), ttsBefore + 1);
    assert.equal(videoCreateCount(), videoBefore + 1);

    const changed = await req("POST", "/api/slots/slot_custom_run/run", { idempotencyKey: "custom-ref2va-1", resolution: "2K" });
    assert.equal(changed.status, 409);
    assert.equal((await bodyOf<any>(changed)).code, "IDEMPOTENCY_CONFLICT");
    assert.equal(ttsCallCount(), ttsBefore + 1);
    assert.equal(videoCreateCount(), videoBefore + 1);
  } finally {
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    getDb().prepare("UPDATE presets SET name = 'Custom Presenter', role = 'anchor', look_prompt = NULL, ref_images = ? WHERE id = 'pr_ep_custom'").run(JSON.stringify(CUSTOM_REFS));
    getDb().prepare("UPDATE slots SET script = ?, notes = 'Original custom direction.' WHERE id = 'slot_custom_run'").run(SCRIPT);
  }
});

test("Custom Recast partial Run keeps the frozen source/cast bytes and mapping; one voice, no extra TTS", async () => {
  const ttsBefore = ttsCallCount();
  const videoBefore = videoCreateCount();
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 10000 } });
  try {
    const first = await bodyOf<any>(await req("POST", "/api/slots/slot_custom_recast/run", { idempotencyKey: "custom-recast-1" }));
    assert.ok(first.voice?.id);
    assert.equal(first.video, null);
    assert.match(first.videoError?.code ?? "", /BUDGET|budget/i);
    const voice = await waitFor(first.voice.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(voice.status, "succeeded", voice.error ?? "");
    assert.equal(ttsCallCount(), ttsBefore + 1);

    const voiceParams = getJob(first.voice.id)!.params as any;
    const base = voiceParams.slotCustomVideoBase as any;
    assert.ok(base);
    assert.equal(base.mode, "recast");
    assert.ok(base.sourceMedia?.sha256);
    assert.equal(base.cast.length, CUSTOM_CAST.length);
    assert.equal(base.referenceMedia.length, CUSTOM_CAST.length);
    assert.match(base.mappingPrompt, /Original recast direction\./);
    assert.match(base.mappingPrompt, /Recast Presenter/);

    // Replace the live source and cast files, and rename the character.
    ff("-f", "lavfi", "-i", "color=c=black:s=640x360:r=24:d=3", "-f", "lavfi", "-i", "sine=f=220:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CUSTOM_SOURCE);
    const mutatedSource = await snapshotAsset(CUSTOM_SOURCE);
    assert.notEqual(mutatedSource.sha256, base.sourceMedia.sha256, "the original source really changed");
    ff("-f", "lavfi", "-i", "color=c=white:s=384x384:r=24:d=1", "-frames:v", "1", CUSTOM_CAST[0]);
    const mutatedCast = await snapshotAsset(CUSTOM_CAST[0]);
    assert.notEqual(mutatedCast.sha256, base.referenceMedia[0].sha256);
    getDb().prepare("UPDATE presets SET name = 'Renamed Recast', role = 'renamed', ref_images = ? WHERE id = 'pr_ep_custom_recast'").run(JSON.stringify(IMAGES_B));
    getDb().prepare("UPDATE slots SET script = 'EDITED RECAST SCRIPT', notes = 'EDITED RECAST NOTES' WHERE id = 'slot_custom_recast'").run();

    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    const second = await bodyOf<any>(await req("POST", "/api/slots/slot_custom_recast/run", { idempotencyKey: "custom-recast-1" }));
    assert.equal(second.voice.id, first.voice.id);
    assert.ok(second.video?.id);
    const video = await waitFor(second.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(video.status, "succeeded", video.error ?? "");
    const vp = video.params as any;
    assert.equal(vp.sourceVideo, base.sourceVideo, "the frozen managed source is reused");
    assert.deepEqual(vp.cast.map((c: any) => c.path), base.cast.map((c: any) => c.path), "cast bytes/order stay frozen");
    assert.equal(vp.prompt, base.mappingPrompt, "the exact frozen mapping prompt is reused");
    assert.match(vp.prompt, /Original recast direction\./);
    assert.match(vp.prompt, /Recast Presenter/);
    assert.doesNotMatch(vp.prompt, /EDITED RECAST|Renamed Recast/);
    const sourceSeconds = (vp.segments ?? []).reduce((a: number, s: any) => a + (s.end - s.start), 0);
    assert.ok(sourceSeconds > 5, `the original 6 s source was used, got ${sourceSeconds}`);
    assert.equal(ttsCallCount(), ttsBefore + 1, "the retry never re-renders/recharges the voice");
    const afterRetryCreates = videoCreateCount();
    assert.ok(afterRetryCreates > videoBefore, "the missing video was admitted");

    const replay = await bodyOf<any>(await req("POST", "/api/slots/slot_custom_recast/run", { idempotencyKey: "custom-recast-1" }));
    assert.equal(replay.voice.id, first.voice.id);
    assert.equal(replay.video.id, video.id);
    assert.equal(ttsCallCount(), ttsBefore + 1);
    assert.equal(videoCreateCount(), afterRetryCreates);
  } finally {
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=6", "-f", "lavfi", "-i", "sine=f=550:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CUSTOM_SOURCE);
    getDb().prepare("UPDATE presets SET name = 'Recast Presenter', role = 'anchor', ref_images = ? WHERE id = 'pr_ep_custom_recast'").run(JSON.stringify(CUSTOM_CAST));
    getDb().prepare("UPDATE slots SET script = ?, notes = 'Original recast direction.' WHERE id = 'slot_custom_recast'").run(SCRIPT);
  }
});

test("a legacy Custom Run without a stored video base is explicitly unavailable", async () => {
  const videoBefore = videoCreateCount();
  const ttsBefore = ttsCallCount();
  const voiceRes = await bodyOf<any>(await req("POST", "/api/slots/slot_custom_legacy/voice", { idempotencyKey: "legacy-custom" }));
  assert.ok(voiceRes.voice?.id);
  const voice = await waitFor(voiceRes.voice.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(voice.status, "succeeded", voice.error ?? "");

  const run = await req("POST", "/api/slots/slot_custom_legacy/run", { idempotencyKey: "legacy-custom" });
  assert.equal(run.status, 200, await run.clone().text());
  const out = await bodyOf<any>(run);
  assert.equal(out.voice.id, voiceRes.voice.id, "the admitted voice is replayed, not re-rendered");
  assert.equal(out.video, null);
  assert.equal(out.videoError?.code, "SNAPSHOT_UNAVAILABLE");
  assert.equal(ttsCallCount(), ttsBefore + 1);
  assert.equal(videoCreateCount(), videoBefore, "no fabricated legacy video inputs / no charge");
});

// ---------------------------------------------------------------- HTTP/MCP parity

test("the slot path and Generate produce the same reviewed manifest, and the MCP-shaped body lands on the same slot route", async () => {
  const voiceFile = path.join(MEDIA, "parity-voice.mp3");
  ff("-f", "lavfi", "-i", "sine=f=440:d=8.67", "-f", "mp3", voiceFile);
  const voiceId = finishedVoice(voiceFile, 8.67);
  const request = {
    motionPreset: { id: "context-reveal", version: 1 },
    lookRevisionId: LOOK_A.id,
    fields: FIELD_DEFAULTS,
    script: SCRIPT,
    audioReference: { jobId: voiceId },
    duration: 9,
    aspect: "16:9",
    resolutionPolicy: "preview_first",
    targetResolution: "2K",
    deliverySoundtrack: "voice",
  };
  const estimateRes = await req("POST", "/api/estimate/preset", request);
  assert.equal(estimateRes.status, 200, await estimateRes.clone().text());
  const estimate = await bodyOf<any>(estimateRes);

  const generate = await req("POST", "/api/jobs/preset", { ...request, quoteId: estimate.quote.id, idempotencyKey: "parity-generate" });
  assert.equal(generate.status, 200, await generate.clone().text());
  const generated = (await bodyOf<{ job: any }>(generate)).job;

  const estimate2 = await bodyOf<any>(await req("POST", "/api/estimate/preset", request));
  const slotSubmit = await req("POST", "/api/slots/slot_parity/video", {
    template: request,
    quoteId: estimate2.quote.id,
    idempotencyKey: "parity-slot",
  });
  assert.equal(slotSubmit.status, 200, await slotSubmit.clone().text());
  const slotJob = (await bodyOf<{ video: any }>(slotSubmit)).video;

  const genDone = await waitFor(generated.id, (s) => s === "succeeded" || s === "failed");
  const slotDone = await waitFor(slotJob.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(genDone.status, "succeeded", genDone.error ?? "");
  assert.equal(slotDone.status, "succeeded", slotDone.error ?? "");

  const gp = getJobProvenance(generated.id)!;
  const sp = getJobProvenance(slotJob.id)!;
  assert.equal(gp.manifestSha256, sp.manifestSha256, "identical reviewed manifest hash");
  assert.deepEqual(gp.manifest.manifest, sp.manifest.manifest, "identical final prompt/media/voice snapshot");
  assert.equal(gp.manifest.manifest.finalPrompt, sp.manifest.manifest.finalPrompt);

  // The MCP slot schema is a thin mapping of the same HTTP body; use a partial override so the
  // server merges omitted fields from the saved slot configuration.
  const mcpBody = slotActionBody(
    {
      motion_preset: { id: "context-reveal", version: 1 },
      fields: { ...FIELD_DEFAULTS, action: "MCP OVERRIDE ACTION" },
      duration: 10,
      aspect: "1:1",
      resolution_policy: "preview_first",
      target_resolution: "768P",
      delivery_soundtrack: "voice",
      audio_reference: voiceId,
      idempotency_key: "mcp-slot-1",
    },
    { jobId: voiceId },
  );
  assert.equal(mcpBody.idempotencyKey, "mcp-slot-1");
  assert.equal((mcpBody.template as any).motionPreset.id, "context-reveal");
  assert.equal((mcpBody.template as any).fields.action, "MCP OVERRIDE ACTION");
  // Parity: the slot door maps the quote-only assumption exactly like the HTTP body's
  // template.expectedKeepRate, and it survives alone (no other template keys required).
  const mcpAssumed = slotActionBody({ expected_keep_rate: 0.4, idempotency_key: "mcp-assumed-1" });
  assert.equal((mcpAssumed.template as any).expectedKeepRate, 0.4);
  assert.deepEqual(Object.keys(mcpAssumed.template as Record<string, unknown>), ["expectedKeepRate"]);
  assert.equal(slotActionBody({ idempotency_key: "mcp-plain" }).template, undefined, "omitting it adds nothing");
  const mcpEstimate = await bodyOf<any>(await req("POST", "/api/estimate/preset", { ...request, ...(mcpBody.template as any), motionPreset: request.motionPreset, lookRevisionId: LOOK_A.id, script: SCRIPT, audioReference: { jobId: voiceId } }));
  const mcpSubmit = await req("POST", "/api/slots/slot_mcp/video", { ...mcpBody, quoteId: mcpEstimate.quote.id });
  assert.equal(mcpSubmit.status, 200, await mcpSubmit.clone().text());
  const mcpJob = (await bodyOf<{ video: any }>(mcpSubmit)).video;
  const mcpDone = await waitFor(mcpJob.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(mcpDone.status, "succeeded", mcpDone.error ?? "");
  assert.equal((mcpDone.params as any).motionTemplate.request.fields.action, "MCP OVERRIDE ACTION");
  assert.equal((mcpDone.params as any).motionTemplate.request.duration, 10);
  assert.equal((mcpDone.params as any).motionTemplate.request.aspect, "1:1");
  assert.equal((mcpDone.params as any).motionTemplate.request.targetResolution, "768P");
});

// ---------------------------------------------------------------- I08 pending-voice advice bridge

test("pending-voice free slot estimate returns the shared 15 s quote bundle, advice and no paid calls", async () => {
  const before = paidCalls().length;
  const off = await bodyOf<any>(await req("POST", "/api/slots/slot_tpl/estimate", { modelTier: "fast", template: { expectedKeepRate: 0.5 } }));
  assert.ok(off.video, "template video ceiling priced");
  assert.equal(off.video.provisional, true);
  assert.equal(off.video.worstCaseSeconds, 15);
  assert.equal(off.video.costAlternatives.rateVersion, "minimax-h3-base-2026-10-24");
  assert.equal(off.video.costAlternatives.operation, "generate");
  assert.equal(paidCalls().length, before, "the free estimate made no provider call");

  {
    const est = await bodyOf<any>(await req("POST", "/api/slots/slot_tpl/estimate", { modelTier: "fast", template: { expectedKeepRate: 0.5 } }));
    assert.ok(est.video.resolutionAdvice, "advice present");
    const a = est.video.resolutionAdvice;
    assert.equal(a.enabled, true);
    assert.equal(a.recommendationOnly, true);
    assert.equal(a.operator.assumedKeepRate, 0.5);
    assert.equal(a.operator.target, "2K");
    assert.equal(a.keepRate.basis, "assumed", "the assumption is labelled assumed, never measured");
    assert.equal(a.identity.known, true);
    assert.equal(a.identity.mode, "ref2va");
    assert.equal(a.identity.motionPresetId, "context-reveal");
    assert.equal(a.identity.characterId, "pr_ep_chet");
    assert.equal(a.finishing.availability, "conditional", "finishing is never promised for a planned take");

    // SAME 15 s ceiling/reference count/rate/context: the three amounts are the shared
    // alternatives verbatim and the chosen-resolution estimate equals the matching leg.
    assert.equal(a.amounts.preview768MicroUsd, est.video.costAlternatives.preview768.totalMicroUsd);
    assert.equal(a.amounts.direct2KMicroUsd, est.video.costAlternatives.direct2K.totalMicroUsd);
    assert.equal(a.amounts.regenerationMicroUsd, est.video.costAlternatives.conditionalRegeneration.totalMicroUsd);
    assert.equal(a.amounts.contextSignature, est.video.costAlternatives.contextSignature);
    assert.equal(a.amounts.rateVersion, est.video.costAlternatives.rateVersion);
    const expected768 = 0.08 * 15; // 3 reference images ≤ 5 → E = 0
    const expected2k = 0.13 * 15;
    assert.ok(Math.abs(est.video.costAlternatives.preview768.totalUsd - expected768) < 1e-9);
    assert.ok(Math.abs(est.video.costAlternatives.direct2K.totalUsd - expected2k) < 1e-9);
    assert.ok(Math.abs(est.video.costAlternatives.conditionalRegeneration.totalUsd - 0.05 * 15) < 1e-9);
    assert.ok(Math.abs(est.video.estimate.totalUsd - expected768) < 1e-9, "preview_first estimate equals the preview alternative");
    assert.ok(est.video.estimate.notes.some((n: string) => /15 s video worst case/.test(n)), "the provisional 15 s basis is labelled");

    // Assumed vs measured: without an assumption, fewer than 10 reviewed matching attempts
    // means no measured rate — scenarios only, nothing pooled.
    const noAssumed = await bodyOf<any>(await req("POST", "/api/slots/slot_tpl/estimate", { modelTier: "fast" }));
    assert.equal(noAssumed.video.resolutionAdvice.operator.assumedKeepRate, null);
    assert.equal(noAssumed.video.resolutionAdvice.keepRate.basis, "none");

    // Unknown custom identity stays unknown: a characterless desk-topview pools no keep rate.
    const unknown = await bodyOf<any>(await req("POST", "/api/slots/slot_desk/estimate", { modelTier: "fast" }));
    assert.ok(unknown.video?.resolutionAdvice, "advice still renders for an unknown identity");
    assert.equal(unknown.video.resolutionAdvice.identity.known, false);
    assert.match(unknown.video.resolutionAdvice.identity.reason ?? "", /no camera-template \+ character identity/i);
    assert.equal(unknown.video.referenceImages, 0);

    // An invalid assumption is rejected server-side before anything is priced or paid.
    const bad = await req("POST", "/api/slots/slot_tpl/estimate", { modelTier: "fast", template: { expectedKeepRate: 1.5 } });
    assert.equal(bad.status, 400);
    assert.equal(paidCalls().length, before, "the estimate path never touches a provider");
  }
});

test("a stale issued voice quote is rejected before any TTS or video; a fresh quote admits, captures provenance and replays stably", async () => {
  ttsSeconds = 8.67;
  const ttsBefore = ttsCallCount();
  const videoBefore = videoCreateCount();
  try {
    const est = await bodyOf<any>(await req("POST", "/api/slots/slot_stale/estimate", { modelTier: "fast", template: { expectedKeepRate: 0.5 } }));
    assert.ok(est.voice?.quote?.quoteId, "the free estimate issues a voice quote");

    // Edit the script AFTER the quote was issued: the voice request no longer matches it.
    getDb().prepare("UPDATE slots SET script = 'EDITED AFTER THE QUOTE — this voice price is stale.' WHERE id = 'slot_stale'").run();
    const stale = await req("POST", "/api/slots/slot_stale/run", {
      idempotencyKey: "stale-voice-1",
      modelTier: "fast",
      voiceQuoteId: est.voice.quote.quoteId,
      template: { expectedKeepRate: 0.5 },
    });
    assert.equal(stale.status, 409);
    assert.equal((await bodyOf<any>(stale)).code, "QUOTE_STALE");
    assert.equal(ttsCallCount(), ttsBefore, "no TTS ran for the stale quote");
    assert.equal(videoCreateCount(), videoBefore, "no video ran for the stale quote");

    // A fresh quote with the SAME key admits cleanly: the rejected attempt bound no operation.
    const freshEst = await bodyOf<any>(await req("POST", "/api/slots/slot_stale/estimate", { modelTier: "fast", template: { expectedKeepRate: 0.5 } }));
    const ok = await req("POST", "/api/slots/slot_stale/run", {
      idempotencyKey: "stale-voice-1",
      modelTier: "fast",
      voiceQuoteId: freshEst.voice.quote.quoteId,
      template: { expectedKeepRate: 0.5 },
    });
    assert.equal(ok.status, 200, await ok.clone().text());
    const run = await bodyOf<any>(ok);
    const voice = await waitFor(run.voice.id, (s) => s === "succeeded" || s === "failed");
    const video = await waitFor(run.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(voice.status, "succeeded", voice.error ?? "");
    assert.equal(video.status, "succeeded", video.error ?? "");

    // Explicit quality/assumption captured in the pending-voice final job provenance.
    const vp = video.params as any;
    assert.equal(vp.motionTemplate.request.expectedKeepRate, 0.5);
    assert.equal(vp.motionTemplate.resolution.assumedKeepRate, 0.5);
    assert.equal(vp.motionTemplate.resolution.adviceEnabled, true);
    assert.equal(vp.motionTemplate.resolution.explicitSelection, null, "preview_first is the studio default, not an explicit 2K choice");
    const prov = getJobProvenance(video.id)!;
    assert.equal(prov.routeDecision?.resolution?.assumedKeepRate, 0.5);
    assert.equal(prov.routeDecision?.resolution?.advice?.operator?.assumedKeepRate, 0.5);
    assert.equal(prov.frozenSlot?.resolutionPolicy, "preview_first");
    assert.equal(prov.frozenSlot?.targetResolution, "2K");

    // Same-key replay stays stable: the same two jobs, no new spend.
    const replay = await bodyOf<any>(await req("POST", "/api/slots/slot_stale/run", { idempotencyKey: "stale-voice-1", modelTier: "fast", template: { expectedKeepRate: 0.5 } }));
    assert.equal(replay.voice.id, run.voice.id);
    assert.equal(replay.video.id, run.video.id);
    assert.equal(ttsCallCount(), ttsBefore + 1);
    assert.equal(videoCreateCount(), videoBefore + 1);

    // A changed assumption under the same key conflicts: the operation identity included it.
    const conflict = await req("POST", "/api/slots/slot_stale/run", { idempotencyKey: "stale-voice-1", modelTier: "fast", template: { expectedKeepRate: 0.75 } });
    assert.equal(conflict.status, 409);
    assert.equal((await bodyOf<any>(conflict)).code, "IDEMPOTENCY_CONFLICT");
    assert.equal(videoCreateCount(), videoBefore + 1);
  } finally {
    configureTemplate("slot_stale");
    getDb().prepare("UPDATE slots SET script = ? WHERE id = 'slot_stale'").run(SCRIPT);
  }
});

test("a partial Run retries the video with the same assumption from its stored base", async () => {
  const before = videoCreateCount();
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 10000 } });
  try {
    const est = await bodyOf<any>(await req("POST", "/api/slots/slot_assumed/estimate", { modelTier: "fast", template: { expectedKeepRate: 0.25 } }));
    const first = await bodyOf<any>(await req("POST", "/api/slots/slot_assumed/run", {
      idempotencyKey: "assumed-1",
      modelTier: "fast",
      voiceQuoteId: est.voice.quote.quoteId,
      template: { expectedKeepRate: 0.25 },
    }));
    assert.ok(first.voice?.id, "voice admitted before the video budget block");
    assert.equal(first.video, null);
    assert.match(first.videoError?.code ?? "", /BUDGET/i);
    await waitFor(first.voice.id, (s) => s === "succeeded" || s === "failed");
    const storedBase = (getJob(first.voice.id)!.params as any).slotVideoBase;
    assert.equal(storedBase?.expectedKeepRate, 0.25, "the stored Run base keeps the quote-only assumption");

    // Edit every live input the retry must not reread.
    configureTemplate("slot_assumed", { fields: { ...FIELD_DEFAULTS, action: "EDITED ASSUMED ACTION" } });
    getDb().prepare("UPDATE slots SET script = 'EDITED ASSUMED SCRIPT' WHERE id = 'slot_assumed'").run();

    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    const second = await bodyOf<any>(await req("POST", "/api/slots/slot_assumed/run", { idempotencyKey: "assumed-1", modelTier: "fast", template: { expectedKeepRate: 0.25 } }));
    assert.equal(second.voice.id, first.voice.id, "the voice operation replays");
    assert.ok(second.video?.id, "the un-admitted video is retried");
    const video = await waitFor(second.video.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(video.status, "succeeded", video.error ?? "");
    const vp = video.params as any;
    assert.equal(vp.motionTemplate.request.expectedKeepRate, 0.25, "the replayed video keeps the assumed rate");
    assert.equal(vp.motionTemplate.request.script, SCRIPT, "the frozen script is used, not the edited slot");
    assert.equal(vp.motionTemplate.request.fields.action, FIELD_DEFAULTS.action);
    assert.equal(videoCreateCount(), before + 1, "only the missing video is admitted");
  } finally {
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    configureTemplate("slot_assumed");
    getDb().prepare("UPDATE slots SET script = ? WHERE id = 'slot_assumed'").run(SCRIPT);
  }
});

test("batch review binds template inputs and reserves the direct 2K ceiling", async () => {
  runner.stopRunner();
  insertSlot("slot_batch_template_stale", 20);
  insertSlot("slot_batch_template_ready", 21);
  configureTemplate("slot_batch_template_stale", { policy: "direct_2k" });
  configureTemplate("slot_batch_template_ready", { policy: "direct_2k" });
  updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100000 } });
  const reviewed = await bodyOf<any>(await req("POST", "/api/episodes/ep_tpl/batches/review", { slotIds: ["slot_batch_template_stale", "slot_batch_template_ready"] }));
  assert.equal(reviewed.batch.items.length, 2, JSON.stringify(reviewed));
  assert.equal(reviewed.batch.items[0].estimate.video.estimate.totalUsd, 1.95);
  assert.equal(reviewed.batch.items[0].exposureUsd - reviewed.batch.items[0].estimate.voice.estimate.totalUsd, 1.17);
  getDb().prepare("UPDATE slots SET shot_fields_json = ? WHERE id = 'slot_batch_template_stale'").run(JSON.stringify({ ...FIELD_DEFAULTS, action: "changed after review" }));
  const queued = await bodyOf<any>(await req("POST", `/api/episodes/ep_tpl/batches/${reviewed.batch.id}/queue`, { capUsd: reviewed.batch.exposureUsd }));
  assert.equal(queued.batch.items[0].state, "needs_review", JSON.stringify(queued));
  assert.equal(queued.batch.items[0].voiceJobId, null);
  assert.equal(queued.batch.items[1].state, "admitted", JSON.stringify(queued));
  assert.equal(getJob(queued.batch.items[1].videoJobId)?.estimateUsd, 1.17);
});
