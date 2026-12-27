// Custom Episode generation must snapshot the selected default look for each new job.
// Provider calls are mocked and all media/database fixtures live in a temporary directory.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3-custom-default-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const image = (name: string, color: string) => {
  const file = path.join(TMP, `${name}.png`);
  ff("-f", "lavfi", "-i", `color=c=${color}:s=512x512:r=24:d=1`, "-frames:v", "1", file);
  return file;
};
const LEGACY = [image("legacy", "white")];
const A = [image("a1", "red"), image("a2", "green")];
const B = [image("b1", "blue"), image("b2", "yellow"), image("b3", "purple")];
const CLIP = path.join(TMP, "source.mp4");
ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", CLIP);
const AUDIO = path.join(TMP, "voice.mp3");
ff("-f", "lavfi", "-i", "sine=f=220:d=4", "-f", "mp3", AUDIO);

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const u = new URL(url);
  const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
  if (u.host === "api.elevenlabs.io" && u.pathname === "/v1/models") return json([{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
  if (u.host === "api.elevenlabs.io" && u.pathname === "/v1/user/subscription") return json({ tier: "creator", status: "active", character_count: 0, character_limit: 40000 });
  if (u.host === "api.elevenlabs.io" && u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "0SpgpJ4D3MpHCiWdyTg3", name: "Matthew Schmitz", category: "professional", labels: {} }], has_more: false });
  // Advance only as far as provenance creation, then return a definite local mock rejection.
  if (u.host === "api.minimax.io") return new Response(JSON.stringify({ type: "error", error: { message: "mock rejection" } }), { status: 400, headers: { "content-type": "application/json" } });
  throw new Error(`Unexpected network request: ${init.method ?? "GET"} ${url}`);
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
// Keep the voice queued so the tests can inspect pre-dispatch and partial-retry snapshots.
const runner = await import("../src/core/runner.js");
runner.stopRunner();
const { snapshotAsset, getAssetSnapshot } = await import("../src/core/asset-store.js");
const { insertCharacterLook, getJobProvenance } = await import("../src/core/provenance.js");
const { setDefaultLook } = await import("../src/core/character-looks.js");
const { updateSettings } = await import("../src/core/settings.js");
const { getJob, patchJob } = await import("../src/core/jobs.js");
const { advanceH3 } = await import("../src/core/h3run.js");
const { resolveLookSnapshot } = await import("../src/core/submission-manifest.js");
const services = await import("../src/core/services.js");
const secrets = await import("../src/core/secrets.js");
const db = getDb();
const now = Date.now();
db.prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_default_test', 'Test Anchor', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', ?, 'LEGACY STYLE', '{}', ?, ?)").run(JSON.stringify(LEGACY), now, now);
db.prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_default_test', 'Default Look', ?, ?)").run(now, now);
const addSlot = (id: string, position: number, mode = "ref2va") => db.prepare("INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, source_video, created_at, updated_at) VALUES (?, 'ep_default_test', ?, 'pr_default_test', 'An independent story.', 'https://example.com/source', 'Look at camera.', ?, ?, ?, ?)").run(id, position, mode, mode === "recast" ? CLIP : null, now, now);
addSlot("slot_default_a", 1);
addSlot("slot_default_b", 2);
addSlot("slot_default_off", 3);
addSlot("slot_default_retry", 4);
addSlot("slot_default_recast", 5, "recast");
addSlot("slot_default_video", 6);
addSlot("slot_default_corrupt", 7);
addSlot("slot_provenance_ref", 8);
addSlot("slot_provenance_recast", 9, "recast");
const makeLook = async (key: string, files: string[], voiceId: string, note: string) => insertCharacterLook({
  characterId: "pr_default_test", lookKey: key, revision: 1, displayName: `${key} look`, state: "locked",
  orderedAssets: await Promise.all(files.map(async (file, i) => ({ assetSha256: (await snapshotAsset(file)).sha256, displayName: path.basename(file), ordinal: i + 1 }))),
  continuityNotes: note, visualLook: `${key} style`, voiceConfig: { voiceId, settingsByModel: {} }, lockedAt: now,
});
const LOOK_A = await makeLook("A", A, "voiceA0123456789abcdef", "A continuity");
const LOOK_B = await makeLook("B", B, "voiceB0123456789abcdef", "B continuity");
const LOOK_C = await makeLook("C", [...A, ...B], "voiceC0123456789abcdef", "C continuity");
const hashes = async (paths: string[]) => Promise.all(paths.map(async (p) => (await snapshotAsset(p)).sha256));
const HASH_A = await hashes(A);
const HASH_B = await hashes(B);
const HASH_C = await hashes([...A, ...B]);
const HASH_LEGACY = await hashes(LEGACY);
secrets.setKey("minimax", "mm-test-key-0123456789abcd");
secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
const req = (slot: string, key: string) => app.fetch(new Request(`http://127.0.0.1:4312/api/slots/${slot}/run`, { method: "POST", headers: { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" }, body: JSON.stringify({ idempotencyKey: key }) }));
async function run(slot: string, key: string) {
  const response = await req(slot, key);
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body.error ?? body));
  assert.ok(body.voice?.id, JSON.stringify(body));
  return body;
}
const baseOf = (id: string) => (getJob(id)!.params as any).slotCustomVideoBase;
const lookOf = (id: string) => getJobProvenance(id)?.lookRevisionId ?? null;

function assertLookProvenance(id: string, look: typeof LOOK_A, expectedLook: string[], expectedMedia: string[]) {
  const p = getJobProvenance(id)!;
  assert.ok(p, "job has frozen provenance");
  assert.equal(p.characterId, "pr_default_test");
  assert.equal(p.lookRevisionId, look.id);
  assert.equal(p.manifest.manifest.character?.id, "pr_default_test");
  assert.equal(p.manifest.manifest.look?.lookRevisionId, look.id);
  assert.deepEqual(p.manifest.manifest.look?.assets.map((a) => a.assetSha256), expectedLook);
  assert.deepEqual(p.manifest.manifest.media.filter((m) => m.role === "reference_image").map((m) => m.sha256), expectedMedia);
}

async function landAndFinalize(voiceId: string, videoId: string) {
  patchJob(voiceId, { status: "succeeded", outputs: [{ path: AUDIO, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(AUDIO).size, durationS: 4 }] });
  const video = patchJob(videoId, { status: "queued" });
  await advanceH3(video, { extend: () => {} });
}

test("a changed default affects future Custom ref2va jobs and leaves the earlier job frozen", async () => {
  setDefaultLook("pr_default_test", LOOK_A.id);
  const first = await run("slot_default_a", "look-a");
  assert.ok(first.video?.id, JSON.stringify(first.videoError));
  const original = baseOf(first.voice.id);
  assert.deepEqual(original.referenceMedia.map((m: any) => m.sha256), HASH_A);
  assert.equal(original.lookSnapshot.lookRevisionId, LOOK_A.id);
  assert.equal((getJob(first.video.id)!.params as any).slotFrozenSlot.lookSnapshot.lookRevisionId, LOOK_A.id);
  assert.match(original.prompt, /A continuity/);
  assert.equal((getJob(first.voice.id)!.params as any).voiceId, "voiceA0123456789abcdef");
  setDefaultLook("pr_default_test", LOOK_B.id);
  const second = await run("slot_default_b", "look-b");
  assert.ok(second.video?.id, JSON.stringify(second.videoError));
  assert.deepEqual(baseOf(second.voice.id).referenceMedia.map((m: any) => m.sha256), HASH_B);
  assert.equal((getJob(second.video.id)!.params as any).slotFrozenSlot.lookSnapshot.lookRevisionId, LOOK_B.id);
  assert.match(baseOf(second.voice.id).prompt, /B continuity/);
  assert.equal((getJob(second.voice.id)!.params as any).voiceId, "voiceB0123456789abcdef");
  assert.deepEqual(baseOf(first.voice.id), original, "historical job's captured base remains unchanged");
  assert.deepEqual(await hashes((getJob(first.video.id)!.params as any).referenceImages), HASH_A);
});

test("a partial Custom Run reuses the original look after the default changes", async () => {
  setDefaultLook("pr_default_test", LOOK_A.id);
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 10000 } });
  try {
    const first = await run("slot_default_retry", "look-retry");
    assert.equal(first.video, null);
    assert.match(first.videoError?.code ?? "", /BUDGET/i);
    const original = baseOf(first.voice.id);
    assert.deepEqual(original.referenceMedia.map((m: any) => m.sha256), HASH_A);
    setDefaultLook("pr_default_test", LOOK_B.id);
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    const retry = await run("slot_default_retry", "look-retry");
    assert.equal(retry.voice.id, first.voice.id);
    assert.ok(retry.video?.id, JSON.stringify(retry.videoError));
    assert.deepEqual(await hashes((getJob(retry.video.id)!.params as any).referenceImages), HASH_A);
    assert.equal((getJob(retry.video.id)!.params as any).slotFrozenSlot.lookSnapshot.lookRevisionId, LOOK_A.id);
    assert.deepEqual(baseOf(first.voice.id), original);
  } finally { updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } }); }
});

test("Custom Recast uses the current locked default for the cast", async () => {
  setDefaultLook("pr_default_test", LOOK_B.id);
  const result = await run("slot_default_recast", "look-recast");
  assert.ok(result.video?.id, JSON.stringify(result.videoError));
  const base = baseOf(result.voice.id);
  assert.equal(base.mode, "recast");
  assert.equal((getJob(result.video.id)!.params as any).slotFrozenSlot.lookSnapshot.lookRevisionId, LOOK_B.id);
  assert.deepEqual(base.referenceMedia.map((m: any) => m.sha256), HASH_B);
  assert.deepEqual(await hashes((getJob(result.video.id)!.params as any).cast.map((c: any) => c.path)), HASH_B);
  assert.match(base.mappingPrompt, /B style/);
  assert.match(base.mappingPrompt, /B continuity/);
  assert.equal((getJob(result.voice.id)!.params as any).voiceId, "voiceB0123456789abcdef");
  setDefaultLook("pr_default_test", LOOK_A.id);
  const replay = await run("slot_default_recast", "look-recast");
  assert.equal(replay.voice.id, result.voice.id);
  assert.equal(replay.video.id, result.video.id, "a same-key Recast replay returns its existing admitted video");
  assert.equal((getJob(replay.video.id)!.params as any).slotFrozenSlot.lookSnapshot.lookRevisionId, LOOK_B.id);
});


test("a Custom video-only action captures the current locked default", async () => {
  setDefaultLook("pr_default_test", LOOK_A.id);
  const voiceResponse = await app.fetch(new Request("http://127.0.0.1:4312/api/slots/slot_default_video/voice", {
    method: "POST", headers: { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" }, body: JSON.stringify({ idempotencyKey: "video-only-voice" }),
  }));
  const voiceBody = await voiceResponse.json() as any;
  assert.equal(voiceResponse.status, 200, JSON.stringify(voiceBody.error));
  assert.ok(voiceBody.voice?.id);
  setDefaultLook("pr_default_test", LOOK_B.id);
  const videoResponse = await app.fetch(new Request("http://127.0.0.1:4312/api/slots/slot_default_video/video", {
    method: "POST", headers: { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" }, body: JSON.stringify({ idempotencyKey: "video-only-video" }),
  }));
  const videoBody = await videoResponse.json() as any;
  assert.equal(videoResponse.status, 200, JSON.stringify(videoBody.error));
  const params = getJob(videoBody.video.id)!.params as any;
  assert.deepEqual(await hashes(params.referenceImages), HASH_B);
  assert.match(params.prompt, /B continuity/);
  assert.equal(params.slotFrozenSlot.lookSnapshot.lookRevisionId, LOOK_B.id);
  assert.equal(getJob(videoBody.video.id)!.dependsOn, voiceBody.voice.id);
});

test("a corrupt locked default reference refuses a Custom Run before creating paid jobs", async () => {
  setDefaultLook("pr_default_test", LOOK_A.id);
  const managed = getAssetSnapshot(HASH_A[0])!;
  const original = fs.readFileSync(managed.path);
  const before = (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
  try {
    // Keep an image file at the expected path while changing its bytes and therefore its digest.
    fs.copyFileSync(B[0], managed.path);
    const response = await req("slot_default_corrupt", "corrupt-locked-look");
    const body = await response.json() as any;
    assert.ok(response.status >= 400, JSON.stringify(body.error ?? body));
    assert.match(JSON.stringify(body), /hash|changed|corrupt|digest|reference/i);
    const after = (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
    assert.equal(after, before, "neither voice nor video may be admitted with a corrupt locked look");
  } finally { fs.writeFileSync(managed.path, original); }
});

test("ready raw submissions retain frozen look provenance without invalidating quotes or replay", async () => {
  updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 10000 } });
  const look = resolveLookSnapshot({ lookRevisionId: LOOK_C.id });
  const inputs = [
    {
      input: { prompt: "Anchor speaks.", mode: "ref2va" as const, referenceImages: [...A, ...B], duration: 5 as const },
      estimate: services.estimateGenerate,
      submit: services.submitGenerate,
      media: HASH_C,
      key: "look-quote-ref",
    },
    {
      input: { sourceVideo: CLIP, cast: [...A, ...B].slice(0, 4).map((p) => ({ path: p, name: "Anchor" })), mappingPrompt: "Replace the anchor." },
      estimate: services.estimateRecast,
      submit: services.submitRecast,
      media: HASH_C.slice(0, 4),
      key: "look-quote-recast",
    },
  ];
  for (const x of inputs) {
    // These two branches have distinct input types but exercise the same quote/replay contract.
    const quote = await (x.estimate as any)(x.input);
    const job = await (x.submit as any)(x.input, { source: "dashboard" }, { frozenLook: look, quoteId: quote.quote.quoteId, idempotencyKey: x.key });
    assertLookProvenance(job.id, LOOK_C, HASH_C, x.media);
    const replay = await (x.submit as any)(x.input, { source: "dashboard" }, { frozenLook: resolveLookSnapshot({ lookRevisionId: LOOK_A.id }), quoteId: "obsolete", idempotencyKey: x.key });
    assert.equal(replay.id, job.id, "a same-key replay does not revalidate changed metadata or an old quote");
    assertLookProvenance(replay.id, LOOK_C, HASH_C, x.media);
  }
});

test("a supplied look whose ordered references differ from the raw input is rejected before admission", async () => {
  const look = resolveLookSnapshot({ lookRevisionId: LOOK_A.id });
  const before = (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
  await assert.rejects(services.submitGenerate(
    { prompt: "Anchor speaks.", mode: "ref2va", referenceImages: [...A].reverse(), duration: 5 },
    { source: "dashboard" }, { frozenLook: look },
  ), /look|reference|asset|order/i);
  await assert.rejects(services.submitRecast(
    { sourceVideo: CLIP, cast: [{ path: B[0] }], mappingPrompt: "Replace the anchor." },
    { source: "dashboard" }, { frozenLook: look },
  ), /look|reference|asset|order/i);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n, before);
});

test("pending Custom ref2va and recast finalize the admission-time look after the default changes", async () => {
  for (const x of [
    { slot: "slot_provenance_ref", look: LOOK_A, hashes: HASH_A, media: HASH_A, key: "pending-look-ref" },
    { slot: "slot_provenance_recast", look: LOOK_A, hashes: HASH_A, media: HASH_A, key: "pending-look-recast" },
  ]) {
    setDefaultLook("pr_default_test", x.look.id);
    const result = await run(x.slot, x.key);
    assert.ok(result.video?.id, JSON.stringify(result.videoError));
    const before = getJob(result.video.id)!;
    assert.equal(getJobProvenance(before.id), null);
    const provisionalHash = (before.params as any).provisionalManifest.manifestSha256;
    // A quote obtained through the raw estimate path must remain valid even though the
    // admitted provenance adds look metadata to the provisional manifest.
    const base = baseOf(result.voice.id);
    const pendingInput = base.mode === "recast"
      ? { sourceVideo: base.sourceVideo, cast: base.cast, mappingPrompt: base.mappingPrompt, resolution: base.resolution, audioReference: { jobId: result.voice.id } }
      : { prompt: base.prompt, mode: "ref2va", referenceImages: base.referenceImages, duration: "auto", resolution: base.resolution, aspect: base.aspect, audioReference: { jobId: result.voice.id } };
    const estimate = base.mode === "recast" ? services.estimateRecast : services.estimateGenerate;
    const submit = base.mode === "recast" ? services.submitRecast : services.submitGenerate;
    const quote = await (estimate as any)(pendingInput);
    const quoted = await (submit as any)(pendingInput, { source: "dashboard" }, { frozenLook: base.lookSnapshot, quoteId: quote.quote.quoteId, idempotencyKey: `${x.key}-quote` });
    assert.equal(quoted.status, "waiting");
    assert.equal((quoted.params as any).provisionalManifest.manifest.look.lookRevisionId, x.look.id);
    const quotedReplay = await (submit as any)(pendingInput, { source: "dashboard" }, { quoteId: "obsolete", idempotencyKey: `${x.key}-quote` });
    assert.equal(quotedReplay.id, quoted.id);
    setDefaultLook("pr_default_test", LOOK_B.id);
    await landAndFinalize(result.voice.id, result.video.id);
    assertLookProvenance(result.video.id, x.look, x.hashes, x.media);
    assert.equal(getJobProvenance(result.video.id)!.routeDecision?.provisionalManifestSha256, provisionalHash);
    if (base.mode === "ref2va") {
      // Simulate a restart after auto-duration and audio were saved but before provenance.
      const recoveredParams = structuredClone(getJob(quoted.id)!.params);
      recoveredParams.audioPath = (await snapshotAsset(AUDIO)).path;
      recoveredParams.segments[0] = { ...recoveredParams.segments[0], end: 4, durationParam: 4 };
      const recovered = patchJob(quoted.id, { status: "queued", params: recoveredParams });
      assert.equal(getJobProvenance(quoted.id), null);
      await advanceH3(recovered, { extend: () => {} });
      assertLookProvenance(quoted.id, x.look, x.hashes, x.media);
      assert.equal(getJobProvenance(quoted.id)!.manifest.manifest.request.durationS, 4);
      assert.equal(getJobProvenance(quoted.id)!.routeDecision?.provisionalManifestSha256, (quoted.params as any).provisionalManifest.manifestSha256);
    }
    const replay = await run(x.slot, x.key);
    assert.equal(replay.voice.id, result.voice.id);
    assert.equal(replay.video.id, result.video.id);
    assertLookProvenance(result.video.id, x.look, x.hashes, x.media);
  }
});


test("Custom recast rejects a five-image look before voice admission", async () => {
  setDefaultLook("pr_default_test", LOOK_C.id);
  const before = (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
  const response = await req("slot_provenance_recast", "oversized-recast");
  assert.equal(response.status, 400);
  const result = await response.json() as { error: string };
  assert.match(result.error, /5 images; recast uses at most 4/);
  assert.match(result.error, /Choose which in Recast/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n, before);
});
