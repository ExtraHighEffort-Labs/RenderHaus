import test from "node:test";
import assert from "node:assert/strict";
import { reviewCostLabel } from "../src/web/src/lib/library-cost";
test("review cost never turns missing evidence into a zero charge", () => {
  assert.equal(reviewCostLabel({ actual_usd: null, estimate_usd: 0, actual: null }), "Unknown");
  assert.equal(reviewCostLabel({ actual_usd: 0, estimate_usd: 0, actual: { evidence: "unknown" } }), "Unknown");
  assert.match(reviewCostLabel({ actual_usd: 0, estimate_usd: 1, actual: { evidence: "unknown" } }), /^est /);
  assert.match(reviewCostLabel({ actual_usd: 1, estimate_usd: 1, actual: { evidence: "request_estimate" } }), /provisional/);
  assert.equal(reviewCostLabel({ actual_usd: 0, estimate_usd: 1, actual: { evidence: "confirmed_zero" } }), "$0.00");
});