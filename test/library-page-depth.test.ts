import { test } from "node:test";
import assert from "node:assert/strict";
import { createLibraryPageDepth } from "../src/web/src/lib/library-page-depth.js";
import { reloadLibraryPages } from "../src/web/src/lib/library-pages.js";
import type { GalleryJob, JobSearchPage } from "../src/web/src/lib/api.js";

const page = (ids: string[], next_cursor: string | null): JobSearchPage => ({
  jobs: ids.map((id) => ({ id }) as GalleryJob), total: 3, next_cursor,
});

test("overlapping refreshes retain a pending load-more and follow the refreshed cursors", async () => {
  const depth = createLibraryPageDepth();
  depth.reserveNext(); // The old load-more request is in flight when refresh starts.
  let resolveOld!: (value: JobSearchPage) => void;
  let oldCurrent = true;
  const oldRefresh = reloadLibraryPages(() => new Promise((resolve) => { resolveOld = resolve; }), depth.requested, () => oldCurrent);
  oldCurrent = false;
  const calls: (string | null)[] = [];
  const newestRefresh = reloadLibraryPages(async (cursor) => {
    calls.push(cursor);
    return cursor === null ? page(["a", "b"], "fresh-cursor") : page(["c"], null);
  }, depth.requested, () => true);
  resolveOld(page(["stale"], "stale-cursor"));
  assert.equal(await oldRefresh, null);
  const result = await newestRefresh;
  assert.deepEqual(calls, [null, "fresh-cursor"]);
  assert.deepEqual(result?.jobs.map((job) => job.id), ["a", "b", "c"]);
  assert.equal(result?.pageCount, 2);
  depth.reconciled(result!.pageCount);
  assert.equal(depth.requested, 2);
});

test("failed load-more releases its reservation and a new view resets depth", () => {
  const depth = createLibraryPageDepth();
  depth.reserveNext();
  depth.cancelNext();
  assert.equal(depth.requested, 1);
  depth.reserveNext();
  depth.reset();
  assert.equal(depth.requested, 1);
});

test("retrying load-more after a failed refresh does not reserve a second page", async () => {
  const depth = createLibraryPageDepth();
  depth.reserveNext();
  await assert.rejects(reloadLibraryPages(async () => { throw new Error("offline"); }, depth.requested, () => true), /offline/);
  depth.reserveNext();
  assert.equal(depth.requested, 2);
  depth.completeNext();
  assert.equal(depth.requested, 2);
  depth.reserveNext();
  assert.equal(depth.requested, 3);
});

test("refresh during initial load starts with one page and ignores the old result", async () => {
  const depth = createLibraryPageDepth();
  let resolveInitial!: (value: JobSearchPage) => void;
  const initial = new Promise<JobSearchPage>((resolve) => { resolveInitial = resolve; });
  let initialCurrent = true;
  const appliedInitial = initial.then((result) => initialCurrent ? result : null);
  initialCurrent = false;
  const calls: (string | null)[] = [];
  const refreshed = await reloadLibraryPages(async (cursor) => {
    calls.push(cursor);
    return page(["fresh"], "next");
  }, depth.requested, () => true);
  resolveInitial(page(["stale"], null));
  assert.equal(await appliedInitial, null);
  assert.deepEqual(calls, [null]);
  assert.deepEqual(refreshed?.jobs.map((job) => job.id), ["fresh"]);
  assert.equal(refreshed?.nextCursor, "next");
});
