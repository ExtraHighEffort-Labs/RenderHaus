import { createHash } from "node:crypto";
import { getDb } from "./db.js";
import { newId } from "./ids.js";
import { ACTIVE_STATUSES, getJob } from "./jobs.js";
import { getEpisode, estimateSlotRun, runSlot, slotRunFingerprint, type slotView } from "./desk.js";
import { AdmissionError } from "./admission.js";
import { budgetHeadroom } from "./spend.js";
import { getSubmissionOperation, usdToMicroUsd } from "./provenance.js";
import { PlanError, quoteH3Segments } from "./h3plan.js";

type Estimate = Awaited<ReturnType<typeof estimateSlotRun>>;
type ItemRow = {
  batch_id: string; slot_id: string; position: number; quote_id: string;
  idempotency_key: string; estimate_json: string; exposure_microusd: number;
  fingerprint: string; state: string; voice_job_id: string | null;
  video_job_id: string | null; reason: string | null; fresh_estimate_json: string | null;
};

const running = new Set<string>();
const micros = (amount: number) => usdToMicroUsd(amount);

/** Convert the JSON number's decimal value down to whole micro-dollars, never up. */
function capMicros(amount: number): number {
  if (!Number.isFinite(amount) || amount < 0) throw new PlanError("Enter a valid nonnegative batch cap.");
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(amount));
  if (!match) throw new PlanError("Enter a valid nonnegative batch cap.");
  const decimals = match[2] ?? "";
  const shift = 6 + Number(match[3] ?? 0) - decimals.length;
  const digits = BigInt(match[1] + decimals);
  // Extremely small numbers are below one micro-dollar; very large ones cannot be safe caps.
  if (shift < -30) return 0;
  if (shift > 20) throw new PlanError("The batch cap is too large.");
  const value = shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new PlanError("The batch cap is too large.");
  return Number(value);
}
const price = (estimate: Estimate) => {
  const video = estimate.video ?? estimate.customVideo;
  if (!estimate.voice || !video) throw new PlanError("A complete voice and video estimate is required.");
  return {
    voice: micros(estimate.voice.estimate.totalUsd),
    video: micros(video.estimate.totalUsd),
    chars: estimate.voice.estimate.units.value,
  };
};

function reviewedExposure(estimate: Estimate, slot: ReturnType<typeof slotView>) {
  const amounts = price(estimate);
  if (estimate.video && slot.duration_mode === "explicit" && slot.requested_duration != null) {
    // The single-slot review shows a conservative 15-second estimate, but an explicit
    // template duration reserves its actual requested seconds at the admission boundary.
    amounts.video = micros(quoteH3Segments([{
      segmentIndex: 0,
      outputSeconds: slot.requested_duration,
      imageCount: estimate.video.referenceImages,
      originalInputVideoClipsSeconds: [],
    }], slot.resolution_policy === "direct_2k" ? "2K" : "768P", "generate").estimate.totalUsd);
  }
  return amounts;
}

function eligible(episodeId: string, slotId: string) {
  const episode = getEpisode(episodeId);
  const slot = (episode?.slots as ReturnType<typeof slotView>[] | undefined)?.find((s) => s.id === slotId);
  if (!slot) throw new PlanError("The selected slot does not belong to this episode.");
  if (!slot.ready || !slot.script.trim() || !slot.preset) {
    const missing = slot.blockers.join(", ") || "script and character required";
    throw new PlanError(`Slot ${slot.position} is not ready: ${missing}.`);
  }
  if (slot.takes.some((job) => ACTIVE_STATUSES.includes(job.status))) {
    throw new PlanError(`Slot ${slot.position} already has an active run.`);
  }
  return slot;
}

function keyFor(batchId: string, slotId: string, quoteId: string) {
  return `batch:${createHash("sha256").update(JSON.stringify([batchId, slotId, quoteId])).digest("hex")}`;
}

function readBatch(id: string) {
  const db = getDb();
  const batch = db.prepare("SELECT * FROM production_batches WHERE id = ?").get(id) as Record<string, any> | undefined;
  if (!batch) return null;
  const rows = db.prepare("SELECT * FROM production_batch_items WHERE batch_id = ? ORDER BY position").all(id) as ItemRow[];
  const items = rows.map((row) => {
    const voiceId = row.voice_job_id ?? getSubmissionOperation(`${row.idempotency_key}:voice`)?.jobId ?? null;
    const videoId = row.video_job_id ?? getSubmissionOperation(`${row.idempotency_key}:video`)?.jobId ?? null;
    const voice = voiceId ? getJob(voiceId) : null;
    const video = videoId ? getJob(videoId) : null;
    const unknownJob = [voice, video].some((job) => job?.error?.startsWith("SUBMISSION_UNKNOWN"));
    const interrupted = row.state === "processing" && !running.has(id);
    const abandoned = batch.state === "queuing" && row.state === "reviewed" && !running.has(id);
    const reason = unknownJob || interrupted
      ? "Unknown outcome — check Settings → Budget & rates."
      : abandoned ? "Not admitted before the batch was interrupted." : row.reason;
    return {
      slotId: row.slot_id, position: row.position, quoteId: row.quote_id,
      estimate: JSON.parse(row.estimate_json) as Estimate, exposureUsd: row.exposure_microusd / 1e6,
      state: unknownJob || interrupted ? "unknown" : abandoned ? "not_admitted" : row.state,
      voiceJobId: voiceId, videoJobId: videoId,
      reason,
      freshEstimate: row.fresh_estimate_json ? JSON.parse(row.fresh_estimate_json) : null,
    };
  });
  const total = rows.reduce((sum, row) => sum + row.exposure_microusd, 0);
  const reserved = rows.reduce((sum, row) => {
    const voiceId = row.voice_job_id ?? getSubmissionOperation(`${row.idempotency_key}:voice`)?.jobId;
    const videoId = row.video_job_id ?? getSubmissionOperation(`${row.idempotency_key}:video`)?.jobId;
    for (const jobId of [voiceId, videoId]) {
      if (!jobId) continue;
      const reservation = db.prepare(
        "SELECT remaining_microusd FROM budget_reservations WHERE job_id = ? AND state = 'open'",
      ).get(jobId) as { remaining_microusd: number } | undefined;
      sum += reservation?.remaining_microusd ?? 0;
    }
    return sum;
  }, 0);
  return {
    id: batch.id as string, episodeId: batch.episode_id as string, state: batch.state as string,
    capUsd: batch.cap_microusd == null ? null : batch.cap_microusd / 1e6,
    createdAt: batch.created_at as number, updatedAt: batch.updated_at as number,
    exposureUsd: total / 1e6, reservedUsd: reserved / 1e6, headroom: budgetHeadroom(), items,
  };
}

export function latestBatch(episodeId: string) {
  const row = getDb().prepare(
    "SELECT id FROM production_batches WHERE episode_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(episodeId) as { id: string } | undefined;
  return row ? readBatch(row.id) : null;
}

/** Quote each saved slot through the same free estimate used by the single-slot UI. */
export async function reviewBatch(episodeId: string, slotIds: string[]) {
  if (!Array.isArray(slotIds) || !slotIds.length || slotIds.length > 24 ||
      slotIds.some((id) => typeof id !== "string") || new Set(slotIds).size !== slotIds.length) {
    throw new PlanError("Select one or more distinct slots from the episode.");
  }
  const id = newId("batch");
  const reviewed: { slotId: string; position: number; estimate: Estimate & { exposureBasis?: { seconds: number | null; resolution: string; requested: boolean } }; quoteId: string; fingerprint: string; exposure: number }[] = [];
  for (const slotId of slotIds) {
    const slot = eligible(episodeId, slotId);
    const fingerprint = slotRunFingerprint(slotId);
    const estimate = await estimateSlotRun(slotId, { modelTier: "fast", resolution: "768P", customAction: "run" });
    if (fingerprint !== slotRunFingerprint(slotId)) throw new PlanError(`Slot ${slot.position} changed during review; review it again.`);
    eligible(episodeId, slotId);
    const amounts = reviewedExposure(estimate, slot);
    const quoteId = estimate.customVideo?.quote?.quoteId ?? estimate.voice?.quote.quoteId;
    if (!quoteId || !estimate.voice?.quote.quoteId) throw new PlanError(`Slot ${slot.position} could not be quoted.`);
    // Store the reviewed basis with the quote so later slot edits cannot relabel it.
    const exposureBasis = estimate.video && slot.duration_mode === "explicit" && slot.requested_duration != null
      ? { seconds: slot.requested_duration, resolution: slot.resolution_policy === "direct_2k" ? "2K" : "768P", requested: true }
      : { seconds: estimate.video?.worstCaseSeconds ?? estimate.customVideo?.worstCaseSeconds ?? null,
          resolution: estimate.video ? (slot.resolution_policy === "direct_2k" ? "2K" : "768P") : "768P", requested: false };
    reviewed.push({ slotId, position: slot.position, estimate: { ...estimate, exposureBasis }, quoteId, fingerprint, exposure: amounts.voice + amounts.video });
  }
  const db = getDb();
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO production_batches VALUES (?, ?, NULL, 'reviewed', ?, ?)").run(id, episodeId, now, now);
    const insert = db.prepare(`INSERT INTO production_batch_items
      (batch_id, slot_id, position, quote_id, idempotency_key, estimate_json, exposure_microusd, fingerprint, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reviewed')`);
    for (const item of reviewed) {
      insert.run(id, item.slotId, item.position, item.quoteId, keyFor(id, item.slotId, item.quoteId),
        JSON.stringify(item.estimate), item.exposure, item.fingerprint);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return readBatch(id)!;
}

/** A reviewed batch is claimed once. Interrupted submissions remain unknown, never replayed. */
export async function queueBatch(episodeId: string, batchId: string, capUsd: number) {
  const db = getDb();
  const batch = readBatch(batchId);
  if (!batch || batch.episodeId !== episodeId) throw new PlanError("Batch not found for this episode.");
  if (batch.state !== "reviewed") return batch;
  const cap = capMicros(capUsd);
  const rows = db.prepare("SELECT * FROM production_batch_items WHERE batch_id = ? ORDER BY position").all(batchId) as ItemRow[];
  const totals = rows.reduce((sum, row) => {
    const p = price(JSON.parse(row.estimate_json));
    return { exposure: sum.exposure + row.exposure_microusd, video: sum.video + row.exposure_microusd - p.voice, chars: sum.chars + p.chars };
  }, { exposure: 0, video: 0, chars: 0 });
  if (totals.exposure > cap) throw new PlanError("Batch exposure exceeds the spending cap; remove slots or set a higher cap.");
  const headroom = budgetHeadroom();
  if (headroom.minimaxUsd != null && cap / 1e6 > headroom.minimaxUsd + 1e-9) {
    throw new PlanError("The batch cap exceeds the remaining MiniMax budget headroom.");
  }
  if ((headroom.minimaxUsd != null && totals.video / 1e6 > headroom.minimaxUsd + 1e-9) ||
      (headroom.elevenlabsChars != null && totals.chars > headroom.elevenlabsChars)) {
    throw new PlanError("Batch exposure exceeds provider budget headroom; remove slots before queuing.");
  }
  const claimed = db.prepare(`UPDATE production_batches SET state = 'queuing', cap_microusd = ?, updated_at = ?
    WHERE id = ? AND state = 'reviewed'`).run(cap, Date.now(), batchId);
  if (!claimed.changes) return readBatch(batchId)!;
  running.add(batchId);
  let reserved = 0;
  try {
    for (const row of rows) {
      const current = db.prepare("SELECT cap_microusd FROM production_batches WHERE id = ?")
        .get(batchId) as { cap_microusd: number };
      const currentCap = current.cap_microusd;
      if (reserved + row.exposure_microusd > Math.min(cap, currentCap)) {
        db.prepare(`UPDATE production_batch_items SET state = 'not_admitted', reason = 'Batch cap reached.'
          WHERE batch_id = ? AND state = 'reviewed'`).run(batchId);
        break;
      }
      const update = db.prepare(`UPDATE production_batch_items
        SET state = ?, voice_job_id = ?, video_job_id = ?, reason = ?, fresh_estimate_json = ?
        WHERE batch_id = ? AND slot_id = ?`);
      db.prepare("UPDATE production_batch_items SET state = 'processing' WHERE batch_id = ? AND slot_id = ?").run(batchId, row.slot_id);
      try {
        const estimate: Estimate = JSON.parse(row.estimate_json);
        const fence = () => {
          if (slotRunFingerprint(row.slot_id) !== row.fingerprint) throw new AdmissionError("QUOTE_STALE", "The slot changed since review.");
          eligible(episodeId, row.slot_id);
        };
        fence();
        const result = await runSlot(row.slot_id, {
          source: "dashboard", modelTier: "fast", resolution: "768P", idempotencyKey: row.idempotency_key,
          voiceQuoteId: estimate.voice!.quote.quoteId, customReviewQuoteId: estimate.customVideo?.quote?.quoteId,
          beforeAdmission: fence,
        });
        if (result.video && result.voice) {
          reserved += row.exposure_microusd;
          update.run("admitted", result.voice.id, result.video.id, null, null, batchId, row.slot_id);
        } else {
          // A voice admission can succeed while video is refused. Hold the entire reviewed
          // exposure conservatively and never retry this partial operation automatically.
          reserved += row.exposure_microusd;
          update.run("partial", result.voice?.id ?? null, result.video?.id ?? null,
            result.videoError?.message ?? "Video was not admitted.", null, batchId, row.slot_id);
        }
      } catch (error) {
        const err = error as { code?: string; message?: string };
        const voice = getSubmissionOperation(`${row.idempotency_key}:voice`)?.jobId ?? null;
        const video = getSubmissionOperation(`${row.idempotency_key}:video`)?.jobId ?? null;
        if (voice || video) {
          reserved += row.exposure_microusd;
          update.run("unknown", voice, video, "Unknown outcome — check Settings → Budget & rates.", null, batchId, row.slot_id);
        } else if (err.code === "QUOTE_STALE") {
          let fresh: Estimate | null = null;
          try {
            fresh = await estimateSlotRun(row.slot_id, { modelTier: "fast", resolution: "768P", customAction: "run" });
          } catch {
            // The operator can fix an invalid slot before re-reviewing it.
          }
          update.run("needs_review", null, null, err.message ?? "Quote is stale.", fresh ? JSON.stringify(fresh) : null, batchId, row.slot_id);
        } else {
          update.run("refused", null, null, err.message ?? "Slot was not admitted.", null, batchId, row.slot_id);
        }
      }
    }
    db.prepare("UPDATE production_batches SET state = 'complete', updated_at = ? WHERE id = ?").run(Date.now(), batchId);
  } finally { running.delete(batchId); }
  return readBatch(batchId)!;
}
