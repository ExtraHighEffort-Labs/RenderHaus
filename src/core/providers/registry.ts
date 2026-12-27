import fs from "node:fs";
import path from "node:path";
import { COST_PRECISION_POLICY, microUsdToUsd, type CostEstimate } from "../cost.js";
import { PlanError } from "../h3plan.js";
import { getJob, patchJob, type Job, type JobKind, type JobOutput, type Lane } from "../jobs.js";
import { ffmpegAvailable, mimeOf, probe, stitch } from "../media.js";
import { getDataDir } from "../paths.js";
import { allKeyStatus, PROVIDER_NAMES, type ProviderId } from "../secrets.js";
import { recordSpend, recordSpendMicro } from "../spend.js";
import { kickRunner } from "../runner.js";
import {
  admitSubmission,
  classifyCreateFailure,
  releaseOperationForJob,
  releaseReservationIfOpen,
} from "../admission.js";
import {
  advanceProviderTaskCost,
  atomicWrite,
  createJobQuote,
  ELEVENLABS_RATE_V1,
  getProviderTaskCosts,
  MINIMAX_H3_RATE_V1,
  MINIMAX_IMAGE_RATE_V1,
  recordProviderTaskCost,
  type JobOperation,
  type MultiProviderVideoRateSnapshot,
} from "../provenance.js";
import {
  finalizeManifest,
  MANIFEST_VERSION,
  resolveLookSnapshot,
  semanticSha256,
  type LookSnapshot,
  type ManifestMediaEntry,
  type ManifestMode,
  type SubmissionManifest,
} from "../submission-manifest.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot } from "../asset-store.js";
import { compileElementDirectives, resolveLockedElementSnapshots } from "../elements.js";
import * as mm from "./minimax.js";
import { fileToDataUri, pollFalVideoQueue, submitFalVideoQueue, type FalQueueTicket } from "./fal.js";
import {
  downloadGoogleVideoTo,
  pollGoogleVideo,
  submitGoogleVideo,
} from "./direct-models.js";
import { pollRunwayTask, submitRunwayActTwo, submitRunwayVideo } from "./runway.js";
import { pollKlingTask, submitKlingLipsync, submitKlingVideo, type KlingTaskEndpoint } from "./kling.js";
import { pollXaiVideo, submitXaiVideo } from "./xai.js";
import { pollLumaVideo, submitLumaVideo } from "./luma.js";
import {
  FAL_IMAGE_RATE_V1,
  OPENAI_IMAGE_RATE_V1,
  BFL_IMAGE_RATE_V1,
  GOOGLE_IMAGE_RATE_V1,
  RUNWAY_IMAGE_RATE_V1,
  XAI_IMAGE_RATE_V1,
  LUMA_IMAGE_RATE_V1,
} from "../images.js";

export const MULTI_PROVIDER_COMPILER_VERSION = "renderhaus-mp-video-v3";

export const MINIMAX_HAILUO_VIDEO_RATE_V1: MultiProviderVideoRateSnapshot = {
  provider: "minimax",
  version: "minimax-hailuo23-direct-2026-11-12",
  sourceUrl: "https://platform.minimax.io/docs/pricing/overview",
  checkedAtIsoDate: "2026-11-12",
  perSecondMicroUsdByModel: {
    "MiniMax-Hailuo-2.3": 47_000,
    "MiniMax-Hailuo-2.3-Fast": 32_000,
  },
};

export const FAL_VIDEO_RATE_V1: MultiProviderVideoRateSnapshot = {
  provider: "fal",
  version: "fal-video-gateway-2026-11-12",
  sourceUrl: "https://fal.ai/pricing",
  checkedAtIsoDate: "2026-11-12",
  perSecondMicroUsdByModel: {
    "fal-ai/kling-video/v3/pro/image-to-video": 180_000,
    "fal-ai/veo3.1": 400_000,
    "fal-ai/sync-lipsync/v2": 50_000,
    "fal-ai/kling-video/v2/master/image-to-video": 280_000,
    "fal-ai/veo2": 500_000,
    "fal-ai/sync-lipsync": 50_000,
  },
};

export const GOOGLE_VIDEO_RATE_V1: MultiProviderVideoRateSnapshot = {
  provider: "google",
  version: "google-veo31-ga-direct-2026-11-12",
  sourceUrl: "https://ai.google.dev/pricing",
  checkedAtIsoDate: "2026-11-12",
  perSecondMicroUsdByModel: {
    "veo-3.1-generate-001": 400_000,
    "veo-3.1-fast-generate-001": 150_000,
    "veo-3.1-generate-preview": 400_000,
    "veo-3.1-fast-generate-preview": 150_000,
    "veo-3.0-generate-001": 400_000,
  },
};

export const RUNWAY_VIDEO_RATE_V1: MultiProviderVideoRateSnapshot = {
  provider: "runway",
  version: "runway-gen45-direct-2026-11-12",
  sourceUrl: "https://docs.dev.runwayml.com/guides/pricing/",
  checkedAtIsoDate: "2026-11-12",
  perSecondMicroUsdByModel: {
    "gen4.5": 120_000,
    gen4_turbo: 50_000,
    gen4_aleph: 150_000,
    gen4: 120_000,
    act_two: 50_000,
  },
};

export const KLING_VIDEO_RATE_V1: MultiProviderVideoRateSnapshot = {
  provider: "kling",
  version: "kling-v3-direct-2026-11-12",
  sourceUrl: "https://klingai.com/global/dev/pricing",
  checkedAtIsoDate: "2026-11-12",
  perSecondMicroUsdByModel: {
    "kling-v3": 140_000,
    "kling-v3-omni": 180_000,
    "kling-video-o1": 140_000,
    "kling-v2-6": 110_000,
    "kling-v2-5-turbo": 70_000,
    "kling-lip-sync": 50_000,
  },
};

export const XAI_VIDEO_RATE_V1: MultiProviderVideoRateSnapshot = {
  provider: "xai",
  version: "xai-grok-imagine-15-direct-2026-11-12",
  sourceUrl: "https://docs.x.ai/docs/models",
  checkedAtIsoDate: "2026-11-12",
  perSecondMicroUsdByModel: {
    "grok-imagine-video-1.5": 50_000,
    "grok-imagine-video-1.5-lite": 25_000,
  },
};

export const LUMA_VIDEO_RATE_V1: MultiProviderVideoRateSnapshot = {
  provider: "luma",
  version: "luma-ray32-direct-2026-11-12",
  sourceUrl: "https://docs.lumalabs.ai/docs/pricing",
  checkedAtIsoDate: "2026-11-12",
  perSecondMicroUsdByModel: {
    "ray-3-2": 90_000,
    "ray-3": 80_000,
    "ray-flash-2": 35_000,
  },
};

export type ProviderModelKind = "image" | "video" | "lipsync" | "tts";

export type ProviderModelInfo = {
  provider: ProviderId;
  providerName: string;
  keyPresent: boolean;
  model: string;
  label: string;
  kind: ProviderModelKind;
  capabilities: string[];
  unit: "image" | "second" | "1k_chars";
  rateMicroUsd: number;
  rateUsd: number;
  rateVersion: string;
  gateway: "direct" | "fal";
  supportsStartFrame?: boolean;
  supportsEndFrame?: boolean;
  supportsReferenceImages?: boolean;
  maxReferenceImages?: number;
  supportsNativeAudio?: boolean;
  supportsImageEdit?: boolean;
  supportsActTwo?: boolean;
  supportsLipsync?: boolean;
  resolutions?: string[];
  durations?: number[];
};

export type ExternalVideoProviderId = "minimax" | "runway" | "kling" | "google" | "xai" | "luma" | "fal";

export type VideoModelSpec = {
  provider: ExternalVideoProviderId;
  model: string;
  label: string;
  kind: "video" | "lipsync";
  capabilities: string[];
  gateway: "direct" | "fal";
  rateSnapshot: MultiProviderVideoRateSnapshot;
  perSecondMicroUsd: number;
  defaultDuration: number;
  durations: number[];
  supportsStartFrame: boolean;
  supportsEndFrame: boolean;
  supportsReferenceImages: boolean;
  maxReferenceImages: number;
  supportsNativeAudio: boolean;
  supportsActTwo: boolean;
  supportsLipsync: boolean;
  resolutions?: string[];
};

export const MULTI_PROVIDER_VIDEO_SPECS: VideoModelSpec[] = [
  // MiniMax Hailuo 2.3 Direct
  {
    provider: "minimax",
    model: "MiniMax-Hailuo-2.3",
    label: "MiniMax Hailuo 2.3",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v"],
    gateway: "direct",
    rateSnapshot: MINIMAX_HAILUO_VIDEO_RATE_V1,
    perSecondMicroUsd: MINIMAX_HAILUO_VIDEO_RATE_V1.perSecondMicroUsdByModel["MiniMax-Hailuo-2.3"],
    defaultDuration: 6,
    durations: [6, 10],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["768P", "1080P"],
  },
  {
    provider: "minimax",
    model: "MiniMax-Hailuo-2.3-Fast",
    label: "MiniMax Hailuo 2.3 Fast",
    kind: "video",
    capabilities: ["i2v", "t2v"],
    gateway: "direct",
    rateSnapshot: MINIMAX_HAILUO_VIDEO_RATE_V1,
    perSecondMicroUsd: MINIMAX_HAILUO_VIDEO_RATE_V1.perSecondMicroUsdByModel["MiniMax-Hailuo-2.3-Fast"],
    defaultDuration: 6,
    durations: [6, 10],
    supportsStartFrame: true,
    supportsEndFrame: false,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["768P", "1080P"],
  },
  // Runway Direct
  {
    provider: "runway",
    model: "gen4.5",
    label: "Runway Gen-4.5",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v", "ref2v"],
    gateway: "direct",
    rateSnapshot: RUNWAY_VIDEO_RATE_V1,
    perSecondMicroUsd: RUNWAY_VIDEO_RATE_V1.perSecondMicroUsdByModel["gen4.5"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: true,
    maxReferenceImages: 3,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p"],
  },
  {
    provider: "runway",
    model: "gen4_turbo",
    label: "Runway Gen-4 Turbo",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v", "ref2v"],
    gateway: "direct",
    rateSnapshot: RUNWAY_VIDEO_RATE_V1,
    perSecondMicroUsd: RUNWAY_VIDEO_RATE_V1.perSecondMicroUsdByModel["gen4_turbo"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: true,
    maxReferenceImages: 3,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p"],
  },
  {
    provider: "runway",
    model: "gen4_aleph",
    label: "Runway Gen-4 Aleph",
    kind: "video",
    capabilities: ["t2v", "i2v", "ref2v"],
    gateway: "direct",
    rateSnapshot: RUNWAY_VIDEO_RATE_V1,
    perSecondMicroUsd: RUNWAY_VIDEO_RATE_V1.perSecondMicroUsdByModel["gen4_aleph"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: false,
    supportsReferenceImages: true,
    maxReferenceImages: 3,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p"],
  },
  {
    provider: "runway",
    model: "act_two",
    label: "Runway Act-Two Performance",
    kind: "video",
    capabilities: ["act_two", "recast"],
    gateway: "direct",
    rateSnapshot: RUNWAY_VIDEO_RATE_V1,
    perSecondMicroUsd: RUNWAY_VIDEO_RATE_V1.perSecondMicroUsdByModel["act_two"],
    defaultDuration: 5,
    durations: [4, 5, 6, 8, 10, 15],
    supportsStartFrame: false,
    supportsEndFrame: false,
    supportsReferenceImages: true,
    maxReferenceImages: 1,
    supportsNativeAudio: false,
    supportsActTwo: true,
    supportsLipsync: false,
    resolutions: ["720p"],
  },
  // Kling Official Direct
  {
    provider: "kling",
    model: "kling-v3",
    label: "Kling 3.0 Pro",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v", "native_audio"],
    gateway: "direct",
    rateSnapshot: KLING_VIDEO_RATE_V1,
    perSecondMicroUsd: KLING_VIDEO_RATE_V1.perSecondMicroUsdByModel["kling-v3"],
    defaultDuration: 5,
    durations: [4, 5, 6, 8, 10, 12, 15],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["1080p"],
  },
  {
    provider: "kling",
    model: "kling-v3-omni",
    label: "Kling 3.0 Omni",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v", "native_audio"],
    gateway: "direct",
    rateSnapshot: KLING_VIDEO_RATE_V1,
    perSecondMicroUsd: KLING_VIDEO_RATE_V1.perSecondMicroUsdByModel["kling-v3-omni"],
    defaultDuration: 5,
    durations: [5, 10, 15],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["1080p"],
  },
  {
    provider: "kling",
    model: "kling-video-o1",
    label: "Kling Video O1",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v"],
    gateway: "direct",
    rateSnapshot: KLING_VIDEO_RATE_V1,
    perSecondMicroUsd: KLING_VIDEO_RATE_V1.perSecondMicroUsdByModel["kling-video-o1"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["1080p"],
  },
  {
    provider: "kling",
    model: "kling-v2-6",
    label: "Kling 2.6 Pro + Audio",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v", "native_audio"],
    gateway: "direct",
    rateSnapshot: KLING_VIDEO_RATE_V1,
    perSecondMicroUsd: KLING_VIDEO_RATE_V1.perSecondMicroUsdByModel["kling-v2-6"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["1080p"],
  },
  {
    provider: "kling",
    model: "kling-v2-5-turbo",
    label: "Kling 2.5 Turbo",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v"],
    gateway: "direct",
    rateSnapshot: KLING_VIDEO_RATE_V1,
    perSecondMicroUsd: KLING_VIDEO_RATE_V1.perSecondMicroUsdByModel["kling-v2-5-turbo"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["1080p"],
  },
  {
    provider: "kling",
    model: "kling-lip-sync",
    label: "Kling Lip-Sync",
    kind: "lipsync",
    capabilities: ["lipsync"],
    gateway: "direct",
    rateSnapshot: KLING_VIDEO_RATE_V1,
    perSecondMicroUsd: KLING_VIDEO_RATE_V1.perSecondMicroUsdByModel["kling-lip-sync"],
    defaultDuration: 5,
    durations: [4, 5, 6, 8, 10, 15],
    supportsStartFrame: false,
    supportsEndFrame: false,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: true,
  },
  // Google AI Direct (GA Veo 3.1)
  {
    provider: "google",
    model: "veo-3.1-generate-001",
    label: "Google Veo 3.1",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v", "ref2v", "native_audio"],
    gateway: "direct",
    rateSnapshot: GOOGLE_VIDEO_RATE_V1,
    perSecondMicroUsd: GOOGLE_VIDEO_RATE_V1.perSecondMicroUsdByModel["veo-3.1-generate-001"],
    defaultDuration: 6,
    durations: [4, 6, 8],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: true,
    maxReferenceImages: 3,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p", "1080p", "4k"],
  },
  {
    provider: "google",
    model: "veo-3.1-fast-generate-001",
    label: "Google Veo 3.1 Fast",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v", "ref2v", "native_audio"],
    gateway: "direct",
    rateSnapshot: GOOGLE_VIDEO_RATE_V1,
    perSecondMicroUsd: GOOGLE_VIDEO_RATE_V1.perSecondMicroUsdByModel["veo-3.1-fast-generate-001"],
    defaultDuration: 6,
    durations: [4, 6, 8],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: true,
    maxReferenceImages: 3,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p", "1080p"],
  },
  // xAI Grok Imagine Direct
  {
    provider: "xai",
    model: "grok-imagine-video-1.5",
    label: "Grok Imagine Video 1.5",
    kind: "video",
    capabilities: ["t2v", "i2v", "ref2v", "native_audio"],
    gateway: "direct",
    rateSnapshot: XAI_VIDEO_RATE_V1,
    perSecondMicroUsd: XAI_VIDEO_RATE_V1.perSecondMicroUsdByModel["grok-imagine-video-1.5"],
    defaultDuration: 6,
    durations: [4, 6, 8, 10, 12, 15],
    supportsStartFrame: true,
    supportsEndFrame: false,
    supportsReferenceImages: true,
    maxReferenceImages: 5,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p", "1080p"],
  },
  {
    provider: "xai",
    model: "grok-imagine-video-1.5-lite",
    label: "Grok Imagine Video 1.5 Lite",
    kind: "video",
    capabilities: ["t2v", "i2v", "ref2v", "native_audio"],
    gateway: "direct",
    rateSnapshot: XAI_VIDEO_RATE_V1,
    perSecondMicroUsd: XAI_VIDEO_RATE_V1.perSecondMicroUsdByModel["grok-imagine-video-1.5-lite"],
    defaultDuration: 6,
    durations: [4, 6, 8, 10],
    supportsStartFrame: true,
    supportsEndFrame: false,
    supportsReferenceImages: true,
    maxReferenceImages: 5,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p"],
  },
  // Luma Labs Direct
  {
    provider: "luma",
    model: "ray-3-2",
    label: "Luma Ray 3.2 HDR",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v"],
    gateway: "direct",
    rateSnapshot: LUMA_VIDEO_RATE_V1,
    perSecondMicroUsd: LUMA_VIDEO_RATE_V1.perSecondMicroUsdByModel["ray-3-2"],
    defaultDuration: 5,
    durations: [5, 9],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p", "1080p"],
  },
  {
    provider: "luma",
    model: "ray-3",
    label: "Luma Ray 3",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v"],
    gateway: "direct",
    rateSnapshot: LUMA_VIDEO_RATE_V1,
    perSecondMicroUsd: LUMA_VIDEO_RATE_V1.perSecondMicroUsdByModel["ray-3"],
    defaultDuration: 5,
    durations: [5, 9],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p", "1080p"],
  },
  {
    provider: "luma",
    model: "ray-flash-2",
    label: "Luma Ray Flash 2",
    kind: "video",
    capabilities: ["t2v", "i2v", "fl2v"],
    gateway: "direct",
    rateSnapshot: LUMA_VIDEO_RATE_V1,
    perSecondMicroUsd: LUMA_VIDEO_RATE_V1.perSecondMicroUsdByModel["ray-flash-2"],
    defaultDuration: 5,
    durations: [5, 9],
    supportsStartFrame: true,
    supportsEndFrame: true,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
    resolutions: ["720p"],
  },
  // fal.ai Optional Fallback Gateway
  {
    provider: "fal",
    model: "fal-ai/kling-video/v3/pro/image-to-video",
    label: "Kling 3.0 Pro (fal.ai)",
    kind: "video",
    capabilities: ["t2v", "i2v"],
    gateway: "fal",
    rateSnapshot: FAL_VIDEO_RATE_V1,
    perSecondMicroUsd: FAL_VIDEO_RATE_V1.perSecondMicroUsdByModel["fal-ai/kling-video/v3/pro/image-to-video"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: false,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
  },
  {
    provider: "fal",
    model: "fal-ai/veo3.1",
    label: "Google Veo 3.1 (fal.ai)",
    kind: "video",
    capabilities: ["t2v", "i2v", "native_audio"],
    gateway: "fal",
    rateSnapshot: FAL_VIDEO_RATE_V1,
    perSecondMicroUsd: FAL_VIDEO_RATE_V1.perSecondMicroUsdByModel["fal-ai/veo3.1"],
    defaultDuration: 6,
    durations: [4, 6, 8],
    supportsStartFrame: true,
    supportsEndFrame: false,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: true,
    supportsActTwo: false,
    supportsLipsync: false,
  },
  {
    provider: "fal",
    model: "fal-ai/kling-video/v2/master/image-to-video",
    label: "Kling 2.0 Master (fal.ai)",
    kind: "video",
    capabilities: ["t2v", "i2v"],
    gateway: "fal",
    rateSnapshot: FAL_VIDEO_RATE_V1,
    perSecondMicroUsd: FAL_VIDEO_RATE_V1.perSecondMicroUsdByModel["fal-ai/kling-video/v2/master/image-to-video"],
    defaultDuration: 5,
    durations: [5, 10],
    supportsStartFrame: true,
    supportsEndFrame: false,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: false,
  },
  {
    provider: "fal",
    model: "fal-ai/sync-lipsync",
    label: "Sync Lipsync v2 (fal.ai)",
    kind: "lipsync",
    capabilities: ["lipsync"],
    gateway: "fal",
    rateSnapshot: FAL_VIDEO_RATE_V1,
    perSecondMicroUsd: FAL_VIDEO_RATE_V1.perSecondMicroUsdByModel["fal-ai/sync-lipsync"],
    defaultDuration: 5,
    durations: [4, 5, 6, 8, 10, 15],
    supportsStartFrame: false,
    supportsEndFrame: false,
    supportsReferenceImages: false,
    maxReferenceImages: 0,
    supportsNativeAudio: false,
    supportsActTwo: false,
    supportsLipsync: true,
  },
];

export function listProviderCapabilities(): {
  providers: Record<ProviderId, { name: string; keyPresent: boolean; gateway: "direct" | "fal" }>;
  models: ProviderModelInfo[];
} {
  const keys = allKeyStatus();
  const mk = (entry: Omit<ProviderModelInfo, "providerName" | "keyPresent" | "rateUsd">): ProviderModelInfo => ({
    ...entry,
    providerName: PROVIDER_NAMES[entry.provider],
    keyPresent: keys[entry.provider]?.present ?? false,
    rateUsd: microUsdToUsd(entry.rateMicroUsd),
  });

  const models: ProviderModelInfo[] = [
    // Image models — First-Party Direct
    mk({
      provider: "minimax",
      model: "image-01",
      label: "MiniMax Image-01",
      kind: "image",
      capabilities: ["t2i", "character_ref"],
      unit: "image",
      rateMicroUsd: MINIMAX_IMAGE_RATE_V1.perImageMicroUsdByModel["image-01"],
      rateVersion: MINIMAX_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 1,
    }),
    mk({
      provider: "openai",
      model: "gpt-image-2.6-sunburst",
      label: "GPT-Image 2.6 Sunburst",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: OPENAI_IMAGE_RATE_V1.perImageMicroUsdByModel["gpt-image-2.6-sunburst"],
      rateVersion: OPENAI_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "openai",
      model: "gpt-image-2.6-flare",
      label: "GPT-Image 2.6 Flare",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: OPENAI_IMAGE_RATE_V1.perImageMicroUsdByModel["gpt-image-2.6-flare"],
      rateVersion: OPENAI_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "openai",
      model: "gpt-image-2.5-sunburst",
      label: "GPT-Image 2.5 Sunburst",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: OPENAI_IMAGE_RATE_V1.perImageMicroUsdByModel["gpt-image-2.5-sunburst"],
      rateVersion: OPENAI_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "openai",
      model: "gpt-image-2.5-flare",
      label: "GPT-Image 2.5 Flare",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: OPENAI_IMAGE_RATE_V1.perImageMicroUsdByModel["gpt-image-2.5-flare"],
      rateVersion: OPENAI_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "google",
      model: "gemini-3-pro-image",
      label: "Gemini 3 Pro Image (Nano Banana Pro)",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: GOOGLE_IMAGE_RATE_V1.perImageMicroUsdByModel["gemini-3-pro-image"],
      rateVersion: GOOGLE_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 10,
      supportsImageEdit: true,
    }),
    mk({
      provider: "google",
      model: "gemini-3.1-flash-image-preview",
      label: "Gemini 3.1 Flash Image (Nano Banana 2.1)",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: GOOGLE_IMAGE_RATE_V1.perImageMicroUsdByModel["gemini-3.1-flash-image-preview"],
      rateVersion: GOOGLE_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 10,
      supportsImageEdit: true,
    }),
    mk({
      provider: "google",
      model: "imagen-4.0-ultra-generate-001",
      label: "Google Imagen 4 Ultra",
      kind: "image",
      capabilities: ["t2i"],
      unit: "image",
      rateMicroUsd: GOOGLE_IMAGE_RATE_V1.perImageMicroUsdByModel["imagen-4.0-ultra-generate-001"],
      rateVersion: GOOGLE_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: false,
    }),
    mk({
      provider: "google",
      model: "imagen-4.0-generate-001",
      label: "Google Imagen 4",
      kind: "image",
      capabilities: ["t2i"],
      unit: "image",
      rateMicroUsd: GOOGLE_IMAGE_RATE_V1.perImageMicroUsdByModel["imagen-4.0-generate-001"],
      rateVersion: GOOGLE_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: false,
    }),
    mk({
      provider: "google",
      model: "imagen-4.0-fast-generate-001",
      label: "Google Imagen 4 Fast",
      kind: "image",
      capabilities: ["t2i"],
      unit: "image",
      rateMicroUsd: GOOGLE_IMAGE_RATE_V1.perImageMicroUsdByModel["imagen-4.0-fast-generate-001"],
      rateVersion: GOOGLE_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: false,
    }),
    mk({
      provider: "bfl",
      model: "flux-2-max",
      label: "FLUX.2 Max",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: BFL_IMAGE_RATE_V1.perImageMicroUsdByModel["flux-2-max"],
      rateVersion: BFL_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "bfl",
      model: "flux-2-pro",
      label: "FLUX.2 Pro",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: BFL_IMAGE_RATE_V1.perImageMicroUsdByModel["flux-2-pro"],
      rateVersion: BFL_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "bfl",
      model: "flux-2-flex",
      label: "FLUX.2 Flex",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: BFL_IMAGE_RATE_V1.perImageMicroUsdByModel["flux-2-flex"],
      rateVersion: BFL_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "bfl",
      model: "flux-2-klein",
      label: "FLUX.2 Klein (Ultra-Fast)",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: BFL_IMAGE_RATE_V1.perImageMicroUsdByModel["flux-2-klein"],
      rateVersion: BFL_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      supportsImageEdit: true,
    }),
    mk({
      provider: "bfl",
      model: "flux-kontext-max",
      label: "FLUX.1 Kontext Max (Edit)",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: BFL_IMAGE_RATE_V1.perImageMicroUsdByModel["flux-kontext-max"],
      rateVersion: BFL_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 4,
      supportsImageEdit: true,
    }),
    mk({
      provider: "bfl",
      model: "flux-kontext-pro",
      label: "FLUX.1 Kontext Pro (Edit)",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: BFL_IMAGE_RATE_V1.perImageMicroUsdByModel["flux-kontext-pro"],
      rateVersion: BFL_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 4,
      supportsImageEdit: true,
    }),
    mk({
      provider: "xai",
      model: "grok-imagine-image-2.0",
      label: "Grok Imagine Image 2.0",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: XAI_IMAGE_RATE_V1.perImageMicroUsdByModel["grok-imagine-image-2.0"],
      rateVersion: XAI_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 5,
      supportsImageEdit: true,
    }),
    mk({
      provider: "runway",
      model: "gen4_image",
      label: "Runway Gen-4 Image",
      kind: "image",
      capabilities: ["t2i", "image_ref"],
      unit: "image",
      rateMicroUsd: RUNWAY_IMAGE_RATE_V1.perImageMicroUsdByModel["gen4_image"],
      rateVersion: RUNWAY_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 3,
    }),
    mk({
      provider: "runway",
      model: "gen4_image_turbo",
      label: "Runway Gen-4 Image Turbo",
      kind: "image",
      capabilities: ["t2i", "image_ref"],
      unit: "image",
      rateMicroUsd: RUNWAY_IMAGE_RATE_V1.perImageMicroUsdByModel["gen4_image_turbo"],
      rateVersion: RUNWAY_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 3,
    }),
    mk({
      provider: "luma",
      model: "photon-1",
      label: "Luma Photon 1",
      kind: "image",
      capabilities: ["t2i", "character_ref"],
      unit: "image",
      rateMicroUsd: LUMA_IMAGE_RATE_V1.perImageMicroUsdByModel["photon-1"],
      rateVersion: LUMA_IMAGE_RATE_V1.version,
      gateway: "direct",
      supportsReferenceImages: true,
      maxReferenceImages: 4,
    }),
    mk({
      provider: "fal",
      model: "fal-ai/flux-2-pro",
      label: "FLUX.2 Pro (fal.ai)",
      kind: "image",
      capabilities: ["t2i", "image_ref"],
      unit: "image",
      rateMicroUsd: FAL_IMAGE_RATE_V1.perImageMicroUsdByModel["fal-ai/flux-2-pro"],
      rateVersion: FAL_IMAGE_RATE_V1.version,
      gateway: "fal",
      supportsReferenceImages: true,
      maxReferenceImages: 1,
    }),
    mk({
      provider: "fal",
      model: "fal-ai/flux-pro/kontext",
      label: "FLUX.1 Kontext Pro (fal.ai · Edit)",
      kind: "image",
      capabilities: ["t2i", "image_ref", "edit"],
      unit: "image",
      rateMicroUsd: FAL_IMAGE_RATE_V1.perImageMicroUsdByModel["fal-ai/flux-pro/kontext"],
      rateVersion: FAL_IMAGE_RATE_V1.version,
      gateway: "fal",
      supportsReferenceImages: true,
      maxReferenceImages: 1,
      supportsImageEdit: true,
    }),
    // Native H3 video engine
    mk({
      provider: "minimax",
      model: "MiniMax-H3",
      label: "MiniMax H3 Cinema",
      kind: "video",
      capabilities: ["t2va", "fl2va", "ref2va", "recast", "upscale", "native_audio"],
      unit: "second",
      rateMicroUsd: MINIMAX_H3_RATE_V1.rates.outputPerSecondMicroUsd["768P"],
      rateVersion: MINIMAX_H3_RATE_V1.version,
      gateway: "direct",
      supportsStartFrame: true,
      supportsEndFrame: true,
      supportsReferenceImages: true,
      maxReferenceImages: 9,
      supportsNativeAudio: true,
      resolutions: ["768P", "2K"],
      durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    }),
    // Multi-provider video, Act-Two & lipsync models
    ...MULTI_PROVIDER_VIDEO_SPECS.map((s) =>
      mk({
        provider: s.provider,
        model: s.model,
        label: s.label,
        kind: s.kind,
        capabilities: s.capabilities,
        unit: "second",
        rateMicroUsd: s.perSecondMicroUsd,
        rateVersion: s.rateSnapshot.version,
        gateway: s.gateway,
        supportsStartFrame: s.supportsStartFrame,
        supportsEndFrame: s.supportsEndFrame,
        supportsReferenceImages: s.supportsReferenceImages,
        maxReferenceImages: s.maxReferenceImages,
        supportsNativeAudio: s.supportsNativeAudio,
        supportsActTwo: s.supportsActTwo,
        supportsLipsync: s.supportsLipsync,
        resolutions: s.resolutions,
        durations: s.durations,
      }),
    ),
    // Voice / TTS models
    mk({
      provider: "elevenlabs",
      model: "eleven_v4",
      label: "ElevenLabs v4 (Flagship)",
      kind: "tts",
      capabilities: ["tts"],
      unit: "1k_chars",
      rateMicroUsd: ELEVENLABS_RATE_V1.per1kCharsMicroUsdByModel["eleven_v4"],
      rateVersion: ELEVENLABS_RATE_V1.version,
      gateway: "direct",
    }),
    mk({
      provider: "elevenlabs",
      model: "eleven_v3",
      label: "ElevenLabs v3",
      kind: "tts",
      capabilities: ["tts"],
      unit: "1k_chars",
      rateMicroUsd: ELEVENLABS_RATE_V1.per1kCharsMicroUsdByModel["eleven_v3"],
      rateVersion: ELEVENLABS_RATE_V1.version,
      gateway: "direct",
    }),
    mk({
      provider: "elevenlabs",
      model: "eleven_flash_v2_5",
      label: "ElevenLabs Flash v2.5",
      kind: "tts",
      capabilities: ["tts"],
      unit: "1k_chars",
      rateMicroUsd: ELEVENLABS_RATE_V1.per1kCharsMicroUsdByModel["eleven_flash_v2_5"],
      rateVersion: ELEVENLABS_RATE_V1.version,
      gateway: "direct",
    }),
  ];

  return {
    providers: {
      minimax: { name: PROVIDER_NAMES.minimax, keyPresent: keys.minimax.present, gateway: "direct" },
      elevenlabs: { name: PROVIDER_NAMES.elevenlabs, keyPresent: keys.elevenlabs.present, gateway: "direct" },
      runway: { name: PROVIDER_NAMES.runway, keyPresent: keys.runway.present, gateway: "direct" },
      kling: { name: PROVIDER_NAMES.kling, keyPresent: keys.kling.present, gateway: "direct" },
      google: { name: PROVIDER_NAMES.google, keyPresent: keys.google.present, gateway: "direct" },
      xai: { name: PROVIDER_NAMES.xai, keyPresent: keys.xai.present, gateway: "direct" },
      luma: { name: PROVIDER_NAMES.luma, keyPresent: keys.luma.present, gateway: "direct" },
      openai: { name: PROVIDER_NAMES.openai, keyPresent: keys.openai.present, gateway: "direct" },
      bfl: { name: PROVIDER_NAMES.bfl, keyPresent: keys.bfl.present, gateway: "direct" },
      fal: { name: PROVIDER_NAMES.fal, keyPresent: keys.fal.present, gateway: "fal" },
    },
    models,
  };
}

export type ProviderVideoInput = {
  provider: ExternalVideoProviderId;
  model: string;
  prompt?: string;
  duration?: number;
  aspect?: string;
  resolution?: string | null;
  generateAudio?: boolean;
  firstFrame?: string | null;
  lastFrame?: string | null;
  referenceImages?: string[];
  lookRevisionId?: string | null;
  elementRevisionIds?: string[];
  sourceVideo?: string | null;
  bodyControl?: boolean;
  expressionIntensity?: number;
  audioPath?: string | null;
  audioJobId?: string | null;
  /** Optional pending or finished voice job to wait on and mux onto the rendered video via FFmpeg. */
  dependsOnVoiceJobId?: string | null;
  muxVoiceAfterRender?: boolean;
  motionPreset?: { id: string; version: number } | null;
  episodeId?: string | null;
  slotId?: string | null;
  label?: string | null;
};

export function resolveVideoSpec(provider: string, model: string): VideoModelSpec {
  const spec = MULTI_PROVIDER_VIDEO_SPECS.find((s) => s.provider === provider && s.model === model);
  if (!spec) {
    const supported = MULTI_PROVIDER_VIDEO_SPECS.map((s) => `${s.provider}:${s.model}`).join(", ");
    throw new PlanError(`Unsupported multi-provider video/lipsync model "${provider}:${model}" (supported: ${supported}).`);
  }
  return spec;
}

function toManifestProbe(p: {
  container?: string;
  videoCodec?: string | null;
  audioCodec?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  durationS?: number | null;
} | null | undefined): ManifestMediaEntry["probe"] {
  if (!p) return null;
  return {
    container: p.container,
    videoCodec: p.videoCodec ?? null,
    audioCodec: p.audioCodec ?? null,
    ...(p.width != null ? { width: p.width } : {}),
    ...(p.height != null ? { height: p.height } : {}),
    ...(p.fps != null ? { fps: p.fps } : {}),
    ...(p.durationS != null ? { durationS: p.durationS } : {}),
  };
}

function nextKindOrdinal(media: ManifestMediaEntry[], kind: "image" | "video" | "audio"): number {
  return media.filter((m) => m.kind === kind).length + 1;
}

export async function prepareProviderVideoRequest(raw: ProviderVideoInput) {
  if (!raw || typeof raw.provider !== "string" || typeof raw.model !== "string") {
    throw new PlanError("provider and model are required.");
  }
  const spec = resolveVideoSpec(raw.provider, raw.model.trim());
  const media: ManifestMediaEntry[] = [];
  const warnings: string[] = [];

  let finalPrompt = "";
  let durationS = spec.defaultDuration;
  let aspect = raw.aspect ?? "16:9";
  let resolution: string | null = raw.resolution?.trim() || (spec.resolutions?.[0] ?? null);
  let generateAudio = raw.generateAudio !== undefined ? !!raw.generateAudio : spec.supportsNativeAudio;
  let firstFramePath: string | null = null;
  let lastFramePath: string | null = null;
  const referenceImagePaths: string[] = [];
  let look: LookSnapshot | null = null;
  let sourceVideoPath: string | null = null;
  let resolvedAudioPath: string | null = null;
  let pendingVoiceJobId: string | null = null;
  let muxVoiceAfterRender = !!raw.muxVoiceAfterRender;

  let jobKind: JobKind = spec.supportsLipsync ? "mp_lipsync" : "mp_video";
  let operation: JobOperation = spec.supportsActTwo ? "recast" : "generate";
  let lane: Lane = spec.supportsLipsync
    ? "lipsync"
    : spec.supportsActTwo
      ? "recast"
      : raw.slotId
        ? "desk"
        : "generate";
  let manifestMode: ManifestMode = "t2va";

  if (spec.supportsLipsync) {
    manifestMode = "lipsync";
    if (!raw.sourceVideo || !raw.sourceVideo.trim()) {
      throw new PlanError("sourceVideo path is required for lipsync models.");
    }
    const vSnap = await snapshotAsset(raw.sourceVideo.trim());
    if (vSnap.mediaKind !== "video") throw new PlanError(`${path.basename(raw.sourceVideo)} is not a video file.`);
    sourceVideoPath = vSnap.path;
    media.push({
      kind: "video",
      role: "reference_video",
      ordinal: nextKindOrdinal(media, "video"),
      sha256: vSnap.sha256,
      relativePath: vSnap.relativePath,
      bytes: vSnap.bytes,
      probe: toManifestProbe(vSnap.probe),
    });

    let audioCandidate = raw.audioPath?.trim() || null;
    if (!audioCandidate && raw.audioJobId?.trim()) {
      const vj = getJob(raw.audioJobId.trim());
      if (!vj || vj.status !== "succeeded") {
        throw new PlanError(`Audio job ${raw.audioJobId} must be a succeeded voice take.`);
      }
      const aOut = vj.outputs.find((o) => o.kind === "audio") ?? vj.outputs[0];
      if (!aOut?.path) throw new PlanError(`Audio job ${raw.audioJobId} has no audio output file.`);
      audioCandidate = aOut.path;
    }
    if (!audioCandidate) {
      throw new PlanError("audioPath or audioJobId is required for lipsync models.");
    }
    const aSnap = await snapshotAsset(audioCandidate);
    if (aSnap.mediaKind !== "audio") throw new PlanError(`${path.basename(audioCandidate)} is not an audio file.`);
    resolvedAudioPath = aSnap.path;
    media.push({
      kind: "audio",
      role: "reference_audio",
      ordinal: nextKindOrdinal(media, "audio"),
      sha256: aSnap.sha256,
      relativePath: aSnap.relativePath,
      bytes: aSnap.bytes,
      probe: toManifestProbe(aSnap.probe),
    });

    const detectedDur = vSnap.probe?.durationS ?? aSnap.probe?.durationS ?? raw.duration ?? spec.defaultDuration;
    durationS = Math.max(1, Math.min(60, Math.ceil(Number(detectedDur) || 5)));
    finalPrompt = (raw.prompt ?? "Sync lipsync").trim();
  } else if (spec.supportsActTwo) {
    manifestMode = "recast";
    if (!raw.sourceVideo || !raw.sourceVideo.trim()) {
      throw new PlanError("Driving performance video (sourceVideo) is required for Runway Act-Two.");
    }
    const vSnap = await snapshotAsset(raw.sourceVideo.trim());
    if (vSnap.mediaKind !== "video") throw new PlanError(`${path.basename(raw.sourceVideo)} is not a video file.`);
    sourceVideoPath = vSnap.path;
    media.push({
      kind: "video",
      role: "reference_video",
      ordinal: nextKindOrdinal(media, "video"),
      sha256: vSnap.sha256,
      relativePath: vSnap.relativePath,
      bytes: vSnap.bytes,
      probe: toManifestProbe(vSnap.probe),
    });

    if (raw.lookRevisionId && raw.lookRevisionId.trim()) {
      look = resolveLookSnapshot({ lookRevisionId: raw.lookRevisionId.trim() });
      const firstAsset = look.assets[0];
      if (!firstAsset) throw new PlanError(`Locked look "${look.displayName}" has no reference photos.`);
      const snap = getAssetSnapshot(firstAsset.assetSha256);
      if (!snap) throw new PlanError(`Look reference image ${firstAsset.displayName} is missing from asset store.`);
      await verifyAssetSnapshot(snap);
      media.push({
        kind: "image",
        role: "reference_image",
        ordinal: nextKindOrdinal(media, "image"),
        sha256: snap.sha256,
        relativePath: snap.relativePath,
        bytes: snap.bytes,
        probe: toManifestProbe(snap.probe),
      });
      referenceImagePaths.push(snap.path);
    } else {
      const charImg = raw.firstFrame?.trim() || raw.referenceImages?.[0]?.trim() || "";
      if (!charImg) {
        throw new PlanError("Character image (lookRevisionId, firstFrame, or referenceImages[0]) is required for Runway Act-Two.");
      }
      const cSnap = await snapshotAsset(charImg);
      if (cSnap.mediaKind !== "image") throw new PlanError(`${path.basename(charImg)} is not an image file.`);
      media.push({
        kind: "image",
        role: "reference_image",
        ordinal: nextKindOrdinal(media, "image"),
        sha256: cSnap.sha256,
        relativePath: cSnap.relativePath,
        bytes: cSnap.bytes,
        probe: toManifestProbe(cSnap.probe),
      });
      referenceImagePaths.push(cSnap.path);
    }

    if (!["16:9", "9:16", "1:1", "4:3", "3:4"].includes(aspect)) {
      aspect = "16:9";
    }
    const detectedDur = vSnap.probe?.durationS ?? raw.duration ?? spec.defaultDuration;
    durationS = Math.max(3, Math.min(30, Math.ceil(Number(detectedDur) || 5)));
    finalPrompt = (raw.prompt ?? (look ? `Act-Two performance as ${look.characterDisplayName}` : "Runway Act-Two character performance")).trim();
  } else {
    const promptText = typeof raw.prompt === "string" ? raw.prompt.normalize("NFC").replace(/\r\n?/g, "\n").trim() : "";
    if (!promptText) throw new PlanError("Video prompt is required.");
    if ([...promptText].length > 3500) throw new PlanError("Video prompt must be 3,500 characters or fewer.");

    if (!["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(aspect)) {
      throw new PlanError('aspect must be one of "16:9", "9:16", "1:1", "4:3", "3:4", or "21:9".');
    }

    durationS = raw.duration === undefined ? spec.defaultDuration : Number(raw.duration);
    if (!Number.isInteger(durationS) || durationS < 4 || durationS > 15) {
      throw new PlanError("duration must be an integer between 4 and 15 seconds.");
    }

    const promptBlocks: string[] = [promptText];

    if (raw.firstFrame && raw.firstFrame.trim()) {
      if (!spec.supportsStartFrame) {
        throw new PlanError(`${spec.label} does not support start-frame image-to-video.`);
      }
      const fSnap = await snapshotAsset(raw.firstFrame.trim());
      if (fSnap.mediaKind !== "image") throw new PlanError(`${path.basename(raw.firstFrame)} is not an image file.`);
      firstFramePath = fSnap.path;
      media.push({
        kind: "image",
        role: "first_frame",
        ordinal: nextKindOrdinal(media, "image"),
        sha256: fSnap.sha256,
        relativePath: fSnap.relativePath,
        bytes: fSnap.bytes,
        probe: toManifestProbe(fSnap.probe),
      });
    }

    if (raw.lastFrame && raw.lastFrame.trim()) {
      if (!spec.supportsEndFrame) {
        throw new PlanError(`${spec.label} does not support end-frame interpolation.`);
      }
      const lSnap = await snapshotAsset(raw.lastFrame.trim());
      if (lSnap.mediaKind !== "image") throw new PlanError(`${path.basename(raw.lastFrame)} is not an image file.`);
      lastFramePath = lSnap.path;
      media.push({
        kind: "image",
        role: "last_frame",
        ordinal: nextKindOrdinal(media, "image"),
        sha256: lSnap.sha256,
        relativePath: lSnap.relativePath,
        bytes: lSnap.bytes,
        probe: toManifestProbe(lSnap.probe),
      });
    }

    if (raw.lookRevisionId && raw.lookRevisionId.trim()) {
      look = resolveLookSnapshot({ lookRevisionId: raw.lookRevisionId.trim() });
      const lookLines = [
        `Character continuity: preserve exact facial identity, hair and wardrobe for ${look.characterDisplayName}.`,
      ];
      if (look.visualLook) lookLines.push(`Visual style: ${look.visualLook}.`);
      if (look.continuityNotes) lookLines.push(`Notes: ${look.continuityNotes}`);
      promptBlocks.push(lookLines.join(" "));

      if (spec.supportsReferenceImages) {
        for (const asset of look.assets.slice(0, spec.maxReferenceImages)) {
          const snap = getAssetSnapshot(asset.assetSha256);
          if (!snap) throw new PlanError(`Look reference image ${asset.displayName} is missing from asset store.`);
          await verifyAssetSnapshot(snap);
          media.push({
            kind: "image",
            role: "reference_image",
            ordinal: nextKindOrdinal(media, "image"),
            sha256: snap.sha256,
            relativePath: snap.relativePath,
            bytes: snap.bytes,
            probe: toManifestProbe(snap.probe),
          });
          referenceImagePaths.push(snap.path);
        }
        if (look.assets.length > spec.maxReferenceImages) {
          warnings.push(`${spec.label} accepts up to ${spec.maxReferenceImages} reference image(s); attached the first ${spec.maxReferenceImages} photos from ${look.displayName}.`);
        }
      } else {
        warnings.push(`${spec.label} does not accept multi-reference images directly; character continuity notes were compiled into the prompt.`);
      }
    }

    if (raw.elementRevisionIds?.length) {
      const resolvedEls = await resolveLockedElementSnapshots(raw.elementRevisionIds);
      const startIdx = referenceImagePaths.length + 1;
      for (const el of resolvedEls) {
        if (spec.supportsReferenceImages) {
          for (const a of el.assets) {
            if (referenceImagePaths.length >= spec.maxReferenceImages) break;
            media.push({
              kind: "image",
              role: "reference_image",
              ordinal: nextKindOrdinal(media, "image"),
              sha256: a.snapshot.sha256,
              relativePath: a.snapshot.relativePath,
              bytes: a.snapshot.bytes,
              probe: toManifestProbe(a.snapshot.probe),
            });
            referenceImagePaths.push(a.snapshot.path);
          }
        }
      }
      const { lines } = compileElementDirectives(
        resolvedEls.map((el) => ({
          elementName: el.elementName,
          kind: el.kind,
          references: el.assets.map((a) => ({ id: a.assetSha256 })),
          hexPalette: el.hexPalette,
          continuityNotes: el.continuityNotes,
          visualStyle: el.visualStyle,
        })),
        startIdx,
      );
      if (lines.length) promptBlocks.push(`World & Elements:\n${lines.join("\n")}`);
    }

    if (raw.referenceImages?.length) {
      if (!spec.supportsReferenceImages) {
        throw new PlanError(`${spec.label} does not support reference images; pass firstFrame or stage a keyframe first.`);
      }
      for (const p of raw.referenceImages) {
        if (referenceImagePaths.length >= spec.maxReferenceImages) break;
        const rSnap = await snapshotAsset(p);
        if (rSnap.mediaKind !== "image") throw new PlanError(`${path.basename(p)} is not an image file.`);
        media.push({
          kind: "image",
          role: "reference_image",
          ordinal: nextKindOrdinal(media, "image"),
          sha256: rSnap.sha256,
          relativePath: rSnap.relativePath,
          bytes: rSnap.bytes,
          probe: toManifestProbe(rSnap.probe),
        });
        referenceImagePaths.push(rSnap.path);
      }
    }

    // Optional voiceover dependency / muxing for Episode slots
    const voiceIdCandidate = raw.dependsOnVoiceJobId?.trim() || (muxVoiceAfterRender ? raw.audioJobId?.trim() : null) || null;
    if (voiceIdCandidate) {
      const vj = getJob(voiceIdCandidate);
      if (!vj) throw new PlanError(`Voice job ${voiceIdCandidate} was not found.`);
      if (vj.status === "succeeded") {
        const aOut = vj.outputs.find((o) => o.kind === "audio") ?? vj.outputs[0];
        if (aOut?.path) {
          const aSnap = await snapshotAsset(aOut.path);
          resolvedAudioPath = aSnap.path;
          muxVoiceAfterRender = true;
          media.push({
            kind: "audio",
            role: "reference_audio",
            ordinal: nextKindOrdinal(media, "audio"),
            sha256: aSnap.sha256,
            relativePath: aSnap.relativePath,
            bytes: aSnap.bytes,
            probe: toManifestProbe(aSnap.probe),
          });
        }
      } else if (["queued", "waiting", "submitting", "submitted", "processing", "downloading"].includes(vj.status)) {
        pendingVoiceJobId = vj.id;
        muxVoiceAfterRender = true;
      } else {
        throw new PlanError(`Voice job ${voiceIdCandidate} is ${vj.status} and cannot be muxed.`);
      }
    } else if (muxVoiceAfterRender && raw.audioPath?.trim()) {
      const aSnap = await snapshotAsset(raw.audioPath.trim());
      if (aSnap.mediaKind !== "audio") throw new PlanError(`${path.basename(raw.audioPath)} is not an audio file.`);
      resolvedAudioPath = aSnap.path;
      media.push({
        kind: "audio",
        role: "reference_audio",
        ordinal: nextKindOrdinal(media, "audio"),
        sha256: aSnap.sha256,
        relativePath: aSnap.relativePath,
        bytes: aSnap.bytes,
        probe: toManifestProbe(aSnap.probe),
      });
    }

    finalPrompt = promptBlocks.join("\n\n");
    if ([...finalPrompt].length > 3900) {
      finalPrompt = [...finalPrompt].slice(0, 3900).join("");
    }
    manifestMode = firstFramePath || lastFramePath ? "fl2va" : referenceImagePaths.length > 0 ? "ref2va" : "t2va";
  }

  const totalMicroUsd = spec.perSecondMicroUsd * durationS;
  const rateUsd = microUsdToUsd(spec.perSecondMicroUsd);
  const totalUsd = microUsdToUsd(totalMicroUsd);

  const estimate: CostEstimate = {
    provider: spec.provider,
    totalUsd,
    totalMicroUsd,
    lines: [
      {
        label: `${spec.label}`,
        qty: durationS,
        unit: "seconds",
        rate: rateUsd,
        usd: totalUsd,
      },
    ],
    units: { kind: "seconds", value: durationS },
    notes: [
      `${spec.label} list rate ($${rateUsd}/s, snapshot ${spec.rateSnapshot.version}).`,
      ...warnings,
    ],
    rateBasis: {
      provider: spec.provider as any,
      rateVersion: spec.rateSnapshot.version,
      sourceUrl: spec.rateSnapshot.sourceUrl,
      checkedAtIsoDate: spec.rateSnapshot.checkedAtIsoDate,
    },
    precisionPolicy: COST_PRECISION_POLICY,
  };

  const manifestRaw: SubmissionManifest = {
    manifestVersion: MANIFEST_VERSION,
    compiler: {
      version: MULTI_PROVIDER_COMPILER_VERSION,
      motionPreset: raw.motionPreset ? { id: raw.motionPreset.id, version: raw.motionPreset.version } : null,
    },
    provider: spec.provider,
    model: spec.model,
    mode: manifestMode,
    finalPrompt,
    request: { durationS, ratio: aspect, resolution: null },
    character: look ? { id: look.characterId, displayName: look.characterDisplayName } : null,
    look,
    media,
    voice: null,
    recast: null,
    delivery: muxVoiceAfterRender ? { soundtrack: "voice", trimRecipe: null, stitchRecipe: null } : null,
    outputs: null,
  };
  const { manifest, manifestSha256: mHash } = finalizeManifest(manifestRaw);

  const requestHash = semanticSha256({
    kind: jobKind,
    operation,
    provider: spec.provider,
    model: spec.model,
    finalPrompt,
    durationS,
    aspect,
    resolution,
    generateAudio: spec.supportsNativeAudio ? generateAudio : null,
    bodyControl: spec.supportsActTwo ? (raw.bodyControl ?? true) : null,
    expressionIntensity: spec.supportsActTwo ? (raw.expressionIntensity ?? 3) : null,
    lookRevisionId: look?.lookRevisionId ?? null,
    elementRevisionIds: (raw.elementRevisionIds ?? []).slice().sort(),
    motionPreset: raw.motionPreset ?? null,
    pendingVoiceJobId,
    muxVoiceAfterRender,
    mediaShas: media.map((m) => m.sha256),
    episodeId: raw.episodeId ?? null,
    slotId: raw.slotId ?? null,
  });

  return {
    spec,
    jobKind,
    operation,
    lane,
    finalPrompt,
    durationS,
    aspect,
    resolution,
    generateAudio,
    firstFramePath,
    lastFramePath,
    referenceImagePaths,
    look,
    sourceVideoPath,
    resolvedAudioPath,
    pendingVoiceJobId,
    muxVoiceAfterRender,
    warnings,
    estimate,
    manifest,
    manifestSha256: mHash,
    requestHash,
  };
}

export async function estimateProviderVideo(raw: ProviderVideoInput) {
  const prepared = await prepareProviderVideoRequest(raw);
  const quote = createJobQuote({
    requestHash: prepared.requestHash,
    manifestHash: prepared.manifestSha256,
    rateSnapshot: prepared.spec.rateSnapshot,
    estimate: prepared.estimate,
  });
  return {
    estimate: prepared.estimate,
    quote: { quoteId: quote.id, expiresAt: quote.expiresAt },
    requestHash: prepared.requestHash,
    manifestHash: prepared.manifestSha256,
    provider: prepared.spec.provider,
    model: prepared.spec.model,
    durationS: prepared.durationS,
    compiledPrompt: prepared.finalPrompt,
    warnings: prepared.warnings,
  };
}

export async function submitProviderVideo(
  raw: ProviderVideoInput,
  meta: { source: "dashboard" | "mcp"; episodeId?: string | null; slotId?: string | null; label?: string | null },
  opts: {
    quoteId?: string | null;
    idempotencyKey?: string | null;
    beforeAdmission?: () => void;
    frozenSlot?: Record<string, unknown> | null;
  } = {},
): Promise<Job> {
  const prepared = await prepareProviderVideoRequest({
    ...raw,
    episodeId: meta.episodeId ?? raw.episodeId ?? null,
    slotId: meta.slotId ?? raw.slotId ?? null,
  });

  const defaultLabel = prepared.spec.supportsLipsync
    ? `Lipsync: ${path.basename(prepared.sourceVideoPath ?? "clip")}`
    : prepared.spec.supportsActTwo
      ? `Act-Two: ${prepared.look?.characterDisplayName ?? path.basename(prepared.sourceVideoPath ?? "performance")}`
      : `${prepared.spec.model.split("/").pop()}: ${prepared.finalPrompt.slice(0, 44)}`;

  const admitted = admitSubmission({
    idempotencyKey: opts.idempotencyKey ?? null,
    quoteId: opts.quoteId ?? null,
    beforeAdmission: opts.beforeAdmission,
    requestHash: prepared.requestHash,
    operation: prepared.operation,
    provider: prepared.spec.provider,
    jobKind: prepared.jobKind,
    lane: prepared.lane,
    label: meta.label ?? raw.label ?? defaultLabel,
    dependsOn: prepared.pendingVoiceJobId,
    params: {
      model: prepared.spec.model,
      rawPrompt: raw.prompt ?? "",
      prompt: prepared.finalPrompt,
      duration: prepared.durationS,
      aspect: prepared.aspect,
      resolution: prepared.resolution,
      generateAudio: prepared.generateAudio,
      firstFrame: prepared.firstFramePath,
      lastFrame: prepared.lastFramePath,
      referenceImages: prepared.referenceImagePaths,
      lookRevisionId: prepared.look?.lookRevisionId ?? null,
      elementRevisionIds: raw.elementRevisionIds ?? [],
      sourceVideo: prepared.sourceVideoPath,
      bodyControl: raw.bodyControl ?? true,
      expressionIntensity: raw.expressionIntensity ?? 3,
      audioPath: prepared.resolvedAudioPath,
      voiceJobIdForMux: prepared.pendingVoiceJobId ?? raw.audioJobId ?? null,
      muxVoiceAfterRender: prepared.muxVoiceAfterRender,
      motionPreset: raw.motionPreset ?? null,
      ...(opts.frozenSlot ? { slotFrozenSlot: opts.frozenSlot } : {}),
    },
    estimate: prepared.estimate,
    episodeId: meta.episodeId ?? raw.episodeId ?? null,
    slotId: meta.slotId ?? raw.slotId ?? null,
    source: meta.source,
    provenance: {
      manifest: prepared.manifest,
      compilerVersion: MULTI_PROVIDER_COMPILER_VERSION,
      motionPreset: raw.motionPreset ?? null,
      characterId: prepared.look?.characterId ?? null,
      lookRevisionId: prepared.look?.lookRevisionId ?? null,
      rateSnapshot: prepared.spec.rateSnapshot,
      ...(opts.frozenSlot ? { frozenSlot: opts.frozenSlot } : {}),
    },
    quoteContext: {
      manifestHash: prepared.manifestSha256,
      rateSnapshot: prepared.spec.rateSnapshot,
    },
  });

  if (admitted.created) kickRunner();
  return admitted.job;
}

export async function advanceProviderVideo(job: Job, ctl: { extend: () => void }): Promise<void> {
  ctl.extend();
  const params = job.params ?? {};
  const spec = resolveVideoSpec(job.provider, String(params.model ?? ""));
  const pollDelayMs = process.env.H3_STUDIO_FAST_POLL === "1" ? 30 : 4000;
  const costOp: JobOperation = spec.supportsActTwo ? "recast" : (params.costOperation as JobOperation) || "generate";

  if (!params.remoteSubmitted) {
    const existingAttempts = getProviderTaskCosts(job.id);
    const attemptIndex = existingAttempts.length + 1;
    const expectedGeneration = typeof params.providerConnectionGeneration === "string" ? params.providerConnectionGeneration : undefined;

    patchJob(job.id, { status: "submitting", submittedAt: Date.now() }, `Submitting to ${spec.label}`);
    recordProviderTaskCost({
      jobId: job.id,
      segmentIndex: 1,
      attemptIndex,
      operation: costOp,
      state: "submitting",
      submittedAt: Date.now(),
    });

    try {
      let providerTaskId = "";
      const nextParams: Record<string, unknown> = { ...params, remoteSubmitted: true, acceptedAttemptIndex: attemptIndex };
      const refImgs = Array.isArray(params.referenceImages) ? (params.referenceImages as string[]) : [];

      if (spec.provider === "fal") {
        let payload: Record<string, unknown>;
        if (spec.supportsLipsync) {
          payload = {
            video_url: fileToDataUri(String(params.sourceVideo)),
            audio_url: fileToDataUri(String(params.audioPath)),
          };
        } else {
          payload = {
            prompt: String(params.prompt ?? ""),
            duration: String(params.duration ?? spec.defaultDuration),
            aspect_ratio: String(params.aspect ?? "16:9"),
            ...(params.firstFrame ? { image_url: fileToDataUri(String(params.firstFrame)) } : {}),
          };
        }
        const ticket = await submitFalVideoQueue({ endpoint: spec.model, payload, expectedGeneration });
        providerTaskId = ticket.requestId;
        nextParams.falTicket = ticket;
      } else if (spec.provider === "minimax") {
        const submitted = await mm.submitHailuoVideo({
          model: spec.model,
          prompt: String(params.prompt ?? ""),
          seconds: Number(params.duration ?? spec.defaultDuration),
          resolution: typeof params.resolution === "string" ? params.resolution : null,
          firstFramePath: params.firstFrame ? String(params.firstFrame) : null,
          lastFramePath: params.lastFrame ? String(params.lastFrame) : null,
          expectedGeneration,
        });
        providerTaskId = submitted.taskId;
        nextParams.hailuoTaskId = submitted.taskId;
      } else if (spec.provider === "google") {
        const submitted = await submitGoogleVideo({
          model: spec.model,
          prompt: String(params.prompt ?? ""),
          seconds: Number(params.duration ?? spec.defaultDuration),
          aspect: String(params.aspect ?? "16:9"),
          resolution: typeof params.resolution === "string" ? params.resolution : null,
          generateAudio: params.generateAudio !== undefined ? Boolean(params.generateAudio) : undefined,
          firstFramePath: params.firstFrame ? String(params.firstFrame) : null,
          lastFramePath: params.lastFrame ? String(params.lastFrame) : null,
          referenceImagePaths: refImgs,
          expectedGeneration,
        });
        providerTaskId = submitted.operationName;
        nextParams.googleOperationName = submitted.operationName;
      } else if (spec.provider === "xai") {
        const submitted = await submitXaiVideo({
          model: spec.model,
          prompt: String(params.prompt ?? ""),
          seconds: Number(params.duration ?? spec.defaultDuration),
          aspect: String(params.aspect ?? "16:9"),
          resolution: typeof params.resolution === "string" ? params.resolution : null,
          firstFramePath: params.firstFrame ? String(params.firstFrame) : null,
          referenceImagePaths: refImgs,
          expectedGeneration,
        });
        providerTaskId = submitted.taskId;
        nextParams.xaiTaskId = submitted.taskId;
      } else if (spec.provider === "luma") {
        const submitted = await submitLumaVideo({
          model: spec.model,
          prompt: String(params.prompt ?? ""),
          seconds: Number(params.duration ?? spec.defaultDuration),
          aspect: String(params.aspect ?? "16:9"),
          resolution: typeof params.resolution === "string" ? params.resolution : null,
          firstFramePath: params.firstFrame ? String(params.firstFrame) : null,
          lastFramePath: params.lastFrame ? String(params.lastFrame) : null,
          expectedGeneration,
        });
        providerTaskId = submitted.taskId;
        nextParams.lumaTaskId = submitted.taskId;
      } else if (spec.provider === "runway") {
        if (spec.supportsActTwo) {
          const submitted = await submitRunwayActTwo({
            drivingVideoPath: String(params.sourceVideo ?? ""),
            characterImagePath: String(refImgs[0] ?? params.firstFrame ?? ""),
            aspect: String(params.aspect ?? "16:9"),
            bodyControl: params.bodyControl !== undefined ? Boolean(params.bodyControl) : true,
            expressionIntensity: typeof params.expressionIntensity === "number" ? params.expressionIntensity : 3,
            expectedGeneration,
          });
          providerTaskId = submitted.taskId;
          nextParams.runwayTaskId = submitted.taskId;
        } else {
          const submitted = await submitRunwayVideo({
            model: spec.model,
            prompt: String(params.prompt ?? ""),
            seconds: Number(params.duration ?? spec.defaultDuration),
            aspect: String(params.aspect ?? "16:9"),
            firstFramePath: params.firstFrame ? String(params.firstFrame) : null,
            lastFramePath: params.lastFrame ? String(params.lastFrame) : null,
            referenceImagePaths: refImgs,
            expectedGeneration,
          });
          providerTaskId = submitted.taskId;
          nextParams.runwayTaskId = submitted.taskId;
        }
      } else if (spec.provider === "kling") {
        if (spec.supportsLipsync) {
          const submitted = await submitKlingLipsync({
            sourceVideoPath: String(params.sourceVideo ?? ""),
            audioPath: String(params.audioPath ?? ""),
            expectedGeneration,
          });
          providerTaskId = submitted.taskId;
          nextParams.klingTaskId = submitted.taskId;
          nextParams.klingEndpoint = submitted.endpoint;
        } else {
          const submitted = await submitKlingVideo({
            model: spec.model,
            prompt: String(params.prompt ?? ""),
            seconds: Number(params.duration ?? spec.defaultDuration),
            aspect: String(params.aspect ?? "16:9"),
            generateAudio: params.generateAudio !== undefined ? Boolean(params.generateAudio) : undefined,
            firstFramePath: params.firstFrame ? String(params.firstFrame) : null,
            lastFramePath: params.lastFrame ? String(params.lastFrame) : null,
            expectedGeneration,
          });
          providerTaskId = submitted.taskId;
          nextParams.klingTaskId = submitted.taskId;
          nextParams.klingEndpoint = submitted.endpoint;
        }
      }

      ctl.extend();
      advanceProviderTaskCost(job.id, 1, attemptIndex, { state: "accepted", providerTaskId });
      patchJob(
        job.id,
        {
          status: "submitted",
          providerTaskId,
          params: nextParams,
          nextRunAt: Date.now() + pollDelayMs,
        },
        `Accepted by ${spec.label} (${providerTaskId})`,
      );
      return;
    } catch (e) {
      ctl.extend();
      const outcome = classifyCreateFailure(e);
      if (outcome === "rejected") {
        atomicWrite(() => {
          advanceProviderTaskCost(job.id, 1, attemptIndex, {
            state: "rejected",
            calculatedMicroUsd: 0,
            evidence: "confirmed_zero",
            reconciledAt: Date.now(),
          });
          const failed = patchJob(job.id, { status: "failed", error: (e as Error).message, completedAt: Date.now(), actualUsd: 0 });
          recordSpend(failed, 0, null, "Rejected before video generation — $0 billed.", { evidenceState: "confirmed_zero" });
          releaseReservationIfOpen(job.id, "Definite provider rejection");
          releaseOperationForJob(job.id, "Definite provider rejection");
        });
        return;
      }
      advanceProviderTaskCost(job.id, 1, attemptIndex, { state: "unknown", evidence: "unknown" });
      patchJob(job.id, { status: "failed", error: `SUBMISSION_UNKNOWN — ${(e as Error).message}`, completedAt: Date.now() });
      return;
    }
  }

  // Stage 2: Poll & Download
  const attemptIndex = Number(params.acceptedAttemptIndex ?? 1);
  const outDir = path.join(getDataDir(), "jobs", job.id);
  fs.mkdirSync(outDir, { recursive: true });
  const shouldMuxVoice = Boolean(params.muxVoiceAfterRender);
  const rawFileName = spec.supportsLipsync ? "lipsync.mp4" : shouldMuxVoice ? "raw-video.mp4" : "video.mp4";
  const rawDestPath = path.join(outDir, rawFileName);

  const failReported = (errMsg: string, providerLabel: string) => {
    atomicWrite(() => {
      advanceProviderTaskCost(job.id, 1, attemptIndex, {
        state: "rejected",
        calculatedMicroUsd: 0,
        evidence: "confirmed_zero",
        reconciledAt: Date.now(),
      });
      const failed = patchJob(job.id, { status: "failed", error: errMsg, completedAt: Date.now(), actualUsd: 0 });
      recordSpend(failed, 0, null, `${providerLabel} reported failed video — $0 billed.`, { evidenceState: "confirmed_zero" });
      releaseReservationIfOpen(job.id, "Provider reported failure");
      releaseOperationForJob(job.id, "Provider reported failure");
    });
  };

  if (spec.provider === "fal") {
    const ticket = params.falTicket as FalQueueTicket;
    const polled = await pollFalVideoQueue(ticket);
    ctl.extend();
    if (polled.status === "IN_QUEUE" || polled.status === "IN_PROGRESS") {
      patchJob(job.id, { status: "processing", nextRunAt: Date.now() + pollDelayMs });
      return;
    }
    if (polled.status === "FAILED" || !polled.videoUrl) {
      failReported(polled.error ?? "fal.ai video generation failed.", "fal.ai");
      return;
    }
    patchJob(job.id, { status: "downloading" }, "Downloading video from fal.ai");
    await mm.downloadTo(polled.videoUrl, rawDestPath);
  } else if (spec.provider === "minimax") {
    const taskId = String(params.hailuoTaskId ?? job.providerTaskId ?? "");
    const polled = await mm.pollHailuoVideo(taskId);
    ctl.extend();
    if (polled.status === "processing") {
      patchJob(job.id, { status: "processing", nextRunAt: Date.now() + pollDelayMs });
      return;
    }
    if (polled.status === "failed" || !polled.videoUrl) {
      failReported(polled.error ?? "MiniMax Hailuo task failed.", "MiniMax");
      return;
    }
    patchJob(job.id, { status: "downloading" }, "Downloading video from MiniMax Hailuo");
    await mm.downloadTo(polled.videoUrl, rawDestPath);
  } else if (spec.provider === "google") {
    const opName = String(params.googleOperationName ?? job.providerTaskId ?? "");
    const polled = await pollGoogleVideo(opName);
    ctl.extend();
    if (polled.status === "processing") {
      patchJob(job.id, { status: "processing", nextRunAt: Date.now() + pollDelayMs });
      return;
    }
    if (polled.status === "failed" || !polled.videoUri) {
      failReported(polled.error ?? "Google Veo failed.", "Google Veo");
      return;
    }
    patchJob(job.id, { status: "downloading" }, "Downloading video from Google Veo");
    await downloadGoogleVideoTo(polled.videoUri, rawDestPath);
  } else if (spec.provider === "xai") {
    const taskId = String(params.xaiTaskId ?? job.providerTaskId ?? "");
    const polled = await pollXaiVideo(taskId);
    ctl.extend();
    if (polled.status === "processing") {
      patchJob(job.id, { status: "processing", nextRunAt: Date.now() + pollDelayMs });
      return;
    }
    if (polled.status === "failed" || !polled.videoUrl) {
      failReported(polled.error ?? "xAI Grok Imagine video failed.", "xAI");
      return;
    }
    patchJob(job.id, { status: "downloading" }, "Downloading video from xAI Grok Imagine");
    await mm.downloadTo(polled.videoUrl, rawDestPath);
  } else if (spec.provider === "luma") {
    const taskId = String(params.lumaTaskId ?? job.providerTaskId ?? "");
    const polled = await pollLumaVideo(taskId);
    ctl.extend();
    if (polled.status === "processing") {
      patchJob(job.id, { status: "processing", nextRunAt: Date.now() + pollDelayMs });
      return;
    }
    if (polled.status === "failed" || !polled.videoUrl) {
      failReported(polled.error ?? "Luma Labs Ray task failed.", "Luma Labs");
      return;
    }
    patchJob(job.id, { status: "downloading" }, "Downloading video from Luma Labs");
    await mm.downloadTo(polled.videoUrl, rawDestPath);
  } else if (spec.provider === "runway") {
    const taskId = String(params.runwayTaskId ?? job.providerTaskId ?? "");
    const polled = await pollRunwayTask(taskId);
    ctl.extend();
    if (polled.status === "processing") {
      patchJob(job.id, { status: "processing", nextRunAt: Date.now() + pollDelayMs });
      return;
    }
    if (polled.status === "failed" || !polled.videoUrl) {
      failReported(polled.error ?? "Runway task failed.", "Runway");
      return;
    }
    patchJob(job.id, { status: "downloading" }, "Downloading video from Runway");
    await mm.downloadTo(polled.videoUrl, rawDestPath);
  } else if (spec.provider === "kling") {
    const taskId = String(params.klingTaskId ?? job.providerTaskId ?? "");
    const endpoint = (params.klingEndpoint as KlingTaskEndpoint) || (spec.supportsLipsync ? "lip-sync" : "text2video");
    const polled = await pollKlingTask(endpoint, taskId);
    ctl.extend();
    if (polled.status === "processing") {
      patchJob(job.id, { status: "processing", nextRunAt: Date.now() + pollDelayMs });
      return;
    }
    if (polled.status === "failed" || !polled.videoUrl) {
      failReported(polled.error ?? "Kling Direct task failed.", "Kling Direct");
      return;
    }
    patchJob(job.id, { status: "downloading" }, "Downloading video from Kling Direct");
    await mm.downloadTo(polled.videoUrl, rawDestPath);
  }

  ctl.extend();
  const rawSnap = await snapshotAsset(rawDestPath);
  const rawProbed = await probe(rawDestPath).catch(() => null);
  const requestedDur = Math.max(1, Number(params.duration ?? spec.defaultDuration));
  const deliveredSeconds = Math.max(1, Math.round(rawProbed?.durationS ?? requestedDur));

  const outputs: JobOutput[] = [];
  let mainDestPath = rawDestPath;
  let mainFileName = rawFileName;
  let mainSnap = rawSnap;
  let mainProbed = rawProbed;

  if (shouldMuxVoice) {
    let voicePath = typeof params.audioPath === "string" && params.audioPath ? params.audioPath : null;
    if (!voicePath && typeof params.voiceJobIdForMux === "string" && params.voiceJobIdForMux) {
      const vj = getJob(params.voiceJobIdForMux);
      const aOut = vj?.outputs.find((o) => o.kind === "audio") ?? vj?.outputs[0];
      if (aOut?.path && fs.existsSync(aOut.path)) voicePath = aOut.path;
    }
    if (voicePath && fs.existsSync(voicePath) && (await ffmpegAvailable())) {
      const muxedPath = path.join(outDir, "video.mp4");
      patchJob(job.id, { status: "downloading" }, "Muxing ElevenLabs voiceover onto rendered take via FFmpeg");
      await stitch([{ file: rawDestPath, trimTo: null }], "voice", voicePath, muxedPath, 0);
      if (fs.existsSync(muxedPath)) {
        mainDestPath = muxedPath;
        mainFileName = "video.mp4";
        mainSnap = await snapshotAsset(muxedPath);
        mainProbed = await probe(muxedPath).catch(() => rawProbed);
        outputs.push({
          path: rawDestPath,
          name: rawFileName,
          kind: "video",
          mime: mimeOf(rawDestPath),
          bytes: rawSnap.bytes,
          durationS: rawProbed?.durationS ?? deliveredSeconds,
          role: "segment",
          sha256: rawSnap.sha256,
        });
      }
    }
  }

  outputs.unshift({
    path: mainDestPath,
    name: mainFileName,
    kind: "video",
    mime: mimeOf(mainDestPath),
    bytes: mainSnap.bytes,
    durationS: mainProbed?.durationS ?? deliveredSeconds,
    role: "main",
    sha256: mainSnap.sha256,
  });

  const settledMicroUsd = spec.perSecondMicroUsd * deliveredSeconds;
  const settledUsd = microUsdToUsd(settledMicroUsd);
  const rateUsd = microUsdToUsd(spec.perSecondMicroUsd);

  const actual: CostEstimate & { basis: string } = {
    provider: spec.provider,
    totalUsd: settledUsd,
    totalMicroUsd: settledMicroUsd,
    lines: [
      {
        label: spec.label,
        qty: deliveredSeconds,
        unit: "seconds",
        rate: rateUsd,
        usd: settledUsd,
      },
    ],
    units: { kind: "seconds", value: deliveredSeconds },
    notes: [`Settled ${deliveredSeconds}s at $${rateUsd}/s (${spec.label}).`],
    evidence: "usage_calculated",
    basis: "usage",
  };

  atomicWrite(() => {
    advanceProviderTaskCost(job.id, 1, attemptIndex, {
      state: "terminal",
      providerTaskId: job.providerTaskId ?? undefined,
      reportedUsage: { seconds: deliveredSeconds, model: spec.model },
      calculatedMicroUsd: settledMicroUsd,
      evidence: "usage",
      reconciledAt: Date.now(),
    });
    const done = patchJob(
      job.id,
      {
        status: "succeeded",
        outputs,
        actual,
        actualUsd: settledUsd,
        completedAt: Date.now(),
      },
      `Delivered ${deliveredSeconds}s video (${spec.label})`,
    );
    recordSpendMicro(done, settledMicroUsd, { kind: "seconds", value: deliveredSeconds }, `${spec.model} (${deliveredSeconds}s)`, {
      evidenceState: "usage_calculated",
      rateVersion: spec.rateSnapshot.version,
    });
    releaseReservationIfOpen(job.id, "Multi-provider video settled");
  });
}
