// §8.2 resolution recommendation and keep-rate evidence tests. The policy is pure: every quote
// amount below is synthetic integer micro-USD supplied directly (I07 owns pricing), and no
// database, provider, network, clock or randomness is used. The three worked quote triples are
// the §8.2 examples converted to micro-USD at $0.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASE_H3_MODEL,
  FORECAST_KEEP_RATES,
  KEEP_RATE_WINDOW,
  MIN_REVIEWED_ATTEMPTS,
  RESOLUTION_POLICY_VERSION,
  ResolutionPolicyError,
  measureKeepRate,
  recommendResolution,
  validateResolutionQuoteBundle,
  type FinishingAvailability,
  type KeepRateEvidence,
  type KeepRateScope,
  type PolicyQuote,
  type ResolutionChoice,
  type ResolutionQuoteBundle,
  type ReviewedVideoAttempt,
} from "../src/core/resolution-policy.js";

const USD = 1_000_000;
const RATE_VERSION = "minimax-h3-base-2026-10-24";
const CONTEXT = "mode=ref2va|duration=10|preset=locked-presenter@1|character=chet|shot=1";
const SCOPE: KeepRateScope = {
  mode: "ref2va",
  motionPresetId: "locked-presenter",
  motionPresetVersion: 1,
  characterId: "chet",
};

// Any accidental network call must fail this suite rather than escape.
let fetchCalls = 0;
globalThis.fetch = (async () => {
  fetchCalls += 1;
  throw new Error("network access attempted by the resolution-policy tests");
}) as typeof fetch;

function quote(microUsd: number, overrides: Partial<PolicyQuote> = {}): PolicyQuote {
  return { microUsd, rateVersion: RATE_VERSION, contextSignature: CONTEXT, ...overrides };
}

function bundle(
  preview: number,
  direct: number,
  regeneration: number,
  finishing: FinishingAvailability = { availability: "eligible" },
): ResolutionQuoteBundle {
  return {
    preview768: quote(preview),
    direct2K: quote(direct),
    regeneration: quote(regeneration),
    finishing,
  };
}

function expectPolicyError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof ResolutionPolicyError && error.code === code);
}

let attemptSequence = 0;
function attempt(overrides: Partial<ReviewedVideoAttempt> = {}): ReviewedVideoAttempt {
  attemptSequence += 1;
  return {
    jobId: `job_${String(attemptSequence).padStart(4, "0")}`,
    createdAt: 1_700_000_000_000 + attemptSequence,
    provider: "minimax",
    kind: "h3_generate",
    model: BASE_H3_MODEL,
    mode: "ref2va",
    operation: "generate",
    parentJobId: null,
    motionPreset: { id: "locked-presenter", version: 1 },
    characterId: "chet",
    status: "succeeded",
    verdict: "kept",
    ...overrides,
  };
}

function matchingHistory(total: number, kept: number): ReviewedVideoAttempt[] {
  return Array.from({ length: total }, (_, index) =>
    attempt({ jobId: `history_${String(index).padStart(4, "0")}`, verdict: index < kept ? "kept" : "killed" }),
  );
}

function measured(history: ReviewedVideoAttempt[]): KeepRateEvidence {
  return measureKeepRate(history, SCOPE);
}

// ---------------------------------------------------------------- §8.2 worked examples

test("10 s, <=5 refs, no input: quote-derived threshold is 1.0 and 100% keep ties to Direct 2K", () => {
  const quotes = bundle(0.8 * USD, 1.3 * USD, 0.5 * USD);
  const at99 = recommendResolution({ quotes, target: "2K", assumedKeepRate: 0.99 });

  assert.equal(at99.policy, RESOLUTION_POLICY_VERSION);
  assert.equal(at99.target, "2K");
  assert.equal(at99.keepRate.basis, "assumed");
  assert.equal(at99.keepRate.rate, 0.99);
  assert.equal(at99.keepRate.sampleSize, null);
  assert.equal(at99.keepRate.measured, false);
  assert.equal(at99.breakEven.kind, "finite");
  assert.equal(at99.breakEven.exactFraction?.numerator, "1");
  assert.equal(at99.breakEven.exactFraction?.denominator, "1");
  assert.equal(at99.breakEven.keepRate, 1);
  assert.equal(at99.expectation.previewMicroUsd, 1_295_000);
  assert.equal(at99.expectation.directMicroUsd, 1_300_000);
  assert.equal(at99.expectation.previewStrictlyCheaper, true);
  assert.equal(at99.expectation.tie, false);
  assert.equal(at99.recommendation, "preview768");

  const at100 = recommendResolution({ quotes, target: "2K", assumedKeepRate: 1 });
  assert.equal(at100.expectation.previewMicroUsd, 1_300_000);
  assert.equal(at100.expectation.previewStrictlyCheaper, false);
  assert.equal(at100.expectation.tie, true);
  assert.equal(at100.recommendation, "direct2K");

  // The threshold came from these amounts: (1.30 - 0.80) / 0.50, not a hardcoded percentage.
  const changed = bundle(0.9 * USD, 1.3 * USD, 0.2 * USD);
  const changedResult = recommendResolution({ quotes: changed, target: "2K", assumedKeepRate: 0.5 });
  assert.equal(changedResult.breakEven.keepRate, 2);
  assert.equal(changedResult.breakEven.exactFraction?.numerator, "2");
  assert.equal(changedResult.recommendation, "preview768");
});

test("10 s recast with 10 s input (1.60/2.60/1.00) has the same p < 1 threshold", () => {
  const quotes = bundle(1.6 * USD, 2.6 * USD, 1.0 * USD);
  const result = recommendResolution({ quotes, target: "2K", assumedKeepRate: 0.999 });

  assert.equal(result.breakEven.exactFraction?.numerator, "1");
  assert.equal(result.breakEven.exactFraction?.denominator, "1");
  assert.equal(result.expectation.previewMicroUsd, 2_599_000);
  assert.equal(result.expectation.directMicroUsd, 2_600_000);
  assert.equal(result.recommendation, "preview768");
});

test("nine-image no-input (0.96/1.46/0.60): threshold 5/6; exact measured tie recommends Direct 2K", () => {
  const quotes = bundle(0.96 * USD, 1.46 * USD, 0.6 * USD);
  const below = recommendResolution({ quotes, target: "2K", assumedKeepRate: 0.8 });
  assert.equal(below.breakEven.kind, "finite");
  assert.equal(below.breakEven.exactFraction?.numerator, "5");
  assert.equal(below.breakEven.exactFraction?.denominator, "6");
  assert.equal(below.expectation.previewMicroUsd, 1_440_000);
  assert.equal(below.expectation.directMicroUsd, 1_460_000);
  assert.equal(below.recommendation, "preview768");

  // 10 kept of 12 reviewed is exactly 5/6, so exact arithmetic sees a tie, not floating noise.
  const observed = measured(matchingHistory(12, 10));
  assert.equal(observed.basis, "measured");
  assert.equal(observed.measuredFraction?.numerator, "5");
  assert.equal(observed.measuredFraction?.denominator, "6");
  const atTie = recommendResolution({ quotes, target: "2K", observedKeepRate: observed });
  assert.equal(atTie.keepRate.basis, "measured");
  assert.equal(atTie.expectation.previewMicroUsd, 1_460_000);
  assert.equal(atTie.expectation.tie, true);
  assert.equal(atTie.recommendation, "direct2K");
});

test("nine-image plus 10 s input (1.76/2.76/1.10): threshold 10/11", () => {
  const quotes = bundle(1.76 * USD, 2.76 * USD, 1.1 * USD);
  const below = recommendResolution({ quotes, target: "2K", assumedKeepRate: 0.9 });
  const above = recommendResolution({ quotes, target: "2K", assumedKeepRate: 0.92 });

  assert.equal(below.breakEven.exactFraction?.numerator, "10");
  assert.equal(below.breakEven.exactFraction?.denominator, "11");
  assert.equal(below.expectation.previewMicroUsd, 2_750_000);
  assert.equal(below.expectation.directMicroUsd, 2_760_000);
  assert.equal(below.recommendation, "preview768");

  assert.equal(above.expectation.previewMicroUsd, 2_772_000);
  assert.equal(above.recommendation, "direct2K");
});

// ---------------------------------------------------------------- safe strategy forecasting

test("equal preview/direct quotes and zero-priced regeneration are handled deterministically", () => {
  const equal = recommendResolution({
    quotes: bundle(1.0 * USD, 1.0 * USD, 0.2 * USD),
    target: "2K",
    assumedKeepRate: 0.3,
  });
  assert.equal(equal.breakEven.kind, "finite");
  assert.equal(equal.breakEven.keepRate, 0);
  assert.equal(equal.breakEven.previewStrictlyCheaperBelow, false);
  assert.equal(equal.recommendation, "direct2K");
  assert.equal(equal.expectation.previewMicroUsd, 1_060_000);
  assert.equal(equal.expectation.previewStrictlyCheaper, false);

  const zeroRegen = recommendResolution({
    quotes: bundle(0.8 * USD, 1.3 * USD, 0),
    target: "2K",
    assumedKeepRate: 1,
  });
  assert.equal(zeroRegen.breakEven.kind, "preview_always_cheaper");
  assert.equal(zeroRegen.breakEven.keepRate, null);
  assert.equal(zeroRegen.expectation.previewMicroUsd, 800_000);
  assert.equal(zeroRegen.recommendation, "preview768");

  const zeroRegenTie = recommendResolution({
    quotes: bundle(1.0 * USD, 1.0 * USD, 0),
    target: "2K",
    assumedKeepRate: 0.5,
  });
  assert.equal(zeroRegenTie.breakEven.kind, "tie_at_zero_regeneration");
  assert.equal(zeroRegenTie.recommendation, "direct2K");

  // Unusual ordering: Direct 2K is cheaper before any finishing charge.
  const directCheaper = recommendResolution({
    quotes: bundle(1.5 * USD, 1.3 * USD, 0.2 * USD),
    target: "2K",
    assumedKeepRate: 0.1,
  });
  assert.equal(directCheaper.breakEven.exactFraction?.numerator, "-1");
  assert.equal(directCheaper.breakEven.exactFraction?.denominator, "1");
  assert.equal(directCheaper.breakEven.previewStrictlyCheaperBelow, false);
  assert.equal(directCheaper.recommendation, "direct2K");
});

test("unavailable finishing is explicit, recommends Direct 2K and never switches provider", () => {
  const quotes = bundle(0.8 * USD, 1.3 * USD, 0.5 * USD, {
    availability: "unavailable",
    reason: "no verified regeneration route for this take",
  });
  const result = recommendResolution({ quotes, target: "2K", assumedKeepRate: 0.1 });

  assert.equal(result.recommendation, "direct2K");
  assert.equal(result.selection, "direct2K");
  assert.equal(result.regeneration.availability, "unavailable");
  assert.equal(result.regeneration.reason, "no verified regeneration route for this take");
  assert.equal(result.regeneration.finishingIncluded, false);
  assert.equal(result.regeneration.finishingPriceAssumesEligiblePreview, false);
  assert.equal(result.regeneration.providerSwitch, false);
  assert.equal(result.regeneration.automaticPaidOperation, false);
  assert.equal(result.expectation.previewMicroUsd, null);
  assert.equal(result.breakEven.kind, "finishing_unavailable");
  assert.ok(result.assumptions.some((line) => /provider switch/i.test(line)));
  assert.ok(result.rationale.some((line) => /unavailable/i.test(line)));

  const explicitPreview = recommendResolution({
    quotes,
    target: "2K",
    assumedKeepRate: 0.1,
    explicitSelection: "preview768",
  });
  assert.equal(explicitPreview.recommendation, "direct2K");
  assert.equal(explicitPreview.explicitSelection, "preview768");
  assert.equal(explicitPreview.selection, "preview768");
  assert.equal(explicitPreview.explicit.isExplicit, true);
  assert.ok(explicitPreview.rationale.some((line) => /cannot reach 2K/.test(line)));
});

test("conditional finishing keeps the assumption conditional and allows a strictly cheaper preview", () => {
  const quotes = bundle(0.96 * USD, 1.46 * USD, 0.6 * USD, {
    availability: "conditional",
    reason: "source-task regeneration is whitelist-gated.",
  });
  const result = recommendResolution({ quotes, target: "2K", assumedKeepRate: 0.5 });

  assert.equal(result.regeneration.availability, "conditional");
  assert.equal(result.regeneration.finishingIncluded, true);
  assert.equal(result.regeneration.finishingPriceAssumesEligiblePreview, true);
  assert.equal(result.recommendation, "preview768");
  assert.ok(result.assumptions.some((line) => /Finishing price assumes an eligible 768P take/.test(line)));
  assert.ok(result.assumptions.some((line) => /conditional/i.test(line)));
});

// ---------------------------------------------------------------- target and explicit selection

test("target 768P includes no regeneration, recommends Preview and rejects Direct 2K", () => {
  const quotes = bundle(0.8 * USD, 1.3 * USD, 0.5 * USD);
  const result = recommendResolution({ quotes, target: "768P" });

  assert.equal(result.recommendation, "preview768");
  assert.equal(result.selection, "preview768");
  assert.equal(result.expectation.previewMicroUsd, 800_000);
  assert.equal(result.expectation.directMicroUsd, null);
  assert.equal(result.expectation.previewStrictlyCheaper, null);
  assert.equal(result.scenarios.length, 0);
  assert.equal(result.breakEven.kind, "not_applicable");
  assert.equal(result.regeneration.finishingIncluded, false);
  assert.ok(result.assumptions.some((line) => /no finishing charge/i.test(line)));

  expectPolicyError(
    () => recommendResolution({ quotes, target: "768P", explicitSelection: "direct2K" }),
    "CONTRADICTORY_TARGET_SELECTION",
  );

  const explicitPreview = recommendResolution({ quotes, target: "768P", explicitSelection: "preview768" });
  assert.equal(explicitPreview.selection, "preview768");
  assert.equal(explicitPreview.explicit.isExplicit, true);
});

test("explicit selection is preserved separately from the recommendation", () => {
  const quotes = bundle(0.96 * USD, 1.46 * USD, 0.6 * USD);
  const result = recommendResolution({
    quotes,
    target: "2K",
    assumedKeepRate: 0.95,
    explicitSelection: "preview768",
  });

  assert.equal(result.recommendation, "direct2K");
  assert.equal(result.explicitSelection, "preview768");
  assert.equal(result.selection, "preview768");
  assert.equal(result.explicit.choice, "preview768");
  assert.equal(result.explicit.effective, "preview768");
  assert.equal(result.explicit.isExplicit, true);
  assert.equal(result.selection, result.explicitSelection);
  assert.equal(result.recommendationOnly, true);
  assert.ok(result.rationale.some((line) => /preserved; no recommendation is applied automatically/.test(line)));

  const explicitDirect = recommendResolution({
    quotes,
    target: "2K",
    assumedKeepRate: 0.2,
    explicitSelection: "direct2K",
  });
  assert.equal(explicitDirect.recommendation, "preview768");
  assert.equal(explicitDirect.selection, "direct2K");
  assert.equal(explicitDirect.explicit.isExplicit, true);
});

// ---------------------------------------------------------------- invalid input

test("mixed rate versions, mixed contexts and invalid amounts are rejected", () => {
  const good = bundle(0.8 * USD, 1.3 * USD, 0.5 * USD);

  expectPolicyError(
    () =>
      recommendResolution({
        quotes: { ...good, direct2K: quote(1.3 * USD, { rateVersion: "minimax-h3-base-2026-11-01" }) },
        target: "2K",
      }),
    "MISMATCHED_RATE_VERSION",
  );

  expectPolicyError(
    () =>
      recommendResolution({
        quotes: { ...good, regeneration: quote(0.5 * USD, { contextSignature: CONTEXT + "|shot=2" }) },
        target: "2K",
      }),
    "MISMATCHED_CONTEXT_SIGNATURE",
  );

  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expectPolicyError(
      () => recommendResolution({ quotes: bundle(0.8 * USD, 1.3 * USD, bad), target: "2K" }),
      "INVALID_QUOTE",
    );
  }

  expectPolicyError(
    () =>
      recommendResolution({
        quotes: bundle(0.8 * USD, 1.3 * USD, 0.5 * USD, { availability: "conditional" }),
        target: "2K",
      }),
    "INVALID_FINISHING_AVAILABILITY",
  );
  expectPolicyError(
    () =>
      recommendResolution({
        quotes: bundle(0.8 * USD, 1.3 * USD, 0.5 * USD, { availability: "unavailable" } as FinishingAvailability),
        target: "2K",
      }),
    "INVALID_FINISHING_AVAILABILITY",
  );
  expectPolicyError(
    () => recommendResolution({ quotes: good, target: "2K", explicitSelection: "preview" as ResolutionChoice }),
    "INVALID_SELECTION",
  );
  expectPolicyError(
    () => recommendResolution({ quotes: good, target: "1080P" as unknown as "2K" }),
    "INVALID_TARGET",
  );
  expectPolicyError(
    () => validateResolutionQuoteBundle({ ...good, preview768: quote(0.8 * USD, { rateVersion: "" }) }),
    "INVALID_QUOTE",
  );
});

test("invalid assumed and observed keep rates are rejected; observed zero is valid", () => {
  const quotes = bundle(0.8 * USD, 1.3 * USD, 0.5 * USD);
  for (const bad of [0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
    expectPolicyError(
      () => recommendResolution({ quotes, target: "2K", assumedKeepRate: bad }),
      "INVALID_KEEP_RATE",
    );
  }

  const zero = measured(matchingHistory(10, 0));
  assert.equal(zero.basis, "measured");
  assert.equal(zero.measuredRate, 0);
  assert.equal(zero.keptCount, 0);
  const zeroResult = recommendResolution({ quotes, target: "2K", observedKeepRate: zero });
  assert.equal(zeroResult.keepRate.basis, "measured");
  assert.equal(zeroResult.keepRate.rate, 0);
  assert.equal(zeroResult.expectation.previewMicroUsd, 800_000);
  assert.equal(zeroResult.recommendation, "preview768");

  const tooFew = measured(matchingHistory(9, 9));
  const inconsistent = { ...tooFew, basis: "measured" as const, measuredRate: 1, reviewedCount: 9, keptCount: 9 };
  expectPolicyError(
    () => recommendResolution({ quotes, target: "2K", observedKeepRate: inconsistent }),
    "INVALID_OBSERVED_KEEP_RATE",
  );

  const validMeasure = measured(matchingHistory(10, 10));
  const mismatchedRate: KeepRateEvidence = { ...validMeasure, measuredRate: 0.5 };
  expectPolicyError(
    () => recommendResolution({ quotes, target: "2K", observedKeepRate: mismatchedRate }),
    "INVALID_OBSERVED_KEEP_RATE",
  );
});

// ---------------------------------------------------------------- evidence basis and scenarios

test("assumed, measured and insufficient bases stay distinct; operator assumption overrides", () => {
  const quotes = bundle(0.96 * USD, 1.46 * USD, 0.6 * USD);
  const observed = measured(matchingHistory(14, 7));
  assert.equal(observed.basis, "measured");
  assert.equal(observed.reviewedCount, 14);
  assert.equal(observed.measuredRate, 0.5);

  const measuredResult = recommendResolution({ quotes, target: "2K", observedKeepRate: observed });
  assert.equal(measuredResult.keepRate.basis, "measured");
  assert.equal(measuredResult.keepRate.measured, true);
  assert.equal(measuredResult.keepRate.rate, 0.5);
  assert.equal(measuredResult.keepRate.sampleSize, 14);
  assert.equal(measuredResult.scenarios.length, 0);
  assert.match(measuredResult.keepRate.label, /Measured from 14 reviewed/);

  const assumedResult = recommendResolution({
    quotes,
    target: "2K",
    observedKeepRate: observed,
    assumedKeepRate: 0.4,
  });
  assert.equal(assumedResult.keepRate.basis, "assumed");
  assert.equal(assumedResult.keepRate.measured, false);
  assert.equal(assumedResult.keepRate.rate, 0.4);
  assert.equal(assumedResult.keepRate.sampleSize, null);
  assert.match(assumedResult.keepRate.label, /assumed, not measured/i);
  assert.equal(assumedResult.provenance.keepRateBasis, "assumed");

  const insufficient = measured(matchingHistory(9, 8));
  assert.equal(insufficient.basis, "none");
  assert.equal(insufficient.measuredRate, null);
  assert.equal(insufficient.measuredFraction, null);

  const defaultResult = recommendResolution({ quotes, target: "2K", observedKeepRate: insufficient });
  assert.equal(defaultResult.keepRate.basis, "none");
  assert.equal(defaultResult.keepRate.rate, null);
  assert.equal(defaultResult.keepRate.label, "No measured keep rate");
  assert.equal(defaultResult.recommendation, "preview768");
  assert.deepEqual(defaultResult.scenarios.map((scenario) => scenario.keepRate), [...FORECAST_KEEP_RATES]);
  assert.deepEqual(defaultResult.scenarios.map((scenario) => scenario.label), ["25% keep", "50% keep", "100% keep"]);
  assert.deepEqual(defaultResult.scenarios.map((scenario) => scenario.previewExpectedMicroUsd), [1_110_000, 1_260_000, 1_560_000]);
  assert.deepEqual(defaultResult.scenarios.map((scenario) => scenario.cheaper), ["preview768", "preview768", "direct2K"]);
  assert.ok(defaultResult.assumptions.some((line) => /studio default, not a statistically optimal claim/.test(line)));
  assert.ok(defaultResult.rationale.some((line) => /No measured keep rate/.test(line)));

  // Preview is the studio default when it is not already more expensive, but Direct 2K wins if
  // the quote ordering makes it cheaper before any regeneration.
  const previewExpensive = recommendResolution({
    quotes: bundle(1.5 * USD, 1.3 * USD, 0.2 * USD),
    target: "2K",
  });
  assert.equal(previewExpensive.recommendation, "direct2K");
  assert.equal(previewExpensive.scenarios.length, 3);
  assert.ok(previewExpensive.rationale.some((line) => /already costs no more/.test(line)));
});

// ---------------------------------------------------------------- keep-rate evidence filtering

test("history filtering keeps rerolls, uses superseded flags, and excludes other scopes and kinds", () => {
  const attempts: ReviewedVideoAttempt[] = [];
  for (let index = 0; index < 10; index += 1) {
    attempts.push(attempt({ jobId: `kept_${index}`, createdAt: 100 + index, verdict: "kept" }));
  }
  attempts.push(attempt({ jobId: "killed_1", createdAt: 110, verdict: "killed" }));
  attempts.push(
    attempt({
      jobId: "reroll_1",
      createdAt: 111,
      operation: "reroll",
      parentJobId: "kept_0",
      verdict: "kept",
    }),
  );
  attempts.push(
    attempt({
      jobId: "superseded_kept",
      createdAt: 112,
      verdict: "superseded",
      finalDescendantKept: true,
    }),
  );
  attempts.push(
    attempt({
      jobId: "superseded_miss",
      createdAt: 113,
      verdict: "superseded",
      finalDescendantKept: false,
    }),
  );
  // No explicit final-descendant flag: unresolved superseded evidence.
  attempts.push(attempt({ jobId: "superseded_unknown", createdAt: 114, verdict: "superseded" }));
  // Regeneration child and voice jobs are excluded by kind, not by parent presence.
  attempts.push(
    attempt({
      jobId: "regen_child",
      createdAt: 115,
      kind: "h3_upscale",
      operation: "regenerate",
      parentJobId: "kept_0",
      verdict: "kept",
    }),
  );
  attempts.push(
    attempt({
      jobId: "voice_job",
      createdAt: 116,
      provider: "elevenlabs",
      kind: "el_tts",
      model: "eleven_v4",
      operation: "voice",
      verdict: "kept",
    }),
  );
  // A mislabeled operation is excluded even when the kind looks original.
  attempts.push(
    attempt({
      jobId: "mislabeled_regen",
      createdAt: 117,
      operation: "regenerate",
      parentJobId: "kept_1",
      verdict: "kept",
    }),
  );
  attempts.push(attempt({ jobId: "premium_model", createdAt: 118, model: "MiniMax-H3-Premium", verdict: "kept" }));
  attempts.push(attempt({ jobId: "other_character", createdAt: 119, characterId: "other", verdict: "kept" }));
  attempts.push(
    attempt({
      jobId: "other_preset_version",
      createdAt: 120,
      motionPreset: { id: "locked-presenter", version: 2 },
      verdict: "kept",
    }),
  );
  attempts.push(attempt({ jobId: "other_preset", createdAt: 121, motionPreset: { id: "other", version: 1 }, verdict: "kept" }));
  attempts.push(attempt({ jobId: "other_mode", createdAt: 122, mode: "t2va", verdict: "kept" }));
  attempts.push(attempt({ jobId: "failed_job", createdAt: 123, status: "failed", verdict: "killed" }));
  attempts.push(attempt({ jobId: "unresolved_job", createdAt: 124, status: "queued", verdict: null }));
  attempts.push(attempt({ jobId: "unreviewed_job", createdAt: 125, verdict: null }));

  const evidence = measureKeepRate(attempts, SCOPE);
  assert.equal(evidence.basis, "measured");
  assert.equal(evidence.reviewedCount, 14);
  assert.equal(evidence.keptCount, 12);
  assert.equal(evidence.candidateCount, 14);
  assert.equal(evidence.measuredFraction?.numerator, "6");
  assert.equal(evidence.measuredFraction?.denominator, "7");
  assert.equal(evidence.windowJobIds.length, 14);
  assert.ok(evidence.windowJobIds.includes("reroll_1"));
  assert.ok(evidence.windowJobIds.includes("superseded_kept"));
  assert.ok(evidence.windowJobIds.includes("superseded_miss"));
  assert.ok(!evidence.windowJobIds.includes("superseded_unknown"));
  assert.ok(!evidence.windowJobIds.includes("regen_child"));
  assert.ok(!evidence.windowJobIds.includes("voice_job"));
  assert.equal(evidence.exclusions.byReason.wrong_provider, 1);
  assert.equal(evidence.exclusions.byReason.wrong_model, 1);
  assert.equal(evidence.exclusions.byReason.not_original_video_kind, 1);
  assert.equal(evidence.exclusions.byReason.regeneration_or_voice_operation, 1);
  assert.equal(evidence.exclusions.byReason.wrong_mode, 1);
  assert.equal(evidence.exclusions.byReason.wrong_motion_preset, 2);
  assert.equal(evidence.exclusions.byReason.wrong_character, 1);
  assert.equal(evidence.exclusions.byReason.failed, 1);
  assert.equal(evidence.exclusions.byReason.unresolved_status, 1);
  assert.equal(evidence.exclusions.byReason.unreviewed, 1);
  assert.equal(evidence.exclusions.byReason.unresolved_superseded, 1);
  assert.equal(evidence.exclusions.total, 12);
});

test("last 20 reviewed matches and deterministic created-time/job-ID ordering", () => {
  const attempts: ReviewedVideoAttempt[] = [];
  for (let index = 0; index < 22; index += 1) {
    attempts.push(attempt({ jobId: `ordered_${String(index).padStart(2, "0")}`, createdAt: 1_000 + index, verdict: "kept" }));
  }
  // Caller order must not matter.
  const shuffled = [...attempts].reverse();
  const evidence = measureKeepRate(shuffled, SCOPE);
  assert.equal(evidence.candidateCount, 22);
  assert.equal(evidence.reviewedCount, KEEP_RATE_WINDOW);
  assert.equal(evidence.keptCount, 20);
  assert.equal(evidence.measuredRate, 1);
  assert.deepEqual(evidence.windowJobIds, attempts.slice(-KEEP_RATE_WINDOW).map((entry) => entry.jobId));
  assert.ok(!evidence.windowJobIds.includes("ordered_00"));
  assert.ok(!evidence.windowJobIds.includes("ordered_01"));

  // Same created time: job ID breaks the tie ascending.
  const tied: ReviewedVideoAttempt[] = [
    attempt({ jobId: "tie_d", createdAt: 500, verdict: "kept" }),
    attempt({ jobId: "tie_b", createdAt: 500, verdict: "kept" }),
    attempt({ jobId: "tie_c", createdAt: 500, verdict: "kept" }),
    attempt({ jobId: "tie_a", createdAt: 500, verdict: "kept" }),
    attempt({ jobId: "tie_e", createdAt: 499, verdict: "kept" }),
    attempt({ jobId: "tie_f", createdAt: 501, verdict: "kept" }),
    attempt({ jobId: "tie_g", createdAt: 501, verdict: "kept" }),
    attempt({ jobId: "tie_h", createdAt: 502, verdict: "kept" }),
    attempt({ jobId: "tie_i", createdAt: 503, verdict: "kept" }),
    attempt({ jobId: "tie_j", createdAt: 504, verdict: "kept" }),
  ];
  const tiedEvidence = measureKeepRate(tied, SCOPE);
  assert.deepEqual(tiedEvidence.windowJobIds, [
    "tie_e",
    "tie_a",
    "tie_b",
    "tie_c",
    "tie_d",
    "tie_f",
    "tie_g",
    "tie_h",
    "tie_i",
    "tie_j",
  ]);
});

test("fewer than 10 reviewed matches means no measured rate; exactly 10 is measured", () => {
  const nine = measured(matchingHistory(9, 9));
  assert.equal(nine.basis, "none");
  assert.equal(nine.measuredRate, null);
  assert.equal(nine.reviewedCount, 9);
  assert.equal(nine.minimumReviewed, MIN_REVIEWED_ATTEMPTS);

  const ten = measured(matchingHistory(10, 10));
  assert.equal(ten.basis, "measured");
  assert.equal(ten.measuredRate, 1);
  assert.equal(ten.reviewedCount, 10);
});

// ---------------------------------------------------------------- purity

test("policy is deterministic, mutation-free, clock/random-free and never touches the network", () => {
  const quotes = bundle(0.96 * USD, 1.46 * USD, 0.6 * USD);
  const history = matchingHistory(12, 10);
  const beforeHistory = JSON.stringify(history);
  const beforeQuotes = JSON.stringify(quotes);
  Object.freeze(history);
  for (const entry of history) Object.freeze(entry);
  Object.freeze(quotes.preview768);
  Object.freeze(quotes.direct2K);
  Object.freeze(quotes.regeneration);
  Object.freeze(quotes.finishing);
  Object.freeze(quotes);

  const originalRandom = Math.random;
  const originalNow = Date.now;
  Math.random = () => {
    throw new Error("resolution policy used randomness");
  };
  Date.now = () => {
    throw new Error("resolution policy read the clock");
  };

  let first: string;
  let second: string;
  let evidence: KeepRateEvidence;
  try {
    const firstRun = recommendResolution({ quotes, target: "2K", observedKeepRate: measureKeepRate(history, SCOPE) });
    evidence = measureKeepRate(history, SCOPE);
    const secondRun = recommendResolution({ quotes, target: "2K", observedKeepRate: evidence });
    first = JSON.stringify(firstRun);
    second = JSON.stringify(secondRun);
  } finally {
    Math.random = originalRandom;
    Date.now = originalNow;
  }

  assert.equal(first, second);
  assert.equal(JSON.stringify(history), beforeHistory);
  assert.equal(JSON.stringify(quotes), beforeQuotes);
  assert.equal(evidence.basis, "measured");
  assert.equal(fetchCalls, 0);
});
