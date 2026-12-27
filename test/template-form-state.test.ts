// Pure behavior tests for the I04a template-form state core: request building, semantic
// identity, the reviewed-quote flow (edit invalidation, late-response races, 409 stale
// handling) and the idempotency-key lifecycle. Mirrors observable behavior only — no
// React, no network, no implementation re-statement.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyPreset,
  buildTemplateRequest,
  describeSubmitFailure,
  DURATION_MAX,
  DURATION_MIN,
  estimateFailed,
  estimateSettled,
  estimateStarted,
  FIELD_LIMITS,
  formStateIdentity,
  freshQuoteFromStaleError,
  initialTemplateFormState,
  markQuoteStale,
  operationAdmitted,
  operationKeyFor,
  presetMeta,
  renewReview,
  requestChanged,
  reviewedQuoteFrom,
  semanticRequestKey,
  slotPatchFromTemplateState,
  slotRunSemanticKey,
  initialSlotSaveState,
  slotSaveAcked,
  slotSaveBlocksPaid,
  slotSaveFailed,
  slotSaveIntent,
  plannedRunTemplate,
  submitReadyQuote,
  quoteExpired,
  type LookEligibility,
  type QuoteFlow,
  type TemplateFormState,
} from "../src/web/src/lib/template-form-state";
import type { EstimatePresetResponse, MotionPresetCatalogEntry } from "../src/web/src/lib/api";

// ---------------------------------------------------------------- fixtures

const catalogEntry = (over: Partial<MotionPresetCatalogEntry> = {}): MotionPresetCatalogEntry => ({
  id: "locked-presenter",
  version: 1,
  name: "Held presenter",
  description: "Hold a steady medium close-up.",
  defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
  fieldSchema: {
    requiresCharacter: true,
    fields: [
      { key: "action", required: false, singleLine: true, maxCodePoints: 600, default: "speaking directly to camera" },
      { key: "setting", required: false, singleLine: true, maxCodePoints: 600, default: "a modern news desk" },
      { key: "lighting", required: false, singleLine: true, maxCodePoints: 400, default: "soft studio illumination" },
      { key: "look", required: false, singleLine: true, maxCodePoints: 600, default: null },
    ],
    duration: { min: 4, max: 15, auto: "audio", default: 10 },
    aspect: { allowed: ["9:16"], default: "9:16" },
    resolution: { policies: ["preview_first", "direct_2k"], targets: ["768P", "2K"], defaultTarget: "2K" },
  },
  active: true,
  ...over,
});

const deskEntry = () =>
  catalogEntry({
    id: "desk-topview",
    name: "Desk overview",
    defaults: { duration: 8, resolution: "768P", aspect: "9:16" },
    fieldSchema: { ...(catalogEntry().fieldSchema as object), requiresCharacter: false, duration: { min: 4, max: 15, auto: "audio", default: 8 } },
  });

const propEntry = () =>
  catalogEntry({
    id: "prop-attention",
    name: "Prop to presenter",
    fieldSchema: {
      ...(catalogEntry().fieldSchema as object),
      fields: [
        ...(catalogEntry().fieldSchema as { fields: unknown[] }).fields,
        { key: "foreground", required: true, singleLine: true, maxCodePoints: 300, default: null },
      ],
    },
  });

const lockedLook = (over: Partial<LookEligibility> = {}): LookEligibility => ({
  revisionId: "look_locked1",
  characterName: "Chet Weights",
  locked: true,
  lockable: true,
  validationOk: true,
  imageCount: 5,
  missingImageCount: 0,
  archived: false,
  characterArchived: false,
  ...over,
});

const form = (over: Partial<TemplateFormState> = {}): TemplateFormState => ({
  ...initialTemplateFormState(),
  presetId: "locked-presenter",
  ...over,
});

const T0 = 1_700_000_000_000;
const quoteOf = (id: string, totalUsd: number, expiresAt = T0 + 300_000) =>
  reviewedQuoteFrom({
    requestHash: "rh",
    manifestHash: "mh",
    quote: { id, createdAt: T0, expiresAt },
    estimate: { provider: "minimax", totalUsd, lines: [], units: { kind: "seconds", value: 10 }, notes: [] },
    basis: {
      rateVersion: "minimax-h3-base-2026-10-24",
      rateSourceUrl: "https://platform.minimax.io/docs/pricing/overview",
      rateCheckedAtIsoDate: "2026-10-24",
      policy: "preview_first",
      target: "2K",
      creationResolution: "768P",
      referenceImages: 5,
      audioReady: true,
      duration: { mode: "explicit", resolvedSeconds: 10, basis: "explicit", provisional: false },
    },
    warnings: [],
  } satisfies EstimatePresetResponse);

// ---------------------------------------------------------------- preset metadata & defaults

test("preset metadata derives character/foreground/duration facts from the catalog schema", () => {
  const presenter = presetMeta(catalogEntry());
  assert.equal(presenter.requiresCharacter, true);
  assert.equal(presenter.hasForeground, false);
  assert.equal(presenter.defaultDuration, 10);
  const desk = presetMeta(deskEntry());
  assert.equal(desk.requiresCharacter, false);
  assert.equal(desk.defaultDuration, 8);
  const prop = presetMeta(propEntry());
  assert.equal(prop.hasForeground, true);
});

test("selecting a template applies its catalog defaults (desk 8s, others 10s)", () => {
  let state = initialTemplateFormState();
  state = applyPreset(state, presetMeta(deskEntry()));
  assert.equal(state.durationSeconds, 8);
  assert.equal(state.presetId, "desk-topview");
  state = applyPreset(state, presetMeta(catalogEntry()));
  assert.equal(state.durationSeconds, 10);
});

test("switching away from Prop to presenter clears the hidden foreground field and builds a valid request", () => {
  let state = applyPreset(initialTemplateFormState(), presetMeta(propEntry()));
  state = {
    ...state,
    fields: { ...state.fields, action: "holds up the prop", setting: "a rainy rooftop", foreground: "a brass compass" },
  };
  // Staying on a foreground template keeps the value.
  const stillProp = applyPreset(state, presetMeta(propEntry()));
  assert.equal(stillProp.fields.foreground, "a brass compass");
  // Switching to any non-foreground template drops only the invisible field; user text stays.
  const switched = applyPreset(state, presetMeta(catalogEntry()));
  assert.equal(switched.presetId, "locked-presenter");
  assert.equal(switched.fields.foreground, "");
  assert.equal(switched.fields.action, "holds up the prop");
  assert.equal(switched.fields.setting, "a rainy rooftop");
  // The repaired state builds a clean request with no foreground key.
  const built = buildTemplateRequest(switched, presetMeta(catalogEntry()), lockedLook());
  assert.ok(built.ok);
  assert.equal(built.request.fields.foreground, undefined);
});

// ---------------------------------------------------------------- request building

test("a complete speaking request builds the exact §6 TemplateRequest", () => {
  const built = buildTemplateRequest(
    form({ fields: { action: "", setting: "a rainy rooftop", lighting: "", look: "", foreground: "" }, script: "Good evening.", audio: { jobId: "el_1" }, durationMode: "auto", deliverySoundtrack: "voice" }),
    presetMeta(catalogEntry()),
    lockedLook(),
  );
  assert.ok(built.ok);
  assert.deepEqual(built.request, {
    motionPreset: { id: "locked-presenter", version: 1 },
    lookRevisionId: "look_locked1",
    fields: { setting: "a rainy rooftop" },
    script: "Good evening.",
    audioReference: { jobId: "el_1" },
    duration: "auto",
    aspect: "9:16",
    resolutionPolicy: "preview_first",
    targetResolution: "2K",
    deliverySoundtrack: "voice",
  });
});

test("a character template without a locked look is blocked, never silently characterless", () => {
  const built = buildTemplateRequest(form(), presetMeta(catalogEntry()), null);
  assert.ok(!built.ok);
  assert.ok(built.issues.some((i) => i.field === "lookRevisionId" && /locked character look/.test(i.message)));
});

test("draft, archived, invalid and missing-file looks all block", () => {
  const cases: LookEligibility[] = [
    lockedLook({ locked: false }),
    lockedLook({ archived: true }),
    lockedLook({ characterArchived: true }),
    lockedLook({ validationOk: false, lockable: false }),
    lockedLook({ missingImageCount: 2 }),
    lockedLook({ imageCount: 10 }),
    lockedLook({ imageCount: 0 }),
  ];
  for (const look of cases) {
    const built = buildTemplateRequest(form(), presetMeta(catalogEntry()), look);
    assert.ok(!built.ok, `expected block for ${JSON.stringify(look)}`);
    assert.ok(built.issues.some((i) => i.field === "lookRevisionId"));
  }
});

test("desk-topview without a character is a valid silent t2va request; speech is blocked", () => {
  const silent = buildTemplateRequest(
    form({ presetId: "desk-topview", speaking: false, fields: { action: "layout papers", setting: "", lighting: "", look: "", foreground: "" } }),
    presetMeta(deskEntry()),
    null,
  );
  assert.ok(silent.ok);
  assert.equal(silent.request.lookRevisionId, undefined);
  assert.equal(silent.request.audioReference, undefined);
  assert.equal(silent.request.script, undefined);

  const talking = buildTemplateRequest(
    form({ presetId: "desk-topview", script: "Hi", audio: { jobId: "el_1" } }),
    presetMeta(deskEntry()),
    null,
  );
  assert.ok(!talking.ok);
  assert.ok(talking.issues.some((i) => i.field === "audioReference" && /text-only/.test(i.message)));
});

test("foreground is required for prop-attention and forbidden elsewhere", () => {
  const missing = buildTemplateRequest(form({ presetId: "prop-attention", fields: { action: "", setting: "", lighting: "", look: "", foreground: "" } }), presetMeta(propEntry()), lockedLook());
  assert.ok(!missing.ok && missing.issues.some((i) => i.field === "fields.foreground"));
  const provided = buildTemplateRequest(form({ presetId: "prop-attention", fields: { action: "", setting: "", lighting: "", look: "", foreground: "a brass compass" } }), presetMeta(propEntry()), lockedLook());
  assert.ok(provided.ok && provided.request.fields.foreground === "a brass compass");
  const stray = buildTemplateRequest(form({ fields: { action: "", setting: "", lighting: "", look: "", foreground: "a prop" } }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!stray.ok && stray.issues.some((i) => i.field === "fields.foreground" && /only/i.test(i.message)));
});

test("script and audio must pair: neither alone", () => {
  const noScript = buildTemplateRequest(form({ audio: { jobId: "el_1" }, script: "" }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!noScript.ok && noScript.issues.some((i) => i.field === "script"));
  const noAudio = buildTemplateRequest(form({ script: "Good evening." }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!noAudio.ok && noAudio.issues.some((i) => i.field === "audioReference"));
});

test("structured fields reject newlines/control characters and overlength; limits are code points", () => {
  const withNewline = buildTemplateRequest(form({ fields: { action: "speaking\nwith a break", setting: "", lighting: "", look: "", foreground: "" } }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!withNewline.ok && withNewline.issues.some((i) => i.field === "fields.action" && /single line/.test(i.message)));

  const long = "x".repeat(FIELD_LIMITS.lighting + 1);
  const over = buildTemplateRequest(form({ fields: { action: "", setting: "", lighting: long, look: "", foreground: "" } }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!over.ok && over.issues.some((i) => i.field === "fields.lighting" && /code-point/.test(i.message)));

  const emoji = "💡".repeat(FIELD_LIMITS.lighting + 1); // astral plane: 2 UTF-16 units each
  const emojiOver = buildTemplateRequest(form({ fields: { action: "", setting: "", lighting: emoji, look: "", foreground: "" } }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!emojiOver.ok, "overlength must be counted in code points, not UTF-16 units");
});

test("duration is 4–15 explicit, or auto only with audio", () => {
  const autoNoAudio = buildTemplateRequest(form({ durationMode: "auto" }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!autoNoAudio.ok && autoNoAudio.issues.some((i) => i.field === "duration" && /voice/i.test(autoNoAudio.issues.find((i) => i.field === "duration")!.message)));
  const autoWithAudio = buildTemplateRequest(form({ durationMode: "auto", script: "Line.", audio: { jobId: "el_1" } }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(autoWithAudio.ok && autoWithAudio.request.duration === "auto");
  for (const bad of [DURATION_MIN - 1, DURATION_MAX + 1, 4.5]) {
    const built = buildTemplateRequest(form({ durationSeconds: bad as number }), presetMeta(catalogEntry()), lockedLook());
    assert.ok(!built.ok && built.issues.some((i) => i.field === "duration"), `duration ${bad} must block`);
  }
  const fine = buildTemplateRequest(form({ durationSeconds: 15 }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(fine.ok && fine.request.duration === 15);
});

test("resolution policy and target stay coupled", () => {
  const mismatch = buildTemplateRequest(form({ resolutionPolicy: "direct_2k", targetResolution: "768P" }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!mismatch.ok && mismatch.issues.some((i) => i.field === "targetResolution"));
  const direct = buildTemplateRequest(form({ resolutionPolicy: "direct_2k", targetResolution: "2K" }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(direct.ok && direct.request.resolutionPolicy === "direct_2k");
});

test("silent shots require an explicit action; speaking shots fall back to the default action", () => {
  const silentNoAction = buildTemplateRequest(form({ speaking: false, fields: { action: "", setting: "", lighting: "", look: "", foreground: "" } }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!silentNoAction.ok && silentNoAction.issues.some((i) => i.field === "fields.action"));
  const speakingNoAction = buildTemplateRequest(form(), presetMeta(catalogEntry()), lockedLook());
  assert.ok(speakingNoAction.ok && speakingNoAction.request.fields.action === undefined);
});

// ---------------------------------------------------------------- semantic identity

test("semantic key ignores metadata but tracks everything that changes generation or price", () => {
  const base = buildTemplateRequest(form({ script: "Line.", audio: { jobId: "el_1" }, durationMode: "auto" }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(base.ok);
  const r = base.request;
  const key = semanticRequestKey(r);
  assert.equal(semanticRequestKey({ ...r, label: "take 2", episodeId: "ep_1", slotId: "slot_1" }), key, "metadata must not re-key");
  assert.notEqual(semanticRequestKey({ ...r, duration: 9 }), key, "duration change re-keys");
  assert.notEqual(semanticRequestKey({ ...r, lookRevisionId: "look_locked2" }), key, "look change re-keys");
  assert.notEqual(semanticRequestKey({ ...r, aspect: "16:9" }), key, "aspect change re-keys");
});

test("semantically equivalent text edits keep the same key (NFC + trim mirror the server)", () => {
  const a = buildTemplateRequest(form({ fields: { action: "  speaking directly to camera ", setting: "", lighting: "", look: "", foreground: "" }, script: "Line.", audio: { jobId: "el_1" }, durationMode: "auto" }), presetMeta(catalogEntry()), lockedLook());
  const b = buildTemplateRequest(form({ fields: { action: "speaking directly to camera", setting: "", lighting: "", look: "", foreground: "" }, script: "Line.", audio: { jobId: "el_1" }, durationMode: "auto" }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(a.ok && b.ok);
  assert.equal(semanticRequestKey(b.request), semanticRequestKey(a.request));
  const nfcA = buildTemplateRequest(form({ script: "café", audio: { jobId: "el_1" }, durationMode: "auto" }), presetMeta(catalogEntry()), lockedLook());
  const decomposed = "café".normalize("NFD");
  const nfcB = buildTemplateRequest(form({ script: decomposed, audio: { jobId: "el_1" }, durationMode: "auto" }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(nfcA.ok && nfcB.ok);
  assert.equal(semanticRequestKey(nfcB.request), semanticRequestKey(nfcA.request), "NFD input must NFC-normalize to the same identity");
});

// ---------------------------------------------------------------- quote flow: edits, races, stale

const readyFlow = (requestKey = "k1"): QuoteFlow => estimateSettled(estimateStarted({ phase: "idle", notice: null }, requestKey), requestKey, quoteOf("q1", 0.8));

test("editing invalidates a reviewed quote", () => {
  const after = requestChanged(readyFlow());
  assert.equal(after.phase, "idle");
  assert.match((after as { notice: string | null }).notice ?? "", /no longer valid/i);
});

test("a late estimate response for an older request can never replace the newer state", () => {
  let flow = readyFlow("k1"); // reviewed for k1
  flow = requestChanged(flow); // user edits: idle
  flow = estimateStarted(flow, "k2"); // estimating for k2
  const staleResponse = estimateSettled(flow, "k1", quoteOf("q_late", 0.99));
  assert.equal(staleResponse.phase, "estimating", "k1 response must be discarded while k2 is in flight");
  const current = estimateSettled(staleResponse, "k2", quoteOf("q2", 0.81));
  assert.equal(current.phase, "reviewed");
  assert.equal((current as { quote: { quoteId: string } }).quote.quoteId, "q2");
});

test("estimate failure only lands on the matching request", () => {
  let flow = estimateStarted({ phase: "idle", notice: null }, "k2");
  flow = estimateFailed(flow, "k1", "boom");
  assert.equal(flow.phase, "estimating");
  flow = estimateFailed(flow, "k2", "boom");
  assert.equal(flow.phase, "idle");
});

test("a stale 409 shows the fresh quote but blocks submission until an explicit review click", () => {
  let flow = readyFlow("k1");
  flow = markQuoteStale(flow, quoteOf("q_fresh", 0.95), "Quote expired.");
  assert.equal(flow.phase, "stale");
  assert.equal(submitReadyQuote(flow, "k1", T0 + 1000), null, "stale must never autosubmit");
  flow = renewReview(flow);
  assert.equal(flow.phase, "reviewed");
  const quote = submitReadyQuote(flow, "k1", T0 + 1000);
  assert.ok(quote && quote.quoteId === "q_fresh", "renewed review arms the fresh quote");
});

test("an expired reviewed quote is not submittable", () => {
  const flow = estimateSettled(estimateStarted({ phase: "idle", notice: null }, "k1"), "k1", quoteOf("q1", 0.8, T0 + 10_000));
  assert.ok(quoteExpired((flow as { quote: { expiresAt: number } }).quote, T0 + 20_000));
  assert.equal(submitReadyQuote(flow, "k1", T0 + 20_000), null);
});

test("a reviewed quote for a different request does not arm submission", () => {
  const flow = readyFlow("k1");
  assert.equal(submitReadyQuote(flow, "k2", T0 + 1000), null);
});

// ---------------------------------------------------------------- idempotency lifecycle

test("the operation key is minted once per operation and reused for retries and double clicks", () => {
  let out = operationKeyFor(null, "k1", () => "key-A");
  assert.equal(out.key, "key-A");
  out = operationKeyFor(out.ledger, "k1", () => "key-B");
  assert.equal(out.key, "key-A", "same semantic request must reuse the key");
  assert.equal(out.ledger?.attempts, 2);
  out = operationKeyFor(out.ledger, "k1", () => "key-B");
  assert.equal(out.key, "key-A", "network-uncertain retry keeps the key");
});

test("an edited semantic request gets a fresh key, and admission retires it", () => {
  let out = operationKeyFor(null, "k1", () => "key-A");
  out = operationKeyFor(out.ledger, "k2", () => "key-B");
  assert.equal(out.key, "key-B");
  assert.equal(operationAdmitted(), null);
});

// ---------------------------------------------------------------- 409 + failure presentation

const stale409 = {
  ok: false as const,
  status: 409,
  body: {
    code: "QUOTE_STALE",
    message: "The quote expired or rates changed.",
    retryable: true,
    currentQuote: {
      requestHash: "rh2",
      manifestHash: "mh2",
      quote: { id: "q_fresh", createdAt: T0, expiresAt: T0 + 300_000 },
      estimate: { provider: "minimax", totalUsd: 0.95, lines: [{ label: "Output video", qty: 10, unit: "s", rate: 0.08, usd: 0.8 }], units: { kind: "seconds", value: 10 }, notes: [] },
      basis: {},
      warnings: [],
    },
  },
};

test("a 409 QUOTE_STALE body yields the fresh quote for re-review", () => {
  const fresh = freshQuoteFromStaleError(stale409);
  assert.ok(fresh);
  assert.equal(fresh.quote.quoteId, "q_fresh");
  assert.equal(fresh.quote.totalUsd, 0.95);
  assert.match(fresh.reason, /expired/i);
});

test("malformed or non-409 failures never produce a fabricated quote", () => {
  assert.equal(freshQuoteFromStaleError({ ok: false, status: 409, body: { code: "QUOTE_STALE" } }), null);
  assert.equal(freshQuoteFromStaleError({ ok: false, status: 409, body: { code: "QUOTE_STALE", currentQuote: { quote: { id: "q" } } } }), null);
  assert.equal(freshQuoteFromStaleError({ ok: false, status: 422, body: { code: "INVALID_TEMPLATE_INPUT" } }), null);
});

test("failure text stays readable, flags fields, and explains key reuse on network loss", () => {
  assert.match(describeSubmitFailure({ ok: false, status: 0, body: {} }), /cannot pay twice/);
  const msg = describeSubmitFailure({ ok: false, status: 422, body: { message: "foreground is required for prop-attention.", fields: ["fields.foreground"] } });
  assert.match(msg, /foreground is required/);
  assert.match(msg, /fields\.foreground/);
});

// ---------------------------------------------------------------- I08 Episode bridge: lifted identity

test("pending-voice edits change the lifted identity even while no request can be built", () => {
  const meta = presetMeta(catalogEntry());
  // A pending-voice Episode form: script set, no audio take yet — buildTemplateRequest cannot
  // produce a request, so the old request-keyed emit identity never changed on edits.
  const pending = (over: Partial<TemplateFormState> = {}) =>
    form({
      characterId: "pr_chet",
      lookRevisionId: "look_locked_1",
      script: "Good evening.",
      durationMode: "auto",
      ...over,
    });
  const built = buildTemplateRequest(pending(), meta, lockedLook());
  assert.ok(!built.ok, "no audio reference means no buildable request (fixture sanity)");

  const base = formStateIdentity(pending());
  assert.notEqual(formStateIdentity(pending({ script: "EDITED LINE." })), base, "script edits reach the parent");
  assert.notEqual(
    formStateIdentity(pending({ fields: { action: "EDITED ACTION", setting: "", lighting: "", look: "", foreground: "" } })),
    base,
    "action/field edits reach the parent",
  );
  assert.notEqual(formStateIdentity(pending({ assumedKeepRate: 0.5 })), base, "assumption edits reach the parent");
  assert.notEqual(formStateIdentity(pending({ resolutionPolicy: "direct_2k", targetResolution: "2K" })), base, "quality edits reach the parent");
  assert.equal(formStateIdentity(pending()), base, "identical state never re-emits");
  assert.equal(formStateIdentity(pending({ assumedKeepRate: null })), base, "null and absent assumptions are one state");
});

test("the slot patch persists script/fields/quality but never the assumed keep rate", () => {
  const meta = presetMeta(catalogEntry());
  const state = form({
    characterId: "pr_chet",
    lookRevisionId: "look_locked_1",
    script: "EDITED WHILE PENDING.",
    fields: { action: "leans in", setting: "", lighting: "", look: "", foreground: "" },
    durationMode: "explicit",
    durationSeconds: 9,
    aspect: "16:9",
    resolutionPolicy: "direct_2k",
    targetResolution: "2K",
    assumedKeepRate: 0.5,
  });
  const patch = slotPatchFromTemplateState(state, meta, null, true);
  assert.equal(patch.script, "EDITED WHILE PENDING.");
  assert.equal(patch.shot_fields?.action, "leans in");
  assert.equal(patch.resolution_policy, "direct_2k");
  assert.equal(patch.target_resolution, "2K");
  assert.equal(patch.duration_mode, "explicit");
  assert.equal(patch.requested_duration, 9);
  assert.equal("assumedKeepRate" in patch, false, "the assumption is quote-only and never persisted");
  assert.equal("notes_choice" in patch, false, "an existing template slot never re-asks the notes choice");

  const freshVisit = slotPatchFromTemplateState(form({ characterId: "pr_chet", script: "x" }), meta, null, false);
  assert.equal(freshVisit.notes_choice, undefined);
  assert.equal(slotPatchFromTemplateState(form({ script: "y" }), meta, "use_action", false).notes_choice, "use_action");
});

test("the slot patch carries only the active preset's declared fields — no hidden foreign keys", () => {
  const allFields = { action: "leans in", setting: "the desk", lighting: "soft", look: "felt texture", foreground: "a brass compass" };
  // Non-foreground presets: a leftover foreground value (even an empty string) must never
  // reach the wire — the server rejects the foreign key outright (422 fields.foreground).
  for (const entry of [catalogEntry(), deskEntry()]) {
    const patch = slotPatchFromTemplateState(form({ presetId: entry.id, fields: allFields }), presetMeta(entry), null, true);
    assert.deepEqual(Object.keys(patch.shot_fields ?? {}).sort(), ["action", "lighting", "look", "setting"], `${entry.id}: only declared fields`);
  }
  const staleEmpty = slotPatchFromTemplateState(form({ fields: { ...allFields, foreground: "" } }), presetMeta(catalogEntry()), null, true);
  assert.equal("foreground" in (staleEmpty.shot_fields ?? {}), false, "an empty leftover foreground is not sent either");
  // Prop to presenter keeps its required field on the wire.
  const prop = slotPatchFromTemplateState(form({ presetId: "prop-attention", fields: allFields }), presetMeta(propEntry()), null, true);
  assert.deepEqual(Object.keys(prop.shot_fields ?? {}).sort(), ["action", "foreground", "lighting", "look", "setting"]);
  assert.equal(prop.shot_fields?.foreground, "a brass compass");
});

// ---------------------------------------------------------------- Episode Run/Voice click snapshot

test("plannedRunTemplate builds the pending-voice click snapshot without any audioReference", () => {
  const meta = presetMeta(catalogEntry());
  // Pending voice: script set, no take attached — the standalone request cannot build, the
  // planned Run override must (the Run generates exactly one voice itself).
  const standalone = buildTemplateRequest(form({ script: "Good evening." }), meta, lockedLook());
  assert.ok(!standalone.ok, "fixture sanity: no audio means no standalone request");
  const built = plannedRunTemplate(form({ script: "Good evening.", durationMode: "auto" }), meta, lockedLook());
  assert.ok(built.ok);
  assert.equal(built.request.audioReference, undefined, "a new voice/run omits any existing audioReference");
  assert.equal(built.request.script, "Good evening.");
  assert.equal(built.request.duration, "auto", "the run resolves the duration from the voice it generates");
  assert.equal(built.request.deliverySoundtrack, "voice", "default Voice delivery for the newly generated voice");
  assert.equal(built.request.motionPreset.id, "locked-presenter");
  assert.equal(built.request.lookRevisionId, "look_locked1");
  assert.deepEqual(built.request.fields, {});
});

test("plannedRunTemplate preserves an explicit H3/Voice delivery choice on an attached take", () => {
  const meta = presetMeta(catalogEntry());
  const h3 = plannedRunTemplate(form({ script: "Line.", audio: { jobId: "el_1" }, deliverySoundtrack: "h3" }), meta, lockedLook());
  assert.ok(h3.ok && h3.request.deliverySoundtrack === "h3", "the explicit H3 choice survives the override");
  assert.equal(h3.request.audioReference, undefined, "the run still generates its own voice rather than reusing the take");
  const voice = plannedRunTemplate(form({ script: "Line.", audio: { jobId: "el_1" }, deliverySoundtrack: "voice" }), meta, lockedLook());
  assert.ok(voice.ok && voice.request.deliverySoundtrack === "voice");
});

test("plannedRunTemplate blocks invalid look/foreground/field caps instead of producing from the saved slot", () => {
  const noLook = plannedRunTemplate(form({ script: "x" }), presetMeta(catalogEntry()), null);
  assert.ok(!noLook.ok && noLook.issues.some((i) => i.field === "lookRevisionId"));
  const draftLook = plannedRunTemplate(form({ script: "x" }), presetMeta(catalogEntry()), lockedLook({ locked: false }));
  assert.ok(!draftLook.ok && draftLook.issues.some((i) => i.field === "lookRevisionId"));
  const noForeground = plannedRunTemplate(
    form({ presetId: "prop-attention", fields: { action: "", setting: "", lighting: "", look: "", foreground: "" } }),
    presetMeta(propEntry()),
    lockedLook(),
  );
  assert.ok(!noForeground.ok && noForeground.issues.some((i) => i.field === "fields.foreground"));
  const cap = plannedRunTemplate(form({ fields: { action: "x".repeat(FIELD_LIMITS.action + 1), setting: "", lighting: "", look: "", foreground: "" } }), presetMeta(catalogEntry()), lockedLook());
  assert.ok(!cap.ok && cap.issues.some((i) => i.field === "fields.action" && /code-point/.test(i.message)));
});

test("the captured planned body is immutable by later edits and stays the paid intent", () => {
  const meta = presetMeta(catalogEntry());
  const click = plannedRunTemplate(
    form({ script: "CLICK LINE.", fields: { action: "CLICK ACTION", setting: "", lighting: "", look: "", foreground: "" }, durationSeconds: 11 }),
    meta,
    lockedLook(),
  );
  assert.ok(click.ok);
  const captured = JSON.stringify(click.request);
  // Edits land during the free estimate await; they build a different body…
  const edited = plannedRunTemplate(
    form({ script: "EDITED DURING AWAIT.", lookRevisionId: "look_locked2", durationSeconds: 4, aspect: "16:9" }),
    meta,
    lockedLook({ revisionId: "look_locked2" }),
  );
  assert.ok(edited.ok);
  assert.notEqual(JSON.stringify(edited.request), captured, "later edits produce a different planned body");
  // …but the click-time capture (what the estimate and the action both carry) is unchanged.
  assert.equal(JSON.stringify(click.request), captured);
  // The run operation identity minted at click time still matches the captured state.
  const slot = { id: "sl_1", video_mode: "ref2va" as const };
  const stateAtClick = form({ script: "CLICK LINE.", fields: { action: "CLICK ACTION", setting: "", lighting: "", look: "", foreground: "" }, durationSeconds: 11 });
  assert.equal(slotRunSemanticKey("run", slot, stateAtClick), slotRunSemanticKey("run", slot, form({ script: "CLICK LINE.", fields: { action: "CLICK ACTION", setting: "", lighting: "", look: "", foreground: "" }, durationSeconds: 11 })));
});

test("the quote-only assumption rides the planned action but never the slot patch", () => {
  const meta = presetMeta(catalogEntry());
  const state = form({ script: "Line.", assumedKeepRate: 0.4 });
  const patch = slotPatchFromTemplateState(state, meta, null, true);
  const planned = plannedRunTemplate(state, meta, lockedLook());
  assert.ok(planned.ok && planned.request.expectedKeepRate === 0.4, "the assumption rides the explicit action body");
  assert.ok(!("assumedKeepRate" in patch) && !("expectedKeepRate" in patch) && !("expected_keep_rate" in patch), "the assumption never persists");
  // A fresh visit seeds nothing: the assumption exists only while the operator holds it.
  assert.equal(initialTemplateFormState({ script: "Line." }).assumedKeepRate, null);
  assert.equal(plannedRunTemplate(form({ script: "Line." }), meta, lockedLook()).ok && plannedRunTemplate(form({ script: "Line." }), meta, lockedLook()).request.expectedKeepRate, undefined);
});

// ---------------------------------------------------------------- slot-save ACK semantics

test("only a successful PATCH advances the ACK baseline and retires a failure", () => {
  let s = initialSlotSaveState('"v0"');
  // Rapid coalesced edits: only the latest intent is queued for the wire.
  s = slotSaveIntent(s, '"v1"');
  s = slotSaveIntent(s, '"v2"');
  s = slotSaveIntent(s, '"v3"');
  assert.equal(s.pending, '"v3"');
  assert.equal(s.persisted, '"v0"', "nothing is saved until the server ACKs");
  // The debounced PATCH of v3 fails: the baseline must not move and paid actions block.
  s = slotSaveFailed(s, "network down");
  assert.equal(s.persisted, '"v0"');
  assert.ok(slotSaveBlocksPaid(s));
  // A newer edit does not silently retire the error.
  s = slotSaveIntent(s, '"v4"');
  assert.ok(slotSaveBlocksPaid(s));
  // Only the ACK reopens the paid gate.
  s = slotSaveAcked(s, '"v4"');
  assert.deepEqual(s, { persisted: '"v4"', pending: null, error: null });
  assert.equal(slotSaveBlocksPaid(s), false);
});

test("identical content never reschedules; an older in-flight ACK keeps the newer intent queued", () => {
  let s = initialSlotSaveState('"v0"');
  s = slotSaveIntent(s, '"v1"');
  assert.equal(slotSaveIntent(s, '"v1"'), s, "the same queued intent is a no-op");
  const idle = initialSlotSaveState('"v0"');
  assert.equal(slotSaveIntent(idle, '"v0"'), idle, "content equal to the ACK baseline is a no-op while nothing is queued");
  s = slotSaveIntent(s, '"v2"'); // edit lands while v1 is in flight
  const afterOldAck = slotSaveAcked(s, '"v1"');
  assert.equal(afterOldAck.persisted, '"v1"');
  assert.equal(afterOldAck.pending, '"v2"', "the newer intent is still unsaved");
  const done = slotSaveAcked(afterOldAck, '"v2"');
  assert.deepEqual(done, { persisted: '"v2"', pending: null, error: null });
});

test("reverting to the ACK baseline replaces a stale queued intent (A→B→A saves A, not B)", () => {
  let s = slotSaveAcked(initialSlotSaveState('"A"'), '"A"');
  s = slotSaveIntent(s, '"B"');
  s = slotSaveIntent(s, '"A"'); // revert lands before the debounce dispatches B
  assert.equal(s.pending, '"A"', "the queued B is replaced by the revert, never dispatched late");
  const done = slotSaveAcked(s, '"A"');
  assert.deepEqual(done, { persisted: '"A"', pending: null, error: null });
});

test("an in-flight B whose ACK lands after a revert keeps A requeued behind it", () => {
  let s = slotSaveAcked(initialSlotSaveState('"A"'), '"A"');
  s = slotSaveIntent(s, '"B"'); // dispatched: B is in flight, unacknowledged
  s = slotSaveIntent(s, '"A"'); // revert lands before B's response
  const afterB = slotSaveAcked(s, '"B"');
  assert.equal(afterB.persisted, '"B"');
  assert.equal(afterB.pending, '"A"', "the older ACK does not swallow the newer revert");
  assert.deepEqual(slotSaveAcked(afterB, '"A"'), { persisted: '"A"', pending: null, error: null });
});

test("an in-flight B that fails after a revert keeps A queued and the paid gate shut until A ACKs", () => {
  let s = slotSaveAcked(initialSlotSaveState('"A"'), '"A"');
  s = slotSaveIntent(s, '"B"');
  s = slotSaveIntent(s, '"A"');
  s = slotSaveFailed(s, "B exploded");
  assert.equal(s.pending, '"A"', "the revert is still the unsaved intent");
  assert.ok(slotSaveBlocksPaid(s));
  assert.deepEqual(slotSaveAcked(s, '"A"'), { persisted: '"A"', pending: null, error: null });
  assert.equal(slotSaveBlocksPaid(slotSaveAcked(s, '"A"')), false);
});

test("a failed B with a newer queued C stays blocked until C's ACK (retry submits exactly one)", () => {
  let s = slotSaveAcked(initialSlotSaveState('"A"'), '"A"');
  s = slotSaveIntent(s, '"B"');
  s = slotSaveFailed(s, "B rejected");
  s = slotSaveIntent(s, '"C"'); // newest edit after the failure
  assert.ok(slotSaveBlocksPaid(s), "the failure stands while the newest intent is unsaved");
  assert.equal(s.pending, '"C"');
  // The retry target is latest ?? failed — exactly one PATCH, C; a late B never lands after it.
  const done = slotSaveAcked(s, '"C"');
  assert.deepEqual(done, { persisted: '"C"', pending: null, error: null });
  assert.equal(slotSaveBlocksPaid(done), false);
});

test("the run operation identity includes the quote-only assumption; the voice identity does not", () => {
  const slot = { id: "sl_1", video_mode: "ref2va" as const };
  const state = form({ characterId: "pr_chet", script: "line", assumedKeepRate: 0.25 });
  const runKey = slotRunSemanticKey("run", slot, state);
  assert.notEqual(slotRunSemanticKey("run", slot, { ...state, assumedKeepRate: 0.75 }), runKey, "changing the assumption mints a new run operation");
  assert.notEqual(slotRunSemanticKey("run", slot, { ...state, assumedKeepRate: null }), runKey);
  assert.notEqual(slotRunSemanticKey("run", slot, { ...state, resolutionPolicy: "direct_2k" }), runKey, "quality is part of the run identity");
  assert.equal(slotRunSemanticKey("run", slot, { ...state, assumedKeepRate: 0.25, durationSeconds: state.durationSeconds }), runKey, "same semantic inputs keep one operation");
  const voiceKey = slotRunSemanticKey("voice", slot, state);
  assert.equal(slotRunSemanticKey("voice", slot, { ...state, assumedKeepRate: 0.9 }), voiceKey, "the voice price never depends on the assumption");
});
