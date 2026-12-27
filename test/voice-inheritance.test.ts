// I06c voice-default inheritance + REST transport tests (higgsfield build spec §3.2/§4.4/§5/§10):
// character-level voice_settings_by_model persistence and gating, look/character inheritance
// (override, inherit, explicit-null clear), model-specific settings selected for the ACTUAL
// model after tier fallback (eleven_v4_turbo never auto-picked from the model list), the exact
// REST body (voice_settings only when an override survived), freezing of resolved
// voice/model/settings/script into job params + manifest (later character/look edits cannot
// change an admitted job), reroll provenance, slot voice look selection, reused-voice-file
// accounting, and the additive presets migration default. Mocked providers over a throwing
// guard, synthetic ffmpeg media, isolated H3_STUDIO_DATA_DIR, synthetic test keys only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-voice-i06c-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const IMG_A = path.join(MEDIA, "ref-a.png");
const IMG_B = path.join(MEDIA, "ref-b.png");
const H3_OUT = path.join(MEDIA, "h3_out.mp4");
const MP3_BYTES = Buffer.from(execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=4", "-f", "mp3", "-"]));

// ---------------------------------------------------------------- provider mocks (throwing guard)

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const tasks = new Map<string, { polls: number; body: any }>();
let taskSeq = 0;
let ttsSeq = 0;
let ttsGate: Promise<void> | null = null;
let releaseTts = () => {};
let lastTts: { requestId: string; credits: number } | null = null;
/** The account's /v1/models list; mutated per scenario, then refreshed via getModels(true). */
let accountModels: any[] = [
  { model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
  { model_id: "eleven_v4_turbo", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
  { model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 },
  { model_id: "eleven_flash_v2", can_do_text_to_speech: true, maximum_text_length_per_request: 30000 },
];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  calls.push({ method, url, body });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    if (new Headers(init.headers).get("authorization") !== "Bearer mm-test-key-0123456789abcd") return json({ type: "error", error: { type: "authorized_error", message: "invalid api key", http_code: "401" } }, 401);
    if (u.pathname === "/v1/files/upload") return new Response(`{"file":{"file_id":424010985738629123,"bytes":1,"created_at":1,"filename":"x","purpose":"video_generation_input"},"base_resp":{"status_code":0,"status_msg":"success"}}`);
    if (u.pathname === "/v2/video_generation" && method === "POST") {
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
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage: { total_seconds: dur * 2, input_seconds: 0, output_seconds: dur, input_image_count: 0 }, task_type: "generation" } });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_OUT));
  if (u.host === "api.elevenlabs.io") {
    if (new Headers(init.headers).get("xi-api-key") !== "el-test-key-0123456789abcd") return json({ detail: { type: "authentication_error", code: "invalid_api_key", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v1/user/subscription") return json({ tier: "creator", status: "active", character_count: 100, character_limit: 40000 });
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "voiceChar", name: "Character Voice", category: "professional", labels: {} }, { voice_id: "voiceLook", name: "Look Voice", category: "cloned", labels: {} }], has_more: false });
    if (u.pathname === "/v1/models") return json(accountModels);
    if (u.pathname.startsWith("/v1/text-to-speech/")) {
      if (ttsGate) await ttsGate;
      lastTts = { requestId: `req_${++ttsSeq}`, credits: Math.ceil([...String(body.text)].length / 2) };
      return new Response(MP3_BYTES, { status: 200, headers: { "content-type": "audio/mpeg", "character-cost": "1", "request-id": lastTts.requestId } });
    }
    if (u.pathname === "/v1/history") return json({ history: lastTts ? [{ history_item_id: `hist_${ttsSeq}`, request_id: lastTts.requestId, date_unix: 1, character_count_change_from: 1000, character_count_change_to: 1000 + lastTts.credits }] : [], has_more: false });
  }
  throw new Error(`network access attempted by the voice-inheritance tests: ${method} ${url}`);
}) as typeof fetch;

// Modules are imported only after the env + mocks are in place.
const dbmod = await import("../src/core/db.js");
const secrets = await import("../src/core/secrets.js");
const svc = await import("../src/core/services.js");
const desk = await import("../src/core/desk.js");
const jobs = await import("../src/core/jobs.js");
const provenance = await import("../src/core/provenance.js");
const runner = await import("../src/core/runner.js");
const looksCore = await import("../src/core/character-looks.js");
const manifestMod = await import("../src/core/submission-manifest.js");
const admission = await import("../src/core/admission.js");
const { app } = await import("../src/server/app.js");

const HOST = "127.0.0.1:4310";
const H = { "x-h3-studio": "1" };
const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.fetch(new Request(`http://${HOST}${p}`, { method, headers: { host: HOST, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined }));
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json };
};
const ttsCalls = () => calls.filter((c) => c.url.includes("/v1/text-to-speech/"));
const lastTtsBody = () => ttsCalls().at(-1)!.body;
const reservedChars = (): number =>
  (dbmod.getDb().prepare("SELECT COALESCE(SUM(input_characters), 0) n FROM budget_reservations").get() as { n: number }).n;
const elJobCount = (): number => (dbmod.getDb().prepare("SELECT COUNT(*) n FROM jobs WHERE provider = 'elevenlabs'").get() as { n: number }).n;
const waitFor = async (jobId: string, until: (s: string) => boolean, ms = 60_000) => {
  const t0 = Date.now();
  for (;;) {
    const j = jobs.getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

/** Submit a voice take, let the runner finish it, and return the final job. */
async function runVoice(input: Record<string, unknown>): Promise<any> {
  const job = await svc.submitVoice(input as any, { source: "dashboard", lane: "voice" });
  return waitFor(job.id, (s) => s === "succeeded" || s === "failed");
}

let seq = 0;
function insertCharacter(name: string, opts: { voiceId?: string | null; settings?: Record<string, any> | null } = {}): string {
  const id = `pr_vc_${++seq}`;
  dbmod
    .getDb()
    .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, voice_settings_by_model_json, created_at, updated_at) VALUES (?, ?, 'anchor', ?, 'Character Voice', ?, ?, ?, ?)")
    .run(id, name, opts.voiceId ?? null, JSON.stringify([IMG_A]), JSON.stringify(opts.settings ?? {}), Date.now() + seq, Date.now() + seq);
  return id;
}

const patchCharacter = (id: string, settings: Record<string, any> | null) => {
  dbmod.getDb().prepare("UPDATE presets SET voice_settings_by_model_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(settings ?? {}), Date.now(), id);
};

/**
 * The character's migrated draft default look. The lazy look-migration gate runs once per
 * process, so tests that insert characters later invoke the explicit idempotent migration
 * directly (exactly what the gate calls on its one run).
 */
async function defaultDraftLook(characterId: string): Promise<any> {
  await looksCore.migrateLegacyCharacters();
  const list = await call("GET", `/api/presets/${characterId}/looks`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const look = list.body.looks.find((l: any) => l.is_default) ?? null;
  assert.ok(look, `no default draft look for ${characterId}`);
  return look;
}

const patchLookVoice = async (lookId: string, voiceConfig: Record<string, any> | null) => {
  const r = await call("PATCH", `/api/character-looks/${lookId}`, { voiceConfig }, H);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.look;
};

async function lockedLook(characterId: string, opts: { voiceConfig?: Record<string, any> } = {}): Promise<string> {
  const created = await call("POST", `/api/presets/${characterId}/looks`, { name: `Locked ${++seq}` }, H);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const lookId = created.body.look.id;
  if (opts.voiceConfig) await patchLookVoice(lookId, opts.voiceConfig);
  const up1 = await svc.saveUpload("a.png", fs.readFileSync(IMG_A));
  const up2 = await svc.saveUpload("b.png", fs.readFileSync(IMG_B));
  const patched = await call("PATCH", `/api/character-looks/${lookId}`, { orderedUploadIds: [up1.id, up2.id] }, H);
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const locked = await call("POST", `/api/character-looks/${lookId}/lock`, undefined, H);
  assert.equal(locked.status, 200, JSON.stringify(locked.body));
  return lookId;
}

before(async () => {
  ff("-f", "lavfi", "-i", "testsrc2=s=300x400:d=1", "-frames:v", "1", IMG_A);
  ff("-f", "lavfi", "-i", "testsrc2=s=320x480:d=1", "-frames:v", "1", IMG_B);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_OUT);
  secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
  await svc.getVoices(true);
  await svc.getModels(true);
  runner.startRunner(100);
});

after(() => {
  runner.stopRunner();
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- character-level persistence (PATCH /api/presets/:id)

test("PATCH /api/presets/:id voice_settings_by_model: persist/round-trip, validation 422s", async () => {
  const id = insertCharacter("Patch Settings");

  const ok = await call("PATCH", `/api/presets/${id}`, { name: "Patch Settings", voice_settings_by_model: { eleven_v4: { stability: 0.4, similarity_boost: null } } }, H);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.preset.voice_settings_by_model.eleven_v4.stability, 0.4);
  assert.equal(ok.body.preset.voice_settings_by_model.eleven_v4.similarity_boost, null, "explicit null is preserved, distinct from omitted");
  assert.ok(!("voice_settings_by_model_json" in ok.body.preset), "no raw column or secret fields in the DTO");
  assert.deepEqual(desk.getPreset(id)!.voice_settings_by_model, { eleven_v4: { stability: 0.4, similarity_boost: null } });

  // Omitting the field keeps the stored map; an explicit null clears it to provider defaults.
  const keep = await call("PATCH", `/api/presets/${id}`, { name: "Patch Settings" }, H);
  assert.equal(keep.status, 200);
  assert.deepEqual(keep.body.preset.voice_settings_by_model, { eleven_v4: { stability: 0.4, similarity_boost: null } });
  const cleared = await call("PATCH", `/api/presets/${id}`, { name: "Patch Settings", voice_settings_by_model: null }, H);
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.preset.voice_settings_by_model, {});
  assert.deepEqual(JSON.parse((dbmod.getDb().prepare("SELECT voice_settings_by_model_json j FROM presets WHERE id = ?").get(id) as any).j), {}, "empty map means provider defaults");

  // Unknown setting keys, non-numeric, non-finite and out-of-[0,1] values are rejected.
  for (const bad of [{ style: 0.5 }, { stability: 1.5 }, { stability: "0.5" }, { similarity_boost: -0.1 }]) {
    const r = await call("PATCH", `/api/presets/${id}`, { name: "Patch Settings", voice_settings_by_model: { eleven_v4: bad } }, H);
    assert.equal(r.status, 422, JSON.stringify(bad));
    assert.equal(r.body.code, "INVALID_LOOK_INPUT");
  }
  const notObject = await call("PATCH", `/api/presets/${id}`, { name: "Patch Settings", voice_settings_by_model: { eleven_v4: 0.5 } }, H);
  assert.equal(notObject.status, 422);
  assert.ok(looksCore.validateSettingsByModel({ eleven_v4: { stability: NaN } }).length > 0, "nonfinite rejected");
  assert.ok(looksCore.validateSettingsByModel({ eleven_v4: { stability: Infinity } }).length > 0);
  assert.deepEqual(desk.getPreset(id)!.voice_settings_by_model, {}, "rejected writes change nothing");
});

// ---------------------------------------------------------------- inheritance semantics over the real service/provider path

test("character defaults inherit to the REST body; look overrides and explicit nulls behave per §3.2", async () => {
  const id = insertCharacter("Inherit Char", { voiceId: "voiceChar", settings: { eleven_v4: { stability: 0.4, similarity_boost: 0.8 } } });
  const look = await defaultDraftLook(id); // migrated draft: voiceConfig {voiceId:null, settingsByModel:{}}

  // Character defaults inherited: look leaves both fields unset -> both sent.
  let job = await runVoice({ text: "Inheritance line one.", preset: "Inherit Char", modelTier: "quality" });
  assert.equal(job.status, "succeeded", job.error ?? "");
  assert.equal(job.params.modelId, "eleven_v4");
  assert.equal(job.params.voiceId, "voiceChar", "look null voiceId inherits presets.voice_id");
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.4, similarity_boost: 0.8 });
  assert.ok(ttsCalls().at(-1)!.url.includes("/v1/text-to-speech/voiceChar/with-timestamps?"));

  // Look override wins for its field only; the other character setting still inherits.
  await patchLookVoice(look.id, { voiceId: null, settingsByModel: { eleven_v4: { stability: 0.9 } } });
  job = await runVoice({ text: "Inheritance line two.", preset: "Inherit Char", modelTier: "quality" });
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.9, similarity_boost: 0.8 });

  // Explicit look null removes the field to the provider default; the untouched one survives.
  await patchLookVoice(look.id, { voiceId: null, settingsByModel: { eleven_v4: { stability: null } } });
  job = await runVoice({ text: "Inheritance line three.", preset: "Inherit Char", modelTier: "quality" });
  assert.deepEqual(lastTtsBody().voice_settings, { similarity_boost: 0.8 });

  // A look voiceId overrides presets.voice_id for the voice; settings still inherit.
  await patchLookVoice(look.id, { voiceId: "voiceLook", settingsByModel: {} });
  job = await runVoice({ text: "Inheritance line four.", preset: "Inherit Char", modelTier: "quality" });
  assert.equal(job.params.voiceId, "voiceLook");
  assert.ok(ttsCalls().at(-1)!.url.includes("/v1/text-to-speech/voiceLook/with-timestamps?"));
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.4, similarity_boost: 0.8 });
});

test("voice_settings is omitted entirely when nothing survives inheritance", async () => {
  const id = insertCharacter("Omit Char", { voiceId: "voiceChar", settings: { eleven_v4: { stability: null, similarity_boost: null } } });
  await defaultDraftLook(id);
  const job = await runVoice({ text: "Omitted entirely.", preset: "Omit Char", modelTier: "quality" });
  assert.equal(job.status, "succeeded", job.error ?? "");
  assert.ok(!("voice_settings" in lastTtsBody()), `body must omit voice_settings: ${JSON.stringify(lastTtsBody())}`);
  assert.equal(job.params.voiceSettings, undefined);

  // Raw voice_id lane: no character context, nothing to inherit.
  const raw = await runVoice({ text: "Raw lane.", voiceId: "voiceLook", modelTier: "quality" });
  assert.ok(!("voice_settings" in lastTtsBody()));
  assert.equal(raw.params.characterId, null);
});

test("model-specific settings follow the ACTUAL model after tier fallback; the fallback is visible; v4_turbo is never auto-picked", async () => {
  const id = insertCharacter("Fallback Char", {
    voiceId: "voiceChar",
    settings: { eleven_flash_v2_5: { stability: 0.25 }, eleven_v4: { stability: 0.75 } },
  });
  await defaultDraftLook(id);

  // Fast tier resolves eleven_flash_v2_5 -> that model's settings are used, not eleven_v4's.
  let job = await runVoice({ text: "Fast lane settings.", preset: "Fallback Char", modelTier: "fast" });
  assert.equal(job.params.modelId, "eleven_flash_v2_5");
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.25 });
  assert.deepEqual(job.params.voiceSettings, { stability: 0.25 });

  // Account without flash_v2_5: visible fallback to flash_v2, settings re-keyed to it.
  const withAll = accountModels;
  accountModels = withAll.filter((m) => m.model_id !== "eleven_flash_v2_5");
  await svc.getModels(true);
  const est = await svc.estimateVoice({ text: "Fallback estimate.", preset: "Fallback Char", modelTier: "fast" });
  assert.equal(est.modelId, "eleven_flash_v2");
  assert.ok(est.warnings.some((w: string) => w.includes("eleven_flash_v2_5 unavailable") && w.includes("eleven_flash_v2")), JSON.stringify(est.warnings));
  assert.ok(!est.warnings.some((w: string) => w.includes("eleven_v4_turbo")), "v4_turbo is never a REST fallback");
  patchCharacter(id, { eleven_flash_v2_5: { stability: 0.25 }, eleven_flash_v2: { stability: 0.35 }, eleven_v4: { stability: 0.75 } });
  job = await runVoice({ text: "Fallback lane settings.", preset: "Fallback Char", modelTier: "fast" });
  assert.equal(job.params.modelId, "eleven_flash_v2");
  assert.ok((job.params.warnings ?? []).some((w: string) => w.includes("eleven_flash_v2")), "job carries the fallback warning");
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.35 }, "settings for the resolved model only");
  assert.equal(lastTtsBody().model_id, "eleven_flash_v2");

  // v4_turbo present in the model list alone never routes a new fast REST call to it.
  accountModels = [
    { model_id: "eleven_v4_turbo", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 },
    { model_id: "eleven_flash_v2", can_do_text_to_speech: true, maximum_text_length_per_request: 30000 },
  ];
  await svc.getModels(true);
  job = await runVoice({ text: "No turbo.", preset: "Fallback Char", modelTier: "fast" });
  assert.equal(job.params.modelId, "eleven_flash_v2");
  accountModels = withAll;
  await svc.getModels(true);
});

// ---------------------------------------------------------------- explicit lookRevisionId (new template voice usage)

test("explicit lookRevisionId requires a locked look", async () => {
  const a = insertCharacter("Look Owner", { voiceId: "voiceChar" });
  const draft = (await defaultDraftLook(a)).id;
  await assert.rejects(() => svc.estimateVoice({ text: "Draft look.", lookRevisionId: draft } as any), /still a draft|lock it/i);
});

test("explicit lookRevisionId: voice conflict, cross-character and archived rejections; locked look resolves and freezes provenance", async () => {
  const a = insertCharacter("Look Owner Two", { voiceId: "voiceChar", settings: { eleven_v4: { similarity_boost: 0.7 } } });
  const b = insertCharacter("Look Other Two", { voiceId: "voiceLook" });
  await defaultDraftLook(a);
  const locked = await lockedLook(a, { voiceConfig: { voiceId: null, settingsByModel: { eleven_v4: { stability: 0.6 } } } });

  await assert.rejects(() => svc.estimateVoice({ text: "Voice+look.", voiceId: "voiceChar", lookRevisionId: locked } as any), /either a look revision or an explicit voice_id/i);
  await assert.rejects(
    () => svc.estimateVoice({ text: "Cross character.", preset: "Look Other Two", lookRevisionId: locked } as any),
    /belongs to character|own look/i,
  );

  const archived = await lockedLook(a);
  const arch = await call("POST", `/api/character-looks/${archived}/archive`, { newDefaultLookRevisionId: null }, H);
  assert.equal(arch.status, 200, JSON.stringify(arch.body));
  await assert.rejects(() => svc.estimateVoice({ text: "Archived look.", lookRevisionId: archived } as any), /archived/i);

  const job = await runVoice({ text: "Locked look voice.", lookRevisionId: locked, modelTier: "quality" });
  assert.equal(job.status, "succeeded", job.error ?? "");
  assert.equal(job.params.voiceId, "voiceChar", "look null voiceId inherits presets.voice_id");
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.6, similarity_boost: 0.7 }, "look + character merge for the resolved model");
  const prov = provenance.getJobProvenance(job.id)!;
  assert.equal(prov.lookRevisionId, locked);
  assert.equal(prov.characterId, a);
  assert.equal(prov.manifest.manifest.voice.settings?.stability, 0.6);
});

// ---------------------------------------------------------------- freezing: admitted jobs survive later character/look edits

test("resolved voice/model/settings/script are frozen at admission; later character/look edits cannot change the job", async () => {
  const id = insertCharacter("Frozen Char", { voiceId: "voiceChar", settings: { eleven_v4: { stability: 0.3 } } });
  const look = await defaultDraftLook(id);
  const script = "Frozen at admission.";
  ttsGate = new Promise((r) => (releaseTts = r));
  const submitted = await svc.submitVoice({ text: `  ${script}  `, preset: "Frozen Char", modelTier: "quality" }, { source: "dashboard", lane: "voice" });
  try {
    const t0 = Date.now();
    let held: any;
    for (;;) {
      held = jobs.getJob(submitted.id)!;
      if (held.status === "submitting") break;
      if (Date.now() - t0 > 30_000) throw new Error(`never reached submitting (${held.status})`);
      await new Promise((r) => setTimeout(r, 20));
    }

    // The character and the look are edited while the request is held in flight.
    patchCharacter(id, { eleven_v4: { stability: 0.99 } });
    await patchLookVoice(look.id, { voiceId: "voiceLook", settingsByModel: { eleven_v4: { stability: 0.98, similarity_boost: 0.97 } } });
    assert.equal(held.params.text, script, "raw script frozen exactly (trimmed) as the TTS input");
    assert.equal(held.params.voiceId, "voiceChar");
    assert.deepEqual(held.params.voiceSettings, { stability: 0.3 });
  } finally {
    releaseTts();
    ttsGate = null;
  }
  const done = await waitFor(submitted.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");

  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.3 }, "provider request used the frozen settings");
  assert.equal(lastTtsBody().text, script, "exact raw script sent");
  const prov = provenance.getJobProvenance(submitted.id)!;
  assert.equal(prov.manifest.manifest.voice.script, script);
  assert.equal(prov.manifest.manifest.voice.voiceId, "voiceChar");
  assert.deepEqual(prov.manifest.manifest.voice.settings, { stability: 0.3 });
});

test("reroll freezes the same resolved voiceId/settings/script in its manifest", async () => {
  const id = insertCharacter("Reroll Char", { voiceId: "voiceChar", settings: { eleven_v4: { stability: 0.42, similarity_boost: 0.66 } } });
  await defaultDraftLook(id);
  const first = await runVoice({ text: "Reroll me exactly.", preset: "Reroll Char", modelTier: "quality" });
  patchCharacter(id, null); // character settings removed after the original ran
  const again = await svc.reroll(first.id, { source: "dashboard" });
  const prov = provenance.getJobProvenance(again.id)!;
  assert.equal(prov.retryOf, first.id);
  assert.equal(prov.manifest.manifest.voice.voiceId, "voiceChar");
  assert.equal(prov.manifest.manifest.voice.script, "Reroll me exactly.");
  assert.deepEqual(prov.manifest.manifest.voice.settings, { stability: 0.42, similarity_boost: 0.66 });
  const done = await waitFor(again.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.42, similarity_boost: 0.66 }, "reroll reuses the frozen settings, not the character's new state");
});

test("voice manifests: voiceId and settings change the semantic hash; legacy shape stays valid", () => {
  const base = { text: "t", modelId: "eleven_v4", characters: 1 };
  const a = manifestMod.manifestSha256(admission.voiceManifest({ ...base, voiceId: "v1", voiceSettings: { stability: 0.5 } }));
  const b = manifestMod.manifestSha256(admission.voiceManifest({ ...base, voiceId: "v1", voiceSettings: { stability: 0.6 } }));
  const c = manifestMod.manifestSha256(admission.voiceManifest({ ...base, voiceId: "v2", voiceSettings: { stability: 0.5 } }));
  assert.notEqual(a, b, "settings participate in the semantic hash");
  assert.notEqual(a, c, "voiceId participates in the semantic hash");
  const legacy = admission.voiceManifest(base);
  assert.equal(legacy.voice.voiceId, null);
  assert.equal(legacy.voice.settings, null);
  assert.deepEqual(manifestMod.manifestViolations(legacy), []);
});

// ---------------------------------------------------------------- slot voice path + look DTO inheritance

test("slot voice selects the character's default look explicitly and applies inherited settings", async () => {
  const id = insertCharacter("Slot Char", { voiceId: "voiceChar", settings: { eleven_flash_v2_5: { stability: 0.55 } } });
  const look = await defaultDraftLook(id);
  const ep = desk.createEpisode("Slot Episode", null, 1);
  const slotId = (desk.getEpisode(ep.id)!.slots as any[])[0].id;
  desk.updateSlot(slotId, { preset_id: id, script: "Slot line.", citation: "https://example.com/slot", notes: "" });
  const r = await call("POST", `/api/slots/${slotId}/voice`, { modelTier: "fast" }, H);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const voiceJob = r.body.episode.slots[0].voice_job;
  assert.equal(voiceJob.params.lookRevisionId, look.id, "slot voice resolves the character's default look");
  assert.equal(voiceJob.params.characterId, id);
  assert.deepEqual(voiceJob.params.voiceSettings, { stability: 0.55 });
  const done = await waitFor(voiceJob.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.deepEqual(lastTtsBody().voice_settings, { stability: 0.55 });
});

test("look DTO exposes the character settings map and the merged inheritance", async () => {
  const id = insertCharacter("Dto Char", { voiceId: "voiceChar", settings: { eleven_v4: { stability: 0.4 } } });
  const look = await defaultDraftLook(id);
  await patchLookVoice(look.id, { voiceId: null, settingsByModel: { eleven_v4: { stability: 0.9 } } });
  const list = await call("GET", `/api/presets/${id}/looks`);
  const dto = list.body.looks.find((l: any) => l.id === look.id);
  assert.deepEqual(dto.voice.character_settings_by_model, { eleven_v4: { stability: 0.4 } }, "voiceDto no longer reports an empty character map");
  assert.deepEqual(dto.voice.inherited.voiceId, "voiceChar");
  assert.deepEqual(dto.voice.inherited.settingsByModel, { eleven_v4: { stability: 0.9 } });
});

// ---------------------------------------------------------------- reuse: an already-built voice file never re-bills

test("reusing a built voice file generates no new voice job and reserves no characters; the video manifest retains the TTS provenance", async () => {
  const id = insertCharacter("Reuse Char", { voiceId: "voiceChar", settings: { eleven_v4: { stability: 0.31 } } });
  await defaultDraftLook(id);
  const voice = await runVoice({ text: "Reuse this take.", preset: "Reuse Char", modelTier: "quality" });
  const charsAfterVoice = reservedChars();
  const elJobsAfterVoice = elJobCount();

  const video = await svc.submitGenerate(
    { prompt: "Reuse test shot.", mode: "ref2va", referenceImages: [IMG_A], audioReference: { jobId: voice.id }, duration: "auto", resolution: "768P", aspect: "9:16" } as any,
    { source: "dashboard", lane: "generate" },
  );
  const done = await waitFor(video.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(elJobCount(), elJobsAfterVoice, "no second voice job for the reused file");
  assert.equal(reservedChars(), charsAfterVoice, "no additional input characters reserved");

  const prov = provenance.getJobProvenance(video.id)!;
  const mv = prov.manifest.manifest.voice!;
  assert.equal(mv.jobId, voice.id);
  assert.equal(mv.script, "Reuse this take.", "raw script retained in the video manifest");
  assert.equal(mv.modelId, "eleven_v4");
  assert.equal(mv.voiceId, "voiceChar");
  assert.deepEqual(mv.settings, { stability: 0.31 }, "resolved overrides retained in the frozen manifest");
});
