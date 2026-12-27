// I06a backend look-adapter tests (higgsfield build spec §3.2/§5/§6/§9/§10): the exact look
// HTTP routes over core/character-looks.ts, the h3_list_character_looks MCP parity, the
// guards on every mutating door, compatibility archive/image behavior, and the
// safe managed-asset /files path. Synthetic ffmpeg media, an isolated H3_STUDIO_DATA_DIR and a
// throwing fetch guard: no network, no provider keys, no provider spend, no production data.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-look-api-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("network access attempted by the look-api tests");
}) as typeof fetch;

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const png = (file: string, size: string) => ff("-f", "lavfi", "-i", `testsrc2=s=${size}:d=1`, "-frames:v", "1", file);
const IMG_A = path.join(MEDIA, "ref-a.png");
const IMG_B = path.join(MEDIA, "ref-b.png");
const IMG_C = path.join(MEDIA, "ref-c.png");
const MISSING = path.join(MEDIA, "gone.png");
png(IMG_A, "300x400");
png(IMG_B, "320x480");
png(IMG_C, "640x360");

const dbmod = await import("../src/core/db.js");
const looks = await import("../src/core/character-looks.js");
const attach = await import("../src/core/asset-store.js");
const svc = await import("../src/core/services.js");
const desk = await import("../src/core/desk.js");
const { app } = await import("../src/server/app.js");
const { registerTools } = await import("../src/mcp/tools.js");

const HOST = "127.0.0.1:4310";
const H = { "x-h3-studio": "1" };
const req = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request(`http://${HOST}${p}`, {
      method,
      headers: { host: HOST, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await req(method, p, body, headers);
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { text };
  }
  return { status: res.status, body: json, text, headers: res.headers };
};

let seq = 0;
function insertCharacter(
  name: string,
  refs: string[],
  opts: { voiceId?: string | null; lookPrompt?: string | null } = {},
): string {
  const id = `pr_it_${++seq}`;
  dbmod
    .getDb()
    .prepare(
      "INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, created_at, updated_at) VALUES (?, ?, 'anchor', ?, 'Test Voice', ?, ?, ?, ?)",
    )
    .run(id, name, opts.voiceId ?? null, JSON.stringify(refs), opts.lookPrompt ?? null, Date.now() + seq, Date.now() + seq);
  return id;
}

const lookCount = (characterId: string) =>
  (dbmod.getDb().prepare("SELECT COUNT(*) AS n FROM character_looks WHERE character_id = ?").get(characterId) as { n: number }).n;
const presetRow = (id: string) => dbmod.getDb().prepare("SELECT * FROM presets WHERE id = ?").get(id) as Record<string, any>;


async function makeLockedLook(characterId: string, files: string[], name = "Locked Look"): Promise<any> {
  const created = await call("POST", `/api/presets/${characterId}/looks`, { name }, H);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ids: string[] = [];
  for (const f of files) ids.push((await svc.saveUpload(path.basename(f), fs.readFileSync(f))).id);
  const patched = await call("PATCH", `/api/character-looks/${created.body.look.id}`, { orderedUploadIds: ids }, H);
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const locked = await call("POST", `/api/character-looks/${created.body.look.id}/lock`, undefined, H);
  assert.equal(locked.status, 200, JSON.stringify(locked.body));
  return locked.body.look;
}

let mcpClient: Client | null = null;
let mcpServer: McpServer | null = null;
after(async () => {
  await mcpClient?.close().catch(() => {});
  await mcpServer?.close().catch(() => {});
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- guards

test("Host / Origin / CSRF guards protect the mutating look routes", async () => {
  const characterId = insertCharacter("Guarded Character", [IMG_A, IMG_B], { voiceId: "voice-guard", lookPrompt: "legacy felt style" });
  const noHeader = await call("POST", `/api/presets/${characterId}/looks`, { name: "Nope" });
  assert.equal(noHeader.status, 403);
  const badHost = await call("POST", `/api/presets/${characterId}/looks`, { name: "Nope" }, { ...H, host: "evil.example" });
  assert.equal(badHost.status, 403);
  const badOrigin = await call("POST", `/api/presets/${characterId}/looks`, { name: "Nope" }, { ...H, origin: "http://evil.example" });
  assert.equal(badOrigin.status, 403);
});

// ---------------------------------------------------------------- migration + reads

test("the explicit migration of legacy characters preserves identity/voice/order and keeps missing entries visible", async () => {
  const missingId = insertCharacter("Missing Refs", [IMG_A, MISSING, IMG_B], {
    voiceId: "0SpgpJ4D3MpHCiWdyTg3",
    lookPrompt: "flat felt cutout",
  });

  const status = await call("GET", "/api/status");
  assert.equal(status.body.featureFlags, undefined, "the studio has no feature flags");
  assert.ok(lookCount(missingId) >= 1, "the status read runs the explicit migration once");

  const read = await call("GET", `/api/presets/${missingId}/looks`);
  assert.equal(read.status, 200);
  assert.equal(read.body.character.default_look_id, read.body.looks[0].id);
  assert.equal(read.body.character.voice_id, "0SpgpJ4D3MpHCiWdyTg3");
  const migrated = read.body.looks[0];
  assert.equal(migrated.state, "draft");
  assert.equal(migrated.display_name, "Default · migrated");
  assert.equal(migrated.look_key, "default");
  assert.equal(migrated.revision, 1);
  assert.equal(migrated.is_default, true);
  assert.equal(migrated.character_archived, false);
  assert.equal(migrated.visual_look, "flat felt cutout");
  assert.equal(migrated.voice.config.voiceId, null, "null look voiceId inherits the character voice");
  assert.equal(migrated.voice.inherited.voiceId, "0SpgpJ4D3MpHCiWdyTg3");
  assert.deepEqual(migrated.voice.inherited.settingsByModel, {});

  // Three ordered entries: two managed hashes and the original missing slot at ordinal 2.
  assert.deepEqual(migrated.assets.map((a: any) => a.ordinal), [1, 2, 3]);
  assert.match(migrated.assets[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(migrated.assets[0].displayName, "ref-a.png");
  assert.match(migrated.assets[0].url, /^\/files\/assets\/[0-9a-f]{64}\/asset\.[a-z0-9]+$/);
  assert.equal(migrated.assets[1].missing, true);
  assert.equal(migrated.assets[1].sha256, null, "a missing legacy reference never gets a fabricated hash");
  assert.equal(migrated.assets[1].url, null);
  assert.equal(migrated.assets[1].legacySourcePath, MISSING);
  assert.equal(migrated.assets[1].issue.code, "MISSING_LEGACY_FILE");
  assert.match(migrated.assets[2].sha256, /^[0-9a-f]{64}$/);
  assert.equal(migrated.assets[2].displayName, "ref-b.png");
  assert.equal(migrated.validation.imageCount, 3, "the missing entry still counts");
  assert.equal(migrated.validation.ok, false);
  assert.equal(migrated.validation.lockable, false);
  assert.ok(migrated.validation.errors.some((e: any) => e.code === "MISSING_LEGACY_FILE" && e.ordinal === 2));
  assert.ok(migrated.validation.images.find((i: any) => i.ordinal === 2)?.legacySourcePath === MISSING);

  // Locking an invalid/missing draft is 422 and leaves it a draft.
  const badLock = await call("POST", `/api/character-looks/${migrated.id}/lock`, undefined, H);
  assert.equal(badLock.status, 422);
  assert.equal(badLock.body.code, "VALIDATION_FAILED");
  assert.equal(badLock.body.validation.lockable, false);
  assert.equal(looks.getLook(migrated.id)!.state, "draft");

  // A compatibility image add feeds the migrated draft look (not a second
  // editable reference list) and leaves the missing slot exactly where it was.
  const compatAdd = await call("POST", `/api/presets/${missingId}/images`, { path: IMG_C }, H);
  assert.equal(compatAdd.status, 200, JSON.stringify(compatAdd.body));
  const afterCompat = await call("GET", `/api/presets/${missingId}/looks`);
  assert.deepEqual(afterCompat.body.looks[0].assets.map((a: any) => a.ordinal), [1, 2, 3, 4]);
  assert.equal(afterCompat.body.looks[0].assets[1].missing, true);
  assert.equal(afterCompat.body.looks[0].assets[1].sha256, null);
  assert.match(afterCompat.body.looks[0].assets[3].sha256, /^[0-9a-f]{64}$/);

  // Idempotent migration: re-reading does not add revisions.
  const countBefore = lookCount(missingId);
  await call("GET", `/api/presets/${missingId}/looks`);
  assert.equal(lookCount(missingId), countBefore);
});

// ---------------------------------------------------------------- create / edit / lock / fork / archive / default

const flow = { characterId: "", lookId: "", lockedId: "", forkId: "" };

test("new character: create, reorder, validate, lock, immutable edit 409, fork, default, archive decision, cross-character", async () => {
  flow.characterId = insertCharacter("New Look Character", [], { voiceId: "voice-new" });
  const created = await call("POST", `/api/presets/${flow.characterId}/looks`, { name: "On-Air" }, H);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  flow.lookId = created.body.look.id;
  assert.equal(created.body.look.state, "draft");
  assert.equal(created.body.look.revision, 1);
  assert.deepEqual(created.body.look.assets, []);

  const up = async (file: string) => (await svc.saveUpload(path.basename(file), fs.readFileSync(file))).id;
  const [a, b, c] = [await up(IMG_A), await up(IMG_B), await up(IMG_C)];
  const patched = await call(
    "PATCH",
    `/api/character-looks/${flow.lookId}`,
    { name: "On-Air v1", continuityNotes: "same felt wardrobe", visualLook: "flat studio cartoon", orderedUploadIds: [c, a, b] },
    H,
  );
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.look.display_name, "On-Air v1");
  assert.equal(patched.body.look.continuity_notes, "same felt wardrobe");
  assert.equal(patched.body.look.visual_look, "flat studio cartoon");
  assert.deepEqual(patched.body.look.assets.map((x: any) => x.ordinal), [1, 2, 3]);
  assert.deepEqual(patched.body.look.assets.map((x: any) => x.displayName), ["ref-c.png", "ref-a.png", "ref-b.png"]);
  assert.ok(patched.body.look.assets.every((x: any) => !x.missing && /^[0-9a-f]{64}$/.test(x.sha256) && x.url));

  const validated = await call("POST", `/api/character-looks/${flow.lookId}/validate`, undefined, H);
  assert.equal(validated.status, 200);
  assert.equal(validated.body.validation.ok, true);
  assert.equal(validated.body.validation.lockable, true);

  const locked = await call("POST", `/api/character-looks/${flow.lookId}/lock`, undefined, H);
  assert.equal(locked.status, 200, JSON.stringify(locked.body));
  flow.lockedId = locked.body.look.id;
  assert.equal(locked.body.look.state, "locked");
  assert.ok(locked.body.look.locked_at);
  assert.equal(locked.body.snapshot.lookRevisionId, flow.lookId);
  assert.deepEqual(locked.body.snapshot.assets.map((x: any) => x.ordinal), [1, 2, 3]);

  const editLocked = await call("PATCH", `/api/character-looks/${flow.lookId}`, { name: "Nope" }, H);
  assert.equal(editLocked.status, 409);
  assert.equal(editLocked.body.code, "LOOK_LOCKED");
  assert.doesNotMatch(JSON.stringify(editLocked.body), /Bearer|xi-api-key|sk-[A-Za-z0-9]/i);
  assert.equal(looks.getLook(flow.lookId)!.displayName, "On-Air v1", "a refused edit does not mutate the locked revision");

  const relock = await call("POST", `/api/character-looks/${flow.lookId}/lock`, undefined, H);
  assert.equal(relock.status, 200);
  assert.equal(relock.body.look.id, flow.lookId);
  assert.equal(relock.body.look.state, "locked");

  const forked = await call("POST", `/api/presets/${flow.characterId}/looks`, { name: "On-Air v2 draft", fromLookRevisionId: flow.lockedId }, H);
  assert.equal(forked.status, 200, JSON.stringify(forked.body));
  flow.forkId = forked.body.look.id;
  assert.notEqual(flow.forkId, flow.lockedId);
  assert.equal(forked.body.look.revision, 2);
  assert.equal(forked.body.look.look_key, created.body.look.look_key);
  assert.equal(forked.body.look.state, "draft");
  assert.deepEqual(forked.body.look.assets.map((x: any) => x.sha256), patched.body.look.assets.map((x: any) => x.sha256));
  assert.equal(looks.getLook(flow.lockedId)!.state, "locked", "forking never mutates or unlocks the source");

  // Default decisions: draft refused, cross-character refused, locked same-character accepted.
  const draftDefault = await call("POST", `/api/presets/${flow.characterId}/default-look`, { lookRevisionId: flow.forkId }, H);
  assert.equal(draftDefault.status, 409);
  assert.equal(draftDefault.body.code, "DEFAULT_NOT_LOCKED");

  const otherCharacter = insertCharacter("Other Look Character", []);
  const cross = await call("POST", `/api/presets/${otherCharacter}/default-look`, { lookRevisionId: flow.lockedId }, H);
  assert.equal(cross.status, 409);
  assert.equal(cross.body.code, "CROSS_CHARACTER");

  const madeDefault = await call("POST", `/api/presets/${flow.characterId}/default-look`, { lookRevisionId: flow.lockedId }, H);
  assert.equal(madeDefault.status, 200);
  assert.equal(madeDefault.body.character.default_look_id, flow.lockedId);
  assert.equal(madeDefault.body.look.is_default, true);

  const crossFork = await call("POST", `/api/presets/${otherCharacter}/looks`, { name: "Bad fork", fromLookRevisionId: flow.lockedId }, H);
  assert.equal(crossFork.status, 409);
  assert.equal(crossFork.body.code, "CROSS_CHARACTER");

  // Archive a non-default draft: hidden from new selectors, still readable on request.
  const archivedDraft = await call("POST", `/api/character-looks/${flow.forkId}/archive`, {}, H);
  assert.equal(archivedDraft.status, 200);
  assert.equal(archivedDraft.body.look.state, "archived");
  const selection = await call("GET", `/api/presets/${flow.characterId}/looks`);
  assert.ok(selection.body.looks.every((l: any) => l.id !== flow.forkId));
  const withArchived = await call("GET", `/api/presets/${flow.characterId}/looks?includeArchived=1`);
  assert.ok(withArchived.body.looks.some((l: any) => l.id === flow.forkId && l.state === "archived"));

  // Archiving the default requires an explicit decision; null explicitly clears it.
  const noDecision = await call("POST", `/api/character-looks/${flow.lockedId}/archive`, {}, H);
  assert.equal(noDecision.status, 409);
  assert.equal(noDecision.body.code, "DEFAULT_DECISION_REQUIRED");
  assert.equal(looks.getLook(flow.lockedId)!.state, "locked");
  const cleared = await call("POST", `/api/character-looks/${flow.lockedId}/archive`, { newDefaultLookRevisionId: null }, H);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.defaultLookId, null);
  assert.equal(presetRow(flow.characterId).default_look_id, null);

  // Archived revisions stay readable by id, and their managed bytes are never deleted.
  const historical = await call("GET", `/api/character-looks/${flow.lockedId}`);
  assert.equal(historical.status, 200);
  assert.equal(historical.body.look.state, "archived");
  for (const asset of historical.body.look.assets as any[]) await attach.verifyAssetSnapshot(attach.getAssetSnapshot(asset.sha256)!);
});

// ---------------------------------------------------------------- compatibility archive + locked edit guard

test("compatibility DELETE archives without deleting history or clearing slots; locked looks reject compatibility image edits", async () => {
  const characterId = insertCharacter("Compat Character", [IMG_A], { voiceId: "voice-compat" });
  const lockedLook = await makeLockedLook(characterId, [IMG_A], "Compat Locked");
  const migratedLookId = lockedLook.id as string;
  await call("POST", `/api/presets/${characterId}/default-look`, { lookRevisionId: migratedLookId }, H);

  const episode = desk.createEpisode("Compat Episode");
  const slot = episode.slots[0];
  desk.updateSlot(slot.id, { preset_id: characterId, script: "Still here.", citation: "https://example.com/source" });

  const deleted = await call("DELETE", `/api/presets/${characterId}`, undefined, H);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.archived, true);
  assert.ok(deleted.body.preset.archived_at, "archive timestamp is returned");

  const row = presetRow(characterId);
  assert.ok(row, "the character row is not deleted");
  assert.ok(row.archived_at);
  const slotRow = dbmod.getDb().prepare("SELECT preset_id FROM slots WHERE id = ?").get(slot.id) as { preset_id: string | null };
  assert.equal(slotRow.preset_id, characterId, "historical slot references are preserved");
  assert.ok(looks.getLook(migratedLookId), "look revisions and bytes are preserved");
  assert.equal(desk.getPreset(characterId)!.id, characterId, "historical getPreset still resolves an archived character");
  assert.ok(!desk.listPresets().some((p) => p.id === characterId), "archived characters are excluded from new selectors");
  assert.ok(desk.listPresets({ includeArchived: true }).some((p) => p.id === characterId));
  const listed = await call("GET", "/api/presets");
  assert.ok(!listed.body.presets.some((p: any) => p.id === characterId));
  const listedAll = await call("GET", "/api/presets?includeArchived=1");
  assert.ok(listedAll.body.presets.some((p: any) => p.id === characterId && p.archived));
  const historical = await call("GET", `/api/presets/${characterId}`);
  assert.equal(historical.status, 200);
  assert.equal(historical.body.preset.id, characterId);
  assert.ok(historical.body.preset.archived_at);
  const historicalLooks = await call("GET", `/api/presets/${characterId}/looks`);
  assert.equal(historicalLooks.status, 200);
  assert.equal(historicalLooks.body.character.archived_at, row.archived_at);
  assert.equal(historicalLooks.body.looks[0].character_archived, true);

  // A locked look cannot be changed through the legacy image routes.
  const refsBefore = JSON.stringify(JSON.parse(presetRow(characterId).ref_images));
  const add = await call("POST", `/api/presets/${characterId}/images`, { path: IMG_B }, H);
  assert.equal(add.status, 409);
  assert.equal(add.body.code, "LOOK_LOCKED");
  const remove = await call("DELETE", `/api/presets/${characterId}/images/0`, undefined, H);
  assert.equal(remove.status, 409);
  assert.equal(remove.body.code, "LOOK_LOCKED");
  assert.equal(JSON.stringify(JSON.parse(presetRow(characterId).ref_images)), refsBefore, "no compatibility write happened");
});

// ---------------------------------------------------------------- /files safe assets

test("/files serves only canonical managed assets and never escapes via traversal, sibling prefixes, symlinks or secrets", async (t) => {
  const uploaded = await svc.saveUpload("preview.png", fs.readFileSync(IMG_A));
  const uploadRes = await req("GET", uploaded.url);
  assert.equal(uploadRes.status, 200, "existing upload serving is unchanged");
  assert.equal(uploadRes.headers.get("content-type"), "image/png");

  const characterId = insertCharacter("Asset Preview", [IMG_A], {});
  const locked = await makeLockedLook(characterId, [IMG_A], "Preview Look");
  const assetUrl = locked.assets[0].url as string;
  assert.match(assetUrl, /^\/files\/assets\/[0-9a-f]{64}\/asset\.png$/);
  const assetRes = await req("GET", assetUrl);
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get("content-type"), "image/png");
  assert.equal((await assetRes.arrayBuffer()).byteLength, fs.statSync(IMG_A).size);

  // Sibling-prefix escape: data/jobs-evil must not be treated as data/jobs.
  const sibling = path.join(DATA, "jobs-evil");
  fs.mkdirSync(sibling, { recursive: true });
  fs.copyFileSync(IMG_A, path.join(sibling, "leak.png"));
  assert.equal((await req("GET", "/files/jobs-evil/leak.png")).status, 404);

  // Traversal and secret/database paths, encoded and plain.
  for (const p of [
    "/files/%2e%2e%2fsecrets.json",
    "/files/assets/%2e%2e%2f%2e%2e%2fstudio.sqlite",
    `/files/assets/${assetUrl.split("/")[3]}/%2e%2e%2f%2e%2e%2fsecrets.json`,
    "/files/secrets.json",
    "/files/studio.sqlite",
  ]) {
    assert.equal((await req("GET", p)).status, 404, p);
  }

  // Symlink/junction escape from an allowed root is rejected (skipped only if the OS refuses
  // to create the link without extra privileges).
  const outside = path.join(TMP, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.copyFileSync(IMG_A, path.join(outside, "secret.png"));
  const link = path.join(DATA, "jobs", "linked");
  try {
    fs.mkdirSync(path.join(DATA, "jobs"), { recursive: true });
    fs.symlinkSync(outside, link, "junction");
  } catch (e) {
    t.skip(`could not create a junction on this platform: ${(e as Error).message}`);
    return;
  }
  assert.equal((await req("GET", "/files/jobs/linked/secret.png")).status, 404);
});

// ---------------------------------------------------------------- MCP parity + key-free access

test("h3_list_character_looks resolves ID and name over real MCP stdio semantics and matches the HTTP DTO", async () => {
  const characterId = insertCharacter("Mcp Look Character", [IMG_A, IMG_B], { voiceId: "voice-mcp" });
  await makeLockedLook(characterId, [IMG_A, IMG_B], "Mcp Locked");
  const http = await call("GET", `/api/presets/${characterId}/looks`);
  assert.equal(http.status, 200);
  assert.equal(http.body.looks.length, 1);

  const backend = {
    mode: "local" as const,
    base: `http://${HOST}`,
    async raw(method: string, urlPath: string, init: { json?: unknown; headers?: Record<string, string> } = {}) {
      return app.fetch(
        new Request(`http://${HOST}${urlPath}`, {
          method,
          headers: { host: HOST, "x-h3-studio": "1", "x-h3-source": "mcp", ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) },
          body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
        }),
      );
    },
    prepareFile: async (p: string) => p,
  };

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  mcpServer = new McpServer({ name: "look-api-test", version: "0.0.0" });
  registerTools(mcpServer, backend);
  await mcpServer.connect(serverTransport);
  mcpClient = new Client({ name: "test", version: "0.0.0" });
  await mcpClient.connect(clientTransport);

  const names = (await mcpClient.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.includes("h3_list_character_looks"));

  const text = (r: any) => (r.content as any)[0].text as string;
  const byId = await mcpClient.callTool({ name: "h3_list_character_looks", arguments: { character: characterId } });
  assert.equal(byId.isError, undefined, text(byId));
  const byIdData = JSON.parse(text(byId));
  assert.equal(byIdData.character.id, characterId);
  assert.equal(byIdData.looks.length, http.body.looks.length);
  assert.deepEqual(byIdData.looks.map((l: any) => l.id), http.body.looks.map((l: any) => l.id));
  assert.deepEqual(byIdData.looks[0].assets.map((a: any) => a.sha256), http.body.looks[0].assets.map((a: any) => a.sha256));
  const stable = (v: any) => ({ ...v, checkedAt: 0, images: v.images.map((i: any) => ({ ...i, lastCheckedAt: 0 })) });
  assert.deepEqual(stable(byIdData.looks[0].validation), stable(http.body.looks[0].validation));

  const byName = await mcpClient.callTool({ name: "h3_list_character_looks", arguments: { character: "Mcp Look Character" } });
  assert.equal(byName.isError, undefined, text(byName));
  assert.equal(JSON.parse(text(byName)).character.id, characterId);

  const missing = await mcpClient.callTool({ name: "h3_list_character_looks", arguments: { character: "No Such Character" } });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /No character/);
  assert.doesNotMatch(text(missing), /Bearer|xi-api-key/);

  const mcpStatus = JSON.parse(text(await mcpClient.callTool({ name: "studio_status", arguments: {} })));
  assert.equal(mcpStatus.feature_flags, undefined, "studio_status reports no feature flags");
});

test("UI reference reorder payload preserves labels, view kinds and edited upload metadata over HTTP", async () => {
  const ui = await import("../src/web/src/lib/looks.js");
  const characterId = insertCharacter("Metadata round trip", []);
  const created = await call("POST", `/api/presets/${characterId}/looks`, { name: "Review draft" }, H);
  const id = created.body.look.id;
  const a = await svc.saveUpload("front.png", fs.readFileSync(IMG_A));
  const b = await svc.saveUpload("left.png", fs.readFileSync(IMG_B));
  const first = await call("PATCH", `/api/character-looks/${id}`, { orderedUploadIds: [
    { uploadId: a.id, displayName: "Front portrait", viewKind: "front_portrait" },
    { uploadId: b.id, displayName: "Left portrait", viewKind: "left_threequarter" },
  ] }, H);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const drafts = ui.moveAsset(ui.assetDraftsFromLook(first.body.look), 0, 1);
  const reordered = await call("PATCH", `/api/character-looks/${id}`, { orderedUploadIds: ui.serializeOrderedUploadIds(drafts) }, H);
  assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
  assert.deepEqual(reordered.body.look.assets.map((x: any) => [x.displayName, x.viewKind, x.ordinal]), [
    ["Left portrait", "left_threequarter", 1], ["Front portrait", "front_portrait", 2],
  ]);
  assert.equal(ui.assetsDirty(drafts, reordered.body.look), false, "saved UI values match the server so Lock can become available");
  const cleared = ui.assetDraftsFromLook(reordered.body.look);
  if (cleared[0].source === "asset") cleared[0].viewKind = null;
  const final = await call("PATCH", `/api/character-looks/${id}`, { orderedUploadIds: ui.serializeOrderedUploadIds(cleared) }, H);
  assert.equal(final.status, 200, JSON.stringify(final.body));
  assert.equal(final.body.look.assets[0].viewKind, null);
  assert.equal(final.body.look.assets[0].displayName, "Left portrait");
});

test("CharacterLooksPanel wires Archive character to DELETE /api/presets/:id", async () => {
  const component = fs.readFileSync(new URL("../src/web/src/components/character-looks.tsx", import.meta.url), "utf8");
  assert.match(component, /Archive character/, "character options menu offers Archive character");
  assert.ok(component.includes('api(`/api/presets/${character.id}`, { method: "DELETE" })'), "calls DELETE /api/presets/:id");
  const characterId = insertCharacter("Archive from panel", []);
  const res = await call("DELETE", `/api/presets/${characterId}`, undefined, H);
  assert.equal(res.status, 200);
  assert.notEqual(presetRow(characterId).archived_at, null);
});
