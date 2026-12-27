// Pure helpers for the versioned character-look workflow (higgsfield build spec §3.2/§6, task
// I06b): orderedUploadIds serialization, reorder, dirty-state checks, §3.2 three-state
// voice-setting inheritance and the visible name/notes limits. No React, no network — covered
// by test/looks-ui.test.ts.

import type { CharacterLook, CharacterLookAsset, CharacterLookVoice, VoiceSettingsByModel } from "./api";

// ---------------------------------------------------------------- limits (server mirrors; shown in UI)

export const LOOK_NAME_MAX = 80;
export const CHARACTER_NAME_MAX = 120;
export const CONTINUITY_NOTES_MAX = 1000;
export const VISUAL_LOOK_MAX = 600;

/** Unicode code points, matching the server-side length checks (not UTF-16 code units). */
export const codePoints = (s: string): number => [...s].length;

export type FieldCheck = { ok: boolean; message: string | null };

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Look name: 1–80 code points, single line (server: character-looks.ts checkLookName). */
export function checkLookNameInput(name: string): FieldCheck {
  if (!name.trim()) return { ok: false, message: "A look name is required." };
  const n = codePoints(name);
  if (n > LOOK_NAME_MAX) return { ok: false, message: `Look name must be at most ${LOOK_NAME_MAX} characters (${n}).` };
  if (/[\r\n]/.test(name) || CONTROL_CHARS.test(name)) return { ok: false, message: "Look name must be a single line without control characters." };
  return { ok: true, message: null };
}

/** Character display name: 1–120 code points (spec §6 field caps). */
export function checkCharacterNameInput(name: string): FieldCheck {
  if (!name.trim()) return { ok: false, message: "A name is required." };
  const n = codePoints(name);
  if (n > CHARACTER_NAME_MAX) return { ok: false, message: `Name must be at most ${CHARACTER_NAME_MAX} characters (${n}).` };
  if (/[\r\n]/.test(name) || CONTROL_CHARS.test(name)) return { ok: false, message: "Name must be a single line without control characters." };
  return { ok: true, message: null };
}

/** Continuity notes: ≤1,000 code points; CRLF normalized to LF (server does the same). */
export function normalizeNotes(notes: string): string {
  return notes.replace(/\r\n/g, "\n");
}

export function checkContinuityNotesInput(notes: string): FieldCheck {
  const v = normalizeNotes(notes);
  const n = codePoints(v);
  if (n > CONTINUITY_NOTES_MAX) return { ok: false, message: `Continuity notes must be at most ${CONTINUITY_NOTES_MAX} characters (${n}).` };
  if (CONTROL_CHARS.test(v)) return { ok: false, message: "Continuity notes may not contain control characters." };
  return { ok: true, message: null };
}

/** Visual style string: ≤600 code points, single line (server: checkVisualLook). */
export function checkVisualLookInput(visual: string): FieldCheck {
  const v = visual.trim();
  if (!v) return { ok: true, message: null };
  const n = codePoints(v);
  if (n > VISUAL_LOOK_MAX) return { ok: false, message: `Visual look must be at most ${VISUAL_LOOK_MAX} characters (${n}).` };
  if (/[\r\n]/.test(visual) || CONTROL_CHARS.test(visual)) return { ok: false, message: "Visual look must be a single line without control characters." };
  return { ok: true, message: null };
}

// ---------------------------------------------------------------- view kinds (§5 ordered_assets)

export const LOOK_VIEW_KINDS = ["front_portrait", "left_threequarter", "right_threequarter", "upper_body", "full_body", "other"] as const;
export type LookViewKind = (typeof LOOK_VIEW_KINDS)[number];

export const VIEW_KIND_LABELS: Record<LookViewKind, string> = {
  front_portrait: "Front portrait",
  left_threequarter: "Left three-quarter",
  right_threequarter: "Right three-quarter",
  upper_body: "Upper body",
  full_body: "Full body",
  other: "Other",
};

export const asViewKind = (v: string | null | undefined): LookViewKind | null =>
  (LOOK_VIEW_KINDS as readonly string[]).includes(v ?? "") ? (v as LookViewKind) : null;

// ---------------------------------------------------------------- asset drafts (add/remove/reorder)

/** An edited reference row. Missing legacy entries stay visible at their ordinal until explicitly removed/repaired. */
export type LookAssetDraft =
  | { uid: string; source: "asset"; assetSha256: string; displayName: string; viewKind: LookViewKind | null; url: string | null; original: { displayName: string; viewKind: string | null } }
  | { uid: string; source: "upload"; uploadId: string; displayName: string; viewKind: LookViewKind | null; name: string }
  | { uid: string; source: "missing"; displayName: string; legacySourcePath: string; issue: string | null };

let uidSeq = 0;
export const nextAssetUid = (): string => `asset-${Date.now().toString(36)}-${++uidSeq}`;

export function assetDraftsFromLook(look: CharacterLook): LookAssetDraft[] {
  return look.assets.map((a: CharacterLookAsset): LookAssetDraft => {
    if (a.missing) {
      return { uid: nextAssetUid(), source: "missing", displayName: a.displayName, legacySourcePath: a.legacySourcePath ?? "", issue: a.issue?.message ?? null };
    }
    return {
      uid: nextAssetUid(),
      source: "asset",
      assetSha256: a.assetSha256 ?? a.sha256 ?? "",
      displayName: a.displayName,
      viewKind: asViewKind(a.viewKind),
      url: a.url,
      original: { displayName: a.displayName, viewKind: a.viewKind ?? null },
    };
  });
}

/**
 * PATCH complete reference metadata in the draft's exact order. Bare digests do not retain
 * names or view kinds in the API, so every managed reference carries both fields. Fresh
 * uploads carry their upload id and edited metadata. Missing entries have no representation — the
 * caller must have confirmed their explicit removal before serializing.
 */
export type OrderedUploadEntry = { assetSha256: string; displayName: string; viewKind: string | null } | { uploadId: string; displayName: string; viewKind: string | null };

export function serializeOrderedUploadIds(drafts: LookAssetDraft[]): OrderedUploadEntry[] {
  return drafts.flatMap((d, i): OrderedUploadEntry[] => {
    if (d.source === "missing") return [];
    const metadata = { displayName: d.displayName.trim() || `Reference ${i + 1}`, viewKind: d.viewKind ?? null };
    return [d.source === "upload" ? { uploadId: d.uploadId, ...metadata } : { assetSha256: d.assetSha256, ...metadata }];
  });
}

/** Missing legacy references still present in the edited list — cannot be sent, only kept or explicitly removed. */
/** A missing legacy reference row (kept visible at its ordinal until explicitly removed/repaired). */
export type MissingAssetDraft = Extract<LookAssetDraft, { source: "missing" }>;

export const pendingMissingEntries = (drafts: LookAssetDraft[]): MissingAssetDraft[] => drafts.filter((d): d is MissingAssetDraft => d.source === "missing");

/** Keyboard-reorder helper: swap index with index+delta; out-of-range swaps are no-ops. */
export function moveAsset<T>(list: T[], index: number, delta: -1 | 1): T[] {
  const j = index + delta;
  if (index < 0 || j < 0 || index >= list.length || j >= list.length) return list;
  const out = [...list];
  [out[index], out[j]] = [out[j], out[index]];
  return out;
}

const projectDraft = (d: LookAssetDraft): (string | null)[] =>
  d.source === "missing"
    ? ["missing", null, d.displayName, ""]
    : d.source === "upload"
      ? ["upload", d.uploadId, d.displayName.trim(), d.viewKind ?? ""]
      : ["asset", d.assetSha256, d.displayName.trim(), d.viewKind ?? ""];

const projectAsset = (a: CharacterLookAsset): (string | null)[] =>
  a.missing ? ["missing", null, a.displayName, ""] : ["asset", a.assetSha256 ?? a.sha256 ?? "", a.displayName, a.viewKind ?? ""];

/** True when the edited reference list differs from the stored revision (order, additions, removals, names, view kinds). */
export function assetsDirty(drafts: LookAssetDraft[], look: CharacterLook): boolean {
  const a = drafts.map(projectDraft);
  const b = look.assets.map(projectAsset);
  return JSON.stringify(a) !== JSON.stringify(b);
}

// ---------------------------------------------------------------- voice settings (§3.2 three states)

/** §4.4: the only REST models this UI offers. v4_turbo is a websocket model — never offered here. */
export const LOOK_VOICE_MODEL_IDS = ["eleven_v4", "eleven_multilingual_v2", "eleven_v3", "eleven_flash_v2_5", "eleven_flash_v2"] as const;
export type LookVoiceModelId = (typeof LOOK_VOICE_MODEL_IDS)[number];

export const LOOK_VOICE_MODEL_LABELS: Record<LookVoiceModelId, string> = {
  eleven_v4: "Eleven v4",
  eleven_multilingual_v2: "Multilingual v2",
  eleven_v3: "Eleven v3",
  eleven_flash_v2_5: "Flash v2.5",
  eleven_flash_v2: "Flash v2",
};

export type VoiceSettingField = "stability" | "similarity_boost";
export const VOICE_SETTING_FIELDS: VoiceSettingField[] = ["stability", "similarity_boost"];

/** Three §3.2 states for one model setting: Inherit (absent) / Provider default (explicit null) / Override (number). */
export type VoiceSettingState = "inherit" | "default" | "override";

export type LookVoiceTriState = { state: VoiceSettingState; value: number | null };

/** Read one setting from a look's stored voiceConfig (null config = all-inherit). */
export function readVoiceSetting(config: CharacterLookVoice["config"], model: string, field: VoiceSettingField): LookVoiceTriState {
  const v = config?.settingsByModel?.[model]?.[field];
  if (v === null) return { state: "default", value: null };
  if (typeof v === "number") return { state: "override", value: v };
  return { state: "inherit", value: null };
}

/** Apply one three-state choice to a settingsByModel copy; empty model objects are pruned, explicit nulls kept. */
export function applyVoiceSetting(settingsByModel: VoiceSettingsByModel, model: string, field: VoiceSettingField, next: VoiceSettingState, value: number | null): VoiceSettingsByModel {
  const out: VoiceSettingsByModel = {};
  for (const [m, s] of Object.entries(settingsByModel)) if (s && Object.keys(s).length) out[m] = { ...s };
  const cur = { ...(out[model] ?? {}) };
  if (next === "inherit") delete cur[field];
  else if (next === "default") cur[field] = null;
  else cur[field] = value as number;
  if (Object.keys(cur).length) out[model] = cur;
  else delete out[model];
  return out;
}

/**
 * Resolve the effective value and its basis for display: a look number wins; a look null means
 * provider default (explicitly); an absent look field falls to the character setting (number, or
 * null = character-level provider default); everything else is the provider default.
 */
export function resolvedVoiceSetting(
  config: CharacterLookVoice["config"],
  characterSettingsByModel: Record<string, { stability?: number | null; similarity_boost?: number | null }> | null | undefined,
  model: string,
  field: VoiceSettingField,
): { value: number | undefined; basis: "look" | "character" | "provider" } {
  const lookValue = config?.settingsByModel?.[model]?.[field];
  if (lookValue === null) return { value: undefined, basis: "look" };
  if (typeof lookValue === "number") return { value: lookValue, basis: "look" };
  const characterValue = characterSettingsByModel?.[model]?.[field];
  if (characterValue === null) return { value: undefined, basis: "character" };
  if (typeof characterValue === "number") return { value: characterValue, basis: "character" };
  return { value: undefined, basis: "provider" };
}

/** All overrides must be present, finite numbers in [0,1] before a save is offered. */
export function voiceSettingsProblem(settingsByModel: VoiceSettingsByModel): string | null {
  for (const [model, settings] of Object.entries(settingsByModel ?? {})) {
    if (!settings) continue;
    for (const field of VOICE_SETTING_FIELDS) {
      const v = settings[field];
      if (v === undefined || v === null) continue;
      if (typeof v !== "number" || !Number.isFinite(v)) return `${model}.${field} must be a number between 0 and 1.`;
      if (v < 0 || v > 1) return `${model}.${field} must be within [0,1] (got ${v}).`;
    }
  }
  return null;
}

/** Exact §3.2 shape for PATCH voiceConfig: {voiceId, settingsByModel} with empty models pruned. */
export function buildVoiceConfig(voiceId: string | null, settingsByModel: VoiceSettingsByModel): { voiceId: string | null; settingsByModel: VoiceSettingsByModel } {
  const clean: VoiceSettingsByModel = {};
  for (const [m, s] of Object.entries(settingsByModel ?? {})) if (s && Object.keys(s).length) clean[m] = { ...s };
  return { voiceId, settingsByModel: clean };
}

/** Deterministic key-sorted JSON so dirty checks ignore key order. */
export function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  return "{" + Object.keys(value as Record<string, unknown>).sort().map((k) => JSON.stringify(k) + ":" + stableJson((value as Record<string, unknown>)[k])).join(",") + "}";
}

/** True when the edited voiceConfig differs from the stored revision (null config = all-inherit). */
export function voiceConfigDirty(voiceId: string | null, settingsByModel: VoiceSettingsByModel, look: CharacterLook): boolean {
  const next = buildVoiceConfig(voiceId, settingsByModel);
  const stored = look.voice.config ?? { voiceId: null, settingsByModel: {} };
  return stableJson(next) !== stableJson(stored);
}

// ---------------------------------------------------------------- character-level defaults (I06b2 / I06c contract)

/**
 * Character-level defaults (PATCH /api/presets/:id voice_settings_by_model): there is nothing
 * above a character to inherit, so a field is either the provider default (absent) or an
 * explicit Override. "Inherit" is a look-level state only.
 */
export type CharacterSettingState = "default" | "override";

/** Read one character-level field; absent and null both mean the provider default. */
export function readCharacterVoiceSetting(
  map: VoiceSettingsByModel | null | undefined,
  model: string,
  field: VoiceSettingField,
): { state: CharacterSettingState; value: number | null } {
  const v = map?.[model]?.[field];
  if (typeof v === "number") return { state: "override", value: v };
  return { state: "default", value: null };
}

/**
 * Edit one character-level field on a copy: Override writes the number, Provider default deletes
 * the field. The sibling setting, other fields of the same model and unrelated models are
 * preserved; an emptied model object is pruned.
 */
export function applyCharacterVoiceSetting(
  map: VoiceSettingsByModel,
  model: string,
  field: VoiceSettingField,
  next: CharacterSettingState,
  value: number | null,
): VoiceSettingsByModel {
  const out: VoiceSettingsByModel = {};
  for (const [m, s] of Object.entries(map ?? {})) if (s && Object.keys(s).length) out[m] = { ...s };
  const cur = { ...(out[model] ?? {}) };
  if (next === "override") {
    cur[field] = value as number;
    out[model] = cur;
    return out;
  }
  delete cur[field];
  if (Object.keys(cur).length) out[model] = cur;
  else delete out[model];
  return out;
}

/**
 * PATCH voice_settings_by_model payload: only concrete number overrides are sent — missing and
 * provider-default fields are omitted entirely (never null), empty models are pruned and models
 * the UI does not offer are preserved untouched.
 */
export function buildCharacterVoiceSettings(map: VoiceSettingsByModel | null | undefined): VoiceSettingsByModel {
  const out: VoiceSettingsByModel = {};
  for (const [m, s] of Object.entries(map ?? {})) {
    if (!s) continue;
    const clean: { stability?: number; similarity_boost?: number } = {};
    for (const f of VOICE_SETTING_FIELDS) if (typeof s[f] === "number") clean[f] = s[f] as number;
    if (Object.keys(clean).length) out[m] = clean;
  }
  return out;
}

/** True when the edited character defaults differ from the stored map (undefined = nothing stored yet). */
export function characterVoiceSettingsDirty(next: VoiceSettingsByModel, stored: VoiceSettingsByModel | null | undefined): boolean {
  return stableJson(buildCharacterVoiceSettings(next)) !== stableJson(buildCharacterVoiceSettings(stored ?? {}));
}
