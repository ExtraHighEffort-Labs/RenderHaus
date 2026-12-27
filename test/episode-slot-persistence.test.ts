// I04b frontend persistence regression (higgsfield build spec §3.1/§5): the REAL released
// catalog -> the UI helpers the Episode form actually uses (presetMeta /
// slotPatchFromTemplateState / plannedRunTemplate / the slot-save ACK machine) -> the REAL
// slot PATCH and free-estimate HTTP contract. Pins the Deskoverview 422 fix (shot_fields
// filtered to the active preset's declared fields, backend strictness untouched), the
// pending-voice persistence path, and the save-ACK/paid gate at the actual HTTP boundary.
// Free endpoints only: no provider keys, no jobs, no network, no spend.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LookEligibility, TemplateFormSeed } from "../src/web/src/lib/template-form-state.js";
import type { MotionPresetCatalogEntry } from "../src/web/src/lib/api.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-slot-persist-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

// A 1x1 valid PNG: the locked-look fixture needs one probeable managed image, nothing more.
const IMG = path.join(TMP, "ref1.png");
fs.writeFileSync(IMG, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

// Any outbound fetch in this test is a defect: every endpoint exercised here is local and free.
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("no network expected in the slot-persistence regression");
}) as typeof fetch;

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { insertCharacterLook } = await import("../src/core/provenance.js");
const {
  buildTemplateRequest,
  initialSlotSaveState,
  initialTemplateFormState,
  plannedRunTemplate,
  presetMeta,
  slotPatchFromTemplateState,
  slotRunSemanticKey,
  slotSaveAcked,
  slotSaveBlocksPaid,
  slotSaveFailed,
  slotSaveIntent,
} = await import("../src/web/src/lib/template-form-state.js");

after(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- fixtures

const now = Date.now();
getDb()
  .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_slotui', 'Slot Ui Anchor', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', '[]', NULL, '{}', ?, ?)")
  .run(now, now);
const LOOK = await insertCharacterLook({
  characterId: "pr_slotui",
  lookKey: "main",
  revision: 1,
  displayName: "main v1",
  state: "locked",
  orderedAssets: [{ assetSha256: (await snapshotAsset(IMG)).sha256, displayName: "ref1.png", ordinal: 1 }],
  continuityNotes: "Keep the studio look.",
  visualLook: "flat illustration",
  voiceConfig: null,
  lockedAt: now,
});
getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = 'pr_slotui'").run(LOOK.id);
getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_slotui', 'Slot UI', ?, ?)").run(now, now);
const insertSlot = (id: string, position: number, preset: string | null) =>
  getDb()
    .prepare("INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, source_video, created_at, updated_at) VALUES (?, 'ep_slotui', ?, ?, 'First line.', ?, '', 'ref2va', NULL, ?, ?)")
    .run(id, position, preset, "https://example.com/source — Publisher, 2026-10-21", now, now);
insertSlot("slot_ui_tpl", 1, "pr_slotui");
insertSlot("slot_ui_desk", 2, null);

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string, body?: unknown) =>
  app.fetch(new Request(`http://127.0.0.1:4313${p}`, { method, headers: { host: "127.0.0.1:4313", ...H }, body: body === undefined ? undefined : JSON.stringify(body) }));
async function bodyOf<T = any>(r: Response): Promise<T> {
  const t = await r.text();
  try {
    return JSON.parse(t) as T;
  } catch {
    throw new Error(`Expected JSON (${r.status}): ${t.slice(0, 300)}`);
  }
}
const slotOf = async (id: string) => (await bodyOf<{ episode: any }>(await req("GET", "/api/episodes/ep_slotui"))).episode.slots.find((s: any) => s.id === id);
const catalogOf = async () => (await bodyOf<{ presets: MotionPresetCatalogEntry[] }>(await req("GET", "/api/motion-presets"))).presets;

const lockedLook = (over: Partial<LookEligibility> = {}): LookEligibility => ({
  revisionId: LOOK.id,
  characterName: "Slot Ui Anchor",
  locked: true,
  lockable: true,
  validationOk: true,
  imageCount: 1,
  missingImageCount: 0,
  archived: false,
  characterArchived: false,
  ...over,
});

// Mirrors the Episode form's seed for a slot visit: fields from the saved slot, no assumption.
const seedFor = (over: Partial<TemplateFormSeed> = {}): TemplateFormSeed => ({
  characterId: "pr_slotui",
  lookRevisionId: LOOK.id,
  speaking: true,
  script: "First line.",
  durationMode: "explicit",
  durationSeconds: 9,
  resolutionPolicy: "preview_first",
  targetResolution: "2K",
  ...over,
});

const ALL_FIELDS = { action: "leans in", setting: "the desk", lighting: "soft", look: "felt texture", foreground: "a brass compass" };

// ---------------------------------------------------------------- real catalog -> UI helper -> HTTP PATCH

test("every released preset's UI slot patch carries only its declared fields and PATCHes cleanly", async () => {
  const catalog = await catalogOf();
  assert.ok(catalog.length >= 8, "the real released catalog is served");
  for (const entry of catalog) {
    const meta = presetMeta(entry);
    const state = initialTemplateFormState(seedFor({ presetId: entry.id, aspect: meta.defaultAspect }));
    // The helper-level regression: even with a stale foreground value held in the form state,
    // the wire payload only ever contains the ACTIVE preset's declared fields.
    const patch = slotPatchFromTemplateState({ ...state, fields: { ...ALL_FIELDS } }, meta, null, true);
    assert.deepEqual(
      Object.keys(patch.shot_fields ?? {}).sort(),
      meta.fieldKeys.slice().sort(),
      `${entry.id}: shot_fields must match the active preset's declared fields`,
    );
    const r = await req("PATCH", "/api/slots/slot_ui_tpl", patch);
    assert.equal(r.status, 200, `${entry.id}: ${await r.text()}`);
    const saved = await slotOf("slot_ui_tpl");
    assert.equal(saved.motion_preset_id, entry.id);
    assert.equal(saved.motion_preset_version, entry.version);
    assert.equal(saved.look_revision_id, LOOK.id);
    assert.equal(saved.shot_fields?.foreground, meta.hasForeground ? ALL_FIELDS.foreground : undefined, `${entry.id}: foreground round-trips only where declared`);
    assert.equal(saved.script, "First line.");
    assert.equal(saved.duration_mode, "explicit");
    assert.equal(saved.requested_duration, 9);
  }
});

test("the unfiltered pre-fix payload is still rejected 422 by the unchanged strict backend", async () => {
  const catalog = await catalogOf();
  const desk = catalog.find((c) => c.id === "desk-topview")!;
  const patch = slotPatchFromTemplateState(initialTemplateFormState(seedFor({ presetId: desk.id })), presetMeta(desk), null, true);
  // The exact pre-fix defect: slotPatch used to spread all five form fields, so a leftover
  // foreground:'' reached the wire and the PATCH failed with INVALID_TEMPLATE_INPUT.
  const preFix = { ...patch, shot_fields: { ...ALL_FIELDS, foreground: "" }, preset_id: null, look_revision_id: null };
  const r = await req("PATCH", "/api/slots/slot_ui_desk", preFix);
  assert.equal(r.status, 422);
  const body = await bodyOf<any>(r);
  assert.equal(body.code, "INVALID_TEMPLATE_INPUT");
  assert.deepEqual(body.fields, ["fields.foreground"]);
  assert.match(body.error ?? body.message ?? "", /foreground.*not a field of Desk overview/i);
});

test("pending-voice edits with no buildable request still persist through the slot patch", async () => {
  const catalog = await catalogOf();
  const entry = catalog.find((c) => c.id === "context-reveal")!;
  const meta = presetMeta(entry);
  // Pending voice: script edited on screen, no take attached — the standalone request cannot
  // build (requestKey stays null in the lifted snapshot), yet the edit must reach the slot.
  const state = initialTemplateFormState(seedFor({ presetId: entry.id, script: "EDITED WHILE PENDING.", audio: null, durationSeconds: 7 }));
  const built = buildTemplateRequest(state, meta, lockedLook());
  assert.ok(!built.ok, "fixture sanity: no audio take means no standalone request");
  const patch = slotPatchFromTemplateState(state, meta, null, true);
  assert.equal(patch.script, "EDITED WHILE PENDING.");
  const r = await req("PATCH", "/api/slots/slot_ui_tpl", patch);
  assert.equal(r.status, 200, await r.text());
  const saved = await slotOf("slot_ui_tpl");
  assert.equal(saved.script, "EDITED WHILE PENDING.");
  assert.equal(saved.requested_duration, 7);
});

// ---------------------------------------------------------------- save-ACK semantics at the HTTP boundary

test("a really failing PATCH keeps the paid gate closed until a successful free ACK", async () => {
  const catalog = await catalogOf();
  const entry = catalog.find((c) => c.id === "context-reveal")!;
  const meta = presetMeta(entry);
  const baseline = slotPatchFromTemplateState(initialTemplateFormState(seedFor({ presetId: entry.id, script: "EDITED WHILE PENDING." })), meta, null, true);
  let m = initialSlotSaveState(JSON.stringify(baseline));
  m = slotSaveAcked(m, JSON.stringify(baseline));

  // A real failure with a UI-shaped payload: the selected look is archived mid-session, so
  // the next debounced save is rejected by the live server.
  getDb().prepare("UPDATE character_looks SET state = 'archived' WHERE id = ?").run(LOOK.id);
  const second = slotPatchFromTemplateState(initialTemplateFormState(seedFor({ presetId: entry.id, script: "SECOND EDIT." })), meta, null, true);
  m = slotSaveIntent(m, JSON.stringify(second));
  const failed = await req("PATCH", "/api/slots/slot_ui_tpl", second);
  assert.ok(failed.status >= 400, `the archived-look save must really fail (${failed.status})`);
  const failedBody = await bodyOf<any>(failed);
  m = slotSaveFailed(m, failedBody.message ?? failedBody.error ?? "save failed");
  assert.ok(slotSaveBlocksPaid(m), "a known-failed save blocks Voice/Produce");

  // A newer edit does not silently retire the error, and identical content never reschedules.
  const third = slotPatchFromTemplateState(initialTemplateFormState(seedFor({ presetId: entry.id, script: "THIRD EDIT." })), meta, null, true);
  m = slotSaveIntent(m, JSON.stringify(third));
  assert.ok(slotSaveBlocksPaid(m));
  assert.equal(slotSaveIntent(m, JSON.stringify(third)), m);

  // The free retry succeeds once the look is healthy again; only that ACK reopens paid actions.
  getDb().prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(LOOK.id);
  const ok = await req("PATCH", "/api/slots/slot_ui_tpl", third);
  assert.equal(ok.status, 200, await ok.text());
  m = slotSaveAcked(m, JSON.stringify(third));
  assert.equal(slotSaveBlocksPaid(m), false);
  const saved = await slotOf("slot_ui_tpl");
  assert.equal(saved.script, "THIRD EDIT.");
});

test("rapid coalesced edits dispatch exactly the latest intent to the server", async () => {
  const catalog = await catalogOf();
  const entry = catalog.find((c) => c.id === "quarter-arc")!;
  const meta = presetMeta(entry);
  const baseline = slotPatchFromTemplateState(initialTemplateFormState(seedFor({ presetId: entry.id, script: "THIRD EDIT." })), meta, null, true);
  let m = initialSlotSaveState(JSON.stringify(baseline));
  const patches = ["A.", "B.", "C."].map((script) => slotPatchFromTemplateState(initialTemplateFormState(seedFor({ presetId: entry.id, script })), meta, null, true));
  for (const p of patches) m = slotSaveIntent(m, JSON.stringify(p));
  assert.equal(m.pending, JSON.stringify(patches[2]), "only the latest intent is queued");
  // The debounced dispatch sends exactly that one PATCH (the controller's latestPatch slot).
  const r = await req("PATCH", "/api/slots/slot_ui_tpl", patches[2]);
  assert.equal(r.status, 200, await r.text());
  m = slotSaveAcked(m, JSON.stringify(patches[2]));
  assert.equal(m.pending, null);
  const saved = await slotOf("slot_ui_tpl");
  assert.equal(saved.script, "C.");
  assert.equal(saved.motion_preset_id, "quarter-arc");
});

// ---------------------------------------------------------------- deferred save-queue ordering

/**
 * Mirrors Episode.tsx's save-queue wiring rule-for-rule (the latestPatch slot, dispatchSave,
 * retrySave's capture-before-clear, flush = dispatch + await the serialized chain) so the
 * deferred timelines below exercise the real ordering semantics against the real server.
 * `send` applies each PATCH's ACK/failure to the machine one macrotask AFTER the response,
 * so later intents can land while an older PATCH is genuinely in flight.
 */
const controller = (slotId: string, baseline: string) => {
  let machine = slotSaveAcked(initialSlotSaveState(baseline), baseline);
  let latest: string | null = null;
  let failed: string | null = null;
  const sent: string[] = [];
  let tail: Promise<void> = Promise.resolve();
  const send = async (serialized: string) => {
    sent.push(serialized);
    const r = await req("PATCH", `/api/slots/${slotId}`, JSON.parse(serialized));
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (r.status === 200) {
      machine = slotSaveAcked(machine, serialized);
      failed = null;
    } else {
      machine = slotSaveFailed(machine, (await bodyOf<any>(r)).error ?? "save failed");
      failed = serialized;
    }
  };
  const chain = (serialized: string) => {
    tail = tail.then(() => send(serialized));
    return tail;
  };
  const dispatch = () => {
    const next = latest;
    latest = null;
    if (next) void chain(next);
  };
  return {
    machine: () => machine,
    sent: () => sent.slice(),
    intent: (serialized: string) => {
      const next = slotSaveIntent(machine, serialized);
      if (next === machine) return;
      machine = next;
      latest = serialized;
    },
    dispatch,
    retry: async () => {
      const target = latest ?? failed;
      latest = null;
      if (target) void chain(target);
      await tail;
    },
    flush: async () => {
      dispatch();
      await tail;
    },
  };
};

const ctxEntry = async () => {
  const catalog = await catalogOf();
  const entry = catalog.find((c) => c.id === "context-reveal")!;
  return { meta: presetMeta(entry), patch: (script: string) => JSON.stringify(slotPatchFromTemplateState(initialTemplateFormState(seedFor({ presetId: entry.id, script })), presetMeta(entry), null, true)) };
};

test("B queued then revert A dispatches A only; the server never lands the stale B", async () => {
  const { patch } = await ctxEntry();
  const A = patch("REVERT BASE A.");
  assert.equal((await req("PATCH", "/api/slots/slot_ui_tpl", JSON.parse(A))).status, 200);
  const c = controller("slot_ui_tpl", A);
  c.intent(patch("QUEUED B.")); // debounced, not yet dispatched
  c.intent(A); // revert to the ACK baseline before the debounce fires
  await c.flush();
  assert.deepEqual(c.sent(), [A], "the queued B is replaced by the revert, never dispatched");
  assert.deepEqual(c.machine(), { persisted: A, pending: null, error: null });
  assert.equal((await slotOf("slot_ui_tpl")).script, "REVERT BASE A.");
});

test("B in flight then revert A: the serialized chain lands B then A and ends at A", async () => {
  const { patch } = await ctxEntry();
  const A = patch("INFLIGHT BASE A.");
  assert.equal((await req("PATCH", "/api/slots/slot_ui_tpl", JSON.parse(A))).status, 200);
  const c = controller("slot_ui_tpl", A);
  c.intent(patch("INFLIGHT B."));
  c.dispatch(); // B is now in flight; its response (and machine ACK) is deferred a tick
  c.intent(A); // the revert lands while B is still unacknowledged
  await c.flush();
  assert.deepEqual(c.sent(), [patch("INFLIGHT B."), A], "B completes first, the requeued A follows");
  assert.equal(c.machine().persisted, A, "the older in-flight ACK does not swallow the revert");
  assert.equal(c.machine().pending, null);
  assert.equal((await slotOf("slot_ui_tpl")).script, "INFLIGHT BASE A.");
});

test("failed B + newer queued C + Retry submits exactly C; the server ends at C with no late B", async () => {
  const { patch } = await ctxEntry();
  const A = patch("RETRY BASE A.");
  assert.equal((await req("PATCH", "/api/slots/slot_ui_tpl", JSON.parse(A))).status, 200);
  const c = controller("slot_ui_tpl", A);
  // B really fails: the selected look is archived mid-session.
  getDb().prepare("UPDATE character_looks SET state = 'archived' WHERE id = ?").run(LOOK.id);
  c.intent(patch("FAILED B."));
  await c.flush();
  assert.deepEqual(c.sent(), [patch("FAILED B.")]);
  assert.ok(slotSaveBlocksPaid(c.machine()), "the failed save keeps the paid gate shut");
  getDb().prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(LOOK.id);
  const C = patch("NEWEST C.");
  c.intent(C); // newest edit queued after the failure
  await c.retry();
  assert.deepEqual(c.sent(), [patch("FAILED B."), C], "the retry submits exactly one target: the newest C");
  assert.equal(slotSaveBlocksPaid(c.machine()), false);
  const saved = await slotOf("slot_ui_tpl");
  assert.equal(saved.script, "NEWEST C.", "no stale B lands after C");
});

test("a paid flush cannot proceed until the latest intent's ACK retires the failure", async () => {
  const { patch } = await ctxEntry();
  const A = patch("GATE BASE A.");
  assert.equal((await req("PATCH", "/api/slots/slot_ui_tpl", JSON.parse(A))).status, 200);
  const c = controller("slot_ui_tpl", A);
  getDb().prepare("UPDATE character_looks SET state = 'archived' WHERE id = ?").run(LOOK.id);
  c.intent(patch("GATE B."));
  await c.flush();
  assert.ok(slotSaveBlocksPaid(c.machine()));
  getDb().prepare("UPDATE character_looks SET state = 'locked' WHERE id = ?").run(LOOK.id);
  const C = patch("GATE C.");
  c.intent(C);
  c.dispatch(); // C is in flight, its ACK deferred
  // The paid callback is flush-then-gate: while C's ACK has not landed the gate stays shut…
  assert.ok(slotSaveBlocksPaid(c.machine()), "the gate cannot pass before the latest ACK");
  let gateOpen = false;
  const paid = (async () => {
    await c.flush();
    gateOpen = !slotSaveBlocksPaid(c.machine());
  })();
  await paid;
  assert.ok(gateOpen, "the gate opens only after C's ACK retires the failure");
  assert.deepEqual(c.sent(), [patch("GATE B."), C], "each intent is submitted exactly once");
  assert.equal((await slotOf("slot_ui_tpl")).script, "GATE C.");
});

// ---------------------------------------------------------------- planned override at the action boundary

test("the click-time planned override rides the free estimate unchanged and is not retargeted by later edits", async () => {
  const catalog = await catalogOf();
  const entry = catalog.find((c) => c.id === "context-reveal")!;
  const meta = presetMeta(entry);
  const stateAtClick = initialTemplateFormState(seedFor({
    presetId: entry.id,
    script: "CLICK LINE.",
    durationSeconds: 12,
    aspect: "16:9",
  }));
  const planned = plannedRunTemplate({ ...stateAtClick, fields: { ...ALL_FIELDS, foreground: "" } }, meta, lockedLook());
  assert.ok(planned.ok);
  const captured = JSON.stringify(planned.request);
  // The flushed click state is on the slot before the free estimate, exactly like the UI flow.
  const flush = await req("PATCH", "/api/slots/slot_ui_tpl", slotPatchFromTemplateState({ ...stateAtClick, fields: { ...ALL_FIELDS } }, meta, null, true));
  assert.equal(flush.status, 200, await flush.text());
  // The richer override body (full template/look/fields/script/duration/aspect/quality/target,
  // no audioReference) is accepted by the REAL free estimate route and prices the voice.
  const est = await req("POST", "/api/slots/slot_ui_tpl/estimate", { modelTier: "fast", template: planned.request });
  const estText = await est.text();
  assert.equal(est.status, 200, estText);
  const estBody = JSON.parse(estText);
  assert.ok(estBody.voice?.quote?.quoteId, "the voice quote is issued against the flushed click state");
  assert.ok(estBody.video?.estimate?.totalUsd > 0, "the pending-voice ceiling is priced");
  // Edits during the free await change the form, not the captured action body…
  const editedState = initialTemplateFormState(seedFor({ presetId: entry.id, script: "EDITED DURING AWAIT.", durationSeconds: 4 }));
  const edited = plannedRunTemplate({ ...editedState, fields: { ...ALL_FIELDS, action: "EDITED ACTION", foreground: "" } }, meta, lockedLook());
  assert.ok(edited.ok);
  assert.notEqual(JSON.stringify(edited.request), captured);
  assert.equal(JSON.stringify(planned.request), captured, "the captured body is never mutated by later edits");
  // …and the run operation identity minted at click time matches the captured state, not the edits.
  const slot = { id: "slot_ui_tpl", video_mode: "ref2va" as const };
  assert.notEqual(slotRunSemanticKey("run", slot, editedState), slotRunSemanticKey("run", slot, stateAtClick));
});

test("the quote-only assumption never persists; a fresh visit seeds without one", async () => {
  const catalog = await catalogOf();
  const entry = catalog.find((c) => c.id === "context-reveal")!;
  const meta = presetMeta(entry);
  const assumed = initialTemplateFormState(seedFor({ presetId: entry.id, assumedKeepRate: 0.4 }));
  const patch = slotPatchFromTemplateState(assumed, meta, null, true);
  assert.ok(!("assumedKeepRate" in patch) && !("expectedKeepRate" in patch), "the assumption stays off the slot PATCH");
  const r = await req("PATCH", "/api/slots/slot_ui_tpl", patch);
  assert.equal(r.status, 200, await r.text());
  // The planned action carries it (quote-only), the saved slot has no trace of it…
  const planned = plannedRunTemplate(assumed, meta, lockedLook());
  assert.ok(planned.ok && planned.request.expectedKeepRate === 0.4);
  const saved = await slotOf("slot_ui_tpl");
  // …and the seed a fresh visit rebuilds from the saved DTO starts without an assumption.
  const freshSeed: TemplateFormSeed = {
    presetId: saved.motion_preset_id,
    fields: {
      action: saved.shot_fields?.action ?? "",
      setting: saved.shot_fields?.setting ?? "",
      lighting: saved.shot_fields?.lighting ?? "",
      look: saved.shot_fields?.look ?? "",
      foreground: saved.shot_fields?.foreground ?? "",
    },
    characterId: saved.preset_id,
    lookRevisionId: saved.look_revision_id,
    script: saved.script,
    durationMode: saved.duration_mode,
    durationSeconds: saved.requested_duration ?? 10,
    aspect: saved.requested_aspect,
    resolutionPolicy: saved.resolution_policy,
    targetResolution: saved.target_resolution,
  };
  assert.equal(initialTemplateFormState(freshSeed).assumedKeepRate, null);
});
