// Pure web-side resolution of the frozen script/citation shown for a kept take in the
// Assembly table. The PRIMARY source is the server-resolved frozen_slot field on the
// publicJob DTO (the same authoritative core resolver the contact-sheet/kept-asset exports
// use). The local fallbacks mirror that precedence (frozen slot snapshot, then the frozen
// template request script, then the run base a Custom-lane take froze onto its voice job)
// and the optional voiceJob argument must be the take's OWN referenced voice job — never the
// slot's current latest voice, which can belong to a later run. It deliberately never
// receives the editable slot, so it cannot substitute current draft values for the frozen
// ones an export manifest records.
import type { Job } from "./api";

export type FrozenSlotValues = { script: string | null; citation: string | null };

type Params = Record<string, any> | null | undefined;

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function fromRecord(record: unknown): FrozenSlotValues | null {
  if (!record || typeof record !== "object") return null;
  const script = text((record as Record<string, unknown>).script);
  const citation = text((record as Record<string, unknown>).citation);
  return script != null || citation != null ? { script, citation } : null;
}

function ofTake(take: Pick<Job, "params"> | null | undefined): FrozenSlotValues | null {
  const template = (take?.params as Params)?.motionTemplate;
  const frozen = fromRecord(template?.frozenSlot);
  if (frozen) return frozen;
  const requestScript = text(template?.request?.script);
  return requestScript != null ? { script: requestScript, citation: null } : null;
}

function ofVoiceJob(voiceJob: Pick<Job, "params"> | null | undefined): FrozenSlotValues | null {
  const params = voiceJob?.params as Params;
  return fromRecord(params?.slotFrozenSlot) ?? fromRecord(params?.slotCustomVideoBase?.slot);
}

/**
 * Frozen script/citation for a kept video take. Non-null values are the exact text frozen
 * when the take was submitted — what a later contact-sheet/kept-asset export records for
 * it. Null means no frozen snapshot exists; callers must label whatever else they show
 * (the current editable slot) as a draft, never as the exported provenance.
 */
export function frozenSlotValues(take: Pick<Job, "params"> & { frozen_slot?: FrozenSlotValues | null } | null | undefined, voiceJob?: Pick<Job, "params"> | null): FrozenSlotValues {
  const dto = fromRecord((take as { frozen_slot?: unknown } | null | undefined)?.frozen_slot);
  return dto ?? ofTake(take) ?? ofVoiceJob(voiceJob) ?? { script: null, citation: null };
}
