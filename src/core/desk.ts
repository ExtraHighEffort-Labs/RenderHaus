import { recastReferenceLimitReason } from "./recast-reference-limit.js";
import fs from "node:fs";
import path from "node:path";
import { getDb, json } from "./db.js";
import { newId } from "./ids.js";
import { getJob, jobFromRow, publicJob, ACTIVE_STATUSES, type Job } from "./jobs.js";
import { kindOf, probe } from "./media.js";
import { assertPathInsideWorkspace, dataRelativePath, getDataDir, paths } from "./paths.js";
import { PlanError } from "./h3plan.js";
import { assertKeysReady, estimateVoice, estimateGenerate, submitGenerate, submitMotionTemplate, submitRecast, submitVoice, estimateRecast, type Meta, type SubmitOptions } from "./services.js";
import { AdmissionError, worstCasePendingVoiceSeconds } from "./admission.js";
import { COST_PRECISION_POLICY, estimateH3, type CostEstimate } from "./cost.js";
import { h3CostAlternatives, quoteH3Segments, type H3CostAlternatives, type H3QuoteSegment } from "./h3plan.js";
import { ensureMotionPresetsSeeded, TemplateRequestError } from "./preset-services.js";
import { ASPECT_RATIOS, compileMotionPreset, FIELD_LIMITS, getMotionPreset, normalizeDopOptics, type AspectRatio, type MotionPresetFieldKey, type MotionPresetId } from "./motion-presets.js";
import type { DopOpticsDto } from "../shared/dop-catalog.js";
import type { ProviderId } from "./secrets.js";
import { resolveVideoSpec, submitProviderVideo, type ExternalVideoProviderId } from "./providers/registry.js";
import {
  CharacterLookError,
  addLookImage,
  getLook,
  resolveLookVoice,
  updateDraftLook,
  validateSettingsByModel,
  type LegacyMissingAsset,
} from "./character-looks.js";
import { getAssetSnapshot, snapshotAsset } from "./asset-store.js";
import { resolveLookSnapshot, semanticSha256, type CharacterLookRow, type LookAssetEntry, type LookSnapshot, type LookVoiceSettings } from "./submission-manifest.js";
import { createJobQuote, getJobQuote, quoteIsFresh, MINIMAX_H3_RATE_V1, getSubmissionOperation, microUsdToUsd, usdToMicroUsd, type MicroUsd } from "./provenance.js";
import { buildResolutionAdvice, type ResolutionAdvice } from "./resolution-advice.js";
import { exportEpisodeAssets } from "./episode-export.js";
import { validateLockedElementRevisionIds } from "./elements.js";
import { episodeRequiresCitations, getShow } from "./shows.js";
import type { Resolution } from "./cost.js";
import type { ModelTier } from "./providers/elevenlabs.js";
import type { FrozenVoiceResolution } from "./voice.js";
import type { MotionTemplateRequestDto } from "../shared/preset-contracts.js";

// TokensAt10 desk: character presets, episodes with ordered story slots, and the per-slot
// voice -> video flow. Every generation here is an ordinary job (lane "desk") in the shared core.

const now = () => Date.now();
const url = (abs: string) => "/files/" + dataRelativePath(abs).split(path.sep).map(encodeURIComponent).join("/");

// ---------------------------------------------------------------- presets

export type Preset = {
  id: string;
  name: string;
  role: string | null;
  voice_id: string | null;
  voice_name: string | null;
  ref_images: string[];
  look_prompt: string | null;
  default_look_id: string | null;
  archived_at: number | null;
  /** Character-level voice defaults by resolved model id (§3.2); {} means provider defaults. */
  voice_settings_by_model: Record<string, LookVoiceSettings>;
  created_at: number;
  updated_at: number;
};

function presetRow(r: any): Preset {
  const { voice_settings_by_model_json, ...rest } = r;
  return {
    ...rest,
    ref_images: json<string[]>(r.ref_images, []).filter((p) => fs.existsSync(p)),
    voice_settings_by_model: json<Record<string, LookVoiceSettings>>(voice_settings_by_model_json, {}),
  };
}

export function presetView(p: Preset) {
  return { ...p, archived: p.archived_at != null, ref_image_urls: p.ref_images.map(url) };
}

/** New selectors (dashboard pickers, MCP voice resolution) exclude archived characters. */
export function listPresets(opts: { includeArchived?: boolean } = {}): Preset[] {
  const rows = (getDb().prepare("SELECT * FROM presets ORDER BY created_at").all() as any[]).map(presetRow);
  return opts.includeArchived ? rows : rows.filter((p) => p.archived_at == null);
}

/** Historical reads still resolve archived characters by id or exact name. */
export function getPreset(id: string): Preset | null {
  const r = getDb().prepare("SELECT * FROM presets WHERE id = ? OR lower(name) = lower(?)").get(id, id);
  return r ? presetRow(r) : null;
}

/** Compatibility image projection of the default look (managed paths, gaps kept in order). */
function legacyProjection(characterId: string): string[] | null {
  const p = getPreset(characterId);
  if (!p?.default_look_id) return null;
  const look = getLook(p.default_look_id);
  if (!look) return null;
  return [...look.orderedAssets]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((entry) => {
      if ((entry as unknown as LegacyMissingAsset).missing === true) return (entry as unknown as LegacyMissingAsset).legacySourcePath;
      try {
        return getAssetSnapshot((entry as LookAssetEntry).assetSha256)?.path ?? null;
      } catch {
        return null;
      }
    })
    .filter((x): x is string => !!x);
}

/** Keep presets.ref_images as a compatibility projection of the default look's managed order. */
function syncLegacyProjection(presetId: string): Preset {
  const paths = legacyProjection(presetId);
  if (paths) getDb().prepare("UPDATE presets SET ref_images = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(paths), now(), presetId);
  return getPreset(presetId)!;
}

function compatDraftLook(preset: Preset): CharacterLookRow | null {
  if (!preset.default_look_id) return null;
  const look = getLook(preset.default_look_id);
  if (!look) return null;
  if (look.state !== "draft") {
    throw new CharacterLookError(
      look.state === "locked" ? "LOOK_LOCKED" : "LOOK_ARCHIVED",
      `Look "${look.displayName}" is ${look.state}; compatibility image edits cannot change it. ${look.state === "locked" ? "Create a draft from this look." : "Archived looks stay read-only."}`,
    );
  }
  return look;
}

/**
 * Character-level voice defaults by resolved model id (§3.2, I06c). A characterLooks-gated
 * mutation field: while the flag is off the existing voice_id/raw flows work unchanged and
 * supplying the map is a structured 403. Omitted per-field values and explicit nulls are
 * stored exactly as given — null clears that override to the provider default; an empty map
 * means provider defaults. Locked look rows and historical job params are never touched.
 */
export function savePreset(input: { id?: string; name: string; role?: string | null; voice_id?: string | null; voice_name?: string | null; look_prompt?: string | null; voice_settings_by_model?: Record<string, LookVoiceSettings> | null }): Preset {
  const name = input.name?.trim();
  if (!name) throw new PlanError("Preset name is required.");
  const d = getDb();
  let settingsByModel: Record<string, LookVoiceSettings> | undefined;
  if (input.voice_settings_by_model !== undefined) {
    const problems = validateSettingsByModel(input.voice_settings_by_model ?? null);
    if (problems.length) throw new CharacterLookError("INVALID_INPUT", `Invalid voice_settings_by_model: ${problems.join("; ")}`);
    settingsByModel = input.voice_settings_by_model ?? {};
  }
  if (input.id) {
    const cur = getPreset(input.id);
    if (!cur) throw new PlanError(`No preset ${input.id}`);
    if (
      cur.default_look_id &&
      input.look_prompt !== undefined &&
      (input.look_prompt ?? null) !== cur.look_prompt
    ) {
      throw new PlanError("This character has versioned looks; edit the look's visual style there instead of changing the legacy look prompt.");
    }
    d.prepare("UPDATE presets SET name = ?, role = ?, voice_id = ?, voice_name = ?, look_prompt = ?, voice_settings_by_model_json = ?, updated_at = ? WHERE id = ?").run(
      name, input.role ?? cur.role, input.voice_id ?? cur.voice_id, input.voice_name ?? cur.voice_name, input.look_prompt ?? cur.look_prompt,
      JSON.stringify(settingsByModel ?? cur.voice_settings_by_model ?? {}), now(), cur.id,
    );
    return getPreset(cur.id)!;
  }
  const id = newId("pr");
  d.prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)").run(
    id, name, input.role ?? null, input.voice_id ?? null, input.voice_name ?? null, input.look_prompt ?? null, JSON.stringify(settingsByModel ?? {}), now(), now(),
  );
  return getPreset(id)!;
}

/**
 * Compatibility upload path. With `characterLooks` off it keeps the legacy raw reference
 * behavior byte-for-byte. With the flag on and a default look present it appends to that
 * draft look instead (never edits a locked/archived look); the legacy projection then follows
 * the managed look order.
 */
export function addPresetImage(presetId: string, srcPath: string): Preset | Promise<Preset> {
  srcPath = assertPathInsideWorkspace(srcPath);
  const p = getPreset(presetId);
  if (!p) throw new PlanError(`No preset ${presetId}`);
  if (kindOf(srcPath) !== "image") throw new PlanError("Reference set images must be JPG, PNG or WEBP.");
  const look = compatDraftLook(p);
  if (look) return addLookImage(look.id, srcPath).then(() => syncLegacyProjection(p.id));
  if (p.ref_images.length >= 9) throw new PlanError("A reference set holds at most 9 images (H3 limit).");
  const dir = path.join(paths.presets, p.id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${Date.now()}_${path.basename(srcPath).replace(/[^\w.\-]+/g, "_")}`);
  fs.copyFileSync(srcPath, dest);
  getDb().prepare("UPDATE presets SET ref_images = ?, updated_at = ? WHERE id = ?").run(JSON.stringify([...p.ref_images, dest]), now(), p.id);
  return getPreset(p.id)!;
}

export function removePresetImage(presetId: string, index: number): Preset | Promise<Preset> {
  const p = getPreset(presetId);
  if (!p) throw new PlanError(`No preset ${presetId}`);
  const look = compatDraftLook(p);
  if (look) {
    const ordered = [...look.orderedAssets].sort((a, b) => a.ordinal - b.ordinal);
    if (ordered.some((a) => (a as unknown as LegacyMissingAsset).missing === true)) {
      throw new CharacterLookError("INVALID_INPUT", "This draft has a missing legacy reference; repair it in the look editor before removing compatibility references.");
    }
    const remaining = ordered
      .filter((_, i) => i !== index)
      .map((a) => ({ assetSha256: (a as LookAssetEntry).assetSha256, displayName: a.displayName, viewKind: (a as LookAssetEntry).viewKind }));
    return updateDraftLook(look.id, { orderedAssets: remaining }).then(() => syncLegacyProjection(p.id));
  }
  const imgs = p.ref_images.filter((_, i) => i !== index);
  getDb().prepare("UPDATE presets SET ref_images = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(imgs), now(), p.id);
  return getPreset(p.id)!;
}

/**
 * `DELETE /api/presets/:id` compatibility: archive the character instead of deleting it.
 * Existing slot references, jobs, ledger rows, looks and managed bytes are kept untouched.
 */
export function archivePreset(id: string): Preset {
  const p = getPreset(id);
  if (!p) throw new PlanError(`No preset ${id}`);
  if (p.archived_at == null) getDb().prepare("UPDATE presets SET archived_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), p.id);
  return getPreset(p.id)!;
}

// ---------------------------------------------------------------- episodes + slots

export type SlotState = "empty" | "ready" | "voice" | "rendering" | "review" | "kept";

export function createEpisode(
  title: string,
  airDate?: string | null,
  slots = 6,
  opts?: { show_id?: string | null; require_citations?: boolean },
) {
  const t = title?.trim();
  if (!t) throw new PlanError("Episode title is required.");
  const showId = opts?.show_id?.trim() || null;
  const show = showId ? getShow(showId) : null;
  if (showId && !show) throw new PlanError(`No show ${showId}.`);
  const requireCitations =
    opts?.require_citations !== undefined
      ? opts.require_citations ? 1 : 0
      : show
        ? show.require_citations ? 1 : 0
        : 1;
  const id = newId("ep");
  const d = getDb();
  d.prepare("INSERT INTO episodes (id, title, air_date, show_id, require_citations, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    id,
    t,
    airDate ?? null,
    showId,
    requireCitations,
    now(),
    now(),
  );
  for (let i = 0; i < Math.max(1, Math.min(slots, 24)); i++) addSlot(id);
  return getEpisode(id)!;
}

export function addSlot(episodeId: string) {
  const d = getDb();
  const pos = (d.prepare("SELECT COALESCE(MAX(position), 0) m FROM slots WHERE episode_id = ?").get(episodeId) as { m: number }).m + 1;
  const id = newId("sl");
  d.prepare("INSERT INTO slots (id, episode_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, episodeId, pos, now(), now());
  return id;
}

export function removeSlot(slotId: string) {
  const s = getDb().prepare("SELECT episode_id FROM slots WHERE id = ?").get(slotId) as { episode_id: string } | undefined;
  if (!s) return;
  getDb().prepare("DELETE FROM slots WHERE id = ?").run(slotId);
  const rest = getDb().prepare("SELECT id FROM slots WHERE episode_id = ? ORDER BY position").all(s.episode_id) as { id: string }[];
  rest.forEach((r, i) => getDb().prepare("UPDATE slots SET position = ? WHERE id = ?").run(i + 1, r.id));
}

export function moveSlot(slotId: string, dir: -1 | 1) {
  const s = getDb().prepare("SELECT * FROM slots WHERE id = ?").get(slotId) as any;
  if (!s) throw new PlanError("No such slot");
  const other = getDb().prepare("SELECT * FROM slots WHERE episode_id = ? AND position = ?").get(s.episode_id, s.position + dir) as any;
  if (!other) return;
  getDb().prepare("UPDATE slots SET position = ? WHERE id = ?").run(other.position, s.id);
  getDb().prepare("UPDATE slots SET position = ? WHERE id = ?").run(s.position, other.id);
}

// ---------------------------------------------------------------- template slot fields (§5, §3.1/I04b)

export type SlotTemplateFields = Partial<Record<MotionPresetFieldKey, string>>;
export type SlotNotesChoice = "use_action" | "keep_record";

const TEMPLATE_FIELD_KEYS: readonly MotionPresetFieldKey[] = ["action", "setting", "lighting", "look", "foreground"];
const TEMPLATE_PATCH_KEYS = [
  "motion_preset_id", "motion_preset_version", "look_revision_id", "shot_fields", "dop_optics", "element_revision_ids", "duration_mode",
  "requested_duration", "requested_aspect", "resolution_policy", "target_resolution",
] as const;
const SINGLE_LINE_CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function normalizeTemplateField(value: string, key: MotionPresetFieldKey): string {
  if (typeof value !== "string") throw new TemplateRequestError(`Template field "${key}" must be a string.`, [`fields.${key}`]);
  const n = value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
  if (SINGLE_LINE_CONTROL.test(n)) throw new TemplateRequestError(`Template field "${key}" must be a single line without control characters.`, [`fields.${key}`]);
  const cap = FIELD_LIMITS[key];
  if ([...n].length > cap) throw new TemplateRequestError(`Template field "${key}" is over the ${cap} code-point limit.`, [`fields.${key}`]);
  return n;
}

/**
 * One canonical script form for every slot action (§3.1/§6): Unicode NFC, LF endings, outer
 * trim — exactly what parseTemplateRequest freezes for a TemplateRequest. The effective
 * action snapshot is normalized once here, so the TTS text, the frozen video script/Line and
 * the stored partial-retry base can never disagree (Unicode composition, quotes, CRLF).
 */
function normalizeScript(value: string): string {
  return value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

/** Validate one stored/requested shot-fields object against the template's declared field set. */
function shotFieldsFor(raw: unknown, preset: ReturnType<typeof getMotionPreset>): SlotTemplateFields {
  if (!isPlainObject(raw)) throw new TemplateRequestError("shot_fields must be an object of declared template fields.", ["shot_fields"]);
  const out: SlotTemplateFields = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!TEMPLATE_FIELD_KEYS.includes(key as MotionPresetFieldKey)) throw new TemplateRequestError(`Unknown template field "${key}".`, [`fields.${key}`]);
    if (!preset.fields.includes(key as MotionPresetFieldKey)) throw new TemplateRequestError(`"${key}" is not a field of ${preset.name}.`, [`fields.${key}`]);
    const normalized = normalizeTemplateField(String(value ?? ""), key as MotionPresetFieldKey);
    if (normalized) out[key as MotionPresetFieldKey] = normalized;
  }
  if (preset.fields.includes("foreground") && !out.foreground) throw new TemplateRequestError(`${preset.name} needs a foreground object.`, ["fields.foreground"]);
  if (!preset.fields.includes("foreground") && out.foreground) throw new TemplateRequestError(`Only Prop to presenter uses a foreground object.`, ["fields.foreground"]);
  return out;
}

function storedShotFields(jsonText: string | null | undefined): Record<string, unknown> {
  if (!jsonText) return {};
  try {
    const parsed = json<unknown>(jsonText, {});
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    throw new TemplateRequestError("This slot's saved template fields are unreadable; re-select the template to repair them.", ["shot_fields"]);
  }
}

export type SlotPatch = Partial<{
  preset_id: string | null;
  script: string;
  citation: string;
  notes: string;
  video_mode: "ref2va" | "recast";
  source_video: string | null;
  video_provider: ProviderId | null;
  video_model: string | null;
}> &
  Partial<{
    motion_preset_id: string | null;
    motion_preset_version: number | null;
    look_revision_id: string | null;
    shot_fields: SlotTemplateFields | null;
    dop_optics: DopOpticsDto | null;
    element_revision_ids: string[] | null;
    duration_mode: "auto" | "explicit";
    requested_duration: number | null;
    requested_aspect: AspectRatio;
    resolution_policy: "preview_first" | "direct_2k";
    target_resolution: Resolution;
  }> & { notes_choice?: SlotNotesChoice };

/**
 * Save the slot editor (§3.1/I04b). Legacy fields keep their old behavior. Template columns are
 * server-gated by `motionTemplates` and validated against the released catalog: version, declared
 * fields/caps, character/look compatibility, enum/coupling rules and recast incompatibility.
 * Existing/migrated slots stay Custom (motion_preset_id NULL). Notes are never mixed into the
 * template prompt without an explicit choice; scripts/citations/source/takes are untouched.
 */
export function updateSlot(slotId: string, patch: SlotPatch) {
  const s = getDb().prepare("SELECT * FROM slots WHERE id = ?").get(slotId) as any;
  if (!s) throw new PlanError("No such slot");
  const has = (key: string) => Object.prototype.hasOwnProperty.call(patch, key);
  const templateTouched = TEMPLATE_PATCH_KEYS.some((key) => has(key));

  const next = { ...s } as Record<string, any>;
  if (has("preset_id")) next.preset_id = patch.preset_id ?? null;
  if (has("script")) next.script = patch.script ?? "";
  if (has("citation")) next.citation = patch.citation ?? "";
  if (has("notes")) next.notes = patch.notes ?? "";
  if (has("video_mode")) next.video_mode = patch.video_mode;
  if (has("source_video")) next.source_video = patch.source_video ? assertPathInsideWorkspace(String(patch.source_video)) : null;
  if (!["ref2va", "recast"].includes(next.video_mode)) throw new PlanError("video_mode must be ref2va or recast.");

  if (has("video_provider") || has("video_model")) {
    const rawProv = (has("video_provider") ? patch.video_provider : s.video_provider) || "minimax";
    if (rawProv === "minimax") {
      next.video_provider = "minimax";
      next.video_model = "MiniMax-H3";
    } else {
      const rawModel = (has("video_model") ? patch.video_model : s.video_model) || "";
      const spec = resolveVideoSpec(String(rawProv), String(rawModel));
      if (spec.supportsLipsync) {
        throw new PlanError(`${spec.label} is a post-render Lip-Sync model; pick a video generation engine for the slot.`);
      }
      next.video_provider = spec.provider;
      next.video_model = spec.model;
    }
  } else {
    next.video_provider = s.video_provider ?? "minimax";
    next.video_model = s.video_model ?? "MiniMax-H3";
  }

  const oldTemplateId: string | null = s.motion_preset_id ?? null;
  const clearingTemplate = has("motion_preset_id") && (patch.motion_preset_id == null || patch.motion_preset_id === "");
  let templatePreset: ReturnType<typeof getMotionPreset> | null = null;

  if (clearingTemplate) {
    // Explicit Custom switch: template-only columns return to their §5 defaults. The script,
    // citation, notes, video mode, source clip and every take remain untouched.
    next.motion_preset_id = null;
    next.motion_preset_version = null;
    next.look_revision_id = null;
    next.shot_fields_json = null;
    next.dop_optics_json = null;
    next.element_revision_ids_json = null;
    next.duration_mode = "auto";
    next.requested_duration = null;
    next.requested_aspect = "9:16";
    next.resolution_policy = "preview_first";
    next.target_resolution = "2K";
  } else if (oldTemplateId || has("motion_preset_id")) {
    const rawId = has("motion_preset_id") ? patch.motion_preset_id : oldTemplateId;
    if (typeof rawId !== "string" || !rawId.trim()) throw new TemplateRequestError("motion_preset_id must be a nonempty template id (or null for Custom).", ["motion_preset_id"]);
    const id = rawId.trim();
    const rawVersion = has("motion_preset_version")
      ? patch.motion_preset_version
      : id === oldTemplateId
        ? s.motion_preset_version
        : undefined;
    if (rawVersion != null && (typeof rawVersion !== "number" || !Number.isInteger(rawVersion) || rawVersion < 1)) {
      throw new TemplateRequestError("motion_preset_version must be a positive integer.", ["motion_preset_version"]);
    }
    // Throws MotionPresetError (→ 422 INVALID_TEMPLATE_INPUT) for an unknown id or version.
    const preset = getMotionPreset(id, rawVersion == null ? undefined : rawVersion);
    ensureMotionPresetsSeeded();
    templatePreset = preset;
    next.motion_preset_id = preset.id;
    next.motion_preset_version = preset.version;

    const lookProvided = has("look_revision_id");
    const rawLook = lookProvided ? patch.look_revision_id : s.look_revision_id;
    const lookId = typeof rawLook === "string" && rawLook.trim() ? rawLook.trim() : null;
    if (lookId) {
      // Locked, non-archived, non-archived-character only; resolveLookSnapshot is the same
      // boundary paid submissions use, so a saved template can never point at a draft.
      const snapshot = resolveLookSnapshot({ lookRevisionId: lookId });
      if (next.preset_id && next.preset_id !== snapshot.characterId) {
        throw new CharacterLookError(
          "CROSS_CHARACTER",
          `Look "${snapshot.displayName}" belongs to character "${snapshot.characterDisplayName}", not the selected character.`,
        );
      }
      next.preset_id = next.preset_id ?? snapshot.characterId;
      next.look_revision_id = snapshot.lookRevisionId;
    } else {
      next.look_revision_id = null;
      if (preset.requiresCharacter) throw new TemplateRequestError(`${preset.name} needs a locked character look.`, ["look_revision_id"]);
    }

    let fields: SlotTemplateFields;
    if (has("shot_fields")) {
      fields = shotFieldsFor(patch.shot_fields ?? {}, preset);
    } else if (id !== oldTemplateId) {
      fields = {}; // a different template may not declare the old fields (e.g. foreground)
      if (preset.fields.includes("foreground")) throw new TemplateRequestError(`${preset.name} needs a foreground object.`, ["fields.foreground"]);
    } else {
      fields = shotFieldsFor(storedShotFields(s.shot_fields_json), preset);
    }

    if (has("notes_choice")) {
      const notes = String(next.notes ?? "").trim();
      if (notes) {
        if (patch.notes_choice === "use_action") {
          const action = normalizeTemplateField(notes, "action");
          if (fields.action && fields.action !== action) {
            throw new TemplateRequestError("The slot notes and the template action disagree; keep one explicit action rather than mixing camera directions.", ["notes", "fields.action"]);
          }
          fields.action = action;
        } else if (patch.notes_choice !== "keep_record") {
          throw new TemplateRequestError('notes_choice must be "use_action" or "keep_record".', ["notes_choice"]);
        }
      }
    } else if (!oldTemplateId && has("motion_preset_id") && String(next.notes ?? "").trim()) {
      throw new TemplateRequestError(
        "This slot has existing camera notes. Choose explicitly whether to use them as the template action or keep them only in the slot record.",
        ["notes_choice"],
      );
    }
    if (!preset.fields.includes("foreground") && fields.foreground) delete fields.foreground;
    if (preset.fields.includes("foreground") && !fields.foreground) throw new TemplateRequestError(`${preset.name} needs a foreground object.`, ["fields.foreground"]);
    next.shot_fields_json = Object.keys(fields).length ? JSON.stringify(fields) : null;

    if (has("dop_optics")) {
      const normalized = normalizeDopOptics(patch.dop_optics, preset.id);
      next.dop_optics_json = normalized ? JSON.stringify(normalized) : null;
    } else if (s.dop_optics_json) {
      const existing = normalizeDopOptics(json<unknown>(s.dop_optics_json, null), preset.id);
      next.dop_optics_json = existing ? JSON.stringify(existing) : null;
    }

    if (has("element_revision_ids")) {
      const rawIds = Array.isArray(patch.element_revision_ids) ? patch.element_revision_ids : [];
      const resolvedIds = validateLockedElementRevisionIds(rawIds);
      next.element_revision_ids_json = resolvedIds.length ? JSON.stringify(resolvedIds) : null;
    }

    if (has("duration_mode")) next.duration_mode = patch.duration_mode;
    if (!["auto", "explicit"].includes(next.duration_mode)) throw new TemplateRequestError("duration_mode must be auto or explicit.", ["duration_mode"]);
    if (has("requested_duration")) next.requested_duration = patch.requested_duration ?? null;
    if (next.duration_mode === "explicit") {
      const d = next.requested_duration;
      if (typeof d !== "number" || !Number.isInteger(d) || d < 4 || d > 15) {
        throw new TemplateRequestError("requested_duration must be a whole number of seconds from 4 to 15 for an explicit duration.", ["requested_duration"]);
      }
    } else {
      next.requested_duration = null;
    }
    if (has("requested_aspect")) next.requested_aspect = patch.requested_aspect;
    if (!ASPECT_RATIOS.includes(next.requested_aspect)) throw new TemplateRequestError(`requested_aspect must be one of ${ASPECT_RATIOS.join(", ")}.`, ["requested_aspect"]);
    if (has("resolution_policy")) next.resolution_policy = patch.resolution_policy;
    if (next.resolution_policy !== "preview_first" && next.resolution_policy !== "direct_2k") {
      throw new TemplateRequestError("resolution_policy must be preview_first or direct_2k.", ["resolution_policy"]);
    }
    if (has("target_resolution")) next.target_resolution = patch.target_resolution;
    if (next.target_resolution !== "768P" && next.target_resolution !== "2K") throw new TemplateRequestError("target_resolution must be 768P or 2K.", ["target_resolution"]);
    if (next.target_resolution === "768P" && next.resolution_policy === "direct_2k") {
      throw new TemplateRequestError("A 768P-only target requires preview_first; direct_2k finishes at 2K.", ["target_resolution", "resolution_policy"]);
    }
    if (next.resolution_policy === "direct_2k" && next.target_resolution !== "2K") {
      throw new TemplateRequestError("Direct submission requires the 2K target.", ["target_resolution"]);
    }
  } else if (TEMPLATE_PATCH_KEYS.some((key) => key !== "motion_preset_id" && has(key))) {
    throw new TemplateRequestError("Choose a camera template before setting template fields.", ["motion_preset_id"]);
  }

  if (next.video_mode === "recast" && next.motion_preset_id) {
    throw new TemplateRequestError(
      "Recast and a camera template can't share one slot. Switch the slot to References (the source clip stays in the slot) or clear the template first.",
      ["video_mode", "motion_preset_id"],
      "INPUT_MODE_CONFLICT",
    );
  }

  getDb()
    .prepare(
      `UPDATE slots SET preset_id = ?, script = ?, citation = ?, notes = ?, video_mode = ?, source_video = ?,
        video_provider = ?, video_model = ?,
        motion_preset_id = ?, motion_preset_version = ?, look_revision_id = ?, shot_fields_json = ?, dop_optics_json = ?, element_revision_ids_json = ?, duration_mode = ?,
        requested_duration = ?, requested_aspect = ?, resolution_policy = ?, target_resolution = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      next.preset_id ?? null, next.script ?? "", next.citation ?? "", next.notes ?? "", next.video_mode, next.source_video ?? null,
      next.video_provider ?? "minimax", next.video_model ?? "MiniMax-H3",
      next.motion_preset_id ?? null, next.motion_preset_version ?? null, next.look_revision_id ?? null,
      next.shot_fields_json ?? null, next.dop_optics_json ?? null, next.element_revision_ids_json ?? null, next.duration_mode ?? "auto", next.requested_duration ?? null,
      next.requested_aspect ?? "9:16", next.resolution_policy ?? "preview_first", next.target_resolution ?? "2K",
      now(), slotId,
    );
  void templatePreset;
}

function slotJobs(slotId: string): Job[] {
  return (getDb().prepare("SELECT * FROM jobs WHERE slot_id = ? ORDER BY created_at DESC").all(slotId) as any[]).map(jobFromRow);
}

type SlotSpendSummary = { confirmedUsd: number; reservedUsd: number; legacyUsd: number };

type SlotEvalContext = {
  requireCitations: boolean;
  presetsById: Map<string, Preset | null>;
  looksById: Map<string, CharacterLookRow | null>;
  projectionsByPresetId: Map<string, { preset: Preset | null; look: LookSnapshot | null; error: string | null }>;
  jobsBySlotId?: Map<string, Job[]>;
  spendBySlotId?: Map<string, SlotSpendSummary>;
};

function makeSlotEvalContext(opts: {
  requireCitations: boolean;
  jobsBySlotId?: Map<string, Job[]>;
  spendBySlotId?: Map<string, SlotSpendSummary>;
  sharedPresets?: Map<string, Preset | null>;
  sharedLooks?: Map<string, CharacterLookRow | null>;
  sharedProjections?: Map<string, { preset: Preset | null; look: LookSnapshot | null; error: string | null }>;
}): SlotEvalContext {
  return {
    requireCitations: opts.requireCitations,
    presetsById: opts.sharedPresets ?? new Map(),
    looksById: opts.sharedLooks ?? new Map(),
    projectionsByPresetId: opts.sharedProjections ?? new Map(),
    jobsBySlotId: opts.jobsBySlotId,
    spendBySlotId: opts.spendBySlotId,
  };
}

function cachedPreset(id: string, ctx?: SlotEvalContext): Preset | null {
  if (!ctx) return getPreset(id);
  if (ctx.presetsById.has(id)) return ctx.presetsById.get(id)!;
  const p = getPreset(id);
  ctx.presetsById.set(id, p);
  return p;
}

function cachedLook(id: string, ctx?: SlotEvalContext): CharacterLookRow | null {
  if (!ctx) return getLook(id);
  if (ctx.looksById.has(id)) return ctx.looksById.get(id)!;
  const l = getLook(id);
  ctx.looksById.set(id, l);
  return l;
}

function batchLoadSlotJobsAndSpend(slotIds: string[]): {
  jobsBySlotId: Map<string, Job[]>;
  spendBySlotId: Map<string, SlotSpendSummary>;
} {
  const jobsBySlotId = new Map<string, Job[]>();
  const spendBySlotId = new Map<string, SlotSpendSummary>();
  for (const sid of slotIds) {
    jobsBySlotId.set(sid, []);
    spendBySlotId.set(sid, { confirmedUsd: 0, reservedUsd: 0, legacyUsd: 0 });
  }
  if (!slotIds.length) return { jobsBySlotId, spendBySlotId };

  const d = getDb();
  const slotPlaceholders = slotIds.map(() => "?").join(",");
  const jobRows = d
    .prepare(`SELECT * FROM jobs WHERE slot_id IN (${slotPlaceholders}) ORDER BY created_at DESC`)
    .all(...slotIds) as any[];

  const jobToSlot = new Map<string, string>();
  for (const r of jobRows) {
    const j = jobFromRow(r);
    if (!j.slotId) continue;
    jobToSlot.set(j.id, j.slotId);
    jobsBySlotId.get(j.slotId)?.push(j);
  }

  const jobIds = [...jobToSlot.keys()];
  if (!jobIds.length) return { jobsBySlotId, spendBySlotId };

  const accum = new Map<string, { confirmed: number; legacy: number; reservedMicro: number }>();
  for (const sid of slotIds) accum.set(sid, { confirmed: 0, legacy: 0, reservedMicro: 0 });

  // Chunk IN clauses cleanly below SQLite's parameter ceiling (999) when studio history grows large.
  const CHUNK = 500;
  for (let i = 0; i < jobIds.length; i += CHUNK) {
    const slice = jobIds.slice(i, i + CHUNK);
    const ph = slice.map(() => "?").join(",");
    const ledgerRows = d
      .prepare(`SELECT job_id, amount_usd, evidence_state FROM ledger WHERE job_id IN (${ph})`)
      .all(...slice) as { job_id: string; amount_usd: number; evidence_state: string | null }[];
    for (const lr of ledgerRows) {
      const sid = jobToSlot.get(lr.job_id);
      const bucket = sid ? accum.get(sid) : undefined;
      if (!bucket) continue;
      if (lr.evidence_state == null || lr.evidence_state === "legacy_unverified") bucket.legacy += lr.amount_usd;
      else bucket.confirmed += lr.amount_usd;
    }

    const resRows = d
      .prepare(`SELECT job_id, remaining_microusd FROM budget_reservations WHERE state = 'open' AND job_id IN (${ph})`)
      .all(...slice) as { job_id: string; remaining_microusd: number }[];
    for (const rr of resRows) {
      const sid = jobToSlot.get(rr.job_id);
      const bucket = sid ? accum.get(sid) : undefined;
      if (bucket) bucket.reservedMicro += rr.remaining_microusd;
    }
  }

  for (const [sid, b] of accum.entries()) {
    spendBySlotId.set(sid, {
      confirmedUsd: +b.confirmed.toFixed(4),
      reservedUsd: +microUsdToUsd(b.reservedMicro as MicroUsd).toFixed(4),
      legacyUsd: +b.legacy.toFixed(4),
    });
  }
  return { jobsBySlotId, spendBySlotId };
}

/**
 * §5.1/§8.3 slot spend evidence from the recorded ledger — never a re-derivation from job
 * display amounts. `confirmedUsd` sums only known new charges (usage_calculated /
 * confirmed_zero / partial; a partial row already holds just its confirmed portion, so the
 * held remainder is never double-added). Open reservations and legacy-unverified rows are
 * returned separately with their own labels: a missing ledger row is never read as a confirmed
 * zero, legacy amounts keep their recorded value (no repricing), and reads never mutate.
 */
function slotSpendEvidence(jobs: Job[]): { confirmedUsd: number; reservedUsd: number; legacyUsd: number } {
  if (!jobs.length) return { confirmedUsd: 0, reservedUsd: 0, legacyUsd: 0 };
  const ids = jobs.map((j) => j.id);
  const placeholders = ids.map(() => "?").join(",");
  const ledgerRows = getDb()
    .prepare(`SELECT amount_usd, evidence_state FROM ledger WHERE job_id IN (${placeholders})`)
    .all(...ids) as { amount_usd: number; evidence_state: string | null }[];
  let confirmedUsd = 0;
  let legacyUsd = 0;
  for (const row of ledgerRows) {
    if (row.evidence_state == null || row.evidence_state === "legacy_unverified") legacyUsd += row.amount_usd;
    else confirmedUsd += row.amount_usd;
  }
  const reservedMicro = (
    getDb()
      .prepare(`SELECT COALESCE(SUM(remaining_microusd), 0) AS micro FROM budget_reservations WHERE state = 'open' AND job_id IN (${placeholders})`)
      .get(...ids) as { micro: number }
  ).micro;
  return {
    confirmedUsd: +confirmedUsd.toFixed(4),
    reservedUsd: +microUsdToUsd(reservedMicro as MicroUsd).toFixed(4),
    legacyUsd: +legacyUsd.toFixed(4),
  };
}

function lookVoiceId(preset: Preset, look: CharacterLookRow | null): string | null {
  if (!look) return preset.voice_id;
  try {
    return resolveLookVoice({ voiceConfig: look.voiceConfig, characterVoiceId: preset.voice_id, characterSettingsByModel: preset.voice_settings_by_model }).voiceId;
  } catch {
    return preset.voice_id;
  }
}

function templateStateFor(s: any, preset: Preset | null, ctx?: SlotEvalContext): { template: { id: string; version: number; name: string } | null; blockers: string[] } {
  const id: string | null = s.motion_preset_id ?? null;
  if (!id) return { template: null, blockers: [] };
  let meta: ReturnType<typeof getMotionPreset>;
  try {
    meta = getMotionPreset(id, s.motion_preset_version ?? undefined);
  } catch {
    return { template: null, blockers: ["camera template version"] };
  }
  const blockers: string[] = [];
  if (s.video_mode === "recast") blockers.push("video mode (recast)");
  if (meta.requiresCharacter && !preset) blockers.push("character");
  let look: CharacterLookRow | null = null;
  if (s.look_revision_id) {
    look = cachedLook(s.look_revision_id, ctx);
    if (!look) blockers.push("locked look");
    else if (look.state !== "locked") blockers.push("locked look");
    if (look && preset && look.characterId !== preset.id) blockers.push("matching locked look");
  } else if (meta.requiresCharacter) {
    blockers.push("locked look");
  }
  if (String(s.script ?? "").trim() && preset && !lookVoiceId(preset, look)) blockers.push("look voice");
  return { template: { id, version: meta.version, name: meta.name }, blockers };
}

function parsedShotFields(s: any): SlotTemplateFields | null {
  if (!s.shot_fields_json) return null;
  try {
    const parsed = json<unknown>(s.shot_fields_json, null);
    return isPlainObject(parsed) ? (parsed as SlotTemplateFields) : null;
  } catch {
    return null;
  }
}

function waitingTemplateVideos(videos: Job[]) {
  return videos
    .filter((j) => ACTIVE_STATUSES.includes(j.status))
    .map((j) => {
      const p = (j.params ?? {}) as Record<string, any>;
      const rec = p.motionTemplate ?? null;
      const voiceJobId: string | null = j.dependsOn ?? p.audioReference?.jobId ?? null;
      const voiceJob = voiceJobId ? getJob(voiceJobId) : null;
      return {
        job_id: j.id,
        status: j.status,
        script: typeof rec?.request?.script === "string" ? rec.request.script : p.provisionalManifest?.manifest?.voice?.script ?? null,
        fields: rec?.request?.fields ?? null,
        motion_preset: rec?.motionPreset ?? null,
        look_revision_id: rec?.lookRevisionId ?? null,
        voice_job_id: voiceJobId,
        voice_job: voiceJob ? publicJob(voiceJob) : null,
      };
    });
}

/** Project a locked default into the Custom lane without mutating the legacy preset. */
function customLookProjection(preset: Preset | null): { preset: Preset | null; look: LookSnapshot | null; error: string | null } {
  if (!preset || !preset.default_look_id) return { preset, look: null, error: null };
  const row = getLook(preset.default_look_id);
  // Migrated drafts retain the legacy Custom workflow; a broken default pointer must not
  // silently select different images for a new job.
  if (row?.state === "draft") return { preset, look: null, error: null };
  if (!row || row.state !== "locked") return { preset: { ...preset, ref_images: [] }, look: null, error: "Default look is unavailable." };
  try {
    const look = resolveLookSnapshot({ lookRevisionId: row.id });
    if (look.characterId !== preset.id) throw new Error("Default look belongs to another character.");
    const images = look.assets.map((asset) => {
      const stored = getAssetSnapshot(asset.assetSha256);
      if (!stored || !fs.existsSync(stored.path)) throw new Error(`Reference image ${asset.displayName} is unavailable.`);
      return stored.path;
    });
    return { preset: { ...preset, ref_images: images, look_prompt: look.visualLook }, look, error: null };
  } catch (e) {
    return { preset: { ...preset, ref_images: [] }, look: null, error: (e as Error).message };
  }
}

function cachedCustomLookProjection(
  preset: Preset | null,
  ctx?: SlotEvalContext,
): { preset: Preset | null; look: LookSnapshot | null; error: string | null } {
  if (!preset) return { preset: null, look: null, error: null };
  if (!ctx) return customLookProjection(preset);
  if (ctx.projectionsByPresetId.has(preset.id)) return ctx.projectionsByPresetId.get(preset.id)!;
  const proj = customLookProjection(preset);
  ctx.projectionsByPresetId.set(preset.id, proj);
  return proj;
}

function evaluateSlotCore(s: any, ctx?: SlotEvalContext) {
  const preset = s.preset_id ? cachedPreset(s.preset_id, ctx) : null;
  const jobs = ctx?.jobsBySlotId?.get(s.id) ?? slotJobs(s.id);
  const voices = jobs.filter((j) => j.provider === "elevenlabs");
  const videos = jobs.filter((j) => j.provider === "minimax" || j.kind === "mp_video" || j.kind === "mp_lipsync");
  const voice = (s.voice_job_id && voices.find((j) => j.id === s.voice_job_id)) || voices[0] || null;
  const video = (s.video_job_id && videos.find((j) => j.id === s.video_job_id)) || videos[0] || null;
  const templateState = templateStateFor(s, preset, ctx);
  const reqCitations = ctx ? ctx.requireCitations : episodeRequiresCitations(s.episode_id);
  const blockers: string[] = [];
  if (!templateState.template) {
    if (!s.script.trim()) blockers.push("script");
    if (reqCitations && !s.citation.trim()) blockers.push("citation");
    const projection = cachedCustomLookProjection(preset, ctx);
    const defaultLook = preset?.default_look_id ? cachedLook(preset.default_look_id, ctx) : null;
    if (!preset) blockers.push("character");
    else if (!lookVoiceId(preset, defaultLook)) blockers.push("preset voice");
    if (projection.error) blockers.push("locked look reference set");
    else if (projection.preset && s.video_mode === "ref2va" && !projection.preset.ref_images.length) blockers.push("reference set");
    if (s.video_mode === "recast" && !s.source_video) blockers.push("source clip");
    if (s.video_mode === "recast" && (s.video_provider ?? "minimax") !== "minimax" && (s.video_model ?? "") !== "act_two") {
      blockers.push("recast requires MiniMax H3 or Runway Act-Two");
    } else if (s.video_mode === "recast" && (s.video_provider ?? "minimax") === "minimax" && projection.preset) {
      const reason = recastReferenceLimitReason(projection.preset.ref_images.length);
      if (reason) blockers.push(reason);
    }
  } else {
    if (reqCitations && !s.citation.trim()) blockers.push("citation");
    blockers.push(...templateState.blockers);
  }
  const ready = blockers.length === 0;
  let state: SlotState = "empty";
  if (s.kept_job_id) state = "kept";
  else if (videos.some((j) => ACTIVE_STATUSES.includes(j.status))) state = "rendering";
  else if (videos.some((j) => j.status === "succeeded" && j.verdict !== "killed")) state = "review";
  else if (voice && voice.status !== "failed" && voice.status !== "canceled") state = "voice";
  else if (ready) state = "ready";
  const spend = ctx?.spendBySlotId?.get(s.id) ?? slotSpendEvidence(jobs);
  return { preset, jobs, voices, videos, voice, video, templateState, blockers, ready, state, spend };
}

function slotViewInternal(s: any, ctx?: SlotEvalContext) {
  const { preset, jobs, videos, voice, video, templateState, blockers, ready, state, spend } = evaluateSlotCore(s, ctx);
  return {
    id: s.id,
    position: s.position,
    preset_id: s.preset_id,
    preset: preset ? presetView(preset) : null,
    script: s.script,
    citation: s.citation,
    notes: s.notes,
    video_mode: s.video_mode,
    video_provider: (s.video_provider ?? "minimax") as ProviderId,
    video_model: String(s.video_model ?? "MiniMax-H3"),
    source_video: s.source_video,
    source_video_url: s.source_video && fs.existsSync(s.source_video) ? url(s.source_video) : null,
    // §5 template columns (I04b): read from the real slot row, Custom is motion_preset_id NULL.
    motion_preset_id: s.motion_preset_id ?? null,
    motion_preset_version: s.motion_preset_version ?? null,
    look_revision_id: s.look_revision_id ?? null,
    template: templateState.template,
    shot_fields: parsedShotFields(s),
    dop_optics: s.dop_optics_json ? json<DopOpticsDto | null>(s.dop_optics_json, null) : null,
    element_revision_ids: s.element_revision_ids_json ? json<string[]>(s.element_revision_ids_json, []) : [],
    duration_mode: s.duration_mode ?? "auto",
    requested_duration: s.requested_duration ?? null,
    requested_aspect: s.requested_aspect ?? "9:16",
    resolution_policy: s.resolution_policy ?? "preview_first",
    target_resolution: s.target_resolution ?? "2K",
    characters: [...s.script].length,
    ready,
    blockers,
    state,
    voice_job: voice ? publicJob(voice) : null,
    video_job: video ? publicJob(video) : null,
    waiting_videos: waitingTemplateVideos(videos),
    kept_job_id: s.kept_job_id,
    takes: jobs.map(publicJob),
    // §5.1/§8.3: confirmed ledger charges only; reserved and legacy-unverified exposure ride
    // in their own labelled fields instead of being folded into "spent".
    spent_usd: spend.confirmedUsd,
    reserved_usd: spend.reservedUsd,
    legacy_usd: spend.legacyUsd,
  };
}

export function slotView(s: any) {
  return slotViewInternal(s);
}

export function getEpisode(id: string) {
  const e = getDb().prepare("SELECT * FROM episodes WHERE id = ?").get(id) as any;
  if (!e) return null;
  const show = e.show_id ? getShow(e.show_id) : null;
  const slotRows = getDb().prepare("SELECT * FROM slots WHERE episode_id = ? ORDER BY position").all(id) as any[];
  const { jobsBySlotId, spendBySlotId } = batchLoadSlotJobsAndSpend(slotRows.map((s) => s.id));
  const ctx = makeSlotEvalContext({
    requireCitations: e.require_citations !== 0,
    jobsBySlotId,
    spendBySlotId,
  });
  const slots = slotRows.map((s) => slotViewInternal(s, ctx));
  const kept = slots.filter((s) => s.state === "kept").length;
  const spent = slots.reduce((a, s) => a + s.spent_usd, 0);
  const reserved = slots.reduce((a, s) => a + s.reserved_usd, 0);
  const legacy = slots.reduce((a, s) => a + s.legacy_usd, 0);
  return {
    ...e,
    show_id: e.show_id ?? null,
    show_name: show?.name ?? null,
    show_format: show?.format ?? null,
    require_citations: e.require_citations !== 0,
    slots,
    progress: { kept, total: slots.length, pct: slots.length ? kept / slots.length : 0, byState: countBy(slots.map((s) => s.state)) },
    spent_usd: +spent.toFixed(4),
    reserved_usd: +reserved.toFixed(4),
    legacy_usd: +legacy.toFixed(4),
    cost_per_kept_usd: kept ? +(spent / kept).toFixed(4) : null,
  };
}

function countBy(xs: string[]) {
  return xs.reduce<Record<string, number>>((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {});
}

export function listEpisodes(opts: { show_id?: string | null } = {}) {
  const d = getDb();
  const episodes = opts.show_id
    ? (d.prepare("SELECT * FROM episodes WHERE show_id = ? ORDER BY created_at DESC").all(opts.show_id) as any[])
    : (d.prepare("SELECT * FROM episodes ORDER BY created_at DESC").all() as any[]);
  if (!episodes.length) return [];

  const showsById = new Map<string, ReturnType<typeof getShow>>();
  for (const ep of episodes) {
    if (ep.show_id && !showsById.has(ep.show_id)) {
      showsById.set(ep.show_id, getShow(ep.show_id));
    }
  }

  const epIds = episodes.map((e) => e.id as string);
  const allSlotRows: any[] = [];
  const CHUNK = 500;
  for (let i = 0; i < epIds.length; i += CHUNK) {
    const slice = epIds.slice(i, i + CHUNK);
    const ph = slice.map(() => "?").join(",");
    allSlotRows.push(
      ...(d.prepare(`SELECT * FROM slots WHERE episode_id IN (${ph}) ORDER BY position`).all(...slice) as any[]),
    );
  }

  const slotsByEpisode = new Map<string, any[]>();
  for (const epId of epIds) slotsByEpisode.set(epId, []);
  for (const s of allSlotRows) slotsByEpisode.get(s.episode_id)?.push(s);

  const { jobsBySlotId, spendBySlotId } = batchLoadSlotJobsAndSpend(allSlotRows.map((s) => s.id));
  const sharedPresets = new Map<string, Preset | null>();
  const sharedLooks = new Map<string, CharacterLookRow | null>();
  const sharedProjections = new Map<string, { preset: Preset | null; look: LookSnapshot | null; error: string | null }>();

  return episodes.map((e) => {
    const show = e.show_id ? (showsById.get(e.show_id) ?? null) : null;
    const requireCitations = e.require_citations !== 0;
    const ctx = makeSlotEvalContext({
      requireCitations,
      jobsBySlotId,
      spendBySlotId,
      sharedPresets,
      sharedLooks,
      sharedProjections,
    });
    const epSlots = slotsByEpisode.get(e.id) ?? [];
    const evals = epSlots.map((s) => evaluateSlotCore(s, ctx));
    const kept = evals.filter((ev) => ev.state === "kept").length;
    const spent = evals.reduce((a, ev) => a + ev.spend.confirmedUsd, 0);
    const reserved = evals.reduce((a, ev) => a + ev.spend.reservedUsd, 0);
    const legacy = evals.reduce((a, ev) => a + ev.spend.legacyUsd, 0);
    return {
      id: e.id,
      title: e.title,
      air_date: e.air_date,
      show_id: e.show_id ?? null,
      show_name: show?.name ?? null,
      show_format: show?.format ?? null,
      require_citations: requireCitations,
      progress: {
        kept,
        total: evals.length,
        pct: evals.length ? kept / evals.length : 0,
        byState: countBy(evals.map((ev) => ev.state)),
      },
      spent_usd: +spent.toFixed(4),
      reserved_usd: +reserved.toFixed(4),
      legacy_usd: +legacy.toFixed(4),
      created_at: e.created_at,
    };
  });
}

export function updateEpisode(id: string, patch: { title?: string; air_date?: string | null; show_id?: string | null; require_citations?: boolean }) {
  const e = getDb().prepare("SELECT * FROM episodes WHERE id = ?").get(id) as any;
  if (!e) throw new PlanError("No such episode");
  const nextShowId = patch.show_id === undefined ? (e.show_id ?? null) : (patch.show_id?.trim() || null);
  if (nextShowId && !getShow(nextShowId)) throw new PlanError(`No show ${nextShowId}.`);
  const nextReqCitations = patch.require_citations === undefined ? (e.require_citations ?? 1) : (patch.require_citations ? 1 : 0);
  getDb()
    .prepare("UPDATE episodes SET title = ?, air_date = ?, show_id = ?, require_citations = ?, updated_at = ? WHERE id = ?")
    .run(patch.title?.trim() || e.title, patch.air_date === undefined ? e.air_date : patch.air_date, nextShowId, nextReqCitations, now(), id);
}

export function deleteEpisode(id: string) {
  getDb().prepare("DELETE FROM episodes WHERE id = ?").run(id);
}

// ---------------------------------------------------------------- per-slot flow

function loadSlot(slotId: string) {
  const s = getDb().prepare("SELECT * FROM slots WHERE id = ?").get(slotId) as any;
  if (!s) throw new PlanError("No such slot");
  return s;
}

// (requireReadySnapshot below validates the captured action, never the live slot.)

/**
 * One immutable snapshot of everything a slot action may use (§3.1/I04b). Captured
 * synchronously before the first await; later slot/default-look edits cannot change a voice or
 * video job constructed from it. `template` is null for Custom/migrated slots.
 */
export type SlotSnapshot = {
  row: any;
  slotId: string;
  episodeId: string;
  position: number;
  preset: Preset | null;
  look: CharacterLookRow | null;
  /** Look whose inherited voice defaults apply (template look, or the character default for Custom). */
  voiceLook: CharacterLookRow | null;
  /** Locked default used by a Custom action, captured before any asynchronous work. */
  customLook: LookSnapshot | null;
  customLookError: string | null;
  template: { id: string; version: number; meta: ReturnType<typeof getMotionPreset> } | null;
  shotFields: SlotTemplateFields;
  optics: DopOpticsDto | undefined;
  elementRevisionIds: string[];
  requireCitations: boolean;
  script: string;
  citation: string;
  notes: string;
  videoMode: "ref2va" | "recast";
  videoProvider: ProviderId;
  videoModel: string;
  sourceVideo: string | null;
  voiceJobId: string | null;
  durationMode: "auto" | "explicit";
  requestedDuration: number | null;
  aspect: AspectRatio;
  resolutionPolicy: "preview_first" | "direct_2k";
  targetResolution: Resolution;
};

function isExternalSlotVideo(provider?: string | null, model?: string | null): boolean {
  if (!provider) return false;
  if (provider !== "minimax") return true;
  return Boolean(model && model !== "MiniMax-H3");
}

function captureSlotSnapshot(slotId: string): SlotSnapshot {
  const row = loadSlot(slotId);
  const originalPreset = row.preset_id ? getPreset(row.preset_id) : null;
  const projection = row.motion_preset_id ? { preset: originalPreset, look: null, error: null } : customLookProjection(originalPreset);
  const preset = projection.preset;
  const look = row.motion_preset_id && row.look_revision_id ? getLook(row.look_revision_id) : null;
  const defaultLook = preset?.default_look_id ? getLook(preset.default_look_id) : null;
  const voiceLook = look ?? defaultLook;
  let template: SlotSnapshot["template"] = null;
  if (row.motion_preset_id) {
    try {
      const meta = getMotionPreset(row.motion_preset_id, row.motion_preset_version ?? undefined);
      template = { id: meta.id, version: meta.version, meta };
    } catch {
      template = null;
    }
  }
  return {
    row,
    slotId: row.id,
    episodeId: row.episode_id,
    position: row.position,
    preset,
    look,
    voiceLook,
    customLook: projection.look,
    customLookError: projection.error,
    template,
    shotFields: parsedShotFields(row) ?? {},
    optics: row.dop_optics_json ? normalizeDopOptics(json<unknown>(row.dop_optics_json, null), template?.id) : undefined,
    elementRevisionIds: row.element_revision_ids_json ? json<string[]>(row.element_revision_ids_json, []) : [],
    requireCitations: episodeRequiresCitations(row.episode_id),
    script: String(row.script ?? ""),
    citation: String(row.citation ?? ""),
    notes: String(row.notes ?? ""),
    videoMode: row.video_mode === "recast" ? "recast" : "ref2va",
    videoProvider: (row.video_provider ?? "minimax") as ProviderId,
    videoModel: String(row.video_model ?? "MiniMax-H3"),
    sourceVideo: row.source_video ?? null,
    voiceJobId: row.voice_job_id ?? null,
    durationMode: row.duration_mode === "explicit" ? "explicit" : "auto",
    requestedDuration: row.requested_duration ?? null,
    aspect: (ASPECT_RATIOS.includes(row.requested_aspect) ? row.requested_aspect : "9:16") as AspectRatio,
    resolutionPolicy: row.resolution_policy === "direct_2k" ? "direct_2k" : "preview_first",
    targetResolution: row.target_resolution === "768P" ? "768P" : "2K",
  };
}

export type SlotRunOptions = {
  resolution?: Resolution;
  modelTier?: ModelTier;
  source: Meta["source"];
  /** Reviewed TemplateRequest from the Episode form (Video-only). Metadata is pinned below. */
  template?: MotionTemplateRequestDto;
  quoteId?: string | null;
  voiceQuoteId?: string | null;
  videoQuoteId?: string | null;
  customReviewQuoteId?: string | null;
  idempotencyKey?: string | null;
  /** Internal batch fence, checked at the existing voice admission boundary. */
  beforeAdmission?: () => void;
};

/** Identity of the saved inputs used by the Run flow, excluding mutable job pointers. */
export function slotRunFingerprint(slotId: string): string {
  const snap = captureSlotSnapshot(slotId);
  const { row: _row, voiceJobId: _voiceJobId, ...inputs } = snap;
  return semanticSha256({ inputs, videoRate: MINIMAX_H3_RATE_V1 });
}

function actionError(e: unknown): { message: string; code?: string; fields?: string[] } {
  const err = e as { message?: unknown; code?: unknown; fields?: unknown };
  return {
    message: typeof err?.message === "string" ? err.message : String(e),
    ...(typeof err?.code === "string" ? { code: err.code } : {}),
    ...(Array.isArray(err?.fields) ? { fields: err.fields.filter((f): f is string => typeof f === "string") } : {}),
  };
}

/** Request-level controls an explicit slot action carries alongside the merged snapshot. */
type SlotActionOverrides = {
  audioReference: { jobId: string } | { path: string } | null;
  deliverySoundtrack: "h3" | "voice" | null;
  label: string | null;
  /** Quote-only operator assumption (§6/§8.2); rides the request, never the slot. */
  expectedKeepRate: number | null;
};

const NO_ACTION_OVERRIDES: SlotActionOverrides = { audioReference: null, deliverySoundtrack: null, label: null, expectedKeepRate: null };

/**
 * Resolve ONE validated effective action snapshot from the saved row plus a caller's reviewed
 * TemplateRequest overrides (§3.1/§6; HTTP/MCP parity). Explicit values win; omitted common
 * fields inherit the saved values (template fields merge per key, never a wholesale swap),
 * the slot template's declared field rules/caps are re-applied, and a look override must be a
 * locked, non-archived, same-character revision. Everything an action needs is decided here,
 * synchronously, BEFORE the first await/TTS: the free estimate, the voice take, the video
 * request, the frozen voice/look/context and the stored partial-retry base all read this one
 * snapshot, so an explicit script/look/field can no longer pair an old voice with a new video
 * line/look, and a known-invalid or cross-character override costs nothing. The saved slot is
 * never mutated because an action overrides it.
 */
function applySlotActionOverrides(
  captured: SlotSnapshot,
  raw: MotionTemplateRequestDto | undefined,
  step: "voice" | "video" | "run" | "estimate",
): { snap: SlotSnapshot; overrides: SlotActionOverrides } {
  const overrides: SlotActionOverrides = { ...NO_ACTION_OVERRIDES };
  if (raw === undefined || raw === null) return { snap: { ...captured, script: normalizeScript(captured.script) }, overrides };
  if (!isPlainObject(raw)) throw new PlanError("A reviewed template request is required for this action.");
  if (!captured.template) throw new PlanError("This slot has no camera template; a template body cannot be applied to its Custom lane.");
  if (raw.episodeId && raw.episodeId !== captured.episodeId) throw new PlanError("The reviewed request belongs to a different episode.");
  if (raw.slotId && raw.slotId !== captured.slotId) throw new PlanError("The reviewed request belongs to a different slot.");
  if (raw.motionPreset && (raw.motionPreset.id !== captured.template.id || raw.motionPreset.version !== captured.template.version)) {
    throw new PlanError("The reviewed request no longer matches this slot's camera template; review and save it again.");
  }

  const snap: SlotSnapshot = { ...captured, script: normalizeScript(captured.script) };

  // ---- look override: locked, non-archived, same-character only (resolveLookSnapshot is the
  // same boundary paid submissions use). The override look also carries the voice defaults.
  if (raw.lookRevisionId !== undefined && raw.lookRevisionId !== null) {
    const lookId = typeof raw.lookRevisionId === "string" ? raw.lookRevisionId.trim() : "";
    if (!lookId) throw new PlanError("lookRevisionId must be a locked look id or omitted.");
    if (lookId !== captured.look?.id) {
      const resolved = resolveLookSnapshot({ lookRevisionId: lookId });
      if (captured.preset && resolved.characterId !== captured.preset.id) {
        throw new PlanError(`Look "${resolved.displayName}" belongs to another character; a template action cannot switch characters silently.`);
      }
      const look = getLook(resolved.lookRevisionId);
      if (!look) throw new PlanError(`Look revision ${resolved.lookRevisionId} is no longer readable.`);
      snap.look = look;
      snap.voiceLook = look;
    }
  }

  // ---- script override: normalized once; the TTS text and the frozen video line stay identical.
  if (raw.script !== undefined && raw.script !== null) {
    if (typeof raw.script !== "string") throw new TemplateRequestError("script must be a string.", ["script"]);
    snap.script = normalizeScript(raw.script);
  }
  if ([...snap.script].length > FIELD_LIMITS.script) {
    throw new TemplateRequestError(`Script is over the ${FIELD_LIMITS.script} code-point limit.`, ["script"]);
  }

  // ---- template fields: per-key merge over the saved fields, then the template's declared
  // field set, caps and foreground coupling re-validate the merged result.
  let fields: Record<string, unknown> = { ...captured.shotFields };
  if (raw.fields !== undefined && raw.fields !== null) {
    if (!isPlainObject(raw.fields)) throw new TemplateRequestError("Template fields must be an object of declared template fields.", ["fields"]);
    fields = { ...fields, ...raw.fields };
  }
  snap.shotFields = shotFieldsFor(fields, captured.template.meta);
  if (raw.optics !== undefined) {
    snap.optics = normalizeDopOptics(raw.optics, captured.template.id);
  }
  if (raw.elementRevisionIds !== undefined) {
    snap.elementRevisionIds = validateLockedElementRevisionIds(Array.isArray(raw.elementRevisionIds) ? raw.elementRevisionIds : []);
  }

  // ---- duration / aspect / resolution: same rules as the saved-slot editor (§3.1).
  if (raw.duration !== undefined) {
    if (raw.duration === "auto") {
      snap.durationMode = "auto";
      snap.requestedDuration = null;
    } else {
      if (typeof raw.duration !== "number" || !Number.isInteger(raw.duration) || raw.duration < 4 || raw.duration > 15) {
        throw new TemplateRequestError("duration must be \"auto\" or a whole number of seconds from 4 to 15.", ["duration"]);
      }
      snap.durationMode = "explicit";
      snap.requestedDuration = raw.duration;
    }
  }
  if (raw.aspect != null) {
    if (!ASPECT_RATIOS.includes(raw.aspect)) throw new TemplateRequestError(`aspect must be one concrete ratio of ${ASPECT_RATIOS.join(", ")}.`, ["aspect"]);
    snap.aspect = raw.aspect;
  }
  if (raw.resolutionPolicy != null) {
    if (raw.resolutionPolicy !== "preview_first" && raw.resolutionPolicy !== "direct_2k") {
      throw new TemplateRequestError("resolutionPolicy must be preview_first or direct_2k.", ["resolutionPolicy"]);
    }
    snap.resolutionPolicy = raw.resolutionPolicy;
  }
  if (raw.targetResolution != null) {
    if (raw.targetResolution !== "768P" && raw.targetResolution !== "2K") throw new TemplateRequestError("targetResolution must be 768P or 2K.", ["targetResolution"]);
    snap.targetResolution = raw.targetResolution;
  }
  if (snap.targetResolution === "768P" && snap.resolutionPolicy === "direct_2k") {
    throw new TemplateRequestError("A 768P-only target requires preview_first; direct_2k finishes at 2K.", ["targetResolution", "resolutionPolicy"]);
  }
  if (snap.resolutionPolicy === "direct_2k" && snap.targetResolution !== "2K") {
    throw new TemplateRequestError("Direct submission requires the 2K target.", ["targetResolution"]);
  }

  // ---- quote-only operator assumption: validated here so a bad value fails before any price
  // or TTS; it rides the request/stored base only and is never persisted on the slot.
  if (raw.expectedKeepRate !== undefined && raw.expectedKeepRate !== null) {
    const k = raw.expectedKeepRate;
    if (typeof k !== "number" || !Number.isFinite(k) || k <= 0 || k > 1) throw new PlanError("expectedKeepRate must be a number in (0, 1].");
    overrides.expectedKeepRate = k;
  }
  if (raw.label != null) overrides.label = String(raw.label);
  if (raw.deliverySoundtrack != null) {
    if (raw.deliverySoundtrack !== "h3" && raw.deliverySoundtrack !== "voice") {
      throw new TemplateRequestError("deliverySoundtrack must be h3 or voice.", ["deliverySoundtrack"]);
    }
    overrides.deliverySoundtrack = raw.deliverySoundtrack;
  }

  // ---- reference audio policy (§3.1): a Run generates ONE new voice take, so an explicit
  // existing-audio override would leave that paid TTS unused while the video attaches another
  // file. Reject it before any paid work with the video-step instruction; the video step keeps
  // free reuse of an existing take with no new TTS.
  if (raw.audioReference != null) {
    if (step !== "video") {
      throw new PlanError(
        `The ${step === "estimate" ? "estimate prices" : `${step} step generates`} one new voice take; an explicit audio_reference would leave it unused. ` +
          "Attach an existing take with the video step instead — it reuses that audio with no new TTS.",
      );
    }
    const a = raw.audioReference as unknown as Record<string, unknown>;
    if (!isPlainObject(a) || Object.keys(a).length !== 1 || (typeof a.jobId !== "string") === (typeof a.path !== "string")) {
      throw new TemplateRequestError("audioReference must carry exactly one of jobId or path.", ["audioReference"]);
    }
    overrides.audioReference = typeof a.jobId === "string" ? { jobId: a.jobId } : { path: assertPathInsideWorkspace(a.path as string) };
  }

  return { snap, overrides };
}

function frozenVoiceForSnapshot(snap: SlotSnapshot): FrozenVoiceResolution {
  if (!snap.preset) throw new PlanError("Choose a character before generating this slot's voice.");
  const resolved = resolveLookVoice({
    voiceConfig: snap.voiceLook?.voiceConfig ?? null,
    characterVoiceId: snap.preset.voice_id,
    characterSettingsByModel: snap.preset.voice_settings_by_model,
  });
  if (!resolved.voiceId) throw new PlanError(`Character "${snap.preset.name}" has no ElevenLabs voice yet.`);
  return {
    voiceId: resolved.voiceId,
    presetName: snap.preset.name,
    characterId: snap.preset.id,
    lookRevisionId: snap.voiceLook?.id ?? null,
    settingsByModel: resolved.settingsByModel,
  };
}

function snapshotBlockers(snap: SlotSnapshot): string[] {
  const blockers: string[] = [];
  if (snap.requireCitations && !snap.citation.trim()) blockers.push("citation");
  if (snap.template) {
    if (snap.videoMode === "recast") blockers.push("video mode (recast)");
    if (snap.template.meta.requiresCharacter && !snap.preset) blockers.push("character");
    if (snap.look) {
      if (snap.look.state !== "locked") blockers.push("locked look");
      if (snap.preset && snap.look.characterId !== snap.preset.id) blockers.push("matching locked look");
    } else if (snap.template.meta.requiresCharacter) {
      blockers.push("locked look");
    }
    if (snap.preset && snap.script.trim() && !lookVoiceId(snap.preset, snap.look)) blockers.push("look voice");
  } else {
    if (!snap.script.trim()) blockers.push("script");
    if (!snap.preset) blockers.push("character");
    else if (!lookVoiceId(snap.preset, snap.voiceLook)) blockers.push("preset voice");
    if (snap.customLookError) blockers.push("locked look reference set");
    else if (snap.preset && snap.videoMode === "ref2va" && !snap.preset.ref_images.length) blockers.push("reference set");
    if (snap.videoMode === "recast" && !snap.sourceVideo) blockers.push("source clip");
    if (snap.videoMode === "recast" && isExternalSlotVideo(snap.videoProvider, snap.videoModel) && snap.videoModel !== "act_two") {
      blockers.push("recast requires MiniMax H3 or Runway Act-Two");
    } else if (snap.videoMode === "recast" && !isExternalSlotVideo(snap.videoProvider, snap.videoModel) && snap.preset) {
      const reason = recastReferenceLimitReason(snap.preset.ref_images.length);
      if (reason) blockers.push(reason);
    }
  }
  return blockers;
}

/** Validate the captured action, never the live slot/look/character that may have changed. */
function requireReadySnapshot(snap: SlotSnapshot): void {
  const blockers = snapshotBlockers(snap);
  if (blockers.length) {
    throw new PlanError(
      `Slot ${snap.position} isn't ready — missing ${blockers.join(", ")}.${blockers.includes("citation") ? " Every story needs its source citation." : ""}`,
    );
  }
}

function voiceInputForSnapshot(snap: SlotSnapshot, modelTier: ModelTier | undefined) {
  const text = snap.script.trim();
  if (!text) throw new PlanError("Add the slot script before generating its voice.");
  if (!snap.preset) throw new PlanError("Choose a character before generating this slot's voice.");
  const tier = modelTier ?? "fast";
  const frozen = frozenVoiceForSnapshot(snap);
  if (snap.look) {
    return { text: snap.script, lookRevisionId: snap.look.id, preset: snap.preset.name, modelTier: tier, frozen };
  }
  if (snap.template) throw new PlanError(`${snap.template.meta.name} needs a locked character look before it can carry a voice.`);
  return { text: snap.script, preset: snap.preset.name, modelTier: tier, frozen };
}

function requireVoiceSnapshot(snap: SlotSnapshot) {
  requireReadySnapshot(snap);
  if (!snap.script.trim()) throw new PlanError("Add the slot script before generating its voice.");
  try {
    frozenVoiceForSnapshot(snap);
  } catch (e) {
    throw new PlanError((e as Error).message);
  }
}

function slotPromptForSnapshot(snap: SlotSnapshot, preset: Preset): string {
  const n = preset.ref_images.length;
  return [
    snap.notes.trim() || "Medium shot at the news desk, speaking straight to camera.",
    `Character: ${preset.name}${preset.role ? ` (${preset.role})` : ""} — images 1–${n} are their locked reference set; keep the identity exactly.${preset.look_prompt ? " " + preset.look_prompt : ""}`,
    ...(snap.customLook?.continuityNotes ? [`Character notes: ${snap.customLook.continuityNotes}`] : []),
    `Line: "${snap.script.trim()}"`,
  ].join("\n");
}

function customMappingPrompt(snap: SlotSnapshot, preset: Preset): string {
  const mapping = `${snap.notes.trim() || "Replace the on-screen presenter"} → ${preset.name} (images).`;
  return [mapping, snap.customLook?.visualLook, snap.customLook?.continuityNotes].filter(Boolean).join("\n");
}

function templateBaseFromSnapshot(snap: SlotSnapshot): MotionTemplateRequestDto {
  if (!snap.template) throw new PlanError("This slot has no camera template.");
  if (snap.template.meta.requiresCharacter && !snap.look) throw new PlanError(`${snap.template.meta.name} needs a locked character look.`);
  const script = snap.script.trim();
  const duration = snap.durationMode === "auto" ? "auto" : snap.requestedDuration;
  if (duration == null) throw new PlanError("Choose an explicit duration from 4 to 15 seconds or match the voice.");
  if (duration === "auto" && !script) throw new PlanError('"Match voice" needs a voice take; pick an explicit duration instead.');
  return {
    motionPreset: { id: snap.template.id, version: snap.template.version },
    ...(snap.look ? { lookRevisionId: snap.look.id } : {}),
    fields: snap.shotFields,
    ...(snap.optics ? { optics: snap.optics } : {}),
    ...(snap.elementRevisionIds.length ? { elementRevisionIds: snap.elementRevisionIds } : {}),
    ...(script ? { script } : {}),
    duration,
    aspect: snap.aspect,
    resolutionPolicy: snap.resolutionPolicy,
    targetResolution: snap.targetResolution,
    deliverySoundtrack: script ? "voice" : "h3",
    episodeId: snap.episodeId,
    slotId: snap.slotId,
    label: `#${snap.position} ${snap.preset?.name ?? snap.template.meta.name}`,
  };
}

/**
 * The final reviewed TemplateRequest for an already-effective snapshot: reference audio
 * defaults to the action's voice job unless the caller explicitly attached an existing take
 * (video step only), the delivery soundtrack follows it, and the quote-only keep-rate/label
 * ride along without ever touching the saved slot.
 */
function templateRequestFromSnapshot(
  snap: SlotSnapshot,
  voiceJobId: string | null,
  overrides: SlotActionOverrides = NO_ACTION_OVERRIDES,
): MotionTemplateRequestDto {
  const base = templateBaseFromSnapshot(snap);
  const script = typeof base.script === "string" ? base.script.trim() : "";
  const audioReference = overrides.audioReference ?? (voiceJobId && script ? { jobId: voiceJobId } : null);
  if (script && !audioReference) throw new PlanError("Generate the slot's voice first (or run the full flow).");
  if (!script && audioReference) throw new PlanError("A voice reference needs a nonempty script.");
  if (audioReference && !snap.look) throw new PlanError("A no-character desk overview is text-only — it cannot carry speech or audio.");
  if (overrides.deliverySoundtrack === "voice" && !audioReference) {
    throw new PlanError('deliverySoundtrack "voice" requires an audio reference.');
  }
  return {
    ...base,
    ...(audioReference ? { audioReference, deliverySoundtrack: "voice" as const } : { deliverySoundtrack: "h3" as const }),
    label: overrides.label ?? base.label,
    ...(overrides.deliverySoundtrack ? { deliverySoundtrack: overrides.deliverySoundtrack } : {}),
    ...(overrides.expectedKeepRate != null ? { expectedKeepRate: overrides.expectedKeepRate } : {}),
  };
}

/** The immutable locked look + character identity captured for this action (no live reread). */
function lookSnapshotFor(snap: SlotSnapshot): LookSnapshot | null {
  if (!snap.look) return null;
  return {
    lookRevisionId: snap.look.id,
    characterId: snap.look.characterId,
    characterDisplayName: snap.preset?.name ?? "",
    lookKey: snap.look.lookKey,
    revision: snap.look.revision,
    displayName: snap.look.displayName,
    continuityNotes: snap.look.continuityNotes,
    visualLook: snap.look.visualLook,
    voiceConfig: snap.look.voiceConfig,
    assets: [...snap.look.orderedAssets].sort((a, b) => a.ordinal - b.ordinal),
    lockedAt: snap.look.lockedAt ?? snap.look.updatedAt,
  };
}

// ---------------------------------------------------------------- frozen Custom video base (I04c)
//
// A Custom Run (raw ref2va or Recast) must be able to finish its video after a lost response or
// a pre-video rejection without rereading the slot/preset/files. The base is built from the
// capture and content-addressed managed bytes BEFORE the voice is submitted; the admitted voice
// job carries it, so a same-key retry replays that one voice and submits only the missing video.

export type FrozenCustomMedia = {
  sha256: string;
  relativePath: string;
  bytes: number;
  path: string;
  displayName: string;
  role: "reference_image" | "reference_video";
  ordinal: number;
};

export type FrozenCustomVideoBase = {
  kind: "custom";
  mode: "ref2va" | "recast";
  label: string;
  /** Exact reviewed ref2va prompt. */
  prompt: string;
  /** Exact reviewed Recast mapping prompt. */
  mappingPrompt: string | null;
  /** Ordered managed reference-image paths (all refs for ref2va, cast photos for recast). */
  referenceImages: string[];
  /** Audit record of the ordered content-addressed inputs actually snapshotted. */
  referenceMedia: FrozenCustomMedia[];
  cast: { path: string; name?: string }[];
  sourceVideo: string | null;
  sourceMedia: FrozenCustomMedia | null;
  resolution: Resolution;
  aspect: "9:16";
  duration: "auto";
  character: { id: string; name: string; role: string | null; lookPrompt: string | null; voiceId: string | null; voiceName: string | null };
  slot: { id: string; episodeId: string; position: number; script: string; citation: string; notes: string; videoMode: "ref2va" | "recast" };
  videoProvider?: ProviderId;
  videoModel?: string;
  /** Optional for compatibility with bases frozen before versioned Custom looks. */
  lookSnapshot?: LookSnapshot | null;
};

async function freezeCustomMedia(file: string, role: FrozenCustomMedia["role"], ordinal: number): Promise<FrozenCustomMedia> {
  const snapshot = await snapshotAsset(file);
  const expected = role === "reference_video" ? "video" : "image";
  if (snapshot.mediaKind !== expected) throw new PlanError(`${path.basename(file)} is a ${snapshot.mediaKind} file, expected ${expected}.`);
  return {
    sha256: snapshot.sha256,
    relativePath: snapshot.relativePath,
    bytes: snapshot.bytes,
    path: snapshot.path,
    displayName: path.basename(file),
    role,
    ordinal,
  };
}

/** Freeze a NEW Custom Run's complete raw video intent before the voice is submitted. */
async function freezeCustomVideoBase(snap: SlotSnapshot, opts: SlotRunOptions): Promise<FrozenCustomVideoBase> {
  const preset = snap.preset;
  if (!preset) throw new PlanError("Choose a character before generating this slot's video.");
  const character = {
    id: preset.id,
    name: preset.name,
    role: preset.role,
    lookPrompt: preset.look_prompt,
    voiceId: preset.voice_id,
    voiceName: preset.voice_name,
  };
  const slot = {
    id: snap.slotId,
    episodeId: snap.episodeId,
    position: snap.position,
    script: snap.script,
    citation: snap.citation,
    notes: snap.notes,
    videoMode: snap.videoMode,
  };
  const resolution: Resolution = opts.resolution ?? "768P";

  if (snap.videoMode === "recast") {
    if (!snap.sourceVideo) throw new PlanError("Upload the clip to recast before generating this slot.");
    if (isExternalSlotVideo(snap.videoProvider, snap.videoModel) && snap.videoModel !== "act_two") {
      throw new PlanError("Recast requires MiniMax H3 or Runway Act-Two.");
    }
    const limitReason = !isExternalSlotVideo(snap.videoProvider, snap.videoModel) ? recastReferenceLimitReason(preset.ref_images.length) : null;
    if (limitReason) throw new PlanError(limitReason);
    const sourceMedia = await freezeCustomMedia(snap.sourceVideo, "reference_video", 1);
    const cast: { path: string; name?: string }[] = [];
    const referenceMedia: FrozenCustomMedia[] = [];
    for (const [i, file] of preset.ref_images.entries()) {
      const media = await freezeCustomMedia(file, "reference_image", i + 1);
      if (snap.customLook && media.sha256 !== snap.customLook.assets[i].assetSha256) throw new PlanError("A locked look reference has changed; repair the managed asset before submitting.");
      referenceMedia.push(media);
      cast.push({ path: media.path, name: preset.name });
    }
    const mappingPrompt = customMappingPrompt(snap, preset);
    return {
      kind: "custom",
      mode: "recast",
      label: `#${snap.position} ${preset.name}`,
      prompt: mappingPrompt,
      mappingPrompt,
      referenceImages: cast.map((c) => c.path),
      referenceMedia,
      cast,
      sourceVideo: sourceMedia.path,
      sourceMedia,
      resolution,
      aspect: "9:16",
      duration: "auto",
      character,
      slot,
      ...(isExternalSlotVideo(snap.videoProvider, snap.videoModel) ? { videoProvider: snap.videoProvider, videoModel: snap.videoModel } : {}),
      lookSnapshot: snap.customLook,
    };
  }

  const referenceMedia: FrozenCustomMedia[] = [];
  for (const [i, file] of preset.ref_images.entries()) {
    const media = await freezeCustomMedia(file, "reference_image", i + 1);
    if (snap.customLook && media.sha256 !== snap.customLook.assets[i].assetSha256) throw new PlanError("A locked look reference has changed; repair the managed asset before submitting.");
    referenceMedia.push(media);
  }
  return {
    kind: "custom",
    mode: "ref2va",
    label: `#${snap.position} ${preset.name}`,
    prompt: slotPromptForSnapshot(snap, preset),
    mappingPrompt: null,
    referenceImages: referenceMedia.map((m) => m.path),
    referenceMedia,
    cast: [],
    sourceVideo: null,
    sourceMedia: null,
    resolution,
    aspect: "9:16",
    duration: "auto",
    character,
    slot,
    ...(isExternalSlotVideo(snap.videoProvider, snap.videoModel) ? { videoProvider: snap.videoProvider, videoModel: snap.videoModel } : {}),
    lookSnapshot: snap.customLook,
  };
}

function requireLiveSlotCitation(slotId: string): void {
  const row = getDb()
    .prepare(
      `SELECT s.citation, COALESCE(e.require_citations, 1) AS require_citations
       FROM slots s
       JOIN episodes e ON e.id = s.episode_id
       WHERE s.id = ?`,
    )
    .get(slotId) as { citation: string; require_citations: number } | undefined;
  if (!row) throw new PlanError(`No slot ${slotId}.`);
  if (row.require_citations !== 0 && (!row.citation || !row.citation.trim())) {
    throw new PlanError("Citation is required before a slot video is submitted; add the source citation first.");
  }
}

/** The frozen slot snapshot a Custom base carries (script/citation captured before TTS). */
function customBaseFrozenSlotRecord(base: FrozenCustomVideoBase): Record<string, unknown> {
  return {
    id: base.slot.id,
    episodeId: base.slot.episodeId,
    position: base.slot.position,
    presetId: base.character.id,
    script: base.slot.script,
    citation: base.slot.citation,
    notes: base.slot.notes,
    videoMode: base.slot.videoMode,
    sourceVideo: base.sourceVideo,
    ...(base.lookSnapshot ? { lookRevisionId: base.lookSnapshot.lookRevisionId, lookSnapshot: base.lookSnapshot } : {}),
  };
}

function customReviewHash(base: FrozenCustomVideoBase, action: "run" | "video", voiceJobId: string | null): string {
  return semanticSha256({ kind: "custom-slot-review-v1", base, action, voiceJobId: action === "video" ? voiceJobId : null });
}

async function customActualEstimate(base: FrozenCustomVideoBase, voiceJobId: string) {
  const scope = { episodeId: base.slot.episodeId, slotId: base.slot.id };
  return base.mode === "recast"
    ? estimateRecast({ sourceVideo: base.sourceVideo!, cast: base.cast, mappingPrompt: base.mappingPrompt!, resolution: base.resolution, audioReference: { jobId: voiceJobId } }, scope)
    : estimateGenerate({ prompt: base.prompt, mode: "ref2va", referenceImages: base.referenceImages, audioReference: { jobId: voiceJobId }, duration: "auto", resolution: base.resolution, aspect: base.aspect }, scope);
}

function snapDurationToSpec(requestedSeconds: number, durations: readonly number[] | undefined, fallback: number): number {
  if (!durations || durations.length === 0) return Math.max(1, Math.round(requestedSeconds));
  const sorted = [...durations].sort((a, b) => a - b);
  const fit = sorted.find((d) => d >= requestedSeconds);
  return fit ?? sorted[sorted.length - 1] ?? fallback;
}

async function resolveVoiceDurationForSpec(
  voiceJobId: string | null,
  durations: readonly number[] | undefined,
  fallback: number,
): Promise<{ durationS: number; provisional: boolean }> {
  const maxD = durations && durations.length > 0 ? Math.max(...durations) : fallback;
  if (!voiceJobId) return { durationS: maxD, provisional: true };
  const vj = getJob(voiceJobId);
  if (!vj || vj.status !== "succeeded") return { durationS: maxD, provisional: true };
  const out = vj.outputs.find((o) => o.kind === "audio") ?? vj.outputs[0];
  if (!out?.path || !fs.existsSync(out.path)) return { durationS: maxD, provisional: true };
  try {
    const info = await probe(out.path);
    const secs = info.durationS ? Math.ceil(info.durationS) : maxD;
    return { durationS: snapDurationToSpec(secs, durations, fallback), provisional: false };
  } catch {
    return { durationS: maxD, provisional: true };
  }
}

function buildSpecCostEstimate(spec: ReturnType<typeof resolveVideoSpec>, durationS: number, extraNotes: string[] = []): CostEstimate {
  const totalMicroUsd = spec.perSecondMicroUsd * durationS;
  const rateUsd = microUsdToUsd(spec.perSecondMicroUsd);
  const totalUsd = microUsdToUsd(totalMicroUsd);
  return {
    provider: spec.provider,
    totalUsd,
    totalMicroUsd,
    lines: [
      {
        label: spec.label,
        qty: durationS,
        unit: "seconds",
        rate: rateUsd,
        usd: totalUsd,
      },
    ],
    units: { kind: "seconds", value: durationS },
    notes: [`${spec.label} list rate ($${rateUsd}/s, snapshot ${spec.rateSnapshot.version}).`, ...extraNotes],
    rateBasis: {
      provider: spec.provider as any,
      rateVersion: spec.rateSnapshot.version,
      sourceUrl: spec.rateSnapshot.sourceUrl,
      checkedAtIsoDate: spec.rateSnapshot.checkedAtIsoDate,
    },
    precisionPolicy: COST_PRECISION_POLICY,
  };
}

function customRateSnapshotFor(videoProvider?: ProviderId, videoModel?: string) {
  if (videoProvider && isExternalSlotVideo(videoProvider, videoModel)) {
    return resolveVideoSpec(videoProvider, videoModel ?? "").rateSnapshot;
  }
  return MINIMAX_H3_RATE_V1;
}

function customAdmissionGuard(snap: SlotSnapshot, quoteId: string): () => void {
  const identity = semanticSha256({ row: snap.row, preset: snap.preset, look: snap.customLook, voiceLook: snap.voiceLook });
  const expectedRate = customRateSnapshotFor(snap.videoProvider, snap.videoModel);
  return () => {
    const current = captureSlotSnapshot(snap.slotId);
    const q = getJobQuote(quoteId);
    if (identity !== semanticSha256({ row: current.row, preset: current.preset, look: current.customLook, voiceLook: current.voiceLook }) ||
        !q || !quoteIsFresh(q) || semanticSha256(q.rateSnapshot) !== semanticSha256(expectedRate)) {
      throw new AdmissionError("QUOTE_STALE", "The slot or video rate changed before admission; review a fresh estimate.", { quoteId });
    }
  };
}

async function customReviewEstimate(base: FrozenCustomVideoBase, action: "run" | "video", voiceJobId: string | null) {
  if (base.videoProvider && isExternalSlotVideo(base.videoProvider, base.videoModel)) {
    const spec = resolveVideoSpec(base.videoProvider, base.videoModel ?? "");
    if (action === "video") {
      if (!voiceJobId) throw new PlanError("Generate the slot's voice first (or run the full flow).");
      const resolved = await resolveVoiceDurationForSpec(voiceJobId, spec.durations, spec.defaultDuration);
      return {
        estimate: buildSpecCostEstimate(spec, resolved.durationS),
        provisional: resolved.provisional,
        warnings: [] as string[],
      };
    }
    const maxSeconds = spec.durations && spec.durations.length > 0 ? Math.max(...spec.durations) : spec.defaultDuration;
    return {
      estimate: buildSpecCostEstimate(spec, maxSeconds, [
        `Voice renders first and will be locally muxed via FFmpeg onto the ${spec.label} clip.`,
      ]),
      provisional: true,
      warnings: [] as string[],
    };
  }
  if (action === "video") {
    if (!voiceJobId) throw new PlanError("Generate the slot's voice first (or run the full flow).");
    const actual = await customActualEstimate(base, voiceJobId);
    return { estimate: actual.estimate, provisional: !!actual.waitsOn, warnings: actual.warnings };
  }
  if (base.mode === "recast") {
    const actual = await estimateRecast({ sourceVideo: base.sourceVideo!, cast: base.cast, mappingPrompt: base.mappingPrompt!, resolution: base.resolution });
    return { estimate: actual.estimate, provisional: false, warnings: actual.warnings };
  }
  const estimate = quoteH3Segments([{ segmentIndex: 0, outputSeconds: worstCasePendingVoiceSeconds(), imageCount: base.referenceImages.length, originalInputVideoClipsSeconds: [] }], base.resolution, "generate").estimate;
  return { estimate, provisional: true, warnings: [] as string[] };
}

async function checkCustomReview(base: FrozenCustomVideoBase, action: "run" | "video", voiceJobId: string | null, quoteId: string) {
  const q = getJobQuote(quoteId);
  const current = await customReviewEstimate(base, action, voiceJobId);
  const expectedRate = customRateSnapshotFor(base.videoProvider, base.videoModel);
  const price = (e: typeof current.estimate) => ({ provider: e.provider, totalUsd: e.totalUsd, lines: e.lines, units: e.units });
  if (!q || !quoteIsFresh(q) || q.requestHash !== customReviewHash(base, action, voiceJobId) ||
      semanticSha256(q.rateSnapshot) !== semanticSha256(expectedRate) ||
      semanticSha256(price(q.estimate)) !== semanticSha256(price(current.estimate))) {
    throw new AdmissionError("QUOTE_STALE", "The Custom video request or price changed; review a fresh estimate.", { quoteId });
  }
  return q;
}

/** Submit the one missing Custom video from its frozen base; never reread the slot or preset. */
async function submitCustomVideoFromBase(
  base: FrozenCustomVideoBase,
  voiceJobId: string,
  opts: SlotRunOptions,
  key: string | null,
  quoteId?: string | null,
  review?: { action: "run" | "video"; quoteId: string; beforeAdmission?: () => void },
): Promise<Job> {
  requireLiveSlotCitation(base.slot.id);
  const expectedRate = customRateSnapshotFor(base.videoProvider, base.videoModel);
  let reviewedCeilingMicroUsd: number | undefined;
  let reviewAdmissionGuard: (() => void) | undefined;

  if (base.videoProvider && isExternalSlotVideo(base.videoProvider, base.videoModel)) {
    if (review) {
      const reviewed = await checkCustomReview(base, review.action, voiceJobId, review.quoteId);
      reviewedCeilingMicroUsd = usdToMicroUsd(reviewed.estimate.totalUsd);
      const fingerprint = semanticSha256({ requestHash: reviewed.requestHash, rateSnapshot: reviewed.rateSnapshot, estimate: reviewed.estimate });
      reviewAdmissionGuard = () => {
        const current = getJobQuote(review.quoteId);
        if (!current || !quoteIsFresh(current) || semanticSha256({ requestHash: current.requestHash, rateSnapshot: current.rateSnapshot, estimate: current.estimate }) !== fingerprint ||
            semanticSha256(current.rateSnapshot) !== semanticSha256(expectedRate)) {
          throw new AdmissionError("QUOTE_STALE", "The Custom video review changed or expired before admission; review a fresh estimate.", { quoteId: review.quoteId });
        }
        review.beforeAdmission?.();
      };
    }
    assertKeysReady([base.videoProvider]);
    const spec = resolveVideoSpec(base.videoProvider, base.videoModel ?? "");
    const resolved = await resolveVoiceDurationForSpec(voiceJobId, spec.durations, spec.defaultDuration);
    const frozenSlot = {
      ...customBaseFrozenSlotRecord(base),
      videoProvider: base.videoProvider,
      videoModel: base.videoModel,
      ...(review ? { customReviewHash: customReviewHash(base, review.action, voiceJobId), customReviewCeilingMicroUsd: reviewedCeilingMicroUsd } : {}),
    };
    const firstFrameFallback = !spec.supportsReferenceImages && spec.supportsStartFrame ? (base.referenceImages[0] ?? null) : null;
    const job = await submitProviderVideo(
      spec.supportsActTwo
        ? {
            provider: spec.provider,
            model: spec.model,
            sourceVideo: base.sourceVideo,
            firstFrame: base.referenceImages[0] ?? null,
            lookRevisionId: base.lookSnapshot?.lookRevisionId ?? null,
            aspect: "9:16",
            dependsOnVoiceJobId: voiceJobId,
            muxVoiceAfterRender: true,
          }
        : {
            provider: spec.provider,
            model: spec.model,
            prompt: base.prompt,
            duration: resolved.durationS,
            aspect: "9:16",
            lookRevisionId: base.lookSnapshot?.lookRevisionId ?? null,
            firstFrame: firstFrameFallback,
            ...(spec.supportsReferenceImages && !base.lookSnapshot ? { referenceImages: base.referenceImages } : {}),
            dependsOnVoiceJobId: voiceJobId,
            muxVoiceAfterRender: true,
          },
      {
        source: opts.source,
        episodeId: base.slot.episodeId,
        slotId: base.slot.id,
        label: base.label,
      },
      {
        idempotencyKey: key,
        beforeAdmission: reviewAdmissionGuard,
        frozenSlot,
      },
    );
    getDb().prepare("UPDATE slots SET video_job_id = ?, updated_at = ? WHERE id = ?").run(job.id, now(), base.slot.id);
    return job;
  }
  if (review) {
    const reviewed = await checkCustomReview(base, review.action, voiceJobId, review.quoteId);
    reviewedCeilingMicroUsd = usdToMicroUsd(reviewed.estimate.totalUsd);
    const fingerprint = semanticSha256({ requestHash: reviewed.requestHash, rateSnapshot: reviewed.rateSnapshot, estimate: reviewed.estimate });
    reviewAdmissionGuard = () => {
      const current = getJobQuote(review.quoteId);
      if (!current || !quoteIsFresh(current) || semanticSha256({ requestHash: current.requestHash, rateSnapshot: current.rateSnapshot, estimate: current.estimate }) !== fingerprint ||
          semanticSha256(current.rateSnapshot) !== semanticSha256(MINIMAX_H3_RATE_V1)) {
        throw new AdmissionError("QUOTE_STALE", "The Custom video review changed or expired before admission; review a fresh estimate.", { quoteId: review.quoteId });
      }
      review.beforeAdmission?.();
    };
    const actual = await customActualEstimate(base, voiceJobId);
    if (semanticSha256(reviewed.rateSnapshot) !== semanticSha256(actual.quoteContext.rateSnapshot) ||
        (review.action === "run" && base.mode === "ref2va" && actual.estimate.totalUsd > reviewed.estimate.totalUsd) ||
        ((review.action === "video" || base.mode === "recast") && semanticSha256({ lines: actual.estimate.lines, units: actual.estimate.units, totalUsd: actual.estimate.totalUsd }) !== semanticSha256({ lines: reviewed.estimate.lines, units: reviewed.estimate.units, totalUsd: reviewed.estimate.totalUsd }))) {
      throw new AdmissionError("QUOTE_STALE", "The video price changed; review a fresh estimate.", { quoteId: review.quoteId });
    }
    quoteId = actual.quote.quoteId;
  }
  const meta: Meta = {
    lane: "desk",
    label: base.label,
    source: opts.source,
    episodeId: base.slot.episodeId,
    slotId: base.slot.id,
  };
  // The base's captured slot snapshot (exact script/citation) rides admission so exports and
  // descendants never have to reconstruct it; the idempotency hash still covers only the
  // reviewed request body, never this metadata.
  const frozenSlot = { ...customBaseFrozenSlotRecord(base), ...(review ? { customReviewHash: customReviewHash(base, review.action, voiceJobId), customReviewCeilingMicroUsd: reviewedCeilingMicroUsd } : {}) };
  const job =
    base.mode === "recast"
      ? await submitRecast(
          {
            sourceVideo: base.sourceVideo!,
            cast: base.cast,
            mappingPrompt: base.mappingPrompt!,
            resolution: base.resolution,
            audioReference: { jobId: voiceJobId },
          },
          meta,
          { idempotencyKey: key, quoteId: quoteId ?? null, frozenSlot, frozenLook: base.lookSnapshot ?? null, beforeAdmission: reviewAdmissionGuard },
        )
      : await submitGenerate(
          {
            prompt: base.prompt,
            mode: "ref2va",
            referenceImages: base.referenceImages,
            audioReference: { jobId: voiceJobId },
            duration: "auto",
            resolution: base.resolution,
            aspect: base.aspect,
          },
          meta,
          { idempotencyKey: key, quoteId: quoteId ?? null, frozenSlot, frozenLook: base.lookSnapshot ?? null, beforeAdmission: reviewAdmissionGuard },
        );
  getDb().prepare("UPDATE slots SET video_job_id = ?, updated_at = ? WHERE id = ?").run(job.id, now(), base.slot.id);
  return job;
}

function assertCustomReplayBodyMatches(
  providedTemplate: MotionTemplateRequestDto | undefined,
  providedResolution: Resolution | undefined,
  stored: FrozenCustomVideoBase,
): void {
  if (providedTemplate) replayConflict("Idempotency key was already used by a Custom action without a camera template.");
  if (providedResolution && providedResolution !== stored.resolution) {
    replayConflict("Idempotency key was already used with a different video resolution.");
  }
}

function frozenSlotRecord(snap: SlotSnapshot, request?: MotionTemplateRequestDto | null): Record<string, unknown> {
  const fields = request?.fields ?? snap.shotFields;
  const duration = request?.duration ?? (snap.durationMode === "auto" ? "auto" : snap.requestedDuration);
  return {
    id: snap.slotId,
    episodeId: snap.episodeId,
    position: snap.position,
    presetId: snap.preset?.id ?? null,
    script: request?.script ?? snap.script,
    citation: snap.citation,
    notes: snap.notes,
    videoMode: snap.videoMode,
    ...(isExternalSlotVideo(snap.videoProvider, snap.videoModel) ? { videoProvider: snap.videoProvider, videoModel: snap.videoModel } : {}),
    sourceVideo: snap.sourceVideo,
    motionPresetId: request?.motionPreset?.id ?? snap.template?.id ?? null,
    motionPresetVersion: request?.motionPreset?.version ?? snap.template?.version ?? null,
    lookRevisionId: request?.lookRevisionId ?? snap.look?.id ?? snap.customLook?.lookRevisionId ?? null,
    ...(snap.customLook ? { lookSnapshot: snap.customLook } : {}),
    shotFields: fields,
    durationMode: duration === "auto" ? "auto" : "explicit",
    requestedDuration: typeof duration === "number" ? duration : null,
    requestedAspect: request?.aspect ?? snap.aspect,
    resolutionPolicy: request?.resolutionPolicy ?? snap.resolutionPolicy,
    targetResolution: request?.targetResolution ?? snap.targetResolution,
  };
}

function boundJob(jobId: string | null | undefined, kind: "voice" | "video"): Job | null {
  if (!jobId) return null;
  const job = getJob(jobId);
  if (!job) return null;
  if (kind === "voice" && (job.provider !== "elevenlabs" || job.kind !== "el_tts")) return null;
  if (kind === "video" && !["h3_generate", "h3_recast", "mp_video", "mp_lipsync"].includes(job.kind)) return null;
  return job;
}

function replayConflict(message: string): never {
  throw new AdmissionError("IDEMPOTENCY_CONFLICT", message);
}

function rejectCustomReviewForTemplate(snap: SlotSnapshot, quoteId?: string | null): void {
  if (snap.template && quoteId) {
    throw new AdmissionError("QUOTE_STALE", "The slot now uses a camera template; review a fresh estimate.", { quoteId });
  }
}

/**
 * A keyed replay may ignore current slot edits, but it still must reject a different body
 * supplied under the same key. Compare only fields the caller explicitly supplied; omitted
 * fields intentionally come from the stored frozen action. The stored base is the EFFECTIVE
 * action (saved row plus that action's overrides, normalized once), so retrying the same
 * override replays while any changed override conflicts — string values compare in the same
 * canonical NFC/LF/trim form the effective snapshot froze.
 */
function assertReplayBodyMatches(provided: MotionTemplateRequestDto | undefined, stored: Record<string, any> | null | undefined): void {
  if (!provided) return;
  if (!stored) replayConflict("This operation has no stored frozen request; a different body under the same key is rejected.");
  const canonical = (v: unknown): unknown => (typeof v === "string" ? v.normalize("NFC").replace(/\r\n?/g, "\n").trim() : v);
  const scalarKeys = ["script", "duration", "aspect", "resolutionPolicy", "targetResolution", "lookRevisionId", "deliverySoundtrack", "expectedKeepRate"] as const;
  for (const key of scalarKeys) {
    if (provided[key] !== undefined && canonical(provided[key]) !== stored[key]) {
      replayConflict(`Idempotency key was already used with a different ${key}; the stored operation is returned unchanged.`);
    }
  }
  if (provided.motionPreset && (provided.motionPreset.id !== stored.motionPreset?.id || provided.motionPreset.version !== stored.motionPreset?.version)) {
    replayConflict("Idempotency key was already used with a different camera template.");
  }
  if (provided.fields) {
    for (const [key, value] of Object.entries(provided.fields)) {
      if (value === undefined) continue;
      const normalized = canonical(value);
      // An explicitly empty value clears the field to the template default and is absent from
      // the stored merged fields, so only nonempty values participate in the comparison.
      if (normalized !== "" && normalized !== stored.fields?.[key]) {
        replayConflict(`Idempotency key was already used with a different template field "${key}".`);
      }
    }
  }
  if (provided.audioReference) {
    const providedId = "jobId" in provided.audioReference ? provided.audioReference.jobId : null;
    const storedId = stored.audioReference && "jobId" in stored.audioReference ? stored.audioReference.jobId : null;
    if (providedId !== storedId) replayConflict("Idempotency key was already used with different reference audio.");
  }
  if (provided.episodeId && stored.episodeId && provided.episodeId !== stored.episodeId) {
    replayConflict("Idempotency key was already used for a different episode.");
  }
  if (provided.slotId && stored.slotId && provided.slotId !== stored.slotId) {
    replayConflict("Idempotency key was already used for a different slot.");
  }
}

async function slotVoiceFromSnapshot(
  snap: SlotSnapshot,
  opts: SlotRunOptions,
  key: string | null,
  quoteId?: string | null,
  extraParams?: Record<string, unknown>,
  beforeAdmission?: () => void,
) {
  requireVoiceSnapshot(snap);
  const preset = snap.preset!;
  const job = await submitVoice(
    voiceInputForSnapshot(snap, opts.modelTier),
    {
      lane: "desk",
      label: `#${snap.position} ${preset.name}: ${snap.script.slice(0, 60)}`,
      source: opts.source,
      episodeId: snap.episodeId,
      slotId: snap.slotId,
    },
    { idempotencyKey: key, quoteId: quoteId ?? null, extraParams: extraParams ?? null, beforeAdmission },
  );
  getDb().prepare("UPDATE slots SET voice_job_id = ?, updated_at = ? WHERE id = ?").run(job.id, now(), snap.slotId);
  return job;
}

async function submitTemplateProviderVideo(
  snap: SlotSnapshot,
  voiceJobId: string | null,
  opts: SlotRunOptions,
  key: string | null,
  overrides: SlotActionOverrides = NO_ACTION_OVERRIDES,
): Promise<Job> {
  if (!snap.template) throw new PlanError("This slot has no camera template.");
  assertKeysReady([snap.videoProvider]);
  const spec = resolveVideoSpec(snap.videoProvider, snap.videoModel);
  const request = templateRequestFromSnapshot(snap, voiceJobId, overrides);
  const resolved =
    request.duration === "auto"
      ? await resolveVoiceDurationForSpec(voiceJobId, spec.durations, spec.defaultDuration)
      : { durationS: snapDurationToSpec(request.duration, spec.durations, spec.defaultDuration), provisional: false };
  const lookSnap = lookSnapshotFor(snap);
  const compiledDop = compileMotionPreset({
    motionPreset: { id: snap.template.id as MotionPresetId, version: snap.template.version },
    duration: Math.min(15, Math.max(4, resolved.durationS)),
    aspect: request.aspect,
    resolution: "768P",
    optics: request.optics,
    lookSnapshot: lookSnap
      ? {
          characterId: lookSnap.characterId,
          characterName: lookSnap.characterDisplayName,
          lookRevisionId: lookSnap.lookRevisionId,
          lookName: lookSnap.displayName,
          locked: true,
          references: lookSnap.assets.map((a) => ({ id: a.assetSha256 })),
          continuityNotes: lookSnap.continuityNotes,
          visualStyle: lookSnap.visualLook ?? "",
        }
      : null,
    fields: request.fields,
    script: request.script || undefined,
    audioReference: request.audioReference ?? undefined,
  });

  let firstFrameFallback: string | null = null;
  if (!spec.supportsReferenceImages && spec.supportsStartFrame && lookSnap?.assets.length) {
    const stored = getAssetSnapshot(lookSnap.assets[0].assetSha256);
    if (stored?.path && fs.existsSync(stored.path)) firstFrameFallback = stored.path;
  }
  const effectiveVoiceJobId =
    request.audioReference && "jobId" in request.audioReference ? request.audioReference.jobId : voiceJobId;
  const effectiveAspect = ["16:9", "9:16", "1:1"].includes(request.aspect) ? request.aspect : "16:9";
  return submitProviderVideo(
    {
      provider: spec.provider as ExternalVideoProviderId,
      model: spec.model,
      prompt: compiledDop.finalPrompt,
      duration: resolved.durationS,
      aspect: effectiveAspect,
      lookRevisionId: request.lookRevisionId ?? null,
      elementRevisionIds: request.elementRevisionIds ?? [],
      firstFrame: firstFrameFallback,
      dependsOnVoiceJobId: effectiveVoiceJobId,
      muxVoiceAfterRender: !!effectiveVoiceJobId,
      motionPreset: { id: snap.template.id, version: snap.template.version },
    },
    {
      source: opts.source,
      episodeId: snap.episodeId,
      slotId: snap.slotId,
      label: request.label ?? `#${snap.position} ${snap.preset?.name ?? snap.template.meta.name}`,
    },
    {
      idempotencyKey: key,
      frozenSlot: { ...frozenSlotRecord(snap, request), videoProvider: snap.videoProvider, videoModel: snap.videoModel },
    },
  );
}

async function slotVideoFromSnapshot(
  snap: SlotSnapshot,
  opts: SlotRunOptions,
  voiceJobId: string | null,
  key: string | null,
  quoteId?: string | null,
  customBase?: FrozenCustomVideoBase | null,
  overrides: SlotActionOverrides = NO_ACTION_OVERRIDES,
) {
  requireReadySnapshot(snap);
  const preset = snap.preset;
  const meta: Meta = { lane: "desk", label: `#${snap.position} ${preset?.name ?? "slot"}`, source: opts.source, episodeId: snap.episodeId, slotId: snap.slotId };
  let job: Job;
  if (snap.template) {
    if (isExternalSlotVideo(snap.videoProvider, snap.videoModel)) {
      job = await submitTemplateProviderVideo(snap, voiceJobId, opts, key, overrides);
    } else {
      // snap is already the effective action snapshot: explicit overrides won, omitted fields
      // inherited the saved values, and everything was validated before the voice was paid for.
      const request = templateRequestFromSnapshot(snap, voiceJobId, overrides);
      const frozenLook = request.lookRevisionId && snap.look && request.lookRevisionId === snap.look.id ? lookSnapshotFor(snap) : null;
      job = await submitMotionTemplate(request as unknown as Record<string, unknown>, meta, {
        idempotencyKey: key,
        quoteId: quoteId ?? null,
        frozenSlot: frozenSlotRecord(snap, request),
        frozenLook,
      });
    }
  } else {
    if (!preset) throw new PlanError("Choose a character before generating this slot's video.");
    if (!voiceJobId) throw new PlanError("Generate the slot's voice first (or run the full flow).");
    const limitReason = snap.videoMode === "recast" && !isExternalSlotVideo(snap.videoProvider, snap.videoModel) ? recastReferenceLimitReason(preset.ref_images.length) : null;
    if (limitReason) throw new PlanError(limitReason);
    // The video-only Custom action freezes the same captured slot snapshot the Run lane does,
    // so its exports and descendants carry the exact script/citation submitted.
    const frozenSlot = frozenSlotRecord(snap);
    const effectiveBase = customBase ?? (isExternalSlotVideo(snap.videoProvider, snap.videoModel) || snap.customLook || opts.customReviewQuoteId ? await freezeCustomVideoBase(snap, opts) : null);
    job = effectiveBase
      ? await submitCustomVideoFromBase(effectiveBase, voiceJobId, opts, key, quoteId, opts.customReviewQuoteId ? { action: customBase ? "run" : "video", quoteId: opts.customReviewQuoteId, ...(!customBase ? { beforeAdmission: customAdmissionGuard(snap, opts.customReviewQuoteId) } : {}) } : undefined)
      : snap.videoMode === "recast"
        ? await submitRecast(
            {
              sourceVideo: snap.sourceVideo!,
              cast: preset.ref_images.map((p) => ({ path: p, name: preset.name })),
              mappingPrompt: customMappingPrompt(snap, preset),
              resolution: opts.resolution ?? "768P",
              audioReference: { jobId: voiceJobId },
            },
            meta,
            { idempotencyKey: key, quoteId: quoteId ?? null, frozenSlot, frozenLook: snap.customLook },
          )
        : await submitGenerate(
            {
              prompt: slotPromptForSnapshot(snap, preset),
              mode: "ref2va",
              referenceImages: preset.ref_images,
              audioReference: { jobId: voiceJobId },
              duration: "auto",
              resolution: opts.resolution ?? "768P",
              aspect: "9:16",
            },
            meta,
            { idempotencyKey: key, quoteId: quoteId ?? null, frozenSlot, frozenLook: snap.customLook },
          );
  }
  getDb().prepare("UPDATE slots SET video_job_id = ?, updated_at = ? WHERE id = ?").run(job.id, now(), snap.slotId);
  return job;
}

export async function slotVoice(slotId: string, opts: SlotRunOptions) {
  const base = opts.idempotencyKey?.trim() || null;
  if (base) {
    const replay = boundJob(getSubmissionOperation(`${base}:voice`)?.jobId, "voice");
    if (replay) {
      if (opts.modelTier && (replay.params as any).modelTier !== opts.modelTier) replayConflict("Idempotency key was already used with a different voice model tier.");
      const params = replay.params as any;
      if (opts.template?.script !== undefined && normalizeScript(String(opts.template.script)) !== params.text) {
        replayConflict("Idempotency key was already used with a different script.");
      }
      if (opts.template?.lookRevisionId != null && String(opts.template.lookRevisionId).trim() !== (params.lookRevisionId ?? null)) {
        replayConflict("Idempotency key was already used with a different look revision.");
      }
      return replay;
    }
  }
  const { snap } = applySlotActionOverrides(captureSlotSnapshot(slotId), opts.template, "voice");
  rejectCustomReviewForTemplate(snap, opts.customReviewQuoteId);
  return slotVoiceFromSnapshot(snap, opts, base ? `${base}:voice` : null, opts.voiceQuoteId ?? opts.quoteId);
}

export async function slotVideo(slotId: string, opts: SlotRunOptions & { voiceJobId?: string }) {
  const base = opts.idempotencyKey?.trim() || null;
  if (base) {
    const replay = boundJob(getSubmissionOperation(`${base}:video`)?.jobId, "video");
    if (replay) {
      assertReplayBodyMatches(opts.template, (replay.params as any)?.motionTemplate?.request ?? null);
      if (opts.resolution && (replay.params as any)?.resolution !== opts.resolution) replayConflict("Idempotency key was already used with a different video resolution.");
      if (opts.voiceJobId && replay.dependsOn !== opts.voiceJobId && (replay.params as any)?.audioReference?.jobId !== opts.voiceJobId) replayConflict("Idempotency key was already used with different reference audio.");
      const storedHash = (replay.params as any)?.slotFrozenSlot?.customReviewHash;
      if (opts.customReviewQuoteId && storedHash && getJobQuote(opts.customReviewQuoteId)?.requestHash !== storedHash) replayConflict("Idempotency key was already used with a different reviewed video request.");
      return replay;
    }
  }
  const { snap, overrides } = applySlotActionOverrides(captureSlotSnapshot(slotId), opts.template, "video");
  rejectCustomReviewForTemplate(snap, opts.customReviewQuoteId);
  const voiceJobId = opts.voiceJobId ?? snap.voiceJobId;
  return slotVideoFromSnapshot(snap, opts, voiceJobId, base ? `${base}:video` : null, opts.videoQuoteId ?? opts.quoteId, undefined, overrides);
}

/**
 * One flow: voice from the frozen snapshot -> video with that exact voice -> take in the slot.
 * The snapshot is captured before the first await; editing the slot/script/default look while
 * the voice renders cannot retarget the video. A keyed replay looks up the stored operations
 * BEFORE any current-slot validation; if only the voice was admitted, the video is rebuilt from
 * the frozen base stored on that voice job, never from the edited slot. Callers without a key
 * get a fresh operation per explicit action (no implicit caching).
 */
export async function runSlot(slotId: string, opts: SlotRunOptions) {
  const base = opts.idempotencyKey?.trim() || null;
  if (base) {
    const voiceKey = `${base}:voice`;
    const videoKey = `${base}:video`;
    const voiceJob = boundJob(getSubmissionOperation(voiceKey)?.jobId, "voice");
    const videoJob = boundJob(getSubmissionOperation(videoKey)?.jobId, "video");
    if (voiceJob && videoJob) {
      if (opts.modelTier && (voiceJob.params as any).modelTier !== opts.modelTier) replayConflict("Idempotency key was already used with a different voice model tier.");
      const customBase = (voiceJob.params as any)?.slotCustomVideoBase as FrozenCustomVideoBase | undefined;
      if (customBase) assertCustomReplayBodyMatches(opts.template, opts.resolution, customBase);
      else assertReplayBodyMatches(opts.template, (videoJob.params as any)?.motionTemplate?.request ?? null);
      if (customBase && opts.customReviewQuoteId && getJobQuote(opts.customReviewQuoteId)?.requestHash !== customReviewHash(customBase, "run", null)) replayConflict("Idempotency key was already used with a different reviewed video request.");
      return { voice: voiceJob, video: videoJob, videoError: null };
    }
    if (voiceJob && !videoJob) {
      if (opts.modelTier && (voiceJob.params as any).modelTier !== opts.modelTier) replayConflict("Idempotency key was already used with a different voice model tier.");
      const params = (voiceJob.params ?? {}) as Record<string, any>;
      const storedCustomBase = params.slotCustomVideoBase as FrozenCustomVideoBase | undefined;
      if (storedCustomBase) {
        assertCustomReplayBodyMatches(opts.template, opts.resolution, storedCustomBase);
        const originalReviewId = typeof params.slotCustomReviewQuoteId === "string" ? params.slotCustomReviewQuoteId : null;
        if (originalReviewId && opts.customReviewQuoteId && getJobQuote(opts.customReviewQuoteId)?.requestHash !== customReviewHash(storedCustomBase, "run", null)) {
          replayConflict("Idempotency key was already used with a different reviewed video request.");
        }
        const reviewId = originalReviewId ?? opts.customReviewQuoteId;
        try {
          const video = await submitCustomVideoFromBase(storedCustomBase, voiceJob.id, opts, videoKey, opts.videoQuoteId ?? opts.quoteId, reviewId ? { action: "run", quoteId: reviewId } : undefined);
          return { voice: voiceJob, video, videoError: null };
        } catch (e) {
          return { voice: voiceJob, video: null, videoError: actionError(e) };
        }
      }
      const storedBase = params.slotVideoBase as MotionTemplateRequestDto | undefined;
      if (opts.customReviewQuoteId) throw new AdmissionError("QUOTE_STALE", "The stored Run uses a camera template; review a fresh estimate.", { quoteId: opts.customReviewQuoteId });
      const storedFrozenSlot = (params.slotFrozenSlot as Record<string, unknown> | undefined) ?? null;
      const storedLook = (params.slotLookSnapshot as LookSnapshot | undefined) ?? null;
      if (!storedBase) {
        return {
          voice: voiceJob,
          video: null,
          videoError: { code: "SNAPSHOT_UNAVAILABLE", message: "The frozen slot snapshot for this Run is unavailable; start a new run." },
        };
      }
      assertReplayBodyMatches(opts.template, storedBase as unknown as Record<string, any>);
      try {
        const storedVideoProvider = typeof (storedFrozenSlot as any)?.videoProvider === "string" ? String((storedFrozenSlot as any).videoProvider) : "minimax";
        const storedVideoModel = typeof (storedFrozenSlot as any)?.videoModel === "string" ? String((storedFrozenSlot as any).videoModel) : "MiniMax-H3";
        let video: Job;
        if (isExternalSlotVideo(storedVideoProvider, storedVideoModel)) {
          assertKeysReady([storedVideoProvider as ProviderId]);
          const spec = resolveVideoSpec(storedVideoProvider, storedVideoModel);
          const resolved =
            storedBase.duration === "auto"
              ? await resolveVoiceDurationForSpec(voiceJob.id, spec.durations, spec.defaultDuration)
              : { durationS: snapDurationToSpec(storedBase.duration, spec.durations, spec.defaultDuration), provisional: false };
          const compiledDop = compileMotionPreset({
            motionPreset: storedBase.motionPreset as { id: MotionPresetId; version: number },
            duration: Math.min(15, Math.max(4, resolved.durationS)),
            aspect: storedBase.aspect,
            resolution: "768P",
            optics: storedBase.optics,
            lookSnapshot: storedLook
              ? {
                  characterId: storedLook.characterId,
                  characterName: storedLook.characterDisplayName,
                  lookRevisionId: storedLook.lookRevisionId,
                  lookName: storedLook.displayName,
                  locked: true,
                  references: storedLook.assets.map((a) => ({ id: a.assetSha256 })),
                  continuityNotes: storedLook.continuityNotes,
                  visualStyle: storedLook.visualLook ?? "",
                }
              : null,
            fields: storedBase.fields,
            script: storedBase.script || undefined,
            audioReference: storedBase.script ? { jobId: voiceJob.id } : undefined,
          });
          let firstFrameFallback: string | null = null;
          if (!spec.supportsReferenceImages && spec.supportsStartFrame && storedLook?.assets.length) {
            const stored = getAssetSnapshot(storedLook.assets[0].assetSha256);
            if (stored?.path && fs.existsSync(stored.path)) firstFrameFallback = stored.path;
          }
          const effectiveAspect = ["16:9", "9:16", "1:1"].includes(storedBase.aspect) ? storedBase.aspect : "16:9";
          video = await submitProviderVideo(
            {
              provider: spec.provider as ExternalVideoProviderId,
              model: spec.model,
              prompt: compiledDop.finalPrompt,
              duration: resolved.durationS,
              aspect: effectiveAspect,
              lookRevisionId: storedBase.lookRevisionId ?? null,
              elementRevisionIds: storedBase.elementRevisionIds ?? [],
              firstFrame: firstFrameFallback,
              dependsOnVoiceJobId: voiceJob.id,
              muxVoiceAfterRender: true,
              motionPreset: storedBase.motionPreset,
            },
            {
              source: opts.source,
              episodeId: voiceJob.episodeId ?? null,
              slotId: voiceJob.slotId ?? slotId,
              label: voiceJob.label ?? undefined,
            },
            { idempotencyKey: videoKey, frozenSlot: storedFrozenSlot },
          );
        } else {
          video = await submitMotionTemplate(
            { ...storedBase, audioReference: { jobId: voiceJob.id } },
            {
              lane: "desk",
              label: voiceJob.label ?? undefined,
              source: opts.source,
              episodeId: voiceJob.episodeId ?? null,
              slotId: voiceJob.slotId ?? slotId,
            },
            { idempotencyKey: videoKey, frozenSlot: storedFrozenSlot, frozenLook: storedLook },
          );
        }
        getDb().prepare("UPDATE slots SET video_job_id = ?, updated_at = ? WHERE id = ?").run(video.id, now(), slotId);
        return { voice: voiceJob, video, videoError: null };
      } catch (e) {
        return { voice: voiceJob, video: null, videoError: actionError(e) };
      }
    }
    if (!voiceJob && videoJob) {
      const dep = videoJob.dependsOn ? getJob(videoJob.dependsOn) ?? null : null;
      return { voice: dep, video: videoJob, videoError: null };
    }
  }

  const { snap, overrides } = applySlotActionOverrides(captureSlotSnapshot(slotId), opts.template, "run");
  rejectCustomReviewForTemplate(snap, opts.customReviewQuoteId);
  const voiceKey = base ? `${base}:voice` : null;
  const videoKey = base ? `${base}:video` : null;
  // Quote-only operator assumption: rides the stored Run base so a partial-Run retry replays
  // the same advisory choice instead of silently dropping it.
  const operatorAssumption = overrides.expectedKeepRate;
  const videoBase = snap.template ? templateBaseFromSnapshot(snap) : null;
  const storedVideoBase = videoBase && operatorAssumption != null ? { ...videoBase, expectedKeepRate: operatorAssumption } : videoBase;
  // NEW Custom Runs freeze their complete raw video intent (managed bytes, order, prompt,
  // character/slot metadata, options) BEFORE the voice is admitted. A later retry uses this
  // base only; it never rereads the slot, preset, notes or source paths.
  const customBase = snap.template ? null : await freezeCustomVideoBase(snap, opts);
  if (customBase && opts.customReviewQuoteId) await checkCustomReview(customBase, "run", null, opts.customReviewQuoteId);
  const lookSnapshot = lookSnapshotFor(snap) ?? snap.customLook;
  const voice = await slotVoiceFromSnapshot(snap, opts, voiceKey, opts.voiceQuoteId ?? opts.quoteId, {
    ...(storedVideoBase ? { slotVideoBase: storedVideoBase, slotFrozenSlot: frozenSlotRecord(snap, storedVideoBase) } : {}),
    ...(lookSnapshot ? { slotLookSnapshot: lookSnapshot } : {}),
    ...(customBase ? { slotCustomVideoBase: customBase } : {}),
    ...(customBase && opts.customReviewQuoteId ? { slotCustomReviewQuoteId: opts.customReviewQuoteId } : {}),
  }, () => {
    if (customBase && opts.customReviewQuoteId) customAdmissionGuard(snap, opts.customReviewQuoteId)();
    opts.beforeAdmission?.();
  });
  try {
    const video = await slotVideoFromSnapshot(snap, opts, voice.id, videoKey, undefined, customBase, overrides);
    return { voice, video, videoError: null };
  } catch (e) {
    return { voice, video: null, videoError: actionError(e) };
  }
}

/** The Episode flow needs exact voice pricing plus the §3.1 pending-voice video ceiling. */
export async function estimateSlotRun(
  slotId: string,
  opts: { modelTier?: ModelTier; template?: MotionTemplateRequestDto; resolution?: Resolution; script?: string; notes?: string; customAction?: "run" | "video" } = {},
) {
  const captured = captureSlotSnapshot(slotId);
  const view = slotView(captured.row);
  const warnings: string[] = [];
  // The SAME effective action snapshot the Run resolves — explicit overrides win, omitted
  // fields inherit the saved values — so the issued voice quote prices exactly the TTS the
  // Run's submitVoice would hash under the same overrides (a stale one is rejected pre-TTS).
  // Legacy top-level script/notes (custom-lane dashboard drafts) still win when supplied.
  const { snap: effective, overrides } = applySlotActionOverrides(captured, opts.template, "estimate");
  const estimateSnap: SlotSnapshot = {
    ...effective,
    ...(opts.script !== undefined ? { script: normalizeScript(String(opts.script)) } : {}),
    ...(opts.notes !== undefined ? { notes: opts.notes } : {}),
  };
  let voice: Awaited<ReturnType<typeof estimateVoice>> | null = null;
  if (estimateSnap.preset && estimateSnap.script.trim()) {
    try {
      voice = await estimateVoice(voiceInputForSnapshot(estimateSnap, opts.modelTier), {
        episodeId: estimateSnap.episodeId,
        slotId: estimateSnap.slotId,
      });
    } catch (e) {
      warnings.push((e as Error).message);
    }
  }
  let video: {
    estimate: ReturnType<typeof estimateH3>;
    worstCaseSeconds: number;
    referenceImages: number;
    provisional: true;
    warnings: string[];
    /** I07B amounts for the SAME pending-voice ceiling (one rate version/context). */
    costAlternatives: H3CostAlternatives;
    /** I08 planned advice (null while the resolutionRecommendations flag is off). */
    resolutionAdvice: ResolutionAdvice | null;
  } | null = null;
  let customVideo: {
    estimate: ReturnType<typeof estimateH3>;
    provisional: boolean;
    worstCaseSeconds: number | null;
    warnings: string[];
    quote?: { quoteId: string; expiresAt: number };
    reviewFingerprint?: string;
    voiceReviewFingerprint?: string;
  } | null = null;
  if (estimateSnap.template) {
    const referenceImages = estimateSnap.look?.orderedAssets.length ?? 0;
    const adviceCharacterId: string | null = estimateSnap.look?.characterId ?? null;
    const adviceMode: "ref2va" | "t2va" = estimateSnap.look ? "ref2va" : "t2va";
    const policy = estimateSnap.resolutionPolicy;
    const resolution: Resolution = policy === "direct_2k" ? "2K" : "768P";
    const pendingSegments: H3QuoteSegment[] = [
      { segmentIndex: 0, outputSeconds: worstCasePendingVoiceSeconds(), imageCount: referenceImages, originalInputVideoClipsSeconds: [] },
    ];
    const costAlternatives = h3CostAlternatives(pendingSegments, { operation: "generate" });
    if (isExternalSlotVideo(estimateSnap.videoProvider, estimateSnap.videoModel)) {
      const spec = resolveVideoSpec(estimateSnap.videoProvider, estimateSnap.videoModel);
      const durationS =
        estimateSnap.durationMode === "explicit" && estimateSnap.requestedDuration
          ? snapDurationToSpec(estimateSnap.requestedDuration, spec.durations, spec.defaultDuration)
          : Math.max(...(spec.durations ?? [spec.defaultDuration]));
      const estimate = buildSpecCostEstimate(spec, durationS, [
        `Voice renders first and will be locally muxed via FFmpeg onto the ${spec.label} DoP clip.`,
      ]);
      const extraWarnings: string[] = [];
      if (!spec.supportsReferenceImages && referenceImages > 0) {
        extraWarnings.push(
          spec.supportsStartFrame
            ? `${spec.label} uses Look Photo #1 as the start-frame anchor plus compiled continuity notes.`
            : `${spec.label} compiles character continuity notes directly into the DoP prompt.`,
        );
      }
      video = {
        estimate,
        worstCaseSeconds: durationS,
        referenceImages,
        provisional: true,
        warnings: extraWarnings,
        costAlternatives,
        resolutionAdvice: null,
      };
    } else {
      // §3.1: the SAME pending 15 s ceiling, reference count and rate snapshot price the
      // estimate, the I07B alternatives and the I08 advice — one context signature, and the
      // advice is the shared server policy (never a client-side mirror). No fabricated voice
      // job id, no paid probe, no job/reservation/ledger writes.
      const estimate = quoteH3Segments(pendingSegments, resolution, "generate", {
        extraNotes: [
          "MiniMax-H3 official rate card; requested seconds and each original input clip are rounded up for the estimate.",
          "Provisional Run price: the pending voice reserves the 15 s video worst case; the exact duration is resolved from the completed audio before any MiniMax submission.",
        ],
      }).estimate;
      const resolutionAdvice = buildResolutionAdvice({
        alternatives: costAlternatives,
        identity: {
          mode: adviceMode,
          motionPresetId: estimateSnap.template.id,
          motionPresetVersion: estimateSnap.template.version,
          characterId: adviceCharacterId,
        },
        operator: {
          target: estimateSnap.targetResolution,
          explicitSelection: policy === "direct_2k" ? "direct2K" : null,
          assumedKeepRate: overrides.expectedKeepRate,
        },
      });
      video = { estimate, worstCaseSeconds: worstCasePendingVoiceSeconds(), referenceImages, provisional: true, warnings: [], costAlternatives, resolutionAdvice };
    }
  } else if (estimateSnap.preset) {
    if (opts.customAction) {
      try {
        const base = await freezeCustomVideoBase(estimateSnap, { source: "dashboard", resolution: opts.resolution });
        const priced = await customReviewEstimate(base, opts.customAction, estimateSnap.voiceJobId);
        const hash = customReviewHash(base, opts.customAction, estimateSnap.voiceJobId);
        const rateSnap = customRateSnapshotFor(base.videoProvider, base.videoModel);
        const quote = createJobQuote({ requestHash: hash, manifestHash: hash, rateSnapshot: rateSnap, estimate: priced.estimate });
        const maxSecs =
          base.videoProvider && isExternalSlotVideo(base.videoProvider, base.videoModel)
            ? Number(priced.estimate.units.value)
            : 15;
        customVideo = {
          ...priced,
          worstCaseSeconds: priced.provisional ? maxSecs : null,
          quote: { quoteId: quote.id, expiresAt: quote.expiresAt },
          reviewFingerprint: semanticSha256(base),
          voiceReviewFingerprint: customReviewHash(base, "video", estimateSnap.voiceJobId),
        };
      } catch (e) { warnings.push((e as Error).message); }
    } else if (isExternalSlotVideo(estimateSnap.videoProvider, estimateSnap.videoModel)) {
      try {
        const spec = resolveVideoSpec(estimateSnap.videoProvider, estimateSnap.videoModel);
        const maxSecs = spec.durations && spec.durations.length > 0 ? Math.max(...spec.durations) : spec.defaultDuration;
        customVideo = {
          estimate: buildSpecCostEstimate(spec, maxSecs),
          provisional: true,
          worstCaseSeconds: maxSecs,
          warnings: [],
        };
      } catch (e) {
        warnings.push((e as Error).message);
      }
    } else {
    // Custom/raw compatibility: price the same legacy lane the existing slot buttons submit.
    if (estimateSnap.videoMode === "recast" && estimateSnap.sourceVideo) {
      try {
        const limitReason = recastReferenceLimitReason(estimateSnap.preset.ref_images.length);
        if (limitReason) throw new PlanError(limitReason);
        const est = await estimateRecast({
          sourceVideo: estimateSnap.sourceVideo,
          cast: estimateSnap.preset.ref_images.map((p) => ({ path: p, name: estimateSnap.preset!.name })),
          mappingPrompt: customMappingPrompt(estimateSnap, estimateSnap.preset),
          resolution: opts.resolution ?? "768P",
          audioReference: estimateSnap.voiceJobId ? { jobId: estimateSnap.voiceJobId } : undefined,
        });
        customVideo = { estimate: est.estimate, provisional: false, worstCaseSeconds: null, warnings: est.warnings };
      } catch (e) {
        warnings.push((e as Error).message);
      }
    } else if (estimateSnap.videoMode === "ref2va") {
      const estimate = estimateH3({
        resolution: opts.resolution ?? "768P",
        outputSeconds: 15,
        inputVideoSeconds: 0,
        referenceImages: estimateSnap.preset.ref_images.length,
        audioReferences: 1,
      });
      estimate.notes.push("Provisional custom-lane price: 15 s is reserved while the slot's voice renders; the exact duration resolves from the audio before submission.");
      customVideo = { estimate, provisional: true, worstCaseSeconds: 15, warnings: [] };
    }
    }
  }
  const videoTotal = video?.estimate.totalUsd ?? customVideo?.estimate.totalUsd ?? 0;
  const totalUsd = +(((voice?.estimate.totalUsd ?? 0) + videoTotal)).toFixed(4);
  return {
    voice,
    video,
    customVideo,
    totalUsd,
    ready: view.ready && !!estimateSnap.script.trim(),
    blockers: view.blockers,
    warnings,
  };
}


// ---------------------------------------------------------------- export

export function exportEpisode(id: string) {
  // I11: versioned kept-asset export with frozen provenance, safe URLs and atomic publication.
  return exportEpisodeAssets(id);
}
