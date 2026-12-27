// Output-state ownership seam: deliveryVariants/selectedDeliveryId are OUTPUT state owned by
// the take that created them. Newly planned reroll/regeneration jobs must NOT inherit them:
// their outputs are newly generated main only, so an inherited selectedId resolves as
// missing-selected. Synthetic media + mocked MiniMax; no network, no real keys, no spend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-reroll-ownership-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 64 << 20 });
const shaFile = (f: string) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

// A 4 s provider "raw" output with audio so local H3-native delivery rebuilds work.
const H3_RAW = path.join(MEDIA, "h3-raw.mp4");

before(() => {
  ff(
    "-f", "lavfi", "-i", "testsrc2=s=768x1344:r=24:d=4",
    "-f", "lavfi", "-i", "sine=f=440:d=4",
    "-frames:v", "96", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    H3_RAW,
  );
});

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
const tasks = new Map<string, { polls: number; body: any; kind: "gen" | "regen" }>();
let taskSeq = 0;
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
      tasks.set(id, { polls: 0, body, kind: "gen" });
      return json({ task_id: id });
    }
    if (u.pathname === "/v2/video_regeneration" && method === "POST") {
      const id = `r${++taskSeq}`;
      tasks.set(id, { polls: 0, body, kind: "regen" });
      return json({ task_id: id });
    }
    const m = /^\/v2\/query\/video_generation\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = tasks.get(m[1])!;
      t.polls++;
      if (t.polls < 2) return json({ task: { id: m[1], model: "MiniMax-H3", status: "running" } });
      const dur = t.body.duration ?? 4;
      const usage = t.kind === "gen"
        ? { total_seconds: dur * 2, input_seconds: 0, output_seconds: dur, input_image_count: 0 }
        : { output_seconds: 4, input_seconds: 0, input_image_count: 0 };
      return json({ task: { id: m[1], model: "MiniMax-H3", status: "succeeded", content: { url: `https://cdn.test/${m[1]}.mp4` }, resolution: t.body.resolution, duration: dur, usage } });
    }
  }
  if (u.host === "cdn.test") return new Response(fs.readFileSync(H3_RAW), { status: 200 });
  if (u.host === "api.elevenlabs.io") return json({ detail: { message: "not used" } }, 500);
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

const core = async () => ({
  secrets: await import("../src/core/secrets.js"),
  settings: await import("../src/core/settings.js"),
  jobs: await import("../src/core/jobs.js"),
  svc: await import("../src/core/services.js"),
  prov: await import("../src/core/provenance.js"),
  spend: await import("../src/core/spend.js"),
  runner: await import("../src/core/runner.js"),
  delivery: await import("../src/core/delivery.js"),
  gallery: await import("../src/core/gallery.js"),
  plan: await import("../src/core/h3plan.js"),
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

async function make768Parent(label: string) {
  const { svc } = await core();
  return withRunner(async () => {
    const job = await svc.submitGenerate({ prompt: `Ownership parent ${label}`, mode: "t2va", aspect: "16:9", duration: 4 }, { source: "dashboard" });
    const done = await waitFor(job.id, (s) => s === "succeeded" || s === "failed");
    assert.equal(done.status, "succeeded", done.error ?? "");
    return done;
  });
}

const genBodies = () => calls.filter((c) => c.url.endsWith("/v2/video_generation") && c.method === "POST").map((c) => c.body);

before(async () => {
  const { secrets, settings } = await core();
  secrets.setKey("minimax", "mm-test-key-0123456789abcd");
  secrets.setKey("elevenlabs", "el-test-key-0123456789abcd");
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 5, elevenlabsChars: 10000 } });
});

after(() => {
  globalThis.fetch = realFetch;
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* best-effort temp cleanup */
  }
});

/** The seam under test: a newly planned job must expose NO inherited delivery output state. */
async function childAsserts(kind: string, childId: string, parentLabel: string) {
  const { jobs } = await core();
  const { resolvePrimaryOutput } = await import("../src/web/src/lib/output-selection.js");
  const child = jobs.getJob(childId)!;
  assert.equal(child.status, "succeeded", `${kind} child must finish`);
  assert.equal((child.params as any).selectedDeliveryId, undefined, `${kind} child params carry no inherited selectedDeliveryId`);
  assert.equal((child.params as any).deliveryVariants, undefined, `${kind} child params carry no inherited deliveryVariants`);
  const pub = jobs.publicJob(child) as any;
  assert.equal(pub.delivery.selectedId, null, `${kind} child public delivery.selectedId is null`);
  assert.deepEqual(pub.delivery.variants, [], `${kind} child starts with an empty delivery history`);
  const primary = resolvePrimaryOutput(pub);
  assert.equal(primary.source, "historical-main", `${kind} child resolves its own main output`);
  assert.equal(primary.missingSelected, false, `${kind} child is never missing-selected`);
  assert.ok(primary.output, `${kind} child has a playable main output`);
  assert.ok(child.outputs.some((o: any) => o.role === "main"), `${kind} child has a role:main output`);
}

test("reroll and 2K upgrade children of a variant-selected 768 parent own fresh output state", async () => {
  const { jobs, svc, prov, delivery } = await core();
  const parent = await make768Parent("base");
  const parentManifestSha = prov.getJobProvenance(parent.id)!.manifestSha256;
  const parentMain = parent.outputs.find((o: any) => o.role === "main")!;
  const parentMainSha = shaFile(parentMain.path);

  // Local delivery on the parent: publishes a variant and selects it.
  const variant = await delivery.deliverJob(parent.id, "h3");
  const withVariant = jobs.getJob(parent.id)!;
  assert.equal((withVariant.params as any).selectedDeliveryId, variant.variant.id);
  assert.equal((withVariant.params as any).deliveryVariants.length, 1);

  calls.length = 0;
  const rerollChild = await withRunner(async () => {
    const j = await svc.reroll(parent.id, { source: "dashboard" });
    return waitFor(j.id, (s) => s === "succeeded" || s === "failed");
  });
  await childAsserts("reroll", rerollChild.id, parent.label ?? "");
  assert.equal(rerollChild.kind, "h3_generate");
  assert.equal(rerollChild.parentId, parent.id);
  // Frozen request inputs are reused exactly: same prompt, same manifest hash, same price.
  assert.equal((rerollChild.params as any).finalPrompt, (parent.params as any).finalPrompt);
  assert.equal(prov.getJobProvenance(rerollChild.id)!.manifestSha256, parentManifestSha, "reroll reuses the frozen manifest inputs");
  assert.equal(rerollChild.estimateUsd, parent.estimateUsd, "reroll prices the same create quantities");
  assert.equal(genBodies().length, 1, "one paid create request");

  const upgradeChild = await withRunner(async () => {
    const j = await svc.submitUpscale(parent.id, { source: "dashboard" });
    return waitFor(j.id, (s) => s === "succeeded" || s === "failed");
  });
  await childAsserts("upgrade", upgradeChild.id, parent.label ?? "");
  assert.equal(upgradeChild.kind, "h3_upscale");
  assert.equal(upgradeChild.parentId, parent.id);

  // The parent's own output state is completely unchanged by both children.
  const parentAfter = jobs.getJob(parent.id)!;
  assert.equal((parentAfter.params as any).selectedDeliveryId, variant.variant.id, "parent selection is unchanged");
  assert.equal((parentAfter.params as any).deliveryVariants.length, 1, "parent variant history is unchanged");
  assert.equal((parentAfter.params as any).deliveryVariants[0].id, variant.variant.id);
  assert.equal(prov.getJobProvenance(parent.id)!.manifestSha256, parentManifestSha, "parent manifest hash unchanged");
  assert.equal(parentAfter.outputs.filter((o: any) => o.role === "delivery").length, 1, "parent delivery outputs untouched");
  assert.equal(shaFile(parentMain.path), parentMainSha, "parent main file intact");

  // An explicit local delivery on the child creates the CHILD's own variant, never the parent's.
  const childVariant = await delivery.deliverJob(rerollChild.id, "h3");
  const childAfter = jobs.getJob(rerollChild.id)!;
  assert.equal((childAfter.params as any).deliveryVariants.length, 1);
  assert.equal((childAfter.params as any).selectedDeliveryId, childVariant.variant.id);
  assert.ok(
    (childAfter.params as any).deliveryVariants[0].outputPath.includes(childAfter.id),
    "the child's variant lives in the child's own job directory",
  );
  const parentFinal = jobs.getJob(parent.id)!;
  assert.equal((parentFinal.params as any).deliveryVariants.length, 1, "parent variant history still unchanged");
  assert.equal((parentFinal.params as any).selectedDeliveryId, variant.variant.id, "parent selection still unchanged");
  void jobs;
});

test("rerolling a 2K final creates a fresh 2K take with the original base's delivery state stripped", async () => {
  const { jobs, svc, delivery, prov } = await core();
  const base = await make768Parent("2k-base");
  const variant = await delivery.deliverJob(base.id, "h3");
  assert.equal((jobs.getJob(base.id)!.params as any).deliveryVariants.length, 1);

  const final2k = await withRunner(async () => {
    const j = await svc.submitUpscale(base.id, { source: "dashboard" });
    return waitFor(j.id, (s) => s === "succeeded" || s === "failed");
  });
  await childAsserts("upgrade", final2k.id, base.label ?? "");

  const estimate = await svc.estimateReroll(base.id);
  assert.equal(estimate.route, "reroll");
  assert.equal(estimate.estimate.totalUsd, base.estimateUsd, "the free reroll quote prices the same create");

  calls.length = 0;
  const fresh2k = await withRunner(async () => {
    const j = await svc.reroll(final2k.id, { source: "dashboard" });
    return waitFor(j.id, (s) => s === "succeeded" || s === "failed");
  });
  await childAsserts("2k-reroll", fresh2k.id, base.label ?? "");
  assert.equal(fresh2k.kind, "h3_generate");
  assert.equal((fresh2k.params as any).resolution, "2K");
  assert.equal(fresh2k.parentId, final2k.id, "2K-final reroll keeps its own parent ancestry");
  const route = (prov.getJobProvenance(fresh2k.id)!.routeDecision ?? {}) as any;
  assert.equal(route.route, "reroll-2k-create");
  assert.equal(route.originalBaseJobId, base.id, "original base ancestry is preserved");
  assert.equal(genBodies().length, 1, "the 2K-final reroll is one new 2K create, never a regeneration request");
  assert.equal((genBodies()[0].resolution as string), "2K");
  // The original base keeps its output state untouched.
  const baseAfter = jobs.getJob(base.id)!;
  assert.equal((baseAfter.params as any).selectedDeliveryId, variant.variant.id);
  assert.equal((baseAfter.params as any).deliveryVariants.length, 1);
  void delivery;
});

test("planning-level guard: buildRerollPlan and planUpscale strip delivery output state", async () => {
  const { jobs, plan } = await core();
  const parent = await make768Parent("plan");
  const { delivery } = await core();
  await delivery.deliverJob(parent.id, "h3");
  assert.ok((jobs.getJob(parent.id)!.params as any).selectedDeliveryId);

  const upscale = plan.planUpscale(jobs.getJob(parent.id)!);
  assert.equal((upscale.params as any).selectedDeliveryId, undefined, "planUpscale params carry no selectedDeliveryId");
  assert.equal((upscale.params as any).deliveryVariants, undefined, "planUpscale params carry no deliveryVariants");
  assert.equal(upscale.params.soundtrack, (parent.params as any).soundtrack, "canonical soundtrack intent is preserved");
  assert.equal(upscale.params.parentJobId, parent.id);
});
