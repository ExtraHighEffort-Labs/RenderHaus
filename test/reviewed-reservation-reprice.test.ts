import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Each run has its own studio; application imports and any credentials stay in it.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-reviewed-reprice-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const image = path.join(tmp, "ref.png");
const image2 = path.join(tmp, "ref2.png");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=orange:s=512x512:d=1", "-frames:v", "1", image], { windowsHide: true });
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=512x512:d=1", "-frames:v", "1", image2], { windowsHide: true });

const runner = await import("../src/core/runner.js");
runner.stopRunner();
const jobs = await import("../src/core/jobs.js");
const svc = await import("../src/core/services.js");
const prov = await import("../src/core/provenance.js");
const settings = await import("../src/core/settings.js");
const secrets = await import("../src/core/secrets.js");
const db = await import("../src/core/db.js");
secrets.setKey("minimax", "fixture-minimax-key");
secrets.setKey("elevenlabs", "fixture-elevenlabs-key");
const card = prov.MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd;
const initialRate = card["768P"];
const originalFetch = globalThis.fetch;
let onUpload: (() => void) | null = null;
let observations: Array<{ remaining: number | undefined; estimate: number | undefined }> = [];
let activeJob = "";
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.host !== "api.minimax.io") throw new Error(`Unexpected network call: ${url}`);
  if (url.pathname === "/v1/files/upload") {
    onUpload?.();
    onUpload = null;
    return new Response(JSON.stringify({ file: { file_id: "12345", bytes: 1, filename: "fixture" }, base_resp: { status_code: 0, status_msg: "success" } }), { status: 200 });
  }
  if (url.pathname === "/v2/video_generation" && (init.method ?? "GET") === "POST") {
    observations.push({ remaining: prov.getBudgetReservation(activeJob)?.remainingMicroUsd, estimate: jobs.getJob(activeJob)?.estimateUsd });
    return new Response(JSON.stringify({ type: "error", error: { type: "bad_request_error", message: "fixture rejection", http_code: "400" } }), { status: 400, headers: { "content-type": "application/json" } });
  }
  throw new Error(`Unexpected provider request: ${url}`);
}) as typeof fetch;

async function seed(referenceImage = image) {
  card["768P"] = initialRate;
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 20, elevenlabsChars: 10000 } });
  const job = await svc.submitGenerate({ prompt: "A reviewed take", mode: "ref2va", referenceImages: [referenceImage], duration: 4 }, { source: "dashboard" });
  // Model the durable post-finalization state of a previously reviewed pending-voice job:
  // original 15 s ceiling remains 1.20, while its exact 4 s reserve has shrunk to 0.32.
  const params = { ...job.params, slotFrozenSlot: { customReviewCeilingMicroUsd: 1_200_000 } };
  jobs.patchJob(job.id, { params });
  db.getDb().prepare("UPDATE budget_reservations SET original_quote_microusd = 1200000, remaining_microusd = 320000 WHERE job_id = ?").run(job.id);
  activeJob = job.id;
  observations = [];
  return job;
}
async function run() {
  runner.startRunner(60_000);
  await runner.stopRunnerAndDrain();
}
after(async () => {
  await runner.stopRunnerAndDrain();
  card["768P"] = initialRate;
  globalThis.fetch = originalFetch;
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("a recovered reviewed reservation is increased before the provider create when the rate rises during upload", async () => {
  const job = await seed();
  onUpload = () => { card["768P"] = 120_000; };
  await run();
  assert.equal(observations.length, 1, jobs.getJob(job.id)?.error ?? "no create");
  assert.equal(observations[0].remaining, 480_000, "the create must see the current price reserved");
  assert.equal(observations[0].estimate, 0.48);
});

test("an increase above the original review ceiling blocks the paid create", async () => {
  const job = await seed();
  card["768P"] = 400_000;
  await run();
  assert.equal(observations.length, 0);
  assert.match(jobs.getJob(job.id)?.error ?? "", /REVIEW_PRICE_EXCEEDED/);
  assert.equal(prov.getBudgetReservation(job.id)?.state, "released");
});

test("a competing budget commitment during upload blocks the higher reservation and paid create", async () => {
  const job = await seed(image2);
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 0.70, elevenlabsChars: 10000 } });
  onUpload = () => {
    card["768P"] = 120_000;
    const competitor = jobs.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", source: "dashboard", params: {}, estimate: { totalUsd: 0.25, currency: "USD", lines: [], units: { kind: "seconds", value: 0 } } as any });
    prov.createBudgetReservation({ jobId: competitor.id, quoteMicroUsd: 250_000 });
  };
  await run();
  assert.equal(observations.length, 0, "budget check must occur after the upload yields and before create");
  assert.match(jobs.getJob(job.id)?.error ?? "", /budget/i);
});
