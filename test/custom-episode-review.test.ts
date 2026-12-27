// Custom Episode reviewed admission: isolated local data, no provider network, no real keys.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-custom-review-"));
const data = path.join(tmp, "data");
process.env.H3_STUDIO_DATA_DIR = data; // BEFORE any application import
const ref = path.join(tmp, "ref.png");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=orange:s=768x1344:r=24:d=1", "-frames:v", "1", ref], { windowsHide: true });

// Satisfy admission's key-presence guard with in-memory, non-secret placeholders. No
// credentials are read from the machine or written to disk, and the runner is never started.
const clip = path.join(tmp, "recast.mp4");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=768x1344:r=24:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { windowsHide: true });

const realReadFileSync = fs.readFileSync;
const secretPath = path.join(data, "secrets.json");
const placeholder = JSON.stringify({
  minimax: { key: "placeholder", savedAt: 0 }, elevenlabs: { key: "placeholder", savedAt: 0 },
  __connections: { minimax: { generation: "fixture-mm", rotatedAt: 0 }, elevenlabs: { generation: "fixture-el", rotatedAt: 0 } },
});
(fs as any).readFileSync = function(file: any, ...args: any[]) {
  if (typeof file === "string" && path.resolve(file) === secretPath) return placeholder;
  return (realReadFileSync as any)(file, ...args);
};
const realFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = (async () => { networkCalls++; throw new Error("Network is forbidden in this test"); }) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { getJob, createJob } = await import("../src/core/jobs.js");
const { stopRunner } = await import("../src/core/runner.js");
stopRunner();
const { updateSettings } = await import("../src/core/settings.js");
const db = getDb();
const now = Date.now();
db.prepare("INSERT INTO settings(key,value) VALUES ('cache.elModels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ at: now, models: [{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }] }));
db.prepare("INSERT INTO presets (id,name,role,voice_id,voice_name,ref_images,created_at,updated_at) VALUES ('pr_review','Reviewer','anchor','fixture-voice','Fixture',?,?,?)").run(JSON.stringify([ref]), now, now);
db.prepare("INSERT INTO episodes (id,title,created_at,updated_at) VALUES ('ep_review','Reviewed episode',?,?)").run(now, now);
for (const [index, id] of ["stale", "rates", "run", "partial", "video", "recast", "completed", "expired", "template-run", "template-video"].entries()) {
  db.prepare("INSERT INTO slots (id,episode_id,position,preset_id,script,citation,notes,video_mode,created_at,updated_at) VALUES (?,'ep_review',?,'pr_review','The reviewed line.','Example source','Original direction','ref2va',?,?)").run(id, index + 1, now, now);
}
db.prepare("UPDATE slots SET video_mode = 'recast', source_video = ? WHERE id = 'recast'").run(clip);
updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
const headers = { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" };
const post = (url: string, body: any) => app.fetch(new Request(`http://127.0.0.1:4312${url}`, { method: "POST", headers, body: JSON.stringify(body) }));
const estimate = async (id: string, customAction: "run" | "video") => {
  const response = await post(`/api/slots/${id}/estimate`, { customAction, modelTier: "fast", resolution: "768P" });
  assert.equal(response.status, 200, await response.clone().text());
  const body: any = await response.json();
  assert.ok(body.customVideo?.quote?.quoteId, "the reviewed video has a server-issued quote");
  return body;
};
const submit = (id: string, action: "run" | "video", est: any, key: string, extra: any = {}) => post(`/api/slots/${id}/${action}`, {
  modelTier: "fast", resolution: "768P", idempotencyKey: key,
  customReviewQuoteId: est.customVideo.quote.quoteId,
  ...(action === "run" ? { voiceQuoteId: est.voice.quote.quoteId } : {}), ...extra,
});
const jobs = () => Number((db.prepare("SELECT count(*) AS n FROM jobs").get() as any).n);
after(() => {
  assert.equal(networkCalls, 0, "neither estimates nor admissions contacted a provider");
  globalThis.fetch = realFetch;
  (fs as any).readFileSync = realReadFileSync;
});

test("changed slot inputs or request invalidate the reviewed run before either job", async () => {
  const est = await estimate("stale", "run");
  const before = jobs();
  db.prepare("UPDATE slots SET notes = 'Different direction' WHERE id = 'stale'").run();
  const stale = await submit("stale", "run", est, "stale-run");
  assert.equal(stale.status, 409, await stale.clone().text());
  assert.equal((await stale.json() as any).code, "QUOTE_STALE");
  assert.equal(jobs(), before);
  const fresh = await estimate("stale", "run");
  const changed = await submit("stale", "run", fresh, "changed-resolution", { resolution: "2K" });
  assert.equal(changed.status, 409, await changed.clone().text());
  assert.equal((await changed.json() as any).code, "QUOTE_STALE");
  assert.equal(jobs(), before);
});

test("a changed rate basis invalidates the reviewed run before either job", async () => {
  const est = await estimate("rates", "run");
  const qid = est.customVideo.quote.quoteId;
  const row = db.prepare("SELECT rate_snapshot_json FROM job_quotes WHERE id = ?").get(qid) as any;
  assert.ok(row);
  const rate = JSON.parse(row.rate_snapshot_json);
  rate.version = "outdated-test-rate";
  db.prepare("UPDATE job_quotes SET rate_snapshot_json = ? WHERE id = ?").run(JSON.stringify(rate), qid);
  const before = jobs();
  const response = await submit("rates", "run", est, "stale-rate");
  assert.equal(response.status, 409, await response.clone().text());
  assert.equal((await response.json() as any).code, "QUOTE_STALE");
  assert.equal(jobs(), before);
});

test("reviewed run reserves the pending 15-second video and same-key replay survives slot edits", async () => {
  const est = await estimate("run", "run");
  assert.equal(est.customVideo.provisional, true);
  assert.equal(est.customVideo.worstCaseSeconds, 15);
  const response = await submit("run", "run", est, "run-key");
  assert.equal(response.status, 200, await response.clone().text());
  const first: any = await response.json();
  assert.ok(first.voice?.id);
  assert.ok(first.video?.id, JSON.stringify(first.videoError));
  const video = getJob(first.video.id)!;
  assert.equal(video.status, "waiting");
  assert.equal(video.dependsOn, first.voice.id);
  assert.equal(video.estimateUsd, est.customVideo.estimate.totalUsd);
  const count = jobs();
  db.prepare("UPDATE slots SET notes = 'Edited after admission' WHERE id = 'run'").run();
  const replay = await submit("run", "run", est, "run-key");
  assert.equal(replay.status, 200, await replay.clone().text());
  const again: any = await replay.json();
  assert.equal(again.voice.id, first.voice.id);
  assert.equal(again.video.id, first.video.id);
  assert.equal(jobs(), count);
});

test("partial run retry preserves its voice and frozen video request", async () => {
  const est = await estimate("partial", "run");
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 10000 } });
  try {
    const firstRes = await submit("partial", "run", est, "partial-key");
    assert.equal(firstRes.status, 200, await firstRes.clone().text());
    const first: any = await firstRes.json();
    assert.ok(first.voice?.id);
    assert.equal(first.video, null);
    assert.match(first.videoError?.code ?? "", /BUDGET/i);
    const count = jobs();
    const quoteId = est.customVideo.quote.quoteId;
    const quoteRow = db.prepare("SELECT rate_snapshot_json FROM job_quotes WHERE id = ?").get(quoteId) as any;
    const oldRate = quoteRow.rate_snapshot_json;
    const changedRate = JSON.parse(oldRate);
    changedRate.version = "stale-after-voice";
    db.prepare("UPDATE job_quotes SET rate_snapshot_json = ? WHERE id = ?").run(JSON.stringify(changedRate), quoteId);
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
    // Omitting the review token on retry must not discard the binding established by
    // the already-admitted voice. A changed rate still blocks the missing video.
    const staleRetryRes = await submit("partial", "run", est, "partial-key", { customReviewQuoteId: undefined });
    assert.equal(staleRetryRes.status, 200, await staleRetryRes.clone().text());
    const staleRetry: any = await staleRetryRes.json();
    assert.equal(staleRetry.voice.id, first.voice.id);
    assert.equal(staleRetry.video, null);
    assert.equal(staleRetry.videoError?.code, "QUOTE_STALE");
    assert.equal(jobs(), count, "stale video retry must never repeat TTS or admit video");
    db.prepare("UPDATE job_quotes SET rate_snapshot_json = ? WHERE id = ?").run(oldRate, quoteId);
    db.prepare("UPDATE slots SET notes = 'Edited after voice admission' WHERE id = 'partial'").run();
    const retryRes = await submit("partial", "run", est, "partial-key", { customReviewQuoteId: undefined });
    assert.equal(retryRes.status, 200, await retryRes.clone().text());
    const retry: any = await retryRes.json();
    assert.equal(retry.voice.id, first.voice.id);
    assert.ok(retry.video?.id, JSON.stringify(retry.videoError));
    assert.equal(jobs(), count + 1);
    assert.match(String(getJob(retry.video.id)!.params.prompt), /Original direction/);
  } finally {
    updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
  }
});

test("video-only review binds the existing voice and slot; stale input cannot admit a video", async () => {
  const voiceRow = db.prepare("SELECT id FROM jobs WHERE slot_id = 'run' AND provider = 'elevenlabs' LIMIT 1").get() as any;
  assert.ok(voiceRow, "the prior pending voice is available for this video-only fixture");
  db.prepare("UPDATE slots SET voice_job_id = ? WHERE id = 'video'").run(voiceRow.id);
  const est = await estimate("video", "video");
  const originalVoice = getJob(voiceRow.id)!;
  const otherVoice = createJob({ provider: "elevenlabs", kind: "el_tts", lane: "desk", params: originalVoice.params, estimate: originalVoice.estimate, episodeId: "ep_review", slotId: "video", source: "dashboard" });
  const count = jobs();
  db.prepare("UPDATE slots SET voice_job_id = ? WHERE id = 'video'").run(otherVoice.id);
  const changedVoice = await submit("video", "video", est, "changed-voice-key");
  assert.equal(changedVoice.status, 409, await changedVoice.clone().text());
  assert.equal((await changedVoice.json() as any).code, "QUOTE_STALE");
  assert.equal(jobs(), count);
  db.prepare("UPDATE slots SET voice_job_id = ? WHERE id = 'video'").run(voiceRow.id);
  db.prepare("UPDATE slots SET notes = 'Changed before video submission' WHERE id = 'video'").run();
  const stale = await submit("video", "video", est, "video-key");
  assert.equal(stale.status, 409, await stale.clone().text());
  assert.equal((await stale.json() as any).code, "QUOTE_STALE");
  assert.equal(jobs(), count);
  const fresh = await estimate("video", "video");
  const submitted = await submit("video", "video", fresh, "video-key");
  assert.equal(submitted.status, 200, await submitted.clone().text());
  const first: any = await submitted.json();
  assert.ok(first.video?.id);
  assert.equal(getJob(first.video.id)!.dependsOn, voiceRow.id);
  const replay = await submit("video", "video", fresh, "video-key");
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.equal((await replay.json() as any).video.id, first.video.id);
  assert.equal(jobs(), count + 1);
});



test("Recast run review freezes the source and rejects source changes before voice admission", async () => {
  const est = await estimate("recast", "run");
  const before = jobs();
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=768x1344:r=24:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { windowsHide: true });
  const stale = await submit("recast", "run", est, "recast-key");
  assert.equal(stale.status, 409, await stale.clone().text());
  assert.equal((await stale.json() as any).code, "QUOTE_STALE");
  assert.equal(jobs(), before);
  const fresh = await estimate("recast", "run");
  const response = await submit("recast", "run", fresh, "recast-key");
  assert.equal(response.status, 200, await response.clone().text());
  const result: any = await response.json();
  assert.ok(result.voice?.id);
  assert.ok(result.video?.id, JSON.stringify(result.videoError));
  assert.equal(getJob(result.video.id)!.dependsOn, result.voice.id);
});




test("an expired reviewed quote rejects a run before voice admission", async () => {
  const est = await estimate("expired", "run");
  db.prepare("UPDATE job_quotes SET expires_at = 0 WHERE id = ?").run(est.customVideo.quote.quoteId);
  const before = jobs();
  const response = await submit("expired", "run", est, "expired-key");
  assert.equal(response.status, 409, await response.clone().text());
  assert.equal((await response.json() as any).code, "QUOTE_STALE");
  assert.equal(jobs(), before);
});

test("existing completed voice is priced at its measured duration and admitted at the reviewed price", async () => {
  const voiceRow = db.prepare("SELECT id FROM jobs WHERE slot_id = 'run' AND provider = 'elevenlabs' LIMIT 1").get() as any;
  const original = getJob(voiceRow.id)!;
  const voice = createJob({ provider: "elevenlabs", kind: "el_tts", lane: "desk", params: original.params, estimate: original.estimate, episodeId: "ep_review", slotId: "completed", source: "dashboard" });
  const dir = path.join(data, "jobs", voice.id);
  fs.mkdirSync(dir, { recursive: true });
  const audio = path.join(dir, "voice.mp3");
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=6", "-f", "mp3", audio], { windowsHide: true });
  const output = [{ path: audio, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(audio).size, durationS: 6, role: "main" }];
  db.prepare("UPDATE jobs SET status='succeeded', outputs=? WHERE id=?").run(JSON.stringify(output), voice.id);
  db.prepare("UPDATE slots SET voice_job_id = ? WHERE id = 'completed'").run(voice.id);
  const est = await estimate("completed", "video");
  assert.equal(est.customVideo.provisional, false);
  assert.equal(est.customVideo.worstCaseSeconds, null);
  assert.ok(est.customVideo.estimate.totalUsd < 1.2, "completed voice should not reserve the pending 15 s ceiling");
  const response = await submit("completed", "video", est, "completed-key");
  assert.equal(response.status, 200, await response.clone().text());
  const result: any = await response.json();
  assert.ok(result.video?.id);
  assert.equal(getJob(result.video.id)!.estimateUsd, est.customVideo.estimate.totalUsd);
});


for (const action of ["run", "video"] as const) {
  test(`a Custom ${action} review token cannot be used after the slot switches to a template`, async () => {
    const id = `template-${action}`;
    const voiceRow = db.prepare("SELECT id FROM jobs WHERE slot_id = 'run' AND provider = 'elevenlabs' LIMIT 1").get() as any;
    assert.ok(voiceRow);
    db.prepare("UPDATE slots SET voice_job_id = ? WHERE id = ?").run(voiceRow.id, id);
    const est = await estimate(id, action);
    const { snapshotAsset } = await import("../src/core/asset-store.js");
    const { insertCharacterLook } = await import("../src/core/provenance.js");
    const look = insertCharacterLook({ characterId: "pr_review", lookKey: `template-${action}`,
      revision: 1, displayName: "Fixture", state: "locked",
      orderedAssets: [{ assetSha256: (await snapshotAsset(ref)).sha256, displayName: "ref.png", ordinal: 1 }],
      continuityNotes: "", visualLook: "", voiceConfig: null, lockedAt: now });
    db.prepare(`UPDATE slots SET motion_preset_id = 'context-reveal', motion_preset_version = 1, look_revision_id = ?,
      shot_fields_json = ?, duration_mode = 'explicit', requested_duration = 9, requested_aspect = '16:9',
      resolution_policy = 'preview_first', target_resolution = '2K' WHERE id = ?`)
      .run(look.id, JSON.stringify({ action: "speaks to camera", setting: "news desk", lighting: "soft", look: "preserve identity" }), id);
    const before = jobs();
    const response = await submit(id, action, est, `switch-${action}`);
    assert.equal(response.status, 409, await response.clone().text());
    assert.equal((await response.json() as any).code, "QUOTE_STALE");
    assert.equal(jobs(), before, `switching to a template must not admit ${action} jobs`);
  });
}
