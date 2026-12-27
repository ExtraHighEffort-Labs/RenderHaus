import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { runMedia as run, withMediaProcess } from "./media-process.js";
import { kindOf, type ProbeResult } from "./media.js";

// Speech responses are small in normal use. These limits prevent damaged or hostile files
// from consuming unbounded CPU, memory, or disk during validation.
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_DECODED_BYTES = 2 * 60 * 60 * 8000 * 2; // two hours, mono 8 kHz s16
const PROBE_TIMEOUT_MS = 15_000;
const DECODE_TIMEOUT_MS = 120_000;

/** Inspect and fully decode a voice file before publishing or reusing it. */
export async function validateVoiceAudio(file: string): Promise<ProbeResult> {
  const bytes = fs.statSync(file).size;
  const kind = kindOf(file);
  if (!kind) throw new Error(`Unsupported media type: ${path.basename(file)}`);
  if (bytes <= 0 || bytes > MAX_FILE_BYTES) throw new Error("Voice audio file is empty or exceeds the validation size limit.");
  const { stdout } = await run("quick", "ffprobe", [
    "-v", "error", "-show_entries", "format=duration,format_name:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate", "-of", "json", file,
  ], { windowsHide: true, timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 << 20 });
  const j = JSON.parse(stdout) as {
    format?: { duration?: string; format_name?: string };
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string; avg_frame_rate?: string }[];
  };
  const audio = j.streams?.find((s) => s.codec_type === "audio");
  if (!audio) throw new Error("Voice output contains no audio stream.");

  // Drain decoded PCM rather than buffering it. A stream header alone can be present even
  // when no samples can be decoded. Strict errors reject corruption anywhere in the file.
  await withMediaProcess("quick", () => new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-v", "error", "-xerror", "-err_detect", "explode", "-threads", "1", "-i", file,
      "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1",
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let decoded = 0;
    let failure: string | null = null;
    let decoderReportedError = false;
    const timer = setTimeout(() => { failure = "Voice audio decoding timed out."; child.kill(); }, DECODE_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      decoded += chunk.length;
      if (decoded > MAX_DECODED_BYTES && !failure) {
        failure = "Voice audio exceeds the decoded duration limit.";
        child.kill();
      }
    });
    // Some decoders log errors while still returning success; never accept those files.
    // Do not accumulate potentially unbounded diagnostic output.
    child.stderr.on("data", () => { decoderReportedError = true; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (failure) reject(new Error(failure));
      else if (code !== 0 || decoded === 0 || decoderReportedError) reject(new Error("Voice audio could not be decoded completely."));
      else resolve();
    });
  }));

  const video = j.streams?.find((s) => s.codec_type === "video");
  const duration = j.format?.duration ? Number(j.format.duration) : NaN;
  const rate = (raw: string | undefined): number | null => {
    if (!raw) return null;
    const [n, d] = raw.split("/").map(Number);
    const value = d ? n / d : n;
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  return {
    kind, bytes, hasAudio: true,
    durationS: kind === "image" || !Number.isFinite(duration) ? null : duration,
    width: video?.width ?? null, height: video?.height ?? null,
    formatName: j.format?.format_name ?? null,
    videoCodec: video?.codec_name ?? null, audioCodec: audio.codec_name ?? null,
    fps: rate(video?.avg_frame_rate) ?? rate(video?.r_frame_rate),
  };
}
