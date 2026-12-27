import fs from "node:fs";
import { getAssetSnapshot, verifyAssetSnapshot } from "./asset-store.js";
import { resolveLookSnapshot, type ManifestCastLook } from "./submission-manifest.js";
import path from "node:path";
import { assertPathInsideWorkspace } from "./paths.js";
import {
  COST_PRECISION_POLICY,
  quoteMiniMax,
  minimaxEstimateFromQuote,
  type CostEstimate,
  type MicroCostLine,
  type MiniMaxOperation,
  type MiniMaxQuoteResult,
  type MiniMaxQuoteTask,
  type MiniMaxRegenerationRoute,
  type MiniMaxTaskQuote,
  type RateBasis,
  type Resolution,
} from "./cost.js";
import { AUDIO_LINE } from "./motion-presets.js";
import { getJob, type Job } from "./jobs.js";
import { detectShots, type Soundtrack } from "./media.js";
import {
  H3_MEDIA_LIMITS,
  H3InputValidationError,
  assertOutputDuration,
  inspectImageProbe,
  inspectRecastSourceProbe,
  inspectReferenceClipDuration,
  inspectReferenceVideoProbe,
  inspectReferenceVideoTotal,
  prepareReferenceAudio,
  probeExistingFile,
  type PreparedReferenceAudio,
} from "./h3-input-validation.js";
import type { H3Usage } from "./providers/minimax.js";
import { MINIMAX_H3_RATE_V1, getJobProvenance, type MiniMaxRateSnapshot } from "./provenance.js";
import { semanticSha256, type ManifestMediaProbe, type SubmissionManifest } from "./submission-manifest.js";

// Planning for MiniMax-H3 jobs: validates inputs against the documented limits, decides the
// task segments, composes the prompt that is actually sent, and prices it before submit.

export type H3Mode = "t2va" | "fl2va" | "ref2va";
export const H3_MODES: H3Mode[] = ["t2va", "fl2va", "ref2va"];
export const RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

// Documented MiniMax-H3 limits (docs/providers/minimax.md §2.7). Media byte limits are the
// conservative decimal boundaries from spec §4.1 and live in h3-input-validation so the raw
// planner and template boundary cannot drift.
export const LIMITS = {
  promptChars: 7000,
  duration: { min: 4, max: 15 },
  refImages: 9,
  refVideos: 3,
  refAudios: 3,
  refClip: { min: H3_MEDIA_LIMITS.clip.min, max: H3_MEDIA_LIMITS.clip.max, total: H3_MEDIA_LIMITS.clip.total },
  imageBytes: H3_MEDIA_LIMITS.imageBytes,
  videoBytes: H3_MEDIA_LIMITS.videoBytes,
  audioBytes: H3_MEDIA_LIMITS.audioBytes,
  imagePx: { min: H3_MEDIA_LIMITS.imageSides.min, max: H3_MEDIA_LIMITS.imageSides.max },
  aspect: { min: H3_MEDIA_LIMITS.aspect.min, max: H3_MEDIA_LIMITS.aspect.max },
  fps: { min: H3_MEDIA_LIMITS.fps.min, max: H3_MEDIA_LIMITS.fps.max },
  // Recast (H3 Studio composite on top of reference-to-video): the brief's source window.
  recastSource: { min: 2, max: 30 },
  recastCast: 4,
};

export type AudioRef = { jobId?: string; path?: string };

export type GenerateInput = {
  prompt: string;
  mode: H3Mode;
  firstFrame?: string;
  lastFrame?: string;
  referenceImages?: string[];
  referenceVideos?: string[];
  audioReference?: AudioRef | null;
  duration?: number | "auto";
  resolution?: Resolution;
  aspect?: string;
  /** I08 additive: advisory finishing target (defaults to the creation resolution). */
  targetResolution?: Resolution;
  /** I08 additive: explicit strategy override; omitted means the studio default, not a choice. */
  resolutionChoice?: "preview768" | "direct2K";
  /** I08 additive: operator keep-rate scenario in (0, 1]; quoted-only, never accounting. */
  assumedKeepRate?: number;
};

export type CastMember = { path: string; name?: string; paths?: string[]; frozenLook?: ManifestCastLook };
export type RecastCastInput = { path: string; name?: string } | {
  characterId: string; lookRevisionId: string; imageIndices: number[];
};

export type RecastInput = {
  sourceVideo: string;
  cast: RecastCastInput[];
  mappingPrompt: string;
  resolution?: Resolution;
  audioReference?: AudioRef | null;
  soundtrack?: Soundtrack | "auto";
  /** I08 additive advisory controls (same meaning as GenerateInput's). */
  targetResolution?: Resolution;
  resolutionChoice?: "preview768" | "direct2K";
  assumedKeepRate?: number;
};

export type SegStatus = "pending" | "submitted" | "queued" | "running" | "succeeded" | "failed" | "cancelled" | "submit_failed";

export type H3Segment = {
  index: number;
  start: number; // seconds into the source (recast) / 0 for generation
  end: number;
  durationParam: number; // integer 4..15 sent as `duration`
  trimTo: number | null; // trim the output to the source length when stitching
  taskId?: string;
  status: SegStatus;
  sourceChunk?: string;
  audioSlice?: string | null;
  output?: string;
  usage?: H3Usage | null;
  error?: string;
  regenMode?: "source_task" | "base_video";
  /** I07C: which paid attempt row holds this segment's accepted task (1=source_task, 2=fallback). */
  attemptIndex?: 1 | 2;
  /** I07C: persisted source_task refusal reason before a fallback attempt may be sent. */
  sourceTaskRefusal?: "whitelist" | "expired_source";
  /** Set when a create call's outcome is unknown (§5.1): funds stay reserved, never auto-retried. */
  outcome?: "unknown";
  /** I03d: actual local derivative facts when recast cut/sliced provider-bound media. */
  sourceChunkMedia?: DerivedMediaRecord;
  audioSliceMedia?: DerivedMediaRecord;
  /**
   * I07C: immutable snapshot of the provider's raw downloaded segment output, captured
   * immediately after download and before any trim/stitch/delivery mux. Later regeneration
   * uses this exact file/hash, never a stitched export or a voice-remixed delivery.
   */
  rawOutputMedia?: RawOutputMediaRecord;
};

/** Additive transformation record: exact bytes/hash/duration actually sent, never guessed. */
export type DerivedMediaRecord = {
  kind: "video" | "audio";
  role: "reference_video" | "reference_audio";
  transform: "recast-cut" | "recast-audio-slice" | "voice-audio-slice";
  sha256: string;
  bytes: number;
  durationS: number;
  sourceSha256: string | null;
  /** Managed content-addressed location for new records (I07C). Legacy rows omit it. */
  relativePath?: string;
};

/** I07C raw provider output record. Managed bytes are the only regeneration base_video source. */
export type RawOutputMediaRecord = {
  kind: "video";
  role: "base_video";
  transform: "provider-raw";
  sha256: string;
  relativePath: string;
  bytes: number;
  durationS: number | null;
  probe: ManifestMediaProbe;
  sourceSha256: null;
};

export type H3Params = {
  mode: H3Mode | "recast" | "upscale";
  prompt: string; // what the user wrote
  finalPrompt: string; // what is sent as the text item
  resolution: Resolution;
  duration: number | "auto";
  ratio: string;
  firstFrame?: string;
  lastFrame?: string;
  referenceImages: string[];
  referenceVideos: string[];
  audioReference: AudioRef | null;
  audioPath?: string | null; // resolved local audio file once available
  /** I03d: original + prepared derivative facts captured before quote/manifest. */
  audioPreparation?: PreparedReferenceAudio | null;
  sourceVideo?: string;
  cast?: CastMember[];
  soundtrack: Soundtrack;
  shots?: number[];
  cuts?: number[];
  segments: H3Segment[];
  parentJobId?: string;
  warnings: string[];
  /** I02: provisional manifest persisted with the job while a voice dependency is pending. */
  provisionalManifest?: { manifest: SubmissionManifest; manifestSha256: string } | null;
/** I03: frozen motion-template identity + canonical request carried by template-driven jobs.
 * Raw lanes omit it; the runner uses it to finalize a pending voice from frozen data only. */
  motionTemplate?: MotionTemplateJobRecord;
};

/** Frozen motion-template record stored on a job (and mirrored into job_provenance). */
export type MotionTemplateJobRecord = {
  request: Record<string, unknown>; // canonical TemplateRequest parsed by preset-services
  motionPreset: { id: string; version: number };
  characterId: string | null;
  lookRevisionId: string | null;
  frozenSlot: Record<string, unknown> | null;
  /** I08: advisory choice/advice frozen at admission (carried into deferred provenance). */
  resolution?: Record<string, unknown> | null;
};

export class PlanError extends Error {
  constructor(message: string, public readonly code: "INVALID_INPUT" | "AUDIO_DURATION_CONFLICT" = "INVALID_INPUT") {
    super(message);
    this.name = "PlanError";
  }
}

const fail = (msg: string, code?: "INVALID_INPUT" | "AUDIO_DURATION_CONFLICT"): never => {
  throw new PlanError(msg, code);
};

function failIssues(issues: { code: string; message: string }[]): never {
  const duration = issues.find((i) => i.code === "AUDIO_DURATION");
  return fail(issues.map((i) => i.message).join(" "), duration ? "AUDIO_DURATION_CONFLICT" : "INVALID_INPUT");
}

function mustExist(p: string, what: string): string {
  const abs = assertPathInsideWorkspace(p);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) fail(`${what} not found: ${p}`);
  return abs;
}

async function checkImage(p: string, what: string): Promise<string> {
  const abs = mustExist(p, what);
  let pr;
  try {
    pr = await probeExistingFile(abs, what);
  } catch (e) {
    if (e instanceof H3InputValidationError) failIssues(e.issues);
    throw e;
  }
  const issues = inspectImageProbe(pr, what);
  if (issues.length) failIssues(issues);
  return abs;
}

async function checkVideo(
  p: string,
  what: string,
  opts: { clipLimits: boolean },
): Promise<{ abs: string; dur: number; hasAudio: boolean }> {
  const abs = mustExist(p, what);
  const ext = path.extname(abs).toLowerCase();
  if (opts.clipLimits && ![".mp4", ".mov"].includes(ext)) fail(`${what} must be MP4 or MOV.`);
  let pr;
  try {
    pr = await probeExistingFile(abs, what);
  } catch (e) {
    if (e instanceof H3InputValidationError) failIssues(e.issues);
    throw e;
  }
  if (!opts.clipLimits && pr.kind === "audio") fail(`${what} must be a video file.`);
  if (opts.clipLimits) {
    const issues = inspectReferenceVideoProbe(pr, what);
    if (issues.length) failIssues(issues);
    const durationIssues = inspectReferenceClipDuration(pr.durationS, what);
    if (durationIssues.length) failIssues(durationIssues);
  } else {
    const issues = inspectRecastSourceProbe(pr, what);
    if (issues.length) failIssues(issues);
  }
  return { abs, dur: pr.durationS ?? 0, hasAudio: pr.hasAudio };
}

/**
 * Resolve an audio reference to a local, validated file. Pending voice takes expose
 * `durationS: null` — never a characters/14 estimate — so no heuristic can reject or
 * under-quote a long line. Ready files are probed for actual WAV/MP3 content; valid short
 * WAV/MP3 audio gets an explicit local 2 s padded derivative whose original/prepared
 * durations and hashes are returned before any quote or manifest.
 */
export async function resolveAudio(
  ref: AudioRef | null | undefined,
  opts: { allowOverlong?: boolean } = {},
): Promise<{ path: string | null; durationS: number | null; dependsOn: string | null; preparation: PreparedReferenceAudio | null }> {
  if (!ref || (!ref.jobId && !ref.path)) return { path: null, durationS: null, dependsOn: null, preparation: null };
  if (ref.path) {
    try {
      const prepared = await prepareReferenceAudio(ref.path, "Audio reference", { allowOverlong: opts.allowOverlong });
      return { path: prepared.path, durationS: prepared.durationS, dependsOn: null, preparation: prepared };
    } catch (e) {
      if (e instanceof H3InputValidationError) failIssues(e.issues);
      throw e;
    }
  }
  const j = getJob(ref.jobId!);
  if (!j) return fail(`No job ${ref.jobId}`);
  if (j.kind !== "el_tts") fail(`Job ${j.id} is not a voice job.`);
  if (j.status === "failed" || j.status === "canceled") fail(`Voice job ${j.id} ${j.status}; pick another take.`);
  if (j.status === "succeeded") {
    const out = j.outputs.find((o) => o.kind === "audio");
    if (!out) fail(`Voice job ${j.id} has no audio output.`);
    try {
      const prepared = await prepareReferenceAudio(out!.path, "The voice take", { allowOverlong: opts.allowOverlong });
      return { path: prepared.path, durationS: prepared.durationS, dependsOn: null, preparation: prepared };
    } catch (e) {
      if (e instanceof H3InputValidationError) failIssues(e.issues);
      throw e;
    }
  }
  // Still generating: depend on it, but expose no invented duration. The 15 s worst case is
  // reserved separately by planGenerate/admission and resolves from the landed audio.
  return { path: null, durationS: null, dependsOn: j.id, preparation: null };
}

/** Whole seconds within H3's 4–15 s. `slack` ignores encoder padding (e.g. MP3 tails) when sizing to a voice take. */
export function clampDuration(s: number, slack = 1e-6): number {
  return Math.min(LIMITS.duration.max, Math.max(LIMITS.duration.min, Math.ceil(s - slack)));
}

/**
 * The §3.1 voice-matching rule shared by the raw and template boundaries: a whole-second
 * duration covers the line as max(4, ceil(audio − 0.001)); a line beyond 15 s after the same
 * 0.001 s allowance blocks the request instead of clipping speech. There is no wider grace.
 */
export const AUDIO_ROUNDING_EPSILON_S = 0.001;

export function audioMatchedDuration(audioSeconds: number): number {
  return clampDuration(audioSeconds, AUDIO_ROUNDING_EPSILON_S);
}

export function audioExceedsReferenceLimit(audioSeconds: number): boolean {
  return audioSeconds > LIMITS.refClip.max + AUDIO_ROUNDING_EPSILON_S;
}

/** An explicit duration covers the line only under the same rounding rule (never clips). */
export function explicitDurationCoversAudio(explicitSeconds: number, audioSeconds: number): boolean {
  return explicitSeconds + AUDIO_ROUNDING_EPSILON_S >= audioSeconds;
}

// ---------------------------------------------------------------- versioned quotes (§8.1)

/**
 * One provider task's quote quantities. `outputSeconds` is the requested whole-second
 * duration; every original input clip is rounded up separately by the pure quote helper.
 * `baseVideoSeconds` is evidence only: regeneration's base_video is excluded from V.
 */
export type H3QuoteSegment = {
  segmentIndex: number;
  outputSeconds: number;
  imageCount: number;
  originalInputVideoClipsSeconds: number[];
  baseVideoSeconds?: number;
};

export type H3Quote = {
  quote: MiniMaxQuoteResult;
  estimate: CostEstimate;
  rateBasis: RateBasis;
};

/** Price tasks with the pure helper against one immutable rate snapshot. */
export function quoteH3Segments(
  segments: readonly H3QuoteSegment[],
  resolution: Resolution,
  operation: MiniMaxOperation,
  opts: { rateSnapshot?: MiniMaxRateSnapshot; regenerationRoute?: MiniMaxRegenerationRoute | null; extraNotes?: readonly string[] } = {},
): H3Quote {
  const rateSnapshot = opts.rateSnapshot ?? MINIMAX_H3_RATE_V1;
  const tasks: MiniMaxQuoteTask[] = segments.map((s) => ({
    segmentIndex: s.segmentIndex,
    resolution,
    outputSeconds: s.outputSeconds,
    imageCount: s.imageCount,
    originalInputVideoClipsSeconds: s.originalInputVideoClipsSeconds,
    baseVideoSeconds: s.baseVideoSeconds,
  }));
  const quote = quoteMiniMax({ rateSnapshot, operation, regenerationRoute: opts.regenerationRoute ?? undefined, tasks });
  return { quote, estimate: minimaxEstimateFromQuote(quote, opts.extraNotes), rateBasis: quote.basis };
}

export type H3CostAlternative = {
  totalMicroUsd: number;
  totalUsd: number;
  estimate: CostEstimate;
  lines: MicroCostLine[];
  tasks: MiniMaxTaskQuote[];
};

export type H3CostAlternatives = {
  rateVersion: string;
  rateSourceUrl: string;
  rateCheckedAtIsoDate: string;
  precisionPolicy: string;
  contextSignature: string;
  operation: MiniMaxOperation;
  preview768: H3CostAlternative;
  direct2K: H3CostAlternative;
  conditionalRegeneration: H3CostAlternative;
  note: string;
};

const alternativeOf = (q: MiniMaxQuoteResult): H3CostAlternative => ({
  totalMicroUsd: q.totalMicroUsd,
  totalUsd: q.totalUsd,
  estimate: minimaxEstimateFromQuote(q),
  lines: q.lines,
  tasks: q.tasks,
});

/**
 * The three amounts I08 compares for the SAME frozen request: a 768P create, a direct 2K
 * create, and the conditional 768P→2K finishing charge. All three share one rate version and
 * one context signature. This computes amounts only: it recommends nothing, buys nothing and
 * makes no regeneration-eligibility claim.
 */
export function h3CostAlternatives(
  segments: readonly H3QuoteSegment[],
  opts: { operation?: MiniMaxOperation; rateSnapshot?: MiniMaxRateSnapshot } = {},
): H3CostAlternatives {
  const rateSnapshot = opts.rateSnapshot ?? MINIMAX_H3_RATE_V1;
  const operation = opts.operation ?? "generate";
  const contextSignature = semanticSha256({
    rateVersion: rateSnapshot.version,
    operation,
    segments: segments.map((s) => ({
      segmentIndex: s.segmentIndex,
      outputSeconds: s.outputSeconds,
      imageCount: s.imageCount,
      originalInputVideoClipsSeconds: [...s.originalInputVideoClipsSeconds],
      baseVideoSeconds: s.baseVideoSeconds ?? 0,
    })),
  });
  const preview = quoteH3Segments(segments, "768P", operation, { rateSnapshot });
  const direct = quoteH3Segments(segments, "2K", operation, { rateSnapshot });
  const regen = quoteH3Segments(segments, "2K", "regenerate", { rateSnapshot });
  return {
    rateVersion: rateSnapshot.version,
    rateSourceUrl: rateSnapshot.sourceUrl,
    rateCheckedAtIsoDate: rateSnapshot.checkedAtIsoDate,
    precisionPolicy: COST_PRECISION_POLICY,
    contextSignature,
    operation,
    preview768: alternativeOf(preview.quote),
    direct2K: alternativeOf(direct.quote),
    conditionalRegeneration: alternativeOf(regen.quote),
    note: "Conditional finishing assumes an eligible succeeded 768P take; route availability is not promised and nothing is bought automatically.",
  };
}

/** Image count sent with one H3 task: reference images plus frame images (§8.1 I). */
export function imageCountOfParams(p: Pick<H3Params, "referenceImages" | "firstFrame" | "lastFrame">): number {
  return (p.referenceImages?.length ?? 0) + (p.firstFrame ? 1 : 0) + (p.lastFrame ? 1 : 0);
}

/** Original reference-video durations frozen in a job's manifest, in ordinal order. */
export function manifestReferenceVideoDurations(jobId: string): number[] {
  const prov = getJobProvenance(jobId);
  if (!prov) return [];
  return prov.manifest.manifest.media
    .filter((m) => m.kind === "video" && m.role === "reference_video")
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((m) => m.probe?.durationS ?? 0);
}


// ---------------------------------------------------------------- generation (t2va / fl2va / ref2va)

export async function planGenerate(input: GenerateInput): Promise<{ params: H3Params; estimate: CostEstimate; dependsOn: string | null; quote: MiniMaxQuoteResult; quoteSegments: H3QuoteSegment[]; costAlternatives: H3CostAlternatives }> {
  const warnings: string[] = [];
  const prompt = (input.prompt ?? "").trim();
  if (!prompt) fail("Prompt is required.");
  if (!H3_MODES.includes(input.mode)) fail(`mode must be one of ${H3_MODES.join(", ")}.`);
  const resolution: Resolution = input.resolution ?? "768P";
  if (!["768P", "2K"].includes(resolution)) fail("resolution must be 768P or 2K.");

  const refImages = input.referenceImages ?? [];
  const refVideos = input.referenceVideos ?? [];
  const audio = await resolveAudio(input.audioReference);
  const hasAudio = !!(audio.path || audio.dependsOn);

  let ratio = input.aspect ?? (input.mode === "t2va" ? "16:9" : "adaptive");
  if (!RATIOS.includes(ratio as any)) fail(`aspect must be one of ${RATIOS.join(", ")}.`);

  const images: string[] = [];
  const videos: string[] = [];
  const clipDurations: number[] = [];
  let firstFrame: string | undefined;
  let lastFrame: string | undefined;

  if (input.mode === "t2va") {
    if (refImages.length || refVideos.length || input.firstFrame || input.lastFrame)
      fail("t2va takes text only. Use ref2va for reference media or fl2va for first/last frames.");
    if (hasAudio) fail("Audio references are only accepted in reference-to-video (ref2va) per the H3 docs.");
    if (ratio === "adaptive") fail("t2va needs a concrete aspect (adaptive isn't allowed for text-to-video).");
  } else if (input.mode === "fl2va") {
    if (!input.firstFrame && !input.lastFrame) fail("fl2va needs a first frame and/or a last frame image.");
    if (input.lastFrame && !input.firstFrame) fail("fl2va needs a first frame when a last frame is supplied; last-frame-only isn't a supported mode (M09–M11).");
    if (refImages.length || refVideos.length || hasAudio)
      fail("H3 can't mix first/last frames with reference images, videos or audio (docs: image-to-video and reference-to-video are mutually exclusive).");
    if (input.firstFrame) firstFrame = await checkImage(input.firstFrame, "First frame");
    if (input.lastFrame) lastFrame = await checkImage(input.lastFrame, "Last frame");
    if (ratio !== "adaptive") warnings.push("fl2va: H3 takes the aspect from the image; the aspect setting is ignored.");
    ratio = "adaptive";
  } else {
    if (input.firstFrame || input.lastFrame)
      fail("H3 can't mix first/last frames with reference images, videos or audio (image-to-video and reference-to-video are mutually exclusive). Use fl2va with only frames, or ref2va with only reference media.");
    if (!refImages.length && !refVideos.length && !hasAudio) fail("ref2va needs at least one reference image, video or audio.");
    if (refImages.length > LIMITS.refImages) fail(`At most ${LIMITS.refImages} reference images.`);
    if (refVideos.length > LIMITS.refVideos) fail(`At most ${LIMITS.refVideos} reference videos.`);
    for (const [i, p] of refImages.entries()) images.push(await checkImage(p, `Reference image ${i + 1}`));
    for (const [i, p] of refVideos.entries()) {
      const v = await checkVideo(p, `Reference video ${i + 1}`, { clipLimits: true });
      videos.push(v.abs);
      clipDurations.push(v.dur);
    }
    const totalIssues = inspectReferenceVideoTotal(clipDurations);
    if (totalIssues.length) failIssues(totalIssues);
    if (images.length + videos.length + (hasAudio ? 1 : 0) > 12) warnings.push("More than 12 media files; the H3 guide mentions a 12-file advisory for mixed input.");
  }
  if (audio.durationS && audioExceedsReferenceLimit(audio.durationS)) fail(`Audio reference is ${audio.durationS.toFixed(3)} s; H3 reference audio must be 2–15 s (0.001 s rounding allowance).`);

  const autoDuration = input.duration === "auto" || input.duration == null;
  let duration: number;
  if (autoDuration) {
    duration = audio.dependsOn ? LIMITS.duration.max : audio.durationS ? audioMatchedDuration(audio.durationS) : 5;
  } else {
    try {
      duration = assertOutputDuration(input.duration);
    } catch (e) {
      if (e instanceof H3InputValidationError) failIssues(e.issues);
      throw e;
    }
  }
  if (audio.path && audio.durationS && duration + AUDIO_ROUNDING_EPSILON_S < audio.durationS) {
    // Ready audio: an explicit duration that would cut speech blocks the request (§3.1), never clips.
    fail(`Duration ${duration}s is shorter than the ${audio.durationS.toFixed(1)}s voice line; H3 would cut the speech. Lengthen the duration or shorten the line.`);
  }
  if (audio.dependsOn && autoDuration) {
    warnings.push(`Voice take ${audio.dependsOn} is still pending; reserving the ${LIMITS.duration.max} s worst case and resolving the exact duration from the landed audio before submission.`);
  }

  const finalPrompt = hasAudio ? `${prompt}\n\n${AUDIO_LINE}` : prompt;
  if ([...finalPrompt].length > LIMITS.promptChars) fail(`Prompt is over ${LIMITS.promptChars} characters.`);

  const imageCount = images.length + (firstFrame ? 1 : 0) + (lastFrame ? 1 : 0);
  // §8.1 ref2va: D + V per task, each ORIGINAL input clip rounded up separately, I including
  // frame images. Audio is free; the voice take is charged once where it was created.
  const quoteSegments: H3QuoteSegment[] = [
    { segmentIndex: 0, outputSeconds: duration, imageCount, originalInputVideoClipsSeconds: clipDurations },
  ];
  const priced = quoteH3Segments(quoteSegments, resolution, "generate");
  const estimate = priced.estimate;
  if (audio.dependsOn && autoDuration) estimate.notes.push(`Voice pending: reserved at the ${LIMITS.duration.max} s worst case; re-priced when the voice take lands.`);

  return {
    params: {
      mode: input.mode,
      prompt,
      finalPrompt,
      resolution,
      duration: input.duration === "auto" || input.duration == null ? "auto" : duration,
      ratio,
      firstFrame,
      lastFrame,
      referenceImages: images,
      referenceVideos: videos,
      audioReference: input.audioReference ?? null,
      audioPath: audio.path,
      audioPreparation: audio.preparation,
      soundtrack: "h3",
      segments: [{ index: 0, start: 0, end: duration, durationParam: duration, trimTo: null, status: "pending" }],
      warnings,
    },
    estimate,
    dependsOn: audio.dependsOn,
    quote: priced.quote,
    quoteSegments,
    costAlternatives: h3CostAlternatives(quoteSegments),
  };
}

// ---------------------------------------------------------------- recast (composite)

/**
 * Pack shots into chunks of at most 15 s (H3's reference-video total per request) without
 * splitting a shot. Every chunk is at least 2 s (reference clip minimum).
 */
export function chunkShots(shots: number[]): { start: number; end: number }[] {
  const chunks: { start: number; end: number }[] = [];
  let t = 0;
  let cur: { start: number; end: number } | null = null;
  for (const len of shots) {
    if (len > LIMITS.refClip.max + 0.05) fail(`A single shot runs ${len.toFixed(1)} s; recast needs every shot to be 15 s or shorter.`);
    if (cur && cur.end + len - cur.start <= LIMITS.refClip.max + 0.01) cur.end = t + len;
    else {
      if (cur) chunks.push(cur);
      cur = { start: t, end: t + len };
    }
    t += len;
  }
  if (cur) chunks.push(cur);
  // Merge a too-short tail/head into a neighbour when it fits; otherwise borrow time at the boundary.
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (c.end - c.start >= LIMITS.refClip.min) continue;
    const prev = chunks[i - 1];
    const next = chunks[i + 1];
    if (prev && c.end - prev.start <= LIMITS.refClip.max) {
      prev.end = c.end;
      chunks.splice(i--, 1);
    } else if (next && next.end - c.start <= LIMITS.refClip.max) {
      next.start = c.start;
      chunks.splice(i--, 1);
    } else if (prev) {
      const need = LIMITS.refClip.min - (c.end - c.start);
      prev.end -= need;
      c.start -= need;
    }
  }
  return chunks.map((c) => ({ start: +c.start.toFixed(3), end: +c.end.toFixed(3) }));
}

export function composeRecastPrompt(mapping: string, cast: CastMember[], hasAudio: boolean, imageCounts: readonly number[] = cast.map(() => 1)): string {
  if (imageCounts.length !== cast.length || imageCounts.some((count) => !Number.isInteger(count) || count < 1)) {
    throw new PlanError("Each cast member must have at least one reference image.");
  }
  let image = 1;
  const castLines = cast.map((c, i) => {
    const count = imageCounts[i];
    const first = image;
    image += count;
    const label = count === 1 ? `Image ${first}` : `Images ${first}–${image - 1}`;
    return `${label}: ${c.name ? c.name : `person ${i + 1}`} — the replacement identity (face, hair, build, wardrobe) for the person mapped to them above.`;
  });
  const lines = [
    mapping.trim(),
    "",
    "Recast: reference video 1 is the source footage. Recreate it exactly — the same motion, blocking, camera moves, framing, lens, shot cuts and timing — and replace only the people.",
    ...castLines,
    "Keep the setting, props, lighting and color of reference video 1.",
  ];
  if (hasAudio) lines.push(AUDIO_LINE);
  return lines.join("\n");
}

export async function planRecast(input: RecastInput): Promise<{ params: H3Params; estimate: CostEstimate; dependsOn: string | null; quote: MiniMaxQuoteResult; quoteSegments: H3QuoteSegment[]; costAlternatives: H3CostAlternatives }> {
  const warnings: string[] = [];
  const mapping = (input.mappingPrompt ?? "").trim();
  if (!mapping) fail("Describe who becomes whom (mapping prompt).");
  const resolution: Resolution = input.resolution ?? "768P";
  if (!["768P", "2K"].includes(resolution)) fail("resolution must be 768P or 2K.");
  if (!input.cast?.length) fail("Add at least one cast photo.");


  const src = await checkVideo(input.sourceVideo, "Source video", { clipLimits: false });
  if (src.dur < LIMITS.recastSource.min || src.dur > LIMITS.recastSource.max + 0.05)
    fail(`Source footage must be ${LIMITS.recastSource.min}–${LIMITS.recastSource.max} s (got ${src.dur.toFixed(1)} s).`);
  if (src.dur < 5) warnings.push("Source is under 5 s; outputs are billed at H3's 4 s minimum per segment.");
  const ext = path.extname(src.abs).toLowerCase();
  if (![".mp4", ".mov"].includes(ext)) warnings.push("Source will be re-encoded to MP4 per segment.");

  const cast: CastMember[] = [];
  for (const [i, c] of input.cast.entries()) {
    if (!c || typeof c !== "object") fail(`Cast member ${i + 1} is invalid.`);
    if ("characterId" in c || "lookRevisionId" in c || "imageIndices" in c) {
      if (!("characterId" in c) || typeof c.characterId !== "string" || !c.characterId.trim() ||
          !("lookRevisionId" in c) || typeof c.lookRevisionId !== "string" || !c.lookRevisionId.trim() ||
          !("imageIndices" in c) || !Array.isArray(c.imageIndices) || !c.imageIndices.length || "path" in c) {
        fail(`Cast member ${i + 1} needs characterId, lookRevisionId and nonempty imageIndices.`);
      }
      const selection = c as { characterId: string; lookRevisionId: string; imageIndices: number[] };
      const look = resolveLookSnapshot({ lookRevisionId: selection.lookRevisionId });
      if (look.characterId !== selection.characterId) fail(`Look ${look.lookRevisionId} belongs to another character.`);
      if (selection.imageIndices.some((n) => !Number.isInteger(n) || n < 1 || n > look.assets.length)) {
        fail(`Cast member ${i + 1} imageIndices must be integers from 1 to ${look.assets.length}.`);
      }
      if (new Set(selection.imageIndices).size !== selection.imageIndices.length) fail(`Cast member ${i + 1} imageIndices contain duplicates.`);
      const selected = selection.imageIndices.map((n) => look.assets[n - 1]);
      const paths: string[] = [];
      for (const asset of selected) {
        const snapshot = getAssetSnapshot(asset.assetSha256);
        if (!snapshot) throw new PlanError(`Frozen look image ${asset.assetSha256} is missing.`);
        await verifyAssetSnapshot(snapshot);
        paths.push(await checkImage(snapshot.path, `Cast member ${i + 1} look image`));
      }
      cast.push({ path: paths[0], paths, name: look.characterDisplayName, frozenLook: {
        castIndex: i, characterId: look.characterId, characterName: look.characterDisplayName,
        lookRevisionId: look.lookRevisionId, lookName: look.displayName, revision: look.revision,
        imageSha256s: selected.map((asset) => asset.assetSha256),
      } });
    } else {
      if (!("path" in c) || typeof c.path !== "string" || !c.path.trim()) fail(`Cast member ${i + 1} needs a photo path.`);
      cast.push({ path: await checkImage(c.path, `Cast photo ${i + 1}`), name: c.name?.trim() || undefined });
    }
  }
  const imageCount = cast.reduce((sum, c) => sum + (c.paths?.length ?? 1), 0);
  if (imageCount > LIMITS.recastCast) fail(`Recast allows at most ${LIMITS.recastCast} reference images per task; selected ${imageCount} across ${cast.length} cast members.`);

  const audio = await resolveAudio(input.audioReference, { allowOverlong: true });
  const hasAudio = !!(audio.path || audio.dependsOn);

  const { cuts, shots } = await detectShots(src.abs, src.dur);
  const chunks = chunkShots(shots);
  const segments: H3Segment[] = chunks.map((c, i) => ({
    index: i,
    start: c.start,
    end: c.end,
    durationParam: clampDuration(c.end - c.start),
    trimTo: +(c.end - c.start).toFixed(3),
    status: "pending",
  }));
  if (segments.length > 1) warnings.push(`Source split at shot cuts into ${segments.length} H3 tasks (15 s reference-video limit per task), stitched back in order.`);

  const soundtrack: Soundtrack =
    input.soundtrack && input.soundtrack !== "auto" ? input.soundtrack : hasAudio ? "h3" : src.hasAudio ? "source" : "h3";
  if (soundtrack === "source" && !src.hasAudio) warnings.push("Source has no audio track; the output will be silent.");
  if (soundtrack === "voice" && !hasAudio) fail("Soundtrack 'voice' needs an audio reference.");

  const finalPrompt = composeRecastPrompt(mapping, cast, hasAudio, cast.map((c) => c.paths?.length ?? 1));
  if ([...finalPrompt].length > LIMITS.promptChars) fail(`Mapping prompt is too long (H3 limit ${LIMITS.promptChars} characters).`);

  const estimate = estimateSegments(resolution, segments, imageCount, hasAudio);
  const quoteSegments = recastQuoteSegments(segments, imageCount);
  const priced = quoteH3Segments(quoteSegments, resolution, "recast");
  return {
    params: {
      mode: "recast",
      prompt: mapping,
      finalPrompt,
      resolution,
      duration: +src.dur.toFixed(3),
      ratio: "adaptive",
      referenceImages: cast.flatMap((c) => c.paths ?? [c.path]),
      referenceVideos: [],
      audioReference: input.audioReference ?? null,
      audioPath: audio.path,
      audioPreparation: audio.preparation,
      sourceVideo: src.abs,
      cast,
      soundtrack,
      shots,
      cuts,
      segments,
      warnings,
    },
    estimate,
    dependsOn: audio.dependsOn,
    quote: priced.quote,
    quoteSegments,
    costAlternatives: h3CostAlternatives(quoteSegments, { operation: "recast" }),
  };
}

/**
 * Recast task quantities: each prepared chunk's source slice is that task's original input
 * video (`V`), billed with its own output seconds (`D`) and its own first-five-image allowance.
 */
export function recastQuoteSegments(segments: readonly H3Segment[], imagesPerTask: number): H3QuoteSegment[] {
  return segments.map((s) => ({
    segmentIndex: s.index,
    outputSeconds: s.durationParam,
    imageCount: imagesPerTask,
    originalInputVideoClipsSeconds: [Math.max(0, s.end - s.start)],
  }));
}

/** Price N segment tasks: each bills its output seconds + its input-video seconds + images beyond 5. */
export function estimateSegments(resolution: Resolution, segments: H3Segment[], imagesPerTask: number, hasAudio: boolean): CostEstimate {
  const priced = quoteH3Segments(recastQuoteSegments(segments, imagesPerTask), resolution, "recast", {
    extraNotes: [
      segments.length === 1
        ? "Recast = H3 reference-to-video with the source as reference video 1."
        : `${segments.length} H3 tasks (one per ≤15 s chunk); every task has its own image allowance.`,
      "MiniMax-H3 official rate card; requested seconds and each source slice rounded up for the estimate.",
      ...(hasAudio ? ["Reference audio is free on MiniMax; the voice take is charged once when created."] : []),
    ],
  });
  return priced.estimate;
}

/**
 * Delivery variants and their selection are OUTPUT state owned by the finished take that
 * created them — they are not frozen generation inputs. A newly planned job (reroll,
 * 2K-final reroll, regeneration) strips them: its outputs are freshly generated main only,
 * so an inherited selectedId would resolve as missing-selected and inherited variant paths
 * would point at another take's deliveries. The parent keeps its own records untouched.
 */
export function stripDeliveryOutputState(p: H3Params): void {
  const record = p as unknown as Record<string, unknown>;
  delete record.deliveryVariants;
  delete record.selectedDeliveryId;
}

// ---------------------------------------------------------------- 768P -> 2K regeneration

type ParentUsage = { outputSeconds: number | null; inputSeconds: number | null; imageCount: number | null };

/** Provider-reported usage of a finished source task, or nulls when it was never reported. */
function parentUsageOf(s: H3Segment): ParentUsage {
  const u = s.usage ?? {};
  return {
    outputSeconds: typeof u.output_seconds === "number" ? u.output_seconds : null,
    inputSeconds: typeof u.input_seconds === "number" ? u.input_seconds : null,
    imageCount: typeof u.input_image_count === "number" ? u.input_image_count : null,
  };
}

/** Exact prepared per-segment facts (1-based). Provided by the caller from the frozen manifest. */
export type UpscaleSegmentFacts = { videoClips: number[]; videoSeconds: number; imageCount: number; audioCount: number };
export type UpscaleFactsProvider = (segmentIndex1: number) => UpscaleSegmentFacts | null;

export type UpscalePlan = {  params: H3Params;
  estimate: CostEstimate;
  quote: MiniMaxQuoteResult;
  quoteSegments: H3QuoteSegment[];
  /** Route availability is NOT established here: I07C owns exact eligibility/preparation. */
  costAlternatives: H3CostAlternatives;
  routeDecision: { route: "regeneration"; candidates: ["source_task_id", "base_video"]; availability: "unconfirmed"; parentJobId: string };
};

/**
 * 2K regeneration quote (§8.1/§4.3). Both routes use `0.05(D+V) + 0.025E`. `V` is the ORIGINAL
 * input seconds: a Recast task re-sends its source slice, while a generic ref2va regeneration
 * re-sends its original reference videos — the old "only Recast" fallback under-counted those.
 * The base_video payload is recorded as evidence but EXCLUDED from V. Source usage is used
 * where known; otherwise the parent's frozen manifest durations apply.
 */
export function planUpscale(parent: Job, factsFor?: UpscaleFactsProvider): UpscalePlan {
  if (parent.provider !== "minimax" || !["h3_generate", "h3_recast"].includes(parent.kind)) fail("Only H3 video takes can be regenerated at 2K.");
  if (parent.status !== "succeeded") fail("The 768P take must finish first.");
  if (parent.verdict === "killed") fail("A killed take can't be regenerated at 2K; reroll the take instead.");
  const p = parent.params as H3Params;
  if (p.resolution !== "768P") fail("Regeneration takes a 768P take to 2K; this take is already 2K.");
  const imagesPerTask = imageCountOfParams(p);
  const recast = p.mode === "recast";
  const manifestClips = p.mode === "recast" ? [] : manifestReferenceVideoDurations(parent.id);
  const quoteSegments: H3QuoteSegment[] = p.segments.map((s) => {
    const known = parentUsageOf(s);
    const reportedInput = known.inputSeconds;
    // I07C: the exact prepared original inputs for this 1-based segment (never the current
    // source path or the whole Recast range). base_video is never part of these facts.
    const facts = factsFor ? factsFor(s.index + 1) : null;
    const originalClips = facts
      ? facts.videoClips
      : recast
        ? [Math.max(0, s.end - s.start)]
        : manifestClips.length
          ? manifestClips
          : reportedInput != null
            ? [reportedInput]
            : [];
    return {
      segmentIndex: s.index,
      outputSeconds: Math.ceil((known.outputSeconds ?? s.durationParam) - 1e-6),
      imageCount: known.imageCount ?? facts?.imageCount ?? imagesPerTask,
      // Provider usage is authoritative when reported; otherwise quote the exact frozen clips,
      // each rounded up separately.
      originalInputVideoClipsSeconds: reportedInput != null ? [reportedInput] : originalClips,
      baseVideoSeconds: s.durationParam,
    };
  });
  const priced = quoteH3Segments(quoteSegments, "2K", "regenerate", {
    regenerationRoute: "source_task_id",
    extraNotes: [
      "MiniMax-H3 regeneration rate card: 0.05(D+V) + 0.025E per task; the base_video payload is excluded from V.",
      "Source-task and base-video routes use this same formula; route availability is not promised.",
      ...(recast ? ["Multi-segment Recast: every original raw segment is quoted separately, each with its own image allowance."] : []),
    ],
  });
  const params: H3Params = {
    ...p,
    mode: "upscale",
    resolution: "2K",
    parentJobId: parent.id,
    segments: p.segments.map((s) => ({ index: s.index, start: s.start, end: s.end, durationParam: s.durationParam, trimTo: s.trimTo, status: "pending" as SegStatus })),
    warnings: [],
  };
  // The upgrade child owns fresh output state: no inherited delivery variants/selection.
  stripDeliveryOutputState(params);
  return {
    params,
    estimate: priced.estimate,
    quote: priced.quote,
    quoteSegments,
    costAlternatives: h3CostAlternatives(quoteSegments, { operation: "regenerate" }),
    routeDecision: { route: "regeneration", candidates: ["source_task_id", "base_video"], availability: "unconfirmed", parentJobId: parent.id },
  };
}
