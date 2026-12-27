// Parent-review defect (§5.1/§8.3): the Episode slot/episode totals must read recorded ledger
// evidence — confirmed charges only — instead of summing job display amounts. A usage-less
// ready job's actualUsd is a request estimate held by a reservation, and a partial row holds
// only its confirmed portion; reserved and legacy-unverified exposure get their own labelled
// fields. Reads never mutate; legacy rows keep their recorded amount (no repricing); a missing
// ledger row is never read as confirmed spend. Fixtures are inserted directly — no provider
// mock, no network, no ffmpeg, zero spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-ep-spend-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

const { getDb } = await import("../src/core/db.js");
const { app } = await import("../src/server/app.js");

const now = Date.now();
const est = JSON.stringify({ provider: "minimax", totalUsd: 0, lines: [], units: { kind: "seconds", value: 0 }, notes: [] });

getDb()
  .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, ref_images, look_prompt, voice_settings_by_model_json, created_at, updated_at) VALUES ('pr_spend', 'Spend Anchor', 'anchor', 'v1', 'Voice', '[]', NULL, '{}', ?, ?)")
  .run(now, now);
getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_spend', 'Spend Episode', ?, ?)").run(now, now);
const addSlot = (id: string, position: number) =>
  getDb()
    .prepare("INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, created_at, updated_at) VALUES (?, 'ep_spend', ?, 'pr_spend', 'Line.', 'https://example.com/s — Publisher, 2026-10-21', '', 'ref2va', ?, ?)")
    .run(id, position, now, now);
for (const [id, position] of [["sl_calc", 1], ["sl_partial", 2], ["sl_held", 3], ["sl_legacy", 4], ["sl_healthy", 5]] as const) addSlot(id, position);

const addJob = (id: string, slotId: string, provider: "minimax" | "elevenlabs", actualUsd: number, status = "succeeded") =>
  getDb()
    .prepare(
      "INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, actual_usd, outputs, slot_id, source, next_run_at, created_at, updated_at) VALUES (?, ?, ?, 'desk', 'fixture', ?, '{}', ?, 0, ?, '[]', ?, 'mcp', 0, ?, ?)",
    )
    .run(id, provider, provider === "elevenlabs" ? "el_tts" : "h3_generate", status, est, actualUsd, slotId, now, now);

const addLedger = (jobId: string, provider: "minimax" | "elevenlabs", amountUsd: number, evidenceState: string | null, attribution?: unknown) =>
  getDb()
    .prepare(
      "INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, rate_version, evidence_state, attribution_json) VALUES (?, ?, ?, 'seconds', 10, 'fixture', ?, ?, ?, ?)",
    )
    .run(jobId, provider, amountUsd, now, evidenceState === null ? null : "minimax-h3-base-2026-10-24", evidenceState, attribution ? JSON.stringify(attribution) : null);

const addReservation = (jobId: string, remainingMicro: number) =>
  getDb()
    .prepare("INSERT INTO budget_reservations (job_id, original_quote_microusd, remaining_microusd, input_characters, character_state, state, reason, created_at, updated_at) VALUES (?, ?, ?, 0, 'reserved', 'open', 'fixture', ?, ?)")
    .run(jobId, remainingMicro, remainingMicro, now, now);

// 1. A usage-calculated settlement: ledger == actualUsd (a healthy settled total).
addJob("j_calc", "sl_calc", "minimax", 0.8);
addLedger("j_calc", "minimax", 0.8, "usage_calculated");
// 2. A partial settlement: the ledger holds only the confirmed 0.40 of a 0.60 display amount;
//    the unresolved 0.20 remains an open reservation.
addJob("j_partial", "sl_partial", "minimax", 0.6);
addLedger("j_partial", "minimax", 0.4, "partial", { confirmedMicroUsd: 400_000, reservedMicroUsd: 200_000 });
addReservation("j_partial", 200_000);
// 3. A usage-less ready job: actualUsd is the request-estimate display, no ledger row at all,
//    the full 1.20 stays reserved. Zero must not be inferred as confirmed execution.
addJob("j_held", "sl_held", "minimax", 1.2);
addReservation("j_held", 1_200_000);
// 4. A pre-I07 legacy row: recorded amount kept, explicitly unverified.
addJob("j_legacy", "sl_legacy", "minimax", 0.5);
addLedger("j_legacy", "minimax", 0.5, "legacy_unverified");
// 5. A fully healthy control: two clean settled rows whose total matches the old semantics.
addJob("j_h1", "sl_healthy", "minimax", 0.72);
addJob("j_h2", "sl_healthy", "elevenlabs", 0.012);
addLedger("j_h1", "minimax", 0.72, "usage_calculated");
addLedger("j_h2", "elevenlabs", 0.012, "usage_calculated");

const H = { "x-h3-studio": "1", "content-type": "application/json" };
const req = (method: string, p: string) =>
  app.fetch(new Request(`http://127.0.0.1:4313${p}`, { method, headers: { host: "127.0.0.1:4313", ...H } }));

const snapshotRows = () =>
  JSON.stringify({
    ledger: getDb().prepare("SELECT job_id, amount_usd, evidence_state FROM ledger ORDER BY job_id").all(),
    reservations: getDb().prepare("SELECT job_id, remaining_microusd, state FROM budget_reservations ORDER BY job_id").all(),
    jobs: getDb().prepare("SELECT id, actual_usd FROM jobs ORDER BY id").all(),
  });

test("slot totals read the ledger: confirmed excludes held estimates and shows reservations separately", async () => {
  const before = snapshotRows();
  const r = await req("GET", "/api/episodes/ep_spend");
  assert.equal(r.status, 200);
  const body = (await r.json()) as { episode: { slots: Record<string, any>[]; spent_usd: number; reserved_usd: number; legacy_usd: number; cost_per_kept_usd: number | null } };
  const byId = Object.fromEntries(body.episode.slots.map((s: any) => [s.id, s]));

  assert.ok(Math.abs(byId.sl_calc.spent_usd - 0.8) < 1e-9, "usage-calculated row is confirmed");
  assert.equal(byId.sl_calc.reserved_usd, 0);
  assert.equal(byId.sl_calc.legacy_usd, 0);

  assert.ok(Math.abs(byId.sl_partial.spent_usd - 0.4) < 1e-9, "a partial row confirms only its recorded portion");
  assert.ok(Math.abs(byId.sl_partial.reserved_usd - 0.2) < 1e-9, "the unresolved remainder stays reserved");

  assert.equal(byId.sl_held.spent_usd, 0, "the request-estimate display is never confirmed spend");
  assert.ok(Math.abs(byId.sl_held.reserved_usd - 1.2) < 1e-9, "the full held amount is exposed as a reservation");
  assert.ok(byId.sl_held.takes.length > 0, "the usage-less job exists (fixture sanity: zero is not 'nothing happened')");

  assert.equal(byId.sl_legacy.spent_usd, 0, "legacy rows are not confirmed new charges");
  assert.ok(Math.abs(byId.sl_legacy.legacy_usd - 0.5) < 1e-9, "the legacy baseline keeps its recorded amount");

  assert.ok(Math.abs(byId.sl_healthy.spent_usd - 0.732) < 1e-9, "healthy settled totals are unchanged");

  assert.ok(Math.abs(body.episode.spent_usd - 1.932) < 1e-9, "episode confirmed = 0.8 + 0.4 + 0.732");
  assert.ok(Math.abs(body.episode.reserved_usd - 1.4) < 1e-9, "episode reserved = 0.2 + 1.2");
  assert.ok(Math.abs(body.episode.legacy_usd - 0.5) < 1e-9);
  assert.equal(body.episode.cost_per_kept_usd, null);

  // Reads cause no mutation: repeated reads leave ledger, reservations and jobs untouched.
  await req("GET", "/api/episodes/ep_spend");
  await req("GET", "/api/episodes/ep_spend");
  assert.equal(snapshotRows(), before, "episode reads never mutate spend evidence");

  const list = (await (await req("GET", "/api/episodes")).json()) as { episodes: any[] };
  const summary = list.episodes.find((e: any) => e.id === "ep_spend");
  assert.ok(Math.abs(summary.spent_usd - 1.932) < 1e-9);
  assert.ok(Math.abs(summary.reserved_usd - 1.4) < 1e-9);
  assert.ok(Math.abs(summary.legacy_usd - 0.5) < 1e-9);
});

test("a slot with jobs but no ledger evidence reports zero confirmed without hiding the exposure", async () => {
  getDb().prepare("INSERT INTO episodes (id, title, created_at, updated_at) VALUES ('ep_bare', 'Bare', ?, ?)").run(now, now);
  getDb()
    .prepare("INSERT INTO slots (id, episode_id, position, preset_id, script, citation, notes, video_mode, created_at, updated_at) VALUES ('sl_bare', 'ep_bare', 1, 'pr_spend', 'Line.', 'c', '', 'ref2va', ?, ?)")
    .run(now, now);
  addJob("j_bare", "sl_bare", "minimax", 0.9, "processing");
  addReservation("j_bare", 900_000);
  const body = (await (await req("GET", "/api/episodes/ep_bare")).json()) as { episode: any };
  const slot = body.episode.slots[0];
  assert.equal(slot.spent_usd, 0, "no ledger row means no confirmed charge");
  assert.ok(Math.abs(slot.reserved_usd - 0.9) < 1e-9, "the display amount is still visible as reserved exposure");
  assert.equal(body.episode.spent_usd, 0);
});
