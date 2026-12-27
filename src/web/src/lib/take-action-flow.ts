// Reusable reviewed-quote flow for common paid take actions (reroll / 2K upgrade).
//
// Every action starts from the FREE estimate endpoint, shows the CURRENT quote (never the
// job's old creation estimate), requires an explicit confirmation, and submits the matching
// quoteId with one stable idempotency key. A 409 QUOTE_STALE fetches a fresh free quote and
// requires a SECOND explicit confirmation before any paid retry. Network-uncertain failures
// keep the key for a safe retry; an accepted response retires it so a distinct explicit action
// mint a new key. Cancelling/erroring before submit creates nothing.

export type TakeActionKind = "reroll" | "upscale";

export type ActionQuote = {
  quoteId: string;
  totalUsd: number;
  /** Current-rate estimate for this action (display/basis only). */
  estimate: {
    totalUsd: number;
    lines: { label: string; qty: number; unit: string; rate: number; usd: number }[];
    units?: { kind: string; value: number };
    notes?: string[];
    basis?: string;
  };
  /** Optional eligibility/route note from the free estimate (e.g. 2K final reroll is a create). */
  note?: string | null;
  warnings?: string[];
};

export type ConfirmRequest = {
  kind: TakeActionKind;
  jobId: string;
  quote: ActionQuote;
  /** True when this confirmation is the renewed review of a changed price. */
  stale: boolean;
  previousUsd: number | null;
  attempt: number;
};

export type TakeActionDeps = {
  fetchQuote: (kind: TakeActionKind, jobId: string) => Promise<ActionQuote>;
  submit: (kind: TakeActionKind, jobId: string, args: { quoteId: string; idempotencyKey: string }) => Promise<unknown>;
  confirm: (request: ConfirmRequest) => Promise<boolean>;
  mintKey: () => string;
  /**
   * Optional session-scoped key registry so an uncertain operation survives a drawer/card
   * unmount. The entry is removed on success or a definite rejection.
   */
  pendingKeys?: Map<string, string>;
};

const pendingId = (kind: TakeActionKind, jobId: string): string => `${kind}:${jobId}`;

/** Mutable per-hook operation ledger (one key per action/job until success). */
export type ActionLedger = { key: string | null; kind: TakeActionKind | null; jobId: string | null };

export type ActionResult =
  | { status: "submitted" }
  | { status: "cancelled" }
  | { status: "error"; message: string; retryable: boolean };

const MAX_STALE_REVIEWS = 3;

export function isQuoteStaleError(e: unknown): boolean {
  const err = e as { status?: number; body?: { code?: string } };
  return err?.status === 409 && String(err.body?.code ?? "").toUpperCase() === "QUOTE_STALE";
}

/** Timeout/network/uncertain-5xx outcomes must be retryable without losing the operation key. */
export function isUncertainError(e: unknown): boolean {
  const err = e as { status?: number; body?: { retryable?: boolean } };
  if (err?.status === 0) return true;
  if (typeof err?.status === "number" && err.status >= 500) return true;
  return err?.body?.retryable === true;
}

function messageOf(e: unknown, fallback: string): string {
  const message = (e as { message?: unknown })?.message;
  return typeof message === "string" && message.trim() ? message.trim() : fallback;
}

function keyFor(ledger: ActionLedger, kind: TakeActionKind, jobId: string): string | null {
  return ledger.key && ledger.kind === kind && ledger.jobId === jobId ? ledger.key : null;
}

/**
 * Run one explicit paid action. The caller owns the ledger ref; this helper never submits
 * without a just-confirmed current quote and never auto-retries a stale price.
 */
export async function runTakeAction(
  deps: TakeActionDeps,
  ledger: ActionLedger,
  kind: TakeActionKind,
  jobId: string,
): Promise<ActionResult> {
  let quote: ActionQuote;
  try {
    quote = await deps.fetchQuote(kind, jobId);
  } catch (e) {
    return { status: "error", message: messageOf(e, "The current price or eligibility could not be established."), retryable: false };
  }
  if (!quote || typeof quote.quoteId !== "string" || !quote.quoteId || !Number.isFinite(quote.totalUsd)) {
    return { status: "error", message: "The studio returned an invalid quote for this action.", retryable: false };
  }

  let previousUsd: number | null = null;
  let stale = false;
  for (let attempt = 0; attempt < MAX_STALE_REVIEWS; attempt++) {
    const accepted = await deps.confirm({ kind, jobId, quote, stale, previousUsd, attempt });
    if (!accepted) return { status: "cancelled" };

    // One key per logical action: retained across stale re-reviews and uncertain retries,
    // retired after an accepted response.
    let key = keyFor(ledger, kind, jobId);
    if (!key) key = deps.pendingKeys?.get(pendingId(kind, jobId)) ?? null;
    if (!key) {
      key = deps.mintKey();
      deps.pendingKeys?.set(pendingId(kind, jobId), key);
    }
    ledger.key = key;
    ledger.kind = kind;
    ledger.jobId = jobId;

    try {
      await deps.submit(kind, jobId, { quoteId: quote.quoteId, idempotencyKey: key });
      deps.pendingKeys?.delete(pendingId(kind, jobId));
      ledger.key = null;
      ledger.kind = null;
      ledger.jobId = null;
      return { status: "submitted" };
    } catch (e) {
      if (isQuoteStaleError(e)) {
        previousUsd = quote.totalUsd;
        stale = true;
        try {
          quote = await deps.fetchQuote(kind, jobId);
        } catch (freshError) {
          // The key stays: a later explicit retry is still the same operation.
          return { status: "error", message: messageOf(freshError, "The quote changed and the fresh price could not be loaded."), retryable: true };
        }
        continue; // require another explicit confirmation; never auto-submit
      }
      if (isUncertainError(e)) {
        // Keep the key: pressing the action again retries the SAME operation and cannot pay twice.
        return { status: "error", message: messageOf(e, "The submission outcome is unknown; retrying reuses the same operation key."), retryable: true };
      }
      // Definite rejection: this operation did not become a paid job; a new explicit action may
      // start a new operation.
      deps.pendingKeys?.delete(pendingId(kind, jobId));
      ledger.key = null;
      ledger.kind = null;
      ledger.jobId = null;
      return { status: "error", message: messageOf(e, "The action was rejected."), retryable: false };
    }
  }
  return { status: "error", message: "The price kept changing; review the fresh quote and try again.", retryable: true };
}
