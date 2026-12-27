// I01 contract tests (higgsfield build spec §5): canonical semantic hashing, immutable
// manifests, micro-USD, rate snapshots, resolveLookSnapshot with locked-look fixtures, record
// read/write helpers. Mocked/isolated: no network,
// no provider calls, isolated temp data dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-prov-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

// Imported only after the data dir env is in place.
const dbmod = await import("../src/core/db.js");
const manifestMod = await import("../src/core/submission-manifest.js");
const prov = await import("../src/core/provenance.js");
const jobsMod = await import("../src/core/jobs.js");

const sha = (n: number): string => n.toString(16).padStart(64, "0");
const now = Date.now();

// ---------------------------------------------------------------- fixtures

const CHAR_ID = "pr_prov_chet";
const LOOK_ID = "look_prov_default";

let seeded = false;
function seedCharacter(): void {
  if (seeded) return;
  seeded = true;
  dbmod.getDb()
    .prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, created_at, updated_at) VALUES (?, 'Chet Weights', 'anchor', '0SpgpJ4D3MpHCiWdyTg3', 'Matthew Schmitz', ?, ?)")
    .run(CHAR_ID, now, now);
  prov.insertCharacterLook({
    id: LOOK_ID,
    characterId: CHAR_ID,
    lookKey: "default",
    revision: 1,
    displayName: "Default On-Air",
    state: "locked",
    orderedAssets: [1, 2, 3].map((i) => ({ assetSha256: sha(i), displayName: `ref-${i}`, ordinal: i, viewKind: i === 1 ? "front_portrait" : undefined })),
    continuityNotes: "Preserve the felt-cutout look.",
    visualLook: "flat studio illustration",
    voiceConfig: { voiceId: null, settingsByModel: { eleven_v4: { stability: 0.5 } } },
    lockedAt: now,
  });
}
seedCharacter();

function lookSnapshotFixture() {
  return manifestMod.resolveLookSnapshot({ lookRevisionId: LOOK_ID });
}

function manifestFixture(overrides: Partial<manifestMod.SubmissionManifest> = {}): manifestMod.SubmissionManifest {
  const look = lookSnapshotFixture();
  return {
    manifestVersion: 1,
    compiler: { version: "h3studio-template-v1", motionPreset: { id: "locked-presenter", version: 1 } },
    provider: "minimax",
    model: "MiniMax-H3",
    mode: "ref2va",
    finalPrompt: '10s, 9:16. Medium close-up of Chet Weights.\nLine: "Good evening."',
    request: { durationS: 10, ratio: "9:16", resolution: "768P" },
    character: { id: CHAR_ID, displayName: "Chet Weights" },
    look,
    media: [
      { kind: "image", role: "reference_image", ordinal: 1, sha256: sha(1), relativePath: `assets/${sha(1)}/01-front.png`, bytes: 1048576, probe: { width: 768, height: 1344 } },
      { kind: "image", role: "reference_image", ordinal: 2, sha256: sha(2), relativePath: `assets/${sha(2)}/02-left.png`, bytes: 1048577, probe: null },
    ],
    voice: { jobId: "el_prov_voice1", script: "Good evening.", modelId: "eleven_v4", settings: { stability: 0.5 }, inputCharacters: 15, audio: { sha256: sha(9), relativePath: "jobs/el_prov_voice1/voice.mp3", bytes: 150000, durationS: 8.64, originalDurationS: null } },
    recast: null,
    delivery: { soundtrack: "h3", trimRecipe: null, stitchRecipe: null },
    outputs: null,
    ...overrides,
  };
}

function estimateFixture() {
  return { provider: "minimax" as const, totalUsd: 0.8, lines: [], units: { kind: "seconds" as const, value: 10 }, notes: [] };
}

function seedJob(label: string): jobsMod.Job {
  return jobsMod.createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label, params: { prompt: "x" }, estimate: estimateFixture(), source: "dashboard" });
}

// ---------------------------------------------------------------- canonical hashing

test("canonical JSON sorts object keys, preserves array order and exact prompt bytes", () => {
  const a = manifestMod.canonicalJson({ b: 1, a: { d: 2, c: 3 } });
  const b = manifestMod.canonicalJson({ a: { c: 3, d: 2 }, b: 1 });
  assert.equal(a, b, "key order does not matter");
  assert.equal(a, '{"a":{"c":3,"d":2},"b":1}');
  assert.notEqual(manifestMod.canonicalJson(["x", "y"]), manifestMod.canonicalJson(["y", "x"]), "array order matters");
  const m = manifestFixture();
  const round = JSON.parse(manifestMod.canonicalJson(m));
  assert.equal(round.finalPrompt, m.finalPrompt, "exact prompt text (quotes, newline) survives canonicalization");
  assert.deepEqual(round.media.map((x: any) => x.ordinal), [1, 2]);
});

test("semantic hash is stable across runs and ignores key insertion order", () => {
  seedCharacter();
  const m = manifestFixture();
  assert.equal(manifestMod.semanticSha256(m), manifestMod.semanticSha256(manifestFixture()));
  const reshaped = { ...manifestFixture(), request: { ratio: "9:16", resolution: "768P", durationS: 10 } };
  assert.equal(manifestMod.semanticSha256(m), manifestMod.semanticSha256(reshaped));
});

test("semantic hash ignores rotating upload IDs/timestamps but changes with real content changes", () => {
  const m = manifestFixture();
  const uploadsToday = [{ role: "reference_image" as const, ordinal: 1, provider: "minimax" as const, providerFileId: "424010985738629123", uploadedAt: now }];
  const uploadsRekeyed = [{ role: "reference_image" as const, ordinal: 1, provider: "minimax" as const, providerFileId: "999999999999999999", uploadedAt: now + 86_400_000 }];
  const r1 = manifestMod.persistedSubmission(m, uploadsToday);
  const r2 = manifestMod.persistedSubmission(m, uploadsRekeyed);
  assert.equal(manifestMod.manifestSha256(r1.manifest), manifestMod.manifestSha256(r2.manifest), "rotating upload identity never enters the semantic hash");

  assert.notEqual(
    manifestMod.manifestSha256(manifestFixture({ finalPrompt: "11s, 9:16. Different prompt." })),
    manifestMod.manifestSha256(m),
    "prompt change changes the hash",
  );
  assert.notEqual(
    manifestMod.manifestSha256(manifestFixture({ media: [manifestFixture().media[1], manifestFixture().media[0]] })),
    manifestMod.manifestSha256(m),
    "media order change changes the hash",
  );
  const otherContent = manifestFixture();
  otherContent.media[0].sha256 = sha(42);
  assert.notEqual(manifestMod.manifestSha256(otherContent), manifestMod.manifestSha256(m), "media content change changes the hash");
  assert.notEqual(
    manifestMod.manifestSha256(manifestFixture({ request: { durationS: 15, ratio: "9:16", resolution: "768P" } })),
    manifestMod.manifestSha256(m),
    "duration change changes the hash",
  );
});

test("finalizeManifest rejects invalid manifests: non-contiguous ordinals and embedded rotating fields", () => {
  assert.deepEqual(manifestMod.manifestViolations(manifestFixture()), []);
  const gap = manifestFixture({ media: [
    { kind: "image", role: "reference_image", ordinal: 1, sha256: sha(1), relativePath: "a", bytes: 10, probe: null },
    { kind: "image", role: "reference_image", ordinal: 3, sha256: sha(2), relativePath: "b", bytes: 10, probe: null },
  ] });
  assert.ok(manifestMod.manifestViolations(gap).some((v) => /contiguous/.test(v)));
  const leaky = manifestFixture() as any;
  leaky.media[0].providerFileId = "424010985738629123";
  assert.ok(manifestMod.manifestViolations(leaky).some((v) => /rotating/.test(v)));
  assert.throws(() => manifestMod.finalizeManifest(gap), /Invalid submission manifest/);
  const { manifest, manifestSha256 } = manifestMod.finalizeManifest(manifestFixture());
  assert.match(manifestSha256, /^[0-9a-f]{64}$/);
  assert.ok(Object.isFrozen(manifest) && Object.isFrozen(manifest.media), "finalized manifest is deeply frozen");
  assert.throws(() => (manifest.media as any).push({}), TypeError);
});

// ---------------------------------------------------------------- micro-USD and rate snapshots

test("micro-USD contracts: exact integer conversions and rejection of invalid money", () => {
  assert.equal(prov.usdToMicroUsd(0.08), 80_000);
  assert.equal(prov.usdToMicroUsd(0.13), 130_000);
  assert.equal(prov.usdToMicroUsd(2.6), 2_600_000);
  assert.equal(prov.usdToMicroUsd(0.072), 72_000);
  assert.equal(prov.usdToMicroUsd(0.036), 36_000);
  assert.equal(prov.legacyUsdToMicroUsd(0.01008), 10_080, "legacy REAL reads convert without touching the stored row");
  assert.equal(prov.microUsdToUsd(80_000), 0.08);
  assert.equal(prov.microUsdToUsd(10_080), 0.01008);
  assert.throws(() => prov.usdToMicroUsd(-0.01), /nonnegative/);
  assert.throws(() => prov.usdToMicroUsd(Number.NaN), /nonnegative/);
  assert.throws(() => prov.assertMicroUsd(1.5), /safe integer/);
  assert.throws(() => prov.assertMicroUsd(-1), /safe integer/);
});

test("seeded rate snapshots match the checked §8.1 list rates exactly", () => {
  const mm = prov.MINIMAX_H3_RATE_V1;
  assert.equal(mm.version, "minimax-h3-base-2026-10-24");
  assert.equal(prov.microUsdToUsd(mm.rates.outputPerSecondMicroUsd["768P"]), 0.08);
  assert.equal(prov.microUsdToUsd(mm.rates.outputPerSecondMicroUsd["2K"]), 0.13);
  assert.equal(prov.microUsdToUsd(mm.rates.inputVideoPerSecondMicroUsd["768P"]), 0.08);
  assert.equal(prov.microUsdToUsd(mm.rates.inputVideoPerSecondMicroUsd["2K"]), 0.13);
  assert.equal(mm.rates.freeReferenceImages, 5);
  assert.equal(prov.microUsdToUsd(mm.rates.extraReferenceImageMicroUsd), 0.04);
  assert.equal(prov.microUsdToUsd(mm.rates.regeneration.outputPerSecondMicroUsd), 0.05);
  assert.equal(prov.microUsdToUsd(mm.rates.regeneration.inputVideoPerSecondMicroUsd), 0.05);
  assert.equal(prov.microUsdToUsd(mm.rates.regeneration.extraReferenceImageMicroUsd), 0.025);
  assert.equal(mm.rates.audioReferenceMicroUsd, 0);
  assert.equal(mm.sourceUrl, "https://platform.minimax.io/docs/pricing/overview");

  const el = prov.ELEVENLABS_RATE_V1;
  assert.equal(el.version, "elevenlabs-api-list-2026-10-24");
  for (const m of ["eleven_v4", "eleven_multilingual_v2", "eleven_v3"]) assert.equal(prov.microUsdToUsd(el.per1kCharsMicroUsdByModel[m]), 0.08, `${m} $0.08/1k`);
  for (const m of ["eleven_flash_v2_5", "eleven_flash_v2"]) assert.equal(prov.microUsdToUsd(el.per1kCharsMicroUsdByModel[m]), 0.04, `${m} $0.04/1k`);
});

// ---------------------------------------------------------------- resolveLookSnapshot boundary

test("resolveLookSnapshot accepts only locked looks from real revisions — no drafts, no virtual IDs", () => {
  seedCharacter();
  const snap = manifestMod.resolveLookSnapshot({ lookRevisionId: LOOK_ID });
  assert.equal(snap.lookRevisionId, LOOK_ID);
  assert.equal(snap.characterId, CHAR_ID);
  assert.equal(snap.characterDisplayName, "Chet Weights");
  assert.deepEqual(snap.assets.map((a) => a.ordinal), [1, 2, 3]);
  assert.deepEqual(snap.assets.map((a) => a.assetSha256), [sha(1), sha(2), sha(3)]);
  assert.equal(snap.voiceConfig?.settingsByModel.eleven_v4?.stability, 0.5);
  assert.ok(Object.isFrozen(snap) && Object.isFrozen(snap.assets), "snapshot is frozen");
  assert.throws(() => (snap.assets as any).push({}), TypeError);

  const draft = prov.insertCharacterLook({ characterId: CHAR_ID, lookKey: "alt", revision: 1, displayName: "Alt draft", state: "draft", orderedAssets: [{ assetSha256: sha(7), displayName: "x", ordinal: 1 }] });
  assert.equal(draft.state, "draft");
  assert.throws(() => manifestMod.resolveLookSnapshot({ lookRevisionId: draft.id }), (e: any) => e.code === "LOOK_NOT_LOCKED");
  assert.throws(() => manifestMod.resolveLookSnapshot({ lookRevisionId: "look_does_not_exist" }), (e: any) => e.code === "LOOK_NOT_FOUND");
  assert.throws(() => manifestMod.resolveLookSnapshot({}), (e: any) => e.code === "LOOK_NOT_FOUND", "template submissions require a look");
  assert.throws(() => manifestMod.resolveLookSnapshot({ characterId: "pr_missing" }), (e: any) => e.code === "CHARACTER_NOT_FOUND");

  // default-look resolution: absent until migrated, then only if locked
  assert.throws(() => manifestMod.resolveLookSnapshot({ characterId: CHAR_ID }), (e: any) => e.code === "NO_DEFAULT_LOOK");
  dbmod.getDb().prepare("UPDATE presets SET default_look_id = ? WHERE id = ?").run(LOOK_ID, CHAR_ID);
  assert.equal(manifestMod.resolveLookSnapshot({ characterId: CHAR_ID }).lookRevisionId, LOOK_ID);

  // archived look/character are hidden from new submissions but rows remain
  const archived = prov.insertCharacterLook({ characterId: CHAR_ID, lookKey: "old", revision: 1, displayName: "Old", state: "archived", orderedAssets: [], lockedAt: now });
  assert.throws(() => manifestMod.resolveLookSnapshot({ lookRevisionId: archived.id }), (e: any) => e.code === "LOOK_ARCHIVED");
  dbmod.getDb().prepare("UPDATE presets SET archived_at = ? WHERE id = ?").run(now, CHAR_ID);
  assert.throws(() => manifestMod.resolveLookSnapshot({ lookRevisionId: LOOK_ID }), (e: any) => e.code === "CHARACTER_ARCHIVED");
  dbmod.getDb().prepare("UPDATE presets SET archived_at = NULL, default_look_id = NULL WHERE id = ?").run(CHAR_ID);
});

test("locked looks must have contiguous unique reference indices", () => {
  seedCharacter();
  assert.throws(
    () =>
      prov.insertCharacterLook({
        characterId: CHAR_ID, lookKey: "broken", revision: 1, displayName: "Broken", state: "locked", lockedAt: now,
        orderedAssets: [
          { assetSha256: sha(1), displayName: "a", ordinal: 1 },
          { assetSha256: sha(1), displayName: "a copy", ordinal: 1 },
        ],
      }),
    /Invalid look assets/,
  );
});

// ---------------------------------------------------------------- provenance records

test("job provenance persists an immutable manifest whose hash survives restart", () => {
  seedCharacter();
  prov.insertMotionPreset({ id: "locked-presenter", version: 1, name: "Held presenter", description: "d", templateText: "body", defaults: {}, fieldSchema: {}, active: true });
  const job = seedJob("provenance job");
  const record = prov.createJobProvenance({
    jobId: job.id,
    compilerVersion: "h3studio-template-v1",
    motionPreset: { id: "locked-presenter", version: 1 },
    characterId: CHAR_ID,
    lookRevisionId: LOOK_ID,
    manifest: manifestFixture(),
    uploads: [{ role: "reference_image", ordinal: 1, provider: "minimax", providerFileId: "424010985738629123", uploadedAt: now }],
    rateSnapshot: prov.MINIMAX_H3_RATE_V1,
  });
  assert.equal(record.operation, "generate");
  assert.equal(record.rootJobId, job.id);
  assert.match(record.manifestSha256, /^[0-9a-f]{64}$/);
  assert.ok(prov.verifyManifestHash(job.id));

  const read = prov.getJobProvenance(job.id)!;
  assert.equal(read.manifestSha256, record.manifestSha256);
  assert.equal(read.manifest.manifest.finalPrompt, manifestFixture().finalPrompt);
  assert.equal(read.manifest.uploads[0].providerFileId, "424010985738629123", "upload bindings persisted separately, outside the hash");
  assert.equal(read.rateSnapshot.version, "minimax-h3-base-2026-10-24");
  assert.deepEqual(read.rateSnapshot.rates.outputPerSecondMicroUsd, { "768P": 80_000, "2K": 130_000 });

  assert.throws(() => prov.createJobProvenance({ jobId: job.id, compilerVersion: "x", manifest: manifestFixture(), rateSnapshot: prov.MINIMAX_H3_RATE_V1 }), /UNIQUE/, "provenance is immutable — no second row per job");

  dbmod.closeDb();
  dbmod.getDb();
  assert.equal(prov.verifyManifestHash(job.id), true, "hash still verifies after restart");
  assert.equal(prov.getJobProvenance(job.id)!.manifestSha256, record.manifestSha256);
});

test("root ancestry follows parent_id and rejects cycles instead of looping", () => {
  seedCharacter();
  const parent = seedJob("parent");
  const child = jobsMod.createJob({ provider: "minimax", kind: "h3_upscale", lane: "generate", label: "child", params: {}, estimate: estimateFixture(), parentId: parent.id, source: "dashboard" });
  assert.equal(prov.rootJobOf(child.id), parent.id);
  assert.equal(prov.createJobProvenance({ jobId: child.id, compilerVersion: "v", manifest: manifestFixture(), rateSnapshot: prov.MINIMAX_H3_RATE_V1 }).rootJobId, parent.id);
  dbmod.getDb().prepare("UPDATE jobs SET parent_id = ? WHERE id = ?").run(child.id, parent.id);
  assert.throws(() => prov.rootJobOf(child.id), /cycle/);
  dbmod.getDb().prepare("UPDATE jobs SET parent_id = NULL WHERE id = ?").run(parent.id);
});

// ---------------------------------------------------------------- submission operations + quotes

test("submission operations: same key + same hash returns the operation; different hash conflicts", () => {
  const a = prov.bindSubmissionOperation({ id: "client-key-1", requestHash: "h1", kind: "generate" });
  assert.equal(a.created, true);
  const again = prov.bindSubmissionOperation({ id: "client-key-1", requestHash: "h1", kind: "generate" });
  assert.equal(again.created, false);
  assert.equal(again.record.id, a.record.id);
  assert.throws(() => prov.bindSubmissionOperation({ id: "client-key-1", requestHash: "different", kind: "generate" }), prov.IdempotencyConflictError);

  const job = seedJob("op job");
  prov.attachSubmissionOperationJob("client-key-1", job.id);
  assert.equal(prov.getSubmissionOperation("client-key-1")!.jobId, job.id);
  assert.equal(prov.bindSubmissionOperation({ id: "client-key-1", requestHash: "h1", kind: "generate" }).record.jobId, job.id);

  const regen = prov.bindSubmissionOperation({ id: "up-key-1", requestHash: "r1", kind: "regenerate", parentJobId: job.id });
  assert.equal(regen.record.releasedAt, null);
  assert.equal(prov.getActiveRegenerationForParent(job.id)!.id, "up-key-1");
  assert.throws(() => prov.bindSubmissionOperation({ id: "up-key-2", requestHash: "r2", kind: "regenerate", parentJobId: job.id }), /UNIQUE/, "duplicate upgrade blocked at the DB level");
  prov.releaseSubmissionOperation("up-key-1", "rejected before acceptance");
  assert.equal(prov.getActiveRegenerationForParent(job.id), null);
  assert.equal(prov.bindSubmissionOperation({ id: "up-key-2", requestHash: "r2", kind: "regenerate", parentJobId: job.id }).created, true, "explicit retry allowed after a definitive rejection");
  const releasedRec = prov.getSubmissionOperation("up-key-1")!;
  assert.ok(releasedRec.releasedAt);
  assert.equal(releasedRec.releasedReason, "rejected before acceptance");
});

test("job quotes persist snapshots and expire into re-estimation, never into reservations", () => {
  const q = prov.createJobQuote({ requestHash: "rq1", manifestHash: sha(1), rateSnapshot: prov.MINIMAX_H3_RATE_V1, estimate: estimateFixture() });
  assert.match(q.id, /^quote_/);
  assert.ok(q.expiresAt > Date.now());
  const fresh = prov.getFreshJobQuote(q.id)!;
  assert.equal(fresh.manifestHash, sha(1));
  assert.equal(fresh.rateSnapshot.version, "minimax-h3-base-2026-10-24");
  assert.equal(fresh.estimate.totalUsd, 0.8);

  const expired = prov.createJobQuote({ requestHash: "rq2", manifestHash: sha(2), rateSnapshot: prov.ELEVENLABS_RATE_V1, estimate: { ...estimateFixture(), provider: "elevenlabs" }, ttlMs: -1 });
  assert.equal(prov.getJobQuote(expired.id)!.id, expired.id, "expired quotes stay readable");
  assert.equal(prov.getFreshJobQuote(expired.id), null, "expired quotes are not accepted at admission");
  assert.equal(prov.quoteIsFresh(expired, expired.expiresAt + 1), false);
});

// ---------------------------------------------------------------- reservations + task costs

test("budget reservations hold nonnegative micro-USD and release only on resolution", () => {
  const job = seedJob("reserved job");
  const r = prov.createBudgetReservation({ jobId: job.id, quoteMicroUsd: prov.usdToMicroUsd(0.8), inputCharacters: 0, reason: "I01 test" });
  assert.equal(r.remainingMicroUsd, 800_000);
  const totals = prov.openReservationTotals();
  assert.equal(totals.minimaxMicroUsd, 800_000);
  assert.equal(totals.openCount, 1);

  prov.adjustBudgetReservation(job.id, { remainingMicroUsd: prov.usdToMicroUsd(0.3) });
  assert.equal(prov.getBudgetReservation(job.id)!.remainingMicroUsd, 300_000);
  assert.throws(() => prov.adjustBudgetReservation(job.id, { remainingMicroUsd: -1 }), /safe integer/);

  prov.releaseBudgetReservation(job.id, "operation resolved");
  assert.equal(prov.getBudgetReservation(job.id)!.state, "released");
  assert.equal(prov.openReservationTotals().minimaxMicroUsd, 0);
  assert.throws(() => prov.createBudgetReservation({ jobId: "h3_missing", quoteMicroUsd: 1 }), /FOREIGN KEY/);
});

test("provider task costs persist attempts before dispatch and advance without deletion", () => {
  const job = seedJob("task cost job");
  const first = prov.recordProviderTaskCost({ jobId: job.id, segmentIndex: 1, attemptIndex: 1, operation: "generate", state: "prepared", inputManifestSha256: sha(1) });
  assert.equal(first.state, "prepared");
  assert.equal(first.evidence, "unknown");
  prov.advanceProviderTaskCost(job.id, 1, 1, { state: "accepted", providerTaskId: "task_xyz", submittedAt: Date.now() });
  prov.advanceProviderTaskCost(job.id, 1, 1, { state: "terminal", reportedUsage: { output_seconds: 10, input_seconds: 0, input_image_count: 2 }, calculatedMicroUsd: prov.usdToMicroUsd(0.8), evidence: "usage", reconciledAt: Date.now() });
  const costs = prov.getProviderTaskCosts(job.id);
  assert.equal(costs.length, 1, "one row per attempt, never duplicated or deleted");
  assert.equal(costs[0].state, "terminal");
  assert.equal(costs[0].calculatedMicroUsd, 800_000);
  assert.deepEqual(costs[0].reportedUsage, { output_seconds: 10, input_seconds: 0, input_image_count: 2 });
  assert.equal(costs[0].providerTaskId, "task_xyz");
  assert.throws(() => prov.recordProviderTaskCost({ jobId: job.id, segmentIndex: 1, attemptIndex: 1, operation: "generate", state: "prepared" }), /UNIQUE/);
  prov.recordProviderTaskCost({ jobId: job.id, segmentIndex: 2, attemptIndex: 1, operation: "generate", state: "prepared" }); // second segment coexists
  assert.equal(prov.getProviderTaskCosts(job.id).length, 2);
});

// ---------------------------------------------------------------- schema gate for this suite's fresh DB

test("this suite's fresh DB includes the cast look index table", () => {
  const table = dbmod.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_cast_looks'").get();
  assert.ok(table);
});
