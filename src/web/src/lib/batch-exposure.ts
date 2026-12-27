export type BatchExposureBasis = { seconds: number | null; resolution: string; requested: boolean };

/** Older reviews lack a captured basis; never infer one from the current slot. */
export function batchExposureBasis(basis: BatchExposureBasis | undefined): string {
  if (!basis) return "Video reservation basis unavailable for this earlier review.";
  if (basis.requested) return `Video ${basis.seconds} s requested · ${basis.resolution}`;
  if (basis.seconds != null) return `Video ${basis.seconds} s provisional maximum while the voice length is unknown · ${basis.resolution}`;
  return `Video exposure from the reviewed quote · ${basis.resolution}`;
}
