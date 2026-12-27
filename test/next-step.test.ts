// The shared next-step helper returns the first blocking check in priority order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { firstNextStep } from "../src/web/src/lib/next-step.js";

test("firstNextStep returns the highest-priority blocking step", () => {
  const citation = { reason: "Add a source citation first.", action: { id: "focus-citation", label: "Add a citation" } };
  const character = { reason: "Choose a character for this slot." };
  assert.deepEqual(firstNextStep(false, null, citation, character), citation);
});

test("firstNextStep returns null when nothing blocks the control", () => {
  assert.equal(firstNextStep(), null);
  assert.equal(firstNextStep(false, undefined, null), null);
});
