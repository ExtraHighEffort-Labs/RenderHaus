import { getDb } from "./db.js";
import { newId } from "./ids.js";
import { PlanError } from "./h3plan.js";
import { ASPECT_RATIOS, type AspectRatio } from "./motion-presets.js";

export const SHOW_FORMATS = ["news", "cinema", "ad", "music_video", "general"] as const;
export type ShowFormat = (typeof SHOW_FORMATS)[number];

export type Show = {
  id: string;
  name: string;
  format: ShowFormat;
  description: string;
  require_citations: boolean;
  default_aspect: AspectRatio;
  episode_count: number;
  created_at: number;
  updated_at: number;
};

function showRow(r: Record<string, any>): Show {
  return {
    id: r.id,
    name: r.name,
    format: SHOW_FORMATS.includes(r.format) ? r.format : "general",
    description: r.description ?? "",
    require_citations: Boolean(r.require_citations),
    default_aspect: (ASPECT_RATIOS.includes(r.default_aspect) ? r.default_aspect : "16:9") as AspectRatio,
    episode_count: Number(r.episode_count ?? 0),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

export function listShows(): Show[] {
  const rows = getDb()
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM episodes e WHERE e.show_id = s.id) AS episode_count
       FROM shows s
       ORDER BY s.updated_at DESC, s.created_at DESC`,
    )
    .all() as Record<string, any>[];
  return rows.map(showRow);
}

export function getShow(id: string): Show | null {
  const row = getDb()
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM episodes e WHERE e.show_id = s.id) AS episode_count
       FROM shows s
       WHERE s.id = ?`,
    )
    .get(id) as Record<string, any> | undefined;
  return row ? showRow(row) : null;
}

export function createShow(input: {
  name: string;
  format?: ShowFormat;
  description?: string;
  require_citations?: boolean;
  default_aspect?: AspectRatio;
}): Show {
  const name = input.name?.trim();
  if (!name) throw new PlanError("Show name is required.");
  if ([...name].length > 120) throw new PlanError("Show name must be 120 characters or fewer.");

  const format: ShowFormat = input.format ?? "general";
  if (!SHOW_FORMATS.includes(format)) {
    throw new PlanError(`Show format must be one of ${SHOW_FORMATS.join(", ")}.`);
  }
  const requireCitations = input.require_citations !== undefined ? Boolean(input.require_citations) : format === "news";
  const defaultAspect = (input.default_aspect ?? (format === "news" || format === "ad" ? "9:16" : "16:9")) as AspectRatio;
  if (!ASPECT_RATIOS.includes(defaultAspect)) {
    throw new PlanError(`default_aspect must be one of ${ASPECT_RATIOS.join(", ")}.`);
  }

  const id = newId("show");
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO shows (id, name, format, description, require_citations, default_aspect, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, name, format, (input.description ?? "").trim(), requireCitations ? 1 : 0, defaultAspect, now, now);
  return getShow(id)!;
}

export function updateShow(
  id: string,
  patch: {
    name?: string;
    format?: ShowFormat;
    description?: string;
    require_citations?: boolean;
    default_aspect?: AspectRatio;
  },
): Show {
  const cur = getShow(id);
  if (!cur) throw new PlanError(`No show ${id}.`);

  const name = patch.name !== undefined ? patch.name.trim() : cur.name;
  if (!name) throw new PlanError("Show name is required.");
  const format = patch.format !== undefined ? patch.format : cur.format;
  if (!SHOW_FORMATS.includes(format)) throw new PlanError(`Show format must be one of ${SHOW_FORMATS.join(", ")}.`);
  const description = patch.description !== undefined ? patch.description.trim() : cur.description;
  const requireCitations = patch.require_citations !== undefined ? Boolean(patch.require_citations) : cur.require_citations;
  const defaultAspect = patch.default_aspect !== undefined ? patch.default_aspect : cur.default_aspect;
  if (!ASPECT_RATIOS.includes(defaultAspect)) throw new PlanError(`default_aspect must be one of ${ASPECT_RATIOS.join(", ")}.`);

  getDb()
    .prepare(
      `UPDATE shows
       SET name = ?, format = ?, description = ?, require_citations = ?, default_aspect = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(name, format, description, requireCitations ? 1 : 0, defaultAspect, Date.now(), id);
  return getShow(id)!;
}

export function deleteShow(id: string): void {
  getDb().prepare("DELETE FROM shows WHERE id = ?").run(id);
}

/** Whether an episode enforces newsroom-style source citations before slot rendering. */
export function episodeRequiresCitations(episodeId: string | null | undefined): boolean {
  if (!episodeId) return true;
  const row = getDb().prepare("SELECT require_citations FROM episodes WHERE id = ?").get(episodeId) as { require_citations?: number } | undefined;
  if (!row) return true;
  return row.require_citations !== 0;
}
