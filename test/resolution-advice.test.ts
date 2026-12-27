// I08: pure history mapping + server advice + raw estimate integration (higgsfield §8.2).
// Real SQLite/temp data dir and real estimate services; providers are never contacted.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3resolution-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");
process.env.H3_STUDIO_FAST_POLL = "1";

const core = async () => ({
  advice: await import("../src/core/resolution-advice.js"),
  policy: await import("../src/core/resolution-policy.js"),
  h3plan: await import("../src/core/h3plan.js"),
  prov: await import("../src/core/provenance.js"),
  jobs: await import("../src/core/jobs.js"),
  db: await import("../src/core/db.js"),
  settings: await import("../src/core/settings.js"),
  secrets: await import("../src/core/secrets.js"),
  svc: await import("../src/core/services.js"),
  admission: await import("../src/core/admission.js"),
  app: (await import("../src/server/app.js")).app,
});

const CHAR = "char_chet";
const PRESET = "locked-presenter";
let t = Date.now() - 1_000_000;

before(async () => {
  const { db } = await core();
  const { ensureMotionPresetsSeeded } = await import("../src/core/preset-services.js");
  ensureMotionPresetsSeeded();
  db.getDb()
    .prepare(
      "INSERT INTO motion_presets (id, version, name, description, template_text, defaults_json, field_schema_json, active, created_at) VALUES ('supersede-test', 1, 'Supersede test', 'fixture', 'x', '{}', '{}', 1, ?)",
    )
    .run(t);
  db.getDb()
    .prepare("INSERT INTO presets (id, name, role, created_at, updated_at) VALUES (?, 'Chet Weights', 'anchor', ?, ?)")
    .run(CHAR, t, t);
});

async function seedAttempt(opts: {
  label: string;
  verdict: "kept" | "killed" | "superseded" | null;
  createdAt: number;
  mode?: string;
  characterId?: string | null;
  preset?: string;
  version?: number;
  operation?: "generate" | "recast" | "reroll" | "regenerate" | "voice";
  kind?: "h3_generate" | "h3_recast" | "h3_upscale";
  model?: string;
}) {
  const { jobs, prov } = await core();
  const job = jobs.createJob({
    provider: "minimax",
    kind: opts.kind ?? "h3_generate",
    lane: "generate",
    label: opts.label,
    params: { prompt: opts.label },
    estimate: { provider: "minimax", totalUsd: 0.8, lines: [], units: { kind: "seconds", value: 10 }, notes: [] },
    source: "dashboard",
  });
  prov.createJobProvenance({
    jobId: job.id,
    operation: opts.operation ?? "generate",
    motionPreset: { id: opts.preset ?? PRESET, version: opts.version ?? 1 },
    characterId: opts.characterId === undefined ? CHAR : opts.characterId,
    compilerVersion: "test",
    manifest: {
      manifestVersion: 1,
      compiler: { version: "test", motionPreset: { id: opts.preset ?? PRESET, version: opts.version ?? 1 } },
      provider: "minimax",
      model: opts.model ?? "MiniMax-H3",
      mode: (opts.mode ?? "ref2va") as any,
      finalPrompt: opts.label,
      request: { durationS: 10, ratio: "9:16", resolution: "768P" },
      character: null,
      look: null,
      media: [],
      voice: null,
      recast: null,
      delivery: null,
      outputs: null,
    },
    rateSnapshot: (await core()).prov.MINIMAX_H3_RATE_V1,
  });
  const { db } = await core();
  db.getDb().prepare("UPDATE jobs SET created_at = ?, status = 'succeeded', verdict = ? WHERE id = ?").run(opts.createdAt, opts.verdict, job.id);
  return job.id;
}

function adviceFor(alternatives: any, overrides: Record<string, unknown> = {}) {
  return (async () => {
    const { advice } = await core();
    return advice.buildResolutionAdvice(
      {
        alternatives,
        identity: { mode: "ref2va", motionPresetId: null, motionPresetVersion: null, characterId: null },
        operator: { target: "2K", explicitSelection: null, assumedKeepRate: null },
        ...overrides,
      },
    )!;
  })();
}

// ---------------------------------------------------------------- quote-derived break-even

test("§8.2 thresholds come from the I07B quote amounts: 100%, 83.333%, 90.909%", async () => {
  const { h3plan, prov } = await core();
  const snap = prov.MINIMAX_H3_RATE_V1;
  const alternatives = (imageCount: number, clips: number[]) =>
    h3plan.h3CostAlternatives([{ segmentIndex: 0, outputSeconds: 10, imageCount, originalInputVideoClipsSeconds: clips }], { rateSnapshot: snap });

  const five = await adviceFor(alternatives(3, []));
  assert.equal(five.amounts.preview768MicroUsd, 800_000);
  assert.equal(five.amounts.direct2KMicroUsd, 1_300_000);
  assert.equal(five.amounts.regenerationMicroUsd, 500_000);
  assert.equal(five.breakEven.kind, "finite");
  assert.deepEqual(
    { n: five.breakEven.exactFraction!.numerator, d: five.breakEven.exactFraction!.denominator },
    { n: "1", d: "1" },
    "≤5 images: 100% break-even",
  );
  assert.equal(five.scenarios.length, 3, "no measured rate → 25/50/100 scenarios");
  assert.deepEqual(five.scenarios.map((s) => s.keepRate), [0.25, 0.5, 1]);

  const nine = await adviceFor(alternatives(9, []));
  assert.equal(nine.breakEven.exactFraction!.numerator, "5");
  assert.equal(nine.breakEven.exactFraction!.denominator, "6");
  assert.ok(Math.abs(nine.breakEven.keepRate! - 0.8333333333) < 1e-9);

  const nineVideo = await adviceFor(alternatives(9, [10]));
  assert.equal(nineVideo.amounts.preview768MicroUsd, 1_760_000);
  assert.equal(nineVideo.amounts.direct2KMicroUsd, 2_760_000);
  assert.equal(nineVideo.amounts.regenerationMicroUsd, 1_100_000);
  assert.equal(nineVideo.breakEven.exactFraction!.numerator, "10");
  assert.equal(nineVideo.breakEven.exactFraction!.denominator, "11");
  assert.ok(Math.abs(nineVideo.breakEven.keepRate! - 0.9090909090) < 1e-9);
});

test("advice is explicit about unavailability, target 768P and operator choice", async () => {
  const { h3plan, prov } = await core();
  const alternatives = h3plan.h3CostAlternatives([{ segmentIndex: 0, outputSeconds: 10, imageCount: 3, originalInputVideoClipsSeconds: [] }], {
    rateSnapshot: prov.MINIMAX_H3_RATE_V1,
  });
  const unavailable = await adviceFor(alternatives, { finishing: { availability: "unavailable", reason: "source is ineligible" } });
  assert.equal(unavailable.recommendation, "direct2K");
  assert.equal(unavailable.breakEven.kind, "finishing_unavailable");
  assert.equal(unavailable.regeneration.automaticPaidOperation, false);

  const target768 = await adviceFor(alternatives, { operator: { target: "768P", explicitSelection: null, assumedKeepRate: null } });
  assert.equal(target768.recommendation, "preview768");
  assert.equal(target768.breakEven.kind, "not_applicable");
  assert.deepEqual(target768.scenarios, [], "a 768P target has no finishing charge");

  const chosen = await adviceFor(alternatives, {
    identity: { mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 1, characterId: CHAR },
    operator: { target: "2K", explicitSelection: "direct2K", assumedKeepRate: 0.5 },
  });
  assert.equal(chosen.recommendation, "preview768");
  assert.equal(chosen.selection, "direct2K", "an explicit choice is never overwritten");
  assert.equal(chosen.explicit.isExplicit, true);
  assert.equal(chosen.keepRate.basis, "assumed");
  assert.equal(chosen.keepRate.rate, 0.5);
});

// ---------------------------------------------------------------- history mapper

test("keep-rate evidence: under 10 shows no rate, then measures only the last 20 matching reviewed attempts", async () => {
  const { advice, policy, db } = await core();
  const nine = [];
  for (let i = 0; i < 9; i++) nine.push(await seedAttempt({ label: `nine-${i}`, verdict: "kept", createdAt: t++ }));
  const stillNone = advice.keepRateEvidenceFor({ mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 1, characterId: CHAR });
  assert.equal(stillNone.state.known, true);
  assert.equal(stillNone.evidence!.basis, "none");
  assert.equal(stillNone.evidence!.reviewedCount, 9);
  assert.equal(stillNone.evidence!.measuredRate, null);

  await seedAttempt({ label: "tenth", verdict: "killed", createdAt: t++ });
  const measured = advice.keepRateEvidenceFor({ mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 1, characterId: CHAR });
  assert.equal(measured.evidence!.basis, "measured");
  assert.equal(measured.evidence!.reviewedCount, 10);
  assert.equal(measured.evidence!.keptCount, 9);
  assert.equal(measured.evidence!.measuredRate, 0.9);

  // Fill beyond the 20-attempt window: oldest attempts drop out deterministically.
  for (let i = 0; i < 10; i++) await seedAttempt({ label: `extra-killed-${i}`, verdict: "killed", createdAt: t++ });
  const window = advice.keepRateEvidenceFor({ mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 1, characterId: CHAR });
  assert.equal(window.evidence!.reviewedCount, policy.KEEP_RATE_WINDOW);
  assert.equal(window.evidence!.windowJobIds.length, 20);
  assert.equal(window.evidence!.keptCount, 9);
  // 20 attempts in the window: 9 kept + 11 killed from the last twenty.
  assert.equal(window.evidence!.measuredRate, 0.45);

  // Unknown identity never pools other shots/characters.
  const unknown = advice.keepRateEvidenceFor({ mode: null, motionPresetId: null, motionPresetVersion: null, characterId: null });
  assert.equal(unknown.evidence, null);
  assert.equal(unknown.state.known, false);
  assert.match(unknown.state.reason!, /no measured keep rate is pooled/i);

  // Scope isolation: a different character or preset version yields no evidence here.
  const other = advice.keepRateEvidenceFor({ mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 2, characterId: CHAR });
  assert.equal(other.evidence!.basis, "none");
  const otherChar = advice.keepRateEvidenceFor({ mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 1, characterId: "char_other" });
  assert.equal(otherChar.evidence!.basis, "none");

  // Unreviewed, regeneration and voice attempts are excluded, while rerolls stay eligible.
  await seedAttempt({ label: "unreviewed", verdict: null, createdAt: t++ });
  await seedAttempt({ label: "regen", verdict: "kept", createdAt: t++, kind: "h3_upscale", operation: "regenerate" });
  await seedAttempt({ label: "reroll", verdict: "kept", createdAt: t++, operation: "reroll" });
  const after = advice.keepRateEvidenceFor({ mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 1, characterId: CHAR });
  assert.equal(after.evidence!.reviewedCount, 20);
  const rows = db.getDb().prepare("SELECT 1").get();
  assert.ok(rows, "db alive");
  assert.ok(after.evidence!.exclusions.byReason.unreviewed >= 1);
  assert.ok(after.evidence!.exclusions.byReason.not_original_video_kind >= 1);
  assert.ok(after.evidence!.windowJobIds.length === 20);
});

test("superseded previews count only through their final kept descendant, never automatically", async () => {
  const { advice, jobs, db } = await core();
  const preset = "supersede-test";
  const keptParent = await seedAttempt({ label: "sup-kept", verdict: "superseded", createdAt: t++, preset });
  const keptChild = jobs.createJob({
    provider: "minimax",
    kind: "h3_upscale",
    lane: "generate",
    label: "2k kept",
    params: {},
    estimate: { provider: "minimax", totalUsd: 0.5, lines: [], units: { kind: "seconds", value: 10 }, notes: [] },
    parentId: keptParent,
    source: "dashboard",
  });
  db.getDb().prepare("UPDATE jobs SET status='succeeded', verdict='kept' WHERE id = ?").run(keptChild.id);

  const killedParent = await seedAttempt({ label: "sup-killed", verdict: "superseded", createdAt: t++, preset });
  const killedChild = jobs.createJob({
    provider: "minimax",
    kind: "h3_upscale",
    lane: "generate",
    label: "2k killed",
    params: {},
    estimate: { provider: "minimax", totalUsd: 0.5, lines: [], units: { kind: "seconds", value: 10 }, notes: [] },
    parentId: killedParent,
    source: "dashboard",
  });
  db.getDb().prepare("UPDATE jobs SET status='succeeded', verdict='killed' WHERE id = ?").run(killedChild.id);

  const unresolvedParent = await seedAttempt({ label: "sup-open", verdict: "superseded", createdAt: t++, preset });
  const unresolvedChild = jobs.createJob({
    provider: "minimax",
    kind: "h3_upscale",
    lane: "generate",
    label: "2k open",
    params: {},
    estimate: { provider: "minimax", totalUsd: 0.5, lines: [], units: { kind: "seconds", value: 10 }, notes: [] },
    parentId: unresolvedParent,
    source: "dashboard",
  });
  db.getDb().prepare("UPDATE jobs SET status='succeeded', verdict=NULL WHERE id = ?").run(unresolvedChild.id);

  const evidence = advice.keepRateEvidenceFor({ mode: "ref2va", motionPresetId: preset, motionPresetVersion: 1, characterId: CHAR }).evidence!;
  // Only two superseded previews resolve (kept → kept, killed → miss); the open one is excluded.
  assert.equal(evidence.reviewedCount, 2);
  assert.equal(evidence.keptCount, 1);
  assert.equal(evidence.basis, "none", "still fewer than ten reviewed");
  assert.equal(evidence.exclusions.byReason.unresolved_superseded, 1);
});

test("an assumed rate overrides measured evidence and is labelled assumed", async () => {
  const { advice, h3plan, prov } = await core();
  const alternatives = h3plan.h3CostAlternatives([{ segmentIndex: 0, outputSeconds: 10, imageCount: 3, originalInputVideoClipsSeconds: [] }], {
    rateSnapshot: prov.MINIMAX_H3_RATE_V1,
  });
  const identity = { mode: "ref2va", motionPresetId: PRESET, motionPresetVersion: 1, characterId: CHAR };
  const assumed = await advice.buildResolutionAdvice(
    { alternatives, identity, operator: { target: "2K", explicitSelection: null, assumedKeepRate: 0.25 } },
  )!;
  assert.equal(assumed.keepRate.basis, "assumed");
  assert.equal(assumed.keepRate.rate, 0.25);
  assert.match(assumed.keepRate.label, /assumed/i);
  assert.equal(assumed.recommendation, "preview768");
  assert.equal(assumed.keepRate.measured, false);
});

// ---------------------------------------------------------------- service/HTTP integration

test("raw estimate advice uses the I07B amounts and never spends or changes caps", async () => {
  const { settings, svc } = await core();
  const input = { prompt: "Advice take.", mode: "t2va", aspect: "16:9", duration: 10, targetResolution: "2K", assumedKeepRate: 0.5 };
  let fetches = 0;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetches++;
    throw new Error("no provider traffic allowed for advice");
  }) as typeof fetch;
  try {
    const budgetBefore = settings.getSettings().budget;
    const on = await svc.estimateGenerate(input as any);
    assert.equal(on.estimate.totalUsd, 0.8);
    assert.ok(on.costAlternatives.preview768.totalMicroUsd === 800_000);
    assert.ok(on.resolutionAdvice);
    assert.equal(on.resolutionAdvice!.enabled, true);
    assert.equal(on.resolutionAdvice!.target, "2K");
    assert.equal(on.resolutionAdvice!.operator.assumedKeepRate, 0.5);
    assert.equal(on.resolutionAdvice!.amounts.preview768MicroUsd, 800_000);
    assert.equal(on.resolutionAdvice!.amounts.direct2KMicroUsd, 1_300_000);
    assert.equal(on.resolutionAdvice!.amounts.regenerationMicroUsd, 500_000);
    assert.equal(on.resolutionAdvice!.identity.known, false, "raw custom shots have no keep-rate identity");
    assert.equal(on.resolutionAdvice!.recommendationOnly, true);
    assert.equal(on.resolutionAdvice!.regeneration.automaticPaidOperation, false);
    assert.deepEqual(settings.getSettings().budget, budgetBefore, "advice never changes a cap");
    assert.equal(fetches, 0, "advice made no provider call");
  } finally {
    globalThis.fetch = real;
  }
});

test("raw QUOTE_STALE is a 409 with the current estimate and creates nothing; the UI must re-review", async () => {
  const { svc, db, admission, secrets } = await core();
  secrets.setKey("minimax", "mm-resolution-test-key");
  secrets.setKey("elevenlabs", "el-resolution-test-key");
  const input = { prompt: "Stale advice quote.", mode: "t2va", aspect: "16:9", duration: 5 };
  const est = await svc.estimateGenerate(input as any);
  // Tamper with the reviewed price: the guard must reject it before any provider work.
  const row = db.getDb().prepare("SELECT estimate_json FROM job_quotes WHERE id = ?").get(est.quote.quoteId) as { estimate_json: string };
  const tampered = JSON.parse(row.estimate_json);
  tampered.totalUsd = 0.01;
  db.getDb().prepare("UPDATE job_quotes SET estimate_json = ? WHERE id = ?").run(JSON.stringify(tampered), est.quote.quoteId);
  const jobsBefore = (db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as { n: number }).n;
  await assert.rejects(
    svc.submitGenerate(input as any, { source: "dashboard" }, { quoteId: est.quote.quoteId, idempotencyKey: "stale-advice-1" }),
    (e: any) => {
      assert.equal(e instanceof admission.AdmissionError, true);
      assert.equal(e.code, "QUOTE_STALE");
      // The caller receives the current accepted price for a fresh review, not a silent submit.
      assert.equal((e.details as any).currentEstimate.totalUsd, 0.4);
      return true;
    },
  );
  assert.equal((db.getDb().prepare("SELECT COUNT(*) n FROM jobs").get() as { n: number }).n, jobsBefore, "no job created");
});
