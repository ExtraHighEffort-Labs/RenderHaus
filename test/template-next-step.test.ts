import { test } from "node:test";
import assert from "node:assert/strict";
import { templateNextStep } from "../src/web/src/lib/template-next-step";

const ready = { hasTemplate: true, issues: [], onlyDraftLooks: false, statusLoaded: true,
  minimaxConnected: true, elevenlabsConnected: true, busy: false, stale: false,
  estimateError: null, reviewed: true };

test("template blockers precede connections and pricing", () => {
  assert.equal(templateNextStep({ ...ready, hasTemplate: false, minimaxConnected: false })?.action?.id, "template");
  const issues = [{ field: "fields.foreground", message: "Enter a foreground." }, { field: "lookRevisionId", message: "Choose a look." }];
  assert.equal(templateNextStep({ ...ready, issues, onlyDraftLooks: true })?.action?.id, "characters");
  assert.equal(templateNextStep({ ...ready, issues })?.action?.id, "field:lookRevisionId");
  assert.equal(templateNextStep({ ...ready, issues: issues.slice(0, 1) })?.action?.id, "field:fields.foreground");
  assert.equal(templateNextStep({ ...ready, issues: [{ field: "duration", message: "Match voice needs a voice take." }] })?.reason, "Match voice needs a voice take.");
});

test("template pricing, audio errors and connection reasons remain explicit", () => {
  assert.equal(templateNextStep({ ...ready, statusLoaded: false })?.reason, "Checking provider connections.");
  assert.equal(templateNextStep({ ...ready, minimaxConnected: false })?.action?.id, "connect-minimax");
  assert.equal(templateNextStep({ ...ready, elevenlabsConnected: false })?.action?.id, "connect-elevenlabs");
  assert.equal(templateNextStep({ ...ready, busy: true, stale: true })?.reason, "Wait for the current request to finish.");
  assert.equal(templateNextStep({ ...ready, stale: true, estimateError: "error" })?.action?.id, "review-price");
  for (const error of ["Audio reference is over 15 seconds.", "Duration is shorter than the voice line.", "Estimate failed."]) {
    assert.equal(templateNextStep({ ...ready, estimateError: error })?.reason, error);
    assert.equal(templateNextStep({ ...ready, estimateError: error })?.action?.id, "retry-price");
  }
  assert.equal(templateNextStep({ ...ready, reviewed: false })?.reason, "Waiting for the current estimate.");
  assert.equal(templateNextStep({ ...ready, estimateError: "Audio reference is 16.000 s; H3 reference audio must be 2–15 s" })?.action?.id, "field:audioReference");
  assert.equal(templateNextStep({ ...ready, estimateError: "Duration 4s is shorter than the 5.0s voice line; H3 would cut the speech." })?.action?.id, "field:duration");
  assert.equal(templateNextStep(ready), null);
});
