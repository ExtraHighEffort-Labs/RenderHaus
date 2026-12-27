import { strict as assert } from "node:assert";
import { test } from "node:test";
import { composeRecastPrompt } from "../src/core/h3plan.js";

test("recast prompt numbers mixed photo and multi-image cast members", () => {
  const prompt = composeRecastPrompt("Replace the presenter and guest.", [
    { path: "photo.png", name: "Presenter" },
    { path: "look.png", name: "Guest" },
  ], false, [1, 2]);
  assert.equal(prompt, [
    "Replace the presenter and guest.",
    "",
    "Recast: reference video 1 is the source footage. Recreate it exactly — the same motion, blocking, camera moves, framing, lens, shot cuts and timing — and replace only the people.",
    "Image 1: Presenter — the replacement identity (face, hair, build, wardrobe) for the person mapped to them above.",
    "Images 2–3: Guest — the replacement identity (face, hair, build, wardrobe) for the person mapped to them above.",
    "Keep the setting, props, lighting and color of reference video 1.",
  ].join("\n"));
  assert.throws(() => composeRecastPrompt("x", [{ path: "x" }], false, [0]), /at least one/);
});
