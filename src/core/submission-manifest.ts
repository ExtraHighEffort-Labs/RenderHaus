import crypto from "node:crypto";
import { getDb, json } from "./db.js";

// Immutable submission contracts (higgsfield build spec §5) and the canonical hashing they
// rely on. The semantic hash covers everything that changes what is generated: exact final
// prompt bytes, model/mode/ratio/duration/resolution, and the ordered per-type media by
// content hash. It deliberately excludes rotating values — provider upload IDs, timestamps,
// signed URLs — which live only in the separately stored upload bindings.

// ---------------------------------------------------------------- canonical JSON + hashing

/** Deterministic UTF-8 JSON: object keys sorted, array order preserved, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  const keys = entries.map(([k]) => k).sort();
  const byKey = new Map(entries);
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(byKey.get(k))).join(",") + "}";
}

/** SHA-256 hex of the canonical UTF-8 JSON encoding of `value`. */
export function semanticSha256(value: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

// ---------------------------------------------------------------- look snapshots (§3.2, §5)

export type LookViewKind = "front_portrait" | "left_threequarter" | "right_threequarter" | "upper_body" | "full_body" | "other";

export const LOOK_VIEW_KINDS: LookViewKind[] = ["front_portrait", "left_threequarter", "right_threequarter", "upper_body", "full_body", "other"];

/** Entry of character_looks.ordered_assets_json. Ordinals are contiguous 1..n in locked order. */
export type LookAssetEntry = {
  assetSha256: string;
  displayName: string;
  ordinal: number;
  viewKind?: LookViewKind;
};

/** §3.2 exact voiceConfig shape: `{voiceId, settingsByModel: {[modelId]: {stability?, similarity_boost?}}}`. */
export type LookVoiceSettings = { stability?: number | null; similarity_boost?: number | null };
export type LookVoiceConfig = { voiceId: string | null; settingsByModel: Record<string, LookVoiceSettings> };

export type CharacterLookRow = {
  id: string;
  characterId: string;
  lookKey: string;
  revision: number;
  displayName: string;
  state: "draft" | "locked" | "archived";
  orderedAssets: LookAssetEntry[];
  continuityNotes: string;
  visualLook: string | null;
  voiceConfig: LookVoiceConfig | null;
  createdAt: number;
  updatedAt: number;
  lockedAt: number | null;
};

/**
 * The frozen look a manifest carries. Built only from a locked character_looks revision —
 * mutable drafts are never accepted as a production locked set, and no virtual look IDs exist.
 */
export type LookSnapshot = {
  lookRevisionId: string;
  characterId: string;
  characterDisplayName: string;
  lookKey: string;
  revision: number;
  displayName: string;
  continuityNotes: string;
  visualLook: string | null;
  voiceConfig: LookVoiceConfig | null;
  assets: LookAssetEntry[];
  lockedAt: number;
};

/** Contiguity/duplicate violations for ordered assets. Empty list means valid. */
export function orderedAssetsViolations(assets: LookAssetEntry[], { locked }: { locked: boolean }): string[] {
  const problems: string[] = [];
  const ordinals = assets.map((a) => a.ordinal).sort((a, b) => a - b);
  ordinals.forEach((o, i) => {
    if (o !== i + 1) problems.push(`ordinals must be contiguous 1..${assets.length}`);
  });
  if (new Set(assets.map((a) => a.assetSha256)).size !== assets.length) {
    if (locked) problems.push("a repeated file may not occupy two reference indices in a locked look");
  }
  for (const a of assets) {
    if (!/^[0-9a-f]{64}$/.test(a.assetSha256)) problems.push(`asset ${a.displayName}: sha256 must be 64 hex chars`);
    if (a.viewKind && !LOOK_VIEW_KINDS.includes(a.viewKind)) problems.push(`asset ${a.displayName}: unknown viewKind ${a.viewKind}`);
  }
  return [...new Set(problems)];
}

function lookRow(r: Record<string, any>): CharacterLookRow {
  return {
    id: r.id,
    characterId: r.character_id,
    lookKey: r.look_key,
    revision: r.revision,
    displayName: r.display_name,
    state: r.state,
    orderedAssets: json(r.ordered_assets_json, [] as LookAssetEntry[]),
    continuityNotes: r.continuity_notes ?? "",
    visualLook: r.visual_look,
    voiceConfig: json(r.voice_config_json, null),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lockedAt: r.locked_at,
  };
}

export function getCharacterLook(id: string): CharacterLookRow | null {
  const r = getDb().prepare("SELECT * FROM character_looks WHERE id = ?").get(id) as Record<string, any> | undefined;
  return r ? lookRow(r) : null;
}

export function listCharacterLooks(characterId: string): CharacterLookRow[] {
  return (getDb().prepare("SELECT * FROM character_looks WHERE character_id = ? ORDER BY created_at, revision").all(characterId) as Record<string, any>[]).map(lookRow);
}

// ---------------------------------------------------------------- resolveLookSnapshot boundary

export type LookResolutionErrorCode = "CHARACTER_NOT_FOUND" | "CHARACTER_ARCHIVED" | "LOOK_NOT_FOUND" | "LOOK_NOT_LOCKED" | "LOOK_ARCHIVED" | "NO_DEFAULT_LOOK";

export class LookResolutionError extends Error {
  constructor(public code: LookResolutionErrorCode, message: string) {
    super(message);
  }
}

export type ResolveLookInput = { characterId?: string | null; lookRevisionId?: string | null };

/**
 * Stable boundary every submission path uses to obtain the immutable look for a job.
 * Requires a locked (non-archived) character_looks revision; drafts are rejected rather than
 * snapshotted, and characters without a migrated default look (until I05) resolve to nothing.
 */
export function resolveLookSnapshot(input: ResolveLookInput): LookSnapshot {
  const d = getDb();
  let lookId: string | null = input.lookRevisionId ?? null;
  if (!lookId) {
    if (!input.characterId) throw new LookResolutionError("LOOK_NOT_FOUND", "A locked character look is required for this template.");
    const preset = d.prepare("SELECT id, default_look_id, archived_at FROM presets WHERE id = ?").get(input.characterId) as
      | { id: string; default_look_id: string | null; archived_at: number | null }
      | undefined;
    if (!preset) throw new LookResolutionError("CHARACTER_NOT_FOUND", `No character ${input.characterId}.`);
    if (preset.archived_at != null) throw new LookResolutionError("CHARACTER_ARCHIVED", `Character is archived.`);
    lookId = preset.default_look_id;
    if (!lookId) throw new LookResolutionError("NO_DEFAULT_LOOK", `Character has no default look yet; migrate and lock a look first.`);
  }
  const r = d.prepare("SELECT * FROM character_looks WHERE id = ?").get(lookId) as Record<string, any> | undefined;
  if (!r) throw new LookResolutionError("LOOK_NOT_FOUND", `No look revision ${lookId}.`);
  const look = lookRow(r);
  if (look.state === "draft") throw new LookResolutionError("LOOK_NOT_LOCKED", `Look "${look.displayName}" is still a draft; lock it (or explicitly snapshot the draft) before submitting.`);
  if (look.state === "archived") throw new LookResolutionError("LOOK_ARCHIVED", `Look "${look.displayName}" is archived; choose another look.`);
  const problems = orderedAssetsViolations(look.orderedAssets, { locked: true });
  if (problems.length) throw new LookResolutionError("LOOK_NOT_LOCKED", `Locked look is invalid: ${problems.join("; ")}`);
  const preset = d.prepare("SELECT name, archived_at FROM presets WHERE id = ?").get(look.characterId) as { name: string; archived_at: number | null } | undefined;
  if (!preset) throw new LookResolutionError("CHARACTER_NOT_FOUND", `Look references missing character ${look.characterId}.`);
  if (preset.archived_at != null) throw new LookResolutionError("CHARACTER_ARCHIVED", `Character is archived.`);
  return deepFreeze({
    lookRevisionId: look.id,
    characterId: look.characterId,
    characterDisplayName: preset.name,
    lookKey: look.lookKey,
    revision: look.revision,
    displayName: look.displayName,
    continuityNotes: look.continuityNotes,
    visualLook: look.visualLook,
    voiceConfig: look.voiceConfig,
    assets: [...look.orderedAssets].sort((a, b) => a.ordinal - b.ordinal),
    lockedAt: look.lockedAt ?? look.updatedAt,
  });
}

// ---------------------------------------------------------------- manifest v1 (§5)

export const MANIFEST_VERSION = 1 as const;

export type ManifestMediaKind = "image" | "video" | "audio";
export type ManifestMediaRole = "reference_image" | "reference_video" | "reference_audio" | "first_frame" | "last_frame" | "base_video";

/** Local probe facts recorded next to each media entry (never invented from the filename). */
export type ManifestMediaProbe = {
  container?: string;
  videoCodec?: string | null;
  audioCodec?: string | null;
  width?: number;
  height?: number;
  fps?: number;
  durationS?: number;
} | null;

/** Ordered per-type media entry. Ordinals are contiguous 1..n within each kind, in encounter order. */
export type ManifestMediaEntry = {
  kind: ManifestMediaKind;
  role: ManifestMediaRole;
  ordinal: number;
  sha256: string;
  relativePath: string;
  bytes: number;
  probe: ManifestMediaProbe;
  /**
   * I07C additive metadata for a provider-bound derivative (Recast chunk / voice slice).
   * The digest is the immutable source the derivative was produced from, so a replay can
   * prove "same original bytes" without regenerating from a mutable path. Absent on
   * directly-snapshotted inputs and on pre-I07C manifests.
   */
  derivedFromSha256?: string;
  transform?: "recast-cut" | "recast-audio-slice" | "voice-audio-slice";
};

/**
 * I07C: the exact provider-bound inputs of one H3 task segment, frozen with the manifest.
 * `segmentIndex` is 1-based and matches provider_task_costs.segment_index. `preparedMedia`
 * is in provider request order; ordinals are contiguous per kind within this segment.
 * `text` is the exact text item sent (normally the manifest's finalPrompt).
 */
export type ManifestSegmentInput = {
  preparationVersion: 1;
  segmentIndex: number;
  text: string;
  textSha256: string;
  preparedMedia: ManifestMediaEntry[];
};

export type ManifestVoice = {
  jobId: string | null;
  script: string | null; // frozen normalized script, exactly the TTS input
  modelId: string | null;
  /** Resolved ElevenLabs voice id actually sent (I06c). Optional: legacy manifests predate it; new builders must populate it. */
  voiceId?: string | null;
  settings: LookVoiceSettings | null;
  inputCharacters: number | null;
  audio: { sha256: string; relativePath: string; bytes: number; durationS: number | null; originalDurationS: number | null } | null;
};

export type ManifestCastLook = {
  castIndex: number;
  characterId: string;
  characterName: string;
  lookRevisionId: string;
  lookName: string;
  revision: number;
  imageSha256s: string[];
};

export type ManifestRecastSegment = {
  segmentIndex: number;
  sourceRange: { startS: number; endS: number };
  sourceSha256: string;
  sourceRelativePath: string;
  durationParam: number;
  /**
   * I07C additive mirror of SubmissionManifest.segments[].preparedMedia for this segment,
   * so the recast record remains self-describing. Legacy records omit it and are not
   * fallback-replayable (the exact provider-bound slices cannot be established).
   */
  preparedMedia?: ManifestMediaEntry[];
};

export type ManifestDelivery = {
  soundtrack: "h3" | "voice" | "source" | null;
  trimRecipe: unknown | null; // recorded trim/stitch recipe; shape owned by the run/assembly code
  stitchRecipe: unknown | null;
};

export type ManifestOutputs = {
  rawOutput: { relativePath: string; sha256: string | null } | null;
  derivedOutputs: { relativePath: string; sha256: string | null; kind: ManifestMediaKind }[];
};

/** App generation mode, aligned with h3plan's H3Mode plus the composite lanes and TTS. */
export type ManifestMode = "t2va" | "fl2va" | "ref2va" | "recast" | "upscale" | "tts" | "sound_effect" | "image" | "lipsync";

/**
 * The immutable submission manifest. Contains no provider upload IDs, no timestamps and no
 * secrets: those rotate per attempt or must never exist here. `uploads` in the persisted
 * record below is the only place upload IDs appear.
 */
export type SubmissionManifest = {
  manifestVersion: typeof MANIFEST_VERSION;
  compiler: { version: string; motionPreset: { id: string; version: number } | null };
  provider: string;
  model: string;
  mode: ManifestMode;
  finalPrompt: string; // exact bytes of the text item (empty for voice jobs)
  request: { durationS: number | null; ratio: string | null; resolution: "768P" | "2K" | null };
  character: { id: string; displayName: string } | null;
  look: LookSnapshot | null;
  media: ManifestMediaEntry[];
  /**
   * I07C: exact per-segment provider-bound inputs. Additive optional metadata: manifests
   * written before I07C have no entries and are never repaired from current files.
   */
  segments?: ManifestSegmentInput[];
  voice: ManifestVoice | null;
  recast: { segments: ManifestRecastSegment[]; castLooks?: ManifestCastLook[] } | null;
  delivery: ManifestDelivery | null;
  outputs: ManifestOutputs | null; // filled as raw provider outputs land; inputs stay frozen
};

/** Rotating upload identity for one media entry. Never part of the semantic hash. */
export type UploadBinding = {
  role: ManifestMediaRole;
  ordinal: number;
  provider: "minimax" | "elevenlabs";
  providerFileId: string; // int64-safe string
  uploadedAt: number;
};

export type PersistedSubmissionRecord = { manifest: SubmissionManifest; uploads: UploadBinding[] };

/** Field names that must never appear inside a manifest (they rotate or leak per-attempt state). */
const ROTATING_FIELD_NAMES = new Set(["providerFileId", "uploadId", "uploadedAt", "taskId", "callbackUrl", "signedUrl", "apiKey", "authorization"]);

function findRotatingFields(value: unknown, trail: string, hits: string[]): void {
  if (value == null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => findRotatingFields(v, `${trail}[${i}]`, hits));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (ROTATING_FIELD_NAMES.has(k)) hits.push(trail ? `${trail}.${k}` : k);
    findRotatingFields(v, trail ? `${trail}.${k}` : k, hits);
  }
}

/** Structural violations of the manifest v1 contract. Empty list means valid. */
export function manifestViolations(manifest: SubmissionManifest): string[] {
  const problems: string[] = [];
  if (manifest.manifestVersion !== MANIFEST_VERSION) problems.push(`manifestVersion must be ${MANIFEST_VERSION}`);
  if (typeof manifest.finalPrompt !== "string") problems.push("finalPrompt must be a string");
  if (!manifest.model) problems.push("model is required");
  if (!manifest.compiler?.version) problems.push("compiler.version is required");
  for (const kind of ["image", "video", "audio"] as ManifestMediaKind[]) {
    const ordinals = manifest.media.filter((m) => m.kind === kind).map((m) => m.ordinal).sort((a, b) => a - b);
    ordinals.forEach((o, i) => {
      if (o !== i + 1) problems.push(`${kind} media ordinals must be contiguous 1..${ordinals.length}`);
    });
  }
  for (const m of manifest.media) {
    if (!/^[0-9a-f]{64}$/.test(m.sha256)) problems.push(`${m.role} ${m.ordinal}: sha256 must be 64 hex chars`);
    if (!Number.isInteger(m.bytes) || m.bytes < 0) problems.push(`${m.role} ${m.ordinal}: bytes must be a nonnegative integer`);
    if (m.bytes === 0) problems.push(`${m.role} ${m.ordinal}: empty media entry`);
    if (m.derivedFromSha256 != null && !/^[0-9a-f]{64}$/.test(m.derivedFromSha256)) {
      problems.push(`${m.role} ${m.ordinal}: derivedFromSha256 must be 64 hex chars`);
    }
  }
  if (manifest.segments) {
    const indices = manifest.segments.map((s) => s.segmentIndex).sort((a, b) => a - b);
    indices.forEach((n, i) => {
      if (n !== i + 1) problems.push("segment inputs must be contiguous 1..n");
    });
    for (const s of manifest.segments) {
      if (s.preparationVersion !== 1) problems.push(`segment ${s.segmentIndex}: unknown preparationVersion`);
      if (s.textSha256 !== crypto.createHash("sha256").update(s.text, "utf8").digest("hex")) {
        problems.push(`segment ${s.segmentIndex}: textSha256 does not match its exact text bytes`);
      }
      if (s.preparedMedia.some((m) => m.role === "base_video")) {
        problems.push(`segment ${s.segmentIndex}: base_video must not appear among original inputs`);
      }
      for (const kind of ["image", "video", "audio"] as ManifestMediaKind[]) {
        const ordinals = s.preparedMedia.filter((m) => m.kind === kind).map((m) => m.ordinal).sort((a, b) => a - b);
        ordinals.forEach((o, i) => {
          if (o !== i + 1) problems.push(`segment ${s.segmentIndex}: ${kind} ordinals must be contiguous 1..${ordinals.length}`);
        });
      }
    }
  }
  if (manifest.look) {
    const lookProblems = orderedAssetsViolations(manifest.look.assets, { locked: true });
    problems.push(...lookProblems.map((p) => `look: ${p}`));
  }
  const rotating = [] as string[];
  findRotatingFields(manifest, "", rotating);
  if (rotating.length) problems.push(`rotating/secret fields must stay out of the manifest: ${[...new Set(rotating)].join(", ")}`);
  return problems;
}

/** Best-effort deep freeze so a finalized manifest cannot be mutated in memory. */
export function deepFreeze<T>(value: T): T {
  if (value == null || typeof value !== "object") return value;
  for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  return Object.freeze(value);
}

/** Validate and freeze a manifest, returning it with its canonical semantic hash. */
export function finalizeManifest(manifest: SubmissionManifest): { manifest: SubmissionManifest; manifestSha256: string } {
  const problems = manifestViolations(manifest);
  if (problems.length) throw new Error(`Invalid submission manifest: ${problems.join("; ")}`);
  return { manifest: deepFreeze(manifest), manifestSha256: semanticSha256(manifest) };
}

/** The semantic hash of a manifest; identical inputs hash identically regardless of key order. */
export function manifestSha256(manifest: SubmissionManifest): string {
  return semanticSha256(manifest);
}

/** Pair a manifest with its rotating upload bindings for persistence. Hash-relevant content stays in the manifest. */
export function persistedSubmission(manifest: SubmissionManifest, uploads: UploadBinding[] = []): PersistedSubmissionRecord {
  return { manifest, uploads };
}
