import fs from "node:fs";
import path from "node:path";
import { COST_PRECISION_POLICY, microUsdToUsd, type CostEstimate } from "./cost.js";
import { PlanError } from "./h3plan.js";
import { patchJob, type Job, type JobOutput } from "./jobs.js";
import { mimeOf, probe } from "./media.js";
import { getDataDir } from "./paths.js";
import * as mm from "./providers/minimax.js";
import { fileToDataUri, generateFalImages } from "./providers/fal.js";
import { generateBflImages, generateGoogleImages, generateOpenAiImages } from "./providers/direct-models.js";
import { generateRunwayImages } from "./providers/runway.js";
import { generateXaiImages } from "./providers/xai.js";
import { generateLumaImages } from "./providers/luma.js";
import type { ProviderId } from "./secrets.js";
import { recordSpend, recordSpendMicro } from "./spend.js";
import { kickRunner } from "./runner.js";
import {
  admitSubmission,
  classifyCreateFailure,
  releaseOperationForJob,
  releaseReservationIfOpen,
} from "./admission.js";
import {
  advanceProviderTaskCost,
  atomicWrite,
  createJobQuote,
  getProviderTaskCosts,
  MINIMAX_IMAGE_RATE_V1,
  recordProviderTaskCost,
  type ImageModelRateSnapshot,
} from "./provenance.js";
import {
  finalizeManifest,
  MANIFEST_VERSION,
  resolveLookSnapshot,
  semanticSha256,
  type LookSnapshot,
  type ManifestMediaEntry,
  type SubmissionManifest,
} from "./submission-manifest.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot } from "./asset-store.js";
import { compileElementDirectives, resolveLockedElementSnapshots } from "./elements.js";

// First-class Storyboard Keyframe & Character Turnaround ("Soul") lane (Phase 3).
// Supports text-to-image, locked-character/element reference-guided keyframes, and
// 1-click Character Turnaround / Expression sheets with full quote, reservation,
// provenance, and ledger durability.

export const KEYFRAME_COMPILER_VERSION = "renderhaus-keyframe-v1";
export const KEYFRAME_ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
export type KeyframeAspect = (typeof KEYFRAME_ASPECTS)[number];
export type KeyframeSheetPreset = "single" | "turnaround_3view" | "expressions_4up" | "edit";

export type KeyframeInput = {
  prompt: string;
  provider?: ProviderId;
  model?: string;
  aspect?: KeyframeAspect;
  count?: number;
  sheetPreset?: KeyframeSheetPreset;
  quality?: "low" | "medium" | "high" | "auto";
  background?: "transparent" | "opaque" | "auto";
  lookRevisionId?: string | null;
  elementRevisionIds?: string[];
  referenceImages?: string[];
  episodeId?: string | null;
  slotId?: string | null;
  label?: string | null;
};

export type ImageProviderHandler = (args: {
  provider: ProviderId;
  model: string;
  prompt: string;
  aspect: KeyframeAspect;
  count: number;
  referencePaths: string[];
  quality?: "low" | "medium" | "high" | "auto";
  background?: "transparent" | "opaque" | "auto";
  expectedGeneration?: string;
}) => Promise<{ id: string; imageUrls?: string[]; imageBuffers?: { bytes: Buffer; ext: string }[] }>;

export const FAL_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "fal",
  version: "fal-flux-gateway-2026-11-12",
  sourceUrl: "https://fal.ai/pricing",
  checkedAtIsoDate: "2026-11-12",
  perImageMicroUsdByModel: {
    "fal-ai/flux-2-pro": 35_000,
    "fal-ai/flux-pro/v1.1": 40_000,
    "fal-ai/flux/dev": 25_000,
    "fal-ai/flux-pro/kontext": 40_000,
  },
};

export const OPENAI_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "openai",
  version: "openai-gpt-image-26-direct-2026-11-12",
  sourceUrl: "https://openai.com/api/pricing/",
  checkedAtIsoDate: "2026-11-12",
  perImageMicroUsdByModel: {
    "gpt-image-2.6-sunburst": 60_000,
    "gpt-image-2.6-flare": 35_000,
    "gpt-image-2.5-sunburst": 50_000,
    "gpt-image-2.5-flare": 30_000,
    "chatgpt-image-latest": 40_000,
    "gpt-image-1.5": 40_000,
    "gpt-image-1": 40_000,
  },
};

export const BFL_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "bfl",
  version: "bfl-flux2-kontext-direct-2026-11-12",
  sourceUrl: "https://docs.bfl.ai/",
  checkedAtIsoDate: "2026-11-12",
  perImageMicroUsdByModel: {
    "flux-2-max": 70_000,
    "flux-2-pro": 30_000,
    "flux-2-flex": 50_000,
    "flux-2-klein": 15_000,
    "flux-kontext-max": 80_000,
    "flux-kontext-pro": 40_000,
    "flux-pro-1.1": 40_000,
  },
};

export const GOOGLE_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "google",
  version: "google-gemini3-imagen4-direct-2026-11-12",
  sourceUrl: "https://ai.google.dev/pricing",
  checkedAtIsoDate: "2026-11-12",
  perImageMicroUsdByModel: {
    "gemini-3-pro-image": 80_000,
    "gemini-3.1-flash-image-preview": 39_000,
    "gemini-3.1-flash-lite-image": 18_000,
    "imagen-4.0-ultra-generate-001": 60_000,
    "imagen-4.0-generate-001": 40_000,
    "imagen-4.0-fast-generate-001": 20_000,
    "gemini-2.5-flash-image": 39_000,
    "imagen-3.0-generate-002": 30_000,
  },
};

export const RUNWAY_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "runway",
  version: "runway-gen4-image-direct-2026-11-12",
  sourceUrl: "https://docs.dev.runwayml.com/guides/pricing/",
  checkedAtIsoDate: "2026-11-12",
  perImageMicroUsdByModel: {
    gen4_image: 50_000,
    gen4_image_turbo: 20_000,
  },
};

export const XAI_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "xai",
  version: "xai-grok-imagine-image-direct-2026-11-12",
  sourceUrl: "https://docs.x.ai/docs/models",
  checkedAtIsoDate: "2026-11-12",
  perImageMicroUsdByModel: {
    "grok-imagine-image-2.0": 20_000,
  },
};

export const LUMA_IMAGE_RATE_V1: ImageModelRateSnapshot = {
  provider: "luma",
  version: "luma-photon-direct-2026-11-12",
  sourceUrl: "https://docs.lumalabs.ai/docs/pricing",
  checkedAtIsoDate: "2026-11-12",
  perImageMicroUsdByModel: {
    "photon-1": 20_000,
    "photon-flash-1": 10_000,
  },
};

const customImageHandlers = new Map<string, {
  rateSnapshot: ImageModelRateSnapshot;
  defaultModel: string;
  execute: ImageProviderHandler;
}>();

export function registerImageProvider(
  provider: string,
  config: {
    rateSnapshot: ImageModelRateSnapshot;
    defaultModel: string;
    execute: ImageProviderHandler;
  },
): void {
  customImageHandlers.set(provider, config);
}

let defaultsRegistered = false;
export function ensureDefaultImageProviders(): void {
  if (defaultsRegistered) return;
  defaultsRegistered = true;
  if (!customImageHandlers.has("fal")) {
    registerImageProvider("fal", {
      rateSnapshot: FAL_IMAGE_RATE_V1,
      defaultModel: "fal-ai/flux-pro/v1.1",
      execute: (args) =>
        generateFalImages({
          model: args.model,
          prompt: args.prompt,
          aspect: args.aspect,
          count: args.count,
          referencePaths: args.referencePaths,
          expectedGeneration: args.expectedGeneration,
        }),
    });
  }
  if (!customImageHandlers.has("openai")) {
    registerImageProvider("openai", {
      rateSnapshot: OPENAI_IMAGE_RATE_V1,
      defaultModel: "gpt-image-2.6-flare",
      execute: (args) =>
        generateOpenAiImages({
          model: args.model,
          prompt: args.prompt,
          aspect: args.aspect,
          count: args.count,
          referencePaths: args.referencePaths,
          quality: args.quality,
          background: args.background,
          expectedGeneration: args.expectedGeneration,
        }),
    });
  }
  if (!customImageHandlers.has("bfl")) {
    registerImageProvider("bfl", {
      rateSnapshot: BFL_IMAGE_RATE_V1,
      defaultModel: "flux-2-pro",
      execute: (args) =>
        generateBflImages({
          model: args.model,
          prompt: args.prompt,
          aspect: args.aspect,
          count: args.count,
          referencePaths: args.referencePaths,
          expectedGeneration: args.expectedGeneration,
        }),
    });
  }
  if (!customImageHandlers.has("google")) {
    registerImageProvider("google", {
      rateSnapshot: GOOGLE_IMAGE_RATE_V1,
      defaultModel: "gemini-3.1-flash-image-preview",
      execute: (args) =>
        generateGoogleImages({
          model: args.model,
          prompt: args.prompt,
          aspect: args.aspect,
          count: args.count,
          referencePaths: args.referencePaths,
          expectedGeneration: args.expectedGeneration,
        }),
    });
  }
  if (!customImageHandlers.has("runway")) {
    registerImageProvider("runway", {
      rateSnapshot: RUNWAY_IMAGE_RATE_V1,
      defaultModel: "gen4_image",
      execute: (args) =>
        generateRunwayImages({
          model: args.model,
          prompt: args.prompt,
          aspect: args.aspect,
          count: args.count,
          referencePaths: args.referencePaths,
          expectedGeneration: args.expectedGeneration,
        }),
    });
  }
  if (!customImageHandlers.has("xai")) {
    registerImageProvider("xai", {
      rateSnapshot: XAI_IMAGE_RATE_V1,
      defaultModel: "grok-imagine-image-2.0",
      execute: (args) =>
        generateXaiImages({
          model: args.model,
          prompt: args.prompt,
          aspect: args.aspect,
          count: args.count,
          referencePaths: args.referencePaths,
          expectedGeneration: args.expectedGeneration,
        }),
    });
  }
  if (!customImageHandlers.has("luma")) {
    registerImageProvider("luma", {
      rateSnapshot: LUMA_IMAGE_RATE_V1,
      defaultModel: "photon-1",
      execute: (args) =>
        generateLumaImages({
          model: args.model,
          prompt: args.prompt,
          aspect: args.aspect,
          count: args.count,
          referencePaths: args.referencePaths,
          expectedGeneration: args.expectedGeneration,
        }),
    });
  }
}

export function resolveImageRate(provider: ProviderId, requestedModel?: string): {
  provider: ProviderId;
  model: string;
  rateSnapshot: ImageModelRateSnapshot;
  perImageMicroUsd: number;
} {
  ensureDefaultImageProviders();
  if (provider === "minimax") {
    const model = requestedModel?.trim() || mm.IMAGE_MODEL;
    const perImage = MINIMAX_IMAGE_RATE_V1.perImageMicroUsdByModel[model];
    if (perImage === undefined) {
      throw new PlanError(`Unsupported MiniMax image model "${model}" (supported: ${Object.keys(MINIMAX_IMAGE_RATE_V1.perImageMicroUsdByModel).join(", ")}).`);
    }
    return { provider: "minimax", model, rateSnapshot: MINIMAX_IMAGE_RATE_V1, perImageMicroUsd: perImage };
  }
  const registered = customImageHandlers.get(provider);
  if (!registered) {
    throw new PlanError(`Image generation is not configured for provider "${provider}".`);
  }
  const model = requestedModel?.trim() || registered.defaultModel;
  const perImage = registered.rateSnapshot.perImageMicroUsdByModel[model];
  if (perImage === undefined) {
    throw new PlanError(
      `Unsupported ${provider} image model "${model}" (supported: ${Object.keys(registered.rateSnapshot.perImageMicroUsdByModel).join(", ")}).`,
    );
  }
  return { provider, model, rateSnapshot: registered.rateSnapshot, perImageMicroUsd: perImage };
}

function buildSheetPrompt(prompt: string, sheetPreset: KeyframeSheetPreset): string {
  if (sheetPreset === "turnaround_3view") {
    return [
      `Character turnaround model sheet, three clean full-body orthographic views side by side (front view, three-quarter view, profile view) on a neutral studio backdrop: ${prompt}`,
      "Sheet continuity: identical face, hair, proportions, wardrobe and lighting across all three panels; no text labels or watermarks.",
    ].join("\n");
  }
  if (sheetPreset === "expressions_4up") {
    return [
      `Character expression reference sheet, four clean portrait panels in a 2x2 grid (neutral, determined, warm smile, surprised) on a neutral studio backdrop: ${prompt}`,
      "Sheet continuity: identical facial structure, hair, wardrobe and lighting across all four portraits; no text labels or watermarks.",
    ].join("\n");
  }
  if (sheetPreset === "edit") {
    return `In-context image edit — preserve all unmentioned composition, lighting, and subject identity from the source image while applying: ${prompt}`;
  }
  return prompt;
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

export async function prepareKeyframeRequest(raw: KeyframeInput) {
  const promptText = typeof raw.prompt === "string" ? raw.prompt.normalize("NFC").replace(/\r\n?/g, "\n").trim() : "";
  if (!promptText) throw new PlanError("Keyframe prompt is required.");
  if ([...promptText].length > 3500) throw new PlanError("Keyframe prompt must be 3,500 characters or fewer.");

  const provider = (raw.provider ?? "minimax") as ProviderId;
  const sheetPreset: KeyframeSheetPreset = raw.sheetPreset ?? "single";
  if (!["single", "turnaround_3view", "expressions_4up", "edit"].includes(sheetPreset)) {
    throw new PlanError('sheetPreset must be "single", "turnaround_3view", "expressions_4up", or "edit".');
  }
  const defaultAspect: KeyframeAspect = sheetPreset === "turnaround_3view" ? "16:9" : sheetPreset === "expressions_4up" ? "1:1" : "16:9";
  const aspect = (raw.aspect ?? defaultAspect) as KeyframeAspect;
  if (!KEYFRAME_ASPECTS.includes(aspect)) {
    throw new PlanError(`aspect must be one of ${KEYFRAME_ASPECTS.join(", ")}.`);
  }

  const count = raw.count === undefined ? 1 : Number(raw.count);
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    throw new PlanError("count must be an integer from 1 to 4.");
  }

  const rate = resolveImageRate(provider, raw.model);

  const media: ManifestMediaEntry[] = [];
  const referencePaths: string[] = [];
  let look: LookSnapshot | null = null;
  const promptBlocks: string[] = [buildSheetPrompt(promptText, sheetPreset)];

  // In Edit / Restyle mode, referenceImages[0] is the primary source frame being edited
  // (BFL input_image / OpenAI edits image[0] / Gemini primary frame), so keep it at index 0.
  const rawRefs = raw.referenceImages ?? [];
  const primaryEditSource = sheetPreset === "edit" && rawRefs.length > 0 ? rawRefs[0] : null;
  const extraRefs = primaryEditSource ? rawRefs.slice(1) : rawRefs;

  if (primaryEditSource) {
    const snap = await snapshotAsset(primaryEditSource);
    if (snap.mediaKind !== "image") throw new PlanError(`${path.basename(primaryEditSource)} is not an image.`);
    media.push({
      kind: "image",
      role: "reference_image",
      ordinal: media.length + 1,
      sha256: snap.sha256,
      relativePath: snap.relativePath,
      bytes: snap.bytes,
      probe: toManifestProbe(snap.probe),
    });
    referencePaths.push(snap.path);
  }

  if (raw.lookRevisionId && raw.lookRevisionId.trim()) {
    look = resolveLookSnapshot({ lookRevisionId: raw.lookRevisionId.trim() });
    const lookStartOrdinal = media.length + 1;
    for (const asset of look.assets) {
      const snap = getAssetSnapshot(asset.assetSha256);
      if (!snap) throw new PlanError(`Look reference image ${asset.displayName} is missing from asset store.`);
      await verifyAssetSnapshot(snap);
      media.push({
        kind: "image",
        role: "reference_image",
        ordinal: media.length + 1,
        sha256: snap.sha256,
        relativePath: snap.relativePath,
        bytes: snap.bytes,
        probe: toManifestProbe(snap.probe),
      });
      referencePaths.push(snap.path);
    }
    const n = look.assets.length;
    const lookEndOrdinal = lookStartOrdinal + n - 1;
    const refLabel = n === 1 ? `Image ${lookStartOrdinal} is` : `Images ${lookStartOrdinal}-${lookEndOrdinal} are`;
    const lookLines = [
      `Character continuity: ${refLabel} the locked reference for ${look.characterDisplayName}. Preserve exact facial identity, hair and wardrobe.`,
    ];
    if (look.visualLook) lookLines.push(`Visual style: ${look.visualLook}.`);
    if (look.continuityNotes) lookLines.push(`Notes: ${look.continuityNotes}`);
    promptBlocks.push(lookLines.join(" "));
  }

  if (raw.elementRevisionIds?.length) {
    const resolvedEls = await resolveLockedElementSnapshots(raw.elementRevisionIds);
    const startIdx = media.length + 1;
    for (const el of resolvedEls) {
      for (const a of el.assets) {
        media.push({
          kind: "image",
          role: "reference_image",
          ordinal: media.length + 1,
          sha256: a.snapshot.sha256,
          relativePath: a.snapshot.relativePath,
          bytes: a.snapshot.bytes,
          probe: toManifestProbe(a.snapshot.probe),
        });
        referencePaths.push(a.snapshot.path);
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

  if (extraRefs.length) {
    for (const p of extraRefs) {
      const snap = await snapshotAsset(p);
      if (snap.mediaKind !== "image") throw new PlanError(`${path.basename(p)} is not an image.`);
      media.push({
        kind: "image",
        role: "reference_image",
        ordinal: media.length + 1,
        sha256: snap.sha256,
        relativePath: snap.relativePath,
        bytes: snap.bytes,
        probe: toManifestProbe(snap.probe),
      });
      referencePaths.push(snap.path);
    }
  }

  if (media.length > 9) {
    throw new PlanError(`At most 9 reference images are allowed on a keyframe request (got ${media.length}).`);
  }
  if (sheetPreset === "edit" && media.length === 0) {
    throw new PlanError("Edit / Restyle mode requires at least one source or reference image.");
  }

  const finalPrompt = promptBlocks.join("\n\n");
  const totalMicroUsd = rate.perImageMicroUsd * count;
  const perImageUsd = microUsdToUsd(rate.perImageMicroUsd);
  const totalUsd = microUsdToUsd(totalMicroUsd);

  const estimate: CostEstimate = {
    provider: rate.provider,
    totalUsd,
    totalMicroUsd,
    lines: [
      {
        label: `${rate.model} keyframe${count > 1 ? "s" : ""}`,
        qty: count,
        unit: count === 1 ? "image" : "images",
        rate: perImageUsd,
        usd: totalUsd,
      },
    ],
    units: { kind: "images", value: count },
    notes: [
      `${rate.provider} ${rate.model} list rate ($${perImageUsd}/image, snapshot ${rate.rateSnapshot.version}).`,
    ],
    rateBasis: {
      provider: rate.provider as any,
      rateVersion: rate.rateSnapshot.version,
      sourceUrl: rate.rateSnapshot.sourceUrl,
      checkedAtIsoDate: rate.rateSnapshot.checkedAtIsoDate,
    },
    precisionPolicy: COST_PRECISION_POLICY,
  };

  const manifestRaw: SubmissionManifest = {
    manifestVersion: MANIFEST_VERSION,
    compiler: { version: KEYFRAME_COMPILER_VERSION, motionPreset: null },
    provider: rate.provider,
    model: rate.model,
    mode: "image",
    finalPrompt,
    request: { durationS: null, ratio: aspect, resolution: null },
    character: look ? { id: look.characterId, displayName: look.characterDisplayName } : null,
    look,
    media,
    voice: null,
    recast: null,
    delivery: null,
    outputs: null,
  };
  const { manifest, manifestSha256: mHash } = finalizeManifest(manifestRaw);

  const requestHash = semanticSha256({
    kind: "img_generate",
    provider: rate.provider,
    model: rate.model,
    finalPrompt,
    aspect,
    count,
    sheetPreset,
    quality: raw.quality ?? "auto",
    background: raw.background ?? "auto",
    lookRevisionId: look?.lookRevisionId ?? null,
    elementRevisionIds: (raw.elementRevisionIds ?? []).slice().sort(),
    mediaShas: media.map((m) => m.sha256),
    episodeId: raw.episodeId ?? null,
    slotId: raw.slotId ?? null,
  });

  return {
    provider: rate.provider,
    model: rate.model,
    aspect,
    count,
    sheetPreset,
    finalPrompt,
    referencePaths,
    look,
    estimate,
    rateSnapshot: rate.rateSnapshot,
    manifest,
    manifestSha256: mHash,
    requestHash,
    warnings: [] as string[],
  };
}

export async function estimateKeyframe(raw: KeyframeInput) {
  const prepared = await prepareKeyframeRequest(raw);
  const quote = createJobQuote({
    requestHash: prepared.requestHash,
    manifestHash: prepared.manifestSha256,
    rateSnapshot: prepared.rateSnapshot,
    estimate: prepared.estimate,
  });
  return {
    estimate: prepared.estimate,
    quote: { quoteId: quote.id, expiresAt: quote.expiresAt },
    requestHash: prepared.requestHash,
    manifestHash: prepared.manifestSha256,
    compiledPrompt: prepared.finalPrompt,
    model: prepared.model,
    provider: prepared.provider,
    warnings: prepared.warnings,
  };
}

export async function submitKeyframe(
  raw: KeyframeInput,
  meta: { source: "dashboard" | "mcp"; episodeId?: string | null; slotId?: string | null; label?: string | null },
  opts: { quoteId?: string | null; idempotencyKey?: string | null } = {},
): Promise<Job> {
  const prepared = await prepareKeyframeRequest({
    ...raw,
    episodeId: meta.episodeId ?? raw.episodeId ?? null,
    slotId: meta.slotId ?? raw.slotId ?? null,
  });

  const admitted = admitSubmission({
    idempotencyKey: opts.idempotencyKey ?? null,
    quoteId: opts.quoteId ?? null,
    requestHash: prepared.requestHash,
    operation: "generate",
    provider: prepared.provider,
    jobKind: "img_generate",
    lane: "image",
    label:
      meta.label ??
      raw.label ??
      (prepared.sheetPreset === "edit"
        ? `Edit: ${raw.prompt.slice(0, 48)}`
        : prepared.sheetPreset !== "single"
          ? `Sheet: ${raw.prompt.slice(0, 48)}`
          : raw.prompt.slice(0, 56)),
    params: {
      prompt: raw.prompt,
      finalPrompt: prepared.finalPrompt,
      model: prepared.model,
      aspect: prepared.aspect,
      count: prepared.count,
      sheetPreset: prepared.sheetPreset,
      quality: raw.quality ?? "auto",
      background: raw.background ?? "auto",
      referenceImages: prepared.referencePaths,
      lookRevisionId: prepared.look?.lookRevisionId ?? null,
      elementRevisionIds: raw.elementRevisionIds ?? [],
    },
    estimate: prepared.estimate,
    episodeId: meta.episodeId ?? raw.episodeId ?? null,
    slotId: meta.slotId ?? raw.slotId ?? null,
    source: meta.source,
    provenance: {
      manifest: prepared.manifest,
      compilerVersion: KEYFRAME_COMPILER_VERSION,
      characterId: prepared.look?.characterId ?? null,
      lookRevisionId: prepared.look?.lookRevisionId ?? null,
      rateSnapshot: prepared.rateSnapshot,
    },
    quoteContext: {
      manifestHash: prepared.manifestSha256,
      rateSnapshot: prepared.rateSnapshot,
    },
  });

  if (admitted.created) kickRunner();
  return admitted.job;
}

export async function advanceImage(job: Job, ctl: { extend: () => void }): Promise<void> {
  ctl.extend();
  const params = job.params ?? {};
  const count = Math.max(1, Number(params.count ?? 1));
  const aspect = (params.aspect ?? "16:9") as KeyframeAspect;
  const finalPrompt = String(params.finalPrompt ?? params.prompt ?? "");
  const model = String(params.model ?? mm.IMAGE_MODEL);
  const referencePaths: string[] = Array.isArray(params.referenceImages) ? params.referenceImages : [];
  const expectedGeneration = typeof params.providerConnectionGeneration === "string" ? params.providerConnectionGeneration : undefined;

  const existingAttempts = getProviderTaskCosts(job.id);
  const attemptIndex = existingAttempts.length + 1;

  patchJob(job.id, { status: "submitting", submittedAt: Date.now() }, `Submitting ${count} keyframe(s) to ${job.provider}/${model}`);
  recordProviderTaskCost({
    jobId: job.id,
    segmentIndex: 1,
    attemptIndex,
    operation: "generate",
    state: "submitting",
    submittedAt: Date.now(),
  });

  let result: { id: string; imageUrls?: string[]; imageBuffers?: { bytes: Buffer; ext: string }[] };
  try {
    if (job.provider === "minimax") {
      let subjectRef: { type: "character"; image_file: string }[] | undefined;
      if (referencePaths.length > 0 && fs.existsSync(referencePaths[0])) {
        subjectRef = [{ type: "character", image_file: fileToDataUri(referencePaths[0]) }];
      }
      const mmOut = await mm.generateImages(
        {
          model,
          prompt: finalPrompt,
          aspect_ratio: aspect,
          n: count,
          ...(subjectRef ? { subject_reference: subjectRef } : {}),
        },
        { expectedGeneration },
      );
      result = { id: mmOut.id, imageUrls: mmOut.imageUrls };
    } else {
      ensureDefaultImageProviders();
      const handler = customImageHandlers.get(job.provider);
      if (!handler) throw new PlanError(`No image adapter registered for ${job.provider}.`);
      result = await handler.execute({
        provider: job.provider,
        model,
        prompt: finalPrompt,
        aspect,
        count,
        referencePaths,
        quality: typeof params.quality === "string" ? (params.quality as any) : undefined,
        background: typeof params.background === "string" ? (params.background as any) : undefined,
        expectedGeneration,
      });
    }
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
        recordSpend(failed, 0, null, "Rejected before image generation — $0 billed.", { evidenceState: "confirmed_zero" });
        releaseReservationIfOpen(job.id, "Definite provider rejection");
        releaseOperationForJob(job.id, "Definite provider rejection");
      });
      return;
    }
    advanceProviderTaskCost(job.id, 1, attemptIndex, { state: "unknown", evidence: "unknown" });
    patchJob(job.id, { status: "failed", error: `SUBMISSION_UNKNOWN — ${(e as Error).message}`, completedAt: Date.now() });
    return;
  }

  ctl.extend();
  patchJob(job.id, { status: "downloading", providerTaskId: result.id }, `Downloading generated keyframe(s) (${result.id})`);

  const outDir = path.join(getDataDir(), "jobs", job.id);
  fs.mkdirSync(outDir, { recursive: true });
  const outputs: JobOutput[] = [];

  if (result.imageBuffers?.length) {
    for (const [idx, buf] of result.imageBuffers.entries()) {
      const ext = buf.ext.replace(/^\./, "") || "png";
      const fileName = result.imageBuffers.length === 1 ? `keyframe.${ext}` : `keyframe-${idx + 1}.${ext}`;
      const dest = path.join(outDir, fileName);
      fs.writeFileSync(dest, buf.bytes);
      const snap = await snapshotAsset(dest);
      outputs.push({
        path: dest,
        name: fileName,
        kind: "image",
        mime: mimeOf(dest),
        bytes: buf.bytes.length,
        durationS: null,
        role: idx === 0 ? "main" : "segment",
        sha256: snap.sha256,
      });
    }
  } else if (result.imageUrls?.length) {
    for (const [idx, url] of result.imageUrls.entries()) {
      ctl.extend();
      const urlExt = /\.jpe?g(\?|$)/i.test(url) ? "jpg" : /\.webp(\?|$)/i.test(url) ? "webp" : "png";
      const fileName = result.imageUrls.length === 1 ? `keyframe.${urlExt}` : `keyframe-${idx + 1}.${urlExt}`;
      const dest = path.join(outDir, fileName);
      const bytes = await mm.downloadTo(url, dest);
      const snap = await snapshotAsset(dest);
      outputs.push({
        path: dest,
        name: fileName,
        kind: "image",
        mime: mimeOf(dest),
        bytes,
        durationS: null,
        role: idx === 0 ? "main" : "segment",
        sha256: snap.sha256,
      });
    }
  }

  ctl.extend();
  const rate = resolveImageRate(job.provider, model);
  const deliveredCount = Math.max(1, outputs.length);
  const settledMicroUsd = rate.perImageMicroUsd * deliveredCount;
  const settledUsd = microUsdToUsd(settledMicroUsd);
  const perImageUsd = microUsdToUsd(rate.perImageMicroUsd);
  const actual: CostEstimate & { basis: string } = {
    provider: job.provider,
    totalUsd: settledUsd,
    totalMicroUsd: settledMicroUsd,
    lines: [
      {
        label: `${model} keyframe${deliveredCount > 1 ? "s" : ""}`,
        qty: deliveredCount,
        unit: deliveredCount === 1 ? "image" : "images",
        rate: perImageUsd,
        usd: settledUsd,
      },
    ],
    units: { kind: "images", value: deliveredCount },
    notes: [`Settled ${deliveredCount} generated image(s) at $${perImageUsd}/image.`],
    evidence: "usage_calculated",
    basis: "usage",
  };

  atomicWrite(() => {
    advanceProviderTaskCost(job.id, 1, attemptIndex, {
      state: "terminal",
      providerTaskId: result.id,
      reportedUsage: { images: deliveredCount, model },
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
      `Generated ${deliveredCount} keyframe(s)`,
    );
    recordSpendMicro(done, settledMicroUsd, { kind: "images", value: deliveredCount }, `${model} (${deliveredCount} image${deliveredCount === 1 ? "" : "s"})`, {
      evidenceState: "usage_calculated",
      rateVersion: rate.rateSnapshot.version,
    });
    releaseReservationIfOpen(job.id, "Image job settled");
  });
}

export async function promoteJobImageToUpload(job: Job, outputIndex = 0, kind: "image" | "video" = "image") {
  const candidates = job.outputs.filter((o) => o.kind === kind);
  const target = candidates[outputIndex] ?? candidates[0];
  if (!target || !fs.existsSync(target.path)) {
    throw new PlanError(`No generated ${kind} output found on job ${job.id}.`);
  }
  const { saveUpload } = await import("./services.js");
  const bytes = fs.readFileSync(target.path);
  return saveUpload(`${job.id}-${target.name}`, bytes);
}

export async function promoteLookAssetToUpload(lookRevisionId: string, ordinal = 1) {
  const look = resolveLookSnapshot({ lookRevisionId: lookRevisionId.trim() });
  const target = look.assets.find((a) => a.ordinal === ordinal) ?? look.assets[0];
  if (!target) {
    throw new PlanError(`Locked look "${look.displayName}" has no reference photos.`);
  }
  const snap = getAssetSnapshot(target.assetSha256);
  if (!snap || !fs.existsSync(snap.path)) {
    throw new PlanError(`Look reference photo "${target.displayName}" is missing from asset store.`);
  }
  const { saveUpload } = await import("./services.js");
  const ext = path.extname(snap.path) || ".png";
  const safeName = target.displayName.replace(/[^a-zA-Z0-9._-]+/g, "_") || `look-ref-${target.ordinal}`;
  const fileName = safeName.endsWith(ext) ? safeName : `${safeName}${ext}`;
  return saveUpload(fileName, fs.readFileSync(snap.path));
}
