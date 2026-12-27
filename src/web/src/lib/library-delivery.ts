// I11 bridge: Library's read of the selected delivery variant. Uses the shared
// resolvePrimaryOutput so cards, the inline player and Compare consume exactly the variant the
// server marked selected. A missing selected variant is an explicit reason; the historical main
// output stays stored and is never substituted.

import type { JobOutput } from "./api";
import { resolvePrimaryOutput, type PrimaryOutput } from "./output-selection";

export type LibraryTakeSource = {
  primary: PrimaryOutput<JobOutput>;
  /** Playable video URL (selected variant or historical main), or null. */
  url: string | null;
  durationS: number | null;
  posterUrl: string | null;
  playable: boolean;
  missingSelected: boolean;
  reason: string | null;
};

export function libraryTakeSource(job: { outputs: JobOutput[]; delivery?: { selectedId?: string | null } | null }): LibraryTakeSource {
  const primary = resolvePrimaryOutput(job);
  const poster = job.outputs.find((o) => o.role === "poster") ?? job.outputs.find((o) => o.kind === "image") ?? null;
  const playable = !!primary.output && primary.output.kind === "video";
  return {
    primary,
    url: playable ? primary.output!.url : null,
    durationS: playable ? (primary.output!.durationS ?? null) : null,
    posterUrl: poster?.url ?? null,
    playable,
    missingSelected: primary.missingSelected,
    reason: primary.reason ?? (primary.output && !playable ? "This take has no playable video output." : null),
  };
}

/**
 * Merge a fresh job DTO (e.g. the response of a local delivery action) into a Gallery row
 * without losing the Gallery-only provenance/keeper fields. Selection/variant resolution then
 * follows the server's additive delivery DTO; the free list refresh reconciles afterwards.
 */
export function mergeGalleryJob<
  G extends { id: string; provenance?: unknown; is_current_keeper?: boolean },
  N extends { id: string },
>(current: G, next: N): G & N {
  const incomingKeeper = (next as { is_current_keeper?: boolean }).is_current_keeper;
  return {
    ...current,
    ...next,
    provenance: current.provenance ?? (next as { provenance?: unknown }).provenance ?? null,
    is_current_keeper: incomingKeeper ?? current.is_current_keeper ?? false,
  };
}

/** Is this take a candidate for the 2–4 Compare selection? */
export function libraryComparable(job: {
  provider: string;
  kind?: string;
  status: string;
  outputs: JobOutput[];
  delivery?: { selectedId?: string | null } | null;
}): { comparable: boolean; reason: string | null } {
  if (job.provider === "elevenlabs" || job.kind === "el_tts") {
    return { comparable: false, reason: "Audio-only takes use their own player, outside Compare." };
  }
  if (job.kind === "img_generate") {
    return { comparable: false, reason: "Image keyframes open in Keyframe Lab or Take Details, outside video Compare." };
  }
  if (job.status !== "succeeded") return { comparable: false, reason: `This take is ${job.status}; only succeeded videos can be compared.` };
  const source = libraryTakeSource(job);
  if (source.missingSelected) return { comparable: false, reason: source.reason };
  if (!source.playable) return { comparable: false, reason: "No video output is available for this take." };
  return { comparable: true, reason: null };
}
