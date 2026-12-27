import test from "node:test";
import assert from "node:assert/strict";
import { loadNextLibraryPage } from "../src/web/src/lib/library-pages";

test("failed load more keeps jobs, cursor and selection; retry uses the same cursor", async () => {
  const state = { jobs: [{ id: "a" }], cursor: "page-2", selection: ["a"], total: 2, error: null };
  const calls: string[] = [];
  let fail = true;
  const fetchPage = async (cursor: string) => {
    calls.push(cursor);
    if (fail) throw new Error("offline");
    return { jobs: [{ id: "b" }], next_cursor: null, total: 2 };
  };
  const failed = await loadNextLibraryPage(state, fetchPage);
  assert.deepEqual(failed.jobs, state.jobs);
  assert.equal(failed.cursor, state.cursor);
  assert.deepEqual(failed.selection, state.selection);
  assert.equal(failed.error, "offline");
  fail = false;
  const resumed = await loadNextLibraryPage(failed, fetchPage);
  assert.deepEqual(calls, ["page-2", "page-2"]);
  assert.deepEqual(resumed.jobs.map((job) => job.id), ["a", "b"]);
  assert.deepEqual(resumed.selection, ["a"]);
  assert.equal(resumed.cursor, null);
  assert.equal(resumed.error, null);
});
