import { test } from "node:test";
import assert from "node:assert/strict";
import { createLineageLoader, type LineageView } from "../src/web/src/lib/lineage-loader.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("lineage only shows the most recently opened job, including after close and reopen", async () => {
  const requests = new Map<string, ReturnType<typeof deferred<string>>[]>();
  const views: LineageView<string>[] = [];
  const loader = createLineageLoader((id) => {
    const request = deferred<string>();
    requests.set(id, [...(requests.get(id) ?? []), request]);
    return request.promise;
  }, (view) => views.push(view), () => "all");

  loader.toggle("A");
  loader.toggle("B");
  await Promise.resolve();
  requests.get("B")![0].resolve("lineage B");
  await new Promise((resolve) => setImmediate(resolve));
  requests.get("A")![0].reject(new Error("old failure"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(views.at(-1), { jobId: "B", data: "lineage B", error: null });

  loader.toggle("A");
  loader.toggle("A"); // close while loading
  loader.toggle("A"); // reopen the same job
  await Promise.resolve();
  requests.get("A")![1].resolve("old A");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(views.at(-1), { jobId: "A", data: null, error: null });
  requests.get("A")![2].resolve("new A");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(views.at(-1), { jobId: "A", data: "new A", error: null });
});

test("filter changes and unmount invalidate pending lineage results", async () => {
  let filter = 0;
  const pending = deferred<string>();
  const views: LineageView<string>[] = [];
  const loader = createLineageLoader(() => pending.promise, (view) => views.push(view), () => filter);
  loader.toggle("A");
  await Promise.resolve();
  filter++; // Switch filters and then return: the epoch still changes.
  filter++;
  pending.resolve("old view");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(views.at(-1), { jobId: "A", data: null, error: null });
  loader.clear();
  assert.deepEqual(views.at(-1), { jobId: null, data: null, error: null });

  const later = deferred<string>();
  const second = createLineageLoader(() => later.promise, (view) => views.push(view), () => filter);
  second.toggle("B");
  await Promise.resolve();
  second.dispose();
  later.reject(new Error("late failure"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(views.at(-1), { jobId: "B", data: null, error: null });
});
