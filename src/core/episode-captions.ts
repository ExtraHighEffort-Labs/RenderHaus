import { getDb } from "./db.js";
import { getJob } from "./jobs.js";
import { getJobProvenance } from "./provenance.js";
import { getAssetSnapshot, verifyAssetSnapshot } from "./asset-store.js";
import fs from "node:fs";
import { probe, sha256File } from "./media.js";
import { insideDataDir } from "./paths.js";
import { resolveFrozenSlotValues } from "./frozen-slot.js";
import { storedDeliveryVariants } from "./delivery-availability.js";
import { EpisodeExportError } from "./episode-deliverable.js";
import { alignedCaptions, estimateCaptions, validateCues } from "./caption-format.js";
import { getVoiceAlignment } from "./voice.js";
import type { CaptionCue, CaptionSet } from "../shared/caption-contracts.js";

export async function captionsForTake(
  slotId: string,
  jobId: string,
  generated = false,
): Promise<CaptionSet> {
  const job = getJob(jobId);
  if (!job || job.slotId !== slotId || !["h3_generate", "h3_recast", "h3_upscale", "mp_video", "mp_lipsync"].includes(job.kind))
    throw new EpisodeExportError(
      "INVALID_SELECTION",
      "Take does not belong to this slot.",
    );
  const prov = getJobProvenance(job.id);
  const audio =
    prov?.manifest.manifest.voice?.audio ??
    prov?.manifest.manifest.media?.find((m) => m.role === "reference_audio");
  const script =
    prov?.manifest.manifest.voice?.script ??
    resolveFrozenSlotValues(job).script;
  if (!script)
    throw new EpisodeExportError(
      "MISSING_OUTPUTS",
      "This take has no frozen voice script and verified audio for estimated timing.",
    );
  let audioPath: string;
  if (audio) {
    const snap = getAssetSnapshot(audio.sha256);
    if (
      !snap ||
      snap.relativePath !== audio.relativePath ||
      snap.bytes !== audio.bytes
    ) {
      throw new EpisodeExportError(
        "MISSING_OUTPUTS",
        "The frozen voice audio is unavailable.",
      );
    }
    try {
      await verifyAssetSnapshot(snap);
    } catch {
      throw new EpisodeExportError(
        "MISSING_OUTPUTS",
        "The frozen voice audio failed verification.",
      );
    }
    audioPath = snap.path;
  } else {
    // Only the voice job bound to this take at admission can supply timing evidence.
    const reference =
      (job.params as any)?.audioReference?.jobId ??
      (job.params as any)?.voiceJobIdForMux ??
      prov?.manifest.manifest.voice?.jobId;
    const voice = typeof reference === "string" ? getJob(reference) : null;
    const output = voice?.outputs.find(
      (o) => o.role === "main" && o.kind === "audio",
    );
    if (
      !voice ||
      voice.provider !== "elevenlabs" ||
      voice.kind !== "el_tts" ||
      voice.slotId !== slotId ||
      voice.status !== "succeeded" ||
      !output ||
      !output.sha256 ||
      !/^[a-f0-9]{64}$/.test(output.sha256)
    ) {
      throw new EpisodeExportError(
        "MISSING_OUTPUTS",
        "This take has no frozen voice script and verified audio for estimated timing.",
      );
    }
    try {
      audioPath = fs.realpathSync.native(output.path);
      if (
        !insideDataDir(audioPath) ||
        !fs.statSync(audioPath).isFile() ||
        sha256File(audioPath) !== output.sha256
      )
        throw new Error();
    } catch {
      throw new EpisodeExportError(
        "MISSING_OUTPUTS",
        "The frozen voice audio failed verification.",
      );
    }
  }
  const info = await probe(audioPath);
  if (!info.hasAudio || !info.durationS)
    throw new EpisodeExportError(
      "MISSING_OUTPUTS",
      "The frozen voice audio duration is unavailable.",
    );
  const row = generated
    ? null
    : (getDb()
        .prepare(
          "SELECT cues_json FROM episode_captions WHERE slot_id = ? AND job_id = ?",
        )
        .get(slotId, jobId) as { cues_json: string } | undefined);
  let cues: CaptionCue[];
  let source: CaptionSet["source"];
  if (row) {
    cues = JSON.parse(row.cues_json);
    source = "edited";
  } else {
    const audioSha = audio?.sha256 ?? sha256File(audioPath);
    const alignment = getVoiceAlignment(audioSha);
    const aligned = alignment ? alignedCaptions(alignment, info.durationS) : [];
    if (aligned.length > 0) {
      cues = aligned;
      source = "aligned";
    } else {
      cues = estimateCaptions(script, info.durationS);
      source = "estimated";
    }
  }
  validateCues(cues);
  const selected = storedDeliveryVariants(job).find(
    (v) => v.id === job.params?.selectedDeliveryId,
  );
  const native = selected
    ? selected.soundtrack === "h3"
    : job.params?.soundtrack === "h3" ||
      job.params?.deliverySoundtrack === "h3";
  return {
    slotId,
    jobId,
    source,
    cues,
    warning: native
      ? "This deliverable uses the H3-native soundtrack; voice timing may not match."
      : null,
  };
}
export async function saveCaptions(
  slotId: string,
  jobId: string,
  cues: unknown,
): Promise<CaptionSet> {
  try {
    validateCues(cues);
  } catch (error) {
    throw new EpisodeExportError("INVALID_SELECTION", (error as Error).message);
  }
  await captionsForTake(slotId, jobId, true);
  getDb()
    .prepare(
      "INSERT INTO episode_captions(slot_id, job_id, cues_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(slot_id, job_id) DO UPDATE SET cues_json=excluded.cues_json, updated_at=excluded.updated_at",
    )
    .run(slotId, jobId, JSON.stringify(cues), Date.now());
  return captionsForTake(slotId, jobId);
}
export async function resetCaptions(
  slotId: string,
  jobId: string,
): Promise<CaptionSet> {
  const result = await captionsForTake(slotId, jobId, true);
  getDb()
    .prepare("DELETE FROM episode_captions WHERE slot_id = ? AND job_id = ?")
    .run(slotId, jobId);
  return result;
}
