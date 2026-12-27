import { test } from "node:test";
import { strict as assert } from "node:assert";
import { batchExposureBasis } from "../src/web/src/lib/batch-exposure.js";

test("batch basis distinguishes requested and provisional durations", () => {
  assert.equal(batchExposureBasis({ seconds: 8, resolution: "768P", requested: true }), "Video 8 s requested · 768P");
  assert.match(batchExposureBasis({ seconds: 15, resolution: "2K", requested: false }), /15 s provisional maximum while the voice length is unknown/);
  assert.match(batchExposureBasis(undefined), /unavailable/);
});
