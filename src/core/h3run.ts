import { withCriticalMedia } from "./media-process.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { estimateH3, settleMiniMax, type CostEstimate, type CostLine, type MiniMaxQuoteResult, type MiniMaxSettlementResult, type MiniMaxSettlementTask } from "./cost.js";
import { getJob, LeaseLostError, patchJob, setEstimate, type Job, type JobOutput } from "./jobs.js";
import { log } from "./log.js";
import { cutClip, makePoster, probe, sha256File, sliceAudio, stitch, voiceLag } from "./media.js";
import { jobDir } from "./paths.js";
import {
  inspectImageProbe,
  inspectReferenceAudioProbe,
  inspectReferenceClipDuration,
  inspectReferenceVideoProbe,
  inspectReferenceVideoTotal,
  probeExistingFile,
  type H3InputIssue,
} from "./h3-input-validation.js";
import { ProviderError } from "./providers/errors.js";
import { ProviderConnectionChangedError, ProviderConnectionUnavailableError } from "./provider-connection.js";
import * as mm from "./providers/minimax.js";
import { assertJobConnection } from "./secrets.js";
import { recordSpend, recordSpendMicro } from "./spend.js";
import { classifyCreateFailure, freezeH3Inputs, freezeUpscaleInputs, frozenSegmentFacts, holdReservationRemainder, operationForJob, reestimateH3FromParams, remapFrozenJobInputs, releaseOperationForJob, releaseReservationIfOpen, type FrozenSegmentQuoteFacts } from "./admission.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot } from "./asset-store.js";
import {
  MINIMAX_H3_RATE_V1,
  atomicWrite,
  advanceProviderTaskCost,
  createJobProvenance,
  getJobProvenance,
  getBudgetReservation,
  adjustBudgetReservation,
  getProviderTaskCosts,
  hasCapturedRateSnapshot,
  isKnownNeverSubmitted,
  microUsdToUsd,
  rateSnapshotFromParams,
  recordProviderTaskCost,
  usdToMicroUsd,
  type JobOperation,
  type MiniMaxRateSnapshot,
} from "./provenance.js";
import {
  audioExceedsReferenceLimit,
  audioMatchedDuration,
  clampDuration,
  h3CostAlternatives,
  imageCountOfParams,
  manifestReferenceVideoDurations,
  quoteH3Segments,
  recastQuoteSegments,
  resolveAudio,
  LIMITS,
  PlanError,
  type H3Params,
  type H3QuoteSegment,
  type H3Segment,
} from "./h3plan.js";
import { finalizePendingMotionTemplate } from "./preset-services.js";
import { assertWithinBudget, BudgetError } from "./spend.js";
import {
  classifySourceTaskRefusal,
  evaluateUpscaleEligibility,
  fallbackRegenerationContent,
  originalContentForSegment,
  RegenerationUnavailableError,
  savedUpscaleContext,
  snapshotRawProviderOutput,
  verifiedRawOutputPath,
} from "./h3-regeneration.js";
import type { SubmissionManifest } from "./submission-manifest.js";
import { WorkloadError } from "./workload.js";

// Job runner steps for MiniMax-H3 jobs (h3_generate, h3_recast, h3_upscale).
// queued -> submitting -> submitted -> processing -> downloading (assemble) -> succeeded | failed

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "submit_failed"]);

async function mediaUrl(p: string, generation: string, ctx: { extend: () => void }): Promise<string> {
  try {
    ctx.extend();
    const url = await mm.uploadLocal(p, { expectedGeneration: generation });
    ctx.extend();
    return url;
  } catch (e) {
    if (e instanceof LeaseLostError || e instanceof WorkloadError) throw e;
    ctx.extend();
    // A connection change/legacy identity is a local refusal, never something to repair by
    // switching transports: inline bytes would let a refused old-account preparation turn
    // into a paid create on the new account.
    if (e instanceof ProviderConnectionChangedError || e instanceof ProviderConnectionUnavailableError) throw e;
    // Fall back to an inline data URI (documented alternative) for small files.
    if (e instanceof ProviderError && (e.httpStatus === 401 || e.httpStatus === 402)) throw e;
    if (fs.statSync(p).size > 20 << 20) throw e;
    log("warn", "h3", `file upload failed for ${path.basename(p)}, sending inline: ${(e as Error).message}`);
    return mm.dataUri(p);
  }
}

function saveParams(job: Job, params: H3Params, extra: Parameters<typeof patchJob>[1] = {}, event?: string): Job {
  return patchJob(job.id, { ...extra, params, providerTaskId: params.segments.map((s) => s.taskId).filter(Boolean).join(",") || null }, event);
}

/**
 * Re-probe the exact provider-bound bytes that will be uploaded immediately before any paid
 * create. New jobs validate the immutable per-segment manifest entries (I07C); legacy jobs
 * without that record keep the previous best-effort path validation.
 */
export async function validatePreparedInputs(p: H3Params, manifest?: SubmissionManifest | null, ctx: { extend: () => void } = { extend: () => {} }): Promise<void> {
  const issues: H3InputIssue[] = [];
  const add = async (file: string, label: string, fn: (pr: Awaited<ReturnType<typeof probeExistingFile>>) => H3InputIssue[]) => {
    try {
      const result = await probeExistingFile(file, label);
      ctx.extend();
      issues.push(...fn(result));
    } catch (e) {
      if (e instanceof LeaseLostError) throw e;
      ctx.extend();
      if (e instanceof Error && "issues" in e) issues.push(...((e as { issues: H3InputIssue[] }).issues));
      else issues.push({ code: "MEDIA_TYPE", message: `${label} could not be probed: ${(e as Error).message}` });
    }
  };

  if (manifest?.segments?.length && p.mode !== "upscale") {
    for (const segment of manifest.segments) {
      const label = `Segment ${segment.segmentIndex}`;
      const videoDurations: number[] = [];
      for (const entry of segment.preparedMedia) {
        const snapshot = getAssetSnapshot(entry.sha256);
        if (!snapshot) {
          issues.push({ code: "MEDIA_TYPE", message: `${label} ${entry.role} ${entry.ordinal} is missing from the managed asset store.` });
          continue;
        }
        try {
          await verifyAssetSnapshot(snapshot);
          ctx.extend();
        } catch (e) {
          if (e instanceof LeaseLostError) throw e;
          ctx.extend();
          issues.push({ code: "MEDIA_TYPE", message: `${label} ${entry.role} ${entry.ordinal} failed verification: ${(e as Error).message}` });
          continue;
        }
        if (entry.kind === "image") await add(snapshot.path, `${label} ${entry.role} ${entry.ordinal}`, (pr) => inspectImageProbe(pr, `${label} ${entry.role} ${entry.ordinal}`));
        else if (entry.kind === "video") {
          let duration: number | null = null;
          await add(snapshot.path, `${label} ${entry.role} ${entry.ordinal}`, (pr) => {
            duration = pr.durationS;
            return [
              ...inspectReferenceVideoProbe(pr, `${label} ${entry.role} ${entry.ordinal}`),
              ...inspectReferenceClipDuration(pr.durationS, `${label} ${entry.role} ${entry.ordinal}`),
            ];
          });
          if (duration != null) videoDurations.push(duration);
        } else {
          await add(snapshot.path, `${label} ${entry.role} ${entry.ordinal}`, (pr) => inspectReferenceAudioProbe(pr, `${label} ${entry.role} ${entry.ordinal}`));
        }
      }
      issues.push(...inspectReferenceVideoTotal(videoDurations));
    }
    if (issues.length) throw new PlanError(`Provider input validation failed: ${issues.map((i) => i.message).join(" ")}`);
    return;
  }

  for (const [i, file] of p.referenceImages.entries())
    await add(file, `Reference image ${i + 1}`, (pr) => inspectImageProbe(pr, `Reference image ${i + 1}`));
  if (p.firstFrame) await add(p.firstFrame, "First frame", (pr) => inspectImageProbe(pr, "First frame"));
  if (p.lastFrame) await add(p.lastFrame, "Last frame", (pr) => inspectImageProbe(pr, "Last frame"));

  const effectiveMode =
    p.mode === "upscale" ? ((getJob(p.parentJobId!)?.params as H3Params | undefined)?.mode ?? p.mode) : p.mode;
  if (effectiveMode !== "recast") {
    const videoDurations: number[] = [];
    for (const [i, file] of p.referenceVideos.entries()) {
      let duration: number | null = null;
      await add(file, `Reference video ${i + 1}`, (pr) => {
        duration = pr.durationS;
        return [
          ...inspectReferenceVideoProbe(pr, `Reference video ${i + 1}`),
          ...inspectReferenceClipDuration(pr.durationS, `Reference video ${i + 1}`),
        ];
      });
      if (duration != null) videoDurations.push(duration);
    }
    issues.push(...inspectReferenceVideoTotal(videoDurations));
  }
  if (p.audioPath && effectiveMode !== "recast")
    await add(p.audioPath, "Audio reference", (pr) => inspectReferenceAudioProbe(pr, "Audio reference"));
  if (issues.length) throw new PlanError(`Provider input validation failed: ${issues.map((i) => i.message).join(" ")}`);
}

/**
 * Content items for one create task segment. For I07C jobs these come verbatim from the
 * frozen `manifest.segments` record (exact text, role order, managed bytes); no slice is cut
 * or re-encoded at submit time. Legacy jobs without the record keep the old local fallback.
 */
async function segmentContent(job: Job, p: H3Params, seg: H3Segment, dir: string, generation: string, ctx: { extend: () => void }): Promise<mm.H3ContentItem[]> {
  const manifest = getJobProvenance(job.id)?.manifest.manifest ?? p.provisionalManifest?.manifest ?? null;
  if (manifest && p.mode !== "upscale") {
    const built = await originalContentForSegment(manifest, seg.index + 1, (file) => mediaUrl(file, generation, ctx));
    ctx.extend();
    if (built) return built.content as mm.H3ContentItem[];
    if (p.mode === "recast") {
      throw new PlanError(
        `Segment ${seg.index + 1} has no frozen provider-bound original inputs (legacy recast). Submission is blocked rather than re-cutting from current files.`,
      );
    }
  }

  const content: mm.H3ContentItem[] = [{ type: "text", text: p.finalPrompt }];
  const mode = p.mode === "upscale" ? (getJob(p.parentJobId!)!.params as H3Params).mode : p.mode;
  if (mode === "fl2va") {
    if (p.firstFrame) content.push({ type: "image_url", image_url: { url: await mediaUrl(p.firstFrame, generation, ctx) }, role: "first_frame" });
    if (p.lastFrame) content.push({ type: "image_url", image_url: { url: await mediaUrl(p.lastFrame, generation, ctx) }, role: "last_frame" });
    return content;
  }
  if (mode === "t2va") return content;
  if (mode === "recast") {
    if (!seg.sourceChunk || !fs.existsSync(seg.sourceChunk)) {
      const out = path.join(dir, `src_seg${seg.index + 1}.mp4`);
      const temporary = path.join(dir, `.source-${randomUUID()}.mp4`);
      try {
        await cutClip(p.sourceVideo!, seg.start, seg.end, temporary, !p.audioPath);
        ctx.extend();
        fs.renameSync(temporary, out);
        seg.sourceChunk = out;
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
    const chunkProbe = await probeExistingFile(seg.sourceChunk, `Recast slice ${seg.index + 1}`);
    ctx.extend();
    const chunkIssues = [
      ...inspectReferenceVideoProbe(chunkProbe, `Recast slice ${seg.index + 1}`),
      ...inspectReferenceClipDuration(chunkProbe.durationS, `Recast slice ${seg.index + 1}`),
    ];
    if (chunkIssues.length) throw new PlanError(`Provider input validation failed: ${chunkIssues.map((i) => i.message).join(" ")}`);
    seg.sourceChunkMedia = {
      kind: "video",
      role: "reference_video",
      transform: "recast-cut",
      sha256: sha256File(seg.sourceChunk),
      bytes: chunkProbe.bytes,
      durationS: chunkProbe.durationS!,
      sourceSha256: sha256File(p.sourceVideo!),
    };
    content.push({ type: "video_url", video_url: { url: await mediaUrl(seg.sourceChunk, generation, ctx) }, role: "reference_video" });
  } else {
    for (const v of p.referenceVideos) content.push({ type: "video_url", video_url: { url: await mediaUrl(v, generation, ctx) }, role: "reference_video" });
  }
  for (const img of p.referenceImages) content.push({ type: "image_url", image_url: { url: await mediaUrl(img, generation, ctx) }, role: "reference_image" });
  if (p.audioPath) {
    if (seg.audioSlice === undefined) {
      const len = mode === "recast" ? seg.end - seg.start : Math.min(15, (await probe(p.audioPath)).durationS ?? 15);
      ctx.extend();
      const out = path.join(dir, `voice_seg${seg.index + 1}.mp3`);
      const temporary = path.join(dir, `.voice-${randomUUID()}.mp3`);
      try {
        const slice = await sliceAudio(p.audioPath, mode === "recast" ? seg.start : 0, len, temporary);
        ctx.extend();
        if (slice) fs.renameSync(temporary, out);
        seg.audioSlice = slice ? out : null;
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
    if (seg.audioSlice) {
      const sliceProbe = await probeExistingFile(seg.audioSlice, `Audio slice ${seg.index + 1}`);
      ctx.extend();
      const sliceIssues = inspectReferenceAudioProbe(sliceProbe, `Audio slice ${seg.index + 1}`);
      if (sliceIssues.length) throw new PlanError(`Provider input validation failed: ${sliceIssues.map((i) => i.message).join(" ")}`);
      seg.audioSliceMedia = {
        kind: "audio",
        role: "reference_audio",
        transform: mode === "recast" ? "recast-audio-slice" : "voice-audio-slice",
        sha256: sha256File(seg.audioSlice),
        bytes: sliceProbe.bytes,
        durationS: sliceProbe.durationS!,
        sourceSha256: sha256File(p.audioPath),
      };
      content.push({ type: "audio_url", audio_url: { url: await mediaUrl(seg.audioSlice, generation, ctx) }, role: "reference_audio" });
    }
  }
  return content;
}

/** A reviewed Custom video may never spend more than the price accepted at admission.
 * The ceiling is persisted with the frozen slot, so restarts and late voice finalization do
 * not silently replace the original review with the then-current rate card. Legacy jobs
 * without a review ceiling retain their existing behavior.
 */
function checkReviewedVideoCeiling(p: H3Params, totalUsd: number): void {
  const slot = (p as unknown as { slotFrozenSlot?: Record<string, unknown> | null }).slotFrozenSlot;
  if (!slot || !("customReviewCeilingMicroUsd" in slot)) return;
  const ceiling = slot.customReviewCeilingMicroUsd;
  if (typeof ceiling !== "number" || !Number.isSafeInteger(ceiling) || ceiling < 0 ||
      !Number.isFinite(totalUsd) || totalUsd < 0 || usdToMicroUsd(totalUsd) > ceiling) {
    throw new PlanError("REVIEW_PRICE_EXCEEDED — The current video price exceeds the reviewed ceiling or its ceiling is invalid. Review a fresh estimate before submitting.");
  }
}

// Serialize repricing with admissions and cancellation. Exposure already includes the live reservation.
function reserveCurrentPrice(jobId: string, p: H3Params, estimate: CostEstimate, allowReduction: boolean, event?: string): void {
  atomicWrite(() => {
    checkReviewedVideoCeiling(p, estimate.totalUsd);
    const current = getJob(jobId);
    if (!current || !["queued", "submitting"].includes(current.status)) throw new PlanError("Job is no longer eligible for submission.");
    const reservation = getBudgetReservation(jobId);
    const slot = (p as unknown as { slotFrozenSlot?: Record<string, unknown> | null }).slotFrozenSlot;
    if ((!reservation || reservation.state !== "open") && slot && "customReviewCeilingMicroUsd" in slot)
      throw new PlanError("The reviewed video has no open budget reservation; submission is blocked.");
    const baseline = reservation?.state === "open" ? reservation.remainingMicroUsd : usdToMicroUsd(current.estimateUsd);
    const price = usdToMicroUsd(estimate.totalUsd);
    const target = allowReduction && isKnownNeverSubmitted(jobId) ? price : Math.max(price, baseline);
    const delta = Math.max(0, target - baseline);
    if (delta) assertWithinBudget({ ...estimate, totalUsd: delta / 1_000_000, units: { kind: "seconds", value: 0 } });
    // The estimate write fences a worker whose lease expired before this transaction.
    setEstimate(jobId, estimate);
    if (reservation?.state === "open") adjustBudgetReservation(jobId, { remainingMicroUsd: target, reason: "Current video price reserved before submission" });
    if (event) patchJob(jobId, { params: p }, event);
  });
}

async function reserveCurrentReviewedVideoPrice(jobId: string, p: H3Params, ctx: { extend: () => void }, reviewedOnly = true): Promise<void> {
  const slot = (p as unknown as { slotFrozenSlot?: Record<string, unknown> | null }).slotFrozenSlot;
  if (reviewedOnly && (!slot || !("customReviewCeilingMicroUsd" in slot))) return;
  const estimate = await reestimateH3FromParams(p, null, async (file) => {
    const result = await probe(file);
    ctx.extend();
    if (result.durationS == null) throw new PlanError("Cannot establish the reviewed video price: reference video duration is unavailable.");
    return result.durationS;
  });
  ctx.extend();
  reserveCurrentPrice(jobId, p, estimate, true);
}

/**
 * I03 pending-voice finalization for motion-template jobs: resolve the exact duration with
 * the §3.1 0.001 s rounding rule and RECOMPILE the prompt from frozen data only — the
 * provisional manifest snapshotted at admission plus the frozen canonical request. The
 * current character_looks row, catalog defaults and the (editable) episode slot are never
 * consulted; the final manifest hash and its provisional link are persisted before any paid
 * request, and the 15 s worst-case reservation shrinks to the exact re-priced duration.
 */
async function finalizeMotionTemplate(
  job: Job,
  p: H3Params,
  a: { path: string; durationS: number | null; preparation: import("./h3-input-validation.js").PreparedReferenceAudio | null },
  ctx: { extend: () => void },
): Promise<boolean> {
  const rec = p.motionTemplate!;
  const provisional = p.provisionalManifest ?? null;
  if (!provisional) throw new Error("Motion-template job is missing its frozen provisional manifest.");
  const out = await finalizePendingMotionTemplate({
    request: rec.request,
    provisional,
    creationResolution: p.resolution,
    audioPath: a.path,
    audioDurationS: a.durationS,
    audioPreparation: a.preparation,
    voiceJobId: p.audioReference?.jobId ?? null,
  });
  ctx.extend();
  if (out.conflict) {
    // §3.1/§9: too long a line (or an explicit duration that would cut it) blocks the video
    // instead of clipping speech; nothing is submitted and the known-unsubmitted reservation
    // is released once.
    failBeforeSubmit(job, `AUDIO_DURATION_CONFLICT — ${out.conflict}`);
    return false;
  }
  p.audioPath = out.audioManagedPath;
  p.finalPrompt = out.finalPrompt!;
  p.prompt = out.finalPrompt!;
  if (out.resolvedDurationS != null) {
    p.duration = out.resolvedDurationS;
    p.segments[0] = { ...p.segments[0], end: out.resolvedDurationS, durationParam: out.resolvedDurationS };
    const est = estimateH3({ resolution: p.resolution, outputSeconds: out.resolvedDurationS, inputVideoSeconds: 0, referenceImages: p.referenceImages.length, audioReferences: 1 });
    try {
      reserveCurrentPrice(job.id, p, est, true, `Voice landed (${out.audioDurationS!.toFixed(1)} s) → duration ${out.resolvedDurationS}s, re-priced $${est.totalUsd.toFixed(2)}`);
    } catch (e) {
      if (!(e instanceof PlanError || e instanceof BudgetError)) throw e;
      failBeforeSubmit(job, (e as Error).message);
      return false;
    }
  } else {
    patchJob(job.id, { params: p }, `Voice landed (${out.audioDurationS!.toFixed(1)} s); frozen explicit duration kept`);
  }
  createJobProvenance({
    jobId: job.id,
    operation: operationForJob(job.id, job.kind),
    motionPreset: rec.motionPreset,
    characterId: rec.characterId,
    lookRevisionId: rec.lookRevisionId,
    frozenSlot: rec.frozenSlot ?? null,
    compilerVersion: out.manifest!.compiler.version,
    manifest: out.manifest!,
    rateSnapshot: MINIMAX_H3_RATE_V1,
    routeDecision: {
      route: "motion-template",
      templateRequest: rec.request,
      provisionalManifestSha256: out.provisionalManifestSha256,
      voiceResolvedFrom: p.audioReference?.jobId ?? null,
      resolvedDurationS: out.resolvedDurationS,
      // I08 advice/choice frozen at admission; never recomputed from mutable state at dispatch.
      resolution: rec.resolution ?? (p as unknown as { frozenResolution?: Record<string, unknown> | null }).frozenResolution ?? null,
    },
  });
  return true;
}

/** A never-submitted job fails definitely: $0 ledger entry, reservation and operation released once. */
function failBeforeSubmit(job: Job, message: string): void {
  atomicWrite(() => {
    if (!isKnownNeverSubmitted(job.id)) {
      patchJob(job.id, { status: "failed", error: `${message} Prior submission outcome may be billable; reservation held for reconciliation.`, completedAt: Date.now() }, "Blocked; prior submission requires reconciliation");
      return;
    }
    const failed = patchJob(job.id, { status: "failed", error: message, completedAt: Date.now(), actualUsd: 0, actual: { ...job.estimate, totalUsd: 0, lines: [], basis: "Never submitted — not billed." } }, "Blocked before submission");
    recordSpend(failed, 0, null, "Never submitted — not billed.", { evidenceState: "confirmed_zero" });
    releaseReservationIfOpen(job.id, "Never submitted — not billed");
    releaseOperationForJob(job.id, "Never submitted — not billed");
  });
}

/** Persist (or re-assert) one attempt row in the submitting state before a paid request. */
function beginAttempt(jobId: string, segmentIndex: number, operation: JobOperation, manifestSha: string | null, attemptIndex: 1 | 2 = 1): void {
  const existing = getProviderTaskCosts(jobId).find((c) => c.segmentIndex === segmentIndex && c.attemptIndex === attemptIndex);
  if (existing) advanceProviderTaskCost(jobId, segmentIndex, attemptIndex, { state: "submitting", inputManifestSha256: manifestSha, submittedAt: Date.now() });
  else recordProviderTaskCost({ jobId, segmentIndex, attemptIndex, operation, state: "submitting", inputManifestSha256: manifestSha, submittedAt: Date.now() });
}

/**
 * Resume from the per-attempt audit before sending anything after a crash/restart:
 * an accepted attempt id is adopted (so the task is polled, never resubmitted), and an
 * in-flight/unknown attempt without a task id holds the reservation instead of retrying.
 */
function recoverSegmentAttempts(job: Job, p: H3Params): void {
  const rows = getProviderTaskCosts(job.id);
  for (const seg of p.segments) {
    if (seg.taskId) continue;
    const attempts = rows.filter((c) => c.segmentIndex === seg.index + 1).sort((a, b) => a.attemptIndex - b.attemptIndex);
    const accepted = [...attempts].reverse().find((c) => !!c.providerTaskId);
    if (accepted) {
      seg.taskId = accepted.providerTaskId!;
      seg.attemptIndex = accepted.attemptIndex === 2 ? 2 : 1;
      seg.status = "submitted";
      seg.error = undefined;
      seg.outcome = undefined;
      continue;
    }
    const ambiguous = attempts.find((c) => c.state === "submitting" || c.state === "unknown");
    if (ambiguous) {
      seg.outcome = "unknown";
      seg.status = "submit_failed";
      seg.error = "A previous paid attempt may have reached MiniMax without a recorded task id; outcome unknown. Not retried automatically — reconcile the provider task history.";
    }
  }
}

/**
 * Runner-side current parent/eligibility guard before a NEW paid regeneration attempt.
 * It re-reads the authoritative parent and evaluates the upgrade job's SAVED immutable
 * manifest/raw snapshots. It never re-snapshots current look/source files and never touches
 * an accepted task binding. `requireFallback` is used immediately before a base_video send
 * after a documented source-task refusal.
 */
async function currentRegenerationParent(job: Job, p: H3Params, requireFallback = false): Promise<Job> {
  const parentId = p.parentJobId;
  if (!parentId) throw new RegenerationUnavailableError("2K regeneration unavailable: the upgrade has no parent job.", { parentJobId: "", issues: [{ code: "PARENT_MISSING", message: "No parent job id." }] });
  const parent = getJob(parentId);
  if (!parent) throw new RegenerationUnavailableError(`2K regeneration unavailable: parent job ${parentId} is missing.`, { parentJobId: parentId, issues: [{ code: "PARENT_MISSING", message: "Parent job is missing." }] });
  const saved = savedUpscaleContext(parent, getJobProvenance(job.id));
  const eligibility = await evaluateUpscaleEligibility(parent, saved);
  const fallbackBlocked = requireFallback && !eligibility.fallback.available;
  if (!eligibility.eligible || fallbackBlocked) {
    const issues = fallbackBlocked ? eligibility.fallback.issues : eligibility.issues;
    const detail = requireFallback ? eligibility.fallback.reason : eligibility.issues.map((i) => i.message).join(" ");
    throw new RegenerationUnavailableError(
      `2K regeneration unavailable for this source${requireFallback ? " (base_video fallback)" : ""}: ${detail}`,
      { parentJobId: parentId, issues, sourceTask: eligibility.sourceTask, fallback: eligibility.fallback },
    );
  }
  return parent;
}

async function submit(job: Job, ctx: { extend: () => void }): Promise<void> {
  let p = job.params as H3Params;
  const dir = jobDir(job.id);

  // Upscale jobs freeze their manifest at dispatch (admission stays synchronous): the parent's
  // frozen inputs plus its raw 768P segment outputs become the immutable upgrade manifest,
  // strictly before the first provider request.
  if (p.mode === "upscale" && !getJobProvenance(job.id)) {
    const parent = getJob(p.parentJobId!);
    if (!parent) throw new Error(`Upgrade parent job ${p.parentJobId} is missing.`);
    const frozen = await freezeUpscaleInputs(parent);
    ctx.extend();
    const manifest = frozen.manifest;
    createJobProvenance({
      jobId: job.id,
      parentJobId: parent.id,
      operation: "regenerate",
      // Keep the parent's captured slot snapshot on the deferred upgrade provenance too.
      frozenSlot: ((parent.params as Record<string, unknown> | null)?.slotFrozenSlot as Record<string, unknown> | undefined) ?? getJobProvenance(parent.id)?.frozenSlot ?? null,
      compilerVersion: manifest.compiler.version,
      manifest,
      rateSnapshot: MINIMAX_H3_RATE_V1,
      routeDecision: {
        route: "regenerate-2k",
        parentJobId: parent.id,
        sourceInputsReplayable: frozen.sourceInputsReplayable,
        sourceInputsReason: frozen.sourceInputsReason,
      },
    });
  }

  // Late-bind the voice take (job created while the voice was still generating), freeze its
  // bytes, resolve the exact duration and finalize the manifest — all before any paid request.
  // A worker can stop after saving the resolved auto-duration and audio path but before
  // writing provenance. Resume that raw finalization from the provisional record too.
  const resumeRawFinalization = !p.motionTemplate && !!p.provisionalManifest && !getJobProvenance(job.id);
  const recoveringRawFinalization = resumeRawFinalization && !!p.audioPath;
  if (p.audioReference && (!p.audioPath || resumeRawFinalization)) {
    let a;
    try {
      a = recoveringRawFinalization
        ? { path: p.audioPath!, durationS: (await probe(p.audioPath!)).durationS, dependsOn: null, preparation: p.audioPreparation ?? null }
        : await resolveAudio(p.audioReference, { allowOverlong: p.mode === "recast" });
      ctx.extend();
    } catch (e) {
      if (e instanceof LeaseLostError) throw e;
      ctx.extend();
      if (e instanceof PlanError) {
        if (e.code === "AUDIO_DURATION_CONFLICT")
          return failBeforeSubmit(job, `AUDIO_DURATION_CONFLICT — ${e.message} Speech is never truncated.`);
        return failBeforeSubmit(job, `INVALID_INPUT — ${e.message}`);
      }
      throw e;
    }
    if (!a.path) throw new Error("Voice take isn't ready.");
    if (p.motionTemplate) {
      // I03: motion-template jobs finalize from their frozen record (below) and never take
      // the raw lane’s wider clipping grace or chars-based duration estimate.
      if (!(await finalizeMotionTemplate(job, p, { path: a.path!, durationS: a.durationS, preparation: a.preparation }, ctx))) return;
      ctx.extend();
      job = getJob(job.id)!;
    } else if (p.mode !== "recast" && p.mode !== "upscale") {
      if (a.durationS != null && audioExceedsReferenceLimit(a.durationS)) {
        // §3.1: never clip speech — a too-long line blocks the video instead.
        return failBeforeSubmit(job, `AUDIO_DURATION_CONFLICT — the voice line is ${a.durationS.toFixed(1)} s; H3 reference audio is capped at 15 s. Shorten the line before generating the video.`);
      }
      if (typeof p.duration === "number" && a.durationS != null && p.duration + 0.001 < a.durationS) {
        return failBeforeSubmit(job, `AUDIO_DURATION_CONFLICT — duration ${p.duration}s is shorter than the ${a.durationS.toFixed(1)} s voice line; H3 would cut the speech. Lengthen the duration or shorten the line.`);
      }
    }
    p.audioPath = (await snapshotAsset(a.path)).path;
    ctx.extend();
    p.audioPreparation = a.preparation;
    let resolvedDuration: number | null = recoveringRawFinalization && p.mode !== "recast"
      && p.provisionalManifest?.manifest.request.durationS == null && typeof p.duration === "number" ? p.duration : null;
    if (resolvedDuration != null) {
      // Recompute the price and reservation together after interrupted finalization.
      try { await reserveCurrentReviewedVideoPrice(job.id, p, ctx, false); } catch (e) {
        if (!(e instanceof PlanError || e instanceof BudgetError)) throw e;
        return failBeforeSubmit(job, (e as Error).message);
      }
    }
    if (!p.motionTemplate && p.mode !== "recast" && p.mode !== "upscale" && p.duration === "auto" && a.durationS) {
      const d = audioMatchedDuration(a.durationS);
      resolvedDuration = d;
      p.segments[0] = { ...p.segments[0], end: d, durationParam: d };
      const videoClips: number[] = [];
      for (const v of p.referenceVideos) {
        videoClips.push((await probe(v)).durationS ?? 0);
        ctx.extend();
      }
      const imgs = imageCountOfParams(p);
      const est = estimateH3({ resolution: p.resolution, outputSeconds: d, inputVideoClips: videoClips, referenceImages: imgs, audioReferences: 1 });
      try {
        reserveCurrentPrice(job.id, p, est, true, `Voice landed (${a.durationS.toFixed(1)} s) → duration ${d}s, re-priced ${est.totalUsd.toFixed(2)}`);
      } catch (e) {
        if (!(e instanceof PlanError || e instanceof BudgetError)) throw e;
        return failBeforeSubmit(job, (e as Error).message);
      }
      job = getJob(job.id)!;
    }
    // Finalize the manifest now that the audio is resolved, linking the provisional hash (§5).
    if (!getJobProvenance(job.id)) {
      const provisional = p.provisionalManifest ?? null;
      // The voice may arrive long after admission; verify the earlier inputs before re-freezing.
      if (provisional) await remapFrozenJobInputs(job, p);
      const frozen = await freezeH3Inputs(p, {});
      ctx.extend();
      let manifest = frozen.manifest!;
      if (resolvedDuration != null) manifest = { ...manifest, request: { ...manifest.request, durationS: resolvedDuration } };
      // The provisional manifest contains the look captured at admission, while the new
      // manifest contains the now-resolved audio and prepared inputs. Never reread the look.
      const look = provisional?.manifest.look ?? null;
      if (look) {
        const expected = p.mode === "recast" ? look.assets.slice(0, 4) : look.assets;
        const actual = manifest.media.filter((entry) => entry.kind === "image" && entry.role === "reference_image");
        if (actual.length !== expected.length || actual.some((entry, i) => entry.sha256 !== expected[i].assetSha256)) {
          throw new PlanError("Frozen look references do not match the ordered images in the request.");
        }
        manifest = { ...manifest, character: provisional!.manifest.character, look };
      }
      createJobProvenance({
        jobId: job.id,
        operation: operationForJob(job.id, job.kind),
        characterId: look?.characterId ?? null,
        lookRevisionId: look?.lookRevisionId ?? null,
        // The slot snapshot captured at admission rides the deferred provenance (raw Custom
        // runs pending their voice); it is read from the job's own frozen params, never the
        // current slot.
        frozenSlot: (p as unknown as { slotFrozenSlot?: Record<string, unknown> | null }).slotFrozenSlot ?? null,
        compilerVersion: manifest.compiler.version,
        manifest,
        rateSnapshot: MINIMAX_H3_RATE_V1,
        routeDecision: {
          route: p.mode === "recast" ? "raw-recast" : "raw-generate",
          provisionalManifestSha256: provisional?.manifestSha256 ?? null,
          voiceResolvedFrom: p.audioReference?.jobId ?? null,
          resolvedDurationS: resolvedDuration,
          // I08: the advisory choice/advice frozen at admission rides along with the deferred
          // provenance created at dispatch, before the first paid request.
          resolution: (p as unknown as { frozenResolution?: Record<string, unknown> | null }).frozenResolution ?? null,
        },
      });
      job = getJob(job.id)!;
    }
  }

  // Recheck current rates after recovery or deferred finalization and before any paid send.
  // Accepted or uncertain attempts must still be recovered and polled; the per-segment
  // check below blocks only new sends without discarding already accepted work.
  if (isKnownNeverSubmitted(job.id)) {
    try { await reserveCurrentReviewedVideoPrice(job.id, p, ctx); } catch (e) {
      if (!(e instanceof PlanError || e instanceof BudgetError)) throw e;
      return failBeforeSubmit(job, (e as Error).message);
    }
  }

  // I07C: validate the exact frozen provider-bound bytes (or the legacy prepared paths for
  // jobs without a segment record) immediately before any paid create.
  const beforeSubmitManifest = getJobProvenance(job.id)?.manifest.manifest ?? null;
  await validatePreparedInputs(p, beforeSubmitManifest, ctx);
  ctx.extend();
  recoverSegmentAttempts(job, p);

  job = patchJob(job.id, { status: "submitting", params: p }, "Submitting to MiniMax-H3");
  let parent = p.mode === "upscale" ? getJob(p.parentJobId!) : null;
  const operation = operationForJob(job.id, job.kind);
  const manifestSha = getJobProvenance(job.id)?.manifestSha256 ?? null;
  let submitted = 0;
  let pendingFailure: { segmentIndex: number; attemptIndex: number; outcome: "unknown" | "rejected" } | null = null;
  for (const seg of p.segments) {
    if (seg.taskId || seg.status !== "pending") {
      if (seg.taskId) submitted++;
      continue;
    }
    ctx.extend();
    const segmentIndex = seg.index + 1;
    const attempts = getProviderTaskCosts(job.id).filter((c) => c.segmentIndex === segmentIndex);
    const attempt1 = attempts.find((c) => c.attemptIndex === 1);
    const attempt2 = attempts.find((c) => c.attemptIndex === 2);

    // Never resend an attempt whose outcome is unknown, and never overwrite a rejected
    // audit row. Recovery already adopted any recorded accepted task id.
    if (attempt1?.state === "unknown" || (attempt1?.state === "submitting" && !attempt1.providerTaskId)) {
      seg.outcome = "unknown";
      seg.status = "submit_failed";
      seg.error = "A previous paid regeneration attempt may have reached MiniMax without a recorded task id; outcome unknown. Not retried automatically.";
      break;
    }
    if (attempt2?.state === "unknown" || (attempt2?.state === "submitting" && !attempt2.providerTaskId)) {
      seg.outcome = "unknown";
      seg.status = "submit_failed";
      seg.error = "The base_video fallback attempt may have reached MiniMax without a recorded task id; outcome unknown. Not retried automatically.";
      break;
    }

    const sourceRejected = attempt1?.state === "rejected" && attempt1.evidence === "confirmed_zero";
    if (attempt2?.state === "rejected") {
      seg.status = "submit_failed";
      seg.error = "The base_video fallback attempt was definitively rejected; no further automatic attempt is made.";
      break;
    }
    if (sourceRejected && !seg.sourceTaskRefusal) {
      seg.status = "submit_failed";
      seg.error = "A previous source-task attempt was rejected before its refusal class could be recorded; retry Upgrade explicitly so the documented fallback rule can be evaluated again.";
      break;
    }

    // Re-read the parent and the saved exact-input/raw eligibility immediately before a NEW
    // paid regeneration attempt. A preview killed after admission must not reach MiniMax.
    if (p.mode === "upscale") {
      try {
        parent = await currentRegenerationParent(job, p);
        ctx.extend();
      } catch (e) {
        if (e instanceof LeaseLostError) throw e;
        ctx.extend();
        seg.status = "submit_failed";
        seg.error = (e as Error).message;
        for (const s of p.segments) {
          if (s.status === "pending") {
            s.status = "cancelled";
            s.error = "Not submitted: the parent take is no longer eligible for 2K regeneration.";
          }
        }
        job = saveParams(job, p, {}, `Segment ${segmentIndex} blocked before a paid regeneration attempt: ${seg.error}`);
        break;
      }
    }

    const attemptIndex: 1 | 2 = sourceRejected || attempt2 ? 2 : 1;
    // §5.1: persist the attempt as submitting BEFORE the paid request.
    beginAttempt(job.id, segmentIndex, operation, manifestSha, attemptIndex);
    seg.attemptIndex = attemptIndex;
    try {
      // §4.1/§9: the identity persisted at admission must still match Settings before any
      // paid send (pure text, content and source_task variants alike). A legacy job without
      // identity fails closed here; accepted segments were skipped above and stay untouched.
      const generation = assertJobConnection(job.provider, p);
      if (p.mode === "upscale") {
        const pseg = (parent!.params as H3Params).segments[seg.index];
        if (attemptIndex === 1) {
          if (!pseg?.taskId) throw new Error(`Parent segment ${seg.index + 1} has no finished 768P task.`);
          try {
            ctx.extend();
            seg.taskId = await mm.createRegeneration({ model: mm.H3_MODEL, source_task_id: pseg.taskId, resolution: "2K" }, { expectedGeneration: generation });
            ctx.extend();
            seg.regenMode = "source_task";
          } catch (e) {
            if (e instanceof LeaseLostError) throw e;
            ctx.extend();
            const refusal = classifySourceTaskRefusal(e, parent!.submittedAt ?? parent!.createdAt);
            if (!refusal.fallbackAllowed) throw e;
            // Persist the refusal classification BEFORE the fallback attempt so a restart can
            // never resend the refused source-task call or lose the documented reason.
            seg.sourceTaskRefusal = refusal.kind;
            job = saveParams(job, p, {}, `Source-task refusal (${refusal.kind}); preparing exact base_video fallback`);
            advanceProviderTaskCost(job.id, segmentIndex, 1, { state: "rejected", evidence: "confirmed_zero", reconciledAt: Date.now() });
            log("info", "h3", `regeneration by source_task_id refused (${refusal.reason}); using base_video mode`);
            const content = await fallbackRegenerationContent(parent!, segmentIndex, (file) => mediaUrl(file, generation, ctx));
            ctx.extend();
            parent = await currentRegenerationParent(job, p, true);
            ctx.extend();
            seg.attemptIndex = 2;
            beginAttempt(job.id, segmentIndex, operation, manifestSha, 2);
            ctx.extend();
            seg.taskId = await mm.createRegeneration({ model: mm.H3_MODEL, content, resolution: "2K" }, { expectedGeneration: generation });
            ctx.extend();
            seg.regenMode = "base_video";
          }
        } else {
          // The source-task refusal is already recorded; go straight to the exact fallback.
          const content = await fallbackRegenerationContent(parent!, segmentIndex, (file) => mediaUrl(file, generation, ctx));
          ctx.extend();
          parent = await currentRegenerationParent(job, p, true);
          ctx.extend();
          seg.taskId = await mm.createRegeneration({ model: mm.H3_MODEL, content, resolution: "2K" }, { expectedGeneration: generation });
          ctx.extend();
          seg.regenMode = "base_video";
        }
      } else {
        const content = await segmentContent(job, p, seg, dir, generation, ctx);
        ctx.extend();
        const body: mm.H3CreateBody = { model: mm.H3_MODEL, content, resolution: p.resolution, duration: seg.durationParam };
        if (p.ratio && (p.mode === "t2va" || p.ratio !== "adaptive")) body.ratio = p.ratio;
        const encoded = JSON.stringify(body);
        if (encoded.length > 64_000_000)
          throw new PlanError(`Encoded request body is ${(encoded.length / 1e6).toFixed(1)} MB; MiniMax caps request bodies at 64 MB. Use smaller reference media.`);
        // Upload/preparation may have yielded since the last check; enforce the reviewed
        // amount again at the paid boundary, using the current rate card.
        await reserveCurrentReviewedVideoPrice(job.id, p, ctx);
        ctx.extend();
        seg.taskId = await mm.createVideoTask(body, { expectedGeneration: generation });
        ctx.extend();
      }
      // §5.1: persist acceptance (task id) immediately after the response, before advancing.
      const acceptedAttempt = seg.attemptIndex ?? 1;
      advanceProviderTaskCost(job.id, segmentIndex, acceptedAttempt, { state: "accepted", providerTaskId: seg.taskId, submittedAt: Date.now() });
      seg.status = "submitted";
      submitted++;
      job = saveParams(job, p, {}, `Segment ${segmentIndex}/${p.segments.length} accepted: task ${seg.taskId}`);
    } catch (e) {
      if (e instanceof LeaseLostError) throw e;
      ctx.extend();
      if (seg.taskId) {
        // The provider definitely accepted; a local persistence/label error must never be
        // reclassified as a rejection or invite a second paid attempt.
        const acceptedAttempt = seg.attemptIndex ?? 1;
        try {
          advanceProviderTaskCost(job.id, segmentIndex, acceptedAttempt, { state: "accepted", providerTaskId: seg.taskId, submittedAt: Date.now() });
        } catch {
          /* the accepted task id is still in this segment record */
        }
        seg.status = "submitted";
        submitted++;
        continue;
      }
      const outcome = classifyCreateFailure(e);
      const failedAttempt = seg.attemptIndex ?? attemptIndex;
      // I02 recovery gate (root 2de884f): definite pre-acceptance rejections land as
      // rejected + confirmed_zero (reconciled); unknown outcomes stay unknown on both axes.
      seg.status = "submit_failed";
      // A definite rejection means the task was not accepted. Network/timeout/uncertain-5xx
      // outcomes are unknown (MiniMax may have accepted and billed them) — §5.1 holds funds there.
      seg.error =
        outcome === "unknown"
          ? `Submission outcome unknown (${(e as Error).message}) — check the MiniMax console before rerolling.`
          : (e as Error).message;
      if (outcome === "unknown") seg.outcome = "unknown";
      pendingFailure = { segmentIndex, attemptIndex: failedAttempt, outcome };
      // Don't submit later segments once one failed to submit; already-accepted ones finish (they bill).
      for (const s of p.segments)
        if (s.status === "pending")
          (s.status = "cancelled"), (s.error = `Not submitted: an earlier segment ${outcome === "unknown" ? "has an unknown submission outcome" : "was rejected"}.`);
      break;
    }
  }
  const saveFailureEvidence = () => {
    if (!pendingFailure) return;
    const { segmentIndex, attemptIndex, outcome } = pendingFailure;
    advanceProviderTaskCost(job.id, segmentIndex, attemptIndex,
      outcome === "unknown" ? { state: "unknown", evidence: "unknown" } : { state: "rejected", evidence: "confirmed_zero", reconciledAt: Date.now() });
  };
  if (!submitted) {
    const err = p.segments.find((s) => s.error)?.error ?? "Nothing was submitted.";
    atomicWrite(() => {
      saveFailureEvidence();
      if (p.segments.some((s) => s.outcome === "unknown") || !isKnownNeverSubmitted(job.id)) {
        // A possibly billable attempt holds the reservation and is never resubmitted.
        saveParams(job, p, { status: "failed", error: `SUBMISSION_UNKNOWN — ${err}`, completedAt: Date.now() }, "Submission outcome unknown; budget reservation held");
        return;
      }
      const failed = saveParams(job, p, { status: "failed", error: err, completedAt: Date.now(), actualUsd: 0, actual: { ...job.estimate, totalUsd: 0, lines: [], basis: "Rejected before acceptance — not billed." } });
      recordSpend(failed, 0, null, "Rejected before acceptance — not billed.", { evidenceState: "confirmed_zero" });
      releaseReservationIfOpen(job.id, "Rejected before acceptance — not billed");
      releaseOperationForJob(job.id, "Rejected before acceptance — not billed");
    });
    return;
  }
  atomicWrite(() => {
    saveFailureEvidence();
    saveParams(job, p, { status: "submitted", submittedAt: Date.now(), nextRunAt: Date.now() + (FAST ? 200 : 10_000) });
  });
}

// Tests set H3_STUDIO_FAST_POLL=1 to poll the (mocked) API every 200 ms.
const FAST = process.env.H3_STUDIO_FAST_POLL === "1";

function backoffMs(job: Job): number {
  if (FAST) return 200;
  const age = Date.now() - (job.submittedAt ?? Date.now());
  return age < 120_000 ? 10_000 : age < 600_000 ? 20_000 : 30_000; // docs suggest polling every 10 s
}

async function poll(job: Job, ctx: { extend: () => void }): Promise<void> {
  const p = job.params as H3Params;
  const dir = jobDir(job.id);
  let changed = false;
  for (const seg of p.segments) {
    if (!seg.taskId || (TERMINAL.has(seg.status) && (seg.status !== "succeeded" || seg.output))) continue;
    ctx.extend();
    const t = await mm.queryTask(seg.taskId);
    ctx.extend();
    if (t.status !== seg.status) changed = true;
    seg.status = t.status;
    if (t.usage && Object.keys(t.usage).length) seg.usage = t.usage;
    if (t.status === "failed" || t.status === "cancelled") seg.error = t.error ? `${t.error.code}: ${t.error.message}` : t.status;
    if (t.status === "succeeded" && !seg.output) {
      if (!t.content?.url) throw new Error(`Task ${seg.taskId} succeeded without content.url`);
      const out = path.join(dir, `${p.mode === "upscale" ? "2k_" : ""}seg${seg.index + 1}.mp4`);
      const temporary = path.join(dir, `.download-${randomUUID()}.mp4`);
      try {
        await mm.downloadTo(t.content.url, temporary);
        ctx.extend();
        fs.renameSync(temporary, out);
      } finally {
        fs.rmSync(temporary, { force: true });
        fs.rmSync(`${temporary}.part`, { force: true });
      }
      seg.output = out;
      // I07C: snapshot the provider's raw bytes immediately, before trim/stitch/delivery.
      // This managed copy (not take.mp4) is the only later base_video source.
      try {
        seg.rawOutputMedia = await snapshotRawProviderOutput(out);
        ctx.extend();
      } catch (e) {
        if (e instanceof LeaseLostError || e instanceof WorkloadError) throw e;
        ctx.extend();
        seg.rawOutputMedia = undefined;
        log("warn", "h3", `Raw output for segment ${seg.index + 1} could not be snapshotted: ${(e as Error).message}`);
      }
      changed = true;
      saveParams(job, p, {}, `Segment ${seg.index + 1} raw output downloaded${seg.rawOutputMedia ? ` (sha256 ${seg.rawOutputMedia.sha256.slice(0, 12)}…)` : ""}`);
    }
  }
  const all = p.segments.filter((s) => s.taskId || s.status !== "cancelled");
  const done = all.every((s) => TERMINAL.has(s.status) && (s.status !== "succeeded" || s.output));
  if (!done) {
    const running = p.segments.some((s) => s.status === "running");
    saveParams(job, p, { status: running ? "processing" : job.status === "processing" ? "processing" : "submitted", nextRunAt: Date.now() + backoffMs(job) }, changed ? `Segments: ${p.segments.map((s) => s.status).join(", ")}` : undefined);
    return;
  }
  if (p.segments.every((s) => s.status === "succeeded")) {
    saveParams(getJob(job.id)!, p, { status: "downloading" }, "All segments finished — assembling take");
    await assemble(getJob(job.id)!, ctx);
  } else {
    const errs = p.segments.filter((s) => s.error).map((s) => `seg ${s.index + 1}: ${s.error}`);
    settle(getJob(job.id)!, p);
    saveParams(getJob(job.id)!, p, { status: "failed", error: errs.join(" | ") || "A segment failed.", completedAt: Date.now() });
  }
}

// ---------------------------------------------------------------- settlement (§8.1/§5.1)

type SegmentUsageEvidence = {
  outputSeconds: number | null;
  inputVideoSeconds: number | null;
  imageCount: number | null;
  baseVideoSeconds: number | null;
};

function reportedUsageOf(s: H3Segment): SegmentUsageEvidence {
  const u = s.usage ?? {};
  return {
    outputSeconds: typeof u.output_seconds === "number" ? u.output_seconds : null,
    inputVideoSeconds: typeof u.input_seconds === "number" ? u.input_seconds : null,
    imageCount: typeof u.input_image_count === "number" ? u.input_image_count : null,
    baseVideoSeconds: null,
  };
}

function settlementOperationOf(job: Job, p: H3Params): "generate" | "recast" | "reroll" | "regenerate" {
  if (p.mode === "upscale") return "regenerate";
  const op = operationForJob(job.id, job.kind);
  return op === "regenerate" || op === "recast" || op === "reroll" ? op : "generate";
}

/**
 * Exact prepared facts for one runtime segment. The manifest segment index is 1-based
 * (H3Segment.index is 0-based); a create job reads its own frozen manifest and an upscale
 * job reads the parent's. Returns null only for legacy records without prepared media.
 */
function preparedFactsFor(p: H3Params, s: H3Segment, ownManifest: SubmissionManifest | null, parentManifest: SubmissionManifest | null): FrozenSegmentQuoteFacts | null {
  return frozenSegmentFacts(p.mode === "upscale" ? parentManifest : ownManifest, s.index + 1);
}

/** Original input-video clips that a task re-sends (never the base_video payload). */
function originalClipsForTask(p: H3Params, s: H3Segment, jobId: string, parentJobId: string | null, facts: FrozenSegmentQuoteFacts | null): number[] {
  if (facts) return facts.videoClips;
  if (p.mode === "upscale") {
    const parent = parentJobId ? getJob(parentJobId) : null;
    const parentP = parent?.params as H3Params | undefined;
    if (!parentP) return [];
    if (parentP.mode === "recast") return [Math.max(0, s.end - s.start)];
    return manifestReferenceVideoDurations(parentJobId!);
  }
  if (p.mode === "recast") return [Math.max(0, s.end - s.start)];
  return manifestReferenceVideoDurations(jobId);
}

function requestedClipsForTask(
  p: H3Params,
  s: H3Segment,
  jobId: string,
  parentJobId: string | null,
  reported: number | null,
  facts: FrozenSegmentQuoteFacts | null,
): number[] {
  if (reported != null) return [reported];
  const clips = originalClipsForTask(p, s, jobId, parentJobId, facts);
  if (clips.length) return clips;
  if (p.mode === "upscale") {
    // Legacy parent without frozen probe metadata: fall back to the parent's reported input.
    const parentP = parentJobId ? (getJob(parentJobId)?.params as H3Params | undefined) : undefined;
    const reportedParent = parentP?.segments[s.index]?.usage?.input_seconds;
    if (typeof reportedParent === "number") return [reportedParent];
  }
  return [];
}

/**
 * Settle one logical job (§5.1/§8.1): provider usage is priced exactly once with the JOB's saved
 * rate snapshot, confirmed portions go to the one ledger row, unresolved portions stay reserved,
 * and repeated poll/assembly/restart calls upsert the same numbers. Nothing is ever fabricated as
 * $0 for an unknown outcome, and the base_video payload is never added to V.
 */
function settle(job: Job, p: H3Params): void {
  const rateSnapshot = rateSnapshotFromParams(job.params as Record<string, unknown>, "minimax") as MiniMaxRateSnapshot;
  const capturedRates = hasCapturedRateSnapshot(job.params as Record<string, unknown>, "minimax");
  const operation = settlementOperationOf(job, p);
  const imageCount = imageCountOfParams(p);
  const parentJobId = p.mode === "upscale" ? (p.parentJobId ?? null) : null;
  const parentParams = parentJobId ? (getJob(parentJobId)?.params as H3Params | undefined) : undefined;
  const ownManifest = getJobProvenance(job.id)?.manifest.manifest ?? null;
  const parentManifest = parentJobId ? (getJobProvenance(parentJobId)?.manifest.manifest ?? null) : null;
  const factsBySegment = new Map<number, FrozenSegmentQuoteFacts | null>();
  const factsFor = (s: H3Segment) => {
    if (!factsBySegment.has(s.index)) factsBySegment.set(s.index, preparedFactsFor(p, s, ownManifest, parentManifest));
    return factsBySegment.get(s.index)!;
  };
  const regenerationRoute = p.mode === "upscale"
    ? (p.segments.find((s) => s.regenMode)?.regenMode === "base_video" ? "base_video" as const : p.segments.some((s) => s.regenMode === "source_task") ? "source_task_id" as const : null)
    : null;
  const notes: string[] = [];

  const tasks: MiniMaxSettlementTask[] = p.segments.map((s) => {
    const reported = reportedUsageOf(s);
    const parentSeg = parentParams?.segments[s.index];
    const parentReported = parentSeg ? reportedUsageOf(parentSeg) : null;
    const facts = factsFor(s);
    const requestedClips = requestedClipsForTask(p, s, job.id, parentJobId, reported.inputVideoSeconds, facts);
    const requestedInputSeconds = requestedClips.length ? requestedClips.reduce((a, c) => a + c, 0) : facts?.videoSeconds ?? null;
    const requestedImages = parentReported?.imageCount ?? facts?.imageCount ?? imageCount;
    const baseVideoSeconds = p.mode === "upscale" ? (parentSeg?.durationParam ?? s.durationParam) : null;
    if (p.mode === "upscale" && reported.outputSeconds == null) {
      notes.push("Regeneration usage reported no seconds; the request-priced portion stays provisional.");
    } else if (p.mode !== "upscale" && s.status === "succeeded" && reported.outputSeconds == null) {
      notes.push("MiniMax returned no usage seconds; priced from the requested duration.");
    }
    return {
      segmentIndex: s.index,
      resolution: p.mode === "upscale" ? "2K" : p.resolution,
      requestedOutputSeconds: s.durationParam,
      requestedInputVideoSeconds: requestedInputSeconds ?? undefined,
      requestedImageCount: requestedImages,
      usage:
        s.status === "succeeded"
          ? {
              outputSeconds: reported.outputSeconds,
              inputVideoSeconds: reported.inputVideoSeconds,
              imageCount: reported.imageCount,
              baseVideoSeconds: baseVideoSeconds ?? null,
            }
          : null,
      rawUsage: s.usage ?? null,
    };
  });

  const result: MiniMaxSettlementResult = settleMiniMax({
    rateSnapshot,
    operation,
    regenerationRoute: regenerationRoute ?? undefined,
    tasks,
  });

  // Request-priced lines for unresolved/never-accepted segments: displayed explicitly and held
  // as reserved exposure, never labeled confirmed spend or a provider invoice.
  const unresolvedSegments = new Set(result.unresolvedSegments);
  const estimateSegments: H3QuoteSegment[] = p.segments
    .filter((s) => unresolvedSegments.has(s.index) && (s.status !== "succeeded" ? !!s.taskId || s.outcome === "unknown" : true))
    .map((s) => {
      const reported = reportedUsageOf(s);
      const facts = factsFor(s);
      const requestedClips = requestedClipsForTask(p, s, job.id, parentJobId, reported.inputVideoSeconds, facts);
      return {
        segmentIndex: s.index,
        outputSeconds: s.durationParam,
        imageCount: facts?.imageCount ?? imageCountOfParams(parentParams ?? p),
        originalInputVideoClipsSeconds: requestedClips,
        baseVideoSeconds: p.mode === "upscale" ? (parentParams?.segments[s.index]?.durationParam ?? s.durationParam) : undefined,
      };
    });
  // Segments that were definitely rejected before acceptance resolve at a known $0, so they do
  // not stay reserved; accepted-then-failed / unknown ones do.
  const reservedSegments = estimateSegments.filter((seg) => {
    const s = p.segments.find((x) => x.index === seg.segmentIndex)!;
    return s.status === "succeeded" || !!s.taskId || s.outcome === "unknown";
  });
  let reserveQuote: MiniMaxQuoteResult | null = null;
  if (reservedSegments.length) {
    reserveQuote = quoteH3Segments(reservedSegments, operation === "regenerate" ? "2K" : p.resolution, operation, {
      rateSnapshot,
      regenerationRoute: regenerationRoute ?? undefined,
    }).quote;
  }
  const heldMicro = reserveQuote?.totalMicroUsd ?? 0;
  const confirmedMicro = result.confirmedMicroUsd ?? 0;
  const displayMicro = confirmedMicro + heldMicro;
  const displayLines: CostLine[] = [
    ...result.lines.map((l) => ({
      label: l.label,
      qty: l.quantity,
      unit: l.unit,
      rate: l.rateMicroUsd / l.rateUnitQuantity / 1_000_000,
      usd: microUsdToUsd(l.amountMicroUsd),
    })),
    ...(reserveQuote?.lines.map((l) => ({
      label: `${l.label} (request estimate)`,
      qty: l.quantity,
      unit: l.unit,
      rate: l.rateMicroUsd / l.rateUnitQuantity / 1_000_000,
      usd: microUsdToUsd(l.amountMicroUsd),
    })) ?? []),
  ];
  const confirmedSeconds = result.tasks
    .filter((t) => t.amountMicroUsd != null)
    .reduce((a, t) => a + (t.normalizedUsage.outputSeconds ?? 0) + (t.normalizedUsage.inputVideoSeconds ?? 0), 0);
  const displaySeconds = confirmedSeconds + (reserveQuote?.tasks.reduce((a, t) => a + t.billedOutputSeconds + t.billedOriginalInputSeconds, 0) ?? 0);
  const unresolvedLabel = result.unresolvedSegments.map((i) => i + 1).join(", ");
  let basis: string;
  if (confirmedMicro > 0 || result.confirmedMicroUsd != null) basis = "MiniMax-H3 rate card × MiniMax-reported usage";
  else basis = "MiniMax-H3 rate card × requested duration (provider usage not reported)";
  if (heldMicro > 0) {
    basis += confirmedMicro > 0
      ? " — confirmed portion only; unresolved segments remain reserved"
      : " — priced from the requested duration; unresolved segments remain reserved";
    basis += ` (unresolved segment(s): ${unresolvedLabel})`;
  }
  basis += `; rate ${rateSnapshot.version}${capturedRates ? "" : " (legacy job: checked card substituted)"}`;
  if (notes.length) basis += ` (${[...new Set(notes)].join(" ")})`;

  patchJob(job.id, {
    actualUsd: microUsdToUsd(displayMicro),
    actual: {
      provider: "minimax",
      totalUsd: microUsdToUsd(displayMicro),
      lines: displayLines,
      units: { kind: "seconds", value: displaySeconds },
      notes: [
        ...notes,
        ...(heldMicro > 0 ? [`Unresolved segment(s) ${unresolvedLabel}: the request-priced amount stays reserved, not confirmed.`] : []),
        `Rate version ${rateSnapshot.version}.`,
      ],
      basis,
      totalMicroUsd: displayMicro,
      rateBasis: result.basis,
      precisionPolicy: result.precisionPolicy,
      evidence: heldMicro > 0 ? (confirmedMicro > 0 ? "partial" : "request_estimate") : "usage_calculated",
      provisional: heldMicro > 0,
      findings: result.findings,
    },
  });

  const ledgerBasis = basis;
  const accounting = {
    rateVersion: rateSnapshot.version,
    evidenceState: (heldMicro > 0 ? "partial" : "usage_calculated") as "partial" | "usage_calculated",
    attribution: {
      operation,
      regenerationRoute,
      rateVersion: rateSnapshot.version,
      capturedRateSnapshot: capturedRates,
      confirmedMicroUsd: result.confirmedMicroUsd,
      reservedMicroUsd: heldMicro,
      unresolvedSegments: result.unresolvedSegments,
      findings: result.findings,
      tasks: result.tasks.map((t) => ({
        segmentIndex: t.segmentIndex,
        evidence: t.evidence,
        provisional: t.provisional,
        amountMicroUsd: t.amountMicroUsd,
        requested: t.requested,
        normalizedUsage: t.normalizedUsage,
        lines: t.lines,
      })),
    },
  };
  if (result.confirmedMicroUsd != null) {
    recordSpendMicro(getJob(job.id)!, confirmedMicro, { kind: "seconds", value: confirmedSeconds }, ledgerBasis, accounting);
  }
  if (heldMicro > 0) {
    holdReservationRemainder(job.id, heldMicro, "Unresolved segments remain reserved (unknown or missing usage)");
  } else if (result.confirmedMicroUsd != null) {
    releaseReservationIfOpen(job.id, "Settled from provider-reported usage");
  }

  // Advance the per-attempt cost rows to their terminal evidence (§5.1).
  const now = Date.now();
  const bySeg = new Map(result.tasks.map((t) => [t.segmentIndex, t]));
  for (const s of p.segments) {
    if (!getProviderTaskCosts(job.id).some((c) => c.segmentIndex === s.index + 1)) continue;
    const t = bySeg.get(s.index);
    const attemptIndex = s.attemptIndex ?? 1;
    if (t && t.evidence === "usage_calculated") {
      advanceProviderTaskCost(job.id, s.index + 1, attemptIndex, {
        state: "terminal",
        reportedUsage: s.usage ?? undefined,
        evidence: "usage",
        calculatedMicroUsd: t.amountMicroUsd ?? undefined,
        reconciledAt: now,
      });
    } else if (s.status === "succeeded") {
      advanceProviderTaskCost(job.id, s.index + 1, attemptIndex, { state: "terminal", reportedUsage: s.usage ?? undefined, evidence: "request_estimate" });
    } else if (s.outcome === "unknown") {
      advanceProviderTaskCost(job.id, s.index + 1, attemptIndex, { state: "unknown", evidence: "unknown" });
    } else if (s.taskId) {
      // Accepted then failed/cancelled with no confirmed zero: stays unknown, reservation held.
      advanceProviderTaskCost(job.id, s.index + 1, attemptIndex, { state: "terminal", evidence: "unknown" });
    } else {
      advanceProviderTaskCost(job.id, s.index + 1, attemptIndex, { state: "rejected", evidence: "confirmed_zero", reconciledAt: now });
    }
  }
}

async function assemble(job: Job, ctx: { extend: () => void }): Promise<void> {
  const p = job.params as H3Params;
  const dir = jobDir(job.id);
  const main = path.join(dir, "take.mp4");
  const temporaryMain = path.join(dir, `.take-${randomUUID()}.mp4`);
  const temporaryPoster = path.join(dir, `.poster-${randomUUID()}.jpg`);
  try {
    const segs = p.segments;
    const single = segs.length === 1;
    const needsTrim = segs.some((s) => s.trimTo != null && s.trimTo + 0.05 < s.durationParam);
    // I07C: delivery is assembled only from the verified managed raw provider outputs. A
    // missing/tampered managed raw blocks explicitly; take.mp4 is never a substitute.
    const rawFiles = new Map<number, string>();
    for (const seg of segs) {
      if (seg.rawOutputMedia) {
        rawFiles.set(seg.index, await verifiedRawOutputPath(seg.rawOutputMedia));
        ctx.extend();
      }
      else if (seg.output) rawFiles.set(seg.index, seg.output);
      else throw new PlanError(`Segment ${seg.index + 1} has no raw provider output; assembly is blocked.`);
    }
    ctx.extend();
    if (single && p.soundtrack === "h3" && !needsTrim) {
      fs.copyFileSync(rawFiles.get(segs[0].index)!, temporaryMain);
    } else {
      const audioFile = p.soundtrack === "source" ? p.sourceVideo ?? null : p.soundtrack === "voice" ? p.audioPath ?? null : null;
      let delay = 0;
      if (p.soundtrack === "voice" && p.audioPath) {
        // Line the clean voice take up with H3's re-performance of it (first segment carries the voice start).
        const { lagS, r } = await voiceLag(p.audioPath, rawFiles.get(segs[0].index)!);
        ctx.extend();
        if (r > 0.5 && lagS > 0) delay = lagS;
        patchJob(job.id, {}, `Voice aligned to H3 performance: +${Math.round(delay * 1000)} ms (envelope r=${r.toFixed(2)})`);
      }
      await stitch(segs.map((s) => ({ file: rawFiles.get(s.index)!, trimTo: s.trimTo })), p.soundtrack, audioFile, temporaryMain, delay);
      ctx.extend();
    }
    const info = await probe(temporaryMain);
    ctx.extend();
    const poster = await makePoster(temporaryMain, temporaryPoster);
    const mainHash = sha256File(temporaryMain);
    ctx.extend();
    fs.renameSync(temporaryMain, main);
    const outputs: JobOutput[] = [{ path: main, name: "take.mp4", kind: "video", mime: "video/mp4", bytes: info.bytes, durationS: info.durationS, role: "main", sha256: mainHash }];
    if (poster) {
      const posterPath = path.join(dir, "poster.jpg");
      fs.renameSync(temporaryPoster, posterPath);
      outputs.push({ path: posterPath, name: "poster.jpg", kind: "image", mime: "image/jpeg", bytes: fs.statSync(posterPath).size, durationS: null, role: "poster" });
    }
    settle(job, p);
    patchJob(job.id, { status: "succeeded", outputs, completedAt: Date.now(), error: null }, `Take ready: ${info.durationS?.toFixed(1)} s, ${info.width}×${info.height}`);
  } finally {
    fs.rmSync(temporaryMain, { force: true });
    fs.rmSync(temporaryPoster, { force: true });
  }
}

export async function advanceH3(job: Job, ctx: { extend: () => void }): Promise<void> {
  if (job.status === "queued") return submit(job, ctx);
  if (job.status === "submitted" || job.status === "processing") return withCriticalMedia(() => poll(job, ctx));
  if (job.status === "downloading") return withCriticalMedia(() => assemble(job, ctx));
}
