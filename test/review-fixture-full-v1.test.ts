// Focused end-to-end contract for the opt-in full-v1 review fixture (I12 review extension).
//
// This test spawns the REAL fixture script in its own process against its own temp/loopback
// instance, then drives the real integrated HTTP routes. It never imports the app into this
// process, never opens a provider socket, and never touches the parent review fixture.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { FULL_V1_HISTORY_ROWS, fullV1Requested } from "../scripts/review-fixture.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_MM_REFUSAL = "unverifiable_content";

type ApiResult = { status: number; body: any; text: string };
type Lease = any;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function inside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function startFixture(): Promise<{ child: ChildProcessWithoutNullStreams; lease: Lease; logs: () => string }> {
  const env = { ...process.env };
  delete env.H3_STUDIO_DATA_DIR;
  delete env.H3_STUDIO_PUBLIC_URL;
  delete env.H3_STUDIO_HOSTS;
  delete env.H3_REVIEW_FIXTURE_SEED_ONLY;

  const child = spawn(process.execPath, ["--import", "tsx", "scripts/review-fixture.ts", "--full-v1"], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: string) => (stdout += d));
  child.stderr.on("data", (d: string) => (stderr += d));

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`full-v1 fixture did not publish a lease within 240 s.\nSTDOUT:\n${stdout.slice(-4000)}\nSTDERR:\n${stderr.slice(-4000)}`));
    }, 240_000);
    const poll = setInterval(() => {
      const marker = "[review-fixture] LEASE ";
      const at = stdout.indexOf(marker);
      if (at < 0) return;
      const nl = stdout.indexOf("\n", at);
      if (nl < 0) return;
      clearInterval(poll);
      clearTimeout(timer);
      try {
        const lease = JSON.parse(stdout.slice(at + marker.length, nl).trim());
        resolve({ child, lease, logs: () => `STDOUT:\n${stdout}\nSTDERR:\n${stderr.slice(-6000)}` });
      } catch (e) {
        reject(new Error(`could not parse the fixture lease: ${(e as Error).message}\n${stdout.slice(-2000)}`));
      }
    }, 100);
    child.once("exit", (code, signal) => {
      if (stdout.includes("[review-fixture] LEASE ")) return;
      clearInterval(poll);
      clearTimeout(timer);
      reject(
        new Error(
          `full-v1 fixture exited before serving (code ${code}, signal ${signal}).\nSTDOUT:\n${stdout.slice(-4000)}\nSTDERR:\n${stderr.slice(-4000)}`,
        ),
      );
    });
  });
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    child.kill();
  } catch {
    /* already gone */
  }
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    await Promise.race([exited, sleep(5000)]);
  }
}

test("full-v1 is strictly opt-in; the default review mode is unchanged", () => {
  assert.equal(fullV1Requested([]), false);
  assert.equal(fullV1Requested(["--data-dir", "x"]), false);
  assert.equal(fullV1Requested(["--full-v1"]), true);
  assert.equal(FULL_V1_HISTORY_ROWS, 1005);
});

test("full-v1 fixture: caps, closed network, two genuine unresolved submissions, 1,005 history rows, read-only voice recovery", { timeout: 300_000 }, async () => {
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "dist", "web", "index.html")), "run `npm run build:web` before the full-v1 fixture test");

  let child: ChildProcessWithoutNullStreams | null = null;
  let lease: Lease | null = null;
  let logs = () => "";
  let db: DatabaseSync | null = null;

  try {
    ({ child, lease, logs } = await startFixture());
    assert.ok(child.pid, "the fixture has its own process");
    assert.equal(lease.pid, child.pid, "the lease belongs to the test-owned child, not another fixture");
    assert.ok(logs().includes("$0.3200 held"), "the seeded MiniMax hold is logged in real USD ($0.32), not divided a second time");
    assert.match(lease.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(lease.host, "127.0.0.1");
    assert.ok(lease.port > 0);

    // ---- isolation --------------------------------------------------------
    assert.equal(lease.isolated, true);
    assert.ok(inside(os.tmpdir(), lease.tempRoot), `${lease.tempRoot} is inside os.tmpdir()`);
    assert.ok(inside(lease.tempRoot, lease.dataDir), "data dir is inside this child's temp root");
    assert.ok(inside(lease.tempRoot, lease.mediaCacheDir), "mock media is inside this child's temp root");
    assert.notEqual(path.resolve(lease.dataDir), path.resolve(REPO_ROOT, "data"));

    // ---- closed network ---------------------------------------------------
    assert.equal(lease.network.unmockedUrlPolicy, "throw");
    assert.equal(lease.network.realFetchRestoredOnExit, true);
    assert.deepEqual(lease.network.unmockedProbe, { refused: true, errorName: "UnmockedNetworkError" });
    assert.deepEqual(Object.values(lease.network.hosts).sort(), ["api.elevenlabs.io", "api.minimax.io", "cdn.h3-review-fixture.invalid"]);
    assert.doesNotMatch(JSON.stringify(lease), /authorization|bearer|xi-api-key|api[_-]?key|token=|signature=/i);

    const base = lease.url as string;
    const api = async (method: string, p: string, body?: unknown): Promise<ApiResult> => {
      const res = await fetch(base + p, {
        method,
        headers: { "x-h3-studio": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      return { status: res.status, body: parsed, text };
    };

    const status = await api("GET", "/api/status");
    assert.equal(status.status, 200, logs());
    assert.equal(status.body.featureFlags, undefined, "the studio has no feature flags");
    assert.equal(status.body.dataDir, lease.dataDir);
    assert.deepEqual(status.body.settings.budget, {
      enabled: true,
      minimaxUsd: 5,
      elevenlabsChars: 10_000,
      providerCapsUsd: { runway: 15, kling: 15, google: 15, xai: 15, luma: 15, openai: 15, bfl: 15, fal: 15 },
    });

    const liveLease = await api("GET", "/__fixture/lease");
    assert.equal(liveLease.status, 200);
    assert.equal(liveLease.body.live, true);
    assert.equal(liveLease.body.readOnly, true);
    assert.equal(liveLease.body.mode, "isolated mock provider + full-v1 review seed (no real network)");
    assert.deepEqual(liveLease.body.startupMockCounters, lease.modelMockCounters, "startup counters stay separate from live counters");

    const seeded = liveLease.body.seeded.fullV1;
    assert.ok(seeded, "full-v1 seed summary is present");
    assert.equal(seeded.mode, "full-v1");
    assert.deepEqual(seeded.caps, { minimaxUsd: 5, elevenlabsChars: 10_000 });
    assert.equal(seeded.fabricatedLedger, false);

    // The lease is an allowlist: no script bodies, auth headers or signed CDN URLs.
    assert.ok(!JSON.stringify(liveLease.body).includes("This line was submitted once."), "the voice script never appears in the lease");
    assert.ok(!JSON.stringify(liveLease.body).includes(seeded.unresolved.minimax.remoteTaskId + ".mp4"), "no signed/CDN media URL in the lease");

    db = new DatabaseSync(path.join(lease.dataDir, "studio.sqlite"), { readOnly: true });
    const one = <T = any>(sql: string, ...args: (string | number | null)[]): T => db!.prepare(sql).get(...args) as T;
    const all = <T = any>(sql: string, ...args: (string | number | null)[]): T[] => db!.prepare(sql).all(...args) as T[];

    // ---- idle check contract: status=active + total survives 1,005 backdated history rows
    const activeProbe = await api("GET", "/api/jobs?status=active&limit=100");
    assert.equal(activeProbe.status, 200, "the fixture's own idle check stays inside the server page cap");
    assert.equal(activeProbe.body.total, 0, "total counts the whole filtered set: nothing active can hide behind a page");
    assert.ok(activeProbe.body.jobs.length === 0);

    // ---- both unresolved submissions are real service/runner outcomes -
    const mm = seeded.unresolved.minimax;
    const el = seeded.unresolved.elevenlabs;
    for (const row of [mm, el]) {
      const job = one<any>("SELECT * FROM jobs WHERE id = ?", row.jobId);
      assert.ok(job, `${row.jobId} exists`);
      assert.equal(job.status, "failed");
      assert.match(job.error, /SUBMISSION_UNKNOWN/);
      assert.equal(job.provider_task_id, null, "the local job has no confirmed task ID");
      assert.equal(one<any>("SELECT COUNT(*) n FROM ledger WHERE job_id = ?", row.jobId).n, 0, "no fabricated/confirmed ledger row");
      assert.equal(one<any>("SELECT COUNT(*) n FROM provider_task_costs WHERE job_id = ? AND state = 'unknown' AND evidence = 'unknown'", row.jobId).n, 1);
      const reservation = one<any>("SELECT * FROM budget_reservations WHERE job_id = ?", row.jobId);
      assert.ok(reservation, "the budget reservation exists");
      assert.equal(reservation.state, "open");
      assert.ok(reservation.remaining_microusd > 0, "the unresolved monetary remainder stays held");
      assert.equal(row.knownChargeUsd, 0);
    }

    // MiniMax: the fake remote task exists and is exposed, but is NOT attached locally.
    assert.match(mm.remoteTaskId, /^mmtask_[0-9a-f]+$/);
    assert.equal(one<any>("SELECT COUNT(*) n FROM provider_task_costs WHERE provider_task_id = ?", mm.remoteTaskId).n, 0);
    assert.equal(one<any>("SELECT COUNT(*) n FROM jobs WHERE provider_task_id = ?", mm.remoteTaskId).n, 0);
    assert.deepEqual(mm.providerCalls, { "minimax.create": 1 }, "exactly one ambiguous MiniMax submission call");

    // ElevenLabs: the official history item exists; frozen I07 evidence + held raw characters.
    assert.match(el.historyItemId, /^histfix_\d+$/);
    assert.match(el.requestId, /^reqfix_[0-9a-f]+$/);
    assert.equal(el.rawCharacters, el.heldCharacters);
    assert.ok(el.rawCharacters > 0);
    assert.deepEqual(el.voiceSettings, { stability: 0.42, similarity_boost: 0.71 });
    assert.equal(el.modelId, "eleven_flash_v2_5");
    assert.equal(el.rateVersion, "elevenlabs-api-list-2026-10-24");
    assert.equal(el.characterState, "reserved");
    assert.equal(el.reservationState, "open");
    assert.deepEqual(el.providerCalls, { "elevenlabs.tts": 1 }, "exactly one ambiguous TTS submission call");
    const heldBefore = el.heldCharacters;

    // ---- 1,005 explicitly fictional history-only rows --------------------
    const historyRows = all<any>("SELECT id, label, status, verdict, outputs, actual_usd, created_at FROM jobs WHERE label LIKE 'FICTIONAL SAMPLE %'");
    assert.equal(historyRows.length, FULL_V1_HISTORY_ROWS);
    assert.ok(historyRows.every((r) => r.status === "canceled"), "all history-only rows are canceled");
    assert.ok(historyRows.every((r) => r.verdict === null), "no fake kept/killed verdict");
    assert.ok(historyRows.every((r) => r.outputs === "[]"), "no fabricated output");
    assert.ok(historyRows.every((r) => r.actual_usd === null), "no fabricated charge");
    assert.ok(historyRows.every((r) => /^FICTIONAL SAMPLE \d{4}\/1005 — legacy canceled \(history only\)$/.test(r.label)), "labels identify the samples");

    const demoIds = [lease.seeded.library.keptVideoJobId, lease.seeded.library.killedVideoJobId, lease.seeded.library.recastJobId, lease.seeded.slots[0].voiceJobId, lease.seeded.slots[1].voiceJobId];
    const oldestDemo = Math.min(...demoIds.map((id: string) => one<{ created_at: number }>("SELECT created_at FROM jobs WHERE id = ?", id).created_at));
    const newestSample = Math.max(...historyRows.map((r) => r.created_at));
    assert.ok(newestSample < oldestDemo, "every fictional history row is older than the playable demo takes");
    assert.equal(seeded.historyOnly.createdBeforeDemoJobs, true);
    assert.deepEqual(seeded.historyOnly.providerCallsDuringSeeding, {}, "history-only seeding made zero provider calls");

    const placeholders = historyRows.map(() => "?").join(",");
    const ids = historyRows.map((r) => r.id);
    assert.equal(one<any>(`SELECT COUNT(*) n FROM ledger WHERE job_id IN (${placeholders})`, ...ids).n, 0, "history-only rows have no ledger");
    assert.equal(one<any>(`SELECT COUNT(*) n FROM budget_reservations WHERE job_id IN (${placeholders})`, ...ids).n, 0, "history-only rows have no reservation");
    assert.equal(one<any>(`SELECT COUNT(*) n FROM provider_task_costs WHERE job_id IN (${placeholders})`, ...ids).n, 0, "history-only rows have no provider task");
    for (const row of historyRows.slice(0, 12)) {
      assert.equal(fs.existsSync(path.join(lease.dataDir, "jobs", row.id)), false, `no media directory for fictional sample ${row.id}`);
    }

    // ---- MiniMax read-only reconcile: metadata proves, original content does not
    const mmReconcile = await api("POST", `/api/jobs/${mm.jobId}/reconcile`, { providerTaskId: mm.remoteTaskId });
    assert.equal(mmReconcile.status, 200, mmReconcile.text);
    assert.equal(mmReconcile.body.result.outcome, EXPECTED_MM_REFUSAL);
    assert.equal(mmReconcile.body.result.matched, false);
    assert.equal(mmReconcile.body.result.evidence.model.verified, true);
    assert.equal(mmReconcile.body.result.evidence.taskType.verified, true);
    assert.equal(mmReconcile.body.result.evidence.creationWindow.verified, true);
    assert.equal(mmReconcile.body.result.evidence.duration.verified, true);
    assert.equal(mmReconcile.body.result.evidence.content.verified, false);
    assert.match(mmReconcile.body.result.reason, /content cannot be proven|original content/i);
    assert.doesNotMatch(mmReconcile.text, /cdn\.h3-review-fixture|Bearer|fixture-key/i);

    assert.equal(one<any>("SELECT COUNT(*) n FROM ledger WHERE job_id = ?", mm.jobId).n, 0, "nothing became a ledger charge");
    assert.equal(one<any>("SELECT * FROM budget_reservations WHERE job_id = ?", mm.jobId).state, "open");
    assert.equal(Number(one<any>("SELECT remaining_microusd FROM budget_reservations WHERE job_id = ?", mm.jobId).remaining_microusd), Math.round(mm.reservedUsd * 1_000_000));
    assert.equal(one<any>("SELECT provider_task_id FROM jobs WHERE id = ?", mm.jobId).provider_task_id, null, "nothing was attached");

    // ---- ElevenLabs read-only recovery: existing history audio, zero new TTS
    const countersBefore = (await api("GET", "/__fixture/lease")).body.modelMockCounters as Record<string, number>;
    const elReconcile = await api("POST", `/api/jobs/${el.jobId}/reconcile`, { providerTaskId: el.historyItemId });
    assert.equal(elReconcile.status, 200, elReconcile.text);
    assert.equal(elReconcile.body.result.outcome, "recovered");
    assert.equal(elReconcile.body.result.matched, true);
    assert.equal(elReconcile.body.result.evidence.content.verified, true);
    assert.equal(elReconcile.body.result.evidence.content.historyItemId, el.historyItemId);
    assert.equal(elReconcile.body.result.evidence.usage.characters, el.rawCharacters);
    assert.equal(elReconcile.body.result.evidence.usage.rateVersion, el.rateVersion);
    const expectedListMicroUsd = Math.ceil((el.rawCharacters * 40_000) / 1000);
    assert.equal(elReconcile.body.result.evidence.usage.listCostMicroUsd, expectedListMicroUsd);
    assert.equal(elReconcile.body.result.evidence.usage.reportedCredits !== undefined, true);

    const countersAfter = (await api("GET", "/__fixture/lease")).body.modelMockCounters as Record<string, number>;
    assert.equal(countersAfter["elevenlabs.tts"] ?? 0, countersBefore["elevenlabs.tts"] ?? 0, "recovery made no new TTS request");
    assert.equal(countersAfter["elevenlabs.history_audio"] ?? 0, (countersBefore["elevenlabs.history_audio"] ?? 0) + 1, "recovery downloaded the mock history audio");

    const recovered = (await api("GET", `/api/jobs/${el.jobId}`)).body.job;
    assert.equal(recovered.status, "succeeded");
    const recoveredRow = one<any>("SELECT provider_meta, actual, actual_usd, outputs FROM jobs WHERE id = ?", el.jobId);
    const providerMeta = JSON.parse(recoveredRow.provider_meta);
    assert.equal(providerMeta.recoveredReadOnly, true);
    assert.equal(providerMeta.pricingBasis, "captured_list");
    assert.equal(providerMeta.rateVersion, el.rateVersion);
    assert.equal(providerMeta.historyItemId, el.historyItemId);
    assert.equal(providerMeta.characters, el.rawCharacters);
    assert.equal(recovered.outputs.length, 1);
    assert.equal(recovered.outputs[0].name, "voice.mp3");
    assert.ok(fs.existsSync(recovered.outputs[0].path), "the recovered audio file exists in this child's temp job dir");
    assert.ok(fs.statSync(recovered.outputs[0].path).size > 0);
    assert.ok(inside(lease.dataDir, recovered.outputs[0].path), "recovered audio stays in the fixture data dir");

    assert.equal(one<any>("SELECT COUNT(*) n FROM ledger WHERE job_id = ?", el.jobId).n, 1, "recovery settled exactly one captured-list ledger row");
    assert.ok(one<any>("SELECT amount_usd FROM ledger WHERE job_id = ?", el.jobId).amount_usd > 0);
    assert.equal(one<any>("SELECT state FROM budget_reservations WHERE job_id = ?", el.jobId).state, "released");
    assert.equal(one<any>("SELECT state FROM provider_task_costs WHERE job_id = ?", el.jobId).state, "terminal");
    assert.equal(one<any>("SELECT evidence FROM provider_task_costs WHERE job_id = ?", el.jobId).evidence, "usage");
    assert.equal(seeded.unresolved.elevenlabs.heldCharacters, heldBefore, "the startup seed summary is not rewritten by recovery");

    const unresolvedNow = (await api("GET", "/api/reconciliation/unresolved")).body.jobs as any[];
    assert.ok(unresolvedNow.some((j) => j.jobId === mm.jobId), "MiniMax remains unresolved (manual closure is an explicit later action)");
    assert.ok(!unresolvedNow.some((j) => j.jobId === el.jobId), "the verified voice recovery resolved its own item");
    assert.equal(unresolvedNow.find((j) => j.jobId === mm.jobId).manualZero, null, "the seed never applied an operator closure");
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
    if (child) await stopChild(child);
    if (lease?.tempRoot && inside(os.tmpdir(), lease.tempRoot)) {
      try {
        fs.rmSync(lease.tempRoot, { recursive: true, force: true });
      } catch {
        /* the fixture never writes outside its temp root */
      }
    }
  }
});
