import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Set before importing any project module so no test touches the user's studio data.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-runner-failure-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const jobs = await import("../src/core/jobs.js");
const runner = await import("../src/core/runner.js");
const prov = await import("../src/core/provenance.js");
const db = await import("../src/core/db.js");

function seed(dependsOn?: string) {
  const job = jobs.createJob({
    provider: "minimax", kind: "h3_upscale", lane: "generate", source: "dashboard",
    params: { mode: "upscale", parentJobId: "missing-parent" }, dependsOn,
    estimate: { totalUsd: 1, currency: "USD", lines: [], units: { kind: "seconds", value: 1 } } as any,
  });
  prov.createBudgetReservation({ jobId: job.id, quoteMicroUsd: 1_000_000 });
  prov.bindSubmissionOperation({ id: `op-${job.id}`, requestHash: "hash", kind: "regenerate", jobId: job.id });
  return job;
}
function ledger(jobId: string) {
  return db.getDb().prepare("SELECT amount_usd, evidence_state FROM ledger WHERE job_id = ?").get(jobId) as { amount_usd: number; evidence_state: string } | undefined;
}
async function step() {
  runner.startRunner(60_000);
  await runner.stopRunnerAndDrain();
}
after(async () => {
  await runner.stopRunnerAndDrain();
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("fallback keeps reservation for durable accepted, unknown, and submitting attempts", async () => {
  for (const state of ["accepted", "unknown", "submitting"] as const) {
    const job = seed();
    prov.recordProviderTaskCost({ jobId: job.id, segmentIndex: 1, attemptIndex: 1, operation: "regenerate", state, providerTaskId: state === "accepted" ? "accepted-task" : undefined });
    await step();
    assert.equal(jobs.getJob(job.id)?.providerTaskId, null);
    assert.equal(jobs.getJob(job.id)?.status, "failed");
    assert.match(jobs.getJob(job.id)?.error ?? "", /SUBMISSION_UNKNOWN/);
    assert.equal(jobs.getJob(job.id)?.actualUsd, null);
    assert.equal(ledger(job.id), undefined);
    assert.equal(prov.getBudgetReservation(job.id)?.state, "open");
    assert.equal(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt, null);
  }
});

test("fallback settles and releases only a known pre-submit failure", async () => {
  const job = seed();
  await step();
  assert.equal(jobs.getJob(job.id)?.status, "failed");
  assert.equal(jobs.getJob(job.id)?.actualUsd, 0);
  assert.equal(ledger(job.id)?.amount_usd, 0);
  assert.equal(ledger(job.id)?.evidence_state, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)?.state, "released");
  assert.ok(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt);
});

test("fallback preserves legacy segment and ledger evidence", async () => {
  for (const evidence of ["segment", "ledger"] as const) {
    const job = seed();
    if (evidence === "segment") {
      jobs.patchJob(job.id, { params: { ...job.params, segments: [{ taskId: "legacy-accepted" }] } });
    } else {
      db.getDb().prepare("INSERT INTO ledger (job_id, provider, amount_usd, basis, created_at, evidence_state) VALUES (?, 'minimax', 0.5, 'usage', ?, 'usage_calculated')").run(job.id, Date.now());
    }
    await step();
    assert.match(jobs.getJob(job.id)?.error ?? "", /SUBMISSION_UNKNOWN/);
    assert.equal(prov.getBudgetReservation(job.id)?.state, "open");
    assert.equal(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt, null);
    if (evidence === "ledger") assert.equal(ledger(job.id)?.amount_usd, 0.5);
    else assert.equal(ledger(job.id), undefined);
  }
});

test("failed dependency settles zero and releases the operation", async () => {
  const dependency = seed();
  jobs.patchJob(dependency.id, { status: "failed", error: "voice failed" });
  const job = seed(dependency.id);
  await step();
  assert.equal(jobs.getJob(job.id)?.status, "failed");
  assert.match(jobs.getJob(job.id)?.error ?? "", /voice failed/);
  assert.equal(ledger(job.id)?.evidence_state, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)?.state, "released");
  assert.ok(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt);
});

test("missing dependency failure and releases roll back together on persistence failure", async () => {
  const job = seed("missing-dependency");
  db.getDb().exec(`CREATE TRIGGER test_fail_release BEFORE UPDATE OF released_at ON submission_operations
    BEGIN SELECT RAISE(ABORT, 'simulated release failure'); END`);
  try {
    await step();
    assert.equal(jobs.getJob(job.id)?.status, "waiting");
    assert.equal(jobs.getJob(job.id)?.actualUsd, null);
    assert.equal(ledger(job.id), undefined);
    assert.equal(prov.getBudgetReservation(job.id)?.state, "open");
    assert.equal(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt, null);
  } finally {
    db.getDb().exec("DROP TRIGGER test_fail_release");
  }
  await step();
  assert.equal(jobs.getJob(job.id)?.status, "failed");
  assert.match(jobs.getJob(job.id)?.error ?? "", /Dependency .* not found/);
  assert.equal(ledger(job.id)?.amount_usd, 0);
  assert.equal(ledger(job.id)?.evidence_state, "confirmed_zero");
  assert.equal(prov.getBudgetReservation(job.id)?.state, "released");
  assert.ok(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt);
});

test("fallback pre-submit transition rolls back together on persistence failure", async () => {
  const job = seed();
  db.getDb().exec(`CREATE TRIGGER test_fail_release BEFORE UPDATE OF released_at ON submission_operations
    BEGIN SELECT RAISE(ABORT, 'simulated release failure'); END`);
  try {
    await step();
    assert.equal(jobs.getJob(job.id)?.status, "queued");
    assert.equal(jobs.getJob(job.id)?.actualUsd, null);
    assert.equal(ledger(job.id), undefined);
    assert.equal(prov.getBudgetReservation(job.id)?.state, "open");
    assert.equal(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt, null);
  } finally {
    db.getDb().exec("DROP TRIGGER test_fail_release");
  }
  await step();
  assert.equal(jobs.getJob(job.id)?.status, "failed");
  assert.equal(prov.getBudgetReservation(job.id)?.state, "released");
});

test("failed terminal accounting retains a lease for orphan recovery without resubmission", async () => {
  const job = seed();
  jobs.patchJob(job.id, { params: {
    mode: "t2va", prompt: "Test", finalPrompt: "Test", resolution: "768P", duration: 5, ratio: "16:9",
    referenceImages: [], referenceVideos: [], audioReference: null, soundtrack: "h3", warnings: [],
    segments: [{ index: 0, start: 0, end: 5, durationParam: 5, status: "pending" }],
  } });
  const fetchBefore = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("unexpected provider call"); }) as typeof fetch;
  db.getDb().exec(`CREATE TRIGGER test_fail_terminal BEFORE UPDATE OF status ON jobs
    WHEN NEW.id = '${job.id}' AND NEW.status = 'failed'
    BEGIN SELECT RAISE(ABORT, 'simulated terminal failure'); END`);
  try {
    await step();
    const row = db.getDb().prepare("SELECT status, lease_owner, lease_until FROM jobs WHERE id = ?").get(job.id) as any;
    assert.equal(row.status, "submitting");
    assert.ok(row.lease_owner);
    assert.ok(row.lease_until > Date.now());
    assert.equal(prov.getProviderTaskCosts(job.id)[0].state, "submitting");
    assert.equal(ledger(job.id), undefined);
    assert.equal(prov.getBudgetReservation(job.id)?.state, "open");
    assert.equal(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt, null);
    db.getDb().exec("DROP TRIGGER test_fail_terminal");
    db.getDb().prepare("UPDATE jobs SET lease_until = 1 WHERE id = ?").run(job.id);
    jobs.claimRunnable("orphan-sweep", 60_000, 0);
    assert.equal(jobs.getJob(job.id)?.status, "failed");
    assert.match(jobs.getJob(job.id)?.error ?? "", /outcome unknown/i);
    assert.equal(prov.getProviderTaskCosts(job.id)[0].state, "unknown");
    assert.equal(ledger(job.id), undefined);
    assert.equal(prov.getBudgetReservation(job.id)?.state, "open");
    assert.equal(prov.getSubmissionOperation(`op-${job.id}`)?.releasedAt, null);
    await step();
    assert.equal(calls, 0);
  } finally {
    db.getDb().exec("DROP TRIGGER IF EXISTS test_fail_terminal");
    globalThis.fetch = fetchBefore;
  }
});
