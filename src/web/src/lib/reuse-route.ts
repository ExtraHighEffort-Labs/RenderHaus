import type { Job } from "./api";

/** Voice has no reuse form; video, recast, lipsync, and keyframe setups open in their matching editor. */
export function reuseRoute(
  job: Pick<Job, "id" | "kind"> & { lane?: string | null; params?: Record<string, unknown> | null },
): string | null {
  if (job.kind === "el_tts" || job.kind === "el_sfx") return null;
  const isRecastWorkbench =
    job.kind === "h3_recast" ||
    job.kind === "mp_lipsync" ||
    job.lane === "recast" ||
    job.lane === "lipsync" ||
    job.params?.model === "act_two";
  const page = isRecastWorkbench ? "recast" : "generate";
  return `/${page}?reuse=${encodeURIComponent(job.id)}`;
}
