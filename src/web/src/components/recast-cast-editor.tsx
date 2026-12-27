import { useEffect, useState } from "react";
import { ImagePlus, X } from "lucide-react";
import {
  api,
  type CharacterLooksResponse,
  type Preset,
  type Upload,
} from "../lib/api";
import {
  adaptCharacterLooks,
  defaultLookChoice,
  type SelectableLook,
} from "../lib/look-adapter";
import { referenceCount, type RecastCast } from "../lib/recast-cast";
import { DropTile } from "./media";
import { Button } from "./ui";
import "./recast-cast.css";

type CharacterOption = {
  character: Preset;
  looks: SelectableLook[];
  error?: string;
};

export function RecastCastEditor({
  cast,
  onChange,
}: {
  cast: RecastCast[];
  onChange: (cast: RecastCast[]) => void;
}) {
  const [characters, setCharacters] = useState<CharacterOption[]>([]);
  const [error, setError] = useState("");
  const [photoReplacement, setPhotoReplacement] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api<{ presets: Preset[] }>("/api/presets")
      .then(async ({ presets }) =>
        Promise.all(
          presets
            .filter((c) => !c.archived && !c.archived_at)
            .map(async (character) => {
              try {
                const result = await api<CharacterLooksResponse>(
                  `/api/presets/${encodeURIComponent(character.id)}/looks?includeArchived=1`,
                );
                const door = adaptCharacterLooks(result);
                return {
                  character,
                  looks: door.status === "ok" ? door.looks : [],
                  ...(door.status === "unavailable"
                    ? { error: door.reason }
                    : {}),
                };
              } catch {
                return {
                  character,
                  looks: [],
                  error: "Looks could not be loaded",
                };
              }
            }),
        ),
      )
      .then((items) => {
        if (alive) setCharacters(items);
      })
      .catch(() => {
        if (alive)
          setError("Characters could not be loaded. Reload to try again.");
      });
    return () => {
      alive = false;
    };
  }, []);

  const update = (index: number, member: RecastCast) =>
    onChange(cast.map((c, i) => (i === index ? member : c)));
  const addPhotos = (uploads: Upload[]) =>
    onChange(
      [
        ...cast,
        ...uploads.map((upload) => ({
          kind: "photo" as const,
          upload,
          personName: "",
        })),
      ].slice(0, 4),
    );
  const addLook = () =>
    onChange([
      ...cast,
      {
        kind: "look",
        id: crypto.randomUUID(),
        characterId: "",
        characterName: "",
        lookRevisionId: "",
        imageIndices: [],
      },
    ]);

  return (
    <div className="recast-cast-editor">
      <div className="xs muted">
        {referenceCount(cast)} of 4 reference images used
      </div>
      {cast.map((member, index) => {
        const key = member.kind === "photo" ? member.upload.id : member.id;
        const option =
          member.kind === "look"
            ? characters.find((c) => c.character.id === member.characterId)
            : undefined;
        const look =
          member.kind === "look"
            ? option?.looks.find((l) => l.id === member.lookRevisionId)
            : undefined;
        return (
          <div
            className="recast-member"
            key={key}
            id={`recast-member-${index}`}
            tabIndex={-1}
          >
            <div className="row between">
              <span className="small strong">
                Cast member {index + 1} ·{" "}
                {member.kind === "photo" ? "Photo" : "Saved look"}
              </span>
              <Button
                variant="ghost"
                size="sm"
                icon={<X />}
                tip="Remove"
                onClick={() => onChange(cast.filter((_, i) => i !== index))}
              />
            </div>
            {member.kind !== "frozen" && (
              <div className="recast-member-types">
                <Button
                  size="sm"
                  variant={member.kind === "photo" ? "primary" : "default"}
                  onClick={() => {
                    if (member.kind === "look") setPhotoReplacement(key);
                  }}
                >
                  Photo
                </Button>
                <Button
                  size="sm"
                  variant={member.kind === "look" ? "primary" : "default"}
                  onClick={() => {
                    setPhotoReplacement(null);
                    if (member.kind === "photo")
                      update(index, {
                        kind: "look",
                        id: crypto.randomUUID(),
                        characterId: "",
                        characterName: "",
                        lookRevisionId: "",
                        imageIndices: [],
                      });
                  }}
                >
                  Saved look
                </Button>
              </div>
            )}
            {photoReplacement === key && member.kind === "look" && (
              <DropTile
                compact
                accept="image/png,image/jpeg,image/webp"
                icon={<ImagePlus />}
                title="Choose a photo"
                onFiles={(uploads) => {
                  if (uploads[0])
                    update(index, {
                      kind: "photo",
                      upload: uploads[0],
                      personName: "",
                    });
                  setPhotoReplacement(null);
                }}
              />
            )}
            {member.kind === "photo" ? (
              <div className="row recast-photo">
                <div
                  className="thumb"
                  style={{ width: 52, height: 52, flex: "none" }}
                >
                  <img src={member.upload.url} alt="" />
                  <span className="idx">{index + 1}</span>
                </div>
                <input
                  className="input"
                  placeholder={`Who is Image ${index + 1}? (optional)`}
                  value={member.personName}
                  onChange={(e) =>
                    update(index, { ...member, personName: e.target.value })
                  }
                />
              </div>
            ) : member.kind === "frozen" ? (
              <>
                <span className="badge outline">
                  Frozen from {member.frozenFrom.lookName} rev{" "}
                  {member.frozenFrom.revision}
                </span>
                <div className="recast-thumbnails">
                  {member.images.map((image, i) => (
                    <img
                      className="recast-frozen-image"
                      key={image.id}
                      src={image.url}
                      alt={`Frozen image ${i + 1}`}
                    />
                  ))}
                </div>
                {!member.selection && (
                  <div className="field-error">
                    This frozen revision cannot be submitted as a grouped cast
                    member. Switch to a locked look to continue.
                  </div>
                )}
                <Button
                  id={`recast-member-${index}-switch`}
                    size="sm"
                    onClick={() => {
                      const character = characters.find(
                        (c) => c.character.id === member.selection?.characterId,
                      );
                      const original = character?.looks.find(
                        (l) => l.id === member.frozenFrom.lookRevisionId,
                      );
                      const current = character?.looks
                        .filter(
                          (l) =>
                            l.selectable && l.lookKey === original?.lookKey,
                        )
                        .sort((a, b) => b.revision - a.revision)[0];
                      update(index, {
                        kind: "look",
                        id: member.id,
                        characterId: character?.character.id ?? "",
                        characterName: character?.character.name ?? "",
                        lookRevisionId: current?.id ?? "",
                        imageIndices: current ? [1] : [],
                      });
                    }}
                  >
                    Switch to a current locked look
                  </Button>
              </>
            ) : (
              <>
                <label className="field">
                  <span className="field-label">Character</span>
                  <select
                    id={`recast-member-${index}-character`}
                    className="input"
                    value={member.characterId}
                    onChange={(e) => {
                      const next = characters.find(
                        (c) => c.character.id === e.target.value,
                      );
                      const id = next
                        ? defaultLookChoice(next.looks, null)
                        : null;
                      update(index, {
                        ...member,
                        characterId: next?.character.id ?? "",
                        characterName: next?.character.name ?? "",
                        lookRevisionId: id ?? "",
                        imageIndices: id ? [1] : [],
                      });
                    }}
                  >
                    <option value="">Choose a character</option>
                    {characters.map((c) => (
                      <option
                        key={c.character.id}
                        value={c.character.id}
                        disabled={!c.looks.some((l) => l.selectable)}
                      >
                        {c.character.name}
                        {!c.looks.some((l) => l.selectable)
                          ? ` — ${c.error ?? "No locked look"}`
                          : ""}
                      </option>
                    ))}
                  </select>
                </label>
                {option && (
                  <label className="field">
                    <span className="field-label">Look</span>
                    <select
                      id={`recast-member-${index}-look`}
                      className="input"
                      value={member.lookRevisionId}
                      onChange={(e) =>
                        update(index, {
                          ...member,
                          lookRevisionId: e.target.value,
                          imageIndices: e.target.value ? [1] : [],
                        })
                      }
                    >
                      <option value="">Choose a locked look</option>
                      {option.looks.map((l) => (
                        <option
                          key={l.id}
                          value={l.id}
                          disabled={!l.selectable}
                        >
                          {l.displayName} · rev {l.revision}
                          {l.state === "draft"
                            ? " — Draft — lock it in Characters"
                            : l.state === "archived"
                              ? " — Archived"
                              : !l.selectable
                                ? ` — ${l.blockers[0]}`
                                : l.isDefault
                                  ? " — Default"
                                  : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {look && (
                  <div id={`recast-member-${index}-images`} tabIndex={-1}>
                    <div className="xs faint">
                      Select images in the order they should appear.
                    </div>
                    <div className="recast-thumbnails">
                      {look.images.map((image, i) => {
                        const number = i + 1;
                        const order = member.imageIndices.indexOf(number);
                        return (
                          <button
                            type="button"
                            key={number}
                            className={`recast-image ${order >= 0 ? "selected" : ""}`}
                            aria-label={`${image.displayName}${order >= 0 ? `, selected ${order + 1}` : ""}`}
                            aria-pressed={order >= 0}
                            onClick={() =>
                              update(index, {
                                ...member,
                                imageIndices:
                                  order >= 0
                                    ? member.imageIndices.filter(
                                        (n) => n !== number,
                                      )
                                    : [...member.imageIndices, number],
                              })
                            }
                          >
                            {image.url && <img src={image.url} alt="" />}
                            {order >= 0 && <span>{order + 1}</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}
      {error && <div className="field-error">{error}</div>}
      {cast.length < 4 && (
        <DropTile
          compact
          accept="image/png,image/jpeg,image/webp"
          multiple
          icon={<ImagePlus />}
          title={cast.length ? "Add another person" : "Add cast photos"}
          hint="Clear, front-facing photos work best"
          onFiles={addPhotos}
        />
      )}
      {cast.length < 4 && (
        <Button onClick={addLook}>Add saved look</Button>
      )}
    </div>
  );
}
