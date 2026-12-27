import { WorkloadError } from "./workload.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot } from "./asset-store.js";
import { PlanError, type H3Params, type H3Segment, type RawOutputMediaRecord } from "./h3plan.js";
import {
  H3InputValidationError,
  inspectReferenceAudioProbe,
  inspectReferenceClipDuration,
  inspectReferenceVideoProbe,
  probeExistingFile,
  type H3InputIssue,
} from "./h3-input-validation.js";
import { countVideoFrames, cutClip, probe, sha256File, sliceAudio, type ProbeResult } from "./media.js";
import { getDataDir } from "./paths.js";
import type { ProviderError } from "./providers/errors.js";
import { getJob, type Job } from "./jobs.js";
import { getJobProvenance, type JobProvenanceRecord } from "./provenance.js";
import { currentConnectionGeneration } from "./secrets.js";
import {
  manifestSha256,
  type ManifestMediaEntry,
  type ManifestMediaKind,
  type ManifestMediaProbe,
  type ManifestMediaRole,
  type ManifestSegmentInput,
  type SubmissionManifest,
} from "./submission-manifest.js";

// I07C: exact-input regeneration and raw-output eligibility (higgsfield build spec §4.3,
// §5, §5.1, §8.1, §9). This module owns the provider-bound "original inputs" snapshot and
// the server-side eligibility rules shared by every 2K door. It never re-cuts a slice from a
// mutable source at replay time: preparation happens once, before admission, and the exact
// bytes/hashes/roles/order are frozen in the manifest. Provider raw outputs are snapshotted
// after download; a stitched/trimmed/voice-remixed delivery is never a regeneration source.
//
// CONTRACT FOR COST/QUOTE (I07B) AND REPLAY:
//   manifest.segments[i] is 1-based (`segmentIndex === i + 1`); runtime H3Segment.index is
//   0-based. `preparedMedia` is in provider request order and has contiguous per-kind
//   ordinals. `preparedMedia` contains ONLY original role-bearing inputs: never base_video.
//   The appended fallback base_video lives in the upscale manifest media (role base_video) and
//   in H3Segment.rawOutputMedia; it is excluded from original V. Use segmentVideoSeconds()
//   below for the scalar original V, and segmentAudios()/segmentVideos() for role counts;
//   never re-probe or infer durations from the current look/source paths.

export const SOURCE_TASK_QUERY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** §4.3 base_video rules: all values are inclusive; frames must be 107 + 17k (k=0..15). */
export const BASE_VIDEO_RULES = {
  fps: 24,
  fpsEpsilon: 0.01,
  dimensionMultiple: 32,
  area: { min: 589_824, max: 1_032_192 },
  frames: { first: 107, step: 17, last: 362 },
} as const;

export type BaseVideoFacts = {
  width: number | null;
  height: number | null;
  area: number | null;
  fps: number | null;
  frames: number | null;
  hasAudio: boolean;
  durationS: number | null;
};

export type BaseVideoAssessment = {
  eligible: boolean;
  facts: BaseVideoFacts;
  issues: RegenerationIssue[];
};

export type RegenerationIssue = {
  code: string;
  message: string;
  segmentIndex?: number;
};

export type SourceTaskRoute = {
  available: boolean;
  reason: string;
  taskIds: string[];
  sourceCreatedAt: number | null;
  windowEndsAt: number | null;
  windowExpired: boolean;
};

export type FallbackRoute = {
  available: boolean;
  reason: string;
  issues: RegenerationIssue[];
  segments: BaseVideoAssessment[];
};

export type RegenerationEligibility = {
  parentJobId: string;
  checkedAt: number;
  eligible: boolean;
  sourceTask: SourceTaskRoute;
  fallback: FallbackRoute;
  issues: RegenerationIssue[];
};

export class RegenerationUnavailableError extends Error {
  readonly code = "REGENERATION_UNAVAILABLE";
  constructor(message: string, public readonly details: { parentJobId: string; issues: RegenerationIssue[]; sourceTask?: SourceTaskRoute; fallback?: FallbackRoute }) {
    super(message);
    this.name = "RegenerationUnavailableError";
  }
}

/** Manifest probe shape (additive codec/fps facts included when known). */
export function manifestProbeOf(pr: ProbeResult): ManifestMediaProbe {
  const out: NonNullable<ManifestMediaProbe> = {};
  if (pr.formatName != null) out.container = pr.formatName;
  if (pr.width != null) out.width = pr.width;
  if (pr.height != null) out.height = pr.height;
  if (pr.durationS != null) out.durationS = pr.durationS;
  if (pr.videoCodec != null) out.videoCodec = pr.videoCodec;
  if (pr.audioCodec != null) out.audioCodec = pr.audioCodec;
  if (pr.fps != null) out.fps = pr.fps;
  return out;
}

function textSha(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function managedAbs(relativePath: string): string {
  return path.join(getDataDir(), ...relativePath.split("/"));
}

function normalize(p: string): string {
  return path.resolve(p);
}

function roleOrder(role: ManifestMediaRole): number {
  switch (role) {
    case "first_frame":
      return 0;
    case "last_frame":
      return 1;
    case "reference_video":
      return 2;
    case "reference_image":
      return 3;
    case "reference_audio":
      return 4;
    case "base_video":
      return 99;
  }
}

/**
 * The exact original-input record for one H3 task segment. New jobs carry this in
 * `manifest.segments`; recast mirrors it in `recast.segments[].preparedMedia`.
 *
 * A legacy single-segment generation/recast without a `segments` record is NOT synthesized
 * from mutable params: only a non-recast manifest may reconstruct its exact ordered inputs
 * from the top-level frozen `media` entries (those bytes are already immutable). Recast
 * requires the recorded provider-bound slices and returns null otherwise.
 */
export function segmentInputFor(manifest: SubmissionManifest, segmentIndex: number): ManifestSegmentInput | null {
  const frozen = manifest.segments?.find((s) => s.segmentIndex === segmentIndex);
  if (frozen) return frozen;
  if (manifest.mode === "recast" || manifest.recast) return null;
  if (manifest.mode === "upscale") return null;
  const counters: Record<ManifestMediaKind, number> = { image: 0, video: 0, audio: 0 };
  const ordered = [...manifest.media]
    .filter((m) => m.role !== "base_video")
    .sort((a, b) => roleOrder(a.role) - roleOrder(b.role) || a.ordinal - b.ordinal)
    .map((m) => ({ ...structuredClone(m), ordinal: ++counters[m.kind] }));
  return {
    preparationVersion: 1,
    segmentIndex: 1,
    text: manifest.finalPrompt,
    textSha256: textSha(manifest.finalPrompt),
    preparedMedia: ordered,
  };
}

export type PreparedOriginalInputs = {
  segments: ManifestSegmentInput[];
  /** Recast mirror keyed by 1-based segment index. */
  recastPreparedMedia: Map<number, ManifestMediaEntry[]>;
};

/**
 * Prepare the actual provider-bound inputs for every segment BEFORE the final quote/admission:
 * Recast chunks are cut, voice slices are rendered/padded, and complete prepared audio is
 * reused as-is (never needlessly re-encoded). Each produced file is validated with the same
 * shared H3 input rules and copied into the content-addressed asset store. The temp working
 * copies are deleted; the manifest carries only immutable managed hashes/paths.
 */
export async function prepareExactOriginalInputs(
  params: H3Params,
  entryByPath: ReadonlyMap<string, ManifestMediaEntry>,
  opts: { workDir?: string } = {},
): Promise<PreparedOriginalInputs> {
  if (params.mode === "upscale") throw new PlanError("Regeneration inputs are cloned from the parent's frozen record, not re-prepared from an upscale job.");
  const workDir = opts.workDir ?? path.join(getDataDir(), "prepared", "h3", `${process.pid}-${crypto.randomUUID()}`);
  fs.mkdirSync(workDir, { recursive: true });
  const segments: ManifestSegmentInput[] = [];
  const recastPreparedMedia = new Map<number, ManifestMediaEntry[]>();
  try {
    for (const [i, seg] of params.segments.entries()) {
      const segmentIndex = i + 1;
      const counters: Record<ManifestMediaKind, number> = { image: 0, video: 0, audio: 0 };
      const preparedMedia: ManifestMediaEntry[] = [];
      const addExisting = (file: string, role: ManifestMediaRole): void => {
        const entry = entryByPath.get(normalize(file));
        if (!entry) throw new PlanError(`The prepared ${role} input for segment ${segmentIndex} is missing from the frozen media records.`);
        if (entry.role === "base_video") throw new PlanError("A provider raw output cannot be an original segment input.");
        preparedMedia.push({ ...structuredClone(entry), ordinal: ++counters[entry.kind] });
      };
      const addDerived = (snapshotPath: string, entry: ManifestMediaEntry): void => {
        preparedMedia.push({ ...entry, ordinal: ++counters[entry.kind] });
      };

      if (params.mode === "fl2va") {
        if (params.firstFrame) addExisting(params.firstFrame, "first_frame");
        if (params.lastFrame) addExisting(params.lastFrame, "last_frame");
      } else if (params.mode === "t2va") {
        // text only
      } else if (params.mode === "recast") {
        if (!params.sourceVideo || !fs.existsSync(params.sourceVideo)) {
          throw new PlanError(`The recast source for segment ${segmentIndex} is no longer available; original inputs cannot be established.`);
        }
        const sourceSha = sha256File(params.sourceVideo);
        const tmp = path.join(workDir, `seg${segmentIndex}-src.mp4`);
        await cutClip(params.sourceVideo, seg.start, seg.end, tmp, !params.audioPath);
        const pr = await probeExistingFile(tmp, `Recast slice ${segmentIndex}`);
        const issues = [
          ...inspectReferenceVideoProbe(pr, `Recast slice ${segmentIndex}`),
          ...inspectReferenceClipDuration(pr.durationS, `Recast slice ${segmentIndex}`),
        ];
        if (issues.length) throw new H3InputValidationError(issues);
        const snap = await snapshotAsset(tmp);
        if (snap.mediaKind !== "video") throw new PlanError(`Recast slice ${segmentIndex} is not a video file.`);
        addDerived(snap.path, {
          kind: "video",
          role: "reference_video",
          ordinal: 0,
          sha256: snap.sha256,
          relativePath: snap.relativePath,
          bytes: snap.bytes,
          probe: manifestProbeOf(snap.probe),
          derivedFromSha256: sourceSha,
          transform: "recast-cut",
        });
        seg.sourceChunkMedia = {
          kind: "video",
          role: "reference_video",
          transform: "recast-cut",
          sha256: snap.sha256,
          relativePath: snap.relativePath,
          bytes: snap.bytes,
          durationS: snap.probe.durationS ?? 0,
          sourceSha256: sourceSha,
        };
        for (const img of params.referenceImages) addExisting(img, "reference_image");
        if (params.audioPath) {
          const audioSha = sha256File(params.audioPath);
          const audioTmp = path.join(workDir, `seg${segmentIndex}-audio.mp3`);
          const slice = await sliceAudio(params.audioPath, seg.start, seg.end - seg.start, audioTmp);
          if (slice) {
            const apr = await probeExistingFile(slice, `Audio slice ${segmentIndex}`);
            const aIssues = inspectReferenceAudioProbe(apr, `Audio slice ${segmentIndex}`);
            if (aIssues.length) throw new H3InputValidationError(aIssues);
            const aSnap = await snapshotAsset(slice);
            if (aSnap.mediaKind !== "audio") throw new PlanError(`Audio slice ${segmentIndex} is not an audio file.`);
            addDerived(aSnap.path, {
              kind: "audio",
              role: "reference_audio",
              ordinal: 0,
              sha256: aSnap.sha256,
              relativePath: aSnap.relativePath,
              bytes: aSnap.bytes,
              probe: manifestProbeOf(aSnap.probe),
              derivedFromSha256: audioSha,
              transform: "recast-audio-slice",
            });
            seg.audioSliceMedia = {
              kind: "audio",
              role: "reference_audio",
              transform: "recast-audio-slice",
              sha256: aSnap.sha256,
              relativePath: aSnap.relativePath,
              bytes: aSnap.bytes,
              durationS: aSnap.probe.durationS ?? 0,
              sourceSha256: audioSha,
            };
          }
        }
      } else {
        for (const v of params.referenceVideos) addExisting(v, "reference_video");
        for (const img of params.referenceImages) addExisting(img, "reference_image");
        if (params.audioPath) addExisting(params.audioPath, "reference_audio");
      }

      segments.push({
        preparationVersion: 1,
        segmentIndex,
        text: params.finalPrompt,
        textSha256: textSha(params.finalPrompt),
        preparedMedia,
      });
      if (params.mode === "recast") recastPreparedMedia.set(segmentIndex, preparedMedia);
    }
    return { segments, recastPreparedMedia };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function verifiedEntryPath(entry: ManifestMediaEntry): Promise<string> {
  const snap = getAssetSnapshot(entry.sha256);
  if (!snap) {
    throw new PlanError(
      `Frozen original ${entry.role} ${entry.ordinal} (${entry.sha256.slice(0, 12)}…) is unavailable; regeneration and replay are blocked. Current files are never substituted.`,
    );
  }
  if (snap.relativePath !== entry.relativePath || snap.bytes !== entry.bytes) {
    throw new PlanError(
      `Frozen original ${entry.role} ${entry.ordinal} metadata does not match the managed asset; regeneration is blocked rather than repairing from current files.`,
    );
  }
  try {
    await verifyAssetSnapshot(snap);
  } catch (e) {
    throw new PlanError(
      `Frozen original ${entry.role} ${entry.ordinal} failed verification: ${(e as Error).message} Regeneration is blocked; restore the managed bytes or re-create the take.`,
    );
  }
  return snap.path;
}

function contentItemFor(entry: ManifestMediaEntry, url: string): { type: "image_url" | "video_url" | "audio_url"; role: ManifestMediaRole; [key: string]: unknown } {
  if (entry.kind === "image") return { type: "image_url", image_url: { url }, role: entry.role };
  if (entry.kind === "video") return { type: "video_url", video_url: { url }, role: entry.role };
  return { type: "audio_url", audio_url: { url }, role: entry.role };
}

/**
 * Build the exact original-items portion of a regeneration content request (without the
 * base_video item). Text bytes and role/order come from the frozen segment record; every
 * managed asset is verified before it is uploaded. Returns null when the exact inputs cannot
 * be established (legacy recast without recorded slices) — callers must block, never fill
 * from current paths.
 */
export async function originalContentForSegment(
  manifest: SubmissionManifest,
  segmentIndex: number,
  upload: (localPath: string) => Promise<string>,
): Promise<{ text: string; content: any[]; media: ManifestMediaEntry[] } | null> {
  const segment = segmentInputFor(manifest, segmentIndex);
  if (!segment) return null;
  const content: any[] = [{ type: "text", text: segment.text }];
  for (const entry of segment.preparedMedia) {
    if (entry.role === "base_video") throw new PlanError("base_video cannot be an original input item.");
    const file = await verifiedEntryPath(entry);
    content.push(contentItemFor(entry, await upload(file)));
  }
  return { text: segment.text, content, media: segment.preparedMedia };
}

/** A verified managed path for a segment's raw provider output (never a delivery mux). */
export async function verifiedRawOutputPath(record: RawOutputMediaRecord): Promise<string> {
  const snap = getAssetSnapshot(record.sha256);
  if (!snap) {
    throw new PlanError(`The raw 768P segment output (${record.sha256.slice(0, 12)}…) is unavailable; 2K generation is blocked. Delivery files are never substituted.`);
  }
  if (snap.relativePath !== record.relativePath || snap.bytes !== record.bytes) {
    throw new PlanError("The raw 768P segment output metadata does not match the managed asset; regeneration is blocked.");
  }
  try {
    await verifyAssetSnapshot(snap);
  } catch (e) {
    if (e instanceof WorkloadError) throw e;
    throw new PlanError(`The raw 768P segment output failed verification: ${(e as Error).message} Regeneration is blocked; delivery remixes are never substituted.`);
  }
  return snap.path;
}

/** Snapshot a downloaded provider output immediately; returns the durable segment record. */
export async function snapshotRawProviderOutput(outputPath: string): Promise<RawOutputMediaRecord> {
  const snap = await snapshotAsset(outputPath);
  if (snap.mediaKind !== "video") throw new PlanError(`The provider raw output is ${snap.mediaKind}, not a video.`);
  return {
    kind: "video",
    role: "base_video",
    transform: "provider-raw",
    sha256: snap.sha256,
    relativePath: snap.relativePath,
    bytes: snap.bytes,
    durationS: snap.probe.durationS,
    probe: manifestProbeOf(snap.probe),
    sourceSha256: null,
  };
}

export function rawOutputRecordForSegment(parent: Job, segmentIndex: number): RawOutputMediaRecord | null {
  const p = parent.params as H3Params;
  const seg = p.segments?.[segmentIndex - 1];
  return seg?.rawOutputMedia ?? null;
}

async function evaluateBaseVideo(record: RawOutputMediaRecord, segmentIndex: number): Promise<BaseVideoAssessment & { path?: string }> {
  let managed: string;
  try {
    managed = await verifiedRawOutputPath(record);
  } catch (e) {
    return {
      eligible: false,
      facts: { width: null, height: null, area: null, fps: null, frames: null, hasAudio: false, durationS: null },
      issues: [{ code: "RAW_UNAVAILABLE", message: (e as Error).message, segmentIndex }],
    };
  }
  const assessment = await inspectBaseVideo(managed);
  return { ...assessment, issues: assessment.issues.map((i) => ({ ...i, segmentIndex })), path: managed };
}

/** Probe the actual raw file: audio, 24 fps, /32 dimensions, pixel area and counted frames. */
export async function inspectBaseVideo(file: string): Promise<BaseVideoAssessment> {
  const issues: RegenerationIssue[] = [];
  let pr: ProbeResult;
  try {
    pr = await probe(file);
  } catch (e) {
    return {
      eligible: false,
      facts: { width: null, height: null, area: null, fps: null, frames: null, hasAudio: false, durationS: null },
      issues: [{ code: "PROBE", message: `The raw 768P segment could not be probed: ${(e as Error).message}` }],
    };
  }
  const frames = await countVideoFrames(file).catch(() => null);
  const width = pr.width;
  const height = pr.height;
  const area = width && height ? width * height : null;
  const facts: BaseVideoFacts = { width, height, area, fps: pr.fps ?? null, frames, hasAudio: pr.hasAudio, durationS: pr.durationS };
  if (!pr.hasAudio) issues.push({ code: "NO_AUDIO", message: "The raw 768P segment has no audio track; base_video fallback needs its provider audio." });
  if (typeof pr.fps !== "number" || !Number.isFinite(pr.fps) || Math.abs(pr.fps - BASE_VIDEO_RULES.fps) > BASE_VIDEO_RULES.fpsEpsilon) {
    issues.push({ code: "FPS", message: `The raw 768P segment is ${typeof pr.fps === "number" ? pr.fps.toFixed(3) : "unknown"} fps; base_video needs 24 fps.` });
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || !width || !height || width % BASE_VIDEO_RULES.dimensionMultiple !== 0 || height % BASE_VIDEO_RULES.dimensionMultiple !== 0) {
    issues.push({ code: "DIMENSIONS", message: `The raw 768P segment is ${width ?? "?"}×${height ?? "?"}; both sides must be multiples of 32.` });
  }
  if (area == null || area < BASE_VIDEO_RULES.area.min || area > BASE_VIDEO_RULES.area.max) {
    issues.push({
      code: "AREA",
      message: `The raw 768P segment covers ${area ?? "unknown"} pixels; base_video needs ${BASE_VIDEO_RULES.area.min}–${BASE_VIDEO_RULES.area.max}.`,
    });
  }
  if (frames == null) {
    issues.push({ code: "FRAME_COUNT", message: "The raw 768P segment has no reliable decoded frame count; base_video fallback is unavailable." });
  } else if (frames < BASE_VIDEO_RULES.frames.first || frames > BASE_VIDEO_RULES.frames.last || (frames - BASE_VIDEO_RULES.frames.first) % BASE_VIDEO_RULES.frames.step !== 0) {
    issues.push({
      code: "FRAME_COUNT",
      message: `The raw 768P segment has ${frames} frames; base_video needs 107+17k up to 362.`,
    });
  }
  return { eligible: issues.length === 0, facts, issues };
}

/** Verify every frozen input asset referenced by a manifest (top-level and per segment). */
export async function verifyManifestInputs(manifest: SubmissionManifest): Promise<RegenerationIssue[]> {
  const issues: RegenerationIssue[] = [];
  const seen = new Set<string>();
  const check = async (entry: ManifestMediaEntry, label: string): Promise<void> => {
    if (entry.role === "base_video" || seen.has(entry.sha256)) return;
    seen.add(entry.sha256);
    try {
      await verifiedEntryPath(entry);
    } catch (e) {
      issues.push({ code: "ORIGINAL_UNAVAILABLE", message: `${label}: ${(e as Error).message}` });
    }
  };
  for (const entry of manifest.media) await check(entry, `Original ${entry.role} ${entry.ordinal}`);
  for (const segment of manifest.segments ?? []) {
    for (const entry of segment.preparedMedia) await check(entry, `Segment ${segment.segmentIndex} ${entry.role} ${entry.ordinal}`);
  }
  return issues;
}

/** The source_task route is offered only inside the documented 7-day query window. */
export function sourceTaskRoute(parent: Job, now = Date.now()): SourceTaskRoute {
  const p = parent.params as H3Params;
  const taskIds = (p.segments ?? []).map((s) => s.taskId).filter((t): t is string => !!t);
  const sourceCreatedAt = parent.submittedAt ?? parent.createdAt ?? null;
  const windowEndsAt = sourceCreatedAt != null ? sourceCreatedAt + SOURCE_TASK_QUERY_WINDOW_MS : null;
  const windowExpired = windowEndsAt != null && now > windowEndsAt;
  if (parent.provider !== "minimax" || !["h3_generate", "h3_recast"].includes(parent.kind)) {
    return { available: false, reason: "Only a MiniMax-H3 video take has a provider task to regenerate.", taskIds, sourceCreatedAt, windowEndsAt, windowExpired };
  }
  const recordedGeneration = (p as unknown as { providerConnectionGeneration?: string }).providerConnectionGeneration;
  const currentGeneration = currentConnectionGeneration("minimax");
  if (recordedGeneration && currentGeneration && recordedGeneration !== currentGeneration) {
    return {
      available: false,
      reason: "The original provider task was recorded under a different MiniMax connection, so ownership of that task cannot be established. Base_video fallback may still be available from the frozen bytes.",
      taskIds,
      sourceCreatedAt,
      windowEndsAt,
      windowExpired,
    };
  }
  if (!taskIds.length || taskIds.length !== (p.segments ?? []).length) {
    return { available: false, reason: "The original provider task id(s) were not recorded for every segment.", taskIds, sourceCreatedAt, windowEndsAt, windowExpired };
  }
  if (windowExpired) {
    return { available: false, reason: "The original provider task is outside the documented 7-day query window.", taskIds, sourceCreatedAt, windowEndsAt, windowExpired };
  }
  return {
    available: true,
    reason: "The source-task route may be attempted; whitelist entitlement is unconfirmed and is never probed with a paid call.",
    taskIds,
    sourceCreatedAt,
    windowEndsAt,
    windowExpired,
  };
}

export type SourceTaskRefusal =
  | { fallbackAllowed: true; kind: "whitelist" | "expired_source"; reason: string }
  | { fallbackAllowed: false; kind: "other"; reason: string };

/**
 * §4.3 deterministic refusal classification. Only a 400/403/404 JSON error with no accepted
 * task id and a message naming whitelist / white list, or `invalid task_id` for a source
 * already outside its 7-day window, may fall back. Auth, balance, moderation, rate limits,
 * transport ambiguity and unexplained 4xx/5xx never do.
 */
export function classifySourceTaskRefusal(error: unknown, sourceCreatedAt: number | null, now = Date.now()): SourceTaskRefusal {
  const anyErr = error as ProviderError;
  const status = typeof anyErr?.httpStatus === "number" ? anyErr.httpStatus : null;
  const code = String(anyErr?.code ?? "");
  const message = String(anyErr?.message ?? (error as Error)?.message ?? "");
  const text = `${code} ${message}`.toLowerCase();
  if (status == null || ![400, 403, 404].includes(status)) {
    return { fallbackAllowed: false, kind: "other", reason: `Not a documented source-task refusal (${status ?? "no HTTP status"}): ${message}` };
  }
  if (code === "no_task_id") {
    return { fallbackAllowed: false, kind: "other", reason: "The regeneration response had no task id; its outcome may be accepted and is not a refusal." };
  }
  if (/whitelist|white\s*list/.test(text)) {
    return { fallbackAllowed: true, kind: "whitelist", reason: `Source-task whitelist refusal: ${message}` };
  }
  if (/invalid\s*task_?id/.test(text)) {
    if (sourceCreatedAt != null && now - sourceCreatedAt > SOURCE_TASK_QUERY_WINDOW_MS) {
      return { fallbackAllowed: true, kind: "expired_source", reason: `Source task is outside the 7-day window: ${message}` };
    }
    return { fallbackAllowed: false, kind: "other", reason: `Source task was rejected as invalid while still inside the query window: ${message}` };
  }
  return { fallbackAllowed: false, kind: "other", reason: `Unexplained regeneration refusal: ${message}` };
}

export type FrozenUpscaleContext = {
  manifest: SubmissionManifest;
  manifestSha256: string;
  /** True only when exact original inputs can be reconstructed for fallback. */
  sourceInputsReplayable: boolean;
  sourceInputsReason: string | null;
};

/**
 * Build the runner's current eligibility context from the upgrade job's SAVED provenance.
 * It never re-snapshots the parent/current look/source files. A legacy upgrade without
 * provenance is source-task-only; recast fallback needs the saved per-segment slices.
 */
export function savedUpscaleContext(parent: Job, prov: JobProvenanceRecord | null): FrozenUpscaleContext {
  if (!prov) {
    const manifest = legacySourceTaskManifest(parent);
    return {
      manifest,
      manifestSha256: manifestSha256(manifest),
      sourceInputsReplayable: false,
      sourceInputsReason: "This upgrade predates a saved exact-input manifest; only the source-task route may be attempted, and current files are never substituted.",
    };
  }
  const manifest = prov.manifest.manifest;
  const pp = parent.params as H3Params;
  const recorded = typeof prov.routeDecision?.sourceInputsReplayable === "boolean" ? prov.routeDecision.sourceInputsReplayable : null;
  const hasAllSegmentInputs = !!manifest.segments && manifest.segments.length === (pp.segments?.length ?? 0);
  const replayable =
    recorded ??
    (pp.mode === "t2va"
      ? true
      : pp.mode === "recast"
        ? hasAllSegmentInputs
        : manifest.media.length > 0 || hasAllSegmentInputs);
  return {
    manifest,
    manifestSha256: prov.manifestSha256,
    sourceInputsReplayable: replayable,
    sourceInputsReason: replayable
      ? null
      : "The saved upgrade manifest has no exact provider-bound recast segment inputs; base_video fallback is unavailable and current files are never substituted.",
  };
}

/**
 * Server-side eligibility shared by estimate, HTTP submit, MCP submit and the runner. Parent
 * identity/status checks mirror §4.3; `source_task` may be offered with unconfirmed whitelist,
 * while fallback is offered only with exact original inputs and every raw segment passing the
 * actual-file rules. No paid capability probe is ever made here.
 */
export async function evaluateUpscaleEligibility(parent: Job, frozen: FrozenUpscaleContext, now = Date.now()): Promise<RegenerationEligibility> {
  const issues: RegenerationIssue[] = [];
  if (parent.provider !== "minimax" || !["h3_generate", "h3_recast"].includes(parent.kind)) {
    issues.push({ code: "PARENT_NOT_H3", message: "Only a MiniMax-H3 video take can be regenerated at 2K." });
  }
  if (parent.status !== "succeeded") issues.push({ code: "PARENT_NOT_FINISHED", message: "The 768P take must finish successfully first." });
  if (parent.verdict === "killed") issues.push({ code: "PARENT_KILLED", message: "A killed take can't be regenerated at 2K; reroll the take instead." });
  const pp = parent.params as H3Params;
  if (pp.mode === "upscale") issues.push({ code: "ALREADY_2K", message: "This take is already a 2K regeneration." });
  else if (pp.resolution !== "768P") issues.push({ code: "PARENT_NOT_768P", message: "Regeneration takes a 768P take to 2K; this take is already 2K." });

  const sourceTask = sourceTaskRoute(parent, now);

  const fallbackIssues: RegenerationIssue[] = [];
  const segments: BaseVideoAssessment[] = [];
  if (!frozen.sourceInputsReplayable) {
    fallbackIssues.push({ code: "ORIGINAL_INPUTS_UNAVAILABLE", message: frozen.sourceInputsReason ?? "The exact original inputs were not recorded, so base_video fallback is unavailable." });
  } else {
    fallbackIssues.push(...(await verifyManifestInputs(frozen.manifest)));
  }
  const parentSegments = pp.segments ?? [];
  for (const [i, seg] of parentSegments.entries()) {
    const record = seg.rawOutputMedia;
    if (!record) {
      const assessment: BaseVideoAssessment = {
        eligible: false,
        facts: { width: null, height: null, area: null, fps: null, frames: null, hasAudio: false, durationS: null },
        issues: [{ code: "RAW_NOT_SNAPSHOTTED", message: `Segment ${i + 1} has no snapshotted raw provider output; a stitched or voice-remixed file is never used as base_video.`, segmentIndex: i + 1 }],
      };
      segments.push(assessment);
      fallbackIssues.push(...assessment.issues);
      continue;
    }
    const assessment = await evaluateBaseVideo(record, i + 1);
    segments.push(assessment);
    fallbackIssues.push(...assessment.issues);
  }
  if (!parentSegments.length) {
    fallbackIssues.push({ code: "NO_SEGMENTS", message: "The original take has no recorded completed segments." });
  }
  const fallback: FallbackRoute = {
    available: fallbackIssues.length === 0,
    reason:
      fallbackIssues.length === 0
        ? "The original inputs and every raw 768P segment are eligible for base_video fallback."
        : fallbackIssues.map((i) => i.message).join(" "),
    issues: fallbackIssues,
    segments,
  };

  const eligible = issues.length === 0 && (sourceTask.available || fallback.available);
  if (issues.length === 0 && !sourceTask.available && !fallback.available) {
    issues.push({ code: "SOURCE_TASK_UNAVAILABLE", message: sourceTask.reason }, ...fallback.issues);
  }
  return { parentJobId: parent.id, checkedAt: now, eligible, sourceTask, fallback, issues };
}

/** Build the fallback body content: exact original items in original order + one base_video. */
export async function fallbackRegenerationContent(
  parent: Job,
  segmentIndex: number,
  upload: (localPath: string) => Promise<string>,
): Promise<any[]> {
  const provenance = getJobProvenance(parent.id);
  if (!provenance) {
    throw new PlanError(
      "This take predates frozen input records, so its exact original inputs can't be established — base_video fallback is unavailable. Only the source-task route may be attempted, and current files are never substituted.",
    );
  }
  const original = await originalContentForSegment(provenance.manifest.manifest, segmentIndex, upload);
  if (!original) {
    throw new PlanError(
      `Segment ${segmentIndex} has no frozen provider-bound original inputs (legacy recast slices cannot be established). Base_video fallback is unavailable; current files are never substituted.`,
    );
  }
  const record = rawOutputRecordForSegment(parent, segmentIndex);
  if (!record) {
    throw new PlanError(
      `Segment ${segmentIndex} has no snapshotted raw provider output. A stitched, trimmed or voice-remixed delivery is never used as base_video.`,
    );
  }
  const rawPath = await verifiedRawOutputPath(record);
  const assessment = await inspectBaseVideo(rawPath);
  if (!assessment.eligible) {
    throw new PlanError(
      `2K regeneration unavailable for this source: ${assessment.issues.map((i) => i.message).join(" ")} The original take is unchanged; no raw file is resized, padded or re-encoded.`,
    );
  }
  const content = [...original.content, { type: "video_url", video_url: { url: await upload(rawPath) }, role: "base_video" }];
  const baseCount = content.filter((c) => c.role === "base_video").length;
  if (baseCount !== 1) throw new PlanError(`Fallback content must carry exactly one base_video (found ${baseCount}).`);
  return content;
}

/** Manifest for a legacy source-task-only upgrade: no fabricated inputs, fallback unavailable. */
export function legacySourceTaskManifest(parent: Job): SubmissionManifest {
  const p = parent.params as H3Params;
  return {
    manifestVersion: 1,
    compiler: { version: "h3studio-raw-v1", motionPreset: null },
    provider: "minimax",
    model: "MiniMax-H3",
    mode: "upscale",
    finalPrompt: p.finalPrompt,
    request: { durationS: null, ratio: null, resolution: "2K" },
    character: null,
    look: null,
    media: [],
    voice: null,
    recast: null,
    delivery: null,
    outputs: null,
  };
}

export function hasUsableFrameCount(frames: number | null): boolean {
  return frames != null && frames >= BASE_VIDEO_RULES.frames.first && frames <= BASE_VIDEO_RULES.frames.last && (frames - BASE_VIDEO_RULES.frames.first) % BASE_VIDEO_RULES.frames.step === 0;
}

export function managedInputPath(relativePath: string): string {
  return managedAbs(relativePath);
}

export function segmentMediaKinds(segment: ManifestSegmentInput): ManifestMediaKind[] {
  return segment.preparedMedia.map((m) => m.kind);
}

export function segmentVideoSeconds(segment: ManifestSegmentInput): number {
  return segment.preparedMedia
    .filter((m) => m.kind === "video" && m.role !== "base_video")
    .reduce((a, m) => a + (m.probe?.durationS ?? 0), 0);
}

/**
 * Exact per-segment facts for quote/settlement (I07B). Derived only from the frozen
 * `preparedMedia` record: `videoSeconds` is scalar original V (base_video is never present
 * here), `videoClips` preserves role order, and image/audio counts follow the provider items.
 * Returns null when the manifest is a legacy recast without exact slices; callers must not
 * guess from current paths.
 */
export function originalInputFacts(
  manifest: SubmissionManifest,
  segmentIndex: number,
): {
  segmentIndex: number;
  videoSeconds: number;
  videoClips: { sha256: string; durationS: number }[];
  imageCount: number;
  audioCount: number;
} | null {
  const segment = segmentInputFor(manifest, segmentIndex);
  if (!segment) return null;
  const videos = segment.preparedMedia.filter((m) => m.kind === "video" && m.role !== "base_video");
  return {
    segmentIndex,
    videoSeconds: videos.reduce((a, m) => a + (m.probe?.durationS ?? 0), 0),
    videoClips: videos.map((m) => ({ sha256: m.sha256, durationS: m.probe?.durationS ?? 0 })),
    imageCount: segment.preparedMedia.filter((m) => m.kind === "image").length,
    audioCount: segment.preparedMedia.filter((m) => m.kind === "audio").length,
  };
}

export function existingJobForParent(parentJobId: string): Job | null {
  return getJob(parentJobId);
}

export function segmentVideos(segment: ManifestSegmentInput): ManifestMediaEntry[] {
  return segment.preparedMedia.filter((m) => m.kind === "video" && m.role !== "base_video");
}

export function segmentAudios(segment: ManifestSegmentInput): ManifestMediaEntry[] {
  return segment.preparedMedia.filter((m) => m.kind === "audio");
}

export function manifestSegmentByIndex(manifest: SubmissionManifest, segmentIndex: number): ManifestSegmentInput | null {
  return manifest.segments?.find((s) => s.segmentIndex === segmentIndex) ?? null;
}

export function h3SegmentFor(parent: Job, segmentIndex: number): H3Segment | null {
  return (parent.params as H3Params).segments?.[segmentIndex - 1] ?? null;
}
