import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-job-coordination-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const jobs = await import("../src/core/jobs.js");
const services = await import("../src/core/services.js");
const provenance = await import("../src/core/provenance.js");
const db = await import("../src/core/db.js");
const voice = await import("../src/core/voice.js");

after(() => { db.closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });

function seed() {
  const j = jobs.createJob({ provider: "elevenlabs", kind: "el_tts", lane: "voice", params: { modelId: "test", characters: 4 }, estimate: { totalUsd: 1, currency: "USD", lines: [], units: { kind: "characters", value: 4 } } as any, source: "dashboard" });
  provenance.createBudgetReservation({ jobId: j.id, quoteMicroUsd: 1_000_000, inputCharacters: 4 });
  return j;
}

test("cancel wins against a stale voice dispatch and releases its reservation", async () => {
  const stale = seed();
  const canceled = await services.cancelJob(stale.id);
  assert.equal(canceled.status, "canceled");
  assert.equal(provenance.getBudgetReservation(stale.id)?.state, "released");
  let calls = 0;
  const fetch = globalThis.fetch;
  globalThis.fetch = (async () => { calls++; throw new Error("unexpected provider call"); }) as typeof fetch;
  try { await assert.rejects(voice.advanceVoice(stale), jobs.JobStateConflictError); }
  finally { globalThis.fetch = fetch; }
  assert.equal(calls, 0);
  assert.equal(jobs.getJob(stale.id)?.status, "canceled");
  assert.throws(() => jobs.patchJob(stale.id, { status: "queued" }), jobs.JobStateConflictError);
});

test("dispatch wins against cancel; the reservation remains held", async () => {
  const j = seed();
  jobs.patchJob(j.id, { status: "submitting" });
  await assert.rejects(services.cancelJob(j.id), /can't be canceled/);
  assert.equal(jobs.getJob(j.id)?.status, "submitting");
  assert.equal(provenance.getBudgetReservation(j.id)?.state, "open");
});

test("cancel and reservation release roll back together on an error", async () => {
  const j = seed();
  db.getDb().exec("CREATE TRIGGER fail_reservation_release BEFORE UPDATE ON budget_reservations BEGIN SELECT RAISE(ABORT, 'release failed'); END");
  try { await assert.rejects(services.cancelJob(j.id), /release failed/); }
  finally { db.getDb().exec("DROP TRIGGER fail_reservation_release"); }
  assert.equal(jobs.getJob(j.id)?.status, "queued");
  assert.equal(provenance.getBudgetReservation(j.id)?.state, "open");
  assert.equal(jobs.jobEvents(j.id).filter((e) => e.status === "canceled").length, 0);
});

test("expired lease cannot be revived and another owner can claim the job", () => {
  const j = seed();
  db.getDb().prepare("UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ?").run("old", Date.now() - 100, j.id);
  assert.equal(jobs.extendLease(j.id, "old", 60_000), false);
  assert.ok(jobs.claimRunnable("new", 60_000, 100).some((claimed) => claimed.id === j.id));
  assert.equal(jobs.extendLease(j.id, "old", 60_000), false);
  assert.equal(jobs.extendLease(j.id, "new", 60_000), true);
});

test("cancellation fences an otherwise live lease", async () => {
  const j = seed();
  db.getDb().prepare("UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ?").run("worker", Date.now() + 60_000, j.id);
  assert.equal(jobs.extendLease(j.id, "worker", 60_000), true);
  await services.cancelJob(j.id);
  assert.equal(jobs.extendLease(j.id, "worker", 60_000), false);
});

test("worker updates after an await require their own unexpired lease", async () => {
  const j = seed();
  const d = db.getDb();
  d.prepare("UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ?").run("old", Date.now() + 60_000, j.id);
  await jobs.runWithJobLease(j.id, "old", async () => {
    await Promise.resolve();
    jobs.patchJob(j.id, { label: "owned" });
    d.prepare("UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ?").run("new", Date.now() + 60_000, j.id);
    assert.throws(() => jobs.patchJob(j.id, { status: "submitting" }), jobs.LeaseLostError);
    assert.throws(() => jobs.setEstimate(j.id, { ...j.estimate, totalUsd: 2 }), jobs.LeaseLostError);
  });
  assert.equal(jobs.getJob(j.id)?.status, "queued");
  assert.equal(jobs.getJob(j.id)?.estimateUsd, 1);
  jobs.patchJob(j.id, { label: "standalone" });
  assert.equal(jobs.getJob(j.id)?.label, "standalone");
});

test("an expired worker lease cannot patch state even without a replacement owner", () => {
  const j = seed();
  db.getDb().prepare("UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ?").run("old", Date.now() - 1, j.id);
  jobs.runWithJobLease(j.id, "old", () => {
    assert.throws(() => jobs.patchJob(j.id, { status: "submitting" }), jobs.LeaseLostError);
    assert.throws(() => jobs.setEstimate(j.id, { ...j.estimate, totalUsd: 2 }), jobs.LeaseLostError);
  });
  assert.equal(jobs.getJob(j.id)?.status, "queued");
});
