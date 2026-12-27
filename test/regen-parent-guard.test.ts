// I07C parent-state/input guard regression tests: a queued 2K upgrade must re-check the
// authoritative parent and saved exact inputs before every NEW paid regeneration attempt.
// Synthetic media + mocked MiniMax; no keys beyond isolated test values, no network/spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-regen-guard-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const PHOTO = path.join(MEDIA, "photo.png");
const H3_RAW = path.join(MEDIA, "h3-raw.mp4");
const H3_RAW_TAMPER = path.join(MEDIA, "h3-raw-tamper.mp4");
const CLIP = path.join(MEDIA, "clip.mp4");

before(() => {
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=16", "-f", "lavfi", "-i", "sine=f=440:d=16", "-frames:v", "362", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_RAW);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=16", "-f", "lavfi", "-i", "sine=f=550:d=16", "-frames:v", "362", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", H3_RAW_TAMPER);
  ff(
    "-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=8",
    "-f", "lavfi", "-i", "color=c=green:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "sine=f=330:d=20",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP,
  );
});

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const tasks = new Map<string, { polls: number; body: any; kind: "gen" | "regen"; raw: string }>();
let taskSeq = 0;
let nextCreateRaw = H3_RAW;
let sourceTaskMode: "allow" | "whitelist" = "allow";
let beforeWhitelistRefusal: (() => void) | null = null;
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  let body: any = init.body;
  if (typeof body === "string") body = JSON.parse(body);
  calls.push({ method, url, body: body instanceof FormData ? "<form>" : body });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const u = new URL(url);
  if (u.host === "api.minimax.io") {
    if (new Headers(init.headers).get("authorization") !== "Bearer mm-test-key-0123456789abcd") return json({ type: "error", error: { type: "authorized_error", message: "invalid api key" } }, 401);
    if (u.pathname === "/v1/files/upload") return new Response(`{"file":{"file_id":424010985738629123},"base_resp":{"status_code":0,"status_msg":"success"}}`, { status: 200 });
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "gen", raw: nextCreateRaw });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration" && method === "POST") {
      if (body.source_task_id && sourceTaskMode === "whitelist") {
        beforeWhitelistRefusal?.();
        return json({ type: "error", error: { type: "bad_request_error", message: "source_task_id requires whitelist (2013)", http_code: "400" } }, 400);
      }
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "regen", raw: H3_RAW });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 4;
      const usage = t.kind === "gen"
        ? { total_seconds: dur * 2, input_seconds: t.body.content?.some((c: any) => c.role === "reference_video") ? dur : 0, output_seconds: dur, input_image_count: t.body.content?.filter((c: any) => c.type === "image_url").length ?? 0 }
        : { output_seconds: 4, input_seconds: 0, input_image_count: 0 };
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage } });
    }
  }
  if (u.host === "cdn.test") {
    const id = path.basename(u.pathname, ".mp4");
    return new Response(fs.readFileSync(tasks.get(id)!.raw), { status: 200 });
  }
  if (u.host === "api.elevenlabs.io") return json({ detail: { message: "not used" } }, 500);
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

const core = async () => ({
  secrets: await import("../src/core/secrets.js"),
  settings: await import("../src/core/settings.js"),
  jobs: await import("../src/core/jobs.js"),
  svc: await import("../src/core/services.js"),
  prov: await import("../src/core/provenance.js"),
  db: await import("../src/core/db.js"),
  runner: await import("../src/core/runner.js"),
  h3run: await import("../src/core/h3run.js"),
  plan: await import("../src/core/h3plan.js"),
  admission: await import("../src/core/admission.js"),
});

async function waitFor(jobId: string, until: (s: string) => boolean, ms = 90_000) {
  const { jobs } = await core();
  const t0 = Date.now();
  for (;;) {
    const j = jobs.getJob(jobId)!;
    if (until(j.status)) return j;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting on ${jobId} (status ${j.status}, error ${j.error})`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function withRunner<T>(fn: () => Promise<T>): Promise<T> {
  const { runner } = await core();
  runner.startRunner(100);
  try {
    return await fn();
  } finally {
    runner.stopRunner();
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function makeT2vaParent(raw = H3_RAW) {
  const { svc } = await core();
  return withRunner(async () => {
    nextCreateRaw = raw;
    try {
      const job = await svc.submitGenerate({ prompt: `Guard parent ${Math.random().toString(36).slice(2, 8)}`, mode: "t2va", aspect: "16:9", duration: 4 }, { source: "dashboard" });
      const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
      assert.equal(done.status, "succeeded", done.error ?? "");
      return done;
    } finally {
      nextCreateRaw = H3_RAW;
    }
  });
}

async function makeRecastParent() {
  const { svc } = await core();
  return withRunner(async () => {
    const job = await svc.submitRecast({ sourceVideo: CLIP, cast: [{ path: PHOTO, name: "Chet" }], mappingPrompt: "The presenter becomes Image 1 (Chet)." }, { source: "dashboard" });
    const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    assert.equal((done.params as any).segments.length, 2);
    return done;
  });
}

async function queueUpgrade(parentId: string, key?: string) {
  const { svc, jobs } = await core();
  const child = await svc.submitUpscale(parentId, { source: "dashboard" }, key ? { idempotencyKey: key } : {});
  jobs.patchJob(child.id, { nextRunAt: Date.now() + 3_600_000 });
  return child;
}

const regenBodies = () => calls.filter((c) => c.url.endsWith("/v2/video_regeneration") && c.method === "POST").map((c) => c.body);
function resetCalls() {
  calls.length = 0;
  nextCreateRaw = H3_RAW;
  sourceTaskMode = "allow";
  beforeWhitelistRefusal = null;
}

before(async () => {
  const { secrets, settings } = await core();
  secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 50, elevenlabsChars: 10000 } });
});

after(() => {
  globalThis.fetch = realFetch;
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

test("parent killed while an upgrade is queued blocks the runner before any paid regeneration", async () => {
  const { jobs, prov, h3run } = await core();
  const parent = await makeT2vaParent();
  const child = await queueUpgrade(parent.id);
  resetCalls();
  jobs.setVerdict(parent.id, "killed");
  await h3run.advanceH3(jobs.getJob(child.id)!, { extend() {} });
  assert.equal(regenBodies().length, 0, "no regeneration request");
  const done = jobs.getJob(child.id)!;
  assert.equal(done.status, "failed");
  assert.equal(done.actualUsd, 0, "known-zero, not billed");
  assert.equal(prov.getBudgetReservation(child.id)!.state, "released");
  assert.equal(prov.getActiveRegenerationForParent(parent.id), null);
  assert.equal(prov.getProviderTaskCosts(child.id).length, 0);
  assert.match(done.error ?? "", /killed|unavailable/i);
});

test("a prepared parent snapshot killed before atomic admission is rejected; same-key replay still returns the bound job", async () => {
  const { jobs, prov, plan, admission, db, svc } = await core();
  const parent = await makeT2vaParent();
  const { params, estimate } = plan.planUpscale(parent);
  const frozen = await admission.freezeUpscaleInputs(parent);
  jobs.setVerdict(parent.id, "killed");
  const before = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  assert.throws(
    () =>
      admission.admitSubmission({
        provider: "minimax",
        jobKind: "h3_upscale",
        operation: "regenerate",
        lane: parent.lane,
        params,
        estimate,
        parentId: parent.id,
        source: "dashboard",
        requestHash: admission.hashUpscaleRequest(parent.id),
        regenerateParentId: parent.id,
        provenance: { manifest: frozen.manifest, rateSnapshot: prov.MINIMAX_H3_RATE_V1 },
        reservation: { reason: "guard test" },
      }),
    (e: any) => e.code === "PARENT_UPGRADE_BLOCKED" && /killed/.test(e.message),
  );
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, before, "no job admitted");

  const parent2 = await makeT2vaParent();
  const child = await queueUpgrade(parent2.id, "replay-after-kill");
  jobs.setVerdict(parent2.id, "killed");
  const replay = await svc.submitUpscale(parent2.id, { source: "mcp" }, { idempotencyKey: "replay-after-kill" });
  assert.equal(replay.id, child.id, "bound replay wins before current-state validation");
});

test("raw tampering after admission blocks all paid regeneration when the source window is gone", async () => {
  const { jobs, db, h3run, prov } = await core();
  const parent = await makeT2vaParent(H3_RAW_TAMPER);
  const child = await queueUpgrade(parent.id);
  const rawSha = (parent.params as any).segments[0].rawOutputMedia.sha256;
  db.getDb().prepare("UPDATE jobs SET submitted_at = ?, created_at = ? WHERE id = ?").run(Date.now() - 8 * 86400000, Date.now() - 8 * 86400000, parent.id);
  fs.rmSync(path.join(process.env.H3_STUDIO_DATA_DIR!, "assets", rawSha), { recursive: true, force: true });
  resetCalls();
  await h3run.advanceH3(jobs.getJob(child.id)!, { extend() {} });
  assert.equal(regenBodies().length, 0, "no source-task or fallback paid send");
  const done = jobs.getJob(child.id)!;
  assert.equal(done.status, "failed");
  assert.equal(done.actualUsd, 0);
  assert.equal(prov.getBudgetReservation(child.id)!.state, "released");
  assert.match(done.error ?? "", /raw|unavailable|frame|eligib/i);
});

test("fallback preparation is rechecked: a parent killed during the whitelist refusal sends no fallback", async () => {
  const { jobs, prov, h3run } = await core();
  const parent = await makeT2vaParent();
  const child = await queueUpgrade(parent.id);
  resetCalls();
  sourceTaskMode = "whitelist";
  beforeWhitelistRefusal = () => jobs.setVerdict(parent.id, "killed");
  await h3run.advanceH3(jobs.getJob(child.id)!, { extend() {} });
  const bodies = regenBodies();
  assert.equal(bodies.length, 1, "source-task refusal only; no fallback content send");
  assert.ok(bodies[0].source_task_id);
  assert.equal(bodies[0].content, undefined);
  const done = jobs.getJob(child.id)!;
  assert.equal(done.status, "failed");
  assert.equal(done.actualUsd, 0);
  assert.equal(prov.getBudgetReservation(child.id)!.state, "released");
  assert.equal(prov.getProviderTaskCosts(child.id)[0].state, "rejected");
  assert.equal(prov.getProviderTaskCosts(child.id)[0].evidence, "confirmed_zero");
  assert.equal(jobs.getJob(parent.id)!.status, "succeeded");
  assert.equal(jobs.getJob(parent.id)!.verdict, "killed");
});

test("an already-accepted segment stays charged/audited when a later parent kill blocks the next segment", async () => {
  const { jobs, prov, h3run } = await core();
  const parent = await makeRecastParent();
  const child = await queueUpgrade(parent.id);
  prov.recordProviderTaskCost({
    jobId: child.id,
    segmentIndex: 1,
    attemptIndex: 1,
    operation: "regenerate",
    state: "accepted",
    providerTaskId: "accepted_seg1",
    evidence: "usage",
    submittedAt: Date.now(),
  });
  const params = jobs.getJob(child.id)!.params as any;
  params.segments[0] = { ...params.segments[0], taskId: "accepted_seg1", status: "submitted" };
  jobs.patchJob(child.id, { params });
  jobs.setVerdict(parent.id, "killed");
  resetCalls();
  await h3run.advanceH3(jobs.getJob(child.id)!, { extend() {} });
  assert.equal(regenBodies().length, 0, "no replacement regeneration call");
  const done = jobs.getJob(child.id)!;
  assert.equal(done.status, "submitted", "accepted segment remains active for polling");
  assert.equal((done.params as any).segments[0].taskId, "accepted_seg1", "accepted binding was not mutated");
  assert.equal((done.params as any).segments[1].status, "submit_failed");
  const accepted = prov.getProviderTaskCosts(child.id).find((c) => c.segmentIndex === 1)!;
  assert.equal(accepted.state, "accepted");
  assert.equal(accepted.providerTaskId, "accepted_seg1");
  assert.equal(prov.getBudgetReservation(child.id)!.state, "open", "no refund/unaccepted release");
  assert.ok(prov.getActiveRegenerationForParent(parent.id), "logical operation remains active");
});
