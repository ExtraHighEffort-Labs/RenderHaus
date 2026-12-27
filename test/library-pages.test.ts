import { test } from "node:test";
import assert from "node:assert/strict";
import { createReuseEditGuard, reloadLibraryPages, reuseMediaInputs, toggleLibraryVerdict } from "../src/web/src/lib/library-pages.js";
import type { GalleryJob, JobSearchPage, ReuseMedia } from "../src/web/src/lib/api.js";

const page = (ids: string[], next_cursor: string | null, total = 5): JobSearchPage => ({
  jobs: ids.map((id) => ({ id }) as GalleryJob), total, next_cursor,
});

test("clear kill and clear keep submit a null verdict", () => {
  assert.equal(toggleLibraryVerdict("killed", "killed"), null);
  assert.equal(toggleLibraryVerdict("kept", "kept"), null);
  assert.equal(toggleLibraryVerdict("kept", "killed"), "killed");
  assert.equal(toggleLibraryVerdict(null, "kept"), "kept");
});

test("refresh follows new cursors to restore loaded pages and deduplicates moved takes", async () => {
  const calls: (string | null)[] = [];
  const result = await reloadLibraryPages(async (cursor) => {
    calls.push(cursor);
    return cursor === null ? page(["a", "b"], "new-1") : cursor === "new-1" ? page(["b", "c"], "new-2") : page(["d"], null);
  }, 3, () => true);
  assert.deepEqual(calls, [null, "new-1", "new-2"]);
  assert.deepEqual(result?.jobs.map((job) => job.id), ["a", "b", "c", "d"]);
  assert.equal(result?.pageCount, 3);
  assert.equal(result?.nextCursor, null);
});

test("a superseded refresh stops before requesting or applying more pages", async () => {
  let resolve!: (page: JobSearchPage) => void;
  let current = true;
  let calls = 0;
  const pending = reloadLibraryPages(() => { calls++; return new Promise((r) => { resolve = r; }); }, 3, () => current);
  current = false;
  resolve(page(["old"], "old-cursor"));
  assert.equal(await pending, null);
  assert.equal(calls, 1);
});

const media = (role: string, ordinal: number, present = true): ReuseMedia => ({
  role, ordinal, kind: role === "reference_video" ? "video" : role === "reference_audio" ? "audio" : "image", sha256: `${role}-${ordinal}`,
  bytes: 10, duration_s: null, present, path: present ? `/frozen/${role}-${ordinal}` : null,
  url: present ? `/file/${role}-${ordinal}` : null, reason: null,
});

test("reuse restores only verified frozen reference audio", () => {
  const audio = media("reference_audio", 0);
  assert.deepEqual(reuseMediaInputs([audio]).audio, { path: audio.path, url: audio.url, label: "Saved reference audio" });
  assert.equal(reuseMediaInputs([media("reference_audio", 0, false)]).audio, null);
  assert.equal(reuseMediaInputs([{ ...audio, kind: "image" }]).audio, null);
});

test("a reuse load cannot overwrite edits made while it was pending", () => {
  const guard = createReuseEditGuard();
  const firstLoad = guard.capture();
  assert.equal(guard.unchanged(firstLoad), true);
  guard.markEdited();
  assert.equal(guard.unchanged(firstLoad), false);
  const nextLoad = guard.capture();
  assert.equal(guard.unchanged(nextLoad), true);
  guard.markEdited();
  assert.equal(guard.unchanged(nextLoad), false);
});

test("reuse restores first and last frames by role, separate from ordered references", () => {
  const inputs = reuseMediaInputs([media("last_frame", 0), media("reference_image", 1), media("first_frame", 0), media("reference_image", 0), media("reference_video", 0), media("first_frame", 1, false)]);
  assert.equal(inputs.first?.path, "/frozen/first_frame-0");
  assert.equal(inputs.last?.path, "/frozen/last_frame-0");
  assert.deepEqual(inputs.images.map((item) => item.path), ["/frozen/reference_image-0", "/frozen/reference_image-1"]);
  assert.deepEqual(inputs.videos.map((item) => item.path), ["/frozen/reference_video-0"]);
  assert.equal(reuseMediaInputs([media("first_frame", 0, false)]).first, null);
});
