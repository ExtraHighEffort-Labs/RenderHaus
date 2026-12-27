import { test } from "node:test";
import assert from "node:assert/strict";
import { rawAcceptFresh, rawQuoteFrom, rawQuoteStale, rawReviewed, rawSubmitReady, requestKeyOf } from "../src/web/src/lib/raw-quote.js";

const quote = (id: string, totalUsd: number, expiresAt: number) => rawQuoteFrom({
  estimate: { provider: "elevenlabs", totalUsd, lines: [], units: { kind: "characters", value: 6 }, notes: [] },
  quote: { quoteId: id, expiresAt },
});

test("voice price applies only to the exact raw script, voice and model and expires", () => {
  const request = { text: " Hi 😀 ", voiceId: "voice-1", modelTier: "fast" };
  const key = requestKeyOf(request)!;
  const flow = rawReviewed({ phase: "idle", notice: null }, key, quote("v1", 0.01, 100));
  assert.equal(rawSubmitReady(flow, key, 99)?.quoteId, "v1");
  for (const changed of [
    { ...request, text: request.text.trim() },
    { ...request, text: " Hi 😃 " },
    { ...request, voiceId: "voice-2" },
    { ...request, modelTier: "quality" },
  ]) assert.equal(rawSubmitReady(flow, requestKeyOf(changed)!, 99), null);
  assert.equal(rawSubmitReady(flow, key, 100), null);
});

test("voice stale price needs explicit acceptance before it can authorize a paid submit", () => {
  const key = requestKeyOf({ text: "test", voiceId: "voice-1", modelTier: "quality" })!;
  const reviewed = rawReviewed({ phase: "idle", notice: null }, key, quote("v1", 0.01, 100));
  const stale = rawQuoteStale(reviewed, key, quote("v2", 0.02, 200), "Price changed");
  assert.equal(rawSubmitReady(stale, key, 50), null);
  assert.equal(rawSubmitReady(rawAcceptFresh(stale), key, 50)?.quoteId, "v2");
  assert.equal(rawSubmitReady(rawAcceptFresh(stale), key, 200), null);
});
