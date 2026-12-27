import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "voice-rejection-atomic-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const originalFetch = globalThis.fetch;
let posts = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname === "/v1/models") return Response.json([{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
  if (url.pathname.startsWith("/v1/text-to-speech/")) {
    posts++;
    return Response.json({ detail: { code: "invalid_voice", message: "rejected by provider" } }, { status: 400 });
  }
  throw new Error(`Unexpected provider request: ${url}`);
}) as typeof fetch;

const svc = await import("../src/core/services.js");
const voice = await import("../src/core/voice.js");
const jobs = await import("../src/core/jobs.js");
const prov = await import("../src/core/provenance.js");
const db = await import("../src/core/db.js");
const secrets = await import("../src/core/secrets.js");
const settings = await import("../src/core/settings.js");
const runner = await import("../src/core/runner.js");
secrets.setKey("minimax", "mm-rejection-atomic-test-key-0123456789");
secrets.setKey("elevenlabs", "el-rejection-atomic-test-key-0123456789");
settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
after(() => { runner.stopRunner(); globalThis.fetch = originalFetch; db.closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function submit() {
  return svc.submitVoice({ text: "Rejected speech", voiceId: "voice1", modelTier: "fast" }, { source: "dashboard" });
}
function operation(jobId: string) {
  return db.getDb().prepare("SELECT released_at FROM submission_operations WHERE job_id = ?").get(jobId) as { released_at: number | null };
}

test("definite rejection rolls back all accounting if operation release fails", async () => {
  const job = await submit();
  const beforePosts = posts;
  // This final statement runs after the attempt, job, zero ledger and budget release.
  db.getDb().exec(`CREATE TRIGGER fail_rejection_release BEFORE UPDATE ON submission_operations WHEN NEW.job_id = '${job.id}' AND NEW.released_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'test operation release failure'); END`);
  try {
    await assert.rejects(voice.advanceVoice(job), /test operation release failure/);
  } finally {
    db.getDb().exec("DROP TRIGGER fail_rejection_release");
  }
  assert.equal(posts - beforePosts, 1);
  const current = jobs.getJob(job.id)!;
  assert.equal(current.status, "submitting");
  assert.equal(current.actualUsd, null);
  const attempt = prov.getProviderTaskCosts(job.id)[0];
  assert.equal(attempt.state, "submitting");
  assert.notEqual(attempt.evidence, "confirmed_zero");
  assert.equal(db.getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(job.id), undefined);
  assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
  assert.equal(prov.getBudgetReservation(job.id)!.characterState, "reserved");
  assert.equal(operation(job.id).released_at, null);
});

test("definite rejection commits zero spend and both releases together", async () => {
  const job = await submit();
  await voice.advanceVoice(job);
  const current = jobs.getJob(job.id)!;
  assert.equal(current.status, "failed");
  assert.equal(current.actualUsd, 0);
  const attempt = prov.getProviderTaskCosts(job.id)[0];
  assert.equal(attempt.state, "rejected");
  assert.equal(attempt.evidence, "confirmed_zero");
  const ledger = db.getDb().prepare("SELECT amount_usd, units, evidence_state FROM ledger WHERE job_id = ?").get(job.id) as { amount_usd: number; units: number; evidence_state: string };
  assert.equal(ledger.amount_usd, 0);
  assert.equal(ledger.units, 0);
  assert.equal(ledger.evidence_state, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.equal(prov.getBudgetReservation(job.id)!.characterState, "released");
  assert.ok(operation(job.id).released_at);
});
