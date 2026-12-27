import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.H3_STUDIO_DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "monthly-budget-")), "store");
const { getDb } = await import("../src/core/db.js");
const { updateSettings } = await import("../src/core/settings.js");
const { providerExposure, budgetHeadroom, assertWithinBudget, spendSummary } = await import("../src/core/spend.js");
const db = getDb();
const october = Date.parse("2026-10-31T23:59:59.999Z");
const november = october + 1;
const estimate = { provider: "minimax", totalUsd: 1, units: { kind: "seconds", value: 1 }, lines: [], notes: [], basis: "test" } as const;

test("calendar month boundaries, carried reservations and guard", () => {
  updateSettings({ budget: { enabled: true, minimaxUsd: 10, elevenlabsChars: 100 } });
  const insert = db.prepare("INSERT INTO ledger (job_id,provider,amount_usd,units_kind,units,basis,created_at) VALUES (?,?,?,?,?,?,?)");
  insert.run("oct", "minimax", 10, "seconds", 1, "test", october);
  insert.run("nov", "minimax", 2, "seconds", 1, "test", november);
  insert.run("voice-oct", "elevenlabs", 0, "characters", 100, "test", october);
  insert.run("voice-nov", "elevenlabs", 0, "characters", 20, "test", november);
  assert.equal(providerExposure("minimax", october).settledUsd, 10);
  assert.equal(providerExposure("minimax", november).settledUsd, 2);
  assert.equal(providerExposure("elevenlabs", october).settledChars, 100);
  assert.equal(providerExposure("elevenlabs", november).settledChars, 20);
  assert.doesNotThrow(() => assertWithinBudget(estimate, november));
  assert.throws(() => assertWithinBudget(estimate, october), /October 2026 \(UTC\).*monthly cap.*November 1 \(UTC\)/);
  db.prepare("INSERT INTO jobs (id,provider,kind,lane,status,params,estimate,estimate_usd,source,created_at,updated_at) VALUES ('open','minimax','h3_generate','generate','queued','{}','{}',3,'dashboard',?,?)").run(october, october);
  db.prepare("INSERT INTO budget_reservations (job_id,original_quote_microusd,remaining_microusd,created_at,updated_at) VALUES ('open',3000000,3000000,?,?)").run(october, october);
  db.prepare("INSERT INTO jobs (id,provider,kind,lane,status,params,estimate,estimate_usd,source,created_at,updated_at) VALUES ('voice-open','elevenlabs','el_tts','voice','queued','{}','{}',0,'dashboard',?,?)").run(october, october);
  db.prepare("INSERT INTO budget_reservations (job_id,original_quote_microusd,remaining_microusd,input_characters,created_at,updated_at) VALUES ('voice-open',0,0,30,?,?)").run(october, october);
  assert.equal(providerExposure("elevenlabs", november).totalChars, 50);
  assert.equal(budgetHeadroom(november).elevenlabsChars, 50);
  assert.equal(providerExposure("minimax", november).totalUsd, 5);
  assert.equal(budgetHeadroom(november).minimaxUsd, 5);
  const summary = spendSummary({}, november);
  assert.equal(summary.budget.minimaxUsedUsd, 5);
  assert.equal(summary.budget.period, "2026-11");
  assert.equal(summary.budget.resetsAt, "2026-12-01T00:00:00.000Z");
  updateSettings({ budget: { enabled: false, minimaxUsd: 0, elevenlabsChars: 0 } });
  assert.doesNotThrow(() => assertWithinBudget(estimate, october));
});

test("HTTP spend summary reports the current budget period", async () => {
  const { app } = await import("../src/server/app.js");
  const response = await app.request("/api/spend?analytics=0", { headers: { host: "localhost" } });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.match(body.budget.period, /^\d{4}-\d{2}$/);
  assert.match(body.budget.resetsAt, /^\d{4}-\d{2}-01T00:00:00.000Z$/);
  assert.equal(typeof body.budget.minimaxUsedUsd, "number");
});
