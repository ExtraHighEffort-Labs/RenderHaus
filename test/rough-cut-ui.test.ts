import { test } from "node:test";
import assert from "node:assert/strict";
import { addCue, deleteCue, mergeCue, nudgeCue, splitCue, validateCaptionCues } from "../src/web/src/lib/caption-editing.js";
import { roughCutNextStep } from "../src/web/src/lib/rough-cut-next-step.js";
const cues = [{ start: 0, end: 2, text: "Hello world" }, { start: 2, end: 4, text: "Again" }];
test("caption operations split, merge, nudge, add and delete", () => {
  assert.deepEqual(splitCue(cues, 0, 5).slice(0, 2), [{ start: 0, end: 1, text: "Hello" }, { start: 1, end: 2, text: "world" }]);
  assert.deepEqual(mergeCue(cues, 0), [{ start: 0, end: 4, text: "Hello world Again" }]);
  assert.equal(nudgeCue(cues, 0, "end", -0.1)[0].end, 1.9);
  assert.equal(addCue(cues, 1, 5)[2].start, 4);
  assert.equal(deleteCue(cues, 0).length, 1);
});
test("caption validation reports the first problem", () => {
  assert.equal(validateCaptionCues(cues, 4), null);
  assert.match(validateCaptionCues([{ ...cues[0], text: " " }], 4)!, /text/);
  assert.match(validateCaptionCues([{ ...cues[0], end: 5 }], 4)!, /duration/);
  assert.match(validateCaptionCues([cues[0], { ...cues[1], start: 1 }], 4)!, /overlap/);
});
test("rough cut hints cover missing, busy and unavailable burn-in", () => {
  const options = { missing: "block", aspect: "majority", mode: "fit", size: "source", slateSeconds: 2, burnCaptions: false, levelAudio: true, sourceCredits: false, creditPosition: "top", intro: false, outro: false, music: false } as const;
  const plan = { slots: [{ slotId: "a", position: 2, jobId: null, url: null, reason: null }] };
  assert.match(roughCutNextStep(plan, options, false, false)!.reason, /Slot 2/);
  assert.match(roughCutNextStep(plan, options, true, false)!.reason, /already running/);
  assert.match(roughCutNextStep(plan, { ...options, missing: "slate", burnCaptions: true }, false, true)!.reason, /unavailable/);
});
