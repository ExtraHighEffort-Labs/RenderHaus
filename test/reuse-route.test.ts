import { test } from "node:test";
import assert from "node:assert/strict";
import { reuseRoute } from "../src/web/src/lib/reuse-route.js";

test("reuse opens the matching editor and encodes the job id", () => {
  for (const kind of ["h3_generate", "h3_upscale"] as const) {
    assert.equal(reuseRoute({ kind, id: "a/b" }), "/generate?reuse=a%2Fb");
  }
  assert.equal(reuseRoute({ kind: "h3_recast", id: "a/b" }), "/recast?reuse=a%2Fb");
  assert.equal(reuseRoute({ kind: "el_tts", id: "a/b" }), null);
});
