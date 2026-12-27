import { test } from "node:test";
import assert from "node:assert/strict";
import { episodeProduceNextStep } from "../src/web/src/lib/episode-next-step.js";
const ready = { busy: false, saving: false, saveError: false, citation: true, script: true, character: true, ready: true, minimax: true, elevenlabs: true, estimateLoading: false, estimateError: null, blockers: [], priced: true };
test("produce next step prioritizes pending save and offers direct fixes", () => {
  assert.equal(episodeProduceNextStep(ready), null);
  assert.match(episodeProduceNextStep({ ...ready, saving: true, citation: false })!.reason, /Wait/);
  assert.equal(episodeProduceNextStep({ ...ready, citation: false })!.action?.id, "citation");
  assert.equal(episodeProduceNextStep({ ...ready, elevenlabs: false })!.action?.id, "elevenlabs");
  assert.equal(episodeProduceNextStep({ ...ready, saveError: true })!.action?.id, "retry-save");
  assert.match(episodeProduceNextStep({ ...ready, needsVoice: true })!.reason, /voice/);
});
