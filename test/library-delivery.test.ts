// I11 bridge: Library must read the exact selected delivery variant while preserving the
// historical main output, expose an explicit missing-selected reason, and keep the Compare flag
// gate independent of read-only playback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { libraryComparable, libraryTakeSource, mergeGalleryJob } from "../src/web/src/lib/library-delivery.js";
import { canCompare } from "../src/web/src/lib/library-compare.js";
import type { JobOutput } from "../src/web/src/lib/api.js";

const out = (over: Partial<JobOutput> & { url: string }): JobOutput => ({
  path: `/data/${over.url.split("/").pop()}`,
  name: over.url.split("/").pop() ?? "out",
  kind: "video",
  mime: "video/mp4",
  bytes: 100,
  durationS: 10,
  ...over,
});

const main = out({ url: "/files/jobs/h1/take.mp4", role: "main", durationS: 10 });
const variant = out({ url: "/files/jobs/h1/v2-voice.mp4", role: "delivery", variant_id: "v2-voice", durationS: 12, soundtrack: "voice" });
const poster = out({ url: "/files/jobs/h1/poster.jpg", role: "poster", kind: "image", mime: "image/jpeg", durationS: null });
const job = (delivery: { selectedId?: string | null } | null) => ({ outputs: [main, variant, poster], delivery });

test("a selected delivery variant wins over the historical main and the main stays preserved", () => {
  const source = libraryTakeSource(job({ selectedId: "v2-voice" }));
  assert.equal(source.url, "/files/jobs/h1/v2-voice.mp4");
  assert.equal(source.durationS, 12);
  assert.equal(source.posterUrl, "/files/jobs/h1/poster.jpg");
  assert.equal(source.primary.source, "selected-delivery");
  assert.equal(source.missingSelected, false);
  assert.equal(job({ selectedId: "v2-voice" }).outputs[0].url, "/files/jobs/h1/take.mp4", "historical main is not mutated");
});

test("a missing selected variant is explicit and never silently substitutes main", () => {
  const source = libraryTakeSource(job({ selectedId: "gone" }));
  assert.equal(source.url, null);
  assert.equal(source.missingSelected, true);
  assert.match(source.reason ?? "", /not present/);
  assert.match(source.reason ?? "", /not substituted/);
  assert.equal(source.primary.output, null, "main is not returned for a missing selection");
  assert.equal(job({ selectedId: "gone" }).outputs[0].url, "/files/jobs/h1/take.mp4", "main remains stored");
});

test("without a delivery selection the historical main is the source; audio is not comparable", () => {
  assert.equal(libraryTakeSource(job(null)).url, "/files/jobs/h1/take.mp4");
  assert.equal(libraryTakeSource(job(null)).primary.source, "historical-main");
  const audio = { outputs: [{ ...main, kind: "audio" as const, mime: "audio/mpeg", url: "/files/jobs/v/voice.mp3" }], delivery: null };
  const source = libraryTakeSource(audio);
  assert.equal(source.playable, false);
  assert.equal(source.url, null);
  assert.match(source.reason ?? "", /no playable video/i);
});

test("Compare eligibility follows the selected delivery and keeps flag/limits independent", () => {
  const base = { provider: "minimax", status: "succeeded", outputs: [main, variant] };
  assert.deepEqual(libraryComparable({ ...base, delivery: { selectedId: "v2-voice" } }), { comparable: true, reason: null });
  const missing = libraryComparable({ ...base, delivery: { selectedId: "gone" } });
  assert.equal(missing.comparable, false);
  assert.match(missing.reason ?? "", /not present/);
  assert.equal(libraryComparable({ ...base, provider: "elevenlabs", delivery: null }).comparable, false);
  assert.equal(libraryComparable({ ...base, status: "failed", delivery: null }).comparable, false);

  assert.equal(canCompare(["a", "b"]), true);
  assert.equal(libraryTakeSource(job({ selectedId: "v2-voice" })).url, "/files/jobs/h1/v2-voice.mp4");
});

test("an immediate delivery response updates the source without losing Gallery provenance/keeper", () => {
  const current = {
    id: "h1",
    outputs: [main, poster],
    delivery: { selectedId: null as string | null },
    provenance: { motionPresetId: "locked-presenter", motionPresetVersion: 1, characterId: "char", lookRevisionId: "look" },
    is_current_keeper: true,
    status: "succeeded",
  };
  const next = { id: "h1", outputs: [main, variant, poster], delivery: { selectedId: "v2-voice" }, status: "succeeded" };
  const merged = mergeGalleryJob(current, next);
  assert.deepEqual(merged.provenance, current.provenance, "Gallery provenance is retained");
  assert.equal(merged.is_current_keeper, true, "keeper flag is retained");
  const source = libraryTakeSource(merged);
  assert.equal(source.url, "/files/jobs/h1/v2-voice.mp4", "card/Compare switch to the new selected variant immediately");
  assert.equal(source.missingSelected, false);
});
