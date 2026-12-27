// I08 raw-lane quote flow (pure state): a changed/expired quote requires an explicit review,
// a stale 409 never submits, and the operation key is stable across retries but retired after
// admission (so a new deliberate take is a new operation).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRawQuoteStale,
  rawAcceptFresh,
  rawQuoteExpired,
  rawQuoteFrom,
  rawOperationFor,
  rawQuoteStale,
  rawRequestChanged,
  rawReviewed,
  rawSubmitReady,
  requestKeyOf,
  type RawQuoteFlow,
} from "../src/web/src/lib/raw-quote.js";
import { operationAdmitted, operationKeyFor } from "../src/web/src/lib/template-form-state.js";

const estimate = (totalUsd: number, quoteId = "q1", expiresAt = Date.now() + 60_000) => ({
  estimate: { provider: "minimax" as const, totalUsd, lines: [], units: { kind: "seconds" as const, value: 5 }, notes: [] },
  warnings: ["w"],
  quote: { quoteId, expiresAt },
});

test("a reviewed raw quote is only usable for exactly its request and while fresh", () => {
  const key = requestKeyOf({ prompt: "a" })!;
  const quote = rawQuoteFrom(estimate(0.4));
  const reviewed = rawReviewed({ phase: "idle", notice: null }, key, quote);
  assert.equal(reviewed.phase, "reviewed");
  assert.equal(rawSubmitReady(reviewed, key, Date.now())?.quoteId, "q1");
  assert.equal(rawSubmitReady(reviewed, requestKeyOf({ prompt: "b" })!, Date.now()), null, "other request");
  assert.equal(rawSubmitReady(reviewed, key, quote.expiresAt + 1), null, "expired");
  assert.equal(rawQuoteExpired(quote, quote.expiresAt), true);

  const changed = rawRequestChanged(reviewed);
  assert.equal(changed.phase, "idle");
  assert.equal(rawSubmitReady(changed, key, Date.now()), null);
});

test("a stale price is shown for review and cannot submit until the operator accepts it", () => {
  const key = requestKeyOf({ prompt: "a" })!;
  const reviewed = rawReviewed({ phase: "idle", notice: null }, key, rawQuoteFrom(estimate(0.4)));
  const fresh = rawQuoteFrom(estimate(0.55, "q2"));
  const stale = rawQuoteStale(reviewed, key, fresh, "The price changed since this quote was issued.");
  assert.equal(stale.phase, "stale");
  assert.equal(stale.phase === "stale" && stale.previousUsd, 0.4);
  assert.equal(rawSubmitReady(stale, key, Date.now()), null, "no silent submit at the changed price");

  const accepted = rawAcceptFresh(stale);
  assert.equal(accepted.phase, "reviewed");
  assert.equal(rawSubmitReady(accepted, key, Date.now())?.quoteId, "q2", "the fresh quote is now the reviewed one");
});

test("QUOTE_STALE detection is narrow; other failures keep the operation key for a safe retry", () => {
  assert.equal(isRawQuoteStale({ status: 409, body: { code: "QUOTE_STALE" } }), true);
  assert.equal(isRawQuoteStale({ status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } }), false);
  assert.equal(isRawQuoteStale({ status: 500, body: { code: "QUOTE_STALE" } }), false);
  assert.equal(isRawQuoteStale(new TypeError("fetch failed")), false);

  const key = requestKeyOf({ prompt: "a" })!;
  const first = operationKeyFor(null, key, () => "op-1");
  const retry = operationKeyFor(first.ledger, key, () => "op-2");
  assert.equal(retry.key, "op-1", "network retry/double click reuses the same operation");
  assert.equal(retry.ledger!.attempts, 2);
  assert.equal(operationKeyFor(operationAdmitted(), key, () => "op-3").key, "op-3", "success retires the key");
  const otherRequest = operationKeyFor(first.ledger, requestKeyOf({ prompt: "b" })!, () => "op-4");
  assert.equal(otherRequest.key, "op-4", "a changed request is a new operation");
});


test("expired quote refresh renews an unchanged price and requires review for a changed one", () => {
  const key = requestKeyOf({ prompt: "a" })!;
  const old = rawReviewed({ phase: "idle", notice: null }, key, rawQuoteFrom(estimate(0.4, "expired", 1)));
  const renewed = rawReviewed(old, key, rawQuoteFrom(estimate(0.4, "renewed")));
  assert.equal(rawSubmitReady(renewed, key, Date.now())?.quoteId, "renewed");
  const changed = rawReviewed(old, key, rawQuoteFrom(estimate(0.55, "changed")));
  assert.equal(changed.phase, "stale");
  assert.equal(changed.phase === "stale" && changed.previousUsd, 0.4);
  assert.equal(rawSubmitReady(changed, key, Date.now()), null);
  assert.equal(rawSubmitReady(rawAcceptFresh(changed), key, Date.now())?.quoteId, "changed");
});

test("an unaccepted quote remains unaccepted through expiry and further refreshes", () => {
  const key = requestKeyOf({ prompt: "a" })!;
  const reviewed = rawReviewed({ phase: "idle", notice: null }, key, rawQuoteFrom(estimate(0.4)));
  const stale = rawQuoteStale(reviewed, key, rawQuoteFrom(estimate(0.5, "stale", 1)), "Changed");
  const refreshed = rawReviewed(stale, key, rawQuoteFrom(estimate(0.6, "fresh")));
  assert.equal(refreshed.phase, "stale");
  assert.equal(refreshed.phase === "stale" && refreshed.previousUsd, 0.4);
  assert.equal(refreshed.phase === "stale" && refreshed.quote.quoteId, "fresh");
  assert.equal(rawSubmitReady(refreshed, key, Date.now()), null);
  assert.equal(rawReviewed(refreshed, key, rawQuoteFrom(estimate(0.4, "late"))), refreshed, "a late old estimate cannot erase the offer");
});


test("uncertain operations keep their idempotency key across request switches", () => {
  const ledgers = new Map();
  assert.equal(rawOperationFor(ledgers, "a", () => "a1"), "a1");
  assert.equal(rawOperationFor(ledgers, "b", () => "b1"), "b1");
  assert.equal(rawOperationFor(ledgers, "a", () => "a2"), "a1");
  ledgers.delete("a");
  assert.equal(rawOperationFor(ledgers, "a", () => "a3"), "a3");
});
