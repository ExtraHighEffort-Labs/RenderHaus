import type { GalleryJob, JobSearchPage, ReuseMedia, Upload } from "./api";

export function toggleLibraryVerdict(current: string | null, target: "kept" | "killed"): "kept" | "killed" | null {
  return current === target ? null : target;
}

export type LibraryPageState<T> = {
  jobs: T[]; cursor: string | null; selection: string[]; total: number; error: string | null;
};

/** A failed next page leaves the current view and retry cursor intact. */
export async function loadNextLibraryPage<T extends { id: string }>(
  state: LibraryPageState<T>,
  fetchPage: (cursor: string) => Promise<{ jobs: T[]; next_cursor: string | null; total: number }>,
): Promise<LibraryPageState<T>> {
  if (!state.cursor) return state;
  try {
    const page = await fetchPage(state.cursor);
    const seen = new Set(state.jobs.map((job) => job.id));
    return { ...state, jobs: [...state.jobs, ...page.jobs.filter((job) => !seen.has(job.id))],
      cursor: page.next_cursor, total: page.total, error: null };
  } catch (error) {
    return { ...state, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Refresh the same number of pages already opened, following the new cursor chain. */
export async function reloadLibraryPages(
  fetchPage: (cursor: string | null) => Promise<JobSearchPage>,
  pageCount: number,
  isCurrent: () => boolean,
): Promise<{ jobs: GalleryJob[]; total: number; nextCursor: string | null; pageCount: number } | null> {
  const jobs: GalleryJob[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let total = 0;
  let loaded = 0;
  do {
    const page = await fetchPage(cursor);
    if (!isCurrent()) return null;
    for (const job of page.jobs) {
      if (!seen.has(job.id)) { seen.add(job.id); jobs.push(job); }
    }
    total = page.total;
    cursor = page.next_cursor;
    loaded++;
  } while (cursor && loaded < Math.max(1, pageCount));
  return { jobs, total, nextCursor: cursor, pageCount: loaded };
}

/** Frozen frame images and reference images have distinct request roles. */
export function reuseMediaInputs(media: ReuseMedia[]): { images: Upload[]; videos: Upload[]; first: Upload | null; last: Upload | null; audio: { path: string; url: string; label: string } | null } {
  const usable = media.filter((m) => m.present && !!m.path && !!m.url).sort((a, b) => a.ordinal - b.ordinal);
  const toUpload = (m: ReuseMedia): Upload => ({
    id: `reuse-${m.role}-${m.ordinal}-${m.sha256}`,
    path: m.path!, name: `${m.role}-${m.ordinal}.${m.kind === "video" ? "mp4" : "png"}`,
    kind: m.kind as Upload["kind"], bytes: m.bytes, durationS: m.duration_s,
    width: null, height: null, url: m.url!,
  });
  const match = (role: string, kind: string) => usable.filter((m) => m.role === role && m.kind === kind).map(toUpload);
  const audio = usable.find((m) => m.role === "reference_audio" && m.kind === "audio");
  return {
    images: match("reference_image", "image"), videos: match("reference_video", "video"),
    first: match("first_frame", "image")[0] ?? null, last: match("last_frame", "image")[0] ?? null,
    audio: audio ? { path: audio.path!, url: audio.url!, label: "Saved reference audio" } : null,
  };
}

/** A late reuse response must not replace a form the user has started editing. */
export function createReuseEditGuard() {
  let revision = 0;
  return {
    markEdited: () => { revision++; },
    capture: () => revision,
    unchanged: (captured: number) => revision === captured,
  };
}
