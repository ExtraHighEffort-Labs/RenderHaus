// Pure I11 output-selection contracts. These mirror the public Job DTO fields the root
// bridge consumes: delivery.selectedId + output.variant_id (snake case) and variantId alias.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePrimaryOutput } from "../src/web/src/lib/output-selection.js";

const main = { url: "/files/jobs/j1/take.mp4", name: "take.mp4", role: "main" };
const h3 = { url: "/files/jobs/j1/deliveries/del_1/take-h3.mp4", name: "take-h3-del_1.mp4", role: "delivery", variant_id: "del_1", variantId: "del_1" };
const voice = { url: "/files/jobs/j1/deliveries/del_2/take-voice.mp4", name: "take-voice-del_2.mp4", role: "delivery", variant_id: "del_2", variantId: "del_2" };

test("no selection safely uses the historical main output", () => {
  const r = resolvePrimaryOutput({ outputs: [main, h3, voice], delivery: null });
  assert.equal(r.output, main);
  assert.equal(r.source, "historical-main");
  assert.equal(r.selectedVariantId, null);
  assert.equal(r.reason, null);

  const r2 = resolvePrimaryOutput({ outputs: [main, h3, voice], delivery: { selectedId: null } });
  assert.equal(r2.output, main);
  assert.equal(r2.source, "historical-main");
  const r3 = resolvePrimaryOutput({ outputs: [main, h3], delivery: { selectedId: "" } });
  assert.equal(r3.output, main);
});

test("selected delivery id selects the exact public variant output", () => {
  const r = resolvePrimaryOutput({ outputs: [main, h3, voice], delivery: { selectedId: "del_2" } });
  assert.equal(r.output, voice);
  assert.equal(r.output?.url, voice.url);
  assert.equal(r.output?.name, voice.name);
  assert.equal(r.source, "selected-delivery");
  assert.equal(r.selectedVariantId, "del_2");
  assert.equal(r.reason, null);
});

test("variantId camelCase is accepted as an alias while snake_case remains canonical", () => {
  const camel = { url: "/files/jobs/j1/deliveries/del_3/take-h3.mp4", name: "take-h3-del_3.mp4", role: "delivery", variantId: "del_3" };
  const r = resolvePrimaryOutput({ outputs: [main, camel], delivery: { selectedId: "del_3" } });
  assert.equal(r.output, camel);
  assert.equal(r.source, "selected-delivery");
});

test("a missing selected variant is explicit and never silently substitutes main or another variant", () => {
  const r = resolvePrimaryOutput({ outputs: [main, h3, voice], delivery: { selectedId: "del_missing" } });
  assert.equal(r.output, null);
  assert.equal(r.source, "missing-selected");
  assert.equal(r.selectedVariantId, "del_missing");
  assert.match(r.reason ?? "", /not present/);
  assert.match(r.reason ?? "", /not substituted/);

  // The historical main and other variants are still present in the DTO; the resolver simply
  // refuses to pretend one of them is the selected version.
  assert.ok([main, h3, voice].every((o) => o.role === "main" || o.role === "delivery"));
});

test("an absent output returns none without inventing a file", () => {
  const r = resolvePrimaryOutput({ outputs: [], delivery: { selectedId: "del_1" } });
  assert.equal(r.output, null);
  assert.equal(r.source, "missing-selected");
  const r2 = resolvePrimaryOutput({ outputs: [] });
  assert.equal(r2.output, null);
  assert.equal(r2.source, "none");
  assert.ok(r2.reason);
});

test("selection only reads variant identity and does not mutate or reorder outputs", () => {
  const outputs = [main, h3, voice];
  const snapshot = JSON.stringify(outputs);
  const r = resolvePrimaryOutput({ outputs, delivery: { selectedId: "del_1" } });
  assert.equal(r.output, h3);
  assert.equal(JSON.stringify(outputs), snapshot, "resolver is pure");
  assert.deepEqual(outputs.map((o) => o.role), ["main", "delivery", "delivery"], "historical order preserved");
});

test("api.mainOutput uses the shared resolver for playback/download", async () => {
  const { mainOutput } = await import("../src/web/src/lib/api.js");
  assert.equal(mainOutput({ outputs: [main, h3] } as any)?.url, main.url);
  assert.equal(mainOutput({ outputs: [main, h3], delivery: { selectedId: "del_1" } } as any)?.url, h3.url);
  assert.equal(mainOutput({ outputs: [main, h3], delivery: { selectedId: "del_missing" } } as any), undefined);
});
