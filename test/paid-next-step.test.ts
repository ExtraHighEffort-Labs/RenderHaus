import { strict as assert } from "node:assert";
import { test } from "node:test";
import { generateNextStep } from "../src/web/src/lib/generate-next-step.js";
import { recastNextStep } from "../src/web/src/lib/recast-next-step.js";
import { voiceNextStep } from "../src/web/src/lib/voice-next-step.js";
const ready = { statusLoaded: true, minimaxConnected: true, elevenlabsConnected: true, busy: false, stale: false, estimateError: null, reviewed: true };
test("raw paid controls expose the first actionable blocker", () => {
  assert.equal(generateNextStep({ ...ready, prompt: false })?.action?.id, "prompt");
  assert.equal(recastNextStep({ ...ready, clip: true, cast: false, mapping: false })?.action?.id, "cast");
  assert.equal(voiceNextStep({ ...ready, text: true, voice: false })?.action?.id, "voice");
  assert.equal(generateNextStep({ ...ready, prompt: true, minimaxConnected: false })?.action?.id, "connect-minimax");
  assert.equal(generateNextStep({ ...ready, prompt: true, stale: true, reviewed: false })?.action?.id, "review-price");
  assert.equal(generateNextStep({ ...ready, prompt: true, estimateError: "Unavailable", reviewed: false })?.action?.id, "retry-price");
  assert.equal(generateNextStep({ ...ready, prompt: true }), null);
});
