import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  castProblem,
  mapRecastCast,
  referenceCount,
  reuseRecastCast,
  type RecastCast,
} from "../src/web/src/lib/recast-cast.js";
import { recastNextStep } from "../src/web/src/lib/recast-next-step.js";
import type { ReuseSetupDto, Upload } from "../src/web/src/lib/api.js";

const upload: Upload = {
  id: "p",
  path: "/photo.png",
  name: "photo",
  kind: "image",
  bytes: 1,
  durationS: null,
  width: null,
  height: null,
  url: "/photo",
};
const photo: RecastCast = { kind: "photo", upload, personName: "Guest" };
const look: RecastCast = {
  kind: "look",
  id: "l",
  characterId: "c",
  characterName: "Host",
  lookRevisionId: "r",
  imageIndices: [3, 1],
};
const ready = {
  statusLoaded: true,
  minimaxConnected: true,
  elevenlabsConnected: true,
  busy: false,
  stale: false,
  estimateError: null,
  reviewed: true,
  clip: true,
  cast: true,
  mapping: true,
};

test("maps photo, look, and mixed cast in selection order", () => {
  assert.deepEqual(mapRecastCast([photo]), [
    { path: "/photo.png", name: "Guest" },
  ]);
  assert.deepEqual(mapRecastCast([look]), [
    { characterId: "c", lookRevisionId: "r", imageIndices: [3, 1] },
  ]);
  assert.deepEqual(mapRecastCast([photo, look]), [
    { path: "/photo.png", name: "Guest" },
    { characterId: "c", lookRevisionId: "r", imageIndices: [3, 1] },
  ]);
  assert.deepEqual(mapRecastCast([{ ...photo, personName: "" }]), [
    { path: "/photo.png" },
  ]);
});

test("cast blockers identify missing fields and first over-limit member", () => {
  const blank = {
    ...look,
    characterId: "",
    lookRevisionId: "",
    imageIndices: [],
  };
  assert.match(castProblem([blank])!.reason, /Choose a character/);
  assert.match(
    castProblem([{ ...blank, characterId: "c" }])!.reason,
    /Choose a locked look/,
  );
  assert.match(
    castProblem([{ ...blank, characterId: "c", lookRevisionId: "r" }])!.reason,
    /image of Host/,
  );
  const tooMany = [photo, { ...look, imageIndices: [1, 2, 3, 4] }];
  assert.equal(referenceCount(tooMany), 5);
  assert.deepEqual(castProblem(tooMany), {
    index: 1,
    reason: "Too many reference images: 5 of 4 — deselect one.",
    target: "images",
  });
  assert.equal(mapRecastCast(tooMany), null);
  assert.equal(
    recastNextStep({ ...ready, members: tooMany })?.action?.id,
    "member-1-images",
  );
  assert.equal(
    recastNextStep({ ...ready, members: [blank] })?.reason,
    "Choose a character.",
  );
});

test("reuse retains frozen grouping and refuses unavailable originals", () => {
  const media = (ordinal: number) => ({
    role: "reference_image",
    kind: "image" as const,
    ordinal,
    sha256: String(ordinal),
    bytes: 1,
    duration_s: null,
    present: true,
    path: `/f${ordinal}`,
    url: `/f${ordinal}`,
    reason: null,
  });
  const members: ReuseSetupDto["cast"] = [
    { castIndex: 0, name: "Guest", images: [media(1)], frozenFrom: null },
    {
      castIndex: 1,
      name: "Host",
      images: [media(2), media(3)],
      frozenFrom: { lookRevisionId: "r", lookName: "On Air", revision: 2 },
    },
  ];
  const result = reuseRecastCast(members)!;
  assert.equal(result[0].kind, "photo");
  assert.equal(result[1].kind, "frozen");
  assert.equal(referenceCount(result), 3);
  assert.equal(mapRecastCast(result), null);
  assert.equal(
    reuseRecastCast([
      { ...members[0], images: [{ ...media(1), present: false }] },
    ]),
    null,
  );
});
import { frozenSelection } from "../src/web/src/lib/recast-cast.js";
import type { LookDto } from "../src/web/src/lib/api.js";

test("frozen reuse resolves only the same ordered hashes on a locked revision", () => {
  const member = {
    castIndex: 0,
    name: "Host",
    images: [{ sha256: "b" }, { sha256: "a" }],
    frozenFrom: { lookRevisionId: "r", lookName: "On Air", revision: 1 },
  } as ReuseSetupDto["cast"][number];
  const revision = {
    id: "r",
    character_id: "c",
    state: "locked",
    locked_at: 1,
    character_archived: false,
    assets: [{ assetSha256: "a" }, { assetSha256: "b" }],
  } as LookDto;
  assert.deepEqual(frozenSelection(member, revision), {
    characterId: "c",
    lookRevisionId: "r",
    imageIndices: [2, 1],
  });
  assert.equal(
    frozenSelection(member, { ...revision, state: "archived" }),
    undefined,
  );
  assert.equal(
    frozenSelection(member, {
      ...revision,
      assets: revision.assets.slice(0, 1),
    }),
    undefined,
  );
});
