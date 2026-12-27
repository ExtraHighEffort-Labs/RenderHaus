import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { WorkloadError } from "./workload.js";
import { runMedia as run } from "./media-process.js";

export type MediaKind = "video" | "image" | "audio";

export type ProbeResult = {
  kind: MediaKind;
  durationS: number | null;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
  formatName: string | null;
  bytes: number;
  // Additive optional facts (I03d). Older persisted metadata without them stays readable;
  // validation that needs codecs/fps re-probes the actual file instead of guessing.
  videoCodec?: string | null;
  audioCodec?: string | null;
  fps?: number | null;
  sampleAspectRatio?: number | null;
};

const EXT_KIND: Record<string, MediaKind> = {
  ".mp4": "video", ".mov": "video", ".webm": "video", ".mkv": "video", ".m4v": "video",
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image",
  ".mp3": "audio", ".wav": "audio", ".m4a": "audio", ".aac": "audio", ".ogg": "audio", ".flac": "audio",
};

export const MIME: Record<string, string> = {
  ".zip": "application/zip", ".vtt": "text/vtt", ".srt": "application/x-subrip",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".m4v": "video/mp4",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".flac": "audio/flac",
};

export function kindOf(file: string): MediaKind | null {
  return EXT_KIND[path.extname(file).toLowerCase()] ?? null;
}

export function mimeOf(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

export async function ffmpegAvailable(): Promise<{ ffmpeg: boolean; ffprobe: boolean }> {
  const check = async (bin: string) => run("quick", bin, ["-version"], { windowsHide: true }).then(() => true, () => false);
  return { ffmpeg: await check("ffmpeg"), ffprobe: await check("ffprobe") };
}

export async function probe(file: string): Promise<ProbeResult> {
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const kind = kindOf(file);
  if (!kind) throw new Error(`Unsupported media type: ${path.basename(file)}`);
  const bytes = fs.statSync(file).size;
  const { stdout } = await run(
    "quick", "ffprobe",
    ["-v", "error", "-show_entries", "format=duration,format_name:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,sample_aspect_ratio", "-of", "json", file],
    { windowsHide: true, maxBuffer: 4 << 20 },
  );
  const j = JSON.parse(stdout) as {
    format?: { duration?: string; format_name?: string };
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string; avg_frame_rate?: string; sample_aspect_ratio?: string }[];
  };
  const v = j.streams?.find((s) => s.codec_type === "video");
  const a = j.streams?.find((s) => s.codec_type === "audio");
  const dur = j.format?.duration ? Number(j.format.duration) : NaN;
  const rate = (raw: string | undefined): number | null => {
    if (!raw) return null;
    const [n, d] = raw.split("/").map(Number);
    const value = d ? n / d : n;
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  return {
    kind,
    durationS: kind === "image" || !Number.isFinite(dur) ? null : dur,
    width: v?.width ?? null,
    height: v?.height ?? null,
    hasAudio: !!a,
    formatName: j.format?.format_name ?? null,
    bytes,
    videoCodec: v?.codec_name ?? null,
    audioCodec: a?.codec_name ?? null,
    fps: rate(v?.avg_frame_rate) ?? rate(v?.r_frame_rate),
    sampleAspectRatio: rate(v?.sample_aspect_ratio?.replace(":", "/")),
  };
}

/** Hard-cut timestamps via ffmpeg's scene score; returns shot lengths in seconds. */
export async function detectShots(file: string, durationS: number, threshold = 0.35): Promise<{ cuts: number[]; shots: number[] }> {
  const { stderr } = await run(
    "render", "ffmpeg",
    ["-hide_banner", "-nostats", "-i", file, "-filter:v", `select='gt(scene,${threshold})',showinfo`, "-an", "-f", "null", "-"],
    { windowsHide: true, maxBuffer: 32 << 20 },
  );
  const cuts = [...stderr.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1])).filter((t) => t > 0.2 && t < durationS - 0.2);
  const bounds = [0, ...cuts, durationS];
  const shots = bounds.slice(1).map((t, i) => +(t - bounds[i]).toFixed(2));
  return { cuts, shots };
}

/** First-frame poster for galleries. Best effort. */
export async function makePoster(video: string, out: string): Promise<string | null> {
  try {
    await run("quick", "ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-ss", "0.3", "-i", video, "-frames:v", "1", "-vf", "scale=540:-2", out], {
      windowsHide: true,
    });
    return fs.existsSync(out) ? out : null;
  } catch (error) {
    if (error instanceof WorkloadError) throw error;
    return null;
  }
}

export function sha256File(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// ---------- ffmpeg helpers used by the H3 recast/stitch pipeline ----------

export async function ffmpeg(args: string[], lane: "quick" | "render"): Promise<void> {
  await run(lane, "ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { windowsHide: true, maxBuffer: 16 << 20 });
}

export async function videoInfo(file: string): Promise<{ fps: number | null; frames: number | null; width: number | null; height: number | null; hasAudio: boolean; durationS: number | null }> {
  const { stdout } = await run(
    "quick", "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type,width,height,r_frame_rate,nb_frames:format=duration", "-of", "json", file],
    { windowsHide: true },
  );
  const j = JSON.parse(stdout) as { streams?: any[]; format?: { duration?: string } };
  const v = j.streams?.find((s) => s.codec_type === "video");
  let fps: number | null = null;
  if (v?.r_frame_rate) {
    const [a, b] = String(v.r_frame_rate).split("/").map(Number);
    fps = b ? a / b : a;
  }
  return {
    fps,
    frames: v?.nb_frames ? Number(v.nb_frames) : null,
    width: v?.width ?? null,
    height: v?.height ?? null,
    hasAudio: !!j.streams?.some((s) => s.codec_type === "audio"),
    durationS: j.format?.duration ? Number(j.format.duration) : null,
  };
}

/**
 * Actual decoded video frame count (I07C base_video eligibility). `nb_frames` container
 * metadata is often absent or approximate, so this asks ffprobe to count frames. Returns
 * null when the count is missing/unreliable; callers must then block rather than infer
 * `duration × fps` (§4.3).
 */
export async function countVideoFrames(file: string): Promise<number | null> {
  const { stdout } = await run(
    "quick", "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames,nb_frames", "-of", "json", file],
    { windowsHide: true, maxBuffer: 8 << 20 },
  );
  const j = JSON.parse(stdout) as { streams?: { nb_read_frames?: string; nb_frames?: string }[] };
  const s = j.streams?.[0];
  const read = s?.nb_read_frames != null ? Number(s.nb_read_frames) : NaN;
  const declared = s?.nb_frames != null ? Number(s.nb_frames) : NaN;
  const frames = Number.isInteger(read) && read > 0 ? read : Number.isInteger(declared) && declared > 0 ? declared : null;
  return frames;
}

/** Frame-accurate cut of [start, end) re-encoded to H.264/AAC MP4 (H3 reference_video formats). */
export async function cutClip(src: string, start: number, end: number, out: string, keepAudio = true): Promise<void> {
  await ffmpeg([
    "-ss", start.toFixed(3), "-i", src, "-t", (end - start).toFixed(3),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
    ...(keepAudio ? ["-c:a", "aac", "-b:a", "160k"] : ["-an"]), "-movflags", "+faststart", out,
  ], "quick");
}

/**
 * Audio slice [start, start+len) as MP3, padded with silence to at least `minLen` seconds
 * (H3 reference_audio must be 2-15 s). Returns null when the slice would be pure padding.
 */
export async function sliceAudio(src: string, start: number, len: number, out: string, minLen = 2): Promise<string | null> {
  const total = (await probe(src)).durationS ?? 0;
  if (start >= total - 0.05) return null;
  const target = Math.max(minLen, len);
  await ffmpeg([
    "-ss", start.toFixed(3), "-i", src, "-t", len.toFixed(3),
    "-af", `apad=whole_dur=${target.toFixed(3)}`, "-t", target.toFixed(3),
    "-c:a", "libmp3lame", "-b:a", "192k", out,
  ], "quick");
  return out;
}

/** dB RMS envelope (20 ms hops) of a file's audio, mono 16 kHz. */
async function envelope(file: string, hop = 0.02): Promise<Float64Array> {
  const { stdout } = await run("quick", "ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"], {
    windowsHide: true,
    encoding: "buffer",
    maxBuffer: 256 << 20,
  });
  const buf = stdout as unknown as Buffer;
  const samples = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  const n = Math.round(16000 * hop);
  const m = Math.floor(samples.length / n);
  const e = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    let acc = 0;
    for (let k = 0; k < n; k++) acc += (samples[i * n + k] / 32768) ** 2;
    e[i] = 20 * Math.log10(Math.sqrt(acc / n) + 1e-9);
  }
  return e;
}

function pearson(a: Float64Array, b: Float64Array): number {
  const n = Math.min(a.length, b.length);
  if (n < 10) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) (ma += a[i]), (mb += b[i]);
  ma /= n;
  mb /= n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    sab += x * y;
    saa += x * x;
    sbb += y * y;
  }
  return sab / Math.sqrt(saa * sbb || 1);
}

/**
 * Where does `voice` sit inside `performance`'s audio? Cross-correlates loudness envelopes over
 * ±0.6 s. Live H3 takes re-perform the reference voice ~0.3 s late (measured r≈0.77), so the clean
 * voice take is delayed by this lag before it replaces H3's audio.
 */
export async function voiceLag(voice: string, performance: string): Promise<{ lagS: number; r: number }> {
  const [a, b] = await Promise.all([envelope(voice), envelope(performance)]);
  let best = { lagS: 0, r: -1 };
  for (let lag = -30; lag <= 30; lag++) {
    const r = lag >= 0 ? pearson(a, b.subarray(lag)) : pearson(a.subarray(-lag), b);
    if (r > best.r) best = { lagS: lag * 0.02, r };
  }
  return best;
}

export type StitchPart = { file: string; trimTo: number | null };
export type Soundtrack = "h3" | "source" | "voice";

/**
 * Concatenate H3 segment outputs (each trimmed to its source length) and lay the chosen
 * soundtrack: the segments' own audio (h3), the source clip's audio (source), or the
 * voice take (voice). Re-encodes to H.264 yuv420p CRF 16.
 */
export async function stitch(parts: StitchPart[], soundtrack: Soundtrack, audioFile: string | null, out: string, audioDelayS = 0): Promise<void> {
  const infos = await Promise.all(parts.map((p) => videoInfo(p.file)));
  const W = infos[0].width ?? 1280;
  const H = infos[0].height ?? 720;
  const lens = parts.map((p, i) => Math.min(p.trimTo ?? Infinity, infos[i].durationS ?? p.trimTo ?? 5));
  const total = lens.reduce((a, b) => a + b, 0);
  const args: string[] = [];
  parts.forEach((p) => args.push("-i", p.file));
  const filters: string[] = [];
  parts.forEach((_, i) => {
    filters.push(`[${i}:v]trim=0:${lens[i].toFixed(3)},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24[v${i}]`);
  });
  filters.push(`${parts.map((_, i) => `[v${i}]`).join("")}concat=n=${parts.length}:v=1:a=0[v]`);
  let audioMap: string | null = "[a]";
  if (soundtrack === "h3") {
    parts.forEach((_, i) => {
      if (infos[i].hasAudio) filters.push(`[${i}:a]atrim=0:${lens[i].toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${lens[i].toFixed(3)},atrim=0:${lens[i].toFixed(3)}[a${i}]`);
      else filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${lens[i].toFixed(3)}[a${i}]`);
    });
    filters.push(`${parts.map((_, i) => `[a${i}]`).join("")}concat=n=${parts.length}:v=0:a=1[a]`);
  } else if (audioFile) {
    const idx = parts.length;
    args.push("-i", audioFile);
    const pr = await probe(audioFile);
    const hasAudio = pr.hasAudio || pr.kind === "audio";
    const delayMs = Math.max(0, Math.round(audioDelayS * 1000));
    if (hasAudio) filters.push(`[${idx}:a]${delayMs ? `adelay=${delayMs}:all=1,` : ""}atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS,apad=whole_dur=${total.toFixed(3)},aresample=48000,aformat=channel_layouts=stereo[a]`);
    else audioMap = null;
  } else {
    audioMap = null;
  }
  if (!audioMap) filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${total.toFixed(3)}[a]`);
  await ffmpeg([
    ...args,
    "-filter_complex", filters.join(";"),
    "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-t", total.toFixed(3), "-movflags", "+faststart", out,
  ], "render");
}
