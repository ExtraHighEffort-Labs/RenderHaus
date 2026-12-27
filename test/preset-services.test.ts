// Free motion-preset services (higgsfield §6/§7): seeding, catalog, compile and estimate
// against isolated fixtures — real managed assets, a real locked look, real voice-job
// records. No network (fetch throws), no provider calls, no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-presets-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

// Any outbound request is a bug: the free door must be local-only.
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("network disabled in preset-services tests");
}) as typeof fetch;

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const png = (name: string, color: string, w = 768, h = 1344) => {
  const p = path.join(MEDIA, name);
  ff("-f", "lavfi", "-i", `color=c=${color}:s=${w}x${h}:r=24:d=1`, "-frames:v", "1", p);
  return p;
};
const mp3 = (name: string, seconds: number) => {
  const p = path.join(MEDIA, name);
  ff("-f", "lavfi", "-i", `sine=f=440:d=${seconds}`, "-f", "mp3", p);
  return p;
};

const images = [png("ref1.png", "red"), png("ref2.png", "green"), png("ref3.png", "blue")];
const imagesB = [png("b1.png", "yellow"), png("b2.png", "purple"), png("b3.png", "teal")];
const nine = [png("n1.png", "gray"), png("n2.png", "maroon"), png("n3.png", "navy"), png("n4.png", "olive"), png("n5.png", "silver"), png("n6.png", "lime"), png("n7.png", "fuchsia"), png("n8.png", "aqua"), png("n9.png", "beige")];
const AUDIO_8_67 = mp3("voice-8_67.mp3", 8.67);
const AUDIO_15_5 = mp3("voice-15_5.mp3", 15.5);

// Modules load after the env + fixtures exist.
const { getDb } = await import("../src/core/db.js");
const { ensureMotionPresetsSeeded, listMotionPresetCatalog, compileMotionTemplateRequest, estimateMotionTemplateRequest, prepareMotionTemplateRequest, motionPresetFieldSchema, TemplateRequestError, AudioDurationConflictError, MotionFeatureDisabledError } = await import("../src/core/preset-services.js");
const { listMotionPresets, getJobQuote, insertCharacterLook } = await import("../src/core/provenance.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { createJob, patchJob, getJob } = await import("../src/core/jobs.js");
const { MOTION_PRESETS, MOTION_PRESET_IDS } = await import("../src/core/motion-presets.js");
const { LookResolutionError } = await import("../src/core/submission-manifest.js");

// ---------------------------------------------------------------- fixtures

const DATA = process.env.H3_STUDIO_DATA_DIR!;
const now = Date.now();
const insertCharacter = (id: string, name: string) =>
  getDb().prepare("INSERT INTO presets (id, name, role, ref_images, created_at, updated_at) VALUES (?, ?, 'anchor', '[]', ?, ?)").run(id, name, now, now);

const sn = async (p: string) => (await snapshotAsset(p)).sha256;

const withLockedLook = async (characterId: string, lookKey: string, files: string[], opts: { state?: "draft" | "locked"; unregistered?: boolean } = {}) => {
  const orderedAssets = [];
  for (const [i, f] of files.entries()) {
    orderedAssets.push({ assetSha256: opts.unregistered ? `f${i}`.padEnd(64, "0") : await sn(f), displayName: path.basename(f), ordinal: i + 1, viewKind: "other" as const });
  }
  return insertCharacterLook({
    characterId,
    lookKey,
    revision: 1,
    displayName: `${lookKey} v1`,
    state: opts.state ?? "locked",
    orderedAssets,
    continuityNotes: "Keep the felt-cutout look.",
    visualLook: "flat felt-cutout illustration",
    lockedAt: (opts.state ?? "locked") === "locked" ? now : null,
  });
};

const CHAR = "pr_test_chet";
insertCharacter(CHAR, "Chet Weights");
insertCharacter("pr_test_other", "Kelly Front");
insertCharacter("pr_test_nine", "Nine Refs");
insertCharacter("pr_test_unreg", "Unregistered Look");
const LOOK = await withLockedLook(CHAR, "default", images);
const LOOK_B = await withLockedLook("pr_test_other", "default", imagesB);
const LOOK_NINE = await withLockedLook("pr_test_nine", "default", nine);
const LOOK_DRAFT = await withLockedLook(CHAR, "drafty", images.slice(0, 1), { state: "draft" });
const LOOK_UNREGISTERED = await withLockedLook("pr_test_unreg", "default", images.slice(0, 2), { unregistered: true });

const voiceEstimate = { provider: "elevenlabs" as const, totalUsd: 0, lines: [], units: { kind: "characters" as const, value: 120 }, notes: [] };
const voiceJob = (text: string) =>
  createJob({ provider: "elevenlabs", kind: "el_tts", lane: "voice", params: { text, characters: [...text].length, modelId: "eleven_v4", voiceId: "0SpgpJ4D3MpHCiWdyTg3" }, estimate: voiceEstimate, source: "mcp" });
const attachAudio = (jobId: string, file: string, durationS: number) => {
  const dir = path.join(DATA, "jobs", jobId);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, "voice.mp3");
  fs.copyFileSync(file, dest);
  patchJob(jobId, { status: "succeeded", outputs: [{ path: dest, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(dest).size, durationS, role: "main" }] });
};
const VOICE_READY = voiceJob("Good evening. This is the resolved line.");
attachAudio(VOICE_READY.id, AUDIO_8_67, 8.672653);
const VOICE_LONG = voiceJob("This one runs well past the fifteen second provider limit for reference audio.");
attachAudio(VOICE_LONG.id, AUDIO_15_5, 15.5);
const VOICE_PENDING = voiceJob("Still rendering.");
const VOICE_FAILED = voiceJob("Broken take.");
patchJob(VOICE_FAILED.id, { status: "failed", error: "boom" });


const SCRIPT = "Good evening. This is the resolved line.";
type Body = Record<string, unknown>;
const req = (over: Body = {}): Body => ({
  motionPreset: { id: "locked-presenter", version: 1 },
  lookRevisionId: LOOK.id,
  fields: {},
  duration: 10,
  aspect: "9:16",
  resolutionPolicy: "preview_first",
  deliverySoundtrack: "h3",
  ...over,
});
const rejects = (fn: () => Promise<unknown>, re: RegExp) => assert.rejects(fn, re);

// ---------------------------------------------------------------- seeding

test("importing the module seeds nothing; the first service call seeds all 28 rows once", async () => {
  const count = () => (getDb().prepare("SELECT COUNT(*) n FROM motion_presets").get() as any).n;
  assert.equal(count(), 0, "no import-time database mutation");
  const list = await listMotionPresetCatalog();
  assert.equal(count(), 28);
  assert.equal(list.length, 28);
  ensureMotionPresetsSeeded(); // idempotent
  ensureMotionPresetsSeeded();
  assert.equal(count(), 28, "repeated seeding neither duplicates nor errors");
});

test("seeded rows carry the exact compiler catalog content and schema", async () => {
  const rows = listMotionPresets({ includeInactive: true });
  assert.deepEqual(rows.map((r) => r.id), [...MOTION_PRESET_IDS].sort());
  for (const row of rows) {
    const preset = MOTION_PRESETS.find((p) => p.id === row.id)!;
    assert.equal(row.version, 1);
    assert.equal(row.active, true);
    assert.equal(row.name, preset.name);
    assert.equal(row.description, preset.description);
    assert.equal(row.templateText, preset.body);
    assert.deepEqual(row.defaults, preset.defaults);
    assert.deepEqual(row.fieldSchema, motionPresetFieldSchema(preset));
  }
  const schema = motionPresetFieldSchema(MOTION_PRESETS.find((p) => p.id === "prop-attention")!);
  const foreground = (schema.fields as any[]).find((f) => f.key === "foreground");
  assert.equal(foreground.required, true);
  const locked = motionPresetFieldSchema(MOTION_PRESETS.find((p) => p.id === "locked-presenter")!);
  assert.equal(locked.requiresCharacter, true);
  assert.equal((locked.fields as any[]).some((f) => f.key === "foreground"), false);
  const desk = motionPresetFieldSchema(MOTION_PRESETS.find((p) => p.id === "desk-topview")!);
  assert.equal(desk.requiresCharacter, false);
  assert.equal((desk.duration as any).default, 8);
});

test("a tampered same-version row fails seeding loudly and clearly", async () => {
  const d = getDb();
  const original = MOTION_PRESETS.find((p) => p.id === "locked-presenter")!.body;
  try {
    d.prepare("UPDATE motion_presets SET template_text = 'rewritten' WHERE id = ? AND version = 1").run("locked-presenter");
    assert.throws(() => ensureMotionPresetsSeeded(), /locked-presenter.*v1 differs from the released catalog in template_text/);
    assert.throws(() => ensureMotionPresetsSeeded(), /version 2 instead of editing/);
  } finally {
    d.prepare("UPDATE motion_presets SET template_text = ? WHERE id = ? AND version = 1").run(original, "locked-presenter");
    ensureMotionPresetsSeeded();
  }
});

test("catalog listing: active filter and includeInactive", async () => {
  assert.equal((await listMotionPresetCatalog()).length, 28);
  const d = getDb();
  d.prepare("UPDATE motion_presets SET active = 0 WHERE id = ?").run("quarter-arc");
  assert.equal((await listMotionPresetCatalog()).length, 27);
  const all = await listMotionPresetCatalog({ includeInactive: true });
  assert.equal(all.length, 28);
  assert.equal(all.find((r) => r.id === "quarter-arc")!.active, false);

  d.prepare("UPDATE motion_presets SET active = 1 WHERE id = ?").run("quarter-arc");
});

// ---------------------------------------------------------------- compile

test("all eight templates compile with the spec bodies, blocks and media order", async () => {
  for (const preset of MOTION_PRESETS) {
    const body = req({
      motionPreset: { id: preset.id, version: 1 },
      duration: preset.id === "desk-topview" ? 8 : 10,
      ...(preset.id === "prop-attention" ? { fields: { foreground: "a brass desk lamp" } } : {}),
    });
    const r = await compileMotionTemplateRequest(body);
    const duration = preset.id === "desk-topview" ? 8 : 10;
    assert.ok(r.compiled.finalPrompt.startsWith(`${duration}s, 9:16.`), `${preset.id}: ${r.compiled.finalPrompt.slice(0, 24)}`);
    assert.equal(r.compiled.mode, "ref2va");
    assert.equal(r.compiled.params.duration, duration);
    assert.equal(r.compiled.params.resolution, "768P", "preview_first creates at 768P");
    assert.equal(r.compiled.templateSnapshot.compilerVersion, "h3studio-template-v1");
    assert.deepEqual(
      r.compiled.orderedMedia.map((m) => [m.order, m.role, m.id]),
      images.map((f, i) => [i + 1, "reference_image", LOOK.orderedAssets[i].assetSha256]),
      `${preset.id}: ordered media follows locked-look order`,
    );
    assert.equal(r.compiled.finalPrompt.includes("Line:"), false);
    assert.equal(r.compiled.finalPrompt.split("Dialogue: the on-screen speaker performs the line").length - 1, 0, `${preset.id}: no AUDIO_LINE without audio`);
    assert.ok(r.compiled.finalPrompt.includes("Look: flat felt-cutout illustration."), `${preset.id}: visual style from the locked look`);
    assert.match(r.compiled.finalPrompt, /Images 1-3 are the reference set for Chet Weights\./);
    assert.match(r.compiled.finalPrompt, /Character notes: Keep the felt-cutout look\./);
  }
});

test("no-character desk-topview is text-only with the literal performer; with a look it becomes ref2va", async () => {
  const solo = await compileMotionTemplateRequest(req({ motionPreset: { id: "desk-topview", version: 1 }, lookRevisionId: undefined, duration: 8 }));
  assert.equal(solo.compiled.mode, "t2va");
  assert.match(solo.compiled.finalPrompt, /a pair of hands in plain sleeves enter the composition/);
  assert.match(solo.compiled.finalPrompt, /Continuity: Keep the desk layout and objects consistent throughout this shot\./);
  assert.match(solo.compiled.finalPrompt, /Look: restrained contrast, neutral color\./);
  assert.deepEqual(solo.compiled.orderedMedia, []);
  assert.equal(solo.compiled.lookSnapshot, null);

  const withLook = await compileMotionTemplateRequest(req({ motionPreset: { id: "desk-topview", version: 1 }, duration: 8 }));
  assert.equal(withLook.compiled.mode, "ref2va");
  assert.match(withLook.compiled.finalPrompt, /Chet Weights's hands enter the composition/);
});

test("audio appends exactly one Line block and one canonical AUDIO_LINE; literal braces survive", async () => {
  const r = await compileMotionTemplateRequest(req({ script: SCRIPT, audioReference: { jobId: VOICE_READY.id }, duration: "auto" }));
  assert.equal(r.compiled.finalPrompt.split("Dialogue: the on-screen speaker performs the line").length - 1, 1);
  assert.ok(r.compiled.finalPrompt.includes(`Line: ${JSON.stringify(SCRIPT)}`));
  assert.equal(r.compiled.script, SCRIPT);
  const audioMedia = r.compiled.orderedMedia.find((m) => m.role === "reference_audio")!;
  assert.equal(audioMedia.order, 4);
  assert.equal(r.validation.duration.resolvedSeconds, 9, "max(4, ceil(8.672653 - 0.001))");
  assert.ok(r.compiled.finalPrompt.startsWith("9s, 9:16."));

  const literal = await compileMotionTemplateRequest(req({ fields: { action: "holds a {spot} card" } }));
  assert.ok(literal.compiled.finalPrompt.includes("holds a {spot} card"));
});

test("canonical hashes: stable, key-order independent, NFC-normalized, metadata-free; content changes rehash", async () => {
  const a = await prepareMotionTemplateRequest(req());
  const b = await prepareMotionTemplateRequest(
    (() => {
      // same content, different key insertion order
      const o: Body = {};
      (Object.keys(req()) as (keyof Body)[]).reverse().forEach((k) => (o[k] = (req() as Body)[k]));
      return o;
    })(),
  );
  assert.equal(a.requestHash, b.requestHash);
  assert.equal(a.manifestSha256, b.manifestSha256);
  assert.equal(a.compiled.finalPrompt, b.compiled.finalPrompt);

  const nfc = await prepareMotionTemplateRequest(req({ script: "Cafe\u0301 today.", audioReference: { jobId: VOICE_READY.id }, duration: "auto" }));
  const composed = await prepareMotionTemplateRequest(req({ script: "Café today.", audioReference: { jobId: VOICE_READY.id }, duration: "auto" }));
  assert.equal(nfc.requestHash, composed.requestHash, "NFC-equivalent scripts hash identically");
  assert.equal(nfc.compiled.finalPrompt, composed.compiled.finalPrompt);

  const labeled = await prepareMotionTemplateRequest(req({ label: "Take A", episodeId: undefined }));
  assert.equal(labeled.requestHash, a.requestHash, "label/episode metadata never changes the request hash");

  const otherLook = await prepareMotionTemplateRequest(req({ lookRevisionId: LOOK_B.id }));
  assert.notEqual(otherLook.manifestSha256, a.manifestSha256);
  const otherDuration = await prepareMotionTemplateRequest(req({ duration: 11 }));
  assert.notEqual(otherDuration.manifestSha256, a.manifestSha256);
  const direct2k = await prepareMotionTemplateRequest(req({ resolutionPolicy: "direct_2k" }));
  assert.notEqual(direct2k.requestHash, a.requestHash);
});

test("frozen manifest shape: managed image entries, voice block, delivery, canonical probe", async () => {
  const p = await prepareMotionTemplateRequest(req({ script: SCRIPT, audioReference: { jobId: VOICE_READY.id }, duration: "auto" }));
  const m = p.manifest;
  assert.equal(m.manifestVersion, 1);
  assert.equal(m.model, "MiniMax-H3");
  assert.equal(m.compiler.version, "h3studio-template-v1");
  assert.deepEqual(m.compiler.motionPreset, { id: "locked-presenter", version: 1 });
  assert.equal(m.finalPrompt, p.compiled.finalPrompt);
  assert.deepEqual(m.request, { durationS: 9, ratio: "9:16", resolution: "768P" });
  assert.deepEqual(m.character, { id: CHAR, displayName: "Chet Weights" });
  assert.equal(m.look!.lookRevisionId, LOOK.id);
  assert.deepEqual(m.media.map((x) => [x.kind, x.role, x.ordinal]), [
    ["image", "reference_image", 1], ["image", "reference_image", 2], ["image", "reference_image", 3], ["audio", "reference_audio", 1],
  ]);
  for (const img of m.media.slice(0, 3)) {
    assert.match(img.relativePath, /^assets\/[0-9a-f]{64}\/asset\.png$/);
    assert.ok(img.bytes > 0);
    assert.equal(img.probe!.width, 768);
  }
  assert.equal(m.voice!.jobId, VOICE_READY.id);
  assert.equal(m.voice!.script, SCRIPT);
  assert.equal(m.voice!.modelId, "eleven_v4");
  assert.equal(m.voice!.inputCharacters, [...SCRIPT].length);
  assert.ok(
    m.voice!.audio!.durationS! > 8 && m.voice!.audio!.durationS! < 9,
    "manifest audio duration is the actual probed bytes (not the fixture's earlier metadata)",
  );
  assert.match(m.voice!.audio!.relativePath, /^assets\/[0-9a-f]{64}\/asset\.mp3$/, "ready audio is frozen into the managed store");
  assert.deepEqual(m.delivery, { soundtrack: "h3", trimRecipe: null, stitchRecipe: null });
  assert.equal(m.recast, null);
  assert.equal(Object.isFrozen(m), true, "prepared manifest is frozen");
  // and the persisted-equivalent hash matches the I01 helper
  const { semanticSha256 } = await import("../src/core/submission-manifest.js");
  assert.equal(semanticSha256(m), p.manifestSha256);
});

// ---------------------------------------------------------------- validation matrix

test("rejects unknown and conflicting request shapes with structured fields", async () => {
  await rejects(() => compileMotionTemplateRequest(req({ firstFrame: "/tmp/x.png" })), /Unknown request field "firstFrame"/);
  await rejects(() => compileMotionTemplateRequest(req({ referenceImages: [images[0]] })), /Unknown request field "referenceImages"/);
  await rejects(() => compileMotionTemplateRequest(req({ fields: { mood: "bright" } })), /Unknown template field "mood"/);
  await rejects(() => compileMotionTemplateRequest(req({ fields: { foreground: "a lamp" } })), /foreground is only a field of prop-attention/);
  await rejects(() => compileMotionTemplateRequest(req({ motionPreset: { id: "prop-attention", version: 1 } })), /foreground is required for prop-attention/);
  await rejects(() => compileMotionTemplateRequest(req({ aspect: "adaptive" })), /aspect must be one concrete ratio/);
  await rejects(() => compileMotionTemplateRequest(req({ aspect: "4:5" })), /aspect must be one concrete ratio/);
  await rejects(() => compileMotionTemplateRequest(req({ duration: 3 })), /duration must be "auto" or a whole number/);
  await rejects(() => compileMotionTemplateRequest(req({ duration: 16 })), /duration must be "auto" or a whole number/);
  await rejects(() => compileMotionTemplateRequest(req({ duration: 4.5 })), /duration must be "auto" or a whole number/);
  await rejects(() => compileMotionTemplateRequest(req({ duration: "10" })), /duration must be "auto" or a whole number/);
  await rejects(() => compileMotionTemplateRequest(req({ motionPreset: { id: "locked-presenter", version: 2 } })), /Unknown motion preset "locked-presenter" version 2/);
  await rejects(() => compileMotionTemplateRequest(req({ motionPreset: { id: "orbit-crane", version: 1 } })), /Unknown motion preset "orbit-crane"/);
  await rejects(() => compileMotionTemplateRequest(req({ script: SCRIPT })), /script is set without an audio reference/);
  await rejects(() => compileMotionTemplateRequest(req({ audioReference: { jobId: VOICE_READY.id } })), /script is required when an audio reference/);
  await rejects(() => compileMotionTemplateRequest(req({ audioReference: { jobId: VOICE_READY.id, path: AUDIO_8_67 } })), /exactly one of jobId or path/);
  await rejects(() => compileMotionTemplateRequest(req({ audioReference: { path: path.join(MEDIA, "nope.mp3") } })), /Audio reference file not found/);
  await rejects(() => compileMotionTemplateRequest(req({ audioReference: { path: images[0] } })), /must be an audio file/);
  await rejects(() => compileMotionTemplateRequest(req({ audioReference: { jobId: LOOK.id } })), /No voice job/);
  const h3Estimate = { provider: "minimax" as const, totalUsd: 0.4, lines: [], units: { kind: "seconds" as const, value: 5 }, notes: [] };
  const h3Job = createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", params: {}, estimate: h3Estimate, source: "mcp" });
  await rejects(() => compileMotionTemplateRequest(req({ audioReference: { jobId: h3Job.id }, script: "x" })), /not a voice job/);
  await rejects(() => compileMotionTemplateRequest(req({ audioReference: { jobId: VOICE_FAILED.id }, script: "x" })), /failed; pick another take/);
  await rejects(() => compileMotionTemplateRequest(req({ resolutionPolicy: "direct_2k", targetResolution: "768P" })), /768P-only target requires preview_first/);
  await rejects(() => compileMotionTemplateRequest(req({ deliverySoundtrack: "voice" })), /"voice" requires an audio reference/);
  await rejects(() => compileMotionTemplateRequest(req({ expectedKeepRate: 0 })), /expectedKeepRate must be a number in \(0, 1\]/);
  await rejects(() => compileMotionTemplateRequest(req({ expectedKeepRate: 1.5 })), /expectedKeepRate must be a number in \(0, 1\]/);
  await rejects(() => compileMotionTemplateRequest(req({ fields: { action: "a".repeat(601) } })), /action is over the 600 code-point limit/);
  await rejects(() => compileMotionTemplateRequest(req({ fields: { action: "line one\nline two" } })), /single line without control characters/);
  await rejects(() => compileMotionTemplateRequest(req({ duration: "auto" })), /duration "auto" matches a voice take/);
  await rejects(() => compileMotionTemplateRequest(req({ lookRevisionId: undefined })), /locked-presenter requires a locked character look/);
});

test("look failures surface I01 resolution codes and managed-store problems", async () => {
  await assert.rejects(compileMotionTemplateRequest(req({ lookRevisionId: LOOK_DRAFT.id })), (e: Error & { code?: string }) => {
    assert.match(e.message, /still a draft/);
    assert.equal((e as LookResolutionError).code, "LOOK_NOT_LOCKED");
    return true;
  });
  await assert.rejects(compileMotionTemplateRequest(req({ lookRevisionId: "look_missing_1" })), (e: Error & { code?: string }) => {
    assert.equal((e as LookResolutionError).code, "LOOK_NOT_FOUND");
    return true;
  });
  await assert.rejects(compileMotionTemplateRequest(req({ lookRevisionId: LOOK_UNREGISTERED.id })), (e: Error) => {
    assert.match(e.message, /not registered in the managed asset store/);
    assert.ok(e instanceof TemplateRequestError);
    return true;
  });
});

test("slot ownership and citation gate are enforced", async () => {
  const d = getDb();
  d.prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_t1', 'News', ?, ?)").run(now, now);
  d.prepare("INSERT INTO slots (id, episode_id, position, script, citation, created_at, updated_at) VALUES ('slot_t1', 'ep_t1', 1, 'Hello.', '', ?, ?)").run(now, now);
  await rejects(() => compileMotionTemplateRequest(req({ slotId: "slot_t1" })), /Citation is required/);
  d.prepare("UPDATE slots SET citation = 'https://example.com/src' WHERE id = 'slot_t1'").run();
  d.prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_t2', 'Other', ?, ?)").run(now, now);
  await rejects(() => compileMotionTemplateRequest(req({ slotId: "slot_t1", episodeId: "ep_t2" })), /belongs to episode ep_t1, not ep_t2/);
  await rejects(() => compileMotionTemplateRequest(req({ episodeId: "ep_missing" })), /No episode ep_missing/);
  const ok = await compileMotionTemplateRequest(req({ slotId: "slot_t1", episodeId: "ep_t1" }));
  assert.equal(ok.validation.ok, true);
});

// ---------------------------------------------------------------- duration / pending voice

test("pending voice compiles provisionally at the 15 s worst case and never mutates the voice job", async () => {
  const before = getJob(VOICE_PENDING.id)!;
  const r = await compileMotionTemplateRequest(req({ script: "Still rendering.", audioReference: { jobId: VOICE_PENDING.id }, duration: "auto" }));
  assert.deepEqual(r.validation.duration, { mode: "auto", resolvedSeconds: 15, basis: "worst-case-pending", provisional: true });
  assert.ok(r.compiled.finalPrompt.startsWith("15s, 9:16."));
  assert.ok(r.warnings.some((w) => /worst case/.test(w)));
  assert.equal(r.validation.audio.dependsOn, VOICE_PENDING.id);
  const p = await prepareMotionTemplateRequest(req({ script: "Still rendering.", audioReference: { jobId: VOICE_PENDING.id }, duration: "auto" }));
  assert.equal(p.manifest.media.some((m) => m.kind === "audio"), false, "dependency placeholder: no audio media yet");
  assert.equal(p.manifest.voice!.jobId, VOICE_PENDING.id);
  assert.equal(p.manifest.voice!.audio, null);
  assert.equal(p.manifest.request.durationS, 15);
  const after = getJob(VOICE_PENDING.id)!;
  assert.equal(after.status, before.status, "voice job not dispatched or mutated");
  assert.equal(after.attempts, before.attempts);
});

test("audio past 15 s blocks; explicit duration shorter than the line blocks; equal-or-longer passes", async () => {
  await assert.rejects(
    compileMotionTemplateRequest(req({ script: "Too long.", audioReference: { jobId: VOICE_LONG.id }, duration: "auto" })),
    (e: Error) => e instanceof AudioDurationConflictError && /at most 15 s of speech/.test(e.message),
  );
  await assert.rejects(
    compileMotionTemplateRequest(req({ script: SCRIPT, audioReference: { jobId: VOICE_READY.id }, duration: 8 })),
    (e: Error) => e instanceof AudioDurationConflictError && /Explicit duration 8 s is shorter than the 8.67 s voice line/.test(e.message),
  );
  const ok = await compileMotionTemplateRequest(req({ script: SCRIPT, audioReference: { jobId: VOICE_READY.id }, duration: 9 }));
  assert.equal(ok.validation.duration.resolvedSeconds, 9);
  // a local audio path resolves the same way
  const viaPath = await compileMotionTemplateRequest(req({ script: SCRIPT, audioReference: { path: AUDIO_8_67 }, duration: "auto" }));
  assert.equal(viaPath.validation.duration.resolvedSeconds, 9);
  assert.equal(viaPath.validation.audio.jobId, null);
});

// ---------------------------------------------------------------- estimate / quote

test("estimate prices through the verified engine and persists a five-minute quote with the rate snapshot", async () => {
  const jobsBefore = (getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  const e = await estimateMotionTemplateRequest(req({ script: SCRIPT, audioReference: { jobId: VOICE_READY.id }, duration: "auto" }));
  assert.equal(e.estimate.totalUsd, 0.72, "9 s x $0.08, three images within the free five");
  assert.equal(e.basis.rateVersion, "minimax-h3-base-2026-10-24");
  assert.equal(e.basis.creationResolution, "768P");
  assert.ok(e.quote.id.startsWith("quote_"));
  assert.equal(e.quote.expiresAt - e.quote.createdAt, 5 * 60 * 1000);
  const stored = getJobQuote(e.quote.id)!;
  assert.equal(stored.requestHash, e.requestHash);
  assert.equal(stored.manifestHash, e.manifestHash);
  assert.equal(stored.rateSnapshot.version, "minimax-h3-base-2026-10-24");
  const { quoteIsFresh } = await import("../src/core/provenance.js");
  assert.equal(quoteIsFresh(stored), true);
  assert.equal(quoteIsFresh(stored, stored.expiresAt + 1), false, "expired quotes are stale");

  const direct2k = await estimateMotionTemplateRequest(req({ resolutionPolicy: "direct_2k", duration: 9 }));
  assert.equal(direct2k.estimate.totalUsd, +(9 * 0.13).toFixed(4));
  assert.equal(direct2k.basis.creationResolution, "2K");

  const nineRefs = await estimateMotionTemplateRequest(req({ lookRevisionId: LOOK_NINE.id, duration: 10 }));
  assert.equal(nineRefs.estimate.totalUsd, +(10 * 0.08 + 4 * 0.04).toFixed(4), "nine images: four beyond the free five");
  const nine2k = await estimateMotionTemplateRequest(req({ lookRevisionId: LOOK_NINE.id, duration: 10, resolutionPolicy: "direct_2k" }));
  assert.equal(nine2k.estimate.totalUsd, +(10 * 0.13 + 4 * 0.04).toFixed(4));

  const pending = await estimateMotionTemplateRequest(req({ script: "Still rendering.", audioReference: { jobId: VOICE_PENDING.id }, duration: "auto" }));
  assert.equal(pending.estimate.totalUsd, +(15 * 0.08).toFixed(4), "worst-case 15 s reserved while pending");
  assert.ok(pending.estimate.notes.some((n) => /Worst-case 15 s reserved/.test(n)));
  assert.equal(pending.basis.audioReady, false);

  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, jobsBefore, "estimate creates no job");
  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM budget_reservations").get() as any).n, 0, "no budget reservation");
  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM provider_task_costs").get() as any).n, 0, "no provider task rows");
  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM ledger").get() as any).n, 0, "no ledger debit");
});

test("identical requests re-quote with the same hashes; changed content gets a fresh hash", async () => {
  const a = await estimateMotionTemplateRequest(req({ duration: 9 }));
  const b = await estimateMotionTemplateRequest(req({ duration: 9 }));
  assert.equal(a.requestHash, b.requestHash);
  assert.equal(a.manifestHash, b.manifestHash);
  assert.notEqual(a.quote.id, b.quote.id, "every estimate issues its own 5-minute quote");
  const changed = await estimateMotionTemplateRequest(req({ duration: 10 }));
  assert.notEqual(changed.requestHash, a.requestHash);
});

test("after()", () => {
  globalThis.fetch = realFetch;
});
