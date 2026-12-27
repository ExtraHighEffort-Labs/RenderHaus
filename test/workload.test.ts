import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { WorkloadError, WorkloadLimiter, getWorkloadStats, workloadHealth } from "../src/core/workload.js";
import { withMediaProcess } from "../src/core/media-process.js";

test("limiter queues FIFO, rejects overflow, and releases exactly once", async () => {
  const limiter = new WorkloadLimiter("test", 1, 2);
  const first = await limiter.acquire();
  const order: number[] = [];
  const second = limiter.run(async () => { order.push(2); });
  const third = limiter.run(async () => { order.push(3); });
  await assert.rejects(limiter.acquire(), (error: unknown) => error instanceof WorkloadError && /queue is full/.test(error.message));
  first(); first();
  await Promise.all([second, third]);
  assert.deepEqual(order, [2, 3]);
  assert.equal(limiter.stats().active, 0);
  assert.equal(limiter.stats().maxSeen, 1);
  assert.equal(limiter.stats().rejected, 1);
  await assert.rejects(limiter.run(async () => { throw new Error("failure"); }), /failure/);
  assert.equal(limiter.stats().active, 0);
});

test("queued abort and timeout remove waiters without leaking capacity", async () => {
  const limiter = new WorkloadLimiter("test", 1);
  const release = await limiter.acquire();
  const controller = new AbortController();
  const aborted = limiter.acquire({ signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, /aborted/);
  await assert.rejects(limiter.acquire({ timeoutMs: 10 }), /timed out/);
  assert.equal(limiter.stats().queued, 0);
  release();
  const next = await limiter.acquire();
  next();
  assert.equal(limiter.stats().active, 0);
});

test("probes can run alongside a render and total process count stays bounded", async () => {
  let active = 0;
  let peak = 0;
  let releaseRender!: () => void;
  const gate = new Promise<void>((resolve) => { releaseRender = resolve; });
  const work = async (wait: Promise<void>) => {
    active++;
    peak = Math.max(peak, active);
    await wait;
    active--;
  };
  const render = withMediaProcess("render", () => work(gate));
  const nextRender = withMediaProcess("render", () => work(Promise.resolve()));
  await withMediaProcess("quick", () => work(Promise.resolve()));
  assert.equal(active, 1, "probe completes while first render is held");
  releaseRender();
  await Promise.all([render, nextRender]);
  assert.ok(peak <= 2);
});

test("parallel media operations never start more than two child processes", async () => {
  let live = 0;
  let peak = 0;
  const child = () => new Promise<void>((resolve, reject) => {
    const process = spawn(processExecPath, ["-e", "setTimeout(() => {}, 100)"], { stdio: "ignore" });
    live++;
    peak = Math.max(peak, live);
    process.once("error", reject);
    process.once("close", (code) => {
      live--;
      if (code === 0) resolve(); else reject(new Error(`child exited ${code}`));
    });
  });
  const processExecPath = process.execPath;
  await Promise.all([
    withMediaProcess("render", child), withMediaProcess("render", child),
    withMediaProcess("quick", child), withMediaProcess("quick", child), withMediaProcess("quick", child),
  ]);
  assert.equal(live, 0);
  assert.equal(peak, 2);
});

test("health mapping warns on prolonged queues and recent rejections", () => {
  const stats = getWorkloadStats();
  assert.equal(workloadHealth(stats, 10_000_000).status, "ok");
  stats.limiters.media.oldestQueuedMs = 120_001;
  assert.match(workloadHealth(stats, 10_000_000).message, /media queue waiting 2 min/);
  stats.limiters.media.oldestQueuedMs = 0;
  stats.limiters.media.lastRejection = 9_999_999;
  assert.match(workloadHealth(stats, 10_000_000).message, /media recently rejected/);
});

test("critical waiters bypass overflow and timeout but retain FIFO order", async () => {
  const limiter = new WorkloadLimiter("test", 1, 1);
  const release = await limiter.acquire();
  const order: string[] = [];
  const ordinary = limiter.run(async () => { order.push("ordinary"); });
  const critical = limiter.run(async () => { order.push("critical"); }, { critical: true, timeoutMs: 5 });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(limiter.stats().queued, 2);
  assert.deepEqual(order, []);
  release();
  await Promise.all([ordinary, critical]);
  assert.deepEqual(order, ["ordinary", "critical"]);
  assert.equal(limiter.stats().rejected, 0);
});
