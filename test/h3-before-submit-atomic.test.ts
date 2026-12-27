import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-before-submit-atomic-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const { getDb, closeDb } = await import("../src/core/db.js");
const { createJob, getJob, jobEvents } = await import("../src/core/jobs.js");
const { advanceH3 } = await import("../src/core/h3run.js");
const { createBudgetReservation, getBudgetReservation, getProviderTaskCosts, recordProviderTaskCost } = await import("../src/core/provenance.js");

function fixture() {
  const job = createJob({
    provider: "minimax", kind: "h3_generate", lane: "generate", source: "dashboard",
    estimate: { provider: "minimax", totalUsd: 0.4, lines: [], units: { kind: "seconds", value: 5 }, notes: [] },
    params: { mode: "t2va", audioReference: { jobId: "missing-voice" }, segments: [] },
  });
  createBudgetReservation({ jobId: job.id, quoteMicroUsd: 400_000 });
  getDb().prepare("INSERT INTO submission_operations (id, request_hash, kind, job_id, created_at) VALUES (?, ?, 'generate', ?, ?)")
    .run(`op-${job.id}`, "hash", job.id, Date.now());
  return job;
}
const ledger = (id: string) => getDb().prepare("SELECT amount_usd, evidence_state FROM ledger WHERE job_id = ?").get(id) as { amount_usd: number; evidence_state: string } | undefined;
const operation = (id: string) => getDb().prepare("SELECT released_at FROM submission_operations WHERE job_id = ?").get(id) as { released_at: number | null };
const advance = (job: ReturnType<typeof fixture>) => advanceH3(job, { extend: () => {} });

after(() => { closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });

test("pre-submit failure commits zero evidence and both releases with the terminal job", async () => {
  const job = fixture();
  await advance(job);
  assert.equal(getJob(job.id)?.status, "failed");
  assert.equal(ledger(job.id)?.amount_usd, 0);
  assert.equal(ledger(job.id)?.evidence_state, "confirmed_zero");
  assert.equal(getBudgetReservation(job.id)?.state, "released");
  assert.ok(operation(job.id).released_at);
});

test("failure releasing the operation rolls back the job, event, ledger, and reservation", async () => {
  const job = fixture();
  const events = jobEvents(job.id).length;
  getDb().exec("CREATE TRIGGER abort_release BEFORE UPDATE OF released_at ON submission_operations BEGIN SELECT RAISE(ABORT, 'injected release failure'); END");
  try {
    await assert.rejects(advance(job), /injected release failure/);
  } finally {
    getDb().exec("DROP TRIGGER abort_release");
  }
  assert.equal(getJob(job.id)?.status, "queued");
  assert.equal(getJob(job.id)?.actualUsd, null);
  assert.equal(jobEvents(job.id).length, events);
  assert.equal(ledger(job.id), undefined);
  assert.equal(getBudgetReservation(job.id)?.state, "open");
  assert.equal(operation(job.id).released_at, null);
});

test("a prior unknown or accepted attempt prevents a misleading zero and release", async () => {
  for (const state of ["unknown", "accepted"] as const) {
    const job = fixture();
    recordProviderTaskCost({ jobId: job.id, segmentIndex: 1, attemptIndex: 1, operation: "generate", state, ...(state === "accepted" ? { providerTaskId: "accepted-task" } : {}) });
    await advance(job);
    assert.match(getJob(job.id)!.error!, /reservation held/i);
    assert.equal(getJob(job.id)!.status, "failed");
    assert.equal(ledger(job.id), undefined);
    assert.equal(getBudgetReservation(job.id)?.state, "open");
    assert.equal(operation(job.id).released_at, null);
  }
});

function rejectionFixture() {
  const job = fixture();
  getDb().prepare("UPDATE jobs SET params = ? WHERE id = ?").run(JSON.stringify({
    mode: "t2va", prompt: "Test", finalPrompt: "Test", resolution: "768P", duration: 5, ratio: "16:9",
    referenceImages: [], referenceVideos: [], audioReference: null, soundtrack: "h3", warnings: [],
    segments: [{ index: 0, start: 0, end: 5, durationParam: 5, status: "pending" }],
  }), job.id);
  return getJob(job.id)!;
}

test("local rejection commits attempt evidence with the terminal accounting", async () => {
  const job = rejectionFixture();
  const fetchBefore = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("unexpected provider call"); }) as typeof fetch;
  try {
    await advanceH3(job, { extend: () => {} });
    assert.equal(calls, 0);
    assert.equal(getJob(job.id)?.status, "failed");
    assert.deepEqual(getProviderTaskCosts(job.id).map((a) => [a.state, a.evidence]), [["rejected", "confirmed_zero"]]);
    assert.equal(ledger(job.id)?.evidence_state, "confirmed_zero");
    assert.equal(getBudgetReservation(job.id)?.state, "released");
    assert.ok(operation(job.id).released_at);
  } finally { globalThis.fetch = fetchBefore; }
});

test("rejection accounting failure rolls back the attempt evidence and all terminal writes", async () => {
  const job = rejectionFixture();
  const fetchBefore = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("unexpected provider call"); }) as typeof fetch;
  getDb().exec("CREATE TRIGGER abort_rejection_release BEFORE UPDATE OF released_at ON submission_operations BEGIN SELECT RAISE(ABORT, 'injected rejection release failure'); END");
  try {
    await assert.rejects(advanceH3(job, { extend: () => {} }), /injected rejection release failure/);
    assert.equal(calls, 0);
    assert.equal(getJob(job.id)?.status, "submitting");
    assert.equal(getJob(job.id)?.params.segments[0].status, "pending");
    assert.deepEqual(getProviderTaskCosts(job.id).map((a) => [a.state, a.evidence]), [["submitting", "unknown"]]);
    assert.equal(ledger(job.id), undefined);
    assert.equal(getBudgetReservation(job.id)?.state, "open");
    assert.equal(operation(job.id).released_at, null);
  } finally {
    getDb().exec("DROP TRIGGER abort_rejection_release");
    globalThis.fetch = fetchBefore;
  }
});
