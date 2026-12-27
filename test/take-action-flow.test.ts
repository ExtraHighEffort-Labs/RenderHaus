// Common paid take actions must use the fresh free quote, submit its quoteId with a stable
// idempotency key, and require a second explicit review when the price goes stale.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isQuoteStaleError, isUncertainError, runTakeAction, type ActionLedger, type ActionQuote, type ConfirmRequest, type TakeActionDeps } from "../src/web/src/lib/take-action-flow.js";

const quote = (id: string, totalUsd: number): ActionQuote => ({
  quoteId: id,
  totalUsd,
  estimate: {
    totalUsd,
    lines: [{ label: "Output video", qty: 5, unit: "s", rate: 0.08, usd: 0.4 }],
    units: { kind: "seconds", value: 5 },
    notes: [],
  },
  note: null,
});

const ledger = (): ActionLedger => ({ key: null, kind: null, jobId: null });

function deps(over: Partial<TakeActionDeps> & { quotes?: ActionQuote[]; confirms?: boolean[] } = {}) {
  const submits: { kind: string; jobId: string; quoteId: string; idempotencyKey: string }[] = [];
  const confirmations: ConfirmRequest[] = [];
  const quoteQueue = [...(over.quotes ?? [quote("q1", 0.88)])];
  const confirmationsQueue = [...(over.confirms ?? [true])];
  let minted = 0;
  const d: TakeActionDeps = {
    fetchQuote: async () => quoteQueue.shift() ?? quote("q-fallback", 0.88),
    submit: async (kind, jobId, args) => {
      submits.push({ kind, jobId, ...args });
      return { ok: true };
    },
    confirm: async (req) => {
      confirmations.push(req);
      const next = confirmationsQueue.shift();
      return next == null ? true : next;
    },
    mintKey: () => `key-${++minted}`,
    ...over,
  };
  return { d, submits, confirmations, mintedCount: () => minted };
}

test("uses the CURRENT free quote (not the old job estimate) and submits quoteId + key for both actions", async () => {
  for (const kind of ["reroll", "upscale"] as const) {
    const { d, submits, confirmations } = deps({ quotes: [quote("q-current", 0.88)] });
    const result = await runTakeAction(d, ledger(), kind, "h3_job1");
    assert.equal(result.status, "submitted");
    assert.equal(submits.length, 1);
    assert.equal(submits[0].kind, kind);
    assert.equal(submits[0].quoteId, "q-current", "the current free quote is submitted");
    assert.match(submits[0].idempotencyKey, /^key-\d+$/);
    assert.equal(confirmations[0].quote.totalUsd, 0.88, "the confirmation shows the current quote amount");
  }
});

test("cancelling the review submits nothing and creates no key", async () => {
  const { d, submits } = deps({ confirms: [false] });
  const result = await runTakeAction(d, ledger(), "reroll", "h3_job1");
  assert.equal(result.status, "cancelled");
  assert.equal(submits.length, 0);
});

test("missing eligibility/inputs is visible and makes no paid request", async () => {
  const { d, submits } = deps({
    fetchQuote: async () => {
      throw new Error("2K regeneration unavailable for this source: source is not eligible");
    },
  });
  const result = await runTakeAction(d, ledger(), "upscale", "h3_job1");
  assert.equal(result.status, "error");
  assert.match(result.status === "error" ? result.message : "", /not eligible/);
  assert.equal(submits.length, 0);
});

test("QUOTE_STALE requires a second explicit review with the fresh price; a cancelled review makes no extra paid request", async () => {
  const { d, submits, confirmations } = deps({
    quotes: [quote("q1", 0.88), quote("q2", 1.1)],
    confirms: [true, false],
  });
  d.submit = async (kind, jobId, args) => {
    submits.push({ kind, jobId, ...args });
    throw Object.assign(new Error("The price or billable quantities changed."), { status: 409, body: { code: "QUOTE_STALE" } });
  };
  const result = await runTakeAction(d, ledger(), "reroll", "h3_job1");
  assert.equal(result.status, "cancelled");
  assert.equal(submits.length, 1, "only the originally reviewed attempt was sent");
  assert.equal(confirmations.length, 2, "a second confirmation was required");
  assert.equal(confirmations[0].stale, false);
  assert.equal(confirmations[1].stale, true);
  assert.equal(confirmations[1].previousUsd, 0.88);
  assert.equal(confirmations[1].quote.quoteId, "q2", "the renewed review shows the fresh quote");
});

test("accepting the renewed review retries the same operation with the fresh quoteId and the same key", async () => {
  const { d, submits, confirmations } = deps({
    quotes: [quote("q1", 0.88), quote("q2", 1.1)],
    confirms: [true, true],
  });
  let calls = 0;
  d.submit = async (kind, jobId, args) => {
    submits.push({ kind, jobId, ...args });
    calls++;
    if (calls === 1) throw Object.assign(new Error("stale"), { status: 409, body: { code: "QUOTE_STALE" } });
    return { ok: true };
  };
  const result = await runTakeAction(d, ledger(), "upscale", "h3_job1");
  assert.equal(result.status, "submitted");
  assert.equal(submits.length, 2);
  assert.equal(submits[1].quoteId, "q2");
  assert.equal(submits[0].idempotencyKey, submits[1].idempotencyKey, "same logical operation key");
  assert.equal(confirmations.length, 2);
});

test("an uncertain retry keeps the key; success retires it so a distinct action mints a new one", async () => {
  const { d, submits } = deps({ quotes: [quote("q1", 0.4), quote("q2", 0.4), quote("q3", 0.4)], confirms: [true, true, true] });
  let calls = 0;
  d.submit = async (kind, jobId, args) => {
    submits.push({ kind, jobId, ...args });
    calls++;
    if (calls === 1) throw Object.assign(new TypeError("fetch failed"), { status: 0, body: { retryable: true } });
    return { ok: true };
  };
  const l = ledger();
  const first = await runTakeAction(d, l, "reroll", "h3_job1");
  assert.equal(first.status, "error");
  assert.equal(first.status === "error" && first.retryable, true);
  assert.equal(l.key, "key-1", "key retained after an uncertain outcome");

  const retry = await runTakeAction(d, l, "reroll", "h3_job1");
  assert.equal(retry.status, "submitted");
  assert.equal(submits[1].idempotencyKey, "key-1", "retry reuses the same operation");
  assert.equal(l.key, null, "success retires the key");

  const next = await runTakeAction(d, l, "reroll", "h3_job1");
  assert.equal(next.status, "submitted");
  assert.equal(submits[2].idempotencyKey, "key-2", "a distinct explicit action mints a new key");
});

test("a session key registry keeps an uncertain operation across a remount, then clears on success", async () => {
  const pendingKeys = new Map<string, string>();
  const { d, submits } = deps({
    quotes: [quote("q1", 0.4), quote("q2", 0.4), quote("q3", 0.4)],
    confirms: [true, true, true],
    pendingKeys,
  });
  let calls = 0;
  d.submit = async (kind, jobId, args) => {
    submits.push({ kind, jobId, ...args });
    calls++;
    if (calls === 1) throw Object.assign(new TypeError("fetch failed"), { status: 0, body: { retryable: true } });
    return { ok: true };
  };
  const first = await runTakeAction(d, ledger(), "reroll", "h3_job1");
  assert.equal(first.status, "error");
  assert.equal(pendingKeys.get("reroll:h3_job1"), "key-1", "uncertain key survives a component unmount");

  // Simulated remount: a brand-new ledger instance, same session registry.
  const retry = await runTakeAction(d, ledger(), "reroll", "h3_job1");
  assert.equal(retry.status, "submitted");
  assert.equal(submits[1].idempotencyKey, "key-1", "retry after remount reuses the operation");
  assert.equal(pendingKeys.has("reroll:h3_job1"), false, "success removes the session entry");

  const next = await runTakeAction(d, ledger(), "reroll", "h3_job1");
  assert.equal(next.status, "submitted");
  assert.equal(submits[2].idempotencyKey, "key-2", "a distinct explicit action after success is a new operation");
});

test("a definite rejection clears the key; distinct jobs never share keys; stale errors are narrow", async () => {
  const { d, submits } = deps({ quotes: [quote("q1", 0.4), quote("q2", 0.4), quote("q3", 0.4)], confirms: [true, true, true] });
  let calls = 0;
  d.submit = async (kind, jobId, args) => {
    submits.push({ kind, jobId, ...args });
    calls++;
    if (calls === 1) throw Object.assign(new Error("rejected"), { status: 400, body: { code: "invalid" } });
  };
  const l = ledger();
  const rejected = await runTakeAction(d, l, "reroll", "h3_a");
  assert.equal(rejected.status, "error");
  assert.equal(l.key, null, "definite rejection does not hold an operation key");

  await runTakeAction(d, l, "reroll", "h3_a");
  const keyA = submits.at(-1)!.idempotencyKey;
  await runTakeAction(d, l, "reroll", "h3_b");
  assert.notEqual(submits.at(-1)!.idempotencyKey, keyA, "a different job is a different operation");

  assert.equal(isQuoteStaleError({ status: 409, body: { code: "QUOTE_STALE" } }), true);
  assert.equal(isQuoteStaleError({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } }), false);
  assert.equal(isQuoteStaleError({ status: 500, body: { code: "QUOTE_STALE" } }), false);
  assert.equal(isUncertainError({ status: 0 }), true);
  assert.equal(isUncertainError({ status: 503 }), true);
  assert.equal(isUncertainError({ status: 409, body: { retryable: true } }), true);
  assert.equal(isUncertainError({ status: 400 }), false);
});
