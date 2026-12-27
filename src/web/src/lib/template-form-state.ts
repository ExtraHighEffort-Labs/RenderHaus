// Pure behavioral core of the motion-template form (spec §3.1/§6/§9): request building,
// semantic request identity, the reviewed-quote flow and the idempotency-key lifecycle.
// No React, no network, no DOM — Generate and the Episode slot editor (I04b) share this
// so compiler-facing logic is never duplicated. The server stays authoritative for every
// decision mirrored here; these helpers only shape the UI and block obviously invalid
// submits before a free compile/estimate round-trip.

import type {
  CompilePresetResponse,
  DopOpticsDto,
  EstimatePresetResponse,
  MotionPresetCatalogEntry,
  MotionTemplateRequest,
} from "./api";
import { hasActiveOptics } from "../../../shared/dop-catalog";

// ---------------------------------------------------------------- constants (§3.1/§6/§7)

export const FIELD_LIMITS = { action: 600, setting: 600, lighting: 400, look: 600, foreground: 300, script: 5000 } as const;
export const DEFAULT_ACTION = "speaking directly to camera";
export const DEFAULT_SETTING = "a modern news desk";
export const DEFAULT_LIGHTING = "soft studio illumination";
export const LOOK_DEFAULT_WITH_CHARACTER = "preserve the medium, texture and color style of the selected references";
export const LOOK_DEFAULT_NO_CHARACTER = "restrained contrast, neutral color";
export const DURATION_MIN = 4;
export const DURATION_MAX = 15;
export const ASPECTS: MotionTemplateRequest["aspect"][] = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];

const SINGLE_LINE_CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const MULTILINE_CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/u;
export const codePoints = (s: string): number => [...s].length;

// ---------------------------------------------------------------- catalog → per-template UI metadata

export type TemplatePresetMeta = {
  id: string;
  version: number;
  name: string;
  description: string;
  requiresCharacter: boolean;
  hasForeground: boolean;
  fieldKeys: string[];
  defaultDuration: number;
  defaultAspect: MotionTemplateRequest["aspect"];
  defaultTarget: "768P" | "2K";
};

/** Derive UI metadata from the GET /api/motion-presets fieldSchema; defensive against schema drift. */
export function presetMeta(entry: MotionPresetCatalogEntry): TemplatePresetMeta {
  const schema = (entry.fieldSchema ?? {}) as Record<string, unknown>;
  const fields = Array.isArray(schema.fields) ? (schema.fields as { key?: unknown }[]) : [];
  const fieldKeys = fields.map((f) => (typeof f.key === "string" ? f.key : "")).filter(Boolean);
  const duration = (schema.duration ?? {}) as { default?: unknown; min?: unknown; max?: unknown };
  const aspect = (schema.aspect ?? {}) as { default?: unknown };
  const resolution = (schema.resolution ?? {}) as { defaultTarget?: unknown };
  const defaults = (entry.defaults ?? {}) as Record<string, unknown>;
  const dur = typeof duration.default === "number" ? duration.default : typeof defaults.duration === "number" ? defaults.duration : 10;
  const asp = (typeof aspect.default === "string" && ASPECTS.includes(aspect.default as MotionTemplateRequest["aspect"])
    ? aspect.default
    : typeof defaults.aspect === "string" && ASPECTS.includes(defaults.aspect as MotionTemplateRequest["aspect"])
      ? defaults.aspect
      : "9:16") as MotionTemplateRequest["aspect"];
  return {
    id: entry.id,
    version: entry.version,
    name: entry.name,
    description: entry.description,
    requiresCharacter: schema.requiresCharacter === true,
    hasForeground: fieldKeys.includes("foreground"),
    fieldKeys,
    defaultDuration: Math.min(DURATION_MAX, Math.max(DURATION_MIN, Math.round(dur))),
    defaultAspect: asp,
    defaultTarget: resolution.defaultTarget === "768P" ? "768P" : "2K",
  };
}

// ---------------------------------------------------------------- form state

export type TemplateAudioRef = { jobId: string } | { path: string };

export type TemplateFormState = {
  presetId: string | null;
  fields: { action: string; setting: string; lighting: string; look: string; foreground: string };
  optics?: DopOpticsDto;
  elementRevisionIds?: string[];
  characterId: string | null;
  lookRevisionId: string | null;
  speaking: boolean;
  script: string;
  audio: TemplateAudioRef | null;
  durationMode: "auto" | "explicit";
  durationSeconds: number;
  aspect: MotionTemplateRequest["aspect"];
  resolutionPolicy: "preview_first" | "direct_2k";
  targetResolution: "768P" | "2K";
  deliverySoundtrack: "h3" | "voice";
  /** I08: optional operator keep-rate scenario in (0,1]; quote-only, never an actual rate. */
  assumedKeepRate: number | null;
};

export type TemplateFormSeed = Partial<TemplateFormState>;

export function cleanDopOptics(optics: DopOpticsDto | null | undefined, primaryId?: string | null): DopOpticsDto | undefined {
  if (!optics || typeof optics !== "object") return undefined;
  const out: DopOpticsDto = {};
  if (optics.cameraStock) out.cameraStock = optics.cameraStock;
  if (optics.lens) out.lens = optics.lens;
  if (optics.aperture) out.aperture = optics.aperture;
  if (optics.lightingStyle) out.lightingStyle = optics.lightingStyle;
  if (optics.tempo) out.tempo = optics.tempo;
  if (optics.secondaryMoveId && optics.secondaryMoveId !== primaryId) out.secondaryMoveId = optics.secondaryMoveId;
  return hasActiveOptics(out) ? out : undefined;
}

export function initialTemplateFormState(seed?: TemplateFormSeed | null): TemplateFormState {
  return {
    presetId: null,
    fields: { action: "", setting: "", lighting: "", look: "", foreground: "" },
    optics: {},
    elementRevisionIds: [],
    characterId: null,
    lookRevisionId: null,
    speaking: true,
    script: "",
    audio: null,
    durationMode: "explicit",
    durationSeconds: 10,
    aspect: "9:16",
    resolutionPolicy: "preview_first",
    targetResolution: "2K",
    deliverySoundtrack: "h3",
    assumedKeepRate: null,
    ...seed,
  };
}

/** Selecting a template applies its §7.1 defaults; user text and character stay untouched. */
export function applyPreset(state: TemplateFormState, meta: TemplatePresetMeta): TemplateFormState {
  const nextOptics =
    state.optics?.secondaryMoveId === meta.id
      ? { ...state.optics, secondaryMoveId: undefined }
      : state.optics;
  return {
    ...state,
    presetId: meta.id,
    durationMode: "explicit",
    durationSeconds: meta.defaultDuration,
    aspect: meta.defaultAspect,
    targetResolution: meta.defaultTarget,
    optics: nextOptics,
    // A foreground object only exists on Prop to presenter; leaving it behind after switching
    // to any other template would fail request building on an invisible field.
    fields: meta.hasForeground ? state.fields : { ...state.fields, foreground: "" },
  };
}

// ---------------------------------------------------------------- request building

export type TemplateIssue = { field: string; message: string };

/** What the form knows about the selected look, supplied by the looks adapter. */
export type LookEligibility = {
  revisionId: string;
  characterName: string;
  locked: boolean;
  lockable: boolean;
  validationOk: boolean;
  imageCount: number;
  missingImageCount: number;
  archived: boolean;
  characterArchived: boolean;
};

export type BuiltTemplateRequest =
  | { ok: true; request: MotionTemplateRequest }
  | { ok: false; issues: TemplateIssue[] };

/**
 * The shared pinned-look build gate (§3.4 reuse pinning): a reused lookRevisionId whose by-id
 * read has not resolved a record — the read is still pending, or the revision is deleted
 * history — blocks BOTH the ordinary reviewed request and the click-time planned Run override
 * for every template, the character-optional desk overview included, with exactly the pinned
 * view's own accurate reason (no fabricated lock/image/validation facts). A record that did
 * resolve does not block here: its real eligibility (archived, unlocked, findings) is judged
 * by buildTemplateRequest's ordinary look rules on both paths alike.
 */
export function pinnedLookBlockIssues(pinnedView: { look: unknown; reason: string } | null): TemplateIssue[] | null {
  if (!pinnedView || pinnedView.look) return null;
  return [{ field: "lookRevisionId", message: pinnedView.reason }];
}

const nfc = (s: string): string => s.normalize("NFC").replace(/\r\n?/g, "\n").trim();

function fieldIssue(field: string, message: string): TemplateIssue {
  return { field, message };
}

/**
 * Build the exact §6 TemplateRequest from form state, or list every blocking issue.
 * `look` is the selected locked-look eligibility (already resolved by the caller from
 * form.lookRevisionId); null means a characterless shot. Empty optional fields are
 * omitted so server-side defaults apply unchanged.
 *
 * `opts.forRunVoice` builds the Episode Voice/Produce click-time override instead of a
 * standalone video request: the Run generates one voice, so no audioReference is emitted, the
 * pending-voice audio/duration blockers do not apply ("auto" resolves from the generated
 * voice), and delivery defaults to the Voice soundtrack unless an attached take carries an
 * explicit H3/Voice choice.
 */
export function buildTemplateRequest(
  state: TemplateFormState,
  preset: TemplatePresetMeta,
  look: LookEligibility | null,
  opts?: { forRunVoice?: boolean },
): BuiltTemplateRequest {
  const runVoice = opts?.forRunVoice === true;
  const issues: TemplateIssue[] = [];
  const selected = look;

  // Single-line Unicode checks first (§3.1): reject CR/LF and control characters, cap code points.
  const singleLine = (key: keyof TemplateFormState["fields"], label: string): string => {
    const raw = state.fields[key];
    const v = nfc(raw);
    if (SINGLE_LINE_CONTROL.test(v)) {
      issues.push(fieldIssue(`fields.${key}`, `${label} must be a single line without control characters.`));
      return v.replace(SINGLE_LINE_CONTROL, " ");
    }
    if (codePoints(v) > FIELD_LIMITS[key]) {
      issues.push(fieldIssue(`fields.${key}`, `${label} is over the ${FIELD_LIMITS[key]} code-point limit.`));
    }
    return v;
  };
  const action = singleLine("action", "Action");
  const setting = singleLine("setting", "Setting");
  const lighting = singleLine("lighting", "Lighting");
  const lookField = singleLine("look", "Look");
  const foreground = singleLine("foreground", "Foreground");

  if (preset.hasForeground && !foreground) issues.push(fieldIssue("fields.foreground", "Prop to presenter needs a foreground object."));
  if (!preset.hasForeground && foreground) issues.push(fieldIssue("fields.foreground", "Only Prop to presenter uses a foreground object."));

  // Character look rules: required for every template except the optional desk-topview.
  if (preset.requiresCharacter && !selected) {
    issues.push(fieldIssue("lookRevisionId", `${preset.name} needs a locked character look.`));
  }
  if (selected) {
    if (!selected.locked) issues.push(fieldIssue("lookRevisionId", "The selected look revision is not locked."));
    if (selected.archived || selected.characterArchived)
      issues.push(fieldIssue("lookRevisionId", "The selected look or its character is archived; choose an active locked look."));
    if (selected.locked && (!selected.validationOk || !selected.lockable))
      issues.push(fieldIssue("lookRevisionId", "The selected look has validation findings; repair it in Characters before shooting."));
    if (selected.missingImageCount > 0)
      issues.push(fieldIssue("lookRevisionId", `${selected.missingImageCount} reference image${selected.missingImageCount === 1 ? "" : "s"} missing from this look; repair it in Characters.`));
    if (selected.imageCount < 1 || selected.imageCount > 9)
      issues.push(fieldIssue("lookRevisionId", "A locked look needs 1–9 reference images."));
  }

  // Speaking / script / audio pairing (§3.1).
  const speaking = state.speaking;
  const audio = speaking ? state.audio : null;
  const scriptRaw = nfc(state.script);
  const script = speaking ? scriptRaw : "";
  if (MULTILINE_CONTROL.test(scriptRaw)) issues.push(fieldIssue("script", "Script must not contain control characters."));
  if (codePoints(scriptRaw) > FIELD_LIMITS.script) issues.push(fieldIssue("script", `Script is over the ${FIELD_LIMITS.script} code-point limit.`));
  if (audio && !script && !runVoice) issues.push(fieldIssue("script", "A voice-driven shot needs the line — the script drives the voice reference."));
  if (!audio && script && speaking && !runVoice) issues.push(fieldIssue("audioReference", "Script is set without a voice take; choose a take or clear the script."));
  if (!selected && audio) issues.push(fieldIssue("audioReference", "Desk overview without a character is text-only — no speech or audio."));
  if (!speaking && scriptRaw) {
    // Non-speaking shot: the script is reference dialogue only; H3's native generated audio still ships.
    issues.push(fieldIssue("script", "Speaking is off; clear the script (dialogue needs a voice take)."));
  }
  if (!speaking && !state.fields.action.trim()) {
    issues.push(fieldIssue("fields.action", "Speaking is off; describe what happens in the shot."));
  }

  // Duration 4–15 explicit, or auto only with audio (§3.1). A Run resolves "auto" from the
  // voice it is about to generate, so the pending-voice form may keep "match voice" selected.
  if (state.durationMode === "auto") {
    if (!audio && !runVoice) issues.push(fieldIssue("duration", '"Match voice" needs a voice take; pick an explicit duration instead.'));
  } else {
    const d = state.durationSeconds;
    if (!Number.isInteger(d) || d < DURATION_MIN || d > DURATION_MAX)
      issues.push(fieldIssue("duration", `Duration must be a whole number of seconds from ${DURATION_MIN} to ${DURATION_MAX}.`));
  }

  // Resolution policy/target coupling (§3.1): 768P-only requires preview; direct 2K requires a 2K target.
  if (state.targetResolution === "768P" && state.resolutionPolicy === "direct_2k")
    issues.push(fieldIssue("targetResolution", "A 768P-only target requires preview; direct submission finishes at 2K."));
  if (state.resolutionPolicy === "direct_2k" && state.targetResolution !== "2K")
    issues.push(fieldIssue("targetResolution", "Direct submission requires the 2K target."));

  // First voice attached (or generated by the Run): deliver the voice by default; an explicit
  // H3/Voice choice on an attached take is preserved verbatim.
  const soundtrack: MotionTemplateRequest["deliverySoundtrack"] = runVoice
    ? audio
      ? state.deliverySoundtrack
      : script
        ? "voice"
        : "h3"
    : audio
      ? state.deliverySoundtrack
      : "h3";
  if (soundtrack === "voice" && !audio && !runVoice) issues.push(fieldIssue("deliverySoundtrack", 'Soundtrack "voice" requires an audio reference.'));

  if (issues.length) return { ok: false, issues };

  const fields: MotionTemplateRequest["fields"] = {};
  if (action) fields.action = action;
  if (setting) fields.setting = setting;
  if (lighting) fields.lighting = lighting;
  if (lookField) fields.look = lookField;
  if (preset.hasForeground && foreground) fields.foreground = foreground;
  const optics = cleanDopOptics(state.optics, preset.id);
  const elementRevisionIds = (state.elementRevisionIds ?? []).map((s) => s.trim()).filter(Boolean);

  return {
    ok: true,
    request: {
      motionPreset: { id: preset.id, version: preset.version },
      ...(selected ? { lookRevisionId: selected.revisionId } : {}),
      fields,
      ...(optics ? { optics } : {}),
      ...(elementRevisionIds.length ? { elementRevisionIds } : {}),
      // A Run sends the script so the voice it generates speaks the click-time line; a
      // standalone video only pairs a script with an attached take.
      ...(script ? (runVoice ? { script } : audio ? { script, audioReference: audio } : {}) : {}),
      duration: state.durationMode === "auto" ? "auto" : state.durationSeconds,
      aspect: state.aspect,
      resolutionPolicy: state.resolutionPolicy,
      targetResolution: state.targetResolution,
      deliverySoundtrack: soundtrack,
      ...(state.assumedKeepRate != null ? { expectedKeepRate: state.assumedKeepRate } : {}),
    },
  };
}

// ---------------------------------------------------------------- lifted-state identity (Episode I04b/I08)

/**
 * Stable identity of the ACTUAL form state, independent of whether a request can currently be
 * built. While a pending voice leaves requestKey null (or an invalid form blocks building),
 * edits to the script/fields/quality/assumption still change this identity, so the parent's
 * onChange keeps firing and Episode persistence sees every edit. Metadata never appears here
 * and this identity never mints a request or a quote.
 */
export function formStateIdentity(state: TemplateFormState): string {
  const optics = cleanDopOptics(state.optics, state.presetId);
  const elementRevisionIds = (state.elementRevisionIds ?? []).map((s) => s.trim()).filter(Boolean);
  return JSON.stringify({
    presetId: state.presetId ?? null,
    characterId: state.characterId ?? null,
    lookRevisionId: state.lookRevisionId ?? null,
    speaking: state.speaking,
    fields: {
      action: state.fields.action,
      setting: state.fields.setting,
      lighting: state.fields.lighting,
      look: state.fields.look,
      foreground: state.fields.foreground,
    },
    ...(optics ? { optics } : {}),
    ...(elementRevisionIds.length ? { elementRevisionIds } : {}),
    script: state.script,
    audio: state.audio ?? null,
    durationMode: state.durationMode,
    durationSeconds: state.durationSeconds,
    aspect: state.aspect,
    resolutionPolicy: state.resolutionPolicy,
    targetResolution: state.targetResolution,
    deliverySoundtrack: state.deliverySoundtrack,
    assumedKeepRate: state.assumedKeepRate ?? null,
  });
}

// ---------------------------------------------------------------- Episode slot persistence (I04b/I08)

export type EpisodeSlotPatch = {
  preset_id?: string | null;
  motion_preset_id?: string | null;
  motion_preset_version?: number | null;
  look_revision_id?: string | null;
  shot_fields?: { action?: string; setting?: string; lighting?: string; look?: string; foreground?: string };
  dop_optics?: DopOpticsDto | null;
  element_revision_ids?: string[] | null;
  duration_mode?: "auto" | "explicit";
  requested_duration?: number | null;
  requested_aspect?: MotionTemplateRequest["aspect"];
  resolution_policy?: "preview_first" | "direct_2k";
  target_resolution?: "768P" | "2K";
  script?: string;
  notes_choice?: "use_action" | "keep_record";
};

/**
 * The slot PATCH a lifted TemplateForm state maps to. The quality choice persists in the
 * existing resolution_policy/target_resolution columns; assumedKeepRate is quote-only and is
 * deliberately absent — a later fresh visit starts without an assumed rate. shot_fields carries
 * ONLY the active preset's declared fields: the server rejects any foreign key outright (even
 * an empty leftover `foreground` on a non-prop preset is a 422, not a silently dropped value).
 */
export function slotPatchFromTemplateState(
  state: TemplateFormState,
  meta: TemplatePresetMeta | null,
  notesChoice: "use_action" | "keep_record" | null,
  hasTemplate: boolean,
): EpisodeSlotPatch {
  const shot_fields: NonNullable<EpisodeSlotPatch["shot_fields"]> = {};
  for (const key of meta?.fieldKeys ?? []) {
    if (key === "action" || key === "setting" || key === "lighting" || key === "look" || key === "foreground") {
      shot_fields[key] = state.fields[key];
    }
  }
  const optics = cleanDopOptics(state.optics, state.presetId);
  const elementRevisionIds = (state.elementRevisionIds ?? []).map((s) => s.trim()).filter(Boolean);
  return {
    preset_id: state.characterId ?? null,
    motion_preset_id: state.presetId,
    motion_preset_version: meta?.version ?? null,
    look_revision_id: state.lookRevisionId ?? null,
    shot_fields,
    dop_optics: optics ?? null,
    element_revision_ids: elementRevisionIds.length ? elementRevisionIds : null,
    duration_mode: state.durationMode,
    requested_duration: state.durationMode === "auto" ? null : state.durationSeconds,
    requested_aspect: state.aspect,
    resolution_policy: state.resolutionPolicy,
    target_resolution: state.targetResolution,
    script: state.script,
    ...(!hasTemplate && notesChoice ? { notes_choice: notesChoice } : {}),
  };
}

/**
 * The click-time planned TemplateRequest override for the Episode Voice/Produce flow: the
 * actual selected template/look/fields/script/duration/aspect/quality/target captured BEFORE
 * the first await, with no audioReference (the Run generates one voice). The same object rides
 * the free slot estimate and the explicit action body, so edits landing during the awaits
 * cannot retarget the paid intent, and an invalid look/foreground/field cap aborts here
 * instead of producing from the older saved slot configuration.
 */
export function plannedRunTemplate(
  state: TemplateFormState,
  preset: TemplatePresetMeta,
  look: LookEligibility | null,
): BuiltTemplateRequest {
  return buildTemplateRequest(state, preset, look, { forRunVoice: true });
}

// ---------------------------------------------------------------- slot-save ACK machine (I04b/I08)

/**
 * Pure acknowledgement semantics for the Episode slot PATCH debounce. `persisted` is the
 * serialized last server-ACKed patch and the only baseline edits dedupe against; `pending` is
 * the latest queued/in-flight/unacknowledged intent (rapid edits coalesce to it); `error`
 * records the last failure and is retired exclusively by a successful PATCH — never by a newer
 * intent or a paid click. Paid callbacks flush `pending` first and then gate on `error`.
 */
export type SlotSaveState = { persisted: string; pending: string | null; error: string | null };

export const initialSlotSaveState = (persisted: string): SlotSaveState => ({ persisted, pending: null, error: null });

/** A new edit supersedes any queued intent: content identical to the queued intent is a
 *  no-op, and the ACK baseline only dedupes while nothing is queued — reverting to it
 *  REPLACES the stale queued intent (A→B→A saves A, never a late B). An older in-flight
 *  PATCH whose ACK lands later keeps the newer intent queued (slotSaveAcked). */
export function slotSaveIntent(state: SlotSaveState, serialized: string): SlotSaveState {
  if (serialized === state.pending) return state;
  if (state.pending == null && serialized === state.persisted) return state;
  return { ...state, pending: serialized };
}

/** Only a successful PATCH advances the ACK baseline and retires the error; an ACK for older
 *  in-flight content keeps the newer intent queued. */
export function slotSaveAcked(state: SlotSaveState, serialized: string): SlotSaveState {
  return { persisted: serialized, error: null, pending: state.pending === serialized ? null : state.pending };
}

/** A failed PATCH leaves the intent unacknowledged; the error stands until the next ACK. */
export function slotSaveFailed(state: SlotSaveState, message: string): SlotSaveState {
  return state.error === message ? state : { ...state, error: message };
}

/** The paid gate: after a flush, a known-failed save must block producing from the slot. */
export const slotSaveBlocksPaid = (state: SlotSaveState): boolean => state.error != null;

/**
 * Semantic identity of one explicit slot action. The run identity includes the quote-only
 * assumed keep rate: changing it invalidates the operation (a new key is minted) without the
 * assumption being persisted anywhere. The voice identity is the voice body only.
 */
export function slotRunSemanticKey(
  kind: "run" | "voice",
  slot: { id: string; video_mode: "ref2va" | "recast" },
  state: TemplateFormState,
): string {
  const base = {
    kind,
    slotId: slot.id,
    script: state.script,
    characterId: state.characterId,
    lookRevisionId: state.lookRevisionId,
    motionPresetId: state.presetId,
    videoMode: slot.video_mode,
    modelTier: "fast",
  };
  const optics = cleanDopOptics(state.optics, state.presetId);
  return JSON.stringify(
    kind === "voice"
      ? base
      : {
          ...base,
          fields: state.fields,
          ...(optics ? { optics } : {}),
          duration: state.durationMode === "auto" ? "auto" : state.durationSeconds,
          aspect: state.aspect,
          resolutionPolicy: state.resolutionPolicy,
          targetResolution: state.targetResolution,
          assumedKeepRate: state.assumedKeepRate ?? null,
        },
  );
}

// ---------------------------------------------------------------- semantic request identity

/**
 * Stable identity of everything that changes what is generated or what it costs.
 * Metadata (label/episodeId/slotId) is excluded, mirroring the server's canonical
 * request hash; NFC/trim normalization mirrors parseTemplateRequest so equivalent
 * edits do not look like new requests.
 */
export function semanticRequestKey(request: MotionTemplateRequest): string {
  const optics = cleanDopOptics(request.optics, request.motionPreset?.id ?? null);
  const norm: Record<string, unknown> = {
    motionPreset: { id: request.motionPreset?.id, version: request.motionPreset?.version },
    lookRevisionId: request.lookRevisionId ?? null,
    fields: Object.fromEntries(
      Object.entries(request.fields ?? {})
        .map(([k, v]) => [k, typeof v === "string" ? nfc(v) : v])
        .filter(([, v]) => typeof v === "string" && (v as string).length > 0)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    ...(optics ? { optics } : {}),
    script: typeof request.script === "string" ? nfc(request.script) || null : null,
    audioReference: request.audioReference ?? null,
    duration: request.duration,
    aspect: request.aspect,
    resolutionPolicy: request.resolutionPolicy,
    targetResolution: request.targetResolution ?? "2K",
    deliverySoundtrack: request.deliverySoundtrack,
    expectedKeepRate: request.expectedKeepRate ?? null,
  };
  return JSON.stringify(norm);
}

// ---------------------------------------------------------------- reviewed-quote flow (§3.1/§9)

export type ReviewedQuote = {
  quoteId: string;
  createdAt: number;
  expiresAt: number;
  requestHash: string;
  manifestHash: string;
  totalUsd: number;
  estimate: EstimatePresetResponse["estimate"];
  basis: EstimatePresetResponse["basis"];
  warnings: string[];
};

export function reviewedQuoteFrom(estimate: EstimatePresetResponse): ReviewedQuote {
  return {
    quoteId: estimate.quote.id,
    createdAt: estimate.quote.createdAt,
    expiresAt: estimate.quote.expiresAt,
    requestHash: estimate.requestHash,
    manifestHash: estimate.manifestHash,
    totalUsd: estimate.estimate.totalUsd,
    estimate: estimate.estimate,
    basis: estimate.basis,
    warnings: estimate.warnings,
  };
}

export type QuoteFlow =
  | { phase: "idle"; notice: string | null }
  | { phase: "estimating"; requestKey: string; notice: string | null }
  | { phase: "reviewed"; requestKey: string; quote: ReviewedQuote; notice: string | null }
  | { phase: "stale"; requestKey: string; quote: ReviewedQuote; reason: string; previousUsd: number | null };

/** Any semantic edit invalidates the reviewed quote; a pending estimate stays pending and
 *  is discarded at settle time if its requestKey no longer matches. */
export function requestChanged(flow: QuoteFlow): QuoteFlow {
  if (flow.phase === "reviewed" || flow.phase === "stale") {
    return { phase: "idle", notice: "Request changed — the previous quote is no longer valid." };
  }
  return flow;
}

export function estimateStarted(flow: QuoteFlow, requestKey: string): QuoteFlow {
  return { phase: "estimating", requestKey, notice: flow.phase === "idle" ? flow.notice : null };
}

/** A late response for an older request can never replace the newer state. */
export function estimateSettled(flow: QuoteFlow, requestKey: string, quote: ReviewedQuote): QuoteFlow {
  if (flow.phase !== "estimating" || flow.requestKey !== requestKey) return flow;
  return { phase: "reviewed", requestKey, quote, notice: null };
}

export function estimateFailed(flow: QuoteFlow, requestKey: string, message: string): QuoteFlow {
  if (flow.phase !== "estimating" || flow.requestKey !== requestKey) return flow;
  return { phase: "idle", notice: message };
}

/** 409 QUOTE_STALE: show the fresh quote, but only an explicit review click re-arms submission. */
export function markQuoteStale(flow: QuoteFlow, fresh: ReviewedQuote, reason: string): QuoteFlow {
  const previousUsd = flow.phase === "reviewed" || flow.phase === "stale" ? flow.quote.totalUsd : null;
  const requestKey = flow.phase === "estimating" || flow.phase === "reviewed" || flow.phase === "stale" ? flow.requestKey : "";
  return { phase: "stale", requestKey, quote: fresh, reason, previousUsd };
}

export function renewReview(flow: QuoteFlow): QuoteFlow {
  if (flow.phase !== "stale") return flow;
  return { phase: "reviewed", requestKey: flow.requestKey, quote: flow.quote, notice: null };
}

export const quoteExpired = (quote: ReviewedQuote, now: number): boolean => now >= quote.expiresAt;

/** The paid action needs a reviewed, unexpired quote for exactly this request. */
export function submitReadyQuote(flow: QuoteFlow, requestKey: string, now: number): ReviewedQuote | null {
  if (flow.phase !== "reviewed" || flow.requestKey !== requestKey) return null;
  return quoteExpired(flow.quote, now) ? null : flow.quote;
}

// ---------------------------------------------------------------- idempotency-key lifecycle (§3.1/§9)

export type IdempotencyLedger = { key: string; requestKey: string; attempts: number } | null;

/**
 * One key per operation: minted on the first Generate click, reused verbatim for a
 * double click or a retry after network uncertainty, and minted fresh only when the
 * semantic request changed. Never called from render.
 */
export function operationKeyFor(
  ledger: IdempotencyLedger,
  requestKey: string,
  mint: () => string,
): { key: string; ledger: IdempotencyLedger } {
  if (ledger && ledger.requestKey === requestKey) {
    return { key: ledger.key, ledger: { ...ledger, attempts: ledger.attempts + 1 } };
  }
  const key = mint();
  return { key, ledger: { key, requestKey, attempts: 1 } };
}

/** The operation was admitted; the key retires so a fresh submit is a fresh operation. */
export const operationAdmitted = (): IdempotencyLedger => null;

// ---------------------------------------------------------------- paid-submit outcome handling

export type PresetSubmitFailure = {
  ok: false;
  /** HTTP status; 0 when the request never got a response. */
  status: number;
  body: { code?: string; message?: string; fields?: string[]; retryable?: boolean; currentQuote?: unknown };
};

/**
 * Read the fresh quote a 409 QUOTE_STALE carries (§6/§9). Defensive: any missing piece
 * means the caller falls back to a plain re-estimate instead of adopting a bad quote.
 */
export function freshQuoteFromStaleError(
  failure: PresetSubmitFailure,
): { quote: ReviewedQuote; reason: string } | null {
  if (failure.status !== 409) return null;
  const body = failure.body as Record<string, unknown>;
  if (!body || typeof body !== "object") return null;
  const code = typeof body.code === "string" ? body.code.toUpperCase() : "";
  const current = body.currentQuote as Record<string, unknown> | undefined;
  if (!current || typeof current !== "object") return null;
  const quote = current.quote as Record<string, unknown> | undefined;
  const estimate = current.estimate as EstimatePresetResponse["estimate"] | undefined;
  if (!quote || !estimate) return null;
  if (typeof quote.id !== "string" || typeof quote.expiresAt !== "number") return null;
  if (typeof estimate.totalUsd !== "number" || !Array.isArray(estimate.lines)) return null;
  const fresh: ReviewedQuote = {
    quoteId: quote.id,
    createdAt: typeof quote.createdAt === "number" ? quote.createdAt : Date.now(),
    expiresAt: quote.expiresAt,
    requestHash: typeof current.requestHash === "string" ? current.requestHash : "",
    manifestHash: typeof current.manifestHash === "string" ? current.manifestHash : "",
    totalUsd: estimate.totalUsd,
    estimate,
    basis: (current.basis as EstimatePresetResponse["basis"]) ?? ({} as EstimatePresetResponse["basis"]),
    warnings: Array.isArray(current.warnings) ? (current.warnings as string[]) : [],
  };
  const reason =
    typeof body.message === "string" && body.message
      ? body.message
      : code === "QUOTE_STALE"
        ? "The quote expired or the request changed server-side."
        : "The studio returned a fresh quote.";
  return { quote: fresh, reason };
}

/** Human-readable failure text without leaking paths, secrets or provider URLs. */
export function describeSubmitFailure(failure: PresetSubmitFailure): string {
  if (failure.status === 0) {
    return "The studio could not be reached. Press Generate again to retry safely — the same operation key is reused, so this cannot pay twice.";
  }
  const body = failure.body ?? {};
  const message = typeof body.message === "string" && body.message ? body.message : "The request was rejected.";
  const fields = Array.isArray(body.fields) && body.fields.length ? ` (${body.fields.join(", ")})` : "";
  return `${message}${fields}`;
}

// ---------------------------------------------------------------- compile display helper

export type CompileView = {
  finalPrompt: string;
  mode: string;
  durationSeconds: number;
  ratio: string;
  creationResolution: string;
  orderedMedia: CompilePresetResponse["compiled"]["orderedMedia"];
  templateVersion: string;
  compilerVersion: string;
  lookRevisionId: string | null;
  lookName: string | null;
  characterName: string | null;
  script: string | null;
  durationBasis: string;
  provisional: boolean;
};

export function compileViewOf(compiled: CompilePresetResponse): CompileView {
  const look = compiled.compiled.lookSnapshot;
  return {
    finalPrompt: compiled.compiled.finalPrompt,
    mode: compiled.compiled.mode,
    durationSeconds: compiled.compiled.params.duration,
    ratio: compiled.compiled.params.ratio,
    creationResolution: compiled.compiled.params.resolution,
    orderedMedia: compiled.compiled.orderedMedia,
    templateVersion: `${compiled.compiled.templateSnapshot.id} v${compiled.compiled.templateSnapshot.version}`,
    compilerVersion: compiled.compiled.templateSnapshot.compilerVersion,
    lookRevisionId: look ? look.lookRevisionId : null,
    lookName: look ? look.lookName : null,
    characterName: look ? look.characterName : null,
    script: compiled.compiled.script,
    durationBasis: compiled.validation.duration.basis,
    provisional: compiled.validation.duration.provisional,
  };
}
