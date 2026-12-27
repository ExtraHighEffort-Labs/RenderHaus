// Focused regression: the lightweight/legacy spend summary must derive recorded spend from the
// same authoritative evidence split as the I09 analytics (spec §5.1, §8.3). A ready voice whose
// only money is a request-estimate display `actualUsd` with an open reservation and no ledger
// row is exposure, never spent; a partial ledger row counts once; task+ledger never double-add;
// known zero stays zero; the legacy ledger baseline is retained un-repriced and stays labeled.
// Covers GET /api/spend?view=summary vs the default/full response and the real MCP
// spend_summary tool, >1000-row completeness, and proof that reads mutate nothing.
// Isolated synthetic temp data, $0, no provider network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-spend-evidence-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

globalThis.fetch = (async () => {
  throw new Error("network disabled in spend-summary-evidence tests");
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const jobs = await import("../src/core/jobs.js");
const prov = await import("../src/core/provenance.js");
const spend = await import("../src/core/spend.js");
const settings = await import("../src/core/settings.js");
const secrets = await import("../src/core/secrets.js");

const db = getDb();
const DAY = Date.UTC(2026, 0, 15, 12, 0, 0);
const H = { host: "127.0.0.1:4310", "x-h3-studio": "1", "content-type": "application/json" };
const json = async <T = any>(p: string): Promise<{ status: number; body: T }> => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4310${p}`, { method: "GET", headers: H }));
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : ({} as T) };
};

function makeJob(opts: {
  provider: "minimax" | "elevenlabs";
  kind: jobs.JobKind;
  lane: jobs.Lane;
  actualUsd: number | null;
  estimateUsd: number;
  units: { kind: "seconds" | "characters"; value: number };
  actual?: Record<string, unknown> | null;
  at: number;
}): jobs.Job {
  const job = jobs.createJob({
    provider: opts.provider,
    kind: opts.kind,
    lane: opts.lane,
    label: `${opts.kind} evidence fixture`,
    params: opts.provider === "elevenlabs" ? { text: "fixture line", characters: opts.units.value, voiceId: "voice-1", modelId: "eleven_v4" } : { duration: 5 },
    estimate: { provider: opts.provider, totalUsd: opts.estimateUsd, lines: [], units: opts.units, notes: [] },
    parentId: null,
    episodeId: null,
    slotId: null,
    source: "dashboard",
  });
  jobs.patchJob(
    job.id,
    {
      status: "succeeded",
      completedAt: opts.at,
      outputs: [],
      actualUsd: opts.actualUsd,
      actual: opts.actual ?? null,
    },
    "spend evidence fixture",
  );
  db.prepare("UPDATE jobs SET created_at = ? WHERE id = ?").run(opts.at, job.id);
  return jobs.getJob(job.id)!;
}

// ---------------------------------------------------------------- evidence fixtures

// 1. Ready voice, missing matching history: terminal request_estimate attempt with no calculated
//    amount, an open reservation, a provisional display actualUsd, and NO ledger row — exactly
//    the production path that used to be promoted to spentUsd.
const provisionalVoice = makeJob({
  provider: "elevenlabs",
  kind: "el_tts",
  lane: "voice",
  actualUsd: 0.0077,
  estimateUsd: 0.0077,
  units: { kind: "characters", value: 77 },
  at: DAY + 1_000,
  actual: { provider: "elevenlabs", totalUsd: 0.0077, lines: [], units: { kind: "characters", value: 77 }, evidence: "request_estimate", provisional: true },
});
prov.recordProviderTaskCost({
  jobId: provisionalVoice.id,
  segmentIndex: 1,
  attemptIndex: 1,
  operation: "voice",
  state: "terminal",
  evidence: "request_estimate",
  reportedUsage: { characters: 77, credits: null, source: "script estimate" },
});
prov.createBudgetReservation({ jobId: provisionalVoice.id, quoteMicroUsd: 7_700, inputCharacters: 77, reason: "voice quote" });

// 2. Partial video settlement: known ledger portion $0.50 (evidence partial), display
//    actualUsd $1.20, $0.70 of the reservation still held.
const partialVideo = makeJob({
  provider: "minimax",
  kind: "h3_generate",
  lane: "generate",
  actualUsd: 1.2,
  estimateUsd: 1.2,
  units: { kind: "seconds", value: 12 },
  at: DAY + 2_000,
  actual: { provider: "minimax", totalUsd: 1.2, lines: [], units: { kind: "seconds", value: 12 }, evidence: "partial", provisional: true },
});
spend.recordSpend(partialVideo, 0.5, { kind: "seconds", value: 5 }, "partial fixture: confirmed portion only", { evidenceState: "partial" });
prov.createBudgetReservation({ jobId: partialVideo.id, quoteMicroUsd: 1_200_000, reason: "video quote" });
prov.adjustBudgetReservation(partialVideo.id, { remainingMicroUsd: 700_000, reason: "unresolved segments remain reserved" });

// 3. Confirmed video: usage task row $0.30 AND the same ledger row $0.30 while the display
//    actualUsd says $0.50 — the confirmed evidence is used once, never task+ledger, never display.
const confirmedVideo = makeJob({
  provider: "minimax",
  kind: "h3_generate",
  lane: "generate",
  actualUsd: 0.5,
  estimateUsd: 0.5,
  units: { kind: "seconds", value: 5 },
  at: DAY + 3_000,
});
prov.recordProviderTaskCost({
  jobId: confirmedVideo.id,
  segmentIndex: 1,
  attemptIndex: 1,
  operation: "generate",
  state: "terminal",
  evidence: "usage",
  calculatedMicroUsd: 300_000,
  reportedUsage: { output_seconds: 5 },
});
spend.recordSpend(confirmedVideo, 0.3, { kind: "seconds", value: 5 }, "confirmed fixture", { evidenceState: "usage_calculated" });

// 4. Known zero: confirmed-zero usage and ledger — must stay a stable $0, not promoted or lost.
const knownZero = makeJob({
  provider: "minimax",
  kind: "h3_generate",
  lane: "generate",
  actualUsd: 0,
  estimateUsd: 0.4,
  units: { kind: "seconds", value: 4 },
  at: DAY + 4_000,
});
prov.recordProviderTaskCost({ jobId: knownZero.id, segmentIndex: 1, attemptIndex: 1, operation: "generate", state: "terminal", evidence: "confirmed_zero", calculatedMicroUsd: 0 });
spend.recordSpend(knownZero, 0, { kind: "seconds", value: 4 }, "zero fixture", { evidenceState: "confirmed_zero" });

// 5. Legacy baseline: recorded ledger $0.42 with legacy_unverified evidence, estimate $0.90 —
//    the recorded amount is retained without today's repricing and stays labeled legacy.
const legacyJob = makeJob({
  provider: "minimax",
  kind: "h3_generate",
  lane: "generate",
  actualUsd: 0.42,
  estimateUsd: 0.9,
  units: { kind: "seconds", value: 6 },
  at: DAY + 5_000,
});
spend.recordSpend(legacyJob, 0.42, { kind: "seconds", value: 6 }, "legacy fixture", { evidenceState: "legacy_unverified" });

// >1000 rows of legacy ledger history must stay complete in the summary buckets.
const BULK_COUNT = 1005;
{
  const estimateJson = JSON.stringify({ provider: "minimax", totalUsd: 0.01, lines: [], units: { kind: "seconds", value: 1 }, notes: [] });
  const insJob = db.prepare(
    `INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, actual, actual_usd, outputs, source, attempts, next_run_at, created_at, submitted_at, completed_at, updated_at)
     VALUES (?, 'minimax', 'h3_recast', 'recast', ?, 'succeeded', '{}', ?, 0.01, NULL, 0.01, '[]', 'dashboard', 1, 0, ?, ?, ?, ?)`,
  );
  const insLedger = db.prepare(
    `INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, evidence_state)
     VALUES (?, 'minimax', 0.01, 'seconds', 1, 'Bulk legacy fixture', ?, 'legacy_unverified')`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let i = 0; i < BULK_COUNT; i++) {
      const id = `h3_sse_bulk_${String(i).padStart(4, "0")}`;
      const at = DAY + 10_000 + i * 1000;
      insJob.run(id, `Bulk recast ${i}`, estimateJson, at, at, at, at);
      insLedger.run(id, at);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const snapshot = () => ({
  settings: settings.getSettings(),
  keys: secrets.allKeyStatus(),
  jobs: db.prepare("SELECT COUNT(*) n, COALESCE(SUM(actual_usd),0) usd FROM jobs").get(),
  ledger: db.prepare("SELECT COUNT(*) n, COALESCE(SUM(amount_usd),0) usd FROM ledger").get(),
  tasks: db.prepare("SELECT COUNT(*) n, COALESCE(SUM(calculated_microusd),0) micro FROM provider_task_costs").get(),
  reservations: db.prepare("SELECT COUNT(*) n, COALESCE(SUM(remaining_microusd),0) micro FROM budget_reservations").get(),
});
const before = snapshot();

const children: import("node:child_process").ChildProcess[] = [];
after(() => children.forEach((c) => c.kill()));

// Recorded money in this fixture: partial 0.50 + confirmed 0.30 + known zero 0 + legacy 0.42
// + bulk 1005 × 0.01. The provisional 0.0077 voice display value is never spent.
const RECORDED_MICRO = 500_000 + 300_000 + 0 + 420_000 + BULK_COUNT * 10_000;
const RECORDED_USD = RECORDED_MICRO / 1_000_000;

test("light summary spends only recorded evidence; provisional voice stays held, not spent", async () => {
  const r = await json<{ overall: any; byProvider: any; daily: any[]; unresolved: any[]; unresolvedTotal: number; budget: any }>("/api/spend?view=summary");
  assert.equal(r.status, 200);
  assert.equal(r.body.overall.spentUsd, RECORDED_USD);
  assert.equal(r.body.byProvider.elevenlabs.spentUsd, 0, "request-estimate display actualUsd must not become elevenlabs spentUsd");
  assert.equal(r.body.byProvider.minimax.spentUsd, RECORDED_USD);
  assert.equal(r.body.byProvider.elevenlabs.pendingUsd, 0.0077, "held reservation is shown separately as pending");
  assert.equal(r.body.byProvider.minimax.pendingUsd, 0.7);
  assert.equal(r.body.budget.minimaxSettledUsd, 1.22, "budget includes only this month; bulk historical rows remain in all-time totals");
  assert.equal(r.body.budget.minimaxInFlightUsd, 0.7);
  const elDaily = r.body.daily.find((d: any) => d.provider === "elevenlabs");
  assert.equal(elDaily?.usd, 0, "daily series must not promote the provisional voice either");
  assert.equal(r.body.daily.find((d: any) => d.provider === "minimax")?.usd, RECORDED_USD);
  assert.equal(r.body.unresolvedTotal, 2);
  const held = r.body.unresolved.find((u: any) => u.jobId === provisionalVoice.id);
  assert.equal(held?.reservedUsd, 0.0077);
  assert.equal(held?.reason, "Reservation held — provider outcome unresolved");
});

test("view=summary and the default/full response agree; analytics split remains intact", async () => {
  const light = await json<{ overall: any; byProvider: any }>("/api/spend?view=summary");
  const full = await json<{ overall: any; byProvider: any; analytics: any }>("/api/spend");
  assert.equal(light.status, 200);
  assert.equal(full.status, 200);
  assert.equal(full.body.overall.spentUsd, RECORDED_USD);
  assert.ok(Math.abs(full.body.overall.spentUsd - full.body.analytics.production.confirmedUsd) < 1e-9, "summary spent and analytics confirmed must not disagree");
  assert.deepEqual(light.body.overall, full.body.overall);
  assert.deepEqual(light.body.byProvider, full.body.byProvider);
  assert.equal(full.body.analytics.production.confirmedMicroUsd, RECORDED_MICRO);
  assert.equal(full.body.analytics.production.reservedMicroUsd, 707_700, "0.70 video remainder + 0.0077 voice reservation");
  assert.equal(full.body.analytics.production.provisionalMicroUsd, 0);
  assert.equal(full.body.analytics.voice.confirmedUsd, 0);
  assert.equal(full.body.analytics.production.legacyBaselineMicroUsd, 420_000 + BULK_COUNT * 10_000);
  assert.equal(full.body.analytics.completeness.counts.legacyJobs, 1 + BULK_COUNT, "legacy rows stay labeled through the existing legacy fields");
});

test("partial ledger counts once; confirmed evidence is used once even when actualUsd differs", async () => {
  const r = await json<{ overall: any; byProvider: any; settledJobs: number; jobsTotal: number; analytics: any }>("/api/spend?lane=generate");
  assert.equal(r.status, 200);
  assert.equal(r.body.jobsTotal, 4);
  assert.equal(r.body.overall.spentUsd, 1.22, "0.50 known portion once + 0.30 confirmed once + 0 known zero + 0.42 legacy; not the 1.20 display, not +0.70 held");
  assert.equal(r.body.byProvider.minimax.pendingUsd, 0.7);
  assert.equal(r.body.settledJobs, 4, "count fields keep their actual-based meaning");
  assert.equal(r.body.analytics.production.confirmedMicroUsd, 1_220_000);
});

test("provisional voice is excluded under filters too; known zero is stable across repeated reads", async () => {
  const voice = await json<{ overall: any; byProvider: any; daily: any[] }>("/api/spend?lane=voice");
  assert.equal(voice.body.overall.spentUsd, 0);
  assert.equal(voice.body.overall.jobs, 1);
  assert.equal(voice.body.byProvider.elevenlabs.pendingUsd, 0.0077);
  assert.equal(voice.body.daily.find((d: any) => d.provider === "elevenlabs")?.usd, 0);
  const first = spend.spendSummary({});
  const second = spend.spendSummary({});
  assert.deepEqual(first.overall, second.overall);
  assert.deepEqual(first.byProvider, second.byProvider);
  assert.equal(first.overall.spentUsd, RECORDED_USD);
});

test(">1000 rows stay complete in the summary while the diagnostic array stays bounded", async () => {
  const r = await json<{ overall: any; jobs: unknown[]; jobsTotal: number; jobsTruncated: boolean; analytics: any }>("/api/spend?lane=recast");
  assert.equal(r.status, 200);
  assert.equal(r.body.jobsTotal, BULK_COUNT);
  assert.equal(r.body.jobs.length, 1000);
  assert.equal(r.body.jobsTruncated, true);
  assert.equal(r.body.overall.spentUsd, 10.05);
  assert.equal(r.body.analytics.production.confirmedMicroUsd, BULK_COUNT * 10_000);
  assert.equal(Math.round(r.body.overall.spentUsd * 1_000_000), r.body.analytics.production.confirmedMicroUsd);
});

test("MCP spend_summary promotes no provisional money and reads mutate nothing", async () => {
  const entry = path.resolve("dist/mcp/index.js");
  assert.ok(fs.existsSync(entry), "run npm run build first");
  const client = new Client({ name: "spend-evidence-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...(process.env as Record<string, string>), H3_STUDIO_DATA_DIR: DATA }, stderr: "ignore" }));
  try {
    const r = await client.callTool({ name: "spend_summary", arguments: {} });
    assert.equal(r.isError, undefined);
    const out = JSON.parse((r.content as any)[0].text as string);
    assert.equal(out.overall.spentUsd, RECORDED_USD);
    assert.equal(out.by_provider.elevenlabs.spentUsd, 0);
    assert.ok(Math.abs(out.overall.spentUsd - out.analytics.production.confirmedUsd) < 1e-9);
    assert.equal(out.analytics.voice.confirmedUsd, 0);
    assert.equal(out.unresolved_total, 2);
  } finally {
    await client.close();
  }
  assert.deepEqual(snapshot(), before, "spend summary reads (HTTP, service and MCP) must not mutate keys, caps, flags, money rows or reservations");
});
