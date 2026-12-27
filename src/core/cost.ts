// Cost engine (I07B). Every MiniMax amount is produced by the pure, versioned arithmetic in
// cost-accounting.ts against the immutable rate snapshot in provenance.ts; this module is the
// compatibility surface older callers import. Money is integer micro-USD internally and only
// becomes a dollar DTO here (existing response fields) or at the web edge. Rates are never
// duplicated as dollars-per-unit literals: H3_RATES is derived from the checked snapshot.

import {
  COST_PRECISION_POLICY,
  CONSERVATIVE_QUOTE_NOTE,
  countVoiceCharacters,
  knownZeroCharge,
  quoteMiniMax,
  quoteVoice,
  rateBasisOf,
  settleMiniMax,
  settleVoice,
  sumMicroUsd,
  type CostFinding,
  type CostPrecisionPolicy,
  type KnownZeroCharge,
  type LocalZeroOperation,
  type MicroCostLine,
  type MiniMaxOperation,
  type MiniMaxQuoteInput,
  type MiniMaxQuoteResult,
  type MiniMaxQuoteTask,
  type MiniMaxRegenerationRoute,
  type MiniMaxSettlementInput,
  type MiniMaxSettlementResult,
  type MiniMaxSettlementTask,
  type MiniMaxTaskQuote,
  type MiniMaxTaskSettlement,
  type RateBasis,
  type VoiceQuoteInput,
  type VoiceQuoteResult,
  type VoiceSettlementInput,
  type VoiceSettlementResult,
} from "./cost-accounting.js";
import { ELEVENLABS_RATE_V1, MINIMAX_H3_RATE_V1, microUsdToUsd, usdToMicroUsd } from "./provenance.js";

export {
  COST_PRECISION_POLICY,
  CONSERVATIVE_QUOTE_NOTE,
  countVoiceCharacters,
  knownZeroCharge,
  quoteMiniMax,
  quoteVoice,
  rateBasisOf,
  settleMiniMax,
  settleVoice,
  sumMicroUsd,
};
export type {
  CostFinding,
  CostPrecisionPolicy,
  KnownZeroCharge,
  LocalZeroOperation,
  MicroCostLine,
  MiniMaxOperation,
  MiniMaxQuoteInput,
  MiniMaxQuoteResult,
  MiniMaxQuoteTask,
  MiniMaxRegenerationRoute,
  MiniMaxSettlementInput,
  MiniMaxSettlementResult,
  MiniMaxSettlementTask,
  MiniMaxTaskQuote,
  MiniMaxTaskSettlement,
  RateBasis,
  VoiceQuoteInput,
  VoiceQuoteResult,
  VoiceSettlementInput,
  VoiceSettlementResult,
};

export type Resolution = "768P" | "2K";

/** Legacy dollar view of the checked snapshot (labels/UI only; quoting uses micro-USD). */
export const H3_RATES = {
  outputPerSec: {
    "768P": microUsdToUsd(MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"]),
    "2K": microUsdToUsd(MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["2K"]),
  } as Record<Resolution, number>,
  // Input video is billed per second at the output rate of the job's resolution.
  freeReferenceImages: MINIMAX_H3_RATE_V1.rates.freeReferenceImages,
  perExtraReferenceImage: microUsdToUsd(MINIMAX_H3_RATE_V1.rates.extraReferenceImageMicroUsd),
  audioReference: microUsdToUsd(MINIMAX_H3_RATE_V1.rates.audioReferenceMicroUsd),
  upscaleTo2kPerSec: microUsdToUsd(MINIMAX_H3_RATE_V1.rates.regeneration.outputPerSecondMicroUsd),
  regenerationInputPerSec: microUsdToUsd(MINIMAX_H3_RATE_V1.rates.regeneration.inputVideoPerSecondMicroUsd),
  regenerationPerExtraImage: microUsdToUsd(MINIMAX_H3_RATE_V1.rates.regeneration.extraReferenceImageMicroUsd),
  /** Immutable rate identity every amount above came from. */
  rateVersion: MINIMAX_H3_RATE_V1.version,
  rateSourceUrl: MINIMAX_H3_RATE_V1.sourceUrl,
  rateCheckedAtIsoDate: MINIMAX_H3_RATE_V1.checkedAtIsoDate,
} as const;

export type CostLine = { label: string; qty: number; unit: string; rate: number; usd: number };
export type CostEstimate = {
  provider: string;
  totalUsd: number;
  lines: CostLine[];
  units: { kind: "seconds" | "characters" | "images"; value: number };
  notes: string[];
  // Additive I07B evidence. Existing fields above keep their meaning; these let HTTP/MCP
  // consumers show the rate basis and precision policy without re-deriving money.
  totalMicroUsd?: number;
  rateBasis?: RateBasis;
  precisionPolicy?: CostPrecisionPolicy;
  /** Settlement/voice evidence state; `request_estimate` is provisional, never an invoice. */
  evidence?: "usage_calculated" | "request_estimate" | "confirmed_zero" | "unknown" | "partial";
  provisional?: boolean;
  /** ElevenLabs: raw submitted characters and reported consumption stay separate from list USD. */
  submittedInputCharacters?: number | null;
  reportedConsumption?: unknown;
  listCostMicroUsd?: number | null;
  listCostUsd?: number | null;
  effectivePlanEstimateUsd?: number | null;
  findings?: CostFinding[];
};

const r2 = (n: number) => Math.round(n * 10000) / 10000;

function line(label: string, qty: number, unit: string, rate: number): CostLine {
  return { label, qty, unit, rate, usd: r2(qty * rate) };
}

/** Legacy dollar/line view of a pure quote plus its micro-USD evidence. */
export function minimaxEstimateFromQuote(quote: MiniMaxQuoteResult, extraNotes: readonly string[] = []): CostEstimate {
  const est = quote.compatibleEstimate;
  return {
    ...est,
    notes: [...est.notes, ...extraNotes],
    totalMicroUsd: quote.totalMicroUsd,
    rateBasis: quote.basis,
    precisionPolicy: quote.precisionPolicy,
  };
}

export type H3CostInput = {
  resolution: Resolution;
  outputSeconds: number;
  /** Aggregate original input video seconds; sent as one clip when inputVideoClips is absent. */
  inputVideoSeconds?: number;
  /** Original reference-video clips; the quote rounds EACH clip up separately (§8.1). */
  inputVideoClips?: readonly number[];
  referenceImages?: number;
  audioReferences?: number;
};

/**
 * One provider task worth of quote quantities. Every task carries its own first-five-image
 * allowance, so multi-segment jobs never share the free quota.
 */
export function h3QuoteTask(input: H3CostInput, resolution: Resolution = input.resolution): MiniMaxQuoteTask {
  const clips = input.inputVideoClips?.length
    ? [...input.inputVideoClips]
    : input.inputVideoSeconds && input.inputVideoSeconds > 0
      ? [input.inputVideoSeconds]
      : [];
  return {
    segmentIndex: 0,
    resolution,
    outputSeconds: Math.ceil(input.outputSeconds - 1e-6),
    imageCount: input.referenceImages ?? 0,
    originalInputVideoClipsSeconds: clips,
  };
}

/** MiniMax-H3 create quote at the checked rate snapshot (frames count as images). */
export function estimateH3(input: H3CostInput): CostEstimate {
  const quote = quoteMiniMax({
    rateSnapshot: MINIMAX_H3_RATE_V1,
    operation: "generate",
    tasks: [h3QuoteTask(input)],
  });
  return minimaxEstimateFromQuote(quote, [
    "MiniMax-H3 official rate card; requested seconds and each original input clip are rounded up for the estimate.",
  ]);
}

export function estimateH3Upscale(seconds: number): CostEstimate {
  const quote = quoteMiniMax({
    rateSnapshot: MINIMAX_H3_RATE_V1,
    operation: "regenerate",
    tasks: [{ segmentIndex: 0, resolution: "2K", outputSeconds: Math.ceil(seconds - 1e-6) }],
  });
  return minimaxEstimateFromQuote(quote, ["MiniMax-H3 official regeneration rate card; base_video is excluded from V."]);
}

/**
 * User effective-plan voice estimate (Settings `elRatePer1kChars` × captured model multiplier).
 * This is a user estimate, NOT the model-specific ElevenLabs list price: list cost comes from
 * quoteVoice/settleVoice against the versioned rate snapshot and is reported separately.
 */
export function estimateEl(characters: number, ratePer1k: number, multiplier = 1): CostEstimate {
  const billed = +(characters * multiplier).toFixed(2);
  const l = line(multiplier === 1 ? "Characters" : `Characters × ${multiplier} model multiplier`, billed, "chars", ratePer1k / 1000);
  return {
    provider: "elevenlabs",
    totalUsd: r2(l.usd),
    lines: [l],
    units: { kind: "characters", value: characters },
    notes: [
      `$${ratePer1k}/1k characters (your effective plan rate, editable in Settings); not the ElevenLabs list price.`,
      `Rate version ${ELEVENLABS_RATE_V1.version}; list cost for the same raw characters is reported separately.`,
      ...(multiplier === 1 ? [] : [`Model bills ${multiplier}× credits per character (ElevenLabs /v1/models).`]),
    ],
    rateBasis: rateBasisOf(ELEVENLABS_RATE_V1),
    precisionPolicy: COST_PRECISION_POLICY,
  };
}

/** Micro-USD for a legacy dollar amount, rounded once at the edge (never 4-decimal truncated). */
export function microOfUsd(usd: number): number {
  return usdToMicroUsd(usd, "estimated amount");
}

export { microUsdToUsd, usdToMicroUsd };
