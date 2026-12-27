import fs from "node:fs";
import path from "node:path";
import { getDb, json, tx } from "./db.js";
import { newId } from "./ids.js";
import { kindOf, probe } from "./media.js";
import { AssetStoreError, getAssetSnapshot, snapshotAsset, verifyAssetSnapshot, type AssetSnapshot } from "./asset-store.js";
import {
  LOOK_VIEW_KINDS,
  getCharacterLook,
  resolveLookSnapshot,
  type CharacterLookRow,
  type LookAssetEntry,
  type LookSnapshot,
  type LookViewKind,
  type LookVoiceConfig,
  type LookVoiceSettings,
} from "./submission-manifest.js";

// Versioned character vault core (higgsfield build spec §3.2/§5, tasks I05–I06): look
// CRUD, validation/lock/fork/archive/default transitions, §3.2 voice-config semantics and
// the explicit legacy-character migration. The raw `presets` table stays the character
// identity; every revision lives in character_looks with unique (character_id, look_key,
// revision). Locked content is immutable — draft updates only, forks add revisions. This
// module performs no provider calls, never deletes historical bytes and has no startup
// side effects: migration runs only when explicitly invoked by the future integration.

// ---------------------------------------------------------------- limits (spec §3.2/§4.1)

export const LOOK_IMAGE_LIMITS = {
  /** H3 reference-image count rule; 1–9 required to lock. Fewer than 3 is guidance only. */
  minCount: 1,
  maxCount: 9,
  /** Conservative decimal 30 MB boundary from §4.1. */
  maxBytes: 30_000_000,
  minSidePx: 256,
  maxSidePx: 5760,
  aspectMin: 0.4,
  aspectMax: 2.5,
  /** Studio guidance threshold (§3.2): fewer than 3 references is a warning, not a rule. */
  studioGuidanceMinCount: 3,
  /** Canonical store extensions for the JPG/JPEG/PNG/WEBP set supported in v1. */
  imageExtensions: ["png", "jpg", "webp"],
} as const;

export const MIGRATED_LOOK_KEY = "default";
export const MIGRATED_LOOK_NAME = "Default · migrated";

// ---------------------------------------------------------------- types

export type LookState = "draft" | "locked" | "archived";

/**
 * A legacy reference slot whose original bytes could not be copied/hashed (missing,
 * unsupported or undecodable file). It keeps its original ordinal and stays visible with a
 * concrete repair message instead of being filtered out; it never carries a fabricated
 * hash and can never be part of a locked set.
 */
export type LegacyMissingAsset = {
  missing: true;
  displayName: string;
  ordinal: number;
  legacySourcePath: string;
  issueCode: string;
  issueMessage: string;
};

export type LookOrderedAsset = LookAssetEntry | LegacyMissingAsset;

export type LookFindingCode =
  | "MISSING_LEGACY_FILE"
  | "NOT_REGISTERED"
  | "BLOB_MISSING"
  | "UNDECODABLE"
  | "NOT_IMAGE"
  | "UNSUPPORTED_IMAGE_FORMAT"
  | "IMAGE_TOO_LARGE"
  | "IMAGE_DIMENSIONS"
  | "IMAGE_ASPECT"
  | "ORDINALS"
  | "TOO_MANY_IMAGES"
  | "DUPLICATE_HASH"
  | "FEWER_THAN_THREE_IMAGES";

export type LookFinding = { code: LookFindingCode; message: string; ordinal?: number };

export type LookImageHealth = {
  ordinal: number;
  displayName: string;
  assetSha256: string | null;
  legacySourcePath: string | null;
  /** Blob registered and managed file present on disk. */
  present: boolean;
  /** Freshly decoded by the local probe during this validation run. */
  decodable: boolean;
  mediaKind: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  aspect: number | null;
  lastCheckedAt: number | null;
  errors: LookFinding[];
  warnings: LookFinding[];
};

export type LookValidation = {
  lookRevisionId: string;
  characterId: string;
  state: LookState;
  checkedAt: number;
  /** Total ordered entries — gaps included; missing legacy references never reduce n. */
  imageCount: number;
  presentImageCount: number;
  /** No concrete errors (warnings are studio guidance and do not affect ok). */
  ok: boolean;
  /** The current content could be locked now (implies ok plus the 1–9/duplicate rules). */
  lockable: boolean;
  errors: LookFinding[];
  warnings: LookFinding[];
  lockBlockers: string[];
  images: LookImageHealth[];
};

export type CharacterLookErrorCode =
  | "CHARACTER_NOT_FOUND"
  | "LOOK_NOT_FOUND"
  | "LOOK_LOCKED"
  | "LOOK_ARCHIVED"
  | "CROSS_CHARACTER"
  | "INVALID_INPUT"
  | "VALIDATION_FAILED"
  | "ARCHIVE_REQUIRES_DEFAULT_DECISION"
  | "DEFAULT_NOT_LOCKED";

export class CharacterLookError extends Error {
  constructor(
    public readonly code: CharacterLookErrorCode,
    message: string,
    public readonly validation?: LookValidation,
  ) {
    super(message);
    this.name = "CharacterLookError";
  }
}

export type NewLookImageInput = { path: string; displayName?: string; viewKind?: LookViewKind };
export type OrderedAssetInput = { assetSha256: string; displayName?: string; viewKind?: LookViewKind };

export type LegacyMigrationImageResult = { ordinal: number; sourcePath: string; issueCode: string; issueMessage: string };

export type LegacyMigrationCharacterResult = {
  characterId: string;
  action: "created" | "skipped";
  lookRevisionId: string | null;
  reason: string;
  imagesMigrated: number;
  unresolved: LegacyMigrationImageResult[];
};

export type LegacyMigrationReport = {
  ranAt: number;
  characters: LegacyMigrationCharacterResult[];
  createdLooks: number;
  imagesMigrated: number;
  unresolvedEntries: number;
};

// ---------------------------------------------------------------- helpers

const now = () => Date.now();

function fail(code: CharacterLookErrorCode, message: string, validation?: LookValidation): never {
  throw new CharacterLookError(code, message, validation);
}

function isLegacyGap(a: LookOrderedAsset): a is LegacyMissingAsset {
  return (a as LegacyMissingAsset).missing === true;
}

function orderedAssetsOf(row: CharacterLookRow): LookOrderedAsset[] {
  return (row.orderedAssets ?? []) as LookOrderedAsset[];
}

function mustGetLook(id: string): CharacterLookRow {
  if (typeof id !== "string" || !id.trim()) fail("INVALID_INPUT", "A look revision id is required.");
  const row = getCharacterLook(id);
  if (!row) fail("LOOK_NOT_FOUND", `No look revision ${id}.`);
  return row;
}

function ensureCharacter(characterId: string): void {
  const row = getDb().prepare("SELECT id FROM presets WHERE id = ?").get(characterId) as { id: string } | undefined;
  if (!row) fail("CHARACTER_NOT_FOUND", `No character ${characterId}.`);
}

function characterDefaultLookId(characterId: string): string | null {
  const row = getDb().prepare("SELECT default_look_id FROM presets WHERE id = ?").get(characterId) as
    | { default_look_id: string | null }
    | undefined;
  return row?.default_look_id ?? null;
}

/** §6/§9 field rules: single-line, trimmed, 1–80 characters. */
function checkLookName(name: string): string {
  const v = typeof name === "string" ? name.trim() : "";
  if (!v) fail("INVALID_INPUT", "A look name is required (1–80 characters).");
  if (v.length > 80) fail("INVALID_INPUT", `Look name must be at most 80 characters (got ${v.length}).`);
  if (/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) fail("INVALID_INPUT", "Look name must be a single line without control characters.");
  return v;
}

/** Continuity notes cap from §6: 1,000 characters; CRLF normalized to LF. */
function checkContinuityNotes(notes: string | undefined): string {
  const v = (notes ?? "").replace(/\r\n/g, "\n");
  if (v.length > 1000) fail("INVALID_INPUT", `Continuity notes must be at most 1,000 characters (got ${v.length}).`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) fail("INVALID_INPUT", "Continuity notes may not contain control characters.");
  return v;
}

/** Visual style string, same single-line class as the template `look` field (600 max). */
function checkVisualLook(visual: string | null | undefined): string | null {
  if (visual == null) return null;
  const v = typeof visual === "string" ? visual.trim() : "";
  if (!v) return null;
  if (v.length > 600) fail("INVALID_INPUT", `Visual look must be at most 600 characters (got ${v.length}).`);
  if (/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) fail("INVALID_INPUT", "Visual look must be a single line without control characters.");
  return v;
}

function checkViewKind(viewKind: LookViewKind | undefined): LookViewKind | undefined {
  if (viewKind == null) return undefined;
  if (!LOOK_VIEW_KINDS.includes(viewKind)) fail("INVALID_INPUT", `Unknown viewKind ${String(viewKind)}; expected one of ${LOOK_VIEW_KINDS.join(", ")}.`);
  return viewKind;
}

function checkVoiceConfig(config: LookVoiceConfig | null | undefined): LookVoiceConfig | null {
  const problems = validateVoiceConfig(config);
  if (problems.length) fail("INVALID_INPUT", `Invalid voiceConfig: ${problems.join("; ")}`);
  return config ?? null;
}

function assertDraft(row: CharacterLookRow): void {
  if (row.state === "locked") fail("LOOK_LOCKED", `Look "${row.displayName}" is locked; fork it to edit (its content is immutable).`);
  if (row.state === "archived") fail("LOOK_ARCHIVED", `Look "${row.displayName}" is archived; archived looks are not offered for new selection.`);
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Error && /UNIQUE constraint failed/i.test(e.message);
}

function insertLookRow(input: {
  characterId: string;
  lookKey: string;
  displayName: string;
  orderedAssets: LookOrderedAsset[];
  continuityNotes: string;
  visualLook: string | null;
  voiceConfig: LookVoiceConfig | null;
  revision?: number;
  state?: LookState;
  lockedAt?: number | null;
}): string {
  const id = newId("look");
  const t = now();
  getDb()
    .prepare(
      `INSERT INTO character_looks (id, character_id, look_key, revision, display_name, state, ordered_assets_json,
         continuity_notes, visual_look, voice_config_json, created_at, updated_at, locked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.characterId,
      input.lookKey,
      input.revision ?? 1,
      input.displayName,
      input.state ?? "draft",
      JSON.stringify(input.orderedAssets),
      input.continuityNotes,
      input.visualLook,
      input.voiceConfig ? JSON.stringify(input.voiceConfig) : null,
      t,
      t,
      input.lockedAt ?? null,
    );
  return id;
}

/**
 * Insert the next revision of an existing look_key inside one transaction. The revision is
 * computed from MAX(revision) and retried if a concurrent writer claimed the same slot, so
 * the UNIQUE (character_id, look_key, revision) constraint holds under contention.
 */
function insertNextRevision(input: {
  characterId: string;
  lookKey: string;
  displayName: string;
  orderedAssets: LookOrderedAsset[];
  continuityNotes: string;
  visualLook: string | null;
  voiceConfig: LookVoiceConfig | null;
}): string {
  const d = getDb();
  return tx(() => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const max = d
        .prepare("SELECT MAX(revision) AS r FROM character_looks WHERE character_id = ? AND look_key = ?")
        .get(input.characterId, input.lookKey) as { r: number | null };
      const revision = (max.r ?? 0) + 1;
      try {
        return insertLookRow({ ...input, revision });
      } catch (e) {
        if (isUniqueViolation(e)) continue;
        throw e;
      }
    }
    fail("INVALID_INPUT", `Could not allocate a unique revision for look ${input.lookKey}; retry.`);
  });
}

// ---------------------------------------------------------------- validation (§3.2 health + §4.1 rules)

async function validateRow(row: CharacterLookRow): Promise<LookValidation> {
  const checkedAt = now();
  const assets = orderedAssetsOf(row);
  const errors: LookFinding[] = [];
  const warnings: LookFinding[] = [];
  const lockBlockers: string[] = [];
  const images: LookImageHealth[] = [];

  const ordinals = assets.map((a) => a.ordinal).sort((a, b) => a - b);
  if (ordinals.some((o, i) => o !== i + 1)) {
    const message = `Reference ordinals must be contiguous 1..${assets.length}.`;
    errors.push({ code: "ORDINALS", message });
    lockBlockers.push(message);
  }

  const seen = new Set<string>();
  let duplicates = false;
  for (const entry of assets) {
    if (isLegacyGap(entry)) {
      const message =
        `Reference ${entry.ordinal} ("${entry.displayName}") has no copied bytes: ${entry.issueMessage} ` +
        `(legacy path ${entry.legacySourcePath}). Re-add the image to this draft to repair it.`;
      const finding: LookFinding = { code: "MISSING_LEGACY_FILE", message, ordinal: entry.ordinal };
      errors.push(finding);
      lockBlockers.push(message);
      images.push({
        ordinal: entry.ordinal,
        displayName: entry.displayName,
        assetSha256: null,
        legacySourcePath: entry.legacySourcePath,
        present: false,
        decodable: false,
        mediaKind: null,
        bytes: null,
        width: null,
        height: null,
        aspect: null,
        lastCheckedAt: null,
        errors: [finding],
        warnings: [],
      });
      continue;
    }

    const label = `Reference ${entry.ordinal} ("${entry.displayName}")`;
    const imgErrors: LookFinding[] = [];
    let snapshot: AssetSnapshot | null = null;
    try {
      snapshot = getAssetSnapshot(entry.assetSha256);
    } catch {
      snapshot = null;
    }

    let present = false;
    let decodable = false;
    let bytes: number | null = null;
    let width: number | null = null;
    let height: number | null = null;
    let aspect: number | null = null;
    let mediaKind: string | null = null;
    let lastCheckedAt: number | null = null;

    if (!snapshot) {
      imgErrors.push({ code: "NOT_REGISTERED", message: `${label} sha256 ${entry.assetSha256} is not registered in the managed asset store.`, ordinal: entry.ordinal });
    } else {
      mediaKind = snapshot.mediaKind;
      if (snapshot.mediaKind !== "image") {
        imgErrors.push({ code: "NOT_IMAGE", message: `${label} is a ${snapshot.mediaKind}; a look holds images only.`, ordinal: entry.ordinal });
      } else {
        const ext = snapshot.relativePath.split(".").pop() ?? "";
        if (!(LOOK_IMAGE_LIMITS.imageExtensions as readonly string[]).includes(ext)) {
          imgErrors.push({ code: "UNSUPPORTED_IMAGE_FORMAT", message: `${label} is stored as .${ext}; only JPG, JPEG, PNG and WEBP references are supported.`, ordinal: entry.ordinal });
        }
        if (fs.existsSync(snapshot.path)) {
          present = true;
          bytes = snapshot.bytes;
          try {
            const pr = await probe(snapshot.path);
            lastCheckedAt = checkedAt;
            if (pr.kind === "image" && pr.width && pr.height) {
              decodable = true;
              width = pr.width;
              height = pr.height;
              aspect = width / height;
              if (pr.bytes > LOOK_IMAGE_LIMITS.maxBytes) {
                imgErrors.push({ code: "IMAGE_TOO_LARGE", message: `${label} is ${pr.bytes.toLocaleString("en-US")} bytes; the H3 limit is 30,000,000 bytes per image.`, ordinal: entry.ordinal });
              }
              if (Math.min(width, height) < LOOK_IMAGE_LIMITS.minSidePx || Math.max(width, height) > LOOK_IMAGE_LIMITS.maxSidePx) {
                imgErrors.push({ code: "IMAGE_DIMENSIONS", message: `${label} must be ${LOOK_IMAGE_LIMITS.minSidePx}–${LOOK_IMAGE_LIMITS.maxSidePx} px per side (got ${width}×${height}).`, ordinal: entry.ordinal });
              }
              if (aspect < LOOK_IMAGE_LIMITS.aspectMin || aspect > LOOK_IMAGE_LIMITS.aspectMax) {
                imgErrors.push({ code: "IMAGE_ASPECT", message: `${label} aspect ratio must be ${LOOK_IMAGE_LIMITS.aspectMin}–${LOOK_IMAGE_LIMITS.aspectMax} (got ${aspect.toFixed(3)}).`, ordinal: entry.ordinal });
              }
            } else {
              imgErrors.push({ code: "UNDECODABLE", message: `${label} has no usable image dimensions.`, ordinal: entry.ordinal });
            }
          } catch (e) {
            imgErrors.push({ code: "UNDECODABLE", message: `${label} could not be decoded: ${e instanceof Error ? e.message : String(e)}.`, ordinal: entry.ordinal });
          }
        } else {
          imgErrors.push({ code: "BLOB_MISSING", message: `${label} managed bytes are missing from the asset store (${snapshot.relativePath}).`, ordinal: entry.ordinal });
        }
      }
    }

    if (seen.has(entry.assetSha256)) duplicates = true;
    else seen.add(entry.assetSha256);

    errors.push(...imgErrors);
    lockBlockers.push(...imgErrors.map((e) => e.message));
    images.push({
      ordinal: entry.ordinal,
      displayName: entry.displayName,
      assetSha256: entry.assetSha256,
      legacySourcePath: null,
      present,
      decodable,
      mediaKind,
      bytes,
      width,
      height,
      aspect,
      lastCheckedAt,
      errors: imgErrors,
      warnings: [],
    });
  }

  const count = assets.length;
  if (count > LOOK_IMAGE_LIMITS.maxCount) {
    const message = `This look holds ${count} images; at most ${LOOK_IMAGE_LIMITS.maxCount} are accepted per character look.`;
    errors.push({ code: "TOO_MANY_IMAGES", message });
    lockBlockers.push(message);
  }
  if (count < LOOK_IMAGE_LIMITS.studioGuidanceMinCount) {
    warnings.push({
      code: "FEWER_THAN_THREE_IMAGES",
      message: `Studio guidance: ${count} reference ${count === 1 ? "image" : "images"}; 3–5 recommended. This is not a provider limit.`,
    });
  }
  if (duplicates) {
    warnings.push({
      code: "DUPLICATE_HASH",
      message: "Studio guidance: the same file occupies more than one reference index.",
    });
    lockBlockers.push("A repeated file may not occupy two reference indices in a locked look; remove the duplicate reference.");
  }
  if (count < LOOK_IMAGE_LIMITS.minCount) {
    lockBlockers.push(`A look requires ${LOOK_IMAGE_LIMITS.minCount}–${LOOK_IMAGE_LIMITS.maxCount} images to lock (currently ${count}).`);
  }

  return {
    lookRevisionId: row.id,
    characterId: row.characterId,
    state: row.state,
    checkedAt,
    imageCount: count,
    presentImageCount: images.filter((i) => i.present && i.decodable && i.errors.length === 0).length,
    ok: errors.length === 0,
    lockable: lockBlockers.length === 0,
    errors,
    warnings,
    lockBlockers,
    images,
  };
}

/** Local health/lock validation for one look revision. No provider call is made. */
export async function validateLook(lookRevisionId: string): Promise<LookValidation> {
  return validateRow(mustGetLook(lookRevisionId));
}

// ---------------------------------------------------------------- list/get

/** Look revisions of one character. Archived rows are returned only on explicit request. */
export function listLooks(characterId: string, opts: { includeArchived?: boolean } = {}): CharacterLookRow[] {
  ensureCharacter(characterId);
  const rows = listLooksRaw(characterId);
  return opts.includeArchived ? rows : rows.filter((r) => r.state !== "archived");
}

function listLooksRaw(characterId: string): CharacterLookRow[] {
  return (
    getDb()
      .prepare("SELECT * FROM character_looks WHERE character_id = ? ORDER BY created_at, revision")
      .all(characterId) as Record<string, unknown>[]
  ).map((r) => getCharacterLook(r.id as string)!);
}

/** Any revision by id, including archived ones (historical data stays reachable). */
export function getLook(lookRevisionId: string): CharacterLookRow | null {
  return mustGetLookOptional(lookRevisionId);
}

function mustGetLookOptional(id: string): CharacterLookRow | null {
  if (typeof id !== "string" || !id.trim()) return null;
  return getCharacterLook(id);
}

// ---------------------------------------------------------------- create / fork

/** Create a new draft look (revision 1 of a fresh server-generated look_key). */
export async function createDraftLook(input: {
  characterId: string;
  name: string;
  continuityNotes?: string;
  visualLook?: string | null;
  voiceConfig?: LookVoiceConfig | null;
}): Promise<CharacterLookRow> {
  ensureCharacter(input.characterId);
  const displayName = checkLookName(input.name);
  const continuityNotes = checkContinuityNotes(input.continuityNotes);
  const visualLook = checkVisualLook(input.visualLook);
  const voiceConfig = checkVoiceConfig(input.voiceConfig);
  const id = insertLookRow({
    characterId: input.characterId,
    lookKey: newId("lookkey"),
    displayName,
    orderedAssets: [],
    continuityNotes,
    visualLook,
    voiceConfig,
  });
  return mustGetLook(id);
}

/**
 * Fork a draft or locked revision into a new draft of the same character and look_key
 * (revision = MAX+1). The source stays untouched; archived looks are not offered.
 * `characterId`, when supplied, must match the source look's character.
 */
export async function forkLookRevision(input: {
  fromLookRevisionId: string;
  characterId?: string;
  name?: string;
}): Promise<CharacterLookRow> {
  const source = mustGetLook(input.fromLookRevisionId);
  if (input.characterId && input.characterId !== source.characterId) {
    fail("CROSS_CHARACTER", `Look ${source.id} belongs to character ${source.characterId}; it cannot be forked into character ${input.characterId}.`);
  }
  if (source.state === "archived") {
    fail("LOOK_ARCHIVED", `Look "${source.displayName}" is archived; archived looks are not offered for new selection.`);
  }
  const displayName = input.name !== undefined ? checkLookName(input.name) : source.displayName;
  const id = insertNextRevision({
    characterId: source.characterId,
    lookKey: source.lookKey,
    displayName,
    orderedAssets: orderedAssetsOf(source),
    continuityNotes: source.continuityNotes,
    visualLook: source.visualLook,
    voiceConfig: source.voiceConfig,
  });
  return mustGetLook(id);
}

// ---------------------------------------------------------------- draft edits

/**
 * Atomic draft-only update of name, continuity notes, visual style, ordered assets
 * (reorder/remove/replace) and voice overrides. Locked looks return LOOK_LOCKED, archived
 * LOOK_ARCHIVED; nothing is written when any field is invalid.
 */
export async function updateDraftLook(
  lookRevisionId: string,
  patch: {
    name?: string;
    continuityNotes?: string;
    visualLook?: string | null;
    orderedAssets?: OrderedAssetInput[];
    voiceConfig?: LookVoiceConfig | null;
  },
): Promise<CharacterLookRow> {
  const row = mustGetLook(lookRevisionId);
  assertDraft(row);

  const displayName = patch.name !== undefined ? checkLookName(patch.name) : row.displayName;
  const continuityNotes = patch.continuityNotes !== undefined ? checkContinuityNotes(patch.continuityNotes) : row.continuityNotes;
  const visualLook = patch.visualLook !== undefined ? checkVisualLook(patch.visualLook) : row.visualLook;
  const voiceConfig = patch.voiceConfig !== undefined ? checkVoiceConfig(patch.voiceConfig) : row.voiceConfig;

  let orderedAssets: LookOrderedAsset[];
  if (patch.orderedAssets !== undefined) {
    if (patch.orderedAssets.length > LOOK_IMAGE_LIMITS.maxCount) {
      fail("INVALID_INPUT", `A look holds at most ${LOOK_IMAGE_LIMITS.maxCount} images (got ${patch.orderedAssets.length}).`);
    }
    orderedAssets = patch.orderedAssets.map((entry, i) => {
      if (typeof entry.assetSha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.assetSha256)) {
        fail("INVALID_INPUT", `Ordered asset ${i + 1} needs a 64-character lowercase hex sha256.`);
      }
      const snapshot = getAssetSnapshot(entry.assetSha256);
      if (!snapshot) fail("INVALID_INPUT", `Ordered asset ${i + 1} (${entry.assetSha256}) is not registered in the managed asset store.`);
      if (snapshot.mediaKind !== "image") {
        fail("INVALID_INPUT", `Ordered asset ${i + 1} is a ${snapshot.mediaKind}; a look holds images only.`);
      }
      const viewKind = checkViewKind(entry.viewKind);
      const out: LookAssetEntry = {
        assetSha256: entry.assetSha256,
        displayName: entry.displayName?.trim() || `Reference ${i + 1}`,
        ordinal: i + 1,
      };
      if (viewKind) out.viewKind = viewKind;
      return out;
    });
  } else {
    orderedAssets = orderedAssetsOf(row);
  }

  return tx(() => {
    const current = mustGetLook(lookRevisionId);
    assertDraft(current);
    getDb()
      .prepare(
        `UPDATE character_looks SET display_name = ?, ordered_assets_json = ?, continuity_notes = ?, visual_look = ?,
           voice_config_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        displayName,
        JSON.stringify(orderedAssets),
        continuityNotes,
        visualLook,
        voiceConfig ? JSON.stringify(voiceConfig) : null,
        now(),
        lookRevisionId,
      );
    return mustGetLook(lookRevisionId);
  });
}

/**
 * Add one image to a draft look: the source bytes are copied/hashed into the managed asset
 * store first (so later source edits cannot affect the look), then appended at ordinal n+1.
 */
export async function addLookImage(
  lookRevisionId: string,
  sourcePath: string,
  opts: { displayName?: string; viewKind?: LookViewKind } = {},
): Promise<CharacterLookRow> {
  const row = mustGetLook(lookRevisionId);
  assertDraft(row);
  if (kindOf(sourcePath) !== "image") {
    fail("INVALID_INPUT", `A look image must be a JPG, JPEG, PNG or WEBP file: ${path.basename(String(sourcePath))}`);
  }
  const assets = orderedAssetsOf(row);
  if (assets.length >= LOOK_IMAGE_LIMITS.maxCount) {
    fail("INVALID_INPUT", `A reference set holds at most ${LOOK_IMAGE_LIMITS.maxCount} images (H3 limit).`);
  }

  const snapshot = await snapshotAsset(sourcePath);
  if (snapshot.mediaKind !== "image") {
    fail("INVALID_INPUT", `A look holds images only; ${path.basename(String(sourcePath))} is a ${snapshot.mediaKind}.`);
  }
  const entry: LookAssetEntry = {
    assetSha256: snapshot.sha256,
    displayName: opts.displayName?.trim() || path.basename(String(sourcePath)),
    ordinal: assets.length + 1,
  };
  const viewKind = checkViewKind(opts.viewKind);
  if (viewKind) entry.viewKind = viewKind;

  return tx(() => {
    const current = mustGetLook(lookRevisionId);
    assertDraft(current);
    const currentAssets = orderedAssetsOf(current);
    if (currentAssets.length >= LOOK_IMAGE_LIMITS.maxCount) {
      fail("INVALID_INPUT", `A reference set holds at most ${LOOK_IMAGE_LIMITS.maxCount} images (H3 limit).`);
    }
    const stored: LookAssetEntry = { ...entry, ordinal: currentAssets.length + 1 };
    getDb()
      .prepare("UPDATE character_looks SET ordered_assets_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify([...currentAssets, stored]), now(), lookRevisionId);
    return mustGetLook(lookRevisionId);
  });
}

// ---------------------------------------------------------------- lock

/**
 * Validate a draft and freeze it: state becomes locked with locked_at, and the content can
 * no longer change through this service. Re-locking an already-locked look is idempotent
 * when its content still validates. Returns the I01 resolveLookSnapshot view so manifests
 * and jobs freeze exactly these bytes.
 */
export async function lockLook(lookRevisionId: string): Promise<{ look: CharacterLookRow; validation: LookValidation; snapshot: LookSnapshot }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = mustGetLook(lookRevisionId);
    if (row.state === "archived") fail("LOOK_ARCHIVED", `Look "${row.displayName}" is archived; archived looks are not offered for new selection.`);

    const validation = await validateRow(row);
    if (row.state === "locked") {
      if (!validation.lockable) {
        fail("VALIDATION_FAILED", `Locked look "${row.displayName}" no longer validates: ${validation.lockBlockers.join("; ")}`, validation);
      }
      return { look: row, validation, snapshot: resolveLookSnapshot({ lookRevisionId }) };
    }
    if (!validation.lockable) {
      fail("VALIDATION_FAILED", `Look "${row.displayName}" cannot be locked: ${validation.lockBlockers.join("; ")}`, validation);
    }

    // Content integrity: verify every stored digest against its managed bytes before freezing.
    for (const entry of orderedAssetsOf(row)) {
      if (isLegacyGap(entry)) continue;
      try {
        await verifyAssetSnapshot(getAssetSnapshot(entry.assetSha256)!);
      } catch (e) {
        const message = e instanceof AssetStoreError ? e.message : e instanceof Error ? e.message : String(e);
        const failed = { ...validation, lockable: false, lockBlockers: [...validation.lockBlockers, message] };
        fail("VALIDATION_FAILED", `Look "${row.displayName}" cannot be locked: ${message}`, failed);
      }
    }

    const frozenJson = JSON.stringify(orderedAssetsOf(row));
    const updated = tx(() => {
      const current = mustGetLook(lookRevisionId);
      if (current.state === "locked") return "raced-locked" as const;
      if (current.state === "archived") fail("LOOK_ARCHIVED", `Look "${current.displayName}" was archived while locking.`);
      if (JSON.stringify(orderedAssetsOf(current)) !== frozenJson) return "raced-content" as const;
      getDb()
        .prepare("UPDATE character_looks SET state = 'locked', locked_at = ?, updated_at = ? WHERE id = ? AND state = 'draft'")
        .run(now(), now(), lookRevisionId);
      return "locked" as const;
    });
    if (updated === "locked") {
      const look = mustGetLook(lookRevisionId);
      return { look, validation, snapshot: resolveLookSnapshot({ lookRevisionId }) };
    }
    // A concurrent edit/archive won the race; re-read and retry.
  }
  fail("INVALID_INPUT", `Look ${lookRevisionId} kept changing while locking; retry.`);
}

// ---------------------------------------------------------------- archive / default

/**
 * Archive a draft or locked look: it disappears from new-selection listings while all
 * bytes, rows and history stay intact. Archiving the character's default requires an
 * explicit decision — a replacement look revision id, or null to clear the default.
 * Another look is never silently chosen.
 */
export async function archiveLook(
  lookRevisionId: string,
  decision: { newDefaultLookRevisionId?: string | null } = {},
): Promise<{ look: CharacterLookRow; defaultLookId: string | null }> {
  const row = mustGetLook(lookRevisionId);
  if (row.state === "archived") {
    return { look: row, defaultLookId: characterDefaultLookId(row.characterId) };
  }

  let replacementId: string | null = null;
  const isDefault = characterDefaultLookId(row.characterId) === lookRevisionId;
  if (isDefault) {
    if (!("newDefaultLookRevisionId" in decision)) {
      fail(
        "ARCHIVE_REQUIRES_DEFAULT_DECISION",
        `Look "${row.displayName}" is ${row.characterId}'s default; pass an explicit replacement look revision or null to clear the default.`,
      );
    }
    if (decision.newDefaultLookRevisionId != null) {
      const replacement = mustGetLook(decision.newDefaultLookRevisionId);
      if (replacement.characterId !== row.characterId) {
        fail("CROSS_CHARACTER", `Look ${replacement.id} belongs to character ${replacement.characterId}; it cannot become character ${row.characterId}'s default.`);
      }
      if (replacement.state === "draft") fail("DEFAULT_NOT_LOCKED", `Look "${replacement.displayName}" is still a draft; a default look must be locked.`);
      if (replacement.state === "archived") fail("LOOK_ARCHIVED", `Look "${replacement.displayName}" is archived; archived looks are not offered for new selection.`);
      replacementId = replacement.id;
    }
  }

  const defaultLookId = tx(() => {
    const d = getDb();
    d.prepare("UPDATE character_looks SET state = 'archived', updated_at = ? WHERE id = ? AND state != 'archived'").run(now(), lookRevisionId);
    if (isDefault) {
      if (replacementId) d.prepare("UPDATE presets SET default_look_id = ?, updated_at = ? WHERE id = ?").run(replacementId, now(), row.characterId);
      else d.prepare("UPDATE presets SET default_look_id = NULL, updated_at = ? WHERE id = ?").run(now(), row.characterId);
    }
    return isDefault ? replacementId : characterDefaultLookId(row.characterId);
  });
  return { look: mustGetLook(lookRevisionId), defaultLookId };
}

/** Make a locked, non-archived look of this character the default. Affects future forms only. */
export function setDefaultLook(characterId: string, lookRevisionId: string): { characterId: string; defaultLookId: string } {
  ensureCharacter(characterId);
  const look = mustGetLook(lookRevisionId);
  if (look.characterId !== characterId) {
    fail("CROSS_CHARACTER", `Look ${look.id} belongs to character ${look.characterId}; it cannot become character ${characterId}'s default.`);
  }
  if (look.state === "draft") fail("DEFAULT_NOT_LOCKED", `Look "${look.displayName}" is still a draft; a default look must be locked.`);
  if (look.state === "archived") fail("LOOK_ARCHIVED", `Look "${look.displayName}" is archived; archived looks are not offered for new selection.`);
  getDb().prepare("UPDATE presets SET default_look_id = ?, updated_at = ? WHERE id = ?").run(look.id, now(), characterId);
  return { characterId, defaultLookId: look.id };
}

/** Explicitly clear a character's default look pointer. */
export function clearDefaultLook(characterId: string): { characterId: string; defaultLookId: null } {
  ensureCharacter(characterId);
  getDb().prepare("UPDATE presets SET default_look_id = NULL, updated_at = ? WHERE id = ?").run(now(), characterId);
  return { characterId, defaultLookId: null };
}

// ---------------------------------------------------------------- voice config (§3.2 exact shape)

const VOICE_SETTING_KEYS = ["stability", "similarity_boost"] as const;

/**
 * Validate the exact §3.2 voiceConfig shape: `{voiceId: string|null,
 * settingsByModel: {[modelId]: {stability?: number|null, similarity_boost?: number|null}}}`.
 * Unknown fields/setting keys, non-finite or out-of-[0,1] numbers are rejected. Returns the
 * concrete problems; an empty list means valid.
 */
export function validateVoiceConfig(config: unknown): string[] {
  if (config == null) return [];
  if (typeof config !== "object" || Array.isArray(config)) return ["voiceConfig must be an object {voiceId, settingsByModel}"];
  const c = config as Record<string, unknown>;
  const problems: string[] = [];
  for (const k of Object.keys(c)) {
    if (k !== "voiceId" && k !== "settingsByModel") problems.push(`unknown voiceConfig field "${k}"; the exact shape is {voiceId, settingsByModel}`);
  }
  if ("voiceId" in c) {
    const v = c.voiceId;
    if (v !== null && (typeof v !== "string" || !v.trim())) problems.push("voiceId must be a nonempty string or null");
  }
  const sbm = c.settingsByModel;
  if (sbm === undefined) return problems;
  return [...problems, ...validateSettingsByModel(sbm)];
}

/**
 * The `settingsByModel` half of the shape on its own — the character-level
 * `presets.voice_settings_by_model` map. Same rules: resolved-model keys, only stability and
 * similarity_boost, finite numbers in [0,1] or an explicit null (which clears the override).
 */
export function validateSettingsByModel(settingsByModel: unknown): string[] {
  if (settingsByModel == null) return [];
  if (typeof settingsByModel !== "object" || Array.isArray(settingsByModel)) {
    return ["settings must be an object keyed by resolved model id"];
  }
  const problems: string[] = [];
  for (const [model, settings] of Object.entries(settingsByModel as Record<string, unknown>)) {
    if (!model.trim()) problems.push("settings keys must be nonempty resolved model ids");
    if (settings == null || typeof settings !== "object" || Array.isArray(settings)) {
      problems.push(`settings["${model}"] must be an object`);
      continue;
    }
    for (const [k, v] of Object.entries(settings as Record<string, unknown>)) {
      if (!(VOICE_SETTING_KEYS as readonly string[]).includes(k)) {
        problems.push(`unknown voice setting "${k}" for model ${model}; v1 supports only stability and similarity_boost`);
        continue;
      }
      if (v === null) continue;
      if (typeof v !== "number" || !Number.isFinite(v)) problems.push(`voice setting ${model}.${k} must be a number in [0,1] or null`);
      else if (v < 0 || v > 1) problems.push(`voice setting ${model}.${k} must be within [0,1] (got ${v})`);
    }
  }
  return problems;
}

/**
 * Resolve the effective voice for a look: a null look voiceId inherits the character's
 * existing presets.voice_id; a missing model setting inherits the character-level setting;
 * an explicit null removes the override (provider default). Only concrete numbers are
 * returned — anything resolved to "omit" is absent so callers can omit voice_settings.
 */
export function resolveLookVoice(input: {
  voiceConfig: LookVoiceConfig | null;
  characterVoiceId?: string | null;
  characterSettingsByModel?: Record<string, LookVoiceSettings> | null;
}): { voiceId: string | null; settingsByModel: Record<string, { stability?: number; similarity_boost?: number }> } {
  const problems = validateVoiceConfig(input.voiceConfig);
  const characterProblems = validateVoiceConfig({ voiceId: null, settingsByModel: input.characterSettingsByModel ?? {} });
  const all = [...problems, ...characterProblems];
  if (all.length) fail("INVALID_INPUT", `Invalid voiceConfig: ${all[0]}${all.length > 1 ? ` (+${all.length - 1} more)` : ""}`);

  const look = input.voiceConfig ?? { voiceId: null, settingsByModel: {} };
  const voiceId = look.voiceId != null ? look.voiceId : (input.characterVoiceId ?? null);
  const effective: Record<string, { stability?: number; similarity_boost?: number }> = {};
  const models = new Set([...Object.keys(input.characterSettingsByModel ?? {}), ...Object.keys(look.settingsByModel ?? {})]);
  for (const model of models) {
    const merged: { stability?: number; similarity_boost?: number } = {};
    for (const key of VOICE_SETTING_KEYS) {
      const lookValue = look.settingsByModel?.[model]?.[key];
      const characterValue = input.characterSettingsByModel?.[model]?.[key];
      const chosen = lookValue !== undefined ? lookValue : characterValue;
      if (typeof chosen === "number") merged[key] = chosen;
    }
    if (Object.keys(merged).length) effective[model] = merged;
  }
  return { voiceId, settingsByModel: effective };
}

// ---------------------------------------------------------------- legacy migration (§5 procedure 2)

/**
 * Explicit, idempotent migration of legacy `presets` rows into draft default looks.
 * Callable only by the future startup/integration; importing this module migrates nothing.
 *
 * For each character: creates "Default · migrated" revision 1 as a DRAFT, copies/hashes the
 * present reference files into managed blobs in their original order, and keeps missing or
 * invalid legacy entries visible at their original ordinal with a repair message (the raw
 * preset rows are queried directly — desk presetRow would silently filter missing files).
 * Preset ids/names/voice and old job records are untouched; the existing default look
 * pointer is never overwritten; nothing is marked locked or replayable and no hash is
 * fabricated. The migrated voiceConfig is `{voiceId: null, settingsByModel: {}}` so the
 * look inherits the character's existing presets.voice_id instead of duplicating it.
 */
export async function migrateLegacyCharacters(): Promise<LegacyMigrationReport> {
  const d = getDb();
  const presets = d
    .prepare("SELECT id, name, voice_id, ref_images, look_prompt, default_look_id FROM presets ORDER BY created_at, id")
    .all() as Array<{ id: string; name: string; voice_id: string | null; ref_images: string | null; look_prompt: string | null; default_look_id: string | null }>;

  const characters: LegacyMigrationCharacterResult[] = [];
  for (const p of presets) {
    if (p.default_look_id && getCharacterLook(p.default_look_id)) {
      characters.push({ characterId: p.id, action: "skipped", lookRevisionId: p.default_look_id, reason: "already migrated: existing default look", imagesMigrated: 0, unresolved: [] });
      continue;
    }
    const prior = d
      .prepare("SELECT id, revision, state FROM character_looks WHERE character_id = ? AND look_key = ? ORDER BY revision")
      .all(p.id, MIGRATED_LOOK_KEY) as Array<{ id: string; revision: number; state: string }>;
    if (prior.length) {
      // A previous run created revisions but never pointed the preset at them (or the
      // pointer dangles): ensure the pointer without overwriting an existing default.
      const candidate = [...prior].reverse().find((r) => r.state !== "archived") ?? prior[prior.length - 1];
      d.prepare("UPDATE presets SET default_look_id = ?, updated_at = ? WHERE id = ? AND default_look_id IS NULL").run(candidate.id, now(), p.id);
      characters.push({ characterId: p.id, action: "skipped", lookRevisionId: candidate.id, reason: "default look revisions already exist; pointer ensured without overwriting", imagesMigrated: 0, unresolved: [] });
      continue;
    }

    const refs = json<string[]>(p.ref_images, []);
    const entries: LookOrderedAsset[] = [];
    const unresolved: LegacyMigrationImageResult[] = [];
    let imagesMigrated = 0;
    for (const [i, ref] of refs.entries()) {
      const displayName = path.basename(ref);
      if (kindOf(ref) !== "image") {
        const issueCode = "UNSUPPORTED_MEDIA";
        const issueMessage = `legacy reference is not a JPG, JPEG, PNG or WEBP image: ${displayName}`;
        entries.push({ missing: true, displayName, ordinal: i + 1, legacySourcePath: ref, issueCode, issueMessage });
        unresolved.push({ ordinal: i + 1, sourcePath: ref, issueCode, issueMessage });
        continue;
      }
      try {
        const snapshot = await snapshotAsset(ref);
        entries.push({ assetSha256: snapshot.sha256, displayName, ordinal: i + 1 });
        imagesMigrated++;
      } catch (e) {
        const issueCode = e instanceof AssetStoreError ? e.code : "COPY_FAILED";
        const issueMessage = e instanceof Error ? e.message : String(e);
        entries.push({ missing: true, displayName, ordinal: i + 1, legacySourcePath: ref, issueCode, issueMessage });
        unresolved.push({ ordinal: i + 1, sourcePath: ref, issueCode, issueMessage });
      }
    }

    const id = tx(() => {
      const lookId = insertLookRow({
        characterId: p.id,
        lookKey: MIGRATED_LOOK_KEY,
        displayName: MIGRATED_LOOK_NAME,
        orderedAssets: entries,
        continuityNotes: "",
        visualLook: p.look_prompt ?? null,
        voiceConfig: { voiceId: null, settingsByModel: {} },
      });
      // Fill the default only when it is still unset; never overwrite an existing default look.
      d.prepare("UPDATE presets SET default_look_id = ?, updated_at = ? WHERE id = ? AND default_look_id IS NULL").run(lookId, now(), p.id);
      return lookId;
    });
    characters.push({ characterId: p.id, action: "created", lookRevisionId: id, reason: "created draft default look from legacy preset", imagesMigrated, unresolved });
  }

  return {
    ranAt: now(),
    characters,
    createdLooks: characters.filter((c) => c.action === "created").length,
    imagesMigrated: characters.reduce((sum, c) => sum + c.imagesMigrated, 0),
    unresolvedEntries: characters.reduce((sum, c) => sum + c.unresolved.length, 0),
  };
}
