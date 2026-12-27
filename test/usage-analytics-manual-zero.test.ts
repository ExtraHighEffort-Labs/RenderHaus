// R14B regression: an operator manual_zero closure (POST /api/jobs/:id/reconcile-zero) is the
// authoritative monetary closure of an unresolved remainder. usage-analytics must stop falling
// back to jobs.estimate_usd for unknown/provisional exposure once that audit row exists — the
// closed $.32 must not reappear as unreserved unknownMicroUsd after the reservation is released.
// Exposure only: known ledger charges stay confirmed, execution attempts stay visibly unknown
// (no fake provider zero), held raw ElevenLabs characters and their reserved characterState are
// untouched, and a later real usage/known charge is never hidden by the audit.
// Isolated synthetic temp data, $0, no provider network; reads mutate nothing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-manual-zero-analytics-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

globalThis.fetch = (async () => {
  throw new Error("network disabled in manual-zero analytics tests");
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const jobs = await import("../src/core/jobs.js");
const prov = await import("../src/core/provenance.js");
const spend = await import("../src/core/spend.js");

const db = getDb();
const HOST = "127.0.0.1:4310";
const H = { host: HOST, "x-h3-studio": "1", "content-type": "application/json" };

async function call(method: string, p: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://${HOST}${p}`, { method, headers: H, body: body !== undefined ? JSON.stringify(body) : undefined }));
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

function unknownJob(opts: { provider: "minimax" | "elevenlabs"; estimateUsd: number; reservationMicroUsd: number; characters?: number; taskId: string }) {
  const provider = opts.provider;
  const job = jobs.createJob({
    provider,
    kind: provider === "minimax" ? "h3_generate" : "el_tts",
    lane: provider === "minimax" ? "generate" : "voice",
    label: `unknown ${provider} fixture`,
    params: provider === "minimax" ? { mode: "t2va", segments: [{ index: 0, durationParam: 4 }] } : { text: "held chars", characters: opts.characters ?? 10, modelId: "eleven_flash_v2_5", voiceId: "voice-1" },
    estimate: { provider, totalUsd: opts.estimateUsd, lines: [], units: provider === "minimax" ? { kind: "seconds" as const, value: 4 } : { kind: "characters" as const, value: opts.characters ?? 10 }, notes: [] },
    parentId: null,
    episodeId: null,
    slotId: null,
    source: "dashboard",
  });
  jobs.patchJob(job.id, { status: "failed", completedAt: Date.now(), error: "SUBMISSION_UNKNOWN: fixture — outcome unknown", actualUsd: null }, "manual-zero analytics fixture");
  prov.recordProviderTaskCost({
    jobId: job.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: provider === "minimax" ? "generate" : "voice",
    state: "unknown",
    evidence: "unknown",
    providerTaskId: opts.taskId,
  });
  prov.createBudgetReservation({ jobId: job.id, quoteMicroUsd: opts.reservationMicroUsd, inputCharacters: opts.characters ?? 0, reason: "fixture quote" });
  return jobs.getJob(job.id)!;
}

// A: the parent's scenario — fictional MiniMax unknown job holding exactly $.32, no ledger row.
const mmClosed = unknownJob({ provider: "minimax", estimateUsd: 0.32, reservationMicroUsd: 320_000, taskId: "mm_closed_task" });
// B: partial known charge $0.18 held next to an unknown $.32 remainder.
const mmPartialKnown = unknownJob({ provider: "minimax", estimateUsd: 0.5, reservationMicroUsd: 320_000, taskId: "mm_partial_task" });
spend.recordSpend(mmPartialKnown, 0.18, { kind: "seconds", value: 2 }, "fixture known partial charge", { evidenceState: "partial" });
// C: ElevenLabs unknown job holding $.004 and 10 raw submitted characters.
const elClosed = unknownJob({ provider: "elevenlabs", estimateUsd: 0.004, reservationMicroUsd: 4_000, characters: 10, taskId: "el_closed_task" });
// D: closed first, then real usage lands later — the audit must not hide a known charge.
const mmLaterKnown = unknownJob({ provider: "minimax", estimateUsd: 0.4, reservationMicroUsd: 400_000, taskId: "mm_later_task" });

const analytics = async () => (await call("GET", "/api/spend")).body.analytics;
const eventsCount = () => (db.prepare("SELECT COUNT(*) n FROM reconciliation_events").get() as { n: number }).n;
const ledgerSnapshot = () => db.prepare("SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) usd FROM ledger").get();
const reservation = (id: string) => prov.getBudgetReservation(id)!;

after(() => {});

test("before closure the unknown remainder is reserved exposure, not unknown spend", async () => {
  const a = await analytics();
  assert.equal(a.production.reservedMicroUsd, 320_000 + 320_000 + 4_000 + 400_000);
  assert.equal(a.production.unknownMicroUsd, 0, "while reserved, the estimate fallback does not fire");
  assert.equal(a.production.provisionalMicroUsd, 0);
  assert.equal(a.production.confirmedMicroUsd, 180_000, "the known partial charge is confirmed");
  assert.equal(a.completeness.counts.reservedJobs, 4);
  const light = (await call("GET", "/api/spend?view=summary")).body;
  assert.equal(light.budget.minimaxInFlightUsd, 1.04);
  assert.equal(light.budget.elevenlabsInFlightChars, 10);
});

test("operator manual_zero closes the money: zero residual USD exposure, known charge unchanged", async () => {
  for (const [job, ref, released, known] of [
    [mmClosed, "BILL-MM-CLOSED-1", 0.32, 0],
    [mmPartialKnown, "BILL-MM-PARTIAL-1", 0.32, 0.18],
    [elClosed, "BILL-EL-CLOSED-1", 0.004, 0],
    [mmLaterKnown, "BILL-MM-LATER-1", 0.4, 0],
  ] as const) {
    const r = await call("POST", `/api/jobs/${job.id}/reconcile-zero`, { reason: "Provider console shows no charge for the unresolved remainder.", billingReference: ref });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.audit.amountReleasedUsd, released);
    assert.equal(r.body.result.audit.knownChargeUsd, known);
    assert.equal(r.body.result.audit.charactersReleased, 0);
  }
  assert.equal(eventsCount(), 4);

  const a = await analytics();
  assert.equal(a.production.unknownMicroUsd, 0, "closed money must not reappear as unreserved estimate exposure (was 1_044_000 pre-fix)");
  assert.equal(a.production.reservedMicroUsd, 0);
  assert.equal(a.production.provisionalMicroUsd, 0);
  assert.equal(a.production.confirmedMicroUsd, 180_000, "retained known charge unchanged and still visible");
  assert.equal(a.completeness.counts.unknownJobs, 4, "execution outcomes may still be counted unknown");
  assert.ok(a.completeness.issues.some((i: string) => /unknown\/unresolved outcome/.test(i)));

  // MiniMax reservations are released; the ElevenLabs reservation stays open holding raw chars.
  for (const j of [mmClosed, mmPartialKnown, mmLaterKnown]) assert.equal(reservation(j.id).state, "released");
  const el = reservation(elClosed.id);
  assert.equal(el.state, "open");
  assert.equal(el.characterState, "reserved");
  assert.equal(el.remainingMicroUsd, 0);
  assert.equal(el.inputCharacters, 10);

  // All financial views agree (spendSummary aggregates the same filtered CTE).
  const light = (await call("GET", "/api/spend?view=summary")).body;
  assert.equal(light.overall.spentUsd, 0.18);
  assert.equal(light.budget.minimaxSettledUsd, 0.18);
  assert.equal(light.budget.minimaxInFlightUsd, 0);
  assert.equal(light.budget.elevenlabsInFlightChars, 10, "held raw EL characters remain counted");
  assert.equal(a.inputQuantities.rawInputCharacters, 10);

  // No fake provider zero: the attempts stay unknown evidence, merely marked reconciled.
  assert.equal(prov.getProviderTaskCosts(mmClosed.id)[0].evidence, "unknown");
  assert.ok(prov.getProviderTaskCosts(mmClosed.id)[0].reconciledAt! > 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ledger WHERE job_id = ?").get(mmClosed.id).n, 0, "closure writes no ledger row / no debit");
});

test("later real usage is not hidden by the audit and nothing is double-counted", async () => {
  const ledgerBefore = ledgerSnapshot();
  const eventsBefore = eventsCount();
  // A later read-only recovery confirms actual usage for the already-closed job D.
  prov.advanceProviderTaskCost(mmLaterKnown.id, 1, 1, {
    state: "terminal",
    evidence: "usage",
    calculatedMicroUsd: 400_000,
    reportedUsage: { output_seconds: 4 },
    reconciledAt: Date.now(),
  });
  spend.recordSpend(mmLaterKnown, 0.4, { kind: "seconds", value: 4 }, "later confirmed usage", { evidenceState: "usage_calculated" });

  const a = await analytics();
  assert.equal(a.production.confirmedMicroUsd, 580_000, "0.18 retained + 0.40 later usage, each exactly once");
  assert.equal(a.production.unknownMicroUsd, 0);
  assert.equal(a.production.reservedMicroUsd, 0, "the released reservation is not resurrected either");
  const light = (await call("GET", "/api/spend?view=summary")).body;
  assert.equal(light.overall.spentUsd, 0.58);
  assert.equal(light.budget.minimaxSettledUsd, 0.58);

  // Reads never mutate money rows, reservations or the audit trail.
  const readLedger = ledgerSnapshot();
  const a2 = await analytics();
  await call("GET", "/api/spend?view=summary");
  assert.deepEqual(ledgerSnapshot(), readLedger);
  assert.equal(eventsCount(), eventsBefore);
  assert.deepEqual(a2.production, a.production);
  assert.equal(ledgerBefore.usd + 0.4, readLedger.usd, "only the explicit later charge added money");
});
