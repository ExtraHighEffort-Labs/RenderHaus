import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3-lease-boundary-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
const { createJob, patchJob, getJob, LeaseLostError } = await import("../src/core/jobs.js");
const { advanceH3 } = await import("../src/core/h3run.js");
const { getProviderTaskCosts, recordProviderTaskCost } = await import("../src/core/provenance.js");
const { setKey, captureConnection } = await import("../src/core/secrets.js");
const { jobDir } = await import("../src/core/paths.js");
setKey("minimax", "mm-test-key-0123456789abcd");
const generation = captureConnection("minimax")!.generation;
const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
let loseOn: "upload" | "create" | "poll" | "download" | null = null;
let lost = false;
let uploads = 0;
let creates = 0;
let queryStatus = "running";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: any) => {
  const url = typeof input === "string" ? input : input.url;
  const u = new URL(url);
  if (u.pathname === "/v1/files/upload") {
    uploads++;
    if (loseOn === "upload") lost = true;
    return json({ file: { file_id: 12345 }, base_resp: { status_code: 0, status_msg: "success" } });
  }
  if (u.pathname === "/v2/video_generation") {
    creates++;
    if (loseOn === "create") lost = true;
    return json({ task_id: `created-${creates}` });
  }
  if (u.pathname.startsWith("/v2/query/video_generation/")) {
    if (loseOn === "poll") lost = true;
    return json({ task: { id: "accepted-1", model: "MiniMax-H3", status: queryStatus, content: { url: "https://cdn.test/output.mp4" } } });
  }
  if (u.host === "cdn.test") {
    if (loseOn === "download") lost = true;
    return new Response(Buffer.from("provider bytes"), { status: 200 });
  }
  throw new Error(`unexpected request ${url}`);
}) as typeof fetch;

const segment = (index: number, taskId?: string) => ({ index, start: index * 5, end: index * 5 + 5, durationParam: 5, status: taskId ? "submitted" : "pending", ...(taskId ? { taskId } : {}) });
function fixture(options: { image?: string; segments?: ReturnType<typeof segment>[]; status?: "submitted" } = {}) {
  const job = createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", source: "dashboard", estimate: { provider: "minimax", totalUsd: 0.4, lines: [], units: { kind: "seconds", value: 5 }, notes: [] }, params: {
    mode: options.image ? "ref2va" : "t2va", prompt: "A test.", finalPrompt: "A test.", resolution: "768P", duration: 5, ratio: "16:9", referenceImages: options.image ? [options.image] : [], referenceVideos: [], audioReference: null, soundtrack: "h3", segments: options.segments ?? [segment(0)], warnings: [], providerConnectionGeneration: generation,
  } });
  if (options.status) return patchJob(job.id, { status: options.status, providerTaskId: "accepted-1", submittedAt: Date.now() });
  return job;
}
function guard(id: string) { return { extend: () => { if (lost) throw new LeaseLostError(id); } }; }

test("lease loss after a reference upload stops before the paid create", async () => {
  const image = path.join(TMP, "image.png");
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=512x512:d=1", "-frames:v", "1", image]);
  const j = fixture({ image });
  const before = creates;
  lost = false; loseOn = "upload";
  await assert.rejects(advanceH3(j, guard(j.id)), LeaseLostError);
  assert.equal(uploads, 1);
  assert.equal(creates, before);
  assert.equal(getJob(j.id)!.status, "submitting");
  assert.equal(getProviderTaskCosts(j.id)[0].state, "submitting");
});

test("lease loss after a paid create leaves its in-flight attempt unresolved", async () => {
  const j = fixture();
  lost = false; loseOn = "create";
  await assert.rejects(advanceH3(j, guard(j.id)), LeaseLostError);
  assert.equal(getJob(j.id)!.providerTaskId, null);
  assert.equal(getJob(j.id)!.status, "submitting");
  const [attempt] = getProviderTaskCosts(j.id);
  assert.equal(attempt.state, "submitting");
  assert.equal(attempt.providerTaskId, null);
});

test("lease loss after polling cannot write a stale status", async () => {
  const j = fixture({ status: "submitted", segments: [segment(0, "accepted-1")] });
  lost = false; loseOn = "poll"; queryStatus = "running";
  await assert.rejects(advanceH3(j, guard(j.id)), LeaseLostError);
  assert.equal(getJob(j.id)!.status, "submitted");
  assert.equal(getJob(j.id)!.params.segments[0].status, "submitted");
});

test("lease loss while downloading cannot publish a stale output", async () => {
  const j = fixture({ status: "submitted", segments: [segment(0, "accepted-1")] });
  lost = false; loseOn = "download"; queryStatus = "succeeded";
  await assert.rejects(advanceH3(j, guard(j.id)), LeaseLostError);
  assert.equal(getJob(j.id)!.status, "submitted");
  assert.equal(getJob(j.id)!.params.segments[0].output, undefined);
  const files = fs.readdirSync(jobDir(j.id));
  assert.ok(!files.includes("seg1.mp4"));
  assert.ok(!files.some((f) => f.startsWith(".download-")), "temporary download is cleaned up");
});

test("recovery adopts an accepted segment and creates only the remaining segment", async () => {
  const j = fixture({ segments: [segment(0), segment(1)] });
  recordProviderTaskCost({ jobId: j.id, segmentIndex: 1, attemptIndex: 1, operation: "generate", state: "accepted", providerTaskId: "already-accepted" });
  const before = creates;
  lost = false; loseOn = null;
  await advanceH3(j, guard(j.id));
  const done = getJob(j.id)!;
  assert.equal(done.status, "submitted");
  assert.equal(creates, before + 1);
  assert.equal(done.params.segments[0].taskId, "already-accepted");
  assert.equal(done.params.segments[1].taskId, `created-${creates}`);
  assert.deepEqual(getProviderTaskCosts(j.id).map((c) => [c.segmentIndex, c.state]), [[1, "accepted"], [2, "accepted"]]);
});
