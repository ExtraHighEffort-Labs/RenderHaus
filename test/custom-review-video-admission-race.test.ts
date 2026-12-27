// Exercise the window between the initial review check and video admission without
// real credentials, provider traffic, or the application's data directory.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-review-admission-race-"));
const data = path.join(tmp, "data");
process.env.H3_STUDIO_DATA_DIR = data;
const ref = path.join(tmp, "ref.png");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=orange:s=768x1344:r=24:d=1", "-frames:v", "1", ref], { windowsHide: true });

const readFile = fs.readFileSync;
const secrets = path.join(data, "secrets.json");
(fs as any).readFileSync = function(file: any, ...args: any[]) {
  if (typeof file === "string" && path.resolve(file) === secrets) return JSON.stringify({
    minimax: { key: "placeholder", savedAt: 0 }, elevenlabs: { key: "placeholder", savedAt: 0 },
    __connections: { minimax: { generation: "fixture-mm", rotatedAt: 0 }, elevenlabs: { generation: "fixture-el", rotatedAt: 0 } },
  });
  return (readFile as any)(file, ...args);
};
const realFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = (async () => { calls++; throw new Error("Provider traffic is forbidden"); }) as typeof fetch;

const { getDb, closeDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { stopRunner } = await import("../src/core/runner.js");
const { updateSettings } = await import("../src/core/settings.js");
stopRunner();
const db = getDb();
const now = Date.now();
db.prepare("INSERT INTO settings(key,value) VALUES ('cache.elModels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ at: now, models: [{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }] }));
db.prepare("INSERT INTO presets (id,name,role,voice_id,voice_name,ref_images,created_at,updated_at) VALUES ('race-preset','Reviewer','anchor','fixture-voice','Fixture',?,?,?)").run(JSON.stringify([ref]), now, now);
db.prepare("INSERT INTO episodes (id,title,created_at,updated_at) VALUES ('race-episode','Race',?,?)").run(now, now);
db.prepare("INSERT INTO slots (id,episode_id,position,preset_id,script,citation,notes,video_mode,created_at,updated_at) VALUES ('race-slot','race-episode',1,'race-preset','Reviewed line','Source','Direction','ref2va',?,?)").run(now, now);
db.prepare("INSERT INTO slots (id,episode_id,position,preset_id,script,citation,notes,video_mode,created_at,updated_at) VALUES ('hash-slot','race-episode',2,'race-preset','Reviewed line','Source','Direction','ref2va',?,?)").run(now, now);
db.exec("CREATE TABLE race_review_quote (id TEXT NOT NULL)");
updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
const headers = { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" };
const post = (url: string, body: unknown) => app.fetch(new Request(`http://127.0.0.1:4312${url}`, { method: "POST", headers, body: JSON.stringify(body) }));

after(() => {
  assert.equal(calls, 0);
  globalThis.fetch = realFetch;
  (fs as any).readFileSync = readFile;
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a full run rechecks the original review after asynchronous video planning", async () => {
  const estimateResponse = await post("/api/slots/race-slot/estimate", { customAction: "run", modelTier: "fast", resolution: "768P" });
  assert.equal(estimateResponse.status, 200, await estimateResponse.clone().text());
  const estimate: any = await estimateResponse.json();
  const quoteId: string = estimate.customVideo.quote.quoteId;
  // The internal video estimate writes a separate quote after the voice job exists.
  // Expire the reviewed quote at that exact point, after the first review check but
  // before the final video admission. This avoids a nondeterministic timer race.
  db.prepare("INSERT INTO race_review_quote VALUES (?)").run(quoteId);
  db.exec(`CREATE TRIGGER expire_review_during_video_plan AFTER INSERT ON job_quotes
    WHEN EXISTS (SELECT 1 FROM jobs WHERE slot_id = 'race-slot' AND provider = 'elevenlabs')
    BEGIN UPDATE job_quotes SET expires_at = 0 WHERE id = (SELECT id FROM race_review_quote); END`);
  try {
    const response = await post("/api/slots/race-slot/run", {
      modelTier: "fast", resolution: "768P", idempotencyKey: "race-key",
      voiceQuoteId: estimate.voice.quote.quoteId, customReviewQuoteId: quoteId,
    });
    assert.equal(response.status, 200, await response.clone().text());
    const result: any = await response.json();
    assert.ok(result.voice?.id);
    assert.equal(result.video?.id ?? null, null);
    assert.equal(result.videoError?.code, "QUOTE_STALE");
    assert.equal((db.prepare("SELECT count(*) AS n FROM jobs WHERE slot_id = 'race-slot' AND provider = 'minimax'").get() as any).n, 0);
  } finally {
    db.exec("DROP TRIGGER expire_review_during_video_plan");
  }
});

test("a full run rechecks the original review's request binding after video planning", async () => {
  const estimateResponse = await post("/api/slots/hash-slot/estimate", { customAction: "run", modelTier: "fast", resolution: "768P" });
  assert.equal(estimateResponse.status, 200, await estimateResponse.clone().text());
  const estimate: any = await estimateResponse.json();
  const quoteId: string = estimate.customVideo.quote.quoteId;
  db.prepare("UPDATE race_review_quote SET id = ?").run(quoteId);
  db.exec(`CREATE TRIGGER change_review_during_video_plan AFTER INSERT ON job_quotes
    WHEN EXISTS (SELECT 1 FROM jobs WHERE slot_id = 'hash-slot' AND provider = 'elevenlabs')
    BEGIN UPDATE job_quotes SET request_hash = 'changed-reviewed-request' WHERE id = (SELECT id FROM race_review_quote); END`);
  try {
    const response = await post("/api/slots/hash-slot/run", {
      modelTier: "fast", resolution: "768P", idempotencyKey: "hash-race-key",
      voiceQuoteId: estimate.voice.quote.quoteId, customReviewQuoteId: quoteId,
    });
    assert.equal(response.status, 200, await response.clone().text());
    const result: any = await response.json();
    assert.ok(result.voice?.id);
    assert.equal(result.video?.id ?? null, null);
    assert.equal(result.videoError?.code, "QUOTE_STALE");
    assert.equal((db.prepare("SELECT count(*) AS n FROM jobs WHERE slot_id = 'hash-slot' AND provider = 'minimax'").get() as any).n, 0);
  } finally {
    db.exec("DROP TRIGGER change_review_during_video_plan");
  }
});
