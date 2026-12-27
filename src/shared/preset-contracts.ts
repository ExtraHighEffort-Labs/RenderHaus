// Transport-only contracts for the free motion-preset interfaces (higgsfield build spec §6):
// the common TemplateRequest and the catalog/compile/estimate DTOs shared by the HTTP door,
// the MCP door and the web client mirror. Types only — no runtime behavior lives here.

import type { DopOpticsDto } from "./dop-catalog.js";
export type { DopOpticsDto } from "./dop-catalog.js";

export type MotionPresetAspectDto = "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16";
export type MotionResolutionDto = "768P" | "2K";
export type MotionResolutionPolicyDto = "preview_first" | "direct_2k";
export type MotionDeliverySoundtrackDto = "h3" | "voice";

export type MotionTemplateFieldsDto = {
  action?: string;
  setting?: string;
  lighting?: string;
  look?: string;
  foreground?: string;
};

export type MotionAudioReferenceDto = { jobId: string } | { path: string };

/** §6 common TemplateRequest. Callers cannot inject frames or raw reference arrays. */
export type MotionTemplateRequestDto = {
  motionPreset: { id: string; version: number };
  lookRevisionId?: string;
  elementRevisionIds?: string[];
  fields: MotionTemplateFieldsDto;
  optics?: DopOpticsDto;
  script?: string;
  audioReference?: MotionAudioReferenceDto;
  duration: number | "auto";
  aspect: MotionPresetAspectDto;
  resolutionPolicy: MotionResolutionPolicyDto;
  targetResolution?: MotionResolutionDto;
  deliverySoundtrack: MotionDeliverySoundtrackDto;
  expectedKeepRate?: number;
  episodeId?: string;
  slotId?: string;
  label?: string;
};

export type MotionPresetCatalogEntryDto = {
  id: string;
  version: number;
  name: string;
  description: string;
  defaults: Record<string, unknown>;
  fieldSchema: Record<string, unknown>;
  active: boolean;
};

export type MotionOrderedMediaDto = { order: number; role: "reference_image" | "reference_audio"; id: string };

export type MotionLookSnapshotDto = {
  characterId: string;
  characterName: string;
  lookRevisionId: string;
  lookName: string;
  locked: true;
  references: { id: string }[];
  continuityNotes: string;
  visualStyle: string;
};

export type MotionCompiledDto = {
  finalPrompt: string;
  mode: "t2va" | "ref2va";
  params: { mode: "t2va" | "ref2va"; duration: number; ratio: MotionPresetAspectDto; resolution: MotionResolutionDto };
  orderedMedia: MotionOrderedMediaDto[];
  templateSnapshot: { id: string; version: number; compilerVersion: string };
  lookSnapshot: MotionLookSnapshotDto | null;
  optics?: DopOpticsDto | null;
  script: string | null;
  requestHash: string;
  manifestSha256: string;
};

export type MotionDurationValidationDto = {
  mode: "auto" | "explicit";
  resolvedSeconds: number;
  basis: "audio" | "explicit" | "worst-case-pending";
  provisional: boolean;
};

export type MotionAudioPreparationDto = {
  derived: boolean;
  originalSha256: string;
  originalBytes: number;
  originalDurationS: number;
  preparedSha256: string;
  preparedBytes: number;
  preparedDurationS: number;
};

export type MotionAudioValidationDto = {
  present: boolean;
  ready: boolean;
  jobId: string | null;
  path: string | null;
  durationS: number | null;
  dependsOn: string | null;
  /** I03d: original → explicit prepared derivative facts; null when not ready. */
  preparation?: MotionAudioPreparationDto | null;
};

export type MotionValidationDto = {
  ok: true;
  duration: MotionDurationValidationDto;
  resolution: { policy: MotionResolutionPolicyDto; target: MotionResolutionDto; creationResolution: MotionResolutionDto };
  audio: MotionAudioValidationDto;
};

export type CompilePresetResponseDto = {
  compiled: MotionCompiledDto;
  validation: MotionValidationDto;
  warnings: string[];
};

export type MotionCostLineDto = { label: string; qty: number; unit: string; rate: number; usd: number };
export type MotionCostEstimateDto = {
  provider: string;
  totalUsd: number;
  lines: MotionCostLineDto[];
  units: { kind: "seconds" | "characters" | "images"; value: number };
  notes: string[];
};

export type EstimatePresetResponseDto = {
  requestHash: string;
  manifestHash: string;
  quote: { id: string; createdAt: number; expiresAt: number };
  estimate: MotionCostEstimateDto;
  basis: {
    rateVersion: string;
    rateSourceUrl: string;
    rateCheckedAtIsoDate: string;
    policy: MotionResolutionPolicyDto;
    target: MotionResolutionDto;
    creationResolution: MotionResolutionDto;
    referenceImages: number;
    audioReady: boolean;
    duration: MotionDurationValidationDto;
  };
  /** I07B: the three amounts I08 compares (same rateVersion/contextSignature). */
  alternatives?: MotionCostAlternativesDto;
  /** I08 advisory output; absent/null while the resolutionRecommendations flag is off. */
  resolutionAdvice?: MotionResolutionAdviceDto | null;
  warnings: string[];
};

/** I07B cost alternatives as transported (all money in integer micro-USD + dollar display). */
export type MotionCostAlternativeDto = {
  totalMicroUsd: number;
  totalUsd: number;
  estimate: MotionCostEstimateDto;
  lines: unknown[];
  tasks: unknown[];
};

export type MotionCostAlternativesDto = {
  rateVersion: string;
  rateSourceUrl: string;
  rateCheckedAtIsoDate: string;
  precisionPolicy: string;
  contextSignature: string;
  operation: string;
  preview768: MotionCostAlternativeDto;
  direct2K: MotionCostAlternativeDto;
  conditionalRegeneration: MotionCostAlternativeDto;
  note: string;
};

/**
 * I08 resolution advice as transported. Advisory only; the server owns the policy, the amounts
 * and the evidence. Mirrors core/resolution-advice.ts ResolutionAdvice without importing it
 * (types-only shared contract).
 */
export type MotionResolutionIdentityDto = {
  mode: string | null;
  motionPresetId: string | null;
  motionPresetVersion: number | null;
  characterId: string | null;
  known: boolean;
  reason: string | null;
};

export type MotionResolutionAdviceDto = {
  enabled: true;
  policy: string;
  recommendationOnly: true;
  target: "768P" | "2K";
  recommendation: "preview768" | "direct2K";
  explicitSelection: "preview768" | "direct2K" | null;
  selection: "preview768" | "direct2K";
  explicit: { choice: "preview768" | "direct2K" | null; effective: "preview768" | "direct2K"; isExplicit: boolean };
  keepRate: {
    basis: "measured" | "assumed" | "none";
    rate: number | null;
    exactFraction: { numerator: string; denominator: string; value: number } | null;
    sampleSize: number | null;
    label: string;
    measured: boolean;
  };
  breakEven: {
    kind: string;
    keepRate: number | null;
    exactFraction: { numerator: string; denominator: string; value: number } | null;
    previewStrictlyCheaperBelow: boolean;
    note: string;
  };
  expectation: {
    basis: "measured" | "assumed" | "none";
    keepRate: number | null;
    previewMicroUsd: number | null;
    directMicroUsd: number | null;
    differenceMicroUsd: number | null;
    previewStrictlyCheaper: boolean | null;
    tie: boolean | null;
    note: string;
  };
  scenarios: { keepRate: number; label: string; basis: "forecast"; previewExpectedMicroUsd: number; directMicroUsd: number; cheaper: "preview768" | "direct2K" }[];
  regeneration: {
    availability: "eligible" | "conditional" | "unavailable";
    reason: string | null;
    finishingIncluded: boolean;
    finishingPriceAssumesEligiblePreview: boolean;
    providerSwitch: false;
    automaticPaidOperation: false;
  };
  rationale: string[];
  assumptions: string[];
  identity: MotionResolutionIdentityDto;
  operator: { target: "768P" | "2K"; explicitSelection: "preview768" | "direct2K" | null; assumedKeepRate: number | null };
  amounts: { rateVersion: string; contextSignature: string; preview768MicroUsd: number; direct2KMicroUsd: number; regenerationMicroUsd: number };
  finishing: { availability: "eligible" | "conditional" | "unavailable"; reason?: string };
};

/**
 * §6 submit controls accepted by POST /api/jobs/preset and h3_generate_preset alongside a
 * TemplateRequest. The response is the ordinary public job DTO `{ job: PublicJob }` (see
 * core/jobs.ts publicJob): status is "waiting" while a pending voice dependency holds the
 * 15 s worst-case reservation, and the job carries frozen template/look provenance.
 */
export type MotionSubmitOptionsDto = { idempotencyKey?: string | null; quoteId?: string | null };

/** §6/§9 structured error body shared by the preset routes. No stacks, no keys. */
export type PresetErrorDto = {
  code: string;
  message: string;
  fields?: string[];
  retryable: boolean;
};
