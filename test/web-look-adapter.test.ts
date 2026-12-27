// Behavior tests for the I06a looks-door adapter: the frozen snake_case DTO maps to the
// UI model with §3.1/§9 selection rules — locked+valid looks are selectable; draft,
// archived, character-archived, invalid and missing-file looks block with operator
// language; missing assets render as repair placeholders, never broken images.
import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptCharacterLooks, adaptLook, looksUnavailableReason, type LooksDoor } from "../src/web/src/lib/look-adapter";
import type { CharacterLooksResponse, LookDto } from "../src/web/src/lib/api";

const T0 = 1_790_000_000_000;

const asset = (ordinal: number, over: Record<string, unknown> = {}) => ({
  ordinal,
  displayName: `0${ordinal}-view.png`,
  viewKind: null,
  sha256: "a".repeat(64),
  assetSha256: "a".repeat(64),
  missing: false,
  present: true,
  decodable: true,
  relative_path: `assets/${"a".repeat(12)}/asset.png`,
  url: `/files/assets/${"a".repeat(12)}/asset.png`,
  bytes: 12_345,
  width: 768,
  height: 1344,
  aspect: 0.571,
  lastCheckedAt: T0,
  legacySourcePath: null,
  issue: null,
  ...over,
});

const look = (over: Record<string, unknown> = {}): LookDto =>
  ({
    id: "look_1",
    character_id: "pr_chet",
    character_name: "Chet Weights",
    look_key: "default",
    revision: 1,
    display_name: "Default On-Air",
    state: "locked",
    is_default: true,
    character_archived: false,
    locked_at: T0,
    created_at: T0,
    updated_at: T0,
    continuity_notes: "Keep the felt texture.",
    visual_look: "flat felt cutout",
    assets: [asset(1), asset(2), asset(3)],
    voice: {
      config: { voiceId: null, settingsByModel: {} },
      inherited: { voiceId: "0SpgpJ4D3MpHCiWdyTg3", settingsByModel: {} },
      character_voice_id: "0SpgpJ4D3MpHCiWdyTg3",
      character_settings_by_model: {},
      error: null,
    },
    validation: {
      lookRevisionId: "look_1",
      characterId: "pr_chet",
      state: "locked",
      checkedAt: T0,
      imageCount: 3,
      presentImageCount: 3,
      ok: true,
      lockable: true,
      errors: [],
      warnings: [],
      lockBlockers: [],
      images: [],
    },
    ...over,
  }) as LookDto;

const response = (looks: LookDto[], over: Record<string, unknown> = {}): CharacterLooksResponse =>
  ({
    character: {
      id: "pr_chet",
      name: "Chet Weights",
      role: "anchor",
      voice_id: "0SpgpJ4D3MpHCiWdyTg3",
      voice_name: "Matthew Schmitz",
      archived_at: null,
      default_look_id: "look_1",
      ref_images: [],
      ref_image_urls: [],
      look_prompt: "flat felt cutout",
    },
    looks,
    ...over,
  }) as CharacterLooksResponse;

test("a locked, validated look with all files present is selectable", () => {
  const l = adaptLook(look());
  assert.equal(l.selectable, true);
  assert.deepEqual(l.blockers, []);
  assert.equal(l.locked, true);
  assert.equal(l.images.length, 3);
  assert.ok(l.images.every((i) => !i.missing && i.url));
});

test("a draft look (the migrated default) blocks with lock guidance", () => {
  const l = adaptLook(look({ state: "draft", locked_at: null, is_default: true, validation: { ...(look().validation as object), state: "draft", ok: false, lockable: false } }));
  assert.equal(l.selectable, false);
  assert.ok(l.blockers.some((b) => /Draft.*lock/i.test(b)));
});

test("archived looks and archived characters block", () => {
  const archived = adaptLook(look({ state: "archived" }));
  assert.ok(archived.blockers.some((b) => /Archived/i.test(b)));
  const charArchived = adaptLook(look({ character_archived: true }));
  assert.ok(charArchived.blockers.some((b) => /character is archived/i.test(b)));
  assert.equal(charArchived.selectable, false);
});

test("a locked look with validation findings blocks and names the codes", () => {
  const l = adaptLook(
    look({
      validation: {
        ...(look().validation as object),
        ok: false,
        lockable: false,
        errors: [
          { code: "UNDECODABLE_IMAGE", message: "Image 2 is not decodable.", ordinal: 2 },
          { code: "UNDECODABLE_IMAGE", message: "Image 3 is not decodable.", ordinal: 3 },
        ],
      },
    }),
  );
  assert.equal(l.selectable, false);
  assert.ok(l.blockers.some((b) => /UNDECODABLE_IMAGE/.test(b) && !/UNDECODABLE_IMAGE, UNDECODABLE_IMAGE/.test(b)), "codes are deduped");
});

test("missing legacy files stay at their ordinal, block selection, and never yield an image URL", () => {
  const l = adaptLook(
    look({
      assets: [
        asset(1),
        asset(2, { missing: true, present: false, decodable: false, sha256: null, assetSha256: null, relative_path: null, url: null, bytes: null, width: null, height: null, aspect: null, lastCheckedAt: null, legacySourcePath: "C:\\gone\\02.png", issue: { code: "MISSING_LEGACY_FILE", message: "Source media file not found." } }),
      ],
      validation: { ...(look().validation as object), imageCount: 2, presentImageCount: 1, ok: false, lockable: false, errors: [{ code: "MISSING_LEGACY_FILE", message: "Source media file not found.", ordinal: 2 }] },
    }),
  );
  assert.equal(l.selectable, false);
  assert.ok(l.blockers.some((b) => /1 reference file missing/i.test(b)));
  const second = l.images.find((i) => i.ordinal === 2)!;
  assert.equal(second.missing, true);
  assert.equal(second.url, null);
  assert.match(second.issue ?? "", /MISSING_LEGACY_FILE/);
});

test("validation warnings surface as non-blocking studio guidance", () => {
  const l = adaptLook(look({ validation: { ...(look().validation as object), warnings: [{ code: "FEW_REFERENCES", message: "Only 2 images; 3–5 recommended." }] } }));
  assert.equal(l.selectable, true);
  assert.deepEqual(l.warnings, ["Only 2 images; 3–5 recommended."]);
});

test("the door sorts selectable looks first, then default, then newest revision", () => {
  const door: LooksDoor = adaptCharacterLooks(
    response([
      look({ id: "look_draft", state: "draft", locked_at: null, is_default: false, revision: 2, validation: { ...(look().validation as object), state: "draft", ok: false, lockable: false } }),
      look({ id: "look_r1", is_default: false, revision: 1 }),
      look({ id: "look_def", is_default: true, revision: 3 }),
    ]),
  );
  assert.equal(door.status, "ok");
  if (door.status !== "ok") return;
  assert.deepEqual(door.looks.map((l) => l.id), ["look_def", "look_r1", "look_draft"]);
});

test("unusable responses degrade to an unavailable door instead of throwing", () => {
  assert.equal(adaptCharacterLooks(null).status, "unavailable");
  assert.equal(adaptCharacterLooks({ character: {} }).status, "unavailable");
  assert.equal(adaptCharacterLooks({ looks: "nope" }).status, "unavailable");
});

test("unavailable-reason copy covers a missing character and generic failure", () => {
  assert.match(looksUnavailableReason(404, undefined), /no looks yet|Characters/i);
  assert.match(looksUnavailableReason(undefined, undefined), /studio is running/i);
});
