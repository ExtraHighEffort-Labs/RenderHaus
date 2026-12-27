// I07C focused acceptance: exact provider-bound original-input snapshots, raw provider-output
// preservation, server-side 2K eligibility shared by every door, and the documented
// source_task → base_video fallback/unknown rules (higgsfield build spec §4.3, §5, §5.1,
// §8.1, §9). Synthetic ffmpeg media + mocked MiniMax: no network, no keys, no spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-i07c-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const shaFile = (f: string) => sha(fs.readFileSync(f));

const PHOTO = path.join(MEDIA, "photo.png");
const REF_VIDEO = path.join(MEDIA, "ref.mp4");
const CLIP = path.join(MEDIA, "clip.mp4");
const MP3 = path.join(MEDIA, "voice.mp3");
const H3_OK = path.join(MEDIA, "h3-ok.mp4");
const H3_OK2 = path.join(MEDIA, "h3-ok-2.mp4");
const H3_107 = path.join(MEDIA, "h3-107.mp4");
const H3_106 = path.join(MEDIA, "h3-106.mp4");
const H3_363 = path.join(MEDIA, "h3-363.mp4");
const H3_25FPS = path.join(MEDIA, "h3-25fps.mp4");
const H3_NO_AUDIO = path.join(MEDIA, "h3-noaudio.mp4");
const H3_DIM = path.join(MEDIA, "h3-dim.mp4");
const H3_AREALOW = path.join(MEDIA, "h3-arealow.mp4");
const H3_AREAHIGH = path.join(MEDIA, "h3-areahigh.mp4");

function renderVideo(file: string, opts: { w: number; h: number; frames: number; fps?: number; audio?: boolean }) {
  const fps = opts.fps ?? 24;
  const args = ["-f", "lavfi", "-i", `testsrc2=s=${opts.w}x${opts.h}:r=${fps}:d=20`];
  if (opts.audio !== false) args.push("-f", "lavfi", "-i", "sine=f=440:d=20");
  args.push("-frames:v", String(opts.frames), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p");
  if (opts.audio !== false) args.push("-c:a", "aac");
  args.push(file);
  ff(...args);
}

before(() => {
  ff("-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=4", "-f", "lavfi", "-i", "sine=f=330:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", REF_VIDEO);
  // 20 s / three hard cuts → two recast chunks: [0,14] and [14,20].
  ff(
    "-f", "lavfi", "-i", "color=c=red:s=640x360:r=24:d=8",
    "-f", "lavfi", "-i", "color=c=green:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=24:d=6",
    "-f", "lavfi", "-i", "sine=f=330:d=20",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP,
  );
  ff("-f", "lavfi", "-i", "sine=f=220:d=4", "-f", "mp3", MP3);
  renderVideo(H3_OK, { w: 768, h: 1344, frames: 362 });
  ff("-i", H3_OK, "-f", "lavfi", "-i", "sine=f=550:d=20", "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-shortest", H3_OK2);
  renderVideo(H3_107, { w: 768, h: 768, frames: 107 });
  renderVideo(H3_106, { w: 768, h: 768, frames: 106 });
  renderVideo(H3_363, { w: 768, h: 768, frames: 363 });
  renderVideo(H3_25FPS, { w: 768, h: 768, frames: 107, fps: 25 });
  renderVideo(H3_NO_AUDIO, { w: 768, h: 768, frames: 107, audio: false });
  renderVideo(H3_DIM, { w: 1000, h: 768, frames: 107 });
  renderVideo(H3_AREALOW, { w: 704, h: 768, frames: 107 });
  renderVideo(H3_AREAHIGH, { w: 1024, h: 1024, frames: 107 });
});

// ---------------------------------------------------------------- provider mock

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const uploads: { fileId: string; sha256: string; name: string }[] = [];
const tasks = new Map<string, { polls: number; body: any; kind: "gen" | "regen"; raw: string }>();
let taskSeq = 0;
let uploadSeq = 0;
let nextCreateRaw = H3_OK;
let nextRegenRaw = H3_OK;
let sourceTaskMode: "allow" | "whitelist" | "auth" | "balance" | "network" | "server" = "allow";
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
    if (new Headers(init.headers).get("authorization") !== "Bearer mm-test-key-0123456789abcd") {
      return json({ type: "error", error: { type: "authorized_error", message: "invalid api key (1004)" } }, 401);
    }
    if (u.pathname === "/v1/files/upload") {
      const file = body.get("file") as File;
      const buf = Buffer.from(await file.arrayBuffer());
      const fileId = String(9000000000000000 + ++uploadSeq);
      uploads.push({ fileId, sha256: sha(buf), name: file.name });
      return new Response(`{"file":{"file_id":${fileId},"bytes":1,"created_at":1,"filename":"x","purpose":"video_generation_input"},"base_resp":{"status_code":0,"status_msg":"success"}}`, { status: 200 });
    }
    if (u.pathname === "/v2/video_generation" && method === "POST") {
      const id = `t${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "gen", raw: nextCreateRaw });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration" && method === "POST") {
      if (body.source_task_id) {
        if (sourceTaskMode === "whitelist") return json({ type: "error", error: { type: "bad_request_error", message: "source_task_id requires whitelist (2013)", http_code: "400" } }, 400);
        if (sourceTaskMode === "auth") return json({ type: "error", error: { type: "authorized_error", message: "invalid api key (1004)" } }, 401);
        if (sourceTaskMode === "balance") return json({ type: "error", error: { type: "insufficient_balance", message: "insufficient balance" } }, 402);
        if (sourceTaskMode === "network") throw new TypeError("fetch failed");
        if (sourceTaskMode === "server") return json({ type: "error", error: { type: "internal_error", message: "internal server error" } }, 500);
      }
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "regen", raw: nextRegenRaw });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 4;
      const usage =
        t.kind === "gen"
          ? { total_seconds: dur * 2, input_seconds: t.body.content.some((c: any) => c.role === "reference_video") ? dur : 0, output_seconds: dur, input_image_count: t.body.content.filter((c: any) => c.type === "image_url").length }
          : { output_seconds: 4, input_seconds: 0, input_image_count: 0 };
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage, task_type: t.kind === "gen" ? "generation" : "regeneration" } });
    }
  }
  if (u.host === "cdn.test") {
    const id = path.basename(u.pathname, ".mp4");
    return new Response(fs.readFileSync(tasks.get(id)!.raw), { status: 200 });
  }
  if (u.host === "api.elevenlabs.io") {
    if (new Headers(init.headers).get("xi-api-key") !== "el-test-key-0123456789abcd") return json({ detail: { type: "authentication_error", message: "Invalid API key" } }, 401);
    if (u.pathname === "/v2/voices") return json({ voices: [{ voice_id: "0SpgpJ4D3MpHCiWdyTg3", name: "Matthew Schmitz", category: "professional", labels: {} }], has_more: false, next_page_token: null });
    if (u.pathname === "/v1/models") return json([{ model_id: "eleven_v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10000 }]);
    if (u.pathname.startsWith("/v1/text-to-speech/")) return new Response(fs.readFileSync(MP3), { status: 200, headers: { "content-type": "audio/mpeg" } });
    if (u.pathname === "/v1/history") return json({ history: [], has_more: false });
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------- modules + helpers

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
  regen: await import("../src/core/h3-regeneration.js"),
  admission: await import("../src/core/admission.js"),
  minimax: await import("../src/core/providers/minimax.js"),
  app: (await import("../src/server/app.js")).app,
});

const req = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const { app } = await core();
  return app.fetch(new Request(`http://127.0.0.1:4310${p}`, { method, headers: { host: "127.0.0.1:4310", ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
};
const H = { "x-h3-studio": "1" };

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

function resetCalls() {
  calls.length = 0;
  uploads.length = 0;
  sourceTaskMode = "allow";
  nextCreateRaw = H3_OK;
  nextRegenRaw = H3_OK;
}

const regenBodies = () => calls.filter((c) => c.url.endsWith("/v2/video_regeneration") && c.method === "POST").map((c) => c.body);
const createBodies = () => calls.filter((c) => c.url.endsWith("/v2/video_generation") && c.method === "POST").map((c) => c.body);

async function makeT2vaParent(raw = H3_OK): Promise<any> {
  const { svc } = await core();
  resetCalls();
  nextCreateRaw = raw;
  const job = await svc.submitGenerate({ prompt: `Parent take ${Math.random().toString(36).slice(2, 8)}`, mode: "t2va", aspect: "16:9", duration: 4 }, { source: "dashboard" });
  const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  return done;
}

async function makeRef2vaParent(): Promise<any> {
  const { svc } = await core();
  resetCalls();
  const job = await svc.submitGenerate(
    { prompt: "Image 1 at the desk with the reference clip and voice.", mode: "ref2va", referenceImages: [PHOTO], referenceVideos: [REF_VIDEO], audioReference: { path: MP3 }, duration: 4, aspect: "adaptive" },
    { source: "dashboard" },
  );
  const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  return done;
}

async function makeRecastParent(): Promise<any> {
  const { svc } = await core();
  resetCalls();
  const job = await svc.submitRecast(
    { sourceVideo: CLIP, cast: [{ path: PHOTO, name: "Chet" }], mappingPrompt: "The presenter becomes Image 1 (Chet).", audioReference: { path: MP3 }, soundtrack: "voice" },
    { source: "dashboard" },
  );
  const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");
  return done;
}

let dbRef: any = null;

function uploadShaForUrl(url: string): string | undefined {
  const m = /^mm_file:\/\/(\d+)$/.exec(url);
  if (!m) return undefined;
  const row = dbRef?.getDb().prepare("SELECT sha256 FROM provider_files WHERE provider = 'minimax' AND file_id = ?").get(m[1]) as { sha256: string } | undefined;
  return row?.sha256 ?? uploads.find((u) => u.fileId === m[1])?.sha256;
}

async function mcpPair() {
  const { app } = await core();
  const { registerTools } = await import("../src/mcp/tools.js");
  const backend = {
    mode: "local" as const,
    base: "http://127.0.0.1:4310",
    async raw(method: string, urlPath: string, init: { body?: BodyInit; json?: unknown } = {}) {
      const headers: Record<string, string> = { host: "127.0.0.1:4310", "x-h3-studio": "1", "x-h3-source": "mcp" };
      let body = init.body;
      if (init.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(init.json);
      }
      return app.fetch(new Request("http://127.0.0.1:4310" + urlPath, { method, headers, body }));
    },
    async prepareFile(p: string) {
      return p;
    },
  };
  const server = new McpServer({ name: "i07c-test", version: "0.0.0" });
  registerTools(server, backend);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "i07c-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

before(async () => {
  const { secrets, settings, runner, db } = await core();
  dbRef = db;
  secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 50, elevenlabsChars: 10000 } });
  runner.startRunner(100);
});

after(async () => {
  (await core()).runner.stopRunner();
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- AC tests

test("base_video eligibility probes actual bytes: 24 fps, audio, /32 sides, area and counted-frame boundaries", async () => {
  const { regen } = await core();
  const cases: { file: string; eligible: boolean; code?: string; frames: number }[] = [
    { file: H3_OK, eligible: true, frames: 362 },
    { file: H3_107, eligible: true, frames: 107 },
    { file: H3_106, eligible: false, code: "FRAME_COUNT", frames: 106 },
    { file: H3_363, eligible: false, code: "FRAME_COUNT", frames: 363 },
    { file: H3_25FPS, eligible: false, code: "FPS", frames: 107 },
    { file: H3_NO_AUDIO, eligible: false, code: "NO_AUDIO", frames: 107 },
    { file: H3_DIM, eligible: false, code: "DIMENSIONS", frames: 107 },
    { file: H3_AREALOW, eligible: false, code: "AREA", frames: 107 },
    { file: H3_AREAHIGH, eligible: false, code: "AREA", frames: 107 },
  ];
  for (const c of cases) {
    const before = shaFile(c.file);
    const a = await regen.inspectBaseVideo(c.file);
    assert.equal(a.eligible, c.eligible, `${path.basename(c.file)}: ${a.issues.map((i) => i.message).join(" | ")}`);
    assert.equal(a.facts.frames, c.frames, `${path.basename(c.file)} actual frame count`);
    if (c.code) assert.ok(a.issues.some((i) => i.code === c.code), `${path.basename(c.file)} expected ${c.code}`);
    assert.equal(shaFile(c.file), before, "eligibility never resizes/pads/re-encodes the raw file");
  }
  assert.equal((await regen.inspectBaseVideo(H3_OK)).facts.area, 1_032_192);
  assert.equal((await regen.inspectBaseVideo(H3_AREALOW)).facts.area, 540_672);
});

test("source-task success: shared estimate/HTTP/MCP, exact id-only body, frozen base_video and raw output", async () => {
  const { svc, prov } = await core();
  const parent = await makeT2vaParent();
  resetCalls();
  sourceTaskMode = "allow";

  const est = await svc.estimateUpscale(parent.id);
  assert.equal(est.eligibility.eligible, true);
  assert.equal(est.eligibility.sourceTask.available, true);
  assert.equal(est.eligibility.fallback.available, true);
  assert.ok(est.eligibility.fallback.segments.every((s) => s.eligible));

  const httpEst = await req("GET", `/api/estimate/upscale/${parent.id}`);
  assert.equal(httpEst.status, 200);
  const httpEstBody = await httpEst.json();
  assert.equal(httpEstBody.eligibility.fallback.available, true);
  assert.ok(httpEstBody.quote.quoteId.startsWith("quote_"));

  const httpSubmit = await req("POST", `/api/jobs/${parent.id}/upscale`, { idempotencyKey: "http-up-1", quoteId: httpEstBody.quote.quoteId }, H);
  assert.equal(httpSubmit.status, 200);
  const child = (await httpSubmit.json()).job;
  const done = await waitFor(child.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");

  const bodies = regenBodies();
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].source_task_id, "source-task variant used");
  assert.equal(bodies[0].content, undefined, "source_task_id and content never mix");
  assert.equal(bodies[0].duration, undefined);
  assert.equal(bodies[0].ratio, undefined);
  assert.equal(bodies[0].resolution, "2K");

  const childProv = prov.getJobProvenance(child.id)!;
  assert.ok(childProv.manifest.manifest.media.some((m) => m.role === "base_video"), "upgrade manifest records the raw base_video");
  assert.equal(childProv.manifest.manifest.segments?.[0].segmentIndex, 1);
  assert.equal(childProv.manifest.manifest.segments?.[0].preparedMedia.length, 0, "t2va has no original media");

  // MCP uses the same estimate/submit path and returns the same job shape.
  resetCalls();
  const { client } = await mcpPair();
  try {
    const mcpEst = await client.callTool({ name: "h3_estimate", arguments: { kind: "upscale", job_id: parent.id } });
    assert.equal(mcpEst.isError, undefined, (mcpEst.content as any)[0].text);
    const parsed = JSON.parse((mcpEst.content as any)[0].text);
    assert.equal(parsed.eligibility.sourceTask.available, true);
    const parent2 = await makeT2vaParent();
    const mcpSubmit = await client.callTool({ name: "h3_upscale_2k", arguments: { job_id: parent2.id, idempotency_key: "mcp-up-1" } });
    assert.equal(mcpSubmit.isError, undefined, (mcpSubmit.content as any)[0].text);
    const mcpJob = JSON.parse((mcpSubmit.content as any)[0].text);
    const mcpDone = await waitFor(mcpJob.job_id, (s) => s === "succeeded" || s === "failed");
    assert.equal(mcpDone.status, "succeeded", mcpDone.error ?? "");
    assert.ok(regenBodies().every((b) => b.source_task_id && !b.content));
  } finally {
    await client.close();
  }
});

test("whitelist refusal → exact fallback: original text/role/order/hash in original V, one raw base_video, no current-file substitution", async () => {
  const { svc, prov, jobs, admission } = await core();
  const parent = await makeRef2vaParent();
  const parentManifest = prov.getJobProvenance(parent.id)!.manifest.manifest;
  const frozenBefore = await admission.freezeUpscaleInputs(parent);
  const segment = parentManifest.segments![0];
  assert.equal(segment.segmentIndex, 1, "1-based manifest segment for runtime index 0");
  assert.deepEqual(segment.preparedMedia.map((m) => m.role), ["reference_video", "reference_image", "reference_audio"]);
  const originalHashes = segment.preparedMedia.map((m) => m.sha256);
  const rawHash = (parent.params as any).segments[0].rawOutputMedia.sha256;

  // Mutate every current source after admission: fallback must still use the frozen bytes.
  ff("-f", "lavfi", "-i", "testsrc=s=320x320:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=3", "-f", "lavfi", "-i", "sine=f=500:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", REF_VIDEO);
  ff("-f", "lavfi", "-i", "sine=f=800:d=3", "-f", "mp3", MP3);

  resetCalls();
  sourceTaskMode = "whitelist";
  const est = await svc.estimateUpscale(parent.id);
  // Note: the source files changed, but the frozen manifest (and its hash) did not.
  assert.equal(est.manifestSha256, frozenBefore.manifestSha256, "current look/source edits cannot change the frozen upgrade manifest");
  assert.equal(est.eligibility.fallback.available, true);
  const child = await svc.submitUpscale(parent.id, { source: "dashboard" }, { quoteId: est.quote.quoteId, idempotencyKey: "fallback-1" });
  const done = await waitFor(child.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");

  const bodies = regenBodies();
  assert.equal(bodies.length, 2, "source-task attempt then exactly one fallback attempt");
  assert.ok(bodies[0].source_task_id);
  assert.equal(bodies[0].content, undefined);
  const fallback = bodies[1];
  assert.equal(fallback.source_task_id, undefined, "source_task_id and content are mutually exclusive");
  assert.equal(fallback.duration, undefined);
  assert.equal(fallback.ratio, undefined);
  assert.equal(fallback.resolution, "2K");
  assert.equal(fallback.content[0].type, "text");
  assert.equal(fallback.content[0].text, parentManifest.finalPrompt, "exact original prompt bytes");
  assert.deepEqual(fallback.content.slice(1).map((c: any) => c.role), ["reference_video", "reference_image", "reference_audio", "base_video"]);
  assert.equal(fallback.content.filter((c: any) => c.role === "base_video").length, 1);

  const mapped = fallback.content.slice(1).map((c: any) => uploadShaForUrl(Object.values(c).find((v: any) => v?.url) ? (Object.values(c).find((v: any) => v?.url) as any).url : ""));
  assert.deepEqual(mapped.slice(0, 3), originalHashes, "every original role maps to its frozen managed bytes");
  assert.equal(mapped[3], rawHash, "base_video is the snapshotted provider raw segment");
  for (const hash of [shaFile(PHOTO), shaFile(REF_VIDEO), shaFile(MP3)]) assert.ok(!mapped.includes(hash), "mutated current files were never sent");

  const seg = (jobs.getJob(child.id)!.params as any).segments[0];
  assert.equal(seg.regenMode, "base_video");
  assert.equal(seg.attemptIndex, 2);
  assert.equal(seg.sourceTaskRefusal, "whitelist");
  const attempts = prov.getProviderTaskCosts(child.id);
  assert.equal(attempts.length, 2, "attempt audit keeps both rows");
  assert.equal(attempts.find((a: any) => a.attemptIndex === 1)!.state, "rejected");
  assert.equal(attempts.find((a: any) => a.attemptIndex === 1)!.evidence, "confirmed_zero");
  assert.ok(["accepted", "terminal"].includes(attempts.find((a: any) => a.attemptIndex === 2)!.state));

  const childManifest = prov.getJobProvenance(child.id)!.manifest.manifest;
  assert.deepEqual(childManifest.segments![0].preparedMedia.map((m) => m.sha256), originalHashes);
  assert.ok(childManifest.media.some((m) => m.role === "base_video" && m.sha256 === rawHash));
  // no current mutable path/hash entered either manifest
  const serialized = JSON.stringify(childManifest);
  assert.ok(!serialized.includes(shaFile(PHOTO)));
  assert.ok(!serialized.includes(shaFile(REF_VIDEO)));
  assert.ok(!serialized.includes(shaFile(MP3)));

  // base is not counted in scalar original V (I07B consumes these helpers).
  const { regen } = await core();
  assert.equal(regen.segmentVideoSeconds(childManifest.segments![0]), segment.preparedMedia.filter((m) => m.role === "reference_video").reduce((a, m) => a + (m.probe?.durationS ?? 0), 0));
  assert.equal(regen.segmentAudios(childManifest.segments![0]).length, 1);
  const facts = regen.originalInputFacts(childManifest, 1)!;
  assert.equal(facts.videoSeconds, segment.preparedMedia.find((m) => m.role === "reference_video")!.probe!.durationS);
  assert.deepEqual(facts.videoClips.map((c) => c.sha256), [segment.preparedMedia.find((m) => m.role === "reference_video")!.sha256]);
  assert.equal(facts.imageCount, 1);
  assert.equal(facts.audioCount, 1);
  assert.equal(regen.originalInputFacts(childManifest, 2), null, "one-based lookup; no fabricated segment 2");
});

test("recast: exact per-segment source chunks + audio slices survive source edits; raw segment wins over voice remix", async () => {
  const { svc, prov, jobs } = await core();
  const parent = await makeRecastParent();
  const parentManifest = prov.getJobProvenance(parent.id)!.manifest.manifest;
  assert.equal(parentManifest.mode, "recast");
  assert.equal(parentManifest.segments!.length, 2);
  assert.deepEqual(parentManifest.segments![0].preparedMedia.map((m) => m.role), ["reference_video", "reference_image", "reference_audio"]);
  assert.deepEqual(parentManifest.segments![1].preparedMedia.map((m) => m.role), ["reference_video", "reference_image"]);
  const frozenHashes = parentManifest.segments!.flatMap((s) => s.preparedMedia.map((m) => m.sha256));
  const rawHashes = (parent.params as any).segments.map((s: any) => s.rawOutputMedia.sha256);
  const takeHash = shaFile(parent.outputs.find((o: any) => o.role === "main")!.path);
  assert.notEqual(rawHashes[0], takeHash, "the voice-remixed delivery differs from the raw provider segment");

  // Mutate the source clip and voice; the frozen recast slices must not be re-cut.
  ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=8", "-f", "lavfi", "-i", "sine=f=600:d=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", CLIP);

  resetCalls();
  sourceTaskMode = "whitelist";
  const est = await svc.estimateUpscale(parent.id);
  assert.equal(est.eligibility.fallback.available, true);
  assert.equal(est.eligibility.fallback.segments.length, 2);
  const child = await svc.submitUpscale(parent.id, { source: "dashboard" }, { quoteId: est.quote.quoteId });
  const done = await waitFor(child.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(done.status, "succeeded", done.error ?? "");

  const fallbacks = regenBodies().filter((b) => b.content);
  assert.equal(fallbacks.length, 2, "one fallback per original recast segment");
  for (const [i, body] of fallbacks.entries()) {
    assert.equal(body.content[0].text, parentManifest.finalPrompt);
    const roles = body.content.slice(1).map((c: any) => c.role);
    const expected = parentManifest.segments![i].preparedMedia.map((m) => m.role).concat("base_video");
    assert.deepEqual(roles, expected, `segment ${i + 1} original role order + one base_video`);
    const hashes = body.content.slice(1).map((c: any) => uploadShaForUrl((Object.values(c).find((v: any) => v?.url) as any).url));
    assert.deepEqual(hashes.slice(0, -1), parentManifest.segments![i].preparedMedia.map((m) => m.sha256));
    assert.equal(hashes.at(-1), rawHashes[i]);
  }
  const childDone = jobs.getJob(child.id)!;
  assert.equal((childDone.params as any).segments.length, 2);
  assert.ok((childDone.params as any).segments.every((s: any) => s.regenMode === "base_video" && s.attemptIndex === 2));
  assert.ok(!frozenHashes.includes(shaFile(CLIP)), "the edited source clip never entered the fallback");
});

test("auth, balance, network and 5xx never trigger fallback; unknown holds the reservation with no doubled attempt", async () => {
  const { svc, prov } = await core();

  for (const mode of ["auth", "balance"] as const) {
    const parent = await makeT2vaParent();
    resetCalls();
    sourceTaskMode = mode;
    const child = await svc.submitUpscale(parent.id, { source: "dashboard" });
    const done = await waitFor(child.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "failed", `${mode}: no retry succeeds`);
    assert.equal(regenBodies().length, 1, `${mode}: exactly one paid attempt, no fallback`);
    assert.equal(regenBodies()[0].content, undefined);
    assert.equal(prov.getProviderTaskCosts(child.id).length, 1);
    assert.equal(prov.getProviderTaskCosts(child.id)[0].state, "rejected");
    assert.equal(prov.getBudgetReservation(child.id)!.state, "released");
    assert.equal(prov.getActiveRegenerationForParent(parent.id), null, `${mode}: explicitly rejected operation is retryable`);
  }

  for (const mode of ["network", "server"] as const) {
    const parent = await makeT2vaParent();
    resetCalls();
    sourceTaskMode = mode;
    const child = await svc.submitUpscale(parent.id, { source: "dashboard" });
    const done = await waitFor(child.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "failed");
    assert.match(done.error ?? "", /SUBMISSION_UNKNOWN/);
    assert.equal(regenBodies().length, 1, `${mode}: unknown outcome is never retried or fallen back`);
    assert.equal(prov.getProviderTaskCosts(child.id).length, 1);
    assert.equal(prov.getProviderTaskCosts(child.id)[0].state, "unknown");
    assert.equal(prov.getBudgetReservation(child.id)!.state, "open", `${mode}: reservation stays held`);
    assert.ok(prov.getActiveRegenerationForParent(parent.id), `${mode}: operation stays active for reconciliation`);
    const again = await svc.submitUpscale(parent.id, { source: "dashboard" });
    assert.equal(again.id, child.id, `${mode}: retry returns the unresolved operation rather than a second call`);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(regenBodies().length, 1);
  }
});

test("invalid raw output blocks actionable fallback; expired source window/tampered inputs block with exact reasons", async () => {
  const { svc, prov, db, regen } = await core();
  const parent = await makeT2vaParent(H3_106);
  resetCalls();
  sourceTaskMode = "allow";
  const est = await svc.estimateUpscale(parent.id);
  assert.equal(est.eligibility.eligible, true, "source-task route is still actionable");
  assert.equal(est.eligibility.fallback.available, false);
  assert.ok(est.eligibility.fallback.issues.some((i) => i.code === "FRAME_COUNT"));

  // Outside the documented source window, the same take is entirely unavailable.
  db.getDb().prepare("UPDATE jobs SET submitted_at = ?, created_at = ? WHERE id = ?").run(Date.now() - 8 * 86400000, Date.now() - 8 * 86400000, parent.id);
  resetCalls();
  await assert.rejects(svc.estimateUpscale(parent.id), (e: any) => {
    assert.equal(e instanceof regen.RegenerationUnavailableError, true);
    assert.equal(e.code, "REGENERATION_UNAVAILABLE");
    assert.ok(e.details.issues.some((i: any) => i.code === "FRAME_COUNT"));
    return true;
  });
  assert.equal(regenBodies().length, 0, "unavailable eligibility made no paid call");

  // A tampered managed raw output has the same explicit unavailable state, never a delivery fallback.
  const okParent = await makeT2vaParent(H3_OK2);
  const rawSha = (okParent.params as any).segments[0].rawOutputMedia.sha256;
  fs.rmSync(path.join(process.env.H3_STUDIO_DATA_DIR!, "assets", rawSha), { recursive: true, force: true });
  db.getDb().prepare("UPDATE jobs SET submitted_at = ?, created_at = ? WHERE id = ?").run(Date.now() - 8 * 86400000, Date.now() - 8 * 86400000, okParent.id);
  await assert.rejects(svc.estimateUpscale(okParent.id), (e: any) => {
    assert.ok(e.details.issues.some((i: any) => i.code === "RAW_UNAVAILABLE"));
    return true;
  });

  // Legacy take without frozen provenance: source-task-only, no fabricated inputs.
  const { jobs } = await core();
  const legacy = jobs.createJob({
    provider: "minimax", kind: "h3_generate", lane: "generate", label: "legacy",
    params: {
      mode: "t2va", prompt: "legacy", finalPrompt: "legacy", resolution: "768P", duration: 4, ratio: "16:9",
      referenceImages: [], referenceVideos: [], audioReference: null, soundtrack: "h3", warnings: [],
      segments: [{ index: 0, start: 0, end: 4, durationParam: 4, trimTo: null, status: "succeeded", taskId: "legacy_task_1", output: H3_OK }],
    },
    estimate: { provider: "minimax", totalUsd: 0.32, lines: [], units: { kind: "seconds", value: 4 }, notes: [] },
    source: "dashboard",
  });
  jobs.patchJob(legacy.id, { status: "succeeded" });
  const frozen = await (await core()).admission.freezeUpscaleInputs(jobs.getJob(legacy.id)!);
  assert.equal(frozen.sourceInputsReplayable, false);
  assert.equal(frozen.manifest.media.length, 0, "legacy inputs are never filled from current paths");
  const legacyEst = await svc.estimateUpscale(legacy.id);
  assert.equal(legacyEst.eligibility.sourceTask.available, true);
  assert.equal(legacyEst.eligibility.fallback.available, false);
  resetCalls();
  sourceTaskMode = "whitelist";
  const failed = await svc.submitUpscale(legacy.id, { source: "dashboard" });
  const legacyDone = await waitFor(failed.id, (s) => s === "succeeded" || s === "failed");
  assert.equal(legacyDone.status, "failed");
  assert.equal(regenBodies().length, 1, "no content fallback for legacy");
  assert.match(legacyDone.error ?? "", /original inputs|fallback is unavailable/i);
});

test("restart audit: accepted attempt is adopted; ambiguous attempt holds unknown; fallback attempt2 is never overwritten", async () => {
  const { svc, jobs, prov, plan, admission, secrets, h3run } = await core();
  const parent = await makeT2vaParent();
  resetCalls();
  sourceTaskMode = "allow";

  async function makeChild(label: string) {
    const { params, estimate } = plan.planUpscale(jobs.getJob(parent.id)!);
    const frozen = await admission.freezeUpscaleInputs(jobs.getJob(parent.id)!);
    const child = jobs.createJob({
      provider: "minimax", kind: "h3_upscale", lane: "generate", label,
      params: { ...params, providerConnectionGeneration: secrets.currentConnectionGeneration("minimax") },
      estimate, parentId: parent.id, source: "dashboard",
    });
    prov.createJobProvenance({ jobId: child.id, parentJobId: parent.id, operation: "regenerate", compilerVersion: "h3studio-raw-v1", manifest: frozen.manifest, rateSnapshot: prov.MINIMAX_H3_RATE_V1, routeDecision: { route: "regenerate-2k" } });
    prov.createBudgetReservation({ jobId: child.id, quoteMicroUsd: prov.usdToMicroUsd(estimate.totalUsd), reason: "test" });
    return child;
  }

  // Provider accepted, but the process died before the segment task id was saved.
  const c1 = await makeChild("adopt-accepted");
  prov.recordProviderTaskCost({ jobId: c1.id, segmentIndex: 1, attemptIndex: 1, operation: "regenerate", state: "accepted", providerTaskId: "preaccepted_task", evidence: "unknown", submittedAt: Date.now() });
  await h3run.advanceH3(jobs.getJob(c1.id)!, { extend() {} });
  assert.equal(regenBodies().length, 0, "accepted task was adopted, never resubmitted");
  assert.equal((jobs.getJob(c1.id)!.params as any).segments[0].taskId, "preaccepted_task");
  assert.equal(jobs.getJob(c1.id)!.status, "submitted");

  // Crash mid-request: submitting with no task id is unknown, holds funds and does not retry.
  const c2 = await makeChild("ambiguous-submitting");
  prov.recordProviderTaskCost({ jobId: c2.id, segmentIndex: 1, attemptIndex: 1, operation: "regenerate", state: "submitting", evidence: "unknown", submittedAt: Date.now() });
  await h3run.advanceH3(jobs.getJob(c2.id)!, { extend() {} });
  assert.equal(regenBodies().length, 0, "ambiguous attempt was not retried");
  const c2done = jobs.getJob(c2.id)!;
  assert.equal(c2done.status, "failed");
  assert.match(c2done.error ?? "", /SUBMISSION_UNKNOWN/);
  assert.equal(prov.getBudgetReservation(c2.id)!.state, "open");

  // Source-task refusal persisted, fallback attempt2 accepted before a crash: adopt attempt2.
  const c3 = await makeChild("adopt-fallback");
  prov.recordProviderTaskCost({ jobId: c3.id, segmentIndex: 1, attemptIndex: 1, operation: "regenerate", state: "rejected", evidence: "confirmed_zero", reconciledAt: Date.now() });
  prov.recordProviderTaskCost({ jobId: c3.id, segmentIndex: 1, attemptIndex: 2, operation: "regenerate", state: "accepted", providerTaskId: "preaccepted_fallback", evidence: "unknown", submittedAt: Date.now() });
  const c3params = c3.params as any;
  c3params.segments[0].sourceTaskRefusal = "whitelist";
  jobs.patchJob(c3.id, { params: c3params });
  await h3run.advanceH3(jobs.getJob(c3.id)!, { extend() {} });
  assert.equal(regenBodies().length, 0);
  assert.equal((jobs.getJob(c3.id)!.params as any).segments[0].taskId, "preaccepted_fallback");
  assert.equal((jobs.getJob(c3.id)!.params as any).segments[0].attemptIndex, 2);
});

test("source-task refusal classification is limited to documented whitelist/expired-task refusals", async () => {
  const { regen } = await core();
  const { ProviderError } = await import("../src/core/providers/errors.js");
  const now = Date.now();
  const old = now - regen.SOURCE_TASK_QUERY_WINDOW_MS - 1;
  const fresh = now - 1000;

  const whitelist = regen.classifySourceTaskRefusal(new ProviderError("minimax", 400, "bad_request_error", "requires whitelist"), fresh, now);
  assert.equal(whitelist.fallbackAllowed, true);
  assert.equal((whitelist as any).kind, "whitelist");
  const whiteList = regen.classifySourceTaskRefusal(new ProviderError("minimax", 403, "forbidden", "White List access is required"), fresh, now);
  assert.equal(whiteList.fallbackAllowed, true);
  const expired = regen.classifySourceTaskRefusal(new ProviderError("minimax", 404, "not_found", "invalid task_id"), old, now);
  assert.equal(expired.fallbackAllowed, true);
  assert.equal((expired as any).kind, "expired_source");
  const freshInvalid = regen.classifySourceTaskRefusal(new ProviderError("minimax", 400, "bad_request_error", "invalid task_id"), fresh, now);
  assert.equal(freshInvalid.fallbackAllowed, false);
  const auth = regen.classifySourceTaskRefusal(new ProviderError("minimax", 401, "authorized_error", "whitelist invalid api key"), fresh, now);
  assert.equal(auth.fallbackAllowed, false);
  const balance = regen.classifySourceTaskRefusal(new ProviderError("minimax", 402, "insufficient_balance", "insufficient balance"), fresh, now);
  assert.equal(balance.fallbackAllowed, false);
  const rate = regen.classifySourceTaskRefusal(new ProviderError("minimax", 429, "rate_limit", "whitelist rate limited"), fresh, now);
  assert.equal(rate.fallbackAllowed, false);
  const server = regen.classifySourceTaskRefusal(new ProviderError("minimax", 503, "internal_error", "whitelist unavailable"), fresh, now);
  assert.equal(server.fallbackAllowed, false);
  const network = regen.classifySourceTaskRefusal(new TypeError("fetch failed"), fresh, now);
  assert.equal(network.fallbackAllowed, false);
  const noTask = regen.classifySourceTaskRefusal(new ProviderError("minimax", 200, "no_task_id", "MiniMax returned no task_id"), fresh, now);
  assert.equal(noTask.fallbackAllowed, false);
});

test("source-task ownership is bound to the recorded connection; fallback stays available from frozen bytes", async () => {
  const { svc, secrets } = await core();
  const parent = await makeT2vaParent();
  resetCalls();
  await new Promise((r) => setTimeout(r, 500)); // let any last poll settle before rotating the key
  try {
    secrets.setKey("minimax", "mm-test-key-other-0123456789");
    const est = await svc.estimateUpscale(parent.id);
    assert.equal(est.eligibility.sourceTask.available, false, "a task from another account connection is not claimed as owned");
    assert.match(est.eligibility.sourceTask.reason, /different MiniMax connection/);
    assert.equal(est.eligibility.fallback.available, true, "local frozen bytes remain a valid fallback route");
  } finally {
    secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  }
  assert.equal(regenBodies().length, 0, "ownership check made no paid capability probe");
});

test("regeneration request variants are mutually exclusive before any network call", async () => {
  const { minimax } = await core();
  resetCalls();
  await assert.rejects(
    minimax.createRegeneration({ model: "MiniMax-H3", source_task_id: "task_1", content: [{ type: "text", text: "x" }], resolution: "2K" } as any),
    /exactly one of source_task_id or content/,
  );
  assert.equal(regenBodies().length, 0);
});
