import test from "node:test";
import assert from "node:assert/strict";
import { failedPolls, reportPoll, subscribePolls } from "../src/web/src/lib/poll-status";
test("poll status tracks failures across views and clears on recovery or unmount", () => {
  const a = Symbol(), b = Symbol(); let changes = 0; const stop = subscribePolls(() => changes++);
  reportPoll(a, { freshness: { failures: 1, updatedAt: 1 }, retry: () => {} });
  reportPoll(b, { freshness: { failures: 3, updatedAt: 2 }, retry: () => {} });
  assert.deepEqual(failedPolls().map(x => x.freshness.failures), [3, 1]);
  reportPoll(b, { freshness: { failures: 0, updatedAt: 3 }, retry: () => {} });
  reportPoll(a, null); stop();
  assert.equal(failedPolls().length, 0); assert.equal(changes, 4);
});