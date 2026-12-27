import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-runner-drain-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const jobs = await import("../src/core/jobs.js");
const runner = await import("../src/core/runner.js");
const secrets = await import("../src/core/secrets.js");
const provenance = await import("../src/core/provenance.js");
const db = await import("../src/core/db.js");

const originalFetch = globalThis.fetch;
secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
const generation = secrets.currentConnectionGeneration("elevenlabs");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for runner");
    await sleep(10);
  }
}
function seed() {
  const job = jobs.createJob({
    provider: "elevenlabs", kind: "el_tts", lane: "voice", source: "dashboard",
    params: { voiceId: "test", modelId: "eleven_v4", text: "hello", characters: 5, providerConnectionGeneration: generation },
    estimate: { totalUsd: 1, currency: "USD", lines: [], units: { kind: "characters", value: 5 } } as any,
  });
  provenance.createBudgetReservation({ jobId: job.id, quoteMicroUsd: 1_000_000, inputCharacters: 5 });
  return job;
}
function rejection() {
  return new Response(JSON.stringify({ detail: { code: "bad_request", message: "rejected" } }), { status: 400 });
}
function lease(id: string) {
  return db.getDb().prepare("SELECT lease_owner, lease_until FROM jobs WHERE id = ?").get(id) as { lease_owner: string | null; lease_until: number | null };
}

after(async () => {
  await runner.stopRunnerAndDrain();
  globalThis.fetch = originalFetch;
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("drain cancels pending kicks, waits for active work and lease release, and permits restart", async () => {
  runner.stopRunner();
  runner.startRunner(60_000); // initial tick has no work
  runner.kickRunner();
  const first = seed();
  await runner.stopRunnerAndDrain();
  await sleep(120);
  assert.equal(jobs.getJob(first.id)?.status, "queued", "a kick scheduled before stop cannot claim work");
  assert.equal(lease(first.id).lease_owner, null);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  globalThis.fetch = (async () => { calls++; await gate; return rejection(); }) as typeof fetch;
  runner.startRunner(60_000);
  await until(() => calls === 1);
  assert.equal(jobs.getJob(first.id)?.status, "submitting");
  let drained = false;
  const draining = runner.stopRunnerAndDrain().then(() => { drained = true; });
  const next = seed();
  runner.kickRunner();
  await sleep(120);
  assert.equal(drained, false, "in-flight request keeps drain pending");
  assert.equal(jobs.getJob(next.id)?.status, "queued", "new kicks while draining cannot claim jobs");
  release();
  await draining;
  assert.equal(jobs.getJob(first.id)?.status, "failed");
  assert.equal(lease(first.id).lease_owner, null, "drain resolves after lease release");
  assert.equal(provenance.getBudgetReservation(first.id)?.state, "released");

  runner.startRunner(60_000);
  await until(() => jobs.getJob(next.id)?.status === "failed");
  await runner.stopRunnerAndDrain();
  assert.equal(calls, 2, "start resumes claiming after a drain");
});

test("heartbeat renews a long request and a replaced lease fences its late response", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  globalThis.fetch = (async () => { calls++; await gate; return rejection(); }) as typeof fetch;
  const realSetInterval = globalThis.setInterval;
  let heartbeat: (() => void) | undefined;
  globalThis.setInterval = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms === 200_000) heartbeat = () => fn(...args);
    return realSetInterval(fn, ms, ...args);
  }) as typeof setInterval;
  try {
    const job = seed();
    runner.startRunner(60_000);
    await until(() => calls === 1 && heartbeat !== undefined);
    const owner = lease(job.id).lease_owner;
    assert.ok(owner);
    db.getDb().prepare("UPDATE jobs SET lease_until = ? WHERE id = ?").run(Date.now() + 1000, job.id);
    heartbeat!();
    assert.ok(lease(job.id).lease_until! > Date.now() + 500_000, "heartbeat extends an active lease");
    db.getDb().prepare("UPDATE jobs SET lease_owner = ?, lease_until = ? WHERE id = ?").run("replacement", Date.now() + 60_000, job.id);
    heartbeat!();
    const draining = runner.stopRunnerAndDrain();
    release();
    await draining;
    assert.equal(jobs.getJob(job.id)?.status, "submitting", "stale worker cannot classify the response");
    assert.equal(provenance.getProviderTaskCosts(job.id)[0]?.state, "submitting");
    assert.equal(provenance.getBudgetReservation(job.id)?.state, "open");
    assert.equal(lease(job.id).lease_owner, "replacement", "stale release cannot clear the new owner's lease");
  } finally {
    globalThis.setInterval = realSetInterval;
    release();
    await runner.stopRunnerAndDrain();
  }
});
