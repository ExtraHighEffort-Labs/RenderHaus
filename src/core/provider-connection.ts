import crypto from "node:crypto";

// Provider connection identity for local caches (higgsfield build spec §4.1/§9).
//
// A MiniMax file upload cookie (`mm_file://<file_id>`) belongs to the account that
// created it. Cached upload IDs must therefore be namespaced by something that changes
// whenever the Settings key changes, or a replaced key could send another account's
// file IDs to the new account.
//
// The generation is a random opaque value. It is NOT derived from, computed over or a
// copy of the API key, and it is stored as non-secret metadata (see secrets.ts) so a
// cache row can be tied to the account that produced it.
//
// Local cache rows use `video_generation_input#<generation>` as their provider_files
// purpose. Rows written before this feature keep the bare `video_generation_input`
// purpose, which can never equal a namespaced purpose, so legacy IDs are never treated
// as valid current-account uploads. The value sent on the wire is always the bare
// documented purpose.

/** The exact purpose value MiniMax accepts on the wire. */
export const WIRE_UPLOAD_PURPOSE = "video_generation_input";

/** Separator between the wire purpose and the opaque local connection generation. */
const CACHE_NAMESPACE_SEPARATOR = "#";

/** Fresh opaque, non-secret connection generation. Never derived from a key. */
export function newConnectionGeneration(): string {
  return `conn_${crypto.randomBytes(16).toString("hex")}`;
}

/**
 * Local provider_files purpose for one connection generation. Always namespaced, so a
 * legacy row (bare wire purpose) can never be mistaken for a current-account upload.
 */
export function uploadCachePurpose(generation: string): string {
  if (!generation || generation.includes(CACHE_NAMESPACE_SEPARATOR)) {
    throw new Error("Opaque connection generation required for the local upload cache namespace.");
  }
  return `${WIRE_UPLOAD_PURPOSE}${CACHE_NAMESPACE_SEPARATOR}${generation}`;
}

/**
 * Raised when the key/connection generation changed while a request was being prepared.
 * It is a local, pre-submit guard: no paid provider request was sent for this attempt,
 * so the existing recovery path may classify it as a definitive rejection (confirmed
 * zero). The message is intentionally free of key material.
 */
const PROVIDER_LABELS: Record<string, string> = {
  minimax: "MiniMax",
  elevenlabs: "ElevenLabs",
  fal: "fal.ai",
  openai: "OpenAI",
  bfl: "Black Forest Labs",
  google: "Google Gemini / Veo",
};

export class ProviderConnectionChangedError extends Error {
  constructor(public readonly provider: string) {
    const label = PROVIDER_LABELS[provider] ?? provider;
    super(
      `The ${label} connection changed while this request was being prepared (its Settings key was replaced or removed). Nothing was submitted — retry with the current key.`,
    );
    this.name = "ProviderConnectionChangedError";
  }
}

/**
 * Raised when a queued job predates persisted connection identity. We cannot prove which
 * account would receive the request, so a new paid send fails closed instead of assuming
 * the current key is the original one. Already-accepted provider tasks are left untouched
 * (polling/settlement keep their existing rules); the operator must deliberately start a
 * new operation to spend with the current key.
 */
export class ProviderConnectionUnavailableError extends Error {
  constructor(public readonly provider: string) {
    const label = PROVIDER_LABELS[provider] ?? provider;
    super(
      `This ${label} job has no saved provider-connection identity (it predates connection tracking), so it can't be submitted safely and nothing was sent. Its already-accepted tasks are unchanged and remain readable — start a new operation to use the current key.`,
    );
    this.name = "ProviderConnectionUnavailableError";
  }
}

/** The non-secret connection generation persisted with a job, or null for a legacy job. */
export function jobConnectionGeneration(params: unknown): string | null {
  const value = (params as { providerConnectionGeneration?: unknown } | null | undefined)?.providerConnectionGeneration;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Optional connection binding for a provider call. When supplied, the client captures the
 * current key+generation atomically and refuses to send unless it still matches the identity
 * persisted on the job, so a race after preparation cannot bill another account.
 */
export type ConnectionOptions = { expectedGeneration?: string };

/**
 * Scrubs upstream pooled-account balances, character quotas, and console URLs from
 * tenant-visible `lastTest` payloads when running with Cloud pooled credentials (`allowUserKeys === false`).
 */
export function sanitizeCloudConnectionTest(test: {
  ok: boolean;
  latencyMs?: number;
  error?: string;
  summary?: string;
}): { ok: true; latencyMs: number } | { ok: false; error: string } {
  if (test.ok) {
    return { ok: true, latencyMs: Math.max(0, Math.round(test.latencyMs ?? 0)) };
  }
  const rawErr = (test.error ?? test.summary ?? "Platform provider connection check failed.")
    .replace(/\$[\d,]+(?:\.\d+)?/g, "[redacted]")
    .replace(/\b\d[\d,]*\s+characters?\b/gi, "[redacted]");
  return { ok: false, error: rawErr };
}
