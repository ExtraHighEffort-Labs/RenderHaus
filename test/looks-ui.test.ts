// I06b pure look-UI helper tests (higgsfield build spec §3.2/§10): orderedUploadIds
// serialization, reorder/dirty logic that keeps missing legacy entries visible, the three-state
// voice-setting inheritance, and the visible name/notes code-point limits. Pure functions only —
// no React, no network, no provider keys, no spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCharacterVoiceSetting,
  applyVoiceSetting,
  assetDraftsFromLook,
  assetsDirty,
  buildCharacterVoiceSettings,
  buildVoiceConfig,
  characterVoiceSettingsDirty,
  checkCharacterNameInput,
  checkContinuityNotesInput,
  checkLookNameInput,
  checkVisualLookInput,
  codePoints,
  moveAsset,
  normalizeNotes,
  pendingMissingEntries,
  readCharacterVoiceSetting,
  readVoiceSetting,
  resolvedVoiceSetting,
  serializeOrderedUploadIds,
  stableJson,
  voiceConfigDirty,
  voiceSettingsProblem,
} from "../src/web/src/lib/looks.js";
import type { CharacterLook, CharacterLookAsset } from "../src/web/src/lib/api.js";

// ---------------------------------------------------------------- fixtures (mirror the b1f8d76 DTO)

const sha = (n: number) => `${String(n).repeat(64)}`.slice(0, 64);

const asset = (ordinal: number, s: string, over: Partial<CharacterLookAsset> = {}): CharacterLookAsset => ({
  ordinal,
  displayName: `Ref ${ordinal}`,
  viewKind: null,
  sha256: s,
  assetSha256: s,
  missing: false,
  present: true,
  decodable: true,
  relative_path: `assets/${s}/asset.png`,
  url: `/files/assets/${s}/asset.png`,
  bytes: 1000,
  width: 768,
  height: 1344,
  aspect: 768 / 1344,
  lastCheckedAt: 1,
  legacySourcePath: null,
  issue: null,
  ...over,
});

const gap = (ordinal: number, path: string): CharacterLookAsset => ({
  ordinal,
  displayName: "gone.png",
  viewKind: null,
  sha256: null,
  assetSha256: null,
  missing: true,
  present: false,
  decodable: false,
  relative_path: null,
  url: null,
  bytes: null,
  width: null,
  height: null,
  aspect: null,
  lastCheckedAt: null,
  legacySourcePath: path,
  issue: { code: "MISSING_LEGACY_FILE", message: "legacy bytes unavailable" },
});

const look = (over: Partial<CharacterLook> = {}): CharacterLook => ({
  id: "look_1",
  character_id: "pr_1",
  character_name: "Chet",
  look_key: "default",
  revision: 1,
  display_name: "Default · migrated",
  state: "draft",
  is_default: true,
  character_archived: false,
  assets: [],
  continuity_notes: "",
  visual_look: null,
  voice: { config: null, inherited: { voiceId: "v1", settingsByModel: {} }, character_voice_id: "v1", character_settings_by_model: {}, error: null },
  validation: {
    lookRevisionId: "look_1",
    characterId: "pr_1",
    state: "draft",
    checkedAt: 0,
    imageCount: 0,
    presentImageCount: 0,
    ok: true,
    lockable: false,
    errors: [],
    warnings: [],
    lockBlockers: [],
    images: [],
  },
  locked_at: null,
  created_at: 0,
  updated_at: 0,
  ...over,
});

// ---------------------------------------------------------------- orderedUploadIds serialization

test("orderedUploadIds: unchanged references retain full metadata in order", () => {
  const l = look({ assets: [asset(1, sha(1)), asset(2, sha(2))] });
  assert.deepEqual(serializeOrderedUploadIds(assetDraftsFromLook(l)), [
    { assetSha256: sha(1), displayName: "Ref 1", viewKind: null },
    { assetSha256: sha(2), displayName: "Ref 2", viewKind: null },
  ]);
});

test("orderedUploadIds: renamed or re-kindened references become {assetSha256, ...} objects", () => {
  const l = look({ assets: [asset(1, sha(1)), asset(2, sha(2), { viewKind: "front_portrait" })] });
  const drafts = assetDraftsFromLook(l);
  drafts[0] = { ...drafts[0], displayName: "Hero shot" };
  drafts[1] = { ...drafts[1], viewKind: "full_body" };
  assert.deepEqual(serializeOrderedUploadIds(drafts), [
    { assetSha256: sha(1), displayName: "Hero shot", viewKind: null },
    { assetSha256: sha(2), displayName: "Ref 2", viewKind: "full_body" },
  ]);
});

test("orderedUploadIds: clearing a viewKind explicitly retains the stored name", () => {
  const l = look({ assets: [asset(1, sha(1), { viewKind: "other" })] });
  const [d] = assetDraftsFromLook(l);
  assert.deepEqual(serializeOrderedUploadIds([{ ...d, viewKind: null }]), [{ assetSha256: sha(1), displayName: "Ref 1", viewKind: null }]);
});

test("orderedUploadIds: fresh uploads retain metadata; missing entries have no representation", () => {
  const l = look({ assets: [asset(1, sha(1)), gap(2, "C:/gone.png")] });
  const drafts = assetDraftsFromLook(l);
  const out = serializeOrderedUploadIds([...drafts, { uid: "u1", source: "upload", uploadId: "up_9", name: "new.png", displayName: "new.png", viewKind: null }]);
  assert.deepEqual(out, [{ assetSha256: sha(1), displayName: "Ref 1", viewKind: null }, { uploadId: "up_9", displayName: "new.png", viewKind: null }]);
  assert.equal(pendingMissingEntries(drafts).length, 1);
});

// ---------------------------------------------------------------- reorder + dirty

test("moveAsset swaps neighbors and ignores out-of-range moves without mutating the input", () => {
  const list = ["a", "b", "c"];
  assert.deepEqual(moveAsset(list, 0, 1), ["b", "a", "c"]);
  assert.deepEqual(moveAsset(list, 2, 1), ["a", "b", "c"]);
  assert.deepEqual(moveAsset(list, 0, -1), ["a", "b", "c"]);
  assert.deepEqual(moveAsset(list, 5, 1), ["a", "b", "c"]);
  assert.deepEqual(list, ["a", "b", "c"]);
});

test("assetsDirty: untouched drafts (missing entries included) are clean; edits are dirty", () => {
  const l = look({ assets: [asset(1, sha(1)), gap(2, "C:/gone.png"), asset(3, sha(3))] });
  assert.equal(assetsDirty(assetDraftsFromLook(l), l), false);
  const drafts = assetDraftsFromLook(l);
  assert.equal(assetsDirty(moveAsset(drafts, 0, 1), l), true, "reorder is dirty");
  assert.equal(assetsDirty(drafts.map((d) => (d.source === "asset" && d.displayName === "Ref 1" ? { ...d, displayName: "Renamed" } : d)), l), true, "rename is dirty");
  assert.equal(assetsDirty([...drafts, { uid: "u", source: "upload", uploadId: "up_1", name: "n.png", displayName: "n.png", viewKind: null }], l), true, "add is dirty");
  assert.equal(assetsDirty(drafts.slice(0, 2), l), true, "remove is dirty");
});

// ---------------------------------------------------------------- voice three-state semantics

test("readVoiceSetting maps the stored config to inherit/provider-default/override", () => {
  const config = {
    voiceId: null,
    settingsByModel: {
      eleven_v4: { stability: 0.35, similarity_boost: null },
      eleven_flash_v2_5: {},
    },
  };
  assert.deepEqual(readVoiceSetting(config, "eleven_v4", "stability"), { state: "override", value: 0.35 });
  assert.deepEqual(readVoiceSetting(config, "eleven_v4", "similarity_boost"), { state: "default", value: null });
  assert.deepEqual(readVoiceSetting(config, "eleven_flash_v2_5", "stability"), { state: "inherit", value: null });
  assert.deepEqual(readVoiceSetting(null, "eleven_v3", "stability"), { state: "inherit", value: null });
});

test("applyVoiceSetting: inherit deletes, explicit null sticks, override writes, empty models are pruned", () => {
  let sbm = applyVoiceSetting({}, "eleven_v4", "stability", "override", 0.42);
  assert.deepEqual(sbm, { eleven_v4: { stability: 0.42 } });
  sbm = applyVoiceSetting(sbm, "eleven_v4", "similarity_boost", "default", null);
  assert.deepEqual(sbm, { eleven_v4: { stability: 0.42, similarity_boost: null } });
  sbm = applyVoiceSetting(sbm, "eleven_v4", "stability", "inherit", null);
  assert.deepEqual(sbm, { eleven_v4: { similarity_boost: null } });
  sbm = applyVoiceSetting(sbm, "eleven_v4", "similarity_boost", "inherit", null);
  assert.deepEqual(sbm, {}, "the empty model object is pruned");
});

test("resolvedVoiceSetting reports the effective value and its basis", () => {
  const config = { voiceId: null, settingsByModel: { eleven_v4: { stability: 0.2, similarity_boost: null } } };
  const character = { eleven_v4: { stability: 0.9, similarity_boost: 0.8 }, eleven_v3: { stability: null } };
  assert.deepEqual(resolvedVoiceSetting(config, character, "eleven_v4", "stability"), { value: 0.2, basis: "look" });
  assert.deepEqual(resolvedVoiceSetting(config, character, "eleven_v4", "similarity_boost"), { value: undefined, basis: "look" }, "explicit look null wins over the character number");
  assert.deepEqual(resolvedVoiceSetting(config, character, "eleven_v3", "similarity_boost"), { value: undefined, basis: "provider" }, "absent look field inherits an absent character field");
  assert.deepEqual(resolvedVoiceSetting(null, { eleven_v3: { stability: 0.5 } }, "eleven_v3", "stability"), { value: 0.5, basis: "character" });
  assert.deepEqual(resolvedVoiceSetting(null, { eleven_v3: { stability: null } }, "eleven_v3", "stability"), { value: undefined, basis: "character" });
});

test("voiceSettingsProblem rejects out-of-range and non-finite overrides, accepts nulls and absences", () => {
  assert.equal(voiceSettingsProblem({ eleven_v4: { stability: 0, similarity_boost: 1 } }), null);
  assert.equal(voiceSettingsProblem({ eleven_v4: { stability: null, similarity_boost: undefined } }), null);
  assert.match(voiceSettingsProblem({ eleven_v4: { stability: 1.5 } })!, /within \[0,1\]/);
  assert.match(voiceSettingsProblem({ eleven_v4: { stability: Number.NaN } })!, /number between 0 and 1/);
});

// ---------------------------------------------------------------- voiceConfig serialization + dirty

test("buildVoiceConfig prunes empty models and keeps explicit nulls and the inherit voiceId", () => {
  assert.deepEqual(buildVoiceConfig(null, { eleven_v4: { stability: null }, eleven_v3: {} }), {
    voiceId: null,
    settingsByModel: { eleven_v4: { stability: null } },
  });
});

test("voiceConfigDirty is key-order independent and null-config equivalent to all-inherit", () => {
  const l = look();
  assert.equal(voiceConfigDirty(null, {}, l), false);
  assert.equal(voiceConfigDirty("voice_7", {}, l), true);
  assert.equal(voiceConfigDirty(null, { eleven_v4: { stability: 0.3 } }, l), true);
  const stored = look({ voice: { ...look().voice, config: { voiceId: null, settingsByModel: { eleven_v4: { stability: 0.3 } } } } });
  assert.equal(voiceConfigDirty(null, { eleven_v4: { stability: 0.3 } }, stored), false);
  assert.equal(stableJson({ b: 1, a: { y: 2, x: 3 } }), stableJson({ a: { x: 3, y: 2 }, b: 1 }));
});

// ---------------------------------------------------------------- visible code-point limits

test("codePoints counts Unicode code points, not UTF-16 units", () => {
  assert.equal(codePoints("🎮"), 1);
  assert.equal("🎮".length, 2);
  assert.equal(codePoints("🎮🎮"), 2);
});

test("look name: 1–80 code points, single line", () => {
  assert.equal(checkLookNameInput("🎮".repeat(80)).ok, true);
  assert.equal(checkLookNameInput("🎮".repeat(81)).ok, false);
  assert.equal(checkLookNameInput("  ").ok, false);
  assert.equal(checkLookNameInput("a\nb").ok, false);
  assert.equal(checkLookNameInput("On-Air v1").ok, true);
});

test("character name: 1–120 code points", () => {
  assert.equal(checkCharacterNameInput("Chet Weights").ok, true);
  assert.equal(checkCharacterNameInput("x".repeat(120)).ok, true);
  assert.equal(checkCharacterNameInput("x".repeat(121)).ok, false);
  assert.equal(checkCharacterNameInput("").ok, false);
});

test("continuity notes: CRLF normalized, 1,000 code-point cap; visual style 600 single line", () => {
  assert.equal(normalizeNotes("a\r\nb"), "a\nb");
  assert.equal(checkContinuityNotesInput("n".repeat(1000)).ok, true);
  assert.equal(checkContinuityNotesInput("n".repeat(1001)).ok, false);
  assert.equal(checkVisualLookInput("").ok, true);
  assert.equal(checkVisualLookInput("v".repeat(600)).ok, true);
  assert.equal(checkVisualLookInput("v".repeat(601)).ok, false);
  assert.equal(checkVisualLookInput("line\nbreak").ok, false);
});

// ---------------------------------------------------------------- character-level voice defaults (I06b2)

test("readCharacterVoiceSetting: absent and null are the provider default; a number is an override", () => {
  assert.deepEqual(readCharacterVoiceSetting({ eleven_v4: { stability: 0.4, similarity_boost: null } }, "eleven_v4", "stability"), { state: "override", value: 0.4 });
  assert.deepEqual(readCharacterVoiceSetting({ eleven_v4: { similarity_boost: null } }, "eleven_v4", "similarity_boost"), { state: "default", value: null });
  assert.deepEqual(readCharacterVoiceSetting(undefined, "eleven_v3", "stability"), { state: "default", value: null });
});

test("applyCharacterVoiceSetting preserves the sibling field and unrelated models; provider default deletes; empty model pruned", () => {
  const start = { eleven_v4: { stability: 0.4, similarity_boost: 0.8 }, eleven_v3: { stability: 0.25 } };
  let out = applyCharacterVoiceSetting(start, "eleven_v4", "similarity_boost", "default", null);
  assert.deepEqual(out, { eleven_v4: { stability: 0.4 }, eleven_v3: { stability: 0.25 } });
  out = applyCharacterVoiceSetting(out, "eleven_v4", "stability", "override", 0.6);
  assert.deepEqual(out, { eleven_v4: { stability: 0.6 }, eleven_v3: { stability: 0.25 } });
  out = applyCharacterVoiceSetting(out, "eleven_v4", "stability", "default", null);
  assert.deepEqual(out, { eleven_v3: { stability: 0.25 } }, "emptied model pruned, unrelated model kept");
  assert.deepEqual(start, { eleven_v4: { stability: 0.4, similarity_boost: 0.8 }, eleven_v3: { stability: 0.25 } }, "input map is never mutated");
});

test("buildCharacterVoiceSettings omits provider-default fields (never null), prunes empty models, keeps unrelated models", () => {
  assert.deepEqual(
    buildCharacterVoiceSettings({ eleven_v4: { stability: 0.5, similarity_boost: null }, eleven_v3: {}, eleven_flash_v2_5: { similarity_boost: 0.7 } }),
    { eleven_v4: { stability: 0.5 }, eleven_flash_v2_5: { similarity_boost: 0.7 } },
  );
  assert.deepEqual(buildCharacterVoiceSettings(undefined), {});
});

test("characterVoiceSettingsDirty: undefined stored equals empty; explicit nulls are nothing set; only real edits are dirty", () => {
  assert.equal(characterVoiceSettingsDirty({}, undefined), false);
  assert.equal(characterVoiceSettingsDirty({ eleven_v4: { stability: null } }, undefined), false, "an explicit null is omitted from the payload — still nothing set");
  assert.equal(characterVoiceSettingsDirty({ eleven_v4: { stability: 0.5 } }, undefined), true);
  assert.equal(characterVoiceSettingsDirty({ eleven_v4: { stability: 0.5 } }, { eleven_v4: { stability: 0.5, similarity_boost: null } }), false);
  assert.equal(characterVoiceSettingsDirty({ eleven_v4: {} }, { eleven_v4: { stability: 0.5 } }), true, "clearing an override is dirty");
});
