import fs from "node:fs";
import path from "node:path";
import { getDb, tx } from "./db.js";
import {
  planGenerate,
  planRecast,
  planUpscale,
  h3CostAlternatives,
  quoteH3Segments,
  recastQuoteSegments,
  type GenerateInput,
  type H3CostAlternatives,
  type H3Params,
  type H3QuoteSegment,
  type RecastInput,
  PlanError,
} from "./h3plan.js";
import { newId } from "./ids.js";
import { cancelBeforeSubmission, createJob, getJob, listJobs, patchJob, publicJob, setVerdict, type Job, type Lane, type Verdict } from "./jobs.js";
import { redact, log } from "./log.js";
import { ffmpegAvailable, kindOf, probe, detectShots } from "./media.js";
import { dataRelativePath, getDataDir, isMultiTenantStudioContext, paths } from "./paths.js";
import { sanitizeCloudConnectionTest } from "./provider-connection.js";
import { currentWorkspaceId, getStudioContext } from "./studio-context.js";
import { ProviderError } from "./providers/errors.js";
import * as mm from "./providers/minimax.js";
import * as el from "./providers/elevenlabs.js";
import { testFalKey } from "./providers/fal.js";
import { testBflKey, testGoogleKey, testOpenAiKey } from "./providers/direct-models.js";
import { testRunwayKey } from "./providers/runway.js";
import { testKlingKey } from "./providers/kling.js";
import { testXaiKey } from "./providers/xai.js";
import { testLumaKey } from "./providers/luma.js";
import { listProviderCapabilities } from "./providers/registry.js";
import { allKeyStatus, CORE_PROVIDERS, getKey, MEDIA_PROVIDERS, PROVIDER_NAMES, PROVIDERS, storeProtection, type ProviderId } from "./secrets.js";
import { getSettings, isDryRunEnabled, recordTest, type ConnectionTest } from "./settings.js";
import { spendSummary, spendSummaryReport } from "./spend.js";
import { kickRunner } from "./runner.js";
import { planVoice, voiceListQuote, getVoices, getModels, type VoiceInput } from "./voice.js";
import { chunkShots } from "./h3plan.js";
import {
  ELEVENLABS_RATE_V1,
  MINIMAX_H3_RATE_V1,
  AdmissionError,
  admitSubmission,
  freezeH3Inputs,
  freezeUpscaleInputs,
  frozenManifestHash,
  frozenSegmentFacts,
  hashGenerateRequest,
  hashRecastRequest,
  hashRerollRequest,
  hashUpscaleRequest,
  hashVoiceRequest,
  reestimateH3FromParams,
  reestimateVoiceFromParams,
  remapFrozenJobInputs,
  releaseOperationForJob,
  releaseReservationIfOpen,
  replaySubmissionOperation,
  voiceManifest,
  worstCasePendingVoiceSeconds,
  type AdmitProvenance,
  type FrozenH3Inputs,
} from "./admission.js";
import { createJobQuote, getJobProvenance, type JobQuoteRecord, type MicroUsd } from "./provenance.js";
import { manifestSha256, orderedAssetsViolations, semanticSha256, type LookSnapshot, type SubmissionManifest } from "./submission-manifest.js";
import { estimateMotionTemplateRequest, parseTemplateRequest, prepareMotionTemplateRequest, resolutionAdviceForTemplate } from "./preset-services.js";
import { estimateH3, rateBasisOf, type CostEstimate, type MiniMaxQuoteResult, type RateBasis } from "./cost.js";
import { applyVerdict, buildRerollPlan } from "./gallery.js";
import {
  buildResolutionAdvice,
  frozenAdvice,
  resolutionContextDigest,
  validateRawResolution,
  type ResolutionAdvice,
} from "./resolution-advice.js";
import type { BaseVideoMode } from "./resolution-policy.js";
import { ensureLegacyLookMigration } from "./look-migration.js";
import { evaluateUpscaleEligibility, RegenerationUnavailableError } from "./h3-regeneration.js";

/** Optional per-submit admission controls (§6): client idempotency key and quote binding. */
export type SubmitOptions = {
  /** Synchronous caller guard immediately before admission; never used for idempotent replay. */
  beforeAdmission?: () => void;
  idempotencyKey?: string | null;
  quoteId?: string | null;
  /** Immutable slot record captured before any async work (Episode/I04b); avoids a late reread. */
  frozenSlot?: Record<string, unknown> | null;
  /** Frozen look snapshot captured before any async work (Episode/I04b). */
  frozenLook?: import("./submission-manifest.js").LookSnapshot | null;
  /** Extra non-semantic params to persist with an admitted job (e.g. a Run's frozen slot base). */
  extraParams?: Record<string, unknown> | null;
};

const quoteView = (q: JobQuoteRecord) => ({ quoteId: q.id, expiresAt: q.expiresAt });

/** Attach the captured revision only after pricing, whose quote identity describes raw inputs. */
function withRawLook(frozen: FrozenH3Inputs, look: LookSnapshot | null | undefined): FrozenH3Inputs {
  if (!look) return frozen;
  const original = frozen.manifest ?? frozen.provisional?.manifest;
  if (!original || (original.mode !== "ref2va" && original.mode !== "recast")) {
    throw new PlanError("A frozen Custom look requires a ref2va or recast request.");
  }
  const assets = look.assets;
  const references = original.media.filter((entry) => entry.kind === "image" && entry.role === "reference_image");
  const used = original.mode === "recast" ? assets.slice(0, 4) : assets;
  if (orderedAssetsViolations(assets, { locked: true }).length || assets.some((asset, i) => asset.ordinal !== i + 1)
      || references.length !== used.length || references.some((entry, i) => entry.sha256 !== used[i].assetSha256)) {
    throw new PlanError("Frozen look references do not match the ordered images in the request.");
  }
  const manifest: SubmissionManifest = {
    ...original,
    character: { id: look.characterId, displayName: look.characterDisplayName },
    look: structuredClone(look),
  };
  return frozen.manifest
    ? { ...frozen, manifest }
    : { ...frozen, provisional: { manifest, manifestSha256: manifestSha256(manifest) } };
}

// ---------------------------------------------------------------- versioned quote identity (§8.1)

type H3AdmissionPricing = {
  estimate: CostEstimate;
  quote: MiniMaxQuoteResult;
  quoteSegments: H3QuoteSegment[];
  costAlternatives: H3CostAlternatives;
  /** True frozen prepared-manifest identity; never the request hash placeholder. */
  manifestHash: string;
  rateSnapshot: typeof MINIMAX_H3_RATE_V1;
  reserveWorstCase: boolean;
};

/** I08: validated advisory inputs. Cheap and side-effect-free so replay stays first. */
function rawResolutionContext(
  creationResolution: "768P" | "2K",
  input: { targetResolution?: "768P" | "2K"; resolutionChoice?: "preview768" | "direct2K"; assumedKeepRate?: number },
): ReturnType<typeof validateRawResolution> {
  return validateRawResolution({
    resolution: creationResolution,
    targetResolution: input.targetResolution,
    resolutionChoice: input.resolutionChoice,
    assumedKeepRate: input.assumedKeepRate,
  });
}

/** The explicit choice + advice frozen before any paid submit (params and route_decision_json). */
function frozenResolution(
  context: { creationResolution: "768P" | "2K"; target: "768P" | "2K"; explicitSelection: "preview768" | "direct2K" | null; assumedKeepRate: number | null },
  advice: ResolutionAdvice | null,
): Record<string, unknown> {
  return {
    creationResolution: context.creationResolution,
    target: context.target,
    explicitSelection: context.explicitSelection,
    assumedKeepRate: context.assumedKeepRate,
    adviceEnabled: advice != null,
    advice: advice ? frozenAdvice(advice) : null,
  };
}

/** I08: server advice for an already-priced raw quote (flag-gated; never prices or submits). */
function rawAdviceFor(
  alternatives: H3CostAlternatives,
  mode: BaseVideoMode,
  context: ReturnType<typeof validateRawResolution>,
): ResolutionAdvice | null {
  return buildResolutionAdvice({
    alternatives,
    // Raw custom requests have no camera-template/character identity: no measured rate is pooled.
    identity: { mode, motionPresetId: null, motionPresetVersion: null, characterId: null },
    operator: { target: context.target, explicitSelection: context.explicitSelection, assumedKeepRate: context.assumedKeepRate },
  });
}

/**
 * The one place a raw H3 job's admitted price, quote quantities and frozen manifest identity are
 * decided. The free estimate and the paid submit both call it, so the quote guard's exact
 * price+quantities+manifest comparison cannot drift between them.
 */
function h3AdmissionPricing(
  params: H3Params,
  frozen: FrozenH3Inputs,
  opts: { recast: boolean; pendingVoice: boolean; autoDuration: boolean },
): H3AdmissionPricing {
  // §8.1: quote from the EXACT frozen provider-bound inputs (I07C preparedMedia, 1-based) when
  // present; the requested slice/image counts remain only a legacy fallback.
  const frozenManifest = frozen.manifest ?? frozen.provisional?.manifest ?? null;
  const requested: H3QuoteSegment[] = opts.recast
    ? params.segments.map((segment, i) => {
        const facts = frozenSegmentFacts(frozenManifest, i + 1);
        return {
          segmentIndex: segment.index,
          outputSeconds: segment.durationParam,
          imageCount: facts?.imageCount ?? params.referenceImages.length,
          originalInputVideoClipsSeconds: facts ? facts.videoClips : [Math.max(0, segment.end - segment.start)],
        };
      })
    : (() => {
        const facts = frozenSegmentFacts(frozenManifest, 1);
        return [
          {
            segmentIndex: 0,
            outputSeconds:
              typeof params.duration === "number" ? Math.ceil(params.duration) : Math.ceil(params.segments[0]?.durationParam ?? 4),
            imageCount: facts?.imageCount ?? frozen.imageCount,
            originalInputVideoClipsSeconds: facts ? facts.videoClips : [...frozen.originalInputVideoClipsSeconds],
          },
        ];
      })();
  // §3.1: while a voice take is pending, an auto-duration video always reserves H3's hard 15 s
  // maximum; the exact duration resolves from the completed audio before any paid request.
  const reserveWorstCase = opts.pendingVoice && opts.autoDuration && !opts.recast;
  const quoteSegments = reserveWorstCase
    ? requested.map((s) => ({ ...s, outputSeconds: worstCasePendingVoiceSeconds() }))
    : requested;
  const priced = quoteH3Segments(quoteSegments, params.resolution, opts.recast ? "recast" : "generate", {
    extraNotes: reserveWorstCase
      ? [`Voice pending: reserved at the ${worstCasePendingVoiceSeconds()} s worst case; re-priced when the voice take lands.`]
      : [],
  });
  const manifestHash = frozenManifestHash(frozen);
  if (!manifestHash) throw new PlanError("A frozen prepared manifest is required to quote this request.");
  return {
    estimate: priced.estimate,
    quote: priced.quote,
    quoteSegments,
    costAlternatives: h3CostAlternatives(quoteSegments, { operation: opts.recast ? "recast" : "generate" }),
    manifestHash,
    rateSnapshot: MINIMAX_H3_RATE_V1,
    reserveWorstCase,
  };
}

/** Basis DTO shared by every estimate door (rates + exact context behind the amounts). */
function h3QuoteBasis(pricing: H3AdmissionPricing, params: H3Params) {
  return {
    rateVersion: pricing.rateSnapshot.version,
    rateSourceUrl: pricing.rateSnapshot.sourceUrl,
    rateCheckedAtIsoDate: pricing.rateSnapshot.checkedAtIsoDate,
    precisionPolicy: pricing.estimate.precisionPolicy ?? null,
    operation: pricing.quote.operation,
    resolution: params.resolution,
    manifestHash: pricing.manifestHash,
    contextSignature: pricing.costAlternatives.contextSignature,
  };
}


// The single set of operations both front doors (dashboard HTTP API and MCP server) call.

export type Meta = { lane?: Lane; label?: string; source: "dashboard" | "mcp"; episodeId?: string | null; slotId?: string | null };

export class KeysMissingError extends Error {
  constructor(public missing: ProviderId[]) {
    const names = missing.map((p) => PROVIDER_NAMES[p] ?? p).join(" and ");
    super(
      getStudioContext()?.credentialBroker?.allowUserKeys === false
        ? `${names} ${missing.length > 1 ? "are" : "is"} not available on RenderHaus Cloud right now.`
        : `Missing API key${missing.length > 1 ? "s" : ""}: ${names} — add keys in the RenderHaus dashboard Settings.`,
    );
  }
}

/** Checks that the specific provider(s) required for an operation have saved keys. */
export function assertKeysReady(required: ProviderId[] = CORE_PROVIDERS): void {
  if (!getStudioContext() && isDryRunEnabled()) return;
  const missing = required.filter((p) => !getKey(p));
  if (missing.length) throw new KeysMissingError(missing);
}

export async function studioStatus() {
  // Explicit lazy run of the §5 legacy migration, once per process.
  try {
    await ensureLegacyLookMigration();
  } catch (e) {
    log("error", "looks", `legacy character-look migration failed: ${redact((e as Error).message)}`);
  }
  const keys = allKeyStatus();
  const ctx = getStudioContext();
  const wsId = currentWorkspaceId();
  return {
    workspaceId: wsId,
    wallet: ctx?.walletAdapter?.balanceSummary?.(wsId) ?? null,
    cloud: ctx
      ? {
          allowUserKeys: ctx.credentialBroker?.allowUserKeys !== false,
          userId: ctx.userId ?? null,
        }
      : null,
    keys,
    ready: MEDIA_PROVIDERS.some((p) => keys[p].present),
    secretsProtection: ctx?.credentialBroker?.allowUserKeys === false ? "cloud-managed" : storeProtection(),
    dataDir: ctx?.credentialBroker?.allowUserKeys === false ? null : getDataDir(),
    ffmpeg: await ffmpegAvailable(),
    settings: getSettings(),
    capabilities: listProviderCapabilities(),
    // Additive read-only pinned rate cards for Settings → Budget & rates. These are the exact
    // frozen snapshots attached to new jobs; the editable elRatePer1kChars remains a separate
    // optional planning estimate, never an invoice.
    rateCards: {
      minimax: {
        provider: MINIMAX_H3_RATE_V1.provider,
        version: MINIMAX_H3_RATE_V1.version,
        checkedAtIsoDate: MINIMAX_H3_RATE_V1.checkedAtIsoDate,
        sourceUrl: MINIMAX_H3_RATE_V1.sourceUrl,
        rates: MINIMAX_H3_RATE_V1.rates,
      },
      elevenlabs: {
        provider: ELEVENLABS_RATE_V1.provider,
        version: ELEVENLABS_RATE_V1.version,
        checkedAtIsoDate: ELEVENLABS_RATE_V1.checkedAtIsoDate,
        sourceUrl: ELEVENLABS_RATE_V1.sourceUrl,
        per1kCharsMicroUsdByModel: ELEVENLABS_RATE_V1.per1kCharsMicroUsdByModel,
      },
    },
  };
}

// ---------------------------------------------------------------- Settings: test connection

export async function testConnection(provider: ProviderId): Promise<ConnectionTest> {
  const key = getKey(provider);
  if (!key) {
    if (!getStudioContext() && isDryRunEnabled()) {
      const test: ConnectionTest = {
        ok: true,
        at: Date.now(),
        summary: "Dry-Run ($0) active — local simulated studio renders enabled (no live API key needed)",
        details: { dryRun: true },
      };
      recordTest(provider, test);
      return test;
    }
    throw new KeysMissingError([provider]);
  }
  const startedAt = Date.now();
  let test: ConnectionTest;
  try {
    if (provider === "minimax") {
      const r = await mm.testKey(key);
      test = {
        ok: true,
        at: Date.now(),
        summary: `Key valid · ${r.recentTasks} video task${r.recentTasks === 1 ? "" : "s"} in the last 7 days · balance isn't exposed by the MiniMax API (see platform.minimax.io → Balance)`,
        details: { recentTasks: r.recentTasks, balanceApi: false, consoleUrl: "https://platform.minimax.io/user-center/payment/balance" },
      };
    } else if (provider === "elevenlabs") {
      const r = await el.testKey(key);
      const s = r.subscription;
      test = s
        ? {
            ok: true,
            at: Date.now(),
            summary: `Key valid · ${s.tier} (${s.status}) · ${s.character_count.toLocaleString("en-US")} / ${s.character_limit.toLocaleString("en-US")} characters used${s.next_character_count_reset_unix ? ` · resets ${new Date(s.next_character_count_reset_unix * 1000).toISOString().slice(0, 10)}` : ""}`,
            details: { tier: s.tier, status: s.status, characterCount: s.character_count, characterLimit: s.character_limit, remaining: s.character_limit - s.character_count, resetsAt: s.next_character_count_reset_unix ?? null, canExtend: s.can_extend_character_limit ?? null },
          }
        : { ok: true, at: Date.now(), summary: r.note ?? "Key valid", details: {} };
      // Warm the voice + model caches on a good key.
      await Promise.allSettled([getVoices(true), getModels(true)]);
    } else if (provider === "fal") {
      const r = await testFalKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://fal.ai/dashboard/keys" } };
    } else if (provider === "openai") {
      const r = await testOpenAiKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://platform.openai.com/api-keys" } };
    } else if (provider === "bfl") {
      const r = await testBflKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://dashboard.bfl.ai" } };
    } else if (provider === "runway") {
      const r = await testRunwayKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://dev.runwayml.com" } };
    } else if (provider === "kling") {
      const r = await testKlingKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://app.klingai.com/global/dev/api-key" } };
    } else if (provider === "xai") {
      const r = await testXaiKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://console.x.ai" } };
    } else if (provider === "luma") {
      const r = await testLumaKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://lumalabs.ai/dream-machine/api/keys" } };
    } else {
      const r = await testGoogleKey(key);
      test = { ok: true, at: Date.now(), summary: r.summary, details: { consoleUrl: "https://aistudio.google.com/apikey" } };
    }
  } catch (e) {
    const msg = redact((e as Error).message);
    test = { ok: false, at: Date.now(), summary: e instanceof ProviderError && e.httpStatus === 401 ? `Key rejected (401): ${msg}` : msg };
  }
  if (getStudioContext()?.credentialBroker?.allowUserKeys === false) {
    const cloudTest: ConnectionTest = sanitizeCloudConnectionTest(
      test.ok
        ? { ok: true, latencyMs: Date.now() - startedAt }
        : { ok: false, error: test.error ?? test.summary },
    );
    recordTest(provider, cloudTest);
    return cloudTest;
  }
  recordTest(provider, test);
  return test;
}

// ---------------------------------------------------------------- uploads (dashboard)

export async function saveUpload(originalName: string, data: Buffer): Promise<ReturnType<typeof uploadView>> {
  const safe = path.basename(originalName).replace(/[^\w.\-]+/g, "_").slice(-80) || "file";
  const kind = kindOf(safe);
  if (!kind) throw new PlanError(`Unsupported file type: ${safe}`);
  const id = newId("up");
  const dir = path.join(paths.uploads, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safe);
  try {
    fs.writeFileSync(file, data);
    const pr = await probe(file);
    getDb()
      .prepare("INSERT INTO uploads (id, path, name, kind, bytes, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, file, safe, kind, data.length, JSON.stringify(pr), Date.now());
    return uploadView({ id, path: file, name: safe, kind, bytes: data.length, meta: JSON.stringify(pr), created_at: Date.now() });
  } catch (error) {
    // This directory belongs to this upload alone. Remove only its file and the empty
    // directory, so failed probes or database writes cannot accumulate orphaned media.
    try { fs.unlinkSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    try { fs.rmdirSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    throw error;
  }
}

function uploadView(r: { id: string; path: string; name: string; kind: string; bytes: number; meta: string | null; created_at: number }) {
  const meta = r.meta ? JSON.parse(r.meta) : {};
  const relParts = dataRelativePath(r.path).split(path.sep);
  const clientPath = isMultiTenantStudioContext() ? relParts.join("/") : r.path;
  return { id: r.id, path: clientPath, name: r.name, kind: r.kind, bytes: r.bytes, durationS: meta.durationS ?? null, width: meta.width ?? null, height: meta.height ?? null, url: "/files/" + relParts.map(encodeURIComponent).join("/"), createdAt: r.created_at };
}

export function listUploads(kind?: string) {
  const rows = (kind ? getDb().prepare("SELECT * FROM uploads WHERE kind = ? ORDER BY created_at DESC LIMIT 200").all(kind) : getDb().prepare("SELECT * FROM uploads ORDER BY created_at DESC LIMIT 200").all()) as any[];
  return rows.filter((r) => fs.existsSync(r.path)).map(uploadView);
}

export async function inspectClip(file: string) {
  const pr = await probe(file);
  const dur = pr.durationS ?? 0;
  const { cuts, shots } = await detectShots(file, dur);
  let chunks: { start: number; end: number }[] = [];
  let error: string | null = null;
  try {
    chunks = chunkShots(shots);
  } catch (e) {
    error = (e as Error).message;
  }
  return { durationS: dur, width: pr.width, height: pr.height, hasAudio: pr.hasAudio, cuts, shots, chunks, error };
}

// ---------------------------------------------------------------- H3

export async function estimateGenerate(input: GenerateInput, scope: { episodeId?: string | null; slotId?: string | null } = {}) {
  const { params, dependsOn } = await planGenerate(input);
  const frozen = await freezeH3Inputs(params, { pendingVoiceJobId: dependsOn });
  const pricing = h3AdmissionPricing(params, frozen, {
    recast: false,
    pendingVoice: !!dependsOn,
    autoDuration: input.duration == null || input.duration === "auto",
  });
  const resolutionContext = rawResolutionContext(params.resolution, input);
  const resolutionAdvice = rawAdviceFor(pricing.costAlternatives, params.mode as BaseVideoMode, resolutionContext);
  const requestHash = resolutionContextDigest(await hashGenerateRequest(input, scope), resolutionContext);
  const quote = createJobQuote({ requestHash, manifestHash: pricing.manifestHash, rateSnapshot: pricing.rateSnapshot, estimate: pricing.estimate });
  return {
    estimate: pricing.estimate,
    warnings: params.warnings,
    duration: params.duration,
    resolvedDuration: params.segments[0].durationParam,
    finalPrompt: params.finalPrompt,
    waitsOn: dependsOn,
    quote: quoteView(quote),
    // Additive I07B evidence: rate basis, true frozen manifest identity and the three amounts
    // I08 consumes (preview 768P / direct 2K / conditional regeneration) under one signature.
    rateBasis: pricing.estimate.rateBasis,
    basis: h3QuoteBasis(pricing, params),
    manifestHash: pricing.manifestHash,
    quoteContext: { manifestHash: pricing.manifestHash, rateSnapshot: pricing.rateSnapshot },
    costAlternatives: pricing.costAlternatives,
    quoteTasks: pricing.quote.tasks,
    // Additive I08 advice (null while the resolutionRecommendations flag is off).
    resolution: {
      creationResolution: params.resolution,
      target: resolutionContext.target,
      explicitSelection: resolutionContext.explicitSelection,
      assumedKeepRate: resolutionContext.assumedKeepRate,
    },
    resolutionAdvice,
  };
}

export async function submitGenerate(input: GenerateInput, meta: Meta, opts: SubmitOptions = {}): Promise<Job> {
  // Replay-first: advisory inputs are validated locally (no planning, no media work) so a bound
  // same-key retry still returns its job before any fresh quote/planning/key revalidation.
  const resolutionContext = rawResolutionContext(input.resolution ?? "768P", input);
  const requestHash = resolutionContextDigest(await hashGenerateRequest(input, meta), resolutionContext);
  if (opts.idempotencyKey) {
    const replay = replaySubmissionOperation(opts.idempotencyKey, requestHash);
    if (replay) return replay;
  }
  assertKeysReady(["minimax"]);
  const { params, dependsOn } = await planGenerate(input);
  const frozen = await freezeH3Inputs(params, { pendingVoiceJobId: dependsOn });
  const pricing = h3AdmissionPricing(params, frozen, {
    recast: false,
    pendingVoice: !!dependsOn,
    autoDuration: input.duration == null || input.duration === "auto",
  });
  const provenanceFrozen = withRawLook(frozen, opts.frozenLook);
  const resolutionAdvice = rawAdviceFor(pricing.costAlternatives, params.mode as BaseVideoMode, resolutionContext);
  opts.beforeAdmission?.();
  const admitted = admitSubmission({
    provider: "minimax",
    jobKind: "h3_generate",
    operation: "generate",
    lane: meta.lane ?? "generate",
    label: meta.label ?? input.prompt.slice(0, 80),
    params: { ...frozen.params, ...(provenanceFrozen.provisional ? { provisionalManifest: provenanceFrozen.provisional } : {}), frozenResolution: frozenResolution(resolutionContext, resolutionAdvice), ...(opts.frozenSlot ? { slotFrozenSlot: opts.frozenSlot } : {}) },
    estimate: pricing.estimate,
    dependsOn,
    episodeId: meta.episodeId,
    slotId: meta.slotId,
    source: meta.source,
    requestHash,
    idempotencyKey: opts.idempotencyKey,
    quoteId: opts.quoteId,
    quoteContext: opts.quoteId ? { manifestHash: pricing.manifestHash, rateSnapshot: pricing.rateSnapshot } : undefined,
    provenance: provenanceFrozen.manifest
      ? {
          manifest: provenanceFrozen.manifest,
          characterId: opts.frozenLook?.characterId ?? null,
          lookRevisionId: opts.frozenLook?.lookRevisionId ?? null,
          rateSnapshot: pricing.rateSnapshot,
          ...(opts.frozenSlot ? { frozenSlot: opts.frozenSlot } : {}),
          routeDecision: {
            route: "raw-generate",
            pendingVoice: !!dependsOn,
            worstCaseReserved: pricing.reserveWorstCase,
            resolution: frozenResolution(resolutionContext, resolutionAdvice),
          },
        }
      : null,
  });
  if (!admitted.created) return admitted.job;
  kickRunner();
  return admitted.job;
}

export async function estimateRecast(input: RecastInput, scope: { episodeId?: string | null; slotId?: string | null } = {}) {
  const { params, dependsOn } = await planRecast(input);
  const frozen = await freezeH3Inputs(params, { pendingVoiceJobId: dependsOn });
  const pricing = h3AdmissionPricing(params, frozen, { recast: true, pendingVoice: !!dependsOn, autoDuration: false });
  const resolutionContext = rawResolutionContext(params.resolution, input);
  const resolutionAdvice = rawAdviceFor(pricing.costAlternatives, "recast", resolutionContext);
  const requestHash = resolutionContextDigest(await hashRecastRequest(input, scope), resolutionContext);
  const quote = createJobQuote({ requestHash, manifestHash: pricing.manifestHash, rateSnapshot: pricing.rateSnapshot, estimate: pricing.estimate });
  return {
    estimate: pricing.estimate,
    warnings: params.warnings,
    segments: params.segments.map((s) => ({ start: s.start, end: s.end, duration: s.durationParam })),
    shots: params.shots,
    cuts: params.cuts,
    soundtrack: params.soundtrack,
    finalPrompt: params.finalPrompt,
    waitsOn: dependsOn,
    quote: quoteView(quote),
    rateBasis: pricing.estimate.rateBasis,
    basis: { ...h3QuoteBasis(pricing, params), segmentCount: params.segments.length },
    manifestHash: pricing.manifestHash,
    quoteContext: { manifestHash: pricing.manifestHash, rateSnapshot: pricing.rateSnapshot },
    costAlternatives: pricing.costAlternatives,
    quoteTasks: pricing.quote.tasks,
    resolution: {
      creationResolution: params.resolution,
      target: resolutionContext.target,
      explicitSelection: resolutionContext.explicitSelection,
      assumedKeepRate: resolutionContext.assumedKeepRate,
    },
    resolutionAdvice,
  };
}

export async function submitRecast(input: RecastInput, meta: Meta, opts: SubmitOptions = {}): Promise<Job> {
  const resolutionContext = rawResolutionContext(input.resolution ?? "768P", input);
  const requestHash = resolutionContextDigest(await hashRecastRequest(input, meta), resolutionContext);
  if (opts.idempotencyKey) {
    const replay = replaySubmissionOperation(opts.idempotencyKey, requestHash);
    if (replay) return replay;
  }
  assertKeysReady(["minimax"]);
  const { params, dependsOn } = await planRecast(input);
  const frozen = await freezeH3Inputs(params, { pendingVoiceJobId: dependsOn });
  const pricing = h3AdmissionPricing(params, frozen, { recast: true, pendingVoice: !!dependsOn, autoDuration: false });
  const provenanceFrozen = withRawLook(frozen, opts.frozenLook);
  const resolutionAdvice = rawAdviceFor(pricing.costAlternatives, "recast", resolutionContext);
  opts.beforeAdmission?.();
  const admitted = admitSubmission({
    provider: "minimax",
    jobKind: "h3_recast",
    operation: "recast",
    lane: meta.lane ?? "recast",
    label: meta.label ?? input.mappingPrompt.slice(0, 80),
    params: { ...frozen.params, ...(provenanceFrozen.provisional ? { provisionalManifest: provenanceFrozen.provisional } : {}), frozenResolution: frozenResolution(resolutionContext, resolutionAdvice), ...(opts.frozenSlot ? { slotFrozenSlot: opts.frozenSlot } : {}) },
    estimate: pricing.estimate,
    dependsOn,
    episodeId: meta.episodeId,
    slotId: meta.slotId,
    source: meta.source,
    requestHash,
    idempotencyKey: opts.idempotencyKey,
    quoteId: opts.quoteId,
    quoteContext: opts.quoteId ? { manifestHash: pricing.manifestHash, rateSnapshot: pricing.rateSnapshot } : undefined,
    provenance: provenanceFrozen.manifest
      ? {
          manifest: provenanceFrozen.manifest,
          characterId: opts.frozenLook?.characterId ?? null,
          lookRevisionId: opts.frozenLook?.lookRevisionId ?? null,
          rateSnapshot: pricing.rateSnapshot,
          ...(opts.frozenSlot ? { frozenSlot: opts.frozenSlot } : {}),
          routeDecision: { route: "raw-recast", pendingVoice: !!dependsOn, resolution: frozenResolution(resolutionContext, resolutionAdvice) },
        }
      : null,
  });
  if (!admitted.created) return admitted.job;
  kickRunner();
  return admitted.job;
}

// ---------------------------------------------------------------- motion templates (I03 paid door, §6)

/**
 * POST /api/jobs/preset / MCP h3_generate_preset: submit a TemplateRequest as a paid
 * MiniMax-H3 job through the same shared admission as every other lane. The request is
 * prepared by the free door’s prepareMotionTemplateRequest, so compile, estimate and submit
 * share one hash, manifest and cost. Replay-first idempotency (I02): a bound key returns its
 * job before any fresh quote/look/key validation, so an explicit retry after a lost response
 * is safe even once the quote expired or the look was archived; a different semantic body
 * under the same key is a 409 and changed metadata (label/slot) never retargets the bound job.
 * A pending voice dependency reserves H3’s 15 s worst case and is finalized from frozen data
 * at dispatch (h3run) — never from the current look, catalog or slot.
 */
export async function submitMotionTemplate(raw: unknown, meta: Meta, opts: SubmitOptions = {}): Promise<Job> {
  // §6: the submit body is a TemplateRequest plus the two admission controls; strip them
  // before the strict parser so compile/estimate/submit hash exactly the same request.
  const templateRaw = { ...((raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>) };
  delete templateRaw.idempotencyKey;
  delete templateRaw.quoteId;
  const request = parseTemplateRequest(templateRaw);
  const requestHash = semanticSha256(request);
  if (opts.idempotencyKey) {
    const replay = replaySubmissionOperation(opts.idempotencyKey, requestHash);
    if (replay) return replay;
  }
  assertKeysReady(["minimax"]);
  const p = await prepareMotionTemplateRequest(templateRaw, { frozenLook: opts.frozenLook ?? null });
  // Any pending voice dependency (auto OR explicit duration) defers provenance to dispatch:
  // the frozen provisional manifest rides in params until the audio lands (h3run).
  const pendingVoice = p.audio.dependsOn != null;
  const episodeId = p.scope.episodeId;
  const slotId = p.scope.slotId;

  // Frozen slot snapshot (I03/I04b): once admitted, editing the slot cannot change this job.
  // The Episode action passes the snapshot it captured before the first await; other callers
  // keep the historical synchronous reread.
  let frozenSlot: Record<string, unknown> | null = null;
  if (opts.frozenSlot !== undefined) {
    frozenSlot = opts.frozenSlot;
  } else if (p.slot) {
    const row = getDb().prepare("SELECT * FROM slots WHERE id = ?").get(p.slot.id) as Record<string, any> | undefined;
    if (row)
      frozenSlot = {
        id: row.id, episodeId: row.episode_id, position: row.position, presetId: row.preset_id,
        script: row.script, citation: row.citation, notes: row.notes, videoMode: row.video_mode, sourceVideo: row.source_video,
        motionPresetId: row.motion_preset_id, motionPresetVersion: row.motion_preset_version, lookRevisionId: row.look_revision_id,
        shotFields: row.shot_fields_json ? (() => { try { return JSON.parse(row.shot_fields_json); } catch { return null; } })() : null,
        durationMode: row.duration_mode,
        requestedDuration: row.requested_duration, requestedAspect: row.requested_aspect,
        resolutionPolicy: row.resolution_policy, targetResolution: row.target_resolution,
      };
  }

  const referenceImages = p.manifest.media
    .filter((e) => e.kind === "image" && e.role === "reference_image")
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((e) => path.join(getDataDir(), ...e.relativePath.split("/")));
  // I08: freeze the quality choice + assumed keep rate and the advice behind them at
  // admission. A pending-voice job's provenance is deferred to dispatch (h3run), which reads
  // exactly this record and never recomputes it from the mutable slot, look or catalog.
  const templateResolutionAdvice = resolutionAdviceForTemplate(p);
  const frozenTemplateResolution = {
    creationResolution: p.creationResolution,
    target: p.request.targetResolution,
    explicitSelection: p.request.resolutionPolicy === "direct_2k" ? ("direct2K" as const) : null,
    assumedKeepRate: p.request.expectedKeepRate ?? null,
    adviceEnabled: templateResolutionAdvice != null,
    advice: templateResolutionAdvice ? frozenAdvice(templateResolutionAdvice) : null,
  };
  const params: H3Params = {
    mode: p.compiled.mode,
    prompt: p.compiled.finalPrompt,
    finalPrompt: p.compiled.finalPrompt,
    resolution: p.creationResolution,
    duration: p.request.duration,
    ratio: p.request.aspect,
    referenceImages,
    referenceVideos: [],
    audioReference: p.request.audioReference,
    audioPath: p.audio.ready ? p.audio.path : null,
    soundtrack: p.deliverySoundtrack,
    segments: [{ index: 0, start: 0, end: p.duration.resolvedSeconds, durationParam: p.duration.resolvedSeconds, trimTo: null, status: "pending" }],
    warnings: p.warnings,
    ...(pendingVoice ? { provisionalManifest: { manifest: p.manifest, manifestSha256: p.manifestSha256 } } : {}),
    motionTemplate: {
      request: p.request as unknown as Record<string, unknown>,
      motionPreset: { ...p.request.motionPreset },
      characterId: p.look?.characterId ?? null,
      lookRevisionId: p.look?.lookRevisionId ?? null,
      frozenSlot,
      resolution: frozenTemplateResolution,
    },
  };

  let admitted: ReturnType<typeof admitSubmission>;
  try {
    admitted = admitSubmission({
      provider: "minimax",
      jobKind: "h3_generate",
      operation: "generate",
      lane: meta.lane ?? (slotId ? "desk" : "generate"),
      label: meta.label ?? `${p.request.motionPreset.id} v${p.request.motionPreset.version}`,
      params,
      estimate: p.estimate,
      dependsOn: p.audio.dependsOn,
      episodeId,
      slotId,
      source: meta.source,
      requestHash,
      idempotencyKey: opts.idempotencyKey,
      quoteId: opts.quoteId,
      provenance: pendingVoice
        ? null
        : {
            manifest: p.manifest,
            rateSnapshot: MINIMAX_H3_RATE_V1,
            motionPreset: { ...p.request.motionPreset },
            characterId: p.look?.characterId ?? null,
            lookRevisionId: p.look?.lookRevisionId ?? null,
            frozenSlot,
            routeDecision: {
              route: "motion-template",
              templateRequest: p.request,
              provisionalManifestSha256: null,
              pendingVoice: false,
              // Same I08 freeze as the pending path: the quality/assumption record captured at
              // admission rides the provenance whichever way the audio dependency resolved.
              resolution: frozenTemplateResolution,
            },
          },
      reservation: { reason: "motion-template admission" },
      quoteContext: { manifestHash: p.manifestSha256, rateSnapshot: MINIMAX_H3_RATE_V1 },
    });
  } catch (error) {
    if (!(error instanceof AdmissionError) || error.code !== "QUOTE_STALE") throw error;
    // Admission rolled back. A new local quote is safe, but its price/prompt needs review.
    const currentQuote = await estimateMotionTemplateRequest(templateRaw);
    throw new AdmissionError(error.code, error.message, {
      ...error.details, currentEstimate: currentQuote.estimate, currentQuote,
    });
  }
  if (!admitted.created) return admitted.job;
  if (slotId) getDb().prepare("UPDATE slots SET video_job_id = ?, updated_at = ? WHERE id = ?").run(admitted.job.id, Date.now(), slotId);
  kickRunner();
  return admitted.job;
}

export async function estimateUpscale(jobId: string) {
  const parent = getJob(jobId);
  if (!parent) throw new PlanError(`No job ${jobId}`);
  // Parent identity/status checks first (the existing planUpscale semantics), then the exact
  // prepared manifest and server-side eligibility. No paid capability probe is made.
  planUpscale(parent);
  const frozen = await freezeUpscaleInputs(parent);
  // Quote V/E from the parent's exact frozen per-segment prepared inputs (1-based indices).
  const plan = planUpscale(parent, (segmentIndex) => frozenSegmentFacts(frozen.manifest, segmentIndex));
  const eligibility = await evaluateUpscaleEligibility(parent, frozen);
  if (!eligibility.eligible) {
    throw new RegenerationUnavailableError(
      `2K regeneration unavailable for this source: ${eligibility.issues.map((i) => i.message).join(" ")}`,
      { parentJobId: parent.id, issues: eligibility.issues, sourceTask: eligibility.sourceTask, fallback: eligibility.fallback },
    );
  }
  const manifestHash = frozen.manifestSha256;
  const requestHash = hashUpscaleRequest(jobId);
  const quote = createJobQuote({ requestHash, manifestHash, rateSnapshot: MINIMAX_H3_RATE_V1, estimate: plan.estimate });
  return {
    estimate: plan.estimate,
    quote: quoteView(quote),
    eligibility,
    manifestSha256: manifestHash,
    manifestHash,
    // I07B additive evidence, preserved alongside C's eligibility DTO. Upgrade alternatives are
    // regeneration-priced and must never feed the pre-generation (I08) comparison.
    rateBasis: plan.estimate.rateBasis,
    basis: {
      rateVersion: MINIMAX_H3_RATE_V1.version,
      rateSourceUrl: MINIMAX_H3_RATE_V1.sourceUrl,
      rateCheckedAtIsoDate: MINIMAX_H3_RATE_V1.checkedAtIsoDate,
      precisionPolicy: plan.estimate.precisionPolicy ?? null,
      operation: "regenerate",
      manifestHash,
      contextSignature: plan.costAlternatives.contextSignature,
      parentJobId: parent.id,
    },
    quoteContext: { manifestHash, rateSnapshot: MINIMAX_H3_RATE_V1 },
    costAlternatives: plan.costAlternatives,
    routeDecision: plan.routeDecision,
  };
}

/** A reroll/2K descendant inherits its parent's captured slot snapshot, never the current slot. */
function inheritedFrozenSlot(job: Job): Record<string, unknown> | null {
  const own = (job.params as Record<string, any> | null)?.slotFrozenSlot;
  if (own && typeof own === "object" && !Array.isArray(own)) return own;
  return getJobProvenance(job.id)?.frozenSlot ?? null;
}

export async function submitUpscale(jobId: string, meta: Meta, opts: SubmitOptions = {}): Promise<Job> {
  const requestHash = hashUpscaleRequest(jobId);
  if (opts.idempotencyKey) {
    const replay = replaySubmissionOperation(opts.idempotencyKey, requestHash);
    if (replay) return replay;
  }
  assertKeysReady(["minimax"]);
  const parent = getJob(jobId);
  if (!parent) throw new PlanError(`No job ${jobId}`);
  // I07C: prepare and freeze the exact upgrade manifest (original inputs + snapshotted raw
  // base_video) before admission, then check the same server-side eligibility every door uses.
  planUpscale(parent); // documented parent/status/kind guards before snapshot work
  const frozen = await freezeUpscaleInputs(parent);
  const eligibility = await evaluateUpscaleEligibility(parent, frozen);
  if (!eligibility.eligible) {
    throw new RegenerationUnavailableError(
      `2K regeneration unavailable for this source: ${eligibility.issues.map((i) => i.message).join(" ")}`,
      { parentJobId: parent.id, issues: eligibility.issues, sourceTask: eligibility.sourceTask, fallback: eligibility.fallback },
    );
  }
  const { params, estimate } = planUpscale(parent, (segmentIndex) => frozenSegmentFacts(frozen.manifest, segmentIndex));
  const admitted = admitSubmission({
    provider: "minimax",
    jobKind: "h3_upscale",
    operation: "regenerate",
    lane: parent.lane,
    label: `2K · ${parent.label ?? parent.id}`,
    params,
    estimate,
    parentId: parent.id,
    episodeId: parent.episodeId,
    slotId: parent.slotId,
    source: meta.source,
    requestHash,
    idempotencyKey: opts.idempotencyKey,
    quoteId: opts.quoteId,
    regenerateParentId: parent.id,
    provenance: {
      manifest: frozen.manifest,
      rateSnapshot: MINIMAX_H3_RATE_V1,
      // The 2K descendant keeps the parent's captured slot snapshot (script/citation) so its
      // exports never fall back to mutable current values. Read-only inheritance, never the
      // current slot.
      ...(inheritedFrozenSlot(parent) ? { frozenSlot: inheritedFrozenSlot(parent)! } : {}),
      routeDecision: {
        route: "regenerate-2k",
        parentJobId: parent.id,
        sourceTaskAvailable: eligibility.sourceTask.available,
        sourceTaskReason: eligibility.sourceTask.reason,
        fallbackAvailable: eligibility.fallback.available,
        fallbackReason: eligibility.fallback.reason,
        sourceInputsReplayable: frozen.sourceInputsReplayable,
        sourceInputsReason: frozen.sourceInputsReason,
      },
    },
    quoteContext: { manifestHash: frozen.manifestSha256, rateSnapshot: MINIMAX_H3_RATE_V1 },
    reservation: { reason: "regenerate admission (exact manifest frozen before admission)" },
  });
  if (!admitted.created) return admitted.job;
  kickRunner();
  return admitted.job;
}

// ---------------------------------------------------------------- ElevenLabs

export async function estimateVoice(input: VoiceInput, scope: { episodeId?: string | null; slotId?: string | null } = {}) {
  const { params, estimate, warnings } = await planVoice(input);
  const requestHash = await hashVoiceRequest(input, scope);
  const manifestHash = manifestSha256(voiceManifest(params));
  const listQuote = voiceListQuote(params, ELEVENLABS_RATE_V1, params.capturedEffectivePlanRatePer1kCharsMicroUsd);
  const quote = createJobQuote({ requestHash, manifestHash, rateSnapshot: ELEVENLABS_RATE_V1, estimate });
  return {
    estimate,
    warnings,
    characters: params.characters,
    modelId: params.modelId,
    voiceId: params.voiceId,
    voiceName: params.voiceName,
    lookRevisionId: params.lookRevisionId ?? null,
    characterId: params.characterId ?? null,
    voiceSettings: params.voiceSettings ?? null,
    quote: quoteView(quote),
    // Additive I07B: the model-specific LIST price and the raw submitted character count stay
    // separate from the user effective-plan estimate (Settings rate × captured multiplier).
    rateBasis: rateBasisOf(ELEVENLABS_RATE_V1),
    basis: {
      rateVersion: ELEVENLABS_RATE_V1.version,
      rateSourceUrl: ELEVENLABS_RATE_V1.sourceUrl,
      rateCheckedAtIsoDate: ELEVENLABS_RATE_V1.checkedAtIsoDate,
      precisionPolicy: listQuote.quote?.precisionPolicy ?? null,
      provider: "elevenlabs",
      manifestHash,
    },
    submittedInputCharacters: params.characters,
    listCostUsd: listQuote.quote?.listCostUsd ?? null,
    listCostMicroUsd: listQuote.quote?.listCostMicroUsd ?? null,
    effectivePlanEstimateUsd: listQuote.quote?.effectivePlanEstimate?.amountUsd ?? estimate.totalUsd,
    reportedConsumption: null,
    listRateAvailable: listQuote.quote != null,
    listRateUnavailableReason: listQuote.error,
    manifestHash,
    quoteContext: { manifestHash, rateSnapshot: ELEVENLABS_RATE_V1 },
    quoteTask: listQuote.quote?.compatibleEstimate.lines ?? [],
  };
}

export async function submitVoice(input: VoiceInput, meta: Meta, opts: SubmitOptions = {}): Promise<Job> {
  const requestHash = await hashVoiceRequest(input, meta);
  if (opts.idempotencyKey) {
    const replay = replaySubmissionOperation(opts.idempotencyKey, requestHash);
    if (replay) return replay;
  }
  assertKeysReady(["elevenlabs"]);
  const { params, estimate, warnings } = await planVoice(input);
  const manifest = voiceManifest(params);
  const admitted = admitSubmission({
    provider: "elevenlabs",
    jobKind: "el_tts",
    operation: "voice",
    lane: meta.lane ?? "voice",
    label: meta.label ?? params.text.slice(0, 80),
    // The resolved voice/model/settings, the raw script and the planner warnings (e.g. the
    // visible model-fallback note) are frozen here; later character/look edits cannot change
    // an admitted job (§5, I06c). I04b may add a non-semantic frozen slot base for a Run replay.
    params: { ...(warnings.length ? { ...params, warnings } : params), ...(opts.extraParams ?? {}) },
    estimate,
    episodeId: meta.episodeId,
    slotId: meta.slotId,
    source: meta.source,
    requestHash,
    idempotencyKey: opts.idempotencyKey,
    beforeAdmission: opts.beforeAdmission,
    quoteId: opts.quoteId,
    quoteContext: opts.quoteId ? { manifestHash: manifestSha256(manifest), rateSnapshot: ELEVENLABS_RATE_V1 } : undefined,
    provenance: {
      manifest,
      rateSnapshot: ELEVENLABS_RATE_V1,
      characterId: params.characterId ?? null,
      lookRevisionId: params.lookRevisionId ?? null,
      routeDecision: { route: "tts", settingsApplied: !!params.voiceSettings },
    },
    reservation: { inputCharacters: params.characters },
  });
  if (!admitted.created) return admitted.job;
  kickRunner();
  return admitted.job;
}

// ---------------------------------------------------------------- job actions

export function verdict(jobId: string, v: Verdict): Job {
  // I10 keeper transaction: one current kept video per slot/lineage; audio verdicts never touch
  // slots.kept_job_id. No amount is changed and Keep never upgrades anything.
  return applyVerdict(jobId, v);
}

export async function cancelJob(jobId: string): Promise<Job> {
  // Serialize the cancellation and its releases with dispatch's queued -> submitting update.
  // Once dispatch has won, the reservation cannot be released as a never-submitted job.
  const canceled = tx(() => {
    const job = cancelBeforeSubmission(jobId);
    if (!job) return null;
    releaseReservationIfOpen(jobId, "Canceled before submission");
    releaseOperationForJob(jobId, "Canceled before submission");
    return job;
  });
  if (canceled) return canceled;
  const j = getJob(jobId);
  if (!j) throw new PlanError(`No job ${jobId}`);
  if (j.provider === "minimax" && (j.status === "submitted" || j.status === "processing")) {
    const p = j.params as any;
    const results: string[] = [];
    for (const s of p.segments ?? []) {
      if (!s.taskId || ["succeeded", "failed", "cancelled"].includes(s.status)) continue;
      try {
        const r = await mm.cancelTask(s.taskId);
        results.push(`${s.taskId}: ${r.action}`);
      } catch (e) {
        results.push(`${s.taskId}: ${(e as Error).message}`);
      }
    }
    patchJob(j.id, { nextRunAt: 0 }, `Cancel requested — ${results.join("; ") || "nothing to cancel"} (MiniMax only cancels tasks still queued)`);
    return getJob(j.id)!;
  }
  throw new PlanError(`A ${j.status} job can't be canceled.`);
}

/** Same recorded inputs at a fresh price, new take (the reroll counts toward cost-per-kept). */
export async function reroll(jobId: string, meta: Meta, opts: SubmitOptions = {}): Promise<Job> {
  // Replay-first idempotency: hashRerollRequest(jobId) is exactly the planner's hash, so an
  // already-admitted reroll answers by key alone. No frozen-asset verification, provider or key
  // work runs first, so a retry that needs no new operation cannot be blocked by a later
  // missing/tampered managed input or a missing key.
  const requestHash = hashRerollRequest(jobId);
  if (opts.idempotencyKey) {
    const replay = replaySubmissionOperation(opts.idempotencyKey, requestHash);
    if (replay) return replay;
  }
  const existingTarget = getJob(jobId);
  assertKeysReady(existingTarget ? [existingTarget.provider] : ["minimax"]);
  const plan = await buildRerollPlan(jobId, async (f) => (await probe(f)).durationS ?? 0);
  const j = plan.job;
  const isVoice = j.provider === "elevenlabs";
  const admitted = admitSubmission({
    provider: j.provider,
    jobKind: plan.jobKind,
    operation: "reroll",
    lane: j.lane,
    label: j.label ?? undefined,
    params: plan.params,
    estimate: plan.estimate,
    dependsOn: plan.dependsOn,
    parentId: plan.parentId,
    episodeId: j.episodeId,
    slotId: j.slotId,
    source: meta.source,
    requestHash,
    idempotencyKey: opts.idempotencyKey,
    quoteId: opts.quoteId,
    quoteContext: opts.quoteId ? { manifestHash: plan.manifestHash, rateSnapshot: plan.rateSnapshot } : undefined,
    provenance: {
      manifest: plan.manifest,
      rateSnapshot: plan.rateSnapshot,
      retryOf: j.id,
      // Reroll descendants keep the parent's captured slot snapshot; the plan's params already
      // clone it, provenance records it explicitly. Never reread the current slot.
      ...(inheritedFrozenSlot(j) ? { frozenSlot: inheritedFrozenSlot(j)! } : {}),
      routeDecision: {
        route: plan.route,
        sourceJobId: j.id,
        originalBaseJobId: plan.originalBase?.jobId ?? null,
        note: plan.note,
      },
    },
    reservation: isVoice ? { inputCharacters: (plan.params as { characters: number }).characters } : undefined,
  });
  if (!admitted.created) return admitted.job;
  if (j.slotId && (isVoice || plan.jobKind !== "img_generate")) {
    const col = isVoice ? "voice_job_id" : "video_job_id";
    getDb().prepare(`UPDATE slots SET ${col} = ?, updated_at = ? WHERE id = ?`).run(admitted.job.id, Date.now(), j.slotId);
  }
  kickRunner();
  return admitted.job;
}

/** Free reroll quote (§3.4/§6): saved frozen inputs, complete create at CURRENT rates. */
export async function estimateReroll(jobId: string) {
  const plan = await buildRerollPlan(jobId, async (f) => (await probe(f)).durationS ?? 0);
  const quote = createJobQuote({
    requestHash: plan.requestHash,
    manifestHash: plan.manifestHash,
    rateSnapshot: plan.rateSnapshot,
    estimate: plan.estimate,
  });
  return {
    jobId,
    route: plan.route,
    originalBase: plan.originalBase,
    estimate: plan.estimate,
    quote: quoteView(quote),
    manifestHash: plan.manifestHash,
    rateBasis: plan.estimate.rateBasis,
    basis: {
      rateVersion: plan.rateSnapshot.version,
      rateSourceUrl: plan.rateSnapshot.sourceUrl,
      rateCheckedAtIsoDate: plan.rateSnapshot.checkedAtIsoDate,
      precisionPolicy: plan.estimate.precisionPolicy ?? null,
      operation: "reroll",
      manifestHash: plan.manifestHash,
    },
    quoteContext: { manifestHash: plan.manifestHash, rateSnapshot: plan.rateSnapshot },
    note: plan.note,
  };
}

export { listJobs, getJob, publicJob, spendSummary, spendSummaryReport, getVoices, getModels };
