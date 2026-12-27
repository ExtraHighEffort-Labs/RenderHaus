// Typed adapter for the I06a character-looks door (GET /api/presets/:characterId/looks).
// The DTO is frozen upstream; every shape assumption and blocking rule lives here so a
// later DTO adjustment touches this file (and the api.ts mirror) only. Pure: no fetch.

import type { CharacterLooksResponse, LookAssetDto, LookDto } from "./api";
import type { LookEligibility } from "./template-form-state";

export type SelectableLookImage = {
  ordinal: number;
  displayName: string;
  url: string | null;
  sha256: string | null;
  missing: boolean;
  issue: string | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
};

export type SelectableLook = {
  id: string;
  characterId: string;
  characterName: string;
  lookKey: string;
  revision: number;
  displayName: string;
  state: LookDto["state"];
  isDefault: boolean;
  characterArchived: boolean;
  locked: boolean;
  lockedAt: number | null;
  continuityNotes: string;
  visualLook: string | null;
  images: SelectableLookImage[];
  /** True when this look can back a template request right now. */
  selectable: boolean;
  /** Why not, in operator language; empty when selectable. */
  blockers: string[];
  /** Raw validation outcome for eligibility mapping. */
  validationOk: boolean;
  lockable: boolean;
  /** Studio-guidance warnings that do not block. */
  warnings: string[];
  voiceId: string | null;
  voiceName: string | null;
};

export type LooksDoor =
  | { status: "ok"; characterName: string; looks: SelectableLook[] }
  | { status: "unavailable"; reason: string };

const short = (sha: string | null): string => (sha ? `${sha.slice(0, 8)}…` : "—");

const assetImage = (a: LookAssetDto): SelectableLookImage => ({
  ordinal: a.ordinal,
  displayName: a.displayName ?? `Image ${a.ordinal}`,
  url: a.missing || !a.present ? null : a.url,
  sha256: a.assetSha256 ?? a.sha256,
  missing: a.missing || !a.present || !a.url,
  issue: a.issue ? `${a.issue.code}: ${a.issue.message}` : null,
  width: a.width,
  height: a.height,
  bytes: a.bytes,
});

/** Map one LookDTO to the UI model, applying the §3.1/§9 selection rules. */
export function adaptLook(look: LookDto): SelectableLook {
  const images = (look.assets ?? []).map(assetImage);
  const missing = images.filter((i) => i.missing).length;
  const blockers: string[] = [];
  if (look.state === "archived") blockers.push("Archived — preserved for history, not available for new shots.");
  else if (look.state !== "locked" || !look.locked_at) blockers.push("Draft — lock it in Characters before shooting.");
  if (look.character_archived) blockers.push("Its character is archived.");
  const validation = look.validation;
  if (look.state === "locked" && validation && (!validation.ok || !validation.lockable)) {
    const codes = (validation.errors ?? []).map((e) => e.code).filter(Boolean);
    blockers.push(codes.length ? `Validation findings: ${[...new Set(codes)].join(", ")}.` : "Validation findings — repair in Characters.");
  }
  if (missing > 0) blockers.push(`${missing} reference file${missing === 1 ? "" : "s"} missing — repair in Characters.`);
  const count = images.length;
  if (count < 1 || count > 9) blockers.push("A locked look needs 1–9 reference images.");
  return {
    id: look.id,
    characterId: look.character_id,
    characterName: look.character_name,
    lookKey: look.look_key,
    revision: look.revision,
    displayName: look.display_name,
    state: look.state,
    isDefault: look.is_default === true,
    characterArchived: look.character_archived === true,
    locked: look.state === "locked" && !!look.locked_at,
    lockedAt: look.locked_at,
    continuityNotes: look.continuity_notes ?? "",
    visualLook: look.visual_look,
    images,
    selectable: blockers.length === 0,
    blockers,
    validationOk: validation ? validation.ok === true : true,
    lockable: validation ? validation.lockable === true : true,
    warnings: (look.validation?.warnings ?? []).map((w) => w.message).filter(Boolean),
    voiceId: look.voice?.inherited?.voiceId ?? look.voice?.character_voice_id ?? null,
    voiceName: null,
  };
}

export const lookShaPreview = short;

/** Adapter entry point for a looks response; never throws on unexpected shapes. */
export function adaptCharacterLooks(dto: unknown): LooksDoor {
  if (!dto || typeof dto !== "object") return { status: "unavailable", reason: "The looks response was unreadable." };
  const r = dto as Partial<CharacterLooksResponse>;
  if (!Array.isArray(r.looks)) return { status: "unavailable", reason: "The looks response has no look list." };
  const looks = r.looks.filter((l): l is LookDto => !!l && typeof l === "object").map(adaptLook);
  const sorted = [...looks].sort(
    (a, b) => Number(b.selectable) - Number(a.selectable) || Number(b.isDefault) - Number(a.isDefault) || b.revision - a.revision,
  );
  return {
    status: "ok",
    characterName: r.character?.name ?? "",
    looks: sorted,
  };
}

/** Human reason for a failed looks fetch (404, network) without leaking internals. */
export function looksUnavailableReason(status: number | undefined, code: string | undefined): string {
  if (status === 404) return "This character has no looks yet — create and lock a look in Characters first.";
  return "Locked looks could not be loaded. Check that the studio is running, then retry.";
}

// ---------------------------------------------------------------- §3.4 reuse pinning (saved look id)

/**
 * §3.1/§3.4 pinning rule for the form's default-look effect: a nonempty saved/selected look
 * revision id is returned verbatim — it is never replaced automatically, not even when the
 * selectable door no longer offers it (archived or deleted history), so a reused historical
 * identity can never silently become the character's current default. Only a form that has
 * not chosen a look receives the current default (or first selectable) look.
 */
export function defaultLookChoice(looks: SelectableLook[], currentLookRevisionId: string | null): string | null {
  if (currentLookRevisionId) return currentLookRevisionId;
  return (looks.find((l) => l.isDefault && l.selectable) ?? looks.find((l) => l.selectable) ?? null)?.id ?? null;
}

/** Eligibility mapped from a resolved look's ACTUAL facts — door looks and pinned history alike. */
export function lookEligibilityOf(look: SelectableLook): LookEligibility {
  return {
    revisionId: look.id,
    characterName: look.characterName,
    locked: look.locked,
    lockable: look.lockable,
    validationOk: look.validationOk,
    imageCount: look.images.length,
    missingImageCount: look.images.filter((i) => i.missing).length,
    archived: look.state === "archived",
    characterArchived: look.characterArchived,
  };
}

/** View of a pinned saved look id that the selectable door no longer offers. */
export type PinnedUnavailableLook = {
  /** The saved revision id, always echoed so missing history stays visible. */
  revisionId: string;
  /**
   * Resolved historical record when the by-id read succeeds (e.g. archived); null while the
   * read is pending or when the revision no longer exists. A null record carries no facts —
   * the form's build gate blocks on `reason` directly instead of inventing an eligibility.
   */
  look: SelectableLook | null;
  /** Accurate operator reason; for a pending/missing record it is also the blocking issue text. */
  reason: string;
};

/** A pinned id that is still being resolved blocks exactly like an unresolved one. */
export function pendingPinnedLook(revisionId: string): PinnedUnavailableLook {
  return {
    revisionId,
    look: null,
    reason: `Resolving saved look revision ${revisionId}…`,
  };
}

/**
 * Resolve a saved look id that is absent from the selectable door. `dto` is the body of the
 * existing read-only GET /api/character-looks/:id (archived revisions included); null means
 * the revision no longer exists on this studio. Either way the id stays selected and blocked
 * until the operator explicitly chooses an available locked revision.
 */
export function pinnedUnavailableLook(revisionId: string, dto: LookDto | null): PinnedUnavailableLook {
  if (!dto) {
    return {
      revisionId,
      look: null,
      reason: `Saved look revision ${revisionId} no longer exists on this studio. Choose an available locked look below to shoot.`,
    };
  }
  const look = adaptLook(dto);
  const reason =
    look.state === "archived"
      ? `Saved look “${look.displayName}” (rev ${look.revision}) is archived — preserved for history, not available for new shots. Choose an available locked look below.`
      : look.characterArchived
        ? `Saved look “${look.displayName}” (rev ${look.revision}) belongs to an archived character. Choose an available locked look below.`
        : `Saved look “${look.displayName}” (rev ${look.revision}) is not offered for this character anymore. Choose an available locked look below.`;
  return { revisionId, look, reason };
}
