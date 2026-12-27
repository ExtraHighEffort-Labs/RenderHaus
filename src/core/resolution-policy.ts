// Pure per-shot resolution recommendation and keep-rate evidence policy (§8.2).
//
// This module deliberately has no imports and performs no I/O. I07 owns all pricing arithmetic
// (rate cards, input quantities, per-segment charges); this policy only consumes three already
// calculated quote amounts in integer micro-USD that share one rate version and one shot/context
// signature. It never recalculates a generation price from vendor rates, writes a ledger row,
// submits a job, or records Keep/Upgrade. Projected expectations are fractional display values,
// never accounting debits.

export const RESOLUTION_POLICY_VERSION = "resolution-policy-v1" as const;
export const BASE_H3_MODEL = "MiniMax-H3" as const;
export const KEEP_RATE_WINDOW = 20 as const;
export const MIN_REVIEWED_ATTEMPTS = 10 as const;
export const FORECAST_KEEP_RATES = [0.25, 0.5, 1] as const;

/** Integer micro-USD (1 USD = 1,000,000 units). Quote amounts are accounting data. */
export type PolicyMicroUsd = number;

export type ResolutionTarget = "768P" | "2K";
export type ResolutionChoice = "preview768" | "direct2K";
export type KeepRateBasis = "measured" | "assumed" | "none";

export type ResolutionPolicyErrorCode =
  | "INVALID_QUOTE"
  | "MISMATCHED_RATE_VERSION"
  | "MISMATCHED_CONTEXT_SIGNATURE"
  | "INVALID_FINISHING_AVAILABILITY"
  | "INVALID_TARGET"
  | "INVALID_SELECTION"
  | "CONTRADICTORY_TARGET_SELECTION"
  | "INVALID_KEEP_RATE"
  | "INVALID_OBSERVED_KEEP_RATE"
  | "INVALID_ATTEMPT"
  | "INVALID_SCOPE";

export class ResolutionPolicyError extends Error {
  readonly code: ResolutionPolicyErrorCode;

  constructor(code: ResolutionPolicyErrorCode, message: string) {
    super(message);
    this.name = "ResolutionPolicyError";
    this.code = code;
  }
}

// ---------------------------------------------------------------- quote bundle

/**
 * One already-calculated quote component. `microUsd` is an integer micro-USD amount from I07;
 * `rateVersion` and `contextSignature` identify the common rate card and the common shot context
 * (mode, duration, inputs, template, character, etc.). The policy never derives either.
 */
export type PolicyQuote = {
  microUsd: PolicyMicroUsd;
  rateVersion: string;
  contextSignature: string;
};

export type FinishingAvailability =
  | { availability: "eligible" }
  | { availability: "conditional"; reason: string }
  | { availability: "unavailable"; reason: string };

/**
 * The three quote amounts for one original attempt at one final target. Every component must
 * carry the same rate version and context signature; mismatches are rejected rather than mixed.
 * Regeneration availability is a capability statement, never an instruction to switch provider.
 */
export type ResolutionQuoteBundle = {
  preview768: PolicyQuote;
  direct2K: PolicyQuote;
  regeneration: PolicyQuote;
  finishing: FinishingAvailability;
};

export type ValidatedQuoteBundle = {
  rateVersion: string;
  contextSignature: string;
  preview768MicroUsd: PolicyMicroUsd;
  direct2KMicroUsd: PolicyMicroUsd;
  regenerationMicroUsd: PolicyMicroUsd;
  finishing: FinishingAvailability;
};

function fail(code: ResolutionPolicyErrorCode, message: string): never {
  throw new ResolutionPolicyError(code, message);
}

function requireNonEmptyString(value: unknown, field: string, code: ResolutionPolicyErrorCode): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(code, `${field} must be a non-empty string.`);
  }
  return value;
}

function requireMicroUsd(value: unknown, field: string): PolicyMicroUsd {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail("INVALID_QUOTE", `${field} must be a nonnegative safe integer of micro-USD (got ${String(value)}).`);
  }
  return value;
}

function readQuote(value: unknown, field: string): PolicyQuote {
  if (value == null || typeof value !== "object") fail("INVALID_QUOTE", `${field} must be a quote object.`);
  const quote = value as Partial<PolicyQuote>;
  return {
    microUsd: requireMicroUsd(quote.microUsd, `${field}.microUsd`),
    rateVersion: requireNonEmptyString(quote.rateVersion, `${field}.rateVersion`, "INVALID_QUOTE"),
    contextSignature: requireNonEmptyString(quote.contextSignature, `${field}.contextSignature`, "INVALID_QUOTE"),
  };
}

function readFinishing(value: unknown): FinishingAvailability {
  if (value == null || typeof value !== "object") {
    fail("INVALID_FINISHING_AVAILABILITY", "finishing must state eligible, conditional or unavailable.");
  }
  const finishing = value as { availability?: unknown; reason?: unknown };
  switch (finishing.availability) {
    case "eligible":
      return { availability: "eligible" };
    case "conditional":
      return {
        availability: "conditional",
        reason: requireNonEmptyString(finishing.reason, "finishing.reason", "INVALID_FINISHING_AVAILABILITY"),
      };
    case "unavailable":
      return {
        availability: "unavailable",
        reason: requireNonEmptyString(finishing.reason, "finishing.reason", "INVALID_FINISHING_AVAILABILITY"),
      };
    default:
      return fail(
        "INVALID_FINISHING_AVAILABILITY",
        `finishing.availability must be eligible, conditional or unavailable (got ${String(finishing.availability)}).`,
      );
  }
}

/**
 * Validate a quote bundle and prove the rate version and shot/context signature are common.
 * Amounts are not recalculated, rounded or related to vendor rates here.
 */
export function validateResolutionQuoteBundle(bundle: ResolutionQuoteBundle): ValidatedQuoteBundle {
  if (bundle == null || typeof bundle !== "object") {
    fail("INVALID_QUOTE", "A resolution quote bundle is required.");
  }
  const preview = readQuote(bundle.preview768, "preview768");
  const direct = readQuote(bundle.direct2K, "direct2K");
  const regeneration = readQuote(bundle.regeneration, "regeneration");
  const finishing = readFinishing(bundle.finishing);

  const versions = new Set([preview.rateVersion, direct.rateVersion, regeneration.rateVersion]);
  if (versions.size !== 1) {
    fail("MISMATCHED_RATE_VERSION", "preview768, direct2K and regeneration must share one rate version.");
  }
  const contexts = new Set([preview.contextSignature, direct.contextSignature, regeneration.contextSignature]);
  if (contexts.size !== 1) {
    fail(
      "MISMATCHED_CONTEXT_SIGNATURE",
      "preview768, direct2K and regeneration must share one shot/context signature.",
    );
  }

  return {
    rateVersion: preview.rateVersion,
    contextSignature: preview.contextSignature,
    preview768MicroUsd: preview.microUsd,
    direct2KMicroUsd: direct.microUsd,
    regenerationMicroUsd: regeneration.microUsd,
    finishing,
  };
}

// ---------------------------------------------------------------- deterministic fractions

type Fraction = { n: bigint; d: bigint };

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function fraction(n: bigint, d: bigint): Fraction {
  if (d === 0n) fail("INVALID_KEEP_RATE", "A keep-rate denominator cannot be zero.");
  let numerator = n;
  let denominator = d;
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const divisor = gcd(numerator, denominator);
  return { n: numerator / divisor, d: denominator / divisor };
}

/** Convert a finite decimal number into an exact reduced fraction of its shortest decimal form. */
function fractionFromNumber(value: number): Fraction {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) fail("INVALID_KEEP_RATE", `Cannot represent keep rate ${text} as a decimal fraction.`);
  const whole = match[1];
  const decimals = match[2] ?? "";
  let numerator = BigInt(whole + decimals);
  let denominator = 10n ** BigInt(decimals.length);
  const exponent = Number(match[3] ?? "0");
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  else if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  return fraction(numerator, denominator);
}

export type ExactFraction = {
  numerator: string;
  denominator: string;
  /** Display value only; exact comparisons use the integer numerator/denominator. */
  value: number;
};

function exactFraction(value: Fraction): ExactFraction {
  return {
    numerator: value.n.toString(),
    denominator: value.d.toString(),
    value: Number(value.n) / Number(value.d),
  };
}

/**
 * Exact sign of (preview + p * regeneration - direct), scaled by the positive denominator.
 * Negative means the conditional preview strategy is strictly cheaper.
 */
function previewMinusDirect(preview: PolicyMicroUsd, direct: PolicyMicroUsd, regeneration: PolicyMicroUsd, p: Fraction): bigint {
  return BigInt(preview) * p.d + p.n * BigInt(regeneration) - BigInt(direct) * p.d;
}

/** Exact projected preview expectation converted once for display, never used for ledger money. */
function expectedPreviewMicroUsd(preview: PolicyMicroUsd, regeneration: PolicyMicroUsd, p: Fraction): number {
  const numerator = BigInt(preview) * p.d + p.n * BigInt(regeneration);
  return Number(numerator) / Number(p.d);
}

// ---------------------------------------------------------------- historical keep-rate evidence

export type BaseVideoMode = "t2va" | "fl2va" | "ref2va" | "recast";
export type ReviewedAttemptKind = "h3_generate" | "h3_recast" | "h3_upscale" | "el_tts";
export type ReviewedAttemptStatus = "queued" | "submitting" | "submitted" | "processing" | "downloading" | "succeeded" | "failed" | "canceled" | "waiting";
export type ReviewedAttemptOperation = "generate" | "recast" | "reroll" | "regenerate" | "voice" | null;

/**
 * The minimum history fact set needed to decide whether an attempt is an original base-H3 video
 * attempt. Rerolls are original attempts even though they have a parent job. Regeneration children
 * and voice jobs are excluded by `kind`, never by the mere presence of `parentJobId`.
 */
export type ReviewedVideoAttempt = {
  jobId: string;
  /** Deterministic epoch milliseconds used for ordering; the helper never reads a clock. */
  createdAt: number;
  provider: "minimax" | "elevenlabs";
  kind: ReviewedAttemptKind;
  model: string | null;
  mode: string;
  operation?: ReviewedAttemptOperation;
  /** Rerolls may reference their prior attempt here; this is intentionally not an exclusion. */
  parentJobId?: string | null;
  motionPreset: { id: string; version: number } | null;
  characterId: string | null;
  status: ReviewedAttemptStatus;
  verdict: "kept" | "killed" | "superseded" | null;
  /**
   * Required only for a superseded preview: true when the final descendant of this lineage is kept.
   * A missing flag is unresolved evidence and is excluded; false counts as a reviewed miss.
   */
  finalDescendantKept?: boolean;
};

export type KeepRateScope = {
  mode: BaseVideoMode;
  motionPresetId: string;
  motionPresetVersion: number;
  characterId: string;
};

export type KeepRateExclusionReason =
  | "wrong_provider"
  | "wrong_model"
  | "not_original_video_kind"
  | "regeneration_or_voice_operation"
  | "wrong_mode"
  | "wrong_motion_preset"
  | "wrong_character"
  | "failed"
  | "unresolved_status"
  | "unreviewed"
  | "unresolved_superseded";

export type KeepRateEvidence = {
  basis: "measured" | "none";
  measuredRate: number | null;
  measuredFraction: ExactFraction | null;
  keptCount: number;
  reviewedCount: number;
  candidateCount: number;
  windowLimit: typeof KEEP_RATE_WINDOW;
  minimumReviewed: typeof MIN_REVIEWED_ATTEMPTS;
  /** The exact, deterministic last-N window (createdAt ascending, then jobId ascending). */
  windowJobIds: string[];
  exclusions: { total: number; byReason: Record<KeepRateExclusionReason, number> };
};

function validateScope(scope: KeepRateScope): KeepRateScope {
  if (scope == null || typeof scope !== "object") fail("INVALID_SCOPE", "A keep-rate scope is required.");
  if (scope.mode !== "t2va" && scope.mode !== "fl2va" && scope.mode !== "ref2va" && scope.mode !== "recast") {
    fail("INVALID_SCOPE", `Unsupported keep-rate mode ${String(scope.mode)}.`);
  }
  requireNonEmptyString(scope.motionPresetId, "scope.motionPresetId", "INVALID_SCOPE");
  if (!Number.isSafeInteger(scope.motionPresetVersion) || scope.motionPresetVersion < 1) {
    fail("INVALID_SCOPE", "scope.motionPresetVersion must be a positive safe integer.");
  }
  requireNonEmptyString(scope.characterId, "scope.characterId", "INVALID_SCOPE");
  return scope;
}

function validateAttempt(attempt: ReviewedVideoAttempt): void {
  if (attempt == null || typeof attempt !== "object") fail("INVALID_ATTEMPT", "Each attempt must be an object.");
  requireNonEmptyString(attempt.jobId, "attempt.jobId", "INVALID_ATTEMPT");
  if (typeof attempt.createdAt !== "number" || !Number.isFinite(attempt.createdAt)) {
    fail("INVALID_ATTEMPT", `attempt ${attempt.jobId} has no deterministic numeric createdAt.`);
  }
}

function compareAttempts(a: ReviewedVideoAttempt, b: ReviewedVideoAttempt): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.jobId === b.jobId) return 0;
  return a.jobId < b.jobId ? -1 : 1;
}

/**
 * Measure a keep rate from the last 20 reviewed original base-H3 video attempts that match the
 * supplied mode, motion preset ID/version and character ID. This is a pure input-array helper:
 * it does not query the database and never pools other characters, presets or models. Fewer than
 * 10 reviewed matches means no measured rate (a real 0 % rate is valid once 10 are present).
 */
export function measureKeepRate(attempts: readonly ReviewedVideoAttempt[], scopeInput: KeepRateScope): KeepRateEvidence {
  const scope = validateScope(scopeInput);
  if (!Array.isArray(attempts)) fail("INVALID_ATTEMPT", "attempts must be an array.");

  const byReason: Record<KeepRateExclusionReason, number> = {
    wrong_provider: 0,
    wrong_model: 0,
    not_original_video_kind: 0,
    regeneration_or_voice_operation: 0,
    wrong_mode: 0,
    wrong_motion_preset: 0,
    wrong_character: 0,
    failed: 0,
    unresolved_status: 0,
    unreviewed: 0,
    unresolved_superseded: 0,
  };
  const exclude = (reason: KeepRateExclusionReason) => {
    byReason[reason] += 1;
  };

  const matched: { attempt: ReviewedVideoAttempt; kept: boolean }[] = [];
  const expectedKind: ReviewedAttemptKind = scope.mode === "recast" ? "h3_recast" : "h3_generate";

  for (const attempt of attempts) {
    validateAttempt(attempt);
    if (attempt.provider !== "minimax") {
      exclude("wrong_provider");
      continue;
    }
    if (attempt.model !== BASE_H3_MODEL) {
      exclude("wrong_model");
      continue;
    }
    if (attempt.kind !== "h3_generate" && attempt.kind !== "h3_recast") {
      exclude("not_original_video_kind");
      continue;
    }
    if (attempt.operation === "regenerate" || attempt.operation === "voice") {
      exclude("regeneration_or_voice_operation");
      continue;
    }
    if (attempt.kind !== expectedKind) {
      exclude("wrong_mode");
      continue;
    }
    if (attempt.mode !== scope.mode) {
      exclude("wrong_mode");
      continue;
    }
    if (
      attempt.motionPreset === null ||
      attempt.motionPreset.id !== scope.motionPresetId ||
      attempt.motionPreset.version !== scope.motionPresetVersion
    ) {
      exclude("wrong_motion_preset");
      continue;
    }
    if (attempt.characterId !== scope.characterId) {
      exclude("wrong_character");
      continue;
    }
    if (attempt.status === "failed") {
      exclude("failed");
      continue;
    }
    if (attempt.status !== "succeeded") {
      exclude("unresolved_status");
      continue;
    }
    if (attempt.verdict === null) {
      exclude("unreviewed");
      continue;
    }
    if (attempt.verdict === "superseded") {
      if (typeof attempt.finalDescendantKept !== "boolean") {
        exclude("unresolved_superseded");
        continue;
      }
      matched.push({ attempt, kept: attempt.finalDescendantKept });
      continue;
    }
    matched.push({ attempt, kept: attempt.verdict === "kept" });
  }

  // Copy before sorting: the caller's array and objects are never mutated.
  matched.sort((a, b) => compareAttempts(a.attempt, b.attempt));
  const window = matched.slice(-KEEP_RATE_WINDOW);
  const reviewedCount = window.length;
  const keptCount = window.reduce((total, entry) => total + (entry.kept ? 1 : 0), 0);
  const measured = reviewedCount >= MIN_REVIEWED_ATTEMPTS;
  const measuredFraction = measured ? exactFraction(fraction(BigInt(keptCount), BigInt(reviewedCount))) : null;

  return {
    basis: measured ? "measured" : "none",
    measuredRate: measured ? keptCount / reviewedCount : null,
    measuredFraction,
    keptCount,
    reviewedCount,
    candidateCount: matched.length,
    windowLimit: KEEP_RATE_WINDOW,
    minimumReviewed: MIN_REVIEWED_ATTEMPTS,
    windowJobIds: window.map((entry) => entry.attempt.jobId),
    exclusions: { total: attempts.length - matched.length, byReason },
  };
}

// ---------------------------------------------------------------- recommendation

export type KeepRateScenario = {
  keepRate: number;
  label: "25% keep" | "50% keep" | "100% keep";
  basis: "forecast";
  previewExpectedMicroUsd: number;
  directMicroUsd: PolicyMicroUsd;
  cheaper: ResolutionChoice;
};

export type BreakEvenAnalysis = {
  kind:
    | "finite"
    | "preview_always_cheaper"
    | "direct_always_cheaper"
    | "tie_at_zero_regeneration"
    | "finishing_unavailable"
    | "not_applicable";
  /** (direct - preview) / regeneration. May be below 0 or above 1 for unusual quote ordering. */
  keepRate: number | null;
  exactFraction: ExactFraction | null;
  /** True when a keep rate strictly below `keepRate` makes preview strictly cheaper. */
  previewStrictlyCheaperBelow: boolean;
  note: string;
};

export type ResolutionPolicyInput = {
  quotes: ResolutionQuoteBundle;
  target: ResolutionTarget;
  explicitSelection?: ResolutionChoice | null;
  /** Operator expectation in (0, 1]; labeled assumed for this quote only. */
  assumedKeepRate?: number | null;
  /** Output of measureKeepRate (or equivalent typed evidence); never queried here. */
  observedKeepRate?: KeepRateEvidence | null;
};

type ResolvedKeepRate =
  | { basis: "assumed"; rate: number; fraction: Fraction; sampleSize: null; label: string }
  | { basis: "measured"; rate: number; fraction: Fraction; sampleSize: number; label: string }
  | { basis: "none"; rate: null; fraction: null; sampleSize: null; label: "No measured keep rate" };

function resolveKeepRate(input: ResolutionPolicyInput): ResolvedKeepRate {
  if (input.assumedKeepRate !== undefined && input.assumedKeepRate !== null) {
    const rate = input.assumedKeepRate;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || rate > 1) {
      fail("INVALID_KEEP_RATE", `assumedKeepRate must be a finite number in (0, 1] (got ${String(rate)}).`);
    }
    return {
      basis: "assumed",
      rate,
      fraction: fractionFromNumber(rate),
      sampleSize: null,
      label: "Operator assumption (assumed, not measured)",
    };
  }

  const observed = input.observedKeepRate;
  if (observed != null) {
    if (observed.basis !== "measured" && observed.basis !== "none") {
      fail("INVALID_OBSERVED_KEEP_RATE", "observedKeepRate.basis must be measured or none.");
    }
    if (observed.basis === "measured") {
      if (!Number.isSafeInteger(observed.keptCount) || observed.keptCount < 0) {
        fail("INVALID_OBSERVED_KEEP_RATE", "observedKeepRate.keptCount must be a nonnegative safe integer.");
      }
      if (!Number.isSafeInteger(observed.reviewedCount) || observed.reviewedCount < 0) {
        fail("INVALID_OBSERVED_KEEP_RATE", "observedKeepRate.reviewedCount must be a nonnegative safe integer.");
      }
      if (observed.reviewedCount < MIN_REVIEWED_ATTEMPTS) {
        fail(
          "INVALID_OBSERVED_KEEP_RATE",
          `A measured keep rate requires at least ${MIN_REVIEWED_ATTEMPTS} reviewed attempts.`,
        );
      }
      if (observed.keptCount > observed.reviewedCount) {
        fail("INVALID_OBSERVED_KEEP_RATE", "observedKeepRate.keptCount cannot exceed reviewedCount.");
      }
      const rate = observed.measuredRate;
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) {
        fail("INVALID_OBSERVED_KEEP_RATE", "observedKeepRate.measuredRate must be a finite number in [0, 1].");
      }
      const derived = observed.keptCount / observed.reviewedCount;
      if (Math.abs(rate - derived) > 1e-12) {
        fail("INVALID_OBSERVED_KEEP_RATE", "observedKeepRate.measuredRate does not match its counts.");
      }
      return {
        basis: "measured",
        rate,
        fraction: fraction(BigInt(observed.keptCount), BigInt(observed.reviewedCount)),
        sampleSize: observed.reviewedCount,
        label: `Measured from ${observed.reviewedCount} reviewed matching attempts`,
      };
    }
  }

  return { basis: "none", rate: null, fraction: null, sampleSize: null, label: "No measured keep rate" };
}

function forecastScenarios(
  preview: PolicyMicroUsd,
  direct: PolicyMicroUsd,
  regeneration: PolicyMicroUsd,
): KeepRateScenario[] {
  const parts: { rate: number; label: KeepRateScenario["label"]; n: bigint; d: bigint }[] = [
    { rate: 0.25, label: "25% keep", n: 25n, d: 100n },
    { rate: 0.5, label: "50% keep", n: 50n, d: 100n },
    { rate: 1, label: "100% keep", n: 100n, d: 100n },
  ];
  return parts.map((part) => {
    const p = fraction(part.n, part.d);
    return {
      keepRate: part.rate,
      label: part.label,
      basis: "forecast",
      previewExpectedMicroUsd: expectedPreviewMicroUsd(preview, regeneration, p),
      directMicroUsd: direct,
      cheaper: previewMinusDirect(preview, direct, regeneration, p) < 0n ? "preview768" : "direct2K",
    };
  });
}

function breakEvenAnalysis(quotes: ValidatedQuoteBundle, target: ResolutionTarget): BreakEvenAnalysis {
  if (target === "768P") {
    return {
      kind: "not_applicable",
      keepRate: null,
      exactFraction: null,
      previewStrictlyCheaperBelow: false,
      note: "The 768P target includes no regeneration, so there is no break-even keep rate.",
    };
  }
  if (quotes.finishing.availability === "unavailable") {
    return {
      kind: "finishing_unavailable",
      keepRate: null,
      exactFraction: null,
      previewStrictlyCheaperBelow: false,
      note: "No eligible finishing quote is available; a break-even keep rate cannot be applied.",
    };
  }

  const preview = quotes.preview768MicroUsd;
  const direct = quotes.direct2KMicroUsd;
  const regeneration = quotes.regenerationMicroUsd;
  if (regeneration === 0) {
    if (direct > preview) {
      return {
        kind: "preview_always_cheaper",
        keepRate: null,
        exactFraction: null,
        previewStrictlyCheaperBelow: true,
        note: "Regeneration is quoted at zero, so preview is cheaper at every keep rate.",
      };
    }
    if (direct < preview) {
      return {
        kind: "direct_always_cheaper",
        keepRate: null,
        exactFraction: null,
        previewStrictlyCheaperBelow: false,
        note: "Direct 2K is cheaper at every keep rate because regeneration is quoted at zero.",
      };
    }
    return {
      kind: "tie_at_zero_regeneration",
      keepRate: null,
      exactFraction: null,
      previewStrictlyCheaperBelow: false,
      note: "Preview, zero-priced regeneration and Direct 2K all tie.",
    };
  }

  const threshold = fraction(BigInt(direct) - BigInt(preview), BigInt(regeneration));
  return {
    kind: "finite",
    keepRate: Number(threshold.n) / Number(threshold.d),
    exactFraction: exactFraction(threshold),
    previewStrictlyCheaperBelow: threshold.n > 0n,
    note:
      threshold.n > 0n
        ? "Preview is strictly cheaper for keep rates below this quote-derived threshold; at the threshold it ties."
        : "Direct 2K is not more expensive at any nonnegative keep rate for these quote amounts.",
  };
}

export type ExplicitSelection = {
  choice: ResolutionChoice | null;
  effective: ResolutionChoice;
  isExplicit: boolean;
};

export type ResolutionRecommendation = {
  policy: typeof RESOLUTION_POLICY_VERSION;
  recommendationOnly: true;
  target: ResolutionTarget;
  /** Advisory output only; it never replaces `explicitSelection`. */
  recommendation: ResolutionChoice;
  explicitSelection: ResolutionChoice | null;
  selection: ResolutionChoice;
  explicit: ExplicitSelection;
  keepRate: {
    basis: KeepRateBasis;
    rate: number | null;
    exactFraction: ExactFraction | null;
    sampleSize: number | null;
    label: string;
    measured: boolean;
  };
  breakEven: BreakEvenAnalysis;
  expectation: {
    basis: KeepRateBasis;
    keepRate: number | null;
    previewMicroUsd: number | null;
    directMicroUsd: PolicyMicroUsd | null;
    differenceMicroUsd: number | null;
    previewStrictlyCheaper: boolean | null;
    tie: boolean | null;
    note: "Projected expectation only; not a ledger debit, charge or savings guarantee.";
  };
  scenarios: KeepRateScenario[];
  regeneration: {
    availability: FinishingAvailability["availability"];
    reason: string | null;
    finishingIncluded: boolean;
    finishingPriceAssumesEligiblePreview: boolean;
    providerSwitch: false;
    automaticPaidOperation: false;
  };
  rationale: string[];
  assumptions: string[];
  provenance: {
    policy: typeof RESOLUTION_POLICY_VERSION;
    rateVersion: string;
    contextSignature: string;
    preview768MicroUsd: PolicyMicroUsd;
    direct2KMicroUsd: PolicyMicroUsd;
    regenerationMicroUsd: PolicyMicroUsd;
    quotesAreAccountingData: true;
    expectationIsLedgerDebit: false;
    keepRateBasis: KeepRateBasis;
    keepRateWindowLimit: typeof KEEP_RATE_WINDOW;
    keepRateMinimumReviewed: typeof MIN_REVIEWED_ATTEMPTS;
  };
};

/**
 * Recommend Preview 768P or Direct 2K for one original attempt, while preserving any explicit
 * user selection as a separate output. No IO, no clock, no randomness, no state mutation and no
 * automatic generation, Keep or Upgrade action.
 */
export function recommendResolution(input: ResolutionPolicyInput): ResolutionRecommendation {
  if (input == null || typeof input !== "object") fail("INVALID_TARGET", "A resolution policy input is required.");
  if (input.target !== "768P" && input.target !== "2K") {
    fail("INVALID_TARGET", `target must be 768P or 2K (got ${String(input.target)}).`);
  }
  const explicitSelection = input.explicitSelection ?? null;
  if (explicitSelection !== null && explicitSelection !== "preview768" && explicitSelection !== "direct2K") {
    fail("INVALID_SELECTION", `explicitSelection must be preview768 or direct2K (got ${String(explicitSelection)}).`);
  }
  if (input.target === "768P" && explicitSelection === "direct2K") {
    fail("CONTRADICTORY_TARGET_SELECTION", "A 768P target cannot explicitly select Direct 2K.");
  }

  const quotes = validateResolutionQuoteBundle(input.quotes);
  const keepRate = resolveKeepRate(input);
  const breakEven = breakEvenAnalysis(quotes, input.target);

  const preview = quotes.preview768MicroUsd;
  const direct = quotes.direct2KMicroUsd;
  const regeneration = quotes.regenerationMicroUsd;
  const finishingAvailable = quotes.finishing.availability !== "unavailable";
  const finishingIncluded = input.target === "2K" && finishingAvailable;
  const finishingReason = quotes.finishing.availability === "eligible" ? null : quotes.finishing.reason;

  const recommendation: ResolutionChoice =
    input.target === "768P"
      ? "preview768"
      : !finishingAvailable
        ? "direct2K"
        : keepRate.basis !== "none"
          ? previewMinusDirect(preview, direct, regeneration, keepRate.fraction) < 0n
            ? "preview768"
            : "direct2K"
          : // No measured rate and no operator assumption: Preview is only a studio default.
            preview < direct
            ? "preview768"
            : "direct2K";

  const selection = explicitSelection ?? recommendation;

  let expectationPreview: number | null = null;
  let expectationDirect: number | null = null;
  let difference: number | null = null;
  let strictlyCheaper: boolean | null = null;
  let tie: boolean | null = null;

  if (input.target === "768P") {
    expectationPreview = preview;
  } else if (finishingIncluded && keepRate.basis !== "none") {
    const comparison = previewMinusDirect(preview, direct, regeneration, keepRate.fraction);
    expectationPreview = expectedPreviewMicroUsd(preview, regeneration, keepRate.fraction);
    expectationDirect = direct;
    difference = expectationPreview - direct;
    strictlyCheaper = comparison < 0n;
    tie = comparison === 0n;
  }

  const scenarios =
    input.target === "2K" && finishingIncluded && keepRate.basis === "none"
      ? forecastScenarios(preview, direct, regeneration)
      : [];

  const rationale: string[] = [];
  const assumptions: string[] = [
    "Quotes are accounting data in integer micro-USD; projected expectations are not ledger debits or charges.",
    "This policy is advisory only: it does not generate, Keep, Upgrade, reserve budget or spend.",
  ];

  if (input.target === "768P") {
    rationale.push("Final target is 768P: no 2K regeneration is included and Preview 768P is recommended.");
    assumptions.push("The 768P target includes no finishing charge and no regeneration route.");
  } else if (!finishingAvailable) {
    rationale.push(
      `Direct 2K is recommended because 2K finishing is unavailable: ${finishingReason}`,
    );
    assumptions.push(
      `2K finishing is unavailable (${finishingReason}). No automatic paid operation, model switch or provider switch is offered.`,
    );
  } else if (keepRate.basis === "assumed") {
    rationale.push(
      `Expected keep rate ${keepRate.rate} is an operator assumption for this quote, not a measured rate.`,
    );
  } else if (keepRate.basis === "measured") {
    rationale.push(
      `Measured keep rate ${keepRate.rate} comes from ${keepRate.sampleSize} reviewed matching attempts.`,
    );
  } else {
    rationale.push(
      "No measured keep rate is available (fewer than 10 reviewed matching attempts); 25%, 50% and 100% forecast scenarios are shown instead.",
    );
    assumptions.push("Preview 768P is a studio default, not a statistically optimal claim.");
  }

  if (input.target === "2K" && finishingAvailable) {
    assumptions.push("Finishing price assumes an eligible 768P take.");
    if (quotes.finishing.availability === "conditional") {
      assumptions.push(
        `New-shot finishing is conditional: ${quotes.finishing.reason} It must be an explicit paid action; no automatic paid operation or provider switch is made.`,
      );
    }

    if (keepRate.basis !== "none" && strictlyCheaper !== null) {
      if (strictlyCheaper) {
        rationale.push(
          "Preview 768P plus expected regeneration is strictly cheaper than Direct 2K at the supplied keep rate.",
        );
      } else if (tie) {
        rationale.push("Preview plus expected regeneration ties Direct 2K at the supplied keep rate; ties recommend Direct 2K.");
      } else {
        rationale.push("Preview plus expected regeneration is not strictly cheaper than Direct 2K at the supplied keep rate.");
      }
    } else if (keepRate.basis === "none") {
      if (preview < direct) {
        rationale.push("Preview 768P is the studio default for this 2K target; the scenarios show where Direct 2K is cheaper.");
      } else if (preview === direct) {
        rationale.push("Preview and Direct 2K start at the same price; Direct 2K is recommended because it avoids conditional finishing.");
      } else {
        rationale.push("Direct 2K already costs no more than Preview before any finishing charge; Direct 2K is recommended.");
      }
    }
  }

  if (explicitSelection !== null) {
    rationale.push(
      `Explicit selection ${explicitSelection === "preview768" ? "Preview 768P" : "Direct 2K"} is preserved; no recommendation is applied automatically.`,
    );
    assumptions.push("The user's explicit selection is never overridden automatically.");
    if (input.target === "2K" && explicitSelection === "preview768" && !finishingAvailable) {
      rationale.push(
        "The explicit Preview selection cannot reach 2K while finishing is unavailable; this is a warning, not an automatic purchase.",
      );
    }
  }

  const measured = keepRate.basis === "measured";
  return {
    policy: RESOLUTION_POLICY_VERSION,
    recommendationOnly: true,
    target: input.target,
    recommendation,
    explicitSelection,
    selection,
    explicit: { choice: explicitSelection, effective: selection, isExplicit: explicitSelection !== null },
    keepRate: {
      basis: keepRate.basis,
      rate: keepRate.rate,
      exactFraction: keepRate.basis === "none" ? null : exactFraction(keepRate.fraction),
      sampleSize: keepRate.sampleSize,
      label: keepRate.label,
      measured,
    },
    breakEven,
    expectation: {
      basis: keepRate.basis,
      keepRate: keepRate.rate,
      previewMicroUsd: expectationPreview,
      directMicroUsd: expectationDirect,
      differenceMicroUsd: difference,
      previewStrictlyCheaper: strictlyCheaper,
      tie,
      note: "Projected expectation only; not a ledger debit, charge or savings guarantee.",
    },
    scenarios,
    regeneration: {
      availability: quotes.finishing.availability,
      reason: quotes.finishing.availability === "eligible" ? null : quotes.finishing.reason,
      finishingIncluded,
      finishingPriceAssumesEligiblePreview: finishingIncluded,
      providerSwitch: false,
      automaticPaidOperation: false,
    },
    rationale,
    assumptions,
    provenance: {
      policy: RESOLUTION_POLICY_VERSION,
      rateVersion: quotes.rateVersion,
      contextSignature: quotes.contextSignature,
      preview768MicroUsd: preview,
      direct2KMicroUsd: direct,
      regenerationMicroUsd: regeneration,
      quotesAreAccountingData: true,
      expectationIsLedgerDebit: false,
      keepRateBasis: keepRate.basis,
      keepRateWindowLimit: KEEP_RATE_WINDOW,
      keepRateMinimumReviewed: MIN_REVIEWED_ATTEMPTS,
    },
  };
}
