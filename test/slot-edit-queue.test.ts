import { strict as assert } from "node:assert";
import { test } from "node:test";
import { SlotEditQueue } from "../src/web/src/lib/slot-edit-queue.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("unmount flush preserves the newest edits and serializes writes across remounts", async () => {
  const first = deferred();
  const writes: Record<string, unknown>[] = [];
  const queue = new SlotEditQueue(async (patch) => { writes.push(patch); if (writes.length === 1) await first.promise; });
  queue.update({ script: "first", citation: "source" });
  const unmount = queue.flush();
  queue.update({ script: "revised" });
  const remount = queue.flush();
  assert.deepEqual(queue.values, { script: "revised", citation: "source" });
  assert.deepEqual(writes, [{ script: "first", citation: "source" }]);
  first.resolve();
  await Promise.all([unmount, remount]);
  assert.deepEqual(writes, [{ script: "first", citation: "source" }, { script: "revised" }]);
  queue.refreshed(queue.revision);
  queue.reconcile({ script: "revised", citation: "source" });
  assert.deepEqual(queue.values, {});
});

test("failed unmount write remains visible and retry sends newer intent", async () => {
  const first = deferred();
  const writes: Record<string, unknown>[] = [];
  const queue = new SlotEditQueue(async (patch) => { writes.push(patch); if (writes.length === 1) await first.promise; });
  queue.update({ script: "old", citation: "source" });
  const unmount = queue.flush();
  queue.update({ script: "new" });
  first.reject(new Error("offline"));
  await unmount;
  assert.equal(queue.error, "offline");
  assert.deepEqual(queue.values, { script: "new", citation: "source" });
  await queue.retry();
  assert.equal(queue.error, null);
  assert.deepEqual(writes[1], { script: "new", citation: "source" });
});

test("all concurrent flushes wait for subsequent in-flight and pending writes", async () => {
  const first = deferred();
  const second = deferred();
  const third = deferred();
  const gates = [first, second, third];
  const writes: Record<string, unknown>[] = [];
  const queue = new SlotEditQueue(async (patch) => {
    writes.push(patch);
    await gates[writes.length - 1].promise;
  });
  queue.update({ script: "first" });
  let settled = 0;
  const initialFlush = queue.flush().then(() => { settled++; });
  queue.update({ script: "second" });
  const concurrentFlush = queue.flush().then(() => { settled++; });

  first.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(writes, [{ script: "first" }, { script: "second" }]);
  assert.equal(settled, 0);

  queue.update({ script: "third" });
  second.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(writes, [{ script: "first" }, { script: "second" }, { script: "third" }]);
  assert.equal(settled, 0);

  third.resolve();
  await Promise.all([initialFlush, concurrentFlush]);
  assert.equal(settled, 2);
  assert.equal(queue.saving, false);
});


test("normalized ACK is visible until the next server snapshot, including a later external update", async () => {
  const before = { shot_fields: { action: "old" }, motion_preset_id: null };
  const queue = new SlotEditQueue(async () => ({ shot_fields: { action: "walk" }, motion_preset_id: "camera" }));
  queue.reconcile(before);
  queue.update({ shot_fields: { action: "  walk  ", setting: "" }, motion_preset_id: "camera", notes_choice: "keep_record" });
  await queue.flush();
  assert.deepEqual(queue.values, { shot_fields: { action: "walk" }, motion_preset_id: "camera" });
  queue.reconcile(before);
  assert.deepEqual(queue.values.shot_fields, { action: "walk" });
  // A poll started before the ACK cannot retire the optimistic overlay.
  const stale = { shot_fields: { action: "old" }, motion_preset_id: null };
  queue.reconcile(stale);
  assert.deepEqual(queue.values.shot_fields, { action: "walk" });
  queue.refreshed(queue.revision);
  queue.reconcile(stale);
  assert.deepEqual(queue.values.shot_fields, { action: "walk" });
  const later = { shot_fields: { action: "run" }, motion_preset_id: "camera" };
  queue.reconcile(later);
  assert.deepEqual(queue.values, {});
  assert.deepEqual({ ...later, ...queue.values }.shot_fields, { action: "run" });
});

test("ACK preserves newer pending edits and reports the coalesced template intent", async () => {
  const first = deferred();
  const acks: (string | null)[] = [];
  let count = 0;
  const queue = new SlotEditQueue(async () => {
    if (++count === 1) await first.promise;
    return { shot_fields: { action: count === 1 ? "first" : "second" } };
  });
  queue.subscribe(() => { if (acks.length < queue.revision) acks.push(queue.lastAckIntent); });
  queue.reconcile({ shot_fields: {} });
  queue.update({ shot_fields: { action: "first" } }, "first-template");
  const flush = queue.flush();
  queue.update({ shot_fields: { action: "second" } }, "second-template");
  queue.update({ citation: "source" });
  first.resolve();
  await flush;
  assert.deepEqual(acks, ["first-template", "second-template"]);
  assert.deepEqual(queue.values.shot_fields, { action: "second" });
});

test("a Custom ACK advances the saved intent so the same template can be selected again", async () => {
  const { initialSlotSaveState, slotSaveAcked, slotSaveIntent } = await import("../src/web/src/lib/template-form-state.js");
  const original = JSON.stringify({ motion_preset_id: "camera", shot_fields: { action: "walk" } });
  const custom = JSON.stringify({ motion_preset_id: null });
  let state = initialSlotSaveState(original);
  const writes: unknown[] = [];
  const queue = new SlotEditQueue(async (patch) => { writes.push(patch); });
  queue.subscribe(() => { if (queue.lastAckIntent !== null) state = slotSaveAcked(state, queue.lastAckIntent); });
  queue.update({ motion_preset_id: null }, custom);
  await queue.flush();
  state = slotSaveIntent(state, original);
  assert.equal(state.pending, original);
  queue.update(JSON.parse(original), original);
  await queue.flush();
  assert.equal(state.pending, null);
  assert.deepEqual(writes, [{ motion_preset_id: null }, JSON.parse(original)]);
});

test("clearing a template exposes the server's dependent resets before the next poll", async () => {
  const before = { motion_preset_id: "camera", template: { name: "Camera" }, shot_fields: { action: "old" }, requested_aspect: "16:9" };
  const queue = new SlotEditQueue(async () => ({ motion_preset_id: null, template: null, shot_fields: {}, requested_aspect: "9:16" }));
  queue.reconcile(before);
  queue.update({ motion_preset_id: null });
  await queue.flush();
  assert.deepEqual({ ...before, ...queue.values }, { motion_preset_id: null, template: null, shot_fields: {}, requested_aspect: "9:16" });
  queue.refreshed(queue.revision);
  const newer = { motion_preset_id: "camera", template: { name: "Camera" }, shot_fields: { action: "new" }, requested_aspect: "1:1" };
  queue.reconcile(newer);
  assert.deepEqual({ ...newer, ...queue.values }, newer);
});
