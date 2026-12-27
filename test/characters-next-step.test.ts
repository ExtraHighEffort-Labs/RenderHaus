import { test } from "node:test";
import assert from "node:assert/strict";
import { lockLookNextStep, defaultLookNextStep, imageActionNextStep } from "../src/web/src/lib/characters-next-step";
test("look actions explain their most important blocker", () => {
  assert.equal(lockLookNextStep({ dirty: true, lockable: false })?.action?.id, "save");
  assert.equal(lockLookNextStep({ dirty: false, lockable: false, firstError: "Missing image" })?.reason, "Missing image");
  assert.equal(lockLookNextStep({ dirty: false, lockable: true }), null);
  assert.equal(defaultLookNextStep("draft")?.reason, "Lock this look first.");
  assert.equal(defaultLookNextStep("locked"), null);
  assert.equal(defaultLookNextStep("archived"), null);
  assert.equal(defaultLookNextStep("locked"), null);
  assert.equal(imageActionNextStep({}), null);
  assert.equal(imageActionNextStep({ full: true })?.reason, "Remove an image to add another.");
});
