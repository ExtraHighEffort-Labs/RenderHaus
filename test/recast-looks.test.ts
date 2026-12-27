import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "recast-look-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const clip = path.join(tmp, "clip.mp4");
ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip);
const photos = ["red", "green", "blue", "yellow"].map((color) => {
  const file = path.join(tmp, `${color}.png`);
  ff("-f", "lavfi", "-i", `color=c=${color}:s=512x512:d=1`, "-frames:v", "1", file);
  return file;
});
const realFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = (async () => { calls++; throw new Error("Unexpected provider call"); }) as typeof fetch;
after(async () => {
  await runner.stopRunnerAndDrain();
  globalThis.fetch = realFetch;
  const { closeDb } = await import("../src/core/db.js");
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const { getDb } = await import("../src/core/db.js");
const { snapshotAsset, getAssetSnapshot } = await import("../src/core/asset-store.js");
const { insertCharacterLook, getJobProvenance } = await import("../src/core/provenance.js");
const { setKey } = await import("../src/core/secrets.js");
const { updateSettings } = await import("../src/core/settings.js");
const svc = await import("../src/core/services.js");
const gallery = await import("../src/core/gallery.js");
const { app } = await import("../src/server/app.js");
const { validatePreparedInputs } = await import("../src/core/h3run.js");
const { patchJob, getJob } = await import("../src/core/jobs.js");
const runner = await import("../src/core/runner.js");
runner.stopRunner();
const db = getDb();
const now = Date.now();
for (const [id, name] of [["char_a", "Guest"], ["char_b", "Other"]]) {
  db.prepare("INSERT INTO presets (id, name, role, ref_images, created_at, updated_at) VALUES (?, ?, 'anchor', '[]', ?, ?)").run(id, name, now, now);
}
const assets = await Promise.all(photos.map(async (file, i) => ({ assetSha256: (await snapshotAsset(file)).sha256, displayName: `Image ${i + 1}`, ordinal: i + 1 })));
const makeLook = (id: string, state: "locked" | "draft" | "archived", characterId = "char_a") => insertCharacterLook({
  characterId, lookKey: id, revision: 1, displayName: id, state, orderedAssets: assets,
  continuityNotes: "", visualLook: null, lockedAt: state === "locked" ? now : null,
});
const look = makeLook("On Air", "locked");
const draft = makeLook("Draft", "draft");
const archived = makeLook("Archived", "archived");
setKey("minimax", "fake-minimax-key-123456");
setKey("elevenlabs", "fake-elevenlabs-key-123456");
updateSettings({ budget: { enabled: false, minimaxUsd: 100, elevenlabsChars: 10000 } });
const member = { characterId: "char_a", lookRevisionId: look.id, imageIndices: [3, 1] };
const input = { sourceVideo: clip, cast: [{ path: photos[3], name: "Presenter" }, member], mappingPrompt: "Replace the presenter and guest." };
const request = async (url: string, body: unknown) => app.fetch(new Request(`http://127.0.0.1:4312${url}`, {
  method: "POST", headers: { host: "127.0.0.1:4312", "x-h3-studio": "1", "content-type": "application/json" }, body: JSON.stringify(body),
}));

test("look validation rejects unknown, wrong owner, draft, archived, invalid indices and excess images", async () => {
  let response;
  const invalid = [
    [{ ...member, lookRevisionId: "missing" }, /No look revision/],
    [{ ...member, characterId: "char_b" }, /another character/],
    [{ ...member, lookRevisionId: draft.id }, /draft/],
    [{ ...member, lookRevisionId: archived.id }, /archived/],
    [{ ...member, imageIndices: [] }, /nonempty/],
    [{ ...member, imageIndices: [1, 1] }, /duplicates/],
    [{ ...member, imageIndices: [0] }, /integers from 1/],
    [{ ...member, imageIndices: [5] }, /integers from 1/],
    [{ ...member, imageIndices: [1.5] }, /integers from 1/],
    [{ ...member, imageIndices: [1, 2, 3, 4] }, /at most 4.*selected 5/i],
  ] as const;
  for (const [selection, error] of invalid) {
    response = await request("/api/estimate/recast", { ...input, cast: [input.cast[0], selection] });
    assert.ok([400, 422].includes(response.status), await response.clone().text());
    assert.match(await response.text(), error);
  }
  assert.equal(calls, 0);
});

let jobId = "";
test("mixed cast quote, admission, filters, reuse and reroll preserve frozen grouping and prompt", async () => {
  const estimate = await svc.estimateRecast(input);
  assert.equal(estimate.finalPrompt, [
    "Replace the presenter and guest.", "",
    "Recast: reference video 1 is the source footage. Recreate it exactly — the same motion, blocking, camera moves, framing, lens, shot cuts and timing — and replace only the people.",
    "Image 1: Presenter — the replacement identity (face, hair, build, wardrobe) for the person mapped to them above.",
    "Images 2–3: Guest — the replacement identity (face, hair, build, wardrobe) for the person mapped to them above.",
    "Keep the setting, props, lighting and color of reference video 1.",
  ].join("\n"));
  await assert.rejects(() => svc.submitRecast(
    { ...input, cast: [input.cast[0], { ...member, imageIndices: [1, 3] }] },
    { source: "dashboard" }, { quoteId: estimate.quote.quoteId },
  ), /request changed|quote/i);
  const job = await svc.submitRecast(input, { source: "dashboard" }, { quoteId: estimate.quote.quoteId, idempotencyKey: "mixed" });
  jobId = job.id;
  const replay = await svc.submitRecast(input, { source: "dashboard" }, { idempotencyKey: "mixed" });
  assert.equal(replay.id, job.id);
  await assert.rejects(() => svc.submitRecast({ ...input, cast: [input.cast[0], { ...member, imageIndices: [1, 3] }] }, { source: "dashboard" }, { idempotencyKey: "mixed" }), /different request body/);
  const prov = getJobProvenance(job.id)!;
  assert.equal(prov.characterId, null); assert.equal(prov.lookRevisionId, null);
  assert.deepEqual(prov.manifest.manifest.recast?.castLooks, [{ castIndex: 1, characterId: "char_a", characterName: "Guest", lookRevisionId: look.id, lookName: "On Air", revision: 1, imageSha256s: [assets[2].assetSha256, assets[0].assetSha256] }]);
  const row = db.prepare("SELECT * FROM job_cast_looks WHERE job_id = ?").get(job.id) as any;
  assert.deepEqual(JSON.parse(row.asset_sha256s_json), [assets[2].assetSha256, assets[0].assetSha256]);
  assert.deepEqual(gallery.searchJobs({ characterId: "char_a", lookRevisionId: look.id }).jobs.map((j) => j.id), [job.id]);
  assert.equal(gallery.searchJobs({ characterId: "char_b" }).total, 0);
  const detail = await app.fetch(new Request(`http://127.0.0.1:4312/api/jobs/${job.id}`, { headers: { host: "127.0.0.1:4312" } }));
  assert.equal((await detail.json() as any).job.castLooks[0].imageCount, 2);
  const { forkLookRevision, lockLook, archiveLook } = await import("../src/core/character-looks.js");
  const fork = await forkLookRevision({ fromLookRevisionId: look.id, name: "New revision" });
  await lockLook(fork.id);
  await archiveLook(look.id);
  const reuse = await gallery.reuseSetup(job.id);
  assert.deepEqual(reuse.cast[1].frozenFrom, { lookRevisionId: look.id, lookName: "On Air", revision: 1 });
  assert.deepEqual(reuse.cast[1].images.map((image) => image.sha256), [assets[2].assetSha256, assets[0].assetSha256]);
  patchJob(job.id, { status: "succeeded" });
  const reroll = await svc.reroll(job.id, { source: "dashboard" });
  assert.deepEqual(getJobProvenance(reroll.id)!.manifest.manifest.recast?.castLooks, prov.manifest.manifest.recast?.castLooks);
  assert.equal(calls, 0);
});

test("missing and tampered frozen look images fail verification before provider calls", async () => {
  const job = (await import("../src/core/jobs.js")).getJob(jobId)!;
  const prov = getJobProvenance(jobId)!;
  const snapshot = getAssetSnapshot(assets[2].assetSha256)!;
  const original = fs.readFileSync(snapshot.path);
  try {
    fs.writeFileSync(snapshot.path, "tampered");
    await assert.rejects(() => validatePreparedInputs(job.params as any, prov.manifest.manifest), /verification/i);
    await assert.rejects(() => gallery.buildRerollPlan(jobId, async () => 4), /verification/i);
    fs.rmSync(snapshot.path);
    await assert.rejects(() => validatePreparedInputs(job.params as any, prov.manifest.manifest), /verification|missing/i);
    assert.equal(calls, 0);
  } finally { fs.writeFileSync(snapshot.path, original); }
});

test("cast look and provenance inserts roll back together when admission fails", async () => {
  db.prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(look.id);
  const before = (db.prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  db.exec("CREATE TRIGGER fail_cast_look BEFORE INSERT ON job_cast_looks BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  try {
    await assert.rejects(() => svc.submitRecast(input, { source: "dashboard" }), /test failure/);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, before);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM job_provenance WHERE job_id NOT IN (SELECT id FROM jobs)").get() as any).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM job_cast_looks WHERE job_id NOT IN (SELECT id FROM jobs)").get() as any).n, 0);
  } finally { db.exec("DROP TRIGGER fail_cast_look"); }
});



test("MCP recast submits mixed members and rejects an invalid look selection", async () => {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerTools } = await import("../src/mcp/tools.js");
  const server = new McpServer({ name: "recast-test", version: "1" });
  const backend = {
    mode: "local" as const, base: "http://127.0.0.1:4312",
    async raw(method: string, urlPath: string, init: { json?: unknown } = {}) {
      return app.fetch(new Request(`http://127.0.0.1:4312${urlPath}`, {
        method, headers: { host: "127.0.0.1:4312", "x-h3-studio": "1", "x-h3-source": "mcp", "content-type": "application/json" },
        body: init.json === undefined ? undefined : JSON.stringify(init.json),
      }));
    },
    prepareFile: async (file: string) => file,
  };
  registerTools(server, backend);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientTransport);
  try {
    const cast = [{ path: photos[3], name: "Presenter" }, { character_id: "char_a", look_revision_id: look.id, image_indices: [3, 1] }];
    const valid = await client.callTool({ name: "h3_recast", arguments: { source_video: clip, cast, mapping_prompt: "Replace the presenter and guest." } });
    assert.equal(valid.isError, undefined, JSON.stringify(valid));
    const result = JSON.parse((valid.content as Array<{ text: string }>)[0].text);
    assert.equal(getJobProvenance(result.job_id)?.manifest.manifest.recast?.castLooks?.[0].lookRevisionId, look.id);
    const invalid = await client.callTool({ name: "h3_recast", arguments: { source_video: clip, cast: [{ ...cast[1], image_indices: [1, 1] }], mapping_prompt: "Replace the guest." } });
    assert.equal(invalid.isError, true);
    assert.match((invalid.content as Array<{ text: string }>)[0].text, /duplicates/);
    assert.equal(calls, 0);
  } finally { await client.close(); await server.close(); }
});

test("worker fails a tampered queued input before any upload or paid call", async () => {
  const job = await svc.submitRecast(input, { source: "dashboard" });
  const snapshot = getAssetSnapshot(assets[2].assetSha256)!;
  const original = fs.readFileSync(snapshot.path);
  fs.writeFileSync(snapshot.path, "tampered");
  try {
    runner.startRunner(100);
    const deadline = Date.now() + 30000;
    while (getJob(job.id)?.status !== "failed" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(getJob(job.id)?.status, "failed");
    assert.match(getJob(job.id)?.error ?? "", /verification/i);
    assert.equal(calls, 0);
  } finally {
    await runner.stopRunnerAndDrain();
    fs.writeFileSync(snapshot.path, original);
  }
});

test("archiving during preparation prevents admission", async () => {
  const before = (db.prepare("SELECT COUNT(*) n FROM jobs").get() as any).n;
  await assert.rejects(() => svc.submitRecast(input, { source: "dashboard" }, {
    beforeAdmission: () => db.prepare("UPDATE character_looks SET state = 'archived' WHERE id = ?").run(look.id),
  }), /no longer an eligible locked look/);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM jobs").get() as any).n, before);
  db.prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(look.id);
});


test("provider task receives the exact mixed-cast prompt and all selected images", async () => {
  let submitted: any = null;
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const requestUrl = new URL(typeof url === "string" ? url : url.url);
    if (requestUrl.host !== "api.minimax.io") throw new Error(`Unexpected host ${requestUrl.host}`);
    if (requestUrl.pathname === "/v1/files/upload") {
      return new Response('{"file":{"file_id":424010985738629123},"base_resp":{"status_code":0,"status_msg":"success"}}', { status: 200 });
    }
    if (requestUrl.pathname === "/v2/video_generation") {
      submitted = JSON.parse(init.body);
      return Response.json({ task_id: "mock-recast-task" });
    }
    throw new Error(`Unexpected mocked request ${requestUrl.pathname}`);
  }) as typeof fetch;
  try {
    const expected = (await svc.estimateRecast(input)).finalPrompt;
    const job = await svc.submitRecast(input, { source: "dashboard" });
    runner.startRunner(100);
    const deadline = Date.now() + 30000;
    while (!submitted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(submitted, getJob(job.id)?.error ?? "No provider task was submitted");
    assert.equal(submitted.content.find((item: any) => item.type === "text").text, expected);
    assert.equal(submitted.content.filter((item: any) => item.role === "reference_image").length, 3);
  } finally {
    await runner.stopRunnerAndDrain();
    globalThis.fetch = (async () => { calls++; throw new Error("Unexpected provider call"); }) as typeof fetch;
  }
});


test("pending voice keeps the admitted look snapshot across later look changes", async () => {
  const voiceId = "el_pending_recast_fixture";
  const estimate = { provider: "elevenlabs", totalUsd: 0, lines: [], units: { kind: "characters", value: 1 }, notes: [] };
  db.prepare(`INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd,
    outputs, source, next_run_at, created_at, updated_at) VALUES (?, 'elevenlabs', 'el_tts', 'voice', 'pending',
    'queued', '{}', ?, 0, '[]', 'dashboard', 0, ?, ?)`).run(voiceId, JSON.stringify(estimate), now, now);
  const job = await svc.submitRecast({ ...input, audioReference: { jobId: voiceId } }, { source: "dashboard" });
  const params = structuredClone(job.params) as any;
  const provisional = params.provisionalManifest.manifest;
  assert.ok(gallery.searchJobs({ characterId: "char_a", lookRevisionId: look.id }).jobs.some((entry) => entry.id === job.id));
  assert.equal(gallery.castLooksForJob(job.id)[0].imageCount, 2);
  assert.deepEqual(provisional.recast.castLooks[0].imageSha256s, [assets[2].assetSha256, assets[0].assetSha256]);
  db.prepare("UPDATE character_looks SET state = 'archived' WHERE id = ?").run(look.id);
  const { remapFrozenJobInputs, freezeH3Inputs } = await import("../src/core/admission.js");
  await remapFrozenJobInputs(job, params);
  const finalized = await freezeH3Inputs(params);
  assert.deepEqual(finalized.manifest?.recast?.castLooks, provisional.recast.castLooks);
  assert.deepEqual(finalized.params.referenceImages.map((file: string) => path.basename(path.dirname(file))),
    [assets[3].assetSha256, assets[2].assetSha256, assets[0].assetSha256]);
  db.prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(look.id);
  assert.equal(calls, 0);
});
