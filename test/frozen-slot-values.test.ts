// Contract for the Assembly frozen script/citation adapter: it resolves only frozen
// snapshots (take's own frozen slot, frozen template request, or the run base frozen on
// the slot's voice job) and can never read the current editable slot values.
import { test } from "node:test";
import assert from "node:assert/strict";
import { frozenSlotValues } from "../src/web/src/lib/frozen-slot-values.js";

test("template take: the frozen slot snapshot wins with script and citation", () => {
  const take = {
    params: {
      motionTemplate: {
        frozenSlot: { script: "FROZEN script", citation: "FROZEN citation" },
        request: { script: "request script" },
      },
    },
  };
  assert.deepEqual(frozenSlotValues(take), { script: "FROZEN script", citation: "FROZEN citation" });
});

test("template take without a frozen slot: the frozen request script survives, citation stays unknown", () => {
  const take = { params: { motionTemplate: { request: { script: "request script" } } } };
  assert.deepEqual(frozenSlotValues(take), { script: "request script", citation: null });
});

test("custom take: the run base frozen on the slot's voice job is recovered", () => {
  const take = { params: { mode: "ref2va", prompt: "x" } };
  const voiceTemplate = { params: { slotFrozenSlot: { script: "voice-frozen script", citation: "voice-frozen citation" } } };
  assert.deepEqual(frozenSlotValues(take, voiceTemplate), { script: "voice-frozen script", citation: "voice-frozen citation" });
  const voiceCustom = { params: { slotCustomVideoBase: { slot: { script: "custom-frozen script", citation: "custom-frozen citation" } } } };
  assert.deepEqual(frozenSlotValues(take, voiceCustom), { script: "custom-frozen script", citation: "custom-frozen citation" });
});

test("legacy take with no frozen snapshot anywhere reports unknown, never a fallback", () => {
  assert.deepEqual(frozenSlotValues({ params: { mode: "ref2va" } }, { params: { text: "old voice" } }), { script: null, citation: null });
  assert.deepEqual(frozenSlotValues(null, null), { script: null, citation: null });
  assert.deepEqual(frozenSlotValues(undefined), { script: null, citation: null });
});

test("non-string or partial frozen fields are not invented", () => {
  const take = { params: { motionTemplate: { frozenSlot: { script: 42, citation: "ok" } } } };
  assert.deepEqual(frozenSlotValues(take), { script: null, citation: "ok" });
  const malformed = { params: { motionTemplate: { frozenSlot: "not-an-object", request: {} } } };
  assert.deepEqual(frozenSlotValues(malformed), { script: null, citation: null });
});

test("the server-resolved frozen_slot DTO field is the primary source", () => {
  const take = {
    frozen_slot: { script: "DTO script", citation: "DTO citation" },
    params: { motionTemplate: { frozenSlot: { script: "stale local", citation: "stale local" }, request: { script: "request" } } },
  };
  assert.deepEqual(frozenSlotValues(take), { script: "DTO script", citation: "DTO citation" });
});

test("an empty DTO frozen_slot falls through to the pure frozen snapshots", () => {
  const take = { frozen_slot: { script: null, citation: null }, params: { motionTemplate: { request: { script: "request script" } } } };
  assert.deepEqual(frozenSlotValues(take), { script: "request script", citation: null });
});
