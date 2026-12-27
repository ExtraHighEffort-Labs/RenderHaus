import { getDb } from "./db.js";
import { getJob } from "./jobs.js";
import { probe } from "./media.js";
import { EpisodeExportError, resolveEpisodeDeliverable } from "./episode-deliverable.js";
import type { TakeTrim } from "../shared/rough-cut-contracts.js";

const MIN_TRIM_SECONDS = 0.5;

export function getTakeTrim(slotId: string, jobId: string): TakeTrim | null {
  const row = getDb()
    .prepare("SELECT in_s, out_s FROM take_trims WHERE slot_id = ? AND job_id = ?")
    .get(slotId, jobId) as { in_s: number; out_s: number } | undefined;
  if (!row || !Number.isFinite(row.in_s) || !Number.isFinite(row.out_s) || row.in_s < 0 || row.out_s <= row.in_s) {
    return null;
  }
  return { inS: row.in_s, outS: row.out_s };
}

export async function saveTakeTrim(
  slotId: string,
  jobId: string,
  rawIn: unknown,
  rawOut: unknown,
): Promise<{ slotId: string; jobId: string; trim: TakeTrim; durationS: number }> {
  const job = getJob(jobId);
  if (
    !job ||
    job.slotId !== slotId ||
    !["h3_generate", "h3_recast", "h3_upscale", "mp_video", "mp_lipsync"].includes(job.kind) ||
    job.status !== "succeeded"
  ) {
    throw new EpisodeExportError("INVALID_SELECTION", "Take does not belong to this slot.");
  }
  const deliverable = resolveEpisodeDeliverable(job);
  const info = await probe(deliverable.path);
  if (!info.durationS || info.durationS <= 0) {
    throw new EpisodeExportError("MISSING_OUTPUTS", "Take video duration is unavailable.");
  }
  const inNum = Number(rawIn);
  const outNum = Number(rawOut);
  if (!Number.isFinite(inNum) || !Number.isFinite(outNum)) {
    throw new EpisodeExportError("INVALID_SELECTION", "Trim in and out times must be numbers in seconds.");
  }
  const inS = Math.round(inNum * 1000) / 1000;
  const outS = Math.round(Math.min(info.durationS, outNum) * 1000) / 1000;
  if (inS < 0 || outNum > info.durationS + 0.05 || outS - inS < MIN_TRIM_SECONDS) {
    throw new EpisodeExportError(
      "INVALID_SELECTION",
      `Trim window must stay within 0–${info.durationS.toFixed(2)}s and be at least ${MIN_TRIM_SECONDS}s long.`,
    );
  }
  getDb()
    .prepare(
      "INSERT INTO take_trims(slot_id, job_id, in_s, out_s, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(slot_id, job_id) DO UPDATE SET in_s = excluded.in_s, out_s = excluded.out_s, updated_at = excluded.updated_at",
    )
    .run(slotId, jobId, inS, outS, Date.now());
  return { slotId, jobId, trim: { inS, outS }, durationS: info.durationS };
}

export function clearTakeTrim(slotId: string, jobId: string): { slotId: string; jobId: string; trim: null } {
  const job = getJob(jobId);
  if (!job || job.slotId !== slotId) {
    throw new EpisodeExportError("INVALID_SELECTION", "Take does not belong to this slot.");
  }
  getDb().prepare("DELETE FROM take_trims WHERE slot_id = ? AND job_id = ?").run(slotId, jobId);
  return { slotId, jobId, trim: null };
}
