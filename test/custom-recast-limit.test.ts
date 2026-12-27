import { test } from "node:test";
import { strict as assert } from "node:assert";
import { recastReferenceLimitReason } from "../src/core/recast-reference-limit.js";
import { episodeProduceNextStep } from "../src/web/src/lib/episode-next-step.js";

test("custom recast refuses rather than truncating a larger look", () => {
  assert.equal(recastReferenceLimitReason(4), null);
  const reason = recastReferenceLimitReason(6)!;
  assert.match(reason, /6 images; recast uses at most 4/);
  assert.match(reason, /Choose which in Recast/);
  const step = episodeProduceNextStep({ busy: false, saving: false, saveError: false, citation: true, script: true, character: true, ready: true, minimax: true, elevenlabs: true, estimateLoading: false, estimateError: null, blockers: [reason], priced: false });
  assert.equal(step?.reason, reason);
});
