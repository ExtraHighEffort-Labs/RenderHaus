import { test } from "node:test";
import assert from "node:assert/strict";
import { customPriceChange, slotPriceReview } from "../src/web/src/lib/episode-price-review.js";
import type { SlotRunEstimate } from "../src/web/src/lib/api.js";

function priced(voice: number, video: number, provisional = true): SlotRunEstimate {
  const cost = (totalUsd: number) => ({ provider: "test", totalUsd, lines: [], units: { kind: "seconds", value: 5 }, notes: [] });
  return {
    voice: { estimate: cost(voice), quote: { quoteId: "fresh", expiresAt: Date.now() + 10000 }, characters: 10, modelId: "model", voiceId: "voice", voiceName: null, warnings: [] },
    video: null,
    customVideo: { estimate: cost(video), provisional, worstCaseSeconds: 15, warnings: [] },
    totalUsd: voice + video, ready: true, blockers: [], warnings: [],
  };
}

test("custom actions require review for changed prices relevant to the chosen action", () => {
  const previous = priced(0.12, 1.2);
  assert.equal(customPriceChange("run", previous, priced(0.12, 1.2)), null);
  assert.ok(customPriceChange("run", previous, priced(0.13, 1.2)));
  assert.ok(customPriceChange("run", previous, priced(0.12, 1.3)));
  assert.ok(customPriceChange("run", previous, priced(0.12, 1.2, false)));
  assert.equal(customPriceChange("voice", previous, priced(0.12, 1.3)), null);
  assert.equal(customPriceChange("video", previous, priced(0.13, 1.2)), null);
  assert.ok(customPriceChange("voice", previous, priced(0.13, 1.2)));
  assert.ok(customPriceChange("video", previous, priced(0.12, 1.3)));
});

test("price review includes every server line and never invents a missing total", () => {
  const value = priced(0.12, 1.2);
  value.voice!.estimate.lines = [{ label: "Characters", qty: 10, unit: "characters", rate: 0.012, usd: 0.12 }];
  value.customVideo!.estimate.lines = [
    { label: "Input video", qty: 4, unit: "seconds", rate: 0.05, usd: 0.2 },
    { label: "Extra images", qty: 2, unit: "images", rate: 0.025, usd: 0.05 },
  ];
  const review = slotPriceReview(value, "run");
  assert.deepEqual(review.parts.map((part) => part.name), ["Voice", "Video"]);
  assert.deepEqual(review.parts[1].estimate.lines, value.customVideo!.estimate.lines);
  assert.equal(review.parts[1].worstCaseSeconds, 15);
  assert.equal(review.provisional, true);
  assert.equal(review.totalUsd, 1.3199999999999998);
  value.voice = null;
  assert.equal(slotPriceReview(value, "voice").totalUsd, null);
  assert.equal(slotPriceReview(value, "video").parts.length, 1);
});
