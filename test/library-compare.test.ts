// Library Compare selection helpers: 2–4 limits and invalid-selection clearing, without a DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMPARE_MAX_TAKES,
  COMPARE_MIN_TAKES,
  canCompare,
  pruneSelection,
  toggleSelection,
} from "../src/web/src/lib/library-compare.js";

test("selection stays within 2–4 and drops ids that are no longer selectable", () => {
  let selection: string[] = [];
  selection = toggleSelection(selection, "a", true);
  selection = toggleSelection(selection, "b", true);
  assert.equal(canCompare(selection), true);
  assert.equal(canCompare(["a"]), false, "one take is never a comparison");
  assert.equal(canCompare(["a", "b", "c", "d"]), true);
  assert.equal(canCompare(["a", "b", "c", "d", "e"]), false, "more than four is never mounted");

  selection = toggleSelection(selection, "a", true);
  assert.deepEqual(selection, ["b"], "clicking a selected take removes it");
  selection = toggleSelection(selection, "c", false);
  assert.deepEqual(selection, ["b"], "a failed/audio/missing take cannot be selected");

  for (const id of ["c", "d", "e", "f"]) selection = toggleSelection(selection, id, true);
  assert.equal(selection.length, COMPARE_MAX_TAKES, "cap is four");
  assert.deepEqual(selection, ["b", "c", "d", "e"], "later ids do not evict reviewed picks");

  assert.deepEqual(pruneSelection(["a", "a", "b", "missing", "c", "d", "e"], ["a", "b", "c", "d", "e"]), ["a", "b", "c", "d"]);
  assert.deepEqual(pruneSelection(["gone"], ["a"]), [], "an invalid selection clears to empty");
  assert.equal(COMPARE_MIN_TAKES, 2);
});
