import { test } from "node:test";
import assert from "node:assert/strict";
import { takeActionEstimateLabel, TAKE_ACTION_PRICE_TITLE } from "../src/web/src/lib/take-action-label";
test("action prices are estimates and missing prices stay unknown", () => {
  assert.equal(takeActionEstimateLabel(1.2, "reroll"), "est. $1.20");
  assert.equal(takeActionEstimateLabel(3, "upscale"), "est. $3.00 · 2K includes input-material charges");
  assert.equal(takeActionEstimateLabel(null, "reroll"), "Estimate unavailable");
  assert.match(TAKE_ACTION_PRICE_TITLE, /before anything is charged/);
});
