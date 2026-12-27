import { useCallback, useEffect, useRef, useState } from "react";
import type { JobDeliveryDto } from "../../../shared/delivery-contracts";
import { reportPoll } from "./poll-status";
import { pollDelay, pollFailure, pollSuccess, type PollFreshness } from "./poll-freshness";
import { resolvePrimaryOutput } from "./output-selection";

export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string, public body?: any) {
    super(message);
  }
}

// Every mutating call carries X-H3-Studio (the server refuses mutations without it).
export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? (opts.body !== undefined || opts.form ? "POST" : "GET"),
    headers: { "X-H3-Studio": "1", ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const details = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    const message = details.message ?? details.error ?? res.statusText;
    throw new ApiError(message, res.status, details.code, { ...details, message });
  }
  return data as T;
}

export async function upload(files: File[]): Promise<Upload[]> {
  const form = new FormData();
  for (const f of files) form.append("file", f);
  return (await api<{ uploads: Upload[] }>("/api/uploads", { form })).uploads;
}

/** Fetch on mount, then every `ms` while the tab is visible. */
export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [freshness, setFreshness] = useState<PollFreshness>({ failures: 0, updatedAt: null });
  const freshnessRef = useRef(freshness);
  const pollId = useRef(Symbol("poll"));
  const fnRef = useRef(fn);
  const requestVersion = useRef(0);
  const appliedVersion = useRef(0);
  const active = useRef(false);
  fnRef.current = fn;
  const refresh = useCallback(async () => {
    const version = ++requestVersion.current;
    try {
      const result = await fnRef.current();
      if (active.current && version > appliedVersion.current) {
        appliedVersion.current = version;
        setData(result);
        freshnessRef.current = pollSuccess(Date.now());
        setFreshness(freshnessRef.current);
        setError(null);
      }
    } catch (e) {
      if (active.current && version > appliedVersion.current) {
        appliedVersion.current = version;
        freshnessRef.current = pollFailure(freshnessRef.current);
        setFreshness(freshnessRef.current);
        setError((e as Error).message);
      }
    } finally {
      if (active.current && version === appliedVersion.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    active.current = true;
    setLoading(true);
    void refresh();
    let t: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const schedule = () => {
      if (!ms || stopped) return;
      t = setTimeout(async () => {
        if (document.visibilityState === "visible") await refresh();
        schedule();
      }, pollDelay(ms, freshnessRef.current.failures));
    };
    schedule();
    return () => {
      active.current = false;
      appliedVersion.current = ++requestVersion.current;
      stopped = true;
      if (t) clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reportPoll(pollId.current, ms ? { freshness, retry: () => void refresh() } : null); }, [ms, freshness, refresh]);
  useEffect(() => () => reportPoll(pollId.current, null), []);
  return { data, error, loading, refresh, setData, freshness };
}

/** Debounced server estimate for a form. */
export function useEstimate<T>(path: string | null, body: unknown, enabled: boolean, contextKey = "") {
  const key = JSON.stringify([body, contextKey]);
  // Invalidate on render, before effects run, including when a request changes away and back.
  const identity = useRef({ path, key, enabled, version: 0 });
  if (identity.current.path !== path || identity.current.key !== key || identity.current.enabled !== enabled) {
    identity.current = { path, key, enabled, version: identity.current.version + 1 };
  }
  const version = identity.current.version;
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean; version: number }>({ data: null, error: null, loading: false, version: -1 });
  useEffect(() => {
    let active = true;
    if (!enabled || !path) {
      setState({ data: null, error: null, loading: false, version });
      return () => { active = false; };
    }
    setState({ data: null, error: null, loading: true, version });
    const t = setTimeout(async () => {
      try {
        const data = await api<T>(path, { body });
        if (active && identity.current.version === version) setState({ data, error: null, loading: false, version });
      } catch (e) {
        if (active && identity.current.version === version) setState({ data: null, error: (e as Error).message, loading: false, version });
      }
    }, 300);
    return () => { active = false; clearTimeout(t); };
    // body is represented by key; a new object with the same contents does not restart pricing.
  }, [path, key, enabled, version]);
  return state.version === version ? state : { data: null, error: null, loading: !!enabled && !!path };
}

// ---------------------------------------------------------------- shared types (mirror src/core)

export type Upload = { id: string; path: string; name: string; kind: "video" | "image" | "audio"; bytes: number; durationS: number | null; width: number | null; height: number | null; url: string };

export type CostLine = { label: string; qty: number; unit: string; rate: number; usd: number };
export type CostEstimate = {
  provider: string;
  totalUsd: number;
  lines: CostLine[];
  units: { kind: string; value: number };
  notes: string[];
  totalMicroUsd?: number;
  rateBasis?: { provider: string; rateVersion: string; sourceUrl: string; checkedAtIsoDate: string };
  precisionPolicy?: string;
  evidence?: "usage_calculated" | "request_estimate" | "confirmed_zero" | "unknown" | "partial";
  provisional?: boolean;
};

export type ProviderId =
  | "minimax"
  | "elevenlabs"
  | "runway"
  | "kling"
  | "google"
  | "xai"
  | "luma"
  | "openai"
  | "bfl"
  | "fal";

export type JobOutput = { path: string; name: string; kind: "video" | "audio" | "image"; mime: string; bytes: number; durationS: number | null; role?: string; url: string; variant_id?: string | null; variantId?: string; sha256?: string; soundtrack?: "h3" | "voice" };
export type Verdict = "kept" | "killed" | "superseded" | null;
export type Job = {
  id: string;
  provider: string;
  kind: "h3_generate" | "h3_recast" | "h3_upscale" | "el_tts" | "el_sfx" | "img_generate" | "mp_video" | "mp_lipsync";
  lane: string;
  label: string | null;
  review_notes?: TakeNotes;
  status: string;
  verdict: Verdict;
  params: any;
  /** Authoritative frozen slot script/citation resolved server-side from provenance (additive). */
  castLooks?: CastLook[];
  frozen_slot?: { script: string | null; citation: string | null } | null;
  estimate_usd: number;
  estimate: CostEstimate;
  actual_usd: number | null;
  actual: (CostEstimate & { basis: string }) | null;
  provider_task_id: string | null;
  outputs: JobOutput[];
  /** I11 additive delivery variants/availability; absent on historical jobs. */
  delivery?: JobDeliveryDto | null;
  depends_on: string | null;
  parent_id: string | null;
  episode_id: string | null;
  slot_id: string | null;
  source: "dashboard" | "mcp";
  error: string | null;
  created_at: number;
  submitted_at: number | null;
  completed_at: number | null;
};
export type JobEvent = { at: number; status: string; message: string | null };

export type KeyStatus = { present: boolean; hint: string | null; savedAt: number | null; dryRun?: boolean };
export type ConnectionTest = { ok: boolean; at?: number; latencyMs?: number; error?: string; summary?: string; details?: Record<string, any> };
export type Budget = { enabled: boolean; minimaxUsd: number; elevenlabsChars: number; providerCapsUsd?: Partial<Record<ProviderId, number>> };
export type ProviderModelInfoDto = {
  provider: ProviderId;
  providerName: string;
  keyPresent: boolean;
  model: string;
  label: string;
  kind: "image" | "video" | "lipsync" | "tts";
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
export type ProviderCapabilitiesDto = {
  providers: Record<ProviderId, { name: string; keyPresent: boolean; gateway: "direct" | "fal" }>;
  models: ProviderModelInfoDto[];
};
export type MiniMaxRateCard = {
  provider: "minimax";
  version: string;
  checkedAtIsoDate: string;
  sourceUrl: string;
  rates: {
    outputPerSecondMicroUsd: Record<"768P" | "2K", number>;
    inputVideoPerSecondMicroUsd: Record<"768P" | "2K", number>;
    freeReferenceImages: number;
    extraReferenceImageMicroUsd: number;
    regeneration: { outputPerSecondMicroUsd: number; inputVideoPerSecondMicroUsd: number; extraReferenceImageMicroUsd: number };
    audioReferenceMicroUsd: number;
  };
};
export type ElevenLabsRateCard = {
  provider: "elevenlabs";
  version: string;
  checkedAtIsoDate: string;
  sourceUrl: string;
  per1kCharsMicroUsdByModel: Record<string, number>;
};

export type CloudWalletSummary = {
  availableMicroUsd: number;
  heldMicroUsd: number;
  availableUsd: number;
  heldUsd: number;
  currency: "USD";
  tier?: string;
};

export type Status = {
  workspaceId?: string;
  wallet?: CloudWalletSummary | null;
  cloud?: { allowUserKeys: boolean; userId: string | null } | null;
  keys: Record<ProviderId, KeyStatus>;
  ready: boolean;
  secretsProtection: string;
  dataDir: string | null;
  ffmpeg: { ffmpeg: boolean; ffprobe: boolean };
  settings: { dryRun?: boolean; elRatePer1kChars: number; budget: Budget; lastTest: Record<ProviderId, ConnectionTest | null> };
  capabilities?: ProviderCapabilitiesDto;
  /** Additive (I09B): pinned read-only rate snapshots used to price new jobs. */
  rateCards?: { minimax: MiniMaxRateCard; elevenlabs: ElevenLabsRateCard };
};

/**
 * True when this studio is a RenderHaus Cloud tenant workspace: provider keys are operator-managed
 * pools, spend comes from the prepaid wallet, and self-host controls (BYOK, Dry-Run, local MCP
 * paths, disk cleanup) must not be shown.
 */
export function isCloudStatus(status: Pick<Status, "wallet" | "cloud"> | null | undefined): boolean {
  return Boolean(status?.wallet) || status?.cloud?.allowUserKeys === false;
}

export type Voice = { voice_id: string; name: string; category: string | null; description: string | null; labels: Record<string, string>; preview_url: string | null };

// ---------------------------------------------------------------- I06a character-looks DTO mirror (GET /api/presets/:id/looks)

export type LookAssetDto = {
  ordinal: number;
  displayName: string;
  viewKind: string | null;
  sha256: string | null;
  assetSha256: string | null;
  missing: boolean;
  present: boolean;
  decodable: boolean;
  relative_path: string | null;
  url: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  aspect: number | null;
  lastCheckedAt: number | null;
  legacySourcePath: string | null;
  issue: { code: string; message: string } | null;
};

/** Per-reference local validation facts (server: LookImageHealth). */
export type LookImageHealthDto = {
  ordinal: number;
  displayName: string;
  assetSha256: string | null;
  legacySourcePath: string | null;
  present: boolean;
  decodable: boolean;
  mediaKind: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  aspect: number | null;
  lastCheckedAt: number | null;
  errors: { code: string; message: string; ordinal?: number }[];
  warnings: { code: string; message: string; ordinal?: number }[];
};

export type LookValidationDto = {
  lookRevisionId: string;
  characterId: string;
  state: "draft" | "locked" | "archived";
  checkedAt: number;
  imageCount: number;
  presentImageCount: number;
  ok: boolean;
  lockable: boolean;
  errors: { code: string; message: string; ordinal?: number }[];
  warnings: { code: string; message: string; ordinal?: number }[];
  lockBlockers: string[];
  images: LookImageHealthDto[];
};

export type LookDto = {
  id: string;
  character_id: string;
  character_name: string;
  look_key: string;
  revision: number;
  display_name: string;
  state: "draft" | "locked" | "archived";
  is_default: boolean;
  character_archived: boolean;
  locked_at: number | null;
  created_at: number;
  updated_at: number;
  continuity_notes: string;
  visual_look: string | null;
  assets: LookAssetDto[];
  voice: {
    config: { voiceId: string | null; settingsByModel: Record<string, { stability?: number | null; similarity_boost?: number | null }> } | null;
    inherited: { voiceId: string | null; settingsByModel: Record<string, { stability?: number; similarity_boost?: number }> };
    character_voice_id: string | null;
    character_settings_by_model: Record<string, { stability?: number | null; similarity_boost?: number | null }>;
    error: string | null;
  };
  validation: LookValidationDto;
};

export type CharacterLooksResponse = {
  character: {
    id: string;
    name: string;
    role: string | null;
    voice_id: string | null;
    voice_name: string | null;
    archived_at: number | null;
    default_look_id: string | null;
    ref_images: string[];
    ref_image_urls: string[];
    look_prompt: string | null;
  };
  looks: LookDto[];
};

/**
 * I06b UI aliases for the canonical I06a look DTOs above (one source of truth with Episode/
 * Generate). Do not fork these shapes; extend LookDto/LookAssetDto instead.
 */
export type CharacterLook = LookDto;
export type CharacterLookAsset = LookAssetDto;
export type CharacterLookVoice = LookDto["voice"];

export type Bucket = { spentUsd: number; jobs: number; kept: number; killed: number; unreviewed: number; failed: number; costPerKeptUsd: number | null };
export type SpendSummary = {
  overall: Bucket;
  byProvider: { minimax: Bucket & { pendingUsd: number }; elevenlabs: Bucket & { characters: number; pendingUsd: number } };
  byLane: Record<string, Bucket>;
  budget: Budget & { period: string; resetsAt: string; minimaxUsedUsd: number; minimaxSettledUsd: number; minimaxInFlightUsd: number; elevenlabsUsedChars: number; elevenlabsSettledChars: number; elevenlabsInFlightChars: number };
  jobs: { id: string; provider: "minimax" | "elevenlabs"; kind: string; lane: string; label: string | null; status: string; verdict: Verdict; estimateUsd: number; actualUsd: number | null; units: { kind: string; value: number }; createdAt: number }[];
  /** Additive (I09B) read-only summary fields; present even in the lightweight summary mode. */
  jobsTotal?: number;
  jobsLimit?: number;
  jobsTruncated?: boolean;
  daily?: { day: string; provider: "minimax" | "elevenlabs"; usd: number }[];
  unresolved?: UnresolvedUsageDto[];
  unresolvedTotal?: number;
  filter?: Record<string, unknown>;
  window?: { fromIso: string | null; toIso: string | null; toExclusive: true };
};

// ---------------------------------------------------------------- I09B read-only Usage DTO mirror

export type UsageFilterOption = { id: string; label: string; version?: number | null; count: number };
export type UsageFilterOptions = {
  templates: UsageFilterOption[];
  characters: UsageFilterOption[];
  looks: UsageFilterOption[];
  episodes: UsageFilterOption[];
  slots: UsageFilterOption[];
};

export type UsageGroupDto = {
  key: string;
  label: string;
  version: number | null;
  jobs: number;
  confirmedMicroUsd: number;
  confirmedUsd: number;
  killedMicroUsd: number;
  provisionalMicroUsd: number;
  reservedMicroUsd: number;
  unknownMicroUsd: number;
};

export type UsageKeptFinalDto = {
  jobId: string;
  slotId: string | null;
  episodeId: string | null;
  rootJobId: string;
  durationSeconds: number | null;
  durationSource: "stored_output" | "probed_output" | "unknown";
  completedAt: number | null;
};

export type UsageAnalyticsDto = {
  schemaVersion: number;
  filter: Record<string, unknown>;
  window: { fromIso: string | null; toIso: string | null; toExclusive: true };
  production: {
    confirmedMicroUsd: number;
    confirmedUsd: number;
    killedMicroUsd: number;
    killedUsd: number;
    provisionalMicroUsd: number;
    reservedMicroUsd: number;
    unknownMicroUsd: number;
    legacyBaselineMicroUsd: number;
    legacyBaselineUsd: number;
  };
  voice: { jobs: number; confirmedMicroUsd: number; confirmedUsd: number };
  inputQuantities: {
    rawInputCharacters: number;
    reportedConsumptionCredits: number | null;
    reportedConsumptionUnit: "credits";
    reportedConsumptionEvidence: "usage" | "partial" | "unavailable";
    reportedConsumptionAttempts: number;
    legacyLedgerCharacters: number;
    legacyCharactersAreRaw: false;
    videoReported: { outputSeconds: number; inputSeconds: number; inputImages: number };
  };
  kept: {
    finalVideos: number;
    knownDurations: number;
    unknownDurations: number;
    totalSeconds: number;
    costPerKeptVideoSecondUsd: number | null;
    costPerKeptVideoSecondMicroUsd: number | null;
    ratioExact: boolean;
    finals: UsageKeptFinalDto[];
  };
  groups: {
    byProvider: UsageGroupDto[];
    byLane: UsageGroupDto[];
    byStatus: UsageGroupDto[];
    byVerdict: UsageGroupDto[];
    byTemplateVersion: UsageGroupDto[];
    byCharacter: UsageGroupDto[];
    byLook: UsageGroupDto[];
    byEpisode: UsageGroupDto[];
    bySlot: UsageGroupDto[];
  };
  lineages: { rootJobId: string; jobs: number; chainConfirmedMicroUsd: number; chainConfirmedUsd: number; killedMicroUsd: number; keptFinalVideoId: string | null }[];
  completeness: {
    exact: boolean;
    confirmedComplete: boolean;
    keptDurationsComplete: boolean;
    ratioExact: boolean;
    issues: string[];
    counts: {
      jobs: number;
      confirmedUsageJobs: number;
      confirmedZeroJobs: number;
      provisionalJobs: number;
      reservedJobs: number;
      unknownJobs: number;
      legacyJobs: number;
      partialJobs: number;
      missingUsageJobs: number;
      unaccountedJobs: number;
      keptFinalVideos: number;
      keptFinalVideosWithKnownDuration: number;
    };
  };
};

export type UnresolvedUsageDto = {
  jobId: string;
  provider: ProviderId | string;
  kind: string;
  label: string | null;
  status: string;
  error: string | null;
  reason: string;
  reservedMicroUsd: number;
  reservedUsd: number;
  unknownAttempts: number;
  evidence: string | null;
  createdAt: number;
};

export type SpendReport = SpendSummary & {
  analytics: UsageAnalyticsDto;
  filterOptions: UsageFilterOptions;
  jobsTotal: number;
  jobsLimit: number;
  jobsTruncated: boolean;
  daily: { day: string; provider: "minimax" | "elevenlabs"; usd: number }[];
  unresolved: UnresolvedUsageDto[];
  unresolvedTotal: number;
  filter: Record<string, unknown>;
  window: { fromIso: string | null; toIso: string | null; toExclusive: true };
};

/** §3.2 per-model voice overrides. v1 supports only stability and similarity_boost in [0,1]. */
export type VoiceModelSettings = { stability?: number | null; similarity_boost?: number | null };
/** Character-level defaults keyed by resolved REST model id (I06c transport). */
export type VoiceSettingsByModel = Record<string, VoiceModelSettings>;

export type Preset = {
  id: string;
  name: string;
  role: string | null;
  voice_id: string | null;
  voice_name: string | null;
  ref_images: string[];
  ref_image_urls: string[];
  look_prompt: string | null;
  /** Compatibility archive marker (DELETE /api/presets/:id archives; bytes/history are kept). */
  archived?: boolean;
  archived_at?: number | null;
  default_look_id?: string | null;
  /** I06c contract: PATCH /api/presets/:id accepts per-resolved-model settings. */
  voice_settings_by_model?: VoiceSettingsByModel;
};
export type SlotState = "empty" | "ready" | "voice" | "rendering" | "review" | "kept";
export type SlotTemplateFieldsDto = { action?: string; setting?: string; lighting?: string; look?: string; foreground?: string };
export type SlotWaitingVideo = {
  job_id: string;
  status: string;
  /** Frozen script of the queued video (never the editable slot script). */
  script: string | null;
  fields: SlotTemplateFieldsDto | null;
  motion_preset: { id: string; version: number } | null;
  look_revision_id: string | null;
  voice_job_id: string | null;
  voice_job: Job | null;
};
export type Slot = {
  id: string;
  position: number;
  preset_id: string | null;
  preset: Preset | null;
  script: string;
  citation: string;
  notes: string;
  video_mode: "ref2va" | "recast";
  video_provider?: ProviderId | null;
  video_model?: string | null;
  source_video: string | null;
  source_video_url: string | null;
  /** §5 template columns; `template` stays null for Custom/migrated slots. */
  motion_preset_id: string | null;
  motion_preset_version: number | null;
  look_revision_id: string | null;
  template: { id: string; version: number; name: string } | null;
  shot_fields: SlotTemplateFieldsDto | null;
  dop_optics?: import("../../../shared/dop-catalog").DopOpticsDto | null;
  element_revision_ids?: string[];
  duration_mode: "auto" | "explicit";
  requested_duration: number | null;
  requested_aspect: MotionTemplateRequest["aspect"];
  resolution_policy: "preview_first" | "direct_2k";
  target_resolution: "768P" | "2K";
  waiting_videos: SlotWaitingVideo[];
  characters: number;
  ready: boolean;
  blockers: string[];
  state: SlotState;
  voice_job: Job | null;
  video_job: Job | null;
  kept_job_id: string | null;
  takes: Job[];
  /** §5.1/§8.3: confirmed ledger charges only. */
  spent_usd: number;
  /** Open reservations held against this slot's jobs (pending, not confirmed). */
  reserved_usd: number;
  /** Pre-I07 rows kept at their recorded amount under an unverified basis label. */
  legacy_usd: number;
};
export type ShowFormat = "news" | "cinema" | "ad" | "music_video" | "general";
export type ShowDto = {
  id: string;
  name: string;
  format: ShowFormat;
  description: string;
  require_citations: boolean;
  default_aspect: string;
  episode_count: number;
  created_at: number;
  updated_at: number;
};
export type Episode = {
  id: string;
  title: string;
  air_date: string | null;
  show_id?: string | null;
  show_name?: string | null;
  show_format?: ShowFormat | null;
  require_citations?: boolean;
  slots: Slot[];
  progress: { kept: number; total: number; pct: number; byState: Record<string, number> };
  spent_usd: number;
  reserved_usd: number;
  legacy_usd: number;
  cost_per_kept_usd: number | null;
};
export type EpisodeSummary = {
  id: string;
  title: string;
  air_date: string | null;
  show_id?: string | null;
  show_name?: string | null;
  show_format?: ShowFormat | null;
  require_citations?: boolean;
  progress: Episode["progress"];
  spent_usd: number;
  reserved_usd: number;
  legacy_usd: number;
  created_at: number;
};

export const ACTIVE = ["waiting", "queued", "submitting", "submitted", "processing", "downloading"];
export const isActive = (j: { status: string }) => ACTIVE.includes(j.status);
/** I11: explicit selected delivery variant, else the historical main take. Missing selections never fall back. */
export const mainOutput = (j: Job) => resolvePrimaryOutput(j).output ?? undefined;
export { resolvePrimaryOutput } from "./output-selection";
export const posterOutput = (j: Job) => j.outputs.find((o) => o.role === "poster");

// ---------------------------------------------------------------- v1 immutable-record contracts (mirror src/core/provenance.ts + submission-manifest.ts)


export type ManifestMediaEntry = {
  kind: "image" | "video" | "audio";
  role: "reference_image" | "reference_video" | "reference_audio" | "first_frame" | "last_frame" | "base_video" | "source_video";
  ordinal: number;
  sha256: string;
  relativePath: string;
  bytes: number;
  probe: Record<string, unknown> | null;
};

export type LookAssetEntry = { assetSha256: string; displayName: string; ordinal: number; viewKind?: string };
export type LookSnapshot = {
  lookRevisionId: string;
  characterId: string;
  characterDisplayName: string;
  lookKey: string;
  revision: number;
  displayName: string;
  continuityNotes: string;
  visualLook: string | null;
  voiceConfig: { voiceId: string | null; settingsByModel: Record<string, { stability?: number | null; similarity_boost?: number | null }> } | null;
  assets: LookAssetEntry[];
  lockedAt: number;
};

export type SubmissionManifestSummary = {
  manifestVersion: number;
  compilerVersion: string;
  motionPresetId: string | null;
  motionPresetVersion: number | null;
  provider: ProviderId | string;
  model: string;
  mode: string;
  finalPrompt: string;
  durationS: number | null;
  ratio: string | null;
  resolution: string | null;
  characterId: string | null;
  lookRevisionId: string | null;
  media: ManifestMediaEntry[];
};

export type JobProvenance = {
  job_id: string;
  operation: "generate" | "recast" | "reroll" | "regenerate" | "voice";
  root_job_id: string;
  retry_of: string | null;
  motion_preset_id: string | null;
  motion_preset_version: number | null;
  character_id: string | null;
  look_revision_id: string | null;
  manifest_sha256: string;
  created_at: number;
  manifest: SubmissionManifestSummary;
};

export type RateSnapshot =
  | { provider: "minimax"; version: string; sourceUrl: string; checkedAtIsoDate: string; rates: Record<string, unknown> }
  | { provider: "elevenlabs"; version: string; sourceUrl: string; checkedAtIsoDate: string; per1kCharsMicroUsdByModel: Record<string, number> };

export type JobQuote = { id: string; request_hash: string; manifest_hash: string; rate_snapshot: RateSnapshot; estimate: CostEstimate; expires_at: number; created_at: number };

export type MotionPreset = {
  id: string;
  version: number;
  name: string;
  description: string;
  defaults: Record<string, unknown>;
  fieldSchema: Record<string, unknown>;
  active: boolean;
  created_at: number;
};

// ---------------------------------------------------------------- I10 library/lineage/reuse

export type GalleryProvenance = {
  operation: "generate" | "recast" | "reroll" | "regenerate" | "voice";
  rootJobId: string;
  retryOf: string | null;
  motionPresetId: string | null;
  motionPresetVersion: number | null;
  characterId: string | null;
  characterName: string | null;
  lookRevisionId: string | null;
  lookName: string | null;
  lookRevision: number | null;
  compilerVersion: string;
  manifestSha256: string;
  rateVersion: string | null;
};

export type CastLook = { castIndex: number; characterId: string; characterName: string; lookRevisionId: string; lookName: string; revision: number; imageCount: number };
export type TakeNotes = import("../../../shared/take-notes-contracts").TakeNotesDto;
export type GalleryJob = Job & { review_notes: TakeNotes; provenance: GalleryProvenance | null; castLooks: CastLook[]; is_current_keeper: boolean };

export type JobSearchPage = { jobs: GalleryJob[]; total: number; limit: number; next_cursor: string | null };

export type LineageCost = {
  estimated_usd: number;
  actual_usd: number | null;
  confirmed_usd: number | null;
  evidence: string | null;
  rate_version: string | null;
  basis: string | null;
  unknown: boolean;
};

export type LineageNode = {
  id: string;
  missing: boolean;
  reason: string | null;
  label: string | null;
  kind: string | null;
  provider: string | null;
  operation: GalleryProvenance["operation"] | null;
  status: string;
  verdict: Verdict;
  created_at: number | null;
  parent_id: string | null;
  root_job_id: string | null;
  slot_id: string | null;
  resolution: string | null;
  duration_s: number | null;
  versions: GalleryProvenance | null;
  identity: { template: string | null; character: string | null; look: string | null };
  legacy: boolean;
  replay_eligible: boolean;
  is_current_keeper: boolean;
  cost: LineageCost;
  outputs: {
    main: { url: string; duration_s: number | null } | null;
    poster: { url: string } | null;
    raw: { url: string; segment_index: number; sha256: string | null; duration_s: number | null }[];
  };
};

export type LineageDto = {
  job_id: string;
  root_job_id: string | null;
  keeper_job_id: string | null;
  ancestors: LineageNode[];
  descendants: LineageNode[];
  chain: {
    confirmed_usd: number | null;
    known_jobs: number;
    unknown_jobs: number;
    complete: boolean;
    per_job: { job_id: string; confirmed_usd: number | null; evidence: string | null }[];
  };
  node_count: number;
  truncated: boolean;
  legacy: boolean;
  note: string;
};

export type ReuseMedia = {
  role: string;
  kind: string;
  ordinal: number;
  sha256: string;
  bytes: number;
  duration_s: number | null;
  present: boolean;
  url: string | null;
  path: string | null;
  reason: string | null;
};

export type ReuseSetupDto = {
  job_id: string;
  root_job_id: string | null;
  parent_job_id: string | null;
  available: boolean;
  unavailable_reason: string | null;
  legacy: boolean;
  operation: GalleryProvenance["operation"];
  provider: string;
  kind: Job["kind"];
  mode: string | null;
  model: string | null;
  resolution: string | null;
  duration_s: number | null;
  aspect: string | null;
  prompt: string | null;
  template: { id: string; version: number } | null;
  template_request: Record<string, unknown> | null;
  character: { id: string; displayName: string } | null;
  look: { lookRevisionId: string; displayName: string; revision: number; characterId: string } | null;
  script: string | null;
  voice: { jobId: string | null; modelId: string | null; voiceId: string | null; settings: Record<string, unknown> | null; inputCharacters: number | null } | null;
  media: ReuseMedia[];
  cast: Array<{ castIndex: number; name: string | null; images: ReuseMedia[]; frozenFrom: { lookRevisionId: string; lookName: string; revision: number } | null }>;
  rate: { version: string; sourceUrl: string; checkedAtIsoDate: string } | null;
  legacy_estimate_usd: number;
  note: string;
};

// ---------------------------------------------------------------- free motion-preset interfaces (mirror src/shared/preset-contracts.ts)

export type DopOpticsDto = import("../../../shared/dop-catalog").DopOpticsDto;

export type CustomDopPresetDto = {
  id: string;
  name: string;
  description: string;
  motionPresetId: string;
  motionPresetVersion: number;
  optics: DopOpticsDto;
  fields: SlotTemplateFieldsDto;
  aspect: MotionTemplateRequest["aspect"];
  duration: number;
  createdAt: number;
  updatedAt: number;
};

export type MotionTemplateRequest = {
  motionPreset: { id: string; version: number };
  lookRevisionId?: string;
  fields: { action?: string; setting?: string; lighting?: string; look?: string; foreground?: string };
  optics?: DopOpticsDto;
  elementRevisionIds?: string[];
  script?: string;
  audioReference?: { jobId: string } | { path: string };
  duration: number | "auto";
  aspect: "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16";
  resolutionPolicy: "preview_first" | "direct_2k";
  targetResolution?: "768P" | "2K";
  deliverySoundtrack: "h3" | "voice";
  expectedKeepRate?: number;
  episodeId?: string;
  slotId?: string;
  label?: string;
};

export type MotionPresetCatalogEntry = {
  id: string;
  version: number;
  name: string;
  description: string;
  defaults: Record<string, unknown>;
  fieldSchema: Record<string, unknown>;
  active: boolean;
};

export type MotionCompiled = {
  finalPrompt: string;
  mode: "t2va" | "ref2va";
  params: { mode: "t2va" | "ref2va"; duration: number; ratio: MotionTemplateRequest["aspect"]; resolution: "768P" | "2K" };
  orderedMedia: { order: number; role: "reference_image" | "reference_audio"; id: string }[];
  templateSnapshot: { id: string; version: number; compilerVersion: string };
  lookSnapshot: { characterId: string; characterName: string; lookRevisionId: string; lookName: string; locked: true; references: { id: string }[]; continuityNotes: string; visualStyle: string } | null;
  optics?: DopOpticsDto;
  script: string | null;
  requestHash: string;
  manifestSha256: string;
};

export type MotionDurationValidation = { mode: "auto" | "explicit"; resolvedSeconds: number; basis: "audio" | "explicit" | "worst-case-pending"; provisional: boolean };

export type CompilePresetResponse = {
  compiled: MotionCompiled;
  validation: {
    ok: true;
    duration: MotionDurationValidation;
    resolution: { policy: "preview_first" | "direct_2k"; target: "768P" | "2K"; creationResolution: "768P" | "2K" };
    audio: { present: boolean; ready: boolean; jobId: string | null; path: string | null; durationS: number | null; dependsOn: string | null };
  };
  warnings: string[];
};

/** POST /api/jobs/preset (I03c): reviewed TemplateRequest + quote + operation key -> {job}. */
export type PresetJobSubmitRequest = MotionTemplateRequest & { quoteId: string; idempotencyKey: string };
export type PresetJobResponse = { job: Job };
export type PresetErrorBody = {
  code?: string;
  message?: string;
  fields?: string[];
  retryable?: boolean;
  jobId?: string;
  currentQuote?: unknown;
};

export type ExactFractionDto = { numerator: string; denominator: string; value: number };

/** I07B quote alternatives transported for the I08 comparison (integer micro-USD + display). */
export type CostAlternativeDto = {
  totalMicroUsd: number;
  totalUsd: number;
  estimate: CostEstimate;
  lines: unknown[];
  tasks: unknown[];
};
export type CostAlternativesDto = {
  rateVersion: string;
  rateSourceUrl: string;
  rateCheckedAtIsoDate: string;
  precisionPolicy: string;
  contextSignature: string;
  operation: string;
  preview768: CostAlternativeDto;
  direct2K: CostAlternativeDto;
  conditionalRegeneration: CostAlternativeDto;
  note: string;
};

export type ResolutionIdentityDto = {
  mode: string | null;
  motionPresetId: string | null;
  motionPresetVersion: number | null;
  characterId: string | null;
  known: boolean;
  reason: string | null;
};

/** I08 advisory output (mirror of the server DTO). Never an instruction to spend. */
export type ResolutionAdviceDto = {
  enabled: true;
  policy: string;
  recommendationOnly: true;
  target: "768P" | "2K";
  recommendation: "preview768" | "direct2K";
  explicitSelection: "preview768" | "direct2K" | null;
  selection: "preview768" | "direct2K";
  explicit: { choice: "preview768" | "direct2K" | null; effective: "preview768" | "direct2K"; isExplicit: boolean };
  keepRate: { basis: "measured" | "assumed" | "none"; rate: number | null; exactFraction: ExactFractionDto | null; sampleSize: number | null; label: string; measured: boolean };
  breakEven: { kind: string; keepRate: number | null; exactFraction: ExactFractionDto | null; previewStrictlyCheaperBelow: boolean; note: string };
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
  identity: ResolutionIdentityDto;
  operator: { target: "768P" | "2K"; explicitSelection: "preview768" | "direct2K" | null; assumedKeepRate: number | null };
  amounts: { rateVersion: string; contextSignature: string; preview768MicroUsd: number; direct2KMicroUsd: number; regenerationMicroUsd: number };
  finishing: { availability: "eligible" | "conditional" | "unavailable"; reason?: string };
};

export type ResolutionSummaryDto = {
  creationResolution: "768P" | "2K";
  target: "768P" | "2K";
  explicitSelection: "preview768" | "direct2K" | null;
  assumedKeepRate: number | null;
};

/** POST /api/estimate/preset (I03/I08): adds alternatives + advice additively. */
export type EstimatePresetResponse = {
  requestHash: string;
  manifestHash: string;
  quote: { id: string; createdAt: number; expiresAt: number };
  estimate: CostEstimate;
  basis: {
    rateVersion: string;
    rateSourceUrl: string;
    rateCheckedAtIsoDate: string;
    policy: "preview_first" | "direct_2k";
    target: "768P" | "2K";
    creationResolution: "768P" | "2K";
    referenceImages: number;
    audioReady: boolean;
    duration: MotionDurationValidation;
  };
  alternatives?: CostAlternativesDto;
  resolutionAdvice?: ResolutionAdviceDto | null;
  warnings: string[];
};

/** §6 paid template submit (POST /api/jobs/preset): TemplateRequest + idempotency/quote controls; response is the ordinary Job DTO. */
export type MotionSubmitOptions = { idempotencyKey?: string | null; quoteId?: string | null };
export type SubmitPresetRequest = MotionTemplateRequest & MotionSubmitOptions;

/**
 * Free Episode Run estimate (POST /api/slots/:id/estimate, I04b): exact voice quote plus the
 * §3.1 pending-voice video ceiling (15 s), clearly provisional until the audio lands.
 */
export type SlotRunEstimate = {
  voice: {
    estimate: CostEstimate;
    quote: { quoteId: string; expiresAt: number };
    characters: number;
    modelId: string;
    voiceId: string;
    voiceName: string | null;
    warnings: string[];
    /** I07B: model-specific LIST price and the separately-labelled plan estimate. */
    listCostUsd?: number | null;
    effectivePlanEstimateUsd?: number | null;
  } | null;
  video: {
    estimate: CostEstimate;
    worstCaseSeconds: number;
    referenceImages: number;
    provisional: true;
    warnings: string[];
    /** I07B amounts for the same 15 s pending-voice ceiling. */
    costAlternatives?: CostAlternativesDto;
    /** I08 planned advice. */
    resolutionAdvice?: ResolutionAdviceDto | null;
  } | null;
  /** Custom/raw compatibility lane: same legacy inputs the existing slot buttons submit. */
  customVideo: {
    estimate: CostEstimate;
    provisional: boolean;
    worstCaseSeconds: number | null;
    warnings: string[];
  } | null;
  totalUsd: number;
  ready: boolean;
  blockers: string[];
  warnings: string[];
};

export type ElementKind = "location" | "prop" | "style";
export type ElementAssetDto = {
  ordinal: number;
  assetSha256: string;
  displayName: string;
  present: boolean;
  relativePath: string | null;
  url: string | null;
  bytes: number | null;
};
export type ElementRevisionDto = {
  id: string;
  elementId: string;
  elementName: string;
  kind: ElementKind;
  revision: number;
  displayName: string;
  state: "draft" | "locked" | "archived";
  isDefault: boolean;
  assets: ElementAssetDto[];
  hexPalette: string[];
  continuityNotes: string;
  visualStyle: string | null;
  lockable: boolean;
  lockBlockers: string[];
  lockedAt: number | null;
  createdAt: number;
  updatedAt: number;
};
export type StudioElementDto = {
  id: string;
  kind: ElementKind;
  name: string;
  description: string;
  defaultRevisionId: string | null;
  archived: boolean;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  revisions: ElementRevisionDto[];
};

export type KeyframeSheetPreset = "single" | "turnaround_3view" | "expressions_4up" | "edit";
export type EstimateKeyframeResponse = {
  estimate: CostEstimate;
  quote: { quoteId: string; expiresAt: number };
  requestHash: string;
  manifestHash: string;
  compiledPrompt: string;
  model: string;
  provider: string;
  warnings: string[];
};
