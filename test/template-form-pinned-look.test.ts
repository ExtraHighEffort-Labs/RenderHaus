// §3.1/§3.4 reuse-pinning tests (higgsfield build spec): a saved/selected lookRevisionId is
// pinned — never silently replaced by the current default — and an id the selectable door no
// longer offers (archived or deleted history) stays visible, resolves its exact historical
// name/revision through the by-id read, and blocks request building on every template until
// the operator explicitly chooses an available locked revision. Pure functions only — no
// React, no network, no provider keys, no spend. DTO fixtures mirror the frozen I06a
// character-look API shapes also exercised end-to-end by test/look-api.test.ts (archived
// revisions are excluded from the door listing but returned by GET /api/character-looks/:id).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adaptCharacterLooks,
  defaultLookChoice,
  lookEligibilityOf,
  pendingPinnedLook,
  pinnedUnavailableLook,
  type SelectableLook,
} from "../src/web/src/lib/look-adapter";
import type { CharacterLooksResponse, LookDto } from "../src/web/src/lib/api";
import {
  buildTemplateRequest,
  initialTemplateFormState,
  pinnedLookBlockIssues,
  plannedRunTemplate,
  type LookEligibility,
  type TemplatePresetMeta,
} from "../src/web/src/lib/template-form-state";

const T0 = 1_790_000_000_000;

const asset = (ordinal: number) => ({
  ordinal,
  displayName: `0${ordinal}-view.png`,
  viewKind: null,
  sha256: `${String(ordinal).repeat(64)}`.slice(0, 64),
  assetSha256: `${String(ordinal).repeat(64)}`.slice(0, 64),
  missing: false,
  present: true,
  decodable: true,
  relative_path: `assets/${String(ordinal).repeat(12)}/asset.png`,
  url: `/files/assets/${String(ordinal).repeat(12)}/asset.png`,
  bytes: 12_345,
  width: 768,
  height: 1344,
  aspect: 0.571,
  lastCheckedAt: T0,
  legacySourcePath: null,
  issue: null,
});

const look = (over: Record<string, unknown> = {}): LookDto =>
  ({
    id: "look_1",
    character_id: "pr_chet",
    character_name: "Chet Weights",
    look_key: "default",
    revision: 1,
    display_name: "Default On-Air",
    state: "locked",
    is_default: true,
    character_archived: false,
    locked_at: T0,
    created_at: T0,
    updated_at: T0,
    continuity_notes: "Keep the felt texture.",
    visual_look: "flat felt cutout",
    assets: [asset(1), asset(2), asset(3)],
    voice: {
      config: { voiceId: null, settingsByModel: {} },
      inherited: { voiceId: "0SpgpJ4D3MpHCiWdyTg3", settingsByModel: {} },
      character_voice_id: "0SpgpJ4D3MpHCiWdyTg3",
      character_settings_by_model: {},
      error: null,
    },
    validation: {
      lookRevisionId: "look_1",
      characterId: "pr_chet",
      state: "locked",
      checkedAt: T0,
      imageCount: 3,
      presentImageCount: 3,
      ok: true,
      lockable: true,
      errors: [],
      warnings: [],
      lockBlockers: [],
      images: [],
    },
    ...over,
  }) as LookDto;

// The door a reuse form sees today (the server listing excludes archived revisions): the
// saved revision 1 is absent; revision 2 is the new current default; revision 3 is an
// alternate locked look. ARCHIVED_SEED is what the by-id GET /api/character-looks/:id
// resolves for the saved id.
const ARCHIVED_SEED = look({ state: "archived", is_default: false });
const NEW_DEFAULT = look({ id: "look_2", revision: 2, display_name: "Field Jacket", is_default: true });
const ALTERNATE = look({ id: "look_3", revision: 3, display_name: "Rain Slicker", is_default: false });
const doorLooks: SelectableLook[] = adaptCharacterLooks({
  character: {
    id: "pr_chet",
    name: "Chet Weights",
    role: "anchor",
    voice_id: "0SpgpJ4D3MpHCiWdyTg3",
    voice_name: "Matthew Schmitz",
    archived_at: null,
    default_look_id: "look_2",
    ref_images: [],
    ref_image_urls: [],
    look_prompt: "flat felt cutout",
  },
  looks: [NEW_DEFAULT, ALTERNATE],
} as CharacterLooksResponse).looks;

const requiresCharacter: TemplatePresetMeta = {
  id: "news-desk",
  version: 1,
  name: "News Desk",
  description: "",
  requiresCharacter: true,
  hasForeground: false,
  fieldKeys: ["action", "setting", "lighting", "look"],
  defaultDuration: 10,
  defaultAspect: "9:16",
  defaultTarget: "2K",
};

const characterless: TemplatePresetMeta = { ...requiresCharacter, id: "desk-topview", name: "Desk Topview", requiresCharacter: false };

const seeded = (lookRevisionId: string) => initialTemplateFormState({ presetId: "news-desk", characterId: "pr_chet", lookRevisionId });

const lookIssues = (meta: TemplatePresetMeta, eligibility: LookEligibility | null) => {
  const built = buildTemplateRequest(seeded("look_1"), meta, eligibility);
  assert.equal(built.ok, false, "an unavailable pinned look must never build a request");
  return built.issues.filter((i) => i.field === "lookRevisionId");
};

// ---------------------------------------------------------------- default-look pinning

test("an archived seed stays selected even though a new current default exists", () => {
  assert.ok(doorLooks.some((l) => l.id === "look_2" && l.isDefault), "fixture: look_2 is the new default");
  assert.ok(!doorLooks.some((l) => l.id === "look_1"), "fixture: the archived original is excluded from the door");
  assert.equal(defaultLookChoice(doorLooks, "look_1"), "look_1");
});

test("a deleted/missing seed id stays selected — no default fallback", () => {
  assert.equal(defaultLookChoice(doorLooks, "look_gone"), "look_gone");
});

test("a fresh form with no look choice receives the current default", () => {
  assert.equal(defaultLookChoice(doorLooks, null), "look_2");
});

test("a fresh form without any default falls back to the first selectable look", () => {
  const noDefault = doorLooks.map((l) => ({ ...l, isDefault: false }));
  assert.equal(noDefault.every((l) => !l.isDefault), true);
  assert.equal(defaultLookChoice(noDefault, null), noDefault.find((l) => l.selectable)!.id);
});

test("an explicitly chosen alternate look is never overridden by the default", () => {
  assert.equal(defaultLookChoice(doorLooks, "look_3"), "look_3");
});

test("a door with nothing selectable leaves an empty choice empty", () => {
  const blocked = doorLooks.map((l) => ({ ...l, selectable: false }));
  assert.equal(defaultLookChoice(blocked, null), null);
});

// ---------------------------------------------------------------- pinned unavailable display + blocking

test("an archived saved look resolves its exact historical identity and blocks from its real facts", () => {
  const view = pinnedUnavailableLook("look_1", ARCHIVED_SEED);
  assert.equal(view.revisionId, "look_1");
  assert.ok(view.look);
  assert.equal(view.look.displayName, "Default On-Air");
  assert.equal(view.look.revision, 1);
  assert.match(view.reason, /“Default On-Air” \(rev 1\) is archived/);
  assert.match(view.reason, /Choose an available locked look/);

  const eligibility = lookEligibilityOf(view.look);
  assert.equal(eligibility.archived, true);
  assert.equal(eligibility.imageCount, 3, "the actual reference count flows through, nothing is invented");
  assert.ok(lookIssues(requiresCharacter, eligibility).some((i) => /archived; choose an active locked look/.test(i.message)));
});

test("the archived seed also blocks a characterless template — the look is never silently dropped", () => {
  const view = pinnedUnavailableLook("look_1", ARCHIVED_SEED);
  assert.ok(lookIssues(characterless, lookEligibilityOf(view.look!)).some((i) => /archived/.test(i.message)));
});

test("a saved look of an archived character shows that reason and blocks", () => {
  const view = pinnedUnavailableLook("look_1", look({ character_archived: true }));
  assert.match(view.reason, /archived character/);
  assert.ok(lookIssues(requiresCharacter, lookEligibilityOf(view.look!)).length >= 1);
});

test("a deleted saved look id carries no record, so the form's build gate blocks on the reason itself", () => {
  const view = pinnedUnavailableLook("look_gone", null);
  assert.equal(view.look, null, "no resolved record ⇒ no eligibility is fabricated; the gate uses the reason");
  assert.equal(view.revisionId, "look_gone");
  assert.match(view.reason, /look_gone.*no longer exists/);
  assert.match(view.reason, /Choose an available locked look/);
});

test("a pinned id that is still resolving blocks before its history is known", () => {
  const view = pendingPinnedLook("look_1");
  assert.equal(view.look, null, "pending ⇒ no eligibility is fabricated; the gate uses the reason");
  assert.match(view.reason, /Resolving saved look revision look_1/);
});

test("an explicitly chosen available locked look still builds and keeps its identity", () => {
  const chosen = doorLooks.find((l) => l.id === "look_3")!;
  const built = buildTemplateRequest(seeded("look_3"), requiresCharacter, lookEligibilityOf(chosen));
  assert.equal(built.ok, true);
  assert.equal(built.request.lookRevisionId, "look_3");
});

// ---------------------------------------------------------------- R17+R19 union: one shared build gate

test("a pending or deleted pinned id blocks through one shared accurate issue", () => {
  for (const view of [pendingPinnedLook("look_1"), pinnedUnavailableLook("look_gone", null)]) {
    const issues = pinnedLookBlockIssues(view);
    assert.ok(issues, "an unresolved pinned id blocks");
    assert.deepEqual(issues, [{ field: "lookRevisionId", message: view.reason }], "exactly the view's own reason, nothing fabricated");
  }
  assert.equal(pinnedLookBlockIssues(null), null, "no pinned id, no extra gate");
});

test("a resolved pinned record hands off to the ordinary rules, which gate planned and plain builds identically", () => {
  const archived = pinnedUnavailableLook("look_1", ARCHIVED_SEED);
  assert.equal(pinnedLookBlockIssues(archived), null, "a resolved record is judged by its real eligibility, not the pin");
  const eligibility = lookEligibilityOf(archived.look!);
  const ordinary = buildTemplateRequest(seeded("look_1"), requiresCharacter, eligibility);
  const planned = plannedRunTemplate(seeded("look_1"), requiresCharacter, eligibility);
  assert.equal(ordinary.ok, false);
  assert.equal(planned.ok, false);
  assert.deepEqual(
    planned.issues.filter((i) => i.field === "lookRevisionId"),
    ordinary.issues.filter((i) => i.field === "lookRevisionId"),
    "the planned Run override and the plain request share one look gate",
  );
  assert.ok(ordinary.issues.some((i) => i.field === "lookRevisionId" && /archived; choose an active locked look/.test(i.message)));
});

test("the shared pinned gate also covers the characterless desk template on both paths", () => {
  // Desk overview needs no look, so without the shared gate both builds would succeed while
  // the plain submit path is blocked — the union makes one condition cover both consumers.
  const issues = pinnedLookBlockIssues(pendingPinnedLook("look_x"));
  assert.ok(issues);
  assert.equal(buildTemplateRequest(seeded("look_x"), characterless, null).ok, true, "fixture: the desk build alone would succeed");
  assert.equal(plannedRunTemplate(seeded("look_x"), characterless, null).ok, true, "fixture: the planned desk build alone would succeed");
  assert.equal(issues.length, 1);
});

test("an ordinary fresh form with the current default builds on both gates (no pin, no block)", () => {
  const eligibility = lookEligibilityOf(doorLooks.find((l) => l.id === "look_2")!);
  const state = seeded("look_2");
  const ordinary = buildTemplateRequest(state, requiresCharacter, eligibility);
  const planned = plannedRunTemplate(state, requiresCharacter, eligibility);
  assert.equal(ordinary.ok, true);
  assert.equal(planned.ok, true);
  assert.equal(planned.request.lookRevisionId, "look_2");
  assert.equal("audioReference" in planned.request, false, "the planned Run override never pins an audioReference");
});
