import path from "node:path";
import { estimateEl, estimateH3, quoteVoice, type CostEstimate } from "./cost.js";
import { getDb } from "./db.js";
import { newId } from "./ids.js";
import { sha256File } from "./media.js";
import { getDataDir } from "./paths.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot, type AssetSnapshot } from "./asset-store.js";
import { PlanError, LIMITS, type CastMember, type GenerateInput, type H3Params, type RecastInput } from "./h3plan.js";
import { createJob, getJob, type Job, type JobKind, type Lane } from "./jobs.js";
import { BudgetError, assertWithinBudget, providerExposure } from "./spend.js";
import { getSettings, isDryRunEnabled } from "./settings.js";
import { getStudioContext } from "./studio-context.js";
import { ProviderError } from "./providers/errors.js";
import {
  ELEVENLABS_RATE_V1,
  MINIMAX_H3_RATE_V1,
  adjustBudgetReservation,
  atomicWrite,
  attachSubmissionOperationJob,
  bindSubmissionOperation,
  createBudgetReservation,
  createJobProvenance,
  getActiveRegenerationForParent,
  getBudgetReservation,
  getJobProvenance,
  getJobQuote,
  getSubmissionOperation,
  quoteIsFresh,
  releaseBudgetReservation,
  usdToMicroUsd,
  IdempotencyConflictError,
  jobKindToOperation,
  type JobOperation,
  type RateSnapshot,
} from "./provenance.js";
import {
  finalizeManifest,
  MANIFEST_VERSION,
  manifestSha256,
  semanticSha256,
  type ManifestMediaEntry,
  type ManifestMediaKind,
  type ManifestMediaProbe,
  type ManifestMediaRole,
  type ManifestRecastSegment,
  type LookVoiceSettings,
  type ManifestSegmentInput,
  type ManifestVoice,
  type SubmissionManifest,
  type UploadBinding,
} from "./submission-manifest.js";
import { captureConnection, MissingKeyError, type ProviderId } from "./secrets.js";
import { voiceProvenanceForJob } from "./voice-provenance.js";
import type { AudioRef } from "./h3plan.js";
import {
  legacySourceTaskManifest,
  manifestProbeOf,
  originalInputFacts,
  prepareExactOriginalInputs,
  verifiedRawOutputPath,
} from "./h3-regeneration.js";

// Shared atomic admission (higgsfield build spec §5.1/§9) — the single boundary every submit
// door uses: raw Generate, Recast, Voice, Upscale and reroll. Idempotency keys are looked up
// against a canonical hash of the incoming request BEFORE any fresh quote/media/key
// revalidation, so a same-key retry after a lost response replays its job. New operations
// validate and prepare first (planning + immutable asset snapshots), then one BEGIN IMMEDIATE
// transaction rechecks the key, recomputes settled+reserved exposure, verifies the cap and
// quote identity, and creates job + provenance + reservation + operation binding together.
// Provider network calls happen only after that transaction commits.

// ---------------------------------------------------------------- errors

export type AdmissionErrorCode = "IDEMPOTENCY_CONFLICT" | "QUOTE_STALE" | "BUDGET_EXCEEDED" | "PARENT_UPGRADE_BLOCKED";

export class AdmissionError extends Error {
  constructor(
    public readonly code: AdmissionErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AdmissionError";
  }
}

// ---------------------------------------------------------------- canonical request hashing

/** Media enters the semantic request hash as its content digest, never as a rotating path. */
function digestOf(p: string): string {
  try {
    return sha256File(p);
  } catch {
    throw new PlanError(`Reference media not readable: ${p}`);
  }
}

const digestsOf = (ps?: string[]): string[] => (ps ?? []).map(digestOf);

function audioRefHash(ref: AudioRef | null | undefined): { jobId: string } | { sha256: string } | null {
  if (!ref || (!ref.jobId && !ref.path)) return null;
  if (ref.jobId) return { jobId: ref.jobId };
  return { sha256: digestOf(ref.path!) };
}

export type RequestScope = { episodeId?: string | null; slotId?: string | null };

export async function hashGenerateRequest(input: GenerateInput, scope: RequestScope = {}): Promise<string> {
  return semanticSha256({
    kind: "generate",
    prompt: input.prompt,
    mode: input.mode,
    duration: input.duration ?? null,
    resolution: input.resolution ?? null,
    aspect: input.aspect ?? null,
    firstFrame: input.firstFrame ? digestOf(input.firstFrame) : null,
    lastFrame: input.lastFrame ? digestOf(input.lastFrame) : null,
    referenceImages: digestsOf(input.referenceImages),
    referenceVideos: digestsOf(input.referenceVideos),
    audioReference: audioRefHash(input.audioReference),
    episodeId: scope.episodeId ?? null,
    slotId: scope.slotId ?? null,
  });
}

export async function hashRecastRequest(input: RecastInput, scope: RequestScope = {}): Promise<string> {
  return semanticSha256({
    kind: "recast",
    sourceVideo: digestOf(input.sourceVideo),
    cast: (input.cast ?? []).map((c) => "path" in c
      ? { sha256: digestOf(c.path), name: c.name?.trim() || null }
      : { characterId: c.characterId, lookRevisionId: c.lookRevisionId, imageIndices: c.imageIndices }),
    mappingPrompt: input.mappingPrompt,
    resolution: input.resolution ?? null,
    audioReference: audioRefHash(input.audioReference),
    soundtrack: input.soundtrack ?? null,
    episodeId: scope.episodeId ?? null,
    slotId: scope.slotId ?? null,
  });
}

export async function hashVoiceRequest(input: { text: string; voiceId?: string; preset?: string; modelTier?: string; modelId?: string; lookRevisionId?: string; voiceSettings?: unknown }, scope: RequestScope = {}): Promise<string> {
  return semanticSha256({
    kind: "voice",
    ...(input.voiceSettings ? { voiceSettings: input.voiceSettings } : {}),
    text: input.text,
    voiceId: input.voiceId?.trim() || null,
    preset: input.preset?.trim() || null,
    modelTier: input.modelTier ?? null,
    modelId: input.modelId ?? null,
    lookRevisionId: input.lookRevisionId?.trim() || null,
    episodeId: scope.episodeId ?? null,
    slotId: scope.slotId ?? null,
  });
}

export function hashUpscaleRequest(jobId: string): string {
  return semanticSha256({ kind: "regenerate", jobId });
}

export function hashRerollRequest(jobId: string): string {
  return semanticSha256({ kind: "reroll", jobId });
}

// ---------------------------------------------------------------- idempotent replay (fast path)

/**
 * Look up an idempotency key against the canonical request hash before any fresh validation.
 * Same key + same hash returns the bound job (even after quote expiry or later look changes);
 * same key + different hash is a conflict. Returns null when the key is unbound.
 */
export function replaySubmissionOperation(idempotencyKey: string, requestHash: string): Job | null {
  const op = getSubmissionOperation(idempotencyKey.trim());
  if (!op) return null;
  if (op.requestHash !== requestHash) {
    throw new AdmissionError(
      "IDEMPOTENCY_CONFLICT",
      `Idempotency key ${idempotencyKey} was already used with a different request body; nothing was submitted for this attempt.`,
    );
  }
  return op.jobId ? getJob(op.jobId) : null;
}

// ---------------------------------------------------------------- immutable input freezing (§5)

export const RAW_COMPILER_VERSION = "h3studio-raw-v1";
export const H3_MODEL_ID = "MiniMax-H3";

function probeMetaOf(s: AssetSnapshot): ManifestMediaProbe {
  return manifestProbeOf(s.probe);
}

const pendingVoiceEntry = (jobId: string): ManifestVoice => ({ jobId, script: null, modelId: null, voiceId: null, settings: null, inputCharacters: null, audio: null });

export type FrozenH3Inputs = {
  /** Params with every input path replaced by its immutable managed asset copy. */
  params: H3Params;
  /** Final manifest, or null while a voice dependency is still pending. */
  manifest: SubmissionManifest | null;
  /** Provisional manifest (and hash) persisted with the job while the voice is pending. */
  provisional: { manifest: SubmissionManifest; manifestSha256: string } | null;
  inputVideoSeconds: number;
  /** Original reference-video clip durations in role/encounter order (each is quoted separately). */
  originalInputVideoClipsSeconds: number[];
  /** I07C: exact provider-bound inputs per segment (1-based), frozen with the manifest. */
  segments: ManifestSegmentInput[];
  imageCount: number;
  hasAudio: boolean;
};

/** The frozen manifest identity backing a quote/admission (§5/§8.1). */
export function frozenManifestHash(frozen: FrozenH3Inputs): string | null {
  return frozen.manifest ? manifestSha256(frozen.manifest) : (frozen.provisional?.manifestSha256 ?? null);
}

/** Facts a quote/settlement needs for one frozen segment, keyed by the 1-based segment index. */
export type FrozenSegmentQuoteFacts = {
  videoClips: number[];
  videoSeconds: number;
  imageCount: number;
  audioCount: number;
};

/** Exact prepared facts for one segment, or null when the frozen record predates them. */
export function frozenSegmentFacts(
  manifest: SubmissionManifest | null | undefined,
  segmentIndex: number,
): FrozenSegmentQuoteFacts | null {
  if (!manifest) return null;
  const facts = originalInputFacts(manifest, segmentIndex);
  if (!facts) return null;
  return {
    videoClips: facts.videoClips.map((c) => c.durationS),
    videoSeconds: facts.videoSeconds,
    imageCount: facts.imageCount,
    audioCount: facts.audioCount,
  };
}

/**
 * Copy every role-bearing input of a planned H3 job into the immutable asset store and build
 * its submission manifest. Reference role order and the exact final prompt are preserved;
 * params are remapped to the managed copies so later edits of the originals cannot change a
 * queued or rerolled take.
 */
export async function freezeH3Inputs(params: H3Params, opts: { pendingVoiceJobId?: string | null } = {}): Promise<FrozenH3Inputs> {
  const p = structuredClone(params);
  const media: ManifestMediaEntry[] = [];
  const ordinals: Record<ManifestMediaKind, number> = { image: 0, video: 0, audio: 0 };
  const entryByPath = new Map<string, ManifestMediaEntry>();
  const snap = async (abs: string, kind: ManifestMediaKind, role: ManifestMediaRole): Promise<AssetSnapshot> => {
    const s = await snapshotAsset(abs);
    if (s.mediaKind !== kind) throw new PlanError(`${path.basename(abs)} is a ${s.mediaKind} file, expected ${kind}.`);
    ordinals[kind]++;
    const entry: ManifestMediaEntry = { kind, role, ordinal: ordinals[kind], sha256: s.sha256, relativePath: s.relativePath, bytes: s.bytes, probe: probeMetaOf(s) };
    media.push(entry);
    entryByPath.set(path.resolve(s.path), entry);
    return s;
  };

  let voice: ManifestVoice | null = null;
  let audioSnapshot: AssetSnapshot | null = null;
  let recastSegments: ManifestRecastSegment[] | null = null;

  if (p.mode === "recast") {
    const src = await snap(p.sourceVideo!, "video", "reference_video");
    p.sourceVideo = src.path;
    const cast: CastMember[] = [];
    const images: string[] = [];
    for (const c of p.cast ?? []) {
      const paths: string[] = [];
      for (const [index, image] of (c.paths ?? [c.path]).entries()) {
        // A look's stored digest is authoritative, including when finalizing a pending voice.
        const expected = c.frozenLook?.imageSha256s[index];
        if (expected) {
          const stored = getAssetSnapshot(expected);
          if (!stored) throw new PlanError(`Frozen look image ${expected} is missing.`);
          await verifyAssetSnapshot(stored);
        }
        const s = await snap(image, "image", "reference_image");
        if (expected && s.sha256 !== expected) throw new PlanError(`Frozen look image ${expected} changed.`);
        paths.push(s.path);
        images.push(s.path);
      }
      cast.push({ ...c, path: paths[0], ...(c.paths ? { paths } : {}) });
    }
    p.cast = cast;
    p.referenceImages = images;
    recastSegments = p.segments.map((s) => ({
      segmentIndex: s.index + 1,
      sourceRange: { startS: s.start, endS: s.end },
      sourceSha256: src.sha256,
      sourceRelativePath: src.relativePath,
      durationParam: s.durationParam,
    }));
  } else {
    if (p.firstFrame) p.firstFrame = (await snap(p.firstFrame, "image", "first_frame")).path;
    if (p.lastFrame) p.lastFrame = (await snap(p.lastFrame, "image", "last_frame")).path;
    const vids: string[] = [];
    for (const v of p.referenceVideos) vids.push((await snap(v, "video", "reference_video")).path);
    p.referenceVideos = vids;
    const imgs: string[] = [];
    for (const img of p.referenceImages) imgs.push((await snap(img, "image", "reference_image")).path);
    p.referenceImages = imgs;
  }

  if (p.audioPath) {
    audioSnapshot = await snap(p.audioPath, "audio", "reference_audio");
    p.audioPath = audioSnapshot.path;
  } else if (opts.pendingVoiceJobId) {
    voice = pendingVoiceEntry(opts.pendingVoiceJobId);
  }
  if (audioSnapshot) {
    voice = {
      jobId: p.audioReference?.jobId ?? null,
      script: null,
      modelId: null,
      voiceId: null,
      settings: null,
      inputCharacters: null,
      audio: {
        sha256: audioSnapshot.sha256,
        relativePath: audioSnapshot.relativePath,
        bytes: audioSnapshot.bytes,
        durationS: audioSnapshot.probe.durationS,
        originalDurationS: null,
      },
    };
  }
  // I06c: a voice job's reference audio keeps its resolved TTS provenance — voice id, model,
  // effective settings and the raw script — read from the voice job's frozen params, never
  // from the (mutable) character/look. Legacy voice jobs without frozen params stay null.
  const voiceJobId = p.audioReference?.jobId ?? null;
  if (voiceJobId && voice) {
    const vp = voiceProvenanceForJob(voiceJobId);
    if (vp && vp.script !== null && vp.modelId !== null) {
      voice = {
        ...voice,
        script: vp.script,
        modelId: vp.modelId,
        voiceId: vp.voiceId,
        settings: vp.settings,
        inputCharacters: vp.inputCharacters,
      };
    }
  }

  const pending = !audioSnapshot && !!opts.pendingVoiceJobId;
  // I07C: prepare the actual provider-bound segment inputs now, before the final quote and
  // admission. While a voice dependency is still pending the audio slices do not exist yet;
  // preparation is deferred to the single post-landing finalization pass (§5).
  let preparedSegments: ManifestSegmentInput[] = [];
  if (!pending && p.mode !== "upscale") {
    const prepared = await prepareExactOriginalInputs(p, entryByPath);
    preparedSegments = prepared.segments;
    if (recastSegments) {
      recastSegments = recastSegments.map((s) => ({
        ...s,
        preparedMedia: structuredClone(prepared.recastPreparedMedia.get(s.segmentIndex) ?? []),
      }));
    }
  }

  const manifest: SubmissionManifest = {
    manifestVersion: MANIFEST_VERSION,
    compiler: { version: RAW_COMPILER_VERSION, motionPreset: null },
    provider: "minimax",
    model: H3_MODEL_ID,
    mode: p.mode,
    finalPrompt: p.finalPrompt,
    request: { durationS: typeof p.duration === "number" ? p.duration : null, ratio: p.ratio, resolution: p.resolution },
    character: null,
    look: null,
    media,
    ...(preparedSegments.length ? { segments: structuredClone(preparedSegments) } : {}),
    voice,
    recast: recastSegments ? { segments: recastSegments, ...(p.cast?.some((c) => c.frozenLook) ? { castLooks: p.cast.flatMap((c) => c.frozenLook ? [c.frozenLook] : []) } : {}) } : null,
    delivery: { soundtrack: p.soundtrack, trimRecipe: null, stitchRecipe: null },
    outputs: null,
  };

  const inputVideoSeconds = media.filter((m) => m.kind === "video").reduce((a, m) => a + (m.probe?.durationS ?? 0), 0);
  const originalInputVideoClipsSeconds = media
    .filter((m) => m.kind === "video" && m.role === "reference_video")
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((m) => m.probe?.durationS ?? 0);
  const imageCount = media.filter((m) => m.kind === "image").length;
  if (pending) {
    return { params: p, manifest: null, provisional: { manifest, manifestSha256: manifestSha256(manifest) }, inputVideoSeconds, originalInputVideoClipsSeconds, segments: [], imageCount, hasAudio: true };
  }
  return { params: p, manifest, provisional: null, inputVideoSeconds, originalInputVideoClipsSeconds, segments: structuredClone(preparedSegments), imageCount, hasAudio: !!audioSnapshot };
}

/**
 * Freeze a 2K regeneration against its parent: reuse the parent's frozen manifest media
 * (original role order and hashes) and add each snapshotted raw 768P segment output as a
 * base_video entry. Raw outputs are never re-read from a mutable `seg.output` when the
 * recorded managed snapshot is missing; a legacy parent becomes source-task-only.
 */
export async function freezeUpscaleInputs(parent: Job): Promise<{
  manifest: SubmissionManifest;
  manifestSha256: string;
  sourceInputsReplayable: boolean;
  sourceInputsReason: string | null;
}> {
  const pp = parent.params as H3Params;
  if (pp.mode === "upscale") throw new PlanError("Cannot regenerate an already-2K take.");
  const parentProv = getJobProvenance(parent.id);

  if (!parentProv) {
    // §5 migration step 4: a legacy take keeps only a source-task route. Do not snapshot
    // current files and pretend they are the original inputs.
    const manifest = legacySourceTaskManifest(parent);
    const { manifestSha256: hash } = finalizeManifest(manifest);
    return {
      manifest,
      manifestSha256: hash,
      sourceInputsReplayable: false,
      sourceInputsReason: "This take predates frozen input records; exact original inputs cannot be established, so base_video fallback is unavailable and current files are never substituted.",
    };
  }

  const m = structuredClone(parentProv.manifest.manifest);
  const counters: Record<ManifestMediaKind, number> = { image: 0, video: 0, audio: 0 };
  for (const e of m.media) counters[e.kind] = Math.max(counters[e.kind], e.ordinal);
  const appended: ManifestMediaEntry[] = [];
  for (const seg of pp.segments) {
    const record = seg.rawOutputMedia;
    if (!record) continue; // fallback is unavailable for this segment; source-task may still work
    try {
      await verifiedRawOutputPath(record);
    } catch {
      continue; // eligibility reports the exact unavailable/tampered reason
    }
    counters.video++;
    appended.push({
      kind: "video",
      role: "base_video",
      ordinal: counters.video,
      sha256: record.sha256,
      relativePath: record.relativePath,
      bytes: record.bytes,
      probe: structuredClone(record.probe),
    });
  }
  const manifest: SubmissionManifest = {
    ...m,
    mode: "upscale",
    finalPrompt: pp.finalPrompt,
    request: { durationS: null, ratio: null, resolution: "2K" },
    media: [...m.media, ...appended],
    delivery: null,
    outputs: null,
  };
  const { manifestSha256: hash } = finalizeManifest(manifest);
  const recastNeedsSlices = pp.mode === "recast";
  const hasAllSegmentInputs = !!m.segments && m.segments.length === (pp.segments?.length ?? 0);
  const sourceInputsReplayable = !recastNeedsSlices || hasAllSegmentInputs;
  return {
    manifest,
    manifestSha256: hash,
    sourceInputsReplayable,
    sourceInputsReason: sourceInputsReplayable
      ? null
      : "This recast take predates frozen provider-bound segment slices; exact fallback inputs cannot be established, so base_video fallback is unavailable.",
  };
}

/**
 * Manifest for an ElevenLabs voice job: the frozen script is the exact TTS input, and the
 * resolved voice id plus effective settings ride along (I06c) so the semantic hash changes
 * with either. Rerolls freeze the same fields from the original job's params.
 */
export function voiceManifest(p: { text: string; modelId: string; characters: number; voiceId?: string | null; voiceSettings?: { stability?: number; similarity_boost?: number } | null }): SubmissionManifest {
  return {
    manifestVersion: MANIFEST_VERSION,
    compiler: { version: RAW_COMPILER_VERSION, motionPreset: null },
    provider: "elevenlabs",
    model: p.modelId,
    mode: "tts",
    finalPrompt: "",
    request: { durationS: null, ratio: null, resolution: null },
    character: null,
    look: null,
    media: [],
    voice: { jobId: null, script: p.text, modelId: p.modelId, voiceId: p.voiceId ?? null, settings: p.voiceSettings ?? null, inputCharacters: p.characters, audio: null },
    recast: null,
    delivery: null,
    outputs: null,
  };
}

// ---------------------------------------------------------------- worst-case voice reservation (§3.1)

/**
 * While a voice take is still pending, an auto-duration video ALWAYS reserves H3's hard 15 s
 * maximum — script length does not bound TTS duration reliably (§3.1/§5). The exact duration
 * is resolved from the completed audio before the MiniMax submission, and audio over 15 s
 * blocks the video instead of clipping speech.
 */
export function worstCasePendingVoiceSeconds(): number {
  return LIMITS.duration.max;
}

// ---------------------------------------------------------------- the admission transaction (§5.1)

export type AdmitProvenance = {
  manifest: SubmissionManifest | null;
  uploads?: UploadBinding[];
  rateSnapshot: RateSnapshot;
  compilerVersion?: string;
  motionPreset?: { id: string; version: number } | null;
  characterId?: string | null;
  lookRevisionId?: string | null;
  frozenSlot?: Record<string, unknown> | null;
  routeDecision?: Record<string, unknown> | null;
  retryOf?: string | null;
};

export type AdmitInput = {
  provider: ProviderId;
  jobKind: JobKind;
  operation: JobOperation;
  lane: Lane;
  label?: string | null;
  params: Record<string, unknown>;
  estimate: CostEstimate;
  dependsOn?: string | null;
  parentId?: string | null;
  episodeId?: string | null;
  slotId?: string | null;
  source: "dashboard" | "mcp";
  /** Canonical hash of the incoming request (see hash*Request above). */
  requestHash: string;
  idempotencyKey?: string | null;
  quoteId?: string | null;
  /** Recheck caller-specific saved-input constraints while the admission write lock is held. */
  beforeAdmission?: () => void;
  /** Exact prepared identity for callers whose quotes contain a frozen manifest. */
  quoteContext?: { manifestHash: string; rateSnapshot: RateSnapshot };
  provenance?: AdmitProvenance | null;
  reservation?: { inputCharacters?: number; reason?: string };
  /** For regenerations: the parent take whose upgrade is guarded. */
  regenerateParentId?: string | null;
};

export type AdmissionResult = { job: Job; created: boolean; replayed: "new" | "idempotent" | "upgrade_active" };

function verifyQuoteInsideTx(quoteId: string, input: AdmitInput): void {
  const q = getJobQuote(quoteId);
  const stale = (message: string): never => {
    throw new AdmissionError("QUOTE_STALE", message, { quoteId, currentEstimate: input.estimate });
  };
  if (!q) {
    return stale("Quote not found — request a fresh estimate before submitting.");
  }
  if (!quoteIsFresh(q)) {
    stale("Quote expired — request a fresh estimate before submitting.");
  }
  if (q.requestHash !== input.requestHash) {
    stale("The request changed since this quote was issued; use the fresh estimate.");
  }
  if (input.quoteContext && q.manifestHash !== input.quoteContext.manifestHash) {
    stale("The prepared media or prompt changed since this quote was issued; review the fresh request.");
  }
  const currentRate = input.quoteContext?.rateSnapshot ?? input.provenance?.rateSnapshot
    ?? (input.provider === "minimax" ? MINIMAX_H3_RATE_V1 : ELEVENLABS_RATE_V1);
  if (semanticSha256(q.rateSnapshot) !== semanticSha256(currentRate)) {
    stale("The rate basis changed since this quote was issued; review the fresh estimate.");
  }
  // Notes/warnings are explanatory; every charged quantity, unit and price must match.
  const price = (e: CostEstimate) => ({ provider: e.provider, totalUsd: e.totalUsd, lines: e.lines, units: e.units });
  if (semanticSha256(price(q.estimate)) !== semanticSha256(price(input.estimate))) {
    stale("The price or billable quantities changed since this quote was issued; review the fresh estimate.");
  }
}

function assertAdmissionBudget(provider: ProviderId, estimate: CostEstimate): void {
  try {
    assertWithinBudget(estimate);
  } catch (e) {
    if (!(e instanceof BudgetError)) throw e;
    const x = providerExposure(provider);
    const details =
      provider === "minimax" || estimate.units.kind === "seconds"
        ? { settledUsd: x.settledUsd, reservedUsd: x.reservedUsd, unreservedInFlightUsd: x.legacyActiveUsd, newEstimateUsd: estimate.totalUsd, capUsd: x.capUsd }
        : { settledChars: x.settledChars, reservedChars: x.reservedChars, unreservedInFlightChars: x.legacyActiveChars, newCharacters: estimate.units.value, capChars: x.capChars };
    throw new AdmissionError("BUDGET_EXCEEDED", e.message, details);
  }
}

function assertCurrentRegenerationParent(parentId: string): void {
  const parent = getJob(parentId);
  if (!parent) {
    throw new AdmissionError("PARENT_UPGRADE_BLOCKED", `The 2K upgrade parent ${parentId} is missing; no paid regeneration was admitted.`, { parentJobId: parentId });
  }
  const pp = parent.params as H3Params;
  const reasons: string[] = [];
  if (parent.provider !== "minimax" || !["h3_generate", "h3_recast"].includes(parent.kind)) reasons.push("not a finished MiniMax-H3 generation or recast");
  if (parent.status !== "succeeded") reasons.push(`status is ${parent.status}`);
  if (parent.verdict === "killed") reasons.push("the take is killed");
  if (pp.mode === "upscale") reasons.push("it is already a 2K regeneration");
  else if (pp.resolution !== "768P") reasons.push("it is already 2K");
  if (reasons.length) {
    throw new AdmissionError("PARENT_UPGRADE_BLOCKED", `The 768P parent changed before admission: ${reasons.join("; ")}. No regeneration was admitted.`, {
      parentJobId: parentId,
      reasons,
    });
  }
}

/**
 * The one shared admission transaction. Must be called AFTER validation and preparation
 * (planning, media freezing) and BEFORE any provider network call. Everything inside runs in
 * a single BEGIN IMMEDIATE so concurrent HTTP/MCP submits serialize here: the idempotency
 * key is rebound, current settled+reserved exposure is recomputed, caps and (when supplied)
 * quote identity/expiry are verified, and job + provenance + reservation + operation are
 * created together or not at all.
 */
export function admitSubmission(input: AdmitInput): AdmissionResult {
  const key = input.idempotencyKey?.trim() || null;
  return atomicWrite(() => {
    if (key) {
      const existing = getSubmissionOperation(key);
      if (existing) {
        if (existing.requestHash !== input.requestHash) {
          throw new AdmissionError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key ${key} was already used with a different request body; conflicting submits are rejected without spending.`,
          );
        }
        if (existing.jobId) {
          const job = getJob(existing.jobId);
          if (job) return { job, created: false, replayed: "idempotent" as const };
        }
      }
    }
    if (input.operation === "regenerate" && input.regenerateParentId) {
      const active = getActiveRegenerationForParent(input.regenerateParentId);
      if (active && active.id !== key) {
        if (active.jobId) {
          const job = getJob(active.jobId);
          if (job) return { job, created: false, replayed: "upgrade_active" as const };
        }
        throw new AdmissionError(
          "PARENT_UPGRADE_BLOCKED",
          "A previous 2K regeneration of this take is still unresolved (its outcome may be unknown). Reconcile it before upgrading again.",
          { parentJobId: input.regenerateParentId },
        );
      }
    }
    // Genuinely new regeneration: re-read the authoritative parent inside this same
    // BEGIN IMMEDIATE transaction. A preview killed/2K/non-H3/not-finished after the async
    // preparation but before admission can therefore never be admitted.
    if (input.operation === "regenerate" && input.regenerateParentId) assertCurrentRegenerationParent(input.regenerateParentId);
    // Recheck new look selections under the admission lock after async media preparation.
    if (input.operation === "recast") {
      const cast = (input.params.cast ?? []) as CastMember[];
      for (const member of cast) {
        const frozen = member.frozenLook;
        if (!frozen) continue;
        const current = getDb().prepare("SELECT character_id, state, revision, ordered_assets_json FROM character_looks WHERE id = ?")
          .get(frozen.lookRevisionId) as { character_id: string; state: string; revision: number; ordered_assets_json: string } | undefined;
        if (!current || current.state !== "locked" || current.character_id !== frozen.characterId || current.revision !== frozen.revision) {
          throw new PlanError(`Look ${frozen.lookRevisionId} is no longer an eligible locked look.`);
        }
        const assets = JSON.parse(current.ordered_assets_json) as Array<{ assetSha256: string }>;
        if (frozen.imageSha256s.some((sha) => !assets.some((asset) => asset.assetSha256 === sha))) {
          throw new PlanError(`Look ${frozen.lookRevisionId} changed during admission.`);
        }
      }
    }
    input.beforeAdmission?.();
    if (input.quoteId) verifyQuoteInsideTx(input.quoteId, input);
    const dryRun = !getStudioContext() && isDryRunEnabled();
    if (!dryRun) {
      assertAdmissionBudget(input.provider, input.estimate);
    }

    // §4.1/§9: capture the opaque connection generation with the key in one atomic read and
    // persist it with the newly admitted job. This happens only for a genuinely new
    // operation (replays returned above), so a reroll/upgrade/new submit after a key change
    // records the CURRENT generation rather than a copied parent's. The value is non-secret
    // and deliberately outside the semantic request/manifest hashes.
    const connection = dryRun
      ? { key: "dry-run", generation: "dry-run-v1" }
      : captureConnection(input.provider);
    if (!connection) throw new MissingKeyError(input.provider);
    // §8.1: the rate version/source/check-date behind this job's quote is frozen with the job
    // itself, so a later reviewed rate version can never reprice an already-admitted take.
    const costRateSnapshot: RateSnapshot =
      input.quoteContext?.rateSnapshot ??
      input.provenance?.rateSnapshot ??
      (input.provider === "minimax" ? MINIMAX_H3_RATE_V1 : ELEVENLABS_RATE_V1);
    const job = createJob({
      provider: input.provider,
      kind: input.jobKind,
      lane: input.lane,
      label: input.label ?? undefined,
      params: {
        ...input.params,
        ...(dryRun ? { dryRun: true } : {}),
        providerConnectionGeneration: connection.generation,
        costRateSnapshot,
        costOperation: input.operation,
      },
      estimate: input.estimate,
      dependsOn: input.dependsOn ?? null,
      parentId: input.parentId ?? null,
      episodeId: input.episodeId ?? null,
      slotId: input.slotId ?? null,
      source: input.source,
    });
    if (input.provenance?.manifest) {
      createJobProvenance({
        jobId: job.id,
        parentJobId: input.parentId ?? null,
        retryOf: input.provenance.retryOf ?? null,
        operation: input.operation,
        motionPreset: input.provenance.motionPreset ?? null,
        characterId: input.provenance.characterId ?? null,
        lookRevisionId: input.provenance.lookRevisionId ?? null,
        frozenSlot: input.provenance.frozenSlot ?? null,
        compilerVersion: input.provenance.compilerVersion ?? input.provenance.manifest.compiler.version,
        manifest: input.provenance.manifest,
        uploads: input.provenance.uploads ?? [],
        rateSnapshot: input.provenance.rateSnapshot,
        routeDecision: input.provenance.routeDecision ?? null,
      });
    }
    createBudgetReservation({
      jobId: job.id,
      quoteMicroUsd: dryRun ? 0 : usdToMicroUsd(input.estimate.totalUsd),
      inputCharacters: dryRun ? 0 : (input.reservation?.inputCharacters ?? 0),
      reason: dryRun ? `${input.operation} dry-run ($0)` : (input.reservation?.reason ?? `${input.operation} admission`),
    });
    const opId = key ?? newId("op");
    try {
      bindSubmissionOperation({ id: opId, requestHash: input.requestHash, kind: input.operation, parentJobId: input.regenerateParentId ?? input.parentId ?? null, jobId: job.id });
    } catch (e) {
      if (e instanceof IdempotencyConflictError) {
        throw new AdmissionError("IDEMPOTENCY_CONFLICT", e.message);
      }
      if (/UNIQUE/.test(String((e as Error).message))) {
        throw new AdmissionError(
          "PARENT_UPGRADE_BLOCKED",
          "Another 2K regeneration of this take was admitted concurrently; no second provider call is made.",
          { parentJobId: input.regenerateParentId },
        );
      }
      throw e;
    }
    attachSubmissionOperationJob(opId, job.id);
    return { job, created: true, replayed: "new" as const };
  });
}

// ---------------------------------------------------------------- release helpers (definite outcomes only)

/** Release the reservation of a fully resolved operation. Unknown outcomes must NOT call this. */
export function releaseReservationIfOpen(jobId: string, reason: string): void {
  const r = getBudgetReservation(jobId);
  if (r && r.state === "open") releaseBudgetReservation(jobId, reason);
}

/** Reduce an open reservation to a still-unresolved remainder (partial settlement). */
export function holdReservationRemainder(jobId: string, remainingMicroUsd: number, reason: string): void {
  const r = getBudgetReservation(jobId);
  if (r && r.state === "open") adjustBudgetReservation(jobId, { remainingMicroUsd, reason });
}

/** Mark the operation bound to a job definitively rejected so an explicit retry may open a new one. */
export function releaseOperationForJob(jobId: string, reason: string): void {
  getDb()
    .prepare("UPDATE submission_operations SET released_at = ?, released_reason = ? WHERE job_id = ? AND released_at IS NULL")
    .run(Date.now(), reason, jobId);
}

/** The logical operation a job belongs to (from its submission operation; kind as fallback). */
export function operationForJob(jobId: string, fallbackKind: JobKind): JobOperation {
  const row = getDb().prepare("SELECT kind FROM submission_operations WHERE job_id = ?").get(jobId) as { kind: JobOperation } | undefined;
  return row?.kind ?? jobKindToOperation(fallbackKind);
}

// ---------------------------------------------------------------- create-failure classification (§9)

export type CreateOutcome = "rejected" | "unknown";

/**
 * Classify a failed paid create call. A definite provider rejection (4xx, or a local
 * error raised before anything was sent) is `rejected` and may release/retry. Network
 * timeouts, aborts, uncertain 5xx responses and a missing task id after a possible accept
 * are `unknown`: funds stay reserved, nothing settles to $0, and nothing resubmits
 * automatically.
 */
export function classifyCreateFailure(e: unknown): CreateOutcome {
  if (e instanceof ProviderError) {
    // The provider documentation does not establish non-acceptance for every 429.
    if (e.httpStatus === 429 || (e.provider === "minimax" && e.code === "1002")) return "unknown";
    if (e.httpStatus >= 500) return "unknown";
    if (e.code === "no_task_id") return "unknown";
    return "rejected";
  }
  const name = String((e as { name?: string })?.name ?? "");
  if (name === "TimeoutError" || name === "AbortError") return "unknown";
  if (e instanceof TypeError) return "unknown";
  if (/network|fetch failed|timeout|abort|econn|etimedout|socket/i.test(String((e as Error)?.message ?? ""))) return "unknown";
  return "rejected";
}

// ---------------------------------------------------------------- reroll support: frozen bytes + fresh price

function managedAbs(relativePath: string): string {
  return path.join(getDataDir(), ...relativePath.split("/"));
}

async function verifiedManagedPaths(entries: ManifestMediaEntry[]): Promise<string[]> {
  const { getAssetSnapshot, verifyAssetSnapshot } = await import("./asset-store.js");
  const out: string[] = [];
  for (const e of entries) {
    const snapshot = getAssetSnapshot(e.sha256);
    if (!snapshot) {
      throw new PlanError(
        `Frozen ${e.role} ${e.ordinal} (${e.sha256.slice(0, 12)}…) is not registered in the asset store; reroll needs the exact original bytes. Restore data/assets or re-create the take with a new setup — current files are never substituted.`,
      );
    }
    try {
      await verifyAssetSnapshot(snapshot);
    } catch (err) {
      throw new PlanError(
        `Frozen ${e.role} ${e.ordinal} (${e.sha256.slice(0, 12)}…) failed verification: ${(err as Error).message} Reroll is blocked until the original bytes are restored — current files are never substituted.`,
      );
    }
    out.push(snapshot.path);
  }
  return out;
}

/**
 * Remap a job's params to the immutable managed copies recorded in its provenance manifest
 * (or the provisional manifest persisted while its voice was pending), verifying every frozen
 * asset before use. Missing or corrupt frozen bytes fail closed — a reroll must reuse the
 * exact recorded bytes, never current mutable paths. Legacy jobs without any frozen record
 * are not replayable (§5): they fail with an actionable message instead of claiming an exact
 * reroll from possibly-changed files.
 */
export async function remapFrozenJobInputs(job: Job, params: H3Params): Promise<void> {
  const prov = getJobProvenance(job.id);
  const manifest: SubmissionManifest | null = prov ? prov.manifest.manifest : (params.provisionalManifest?.manifest ?? null);
  if (!manifest) {
    throw new PlanError(
      "This take predates frozen input records, so its exact original inputs can't be established — reroll isn't available for it. Re-create the take with the same setup instead (its current files may have changed since it was generated).",
    );
  }
  const media = manifest.media;
  if (params.mode === "recast" && prov && !(manifest.segments?.length)) {
    throw new PlanError(
      "This recast take predates frozen provider-bound segment slices, so its exact original inputs can't be established. Reroll isn't available for it; re-create the take with the same setup instead.",
    );
  }
  const byRole = (role: ManifestMediaRole, kind: ManifestMediaKind) =>
    media.filter((m) => m.role === role && m.kind === kind).sort((a, b) => a.ordinal - b.ordinal);

  const remap = async (current: string[], role: ManifestMediaRole, kind: ManifestMediaKind): Promise<string[]> => {
    const entries = byRole(role, kind);
    if (!entries.length) return current;
    if (entries.length !== current.length) {
      throw new PlanError(
        `The frozen record holds ${entries.length} ${role} asset(s) but the job params reference ${current.length}; reroll is blocked so no input can be silently dropped or reordered.`,
      );
    }
    return verifiedManagedPaths(entries);
  };

  params.referenceImages = await remap(params.referenceImages, "reference_image", "image");
  if (params.mode !== "recast") {
    // Recast carries its source as the single reference_video (mapped via sourceVideo below).
    params.referenceVideos = await remap(params.referenceVideos, "reference_video", "video");
  }
  if (params.firstFrame) params.firstFrame = (await verifiedManagedPaths(byRole("first_frame", "image")))[0] ?? params.firstFrame;
  if (params.lastFrame) params.lastFrame = (await verifiedManagedPaths(byRole("last_frame", "image")))[0] ?? params.lastFrame;
  if (params.sourceVideo) {
    const sv = byRole("reference_video", "video");
    if (sv.length) params.sourceVideo = (await verifiedManagedPaths(sv))[0];
  }
  if (params.audioPath) {
    const au = byRole("reference_audio", "audio");
    if (au.length) params.audioPath = (await verifiedManagedPaths(au))[0];
  }
  if (params.cast?.length) {
    const images = byRole("reference_image", "image");
    const managed = await verifiedManagedPaths(images);
    let offset = 0;
    params.cast = params.cast.map((c) => {
      const count = c.paths?.length ?? 1;
      const paths = managed.slice(offset, offset + count);
      offset += count;
      return { ...c, path: paths[0], ...(c.paths ? { paths } : {}) };
    });
    if (offset !== managed.length) throw new PlanError("Frozen cast image count does not match the saved request.");
  }
}

/** Reusable worst-case/resolved estimate for an H3 job from its (already frozen) params. */
export async function reestimateH3FromParams(p: H3Params, pendingVoiceJobId: string | null, probeFile: (f: string) => Promise<number>): Promise<CostEstimate> {
  if (p.mode === "recast") {
    const { estimateSegments } = await import("./h3plan.js");
    return estimateSegments(p.resolution, p.segments, p.referenceImages.length, !!(p.audioPath || p.audioReference?.jobId));
  }
  let outputSeconds: number;
  if (typeof p.duration === "number") outputSeconds = p.duration;
  else if (pendingVoiceJobId) outputSeconds = worstCasePendingVoiceSeconds();
  else outputSeconds = p.segments[0]?.durationParam ?? LIMITS.duration.min;
  // §8.1: each original reference clip is rounded up separately, never their aggregate.
  const clips = p.mode === "upscale" ? [] : await Promise.all(p.referenceVideos.map(probeFile));
  const images = (p.referenceImages?.length ?? 0) + (p.firstFrame ? 1 : 0) + (p.lastFrame ? 1 : 0);
  const est = estimateH3({ resolution: p.resolution, outputSeconds, inputVideoClips: clips, referenceImages: images, audioReferences: p.audioPath || p.audioReference?.jobId ? 1 : 0 });
  if (pendingVoiceJobId && typeof p.duration !== "number") {
    est.notes.push(`Voice pending: reserved at the ${outputSeconds} s worst case; re-priced when the voice take lands.`);
  }
  return est;
}

/**
 * Fresh estimate for a voice reroll from its frozen params, plus the reroll's own captured
 * effective-plan basis: a reroll is a NEW admission, so it captures the Settings plan rate it
 * was estimated at instead of inheriting the parent take's captured rate.
 */
export function reestimateVoiceFromParams(p: { characters: number; text?: string; modelId?: string; costMultiplier?: number }): CostEstimate & { capturedEffectivePlanRatePer1kCharsMicroUsd: number } {
  const rate = getSettings().elRatePer1kChars;
  const capturedPlanRate = usdToMicroUsd(rate, "elRatePer1kChars");
  let estimate: CostEstimate;
  if (typeof p.text === "string" && p.modelId && Object.prototype.hasOwnProperty.call(ELEVENLABS_RATE_V1.per1kCharsMicroUsdByModel, p.modelId)) {
    const listQuote = quoteVoice({
      rateSnapshot: ELEVENLABS_RATE_V1,
      modelId: p.modelId,
      inputText: p.text,
      effectivePlan: { ratePer1kCharsMicroUsd: capturedPlanRate, modelMultiplier: p.costMultiplier ?? 1 },
    });
    estimate = listQuote.compatibleEstimate!;
  } else {
    estimate = estimateEl(p.characters, rate, p.costMultiplier ?? 1);
    estimate.notes.push("Published model list rate unavailable; this amount is only a captured plan estimate.");
  }
  return { ...estimate, capturedEffectivePlanRatePer1kCharsMicroUsd: capturedPlanRate };
}

export { MINIMAX_H3_RATE_V1, ELEVENLABS_RATE_V1 };
