import { api, type Job, type JobSearchPage } from "./api";

/** The server refuses /api/jobs pages larger than this (gallery MAX_PAGE). */
const SERVER_PAGE_MAX = 100;

/**
 * Bounded recent-jobs list for the internal dashboard clients (Generate/Recast lanes, Episode
 * and the take drawer). The server caps each /api/jobs page at 100 rows, so a larger recent
 * window (120/300) is assembled from consecutive cursor pages: it stops at the requested size
 * or at the end of history (no next cursor) and never walks the full history.
 */
export async function fetchRecentJobs(filters: { lane?: string; episodeId?: string; slotId?: string }, want: number): Promise<Job[]> {
  if (!Number.isInteger(want) || want < 1 || want > 300) throw new Error(`fetchRecentJobs: want must be an integer from 1 to 300.`);
  const jobs: Job[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  while (jobs.length < want) {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value != null) q.set(key, value);
    q.set("limit", String(Math.min(SERVER_PAGE_MAX, want - jobs.length)));
    if (cursor) q.set("cursor", cursor);
    const page = await api<JobSearchPage>(`/api/jobs?${q}`);
    let added = 0;
    for (const job of page.jobs) {
      if (seenIds.has(job.id)) continue;
      seenIds.add(job.id);
      jobs.push(job);
      added++;
    }
    if (!page.next_cursor || seenCursors.has(page.next_cursor) || !added) break;
    seenCursors.add(page.next_cursor);
    cursor = page.next_cursor;
  }
  return jobs;
}
