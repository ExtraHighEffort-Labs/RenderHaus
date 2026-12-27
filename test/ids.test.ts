// newId keeps its fixed format (installed MCP clients validate it) and never repeats within a
// process, even for a burst far larger than a 24-bit suffix tolerates by chance alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newId } from "../src/core/ids.js";

test("newId keeps the <prefix>_<14 digits>_<6 hex> format", () => {
  assert.match(newId("el"), /^el_\d{14}_[0-9a-f]{6}$/);
});

test("newId does not repeat within a burst in one process", () => {
  const ids = new Set<string>();
  for (let i = 0; i < 20_000; i++) ids.add(newId("h3"));
  assert.equal(ids.size, 20_000);
});
