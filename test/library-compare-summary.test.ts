import test from "node:test";
import assert from "node:assert/strict";
import { promptDiff, summaryRows, loadSummary, referenceLabels, makeSummaryInput, type SummaryInput } from "../src/web/src/lib/library-compare-summary";
test("summary identifies only changed fields including reference hashes", () => {
  const a: SummaryInput = { prompt: "one", template: "v1", character: null, look: null, references: [{ role: "image", sha256: "abc" }], duration: 4, aspect: "9:16", resolution: "768P", soundtrack: "h3", seed: null, cost: "estimate" };
  const b = { ...a, references: [{ role: "image", sha256: "def" }], resolution: "2K" };
  assert.deepEqual(summaryRows([a, b]).filter(x => x.different).map(x => x.label), ["Reference inputs", "Resolution"]);
});
test("word diff marks insertions and deletions against the first prompt", () => {
  const diff = promptDiff("red car moves", "blue car moves");
  assert.equal(diff.filter(x => x.kind === "removed").map(x => x.text).join(""), "red ");
  assert.equal(diff.filter(x => x.kind === "added").map(x => x.text).join(""), "blue ");
  assert.match(diff.filter(x => x.kind === "same").map(x => x.text).join(""), /car moves/);
});

test("a failed detail request leaves other takes available", async () => {
  const input = { prompt: "one", template: null, character: null, look: null, references: [], duration: 4, aspect: null, resolution: null, soundtrack: null, seed: null, cost: "Unknown" };
  const results = await loadSummary([{ id: "a" }, { id: "b" }, { id: "c" }], async (id) => {
    if (id === "b") throw new Error("No reuse setup");
    return input;
  });
  assert.equal(results[1].error, "No reuse setup");
  assert.equal(results[0].input, input);
  assert.equal(results[2].input, input);
});

test("references compare role and full hash to A", () => {
  const base = [{ role: "image", sha256: "abcdef0123456789" }];
  assert.equal(referenceLabels(base, base)[0].comparison, "same as A");
  assert.equal(referenceLabels([{ ...base[0], role: "first_frame" }], base)[0].comparison, "differs");
  assert.equal(referenceLabels([{ ...base[0], sha256: "abcdef0199999999" }], base)[0].comparison, "differs");
});

test("summary cost uses the shared evidence labels", () => {
  const reuse = { prompt: null, template: null, character: null, look: null, media: [], duration_s: 4, aspect: null, resolution: null } as any;
  const job = { params: {}, actual_usd: 0, estimate_usd: 0, actual: { evidence: "unknown", basis: "unknown" } } as any;
  assert.equal(makeSummaryInput(reuse, job).cost, "Unknown · Cost unknown");
  job.actual_usd = 1;
  job.actual = { evidence: "request_estimate", basis: "request" };
  assert.match(makeSummaryInput(reuse, job).cost, /provisional.*request/);
});

test("frozen absence is distinct from legacy unknown and recast looks retain their names", () => {
  const reuse = { legacy: false, prompt: null, template: null, character: null, look: null, media: [], duration_s: 4, aspect: null, resolution: null } as any;
  const job = { params: {}, actual_usd: null, estimate_usd: 0 } as any;
  const none = makeSummaryInput(reuse, job);
  assert.deepEqual([none.template, none.character, none.look], ["None", "None", "None"]);
  const legacy = makeSummaryInput({ ...reuse, legacy: true }, job);
  assert.deepEqual([legacy.template, legacy.character, legacy.look], [null, null, null]);
  job.castLooks = [{ characterName: "Marlow", lookName: "felt anchor", revision: 1, imageCount: 2 }];
  const recast = makeSummaryInput(reuse, job);
  assert.equal(recast.character, "Marlow · felt anchor r1 (2 images)");
  assert.equal(recast.look, recast.character);
});
