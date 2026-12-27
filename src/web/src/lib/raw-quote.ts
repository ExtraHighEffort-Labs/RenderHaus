// I08 raw-lane quote flow (Generate/Recast): one reviewed price for exactly the current form,
// a stable operation key for network retries/double-clicks, and a 409 QUOTE_STALE path that
// fetches a FREE fresh estimate and requires an explicit "Accept updated price" review. Nothing
// here spends, chooses a resolution or changes a cap — it only tracks the reviewed quote.

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type CostEstimate, type ResolutionAdviceDto } from "./api";
import { operationKeyFor, type IdempotencyLedger } from "./template-form-state";

export type RawQuote = {
  quoteId: string;
  expiresAt: number;
  totalUsd: number;
  estimate: CostEstimate;
  warnings: string[];
};

/** Minimal response shape every raw/voice estimate route already returns. */
export type RawEstimateResponse = {
  estimate: CostEstimate;
  warnings?: string[];
  quote: { quoteId: string; expiresAt: number };
  resolutionAdvice?: ResolutionAdviceDto | null;
  resolution?: { creationResolution: "768P" | "2K"; target: "768P" | "2K"; explicitSelection: "preview768" | "direct2K" | null; assumedKeepRate: number | null } | null;
};

export function requestKeyOf(body: unknown): string | null {
  return body == null ? null : JSON.stringify(body);
}

export function rawQuoteFrom(estimate: RawEstimateResponse): RawQuote {
  return {
    quoteId: estimate.quote.quoteId,
    expiresAt: estimate.quote.expiresAt,
    totalUsd: estimate.estimate.totalUsd,
    estimate: estimate.estimate,
    warnings: estimate.warnings ?? [],
  };
}

export type RawQuoteFlow =
  | { phase: "idle"; notice: string | null }
  | { phase: "reviewed"; requestKey: string; quote: RawQuote; notice: null }
  | { phase: "stale"; requestKey: string; quote: RawQuote; previousUsd: number | null; reason: string };

export function rawRequestChanged(flow: RawQuoteFlow): RawQuoteFlow {
  return flow.phase === "reviewed" || flow.phase === "stale"
    ? { phase: "idle", notice: "Request changed — the previous quote is no longer valid." }
    : flow;
}

export function rawReviewed(flow: RawQuoteFlow, requestKey: string, quote: RawQuote): RawQuoteFlow {
  if (flow.phase !== "idle" && flow.requestKey === requestKey) {
    if (flow.quote.quoteId === quote.quoteId) return flow;
    if (flow.phase === "stale") {
      // A stale offer stays unaccepted even if it expires and is refreshed again.
      // Ignore an older in-flight estimate while the offered quote is still fresh.
      return rawQuoteExpired(flow.quote, Date.now())
        ? { ...flow, quote }
        : flow;
    }
    if (flow.quote.totalUsd !== quote.totalUsd) {
      return rawQuoteStale(flow, requestKey, quote, "The refreshed price changed.");
    }
  }
  return { phase: "reviewed", requestKey, quote, notice: null };
}

export const rawQuoteExpired = (quote: RawQuote, now: number): boolean => now >= quote.expiresAt;

/** Submission needs a reviewed, unexpired quote for exactly this request. */
export function rawSubmitReady(flow: RawQuoteFlow, requestKey: string, now: number): RawQuote | null {
  if (flow.phase !== "reviewed" || flow.requestKey !== requestKey) return null;
  return rawQuoteExpired(flow.quote, now) ? null : flow.quote;
}

/** A 409 carries (or a free re-estimate supplies) the fresh price; it is NOT submitted yet. */
export function rawQuoteStale(flow: RawQuoteFlow, requestKey: string, fresh: RawQuote, reason: string): RawQuoteFlow {
  const previousUsd = flow.phase === "reviewed" || flow.phase === "stale" ? flow.quote.totalUsd : null;
  return { phase: "stale", requestKey, quote: fresh, previousUsd, reason };
}

/** Explicit operator review of the updated price: this is the only way back to submission. */
export function rawAcceptFresh(flow: RawQuoteFlow): RawQuoteFlow {
  if (flow.phase !== "stale") return flow;
  return { phase: "reviewed", requestKey: flow.requestKey, quote: flow.quote, notice: null };
}

export function isRawQuoteStale(e: unknown): e is { status: number; body: { code?: string; message?: string } } {
  const err = e as { status?: number; body?: { code?: string; message?: string } };
  return err?.status === 409 && String(err.body?.code ?? "").toUpperCase() === "QUOTE_STALE";
}

export type RawSubmitOutcome = { ok: true; current: boolean } | { ok: false; message: string; stale?: boolean };

/** Retain uncertain operations even when the operator switches to another request. */
export function rawOperationFor(ledgers: Map<string, IdempotencyLedger>, key: string, mint: () => string): string {
  const op = operationKeyFor(ledgers.get(key) ?? null, key, mint);
  ledgers.set(key, op.ledger);
  return op.key;
}

/**
 * One submit attempt. The operation key is minted on the first click, reused verbatim for a
 * double-click/network retry, and retired only after admission. A 409 QUOTE_STALE is surfaced
 * as a fresh reviewed price (free) and never as a silent resubmit at the changed price.
 */
export function useRawQuoteSubmit<T extends RawEstimateResponse>(opts: {
  estimatePath: string;
  body: unknown;
  reviewed: RawQuote | null;
  onStale: (fresh: RawQuote, reason: string, isCurrent: () => boolean) => void;
  onStaleError?: (isCurrent: () => boolean) => void;
  submitJob: (input: { quoteId: string; idempotencyKey: string }) => Promise<unknown>;
}) {
  const ledgers = useRef(new Map<string, IdempotencyLedger>());
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const key = requestKeyOf(opts.body);
  const identity = useRef({ key, version: 0 });
  if (identity.current.key !== key) identity.current = { key, version: identity.current.version + 1 };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const submit = useCallback(async (): Promise<RawSubmitOutcome> => {
    if (busyRef.current) return { ok: false, message: "A submission is already in progress.", stale: true };
    if (!key || !opts.reviewed || rawQuoteExpired(opts.reviewed, Date.now())) {
      return { ok: false, message: "No reviewed quote for this request." };
    }
    const version = identity.current.version;
    const isCurrent = () => mounted.current && identity.current.version === version;
    busyRef.current = true;
    const operationKey = rawOperationFor(ledgers.current, key, () => crypto.randomUUID());
    setBusy(true);
    setNotice(null);
    try {
      await opts.submitJob({ quoteId: opts.reviewed.quoteId, idempotencyKey: operationKey });
      ledgers.current.delete(key);
      return { ok: true, current: isCurrent() };
    } catch (e) {
      if (!isCurrent()) return { ok: false, message: "Request changed.", stale: true };
      if (isRawQuoteStale(e)) {
        try {
          const fresh = await api<T>(opts.estimatePath, { body: opts.body });
          if (isCurrent()) opts.onStale(rawQuoteFrom(fresh), (e as { body?: { message?: string } }).body?.message ?? "The price changed; review the fresh estimate.", isCurrent);
        } catch {
          if (isCurrent()) {
            opts.onStaleError?.(isCurrent);
            setNotice("The quote changed and the fresh estimate could not be fetched. Refresh the estimate to try again.");
          }
        }
        return { ok: false, message: "Quote updated - review the fresh price.", stale: true };
      }
      const message = (e as Error).message || "The request was rejected.";
      setNotice(message);
      return { ok: false, message };
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [key, opts]);

  return { submit, busy, notice, setNotice, requestKey: key };
}

/** Small debounced estimate hook that also exposes the advice and the request key it priced. */
export function useRawEstimate<T extends RawEstimateResponse>(path: string, body: unknown, enabled: boolean, refreshKey = 0) {
  const key = requestKeyOf(body);
  const identity = useRef({ path, key, enabled, refreshKey, version: 0 });
  if (identity.current.path !== path || identity.current.key !== key || identity.current.enabled !== enabled || identity.current.refreshKey !== refreshKey) {
    identity.current = { path, key, enabled, refreshKey, version: identity.current.version + 1 };
  }
  const version = identity.current.version;
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean; key: string | null; version: number }>({
    data: null, error: null, loading: false, key: null, version: -1,
  });
  useEffect(() => {
    let active = true;
    if (!enabled || !key) {
      setState({ data: null, error: null, loading: false, key: null, version });
      return () => { active = false; };
    }
    setState({ data: null, error: null, loading: true, key: null, version });
    const timer = setTimeout(async () => {
      try {
        const data = await api<T>(path, { body });
        if (!active || identity.current.version !== version) return;
        setState({ data, error: null, loading: false, key, version });
      } catch (e) {
        if (!active || identity.current.version !== version) return;
        setState({ data: null, error: (e as Error).message, loading: false, key: null, version });
      }
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [path, key, enabled, refreshKey, version]);
  const isCurrent = () => identity.current.version === version;
  if (state.version !== version) return { data: null, error: null, loading: !!enabled && !!key, key: null, isCurrent };
  return { ...state, isCurrent };
}
