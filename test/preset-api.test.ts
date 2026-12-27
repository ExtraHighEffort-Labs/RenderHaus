// Free motion-preset HTTP routes (higgsfield §6) against the real Hono app with an isolated
// data dir: flag gating, DTO shapes, structured 422s, quote persistence, HTTP/MCP-style
// equivalence, and no keys needed. No network (fetch throws), no provider calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-preset-api-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("network disabled in preset-api tests");
}) as typeof fetch;

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const IMAGES = ["red", "green", "blue"].map((c, i) => {
  const p = path.join(MEDIA, `ref${i + 1}.png`);
  ff("-f", "lavfi", "-i", `color=c=${c}:s=768x1344:r=24:d=1`, "-frames:v", "1", p);
  return p;
});
const AUDIO = path.join(MEDIA, "voice.mp3");
ff("-f", "lavfi", "-i", "sine=f=440:d=8.67", "-f", "mp3", AUDIO);

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook } = await import("../src/core/provenance.js");

const now = Date.now();
getDb().prepare("INSERT INTO presets (id, name, role, ref_images, created_at, updated_at) VALUES ('pr_api_chet', 'Chet Weights', 'anchor', '[]', ?, ?)").run(now, now);
const LOOK = insertCharacterLook({
  characterId: "pr_api_chet",
  lookKey: "default",
  revision: 1,
  displayName: "Default On-Air v1",
  state: "locked",
  orderedAssets: await Promise.all(IMAGES.map(async (f, i) => ({ assetSha256: (await snapshotAsset(f)).sha256, displayName: path.basename(f), ordinal: i + 1 }))),
  continuityNotes: "",
  visualLook: null,
  lockedAt: now,
});

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown, headers: Record<string, string> = H) =>
  app.fetch(new Request(`http://127.0.0.1:4310${p}`, { method, headers: { host: "127.0.0.1:4310", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }));

const reqBody = (over: Record<string, unknown> = {}) => ({
  motionPreset: { id: "locked-presenter", version: 1 },
  lookRevisionId: LOOK.id,
  fields: {},
  duration: 10,
  aspect: "9:16",
  resolutionPolicy: "preview_first",
  deliverySoundtrack: "h3",
  ...over,
});

// ---------------------------------------------------------------- guards

test("mutations need the X-H3-Studio header", async () => {
  const r = await req("POST", "/api/presets/compile", reqBody(), { "content-type": "application/json" });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /Missing X-H3-Studio header/);
});

// ---------------------------------------------------------------- catalog

test("GET /api/motion-presets lists all 28 released entries without template text", async () => {
  const { MOTION_PRESET_IDS } = await import("../src/core/motion-presets.js");
  const r = await req("GET", "/api/motion-presets");
  assert.equal(r.status, 200);
  const { presets } = await r.json();
  assert.equal(presets.length, 28);
  assert.deepEqual(presets.map((p: any) => p.id).sort(), [...MOTION_PRESET_IDS].sort());
  for (const p of presets) {
    assert.deepEqual(Object.keys(p).sort(), ["active", "defaults", "description", "fieldSchema", "id", "name", "version"]);
    assert.equal(p.version, 1);
    assert.equal(p.active, true);
    assert.ok(p.defaults.duration >= 4 && p.defaults.duration <= 15);
    assert.ok(Array.isArray((p.fieldSchema as any).fields));
  }
  const all = await req("GET", "/api/motion-presets?includeInactive=1");
  assert.equal((await all.json()).presets.length, 28);
});

// ---------------------------------------------------------------- compile

test("POST /api/presets/compile returns {compiled,validation,warnings} and matches the service byte-for-byte", async () => {
  const { compileMotionTemplateRequest } = await import("../src/core/preset-services.js");
  const body = reqBody({ script: "Good evening.", audioReference: { path: AUDIO }, duration: "auto" });
  const r = await req("POST", "/api/presets/compile", body);
  assert.equal(r.status, 200);
  const json = await r.json();
  assert.deepEqual(Object.keys(json).sort(), ["compiled", "validation", "warnings"]);
  assert.equal(json.validation.duration.resolvedSeconds, 9);
  assert.equal(json.validation.duration.basis, "audio");
  assert.equal(json.compiled.mode, "ref2va");
  assert.ok(json.compiled.finalPrompt.includes('Line: "Good evening."'));
  const direct = await compileMotionTemplateRequest(body);
  assert.equal(json.compiled.finalPrompt, direct.compiled.finalPrompt);
  assert.equal(json.compiled.requestHash, direct.compiled.requestHash);
  assert.equal(json.compiled.manifestSha256, direct.compiled.manifestSha256);
  assert.deepEqual(json.compiled.orderedMedia, direct.compiled.orderedMedia);
});

test("compile and estimate need no provider keys", async () => {
  const status = await (await req("GET", "/api/status")).json();
  assert.equal(status.ready, false, "no keys configured in this data dir");
  const c = await req("POST", "/api/presets/compile", reqBody());
  assert.equal(c.status, 200);
  const e = await req("POST", "/api/estimate/preset", reqBody());
  assert.equal(e.status, 200);
});

test("structured 422s for template, field, look, duration and audio failures", async () => {
  const cases: [Record<string, unknown>, string, string | RegExp][] = [
    [reqBody({ motionPreset: { id: "locked-presenter", version: 2 } }), "INVALID_TEMPLATE_INPUT", /Unknown motion preset "locked-presenter" version 2/],
    [reqBody({ fields: { mood: "dour" } }), "INVALID_TEMPLATE_INPUT", /Unknown template field "mood"/],
    [reqBody({ firstFrame: IMAGES[0] }), "INVALID_TEMPLATE_INPUT", /Unknown request field "firstFrame"/],
    [reqBody({ aspect: "adaptive" }), "INVALID_TEMPLATE_INPUT", /concrete ratio/],
    [reqBody({ duration: 16 }), "INVALID_TEMPLATE_INPUT", /duration must be "auto" or a whole number/],
    [reqBody({ lookRevisionId: "look_nope" }), "LOOK_NOT_FOUND", /No look revision look_nope/],
    [reqBody({ audioReference: { path: path.join(MEDIA, "missing.mp3") }, script: "x" }), "INVALID_TEMPLATE_INPUT", /Audio reference file not found/],
    [reqBody({ script: "orphan line" }), "INVALID_TEMPLATE_INPUT", /script is set without an audio reference/],
  ];
  for (const [body, code, msg] of cases) {
    const r = await req("POST", "/api/presets/compile", body);
    assert.equal(r.status, 422, `${JSON.stringify(body.motionPreset)} ${String(msg)}`);
    const e = await r.json();
    assert.equal(e.code, code);
    assert.equal(e.retryable, false);
    assert.match(e.error, msg);
  }
  // fields[] accompanies field-level validation failures
  const field = await req("POST", "/api/presets/compile", reqBody({ aspect: "adaptive" }));
  assert.deepEqual((await field.json()).fields, ["aspect"]);
});

test("draft look is rejected with the I01 code, not compiled", async () => {
  const draft = insertCharacterLook({
    characterId: "pr_api_chet", lookKey: "wip", revision: 1, displayName: "WIP", state: "draft",
    orderedAssets: [{ assetSha256: (await snapshotAsset(IMAGES[0])).sha256, displayName: "ref", ordinal: 1 }], lockedAt: null,
  });
  const r = await req("POST", "/api/presets/compile", reqBody({ lookRevisionId: draft.id }));
  assert.equal(r.status, 422);
  const e = await r.json();
  assert.equal(e.code, "LOOK_NOT_LOCKED");
  assert.match(e.error, /still a draft/);
});

// ---------------------------------------------------------------- estimate + quote

test("POST /api/estimate/preset persists a fresh 5-minute quote each call with stable hashes", async () => {
  const quotesBefore = (getDb().prepare("SELECT COUNT(*) n FROM job_quotes").get() as any).n;
  const a = await (await req("POST", "/api/estimate/preset", reqBody({ duration: 9 }))).json();
  const b = await (await req("POST", "/api/estimate/preset", reqBody({ duration: 9 }))).json();
  assert.equal(a.estimate.totalUsd, 0.72, "9 s x $0.08 with three free images");
  assert.ok(a.quote.id.startsWith("quote_"));
  assert.equal(a.quote.expiresAt - a.quote.createdAt, 300_000);
  assert.equal(a.requestHash, b.requestHash);
  assert.equal(a.manifestHash, b.manifestHash);
  assert.notEqual(a.quote.id, b.quote.id);
  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM job_quotes").get() as any).n, quotesBefore + 2);
  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, 0, "estimate never creates a job");
  assert.equal((getDb().prepare("SELECT COUNT(*) n FROM budget_reservations").get() as any).n, 0, "no reservation");
  const stored = (getDb().prepare("SELECT request_hash, manifest_hash, rate_snapshot_json FROM job_quotes WHERE id = ?").get(a.quote.id) as any);
  assert.equal(stored.request_hash, a.requestHash);
  assert.equal(stored.manifest_hash, a.manifestHash);
  assert.ok(stored.rate_snapshot_json.includes("minimax-h3-base-2026-10-24"));
  assert.equal(a.basis.creationResolution, "768P");
  assert.equal(a.basis.referenceImages, 3);
});

// ---------------------------------------------------------------- HTTP / MCP-style equivalence

test("MCP snake_case mapping and direct camelCase requests compile identically", async () => {
  const { motionTemplateBody } = await import("../src/mcp/tools.js");
  const snakeArgs = {
    motion_preset: { id: "prop-attention", version: 1 },
    look_revision_id: LOOK.id,
    fields: { action: "presents the segment", foreground: "a brass desk lamp" },
    script: "Tonight's top story.",
    audio_reference: "el_20261024050124_c04739",
    duration: 9,
    aspect: "16:9",
    resolution_policy: "direct_2k",
    delivery_soundtrack: "h3",
    expected_keep_rate: 0.5,
    label: "Slot 3 opener",
  };
  // local MCP backend: the voice-job-or-local-path adapter passes job ids through
  const body = motionTemplateBody(snakeArgs, { jobId: "el_20261024050124_c04739" });
  assert.equal((body as any).audioReference.jobId, "el_20261024050124_c04739");
  assert.equal((body as any).motionPreset.id, "prop-attention");
  assert.equal((body as any).resolutionPolicy, "direct_2k");
  // the job does not exist in this data dir -> 422 without a stack trace, proving the route
  // receives exactly what the MCP tool sends
  const r = await req("POST", "/api/presets/compile", body);
  assert.equal(r.status, 422);
  assert.equal((await r.json()).code, "INVALID_TEMPLATE_INPUT");

  // with a real local audio path both doors produce the same bytes and hashes
  const viaMcp = motionTemplateBody({ ...snakeArgs, motion_preset: { id: "locked-presenter", version: 1 }, fields: {}, audio_reference: AUDIO }, { path: AUDIO });
  delete (viaMcp as any).expectedKeepRate;
  delete (viaMcp as any).label;
  const mcpRes = await (await req("POST", "/api/presets/compile", viaMcp)).json();
  const direct = await (await req("POST", "/api/presets/compile", reqBody({ script: "Tonight's top story.", audioReference: { path: AUDIO }, duration: 9, aspect: "16:9", resolutionPolicy: "direct_2k" }))).json();
  assert.equal(mcpRes.compiled.finalPrompt, direct.compiled.finalPrompt);
  assert.equal(mcpRes.compiled.requestHash, direct.compiled.requestHash);
  assert.equal(mcpRes.compiled.manifestSha256, direct.compiled.manifestSha256);
});

test("after()", () => {
  globalThis.fetch = realFetch;
});
