import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-elements-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const CHAR_IMG = path.join(TMP, "char.png");
const LOC_IMG = path.join(TMP, "loc.png");
const PROP_IMG = path.join(TMP, "prop.png");
const GEN_IMG = path.join(TMP, "generated.png");

execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=navy:s=768x1344:r=24:d=1", "-frames:v", "1", CHAR_IMG]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=teal:s=1280x720:r=24:d=1", "-frames:v", "1", LOC_IMG]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=maroon:s=768x768:r=24:d=1", "-frames:v", "1", PROP_IMG]);
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=darkgreen:s=1280x720:r=24:d=1", "-frames:v", "1", GEN_IMG]);
const GEN_BYTES = fs.readFileSync(GEN_IMG);

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.endsWith("/v1/image_generation")) {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const n = Number(body.n ?? 1);
    return new Response(
      JSON.stringify({
        id: "mm_img_task_001",
        data: {
          image_urls: Array.from({ length: n }, (_, i) => `https://cdn.minimax.mock/out-${i + 1}.png`),
        },
        base_resp: { status_code: 0, status_msg: "success" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (url.startsWith("https://cdn.minimax.mock/")) {
    return new Response(GEN_BYTES, { status: 200, headers: { "content-type": "image/png" } });
  }
  throw new Error(`Unexpected outbound fetch in test: ${url}`);
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook } = await import("../src/core/provenance.js");
const { setKey } = await import("../src/core/secrets.js");
const { startRunner, stopRunner } = await import("../src/core/runner.js");

after(async () => {
  await stopRunner();
  globalThis.fetch = realFetch;
});

setKey("minimax", "sk-test-minimax-key-1234567890");
startRunner();

const now = Date.now();
getDb()
  .prepare(
    "INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_el', 'Clara Vance', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Clara Voice', '[]', NULL, '{}', ?, ?)",
  )
  .run(now, now);

const LOOK = await insertCharacterLook({
  characterId: "pr_el",
  lookKey: "main",
  revision: 1,
  displayName: "Clara Anchor v1",
  state: "locked",
  orderedAssets: [{ assetSha256: (await snapshotAsset(CHAR_IMG)).sha256, displayName: "char.png", ordinal: 1 }],
  continuityNotes: "Charcoal blazer and silver press pin.",
  visualLook: "crisp broadcast look",
  voiceConfig: null,
  lockedAt: now,
});
getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = 'pr_el'").run(LOOK.id);

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown) =>
  app.fetch(
    new Request(`http://127.0.0.1:4310${p}`, {
      method,
      headers: { host: "127.0.0.1:4310", ...H },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

test("Universal @Elements Vault lifecycle: create, draft-gate, lock, immutable 409, fork & archive", async () => {
  const createLoc = await req("POST", "/api/elements", {
    kind: "location",
    name: "Newsroom Set",
    continuityNotes: "Curved glass desk with warm tungsten city skyline behind.",
    imagePaths: [LOC_IMG],
  });
  assert.equal(createLoc.status, 200);
  const locEl = (await createLoc.json()).element;
  const locRevId = locEl.revisions[0].id;
  assert.equal(locEl.revisions[0].state, "draft");

  // Unlocked draft must be rejected on compile (422 ELEMENT_NOT_LOCKED)
  const draftCompile = await req("POST", "/api/presets/compile", {
    motionPreset: { id: "locked-presenter", version: 1 },
    lookRevisionId: LOOK.id,
    elementRevisionIds: [locRevId],
    fields: {},
    duration: 6,
    aspect: "16:9",
    resolutionPolicy: "preview_first",
    deliverySoundtrack: "h3",
  });
  assert.equal(draftCompile.status, 422);
  assert.equal((await draftCompile.json()).code, "ELEMENT_NOT_LOCKED");

  // Lock location
  const lockedLocRes = await req("POST", `/api/element-revisions/${locRevId}/lock`, { makeDefault: true });
  assert.equal(lockedLocRes.status, 200);
  const lockedLoc = (await lockedLocRes.json()).element;
  assert.equal(lockedLoc.defaultRevisionId, locRevId);
  assert.equal(lockedLoc.revisions[0].state, "locked");

  // Editing locked revision returns 409 ELEMENT_LOCKED
  const editLocked = await req("PATCH", `/api/element-revisions/${locRevId}`, { continuityNotes: "mutated" });
  assert.equal(editLocked.status, 409);
  assert.equal((await editLocked.json()).code, "ELEMENT_LOCKED");

  // Fork creates draft v2 while keeping v1 locked
  const forkedRes = await req("POST", `/api/element-revisions/${locRevId}/fork`, {});
  assert.equal(forkedRes.status, 200);
  const forkedEl = (await forkedRes.json()).element;
  assert.equal(forkedEl.revisions.length, 2);
  assert.equal(forkedEl.revisions[0].state, "draft");
  assert.equal(forkedEl.revisions[0].revision, 2);

  // Create & lock a prop + a HEX palette style element
  const propEl = (
    await (
      await req("POST", "/api/elements", {
        kind: "prop",
        name: "Vintage Brass Mic",
        continuityNotes: "1950s brushed-brass broadcast ribbon microphone.",
        imagePaths: [PROP_IMG],
      })
    ).json()
  ).element;
  const propRevId = propEl.revisions[0].id;
  await req("POST", `/api/element-revisions/${propRevId}/lock`, {});

  const styleEl = (
    await (
      await req("POST", "/api/elements", {
        kind: "style",
        name: "Neon Noir Grade",
        visualStyle: "deep teal shadows and crimson neon practicals",
        hexPalette: ["#e63946", "#1d3557", "#2a9d8f"],
      })
    ).json()
  ).element;
  const styleRevId = styleEl.revisions[0].id;
  await req("POST", `/api/element-revisions/${styleRevId}/lock`, {});

  // Compile camera template with character look + all 3 locked @Elements
  const compileRes = await req("POST", "/api/presets/compile", {
    motionPreset: { id: "locked-presenter", version: 1 },
    lookRevisionId: LOOK.id,
    elementRevisionIds: [locRevId, propRevId, styleRevId],
    fields: { action: "delivers the midnight bulletin" },
    duration: 6,
    aspect: "16:9",
    resolutionPolicy: "preview_first",
    deliverySoundtrack: "h3",
  });
  assert.equal(compileRes.status, 200);
  const compiled = (await compileRes.json()).compiled;
  assert.equal(compiled.orderedMedia.length, 3, "1 character image + 1 location image + 1 prop image");
  assert.match(compiled.finalPrompt, /World & Elements:/);
  assert.match(compiled.finalPrompt, /Image 2 is the reference for Location "Newsroom Set"/);
  assert.match(compiled.finalPrompt, /Image 3 is the reference for Prop "Vintage Brass Mic"/);
  assert.match(compiled.finalPrompt, /Enforce color palette HEX #E63946, #1D3557, #2A9D8F/);

  // Characterless shot switches to ref2va when location element has reference image
  const envCompile = await (
    await req("POST", "/api/presets/compile", {
      motionPreset: { id: "static-wide-tableau", version: 1 },
      elementRevisionIds: [locRevId],
      fields: { action: "rain streaks down the newsroom glass" },
      duration: 6,
      aspect: "16:9",
      resolutionPolicy: "preview_first",
      deliverySoundtrack: "h3",
    })
  ).json();
  assert.equal(envCompile.compiled.mode, "ref2va");
  assert.equal(envCompile.compiled.orderedMedia.length, 1);
});

test("Keyframe Lab (Soul): turnaround sheet estimate, paid submit, ledger settlement & promote-upload handoff", async () => {
  const estRes = await req("POST", "/api/estimate/image", {
    prompt: "Clara standing confident in the newsroom",
    aspect: "16:9",
    count: 2,
    sheetPreset: "turnaround_3view",
    lookRevisionId: LOOK.id,
  });
  assert.equal(estRes.status, 200);
  const est = await estRes.json();
  assert.equal(est.estimate.totalUsd, 0.007);
  assert.equal(est.estimate.units.kind, "images");
  assert.equal(est.estimate.units.value, 2);
  assert.match(est.compiledPrompt, /Character turnaround model sheet/);
  assert.match(est.compiledPrompt, /Clara Vance/);

  const idempotencyKey = "idem-keyframe-test-001";
  const subRes = await req("POST", "/api/jobs/image", {
    prompt: "Clara standing confident in the newsroom",
    aspect: "16:9",
    count: 2,
    sheetPreset: "turnaround_3view",
    lookRevisionId: LOOK.id,
    quoteId: est.quote.quoteId,
    idempotencyKey,
  });
  assert.equal(subRes.status, 200);
  const jobId = (await subRes.json()).job.id;

  // Idempotent replay returns exact same job
  const replayRes = await req("POST", "/api/jobs/image", {
    prompt: "Clara standing confident in the newsroom",
    aspect: "16:9",
    count: 2,
    sheetPreset: "turnaround_3view",
    lookRevisionId: LOOK.id,
    quoteId: est.quote.quoteId,
    idempotencyKey,
  });
  assert.equal((await replayRes.json()).job.id, jobId);

  // Wait for runner to settle the image job
  let finalJob: any = null;
  for (let i = 0; i < 40; i++) {
    const r = await (await req("GET", `/api/jobs/${jobId}`)).json();
    if (r.job.status === "succeeded" || r.job.status === "failed") {
      finalJob = r.job;
      break;
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(finalJob, "image job finished");
  assert.equal(finalJob.status, "succeeded", finalJob.error ?? "");
  assert.equal(finalJob.outputs.length, 2);
  assert.equal(finalJob.actual_usd, 0.007);

  // Verify ledger & reservation closure
  const ledgerRow = getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(jobId) as any;
  assert.ok(ledgerRow);
  assert.equal(ledgerRow.amount_usd, 0.007);
  assert.equal(ledgerRow.units_kind, "images");
  assert.equal(ledgerRow.units, 2);

  const openRes = getDb().prepare("SELECT * FROM budget_reservations WHERE job_id = ? AND state = 'open'").get(jobId);
  assert.equal(openRes, undefined, "reservation closed upon settlement");

  // Promote generated keyframe to Upload for 1-click Send to Video (Start Frame)
  const promRes = await req("POST", `/api/jobs/${jobId}/promote-upload`, { outputIndex: 0 });
  assert.equal(promRes.status, 200);
  const promoted = (await promRes.json()).upload;
  assert.equal(promoted.kind, "image");
  assert.ok(fs.existsSync(promoted.path));
});
