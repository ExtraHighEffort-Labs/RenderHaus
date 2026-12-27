import { withCriticalMedia } from "./media-process.js";
import { z } from "zod";
import { WorkloadError } from "./workload.js";
import fs from "node:fs";
import path from "node:path";
import { estimateEl, quoteVoice, settleVoice, countVoiceCharacters, rateBasisOf, type CostEstimate, type RateBasis, type VoiceQuoteResult, type VoiceSettlementResult } from "./cost.js";
import { getDb, json, tx } from "./db.js";
import { patchJob, getJob, type Job, type JobOutput } from "./jobs.js";
import { sha256File } from "./media.js";
import { validateVoiceAudio } from "./voice-audio.js";
import type { VoiceAlignment } from "../shared/caption-contracts.js";
import { jobDir } from "./paths.js";
import * as el from "./providers/elevenlabs.js";
import { getSettings, isDryRunEnabled } from "./settings.js";
import { getStudioContext } from "./studio-context.js";
import { recordSpend, recordSpendMicro } from "./spend.js";
import { classifyCreateFailure, releaseOperationForJob, releaseReservationIfOpen } from "./admission.js";
import {
  ELEVENLABS_RATE_V1,
  advanceProviderTaskCost,
  capturedElevenLabsRateSnapshot,
  capturedVoicePlanRateMicroUsd,
  getJobProvenance,
  getProviderTaskCosts,
  recordProviderTaskCost,
  usdToMicroUsd,
  type ElevenLabsRateSnapshot,
} from "./provenance.js";
import { getKey, assertJobConnection } from "./secrets.js";
import { getCharacterLook, resolveLookSnapshot, type LookVoiceConfig, type LookVoiceSettings } from "./submission-manifest.js";
import { getLook as getLookRow, resolveLookVoice } from "./character-looks.js";

// ElevenLabs voice library cache, model-tier resolution, voice job planning and running.

export type CachedVoice = { voice_id: string; name: string; category: string | null; description: string | null; labels: Record<string, string>; preview_url: string | null; cached_at: number };

export function cachedVoices(): CachedVoice[] {
  return (getDb().prepare("SELECT * FROM voices ORDER BY category = 'premade', name").all() as any[]).map((r) => ({ ...r, labels: json(r.labels, {}) }));
}

export async function refreshVoices(): Promise<CachedVoice[]> {
  const voices = await el.listVoices();
  const d = getDb();
  const now = Date.now();
  d.exec("BEGIN IMMEDIATE");
  try {
    d.exec("DELETE FROM voices");
    const ins = d.prepare("INSERT INTO voices (voice_id, name, category, description, labels, preview_url, cached_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const v of voices) ins.run(v.voice_id, v.name, v.category ?? null, v.description ?? null, JSON.stringify(v.labels ?? {}), v.preview_url ?? null, now);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  return cachedVoices();
}

const DRY_RUN_DEMO_VOICES: CachedVoice[] = [
  { voice_id: "rh_dryrun_aria", name: "Aria (Dry-Run Studio Lead)", category: "premade", description: "Warm, articulate cinema narrator", labels: { accent: "american", gender: "female", use_case: "narration" }, preview_url: null, cached_at: Date.now() },
  { voice_id: "rh_dryrun_marcus", name: "Marcus (Dry-Run Studio Anchor)", category: "premade", description: "Grounded documentary baritone", labels: { accent: "american", gender: "male", use_case: "documentary" }, preview_url: null, cached_at: Date.now() },
  { voice_id: "rh_dryrun_elena", name: "Elena (Dry-Run Commercial)", category: "premade", description: "Crisp editorial & commercial lead", labels: { accent: "british", gender: "female", use_case: "conversational" }, preview_url: null, cached_at: Date.now() },
  { voice_id: "rh_dryrun_knox", name: "Knox (Dry-Run Character)", category: "premade", description: "Textured dramatic character voice", labels: { accent: "american", gender: "male", use_case: "characters" }, preview_url: null, cached_at: Date.now() },
];

/** Voices from cache; fetched from ElevenLabs when the cache is empty, stale (>24 h) or refresh is asked. */
export async function getVoices(refresh = false): Promise<{ voices: CachedVoice[]; cachedAt: number | null; stale: boolean }> {
  const dryRun = !getStudioContext() && isDryRunEnabled();
  let voices = cachedVoices();
  const age = voices.length ? Date.now() - voices[0].cached_at : Infinity;
  if (!dryRun && (refresh || !voices.length || age > 24 * 3600_000)) {
    if (getKey("elevenlabs")) voices = await refreshVoices();
  }
  if (!voices.length && dryRun) {
    const now = Date.now();
    return { voices: DRY_RUN_DEMO_VOICES.map((v) => ({ ...v, cached_at: now })), cachedAt: now, stale: false };
  }
  return { voices, cachedAt: voices[0]?.cached_at ?? null, stale: !voices.length || Date.now() - (voices[0]?.cached_at ?? 0) > 24 * 3600_000 };
}

// ---- models ----

function cachedModels(): { models: el.ElModel[]; at: number } | null {
  const r = getDb().prepare("SELECT value FROM settings WHERE key = 'cache.elModels'").get() as { value: string } | undefined;
  return r ? json(r.value, null) : null;
}

export async function getModels(refresh = false): Promise<el.ElModel[]> {
  const c = cachedModels();
  if (!refresh && c && Date.now() - c.at < 24 * 3600_000) return c.models;
  if ((!getStudioContext() && isDryRunEnabled()) || !getKey("elevenlabs")) return c?.models ?? [];
  const models = (await el.listModels()).filter((m) => m.can_do_text_to_speech !== false);
  getDb()
    .prepare("INSERT INTO settings(key, value) VALUES('cache.elModels', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify({ models, at: Date.now() }));
  return models;
}

const KNOWN_LIMITS: Record<string, number> = { eleven_v4: 10_000, eleven_multilingual_v2: 10_000, eleven_v3: 5_000, eleven_flash_v2_5: 40_000, eleven_flash_v2: 30_000 };

type ResolvedModel = { modelId: string; maxChars: number; multiplier: number; note?: string };
const mult = (m?: el.ElModel) => m?.model_rates?.character_cost_multiplier ?? 1;

export async function resolveModel(tier: el.ModelTier, explicit?: string): Promise<ResolvedModel> {
  const models = await getModels().catch(() => [] as el.ElModel[]);
  const find = (id: string) => models.find((m) => m.model_id === id);
  if (explicit) {
    const m = find(explicit);
    if (models.length && !m) throw new Error(`Model ${explicit} isn't available to this ElevenLabs account.`);
    return { modelId: explicit, maxChars: m?.maximum_text_length_per_request ?? KNOWN_LIMITS[explicit] ?? 5_000, multiplier: mult(m) };
  }
  const order = [el.TIER_MODELS[tier], ...el.TIER_FALLBACKS[tier]];
  if (!models.length) return { modelId: order[0], maxChars: KNOWN_LIMITS[order[0]] ?? 5_000, multiplier: 1, note: "Model list not fetched yet; using the documented tier default." };
  for (const id of order) {
    const m = find(id);
    if (m) return { modelId: id, maxChars: m.maximum_text_length_per_request ?? KNOWN_LIMITS[id] ?? 5_000, multiplier: mult(m), note: id === order[0] ? undefined : `${order[0]} unavailable on this account; using ${id}.` };
  }
  throw new Error(`No ${tier} TTS model available on this ElevenLabs account.`);
}

// ---- presets lookup (character preset -> default voice + voice defaults) ----

export type PresetVoiceRow = {
  id: string;
  name: string;
  voice_id: string | null;
  ref_images: string[];
  default_look_id: string | null;
  archived_at: number | null;
  /** Character-level voice defaults by resolved model id (§3.2, I06c). */
  voice_settings_by_model: Record<string, LookVoiceSettings>;
};

const presetVoiceRow = (r: any): PresetVoiceRow => ({
  id: r.id,
  name: r.name,
  voice_id: r.voice_id,
  ref_images: json(r.ref_images, []),
  default_look_id: r.default_look_id ?? null,
  archived_at: r.archived_at ?? null,
  voice_settings_by_model: json(r.voice_settings_by_model_json, {}),
});

export function presetByName(name: string): PresetVoiceRow | null {
  const r = getDb().prepare("SELECT * FROM presets WHERE lower(name) = lower(?)").get(name.trim()) as any;
  return r ? presetVoiceRow(r) : null;
}

export function presetById(id: string): PresetVoiceRow | null {
  const r = getDb().prepare("SELECT * FROM presets WHERE id = ?").get(id) as any;
  return r ? presetVoiceRow(r) : null;
}

// ---- planning ----

export type VoiceInput = {
  text: string;
  voiceSettings?: { stability: number; similarity_boost: number };
  voiceId?: string;
  preset?: string;
  modelTier?: el.ModelTier;
  modelId?: string;
  lookRevisionId?: string;
  /**
   * I04b: the exact resolved voice/look/character values captured before an Episode action
   * awaited anything. When present, planVoice must NOT reread the live character, look or
   * defaults; a later rename/archive/default change cannot retarget the queued take.
   */
  frozen?: FrozenVoiceResolution;
};

export type FrozenVoiceResolution = {
  voiceId: string;
  presetName: string | null;
  characterId: string | null;
  lookRevisionId: string | null;
  /** Effective settings by resolved model id from the captured character+look snapshot. */
  settingsByModel: Record<string, { stability?: number; similarity_boost?: number }>;
};

export type VoiceParams = {
  text: string;
  characters: number;
  voiceId: string;
  voiceName: string | null;
  preset: string | null;
  modelTier: el.ModelTier;
  modelId: string;
  costMultiplier: number;
  outputFormat: "mp3_44100_128";
  /** Resolved overrides for the ACTUAL model (chosen after tier fallback); absent = omit voice_settings entirely. */
  voiceSettings?: { stability?: number; similarity_boost?: number };
  /** Character/look the voice defaults were resolved against; frozen with the job so later edits cannot change it (§5, I06c). */
  characterId?: string | null;
  lookRevisionId?: string | null;
  /**
   * Effective-plan $/1k (micro-USD) captured from Settings at plan/admission. Dispatch and
   * settlement never re-read Settings: a later Settings edit cannot move the optional plan
   * estimate, and without this capture there is no plan estimate at all (the settled amount
   * is the model-specific list price either way).
   */
  capturedEffectivePlanRatePer1kCharsMicroUsd?: number;
};

export function countChars(text: string): number {
  return [...text].length;
}

export type VoiceListQuote = { quote: VoiceQuoteResult | null; error: string | null; rateBasis: RateBasis };

/**
 * The model-specific ElevenLabs LIST quote for raw submitted characters (§8.1). The user
 * effective-plan estimate is carried separately by the quote as `effectivePlanEstimate`; the
 * model multiplier is never applied to the model-specific list rate. An unknown model rate is
 * reported, never guessed. The plan basis is supplied by the caller (plan/admission capture);
 * nothing here reads current Settings.
 */
export function voiceListQuote(
  p: Pick<VoiceParams, "text" | "modelId" | "costMultiplier">,
  rateSnapshot: ElevenLabsRateSnapshot = ELEVENLABS_RATE_V1,
  effectivePlanRateMicroUsd?: number | null,
): VoiceListQuote {
  const effectivePlan =
    typeof effectivePlanRateMicroUsd === "number" && Number.isSafeInteger(effectivePlanRateMicroUsd) && effectivePlanRateMicroUsd >= 0
      ? { ratePer1kCharsMicroUsd: effectivePlanRateMicroUsd, modelMultiplier: p.costMultiplier ?? 1 }
      : undefined;
  try {
    const quote = quoteVoice({ rateSnapshot, modelId: p.modelId, inputText: p.text, effectivePlan });
    return { quote, error: null, rateBasis: quote.basis };
  } catch (e) {
    return { quote: null, error: (e as Error).message, rateBasis: rateBasisOf(rateSnapshot) };
  }
}

/**
 * Resolve the voice, model and effective settings for one TTS request (§3.2/§4.4, I06c).
 *
 * Voice sources, most specific first: an explicit lookRevisionId (new template voice usage —
 * must be a locked, non-archived look of a non-archived character, and of the same character
 * when a preset is also named), the character preset's default look (where applicable), then
 * the character's presets.voice_id; a raw voice_id keeps the legacy lane. A look's null
 * voiceId inherits presets.voice_id. The ACTUAL model is resolved first (tier fallback), and
 * character+look overrides are then merged for that model only — an explicit null removes a
 * field to the provider default. Everything resolved here is frozen into the job params, so
 * later character/look edits cannot change an admitted job.
 */
export async function planVoice(input: VoiceInput): Promise<{ params: VoiceParams; estimate: CostEstimate; warnings: string[] }> {
  const warnings: string[] = [];
  const text = (input.text ?? "").trim();
  if (!text) throw new Error("Script text is required.");
  let voiceId = input.voiceId?.trim();
  let preset: string | null = null;
  let characterId: string | null = null;
  let lookRevisionId: string | null = null;
  let inherited: ReturnType<typeof resolveLookVoice> | null = null;

  if (input.frozen) {
    // I04b: use the values authorized before the action awaited anything. No live character,
    // look, default-look or settings read happens here, so a rename/archive/default change
    // during a model lookup cannot retarget the queued voice.
    const frozen = input.frozen;
    if (!frozen.voiceId) throw new Error("The frozen voice snapshot has no resolved ElevenLabs voice.");
    voiceId = frozen.voiceId;
    preset = frozen.presetName;
    characterId = frozen.characterId;
    lookRevisionId = frozen.lookRevisionId;
    inherited = { voiceId: frozen.voiceId, settingsByModel: frozen.settingsByModel };
  } else {
    let characterVoiceId: string | null = null;
    let characterSettings: Record<string, LookVoiceSettings> | null = null;
    let lookConfig: LookVoiceConfig | null = null;

    if (input.lookRevisionId) {
      if (voiceId) throw new Error("Pass either a look revision or an explicit voice_id, not both.");
      const snap = resolveLookSnapshot({ lookRevisionId: input.lookRevisionId.trim() });
      lookRevisionId = snap.lookRevisionId;
      lookConfig = getCharacterLook(snap.lookRevisionId)?.voiceConfig ?? null;
      characterId = snap.characterId;
      const character = presetById(snap.characterId);
      characterVoiceId = character?.voice_id ?? null;
      characterSettings = character?.voice_settings_by_model ?? null;
      if (input.preset) {
        const named = presetByName(input.preset);
        if (!named) throw new Error(`No character preset named "${input.preset}".`);
        if (named.id !== snap.characterId) {
          throw new Error(`Look "${snap.displayName}" belongs to character "${snap.characterDisplayName}", not "${named.name}"; a template voice take must use the selected character's own look.`);
        }
        preset = named.name;
      }
    } else if (input.preset) {
      const p = presetByName(input.preset);
      if (!p) throw new Error(`No character preset named "${input.preset}".`);
      preset = p.name;
      characterId = p.id;
      // Character default where applicable (§3.2): a non-archived default look supplies the
      // look-level overrides — drafts included, since a voice take freezes no image bytes.
      characterVoiceId = p.voice_id;
      characterSettings = p.voice_settings_by_model;
      if (p.default_look_id) {
        const look = getLookRow(p.default_look_id);
        if (look && look.state !== "archived") {
          lookConfig = look.voiceConfig;
          lookRevisionId = look.id;
        }
      }
    }

    if (lookConfig || characterSettings) {
      inherited = resolveLookVoice({ voiceConfig: lookConfig, characterVoiceId, characterSettingsByModel: characterSettings ?? {} });
      if (!voiceId) voiceId = inherited.voiceId ?? undefined;
    } else if (!voiceId) {
      voiceId = characterVoiceId ?? undefined;
    }
  }
  if (!voiceId) {
    if (preset) throw new Error(`Preset "${preset}" has no default ElevenLabs voice yet.`);
    throw new Error("Pick a voice (voice_id) or a character preset.");
  }

  const tier: el.ModelTier = input.modelTier ?? "fast";
  if (!["fast", "quality"].includes(tier)) throw new Error("model_tier must be fast or quality.");
  const model = await resolveModel(tier, input.modelId);
  if (model.note) warnings.push(model.note);
  // Merge character+look settings for the RESOLVED model only (fallback may have changed it).
  let voiceSettings: VoiceParams["voiceSettings"];
  if (inherited) {
    const forModel = inherited.settingsByModel[model.modelId];
    if (forModel && Object.keys(forModel).length) voiceSettings = forModel;
  }
  if (input.voiceSettings !== undefined) {
    voiceSettings = z.strictObject({ stability: z.number().min(0).max(1), similarity_boost: z.number().min(0).max(1) }).parse(input.voiceSettings);
  }
  const characters = countChars(text);
  if (characters > model.maxChars) throw new Error(`Script is ${characters} characters; ${model.modelId} accepts ${model.maxChars} per request.`);
  const v = cachedVoices().find((x) => x.voice_id === voiceId);
  if (!v && cachedVoices().length) warnings.push(`Voice ${voiceId} isn't in the cached library; refresh voices if it was just added.`);
  // §8.1: quotes and reservations are the model-specific LIST price on raw submitted
  // characters. The user's effective-plan rate is read from Settings exactly once, HERE, and
  // captured with the params so dispatch never re-reads Settings. A model absent from the
  // checked rate card keeps the honest plan-rate estimate and no list price.
  const planRate = getSettings().elRatePer1kChars;
  const planRateMicro = usdToMicroUsd(planRate, "elRatePer1kChars");
  const list = voiceListQuote({ text, modelId: model.modelId, costMultiplier: model.multiplier }, ELEVENLABS_RATE_V1, planRateMicro);
  const estimate = list.quote ? list.quote.compatibleEstimate : estimateEl(characters, planRate, model.multiplier);
  if (characters / 14 > 15) warnings.push(`~${Math.round(characters / 14)} s of speech; H3 reference audio is capped at 15 s per clip.`);
  return {
    params: {
      text,
      characters,
      voiceId,
      voiceName: v?.name ?? null,
      preset,
      modelTier: tier,
      modelId: model.modelId,
      costMultiplier: model.multiplier,
      outputFormat: "mp3_44100_128",
      ...(voiceSettings ? { voiceSettings } : {}),
      characterId,
      lookRevisionId,
      capturedEffectivePlanRatePer1kCharsMicroUsd: planRateMicro,
    },
    estimate,
    warnings,
  };
}

// ---- runner step ----

export function saveVoiceAlignment(audioSha256: string, alignment: VoiceAlignment): void {
  if (!/^[a-f0-9]{64}$/.test(audioSha256)) return;
  const parsed = el.parseVoiceAlignment(alignment);
  if (!parsed) return;
  getDb()
    .prepare(
      "INSERT INTO voice_alignments(audio_sha256, alignment_json, created_at) VALUES (?, ?, ?) ON CONFLICT(audio_sha256) DO UPDATE SET alignment_json = excluded.alignment_json",
    )
    .run(audioSha256, JSON.stringify(parsed), Date.now());
}

export function getVoiceAlignment(audioSha256: string): VoiceAlignment | null {
  if (!/^[a-f0-9]{64}$/.test(audioSha256)) return null;
  const row = getDb()
    .prepare("SELECT alignment_json FROM voice_alignments WHERE audio_sha256 = ?")
    .get(audioSha256) as { alignment_json: string } | undefined;
  return row ? el.parseVoiceAlignment(json(row.alignment_json, null)) : null;
}

export async function advanceVoice(job: Job, ctx: { extend: () => void } = { extend: () => {} }): Promise<void> {
  if (job.status !== "queued" && job.status !== "submitted") return;
  ctx.extend();
  const p = job.params as VoiceParams;
  const operation = job.kind === "el_sfx" ? "Sound effect" : "TTS";
  let r!: el.TtsResult;
  if (job.status === "queued") {
    patchJob(job.id, { status: "submitting", submittedAt: Date.now() }, job.kind === "el_sfx" ? "Generating sound effect" : `TTS ${p.modelId} · ${p.characters} chars`);
    // §5.1: persist the attempt as submitting BEFORE the paid request, bound to the frozen manifest.
    const manifestSha = getJobProvenance(job.id)?.manifestSha256 ?? null;
    if (getProviderTaskCosts(job.id).length) advanceProviderTaskCost(job.id, 1, 1, { state: "submitting", inputManifestSha256: manifestSha, submittedAt: Date.now() });
    else recordProviderTaskCost({ jobId: job.id, segmentIndex: 1, attemptIndex: 1, operation: "voice", state: "submitting", inputManifestSha256: manifestSha, submittedAt: Date.now() });
    try {
      // §4.4: voice_settings is sent only when at least one allowed override survived
      // inheritance for the frozen model; otherwise the field is omitted entirely (never
      // style/speed/speaker boost/clone strength).
      const body: { text: string; model_id: string; voice_settings?: { stability?: number; similarity_boost?: number } } = { text: p.text, model_id: p.modelId };
      if (p.voiceSettings && (typeof p.voiceSettings.stability === "number" || typeof p.voiceSettings.similarity_boost === "number")) body.voice_settings = p.voiceSettings;
      // §4.1/§9: the identity persisted at admission must still match Settings before the paid
      // TTS send. A legacy voice job without identity fails closed here, before any request.
      const generation = assertJobConnection("elevenlabs", p);
      r = job.kind === "el_sfx"
        ? await el.soundEffect({ text: p.text, model_id: p.modelId, duration_seconds: job.params.seconds }, { expectedGeneration: generation })
        : await el.tts(p.voiceId, body, { expectedGeneration: generation });
    } catch (e) {
      // A worker that lost its lease cannot classify or settle an in-flight request. The
      // recovery worker owns the persisted submitting attempt and its unknown outcome.
      ctx.extend();
      if (e instanceof el.TtsResponseBodyError) {
        // A 2xx response proves acceptance even if reading its body fails. Keep the
        // response identifiers and reservation for read-only recovery.
        tx(() => {
          advanceProviderTaskCost(job.id, 1, 1, {
            state: "accepted", providerTaskId: e.requestId ?? undefined, evidence: "request_estimate",
            reportedUsage: { characterCostHeader: e.characterCost, contentType: e.contentType },
          });
          patchJob(job.id, {
            status: "failed", providerTaskId: e.requestId,
            providerMeta: { requestId: e.requestId, characterCostHeader: e.characterCost, contentType: e.contentType, accepted: true },
            error: `${operation} accepted, but the response body could not be read. Reconcile before retrying.`, completedAt: Date.now(),
          });
        });
        return;
      }
      if (classifyCreateFailure(e) === "unknown") {
        // §5.1: network/timeout TTS outcomes are unknown — reserved characters stay held and
        // nothing settles to zero or retries automatically.
        advanceProviderTaskCost(job.id, 1, 1, { state: "unknown", evidence: "unknown" });
        patchJob(job.id, { status: "failed", error: `SUBMISSION_UNKNOWN — ${operation} outcome unknown (${(e as Error).message}); reserved ${job.kind === "el_sfx" ? "funds" : "characters"} stay held. Check the ElevenLabs history before retrying.`, completedAt: Date.now() });
        return;
      }
      // A definitely rejected request (4xx) is not billed. Commit the terminal state,
      // zero-spend evidence, and both releases together so a crash cannot strand them.
      tx(() => {
        advanceProviderTaskCost(job.id, 1, 1, { state: "rejected", evidence: "confirmed_zero", reconciledAt: Date.now() });
        patchJob(job.id, { status: "failed", error: (e as Error).message, completedAt: Date.now(), actualUsd: 0, actual: { ...job.estimate, totalUsd: 0, lines: [], basis: "Request rejected — not billed." } });
        recordSpend(getJob(job.id)!, 0, { kind: "characters", value: 0 }, "Request rejected — not billed.", { evidenceState: "confirmed_zero" });
        releaseReservationIfOpen(job.id, "Request rejected — not billed");
        releaseOperationForJob(job.id, "Request rejected — not billed");
      });
      return;
    }
  } else {
    // Only a fully saved response may be resumed; never re-submit an uncertain request.
    const meta = job.providerMeta as { requestId?: string | null; characterCostHeader?: number | null; contentType?: string | null };
    r = { audio: Buffer.alloc(0), alignment: null, requestId: meta?.requestId ?? null,
      characterCost: meta?.characterCostHeader ?? null, contentType: meta?.contentType ?? null };
  }
  // The response itself proves acceptance, even when ElevenLabs omits request-id. Persist it
  // before any local file, probe, or history lookup can fail.
  ctx.extend();
  try {
    if (job.status === "queued") tx(() => {
      advanceProviderTaskCost(job.id, 1, 1, {
        state: "accepted",
        providerTaskId: r.requestId ?? undefined,
        evidence: "request_estimate",
        reportedUsage: { characterCostHeader: r.characterCost, contentType: r.contentType },
      });
      patchJob(job.id, { providerTaskId: r.requestId ?? null, providerMeta: { requestId: r.requestId, characterCostHeader: r.characterCost, contentType: r.contentType, accepted: true } });
    });
    const dir = jobDir(job.id);
    const filename = job.kind === "el_sfx" ? "effect.mp3" : "voice.mp3";
    const file = path.join(dir, filename);
    if (job.status === "queued") fs.writeFileSync(file, r.audio);
    const info = await withCriticalMedia(() => validateVoiceAudio(file));
    ctx.extend();
    const audioSha = sha256File(file);
    if (r.alignment) saveVoiceAlignment(audioSha, r.alignment);
    const outputs: JobOutput[] = [{ path: file, name: filename, kind: "audio", mime: "audio/mpeg", bytes: info.bytes, durationS: info.durationS, role: "main", sha256: audioSha }];
    if (job.kind === "el_sfx") {
      // Fixed-duration effects use a per-second list rate. Credits and script length
      // are never billed as TTS characters. Keep the originally admitted price.
      const micro = usdToMicroUsd(job.estimate.totalUsd);
      const basis = "ElevenLabs sound effect at the captured list price per requested second";
      const units = job.estimate.units;
      tx(() => {
        const done = patchJob(job.id, { status: "succeeded", outputs, completedAt: Date.now(),
          actualUsd: job.estimate.totalUsd, actual: { ...job.estimate, basis } }, "Sound effect ready");
        recordSpendMicro(done, micro, units, basis, { rateVersion: job.params.costRateSnapshot.version,
          evidenceState: "usage_calculated", attribution: { modelId: p.modelId, requestedSeconds: units.value } });
        advanceProviderTaskCost(job.id, 1, 1, { state: "terminal", evidence: "usage", calculatedMicroUsd: micro,
          reportedUsage: { requestedSeconds: units.value, characterCostHeader: r.characterCost }, reconciledAt: Date.now() });
        releaseReservationIfOpen(job.id, basis);
      });
      return;
    }
    // §8.1: settlement uses ONLY the shared pure arithmetic (settleVoice) against the rate
    // snapshot captured with the job — params.costRateSnapshot first, the frozen provenance
    // record as fallback. Current Settings is never read here: a legacy job without a captured
    // snapshot stays unpriced and held rather than being repriced at today's rate.
    const pricing = capturedElevenLabsRateSnapshot(job.id, p as unknown as Record<string, unknown>);
    const capturedPlanRate = capturedVoicePlanRateMicroUsd(p as unknown as Record<string, unknown>);
    // §8.1: raw submitted input Unicode characters are counted ONCE per job, independent of the
    // provider's reported consumption units and of any model multiplier.
    const submittedCharacters = Number.isSafeInteger(p.characters) && p.characters >= 0 ? p.characters : countVoiceCharacters(p.text);
    // Actual provider credits: the matching history item's (to − from) delta is the account's own
    // number. The character-cost response header disagreed with the account counter in live tests,
    // so it is only a fallback, then script characters × the model's documented multiplier.
    let charged: Awaited<ReturnType<typeof el.chargedCredits>> = null;
    if (r.requestId) charged = await el.chargedCredits(r.requestId, p.voiceId).catch(() => null);
    // Provider history is untrusted JSON: never confirm usage from coerced, fractional, unsafe,
    // decreasing, or inconsistent counters.
    if (charged && !(typeof charged.changeFrom === "number" && Number.isSafeInteger(charged.changeFrom) && charged.changeFrom >= 0 &&
      typeof charged.changeTo === "number" && Number.isSafeInteger(charged.changeTo) && charged.changeTo >= charged.changeFrom &&
      typeof charged.credits === "number" && Number.isSafeInteger(charged.credits) && charged.credits === charged.changeTo - charged.changeFrom)) charged = null;
    ctx.extend();
    const reportedConsumption = charged
      ? { source: "history", historyItemId: charged.historyItemId, creditsCharged: charged.credits, characterCountChangeFrom: charged.changeFrom, characterCountChangeTo: charged.changeTo }
      : r.characterCost != null
        ? { source: "character-cost header", characterCost: r.characterCost }
        : null;
    let settlement: VoiceSettlementResult | null = null;
    let pricingError: string | null = null;
    if (pricing) {
      try {
        settlement = settleVoice({
          rateSnapshot: pricing.snapshot,
          modelId: p.modelId,
          inputCharacters: submittedCharacters,
          inputText: p.text,
          reportedConsumption,
          effectivePlan:
            capturedPlanRate != null
              ? { ratePer1kCharsMicroUsd: capturedPlanRate, modelMultiplier: typeof p.costMultiplier === "number" ? p.costMultiplier : 1 }
              : undefined,
        });
      } catch (e) {
        pricingError = (e as Error).message;
      }
    } else {
      pricingError = "No captured ElevenLabs rate snapshot exists on this legacy job; current Settings cannot price a historical request.";
    }
    if (settlement && (settlement.listCostMicroUsd == null || settlement.listCostUsd == null || settlement.compatibleEstimate == null)) {
      settlement = null; // unknown model rate: report the gap, never invent a list price
    }
    const settledList = settlement != null;
    const listMicroUsd = settlement?.listCostMicroUsd ?? null;
    const listUsd = settlement?.listCostUsd ?? null;
    const confirmed = settledList && charged != null;
    const basis = settledList
      ? `ElevenLabs list price at captured rate ${settlement!.basis.rateVersion}: ${submittedCharacters} raw input characters × ${p.modelId} list rate${pricing!.source === "params" ? "" : " (snapshot from frozen provenance)"}; reported credits ${charged?.credits ?? "unknown"} kept as provider consumption only`
      : `TTS ready, but captured pricing could not be established (${pricingError ?? "unknown"}). No current-Settings price or synthetic $0 was applied; reserved characters stay held.`;
    const provisionalNote = confirmed
      ? "Provider credit delta matched; characters released."
      : settledList
        ? "No matching provider credit delta yet — reserved characters stay held and these figures are provisional, not an invoice."
        : "Reserved characters stay held; no amount is confirmed.";
    tx(() => {
      patchJob(job.id, {
        status: "succeeded",
        outputs,
        completedAt: Date.now(),
        actualUsd: settledList ? listUsd : null,
        actual: settledList
          ? {
              ...settlement!.compatibleEstimate!,
              basis,
              totalMicroUsd: listMicroUsd!,
              rateBasis: settlement!.basis,
              precisionPolicy: settlement!.precisionPolicy,
              evidence: confirmed ? "usage_calculated" : "request_estimate",
              provisional: !confirmed,
              submittedInputCharacters: submittedCharacters,
              reportedConsumption,
              listCostMicroUsd: listMicroUsd,
              listCostUsd: listUsd,
              effectivePlanEstimateUsd: settlement!.effectivePlanEstimate?.amountUsd ?? null,
              findings: settlement!.findings,
            }
          : {
              ...job.estimate,
              basis,
              evidence: "unknown",
              provisional: true,
              submittedInputCharacters: submittedCharacters,
              reportedConsumption,
              listCostMicroUsd: null,
              listCostUsd: null,
              effectivePlanEstimateUsd: null,
              findings: [],
              notes: [...(job.estimate?.notes ?? []), provisionalNote, ...(pricingError ? [pricingError] : []), ...(r.requestId ? [`request-id ${r.requestId}`] : [])],
            },
        providerMeta: {
          requestId: r.requestId,
          characterCostHeader: r.characterCost,
          historyItemId: charged?.historyItemId ?? null,
          creditsCharged: charged?.credits ?? null,
          contentType: r.contentType,
          pricingBasis: settledList ? "captured_list" : "legacy_unavailable",
          rateVersion: settlement?.basis.rateVersion ?? null,
          listCostMicroUsd: listMicroUsd,
          effectivePlanEstimateMicroUsd: settlement?.effectivePlanEstimate?.amountMicroUsd ?? null,
          ...(pricingError ? { pricingUnavailableReason: pricingError } : {}),
        },
      }, `Voice ready: ${info.durationS?.toFixed(2)} s${confirmed ? "" : settledList ? " (credit delta pending; characters held)" : " (captured pricing unavailable; characters held)"}`);
      if (confirmed && settlement) {
        // One logical job, one ledger row: the model-specific LIST price on raw submitted
        // characters, straight from the pure settlement in integer micro-USD.
        recordSpendMicro(getJob(job.id)!, listMicroUsd!, { kind: "characters", value: submittedCharacters }, basis, {
          rateVersion: settlement.basis.rateVersion,
          evidenceState: "usage_calculated",
          attribution: {
            provider: "elevenlabs",
            operation: "voice",
            modelId: p.modelId,
            submittedInputCharacters: submittedCharacters,
            reportedConsumption,
            listCostMicroUsd: listMicroUsd,
            effectivePlanEstimateMicroUsd: settlement.effectivePlanEstimate?.amountMicroUsd ?? null,
            rateVersion: settlement.basis.rateVersion,
            capturedRateSnapshot: true,
            capturedRateSnapshotSource: pricing!.source,
          },
        });
        releaseReservationIfOpen(job.id, "Settled from ElevenLabs-reported usage");
      }
      advanceProviderTaskCost(job.id, 1, 1, {
        state: "terminal",
        providerTaskId: r.requestId ?? undefined,
        reportedUsage: {
          characters: submittedCharacters,
          credits: charged?.credits ?? null,
          characterCostHeader: r.characterCost,
          source: charged ? "history" : r.characterCost != null ? "character-cost header" : "script estimate",
          listCostMicroUsd: listMicroUsd,
          rateVersion: settlement?.basis.rateVersion ?? null,
        },
        evidence: confirmed ? "usage" : settledList ? "request_estimate" : "unknown",
        calculatedMicroUsd: confirmed ? listMicroUsd! : undefined,
        reconciledAt: confirmed ? Date.now() : undefined,
      });
    });
  } catch (e) {
    // Do not overwrite recovery or another worker's state after lease expiry.
    ctx.extend();
    if (e instanceof WorkloadError) {
      // The complete response is on disk, so a later step can validate it without another TTS.
      if (job.status === "queued") patchJob(job.id, { status: "submitted" });
      throw e;
    }
    // A local failure after a successful provider response is never a rejection. Keep the
    // reservation and accepted attempt for read-only reconciliation, including without an ID.
    patchJob(job.id, { status: "failed", error: `${operation} accepted, but local processing failed: ${(e as Error).message}. Reconcile before retrying.`, completedAt: Date.now() });
  }
}
