import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-dop-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const IMG = path.join(TMP, "ref1.png");
execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=navy:s=768x1344:r=24:d=1", "-frames:v", "1", IMG]);

const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("no outbound network expected in dop-controls tests");
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook } = await import("../src/core/provenance.js");
const { MOTION_PRESETS, MOTION_PRESET_IDS, compileMotionPreset } = await import("../src/core/motion-presets.js");
const { DOP_CATEGORIES, DOP_PRESET_UI_META } = await import("../src/shared/dop-catalog.js");

after(() => {
  globalThis.fetch = realFetch;
});

const now = Date.now();
getDb()
  .prepare(
    "INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_dop', 'Iris Director', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', '[]', NULL, '{}', ?, ?)",
  )
  .run(now, now);

const LOOK = await insertCharacterLook({
  characterId: "pr_dop",
  lookKey: "main",
  revision: 1,
  displayName: "Cinema Look v1",
  state: "locked",
  orderedAssets: [{ assetSha256: (await snapshotAsset(IMG)).sha256, displayName: "ref1.png", ordinal: 1 }],
  continuityNotes: "Maintain signature leather jacket.",
  visualLook: "moody cinema tone",
  voiceConfig: null,
  lockedAt: now,
});
getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = 'pr_dop'").run(LOOK.id);
getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_dop', 'DoP Test', ?, ?)").run(now, now);
getDb()
  .prepare(
    "INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, source_video, created_at, updated_at) VALUES ('slot_dop', 'ep_dop', 1, 'pr_dop', 'Action on set.', 'https://example.com — Source, 2026-11-12', '', 'ref2va', NULL, ?, ?)",
  )
  .run(now, now);

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown) =>
  app.fetch(
    new Request(`http://127.0.0.1:4310${p}`, {
      method,
      headers: { host: "127.0.0.1:4310", ...H },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

test("every DoP motion preset has UI vector diagram metadata across all 6 categories", () => {
  assert.equal(MOTION_PRESETS.length, 28);
  const coveredCategories = new Set<string>();
  for (const id of MOTION_PRESET_IDS) {
    const meta = DOP_PRESET_UI_META[id];
    assert.ok(meta, `missing DOP_PRESET_UI_META for ${id}`);
    assert.ok(DOP_CATEGORIES.includes(meta.category), `invalid category for ${id}`);
    assert.ok(meta.code.length >= 3, `missing rig code for ${id}`);
    assert.ok(meta.svgPaths.length >= 1, `missing SVG vector paths for ${id}`);
    coveredCategories.add(meta.category);
  }
  assert.equal(coveredCategories.size, DOP_CATEGORIES.length, "all 6 DoP categories are populated");
});

test("DoP optical controls & stacked 2-beat moves compile deterministically and rehash quotes", async () => {
  const baseBody = {
    motionPreset: { id: "dolly-push-intense", version: 1 },
    lookRevisionId: LOOK.id,
    fields: { action: "stares across the rain-slicked alley", setting: "a neon alley at midnight" },
    duration: 10,
    aspect: "16:9",
    resolutionPolicy: "preview_first",
    deliverySoundtrack: "h3",
  };

  const baseRes = await (await req("POST", "/api/presets/compile", baseBody)).json();
  assert.ok(!baseRes.compiled.finalPrompt.includes("Cinematography:"), "omitted optics produces zero extra block");

  const emptyOpticsRes = await (await req("POST", "/api/presets/compile", { ...baseBody, optics: {} })).json();
  assert.equal(emptyOpticsRes.compiled.requestHash, baseRes.compiled.requestHash, "empty optics keeps requestHash identical");
  assert.equal(emptyOpticsRes.compiled.finalPrompt, baseRes.compiled.finalPrompt);

  const opticsBody = {
    ...baseBody,
    optics: {
      cameraStock: "35mm-film",
      lens: "anamorphic-flare",
      aperture: "f1.4-shallow",
      lightingStyle: "chiaroscuro-noir",
      tempo: "measured",
      secondaryMoveId: "hero-orbit-180",
    },
  };
  const rigRes = await (await req("POST", "/api/presets/compile", opticsBody)).json();
  assert.notEqual(rigRes.compiled.requestHash, baseRes.compiled.requestHash, "optics changes requestHash");
  assert.notEqual(rigRes.compiled.manifestSha256, baseRes.compiled.manifestSha256, "optics changes manifestSha256");
  assert.match(rigRes.compiled.finalPrompt, /Cinematography:.*35mm motion-picture film stock.*2x anamorphic cinema prime.*T1\.4 aperture.*chiaroscuro.*Second beat: midway through the shot, transition smoothly into "180° hero orbit"/);

  // Rejects secondaryMoveId matching primary preset
  const selfStack = await req("POST", "/api/presets/compile", {
    ...baseBody,
    optics: { secondaryMoveId: "dolly-push-intense" },
  });
  assert.equal(selfStack.status, 422);

  // Character-optional new DoP moves compile cleanly without a character in t2va mode
  for (const optionalId of ["static-wide-tableau", "fpv-glide-through", "first-person-pov"] as const) {
    const out = compileMotionPreset({
      motionPreset: { id: optionalId, version: 1 },
      duration: 8,
      aspect: "16:9",
      resolution: "768P",
      lookSnapshot: null,
      fields: { setting: "an ancient brutalist cathedral" },
    });
    assert.equal(out.mode, "t2va");
    assert.ok(out.finalPrompt.includes("brutalist cathedral"));
  }
});

test("Episode slots persist dop_optics and custom DoP presets support full CRUD", async () => {
  const patchRes = await req("PATCH", "/api/slots/slot_dop", {
    motion_preset_id: "vertigo-dolly-zoom",
    motion_preset_version: 1,
    look_revision_id: LOOK.id,
    shot_fields: { action: "freezes in realization" },
    dop_optics: { cameraStock: "16mm-grain", lens: "vintage-halation", secondaryMoveId: "whip-pan-snap" },
    duration_mode: "explicit",
    requested_duration: 6,
    requested_aspect: "16:9",
    resolution_policy: "preview_first",
    target_resolution: "2K",
  });
  assert.equal(patchRes.status, 200, await patchRes.text());
  const ep = await (await req("GET", "/api/episodes/ep_dop")).json();
  const slot = ep.episode.slots[0];
  assert.deepEqual(slot.dop_optics, {
    cameraStock: "16mm-grain",
    lens: "vintage-halation",
    secondaryMoveId: "whip-pan-snap",
  });

  // Custom DoP rig preset CRUD
  const list0 = await (await req("GET", "/api/dop-presets")).json();
  assert.equal(Object.keys(list0.uiMeta).length, 28);
  assert.equal(list0.customPresets.length, 0);

  const createRes = await req("POST", "/api/dop-presets", {
    name: "Noir 35mm Contrazoom",
    description: "Signature thriller contrazoom on 35mm anamorphic glass",
    motionPresetId: "vertigo-dolly-zoom",
    optics: { cameraStock: "35mm-film", lens: "anamorphic-flare", lightingStyle: "chiaroscuro-noir" },
    fields: { lighting: "harsh sodium streetlight" },
    aspect: "21:9",
    duration: 6,
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()).preset;
  assert.equal(created.name, "Noir 35mm Contrazoom");
  assert.equal(created.aspect, "21:9");

  const dupRes = await req("POST", "/api/dop-presets", {
    name: "noir 35mm contrazoom",
    motionPresetId: "locked-presenter",
  });
  assert.equal(dupRes.status, 400);

  const list1 = await (await req("GET", "/api/dop-presets")).json();
  assert.equal(list1.customPresets.length, 1);

  const delRes = await req("DELETE", `/api/dop-presets/${created.id}`);
  assert.equal(delRes.status, 200);
  const list2 = await (await req("GET", "/api/dop-presets")).json();
  assert.equal(list2.customPresets.length, 0);
});
