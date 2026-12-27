import fs from "node:fs";
import path from "node:path";
import { getDb, tx } from "./db.js";
import { estimateH3, type CostEstimate, type Resolution } from "./cost.js";
import { getJob } from "./jobs.js";
import { probe } from "./media.js";
import { assertPathInsideWorkspace } from "./paths.js";
import {
  audioExceedsReferenceLimit as audioExceedsTemplateLimit,
  audioMatchedDuration,
  explicitDurationCoversAudio,
  h3CostAlternatives,
  type H3CostAlternatives,
} from "./h3plan.js";
import { buildResolutionAdvice, type ResolutionAdvice } from "./resolution-advice.js";
import type { BaseVideoMode } from "./resolution-policy.js";
import {
  H3InputValidationError,
  inspectImageProbe,
  inspectReferenceAudioProbe,
  prepareReferenceAudio,
  type PreparedReferenceAudio,
} from "./h3-input-validation.js";
import {
  ASPECT_RATIOS,
  compileMotionPreset,
  FIELD_LIMITS,
  MOTION_PRESETS,
  normalizeDopOptics,
  TEMPLATE_COMPILER_VERSION,
  type AspectRatio,
  type CompiledMotionPrompt,
  type ElementCompileSnapshot,
  type LookSnapshot as CompilerLookSnapshot,
  type MotionPreset,
  type MotionPresetFieldKey,
  type MotionPresetId,
  type TemplateFieldsInput,
} from "./motion-presets.js";
import { resolveLockedElementSnapshots } from "./elements.js";
import type { DopOpticsDto } from "../shared/dop-catalog.js";
import {
  createJobQuote,
  getMotionPreset as getMotionPresetRow,
  insertMotionPreset,
  listMotionPresets,
  MINIMAX_H3_RATE_V1,
} from "./provenance.js";
import {
  finalizeManifest,
  resolveLookSnapshot,
  semanticSha256,
  type LookSnapshot,
  type LookVoiceSettings,
  type ManifestMediaEntry,
  type ManifestMediaProbe,
  type SubmissionManifest,
} from "./submission-manifest.js";
import { voiceProvenanceForJob } from "./voice-provenance.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot } from "./asset-store.js";
import type {
  CompilePresetResponseDto,
  EstimatePresetResponseDto,
  MotionAudioReferenceDto,
  MotionPresetCatalogEntryDto,
} from "../shared/preset-contracts.js";

// Free motion-preset services (higgsfield build spec §6/§7): catalog listing, local prompt
// compilation and a persisted 5-minute quote. Everything here is local-only — no provider
// upload, generation, budget reservation or job creation. Paid preset submission (I03c)
// consumes the exported prepareMotionTemplateRequest contract through the shared admission
// path instead of re-deriving any of this.

// ---------------------------------------------------------------- errors (mapped by both doors)

/** §9 INVALID_TEMPLATE_INPUT: unknown template/version, undeclared fields, bad shapes. */
export class TemplateRequestError extends Error {
  constructor(message: string, public readonly fields: string[] = [], public readonly code = "INVALID_TEMPLATE_INPUT") {
    super(message);
    this.name = "TemplateRequestError";
  }
}

/** §9 AUDIO_DURATION_CONFLICT: speech longer than the request allows; never truncated. */
export class AudioDurationConflictError extends Error {
  readonly code = "AUDIO_DURATION_CONFLICT" as const;
  constructor(message: string) {
    super(message);
    this.name = "AudioDurationConflictError";
  }
}

// ---------------------------------------------------------------- catalog seeding (§5 motion_presets)

const FIELD_TEXT_DEFAULTS: Partial<Record<MotionPresetFieldKey, string>> = {
  action: "speaking directly to camera",
  setting: "a modern news desk",
  lighting: "soft studio illumination",
};

/** The exact per-template field schema persisted with each catalog row. */
export function motionPresetFieldSchema(preset: MotionPreset): Record<string, unknown> {
  return {
    requiresCharacter: preset.requiresCharacter,
    fields: preset.fields.map((key) => ({
      key,
      required: key === "foreground",
      singleLine: true,
      maxCodePoints: FIELD_LIMITS[key],
      default: FIELD_TEXT_DEFAULTS[key] ?? null,
    })),
    duration: { min: 4, max: 15, auto: "audio", default: preset.defaults.duration },
    aspect: { allowed: ASPECT_RATIOS, default: preset.defaults.aspect },
    resolution: { policies: ["preview_first", "direct_2k"], targets: ["768P", "2K"], defaultTarget: "2K" as const },
  };
}

/**
 * Seed the eight RELEASED version-1 motion_presets rows once (§5). Idempotent: existing rows
 * are compared field-by-field and a same-version content difference fails loudly — released
 * rows are immutable and a change must be published as version+1, never updated in place.
 * Never called at import time: the free services below invoke it lazily so a plain module
 * import performs no database mutation.
 */
export function ensureMotionPresetsSeeded(): void {
  tx(() => {
    for (const preset of MOTION_PRESETS) {
      const row = getMotionPresetRow(preset.id, preset.version);
      if (!row) {
        insertMotionPreset({
          id: preset.id,
          version: preset.version,
          name: preset.name,
          description: preset.description,
          templateText: preset.body,
          defaults: preset.defaults,
          fieldSchema: motionPresetFieldSchema(preset),
          active: true,
        });
        continue;
      }
      // `active` is mutable operator metadata (includeInactive exists for it), so only the
      // released CONTENT is compared: name/description/template/defaults/schema.
      const diffs: string[] = [];
      if (row.name !== preset.name) diffs.push("name");
      if (row.description !== preset.description) diffs.push("description");
      if (row.templateText !== preset.body) diffs.push("template_text");
      if (semanticSha256(row.defaults) !== semanticSha256(preset.defaults)) diffs.push("defaults_json");
      if (semanticSha256(row.fieldSchema) !== semanticSha256(motionPresetFieldSchema(preset))) diffs.push("field_schema_json");
      if (diffs.length) {
        throw new Error(
          `motion_presets row "${preset.id}" v${preset.version} differs from the released catalog in ${diffs.join(", ")}. ` +
            `Released rows are immutable: publish the change as version ${preset.version + 1} instead of editing an existing version.`,
        );
      }
    }
  });
}

/** GET /api/motion-presets — ids/versions/names/descriptions/defaults/field schema only. */
export function listMotionPresetCatalog(opts: { includeInactive?: boolean } = {}): MotionPresetCatalogEntryDto[] {
  ensureMotionPresetsSeeded();
  return listMotionPresets(opts).map((r) => ({
    id: r.id,
    version: r.version,
    name: r.name,
    description: r.description,
    defaults: r.defaults,
    fieldSchema: r.fieldSchema,
    active: r.active,
  }));
}

// ---------------------------------------------------------------- TemplateRequest parsing (§6)

const REQUEST_KEYS = new Set([
  "motionPreset", "lookRevisionId", "elementRevisionIds", "fields", "optics", "script", "audioReference", "duration", "aspect",
  "resolutionPolicy", "targetResolution", "deliverySoundtrack", "expectedKeepRate", "episodeId", "slotId", "label",
]);
const FIELD_KEYS: readonly MotionPresetFieldKey[] = ["action", "setting", "lighting", "look", "foreground"];
const ASPECT_VALUES: readonly string[] = ASPECT_RATIOS;

function reqFail(message: string, field?: string): never {
  throw new TemplateRequestError(message, field ? [field] : []);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Normalize user text to Unicode NFC with LF endings (§7.1); limits are enforced downstream. */
function normalizeText(value: string): string {
  return value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

/**
 * The frozen, hash-ready form of a TemplateRequest: every user string NFC/LF-normalized,
 * defaults made explicit, and metadata (episodeId/slotId/label) excluded because it never
 * changes what is generated.
 */
export type CanonicalTemplateRequest = {
  motionPreset: { id: string; version: number };
  lookRevisionId: string | null;
  elementRevisionIds?: string[];
  fields: Partial<Record<MotionPresetFieldKey, string>>;
  optics?: DopOpticsDto;
  script: string | null;
  audioReference: MotionAudioReferenceDto | null;
  duration: number | "auto";
  aspect: AspectRatio;
  resolutionPolicy: "preview_first" | "direct_2k";
  targetResolution: Resolution;
  deliverySoundtrack: "h3" | "voice";
  expectedKeepRate: number | null;
};

export function parseTemplateRequest(raw: unknown): CanonicalTemplateRequest {
  if (!isPlainObject(raw)) reqFail("A motion-preset request body (JSON object) is required.");
  const unknownKeys = Object.keys(raw).filter((k) => !REQUEST_KEYS.has(k));
  if (unknownKeys.length) {
    reqFail(
      `Unknown request field${unknownKeys.length > 1 ? "s" : ""} ${unknownKeys.map((k) => `"${k}"`).join(", ")}; a TemplateRequest cannot inject frames, raw reference arrays or provider options.`,
      unknownKeys[0],
    );
  }

  const mp = raw.motionPreset;
  if (!isPlainObject(mp)) reqFail("motionPreset is required: {id, version}.", "motionPreset");
  if (!Object.keys(mp).every((k) => k === "id" || k === "version")) reqFail("motionPreset accepts only id and version.", "motionPreset");
  if (!nonEmptyString(mp.id)) reqFail("motionPreset.id is required.", "motionPreset.id");
  if (typeof mp.version !== "number" || !Number.isInteger(mp.version) || mp.version < 1)
    reqFail("motionPreset.version must be a positive integer.", "motionPreset.version");

  if (raw.lookRevisionId !== undefined && raw.lookRevisionId !== null && !nonEmptyString(raw.lookRevisionId))
    reqFail("lookRevisionId must be a nonempty string.", "lookRevisionId");

  let elementRevisionIds: string[] = [];
  if (raw.elementRevisionIds !== undefined && raw.elementRevisionIds !== null) {
    if (!Array.isArray(raw.elementRevisionIds)) reqFail("elementRevisionIds must be an array of revision IDs.", "elementRevisionIds");
    if (raw.elementRevisionIds.length > 6) reqFail("At most 6 @Element revisions may be attached to one shot.", "elementRevisionIds");
    const seen = new Set<string>();
    for (const item of raw.elementRevisionIds) {
      if (!nonEmptyString(item)) reqFail("Each elementRevisionId must be a nonempty string.", "elementRevisionIds");
      const trimmed = item.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        elementRevisionIds.push(trimmed);
      }
    }
  }

  if (!isPlainObject(raw.fields)) reqFail("fields is required (an object; omit a key to use its default).", "fields");
  const unknownFieldKeys = Object.keys(raw.fields).filter((k) => !FIELD_KEYS.includes(k as MotionPresetFieldKey));
  if (unknownFieldKeys.length) {
    reqFail(
      `Unknown template field${unknownFieldKeys.length > 1 ? "s" : ""} ${unknownFieldKeys.map((k) => `"${k}"`).join(", ")}; allowed: ${FIELD_KEYS.join(", ")}.`,
      `fields.${unknownFieldKeys[0]}`,
    );
  }
  const fields: Partial<Record<MotionPresetFieldKey, string>> = {};
  for (const key of FIELD_KEYS) {
    const v = raw.fields[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") reqFail(`fields.${key} must be a string.`, `fields.${key}`);
    const n = normalizeText(v);
    if (n) fields[key] = n;
  }

  let script: string | null = null;
  if (raw.script !== undefined && raw.script !== null) {
    if (typeof raw.script !== "string") reqFail("script must be a string.", "script");
    script = normalizeText(raw.script) || null;
  }

  let audioReference: MotionAudioReferenceDto | null = null;
  if (raw.audioReference !== undefined && raw.audioReference !== null) {
    const a = raw.audioReference;
    if (!isPlainObject(a)) reqFail("audioReference must be {jobId} or {path}.", "audioReference");
    const hasJob = nonEmptyString(a.jobId);
    const hasPath = nonEmptyString(a.path);
    if (Object.keys(a).length !== 1 || hasJob === hasPath) reqFail("audioReference must carry exactly one of jobId or path.", "audioReference");
    audioReference = hasJob ? { jobId: a.jobId as string } : { path: a.path as string };
  }

  if (raw.duration === undefined) reqFail("duration is required: \"auto\" or an integer 4–15.", "duration");
  if (raw.duration !== "auto") {
    const d = raw.duration;
    if (typeof d !== "number" || !Number.isInteger(d) || d < 4 || d > 15)
      reqFail("duration must be \"auto\" or a whole number of seconds from 4 to 15.", "duration");
  }

  const aspect = raw.aspect;
  if (typeof aspect !== "string" || !ASPECT_VALUES.includes(aspect))
    reqFail(`aspect must be one concrete ratio of ${ASPECT_VALUES.join(", ")} (adaptive is not a template option).`, "aspect");

  const policy = raw.resolutionPolicy;
  if (policy !== "preview_first" && policy !== "direct_2k") reqFail("resolutionPolicy must be preview_first or direct_2k.", "resolutionPolicy");

  const target = raw.targetResolution === undefined || raw.targetResolution === null ? "2K" : raw.targetResolution;
  if (target !== "768P" && target !== "2K") reqFail("targetResolution must be 768P or 2K.", "targetResolution");
  if (target === "768P" && policy === "direct_2k")
    reqFail("A 768P-only target requires preview_first; direct_2k finishes at 2K.", "targetResolution");

  const soundtrack = raw.deliverySoundtrack;
  if (soundtrack !== "h3" && soundtrack !== "voice") reqFail("deliverySoundtrack must be h3 or voice.", "deliverySoundtrack");
  if (soundtrack === "voice" && !audioReference) reqFail("deliverySoundtrack \"voice\" requires an audio reference.", "deliverySoundtrack");

  let expectedKeepRate: number | null = null;
  if (raw.expectedKeepRate !== undefined && raw.expectedKeepRate !== null) {
    const k = raw.expectedKeepRate;
    if (typeof k !== "number" || !Number.isFinite(k) || k <= 0 || k > 1) reqFail("expectedKeepRate must be a number in (0, 1].", "expectedKeepRate");
    expectedKeepRate = k;
  }

  if (raw.episodeId !== undefined && raw.episodeId !== null && !nonEmptyString(raw.episodeId)) reqFail("episodeId must be a nonempty string.", "episodeId");
  if (raw.slotId !== undefined && raw.slotId !== null && !nonEmptyString(raw.slotId)) reqFail("slotId must be a nonempty string.", "slotId");
  if (raw.label !== undefined && raw.label !== null) {
    if (!nonEmptyString(raw.label)) reqFail("label must be a nonempty string.", "label");
    if ([...raw.label].length > 200) reqFail("label is over the 200 code-point limit.", "label");
  }

  const optics = normalizeDopOptics(raw.optics, mp.id as string);

  return {
    motionPreset: { id: mp.id as string, version: mp.version as number },
    lookRevisionId: nonEmptyString(raw.lookRevisionId) ? (raw.lookRevisionId as string) : null,
    ...(elementRevisionIds.length > 0 ? { elementRevisionIds } : {}),
    fields,
    ...(optics ? { optics } : {}),
    script,
    audioReference,
    duration: raw.duration as number | "auto",
    aspect: aspect as AspectRatio,
    resolutionPolicy: policy,
    targetResolution: target,
    deliverySoundtrack: soundtrack,
    expectedKeepRate,
  };
}

// ---------------------------------------------------------------- slot / episode verification (§6)

function verifySlotReference(request: { episodeId?: string | null; slotId?: string | null }): { id: string; episodeId: string } | null {
  const d = getDb();
  if (request.episodeId) {
    const ep = d.prepare("SELECT id FROM episodes WHERE id = ?").get(request.episodeId) as { id: string } | undefined;
    if (!ep) throw new TemplateRequestError(`No episode ${request.episodeId}.`, ["episodeId"]);
  }
  if (!request.slotId) return null;
  const slot = d
    .prepare(
      `SELECT s.id, s.episode_id, s.citation, COALESCE(e.require_citations, 1) AS require_citations
       FROM slots s
       JOIN episodes e ON e.id = s.episode_id
       WHERE s.id = ?`,
    )
    .get(request.slotId) as
    | { id: string; episode_id: string; citation: string; require_citations: number }
    | undefined;
  if (!slot) throw new TemplateRequestError(`No slot ${request.slotId}.`, ["slotId"]);
  if (slot.require_citations !== 0 && (!slot.citation || !slot.citation.trim()))
    throw new TemplateRequestError(`Citation is required before template shots on slot ${slot.id}; add the source citation first.`, ["slotId"]);
  if (request.episodeId && request.episodeId !== slot.episode_id)
    throw new TemplateRequestError(`Slot ${slot.id} belongs to episode ${slot.episode_id}, not ${request.episodeId}.`, ["slotId"]);
  return { id: slot.id, episodeId: slot.episode_id };
}

// ---------------------------------------------------------------- audio + duration resolution (§3.1)

const MAX_AUDIO_SECONDS = 15;
/** §3.1 rounding rule: a whole-second H3 duration covers audio with a 0.001 s tolerance,
 * and speech is never clipped — there is no wider grace on the template lane. */
export { AUDIO_ROUNDING_EPSILON_S, audioMatchedDuration, explicitDurationCoversAudio } from "./h3plan.js";

export type MotionAudioResolution = {
  present: boolean;
  ready: boolean;
  jobId: string | null;
  path: string | null;
  durationS: number | null;
  dependsOn: string | null;
  sha256: string | null;
  bytes: number | null;
  relativePath: string | null;
  modelId: string | null;
  /** I06c/I04b: frozen voice id + effective settings actually used by the referenced voice job. */
  voiceId: string | null;
  settings: LookVoiceSettings | null;
  inputCharacters: number | null;
  warnings: string[];
  /** I03d: original + explicit prepared derivative facts (null for pending voice). */
  preparation: PreparedReferenceAudio | null;
};

const NO_AUDIO: MotionAudioResolution = {
  present: false, ready: false, jobId: null, path: null, durationS: null, dependsOn: null,
  sha256: null, bytes: null, relativePath: null, modelId: null, voiceId: null, settings: null, inputCharacters: null, warnings: [], preparation: null,
};

const paramString = (job: { params: Record<string, unknown> }, key: string): string | null => {
  const v = job.params?.[key];
  return typeof v === "string" ? v : null;
};
const paramNumber = (job: { params: Record<string, unknown> }, key: string): number | null => {
  const v = job.params?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

function audioResolutionError(e: unknown): never {
  if (e instanceof H3InputValidationError) {
    if (e.issues.some((i) => i.code === "AUDIO_DURATION")) {
      throw new AudioDurationConflictError(
        `${e.message} Motion-preset shots allow at most ${MAX_AUDIO_SECONDS} s of speech; speech is never truncated.`,
      );
    }
    throw new TemplateRequestError(e.message, ["audioReference"]);
  }
  throw e;
}

async function resolveAudioReference(ref: MotionAudioReferenceDto | null): Promise<MotionAudioResolution> {
  if (!ref) return NO_AUDIO;
  if ("path" in ref) {
    const abs = assertPathInsideWorkspace(ref.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile())
      throw new TemplateRequestError(`Audio reference file not found: ${ref.path}`, ["audioReference"]);
    let prepared: PreparedReferenceAudio;
    try {
      prepared = await prepareReferenceAudio(abs, "Audio reference");
    } catch (e) {
      audioResolutionError(e);
    }
    const warnings: string[] = [];
    if (prepared.derived) {
      warnings.push(
        `Audio reference was ${prepared.originalDurationS.toFixed(2)} s; an explicit local silence-padded ${prepared.durationS.toFixed(2)} s derivative was prepared and validated before quoting (original ${prepared.originalSha256.slice(0, 12)}…/${prepared.originalBytes} bytes → prepared ${prepared.sha256.slice(0, 12)}…/${prepared.bytes} bytes).`,
      );
    }
    const snap = await snapshotAsset(prepared.path);
    if (snap.sha256 !== prepared.sha256)
      throw new TemplateRequestError("The prepared audio reference changed after validation; re-prepare and quote again.", ["audioReference"]);
    return {
      present: true, ready: true, jobId: null, path: snap.path, durationS: prepared.durationS, dependsOn: null,
      sha256: snap.sha256, bytes: snap.bytes, relativePath: snap.relativePath,
      modelId: null, voiceId: null, settings: null, inputCharacters: null, warnings, preparation: prepared,
    };
  }
  const job = getJob(ref.jobId);
  if (!job) throw new TemplateRequestError(`No voice job ${ref.jobId}.`, ["audioReference"]);
  if (job.kind !== "el_tts") throw new TemplateRequestError(`Job ${job.id} is not a voice job.`, ["audioReference"]);
  if (job.status === "failed" || job.status === "canceled")
    throw new TemplateRequestError(`Voice job ${job.id} ${job.status}; pick another take.`, ["audioReference"]);
  // I04b: the video manifest carries the voice facts frozen by the referenced voice job
  // (I06c), not a resolver re-run against the current look/character. Legacy jobs without
  // frozen params keep nulls and stay readable.
  const voice = voiceProvenanceForJob(job.id);
  if (job.status !== "succeeded") {
    // Pending voice: the video waits on it. Compilation/quote below is explicitly provisional
    // (worst-case 15 s); no chars/14 estimate or heuristic rejection is exposed.
    return {
      present: true, ready: false, jobId: job.id, path: null, durationS: null, dependsOn: job.id,
      sha256: null, bytes: null, relativePath: null,
      modelId: voice?.modelId ?? paramString(job, "modelId"), voiceId: voice?.voiceId ?? null, settings: voice?.settings ?? null,
      inputCharacters: voice?.inputCharacters ?? paramNumber(job, "characters"), warnings: [], preparation: null,
    };
  }
  const out = job.outputs.find((o) => o.kind === "audio");
  if (!out) throw new TemplateRequestError(`Voice job ${job.id} has no audio output.`, ["audioReference"]);
  let prepared: PreparedReferenceAudio;
  try {
    prepared = await prepareReferenceAudio(out.path, "The voice take");
  } catch (e) {
    audioResolutionError(e);
  }
  const warnings: string[] = [];
  if (prepared.derived) {
    warnings.push(
      `Voice take is ${prepared.originalDurationS.toFixed(2)} s; an explicit local silence-padded ${prepared.durationS.toFixed(2)} s derivative was prepared and validated before quoting (original ${prepared.originalSha256.slice(0, 12)}…/${prepared.originalBytes} bytes → prepared ${prepared.sha256.slice(0, 12)}…/${prepared.bytes} bytes).`,
    );
  }
  const snap = await snapshotAsset(prepared.path);
  if (snap.sha256 !== prepared.sha256)
    throw new TemplateRequestError("The prepared voice take changed after validation; re-prepare and quote again.", ["audioReference"]);
  return {
    present: true, ready: true, jobId: job.id, path: snap.path, durationS: prepared.durationS, dependsOn: null,
    sha256: snap.sha256, bytes: snap.bytes, relativePath: snap.relativePath,
    modelId: voice?.modelId ?? paramString(job, "modelId"), voiceId: voice?.voiceId ?? null, settings: voice?.settings ?? null,
    inputCharacters: voice?.inputCharacters ?? paramNumber(job, "characters"), warnings, preparation: prepared,
  };
}

export type MotionDurationResolution = {
  mode: "auto" | "explicit";
  resolvedSeconds: number;
  basis: "audio" | "explicit" | "worst-case-pending";
  provisional: boolean;
};

function assertAudioWithinLimit(durationS: number | null, what: string): void {
  if (durationS != null && audioExceedsTemplateLimit(durationS)) {
    throw new AudioDurationConflictError(
      `${what} is ${durationS.toFixed(2)} s; motion-preset shots allow at most ${MAX_AUDIO_SECONDS} s of speech. Edit the line or supply a shorter take — speech is never truncated.`,
    );
  }
}

// ---------------------------------------------------------------- the reusable prepare contract (I03c consumes this)

export type PreparedMotionTemplate = {
  request: CanonicalTemplateRequest;
  requestHash: string;
  slot: { id: string; episodeId: string } | null;
  /** Verified metadata scope the job is attached to (episode/slot ids from the raw body). */
  scope: { episodeId: string | null; slotId: string | null };
  look: LookSnapshot | null;
  audio: MotionAudioResolution;
  duration: MotionDurationResolution;
  resolutionPolicy: "preview_first" | "direct_2k";
  targetResolution: Resolution;
  creationResolution: Resolution;
  deliverySoundtrack: "h3" | "voice";
  compiled: CompiledMotionPrompt;
  manifest: SubmissionManifest;
  manifestSha256: string;
  estimate: CostEstimate;
  /** I08: the three I07B amounts for this exact shot (preview768/direct2K/conditional regen). */
  alternatives: H3CostAlternatives;
  warnings: string[];
};

function imageManifestProbe(pr: {
  formatName: string | null;
  videoCodec?: string | null;
  audioCodec?: string | null;
  width: number | null;
  height: number | null;
  fps?: number | null;
  durationS: number | null;
}): ManifestMediaProbe {
  return {
    container: pr.formatName ?? undefined,
    videoCodec: pr.videoCodec ?? undefined,
    audioCodec: pr.audioCodec ?? undefined,
    width: pr.width ?? undefined,
    height: pr.height ?? undefined,
    fps: pr.fps ?? undefined,
    durationS: pr.durationS ?? undefined,
  };
}

/**
 * Validate a TemplateRequest end to end and freeze everything the paid submit path (I03c)
 * needs: canonical request + hash, compiled prompt, frozen locked look with verified managed
 * assets, prepared manifest v1 + canonical manifest hash, resolved duration and the local
 * creation estimate. Local only — no keys, no uploads, no network.
 */
export async function prepareMotionTemplateRequest(
  raw: unknown,
  opts: { frozenLook?: LookSnapshot | null } = {},
): Promise<PreparedMotionTemplate> {
  const request = parseTemplateRequest(raw);

  // Released-row authority: the request must resolve against the seeded motion_presets table,
  // which ensureMotionPresetsSeeded keeps byte-identical to the compiler catalog.
  ensureMotionPresetsSeeded();
  if (!getMotionPresetRow(request.motionPreset.id, request.motionPreset.version))
    throw new TemplateRequestError(
      `Unknown motion preset "${request.motionPreset.id}" version ${request.motionPreset.version}; use GET /api/motion-presets for the released catalog.`,
      ["motionPreset.id"],
    );

  const episodeId = isPlainObject(raw) && nonEmptyString(raw.episodeId) ? raw.episodeId : null;
  const slotId = isPlainObject(raw) && nonEmptyString(raw.slotId) ? raw.slotId : null;
  const slot = verifySlotReference({ episodeId, slotId });

  // ---- locked look → compiler snapshot + verified managed assets
  let look: LookSnapshot | null = null;
  let compilerLook: CompilerLookSnapshot | null = null;
  const imageMedia: ManifestMediaEntry[] = [];
  if (request.lookRevisionId) {
    if (opts.frozenLook) {
      // I04b: use the look/character values authorized before the Episode action awaited
      // anything. Managed bytes are still verified below, so missing/corrupt assets block
      // before any charge while a later rename/archive cannot retarget the queued job.
      if (opts.frozenLook.lookRevisionId !== request.lookRevisionId) {
        throw new TemplateRequestError("The frozen look snapshot does not match the reviewed request.", ["lookRevisionId"]);
      }
      look = opts.frozenLook;
    } else {
      look = resolveLookSnapshot({ lookRevisionId: request.lookRevisionId });
    }
    for (const asset of look.assets) {
      const snapshot = getAssetSnapshot(asset.assetSha256);
      if (!snapshot)
        throw new TemplateRequestError(
          `Reference image ${asset.ordinal} ("${asset.displayName}", ${asset.assetSha256.slice(0, 12)}…) is not registered in the managed asset store; repair or fork the look.`,
          ["lookRevisionId"],
        );
      await verifyAssetSnapshot(snapshot);
      let probed;
      try {
        probed = await probe(snapshot.path);
      } catch (e) {
        throw new TemplateRequestError(
          `Reference image ${asset.ordinal} ("${asset.displayName}") is no longer decodable: ${(e as Error).message}`,
          ["lookRevisionId"],
        );
      }
      const issues = inspectImageProbe(probed, `Reference image ${asset.ordinal} ("${asset.displayName}")`);
      if (issues.length) throw new TemplateRequestError(issues.map((i) => i.message).join(" "), ["lookRevisionId"]);
      imageMedia.push({
        kind: "image",
        role: "reference_image",
        ordinal: asset.ordinal,
        sha256: snapshot.sha256,
        relativePath: snapshot.relativePath,
        bytes: snapshot.bytes,
        probe: imageManifestProbe(probed),
      });
    }
    compilerLook = {
      characterId: look.characterId,
      characterName: look.characterDisplayName,
      lookRevisionId: look.lookRevisionId,
      lookName: look.displayName,
      locked: true,
      references: imageMedia.map((m) => ({ id: m.sha256 })),
      continuityNotes: look.continuityNotes,
      visualStyle: look.visualLook ?? "",
    };
  }

  // ---- locked @Elements -> verified managed assets + compiler element snapshots
  const compilerElements: ElementCompileSnapshot[] = [];
  if (request.elementRevisionIds?.length) {
    const resolvedElements = await resolveLockedElementSnapshots(request.elementRevisionIds);
    for (const el of resolvedElements) {
      const elRefs: { id: string }[] = [];
      for (const asset of el.assets) {
        const snapshot = asset.snapshot;
        let probed;
        try {
          probed = await probe(snapshot.path);
        } catch (e) {
          throw new TemplateRequestError(
            `Element "${el.elementName}" image ${asset.ordinal} ("${asset.displayName}") is not decodable: ${(e as Error).message}`,
            ["elementRevisionIds"],
          );
        }
        const issues = inspectImageProbe(probed, `Element "${el.elementName}" image ${asset.ordinal}`);
        if (issues.length) throw new TemplateRequestError(issues.map((i) => i.message).join(" "), ["elementRevisionIds"]);
        imageMedia.push({
          kind: "image",
          role: "reference_image",
          ordinal: imageMedia.length + 1,
          sha256: snapshot.sha256,
          relativePath: snapshot.relativePath,
          bytes: snapshot.bytes,
          probe: imageManifestProbe(probed),
        });
        elRefs.push({ id: snapshot.sha256 });
      }
      compilerElements.push({
        elementId: el.elementId,
        elementName: el.elementName,
        kind: el.kind,
        revisionId: el.revisionId,
        references: elRefs,
        hexPalette: el.hexPalette,
        continuityNotes: el.continuityNotes,
        visualStyle: el.visualStyle,
      });
    }
  }

  // ---- audio + duration (§3.1)
  const audio = await resolveAudioReference(request.audioReference);
  assertAudioWithinLimit(audio.durationS, audio.path ? "Audio reference" : "The voice take");
  let duration: MotionDurationResolution;
  if (request.duration === "auto") {
    if (!audio.present)
      throw new TemplateRequestError('duration "auto" matches a voice take; silent shots need an explicit duration from 4 to 15.', ["duration"]);
    if (audio.ready) {
      duration = { mode: "auto", resolvedSeconds: audioMatchedDuration(audio.durationS ?? 0), basis: "audio", provisional: false };
    } else {
      duration = { mode: "auto", resolvedSeconds: MAX_AUDIO_SECONDS, basis: "worst-case-pending", provisional: true };
    }
  } else {
    if (audio.ready && !explicitDurationCoversAudio(request.duration, audio.durationS ?? 0)) {
      throw new AudioDurationConflictError(
        `Explicit duration ${request.duration} s is shorter than the ${(audio.durationS ?? 0).toFixed(2)} s voice line; lengthen the duration or edit the line — speech is never truncated.`,
      );
    }
    duration = { mode: "explicit", resolvedSeconds: request.duration, basis: "explicit", provisional: false };
  }

  const creationResolution: Resolution = request.resolutionPolicy === "direct_2k" ? "2K" : "768P";

  // ---- pure compiler (single canonical AUDIO_LINE; the shared planner is never used here)
  const fieldsInput: TemplateFieldsInput = {};
  for (const key of FIELD_KEYS) if (request.fields[key] !== undefined) fieldsInput[key] = request.fields[key];
  const compiled = compileMotionPreset({
    motionPreset: { id: request.motionPreset.id as MotionPresetId, version: request.motionPreset.version },
    duration: duration.resolvedSeconds,
    aspect: request.aspect,
    resolution: creationResolution,
    lookSnapshot: compilerLook,
    ...(compilerElements.length > 0 ? { elementSnapshots: compilerElements } : {}),
    fields: fieldsInput,
    optics: request.optics,
    script: request.script ?? undefined,
    audioReference: request.audioReference ?? undefined,
  });

  const warnings = [...compiled.warnings, ...audio.warnings];
  if (duration.provisional) {
    warnings.push(
      `Voice take ${audio.jobId} is still pending; this compilation and quote use the ${MAX_AUDIO_SECONDS} s worst case and resolve to the actual audio duration before any submission.`,
    );
  }

  // ---- frozen manifest v1 + canonical hashes (§5). Pending voice: the media part carries a
  // dependency placeholder (voice.jobId set, audio null) and is finalized after voice lands.
  const audioMedia: ManifestMediaEntry[] = audio.ready && audio.sha256
    ? [{
        kind: "audio",
        role: "reference_audio",
        ordinal: 1,
        sha256: audio.sha256,
        relativePath: audio.relativePath!,
        bytes: audio.bytes!,
        probe: { durationS: audio.durationS ?? undefined },
      }]
    : [];
  const manifest: SubmissionManifest = {
    manifestVersion: 1,
    compiler: { version: TEMPLATE_COMPILER_VERSION, motionPreset: { id: request.motionPreset.id, version: request.motionPreset.version } },
    provider: "minimax",
    model: "MiniMax-H3",
    mode: compiled.mode,
    finalPrompt: compiled.finalPrompt,
    request: { durationS: duration.resolvedSeconds, ratio: request.aspect, resolution: creationResolution },
    character: look ? { id: look.characterId, displayName: look.characterDisplayName } : null,
    look,
    media: [...imageMedia, ...audioMedia],
    voice: audio.present
      ? {
          jobId: audio.jobId,
          script: compiled.script,
          modelId: audio.modelId,
          voiceId: audio.voiceId,
          settings: audio.settings,
          inputCharacters: audio.inputCharacters,
          audio: audio.ready && audio.sha256
            ? {
                sha256: audio.sha256,
                relativePath: audio.relativePath!,
                bytes: audio.bytes!,
                durationS: audio.durationS,
                originalDurationS: audio.preparation?.derived ? audio.preparation.originalDurationS : null,
              }
            : null,
        }
      : null,
    recast: null,
    delivery: { soundtrack: request.deliverySoundtrack, trimRecipe: null, stitchRecipe: null },
    outputs: null,
  };
  const { manifest: frozenManifest, manifestSha256 } = finalizeManifest(manifest);

  // ---- local creation estimate on the verified cost engine (no invented camera fees)
  const estimate = estimateH3({
    resolution: creationResolution,
    outputSeconds: duration.resolvedSeconds,
    inputVideoSeconds: 0,
    referenceImages: imageMedia.length,
    audioReferences: audio.ready ? 1 : 0,
  });
  if (duration.provisional) {
    estimate.notes.push(`Worst-case ${MAX_AUDIO_SECONDS} s reserved while voice take ${audio.jobId} is pending; re-priced when the voice lands.`);
  }
  estimate.notes.push(`Rate basis ${MINIMAX_H3_RATE_V1.version} (checked ${MINIMAX_H3_RATE_V1.checkedAtIsoDate}).`);
  // I08 consumes these three amounts verbatim; the policy never re-derives a price.
  const alternatives = h3CostAlternatives(
    [
      {
        segmentIndex: 0,
        outputSeconds: duration.resolvedSeconds,
        imageCount: imageMedia.length,
        originalInputVideoClipsSeconds: [],
      },
    ],
    { operation: "generate" },
  );

  return {
    request,
    requestHash: semanticSha256(request),
    slot,
    scope: { episodeId, slotId },
    look,
    audio,
    duration,
    resolutionPolicy: request.resolutionPolicy,
    targetResolution: request.targetResolution,
    creationResolution,
    deliverySoundtrack: request.deliverySoundtrack,
    compiled,
    manifest: frozenManifest,
    manifestSha256,
    estimate,
    alternatives,
    warnings,
  };
}

/**
 * I08 server advice for one prepared template. Identity is the frozen template + character;
 * an unknown identity (no character/look) yields an explicit no-measured-rate state instead of
 * pooling other shots. The three amounts come from this shot's I07B alternatives.
 */
export function resolutionAdviceForTemplate(p: PreparedMotionTemplate): ResolutionAdvice | null {
  const mode = p.compiled.mode as BaseVideoMode;
  // Direct 2K is a deliberate paid strategy; preview_first is the studio default and leaves the
  // recommendation free to advise a different strategy without touching the form's choice.
  const explicitSelection = p.request.resolutionPolicy === "direct_2k" ? ("direct2K" as const) : null;
  return buildResolutionAdvice({
    alternatives: p.alternatives,
    identity: {
      mode,
      motionPresetId: p.request.motionPreset.id,
      motionPresetVersion: p.request.motionPreset.version,
      characterId: p.look?.characterId ?? null,
    },
    operator: {
      target: p.request.targetResolution,
      explicitSelection,
      assumedKeepRate: p.request.expectedKeepRate,
    },
  });
}

// ---------------------------------------------------------------- free door services (§6)

function validationOf(p: PreparedMotionTemplate) {
  return {
    ok: true as const,
    duration: {
      mode: p.duration.mode,
      resolvedSeconds: p.duration.resolvedSeconds,
      basis: p.duration.basis,
      provisional: p.duration.provisional,
    },
    resolution: { policy: p.resolutionPolicy, target: p.targetResolution, creationResolution: p.creationResolution },
    audio: {
      present: p.audio.present,
      ready: p.audio.ready,
      jobId: p.audio.jobId,
      path: p.audio.path,
      durationS: p.audio.durationS,
      dependsOn: p.audio.dependsOn,
      preparation: p.audio.preparation
        ? {
            derived: p.audio.preparation.derived,
            originalSha256: p.audio.preparation.originalSha256,
            originalBytes: p.audio.preparation.originalBytes,
            originalDurationS: p.audio.preparation.originalDurationS,
            preparedSha256: p.audio.preparation.sha256,
            preparedBytes: p.audio.preparation.bytes,
            preparedDurationS: p.audio.preparation.durationS,
          }
        : null,
    },
  };
}

/** POST /api/presets/compile — local prompt compilation only; no provider call of any kind. */
export async function compileMotionTemplateRequest(raw: unknown): Promise<CompilePresetResponseDto> {
  const p = await prepareMotionTemplateRequest(raw);
  return {
    compiled: {
      finalPrompt: p.compiled.finalPrompt,
      mode: p.compiled.mode as "t2va" | "ref2va",
      params: p.compiled.params as { mode: "t2va" | "ref2va"; duration: number; ratio: AspectRatio; resolution: Resolution },
      orderedMedia: p.compiled.orderedMedia,
      templateSnapshot: p.compiled.templateSnapshot,
      lookSnapshot: p.compiled.lookSnapshot,
      ...(p.compiled.optics ? { optics: p.compiled.optics } : {}),
      script: p.compiled.script,
      requestHash: p.requestHash,
      manifestSha256: p.manifestSha256,
    },
    validation: validationOf(p),
    warnings: p.warnings,
  };
}

/** POST /api/estimate/preset — local quote persisted for 5 minutes; no reservation, no job. */
export async function estimateMotionTemplateRequest(raw: unknown): Promise<EstimatePresetResponseDto> {
  const p = await prepareMotionTemplateRequest(raw);
  const quote = createJobQuote({
    requestHash: p.requestHash,
    manifestHash: p.manifestSha256,
    rateSnapshot: MINIMAX_H3_RATE_V1,
    estimate: p.estimate,
  });
  return {
    requestHash: p.requestHash,
    manifestHash: p.manifestSha256,
    quote: { id: quote.id, createdAt: quote.createdAt, expiresAt: quote.expiresAt },
    estimate: p.estimate,
    basis: {
      rateVersion: MINIMAX_H3_RATE_V1.version,
      rateSourceUrl: MINIMAX_H3_RATE_V1.sourceUrl,
      rateCheckedAtIsoDate: MINIMAX_H3_RATE_V1.checkedAtIsoDate,
      policy: p.resolutionPolicy,
      target: p.targetResolution,
      creationResolution: p.creationResolution,
      referenceImages: p.compiled.orderedMedia.filter((m) => m.role === "reference_image").length,
      audioReady: p.audio.ready,
      duration: validationOf(p).duration,
    },
    // I07B amounts + I08 advice, additive and flag-gated (advice is null when disabled).
    alternatives: p.alternatives,
    resolutionAdvice: resolutionAdviceForTemplate(p),
    warnings: p.warnings,
  };
}
// ---------------------------------------------------------------- pending-voice finalization (I03 paid path)
//
// Once a template job’s voice dependency lands, the runner resolves the exact duration with
// the §3.1 rounding rule and RECOMPILES the prompt from frozen data only: the look/order
// come from the provisional manifest snapshotted at admission, the fields/script/aspect from
// the frozen canonical request — never the current character_looks row, the catalog default
// or the (editable) episode slot. The final manifest hash and its provisional link are
// persisted before any paid request.

export type FinalizeMotionTemplateInput = {
  request: Record<string, unknown>; // frozen canonical TemplateRequest from admission
  provisional: { manifest: SubmissionManifest; manifestSha256: string };
  creationResolution: Resolution;
  audioPath: string; // resolved local voice take (job output or managed copy)
  audioDurationS: number | null; // known duration, if any; otherwise the snapshot probe decides
  /** I03d: original/prepared facts already captured by resolveAudio for this path. */
  audioPreparation?: PreparedReferenceAudio | null;
  voiceJobId: string | null;
};

export type FinalizeMotionTemplateResult = {
  /** Non-null ⇒ AUDIO_DURATION_CONFLICT: block the video, submit nothing, never clip. */
  conflict: string | null;
  manifest: SubmissionManifest | null;
  manifestSha256: string | null;
  provisionalManifestSha256: string;
  finalPrompt: string | null;
  /** Set only when duration was "auto": the resolved 4–15 s whole-second duration. */
  resolvedDurationS: number | null;
  audioManagedPath: string | null;
  audioDurationS: number | null;
};

export async function finalizePendingMotionTemplate(input: FinalizeMotionTemplateInput): Promise<FinalizeMotionTemplateResult> {
  const request = input.request as unknown as CanonicalTemplateRequest;
  const safeAudioPath = assertPathInsideWorkspace(input.audioPath);
  let preparation: PreparedReferenceAudio;
  if (input.audioPreparation && path.resolve(assertPathInsideWorkspace(input.audioPreparation.path)) === path.resolve(safeAudioPath)) {
    preparation = input.audioPreparation;
  } else {
    try {
      preparation = await prepareReferenceAudio(safeAudioPath, "The voice take");
    } catch (e) {
      if (e instanceof H3InputValidationError) {
        const conflict: FinalizeMotionTemplateResult = {
          conflict: `${e.message} Speech is never truncated.`,
          manifest: null, manifestSha256: null, provisionalManifestSha256: input.provisional.manifestSha256,
          finalPrompt: null, resolvedDurationS: null, audioManagedPath: null,
          audioDurationS: e.issues.some((i) => i.code === "AUDIO_DURATION") ? input.audioDurationS : null,
        };
        if (e.issues.some((i) => i.code === "AUDIO_DURATION")) return conflict;
        throw new TemplateRequestError(e.message, ["audioReference"]);
      }
      throw e;
    }
  }
  const snap = await snapshotAsset(preparation.path);
  if (snap.mediaKind !== "audio")
    throw new TemplateRequestError("The resolved voice take is not an audio file.", ["audioReference"]);
  // Hash/probe the actual copied bytes: prepared facts are only trusted when they describe
  // this exact snapshot. A changed/replaced file fails closed instead of inheriting stale
  // duration/hash metadata.
  const actual = await probe(snap.path);
  const actualIssues = inspectReferenceAudioProbe(actual, "The voice take");
  if (actualIssues.length) throw new TemplateRequestError(actualIssues.map((i) => i.message).join(" "), ["audioReference"]);
  if (snap.sha256 !== preparation.sha256 || Math.abs((actual.durationS ?? 0) - preparation.durationS) > 0.001)
    throw new TemplateRequestError("The prepared voice take changed after validation; re-prepare and quote again before submitting.", ["audioReference"]);
  const durationS = actual.durationS!;
  const conflictOf = (detail: string): FinalizeMotionTemplateResult => ({
    conflict: detail, manifest: null, manifestSha256: null, provisionalManifestSha256: input.provisional.manifestSha256,
    finalPrompt: null, resolvedDurationS: null, audioManagedPath: null, audioDurationS: durationS,
  });
  if (audioExceedsTemplateLimit(durationS))
    return conflictOf(`The voice line is ${durationS.toFixed(2)} s; motion-preset shots allow at most ${MAX_AUDIO_SECONDS} s of speech. Edit the line or supply a shorter take — speech is never truncated.`);
  if (request.duration !== "auto" && !explicitDurationCoversAudio(request.duration, durationS))
    return conflictOf(`explicit duration ${request.duration} s is shorter than the ${durationS.toFixed(2)} s voice line; lengthen the duration or edit the line — speech is never truncated.`);

  const resolved = request.duration === "auto" ? audioMatchedDuration(durationS) : request.duration;
  const m = input.provisional.manifest;
  const images = m.media
    .filter((e) => e.kind === "image" && e.role === "reference_image")
    .sort((a, b) => a.ordinal - b.ordinal);
  const look = m.look;
  const lookCount = look ? look.assets.length : 0;
  const compilerLook: CompilerLookSnapshot | null = look
    ? {
        characterId: look.characterId,
        characterName: m.character?.displayName ?? look.characterDisplayName,
        lookRevisionId: look.lookRevisionId,
        lookName: look.displayName,
        locked: true,
        references: images.slice(0, lookCount).map((e) => ({ id: e.sha256 })),
        continuityNotes: look.continuityNotes,
        visualStyle: look.visualLook ?? "",
      }
    : null;
  let pendingCompilerElements: ElementCompileSnapshot[] = [];
  if (request.elementRevisionIds?.length) {
    const resolvedElements = await resolveLockedElementSnapshots(request.elementRevisionIds);
    pendingCompilerElements = resolvedElements.map((el) => ({
      elementId: el.elementId,
      elementName: el.elementName,
      kind: el.kind,
      revisionId: el.revisionId,
      references: el.assets.map((a) => ({ id: a.assetSha256 })),
      hexPalette: el.hexPalette,
      continuityNotes: el.continuityNotes,
      visualStyle: el.visualStyle,
    }));
  }
  const compiled = compileMotionPreset({
    motionPreset: { id: request.motionPreset.id as MotionPresetId, version: request.motionPreset.version },
    duration: resolved,
    aspect: request.aspect,
    resolution: input.creationResolution,
    lookSnapshot: compilerLook,
    ...(pendingCompilerElements.length > 0 ? { elementSnapshots: pendingCompilerElements } : {}),
    fields: request.fields,
    optics: request.optics,
    script: request.script ?? undefined,
    audioReference: request.audioReference ?? undefined,
  });
  const finalManifest: SubmissionManifest = {
    ...structuredClone(m),
    finalPrompt: compiled.finalPrompt,
    request: { ...m.request, durationS: resolved },
    media: [...structuredClone(images), {
      kind: "audio", role: "reference_audio", ordinal: 1,
      sha256: snap.sha256, relativePath: snap.relativePath, bytes: snap.bytes, probe: { durationS },
    }],
    voice: m.voice
      ? {
          ...structuredClone(m.voice),
          jobId: input.voiceJobId ?? m.voice.jobId,
          audio: {
            sha256: snap.sha256,
            relativePath: snap.relativePath,
            bytes: snap.bytes,
            durationS,
            originalDurationS: preparation.derived ? preparation.originalDurationS : null,
          },
        }
      : null,
  };
  const { manifest, manifestSha256 } = finalizeManifest(finalManifest);
  return {
    conflict: null, manifest, manifestSha256, provisionalManifestSha256: input.provisional.manifestSha256,
    finalPrompt: compiled.finalPrompt, resolvedDurationS: request.duration === "auto" ? resolved : null,
    audioManagedPath: snap.path, audioDurationS: durationS,
  };
}
