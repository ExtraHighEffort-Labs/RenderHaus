// Read-only frozen slot-script/citation resolution for a video take (contact sheet,
// kept-assets export, publicJob DTO). Sources are ONLY immutable capture points: the job's
// own frozen provenance/params first, then the single voice job that take authentically
// references (params.audioReference.jobId or the frozen manifest's voice.jobId) — validated
// as an ElevenLabs TTS job bound to the SAME slot. The current editable slot, presets,
// defaults or a prompt string are never read or parsed: a missing historical source stays
// null instead of being invented.
import { getJob, type Job } from "./jobs.js";
import { getJobProvenance } from "./provenance.js";

export type FrozenSlotValues = { script: string | null; citation: string | null };

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

function fromRecord(record: unknown): FrozenSlotValues | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const script = text((record as Record<string, unknown>).script);
  const citation = text((record as Record<string, unknown>).citation);
  return script != null || citation != null ? { script, citation } : null;
}

/**
 * The voice job this take actually bound at admission, if any. Only an ElevenLabs TTS job
 * whose slot matches the video's slot qualifies: a voice reused from another slot (or a raw
 * take with no slot) is not proof of THIS video's slot script/citation.
 */
function boundVoiceSnapshot(job: Job): FrozenSlotValues | null {
  const params = (job.params ?? {}) as Record<string, any>;
  const referenced =
    text(params.audioReference?.jobId) ??
    text(params.voiceJobIdForMux) ??
    text(getJobProvenance(job.id)?.manifest.manifest.voice?.jobId);
  if (!referenced || job.slotId == null) return null;
  const voice = getJob(referenced);
  if (!voice || voice.provider !== "elevenlabs" || voice.kind !== "el_tts") return null;
  if (voice.slotId !== job.slotId) return null;
  const voiceParams = (voice.params ?? {}) as Record<string, any>;
  return fromRecord(voiceParams.slotFrozenSlot) ?? fromRecord(voiceParams.slotCustomVideoBase?.slot);
}

/**
 * The exact script/citation frozen when this take was submitted. The video's own canonical
 * sources win — a template job's frozen slot/request script is never substituted with a
 * different voice text — and the bound voice job's captured slot snapshot only fills what
 * the video itself never recorded (Custom ref2va/Recast runs freeze their slot on the voice).
 */
export function resolveFrozenSlotValues(job: Job): FrozenSlotValues {
  const params = (job.params ?? {}) as Record<string, any>;
  const own =
    fromRecord(getJobProvenance(job.id)?.frozenSlot) ?? fromRecord(params.motionTemplate?.frozenSlot) ?? fromRecord(params.slotFrozenSlot);
  // Canonical video template request script stays primary over any voice text.
  const requestScript = text(params.motionTemplate?.request?.script);
  const voice = boundVoiceSnapshot(job);
  return {
    script: own?.script ?? requestScript ?? voice?.script ?? null,
    citation: own?.citation ?? voice?.citation ?? null,
  };
}
