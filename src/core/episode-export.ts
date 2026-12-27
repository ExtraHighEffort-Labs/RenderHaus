import fs from "node:fs";
import path from "node:path";
import { runMedia } from "./media-process.js";
import { getDb } from "./db.js";
import { newId } from "./ids.js";
import { fileUrl, getJob, type Job } from "./jobs.js";
import { sha256File } from "./media.js";
import { paths } from "./paths.js";
import { getJobProvenance } from "./provenance.js";
import { resolveFrozenSlotValues } from "./frozen-slot.js";
import { storedDeliveryVariants } from "./delivery-availability.js";
import { EpisodeExportError, resolveEpisodeDeliverable } from "./episode-deliverable.js";
export { EpisodeExportError } from "./episode-deliverable.js";
export type { EpisodeExportErrorCode } from "./episode-deliverable.js";
import { jobMoneyEvidence, safeBasisText } from "./usage-analytics.js";
import {
  buildEpisodeContactSheet,
  ContactSheetError,
  type ContactSheetProvenanceNormalized,
  type ContactSheetResult,
  type ContactSheetSlotResult,
} from "./contact-sheet.js";
import type {
  ContactSheetExportDto,
  ContactSheetProvenanceDto,
  ContactSheetSlotDto,
  KeptAssetExportDto,
  KeptAssetExportItemDto,
} from "../shared/delivery-contracts.js";

// I11 Episode export service: verifies current kept selection/ownership, resolves the
// selected local deliverable (delivery variant or legacy main output), and calls the local
// contact-sheet helper or publishes a versioned kept-assets export with matching provenance.
// No provider call, no caller-supplied output path, no silent fallback to a missing file.

type EpisodeRow = { id: string; title: string; air_date: string | null };
type SlotRow = {
  id: string;
  episode_id: string;
  position: number;
  preset_id: string | null;
  script: string;
  citation: string;
  kept_job_id: string | null;
};

type Selection = {
  slot: SlotRow;
  job: Job;
  deliverable: { path: string; sha256: string; variantId: string | null };
};

function safeId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
}

function loadEpisode(id: string): { episode: EpisodeRow; slots: SlotRow[] } {
  if (!safeId(id)) throw new EpisodeExportError("EPISODE_NOT_FOUND", `No episode ${id}`);
  const db = getDb();
  const episode = db.prepare("SELECT id, title, air_date FROM episodes WHERE id = ?").get(id) as EpisodeRow | undefined;
  if (!episode) throw new EpisodeExportError("EPISODE_NOT_FOUND", `No episode ${id}`);
  const slots = db.prepare("SELECT id, episode_id, position, preset_id, script, citation, kept_job_id FROM slots WHERE episode_id = ? ORDER BY position").all(id) as SlotRow[];
  return { episode, slots };
}

function frozenSlotValues(job: Job): { script: string | null; citation: string | null } {
  // One authoritative resolver: the job's own frozen provenance/params first, then ONLY the
  // authentically referenced same-slot voice job's captured snapshot (Custom ref2va/Recast
  // runs freeze their slot on the voice). Contact-sheet JSON and kept-assets JSON share it.
  return resolveFrozenSlotValues(job);
}

function selectKept(episodeId: string, selectedJobIds?: string[] | null): { episode: EpisodeRow; slots: SlotRow[]; selection: Selection[] } {
  const { episode, slots } = loadEpisode(episodeId);
  const keptSlots = slots.filter((s) => !!s.kept_job_id);
  let chosen: SlotRow[];
  if (selectedJobIds !== undefined && selectedJobIds !== null) {
    if (!Array.isArray(selectedJobIds) || selectedJobIds.length > 100) {
      throw new EpisodeExportError("INVALID_SELECTION", "selectedJobIds must be an array of current kept job ids.");
    }
    const unique = [...new Set(selectedJobIds)];
    if (unique.length !== selectedJobIds.length) throw new EpisodeExportError("INVALID_SELECTION", "selectedJobIds contains duplicate ids.");
    if (!unique.length) throw new EpisodeExportError("NO_KEPT_TAKES", "Select at least one kept take.");
    for (const id of unique) {
      if (typeof id !== "string" || !safeId(id)) throw new EpisodeExportError("INVALID_SELECTION", "selectedJobIds must contain opaque job ids.");
    }
    chosen = unique.map((id) => {
      const slot = keptSlots.find((s) => s.kept_job_id === id);
      if (!slot) throw new EpisodeExportError("NOT_CURRENT_KEPT", `Job ${id} is not the current kept take of any slot in this episode.`);
      return slot;
    });
    const positions = new Set<number>();
    for (const slot of chosen) {
      if (positions.has(slot.position)) throw new EpisodeExportError("INVALID_SELECTION", `Slot ${slot.position} selected more than once.`);
      positions.add(slot.position);
    }
  } else {
    chosen = keptSlots;
  }
  if (!chosen.length) throw new EpisodeExportError("NO_KEPT_TAKES", "This episode has no kept takes to export.");

  const missing: { position: number; jobId: string; reason: string }[] = [];
  const selection: Selection[] = [];
  for (const slot of chosen.sort((a, b) => a.position - b.position)) {
    const jobId = slot.kept_job_id!;
    const job = getJob(jobId);
    if (!job) {
      missing.push({ position: slot.position, jobId, reason: "job record is missing" });
      continue;
    }
    if (!["h3_generate", "h3_recast", "h3_upscale", "mp_video", "mp_lipsync"].includes(job.kind)) {
      missing.push({ position: slot.position, jobId, reason: "not a video take" });
      continue;
    }
    if (job.status !== "succeeded") {
      missing.push({ position: slot.position, jobId, reason: `status is ${job.status}` });
      continue;
    }
    if (job.verdict !== "kept") {
      missing.push({ position: slot.position, jobId, reason: "job is not kept" });
      continue;
    }
    if (job.slotId !== slot.id) {
      missing.push({ position: slot.position, jobId, reason: "job does not belong to this slot" });
      continue;
    }
    try {
      selection.push({ slot, job, deliverable: resolveEpisodeDeliverable(job) });
    } catch (e) {
      missing.push({ position: slot.position, jobId, reason: (e as Error).message });
    }
  }
  if (missing.length) {
    throw new EpisodeExportError(
      "MISSING_OUTPUTS",
      `Episode export is blocked; missing or unavailable kept take(s): ${missing.map((m) => `slot ${m.position} / ${m.jobId} (${m.reason})`).join("; ")}`,
      { missing },
    );
  }
  return { episode, slots, selection };
}

function characterLabel(job: Job): string | null {
  // Immutable attribution only: the frozen manifest, the frozen slot/custom-base snapshots on
  // the job, or the frozen voice snapshot on the attached voice job — all captured at
  // admission. The CURRENT slot.preset_id / presets.name join is deliberately absent: renaming
  // or reassigning a character after the take must never rewrite export attribution.
  const prov = getJobProvenance(job.id);
  const frozenCharacter = prov?.manifest.manifest.character?.displayName ?? prov?.manifest.manifest.look?.characterDisplayName;
  if (frozenCharacter) return frozenCharacter;
  const params = job.params as Record<string, any> | null;
  const baseName = (base: unknown) => {
    const character = (base as any)?.character;
    return typeof character?.name === "string" && character.name ? character.name : null;
  };
  const ownBase = baseName(params?.slotCustomVideoBase);
  if (ownBase) return ownBase;
  const castName = Array.isArray(params?.cast) && typeof params.cast[0]?.name === "string" && params.cast[0].name ? params.cast[0].name : null;
  if (castName) return castName;
  const voiceJobId = typeof params?.audioReference?.jobId === "string" ? params.audioReference.jobId : null;
  if (voiceJobId) {
    const voice = getJob(voiceJobId);
    if (voice && voice.provider === "elevenlabs") {
      const voiceParams = voice.params as Record<string, any> | null;
      return baseName(voiceParams?.slotCustomVideoBase) ?? (typeof voiceParams?.preset === "string" && voiceParams.preset ? voiceParams.preset : null);
    }
  }
  return null;
}

export function jobExportProvenance(job: Job): ContactSheetProvenanceDto | null {
  const prov = getJobProvenance(job.id);
  const variants = storedDeliveryVariants(job);
  const selectedId = typeof job.params?.selectedDeliveryId === "string" ? job.params.selectedDeliveryId : null;
  // Money/evidence comes from the authoritative usage-analytics read model (the same filtered
  // CTE every accounting view uses), not from jobs.actual_usd: a nonnull displayed total is not
  // proof of a recorded charge. Confirmed task/ledger amounts count once; provisional and
  // unknown outcomes stay null instead of an invented zero; a legacy ledger row keeps its
  // labeled baseline and recorded rates; an open held reservation is reported separately.
  const money = jobMoneyEvidence(job.id);
  const costBasis: ContactSheetProvenanceDto["costBasis"] = {
    currency: "USD",
    amountUsd: money?.confirmedUsd ?? null,
    basis: money?.basis ?? safeBasisText(job.actual?.basis),
    evidence: money?.evidenceState ?? "unknown",
    rateVersion: money?.rateVersion ?? prov?.rateSnapshot?.version ?? null,
    provider: job.provider,
    ...(money && money.reservedMicroUsd > 0 ? { reservedUsd: money.reservedMicroUsd / 1_000_000 } : {}),
  };
  if (!prov) {
    if (money?.confirmedUsd == null && !variants.length) return null;
    return {
      template: null,
      look: null,
      manifestHash: null,
      assetHashes: null,
      versions: null,
      finalPrompt: null,
      segmentHashes: null,
      rawOutputHashes: null,
      deliveryHashes: variants.length ? variants.map((v) => v.sha256) : null,
      deliveryId: selectedId,
      costBasis,
    };
  }
  const manifest = prov.manifest.manifest;
  const assetHashes: Record<string, string> = {};
  for (const m of manifest.media) assetHashes[`${m.role}:${m.ordinal}`] = m.sha256;
  const segmentHashes = manifest.segments?.length
    ? [...new Set(manifest.segments.flatMap((s) => s.preparedMedia.map((m) => m.sha256)))]
    : null;
  const rawOutputHashes = Array.isArray((job.params as any)?.segments)
    ? [...new Set(((job.params as any).segments as any[]).map((s) => s?.rawOutputMedia?.sha256).filter((x): x is string => typeof x === "string"))]
    : null;
  const versions: Record<string, string | number> = {
    compiler: manifest.compiler.version,
    model: manifest.model,
    mode: manifest.mode,
    job_kind: job.kind,
    operation: prov.operation,
  };
  if (prov.motionPresetId) versions.template = `${prov.motionPresetId}@${prov.motionPresetVersion ?? 1}`;
  if (prov.lookRevisionId) versions.look_revision = prov.lookRevisionId;
  return {
    template: prov.motionPresetId
      ? {
          id: prov.motionPresetId,
          version: prov.motionPresetVersion,
          // The frozen compiler snapshot records identity and version, not template bytes.
          hash: null,
          label: prov.motionPresetId,
        }
      : null,
    look: manifest.look
      ? {
          revisionId: manifest.look.lookRevisionId,
          hash: null,
          label: manifest.look.displayName,
        }
      : null,
    manifestHash: prov.manifestSha256,
    assetHashes,
    versions,
    finalPrompt: manifest.finalPrompt || null,
    segmentHashes,
    rawOutputHashes,
    deliveryHashes: variants.length ? variants.map((v) => v.sha256) : null,
    deliveryId: selectedId,
    costBasis,
  };
}

function provenanceFromHelper(p: ContactSheetProvenanceNormalized | null): ContactSheetProvenanceDto | null {
  return p as ContactSheetProvenanceDto | null;
}

function slotDto(s: ContactSheetSlotResult): ContactSheetSlotDto {
  return {
    position: s.position,
    jobId: s.jobId,
    verdict: "kept",
    durationS: s.durationS,
    frameTimeS: s.frameTimeS,
    script: s.script,
    citation: s.citation,
    sourceVideo: s.sourceVideo,
    source: s.source,
    frame: s.frame,
    provenance: provenanceFromHelper(s.provenance),
  };
}

export async function exportEpisodeContactSheet(episodeId: string, selectedJobIds?: string[] | null): Promise<ContactSheetExportDto> {
  const { episode, selection } = selectKept(episodeId, selectedJobIds);
  let result: ContactSheetResult;
  try {
    result = await buildEpisodeContactSheet({
      episode: { id: episode.id, title: episode.title, airDate: episode.air_date },
      takes: selection.map(({ slot, job, deliverable }) => {
        const frozen = frozenSlotValues(job);
        return {
          slotPosition: slot.position,
          jobId: job.id,
          videoPath: deliverable.path,
          script: frozen.script,
          citation: frozen.citation,
          verdict: "kept",
          provenance: jobExportProvenance(job),
        };
      }),
    });
  } catch (e) {
    if (e instanceof ContactSheetError) {
      throw new EpisodeExportError("CONTACT_SHEET_FAILED", e.message, { contactSheetCode: e.code });
    }
    throw e;
  }
  return {
    exportId: result.exportId,
    episodeId: result.episodeId,
    pngUrl: result.pngUrl,
    manifestUrl: result.manifestUrl,
    width: result.width,
    height: result.height,
    columns: result.columns,
    cell: result.cell,
    slots: result.slots.map(slotDto),
    manifest: result.manifest as unknown as ContactSheetExportDto["manifest"],
  };
}

function safeName(value: string): string {
  return value.replace(/[^\w]+/g, "_").slice(0, 80) || "slot";
}

function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Existing kept-asset export, now versioned under data/exports/<episode>/<exportId>/ with a
 * provenance manifest. It copies the selected local deliverable (delivery variant or main),
 * keeps slot order/file names, blocks missing/tampered takes, and never deletes old exports.
 */
export async function exportEpisodeAssets(episodeId: string): Promise<KeptAssetExportDto> {
  const { episode, slots, selection } = selectKept(episodeId, null);
  const episodeRoot = path.join(paths.exports, episode.id);
  fs.mkdirSync(episodeRoot, { recursive: true });
  const exportId = newId("exp");
  const finalDir = path.join(episodeRoot, exportId);
  const stagingDir = path.join(episodeRoot, `.staging-${exportId}`);
  if (!within(episodeRoot, stagingDir) || !path.basename(stagingDir).startsWith(".staging-")) {
    throw new EpisodeExportError("EXPORT_FAILED", "Refusing to create an unsafe export staging directory.");
  }

  let published = false;
  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    const items: KeptAssetExportItemDto[] = [];
    for (const { slot, job, deliverable } of selection) {
      const character = characterLabel(job);
      const info = await probeSafe(deliverable.path, job.id);
      const ext = path.extname(deliverable.path) || ".mp4";
      const name = `${String(slot.position).padStart(2, "0")}_${safeName(character ?? "Unknown")}${ext}`;
      const staged = path.join(stagingDir, name);
      fs.copyFileSync(deliverable.path, staged);
      const sha256 = sha256File(staged);
      if (sha256 !== deliverable.sha256) {
        throw new EpisodeExportError("TAMPERED_OUTPUT", `Job ${job.id} changed while it was being copied; export is blocked.`);
      }
      const finalFile = path.join(finalDir, name);
      const frozen = frozenSlotValues(job);
      const provenance = jobExportProvenance(job);
      // Same normalized cost basis as the contact sheet: recorded confirmed money only, so the
      // kept-assets manifest and the contact-sheet JSON can never disagree on a take's cost.
      const costBasisAmount = provenance?.costBasis?.amountUsd;
      items.push({
        position: slot.position,
        character,
        script: frozen.script,
        citation: frozen.citation,
        job_id: job.id,
        file: finalFile,
        url: fileUrl(finalFile),
        duration_s: info.durationS,
        width: info.width,
        height: info.height,
        cost_usd: typeof costBasisAmount === "number" ? costBasisAmount : null,
        delivery_variant_id: deliverable.variantId,
        sha256,
        provenance,
        provenance_status: provenance ? "provided" : "unavailable",
      });
    }
    const manifest: KeptAssetExportDto = {
      schema: "h3-studio.episode-kept-assets.v1",
      kind: "episode-kept-assets",
      episode: { id: episode.id, title: episode.title, air_date: episode.air_date },
      exported_at: new Date().toISOString(),
      exportId,
      dir: finalDir,
      items,
      missing: slots.filter((s) => !s.kept_job_id).map((s) => s.position),
      manifest_url: fileUrl(path.join(finalDir, "manifest.json")),
    };
    fs.writeFileSync(path.join(stagingDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    fs.renameSync(stagingDir, finalDir);
    published = true;
    return manifest;
  } catch (e) {
    if (e instanceof EpisodeExportError) throw e;
    throw new EpisodeExportError("EXPORT_FAILED", `Kept-asset export failed: ${(e as Error).message}`);
  } finally {
    if (!published) {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* best effort temp cleanup */
      }
    }
  }
}

async function probeSafe(file: string, jobId: string): Promise<{ durationS: number | null; width: number | null; height: number | null }> {
  try {
    const { stdout: out } = await runMedia(
      "quick", "ffprobe",
      ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file],
      { windowsHide: true, maxBuffer: 4 << 20, encoding: "utf8" },
    );
    const j = JSON.parse(out) as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number }[] };
    const v = j.streams?.find((s) => s.codec_type === "video");
    const dur = j.format?.duration ? Number(j.format.duration) : null;
    return { durationS: Number.isFinite(dur) ? dur : null, width: v?.width ?? null, height: v?.height ?? null };
  } catch {
    throw new EpisodeExportError("MISSING_OUTPUTS", `The actual take for job ${jobId} could not be probed; export is blocked.`);
  }
}
