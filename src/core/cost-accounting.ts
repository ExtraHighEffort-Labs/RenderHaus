// I07a: pure versioned cost arithmetic (higgsfield build spec §8.1/§8.3).
//
// This module is deliberately arithmetic only: no IO, no DB, no network, no clock and no
// mutation of its inputs. It returns typed integer micro-USD charges plus line quantities and
// the rate-snapshot basis I07 will persist. Callers own operation modelling (which provider
// task exists), reservations, settlement records and ledger writes.
//
// Money policy: every amount is integer micro-USD (1 USD = 1,000,000 micro-USD). Quantities are
// preserved exactly as supplied (provider-reported fractions at settlement, requested whole
// seconds at quote time). A line whose exact product has a sub-micro-USD fraction is rounded UP
// to the next micro-USD (`ceil_micro_usd_per_line`), so an estimate is never lower than the exact
// arithmetic. Amounts are never silently rounded to four decimal dollars.

import type { CostEstimate, CostLine, Resolution } from "./cost.js";
import type { ElevenLabsRateSnapshot, MicroUsd, MiniMaxRateSnapshot } from "./provenance.js";

// ---------------------------------------------------------------- exported types

export const COST_PRECISION_POLICY = "ceil_micro_usd_per_line" as const;
export type CostPrecisionPolicy = typeof COST_PRECISION_POLICY;

export const CONSERVATIVE_QUOTE_NOTE =
  "Conservative arithmetic estimate: requested output is whole seconds; each original input clip is rounded up separately; not official provider billing. Settlement uses provider-reported quantities without rounding." as const;

export const LIST_PRICE_NOTE =
  "ElevenLabs list price for raw input characters at the captured model-specific list rate; not an invoice and not a guaranteed incremental debit on an included/negotiated plan." as const;

export const MINIMAX_OPERATIONS = ["generate", "recast", "reroll", "regenerate"] as const;
export type MiniMaxOperation = (typeof MINIMAX_OPERATIONS)[number];

export type MiniMaxRegenerationRoute = "source_task_id" | "base_video";

/** Provider + immutable rate version that produced an amount. */
export type RateBasis = {
  provider: "minimax" | "elevenlabs";
  rateVersion: string;
  sourceUrl: string;
  checkedAtIsoDate: string;
};

export type MicroCostLineKind =
  | "output_video"
  | "original_input_video"
  | "extra_reference_images"
  | "voice_input_characters";

/**
 * One priced line. `rateMicroUsd` is per `rateUnitQuantity` units (1 for seconds/images,
 * 1000 for characters), so the rate itself stays a safe integer too.
 */
export type MicroCostLine = {
  label: string;
  kind: MicroCostLineKind;
  segmentIndex: number | null;
  quantity: number;
  unit: "s" | "img" | "chars";
  rateMicroUsd: MicroUsd;
  rateUnitQuantity: number;
  amountMicroUsd: MicroUsd;
};

export type CostFindingCode =
  | "output_seconds_outside_request"
  | "input_seconds_outside_manifest"
  | "image_count_outside_manifest"
  | "base_video_excluded_from_pricing"
  | "normalized_usage_mismatch"
  | "partial_usage"
  | "missing_usage"
  | "reported_consumption_missing";

/** Evidence gap for the caller to reconcile; never a substitute price. */
export type CostFinding = {
  code: CostFindingCode;
  segmentIndex: number | null;
  message: string;
  reported?: number | string | null;
  expected?: number | string | null;
};

export type NormalizedMiniMaxUsage = {
  outputSeconds: number | null;
  inputVideoSeconds: number | null;
  imageCount: number | null;
  baseVideoSeconds: number | null;
};

// ---------------------------------------------------------------- quote input/output

export type MiniMaxQuoteTask = {
  /** Stable, unique, nonnegative task index within the logical job. */
  segmentIndex: number;
  resolution: Resolution;
  /** Requested whole output seconds. */
  outputSeconds: number;
  /** Every image sent with this task, including first/last frame images. */
  imageCount?: number;
  /**
   * Original reference-video clip durations for this task. Each clip is rounded up to a whole
   * second independently for a quote. Regeneration must pass only ORIGINAL inputs here.
   */
  originalInputVideoClipsSeconds?: readonly number[];
  /** Regeneration base_video duration. Excluded from V by the documented formula. */
  baseVideoSeconds?: number;
};

export type MiniMaxQuoteInput = {
  rateSnapshot: MiniMaxRateSnapshot;
  operation: MiniMaxOperation;
  /** Informational only: both regeneration routes use the same documented formula. */
  regenerationRoute?: MiniMaxRegenerationRoute;
  tasks: readonly MiniMaxQuoteTask[];
};

export type MiniMaxTaskQuote = {
  segmentIndex: number;
  operation: MiniMaxOperation;
  resolution: Resolution;
  requestedOutputSeconds: number;
  billedOutputSeconds: number;
  /** Clip durations exactly as supplied (before quote rounding). */
  originalInputClipsSeconds: readonly number[];
  /** Each original clip rounded up separately for the conservative quote. */
  roundedInputClipsSeconds: readonly number[];
  billedOriginalInputSeconds: number;
  imageCount: number;
  freeImageCount: number;
  billableImageCount: number;
  baseVideoSecondsExcluded: number;
  lines: MicroCostLine[];
  totalMicroUsd: MicroUsd;
};

export type MiniMaxQuoteResult = {
  kind: "estimate";
  provider: "minimax";
  operation: MiniMaxOperation;
  regenerationRoute: MiniMaxRegenerationRoute | null;
  basis: RateBasis;
  precisionPolicy: CostPrecisionPolicy;
  policyNote: string;
  tasks: MiniMaxTaskQuote[];
  lines: MicroCostLine[];
  totalMicroUsd: MicroUsd;
  totalUsd: number;
  compatibleEstimate: CostEstimate;
};

// ---------------------------------------------------------------- settlement input/output

export type MiniMaxSettlementUsage = {
  /** Provider-reported output seconds. Fractions are preserved, never rounded to whole seconds. */
  outputSeconds?: number | null;
  /** Provider-reported ORIGINAL input-video seconds. The base_video is not included. */
  inputVideoSeconds?: number | null;
  /** Provider-reported image count for this task. */
  imageCount?: number | null;
  /** Regeneration base_video duration, reported for exclusion evidence. */
  baseVideoSeconds?: number | null;
};

export type MiniMaxSettlementTask = {
  segmentIndex: number;
  resolution: Resolution;
  requestedOutputSeconds: number;
  requestedInputVideoSeconds?: number;
  requestedImageCount?: number;
  /** `null`/absent fields mean NOT REPORTED; an explicit 0 must be passed as 0. */
  usage?: MiniMaxSettlementUsage | null;
  /** Raw provider usage record, preserved by reference for the caller's record. */
  rawUsage?: unknown;
};

export type MiniMaxSettlementInput = {
  rateSnapshot: MiniMaxRateSnapshot;
  operation: MiniMaxOperation;
  regenerationRoute?: MiniMaxRegenerationRoute;
  tasks: readonly MiniMaxSettlementTask[];
};

export type MiniMaxTaskSettlement = {
  segmentIndex: number;
  operation: MiniMaxOperation;
  resolution: Resolution;
  evidence: "usage_calculated" | "partial" | "unknown";
  provisional: boolean;
  amountMicroUsd: MicroUsd | null;
  lines: MicroCostLine[];
  normalizedUsage: NormalizedMiniMaxUsage;
  rawUsage: unknown;
  requested: {
    outputSeconds: number;
    inputVideoSeconds: number | null;
    imageCount: number | null;
  };
  findings: CostFinding[];
  compatibleEstimate: CostEstimate | null;
};

export type MiniMaxSettlementResult = {
  kind: "settlement";
  provider: "minimax";
  operation: MiniMaxOperation;
  regenerationRoute: MiniMaxRegenerationRoute | null;
  basis: RateBasis;
  precisionPolicy: CostPrecisionPolicy;
  tasks: MiniMaxTaskSettlement[];
  /** Sum of resolved tasks; null when no task has confirmed usage (never a fabricated 0). */
  confirmedMicroUsd: MicroUsd | null;
  confirmedUsd: number | null;
  /** Confirmed total only when every task resolved; otherwise null. */
  amountMicroUsd: MicroUsd | null;
  provisional: boolean;
  unresolvedSegments: number[];
  lines: MicroCostLine[];
  findings: CostFinding[];
  compatibleEstimate: CostEstimate | null;
};

// ---------------------------------------------------------------- voice input/output

export type VoiceEffectivePlanInput = {
  /** User's own effective plan rate from Settings, in micro-USD per 1,000 characters. */
  ratePer1kCharsMicroUsd: MicroUsd;
  /** Captured provider model multiplier; used only for this user estimate. */
  modelMultiplier?: number;
};

export type VoiceEffectivePlanEstimate = {
  basis: "user_effective_plan";
  ratePer1kCharsMicroUsd: MicroUsd;
  modelMultiplier: number;
  amountMicroUsd: MicroUsd;
  amountUsd: number;
};

export type VoiceQuoteInput = {
  rateSnapshot: ElevenLabsRateSnapshot;
  modelId: string;
  /** Raw input text: counted by Unicode code point, not UTF-16 code units. */
  inputText: string;
  /** Opaque provider consumption units, preserved separately from list USD. */
  reportedConsumption?: unknown;
  effectivePlan?: VoiceEffectivePlanInput;
};

export type VoiceQuoteResult = {
  kind: "estimate";
  provider: "elevenlabs";
  basis: RateBasis;
  precisionPolicy: CostPrecisionPolicy;
  modelId: string;
  inputCharacters: number;
  listCostMicroUsd: MicroUsd;
  listCostUsd: number;
  reportedConsumption: unknown;
  effectivePlanEstimate: VoiceEffectivePlanEstimate | null;
  policyNote: string;
  compatibleEstimate: CostEstimate;
};

export type VoiceSettlementInput = {
  rateSnapshot: ElevenLabsRateSnapshot;
  modelId: string;
  /** Raw submitted character count. `null`/absent means not established. */
  inputCharacters?: number | null;
  /** Raw submitted text; counted by Unicode code point when supplied. */
  inputText?: string | null;
  /** Opaque provider consumption units, preserved separately from list USD. */
  reportedConsumption?: unknown;
  effectivePlan?: VoiceEffectivePlanInput;
};

export type VoiceSettlementResult = {
  kind: "settlement";
  provider: "elevenlabs";
  basis: RateBasis;
  precisionPolicy: CostPrecisionPolicy;
  modelId: string;
  inputCharacters: number | null;
  listCostMicroUsd: MicroUsd | null;
  listCostUsd: number | null;
  reportedConsumption: unknown;
  consumptionEvidence: "reported" | "missing";
  effectivePlanEstimate: VoiceEffectivePlanEstimate | null;
  evidence: "usage_calculated" | "unknown";
  provisional: boolean;
  findings: CostFinding[];
  compatibleEstimate: CostEstimate | null;
};

// ---------------------------------------------------------------- known-zero local operations

export const LOCAL_ZERO_OPERATIONS = [
  "upload_cache",
  "compilation",
  "assembly",
  "compare",
  "contact_sheet",
  "delivery_remix",
  "voice_file_reuse",
] as const;
export type LocalZeroOperation = (typeof LOCAL_ZERO_OPERATIONS)[number];

export type KnownZeroCharge = {
  kind: "known_zero";
  operation: LocalZeroOperation;
  amountMicroUsd: 0;
  amountUsd: 0;
  evidence: "confirmed_zero";
  basis: string;
};

// ---------------------------------------------------------------- validation + exact arithmetic

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const SAFE_EPSILON = 1e-6;

function fail(message: string): never {
  throw new Error(message);
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${field} must be a non-empty string.`);
  return value;
}

function assertNonNegativeFinite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${field} must be a nonnegative finite number (got ${String(value)}).`);
  }
  return value;
}

function assertNonNegativeInteger(value: unknown, field: string): number {
  const numeric = assertNonNegativeFinite(value, field);
  if (!Number.isInteger(numeric)) fail(`${field} must be a nonnegative integer (got ${String(value)}).`);
  if (!Number.isSafeInteger(numeric)) fail(`${field} is outside the safe integer range (got ${String(value)}).`);
  return numeric;
}

function assertMicroRate(value: unknown, field: string): MicroUsd {
  return assertNonNegativeInteger(value, field);
}

function assertResolution(value: unknown, field: string): Resolution {
  if (value !== "768P" && value !== "2K") fail(`${field} must be "768P" or "2K" (got ${String(value)}).`);
  return value;
}

/** Exact decimal fraction from a JS number's shortest round-trip decimal representation. */
function decimalFraction(value: number, field: string): { numerator: bigint; denominator: bigint } {
  assertNonNegativeFinite(value, field);
  const text = value.toString();
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) fail(`${field} cannot be represented as an exact decimal (got ${text}).`);
  const whole = match[1];
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? 0);
  let numerator = BigInt(whole + fraction);
  let denominator = 10n ** BigInt(fraction.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  return { numerator, denominator };
}

/** ceil(quantity * rate / rateUnitQuantity) as a safe integer micro-USD amount. */
function exactCeilMicro(quantity: number, rateMicroUsd: MicroUsd, rateUnitQuantity: number, field: string): MicroUsd {
  const q = decimalFraction(quantity, `${field} quantity`);
  const rate = assertMicroRate(rateMicroUsd, `${field} rate`);
  const unit = assertNonNegativeInteger(rateUnitQuantity, `${field} rate unit`);
  if (unit === 0) fail(`${field} rate unit must be greater than zero.`);
  const numerator = q.numerator * BigInt(rate);
  const denominator = q.denominator * BigInt(unit);
  const amount = (numerator + denominator - 1n) / denominator;
  if (amount > MAX_SAFE) fail(`${field} exceeds the safe integer micro-USD range.`);
  return Number(amount);
}

function addSafe(amounts: readonly MicroUsd[], field: string): MicroUsd {
  let total = 0n;
  for (const amount of amounts) total += BigInt(assertNonNegativeInteger(amount, field));
  if (total > MAX_SAFE) fail(`${field} exceeds the safe integer micro-USD range.`);
  return Number(total);
}

/** Sum already-computed integer micro-USD amounts without losing precision. */
export function sumMicroUsd(amounts: readonly MicroUsd[], field = "totalMicroUsd"): MicroUsd {
  return addSafe(amounts, field);
}

function ceilWholeSeconds(value: number, field: string): number {
  assertNonNegativeFinite(value, field);
  const seconds = Math.ceil(value);
  if (!Number.isSafeInteger(seconds)) fail(`${field} is outside the safe integer second range.`);
  return seconds;
}

function usdOf(micro: MicroUsd): number {
  return micro / 1_000_000;
}

function basisOf(snapshot: MiniMaxRateSnapshot | ElevenLabsRateSnapshot): RateBasis {
  if (!snapshot || typeof snapshot !== "object") fail("A rate snapshot is required.");
  if (snapshot.provider !== "minimax" && snapshot.provider !== "elevenlabs") {
    fail(`Unknown rate snapshot provider ${String((snapshot as { provider?: unknown }).provider)}.`);
  }
  return {
    provider: snapshot.provider,
    rateVersion: assertNonEmptyString(snapshot.version, "rate snapshot version"),
    sourceUrl: assertNonEmptyString(snapshot.sourceUrl, "rate snapshot sourceUrl"),
    checkedAtIsoDate: assertNonEmptyString(snapshot.checkedAtIsoDate, "rate snapshot checkedAtIsoDate"),
  };
}

/** Public basis helper so a caller can persist the exact version behind amounts. */
export function rateBasisOf(snapshot: MiniMaxRateSnapshot | ElevenLabsRateSnapshot): RateBasis {
  return basisOf(snapshot);
}

function assertMiniMaxSnapshot(snapshot: MiniMaxRateSnapshot): void {
  if (!snapshot || typeof snapshot !== "object" || snapshot.provider !== "minimax") {
    fail("MiniMax cost arithmetic requires a MiniMax rate snapshot; the supplied rates belong to another provider.");
  }
  basisOf(snapshot);
  const rates = snapshot.rates as unknown as {
    outputPerSecondMicroUsd?: Record<string, unknown>;
    inputVideoPerSecondMicroUsd?: Record<string, unknown>;
    freeReferenceImages?: unknown;
    extraReferenceImageMicroUsd?: unknown;
    regeneration?: {
      outputPerSecondMicroUsd?: unknown;
      inputVideoPerSecondMicroUsd?: unknown;
      extraReferenceImageMicroUsd?: unknown;
    };
    audioReferenceMicroUsd?: unknown;
  };
  if (!rates || typeof rates !== "object") fail("MiniMax rate snapshot is missing rates.");
  assertMicroRate(rates.outputPerSecondMicroUsd?.["768P"], "rates.outputPerSecondMicroUsd.768P");
  assertMicroRate(rates.outputPerSecondMicroUsd?.["2K"], "rates.outputPerSecondMicroUsd.2K");
  assertMicroRate(rates.inputVideoPerSecondMicroUsd?.["768P"], "rates.inputVideoPerSecondMicroUsd.768P");
  assertMicroRate(rates.inputVideoPerSecondMicroUsd?.["2K"], "rates.inputVideoPerSecondMicroUsd.2K");
  assertNonNegativeInteger(rates.freeReferenceImages, "rates.freeReferenceImages");
  assertMicroRate(rates.extraReferenceImageMicroUsd, "rates.extraReferenceImageMicroUsd");
  if (!rates.regeneration || typeof rates.regeneration !== "object") fail("MiniMax rate snapshot is missing regeneration rates.");
  assertMicroRate(rates.regeneration.outputPerSecondMicroUsd, "rates.regeneration.outputPerSecondMicroUsd");
  assertMicroRate(rates.regeneration.inputVideoPerSecondMicroUsd, "rates.regeneration.inputVideoPerSecondMicroUsd");
  assertMicroRate(rates.regeneration.extraReferenceImageMicroUsd, "rates.regeneration.extraReferenceImageMicroUsd");
  assertMicroRate(rates.audioReferenceMicroUsd, "rates.audioReferenceMicroUsd");
}

function assertElevenLabsSnapshot(snapshot: ElevenLabsRateSnapshot): void {
  if (!snapshot || typeof snapshot !== "object" || snapshot.provider !== "elevenlabs") {
    fail("Voice cost arithmetic requires an ElevenLabs rate snapshot; the supplied rates belong to another provider.");
  }
  basisOf(snapshot);
  if (!snapshot.per1kCharsMicroUsdByModel || typeof snapshot.per1kCharsMicroUsdByModel !== "object") {
    fail("ElevenLabs rate snapshot is missing per1kCharsMicroUsdByModel.");
  }
}

function assertOperation(value: unknown): MiniMaxOperation {
  if (!MINIMAX_OPERATIONS.includes(value as MiniMaxOperation)) {
    fail(`Unknown MiniMax operation ${String(value)}; expected one of ${MINIMAX_OPERATIONS.join(", ")}.`);
  }
  return value as MiniMaxOperation;
}

function assertRegenerationRoute(value: unknown): MiniMaxRegenerationRoute | null {
  if (value == null) return null;
  if (value !== "source_task_id" && value !== "base_video") {
    fail(`Unknown regeneration route ${String(value)}; expected source_task_id or base_video.`);
  }
  return value;
}

function assertUniqueSegments(tasks: readonly { segmentIndex: number }[]): void {
  if (!Array.isArray(tasks) || tasks.length === 0) fail("At least one provider task is required.");
  const seen = new Set<number>();
  for (const task of tasks) {
    const index = assertNonNegativeInteger(task.segmentIndex, "task.segmentIndex");
    if (seen.has(index)) fail(`Duplicate segmentIndex ${index}; each provider task must be distinct.`);
    seen.add(index);
  }
}

function assertSingleResolution(tasks: readonly { resolution: Resolution }[]): Resolution {
  assertResolution(tasks[0]?.resolution, "task.resolution");
  const resolution = tasks[0].resolution;
  for (const task of tasks) {
    if (assertResolution(task.resolution, "task.resolution") !== resolution) {
      fail("All tasks in one logical job must use the same resolution.");
    }
  }
  return resolution;
}

type RateSet = {
  outputRate: MicroUsd;
  inputRate: MicroUsd;
  extraImageRate: MicroUsd;
  freeImages: number;
};

function rateSetFor(snapshot: MiniMaxRateSnapshot, operation: MiniMaxOperation, resolution: Resolution): RateSet {
  const rates = snapshot.rates;
  if (operation === "regenerate") {
    return {
      outputRate: rates.regeneration.outputPerSecondMicroUsd,
      inputRate: rates.regeneration.inputVideoPerSecondMicroUsd,
      extraImageRate: rates.regeneration.extraReferenceImageMicroUsd,
      freeImages: rates.freeReferenceImages,
    };
  }
  return {
    outputRate: rates.outputPerSecondMicroUsd[resolution],
    inputRate: rates.inputVideoPerSecondMicroUsd[resolution],
    extraImageRate: rates.extraReferenceImageMicroUsd,
    freeImages: rates.freeReferenceImages,
  };
}

function makeLine(input: {
  label: string;
  kind: MicroCostLineKind;
  segmentIndex: number | null;
  quantity: number;
  unit: "s" | "img" | "chars";
  rateMicroUsd: MicroUsd;
  rateUnitQuantity: number;
}): MicroCostLine {
  const amountMicroUsd = exactCeilMicro(input.quantity, input.rateMicroUsd, input.rateUnitQuantity, input.label);
  return {
    label: input.label,
    kind: input.kind,
    segmentIndex: input.segmentIndex,
    quantity: input.quantity,
    unit: input.unit,
    rateMicroUsd: input.rateMicroUsd,
    rateUnitQuantity: input.rateUnitQuantity,
    amountMicroUsd,
  };
}

function taskTotal(lines: readonly MicroCostLine[]): MicroUsd {
  return addSafe(lines.map((line) => line.amountMicroUsd), "task amount");
}

function toCostLine(line: MicroCostLine): CostLine {
  return {
    label: line.label,
    qty: line.quantity,
    unit: line.unit,
    rate: line.rateMicroUsd / line.rateUnitQuantity / 1_000_000,
    usd: usdOf(line.amountMicroUsd),
  };
}

function minimaxEstimate(input: {
  lines: readonly MicroCostLine[];
  totalMicroUsd: MicroUsd;
  seconds: number;
  notes: readonly string[];
}): CostEstimate {
  return {
    provider: "minimax",
    totalUsd: usdOf(input.totalMicroUsd),
    lines: input.lines.map(toCostLine),
    units: { kind: "seconds", value: input.seconds },
    notes: [...input.notes],
  };
}

function voiceEstimate(input: {
  lines: readonly MicroCostLine[];
  totalMicroUsd: MicroUsd;
  characters: number;
  notes: readonly string[];
}): CostEstimate {
  return {
    provider: "elevenlabs",
    totalUsd: usdOf(input.totalMicroUsd),
    lines: input.lines.map(toCostLine),
    units: { kind: "characters", value: input.characters },
    notes: [...input.notes],
  };
}

// ---------------------------------------------------------------- MiniMax quotes (§8.1)

/**
 * Price a single provider task or a multi-segment aggregate. Every task gets its own first-five
 * image allowance. `V` counts only ORIGINAL reference-video seconds; `baseVideoSeconds` is always
 * excluded. The caller chooses the operation; `reroll` is priced as a fresh create.
 */
export function quoteMiniMax(input: MiniMaxQuoteInput): MiniMaxQuoteResult {
  const snapshot = input.rateSnapshot;
  assertMiniMaxSnapshot(snapshot);
  const operation = assertOperation(input.operation);
  const route = assertRegenerationRoute(input.regenerationRoute);
  if (route && operation !== "regenerate") fail("A regeneration route is only valid for the regenerate operation.");
  assertUniqueSegments(input.tasks);
  const resolution = assertSingleResolution(input.tasks);
  const rates = rateSetFor(snapshot, operation, resolution);
  const basis = basisOf(snapshot);

  const tasks: MiniMaxTaskQuote[] = input.tasks.map((task) => {
    const outputSeconds = assertNonNegativeInteger(task.outputSeconds, "task.outputSeconds");
    const requestedOutputSeconds = outputSeconds;
    const imageCount = assertNonNegativeInteger(task.imageCount ?? 0, "task.imageCount");
    const rawClips = [...(task.originalInputVideoClipsSeconds ?? [])].map((clip, i) =>
      assertNonNegativeFinite(clip, `task.originalInputVideoClipsSeconds[${i}]`),
    );
    const clips = rawClips.map((clip, i) => ceilWholeSeconds(clip, `task.originalInputVideoClipsSeconds[${i}]`));
    const billedOriginalInputSeconds = addSafe(clips, "task input video seconds");
    const baseVideoSecondsExcluded = assertNonNegativeFinite(task.baseVideoSeconds ?? 0, "task.baseVideoSeconds");
    const freeImageCount = Math.min(imageCount, rates.freeImages);
    const billableImageCount = Math.max(0, imageCount - rates.freeImages);
    const tag = input.tasks.length > 1 ? `Seg ${task.segmentIndex + 1} · ` : "";

    const lines: MicroCostLine[] = [];
    if (outputSeconds > 0) {
      lines.push(
        makeLine({
          label: `${tag}${operation === "regenerate" ? "Regenerated output" : "Output video"} @${resolution}`,
          kind: "output_video",
          segmentIndex: task.segmentIndex,
          quantity: outputSeconds,
          unit: "s",
          rateMicroUsd: rates.outputRate,
          rateUnitQuantity: 1,
        }),
      );
    }
    if (billedOriginalInputSeconds > 0) {
      lines.push(
        makeLine({
          label: `${tag}Original reference video (each clip rounded up)`,
          kind: "original_input_video",
          segmentIndex: task.segmentIndex,
          quantity: billedOriginalInputSeconds,
          unit: "s",
          rateMicroUsd: rates.inputRate,
          rateUnitQuantity: 1,
        }),
      );
    }
    if (billableImageCount > 0) {
      lines.push(
        makeLine({
          label: `${tag}Reference images beyond ${rates.freeImages}`,
          kind: "extra_reference_images",
          segmentIndex: task.segmentIndex,
          quantity: billableImageCount,
          unit: "img",
          rateMicroUsd: rates.extraImageRate,
          rateUnitQuantity: 1,
        }),
      );
    }

    return {
      segmentIndex: task.segmentIndex,
      operation,
      resolution,
      requestedOutputSeconds,
      billedOutputSeconds: outputSeconds,
      originalInputClipsSeconds: rawClips,
      roundedInputClipsSeconds: clips,
      billedOriginalInputSeconds,
      imageCount,
      freeImageCount,
      billableImageCount,
      baseVideoSecondsExcluded,
      lines,
      totalMicroUsd: taskTotal(lines),
    };
  });

  const totalMicroUsd = addSafe(tasks.map((task) => task.totalMicroUsd), "quote total");
  const seconds = addSafe(
    tasks.flatMap((task) => [task.billedOutputSeconds, task.billedOriginalInputSeconds]),
    "quote seconds",
  );
  const lines = tasks.flatMap((task) => task.lines);
  const notes = [
    CONSERVATIVE_QUOTE_NOTE,
    `Rate version ${basis.rateVersion} (${basis.sourceUrl}, checked ${basis.checkedAtIsoDate}).`,
    `Each of ${tasks.length} provider task(s) has its own first-${rates.freeImages}-image allowance.`,
  ];
  if (operation === "regenerate") {
    notes.push("Regeneration prices original inputs; base_video is excluded. Source-task and base-video routes use the same formula.");
  }
  if (operation === "reroll") notes.push("Reroll is a new complete create charge, not a retry fee.");
  if (tasks.some((task) => task.baseVideoSecondsExcluded > 0)) notes.push("Reported base_video seconds were excluded from V.");

  return {
    kind: "estimate",
    provider: "minimax",
    operation,
    regenerationRoute: route,
    basis,
    precisionPolicy: COST_PRECISION_POLICY,
    policyNote: CONSERVATIVE_QUOTE_NOTE,
    tasks,
    lines,
    totalMicroUsd,
    totalUsd: usdOf(totalMicroUsd),
    compatibleEstimate: minimaxEstimate({ lines, totalMicroUsd, seconds, notes }),
  };
}

// ---------------------------------------------------------------- MiniMax settlement (§8.1)

function normalizeUsage(usage: MiniMaxSettlementUsage | null | undefined): NormalizedMiniMaxUsage {
  if (usage == null) {
    return { outputSeconds: null, inputVideoSeconds: null, imageCount: null, baseVideoSeconds: null };
  }
  const outputSeconds =
    usage.outputSeconds == null ? null : assertNonNegativeFinite(usage.outputSeconds, "usage.outputSeconds");
  const inputVideoSeconds =
    usage.inputVideoSeconds == null ? null : assertNonNegativeFinite(usage.inputVideoSeconds, "usage.inputVideoSeconds");
  const imageCount =
    usage.imageCount == null ? null : assertNonNegativeInteger(usage.imageCount, "usage.imageCount");
  const baseVideoSeconds =
    usage.baseVideoSeconds == null ? null : assertNonNegativeFinite(usage.baseVideoSeconds, "usage.baseVideoSeconds");
  return { outputSeconds, inputVideoSeconds, imageCount, baseVideoSeconds };
}

function mismatchFindings(
  rawUsage: unknown,
  normalized: NormalizedMiniMaxUsage,
  segmentIndex: number,
): CostFinding[] {
  if (!rawUsage || typeof rawUsage !== "object") return [];
  const raw = rawUsage as Record<string, unknown>;
  const pairs: Array<[keyof NormalizedMiniMaxUsage, string]> = [
    ["outputSeconds", "output_seconds"],
    ["inputVideoSeconds", "input_seconds"],
    ["imageCount", "input_image_count"],
  ];
  const findings: CostFinding[] = [];
  for (const [normalizedKey, rawKey] of pairs) {
    const rawValue = raw[rawKey];
    const normalizedValue = normalized[normalizedKey];
    if (typeof rawValue === "number" && normalizedValue != null && Math.abs(rawValue - normalizedValue) > SAFE_EPSILON) {
      findings.push({
        code: "normalized_usage_mismatch",
        segmentIndex,
        message: `Normalized ${normalizedKey}=${normalizedValue} disagrees with raw ${rawKey}=${rawValue}; raw usage is preserved for reconciliation.`,
        reported: rawValue,
        expected: normalizedValue,
      });
    }
  }
  return findings;
}

function settlementFinding(
  code: CostFindingCode,
  segmentIndex: number | null,
  message: string,
  reported: number | string | null,
  expected: number | string | null,
): CostFinding {
  return { code, segmentIndex, message, reported, expected };
}

/**
 * Price provider-reported usage with the same documented formula, without rounding the
 * quantities. Missing or partial usage is returned provisionally with a null amount; zero is
 * never fabricated. Out-of-contract quantities are still priced at the contract rate and
 * flagged for the caller to reconcile.
 */
export function settleMiniMax(input: MiniMaxSettlementInput): MiniMaxSettlementResult {
  const snapshot = input.rateSnapshot;
  assertMiniMaxSnapshot(snapshot);
  const operation = assertOperation(input.operation);
  const route = assertRegenerationRoute(input.regenerationRoute);
  if (route && operation !== "regenerate") fail("A regeneration route is only valid for the regenerate operation.");
  assertUniqueSegments(input.tasks);
  const resolution = assertSingleResolution(input.tasks);
  const rates = rateSetFor(snapshot, operation, resolution);
  const basis = basisOf(snapshot);

  const tasks: MiniMaxTaskSettlement[] = input.tasks.map((task) => {
    const requestedOutputSeconds = assertNonNegativeInteger(task.requestedOutputSeconds, "task.requestedOutputSeconds");
    const requestedInputVideoSeconds =
      task.requestedInputVideoSeconds == null
        ? null
        : assertNonNegativeFinite(task.requestedInputVideoSeconds, "task.requestedInputVideoSeconds");
    const requestedImageCount =
      task.requestedImageCount == null
        ? null
        : assertNonNegativeInteger(task.requestedImageCount, "task.requestedImageCount");
    const normalized = normalizeUsage(task.usage);
    const findings: CostFinding[] = mismatchFindings(task.rawUsage, normalized, task.segmentIndex);
    if (normalized.baseVideoSeconds != null && normalized.baseVideoSeconds > 0) {
      findings.push(
        settlementFinding(
          "base_video_excluded_from_pricing",
          task.segmentIndex,
          "Regeneration base_video seconds are excluded from V; only original inputs are priced.",
          normalized.baseVideoSeconds,
          0,
        ),
      );
    }

    const missing: string[] = [];
    if (normalized.outputSeconds == null) missing.push("output_seconds");
    if (normalized.inputVideoSeconds == null) missing.push("input_seconds");
    if (normalized.imageCount == null) missing.push("input_image_count");

    if (missing.length > 0) {
      const evidence = missing.length === 3 ? "unknown" : "partial";
      findings.push(
        settlementFinding(
          evidence === "unknown" ? "missing_usage" : "partial_usage",
          task.segmentIndex,
          `Usage is ${evidence}; no amount is calculated and the reservation must stay held. Missing: ${missing.join(", ")}.`,
          missing.join(", "),
          null,
        ),
      );
      return {
        segmentIndex: task.segmentIndex,
        operation,
        resolution,
        evidence,
        provisional: true,
        amountMicroUsd: null,
        lines: [],
        normalizedUsage: normalized,
        rawUsage: task.rawUsage ?? null,
        requested: {
          outputSeconds: requestedOutputSeconds,
          inputVideoSeconds: requestedInputVideoSeconds,
          imageCount: requestedImageCount,
        },
        findings,
        compatibleEstimate: null,
      };
    }

    const outputSeconds = normalized.outputSeconds!;
    const inputVideoSeconds = normalized.inputVideoSeconds!;
    const imageCount = normalized.imageCount!;
    if (outputSeconds > requestedOutputSeconds + SAFE_EPSILON) {
      findings.push(
        settlementFinding(
          "output_seconds_outside_request",
          task.segmentIndex,
          `Provider reported ${outputSeconds} output seconds for a ${requestedOutputSeconds} s request; priced at the contract rate and flagged for reconciliation.`,
          outputSeconds,
          requestedOutputSeconds,
        ),
      );
    }
    if (requestedInputVideoSeconds != null && inputVideoSeconds > requestedInputVideoSeconds + SAFE_EPSILON) {
      findings.push(
        settlementFinding(
          "input_seconds_outside_manifest",
          task.segmentIndex,
          `Provider reported ${inputVideoSeconds} original input seconds versus ${requestedInputVideoSeconds} in the request manifest.`,
          inputVideoSeconds,
          requestedInputVideoSeconds,
        ),
      );
    }
    if (requestedImageCount != null && imageCount > requestedImageCount) {
      findings.push(
        settlementFinding(
          "image_count_outside_manifest",
          task.segmentIndex,
          `Provider reported ${imageCount} images versus ${requestedImageCount} in the request manifest.`,
          imageCount,
          requestedImageCount,
        ),
      );
    }

    const freeImageCount = Math.min(imageCount, rates.freeImages);
    const billableImageCount = Math.max(0, imageCount - rates.freeImages);
    const tag = input.tasks.length > 1 ? `Seg ${task.segmentIndex + 1} · ` : "";
    const lines: MicroCostLine[] = [];
    if (outputSeconds > 0) {
      lines.push(
        makeLine({
          label: `${tag}${operation === "regenerate" ? "Regenerated output" : "Output video"} @${resolution} (reported usage)`,
          kind: "output_video",
          segmentIndex: task.segmentIndex,
          quantity: outputSeconds,
          unit: "s",
          rateMicroUsd: rates.outputRate,
          rateUnitQuantity: 1,
        }),
      );
    }
    if (inputVideoSeconds > 0) {
      lines.push(
        makeLine({
          label: `${tag}Original reference video (reported usage)`,
          kind: "original_input_video",
          segmentIndex: task.segmentIndex,
          quantity: inputVideoSeconds,
          unit: "s",
          rateMicroUsd: rates.inputRate,
          rateUnitQuantity: 1,
        }),
      );
    }
    if (billableImageCount > 0) {
      lines.push(
        makeLine({
          label: `${tag}Reference images beyond ${rates.freeImages} (reported usage)`,
          kind: "extra_reference_images",
          segmentIndex: task.segmentIndex,
          quantity: billableImageCount,
          unit: "img",
          rateMicroUsd: rates.extraImageRate,
          rateUnitQuantity: 1,
        }),
      );
    }
    const amountMicroUsd = taskTotal(lines);
    return {
      segmentIndex: task.segmentIndex,
      operation,
      resolution,
      evidence: "usage_calculated",
      provisional: false,
      amountMicroUsd,
      lines,
      normalizedUsage: normalized,
      rawUsage: task.rawUsage ?? null,
      requested: {
        outputSeconds: requestedOutputSeconds,
        inputVideoSeconds: requestedInputVideoSeconds,
        imageCount: requestedImageCount,
      },
      findings,
      compatibleEstimate: minimaxEstimate({
        lines,
        totalMicroUsd: amountMicroUsd,
        seconds: outputSeconds + inputVideoSeconds,
        notes: [
          `Settlement uses provider-reported quantities without rounding; rate version ${basis.rateVersion}.`,
          `First ${rates.freeImages} images are free for this task (${freeImageCount} free, ${billableImageCount} billable).`,
        ],
      }),
    };
  });

  const resolved = tasks.filter((task) => task.amountMicroUsd != null);
  const confirmedMicroUsd = resolved.length
    ? addSafe(resolved.map((task) => task.amountMicroUsd!), "confirmed settlement amount")
    : null;
  const provisional = tasks.some((task) => task.provisional);
  const unresolvedSegments = tasks.filter((task) => task.amountMicroUsd == null).map((task) => task.segmentIndex);
  const lines = resolved.flatMap((task) => task.lines);
  const findings = tasks.flatMap((task) => task.findings);
  const notes = [
    "Provider-reported usage; no whole-second rounding. Partial or missing usage stays provisional and reserved.",
    `Rate version ${basis.rateVersion} (${basis.sourceUrl}, checked ${basis.checkedAtIsoDate}).`,
  ];
  if (provisional) notes.push(`Unresolved segment(s): ${unresolvedSegments.join(", ")}; no amount is fabricated for them.`);
  const compatibleEstimate =
    confirmedMicroUsd == null
      ? null
      : minimaxEstimate({
          lines,
          totalMicroUsd: confirmedMicroUsd,
          seconds: resolved.reduce(
            (sum, task) => sum + (task.normalizedUsage.outputSeconds ?? 0) + (task.normalizedUsage.inputVideoSeconds ?? 0),
            0,
          ),
          notes,
        });

  return {
    kind: "settlement",
    provider: "minimax",
    operation,
    regenerationRoute: route,
    basis,
    precisionPolicy: COST_PRECISION_POLICY,
    tasks,
    confirmedMicroUsd,
    confirmedUsd: confirmedMicroUsd == null ? null : usdOf(confirmedMicroUsd),
    amountMicroUsd: provisional ? null : confirmedMicroUsd,
    provisional,
    unresolvedSegments,
    lines,
    findings,
    compatibleEstimate,
  };
}

// ---------------------------------------------------------------- voice (§8.1)

/** Count submitted raw input characters by Unicode code point (not UTF-16 code units). */
export function countVoiceCharacters(text: string): number {
  if (typeof text !== "string") fail("inputText must be a string.");
  const count = Array.from(text).length;
  if (!Number.isSafeInteger(count)) fail("inputText is too long to count safely.");
  return count;
}

function voiceRate(snapshot: ElevenLabsRateSnapshot, modelId: string): MicroUsd {
  if (typeof modelId !== "string" || modelId.trim() === "") fail("modelId must be a non-empty string.");
  if (!Object.prototype.hasOwnProperty.call(snapshot.per1kCharsMicroUsdByModel, modelId)) {
    fail(`Unknown ElevenLabs model rate for "${modelId}"; add a reviewed rate version instead of guessing a price.`);
  }
  return assertMicroRate(snapshot.per1kCharsMicroUsdByModel[modelId], `per1kCharsMicroUsdByModel.${modelId}`);
}

function effectivePlanEstimate(
  characters: number,
  plan: VoiceEffectivePlanInput | undefined,
): VoiceEffectivePlanEstimate | null {
  if (!plan) return null;
  const ratePer1k = assertMicroRate(plan.ratePer1kCharsMicroUsd, "effectivePlan.ratePer1kCharsMicroUsd");
  const multiplier = plan.modelMultiplier == null ? 1 : assertNonNegativeFinite(plan.modelMultiplier, "effectivePlan.modelMultiplier");
  const chars = decimalFraction(characters, "effective plan characters");
  const mult = decimalFraction(multiplier, "effective plan modelMultiplier");
  const numerator = chars.numerator * mult.numerator * BigInt(ratePer1k);
  const denominator = chars.denominator * mult.denominator * 1000n;
  const amount = (numerator + denominator - 1n) / denominator;
  if (amount > MAX_SAFE) fail("effective plan estimate exceeds the safe integer micro-USD range.");
  const amountMicroUsd = Number(amount);
  return {
    basis: "user_effective_plan",
    ratePer1kCharsMicroUsd: ratePer1k,
    modelMultiplier: multiplier,
    amountMicroUsd,
    amountUsd: usdOf(amountMicroUsd),
  };
}

/**
 * Quote ElevenLabs voice at the model-specific LIST price. Raw input characters are counted
 * separately from `reportedConsumption`, which stays opaque. An optional user effective-plan
 * estimate captures the provider model multiplier; the multiplier is never applied to the list
 * price because that price is already model-specific.
 */
export function quoteVoice(input: VoiceQuoteInput): VoiceQuoteResult {
  const snapshot = input.rateSnapshot;
  assertElevenLabsSnapshot(snapshot);
  const basis = basisOf(snapshot);
  const rate = voiceRate(snapshot, input.modelId);
  const characters = countVoiceCharacters(input.inputText);
  const listCostMicroUsd = exactCeilMicro(characters, rate, 1000, `voice list cost ${input.modelId}`);
  const line = makeLine({
    label: `Input characters · ${input.modelId} list price`,
    kind: "voice_input_characters",
    segmentIndex: null,
    quantity: characters,
    unit: "chars",
    rateMicroUsd: rate,
    rateUnitQuantity: 1000,
  });
  if (line.amountMicroUsd !== listCostMicroUsd) fail("Voice line arithmetic disagreed with its total.");
  const effective = effectivePlanEstimate(characters, input.effectivePlan);
  const notes = [
    LIST_PRICE_NOTE,
    `Rate version ${basis.rateVersion} (${basis.sourceUrl}, checked ${basis.checkedAtIsoDate}).`,
    `Model-specific list rate ${rate} micro-USD per 1,000 characters; no model multiplier is applied to it.`,
  ];
  if (effective) notes.push(`Separate user effective-plan estimate: ${effective.amountMicroUsd} micro-USD.`);
  return {
    kind: "estimate",
    provider: "elevenlabs",
    basis,
    precisionPolicy: COST_PRECISION_POLICY,
    modelId: input.modelId,
    inputCharacters: characters,
    listCostMicroUsd,
    listCostUsd: usdOf(listCostMicroUsd),
    reportedConsumption: input.reportedConsumption ?? null,
    effectivePlanEstimate: effective,
    policyNote: LIST_PRICE_NOTE,
    compatibleEstimate: voiceEstimate({ lines: [line], totalMicroUsd: listCostMicroUsd, characters, notes }),
  };
}

/**
 * Settle voice from established raw input characters. Missing characters are provisional/null;
 * absent provider consumption is preserved as missing evidence but does not invent a list price.
 */
export function settleVoice(input: VoiceSettlementInput): VoiceSettlementResult {
  const snapshot = input.rateSnapshot;
  assertElevenLabsSnapshot(snapshot);
  const basis = basisOf(snapshot);
  const rate = voiceRate(snapshot, input.modelId);
  const fromText = input.inputText == null ? null : countVoiceCharacters(input.inputText);
  const fromCount =
    input.inputCharacters == null ? null : assertNonNegativeInteger(input.inputCharacters, "inputCharacters");
  if (fromText != null && fromCount != null && fromText !== fromCount) {
    fail(`inputCharacters (${fromCount}) does not match the supplied inputText (${fromText} Unicode characters).`);
  }
  const characters = fromText ?? fromCount;
  const reportedConsumption = input.reportedConsumption ?? null;
  const consumptionEvidence = reportedConsumption == null ? "missing" : "reported";
  const findings: CostFinding[] = [];
  if (consumptionEvidence === "missing") {
    findings.push(
      settlementFinding(
        "reported_consumption_missing",
        null,
        "No provider consumption units were reported; they remain separate from the list-price calculation.",
        null,
        null,
      ),
    );
  }

  if (characters == null) {
    findings.push(
      settlementFinding(
        "missing_usage",
        null,
        "Raw input characters are not established; the list-price amount stays provisional instead of being fabricated.",
        null,
        null,
      ),
    );
    return {
      kind: "settlement",
      provider: "elevenlabs",
      basis,
      precisionPolicy: COST_PRECISION_POLICY,
      modelId: input.modelId,
      inputCharacters: null,
      listCostMicroUsd: null,
      listCostUsd: null,
      reportedConsumption,
      consumptionEvidence,
      effectivePlanEstimate: null,
      evidence: "unknown",
      provisional: true,
      findings,
      compatibleEstimate: null,
    };
  }

  const listCostMicroUsd = exactCeilMicro(characters, rate, 1000, `voice settlement ${input.modelId}`);
  const line = makeLine({
    label: `Input characters · ${input.modelId} list price`,
    kind: "voice_input_characters",
    segmentIndex: null,
    quantity: characters,
    unit: "chars",
    rateMicroUsd: rate,
    rateUnitQuantity: 1000,
  });
  const effective = effectivePlanEstimate(characters, input.effectivePlan);
  const notes = [
    LIST_PRICE_NOTE,
    `Settlement list cost from ${characters} raw Unicode input characters; reported consumption is recorded separately.`,
    `Rate version ${basis.rateVersion} (${basis.sourceUrl}, checked ${basis.checkedAtIsoDate}).`,
  ];
  return {
    kind: "settlement",
    provider: "elevenlabs",
    basis,
    precisionPolicy: COST_PRECISION_POLICY,
    modelId: input.modelId,
    inputCharacters: characters,
    listCostMicroUsd,
    listCostUsd: usdOf(listCostMicroUsd),
    reportedConsumption,
    consumptionEvidence,
    effectivePlanEstimate: effective,
    evidence: "usage_calculated",
    provisional: false,
    findings,
    compatibleEstimate: voiceEstimate({ lines: [line], totalMicroUsd: listCostMicroUsd, characters, notes }),
  };
}

// ---------------------------------------------------------------- explicit known-zero local operations

const LOCAL_ZERO_BASIS: Record<LocalZeroOperation, string> = {
  upload_cache: "Local upload cache: no provider generation charge.",
  compilation: "Local compilation: no provider generation charge.",
  assembly: "LUT-free local assembly: no provider generation charge.",
  compare: "Local compare: no provider generation charge.",
  contact_sheet: "Local contact sheet: no provider generation charge.",
  delivery_remix: "Local delivery remix: no provider generation charge.",
  voice_file_reuse: "Reused voice reference: no new ElevenLabs generation job or charge.",
};

/**
 * A known $0 charge only for an explicitly local/non-billable operation. Unknown provider
 * outcomes must never be turned into this value.
 */
export function knownZeroCharge(operation: LocalZeroOperation): KnownZeroCharge {
  if (!LOCAL_ZERO_OPERATIONS.includes(operation)) {
    fail(`Unknown local zero operation ${String(operation)}; unknown provider outcomes are not known-zero charges.`);
  }
  return {
    kind: "known_zero",
    operation,
    amountMicroUsd: 0,
    amountUsd: 0,
    evidence: "confirmed_zero",
    basis: LOCAL_ZERO_BASIS[operation],
  };
}
