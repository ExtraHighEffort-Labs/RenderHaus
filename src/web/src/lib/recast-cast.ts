import type { LookDto, ReuseMedia, ReuseSetupDto, Upload } from "./api";

export type CastPhoto = { kind: "photo"; upload: Upload; personName: string };
export type CastLook = {
  kind: "look";
  id: string;
  characterId: string;
  characterName: string;
  lookRevisionId: string;
  imageIndices: number[];
};
export type FrozenCast = {
  kind: "frozen";
  id: string;
  name: string;
  images: Upload[];
  frozenFrom: NonNullable<ReuseSetupDto["cast"][number]["frozenFrom"]>;
  selection?: {
    characterId: string;
    lookRevisionId: string;
    imageIndices: number[];
  };
};
export type RecastCast = CastPhoto | CastLook | FrozenCast;
export type CastRequest =
  | { path: string; name?: string }
  | { characterId: string; lookRevisionId: string; imageIndices: number[] };

export function referenceCount(cast: RecastCast[]): number {
  return cast.reduce(
    (n, c) =>
      n +
      (c.kind === "photo"
        ? 1
        : c.kind === "look"
          ? c.imageIndices.length
          : c.images.length),
    0,
  );
}

export function castProblem(
  cast: RecastCast[],
): { index: number; reason: string; target: string } | null {
  for (const [index, member] of cast.entries()) {
    if (member.kind === "look") {
      if (!member.characterId)
        return { index, reason: "Choose a character.", target: "character" };
      if (!member.lookRevisionId)
        return { index, reason: "Choose a locked look.", target: "look" };
      if (!member.imageIndices.length)
        return {
          index,
          reason: `Select at least one image of ${member.characterName}.`,
          target: "images",
        };
    }
    if (member.kind === "frozen" && !member.selection)
      return {
        index,
        reason:
          "Frozen look images cannot yet be submitted as a grouped cast member. Switch to a locked look to continue.",
        target: "switch",
      };
  }
  const count = referenceCount(cast);
  if (count > 4) {
    let used = 0;
    const index = cast.findIndex((c) => {
      used += referenceCount([c]);
      return used > 4;
    });
    return {
      index,
      reason: `Too many reference images: ${count} of 4 — deselect one.`,
      target: "images",
    };
  }
  return null;
}

/** Returns null for incomplete, over-limit or unsupported frozen members. */
export function mapRecastCast(cast: RecastCast[]): CastRequest[] | null {
  if (!cast.length || castProblem(cast)) return null;
  return cast.map((c): CastRequest => {
    if (c.kind === "photo")
      return {
        path: c.upload.path,
        ...(c.personName ? { name: c.personName } : {}),
      };
    if (c.kind === "look")
      return {
        characterId: c.characterId,
        lookRevisionId: c.lookRevisionId,
        imageIndices: [...c.imageIndices],
      };
    return { ...c.selection!, imageIndices: [...c.selection!.imageIndices] };
  });
}

export function reuseUpload(m: ReuseMedia): Upload | null {
  if (!m.present || !m.path || !m.url) return null;
  return {
    id: `reuse-${m.role}-${m.ordinal}-${m.sha256}`,
    path: m.path,
    name: `${m.role}-${m.ordinal}`,
    kind: m.kind as Upload["kind"],
    bytes: m.bytes,
    durationS: m.duration_s,
    width: null,
    height: null,
    url: m.url,
  };
}

export function reuseRecastCast(
  cast: ReuseSetupDto["cast"],
): RecastCast[] | null {
  const result: RecastCast[] = [];
  for (const member of cast) {
    const images = member.images.map(reuseUpload);
    if (!images.length || images.some((image) => !image)) return null;
    const uploads = images as Upload[];
    if (member.frozenFrom)
      result.push({
        kind: "frozen",
        id: `frozen-${member.castIndex}`,
        name: member.name ?? "",
        images: uploads,
        frozenFrom: member.frozenFrom,
      });
    else if (uploads.length === 1)
      result.push({
        kind: "photo",
        upload: uploads[0],
        personName: member.name ?? "",
      });
    else return null;
  }
  return result;
}

/** Only reuse a live revision when it still resolves to the exact frozen ordered bytes. */
export function frozenSelection(
  member: ReuseSetupDto["cast"][number],
  look: LookDto | null,
): FrozenCast["selection"] {
  if (
    !member.frozenFrom ||
    !look ||
    look.id !== member.frozenFrom.lookRevisionId ||
    look.state !== "locked" ||
    !look.locked_at ||
    look.character_archived
  )
    return undefined;
  const indices: number[] = [];
  for (const image of member.images) {
    const index = look.assets.findIndex(
      (asset, i) =>
        !indices.includes(i + 1) &&
        (asset.assetSha256 ?? asset.sha256) === image.sha256,
    );
    if (index < 0) return undefined;
    indices.push(index + 1);
  }
  return indices.length
    ? {
        characterId: look.character_id,
        lookRevisionId: look.id,
        imageIndices: indices,
      }
    : undefined;
}
