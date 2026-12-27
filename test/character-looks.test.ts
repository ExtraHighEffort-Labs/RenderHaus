// I05/I06 core service tests (higgsfield build spec §3.2/§5/§10 "Vault" row): lock/fork/
// archive/default transitions, frozen-snapshot immutability against later source edits,
// revision uniqueness under concurrent forks, cross-character rejection, §4.1 image
// boundaries, §3.2 voice inheritance/removal, and idempotent legacy migration that keeps
// missing entries visible. Synthetic ffmpeg media, raw synthetic character rows, isolated
// H3_STUDIO_DATA_DIR, throwing fetch guard; no network, no provider calls, no production
// data or Chet bundle paths.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-looks-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

// Any accidental network attempt must fail the suite instead of escaping.
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("network access attempted by the character-looks tests");
}) as typeof fetch;

const looks = await import("../src/core/character-looks.js");
const store = await import("../src/core/asset-store.js");
const manifest = await import("../src/core/submission-manifest.js");
const dbmod = await import("../src/core/db.js");

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });

const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const png = (file: string, size: string) => ff("-f", "lavfi", "-i", `testsrc2=s=${size}:d=1`, "-frames:v", 1, file);

const IMG_A = path.join(MEDIA, "ref-a.png"); // 300x400
const IMG_B = path.join(MEDIA, "ref-b.png"); // 320x480
const IMG_C = path.join(MEDIA, "ref-c.png"); // 640x360
png(IMG_A, "300x400");
png(IMG_B, "320x480");
png(IMG_C, "640x360");

const isCode = (code: string) => (e: unknown) => e instanceof looks.CharacterLookError && e.code === code;
const lookCountFor = (characterId: string): number =>
  (dbmod.getDb().prepare("SELECT COUNT(*) AS n FROM character_looks WHERE character_id = ?").get(characterId) as { n: number }).n;
const presetRow = (id: string): Record<string, any> => dbmod.getDb().prepare("SELECT * FROM presets WHERE id = ?").get(id) as Record<string, any>;

function insertCharacter(id: string, name: string, refs: string[], opts: { voiceId?: string | null; lookPrompt?: string | null } = {}): void {
  dbmod
    .getDb()
    .prepare(
      "INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, created_at, updated_at) VALUES (?, ?, 'anchor', ?, 'Matthew Test', ?, ?, ?, ?)",
    )
    .run(id, name, opts.voiceId ?? null, JSON.stringify(refs), opts.lookPrompt ?? null, Date.now(), Date.now());
}

let seq = 0;
const freshCharacter = (refs: string[] = []): string => {
  const id = `pr_test_${++seq}`;
  insertCharacter(id, `Character ${seq}`, refs);
  return id;
};

before(() => {
  assert.equal(lookCountFor("no-such-character"), 0, "importing the module must not migrate or create any look");
});

after(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- vault lifecycle

test("create draft -> add images -> validate -> lock freezes content against later source edits", async () => {
  const characterId = freshCharacter();
  const draft = await looks.createDraftLook({ characterId, name: "On-Air", continuityNotes: "felt cutout", visualLook: "flat studio cartoon" });
  assert.equal(draft.state, "draft");
  assert.equal(draft.revision, 1);
  assert.equal(draft.lockedAt, null);

  for (const img of [IMG_A, IMG_B, IMG_C]) await looks.addLookImage(draft.id, img);
  const v = await looks.validateLook(draft.id);
  assert.equal(v.ok, true);
  assert.equal(v.lockable, true);
  assert.equal(v.imageCount, 3);
  assert.equal(v.presentImageCount, 3);
  assert.deepEqual(v.warnings, []);
  assert.ok(v.images.every((i) => i.present && i.decodable && i.lastCheckedAt !== null));
  assert.deepEqual(v.images.map((i) => [i.width, i.height]), [[300, 400], [320, 480], [640, 360]]);
  assert.ok(v.images.every((i) => typeof i.aspect === "number" && i.bytes! > 0));

  const locked = await looks.lockLook(draft.id);
  assert.equal(locked.look.state, "locked");
  assert.ok(locked.look.lockedAt);
  assert.equal(locked.snapshot.lookRevisionId, draft.id);
  assert.equal(locked.snapshot.characterId, characterId);
  assert.deepEqual(
    locked.snapshot.assets.map((a) => a.ordinal),
    [1, 2, 3],
  );

  // A locked look must resolve through the I01 boundary both by id and as the default.
  looks.setDefaultLook(characterId, draft.id);
  const byCharacter = manifest.resolveLookSnapshot({ characterId });
  assert.equal(byCharacter.lookRevisionId, draft.id);
  const beforeShas = locked.snapshot.assets.map((a) => a.assetSha256);

  // Source edits and removal after lock cannot change the frozen snapshot.
  try {
    fs.copyFileSync(IMG_C, IMG_A);
    fs.rmSync(IMG_B);
    const after = manifest.resolveLookSnapshot({ lookRevisionId: draft.id });
    assert.deepEqual(after.assets.map((a) => a.assetSha256), beforeShas);
    const revalidated = await looks.validateLook(draft.id);
    assert.equal(revalidated.ok, true);
    assert.equal(revalidated.lockable, true);
    for (const sha of beforeShas) await store.verifyAssetSnapshot(store.getAssetSnapshot(sha)!);
  } finally {
    // Restore the shared fixtures for later tests.
    png(IMG_A, "300x400");
    png(IMG_B, "320x480");
  }

  // Draft-only rule: locked revisions refuse edits with LOOK_LOCKED (§9).
  await assert.rejects(looks.updateDraftLook(draft.id, { name: "Renamed" }), isCode("LOOK_LOCKED"));
  await assert.rejects(looks.addLookImage(draft.id, IMG_C), isCode("LOOK_LOCKED"));

  // Re-locking is idempotent when the content still validates.
  const again = await looks.lockLook(draft.id);
  assert.equal(again.look.lockedAt, locked.look.lockedAt);
});

test("draft edits update name, notes, visual style, order and voice overrides atomically", async () => {
  const characterId = freshCharacter();
  const draft = await looks.createDraftLook({ characterId, name: "Worklook" });
  await looks.addLookImage(draft.id, IMG_A);
  await looks.addLookImage(draft.id, IMG_B);
  await looks.addLookImage(draft.id, IMG_C);
  const full = looks.getLook(draft.id)!;
  assert.deepEqual(
    full.orderedAssets.map((a: any) => a.ordinal),
    [1, 2, 3],
  );

  const voiceConfig = { voiceId: "voice-1", settingsByModel: { eleven_v4: { stability: 0.3, similarity_boost: 0.9 } } };
  const edited = await looks.updateDraftLook(draft.id, {
    name: "Worklook v2",
    continuityNotes: "keep the bow tie",
    visualLook: "flat felt, studio lighting",
    voiceConfig,
  });
  assert.equal(edited.displayName, "Worklook v2");
  assert.equal(edited.continuityNotes, "keep the bow tie");
  assert.equal(edited.visualLook, "flat felt, studio lighting");
  assert.deepEqual(edited.voiceConfig, voiceConfig);

  // Reorder: reverse the set via a full ordered replacement (no sampling, no drops).
  const reversed = [full.orderedAssets[2], full.orderedAssets[0], full.orderedAssets[1]].map((a: any) => ({
    assetSha256: a.assetSha256,
    displayName: a.displayName,
    viewKind: "full_body" as const,
  }));
  const reordered = await looks.updateDraftLook(draft.id, { orderedAssets: reversed });
  assert.deepEqual(
    reordered.orderedAssets.map((a: any) => a.ordinal),
    [1, 2, 3],
  );
  assert.equal(reordered.orderedAssets[0].assetSha256, full.orderedAssets[2].assetSha256);
  assert.equal(reordered.orderedAssets[0].viewKind, "full_body");

  // Invalid patches write nothing.
  await assert.rejects(looks.updateDraftLook(draft.id, { name: "x".repeat(81) }), isCode("INVALID_INPUT"));
  await assert.rejects(looks.updateDraftLook(draft.id, { continuityNotes: "n".repeat(1001) }), isCode("INVALID_INPUT"));
  await assert.rejects(looks.updateDraftLook(draft.id, { visualLook: "line\nbreak" }), isCode("INVALID_INPUT"));
  await assert.rejects(looks.updateDraftLook(draft.id, { orderedAssets: [{ assetSha256: "0".repeat(64) }] }), isCode("INVALID_INPUT"));
  const unchanged = looks.getLook(draft.id)!;
  assert.equal(unchanged.displayName, "Worklook v2");
  assert.equal(unchanged.orderedAssets.length, 3);
});

test("drafts may hold duplicates and few images, but lock refuses them with concrete findings", async () => {
  const characterId = freshCharacter();
  const draft = await looks.createDraftLook({ characterId, name: "Dupes" });
  await looks.addLookImage(draft.id, IMG_A);
  await looks.addLookImage(draft.id, IMG_A); // same bytes -> same digest at two indices

  const v = await looks.validateLook(draft.id);
  assert.equal(v.ok, true, "duplicates and small sets are guidance in a draft, not hard errors");
  assert.equal(v.lockable, false);
  assert.ok(v.warnings.some((w) => w.code === "DUPLICATE_HASH"));
  assert.ok(v.warnings.some((w) => w.code === "FEWER_THAN_THREE_IMAGES"));
  assert.ok(v.lockBlockers.some((b) => /repeated file/i.test(b)));

  await assert.rejects(looks.lockLook(draft.id), (e: unknown) => {
    assert.ok(e instanceof looks.CharacterLookError && e.code === "VALIDATION_FAILED");
    assert.ok(e.validation!.lockBlockers.some((b) => /repeated file/i.test(b)));
    return true;
  });
  assert.equal(looks.getLook(draft.id)!.state, "draft", "a failed lock must retain the draft");

  const single = await looks.createDraftLook({ characterId, name: "Single" });
  await looks.addLookImage(single.id, IMG_A);
  const sv = await looks.validateLook(single.id);
  assert.equal(sv.ok, true);
  assert.equal(sv.lockable, true, "one image satisfies the provider's 1–9 rule; fewer than three is guidance only");
  assert.deepEqual(sv.lockBlockers, []);
  assert.ok(sv.warnings.some((w) => w.code === "FEWER_THAN_THREE_IMAGES"));

  // Empty drafts stay drafts (blank migrated sets are valid drafts, never lockable).
  const empty = await looks.createDraftLook({ characterId, name: "Empty" });
  const ev = await looks.validateLook(empty.id);
  assert.equal(ev.ok, true);
  assert.equal(ev.imageCount, 0);
  assert.equal(ev.lockable, false);
});

test("a look holds images only: non-image sources and non-image blobs are rejected", async () => {
  const characterId = freshCharacter();
  const draft = await looks.createDraftLook({ characterId, name: "NoVideo" });

  const video = path.join(MEDIA, "clip.mp4");
  ff("-f", "lavfi", "-i", "testsrc2=s=160x96:r=12:d=1", "-f", "lavfi", "-i", "sine=f=440:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video);
  await assert.rejects(looks.addLookImage(draft.id, video), (e: unknown) => e instanceof looks.CharacterLookError && /JPG, JPEG, PNG or WEBP/.test(e.message));

  const videoSnap = await store.snapshotAsset(video);
  await assert.rejects(
    looks.updateDraftLook(draft.id, { orderedAssets: [{ assetSha256: videoSnap.sha256 }] }),
    (e: unknown) => e instanceof looks.CharacterLookError && /holds images only/.test(e.message),
  );
  assert.equal(looks.getLook(draft.id)!.orderedAssets.length, 0);
});

test("at most 9 images: the 10th add and a 10-entry replacement are both rejected", async () => {
  const characterId = freshCharacter();
  const draft = await looks.createDraftLook({ characterId, name: "Nine" });
  const shas: string[] = [];
  for (let i = 0; i < 9; i++) {
    const file = path.join(MEDIA, `nine-${i}.png`);
    png(file, `${64 + i * 2}x48`);
    const row = await looks.addLookImage(draft.id, file);
    shas.push(row.orderedAssets[i].assetSha256);
  }
  assert.equal(new Set(shas).size, 9);
  await assert.rejects(looks.addLookImage(draft.id, IMG_A), (e: unknown) => e instanceof looks.CharacterLookError && /at most 9/i.test(e.message));
  await assert.rejects(
    looks.updateDraftLook(draft.id, { orderedAssets: [...shas, shas[0]].map((s) => ({ assetSha256: s })) }),
    (e: unknown) => e instanceof looks.CharacterLookError && /at most 9/i.test(e.message),
  );
  assert.equal(looks.getLook(draft.id)!.orderedAssets.length, 9);
});

// ---------------------------------------------------------------- image boundaries (§4.1)

test("exact H3 image boundaries: sides, aspect and the decimal 30,000,000-byte limit", async () => {
  const mk = (file: string, size: string): string => {
    png(file, size);
    return file;
  };
  const okMin = mk(path.join(MEDIA, "b-min.png"), "256x640"); // aspect exactly 0.4, min side 256
  const okMaxAspect = mk(path.join(MEDIA, "b-maxasp.png"), "640x256"); // aspect exactly 2.5
  const badAspectLow = mk(path.join(MEDIA, "b-aspl.png"), "256x700");
  const badAspectHigh = mk(path.join(MEDIA, "b-asph.png"), "700x256");
  const badMinSide = mk(path.join(MEDIA, "b-side.png"), "200x500");
  const badMaxSide = mk(path.join(MEDIA, "b-bigside.png"), "5762x2500");

  const padTo = (file: string, target: number): void => {
    fs.truncateSync(file, target);
    assert.equal(fs.statSync(file).size, target);
  };
  const bytesOk = path.join(MEDIA, "b-30m.png");
  fs.copyFileSync(okMin, bytesOk);
  padTo(bytesOk, 30_000_000);
  const bytesOver = path.join(MEDIA, "b-30m1.png");
  fs.copyFileSync(okMin, bytesOver);
  padTo(bytesOver, 30_000_001);

  const characterId = freshCharacter();
  const cases: Array<[string, RegExp | null]> = [
    [okMin, null],
    [okMaxAspect, null],
    [bytesOk, null],
    [badAspectLow, /aspect ratio must be 0\.4–2\.5/],
    [badAspectHigh, /aspect ratio must be 0\.4–2\.5/],
    [badMinSide, /256–5760 px per side/],
    [badMaxSide, /256–5760 px per side/],
    [bytesOver, /30,000,000 bytes/],
  ];
  for (const [file, expected] of cases) {
    const draft = await looks.createDraftLook({ characterId, name: `Boundary ${path.basename(file)}` });
    await looks.addLookImage(draft.id, file);
    const v = await looks.validateLook(draft.id);
    if (expected === null) {
      assert.equal(v.ok, true, `${file} must validate: ${JSON.stringify(v.errors)}`);
      assert.equal(v.lockable, true, `${file}: one in-range image satisfies the provider rules`);
      assert.deepEqual(v.lockBlockers, [], `${file}: unexpected blockers ${v.lockBlockers}`);
    } else {
      assert.equal(v.ok, false, `${file} must fail`);
      assert.match(v.errors[0].message, expected);
      assert.equal(v.lockable, false);
    }
  }
});

// ---------------------------------------------------------------- fork / revisions / concurrency

test("fork creates a distinct draft revision of the same look and never mutates the source", async () => {
  const characterId = freshCharacter();
  const base = await looks.createDraftLook({ characterId, name: "Stable" });
  await looks.addLookImage(base.id, IMG_A);
  await looks.addLookImage(base.id, IMG_B);
  const locked = (await looks.lockLook(base.id)).look;

  const fork1 = await looks.forkLookRevision({ fromLookRevisionId: base.id });
  assert.equal(fork1.state, "draft");
  assert.equal(fork1.revision, 2);
  assert.equal(fork1.lookKey, locked.lookKey);
  assert.equal(fork1.characterId, characterId);
  assert.equal(fork1.lockedAt, null);
  assert.deepEqual(fork1.orderedAssets, locked.orderedAssets);
  assert.equal(looks.getLook(base.id)!.state, "locked", "forking must not unlock or change the source");

  // Editing the fork leaves the locked revision 1 untouched.
  const editedFork = await looks.updateDraftLook(fork1.id, { name: "Stable v2 draft" });
  assert.equal(editedFork.displayName, "Stable v2 draft");
  assert.equal(looks.getLook(base.id)!.displayName, "Stable");

  // Forking a draft also works and shares the look_key.
  const fork2 = await looks.forkLookRevision({ fromLookRevisionId: fork1.id, name: "Stable v3 draft" });
  assert.equal(fork2.revision, 3);
  assert.equal(fork2.lookKey, locked.lookKey);

  // A fork explicitly aimed at another character is rejected.
  const other = freshCharacter();
  await assert.rejects(looks.forkLookRevision({ fromLookRevisionId: base.id, characterId: other }), isCode("CROSS_CHARACTER"));

  // Archived revisions are not offered.
  const doomed = await looks.createDraftLook({ characterId, name: "Old" });
  await looks.addLookImage(doomed.id, IMG_A);
  await looks.lockLook(doomed.id);
  await looks.archiveLook(doomed.id);
  await assert.rejects(looks.forkLookRevision({ fromLookRevisionId: doomed.id }), isCode("LOOK_ARCHIVED"));
});

test("concurrent forks and concurrent image adds keep revisions and ordinals unique", async () => {
  const characterId = freshCharacter();
  const base = await looks.createDraftLook({ characterId, name: "Racey" });
  await looks.addLookImage(base.id, IMG_A);
  await looks.lockLook(base.id);

  const forks = await Promise.all(Array.from({ length: 6 }, () => looks.forkLookRevision({ fromLookRevisionId: base.id })));
  const revisions = forks.map((f) => f.revision).sort((a, b) => a - b);
  assert.deepEqual(revisions, [2, 3, 4, 5, 6, 7]);
  assert.equal(new Set(forks.map((f) => f.id)).size, 6);
  assert.ok(forks.every((f) => f.state === "draft" && f.lookKey === base.lookKey));
  assert.equal(lookCountFor(characterId), 7);

  const draft = await looks.createDraftLook({ characterId, name: "Racey adds" });
  await looks.addLookImage(draft.id, IMG_A);
  const grown = await Promise.all([looks.addLookImage(draft.id, IMG_B), looks.addLookImage(draft.id, IMG_C)]);
  const finalRow = looks.getLook(draft.id)!;
  assert.equal(finalRow.orderedAssets.length, 3);
  assert.deepEqual(
    finalRow.orderedAssets.map((a: any) => a.ordinal),
    [1, 2, 3],
  );
  assert.equal(new Set(finalRow.orderedAssets.map((a: any) => a.assetSha256)).size, 3);
  assert.ok(grown.every((g) => g.orderedAssets.length >= 2));
});

// ---------------------------------------------------------------- archive / default

test("default look rules: locked-only, same character, explicit archive decisions", async () => {
  const characterId = freshCharacter();
  const other = freshCharacter();

  const a = await looks.createDraftLook({ characterId, name: "A" });
  await looks.addLookImage(a.id, IMG_A);
  await looks.addLookImage(a.id, IMG_C);
  const b = await looks.createDraftLook({ characterId, name: "B" });
  await looks.addLookImage(b.id, IMG_B);
  await looks.addLookImage(b.id, IMG_C);

  // Drafts cannot be defaults; another character's look cannot become this character's default.
  assert.throws(() => looks.setDefaultLook(characterId, a.id), isCode("DEFAULT_NOT_LOCKED"));
  await looks.lockLook(b.id);
  assert.throws(() => looks.setDefaultLook(other, b.id), isCode("CROSS_CHARACTER"));

  await looks.lockLook(a.id);
  looks.setDefaultLook(characterId, a.id);
  assert.equal(presetRow(characterId).default_look_id, a.id);

  // Archiving the default without an explicit decision changes nothing.
  await assert.rejects(looks.archiveLook(a.id), isCode("ARCHIVE_REQUIRES_DEFAULT_DECISION"));
  await assert.rejects(looks.archiveLook(a.id, {}), isCode("ARCHIVE_REQUIRES_DEFAULT_DECISION"));
  assert.equal(looks.getLook(a.id)!.state, "locked", "a refused archive must not archive the look");
  assert.equal(presetRow(characterId).default_look_id, a.id, "a refused archive must not silently choose another default");

  // Explicit replacement: default moves to B, A becomes archived and hidden from selection.
  const archived = await looks.archiveLook(a.id, { newDefaultLookRevisionId: b.id });
  assert.equal(archived.look.state, "archived");
  assert.equal(archived.defaultLookId, b.id);
  assert.equal(presetRow(characterId).default_look_id, b.id);
  assert.ok(looks.listLooks(characterId).every((l) => l.id !== a.id));
  assert.ok(looks.listLooks(characterId, { includeArchived: true }).some((l) => l.id === a.id));
  assert.equal(looks.getLook(a.id)!.state, "archived", "archived history stays reachable");

  // Archived bytes are never garbage-collected.
  const sha = (looks.getLook(a.id)!.orderedAssets[0] as any).assetSha256;
  await store.verifyAssetSnapshot(store.getAssetSnapshot(sha)!);

  // Explicit clear.
  const cleared = looks.clearDefaultLook(characterId);
  assert.equal(cleared.defaultLookId, null);
  assert.equal(presetRow(characterId).default_look_id, null);

  // A replacement from another character is rejected before any write.
  const c2Look = await looks.createDraftLook({ characterId: other, name: "Other look" });
  await looks.addLookImage(c2Look.id, IMG_A);
  await looks.lockLook(c2Look.id);
  looks.setDefaultLook(other, c2Look.id);
  await assert.rejects(looks.archiveLook(c2Look.id, { newDefaultLookRevisionId: b.id }), isCode("CROSS_CHARACTER"));
  assert.equal(looks.getLook(c2Look.id)!.state, "locked");

  // Non-default looks archive without a decision; drafts too.
  const plain = await looks.createDraftLook({ characterId, name: "Plain" });
  const plainArchived = await looks.archiveLook(plain.id);
  assert.equal(plainArchived.look.state, "archived");
  assert.equal(plainArchived.defaultLookId, null);

  // Archived looks cannot become defaults again; re-archiving is idempotent.
  assert.throws(() => looks.setDefaultLook(characterId, a.id), isCode("LOOK_ARCHIVED"));
  const again = await looks.archiveLook(a.id);
  assert.equal(again.look.state, "archived");
});

// ---------------------------------------------------------------- voice config (§3.2)

test("voice config: exact shape, [0,1] range, unknown keys rejected, null inheritance/removal", async () => {
  const characterId = freshCharacter();
  const draft = await looks.createDraftLook({ characterId, name: "Voiced" });

  const bad: unknown[] = [
    { voiceId: "v", settingsByModel: { eleven_v4: { style: 0.5 } } },
    { voiceId: "v", settingsByModel: { eleven_v4: { stability: 1.5 } } },
    { voiceId: "v", settingsByModel: { eleven_v4: { similarity_boost: -0.1 } } },
    { voiceId: 7, settingsByModel: {} },
    { voiceId: "v", settingsByModel: { eleven_v4: { stability: "high" } } },
    { voiceId: "v", settingsByModel: {}, extra: 1 },
  ];
  for (const config of bad) {
    await assert.rejects(looks.updateDraftLook(draft.id, { voiceConfig: config as any }), (e: unknown) => {
      assert.ok(e instanceof looks.CharacterLookError && e.code === "INVALID_INPUT");
      assert.match(e.message, /unknown voice|must be within \[0,1\]|must be a nonempty string|number in \[0,1\]/);
      return true;
    });
  }
  assert.equal(looks.getLook(draft.id)!.voiceConfig, null, "invalid voice configs must not be stored");

  await looks.updateDraftLook(draft.id, {
    voiceConfig: { voiceId: null, settingsByModel: { eleven_v4: { stability: 0.25, similarity_boost: null } } },
  });

  // Null voiceId inherits the character's existing presets.voice_id (no account/voice call).
  const resolved = looks.resolveLookVoice({
    voiceConfig: looks.getLook(draft.id)!.voiceConfig,
    characterVoiceId: "voice-chet",
    characterSettingsByModel: { eleven_v4: { stability: 0.6, similarity_boost: 0.8 } },
  });
  assert.equal(resolved.voiceId, "voice-chet");
  assert.deepEqual(resolved.settingsByModel, { eleven_v4: { stability: 0.25 } }, "explicit null removes; explicit number overrides");

  const inherits = looks.resolveLookVoice({
    voiceConfig: { voiceId: "look-voice", settingsByModel: {} },
    characterVoiceId: "voice-chet",
    characterSettingsByModel: { eleven_v4: { similarity_boost: 0.7 }, eleven_flash_v2_5: { stability: 0.2 } },
  });
  assert.equal(inherits.voiceId, "look-voice");
  assert.deepEqual(
    inherits.settingsByModel,
    { eleven_v4: { similarity_boost: 0.7 }, eleven_flash_v2_5: { stability: 0.2 } },
    "missing look settings inherit the character setting",
  );

  const nothing = looks.resolveLookVoice({ voiceConfig: null, characterVoiceId: null });
  assert.equal(nothing.voiceId, null);
  assert.deepEqual(nothing.settingsByModel, {}, "provider defaults are omitted, never invented");

  assert.throws(
    () => looks.resolveLookVoice({ voiceConfig: { voiceId: null, settingsByModel: { m: { speed: 1 } } } as any, characterVoiceId: null }),
    isCode("INVALID_INPUT"),
  );
});

// ---------------------------------------------------------------- legacy migration (§5 procedure 2)

test("migrateLegacyCharacters preserves ids/voice/notes/order, keeps missing entries visible, and is idempotent", async () => {
  const legacyA = path.join(MEDIA, "legacy-1.png");
  const legacyB = path.join(MEDIA, "legacy-2.png");
  fs.copyFileSync(IMG_A, legacyA);
  fs.copyFileSync(IMG_B, legacyB);
  const missing = path.join(MEDIA, "gone.png");
  const notMedia = path.join(MEDIA, "notes.txt");
  fs.writeFileSync(notMedia, "not an image");

  const chetId = "pr_test_legacy_chet";
  insertCharacter(chetId, "Chet Legacy", [legacyA, missing, legacyB], { voiceId: "voice-chet", lookPrompt: "flat felt cutout" });
  const blankId = "pr_test_legacy_blank";
  insertCharacter(blankId, "Blank Legacy", []);
  const badTypeId = "pr_test_legacy_badtype";
  insertCharacter(badTypeId, "BadType Legacy", [notMedia]);
  const migratedIds = [chetId, blankId, badTypeId];

  // Old job records must not be touched by migration.
  const d = dbmod.getDb();
  d.prepare(
    `INSERT INTO jobs (id, provider, kind, lane, status, params, estimate, estimate_usd, source, created_at, updated_at)
     VALUES ('job_legacy_1', 'minimax', 'h3_generate', 'generate', 'succeeded', '{}', '{}', 1.2, 'dashboard', 123, 124)`,
  ).run();
  const jobBefore = d.prepare("SELECT * FROM jobs WHERE id = 'job_legacy_1'").get() as Record<string, any>;

  const chetBefore = presetRow(chetId);
  assert.equal(migratedIds.reduce((sum, id) => sum + lookCountFor(id), 0), 0, "no migration happens until explicitly invoked");
  // Earlier tests created their own synthetic characters; migration covers every legacy preset.
  const presetCount = (dbmod.getDb().prepare("SELECT COUNT(*) AS n FROM presets").get() as { n: number }).n;
  const alreadyMigrated = (
    dbmod
      .getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM presets p WHERE p.default_look_id IS NOT NULL AND EXISTS (SELECT 1 FROM character_looks cl WHERE cl.id = p.default_look_id)",
      )
      .get() as { n: number }
  ).n;
  const report = await looks.migrateLegacyCharacters();

  assert.equal(report.characters.length, presetCount);
  assert.equal(report.createdLooks, presetCount - alreadyMigrated, "every not-yet-migrated legacy character gets a draft default look");
  assert.equal(report.imagesMigrated, 2);
  assert.equal(report.unresolvedEntries, 2);
  const createdIds = report.characters.filter((c) => c.action === "created").map((c) => c.characterId);
  assert.ok(migratedIds.every((id) => createdIds.includes(id)));
  const chetResult = report.characters.find((c) => c.characterId === chetId)!;
  assert.equal(chetResult.action, "created");
  assert.deepEqual(
    chetResult.unresolved.map((u) => [u.ordinal, u.issueCode]),
    [[2, "SOURCE_NOT_FOUND"]],
  );

  const chetLook = looks.getLook(chetResult.lookRevisionId!)!;
  assert.equal(chetLook.state, "draft", "migrated looks are drafts, never locked or replayable");
  assert.equal(chetLook.displayName, "Default · migrated");
  assert.equal(chetLook.lookKey, "default");
  assert.equal(chetLook.revision, 1);
  assert.equal(chetLook.visualLook, "flat felt cutout");
  assert.deepEqual(chetLook.voiceConfig, { voiceId: null, settingsByModel: {} });

  // Original image order preserved, missing reference still occupies its ordinal.
  const entries = chetLook.orderedAssets as any[];
  assert.equal(entries.length, 3, "the missing middle reference must not be silently dropped");
  assert.match(entries[0].assetSha256, /^[0-9a-f]{64}$/);
  assert.equal(entries[0].displayName, "legacy-1.png");
  assert.equal(entries[1].missing, true);
  assert.equal(entries[1].legacySourcePath, missing);
  assert.match(entries[1].issueMessage, /not found/i);
  assert.match(entries[2].assetSha256, /^[0-9a-f]{64}$/);

  // Validation surfaces the repair message instead of filtering the entry.
  const v = await looks.validateLook(chetLook.id);
  assert.equal(v.ok, false);
  assert.equal(v.imageCount, 3);
  assert.ok(v.errors.some((e) => e.code === "MISSING_LEGACY_FILE" && e.ordinal === 2 && /Re-add the image/.test(e.message)));
  assert.equal(v.lockable, false);
  await assert.rejects(looks.lockLook(chetLook.id), isCode("VALIDATION_FAILED"));

  // Character identity untouched except the default pointer.
  const chetAfter = presetRow(chetId);
  assert.equal(chetAfter.id, chetBefore.id);
  assert.equal(chetAfter.name, chetBefore.name);
  assert.equal(chetAfter.voice_id, chetBefore.voice_id);
  assert.equal(chetAfter.look_prompt, chetBefore.look_prompt);
  assert.equal(chetAfter.ref_images, chetBefore.ref_images);
  assert.equal(chetAfter.default_look_id, chetLook.id);

  // Migrated null voiceId resolves to the character's existing voice.
  const voice = looks.resolveLookVoice({ voiceConfig: chetLook.voiceConfig, characterVoiceId: chetAfter.voice_id });
  assert.equal(voice.voiceId, "voice-chet");

  // Blank and invalid legacy sets stay visible as drafts with concrete findings.
  const blankLook = looks.listLooks(blankId);
  assert.equal(blankLook.length, 1);
  assert.equal(blankLook[0].state, "draft");
  assert.equal((await looks.validateLook(blankLook[0].id)).imageCount, 0);

  const badTypeResult = report.characters.find((c) => c.characterId === badTypeId)!;
  assert.equal(badTypeResult.unresolved[0].issueCode, "UNSUPPORTED_MEDIA");
  const badTypeLook = looks.getLook(badTypeResult.lookRevisionId!)!;
  assert.equal((badTypeLook.orderedAssets as any[])[0].missing, true);

  // Old job record byte-identical.
  const jobAfter = d.prepare("SELECT * FROM jobs WHERE id = 'job_legacy_1'").get() as Record<string, any>;
  assert.deepEqual(jobAfter, jobBefore);

  // Idempotent: a second run creates nothing and changes no preset fields.
  const second = await looks.migrateLegacyCharacters();
  assert.equal(second.createdLooks, 0);
  assert.ok(second.characters.every((c) => c.action === "skipped"));
  assert.equal(migratedIds.reduce((sum, id) => sum + lookCountFor(id), 0), 3);
  assert.equal(presetRow(chetId).default_look_id, chetLook.id);
  assert.equal(presetRow(chetId).ref_images, chetBefore.ref_images);

  // Migration never overwrites an existing default: a look locked later stays the default.
  const manual = await looks.createDraftLook({ characterId: chetId, name: "Manual" });
  await looks.addLookImage(manual.id, IMG_C);
  await looks.lockLook(manual.id);
  looks.setDefaultLook(chetId, manual.id);
  await looks.migrateLegacyCharacters();
  assert.equal(presetRow(chetId).default_look_id, manual.id);
});

test("unknown characters and looks fail with typed errors; archived looks never resolve for new jobs", async () => {
  await assert.rejects(looks.createDraftLook({ characterId: "pr_missing", name: "X" }), isCode("CHARACTER_NOT_FOUND"));
  assert.throws(() => looks.listLooks("pr_missing"), isCode("CHARACTER_NOT_FOUND"));
  assert.equal(looks.getLook("look_missing"), null);
  await assert.rejects(looks.validateLook("look_missing"), isCode("LOOK_NOT_FOUND"));

  const characterId = freshCharacter();
  const a = await looks.createDraftLook({ characterId, name: "Defaultable" });
  await looks.addLookImage(a.id, IMG_A);
  await looks.lockLook(a.id);
  looks.setDefaultLook(characterId, a.id);
  await looks.archiveLook(a.id, { newDefaultLookRevisionId: null });
  assert.throws(() => manifest.resolveLookSnapshot({ characterId }), (e: unknown) => e instanceof manifest.LookResolutionError && e.code === "NO_DEFAULT_LOOK");
  assert.throws(() => manifest.resolveLookSnapshot({ lookRevisionId: a.id }), (e: unknown) => e instanceof manifest.LookResolutionError && e.code === "LOOK_ARCHIVED");
});
