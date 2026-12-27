import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-batch-"));
const data = path.join(tmp, "data");
process.env.H3_STUDIO_DATA_DIR = data;
const image = path.join(tmp, "reference.png");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=orange:s=768x1344:r=24:d=1", "-frames:v", "1", image], { windowsHide: true });

// No real secrets or network: the runner is stopped, and key presence is simulated in memory.
const readFile = fs.readFileSync;
(fs as any).readFileSync = function (file: any, ...args: any[]) {
  if (typeof file === "string" && path.resolve(file) === path.join(data, "secrets.json")) {
    return JSON.stringify({ minimax: { key: "fixture", savedAt: 0 }, elevenlabs: { key: "fixture", savedAt: 0 }, __connections: { minimax: { generation: "mm", rotatedAt: 0 }, elevenlabs: { generation: "el", rotatedAt: 0 } } });
  }
  return (readFile as any)(file, ...args);
};
const fetchBefore = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = (async () => { networkCalls++; throw new Error("Network forbidden"); }) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { startRunner, stopRunner, stopRunnerAndDrain } = await import("../src/core/runner.js");
const { getJob } = await import("../src/core/jobs.js");
const { updateSettings } = await import("../src/core/settings.js");
const { reviewBatch, queueBatch, latestBatch } = await import("../src/core/batch-run.js");
const { app } = await import("../src/server/app.js");
stopRunner();
const db = getDb();
const now = Date.now();
db.prepare("INSERT INTO settings(key,value) VALUES ('cache.elModels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ at: now, models: [{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }] }));
db.prepare("INSERT INTO presets (id,name,role,voice_id,voice_name,ref_images,created_at,updated_at) VALUES ('batch-character','Presenter','anchor','fixture-voice','Fixture',?,?,?)").run(JSON.stringify([image]), now, now);
db.prepare("INSERT INTO episodes (id,title,created_at,updated_at) VALUES ('batch-episode','Batch fixture',?,?)").run(now, now);
for (let index = 1; index <= 14; index++) {
  db.prepare("INSERT INTO slots (id,episode_id,position,preset_id,script,citation,notes,video_mode,created_at,updated_at) VALUES (?,'batch-episode',?,'batch-character','A reviewed line.','Source','Direction','ref2va',?,?)").run(`batch-slot-${index}`, index, now, now);
}
updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100000 } });

after(() => {
  assert.equal(networkCalls, 0);
  globalThis.fetch = fetchBefore;
  (fs as any).readFileSync = readFile;
});

test("review rejects ineligible slots and queue refuses insufficient cap or headroom", async () => {
  db.prepare("UPDATE slots SET citation = '' WHERE id = 'batch-slot-1'").run();
  await assert.rejects(reviewBatch("batch-episode", ["batch-slot-1"]), /not ready/);
  db.prepare("UPDATE slots SET citation = 'Source' WHERE id = 'batch-slot-1'").run();
  const batch = await reviewBatch("batch-episode", ["batch-slot-1", "batch-slot-2"]);
  await assert.rejects(queueBatch("batch-episode", batch.id, batch.exposureUsd / 2), /spending cap/);
  updateSettings({ budget: { enabled: true, minimaxUsd: 0.01, elevenlabsChars: 100000 } });
  await assert.rejects(queueBatch("batch-episode", batch.id, batch.exposureUsd), /headroom/);
  assert.equal(latestBatch("batch-episode")?.state, "reviewed");
  updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100000 } });
});

test("same reviewed batch returns the original jobs and persists the outcome", async () => {
  const batch = await reviewBatch("batch-episode", ["batch-slot-3", "batch-slot-4"]);
  const first = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
  assert.deepEqual(first.items.map((item) => item.state), ["admitted", "admitted"]);
  assert.ok(first.items.every((item) => item.voiceJobId && item.videoJobId));
  const count = (db.prepare("SELECT count(*) n FROM jobs").get() as { n: number }).n;
  const replay = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
  assert.deepEqual(replay.items.map((item) => [item.voiceJobId, item.videoJobId]), first.items.map((item) => [item.voiceJobId, item.videoJobId]));
  assert.equal((db.prepare("SELECT count(*) n FROM jobs").get() as { n: number }).n, count);
  assert.equal(latestBatch("batch-episode")?.id, batch.id);
});

test("a changed slot needs explicit re-review while the next slot can be admitted", async () => {
  const batch = await reviewBatch("batch-episode", ["batch-slot-5", "batch-slot-6"]);
  db.prepare("UPDATE slots SET notes = 'Changed after review' WHERE id = 'batch-slot-5'").run();
  const result = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
  assert.equal(result.items[0].state, "needs_review");
  assert.ok(result.items[0].freshEstimate);
  assert.equal(result.items[0].voiceJobId, null);
  assert.equal(result.items[1].state, "admitted");
});

test("routes enforce CSRF and return the latest persisted batch", async () => {
  const url = "http://127.0.0.1:4312/api/episodes/batch-episode/batches";
  const denied = await app.fetch(new Request(`${url}/review`, {
    method: "POST", headers: { host: "127.0.0.1:4312", "content-type": "application/json" },
    body: JSON.stringify({ slotIds: ["batch-slot-7"] }),
  }));
  assert.equal(denied.status, 403);
  const headers = { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" };
  const review = await app.fetch(new Request(`${url}/review`, { method: "POST", headers, body: JSON.stringify({ slotIds: ["batch-slot-7"] }) }));
  assert.equal(review.status, 200, await review.clone().text());
  const reviewed: any = await review.json();
  const queued = await app.fetch(new Request(`${url}/${reviewed.batch.id}/queue`, { method: "POST", headers, body: JSON.stringify({ capUsd: reviewed.batch.exposureUsd }) }));
  assert.equal(queued.status, 200, await queued.clone().text());
  const latest = await app.fetch(new Request(`${url}/latest`, { headers }));
  const loaded: any = await latest.json();
  assert.equal(loaded.batch.id, reviewed.batch.id);
  assert.equal(loaded.batch.items[0].state, "admitted");
});

test("interrupted admission stays unknown and is never automatically retried", async () => {
  const batch = await reviewBatch("batch-episode", ["batch-slot-8"]);
  db.prepare("UPDATE production_batches SET state = 'queuing' WHERE id = ?").run(batch.id);
  db.prepare("UPDATE production_batch_items SET state = 'processing' WHERE batch_id = ?").run(batch.id);
  const before = (db.prepare("SELECT count(*) n FROM jobs").get() as { n: number }).n;
  const replay = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
  assert.equal(replay.items[0].state, "unknown");
  assert.match(replay.items[0].reason ?? "", /Budget & rates/);
  assert.equal((db.prepare("SELECT count(*) n FROM jobs").get() as { n: number }).n, before);
});

test("a budget refusal does not prevent a later smaller slot from being admitted", async () => {
  db.prepare("UPDATE slots SET script = ? WHERE id = 'batch-slot-10'").run("A".repeat(80));
  db.prepare("UPDATE slots SET script = 'Short' WHERE id = 'batch-slot-11'").run();
  const batch = await reviewBatch("batch-episode", ["batch-slot-9", "batch-slot-10", "batch-slot-11"]);
  // Simulate another operator lowering the character cap immediately after the first video
  // is admitted. The shared guard, not the batch's preliminary headroom check, decides each job.
  db.exec(`CREATE TRIGGER batch_test_lower_budget AFTER INSERT ON jobs
    WHEN NEW.slot_id = 'batch-slot-9' AND NEW.provider = 'minimax'
    BEGIN
      UPDATE settings SET value = json_set(value, '$.elevenlabsChars',
        (SELECT COALESCE(SUM(input_characters), 0) FROM budget_reservations WHERE state = 'open') + 10)
      WHERE key = 'budget';
    END`);
  try {
    const result = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
    assert.deepEqual(result.items.map((item) => item.state), ["admitted", "refused", "admitted"]);
    assert.match(result.items[1].reason ?? "", /Budget guard/);
  } finally {
    db.exec("DROP TRIGGER batch_test_lower_budget");
    updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100000 } });
  }
});

test("a lower persisted cap stops the batch before the next slot", async () => {
  const batch = await reviewBatch("batch-episode", ["batch-slot-13", "batch-slot-14"]);
  db.exec(`CREATE TRIGGER batch_test_lower_cap AFTER INSERT ON jobs
    WHEN NEW.slot_id = 'batch-slot-13' AND NEW.provider = 'minimax'
    BEGIN
      UPDATE production_batches SET cap_microusd =
        (SELECT exposure_microusd FROM production_batch_items WHERE batch_id = '${batch.id}' AND slot_id = 'batch-slot-13')
      WHERE id = '${batch.id}';
    END`);
  try {
    const result = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
    assert.deepEqual(result.items.map((item) => item.state), ["admitted", "not_admitted"]);
    assert.match(result.items[1].reason ?? "", /cap reached/i);
    assert.equal(result.items[1].voiceJobId, null);
  } finally { db.exec("DROP TRIGGER batch_test_lower_cap"); }
});

test("an ambiguous mocked TTS outcome stays unknown on replay without another provider call", async () => {
  // Earlier tests intentionally left their jobs queued with the worker stopped.
  db.prepare("UPDATE jobs SET status = 'canceled' WHERE status IN ('waiting', 'queued')").run();
  const batch = await reviewBatch("batch-episode", ["batch-slot-12"]);
  const queued = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
  const voiceId = queued.items[0].voiceJobId!;
  let ttsCalls = 0;
  let videoCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/v1/text-to-speech/")) { ttsCalls++; throw new TypeError("mock connection lost after submit"); }
    if (url.includes("/v2/video_generation")) videoCalls++;
    throw new Error(`Unexpected mock request: ${url}`);
  }) as typeof fetch;
  startRunner(100);
  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !getJob(voiceId)?.error?.includes("SUBMISSION_UNKNOWN")) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(getJob(voiceId)?.error ?? "", /SUBMISSION_UNKNOWN/);
    const replay = await queueBatch("batch-episode", batch.id, batch.exposureUsd);
    assert.equal(replay.items[0].state, "unknown");
    assert.equal(ttsCalls, 1);
    assert.equal(videoCalls, 0);
  } finally {
    await stopRunnerAndDrain();
    globalThis.fetch = (async () => { networkCalls++; throw new Error("Network forbidden"); }) as typeof fetch;
  }
});
