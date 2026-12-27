import fs from "node:fs";
import path from "node:path";
import { getDb, json } from "./db.js";
import { dataRelativePath, getDataDir, insideDataDir } from "./paths.js";
import { redact } from "./log.js";
import { AssetStoreError, getAssetSnapshot, snapshotAsset } from "./asset-store.js";
import { ensureLegacyLookMigration } from "./look-migration.js";
import {
  CharacterLookError,
  archiveLook,
  createDraftLook,
  forkLookRevision,
  getLook,
  listLooks,
  lockLook,
  resolveLookVoice,
  setDefaultLook,
  updateDraftLook,
  validateLook,
  type LegacyMissingAsset,
  type LegacyMigrationReport,
  type LookFinding,
  type LookImageHealth,
  type LookOrderedAsset,
  type LookValidation,
} from "./character-looks.js";
import type {
  CharacterLookRow,
  LookAssetEntry,
  LookSnapshot,
  LookViewKind,
  LookVoiceConfig,
  LookVoiceSettings,
} from "./submission-manifest.js";

// Shared look adapter policy for the two front doors (higgsfield build spec §3.2/§6/§9,
// task I06a). HTTP routes and the h3_list_character_looks MCP tool both come through here so
// they share one DTO, one feature-flag gate and one error mapping. Mutating operations require
// the server-authoritative `characterLooks` flag; historical locked look data stays readable
// while the flag is off. Nothing here calls a provider, needs an API key or rewrites live data
// unless the flag is enabled (then the explicit, idempotent legacy migration runs once).

// ---------------------------------------------------------------- errors (§9 structured DTO)

export type LookApiErrorBody = {
  error: string;
  code: string;
  retryable: boolean;
  fields?: Record<string, string>;
  validation?: LookValidation;
};

/** One normalized app error; `status`/`code` are the public contract. */
export class LookApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra: { retryable?: boolean; fields?: Record<string, string>; validation?: LookValidation } = {},
  ) {
    super(message);
    this.name = "LookApiError";
  }
}

const CORE_STATUS: Record<string, number> = {
  CHARACTER_NOT_FOUND: 404,
  LOOK_NOT_FOUND: 404,
  LOOK_LOCKED: 409,
  LOOK_ARCHIVED: 409,
  CROSS_CHARACTER: 409,
  INVALID_INPUT: 422,
  VALIDATION_FAILED: 422,
  ARCHIVE_REQUIRES_DEFAULT_DECISION: 409,
  DEFAULT_NOT_LOCKED: 409,
};

const CORE_CODE: Record<string, string> = {
  ARCHIVE_REQUIRES_DEFAULT_DECISION: "DEFAULT_DECISION_REQUIRED",
  INVALID_INPUT: "INVALID_LOOK_INPUT",
};

/** Map core service errors (also raised through compatibility routes) to the public DTO. */
export function normalizeLookError(err: unknown): LookApiError | null {
  if (err instanceof LookApiError) return err;
  if (err instanceof CharacterLookError) {
    return new LookApiError(CORE_STATUS[err.code] ?? 422, CORE_CODE[err.code] ?? err.code, err.message, {
      retryable: false,
      validation: err.validation,
    });
  }
  if (err instanceof AssetStoreError) {
    return new LookApiError(422, err.code, err.message, { retryable: false });
  }
  if (err instanceof Error && /^Look ".*" is locked/.test(err.message)) {
    return new LookApiError(409, "LOOK_LOCKED", err.message, { retryable: false });
  }
  return null;
}

/** Response body for the Hono error handler; null means "not a look-domain error". */
export function lookErrorResponse(err: unknown): { status: number; body: LookApiErrorBody } | null {
  const e = normalizeLookError(err);
  if (!e) return null;
  return {
    status: e.status,
    body: {
      error: redact(e.message),
      code: e.code,
      retryable: e.extra.retryable ?? false,
      ...(e.extra.fields ? { fields: e.extra.fields } : {}),
      ...(e.extra.validation ? { validation: e.extra.validation } : {}),
    },
  };
}

// ---------------------------------------------------------------- lazy legacy migration

/**
 * Lazy, explicit migration (shared with the dashboard status read): runs once per process.
 * Migration is idempotent and preserves missing legacy entries.
 */
export function ensureCharacterLookMigration(): Promise<LegacyMigrationReport> {
  return ensureLegacyLookMigration();
}

// ---------------------------------------------------------------- DTOs (§3.2/§6)

export type CharacterLookAssetDTO = {
  ordinal: number;
  displayName: string;
  viewKind: LookViewKind | null;
  /** Content hash of the managed bytes; null (never fabricated) for a missing legacy entry. */
  sha256: string | null;
  /** Alias kept for callers that already mirror the core `assetSha256` field. */
  assetSha256: string | null;
  /** True when this legacy reference could not be copied/hashed; it still occupies its ordinal. */
  missing: boolean;
  present: boolean;
  decodable: boolean;
  relative_path: string | null;
  /** Safe `/files/assets/<sha>/asset.<ext>` URL, or null when there are no managed bytes. */
  url: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  aspect: number | null;
  lastCheckedAt: number | null;
  legacySourcePath: string | null;
  issue: { code: string; message: string } | null;
};

export type CharacterLookVoiceDTO = {
  config: LookVoiceConfig | null;
  inherited: { voiceId: string | null; settingsByModel: Record<string, { stability?: number; similarity_boost?: number }> };
  character_voice_id: string | null;
  character_settings_by_model: Record<string, LookVoiceSettings>;
  error: string | null;
};

export type CharacterLookDTO = {
  id: string;
  character_id: string;
  character_name: string;
  look_key: string;
  revision: number;
  display_name: string;
  state: CharacterLookRow["state"];
  is_default: boolean;
  character_archived: boolean;
  locked_at: number | null;
  created_at: number;
  updated_at: number;
  continuity_notes: string;
  visual_look: string | null;
  assets: CharacterLookAssetDTO[];
  voice: CharacterLookVoiceDTO;
  validation: LookValidation;
};

export type CharacterLookCharacterDTO = {
  id: string;
  name: string;
  role: string | null;
  voice_id: string | null;
  voice_name: string | null;
  archived_at: number | null;
  default_look_id: string | null;
  /** Legacy compatibility projection; the look revisions are the source of truth. */
  ref_images: string[];
  ref_image_urls: (string | null)[];
  look_prompt: string | null;
};

type CharacterRow = {
  id: string;
  name: string;
  role: string | null;
  voice_id: string | null;
  voice_name: string | null;
  ref_images: string | null;
  look_prompt: string | null;
  default_look_id: string | null;
  archived_at: number | null;
  /** Character-level voice defaults by resolved model id (§3.2, I06c). */
  voice_settings_by_model_json: string | null;
  created_at: number;
  updated_at: number;
};

const fileUrl = (relativePath: string): string => "/files/" + relativePath.split("/").map(encodeURIComponent).join("/");

function legacyUrl(abs: string | null): string | null {
  if (!abs) return null;
  const resolved = path.resolve(abs);
  if (!insideDataDir(resolved)) return null;
  return fileUrl(dataRelativePath(resolved).split(path.sep).join("/"));
}

const CHARACTER_COLUMNS = "id, name, role, voice_id, voice_name, ref_images, look_prompt, default_look_id, archived_at, voice_settings_by_model_json, created_at, updated_at";

function characterRow(id: string): CharacterRow | null {
  const row = getDb().prepare(`SELECT ${CHARACTER_COLUMNS} FROM presets WHERE id = ?`).get(id) as CharacterRow | undefined;
  return row ?? null;
}

/** Resolve a character by opaque id, then by exact case-insensitive name (MCP convenience). */
export function resolveCharacter(ref: string): CharacterRow | null {
  if (typeof ref !== "string" || !ref.trim()) return null;
  const byId = characterRow(ref.trim());
  if (byId) return byId;
  const row = getDb().prepare(`SELECT ${CHARACTER_COLUMNS} FROM presets WHERE lower(name) = lower(?) ORDER BY created_at LIMIT 1`).get(ref.trim()) as CharacterRow | undefined;
  return row ?? null;
}

export function characterDto(row: CharacterRow): CharacterLookCharacterDTO {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    voice_id: row.voice_id,
    voice_name: row.voice_name,
    archived_at: row.archived_at,
    default_look_id: row.default_look_id,
    ref_images: json<string[]>(row.ref_images, []),
    ref_image_urls: json<string[]>(row.ref_images, []).map(legacyUrl),
    look_prompt: row.look_prompt,
  };
}

function issueOf(findings: LookFinding[]): { code: string; message: string } | null {
  return findings.length ? { code: findings[0].code, message: findings[0].message } : null;
}

function assetDto(entry: LookOrderedAsset, health: LookImageHealth | undefined): CharacterLookAssetDTO {
  if ((entry as LegacyMissingAsset).missing === true) {
    const gap = entry as LegacyMissingAsset;
    return {
      ordinal: gap.ordinal,
      displayName: gap.displayName,
      viewKind: null,
      sha256: null,
      assetSha256: null,
      missing: true,
      present: false,
      decodable: false,
      relative_path: null,
      url: null,
      bytes: null,
      width: null,
      height: null,
      aspect: null,
      lastCheckedAt: null,
      legacySourcePath: gap.legacySourcePath,
      issue: { code: "MISSING_LEGACY_FILE", message: `${gap.issueMessage} (${gap.issueCode})` },
    };
  }

  const managed = entry as LookAssetEntry;
  let snapshotPath: string | null = null;
  let relativePath: string | null = null;
  try {
    const snapshot = getAssetSnapshot(managed.assetSha256);
    if (snapshot) {
      relativePath = snapshot.relativePath;
      snapshotPath = snapshot.path;
    }
  } catch {
    // An invalid/unregistered digest stays visible as a broken entry; it is never rewritten.
  }
  const present = health ? health.present : !!snapshotPath && fs.existsSync(snapshotPath);
  const findings = health ? [...health.errors, ...health.warnings] : [];
  return {
    ordinal: managed.ordinal,
    displayName: managed.displayName,
    viewKind: managed.viewKind ?? null,
    sha256: managed.assetSha256,
    assetSha256: managed.assetSha256,
    missing: false,
    present,
    decodable: health?.decodable ?? false,
    relative_path: relativePath,
    url: present && relativePath ? fileUrl(relativePath) : null,
    bytes: health?.bytes ?? null,
    width: health?.width ?? null,
    height: health?.height ?? null,
    aspect: health?.aspect ?? null,
    lastCheckedAt: health?.lastCheckedAt ?? null,
    legacySourcePath: null,
    issue: issueOf(findings),
  };
}

function voiceDto(row: CharacterLookRow, character: CharacterRow | null): CharacterLookVoiceDTO {
  const characterVoiceId = character?.voice_id ?? null;
  // §3.2/I06c: the character's own presets.voice_settings_by_model map is what a look's null
  // voiceId and missing model settings inherit from — resolveLookVoice merges them below.
  const characterSettings: Record<string, LookVoiceSettings> = json(character?.voice_settings_by_model_json, {});
  try {
    const resolved = resolveLookVoice({ voiceConfig: row.voiceConfig, characterVoiceId, characterSettingsByModel: characterSettings });
    return {
      config: row.voiceConfig,
      inherited: resolved,
      character_voice_id: characterVoiceId,
      character_settings_by_model: characterSettings,
      error: null,
    };
  } catch (e) {
    return {
      config: row.voiceConfig,
      inherited: { voiceId: characterVoiceId, settingsByModel: {} },
      character_voice_id: characterVoiceId,
      character_settings_by_model: characterSettings,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export function lookDto(row: CharacterLookRow, validation: LookValidation, character: CharacterRow | null = characterRow(row.characterId)): CharacterLookDTO {
  const byOrdinal = new Map(validation.images.map((img) => [img.ordinal, img]));
  const ordered = [...((row.orderedAssets ?? []) as LookOrderedAsset[])].sort((a, b) => a.ordinal - b.ordinal);
  return {
    id: row.id,
    character_id: row.characterId,
    character_name: character?.name ?? "",
    look_key: row.lookKey,
    revision: row.revision,
    display_name: row.displayName,
    state: row.state,
    is_default: character?.default_look_id === row.id,
    character_archived: character?.archived_at != null,
    locked_at: row.lockedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    continuity_notes: row.continuityNotes,
    visual_look: row.visualLook,
    assets: ordered.map((entry) => assetDto(entry, byOrdinal.get(entry.ordinal))),
    voice: voiceDto(row, character),
    validation,
  };
}

async function dtoForLook(row: CharacterLookRow, character?: CharacterRow | null): Promise<CharacterLookDTO> {
  const validation = await validateLook(row.id);
  return lookDto(row, validation, character === undefined ? characterRow(row.characterId) : character);
}

function requireCharacter(ref: string): CharacterRow {
  const row = resolveCharacter(ref);
  if (!row) throw new LookApiError(404, "CHARACTER_NOT_FOUND", `No character ${ref}.`, { retryable: false });
  return row;
}

function requireLook(id: string): CharacterLookRow {
  if (typeof id !== "string" || !id.trim()) throw new LookApiError(404, "LOOK_NOT_FOUND", "A look revision id is required.", { retryable: false });
  const row = getLook(id);
  if (!row) throw new LookApiError(404, "LOOK_NOT_FOUND", `No look revision ${id}.`, { retryable: false });
  return row;
}

// ---------------------------------------------------------------- reads

/**
 * Revision list for one character with per-look validation findings. The explicit legacy
 * migration runs first so existing characters expose their draft.
 */
export async function listCharacterLooks(
  characterRef: string,
  opts: { includeArchived?: boolean } = {},
): Promise<{ character: CharacterLookCharacterDTO; looks: CharacterLookDTO[] }> {
  let character = requireCharacter(characterRef);
  await ensureCharacterLookMigration();
  // I04b seam: the lazy migration sets presets.default_look_id, so re-read the character
  // after it completes. The FIRST looks response then already reports the migrated default
  // and marks that revision `is_default`; a later poll is not required.
  character = characterRow(character.id) ?? character;
  const rows = listLooks(character.id, { includeArchived: !!opts.includeArchived });
  const looks = await Promise.all(rows.map(async (row) => lookDto(row, await validateLook(row.id), character)));
  return { character: characterDto(character), looks };
}

/** One revision by id (including archived, for historical views). Read-only, no flag gate. */
export async function getCharacterLookDetail(id: string): Promise<CharacterLookDTO> {
  const row = requireLook(id);
  return dtoForLook(row);
}

// ---------------------------------------------------------------- mutating operations

function characterLookInput(body: Record<string, unknown>): {
  name: string;
  fromLookRevisionId?: string;
  continuityNotes?: string;
  visualLook?: string | null;
  voiceConfig?: LookVoiceConfig | null;
} {
  const name = typeof body.name === "string" ? body.name : "";
  if (!name.trim()) throw new LookApiError(422, "INVALID_LOOK_INPUT", "A look name is required (1–80 characters).", { retryable: false, fields: { name: "required" } });
  return {
    name,
    ...(typeof body.fromLookRevisionId === "string" && body.fromLookRevisionId.trim() ? { fromLookRevisionId: body.fromLookRevisionId.trim() } : {}),
    ...(body.continuityNotes !== undefined ? { continuityNotes: String(body.continuityNotes) } : {}),
    ...(body.visualLook !== undefined ? { visualLook: (body.visualLook as string | null) ?? null } : {}),
    ...(body.voiceConfig !== undefined ? { voiceConfig: (body.voiceConfig as LookVoiceConfig | null) ?? null } : {}),
  };
}

/** POST /api/presets/:characterId/looks — a fresh revision 1, or a fork (next revision). */
export async function createCharacterLook(characterRef: string, body: Record<string, unknown>): Promise<CharacterLookDTO> {
  await ensureCharacterLookMigration();
  const character = requireCharacter(characterRef);
  if (character.archived_at != null) {
    throw new LookApiError(409, "CHARACTER_ARCHIVED", `Character "${character.name}" is archived; new looks cannot be added.`, { retryable: false });
  }
  const input = characterLookInput(body);
  const row = input.fromLookRevisionId
    ? await forkLookRevision({ fromLookRevisionId: input.fromLookRevisionId, characterId: character.id, name: input.name })
    : await createDraftLook({
        characterId: character.id,
        name: input.name,
        continuityNotes: input.continuityNotes,
        visualLook: input.visualLook,
        voiceConfig: input.voiceConfig,
      });
  return dtoForLook(row, characterRow(row.characterId));
}

/**
 * Resolve PATCH `orderedUploadIds` entries into ordered managed assets. Upload ids are copied
 * into the managed asset store first (source edits later cannot change a request); a 64-hex
 * digest reuses existing managed bytes. Array order is reference order; omitting an entry
 * removes that reference. Object entries may also carry displayName/viewKind.
 */
async function resolveOrderedInput(entries: unknown): Promise<{ assetSha256: string; displayName?: string; viewKind?: LookViewKind }[]> {
  if (!Array.isArray(entries)) {
    throw new LookApiError(422, "INVALID_LOOK_INPUT", "orderedUploadIds must be an array of upload ids, asset sha256 values or asset entries.", {
      retryable: false,
      fields: { orderedUploadIds: "array" },
    });
  }
  const out: { assetSha256: string; displayName?: string; viewKind?: LookViewKind }[] = [];
  for (const [i, raw] of entries.entries()) {
    if (typeof raw === "string") {
      const value = raw.trim();
      if (/^[0-9a-f]{64}$/.test(value)) {
        out.push({ assetSha256: value });
        continue;
      }
      const upload = getDb().prepare("SELECT id, path, name FROM uploads WHERE id = ?").get(value) as { id: string; path: string; name: string } | undefined;
      if (!upload) {
        throw new LookApiError(422, "INVALID_LOOK_INPUT", `orderedUploadIds[${i}] (${value}) is neither an upload id nor a sha256.`, {
          retryable: false,
          fields: { [`orderedUploadIds[${i}]`]: "unknown upload" },
        });
      }
      const snapshot = await snapshotAsset(upload.path);
      out.push({ assetSha256: snapshot.sha256, displayName: upload.name });
      continue;
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const entry = raw as { assetSha256?: unknown; uploadId?: unknown; displayName?: unknown; viewKind?: unknown };
      if (typeof entry.uploadId === "string") {
        const upload = getDb().prepare("SELECT path, name FROM uploads WHERE id = ?").get(entry.uploadId) as { path: string; name: string } | undefined;
        if (!upload) throw new LookApiError(422, "INVALID_LOOK_INPUT", `orderedUploadIds[${i}] names an unknown upload.`, { retryable: false });
        const snapshot = await snapshotAsset(upload.path);
        out.push({
          assetSha256: snapshot.sha256,
          displayName: typeof entry.displayName === "string" ? entry.displayName : upload.name,
          ...(typeof entry.viewKind === "string" ? { viewKind: entry.viewKind as LookViewKind } : {}),
        });
        continue;
      }
      if (typeof entry.assetSha256 === "string" && /^[0-9a-f]{64}$/.test(entry.assetSha256)) {
        out.push({
          assetSha256: entry.assetSha256,
          ...(typeof entry.displayName === "string" ? { displayName: entry.displayName } : {}),
          ...(typeof entry.viewKind === "string" ? { viewKind: entry.viewKind as LookViewKind } : {}),
        });
        continue;
      }
    }
    throw new LookApiError(422, "INVALID_LOOK_INPUT", `orderedUploadIds[${i}] is not a valid asset reference.`, { retryable: false });
  }
  return out;
}

/** PATCH /api/character-looks/:id — draft-only atomic update (locked/archived => 409). */
export async function updateCharacterLook(id: string, body: Record<string, unknown>): Promise<CharacterLookDTO> {
  requireLook(id);
  const patch: Parameters<typeof updateDraftLook>[1] = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string") {
      throw new LookApiError(422, "INVALID_LOOK_INPUT", "name must be a string (1–80 characters).", { retryable: false, fields: { name: "string" } });
    }
    patch.name = body.name;
  }
  if (body.continuityNotes !== undefined) {
    if (typeof body.continuityNotes !== "string") {
      throw new LookApiError(422, "INVALID_LOOK_INPUT", "continuityNotes must be a string (at most 1,000 characters).", {
        retryable: false,
        fields: { continuityNotes: "string" },
      });
    }
    patch.continuityNotes = body.continuityNotes;
  }
  if (body.visualLook !== undefined) patch.visualLook = (body.visualLook as string | null) ?? null;
  if (body.voiceConfig !== undefined) patch.voiceConfig = (body.voiceConfig as LookVoiceConfig | null) ?? null;
  if (body.orderedUploadIds !== undefined) patch.orderedAssets = await resolveOrderedInput(body.orderedUploadIds);
  const row = await updateDraftLook(id, patch);
  return dtoForLook(row);
}

/** POST /api/character-looks/:id/validate — local inspection only, no provider call. */
export async function validateCharacterLook(id: string): Promise<LookValidation> {
  requireLook(id);
  return validateLook(id);
}

/** POST /api/character-looks/:id/lock — validate, verify bytes and freeze; 422 keeps the draft. */
export async function lockCharacterLook(id: string): Promise<{ look: CharacterLookDTO; validation: LookValidation; snapshot: LookSnapshot }> {
  await ensureCharacterLookMigration();
  const result = await lockLook(id);
  return {
    look: lookDto(result.look, result.validation, characterRow(result.look.characterId)),
    validation: result.validation,
    snapshot: result.snapshot,
  };
}

/** POST /api/character-looks/:id/archive — hide from new selectors, keep every byte/history. */
export async function archiveCharacterLook(
  id: string,
  body: Record<string, unknown>,
): Promise<{ look: CharacterLookDTO; defaultLookId: string | null }> {
  await ensureCharacterLookMigration();
  const decision = "newDefaultLookRevisionId" in body ? { newDefaultLookRevisionId: (body.newDefaultLookRevisionId as string | null) ?? null } : {};
  const result = await archiveLook(id, decision);
  const dto = await dtoForLook(result.look);
  return { look: dto, defaultLookId: result.defaultLookId };
}

/** POST /api/presets/:id/default-look — locked, non-archived and same character only. */
export async function setDefaultCharacterLook(
  characterRef: string,
  body: Record<string, unknown>,
): Promise<{ character: CharacterLookCharacterDTO; look: CharacterLookDTO }> {
  await ensureCharacterLookMigration();
  const character = requireCharacter(characterRef);
  const lookRevisionId = typeof body.lookRevisionId === "string" ? body.lookRevisionId.trim() : "";
  if (!lookRevisionId) {
    throw new LookApiError(422, "INVALID_LOOK_INPUT", "lookRevisionId is required.", { retryable: false, fields: { lookRevisionId: "required" } });
  }
  const result = setDefaultLook(character.id, lookRevisionId);
  const row = requireLook(result.defaultLookId);
  return { character: characterDto(characterRow(character.id)!), look: await dtoForLook(row) };
}
