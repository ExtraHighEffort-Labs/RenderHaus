import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getJob } from "./jobs.js";
import { probe } from "./media.js";
import { runMedia } from "./media-process.js";
import { PlanError } from "./h3plan.js";

// Still frames from a finished video take, spread from its first frame to its last, so an
// agent that cannot play video can still look at a take before keeping, rerolling or
// upgrading it. Local ffmpeg only: no provider call, no job, no charge, nothing stored.

export type TakeFrame = { t: number; mime: "image/jpeg"; data: string };
export type TakeFrames = { jobId: string; label: string | null; status: string; verdict: string | null; durationS: number; width: number | null; height: number | null; frames: TakeFrame[] };

export const FRAME_LIMITS = { count: { min: 2, max: 12, default: 6 }, size: { min: 256, max: 1024, default: 512 } };

/** Evenly spaced times from just after the start to one frame before the end. */
export function frameTimes(durationS: number, count: number, fps: number | null): number[] {
  const first = Math.min(0.05, durationS / 4);
  const last = Math.max(first, durationS - 1.5 / (fps && fps > 0 ? fps : 24));
  return Array.from({ length: count }, (_, i) => +(first + ((last - first) * i) / (count - 1)).toFixed(3));
}

function bounded(raw: unknown, limits: { min: number; max: number; default: number }, name: string): number {
  if (raw === undefined || raw === null || raw === "") return limits.default;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < limits.min || n > limits.max) throw new PlanError(`${name} must be a whole number from ${limits.min} to ${limits.max}.`);
  return n;
}

export async function takeFrames(jobId: string, rawCount?: unknown, rawSize?: unknown): Promise<TakeFrames> {
  const count = bounded(rawCount, FRAME_LIMITS.count, "count");
  const size = bounded(rawSize, FRAME_LIMITS.size, "size");
  const job = getJob(jobId);
  if (!job) throw new PlanError("Take not found.");
  const main = job.outputs.find((o) => o.role === "main" && o.kind === "video") ?? job.outputs.find((o) => o.kind === "video" && o.role !== "segment" && o.role !== "poster");
  if (!main) throw new PlanError(job.status === "succeeded" ? "This take has no video to look at." : `This take has no video yet (status: ${job.status}).`);
  if (!fs.existsSync(main.path)) throw new PlanError("This take's video file is missing.");
  const info = await probe(main.path);
  if (!info.durationS || info.durationS <= 0) throw new PlanError("This take's video length could not be read.");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-frames-"));
  try {
    const scale = `scale='if(gte(iw,ih),${size},-2)':'if(gte(iw,ih),-2,${size})'`;
    const frames: TakeFrame[] = [];
    for (const [i, t] of frameTimes(info.durationS, count, info.fps ?? null).entries()) {
      const out = path.join(dir, `frame-${i}.jpg`);
      // Seek before the input for speed; step back once if a seek near the end yields nothing.
      for (const at of [t, Math.max(0, t - 0.25)]) {
        await runMedia("quick", "ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-ss", String(at), "-i", main.path, "-frames:v", "1", "-vf", scale, "-q:v", "4", out], { windowsHide: true });
        if (fs.existsSync(out) && fs.statSync(out).size > 0) break;
      }
      if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new PlanError(`Could not read a frame at ${t}s.`);
      frames.push({ t, mime: "image/jpeg", data: fs.readFileSync(out).toString("base64") });
    }
    return { jobId: job.id, label: job.label, status: job.status, verdict: job.verdict, durationS: info.durationS, width: info.width, height: info.height, frames };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
