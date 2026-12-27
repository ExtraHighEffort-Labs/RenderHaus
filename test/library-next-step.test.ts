import test from "node:test";
import assert from "node:assert/strict";
import { compareNextStep, verdictNextStep, rerollNextStep, selectionNextStep, unknownOutcomeRerollHint } from "../src/web/src/lib/library-next-step";

test("compare explains selection limits", () => {
  assert.match(compareNextStep(1)!.reason, /two/);
  assert.match(compareNextStep(5)!.reason, /four/);
  assert.equal(compareNextStep(2), null);
  assert.equal(compareNextStep(4), null);
});

test("verdict explains unfinished or pending takes", () => {
  for (const status of ["waiting", "queued", "submitting", "submitted", "processing", "downloading"]) {
    assert.match(verdictNextStep(status, false)!.reason, /Wait for this take to finish/);
  }
  for (const status of ["failed", "canceled"]) {
    assert.equal(verdictNextStep(status, false)!.reason, "Only finished takes can be kept or killed.");
  }
  assert.match(verdictNextStep("succeeded", true)!.reason, /saving/);
  assert.equal(verdictNextStep("succeeded", false), null);
});

test("selection and reroll provide a next step", () => {
  assert.match(selectionNextStep("No output", false, 0)!.reason, /No output/);
  assert.match(selectionNextStep(null, false, 4)!.reason, /Clear/);
  assert.equal(selectionNextStep(null, true, 4), null);
  assert.match(rerollNextStep(false, false)!.reason, /frozen/);
  assert.equal(rerollNextStep(true, false), null);
});


test("unknown submission warns before a new paid reroll", () => {
  const hint = unknownOutcomeRerollHint("SUBMISSION_UNKNOWN — reserved characters held");
  assert.match(hint!.reason, /may already have been charged/);
  assert.equal(hint!.action?.id, "budget");
  assert.equal(unknownOutcomeRerollHint("ordinary failure"), null);
  assert.equal(unknownOutcomeRerollHint(null), null);
});
