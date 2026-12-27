import { getJob } from "./jobs.js";
import type { LookVoiceSettings } from "./submission-manifest.js";

// I04b integration seam: one shared reader for the voice facts a video manifest needs from a
// referenced ElevenLabs job (I06c). The voice job's params are frozen at voice admission, so
// reading them here can never pick up a later character/look edit. Both the raw H3 freezer
// (admission.freezeH3Inputs) and the motion-template preparer use this helper instead of
// keeping two slightly different copies of the same resolution rules. Legacy voice jobs
// without frozen params return null fields and stay readable; no historical hash is rewritten.

export type VoiceProvenance = {
  jobId: string;
  /** Frozen TTS input, exactly the text sent to ElevenLabs. */
  script: string | null;
  modelId: string | null;
  voiceId: string | null;
  /** Effective settings that survived inheritance for the resolved model; null = provider default. */
  settings: LookVoiceSettings | null;
  inputCharacters: number | null;
};

const paramString = (params: Record<string, unknown>, key: string): string | null => {
  const v = params[key];
  return typeof v === "string" && v.length > 0 ? v : null;
};

const paramNumber = (params: Record<string, unknown>, key: string): number | null => {
  const v = params[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/**
 * Resolve the frozen voice provenance for a job id. Returns null when the id is empty, the
 * job is missing or it is not an ElevenLabs voice job. A present job with legacy/partial
 * params returns the fields that exist (nulls otherwise) — callers must not invent values.
 */
export function voiceProvenanceForJob(jobId: string | null | undefined): VoiceProvenance | null {
  if (!jobId || typeof jobId !== "string" || !jobId.trim()) return null;
  const job = getJob(jobId.trim());
  if (!job || job.provider !== "elevenlabs" || job.kind !== "el_tts") return null;
  const params = (job.params ?? {}) as Record<string, unknown>;
  const settings = params.voiceSettings;
  return {
    jobId: job.id,
    script: paramString(params, "text"),
    modelId: paramString(params, "modelId"),
    voiceId: paramString(params, "voiceId"),
    settings: settings && typeof settings === "object" && !Array.isArray(settings) ? (settings as LookVoiceSettings) : null,
    inputCharacters: paramNumber(params, "characters"),
  };
}
