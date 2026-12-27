import { z } from "zod";
import { admitSubmission, replaySubmissionOperation } from "./admission.js";
import { assertKeysReady, estimateVoice, submitVoice, type Meta } from "./services.js";
import { publicJob } from "./jobs.js";
import { kickRunner } from "./runner.js";
import { createJobQuote } from "./provenance.js";
import type { CostEstimate } from "./cost.js";
import { manifestSha256, semanticSha256, type SubmissionManifest } from "./submission-manifest.js";
import { voiceRequest } from "../shared/production.js";
import { readDocument } from "./productions.js";
import { PlanError } from "./h3plan.js";

const modelId = "eleven_text_to_sound_v2";
// https://elevenlabs.io/pricing/api — $0.12 per minute. Fixed duration only.
const rateSnapshot = {
  version: "elevenlabs-sound-2026-12-26", provider: "elevenlabs", checkedAtIsoDate: "2026-12-26",
  sourceUrl: "https://elevenlabs.io/pricing/api", perSecondMicroUsdByModel: { [modelId]: 2000 },
};
export const audioSchema = z.strictObject({
  step: z.enum(["estimate", "submit"]), id: z.string().min(1), revision: z.number().int().positive(),
  effect: z.strictObject({ text: z.string().trim().min(1).max(450), seconds: z.number().min(0.5).max(30).multipleOf(0.1) }).optional(),
  quoteId: z.string().trim().min(1).optional(), idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export async function productionAudio(raw: unknown, source: Meta["source"]) {
  const a = audioSchema.parse(raw);
  const p = readDocument("production", a.id, a.revision).value;
  if (a.step === "submit" && (!a.quoteId || !a.idempotencyKey))
    throw new PlanError("Review a fresh quote and provide its ID and a unique idempotency key.");
  const opts = { quoteId: a.quoteId, idempotencyKey: a.idempotencyKey };
  if (!a.effect) {
    const input = voiceRequest(p);
    if (!input.text.trim() || !input.voiceId) throw new PlanError("Set the brand voice and narration script first.");
    if (a.step === "estimate") return estimateVoice(input);
    return { job: publicJob(await submitVoice(input, { source, label: p.name + " narration" }, opts)) };
  }
  const { text, seconds } = a.effect;
  const params = { text, seconds, modelId };
  const manifest: SubmissionManifest = {
    manifestVersion: 1, compiler: { version: "production-sfx-1", motionPreset: null },
    provider: "elevenlabs", model: modelId, mode: "sound_effect", finalPrompt: text,
    request: { durationS: seconds, ratio: null, resolution: null }, media: [],
    character: null, look: null, voice: null, recast: null, delivery: null, outputs: null,
  };
  const requestHash = semanticSha256({ kind: "sound_effect", ...params });
  const manifestHash = manifestSha256(manifest);
  const rate = rateSnapshot.perSecondMicroUsdByModel[modelId];
  const totalMicroUsd = Math.round(seconds * rate), totalUsd = totalMicroUsd / 1e6;
  const estimate: CostEstimate = {
    provider: "elevenlabs", totalMicroUsd, totalUsd, units: { kind: "seconds", value: seconds },
    lines: [{ label: "ElevenLabs sound effect", qty: seconds, unit: "s", rate: rate / 1e6, usd: totalUsd }],
    notes: ["Fixed-duration API list price. Your plan may differ."],
  };
  if (a.step === "estimate") {
    const q = createJobQuote({ requestHash, manifestHash, rateSnapshot, estimate });
    return { estimate, quote: { quoteId: q.id, expiresAt: q.expiresAt }, modelId, rateSnapshot };
  }
  const replay = replaySubmissionOperation(a.idempotencyKey!, requestHash);
  if (replay) return { job: publicJob(replay) };
  assertKeysReady(["elevenlabs"]);
  const admitted = admitSubmission({
    ...opts, provider: "elevenlabs", jobKind: "el_sfx", operation: "voice", lane: "voice",
    label: text.slice(0, 80), params, source, requestHash, estimate, quoteContext: { manifestHash, rateSnapshot },
    provenance: { manifest, rateSnapshot, routeDecision: { route: "sound_effect" } },
  });
  if (admitted.created) kickRunner();
  return { job: publicJob(admitted.job) };
}
