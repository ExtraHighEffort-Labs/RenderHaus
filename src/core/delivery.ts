import fs from "node:fs";
import path from "node:path";
import { getAssetSnapshot, verifyAssetSnapshot } from "./asset-store.js";
import { deliveryAvailability, publicJobDelivery, storedDeliveryVariants, type StoredDeliveryVariant } from "./delivery-availability.js";
import { verifiedRawOutputPath } from "./h3-regeneration.js";
import type { H3Params } from "./h3plan.js";
import { newId } from "./ids.js";
import { fileUrl, getJob, patchJob, type Job, type JobOutput } from "./jobs.js";
import { probe, sha256File, stitch, videoInfo, voiceLag } from "./media.js";
import { jobDir } from "./paths.js";
import { getJobProvenance, atomicWrite } from "./provenance.js";
import { semanticSha256 } from "./submission-manifest.js";
import type {
  DeliveryRecipeAudioDto,
  DeliveryRecipeDto,
  DeliveryRecipeSegmentDto,
  DeliveryResponseDto,
  DeliverySoundtrackDto,
  DeliveryVariantDto,
} from "../shared/delivery-contracts.js";

// I11 local delivery variants. Rebuilds an H3-native or frozen-voice take entirely from the
// verified managed raw provider segments and the saved trim/stitch recipe. No provider call,
// no key/readiness check, no new job/reservation/charge, and no overwrite of earlier outputs.

export type DeliveryErrorCode =
  | "INVALID_INPUT"
  | "JOB_NOT_FOUND"
  | "JOB_NOT_FINISHED"
  | "UNSUPPORTED_JOB"
  | "RAW_UNAVAILABLE"
  | "VOICE_UNAVAILABLE"
  | "AUDIO_TOO_LONG"
  | "VARIANT_UNAVAILABLE"
  | "OUTPUT_FAILED";

export class DeliveryError extends Error {
  readonly code: DeliveryErrorCode;
  constructor(code: DeliveryErrorCode, message: string, public readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "DeliveryError";
    this.code = code;
  }
}

type ResolvedVoice = { path: string; sha256: string; durationS: number; jobId: string | null };

async function resolveFrozenVoice(job: Job): Promise<ResolvedVoice | null> {
  const prov = getJobProvenance(job.id);
  const frozen = prov?.manifest.manifest.voice?.audio ?? null;
  if (frozen) {
    const snap = getAssetSnapshot(frozen.sha256);
    if (!snap) {
      throw new DeliveryError("VOICE_UNAVAILABLE", "The frozen voice reference is not present in the managed asset store; delivery is blocked rather than using a new audio file.", { jobId: job.id, sha256: frozen.sha256 });
    }
    if (snap.relativePath !== frozen.relativePath || snap.bytes !== frozen.bytes) {
      throw new DeliveryError("VOICE_UNAVAILABLE", "The frozen voice reference metadata does not match the managed asset; delivery is blocked.", { jobId: job.id, sha256: frozen.sha256 });
    }
    try {
      await verifyAssetSnapshot(snap);
    } catch (e) {
      throw new DeliveryError("VOICE_UNAVAILABLE", `The frozen voice reference failed verification: ${(e as Error).message}`, { jobId: job.id, sha256: frozen.sha256 });
    }
    const pr = await probe(snap.path);
    if (!pr.hasAudio || pr.durationS == null) throw new DeliveryError("VOICE_UNAVAILABLE", "The frozen voice reference has no readable audio duration.", { jobId: job.id });
    return { path: snap.path, sha256: snap.sha256, durationS: pr.durationS, jobId: prov?.manifest.manifest.voice?.jobId ?? null };
  }

  const p = job.params as H3Params;
  if (!p.audioPath) return null;
  const sha = sha256File(p.audioPath);
  const snap = getAssetSnapshot(sha);
  if (!snap) {
    throw new DeliveryError("VOICE_UNAVAILABLE", "This take's voice reference is not a verified managed asset; delivery is blocked rather than reading a mutable path.", { jobId: job.id, path: p.audioPath });
  }
  try {
    await verifyAssetSnapshot(snap);
  } catch (e) {
    throw new DeliveryError("VOICE_UNAVAILABLE", `The frozen voice reference failed verification: ${(e as Error).message}`, { jobId: job.id, sha256: sha });
  }
  const pr = await probe(snap.path);
  if (!pr.hasAudio || pr.durationS == null) throw new DeliveryError("VOICE_UNAVAILABLE", "The frozen voice reference has no readable audio duration.", { jobId: job.id });
  return { path: snap.path, sha256: sha, durationS: pr.durationS, jobId: p.audioReference?.jobId ?? null };
}

type ResolvedRaw = { path: string; sha256: string; durationS: number; trimTo: number | null; index: number };

async function resolveRawSegments(job: Job): Promise<ResolvedRaw[]> {
  const p = job.params as H3Params;
  if (!p.segments?.length) throw new DeliveryError("RAW_UNAVAILABLE", "This take has no recorded provider segments; delivery cannot be rebuilt.", { jobId: job.id });
  const resolved: ResolvedRaw[] = [];
  const missing: { index: number; reason: string }[] = [];
  for (const seg of p.segments) {
    if (!seg.rawOutputMedia) {
      missing.push({ index: seg.index + 1, reason: "no managed raw snapshot (stitched or remixed files are never used)" });
      continue;
    }
    try {
      const raw = await verifiedRawOutputPath(seg.rawOutputMedia);
      const info = await videoInfo(raw);
      if (info.durationS == null || !Number.isFinite(info.durationS) || info.durationS <= 0) {
        missing.push({ index: seg.index + 1, reason: "raw output has no readable duration" });
        continue;
      }
      const trimTo = seg.trimTo == null ? null : Math.min(seg.trimTo, info.durationS);
      const durationS = trimTo ?? info.durationS;
      if (!(durationS > 0)) {
        missing.push({ index: seg.index + 1, reason: "saved trim recipe produces an empty segment" });
        continue;
      }
      resolved.push({ path: raw, sha256: seg.rawOutputMedia.sha256, durationS, trimTo, index: seg.index });
    } catch (e) {
      missing.push({ index: seg.index + 1, reason: (e as Error).message });
    }
  }
  if (missing.length) {
    throw new DeliveryError("RAW_UNAVAILABLE", `Local delivery is blocked; missing or tampered managed raw segment(s): ${missing.map((m) => `seg ${m.index} (${m.reason})`).join("; ")}`, { jobId: job.id, missing });
  }
  return resolved.sort((a, b) => a.index - b.index);
}

function verifyVariantFile(variant: StoredDeliveryVariant): void {
  if (!fs.existsSync(variant.outputPath) || !fs.statSync(variant.outputPath).isFile()) {
    throw new DeliveryError("VARIANT_UNAVAILABLE", `Delivery variant ${variant.id} is recorded but its managed file is missing; no file is overwritten.`, { variantId: variant.id, jobId: variant.outputPath });
  }
  const actual = sha256File(variant.outputPath);
  if (actual !== variant.sha256) {
    throw new DeliveryError("VARIANT_UNAVAILABLE", `Delivery variant ${variant.id} failed verification (hash mismatch); no file is overwritten.`, { variantId: variant.id });
  }
}

function variantDto(job: Job, variant: StoredDeliveryVariant, selectedId: string | null): DeliveryVariantDto {
  return {
    id: variant.id,
    soundtrack: variant.soundtrack,
    outputName: variant.outputName,
    url: fileUrl(variant.outputPath),
    sha256: variant.sha256,
    bytes: variant.bytes,
    durationS: variant.durationS,
    width: variant.width,
    height: variant.height,
    createdAt: variant.createdAt,
    recipe: variant.recipe,
    sourceHashes: variant.sourceHashes,
    selected: variant.id === selectedId,
  };
}

function assertDeliverableJob(job: Job): void {
  if (job.provider !== "minimax" || !["h3_generate", "h3_recast", "h3_upscale"].includes(job.kind)) {
    throw new DeliveryError("UNSUPPORTED_JOB", "Local delivery variants are only for MiniMax-H3 video takes.");
  }
  if (job.status !== "succeeded") throw new DeliveryError("JOB_NOT_FINISHED", "The take must finish before a delivery variant can be rebuilt.");
}

function currentSelectedId(job: Job): string | null {
  return typeof job.params?.selectedDeliveryId === "string" ? job.params.selectedDeliveryId : null;
}

function responseFor(jobId: string, variantId: string, reused: boolean): DeliveryResponseDto & { job: Job } {
  const latest = getJob(jobId);
  if (!latest) throw new DeliveryError("JOB_NOT_FOUND", `No job ${jobId}`);
  const variant = storedDeliveryVariants(latest).find((v) => v.id === variantId);
  if (!variant) throw new DeliveryError("OUTPUT_FAILED", `Delivery variant ${variantId} was not persisted; no history was overwritten.`, { jobId, variantId });
  const selectedId = currentSelectedId(latest);
  return { job: latest, delivery: publicJobDelivery(latest, fileUrl), variant: variantDto(latest, variant, selectedId), reused };
}

/**
 * Select an already-published authoritative variant in one short synchronous transaction.
 * The caller verifies the file outside this transaction; this function never awaits or runs
 * ffmpeg, and it re-reads the current job so concurrent variants/unrelated params survive.
 */
function selectExistingVariantAtomic(jobId: string, recipeKey: string, variantId: string): { job: Job; variant: StoredDeliveryVariant } | null {
  return atomicWrite(() => {
    const current = getJob(jobId);
    if (!current) throw new DeliveryError("JOB_NOT_FOUND", `No job ${jobId}`);
    assertDeliverableJob(current);
    const variant = storedDeliveryVariants(current).find((v) => v.id === variantId && v.recipeKey === recipeKey);
    if (!variant) return null;
    if (currentSelectedId(current) === variant.id) return { job: current, variant };
    const updated = patchJob(current.id, { params: { ...current.params, selectedDeliveryId: variant.id } }, `Selected existing ${variant.soundtrack} delivery variant ${variant.id}`);
    return { job: updated, variant };
  });
}

function deliveryRoot(jobId: string): string {
  return path.resolve(path.join(jobDir(jobId), "deliveries"));
}

function cleanupOwnStaging(jobId: string, variantId: string, stagingDir: string): void {
  try {
    const root = deliveryRoot(jobId);
    const target = path.resolve(stagingDir);
    if (path.dirname(target) !== root || path.basename(target) !== `.staging-${variantId}`) return;
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup of this call's own staging directory only */
  }
}

function cleanupOwnFinalIfUnreferenced(jobId: string, variantId: string, finalDir: string): void {
  try {
    const root = deliveryRoot(jobId);
    const target = path.resolve(finalDir);
    if (path.dirname(target) !== root || path.basename(target) !== variantId) return;
    const current = getJob(jobId);
    if (current && storedDeliveryVariants(current).some((v) => v.id === variantId)) return;
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup of this call's own unpublished final directory only */
  }
}

/**
 * POST /api/jobs/:id/delivery. Local-only: the file is rebuilt from verified managed raw
 * segments plus the saved trim/stitch recipe and the existing frozen voice file. It never
 * creates a job, calls a provider, checks keys, changes the ledger or overwrites history.
 */
export async function deliverJob(jobId: string, soundtrack: DeliverySoundtrackDto): Promise<DeliveryResponseDto & { job: Job }> {
  if (soundtrack !== "h3" && soundtrack !== "voice") throw new DeliveryError("INVALID_INPUT", 'soundtrack must be "h3" or "voice".');
  const job = getJob(jobId);
  if (!job) throw new DeliveryError("JOB_NOT_FOUND", `No job ${jobId}`);
  assertDeliverableJob(job);

  const raw = await resolveRawSegments(job);
  const totalDurationS = +raw.reduce((a, r) => a + r.durationS, 0).toFixed(3);
  if (!(totalDurationS > 0)) throw new DeliveryError("RAW_UNAVAILABLE", "The saved recipe has no positive duration.");

  let voice: ResolvedVoice | null = null;
  let delayS = 0;
  if (soundtrack === "voice") {
    voice = await resolveFrozenVoice(job);
    if (!voice) throw new DeliveryError("VOICE_UNAVAILABLE", "This take has no frozen voice reference; the voice delivery cannot be rebuilt.", { jobId: job.id });
    if (voice.durationS > totalDurationS + 0.05) {
      throw new DeliveryError("AUDIO_TOO_LONG", `The frozen voice line is ${voice.durationS.toFixed(2)} s but the saved video recipe is ${totalDurationS.toFixed(2)} s; the line is never clipped.`, { jobId: job.id, voiceDurationS: voice.durationS, videoDurationS: totalDurationS });
    }
    try {
      const lag = await voiceLag(voice.path, raw[0].path);
      if (lag.r > 0.5 && lag.lagS > 0) delayS = lag.lagS;
    } catch {
      delayS = 0;
    }
    if (voice.durationS + delayS > totalDurationS + 0.05) {
      throw new DeliveryError("AUDIO_TOO_LONG", `The frozen voice line would run past the saved video duration (${(voice.durationS + delayS).toFixed(2)} s vs ${totalDurationS.toFixed(2)} s); the line is never clipped.`, { jobId: job.id, voiceDurationS: voice.durationS, delayS, videoDurationS: totalDurationS });
    }
  }

  const recipeSegments: DeliveryRecipeSegmentDto[] = raw.map((r) => ({ index: r.index + 1, rawSha256: r.sha256, trimTo: r.trimTo, durationS: r.durationS }));
  const audio: DeliveryRecipeAudioDto | null = soundtrack === "voice" && voice ? { kind: "voice", sha256: voice.sha256, durationS: voice.durationS, delayS } : { kind: "h3-native" };
  const recipe: DeliveryRecipeDto = { soundtrack, totalDurationS, segments: recipeSegments, audio, voiceJobId: voice?.jobId ?? null };
  const recipeKey = semanticSha256({ soundtrack, segments: recipeSegments, totalDurationS, audio });

  const initialSame = storedDeliveryVariants(job).find((v) => v.recipeKey === recipeKey);
  if (initialSame) {
    verifyVariantFile(initialSame);
    const selected = selectExistingVariantAtomic(job.id, recipeKey, initialSame.id);
    if (selected) return responseFor(job.id, selected.variant.id, true);
  }

  const prov = getJobProvenance(job.id);
  const variantId = newId("del");
  const root = path.join(jobDir(job.id), "deliveries");
  fs.mkdirSync(root, { recursive: true });
  const finalDir = path.join(root, variantId);
  const stagingDir = path.join(root, `.staging-${variantId}`);
  const outputName = `take-${soundtrack}.mp4`;
  const stagingOut = path.join(stagingDir, outputName);
  const finalOut = path.join(finalDir, outputName);
  let renamedOwnFinal = false;

  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    const single = raw.length === 1;
    const noTrim = raw.every((r) => r.trimTo == null);
    if (soundtrack === "h3" && single && noTrim) {
      fs.copyFileSync(raw[0].path, stagingOut);
    } else {
      await stitch(
        raw.map((r) => ({ file: r.path, trimTo: r.trimTo })),
        soundtrack,
        soundtrack === "voice" ? voice!.path : null,
        stagingOut,
        delayS,
      );
    }
    if (!fs.existsSync(stagingOut) || !fs.statSync(stagingOut).isFile()) throw new DeliveryError("OUTPUT_FAILED", "The local delivery produced no output file.", { jobId: job.id });
    const info = await probe(stagingOut);
    if (info.kind !== "video" || info.bytes <= 0) throw new DeliveryError("OUTPUT_FAILED", "The local delivery output is not a readable video file.", { jobId: job.id });
    const sha256 = sha256File(stagingOut);
    const stored: StoredDeliveryVariant = {
      id: variantId,
      soundtrack,
      outputPath: finalOut,
      outputName,
      sha256,
      bytes: info.bytes,
      durationS: info.durationS ?? totalDurationS,
      width: info.width,
      height: info.height,
      createdAt: Date.now(),
      recipe,
      sourceHashes: {
        rawSegments: raw.map((r) => r.sha256),
        voice: voice?.sha256 ?? null,
        manifestSha256: prov?.manifestSha256 ?? null,
      },
      recipeKey,
    };
    const output: JobOutput = {
      path: finalOut,
      name: `take-${soundtrack}-${variantId}.mp4`,
      kind: "video",
      mime: "video/mp4",
      bytes: info.bytes,
      durationS: info.durationS,
      role: "delivery",
      variantId,
      sha256,
      soundtrack,
    };

    // Short synchronous finalization: re-read the CURRENT job, reuse an authoritative
    // same-recipe variant if another request won the race, otherwise append this variant and
    // its output to the current arrays. No await/ffmpeg runs inside this transaction.
    const outcome = atomicWrite(() => {
      const current = getJob(job.id);
      if (!current) throw new DeliveryError("JOB_NOT_FOUND", `No job ${job.id}`);
      assertDeliverableJob(current);
      const currentVariants = storedDeliveryVariants(current);
      const same = currentVariants.find((v) => v.recipeKey === recipeKey);
      if (same) return { kind: "existing" as const, variant: same };
      fs.renameSync(stagingDir, finalDir);
      renamedOwnFinal = true;
      const params = {
        ...current.params,
        deliveryVariants: [...currentVariants, stored],
        selectedDeliveryId: variantId,
      };
      const outputs: JobOutput[] = [...current.outputs, output];
      patchJob(current.id, { params, outputs }, `Local ${soundtrack} delivery variant ${variantId} created (no provider call)`);
      return { kind: "created" as const, variant: stored };
    });

    if (outcome.kind === "existing") {
      verifyVariantFile(outcome.variant);
      const selected = selectExistingVariantAtomic(job.id, recipeKey, outcome.variant.id);
      if (!selected) throw new DeliveryError("OUTPUT_FAILED", `Same-recipe delivery variant ${outcome.variant.id} disappeared before selection; no duplicate was recorded.`, { jobId: job.id, variantId: outcome.variant.id });
      cleanupOwnStaging(job.id, variantId, stagingDir);
      return responseFor(job.id, selected.variant.id, true);
    }

    cleanupOwnStaging(job.id, variantId, stagingDir);
    return responseFor(job.id, outcome.variant.id, false);
  } catch (e) {
    cleanupOwnStaging(job.id, variantId, stagingDir);
    if (renamedOwnFinal) cleanupOwnFinalIfUnreferenced(job.id, variantId, finalDir);
    if (e instanceof DeliveryError) throw e;
    throw new DeliveryError("OUTPUT_FAILED", `Local delivery failed: ${(e as Error).message}`, { jobId: job.id });
  }
}

export { deliveryAvailability };
