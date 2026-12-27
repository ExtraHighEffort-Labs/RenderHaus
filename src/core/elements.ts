import path from "node:path";
import { getDb, json, tx } from "./db.js";
import { newId } from "./ids.js";
import { PlanError } from "./h3plan.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot, type AssetSnapshot } from "./asset-store.js";

// Universal Elements Vault (Phase 3): Locations, Props, and Style / HEX Palettes with
// immutable draft -> lock -> fork -> archive revisions backed by SHA-256 asset_blobs.

export type ElementKind = "location" | "prop" | "style";
export type ElementRevisionState = "draft" | "locked" | "archived";

export const ELEMENT_KINDS: readonly ElementKind[] = ["location", "prop", "style"];
export const MAX_ELEMENT_IMAGES = 6;
export const MAX_HEX_SWATCHES = 8;

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

export type ElementAssetEntry = {
  assetSha256: string;
  displayName: string;
  ordinal: number;
};

export type ElementAssetDto = {
  ordinal: number;
  assetSha256: string;
  displayName: string;
  present: boolean;
  relativePath: string | null;
  url: string | null;
  bytes: number | null;
};

export type ElementRevisionDto = {
  id: string;
  elementId: string;
  elementName: string;
  kind: ElementKind;
  revision: number;
  displayName: string;
  state: ElementRevisionState;
  isDefault: boolean;
  assets: ElementAssetDto[];
  hexPalette: string[];
  continuityNotes: string;
  visualStyle: string | null;
  lockable: boolean;
  lockBlockers: string[];
  lockedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

export type StudioElementDto = {
  id: string;
  kind: ElementKind;
  name: string;
  description: string;
  defaultRevisionId: string | null;
  archived: boolean;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  revisions: ElementRevisionDto[];
};

export type ElementSnapshot = {
  elementId: string;
  elementName: string;
  kind: ElementKind;
  revisionId: string;
  revision: number;
  displayName: string;
  locked: true;
  assets: { assetSha256: string; displayName: string; ordinal: number; snapshot: AssetSnapshot }[];
  hexPalette: string[];
  continuityNotes: string;
  visualStyle: string | null;
};

export class StudioElementError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StudioElementError";
  }
}

type ElementRow = {
  id: string;
  kind: ElementKind;
  name: string;
  description: string;
  default_revision_id: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
};

type RevisionRow = {
  id: string;
  element_id: string;
  revision: number;
  display_name: string;
  state: ElementRevisionState;
  ordered_assets_json: string;
  hex_palette_json: string;
  continuity_notes: string;
  visual_style: string | null;
  locked_at: number | null;
  created_at: number;
  updated_at: number;
};

export function normalizeHexPalette(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new StudioElementError("INVALID_PALETTE", "hexPalette must be an array of #RRGGBB colors.");
  if (raw.length > MAX_HEX_SWATCHES) {
    throw new StudioElementError("INVALID_PALETTE", `At most ${MAX_HEX_SWATCHES} HEX color swatches are allowed.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") throw new StudioElementError("INVALID_PALETTE", "Each HEX color must be a #RRGGBB string.");
    const trimmed = item.trim().toUpperCase();
    const normalized = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
    if (!HEX_COLOR_RE.test(normalized)) {
      throw new StudioElementError("INVALID_PALETTE", `Invalid HEX color "${item}" — use 6-digit #RRGGBB format.`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function hydrateAssets(
  entries: ElementAssetEntry[],
  snapCache?: Map<string, AssetSnapshot | null>,
): ElementAssetDto[] {
  return entries.map((entry, idx) => {
    let snap: AssetSnapshot | null;
    if (snapCache && snapCache.has(entry.assetSha256)) {
      snap = snapCache.get(entry.assetSha256)!;
    } else {
      snap = getAssetSnapshot(entry.assetSha256);
      snapCache?.set(entry.assetSha256, snap);
    }
    const present = Boolean(snap && snap.mediaKind === "image");
    return {
      ordinal: idx + 1,
      assetSha256: entry.assetSha256,
      displayName: entry.displayName,
      present,
      relativePath: snap ? snap.relativePath : null,
      url: snap ? `/files/${snap.relativePath}` : null,
      bytes: snap ? snap.bytes : null,
    };
  });
}

function evaluateLockBlockers(kind: ElementKind, assets: ElementAssetDto[], hexPalette: string[], visualStyle: string | null): string[] {
  const blockers: string[] = [];
  if (assets.length > MAX_ELEMENT_IMAGES) {
    blockers.push(`Too many reference images (${assets.length}/${MAX_ELEMENT_IMAGES}).`);
  }
  for (const a of assets) {
    if (!a.present) blockers.push(`Reference image #${a.ordinal} (${a.displayName}) is missing or not an image.`);
  }
  const seen = new Set<string>();
  for (const a of assets) {
    if (seen.has(a.assetSha256)) {
      blockers.push(`Duplicate reference image (${a.displayName}).`);
      break;
    }
    seen.add(a.assetSha256);
  }
  if (kind === "location" || kind === "prop") {
    if (assets.length < 1) {
      blockers.push(`A ${kind} element needs 1–${MAX_ELEMENT_IMAGES} reference images before locking.`);
    }
  } else if (kind === "style") {
    if (assets.length === 0 && hexPalette.length === 0 && !(visualStyle && visualStyle.trim())) {
      blockers.push("A style element needs at least one HEX color swatch, style directive, or reference image before locking.");
    }
  }
  return blockers;
}

function formatRevision(
  el: ElementRow,
  rev: RevisionRow,
  snapCache?: Map<string, AssetSnapshot | null>,
): ElementRevisionDto {
  const rawAssets = json<ElementAssetEntry[]>(rev.ordered_assets_json, []);
  const assets = hydrateAssets(rawAssets, snapCache);
  const hexPalette = json<string[]>(rev.hex_palette_json, []);
  const blockers = evaluateLockBlockers(el.kind, assets, hexPalette, rev.visual_style);
  return {
    id: rev.id,
    elementId: el.id,
    elementName: el.name,
    kind: el.kind,
    revision: rev.revision,
    displayName: rev.display_name,
    state: rev.state,
    isDefault: el.default_revision_id === rev.id,
    assets,
    hexPalette,
    continuityNotes: rev.continuity_notes,
    visualStyle: rev.visual_style,
    lockable: rev.state === "draft" && blockers.length === 0 && el.archived_at == null,
    lockBlockers: blockers,
    lockedAt: rev.locked_at,
    createdAt: rev.created_at,
    updatedAt: rev.updated_at,
  };
}

function formatElement(
  el: ElementRow,
  revisions: RevisionRow[],
  snapCache?: Map<string, AssetSnapshot | null>,
): StudioElementDto {
  return {
    id: el.id,
    kind: el.kind,
    name: el.name,
    description: el.description,
    defaultRevisionId: el.default_revision_id,
    archived: el.archived_at != null,
    archivedAt: el.archived_at,
    createdAt: el.created_at,
    updatedAt: el.updated_at,
    revisions: revisions.map((r) => formatRevision(el, r, snapCache)),
  };
}

export function listElements(opts: { kind?: ElementKind; includeArchived?: boolean } = {}): StudioElementDto[] {
  const db = getDb();
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  if (opts.kind) {
    if (!ELEMENT_KINDS.includes(opts.kind)) throw new StudioElementError("INVALID_INPUT", `Unknown element kind "${opts.kind}".`);
    clauses.push("kind = ?");
    args.push(opts.kind);
  }
  if (!opts.includeArchived) {
    clauses.push("archived_at IS NULL");
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const elements = db.prepare(`SELECT * FROM studio_elements ${where} ORDER BY updated_at DESC`).all(...args) as ElementRow[];
  if (!elements.length) return [];
  const elIds = elements.map((e) => e.id);
  const allRevs: RevisionRow[] = [];
  const CHUNK = 500;
  for (let i = 0; i < elIds.length; i += CHUNK) {
    const slice = elIds.slice(i, i + CHUNK);
    const ph = slice.map(() => "?").join(",");
    allRevs.push(
      ...(db
        .prepare(`SELECT * FROM studio_element_revisions WHERE element_id IN (${ph}) ORDER BY revision DESC`)
        .all(...slice) as RevisionRow[]),
    );
  }
  const byEl = new Map<string, RevisionRow[]>();
  for (const r of allRevs) {
    const arr = byEl.get(r.element_id) ?? [];
    arr.push(r);
    byEl.set(r.element_id, arr);
  }
  const snapCache = new Map<string, AssetSnapshot | null>();
  return elements.map((el) => formatElement(el, byEl.get(el.id) ?? [], snapCache));
}

export function getElement(id: string): StudioElementDto {
  const db = getDb();
  const el = db.prepare("SELECT * FROM studio_elements WHERE id = ?").get(id) as ElementRow | undefined;
  if (!el) throw new StudioElementError("ELEMENT_NOT_FOUND", `No element ${id}.`);
  const revs = db
    .prepare("SELECT * FROM studio_element_revisions WHERE element_id = ? ORDER BY revision DESC")
    .all(id) as RevisionRow[];
  return formatElement(el, revs);
}

export function getElementRevision(revisionId: string): ElementRevisionDto {
  const db = getDb();
  const rev = db.prepare("SELECT * FROM studio_element_revisions WHERE id = ?").get(revisionId) as RevisionRow | undefined;
  if (!rev) throw new StudioElementError("ELEMENT_REVISION_NOT_FOUND", `No element revision ${revisionId}.`);
  const el = db.prepare("SELECT * FROM studio_elements WHERE id = ?").get(rev.element_id) as ElementRow | undefined;
  if (!el) throw new StudioElementError("ELEMENT_NOT_FOUND", `No parent element ${rev.element_id}.`);
  return formatRevision(el, rev);
}

export async function createElement(input: {
  kind: ElementKind;
  name: string;
  description?: string;
  displayName?: string;
  continuityNotes?: string;
  visualStyle?: string | null;
  hexPalette?: string[];
  imagePaths?: string[];
}): Promise<StudioElementDto> {
  if (!ELEMENT_KINDS.includes(input.kind)) {
    throw new StudioElementError("INVALID_INPUT", `Element kind must be location, prop, or style.`);
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || [...name].length > 100) {
    throw new StudioElementError("INVALID_INPUT", "Element name is required (1–100 characters).");
  }
  const description = typeof input.description === "string" ? input.description.trim().slice(0, 500) : "";
  const displayName = (typeof input.displayName === "string" && input.displayName.trim()) || `${name} v1`;
  const continuityNotes = typeof input.continuityNotes === "string" ? input.continuityNotes.trim().slice(0, 1000) : "";
  const visualStyle =
    typeof input.visualStyle === "string" && input.visualStyle.trim() ? input.visualStyle.trim().slice(0, 600) : null;
  const hexPalette = normalizeHexPalette(input.hexPalette);

  const orderedAssets: ElementAssetEntry[] = [];
  if (input.imagePaths?.length) {
    if (input.imagePaths.length > MAX_ELEMENT_IMAGES) {
      throw new StudioElementError("INVALID_INPUT", `At most ${MAX_ELEMENT_IMAGES} reference images allowed.`);
    }
    for (const [idx, p] of input.imagePaths.entries()) {
      const snap = await snapshotAsset(p);
      if (snap.mediaKind !== "image") {
        throw new StudioElementError("INVALID_INPUT", `${path.basename(p)} is not an image.`);
      }
      orderedAssets.push({
        assetSha256: snap.sha256,
        displayName: path.basename(p),
        ordinal: idx + 1,
      });
    }
  }

  const now = Date.now();
  const elId = newId("el");
  const revId = newId("elr");
  tx(() => {
    const db = getDb();
    db.prepare(
      `INSERT INTO studio_elements(id, kind, name, description, default_revision_id, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
    ).run(elId, input.kind, name, description, now, now);
    db.prepare(
      `INSERT INTO studio_element_revisions(id, element_id, revision, display_name, state, ordered_assets_json, hex_palette_json, continuity_notes, visual_style, locked_at, created_at, updated_at)
       VALUES (?, ?, 1, ?, 'draft', ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      revId,
      elId,
      displayName,
      JSON.stringify(orderedAssets),
      JSON.stringify(hexPalette),
      continuityNotes,
      visualStyle,
      now,
      now,
    );
  });
  return getElement(elId);
}

export async function updateElementRevisionDraft(
  revisionId: string,
  patch: {
    displayName?: string;
    continuityNotes?: string;
    visualStyle?: string | null;
    hexPalette?: string[];
    addPaths?: string[];
    removeSha256?: string;
    orderedShas?: string[];
  },
): Promise<StudioElementDto> {
  const db = getDb();
  const rev = db.prepare("SELECT * FROM studio_element_revisions WHERE id = ?").get(revisionId) as RevisionRow | undefined;
  if (!rev) throw new StudioElementError("ELEMENT_REVISION_NOT_FOUND", `No element revision ${revisionId}.`);
  if (rev.state === "locked") {
    throw new StudioElementError("ELEMENT_LOCKED", "Locked element revisions are immutable — fork a new draft revision to edit.");
  }
  if (rev.state === "archived") {
    throw new StudioElementError("ELEMENT_ARCHIVED", "Archived element revisions cannot be edited.");
  }

  let assets = json<ElementAssetEntry[]>(rev.ordered_assets_json, []);
  if (patch.removeSha256) {
    assets = assets.filter((a) => a.assetSha256 !== patch.removeSha256);
  }
  if (patch.orderedShas) {
    const bySha = new Map(assets.map((a) => [a.assetSha256, a]));
    const next: ElementAssetEntry[] = [];
    for (const sha of patch.orderedShas) {
      const found = bySha.get(sha);
      if (!found) throw new StudioElementError("INVALID_INPUT", `Asset ${sha} is not in this revision.`);
      next.push(found);
    }
    assets = next;
  }
  if (patch.addPaths?.length) {
    for (const p of patch.addPaths) {
      const snap = await snapshotAsset(p);
      if (snap.mediaKind !== "image") throw new StudioElementError("INVALID_INPUT", `${path.basename(p)} is not an image.`);
      if (!assets.some((a) => a.assetSha256 === snap.sha256)) {
        assets.push({ assetSha256: snap.sha256, displayName: path.basename(p), ordinal: assets.length + 1 });
      }
    }
  }
  if (assets.length > MAX_ELEMENT_IMAGES) {
    throw new StudioElementError("INVALID_INPUT", `At most ${MAX_ELEMENT_IMAGES} reference images allowed.`);
  }
  assets = assets.map((a, idx) => ({ ...a, ordinal: idx + 1 }));

  const displayName =
    patch.displayName !== undefined ? patch.displayName.trim() || rev.display_name : rev.display_name;
  const continuityNotes =
    patch.continuityNotes !== undefined ? patch.continuityNotes.trim().slice(0, 1000) : rev.continuity_notes;
  const visualStyle =
    patch.visualStyle !== undefined
      ? patch.visualStyle && patch.visualStyle.trim()
        ? patch.visualStyle.trim().slice(0, 600)
        : null
      : rev.visual_style;
  const hexPalette =
    patch.hexPalette !== undefined ? normalizeHexPalette(patch.hexPalette) : json<string[]>(rev.hex_palette_json, []);

  const now = Date.now();
  tx(() => {
    db.prepare(
      `UPDATE studio_element_revisions
       SET display_name = ?, ordered_assets_json = ?, hex_palette_json = ?, continuity_notes = ?, visual_style = ?, updated_at = ?
       WHERE id = ?`,
    ).run(displayName, JSON.stringify(assets), JSON.stringify(hexPalette), continuityNotes, visualStyle, now, revisionId);
    db.prepare("UPDATE studio_elements SET updated_at = ? WHERE id = ?").run(now, rev.element_id);
  });
  return getElement(rev.element_id);
}

export async function lockElementRevision(revisionId: string, opts: { makeDefault?: boolean } = {}): Promise<StudioElementDto> {
  const db = getDb();
  const rev = db.prepare("SELECT * FROM studio_element_revisions WHERE id = ?").get(revisionId) as RevisionRow | undefined;
  if (!rev) throw new StudioElementError("ELEMENT_REVISION_NOT_FOUND", `No element revision ${revisionId}.`);
  const el = db.prepare("SELECT * FROM studio_elements WHERE id = ?").get(rev.element_id) as ElementRow | undefined;
  if (!el) throw new StudioElementError("ELEMENT_NOT_FOUND", `No parent element ${rev.element_id}.`);
  if (el.archived_at != null) throw new StudioElementError("ELEMENT_ARCHIVED", "Cannot lock a revision on an archived element.");
  if (rev.state === "locked") return getElement(el.id);
  if (rev.state === "archived") throw new StudioElementError("ELEMENT_ARCHIVED", "Archived revisions cannot be locked.");

  const rawAssets = json<ElementAssetEntry[]>(rev.ordered_assets_json, []);
  const hydrated = hydrateAssets(rawAssets);
  const hexPalette = json<string[]>(rev.hex_palette_json, []);
  const blockers = evaluateLockBlockers(el.kind, hydrated, hexPalette, rev.visual_style);
  if (blockers.length > 0) {
    throw new StudioElementError("VALIDATION_FAILED", blockers.join(" "));
  }
  for (const a of rawAssets) {
    const snap = getAssetSnapshot(a.assetSha256);
    if (!snap) throw new StudioElementError("VALIDATION_FAILED", `Asset ${a.displayName} is missing from asset store.`);
    await verifyAssetSnapshot(snap);
  }

  const now = Date.now();
  tx(() => {
    db.prepare("UPDATE studio_element_revisions SET state = 'locked', locked_at = ?, updated_at = ? WHERE id = ?").run(
      now,
      now,
      revisionId,
    );
    const shouldDefault = opts.makeDefault !== false || !el.default_revision_id;
    if (shouldDefault) {
      db.prepare("UPDATE studio_elements SET default_revision_id = ?, updated_at = ? WHERE id = ?").run(revisionId, now, el.id);
    } else {
      db.prepare("UPDATE studio_elements SET updated_at = ? WHERE id = ?").run(now, el.id);
    }
  });
  return getElement(el.id);
}

export function forkElementRevision(revisionId: string, opts: { displayName?: string } = {}): StudioElementDto {
  const db = getDb();
  const rev = db.prepare("SELECT * FROM studio_element_revisions WHERE id = ?").get(revisionId) as RevisionRow | undefined;
  if (!rev) throw new StudioElementError("ELEMENT_REVISION_NOT_FOUND", `No element revision ${revisionId}.`);
  const el = db.prepare("SELECT * FROM studio_elements WHERE id = ?").get(rev.element_id) as ElementRow | undefined;
  if (!el) throw new StudioElementError("ELEMENT_NOT_FOUND", `No parent element ${rev.element_id}.`);
  if (el.archived_at != null) throw new StudioElementError("ELEMENT_ARCHIVED", "Cannot fork an archived element.");

  const maxRev = (
    db.prepare("SELECT COALESCE(MAX(revision), 0) AS m FROM studio_element_revisions WHERE element_id = ?").get(el.id) as {
      m: number;
    }
  ).m;
  const nextRev = maxRev + 1;
  const newIdVal = newId("elr");
  const now = Date.now();
  const displayName = (opts.displayName && opts.displayName.trim()) || `${el.name} v${nextRev}`;
  tx(() => {
    db.prepare(
      `INSERT INTO studio_element_revisions(id, element_id, revision, display_name, state, ordered_assets_json, hex_palette_json, continuity_notes, visual_style, locked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      newIdVal,
      el.id,
      nextRev,
      displayName,
      rev.ordered_assets_json,
      rev.hex_palette_json,
      rev.continuity_notes,
      rev.visual_style,
      now,
      now,
    );
    db.prepare("UPDATE studio_elements SET updated_at = ? WHERE id = ?").run(now, el.id);
  });
  return getElement(el.id);
}

export function archiveElement(elementId: string): StudioElementDto {
  const db = getDb();
  const el = db.prepare("SELECT * FROM studio_elements WHERE id = ?").get(elementId) as ElementRow | undefined;
  if (!el) throw new StudioElementError("ELEMENT_NOT_FOUND", `No element ${elementId}.`);
  const now = Date.now();
  db.prepare("UPDATE studio_elements SET archived_at = ?, updated_at = ? WHERE id = ?").run(now, now, elementId);
  return getElement(elementId);
}

export function validateLockedElementRevisionIds(revisionIds: readonly string[]): string[] {
  if (!revisionIds.length) return [];
  const db = getDb();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawId of revisionIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rev = db.prepare("SELECT * FROM studio_element_revisions WHERE id = ?").get(id) as RevisionRow | undefined;
    if (!rev) throw new StudioElementError("ELEMENT_REVISION_NOT_FOUND", `No element revision ${id}.`);
    const el = db.prepare("SELECT * FROM studio_elements WHERE id = ?").get(rev.element_id) as ElementRow | undefined;
    if (!el) throw new StudioElementError("ELEMENT_NOT_FOUND", `No parent element ${rev.element_id}.`);
    if (el.archived_at != null || rev.state === "archived") {
      throw new StudioElementError("ELEMENT_ARCHIVED", `Element "${el.name}" is archived; choose an active locked revision.`);
    }
    if (rev.state !== "locked") {
      throw new StudioElementError("ELEMENT_NOT_LOCKED", `Element "${el.name}" (${rev.display_name}) is still a draft; lock it before generating.`);
    }
    out.push(rev.id);
  }
  return out;
}

export async function resolveLockedElementSnapshots(revisionIds: readonly string[]): Promise<ElementSnapshot[]> {
  if (!revisionIds.length) return [];
  const db = getDb();
  const seen = new Set<string>();
  const out: ElementSnapshot[] = [];
  for (const rawId of revisionIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rev = db.prepare("SELECT * FROM studio_element_revisions WHERE id = ?").get(id) as RevisionRow | undefined;
    if (!rev) throw new StudioElementError("ELEMENT_REVISION_NOT_FOUND", `No element revision ${id}.`);
    const el = db.prepare("SELECT * FROM studio_elements WHERE id = ?").get(rev.element_id) as ElementRow | undefined;
    if (!el) throw new StudioElementError("ELEMENT_NOT_FOUND", `No parent element ${rev.element_id}.`);
    if (el.archived_at != null || rev.state === "archived") {
      throw new StudioElementError("ELEMENT_ARCHIVED", `Element "${el.name}" is archived; choose an active locked revision.`);
    }
    if (rev.state !== "locked") {
      throw new StudioElementError("ELEMENT_NOT_LOCKED", `Element "${el.name}" (${rev.display_name}) is still a draft; lock it before generating.`);
    }
    const rawAssets = json<ElementAssetEntry[]>(rev.ordered_assets_json, []);
    const verifiedAssets: ElementSnapshot["assets"] = [];
    for (const [idx, a] of rawAssets.entries()) {
      const snap = getAssetSnapshot(a.assetSha256);
      if (!snap) throw new StudioElementError("VALIDATION_FAILED", `Asset ${a.displayName} is missing from asset store.`);
      await verifyAssetSnapshot(snap);
      verifiedAssets.push({
        assetSha256: a.assetSha256,
        displayName: a.displayName,
        ordinal: idx + 1,
        snapshot: snap,
      });
    }
    out.push({
      elementId: el.id,
      elementName: el.name,
      kind: el.kind,
      revisionId: rev.id,
      revision: rev.revision,
      displayName: rev.display_name,
      locked: true,
      assets: verifiedAssets,
      hexPalette: json<string[]>(rev.hex_palette_json, []),
      continuityNotes: rev.continuity_notes,
      visualStyle: rev.visual_style,
    });
  }
  return out;
}

/**
 * Pure helper to compile deterministic continuity directives and ordered media additions
 * for attached locked @Element snapshots (Locations, Props, Style / HEX Palettes).
 */
export function compileElementDirectives(
  elements: readonly {
    elementName: string;
    kind: ElementKind;
    references: { id: string }[];
    hexPalette: string[];
    continuityNotes: string;
    visualStyle: string | null;
  }[],
  startingImageIndex: number,
): { lines: string[]; mediaIds: string[] } {
  const lines: string[] = [];
  const mediaIds: string[] = [];
  let cursor = startingImageIndex;

  for (const el of elements) {
    const start = cursor;
    for (const ref of el.references) {
      mediaIds.push(ref.id);
      cursor += 1;
    }
    const end = cursor - 1;
    const imgRef =
      el.references.length === 0
        ? ""
        : el.references.length === 1
          ? `Image ${start} is the reference for `
          : `Images ${start}-${end} are the references for `;

    const kindLabel = el.kind === "location" ? "Location" : el.kind === "prop" ? "Prop" : "Style";
    const parts: string[] = [];
    if (imgRef) {
      parts.push(`${imgRef}${kindLabel} "${el.elementName}". Preserve its exact geometry, materials and visual identity.`);
    } else {
      parts.push(`${kindLabel} "${el.elementName}":`);
    }
    if (el.visualStyle) parts.push(`Style directive: ${el.visualStyle}.`);
    if (el.hexPalette.length > 0) parts.push(`Enforce color palette HEX ${el.hexPalette.join(", ")}.`);
    if (el.continuityNotes) parts.push(`Notes: ${el.continuityNotes}`);
    lines.push(parts.join(" "));
  }
  return { lines, mediaIds };
}
