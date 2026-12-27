import { captureConnection, currentConnectionGeneration, MissingKeyError, requireKey } from "../secrets.js";
import { ProviderConnectionChangedError, type ConnectionOptions } from "../provider-connection.js";
import { ProviderError, withReadRetry } from "./errors.js";
import { countThrottle, downloadLimiter } from "../workload.js";
import type { VoiceAlignment } from "../../shared/caption-contracts.js";

// ElevenLabs client built against elevenlabs.io/docs (see docs/providers/elevenlabs.md):
//   GET  /v1/user/subscription        key check + quota (tier, character_count/limit, reset)
//   GET  /v2/voices                   paginated voice library (premade + cloned + generated + professional)
//   GET  /v1/models                   model ids, per-request limits, cost multipliers
//   POST /v1/text-to-speech/{voice}   binary audio; `character-cost` response header

const BASE = "https://api.elevenlabs.io";

export type ModelTier = "fast" | "quality";
// §4.4 offline file-rendering REST preferences: quality -> eleven_v4 (flagship), fast ->
// eleven_flash_v2_5. eleven_v4_turbo is documented for the Text-to-Dialogue websocket, so it
// is NEVER auto-selected for a REST call from model-list presence; an explicitly requested
// model id still wins and historical job records keep their model.
export const TIER_MODELS: Record<ModelTier, string> = { fast: "eleven_flash_v2_5", quality: "eleven_v4" };
// Used only if the account's /v1/models list lacks the tier's preferred model; the actual
// fallback is reported visibly by the caller (voice planner warnings/job warnings).
export const TIER_FALLBACKS: Record<ModelTier, string[]> = {
  fast: ["eleven_flash_v2"],
  quality: ["eleven_multilingual_v2", "eleven_v3"],
};

export type ElVoice = {
  voice_id: string;
  name: string;
  category?: string;
  description?: string | null;
  labels?: Record<string, string>;
  preview_url?: string | null;
};

export type ElModel = {
  model_id: string;
  name?: string;
  can_do_text_to_speech?: boolean;
  maximum_text_length_per_request?: number;
  model_rates?: { character_cost_multiplier?: number; cost_discount_multiplier?: number };
  languages?: { language_id: string; name: string }[];
};

export type ElSubscription = {
  tier: string;
  status: string;
  character_count: number;
  character_limit: number;
  next_character_count_reset_unix?: number | null;
  can_extend_character_limit?: boolean;
  currency?: string | null;
};

async function call(pathname: string, init: RequestInit & { key?: string } = {}): Promise<Response> {
  const key = init.key ?? requireKey("elevenlabs");
  const headers = new Headers(init.headers);
  headers.set("xi-api-key", key);
  if (init.body) headers.set("Content-Type", "application/json");
  const res = await fetch(BASE + pathname, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(120_000) });
  if (!res.ok) {
    const text = await res.text();
    let detail: any = null;
    try {
      detail = JSON.parse(text)?.detail;
    } catch {
      /* not JSON */
    }
    // Standard envelope {detail:{type,code,message}}; 422 uses {detail:[{loc,msg,type}]}.
    const code = Array.isArray(detail) ? "validation_error" : detail?.code ?? detail?.status ?? `http_${res.status}`;
    const msg = Array.isArray(detail)
      ? detail.map((d: any) => `${(d.loc ?? []).join(".")}: ${d.msg}`).join("; ")
      : detail?.message ?? (typeof detail === "string" ? detail : text.slice(0, 300) || res.statusText);
    if (res.status === 429) {
      const type = init.method === "POST" ? "tts" :
        pathname.startsWith("/v1/history") && pathname.endsWith("/audio") ? "history_audio" :
        pathname.startsWith("/v1/history") ? "history" :
        pathname.startsWith("/v2/voices") ? "voices" :
        pathname.startsWith("/v1/models") ? "models" : "subscription";
      countThrottle("elevenlabs", type);
    }
    throw new ProviderError("elevenlabs", res.status, String(code), `ElevenLabs ${res.status} ${code}: ${msg}`, res.status === 429 || res.status >= 500, res.headers.get("retry-after"));
  }
  return res;
}

export async function getSubscription(key?: string): Promise<ElSubscription> {
  const res = await withReadRetry(() => call("/v1/user/subscription", { key }), 2);
  return (await res.json()) as ElSubscription;
}

/** Key check: subscription (quota) when the key may read it, else a 1-voice list as proof of auth. */
export async function testKey(key: string): Promise<{ subscription: ElSubscription | null; note?: string }> {
  try {
    return { subscription: await getSubscription(key) };
  } catch (e) {
    if (e instanceof ProviderError && e.httpStatus === 403) {
      await call("/v2/voices?page_size=1", { key });
      return { subscription: null, note: "Key is valid but not allowed to read subscription/quota (restricted key)." };
    }
    throw e;
  }
}

export async function listVoices(): Promise<ElVoice[]> {
  const out: ElVoice[] = [];
  let token: string | null = null;
  for (let page = 0; page < 50; page++) {
    const q = new URLSearchParams({ page_size: "100", include_total_count: "false" });
    if (token) q.set("next_page_token", token);
    const res = await withReadRetry(() => call(`/v2/voices?${q}`));
    const j = (await res.json()) as { voices: ElVoice[]; has_more: boolean; next_page_token?: string | null };
    out.push(...j.voices);
    if (!j.has_more || !j.next_page_token) break;
    token = j.next_page_token;
  }
  return out;
}

export async function listModels(): Promise<ElModel[]> {
  const res = await withReadRetry(() => call("/v1/models"));
  return (await res.json()) as ElModel[];
}

export type TtsResult = {
  audio: Buffer;
  alignment: VoiceAlignment | null;
  characterCost: number | null;
  requestId: string | null;
  contentType: string | null;
};

export function parseVoiceAlignment(raw: unknown): VoiceAlignment | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const chars = r.characters;
  const starts = r.character_start_times_seconds ?? r.characterStartTimesSeconds;
  const ends = r.character_end_times_seconds ?? r.characterEndTimesSeconds;
  if (!Array.isArray(chars) || !Array.isArray(starts) || !Array.isArray(ends)) return null;
  if (!chars.length || chars.length !== starts.length || chars.length !== ends.length) return null;
  const characters: string[] = [];
  const characterStartTimesSeconds: number[] = [];
  const characterEndTimesSeconds: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const s = Number(starts[i]);
    const e = Number(ends[i]);
    if (typeof ch !== "string" || !Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e < s) return null;
    characters.push(ch);
    characterStartTimesSeconds.push(s);
    characterEndTimesSeconds.push(e);
  }
  return { characters, characterStartTimesSeconds, characterEndTimesSeconds };
}

/** A successful TTS response was received, but its audio could not be read locally.
 * The request may have been billed and must be reconciled rather than retried. */
export class TtsResponseBodyError extends Error {
  constructor(
    public readonly requestId: string | null,
    public readonly characterCost: number | null,
    public readonly contentType: string | null,
  ) {
    super("ElevenLabs accepted the TTS request, but its response body could not be read");
    this.name = "TtsResponseBodyError";
  }
}

// A paid submission is sent once. Generic 429 responses do not establish non-acceptance.
// https://elevenlabs.io/docs/eleven-api/resources/errors
export async function tts(voiceId: string, body: { text: string; model_id: string; voice_settings?: Record<string, number | boolean>; seed?: number }, opts: ConnectionOptions = {}): Promise<TtsResult> {
  return paidAudio(`/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps`, body, opts);
}

export async function soundEffect(body: { text: string; duration_seconds: number; model_id: string }, opts: ConnectionOptions): Promise<TtsResult> {
  return paidAudio("/v1/sound-generation", body, opts);
}

async function paidAudio(endpoint: string, body: object, opts: ConnectionOptions): Promise<TtsResult> {
  // Bind the one request to the job's persisted connection identity.
  const connection = captureConnection("elevenlabs");
  if (!connection) throw new MissingKeyError("elevenlabs");
  if (opts.expectedGeneration && connection.generation !== opts.expectedGeneration) {
    throw new ProviderConnectionChangedError("elevenlabs");
  }
  const encoded = JSON.stringify(body);
  const assertCurrent = () => {
    if (currentConnectionGeneration("elevenlabs") !== connection.generation) {
      throw new ProviderConnectionChangedError("elevenlabs");
    }
  };
  assertCurrent();
  const res = await call(endpoint + "?output_format=mp3_44100_128", {
    method: "POST",
    body: encoded,
    key: connection.key,
    headers: { Accept: "application/json, audio/mpeg" },
  });
  const cc = res.headers.get("character-cost");
  const characterCost = cc != null && cc !== "" && Number.isFinite(Number(cc)) ? Number(cc) : null;
  const requestId = res.headers.get("request-id");
  const contentType = res.headers.get("content-type");
  let audio: Buffer;
  let alignment: VoiceAlignment | null = null;
  try {
    const rawBytes = Buffer.from(await res.arrayBuffer());
    if ((contentType ?? "").toLowerCase().includes("application/json")) {
      const parsed = JSON.parse(rawBytes.toString("utf8")) as {
        audio_base64?: unknown;
        alignment?: unknown;
        normalized_alignment?: unknown;
      };
      if (typeof parsed?.audio_base64 !== "string" || !parsed.audio_base64.length) {
        throw new Error("missing audio_base64");
      }
      audio = Buffer.from(parsed.audio_base64, "base64");
      alignment = parseVoiceAlignment(parsed.alignment) ?? parseVoiceAlignment(parsed.normalized_alignment);
    } else {
      audio = rawBytes;
    }
  } catch {
    throw new TtsResponseBodyError(requestId, characterCost, contentType);
  }
  return {
    audio,
    alignment,
    characterCost,
    requestId,
    contentType,
  };
}

export type ElHistoryItem = {
  history_item_id: string;
  request_id?: string | null;
  date_unix: number;
  character_count_change_from: number;
  character_count_change_to: number;
  voice_id?: string | null;
  model_id?: string | null;
  /** Documented by GET /v1/history and GET /v1/history/{id}; used for read-only content verification. */
  text?: string | null;
  settings?: Record<string, unknown> | null;
  source?: string | null;
  content_type?: string | null;
  voice_name?: string | null;
};

export type ElHistoryList = {
  history: ElHistoryItem[];
  has_more: boolean;
  last_history_item_id?: string | null;
  scanned_until?: number | null;
};

export type ElHistoryQuery = {
  pageSize?: number;
  startAfterHistoryItemId?: string | null;
  voiceId?: string | null;
  modelId?: string | null;
  dateAfterUnix?: number | null;
  dateBeforeUnix?: number | null;
  source?: "TTS" | "STS" | "Flows" | null;
};

/**
 * Documented read-only history list (GET /v1/history, elevenlabs.io/docs/api-reference/history/list).
 * Reconciliation uses one request per bounded page and never retries a paid request; attempts is
 * the caller's bounded read retry count (default 1).
 */
export async function listHistory(q: ElHistoryQuery = {}, attempts = 1): Promise<ElHistoryList> {
  const params = new URLSearchParams();
  params.set("page_size", String(Math.max(1, Math.min(100, Math.round(q.pageSize ?? 100)))));
  if (q.startAfterHistoryItemId) params.set("start_after_history_item_id", q.startAfterHistoryItemId);
  if (q.voiceId) params.set("voice_id", q.voiceId);
  if (q.modelId) {
    params.set("model_id", q.modelId);
    // The documented model_id filter requires an explicit source.
    params.set("source", q.source ?? "TTS");
  } else if (q.source) {
    params.set("source", q.source);
  }
  if (q.dateAfterUnix != null) params.set("date_after_unix", String(Math.floor(q.dateAfterUnix)));
  if (q.dateBeforeUnix != null) params.set("date_before_unix", String(Math.ceil(q.dateBeforeUnix)));
  const res = await withReadRetry(() => call(`/v1/history?${params}`), attempts);
  return (await res.json()) as ElHistoryList;
}

/** Documented single history-item read (GET /v1/history/{history_item_id}). */
export async function getHistoryItem(historyItemId: string, attempts = 1): Promise<ElHistoryItem> {
  const res = await withReadRetry(() => call(`/v1/history/${encodeURIComponent(historyItemId)}`), attempts);
  return (await res.json()) as ElHistoryItem;
}

/**
 * Read-only audio recovery for an already-accepted history item
 * (GET /v1/history/{history_item_id}/audio). This never calls text-to-speech and cannot
 * create a new paid request.
 */
export async function getHistoryAudio(historyItemId: string, attempts = 1): Promise<{ audio: Buffer; contentType: string | null }> {
  return downloadLimiter.run(async () => {
    const res = await withReadRetry(
      () => call(`/v1/history/${encodeURIComponent(historyItemId)}/audio`, { headers: { Accept: "audio/mpeg" }, signal: AbortSignal.timeout(300_000) }),
      attempts,
    );
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") };
  }, { timeoutMs: 300_000 });
}

/**
 * Credits actually charged for one TTS request: the matching history item's
 * character_count_change_to - character_count_change_from (GET /v1/history, matched on request_id).
 * The raw provider counters are returned too so settlement can preserve them verbatim (they are
 * reported consumption, not raw submitted characters).
 */
export async function chargedCredits(
  requestId: string,
  voiceId: string,
): Promise<{ credits: number; historyItemId: string; changeFrom: number; changeTo: number; raw: ElHistoryItem } | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
    const j = await listHistory({ pageSize: 20, voiceId, source: "TTS" }, 3);
    const item = j.history.find((h) => h.request_id === requestId);
    if (item) {
      if (typeof item.character_count_change_from !== "number" || !Number.isSafeInteger(item.character_count_change_from) || item.character_count_change_from < 0 ||
          typeof item.character_count_change_to !== "number" || !Number.isSafeInteger(item.character_count_change_to) ||
          item.character_count_change_to < item.character_count_change_from ||
          !Number.isSafeInteger(item.character_count_change_to - item.character_count_change_from)) {
        return null;
      }
      return {
        credits: item.character_count_change_to - item.character_count_change_from,
        historyItemId: item.history_item_id,
        changeFrom: item.character_count_change_from,
        changeTo: item.character_count_change_to,
        raw: item,
      };
    }
  }
  return null;
}
