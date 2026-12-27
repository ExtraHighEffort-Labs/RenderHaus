import { redact } from "../log.js";
import type { ProviderId } from "../secrets.js";

export class ProviderError extends Error {
  constructor(
    public provider: ProviderId | string,
    public httpStatus: number,
    public code: string,
    message: string,
    public retryable: boolean,
    public retryAfter: string | null = null,
  ) {
    super(redact(message));
  }
}

/** Transient errors for operations that cannot create provider-side work. */
export function isRetryableProviderReadError(e: unknown): boolean {
  return (e instanceof ProviderError && e.retryable) || e instanceof TypeError ||
    (e instanceof Error && e.name === "TimeoutError");
}

export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** Retry transient failures (network, 429, 5xx) with backoff; never retry 4xx business errors. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 1500, readOnly = false): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const retryable = readOnly ? isRetryableProviderReadError(e) :
        e instanceof ProviderError ? e.retryable : e instanceof TypeError; // fetch network errors are TypeErrors
      if (!retryable || i === attempts - 1) throw e;
      let delay = baseMs * 2 ** i;
      if (readOnly && e instanceof ProviderError && e.retryAfter) {
        delay = Math.max(delay, retryAfterMs(e.retryAfter));
      }
      if (readOnly) delay += Math.random() * Math.min(1000, delay * 0.25);
      // Leave long waits to the worker scheduler rather than holding a worker slot.
      if (delay > 120_000) throw e;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw last;
}

/** Timeouts are safe to retry only when the request cannot create provider-side work. */
export function withReadRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 1500): Promise<T> {
  return withRetry(fn, attempts, baseMs, true);
}
