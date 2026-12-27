// I02C provider upload-cache isolation + encoded-payload guard tests (higgsfield build spec
// §§4.1, 5, 9, 10). These exercise the real minimax client, the real Settings key routes and
// the real secrets store against a mocked fetch in an isolated H3_STUDIO_DATA_DIR. No live
// key, account, network or provider spend.
//
// Covered: ordinary same-connection cache hit; same bytes under a replaced key re-upload with
// the new account's credentials; delete/recreate; cache TTL re-upload; legacy rows without a
// generation never count; a delayed old-connection upload can never publish into the new
// generation; stale mm_file:// IDs fail closed before any paid create; the exact serialized
// UTF-8 JSON cap (64,000,000 bytes) applies to both create and regeneration, including
// non-ASCII text and data-URI expansion, with one byte over rejected.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-provider-guards-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const PHOTO = path.join(MEDIA, "reference.png");
fs.writeFileSync(PHOTO, Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), crypto.randomBytes(64)]));
const PHOTO_SHA = crypto.createHash("sha256").update(fs.readFileSync(PHOTO)).digest("hex");

const KEY_A = "mm-test-account-a-0123456789";
const KEY_B = "mm-test-account-b-0123456789";
const bearer = (key: string) => `Bearer ${key}`;

// ---------------------------------------------------------------- mocked provider

type Deferred = { promise: Promise<void>; resolve: () => void };
function defer(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

let uploadAttempts = 0;
let createCalls = 0;
let uploadEntered = defer();
let uploadGate: Deferred | null = null;
let fileSeq = 0;
const uploadLog: { auth: string | null; purpose: string; fileId: string }[] = [];
const createLog: { auth: string | null; bytes: number }[] = [];
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method ?? "GET").toUpperCase();
  const u = new URL(url);
  const auth = new Headers(init.headers).get("authorization");
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.host !== "api.minimax.io") throw new Error(`unmocked host: ${method} ${url}`);
  if (u.pathname === "/v1/files/upload" && method === "POST") {
    uploadAttempts++;
    const form = init.body as FormData;
    const purpose = String(form.get("purpose"));
    // Distinct digit-only IDs per account upload; int64-safe as a string.
    const fileId = String(410000000000000000n + BigInt(++fileSeq));
    uploadLog.push({ auth, purpose, fileId });
    uploadEntered.resolve();
    if (uploadGate) await uploadGate.promise;
    return new Response(
      `{"file":{"file_id":${fileId},"bytes":1,"created_at":1,"filename":"x","purpose":"video_generation_input"},"base_resp":{"status_code":0,"status_msg":"success"}}`,
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if ((u.pathname === "/v2/video_generation" || u.pathname === "/v2/video_regeneration") && method === "POST") {
    createCalls++;
    const raw = typeof init.body === "string" ? init.body : "";
    createLog.push({ auth, bytes: Buffer.byteLength(raw, "utf8") });
    return json({ task_id: `task_${createCalls}` });
  }
  throw new Error(`unmocked request: ${method} ${url}`);
}) as typeof fetch;

const core = async () => ({
  secrets: await import("../src/core/secrets.js"),
  minimax: await import("../src/core/providers/minimax.js"),
  connection: await import("../src/core/provider-connection.js"),
  admission: await import("../src/core/admission.js"),
  db: await import("../src/core/db.js"),
  app: (await import("../src/server/app.js")).app,
});

const H = { "x-h3-studio": "1", host: "127.0.0.1:4311", "content-type": "application/json" };
const settingsReq = async (method: string, p: string) => {
  const { app } = await core();
  return app.fetch(new Request(`http://127.0.0.1:4311${p}`, { method, headers: H }));
};
async function putKey(key: string): Promise<void> {
  const { app } = await core();
  const res = await app.fetch(
    new Request("http://127.0.0.1:4311/api/settings/keys/minimax", { method: "PUT", headers: H, body: JSON.stringify({ key }) }),
  );
  assert.equal(res.status, 200, "Settings key save succeeded");
}
async function deleteKeyViaSettings(): Promise<void> {
  const res = await settingsReq("DELETE", "/api/settings/keys/minimax");
  assert.equal(res.status, 200, "Settings key delete succeeded");
}

const createBodyWith = (imageUrl?: string): any => ({
  model: "MiniMax-H3",
  content: imageUrl
    ? [{ type: "text", text: "A guarded take." }, { type: "image_url", image_url: { url: imageUrl }, role: "reference_image" }]
    : [{ type: "text", text: "A guarded take." }],
  resolution: "768P",
  duration: 4,
});

function assertUsesKey(actual: string | null, key: string, where: string): void {
  // Compare booleans so a failing assertion never echoes a credential.
  assert.equal(actual === bearer(key), true, `${where} used the current account's credentials`);
}

beforeEach(async () => {
  const { db } = await core();
  db.getDb().prepare("DELETE FROM provider_files").run();
  uploadAttempts = 0;
  createCalls = 0;
  uploadLog.length = 0;
  createLog.length = 0;
  uploadGate = null;
  uploadEntered = defer();
});

after(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- upload-cache isolation

test("same bytes on the same connection are a cache hit; the wire purpose stays exact", async () => {
  const { minimax, secrets, db } = await core();
  await putKey(KEY_A);
  const generation = secrets.currentConnectionGeneration("minimax")!;
  assert.ok(generation, "a connection generation exists for the saved key");

  const first = await minimax.uploadLocal(PHOTO);
  const second = await minimax.uploadLocal(PHOTO);

  assert.equal(second, first, "the second call reuses the cached upload id");
  assert.equal(uploadAttempts, 1, "only one upload happened");
  assert.equal(createCalls, 0, "no paid create happened");
  assert.equal(uploadLog[0].purpose, "video_generation_input", "the multipart wire purpose is exactly the documented value");

  const rows = db.getDb().prepare("SELECT sha256, purpose, file_id, meta FROM provider_files WHERE sha256 = ?").all(PHOTO_SHA) as {
    sha256: string;
    purpose: string;
    file_id: string;
    meta: string;
  }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].purpose, `video_generation_input#${generation}`, "local cache purpose is namespaced by generation");
  const meta = JSON.parse(rows[0].meta);
  assert.equal(meta.connectionGeneration, generation);
  assert.equal(JSON.stringify(meta).includes(KEY_A), false, "cache metadata carries no key material");
  assert.equal(generation.includes(KEY_A.slice(0, 10)), false, "the generation is not derived from the key");
});

test("key replacement never reuses the previous account's upload id; stale IDs fail closed before create", async () => {
  const { minimax, secrets, connection, admission, db } = await core();
  await putKey(KEY_A);
  const genA = secrets.currentConnectionGeneration("minimax")!;
  const idA = await minimax.uploadLocal(PHOTO);
  assertUsesKey(uploadLog[0].auth, KEY_A, "first upload");

  await putKey(KEY_B);
  const genB = secrets.currentConnectionGeneration("minimax")!;
  assert.notEqual(genB, genA, "replacing the key rotates the non-secret generation");

  const idB = await minimax.uploadLocal(PHOTO);
  assert.notEqual(idB, idA, "the same bytes were re-uploaded instead of reusing the other account's id");
  assert.equal(uploadAttempts, 2);
  assertUsesKey(uploadLog[1].auth, KEY_B, "second upload");

  // Same hash under different accounts => two independent cache rows.
  const rows = db.getDb().prepare("SELECT purpose FROM provider_files WHERE sha256 = ? ORDER BY purpose").all(PHOTO_SHA) as {
    purpose: string;
  }[];
  assert.deepEqual(
    rows.map((r) => r.purpose),
    [`video_generation_input#${genA}`, `video_generation_input#${genB}`].sort(),
  );

  // The old account's ID is not valid for the new connection: fail closed, no paid request.
  const stale = await minimax.createVideoTask(createBodyWith(idA)).then(
    () => null,
    (e) => e,
  );
  assert.ok(stale instanceof connection.ProviderConnectionChangedError, "stale upload id is refused locally");
  assert.match(stale.message, /connection changed/i);
  assert.equal(String(stale.message).includes(KEY_A), false, "guard error leaks no key");
  assert.equal(String(stale.message).includes(KEY_B), false, "guard error leaks no key");
  assert.equal(admission.classifyCreateFailure(stale), "rejected", "existing recovery sees a definitive pre-submit rejection");
  assert.equal(createCalls, 0, "no paid create was sent for the stale id");

  // The current account's ID is accepted normally.
  const taskId = await minimax.createVideoTask(createBodyWith(idB));
  assert.equal(taskId, "task_1");
  assert.equal(createCalls, 1);
  assertUsesKey(createLog[0].auth, KEY_B, "create after replacement");
});

test("deleting then re-adding a key rotates the generation each time; old IDs stay invalid", async () => {
  const { minimax, secrets, connection } = await core();
  await putKey(KEY_A);
  const genA = secrets.currentConnectionGeneration("minimax")!;
  const idA = await minimax.uploadLocal(PHOTO);

  await deleteKeyViaSettings();
  assert.equal(secrets.getKey("minimax"), null, "the key is removed");
  const genRemoved = secrets.currentConnectionGeneration("minimax")!;
  assert.notEqual(genRemoved, genA, "removal rotates the generation");

  await assert.rejects(minimax.uploadLocal(PHOTO), (e: any) => e instanceof secrets.MissingKeyError);
  assert.equal(uploadAttempts, 1, "no upload without a key");
  assert.equal(createCalls, 0);

  await putKey(KEY_A);
  const genC = secrets.currentConnectionGeneration("minimax")!;
  assert.notEqual(genC, genRemoved, "re-adding the key rotates again");
  const idC = await minimax.uploadLocal(PHOTO);
  assert.notEqual(idC, idA, "re-added key re-uploads instead of trusting pre-delete rows");
  assert.equal(uploadAttempts, 2);
  assertUsesKey(uploadLog[1].auth, KEY_A, "upload after re-add");

  await assert.rejects(minimax.createVideoTask(createBodyWith(idA)), (e: any) => e instanceof connection.ProviderConnectionChangedError);
  assert.equal(createCalls, 0, "pre-delete ID is refused before any paid create");

  await minimax.createVideoTask(createBodyWith(idC));
  assert.equal(createCalls, 1);
});

test("cache TTL expiry re-uploads instead of trusting an old upload id", async () => {
  const { minimax, secrets, db } = await core();
  await putKey(KEY_A);
  const generation = secrets.currentConnectionGeneration("minimax")!;
  const id1 = await minimax.uploadLocal(PHOTO);
  assert.equal(uploadAttempts, 1);

  db.getDb()
    .prepare("UPDATE provider_files SET uploaded_at = ? WHERE sha256 = ? AND purpose = ?")
    .run(Date.now() - 6 * 24 * 3600 * 1000 - 1, PHOTO_SHA, `video_generation_input#${generation}`);

  const id2 = await minimax.uploadLocal(PHOTO);
  assert.equal(uploadAttempts, 2, "an expired row is re-uploaded");
  assert.notEqual(id2, id1);
  assert.equal(createCalls, 0);
});

test("legacy rows without a generation never count as current-account uploads", async () => {
  const { minimax, secrets, db, connection } = await core();
  await putKey(KEY_A);
  const legacyId = "420000000000000001";
  db.getDb()
    .prepare("INSERT INTO provider_files (sha256, provider, purpose, file_id, meta, uploaded_at) VALUES (?, 'minimax', 'video_generation_input', ?, ?, ?)")
    .run(PHOTO_SHA, legacyId, JSON.stringify({ name: "reference.png" }), Date.now());
  const generation = secrets.currentConnectionGeneration("minimax")!;

  const id = await minimax.uploadLocal(PHOTO);
  assert.equal(uploadAttempts, 1, "the legacy row is ignored and the bytes are uploaded");
  assert.notEqual(id, `mm_file://${legacyId}`);

  const rows = db.getDb().prepare("SELECT purpose FROM provider_files WHERE sha256 = ? ORDER BY purpose").all(PHOTO_SHA) as {
    purpose: string;
  }[];
  assert.deepEqual(
    rows.map((r) => r.purpose),
    ["video_generation_input", `video_generation_input#${generation}`],
    "the legacy row remains but is namespaced apart",
  );

  await assert.rejects(
    minimax.createVideoTask(createBodyWith(`mm_file://${legacyId}`)),
    (e: any) => e instanceof connection.ProviderConnectionChangedError,
  );
  assert.equal(createCalls, 0, "a legacy upload id cannot be sent on the current connection");
});

test("a delayed upload from the old connection never publishes into the new generation", async () => {
  const { minimax, secrets, db, connection } = await core();
  await putKey(KEY_A);
  const genA = secrets.currentConnectionGeneration("minimax")!;
  uploadGate = defer();

  const pending = minimax.uploadLocal(PHOTO);
  await uploadEntered.promise; // the upload request is in flight with account A's credentials
  assertUsesKey(uploadLog[0].auth, KEY_A, "in-flight upload");

  await putKey(KEY_B); // replace while the old response is delayed
  const genB = secrets.currentConnectionGeneration("minimax")!;
  assert.notEqual(genB, genA);

  uploadGate.resolve();
  await assert.rejects(pending, (e: any) => e instanceof connection.ProviderConnectionChangedError);
  assert.equal(createCalls, 0, "no paid create after the failed preparation upload");

  const rows = db.getDb().prepare("SELECT purpose, meta FROM provider_files WHERE sha256 = ?").all(PHOTO_SHA) as {
    purpose: string;
    meta: string;
  }[];
  assert.deepEqual(rows, [], "the old-connection response published no cache row at all");

  // The current connection can upload the same bytes normally.
  const idB = await minimax.uploadLocal(PHOTO);
  assert.equal(uploadAttempts, 2);
  assertUsesKey(uploadLog[1].auth, KEY_B, "recovery upload");
  assert.equal(createCalls, 0);
  await minimax.createVideoTask(createBodyWith(idB));
  assert.equal(createCalls, 1);
  assertUsesKey(createLog[0].auth, KEY_B, "create after recovery");
});

// ---------------------------------------------------------------- encoded request cap

function textOnlyCreateBody(text: string): any {
  return { model: "MiniMax-H3", content: [{ type: "text", text }], resolution: "768P", duration: 4 };
}
function createBodyOfBytes(total: number): any {
  const skeleton = Buffer.byteLength(JSON.stringify(textOnlyCreateBody("")), "utf8");
  const body = textOnlyCreateBody("a".repeat(total - skeleton));
  assert.equal(Buffer.byteLength(JSON.stringify(body), "utf8"), total, "fixture has the exact encoded size");
  return body;
}

test("create: exactly 64,000,000 encoded UTF-8 bytes is allowed; one byte over is rejected before network", async () => {
  const { minimax } = await core();
  await putKey(KEY_A);
  const MAX = minimax.MAX_ENCODED_REQUEST_BYTES;
  assert.equal(MAX, 64_000_000, "conservative decimal 64 MB boundary from the spec");

  const taskId = await minimax.createVideoTask(createBodyOfBytes(MAX));
  assert.equal(taskId, "task_1");
  assert.equal(createCalls, 1, "the exact-cap request was sent");
  assert.equal(createLog[0].bytes, MAX);
  assertUsesKey(createLog[0].auth, KEY_A, "exact-cap create");

  const over = await minimax.createVideoTask(createBodyOfBytes(MAX + 1)).then(
    () => null,
    (e) => e,
  );
  assert.ok(over instanceof minimax.RequestBodyTooLargeError, "one byte over is a distinct local guard error");
  assert.match(over.message, /64,000,000/);
  assert.equal(createCalls, 1, "no network call for the over-cap body");
});

test("create: non-ASCII text is measured in UTF-8 bytes, not string length", async () => {
  const { minimax } = await core();
  await putKey(KEY_A);
  const MAX = minimax.MAX_ENCODED_REQUEST_BYTES;
  const skeleton = Buffer.byteLength(JSON.stringify(textOnlyCreateBody("")), "utf8");
  const emojiCount = Math.ceil((MAX - skeleton + 8) / 4); // 4 UTF-8 bytes each, 2 UTF-16 units each
  const body = textOnlyCreateBody("😀".repeat(emojiCount));
  const encoded = JSON.stringify(body);

  assert.ok(encoded.length < MAX, "JS string length is below the cap (so a length-only check would pass)");
  assert.ok(Buffer.byteLength(encoded, "utf8") > MAX, "actual UTF-8 bytes exceed the cap");

  await assert.rejects(minimax.createVideoTask(body), (e: any) => e instanceof minimax.RequestBodyTooLargeError);
  assert.equal(createCalls, 0, "no network call for the over-cap Unicode body");
});

test("create: data-URI expansion counts toward the same cap", async () => {
  const { minimax } = await core();
  await putKey(KEY_A);
  const MAX = minimax.MAX_ENCODED_REQUEST_BYTES;
  const body = {
    model: "MiniMax-H3",
    content: [
      { type: "text", text: "Inline input." },
      { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(MAX) }, role: "reference_image" },
    ],
    resolution: "768P",
    duration: 4,
  };
  await assert.rejects(minimax.createVideoTask(body as any), (e: any) => e instanceof minimax.RequestBodyTooLargeError);
  assert.equal(createCalls, 0, "no network call when the expanded data URI exceeds the body cap");
});

test("regeneration: its own encoded content body is capped the same way before network", async () => {
  const { minimax } = await core();
  await putKey(KEY_A);
  const MAX = minimax.MAX_ENCODED_REQUEST_BYTES;

  const skeleton = Buffer.byteLength(JSON.stringify({ model: "MiniMax-H3", content: [{ type: "text", text: "" }], resolution: "2K" }), "utf8");
  const exact = { model: "MiniMax-H3", content: [{ type: "text", text: "a".repeat(MAX - skeleton) }], resolution: "2K" };
  assert.equal(Buffer.byteLength(JSON.stringify(exact), "utf8"), MAX);
  await minimax.createRegeneration(exact as any);
  assert.equal(createCalls, 1, "exact-cap regeneration was sent");

  const over = { model: "MiniMax-H3", content: [{ type: "text", text: "a".repeat(MAX - skeleton + 1) }], resolution: "2K" };
  await assert.rejects(minimax.createRegeneration(over as any), (e: any) => e instanceof minimax.RequestBodyTooLargeError);
  assert.equal(createCalls, 1, "over-cap regeneration never reached the provider");
});
