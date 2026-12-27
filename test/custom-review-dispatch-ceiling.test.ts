// Isolated reviewed-run dispatch regression: no real keys, data, or provider traffic.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-review-dispatch-"));
const data = path.join(tmp, "data");
process.env.H3_STUDIO_DATA_DIR = data;
const ref = path.join(tmp, "ref.png");
const voiceAudio = path.join(tmp, "voice.mp3");
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { windowsHide: true });
ff("-f", "lavfi", "-i", "color=c=orange:s=768x1344:r=24:d=1", "-frames:v", "1", ref);
ff("-f", "lavfi", "-i", "sine=f=220:d=6", "-f", "mp3", voiceAudio);

const realRead = fs.readFileSync;
const secretPath = path.join(data, "secrets.json");
const placeholder = JSON.stringify({
  minimax: { key: "placeholder", savedAt: 0 }, elevenlabs: { key: "placeholder", savedAt: 0 },
  __connections: { minimax: { generation: "fixture-mm", rotatedAt: 0 }, elevenlabs: { generation: "fixture-el", rotatedAt: 0 } },
});
(fs as any).readFileSync = function(file: any, ...args: any[]) {
  if (typeof file === "string" && path.resolve(file) === secretPath) return placeholder;
  return (realRead as any)(file, ...args);
};
const realFetch = globalThis.fetch;
let providerCalls = 0;
globalThis.fetch = (async () => { providerCalls++; throw new Error("Provider network is forbidden"); }) as typeof fetch;

const { getDb, closeDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { getJob } = await import("../src/core/jobs.js");
const { stopRunner } = await import("../src/core/runner.js");
const { updateSettings } = await import("../src/core/settings.js");
const { MINIMAX_H3_RATE_V1, getBudgetReservation, getProviderTaskCosts } = await import("../src/core/provenance.js");
const { advanceH3 } = await import("../src/core/h3run.js");
stopRunner();
const db = getDb();
const now = Date.now();
db.prepare("INSERT INTO settings(key,value) VALUES ('cache.elModels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ at: now, models: [{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }] }));
db.prepare("INSERT INTO presets (id,name,role,voice_id,voice_name,ref_images,created_at,updated_at) VALUES ('pr_ceiling','Reviewer','anchor','fixture-voice','Fixture',?,?,?)").run(JSON.stringify([ref]), now, now);
db.prepare("INSERT INTO episodes (id,title,created_at,updated_at) VALUES ('ep_ceiling','Ceiling',?,?)").run(now, now);
db.prepare("INSERT INTO slots (id,episode_id,position,preset_id,script,citation,notes,video_mode,created_at,updated_at) VALUES ('slot_ceiling','ep_ceiling',1,'pr_ceiling','A reviewed line.','Fixture','Direction','ref2va',?,?)").run(now, now);
updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 10000 } });
const headers = { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" };
const post = (url: string, body: unknown) => app.fetch(new Request(`http://127.0.0.1:4312${url}`, { method: "POST", headers, body: JSON.stringify(body) }));

after(() => {
  globalThis.fetch = realFetch;
  (fs as any).readFileSync = realRead;
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(providerCalls, 0, "no provider upload or paid send may occur");
});

test("pending voice cannot cause a reviewed video to exceed its monetary ceiling after a rate increase", async () => {
  const estResponse = await post("/api/slots/slot_ceiling/estimate", { customAction: "run", modelTier: "fast", resolution: "768P" });
  assert.equal(estResponse.status, 200, await estResponse.clone().text());
  const est: any = await estResponse.json();
  assert.equal(est.customVideo.worstCaseSeconds, 15);
  const runResponse = await post("/api/slots/slot_ceiling/run", {
    modelTier: "fast", resolution: "768P", idempotencyKey: "ceiling-run",
    voiceQuoteId: est.voice.quote.quoteId, customReviewQuoteId: est.customVideo.quote.quoteId,
  });
  assert.equal(runResponse.status, 200, await runResponse.clone().text());
  const run: any = await runResponse.json();
  assert.ok(run.voice?.id && run.video?.id, JSON.stringify(run));
  const reviewedCeiling = est.customVideo.estimate.totalUsd;
  assert.equal(getJob(run.video.id)!.estimateUsd, reviewedCeiling);
  const outputs = [{ path: voiceAudio, name: "voice.mp3", kind: "audio", mime: "audio/mpeg", bytes: fs.statSync(voiceAudio).size, durationS: 6, role: "main" }];
  db.prepare("UPDATE jobs SET status='succeeded', outputs=? WHERE id=?").run(JSON.stringify(outputs), run.voice.id);
  db.prepare("UPDATE jobs SET status='queued' WHERE id=?").run(run.video.id);

  // Simulate a new checked rate card arriving while the already-admitted voice runs.
  const oldRate = MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"];
  MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"] = oldRate * 10;
  try {
    await advanceH3(getJob(run.video.id)!, { extend: () => {} });
    const video = getJob(run.video.id)!;
    assert.equal(video.status, "failed", video.error ?? "");
    assert.match(video.error ?? "", /review|ceiling|price|cost/i);
    assert.equal(providerCalls, 0);
    assert.deepEqual(getProviderTaskCosts(video.id), []);
    assert.equal(getBudgetReservation(video.id)?.state, "released");
    assert.equal(video.actualUsd, 0);
  } finally {
    MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"] = oldRate;
  }
});
