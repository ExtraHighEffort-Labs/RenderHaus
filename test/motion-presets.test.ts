// Golden and validation tests for the pure §7 motion-preset catalog/compiler.
// No database, files, network or provider mocks: everything here is synthetic and deterministic.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MOTION_PRESETS,
  MOTION_PRESET_IDS,
  V1_PRESENTER_PRESET_IDS,
  compileMotionPreset,
  getMotionPreset,
  MotionPresetError,
  TEMPLATE_COMPILER_VERSION,
  type LookSnapshot,
  type MotionCompileInput,
} from "../src/core/motion-presets.js";

const NAME = "Nova Quinn";
const PRESERVE =
  "Preserve the referenced face, hair, wardrobe and body proportions throughout this shot.";
const DEFAULT_LOOK = "preserve the medium, texture and color style of the selected references";
const AUDIO_LINE =
  "Dialogue: the on-screen speaker performs the line in reference audio 1 — lip sync, timing and voice timbre follow reference audio 1.";

const cp = (s: string): number => [...s].length;

const look = (n: number, overrides: Partial<LookSnapshot> = {}): LookSnapshot => ({
  characterId: "char_test",
  characterName: NAME,
  lookRevisionId: "lr_test",
  lookName: "Default On-Air",
  locked: true,
  references: Array.from({ length: n }, (_, i) => ({ id: `ref-${i + 1}` })),
  continuityNotes: "",
  visualStyle: "",
  ...overrides,
});

const input = (overrides: Partial<MotionCompileInput> = {}): MotionCompileInput => ({
  motionPreset: { id: "locked-presenter", version: 1 },
  duration: 10,
  aspect: "9:16",
  resolution: "768P",
  lookSnapshot: look(5),
  fields: {},
  script: null,
  audioReference: null,
  ...overrides,
});

const rejects = (fn: () => unknown, re: RegExp, field?: string) =>
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof MotionPresetError, `expected MotionPresetError, got: ${String(err)}`);
    assert.match(err.message, re);
    if (field !== undefined) assert.equal(err.field, field);
    return true;
  });

// ---------------------------------------------------------------- catalog

test("catalog preserves the eight version-1 functional IDs and expands to 28 grounded DoP moves", () => {
  assert.deepEqual(
    V1_PRESENTER_PRESET_IDS,
    ["locked-presenter", "gentle-approach", "context-reveal", "field-observer", "upward-emphasis", "desk-topview", "prop-attention", "quarter-arc"],
  );
  assert.equal(MOTION_PRESETS.length, 28);
  assert.equal(MOTION_PRESET_IDS.length, 28);
  for (const id of V1_PRESENTER_PRESET_IDS) {
    const p = getMotionPreset(id);
    assert.equal(p.version, 1);
    assert.deepEqual(p.defaults, { duration: p.id === "desk-topview" ? 8 : 10, resolution: "768P", aspect: "9:16" });
    assert.equal(p.requiresCharacter, p.id !== "desk-topview");
  }
  for (const p of MOTION_PRESETS) {
    assert.equal(p.version, 1);
    assert.ok(p.name.length > 0);
    assert.ok(p.description.length > 0);
    assert.deepEqual(p.fields.slice(0, 4), ["action", "setting", "lighting", "look"]);
    assert.equal(p.fields.includes("foreground"), p.id === "prop-attention");
  }
  assert.equal(getMotionPreset("quarter-arc").name, "Partial circle");
  assert.throws(() => getMotionPreset("buckle-up"), /Unknown motion preset/);
});

// ---------------------------------------------------------------- golden prompts for all eight templates

const CONTINUITY_5 = `Continuity: Images 1-5 are the reference set for ${NAME}. ${PRESERVE}`;

const GOLDEN: Record<string, string> = {
  "locked-presenter": `10s, 9:16. Medium close-up at eye level of ${NAME} speaking directly to camera at a modern news desk.
Camera: fixed tripod. Hold the framing for the entire shot, with no camera movement or zoom.
Lens intent: 50mm portrait framing, shallow depth of field, eyes sharp and background softly blurred.
Lighting: soft studio illumination. Keep exposure and facial illumination steady.
Look: ${DEFAULT_LOOK}.

${CONTINUITY_5}`,
  "gentle-approach": `10s, 9:16. Medium close-up of ${NAME} speaking directly to camera at a modern news desk.
Camera: move slowly and steadily toward the subject throughout the shot, finishing in a slightly tighter close-up. Keep the face centered and avoid zooming or handheld shake.
Lens intent: 50mm perspective, shallow depth of field, focus held on the eyes.
Lighting: soft studio illumination. Keep the same soft key on the face as the camera approaches.
Look: ${DEFAULT_LOOK}.

${CONTINUITY_5}`,
  "context-reveal": `10s, 9:16. Begin in a close-up of ${NAME} speaking directly to camera at a modern news desk.
Camera: withdraw slowly and steadily to a medium-wide view that reveals the surrounding setting. Settle into a held final composition. Avoid zooming or handheld shake.
Lens intent: 35mm perspective with enough depth of field to read the setting as it is revealed.
Lighting: soft studio illumination. Maintain facial exposure and allow the practical lights in the setting to become visible.
Look: ${DEFAULT_LOOK}.

${CONTINUITY_5}`,
  "field-observer": `10s, 9:16. Medium shot of ${NAME} speaking directly to camera at a modern news desk.
Camera: restrained documentary handheld drift with small natural adjustments. Keep the face within the composition; do not make a deliberate push, pan or zoom.
Lens intent: 35mm perspective, natural depth of field and gentle motion blur.
Lighting: soft studio illumination. Use soft contrast and an available-light appearance.
Look: ${DEFAULT_LOOK}.

${CONTINUITY_5}`,
  "upward-emphasis": `10s, 9:16. Medium shot looking slightly upward at ${NAME} speaking directly to camera at a modern news desk.
Camera: begin below eye level and tilt gently upward while keeping the subject centered. Avoid lateral travel, zoom and handheld shake.
Lens intent: 35mm perspective with mild foreground depth and a readable background.
Lighting: soft studio illumination. Keep soft fill on the face and a restrained rim behind the subject.
Look: ${DEFAULT_LOOK}.

${CONTINUITY_5}`,
  "prop-attention": `10s, 9:16. Medium close-up of ${NAME} speaking directly to camera at a modern news desk, with a red silicone coaster close to the camera.
Camera: fixed tripod with unchanged framing. Begin focused on the foreground object, then shift focus gently to the character's eyes and hold. The foreground becomes blurred after the shift.
Lens intent: 85mm portrait framing and very shallow depth of field.
Lighting: soft studio illumination. Give the foreground object a small highlight while keeping the face evenly exposed.
Look: ${DEFAULT_LOOK}.

${CONTINUITY_5}`,
  "quarter-arc": `10s, 9:16. Medium shot of ${NAME} speaking directly to camera at a modern news desk.
Camera: make a small, slow arc around the subject at chest height. Keep the subject centered as the background shifts gently in parallax. Avoid zooming or handheld shake.
Lens intent: 50mm perspective and shallow depth of field, with focus held on the face.
Lighting: soft studio illumination. Maintain the facial key while the rim and background shift with the viewpoint.
Look: ${DEFAULT_LOOK}.

${CONTINUITY_5}`,
};

test("all eight golden prompts compile byte-exactly with defaults and a five-image look", () => {
  for (const [id, expected] of Object.entries(GOLDEN)) {
    const r = compileMotionPreset(input({ motionPreset: { id: id as any, version: 1 }, fields: id === "prop-attention" ? { foreground: "a red silicone coaster" } : {} }));
    assert.equal(r.finalPrompt, expected, `golden mismatch for ${id}`);
    assert.equal(r.mode, "ref2va");
    assert.equal(r.params.mode, "ref2va");
    assert.equal(r.params.duration, 10);
    assert.equal(r.params.ratio, "9:16");
    assert.equal(r.params.resolution, "768P");
    assert.deepEqual(r.templateSnapshot, { id, version: 1, compilerVersion: TEMPLATE_COMPILER_VERSION });
    assert.equal(TEMPLATE_COMPILER_VERSION, "h3studio-template-v1");
    assert.deepEqual(r.warnings, []);
    assert.ok(!r.finalPrompt.endsWith("\n"), `${id} must not end with LF`);
    assert.equal(r.finalPrompt.split("\n\n").length, 2, `${id} has exactly two blocks`);
  }
});

test("desk-topview without a character is text-only t2va with the hands performer and desk continuity", () => {
  const r = compileMotionPreset(
    input({ motionPreset: { id: "desk-topview", version: 1 }, duration: 8, lookSnapshot: null, fields: { action: "sort reference cards and slide one forward" } }),
  );
  assert.equal(
    r.finalPrompt,
    `8s, 9:16. Top-down view of a modern news desk; a pair of hands in plain sleeves enter the composition and sort reference cards and slide one forward.
Camera: fixed directly above the desk, looking straight down. Hold the layout with no travel, tilt or zoom.
Lens intent: moderate wide framing, even focus across the work surface and minimal edge distortion.
Lighting: soft studio illumination. Spread soft light across the surface and avoid strong hand shadows.
Look: restrained contrast, neutral color.

Continuity: Keep the desk layout and objects consistent throughout this shot.`,
  );
  assert.equal(r.mode, "t2va");
  assert.deepEqual(r.orderedMedia, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.script, null);
});

test("desk-topview with a character uses ref2va and the named-hands performer", () => {
  const r = compileMotionPreset(input({ motionPreset: { id: "desk-topview", version: 1 }, duration: 8 }));
  assert.ok(r.finalPrompt.startsWith(`8s, 9:16. Top-down view of a modern news desk; ${NAME}'s hands enter the composition`));
  assert.ok(r.finalPrompt.includes(CONTINUITY_5));
  assert.equal(r.mode, "ref2va");
  assert.equal(r.orderedMedia.length, 5);
});

// ---------------------------------------------------------------- singular vs multiple references

test("one reference uses singular wording and studio guidance; nine keep all images in order", () => {
  const one = compileMotionPreset(input({ lookSnapshot: look(1) }));
  assert.ok(one.finalPrompt.includes(`Continuity: Image 1 is the reference for ${NAME}. ${PRESERVE}`));
  assert.deepEqual(one.warnings, ["Studio guidance: 1 reference image; 3–5 recommended for the selected look."]);

  const nine = compileMotionPreset(input({ lookSnapshot: look(9) }));
  assert.ok(nine.finalPrompt.includes(`Continuity: Images 1-9 are the reference set for ${NAME}.`));
  assert.deepEqual(
    nine.orderedMedia,
    Array.from({ length: 9 }, (_, i) => ({ order: i + 1, role: "reference_image", id: `ref-${i + 1}` })),
  );
  assert.deepEqual(nine.warnings, ["Studio guidance: 9 reference images; 3–5 recommended for the selected look."]);

  for (const n of [3, 4, 5]) assert.deepEqual(compileMotionPreset(input({ lookSnapshot: look(n) })).warnings, [], `${n} refs should not warn`);
});

// ---------------------------------------------------------------- dialogue block

test("audio appends exactly one Line and one canonical AUDIO_LINE; JSON-quoted script is NFC-normalized", () => {
  const r = compileMotionPreset(
    input({
      script: 'She said "It\'s ready" — 100% done. e\u0301clair!',
      audioReference: { jobId: "el_test_1" },
      lookSnapshot: look(5, { continuityNotes: "Wear the felt bow tie." }),
    }),
  );
  assert.equal(r.finalPrompt.split("\n\n").length, 3);
  assert.ok(r.finalPrompt.endsWith(`Line: "She said \\"It's ready\\" — 100% done. éclair!"\n${AUDIO_LINE}`));
  assert.equal(r.finalPrompt.split("Dialogue:").length - 1, 1);
  assert.equal(r.finalPrompt.split("Line:").length - 1, 1);
  assert.equal(r.script, 'She said "It\'s ready" — 100% done. éclair!');
  assert.deepEqual(r.orderedMedia.at(-1), { order: 6, role: "reference_audio", id: "el_test_1" });
  assert.ok(r.finalPrompt.includes("Character notes: Wear the felt bow tie."));
});

test("a local-path audio reference is accepted and joins ordered media last", () => {
  const r = compileMotionPreset(input({ script: "Plain line.", audioReference: { path: "data/audio/take.mp3" } }));
  assert.ok(r.finalPrompt.includes('Line: "Plain line."'));
  assert.deepEqual(r.orderedMedia.at(-1), { order: 6, role: "reference_audio", id: "data/audio/take.mp3" });
});

test("script and audio must be paired; no-character topview allows neither", () => {
  rejects(() => compileMotionPreset(input({ script: "leftover line." })), /script is set without an audio reference/, "script");
  rejects(() => compileMotionPreset(input({ script: "   ", audioReference: { jobId: "el_test_1" } })), /script is required/, "script");
  rejects(
    () => compileMotionPreset(input({ motionPreset: { id: "desk-topview", version: 1 }, duration: 8, lookSnapshot: null, script: "hi", audioReference: { jobId: "el_test_1" } })),
    /text-only/,
  );
  // without audio neither Line nor Dialogue appears and silent script is rejected above
  const silent = compileMotionPreset(input());
  assert.ok(!silent.finalPrompt.includes("Line:"));
  assert.ok(!silent.finalPrompt.includes("Dialogue:"));
});

// ---------------------------------------------------------------- literal braces and look resolution

test("user braces are literal and never re-expanded; compiler tokens are all resolved", () => {
  const braced = compileMotionPreset(
    input({ fields: { action: "hold the {duration} sign and a {foo} token", look: "moody {lighting}" } }),
  );
  assert.ok(braced.finalPrompt.includes("hold the {duration} sign and a {foo} token at a modern news desk."));
  assert.ok(braced.finalPrompt.includes("Look: moody {lighting}."));
  const clean = compileMotionPreset(input());
  for (const token of ["{duration}", "{aspect}", "{character}", "{action}", "{setting}", "{lighting}", "{look}", "{performer}", "{foreground}"])
    assert.ok(!clean.finalPrompt.includes(token), `unresolved token ${token}`);
});

test("look resolves shot field > locked visual style > preserve-references default", () => {
  const snap = look(5, { visualStyle: "flat felt-cutout collage with visible seams" });
  assert.ok(compileMotionPreset(input({ fields: { look: "high-contrast studio gloss" } })).finalPrompt.includes("Look: high-contrast studio gloss."));
  assert.ok(compileMotionPreset(input({ lookSnapshot: snap })).finalPrompt.includes("Look: flat felt-cutout collage with visible seams."));
  const fallback = compileMotionPreset(input({ fields: { look: "" } })).finalPrompt;
  assert.ok(fallback.includes(`Look: ${DEFAULT_LOOK}.`));
  assert.ok(!fallback.toLowerCase().includes("photoreal"), "empty default must never force a photoreal/live-action look");
});

// ---------------------------------------------------------------- preset/version/duration/aspect/resolution validation

test("unknown presets and bad versions are rejected", () => {
  rejects(() => compileMotionPreset(input({ motionPreset: { id: "buckle-up" as any, version: 1 } })), /Unknown motion preset/);
  rejects(() => compileMotionPreset(input({ motionPreset: { id: "locked-presenter", version: 2 } })), /version 2 is not available/);
  rejects(() => compileMotionPreset(input({ motionPreset: { id: "locked-presenter", version: 0 } })), /positive integer/);
  rejects(() => compileMotionPreset(input({ motionPreset: { id: "locked-presenter", version: 1.5 } })), /positive integer/);
});

test("duration must be a resolved integer 4..15 and aspect concrete", () => {
  for (const bad of [3, 16, 4.5, NaN]) rejects(() => compileMotionPreset(input({ duration: bad })), /duration/, "duration");
  for (const good of [4, 15]) {
    const r = compileMotionPreset(input({ duration: good }));
    assert.ok(r.finalPrompt.startsWith(`${good}s, 9:16.`));
  }
  rejects(() => compileMotionPreset(input({ aspect: "adaptive" as any })), /aspect/, "aspect");
  rejects(() => compileMotionPreset(input({ aspect: "8:5" as any })), /aspect/);
  const wide = compileMotionPreset(input({ aspect: "21:9", resolution: "2K" }));
  assert.ok(wide.finalPrompt.startsWith("10s, 21:9."));
  assert.equal(wide.params.resolution, "2K");
});

// ---------------------------------------------------------------- look snapshot validation

test("character templates require a locked look; reference counts and identities are enforced", () => {
  for (const p of MOTION_PRESETS.filter((item) => item.requiresCharacter))
    rejects(() => compileMotionPreset(input({ motionPreset: { id: p.id, version: 1 }, lookSnapshot: null })), /requires a locked character look/, "lookRevisionId");
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(3, { locked: false as any }) })), /not locked/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(0) })), /needs 1–9/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(10) })), /at most 9/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(2, { references: [{ id: "ok" }, { id: " " }] }) })), /no identity/);
});

test("frozen snapshot strings are capped, single-line where required, and NFC/LF-normalized", () => {
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(3, { characterName: "x".repeat(121) }) })), /characterName is over the 120/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(3, { characterName: "" }) })), /characterName is required/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(3, { characterName: "Two\nLines" }) })), /single line/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(3, { continuityNotes: "x".repeat(1001) }) })), /continuityNotes is over the 1000/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(3, { visualStyle: "x".repeat(601) }) })), /visualStyle is over the 600/);
  rejects(() => compileMotionPreset(input({ lookSnapshot: look(3, { visualStyle: "two\nlines" }) })), /single line/);
  const notes = compileMotionPreset(input({ lookSnapshot: look(3, { continuityNotes: "Line one.\r\nLine two.\r" }) }));
  assert.ok(notes.finalPrompt.includes("Character notes: Line one.\nLine two."));
});

// ---------------------------------------------------------------- field validation

test("structured fields reject line breaks and control characters, trim, and count code points", () => {
  rejects(() => compileMotionPreset(input({ fields: { action: "two\nlines" } })), /single line/, "action");
  rejects(() => compileMotionPreset(input({ fields: { action: "two\r\nlines" } })), /single line/, "action");
  rejects(() => compileMotionPreset(input({ fields: { action: "cr\ronly" } })), /single line/, "action");
  rejects(() => compileMotionPreset(input({ fields: { action: "be\u0007ep" } })), /single line/, "action");
  rejects(() => compileMotionPreset(input({ fields: { action: "ta\tb" } })), /single line/, "action");
  rejects(() => compileMotionPreset(input({ fields: { setting: "x".repeat(601) } })), /setting is over the 600/, "setting");
  rejects(() => compileMotionPreset(input({ fields: { lighting: "x".repeat(401) } })), /lighting is over the 400/, "lighting");
  rejects(() => compileMotionPreset(input({ fields: { look: "x".repeat(601) } })), /look is over the 600/, "look");
  rejects(() => compileMotionPreset(input({ fields: { action: "🎥".repeat(601) } })), /action is over the 600/, "action");
  assert.ok(compileMotionPreset(input({ fields: { action: "🎥".repeat(600) } })).finalPrompt.includes("🎥".repeat(600)));
  const trimmed = compileMotionPreset(input({ fields: { action: "  waves calmly  " } }));
  assert.ok(trimmed.finalPrompt.includes(`${NAME} waves calmly at a modern news desk.`));
});

test("foreground belongs to prop-attention only and is required there", () => {
  rejects(
    () => compileMotionPreset(input({ motionPreset: { id: "prop-attention", version: 1 }, fields: {} })),
    /foreground is required/,
    "foreground",
  );
  rejects(
    () => compileMotionPreset(input({ motionPreset: { id: "prop-attention", version: 1 }, fields: { foreground: "  " } })),
    /foreground is required/,
    "foreground",
  );
  rejects(() => compileMotionPreset(input({ fields: { foreground: "a mug" } })), /only a field of prop-attention/, "foreground");
  rejects(
    () => compileMotionPreset(input({ motionPreset: { id: "prop-attention", version: 1 }, fields: { foreground: "y".repeat(301) } })),
    /foreground is over the 300/,
    "foreground",
  );
});

test("script is capped at 5,000 code points and control-free apart from line feeds", () => {
  rejects(() => compileMotionPreset(input({ script: "x".repeat(5001), audioReference: { jobId: "el_test_1" } })), /script is over the 5000/, "script");
  rejects(() => compileMotionPreset(input({ script: "be\u0007ep", audioReference: { jobId: "el_test_1" } })), /control/, "script");
  const multi = compileMotionPreset(input({ script: "First line.\nSecond line.", audioReference: { jobId: "el_test_1" } }));
  assert.ok(multi.finalPrompt.includes('Line: "First line.\\nSecond line."'));
});

// ---------------------------------------------------------------- final 7,000 code-point limit and determinism

test("final prompt is capped at exactly 7,000 code points after the dialogue suffix", () => {
  const maxed = {
    fields: { action: "a".repeat(600), setting: "b".repeat(600), lighting: "c".repeat(400), look: "d".repeat(600) },
    lookSnapshot: look(5, { continuityNotes: "n".repeat(1000) }),
    script: "x",
    audioReference: { jobId: "el_test_1" } as { jobId: string },
  };
  const base = compileMotionPreset(input(maxed));
  const k = 7000 - (cp(base.finalPrompt) - 1);
  assert.ok(k > 0 && k <= 5000, `script budget ${k} must fit the 5,000 cap`);
  const exact = compileMotionPreset(input({ ...maxed, script: "x".repeat(k) }));
  assert.equal(cp(exact.finalPrompt), 7000);
  assert.ok(!exact.finalPrompt.endsWith("\n"));
  rejects(() => compileMotionPreset(input({ ...maxed, script: "x".repeat(k + 1) })), /7,000 code points|code points; H3 allows/);
});

test("compilation is deterministic and JSON-serializable", () => {
  const a = compileMotionPreset(input({ script: "Same line.", audioReference: { jobId: "el_test_1" } }));
  const b = compileMotionPreset(input({ script: "Same line.", audioReference: { jobId: "el_test_1" } }));
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.deepEqual(a.lookSnapshot, look(5));
});
