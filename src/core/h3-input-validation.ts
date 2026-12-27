import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { probe, sha256File, type ProbeResult } from "./media.js";
import { getDataDir } from "./paths.js";

import { runMedia as run } from "./media-process.js";

// Shared MiniMax-H3 input validation (higgsfield build spec §4.1, §9, §10 I03d).
// One implementation feeds the raw planner and the motion-template boundary, so the
// provider rules cannot drift between doors. Everything here inspects actual probed
// bytes/codecs/dimensions; a filename or caller-supplied duration is never enough.
//
// The decimal MB limits are deliberate: 30,000,000 / 50,000,000 / 15,000,000 bytes.
// The provider's encoded-JSON cap (64,000,000) stays in providers/minimax.ts — it is a
// transport guard, not a media-input limit, and is not duplicated here.

export const H3_MEDIA_LIMITS = {
  imageBytes: 30_000_000,
  videoBytes: 50_000_000,
  audioBytes: 15_000_000,
  imageSides: { min: 256, max: 5760 },
  aspect: { min: 0.4, max: 2.5 },
  fps: { min: 23.976, max: 60 },
  clip: { min: 2, max: 15, total: 15 },
  audio: { min: 2, max: 15, total: 15 },
  outputDuration: { min: 4, max: 15 },
} as const;

/** Tolerance for float duration probes only; provider media boundaries are inclusive. */
const DURATION_EPSILON_S = 1e-6;

export type H3InputIssueCode =
  | "INPUT_NOT_FOUND"
  | "MEDIA_TYPE"
  | "BYTES"
  | "DIMENSIONS"
  | "ASPECT"
  | "FPS"
  | "VIDEO_CODEC"
  | "AUDIO_CODEC"
  | "CONTAINER"
  | "STREAM"
  | "DURATION"
  | "AUDIO_DURATION"
  | "OUTPUT_DURATION";

export type H3InputIssue = { code: H3InputIssueCode; message: string };

export class H3InputValidationError extends Error {
  constructor(public readonly issues: H3InputIssue[]) {
    super(issues.map((i) => i.message).join(" "));
    this.name = "H3InputValidationError";
  }
}

function formatSeconds(seconds: number): string {
  return seconds.toFixed(2).replace(/0$/, "");
}

function isFinitePositive(n: number | null | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/** Actual image type from decoded stream/container facts, never the extension alone. */
export function inspectImageProbe(pr: ProbeResult, label: string): H3InputIssue[] {
  const issues: H3InputIssue[] = [];
  const format = (pr.formatName ?? "").toLowerCase();
  const codec = (pr.videoCodec ?? "").toLowerCase();
  const imageCodec = codec === "png" || codec === "mjpeg" || codec === "webp";
  const imageContainer = /(^|,)(png|png_pipe|image2|jpeg|jpeg_pipe|mjpeg|webp|webp_pipe)(,|$)/.test(format);
  if (!imageCodec || !imageContainer) {
    issues.push({
      code: "MEDIA_TYPE",
      message: `${label} must be an actual JPG, JPEG, PNG or WEBP image (probed ${format || "unknown"}${codec ? `/${codec}` : ""}).`,
    });
  }
  if (pr.hasAudio) issues.push({ code: "STREAM", message: `${label} unexpectedly carries an audio stream.` });
  if (!Number.isInteger(pr.bytes) || pr.bytes <= 0 || pr.bytes > H3_MEDIA_LIMITS.imageBytes) {
    issues.push({
      code: "BYTES",
      message: `${label} must be a nonempty file no larger than ${H3_MEDIA_LIMITS.imageBytes.toLocaleString("en-US")} bytes (got ${pr.bytes}).`,
    });
  }
  if (!isFinitePositive(pr.width) || !isFinitePositive(pr.height)) {
    issues.push({ code: "DIMENSIONS", message: `${label} has no decodable image dimensions.` });
    return issues;
  }
  const short = Math.min(pr.width, pr.height);
  const long = Math.max(pr.width, pr.height);
  if (short < H3_MEDIA_LIMITS.imageSides.min || long > H3_MEDIA_LIMITS.imageSides.max) {
    issues.push({
      code: "DIMENSIONS",
      message: `${label} must be ${H3_MEDIA_LIMITS.imageSides.min}–${H3_MEDIA_LIMITS.imageSides.max} px per side (got ${pr.width}×${pr.height}).`,
    });
  }
  const aspect = pr.width / pr.height;
  if (!Number.isFinite(aspect) || aspect < H3_MEDIA_LIMITS.aspect.min || aspect > H3_MEDIA_LIMITS.aspect.max) {
    issues.push({
      code: "ASPECT",
      message: `${label} aspect ratio must be ${H3_MEDIA_LIMITS.aspect.min}–${H3_MEDIA_LIMITS.aspect.max} (got ${Number.isFinite(aspect) ? aspect.toFixed(2) : "unknown"}).`,
    });
  }
  return issues;
}

/**
 * Provider-bound reference video: actual MP4/MOV container, H.264/H.265 video,
 * AAC/MP3 audio when present, 256–5,760 px sides, 0.4–2.5 aspect, 23.976–60 fps.
 * Duration checks are separate so callers can validate each clip and the independent total.
 */
export function inspectReferenceVideoProbe(pr: ProbeResult, label: string): H3InputIssue[] {
  const issues: H3InputIssue[] = [];
  const format = (pr.formatName ?? "").toLowerCase();
  const container = format.split(",").some((t) => t === "mp4" || t === "mov");
  if (!container) {
    issues.push({ code: "CONTAINER", message: `${label} must be an actual MP4 or MOV container (probed ${format || "unknown"}).` });
  }
  const codec = (pr.videoCodec ?? "").toLowerCase();
  if (codec !== "h264" && codec !== "hevc") {
    issues.push({ code: "VIDEO_CODEC", message: `${label} video codec must be H.264 or H.265 (got ${codec || "unknown"}).` });
  }
  if (pr.hasAudio) {
    const audioCodec = (pr.audioCodec ?? "").toLowerCase();
    if (audioCodec !== "aac" && audioCodec !== "mp3") {
      issues.push({ code: "AUDIO_CODEC", message: `${label} audio codec must be AAC or MP3 (got ${audioCodec || "unknown"}).` });
    }
  }
  if (!Number.isInteger(pr.bytes) || pr.bytes <= 0 || pr.bytes > H3_MEDIA_LIMITS.videoBytes) {
    issues.push({
      code: "BYTES",
      message: `${label} must be a nonempty file no larger than ${H3_MEDIA_LIMITS.videoBytes.toLocaleString("en-US")} bytes (got ${pr.bytes}).`,
    });
  }
  if (!isFinitePositive(pr.width) || !isFinitePositive(pr.height)) {
    issues.push({ code: "DIMENSIONS", message: `${label} has no decodable video dimensions.` });
  } else {
    const short = Math.min(pr.width, pr.height);
    const long = Math.max(pr.width, pr.height);
    if (short < H3_MEDIA_LIMITS.imageSides.min || long > H3_MEDIA_LIMITS.imageSides.max) {
      issues.push({
        code: "DIMENSIONS",
        message: `${label} must be ${H3_MEDIA_LIMITS.imageSides.min}–${H3_MEDIA_LIMITS.imageSides.max} px per side (got ${pr.width}×${pr.height}).`,
      });
    }
    const aspect = pr.width / pr.height;
    if (!Number.isFinite(aspect) || aspect < H3_MEDIA_LIMITS.aspect.min || aspect > H3_MEDIA_LIMITS.aspect.max) {
      issues.push({
        code: "ASPECT",
        message: `${label} aspect ratio must be ${H3_MEDIA_LIMITS.aspect.min}–${H3_MEDIA_LIMITS.aspect.max} (got ${Number.isFinite(aspect) ? aspect.toFixed(2) : "unknown"}).`,
      });
    }
  }
  if (typeof pr.fps !== "number" || !Number.isFinite(pr.fps) || pr.fps < H3_MEDIA_LIMITS.fps.min || pr.fps > H3_MEDIA_LIMITS.fps.max) {
    issues.push({
      code: "FPS",
      message: `${label} frame rate must be ${H3_MEDIA_LIMITS.fps.min}–${H3_MEDIA_LIMITS.fps.max} fps (got ${typeof pr.fps === "number" && Number.isFinite(pr.fps) ? pr.fps.toFixed(3) : "unknown"}).`,
    });
  }
  return issues;
}

/** One reference clip's 2–15 s window (callers add the independent total check). */
export function inspectReferenceClipDuration(durationS: number | null, label: string): H3InputIssue[] {
  if (typeof durationS !== "number" || !Number.isFinite(durationS) || durationS <= 0) {
    return [{ code: "DURATION", message: `${label} has no decodable duration.` }];
  }
  if (durationS < H3_MEDIA_LIMITS.clip.min - DURATION_EPSILON_S || durationS > H3_MEDIA_LIMITS.clip.max + DURATION_EPSILON_S) {
    return [
      {
        code: "DURATION",
        message: `${label} must be ${H3_MEDIA_LIMITS.clip.min}–${H3_MEDIA_LIMITS.clip.max} s (got ${formatSeconds(durationS)} s).`,
      },
    ];
  }
  return [];
}

/** Independent total across all reference videos in one request (never combined with audio). */
export function inspectReferenceVideoTotal(durationsS: number[]): H3InputIssue[] {
  const total = durationsS.reduce((a, b) => a + b, 0);
  if (total > H3_MEDIA_LIMITS.clip.total + DURATION_EPSILON_S) {
    return [
      {
        code: "DURATION",
        message: `Reference videos total ${formatSeconds(total)} s; H3 allows ${H3_MEDIA_LIMITS.clip.total} s in total.`,
      },
    ];
  }
  return [];
}

/**
 * Recast source footage is decoded and cut locally before any provider request; it does
 * not itself need the provider's H.264/AAC container. The provider-bound derivative is
 * validated with inspectReferenceVideoProbe/ClipDuration below.
 */
export function inspectRecastSourceProbe(pr: ProbeResult, label: string): H3InputIssue[] {
  const issues: H3InputIssue[] = [];
  if (!pr.videoCodec || !isFinitePositive(pr.width) || !isFinitePositive(pr.height)) {
    issues.push({ code: "STREAM", message: `${label} has no decodable video stream/dimensions.` });
    return issues;
  }
  if (typeof pr.durationS !== "number" || !Number.isFinite(pr.durationS) || pr.durationS <= 0) {
    issues.push({ code: "DURATION", message: `${label} has no decodable duration.` });
  }
  const aspect = pr.width / pr.height;
  if (!Number.isFinite(aspect) || aspect < H3_MEDIA_LIMITS.aspect.min || aspect > H3_MEDIA_LIMITS.aspect.max) {
    issues.push({
      code: "ASPECT",
      message: `${label} aspect ratio must be ${H3_MEDIA_LIMITS.aspect.min}–${H3_MEDIA_LIMITS.aspect.max} (got ${Number.isFinite(aspect) ? aspect.toFixed(2) : "unknown"}).`,
    });
  }
  return issues;
}

/**
 * Actual reference audio: WAV (PCM) or MP3 only. A WAV file is never held to the video
 * AAC/MP3 rule; its stream must be PCM. Missing codecs/streams/durations are invalid, not
 * silently accepted. Set `minDurationS: 0` for the pre-padding pass, then require 2–15 s
 * on the explicit local prepared derivative.
 */
export function inspectReferenceAudioProbe(
  pr: ProbeResult,
  label: string,
  opts: { minDurationS?: number; maxDurationS?: number } = {},
): H3InputIssue[] {
  const issues: H3InputIssue[] = [];
  const format = (pr.formatName ?? "").toLowerCase();
  const parts = format.split(",");
  const isWav = parts.includes("wav");
  const isMp3 = parts.includes("mp3");
  const codec = (pr.audioCodec ?? "").toLowerCase();
  if (!isWav && !isMp3) {
    issues.push({ code: "CONTAINER", message: `${label} must be an audio file in actual WAV or MP3 format (probed ${format || "unknown"}).` });
  } else if (isWav && !codec.startsWith("pcm_")) {
    issues.push({ code: "AUDIO_CODEC", message: `${label} WAV audio must be PCM (got ${codec || "unknown"}).` });
  } else if (isMp3 && codec !== "mp3") {
    issues.push({ code: "AUDIO_CODEC", message: `${label} MP3 audio must use the MP3 codec (got ${codec || "unknown"}).` });
  }
  if (!pr.hasAudio) issues.push({ code: "STREAM", message: `${label} has no decodable audio stream.` });
  if (pr.width != null || pr.height != null || pr.videoCodec != null) {
    issues.push({ code: "STREAM", message: `${label} carries a video stream; reference audio must be audio-only.` });
  }
  if (!Number.isInteger(pr.bytes) || pr.bytes <= 0 || pr.bytes > H3_MEDIA_LIMITS.audioBytes) {
    issues.push({
      code: "BYTES",
      message: `${label} must be a nonempty file no larger than ${H3_MEDIA_LIMITS.audioBytes.toLocaleString("en-US")} bytes (got ${pr.bytes}).`,
    });
  }
  if (typeof pr.durationS !== "number" || !Number.isFinite(pr.durationS) || pr.durationS <= 0) {
    issues.push({ code: "DURATION", message: `${label} has no decodable audio duration.` });
    return issues;
  }
  const min = opts.minDurationS ?? H3_MEDIA_LIMITS.audio.min;
  const max = opts.maxDurationS ?? H3_MEDIA_LIMITS.audio.max;
  if (pr.durationS < min - DURATION_EPSILON_S || pr.durationS > max + DURATION_EPSILON_S) {
    const displayMin = min <= 0 ? H3_MEDIA_LIMITS.audio.min : min;
    const displayMax = Number.isFinite(max) ? `${max}` : "15";
    issues.push({
      code: "AUDIO_DURATION",
      message: `${label} must be ${displayMin}–${displayMax} s (got ${formatSeconds(pr.durationS)} s).`,
    });
  }
  return issues;
}

/** Independent total across reference audio items; v1 sends one but the rule is explicit. */
export function inspectReferenceAudioTotal(durationsS: number[]): H3InputIssue[] {
  const total = durationsS.reduce((a, b) => a + b, 0);
  if (durationsS.some((d) => d < H3_MEDIA_LIMITS.audio.min - DURATION_EPSILON_S)) {
    return [{ code: "AUDIO_DURATION", message: `Reference audio must be at least ${H3_MEDIA_LIMITS.audio.min} s in total.` }];
  }
  if (total > H3_MEDIA_LIMITS.audio.total + DURATION_EPSILON_S) {
    return [
      {
        code: "AUDIO_DURATION",
        message: `Reference audio totals ${formatSeconds(total)} s; H3 allows ${H3_MEDIA_LIMITS.audio.total} s in total.`,
      },
    ];
  }
  return [];
}

/** Strict output duration: a real finite integer 4–15; numeric strings/NaN/fractions fail. */
export function assertOutputDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 4 || value > 15) {
    throw new H3InputValidationError([
      { code: "OUTPUT_DURATION", message: "duration must be a whole number of seconds from 4 to 15." },
    ]);
  }
  return value;
}

export async function probeExistingFile(file: string, label: string): Promise<ProbeResult> {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new H3InputValidationError([{ code: "INPUT_NOT_FOUND", message: `${label} not found: ${file}` }]);
  }
  try {
    return await probe(abs);
  } catch (e) {
    throw new H3InputValidationError([
      { code: "MEDIA_TYPE", message: `${label} is not a decodable supported media file: ${(e as Error).message}` },
    ]);
  }
}

/** Original and explicit prepared derivative facts recorded before any quote/manifest. */
export type PreparedReferenceAudio = {
  /** Absolute local path actually sent (original when no padding was needed). */
  path: string;
  sha256: string;
  bytes: number;
  durationS: number;
  originalPath: string;
  originalSha256: string;
  originalBytes: number;
  originalDurationS: number;
  /** True only when a local silence-padded derivative was created and validated. */
  derived: boolean;
};

function preparedAudioPath(originalSha256: string, container: "wav" | "mp3"): string {
  const ext = container === "wav" ? ".wav" : ".mp3";
  return path.join(getDataDir(), "prepared", "audio", `${originalSha256}-pad2${ext}`);
}

async function renderPaddedAudio(src: string, dest: string, container: "wav" | "mp3"): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const ext = container === "wav" ? ".wav" : ".mp3";
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp${ext}`;
  const codecArgs = container === "wav" ? ["-c:a", "pcm_s16le"] : ["-c:a", "libmp3lame", "-b:a", "192k"];
  await run(
    "quick", "ffmpeg",
    [
      "-y", "-hide_banner", "-loglevel", "error",
      "-i", src,
      "-af", `apad=whole_dur=${H3_MEDIA_LIMITS.audio.min}`,
      "-t", String(H3_MEDIA_LIMITS.audio.min),
      ...codecArgs,
      tmp,
    ],
    { windowsHide: true, maxBuffer: 4 << 20 },
  );
  try {
    fs.renameSync(tmp, dest);
  } catch {
    fs.rmSync(dest, { force: true });
    fs.renameSync(tmp, dest);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

/**
 * Validate actual reference audio and, only for a valid WAV/MP3 shorter than 2 s, create
 * an explicit local silence-padded derivative. The returned record captures BOTH the
 * original and prepared duration/hash/bytes; callers must use the prepared duration/hash
 * for the quote and manifest. Invalid containers are rejected, never re-encoded as repair.
 */
export async function prepareReferenceAudio(
  file: string,
  label: string,
  opts: { allowOverlong?: boolean } = {},
): Promise<PreparedReferenceAudio> {
  const originalPath = path.resolve(file);
  const pr = await probeExistingFile(originalPath, label);
  const preIssues = inspectReferenceAudioProbe(pr, label, {
    minDurationS: 0,
    maxDurationS: opts.allowOverlong ? Number.POSITIVE_INFINITY : H3_MEDIA_LIMITS.audio.max,
  });
  if (preIssues.length) throw new H3InputValidationError(preIssues);
  const format = (pr.formatName ?? "").toLowerCase();
  const container: "wav" | "mp3" = format.split(",").includes("wav") ? "wav" : "mp3";
  const originalSha256 = sha256File(originalPath);
  const originalBytes = pr.bytes;
  const originalDurationS = pr.durationS!;
  if (originalDurationS < H3_MEDIA_LIMITS.audio.min - DURATION_EPSILON_S) {
    const dest = preparedAudioPath(originalSha256, container);
    await renderPaddedAudio(originalPath, dest, container);
    const prepared = await probeExistingFile(dest, `Prepared ${label}`);
    const issues = inspectReferenceAudioProbe(prepared, `Prepared ${label}`);
    if (issues.length) throw new H3InputValidationError(issues);
    return {
      path: dest,
      sha256: sha256File(dest),
      bytes: prepared.bytes,
      durationS: prepared.durationS!,
      originalPath,
      originalSha256,
      originalBytes,
      originalDurationS,
      derived: true,
    };
  }
  return {
    path: originalPath,
    sha256: originalSha256,
    bytes: originalBytes,
    durationS: originalDurationS,
    originalPath,
    originalSha256,
    originalBytes,
    originalDurationS,
    derived: false,
  };
}
