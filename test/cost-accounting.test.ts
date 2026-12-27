// I07a contract tests (higgsfield build spec §8.1/§8.3): pure versioned micro-USD arithmetic.
// All fixtures are synthetic and in-memory; no database, provider, network or paid calls.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-cost-accounting-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

const realFetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error("I07a cost arithmetic tests must never use the network.");
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const ca = await import("../src/core/cost-accounting.js");
const prov = await import("../src/core/provenance.js");

const MM = prov.MINIMAX_H3_RATE_V1;
const EL = prov.ELEVENLABS_RATE_V1;

type QuoteTask = ca.MiniMaxQuoteTask;

function quote(tasks: QuoteTask[], overrides: Partial<ca.MiniMaxQuoteInput> = {}) {
  return ca.quoteMiniMax({ rateSnapshot: MM, operation: "generate", tasks, ...overrides });
}

function task(overrides: Partial<QuoteTask> = {}): QuoteTask {
  return { segmentIndex: 0, resolution: "768P", outputSeconds: 10, ...overrides };
}

function settle(
  tasks: ca.MiniMaxSettlementTask[],
  overrides: Partial<ca.MiniMaxSettlementInput> = {},
) {
  return ca.settleMiniMax({ rateSnapshot: MM, operation: "generate", tasks, ...overrides });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function assertSafeMicroLines(lines: readonly ca.MicroCostLine[]): void {
  for (const line of lines) {
    assert.ok(Number.isSafeInteger(line.amountMicroUsd) && line.amountMicroUsd >= 0, `safe amount for ${line.label}`);
    assert.ok(Number.isSafeInteger(line.rateMicroUsd) && line.rateMicroUsd >= 0, `safe rate for ${line.label}`);
    assert.ok(Number.isSafeInteger(line.rateUnitQuantity) && line.rateUnitQuantity > 0, `safe rate unit for ${line.label}`);
  }
}

// ---------------------------------------------------------------- §8.1 create paths

test("§8.1 base t2va, frames and nine-reference paths match the worked examples", () => {
  const base768 = quote([task()]);
  assert.equal(base768.provider, "minimax");
  assert.equal(base768.operation, "generate");
  assert.equal(base768.totalMicroUsd, 800_000);
  assert.equal(base768.compatibleEstimate.provider, "minimax");
  assert.equal(base768.compatibleEstimate.units.value, 10);
  assert.equal(base768.basis.rateVersion, "minimax-h3-base-2026-10-24");
  assert.equal(base768.precisionPolicy, "ceil_micro_usd_per_line");
  assertSafeMicroLines(base768.lines);

  assert.equal(quote([task({ resolution: "2K" })]).totalMicroUsd, 1_300_000);

  // First frame or first+last frame: image count includes frame images and both stay free.
  for (const resolution of ["768P", "2K"] as const) {
    for (const imageCount of [1, 2]) {
      const framed = quote([task({ resolution, imageCount })]);
      assert.equal(framed.totalMicroUsd, resolution === "768P" ? 800_000 : 1_300_000);
      assert.equal(framed.tasks[0].freeImageCount, imageCount);
      assert.equal(framed.tasks[0].billableImageCount, 0);
    }
  }

  // Nine images: four are billable on this task.
  const nine = quote([task({ imageCount: 9 })]);
  assert.equal(nine.totalMicroUsd, 960_000);
  assert.equal(nine.tasks[0].freeImageCount, 5);
  assert.equal(nine.tasks[0].billableImageCount, 4);
  assert.equal(nine.lines.find((l) => l.kind === "extra_reference_images")?.quantity, 4);
  assert.equal(quote([task({ imageCount: 9, resolution: "2K" })]).totalMicroUsd, 1_460_000);

  // ≤5 images + 10 s original video, then nine images + 10 s video.
  assert.equal(
    quote([task({ imageCount: 5, originalInputVideoClipsSeconds: [10] })]).totalMicroUsd,
    1_600_000,
  );
  assert.equal(
    quote([task({ imageCount: 5, originalInputVideoClipsSeconds: [10], resolution: "2K" })]).totalMicroUsd,
    2_600_000,
  );
  assert.equal(
    quote([task({ imageCount: 9, originalInputVideoClipsSeconds: [10] })]).totalMicroUsd,
    1_760_000,
  );
  assert.equal(
    quote([task({ imageCount: 9, originalInputVideoClipsSeconds: [10], resolution: "2K" })]).totalMicroUsd,
    2_760_000,
  );

  // Audio references are free; no audio line or surcharge exists.
  assert.equal(base768.lines.some((l) => /audio/i.test(l.label)), false);
});

// ---------------------------------------------------------------- multi-segment recast / regeneration

test("multi-segment tasks keep a separate first-five allowance and sum per segment", () => {
  const tasks = [
    task({ segmentIndex: 0, resolution: "768P", outputSeconds: 10, imageCount: 9, originalInputVideoClipsSeconds: [10] }),
    task({ segmentIndex: 1, resolution: "768P", outputSeconds: 10, imageCount: 9, originalInputVideoClipsSeconds: [10] }),
  ];
  const recast = quote(tasks, { operation: "recast" });
  assert.equal(recast.tasks.length, 2);
  assert.deepEqual(recast.tasks.map((t) => t.totalMicroUsd), [1_760_000, 1_760_000]);
  assert.equal(recast.totalMicroUsd, 3_520_000);
  assert.equal(recast.lines.filter((l) => l.kind === "extra_reference_images").length, 2);

  // Two identical 10 s input/output chunks with ≤5 images: $3.20 (768P) / $5.20 (2K).
  const simpleChunks = [0, 1].map((segmentIndex) =>
    task({ segmentIndex, outputSeconds: 10, imageCount: 5, originalInputVideoClipsSeconds: [10] }),
  );
  assert.equal(quote(simpleChunks, { operation: "recast" }).totalMicroUsd, 3_200_000);
  assert.equal(
    quote(simpleChunks.map((t) => ({ ...t, resolution: "2K" as const })), { operation: "recast" }).totalMicroUsd,
    5_200_000,
  );

  const regenTasks = tasks.map((t) => ({ ...t, resolution: "2K" as const }));
  const regen = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    regenerationRoute: "source_task_id",
    tasks: regenTasks,
  });
  assert.equal(regen.totalMicroUsd, 2_200_000);
  assert.equal(regen.tasks[0].totalMicroUsd, 1_100_000);

  // 2K create of the same two chunks is a different formula.
  const recast2k = quote(tasks.map((t) => ({ ...t, resolution: "2K" as const })), { operation: "recast" });
  assert.equal(recast2k.totalMicroUsd, 5_520_000);

  // Reroll is a new complete create charge, not a retry fee.
  const reroll = quote([task({ imageCount: 9 })], { operation: "reroll" });
  assert.equal(reroll.operation, "reroll");
  assert.equal(reroll.totalMicroUsd, 960_000);
  assert.ok(reroll.compatibleEstimate.notes.some((n) => n.includes("Reroll is a new complete create charge")));
});

test("both 2K regeneration routes use one formula and exclude base_video from V", () => {
  const sourceTask = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    regenerationRoute: "source_task_id",
    tasks: [
      task({
        resolution: "2K",
        outputSeconds: 10,
        imageCount: 9,
        originalInputVideoClipsSeconds: [10],
        baseVideoSeconds: 10,
      }),
    ],
  });
  assert.equal(sourceTask.totalMicroUsd, 1_100_000); // 0.05*(10+10) + 0.025*4
  assert.equal(sourceTask.tasks[0].baseVideoSecondsExcluded, 10);
  assert.equal(sourceTask.regenerationRoute, "source_task_id");

  const baseVideo = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    regenerationRoute: "base_video",
    tasks: [
      task({
        resolution: "2K",
        outputSeconds: 10,
        imageCount: 9,
        originalInputVideoClipsSeconds: [10],
        baseVideoSeconds: 10,
      }),
    ],
  });
  assert.equal(baseVideo.totalMicroUsd, sourceTask.totalMicroUsd, "base_video must not add another 10 s");
  assert.equal(baseVideo.regenerationRoute, "base_video");

  const noVideo = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    tasks: [task({ resolution: "2K", outputSeconds: 10 })],
  });
  assert.equal(noVideo.totalMicroUsd, 500_000);
  const nineNoVideo = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    tasks: [task({ resolution: "2K", outputSeconds: 10, imageCount: 9 })],
  });
  assert.equal(nineNoVideo.totalMicroUsd, 600_000);

  const recastRegen = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    tasks: [0, 1].map((segmentIndex) =>
      task({ segmentIndex, resolution: "2K", outputSeconds: 10, originalInputVideoClipsSeconds: [10] }),
    ),
  });
  assert.equal(recastRegen.totalMicroUsd, 2_000_000);
});

// ---------------------------------------------------------------- quote rounding policy

test("quote rounds each original input clip up separately, never 1.1+1.1 once", () => {
  const perClip = quote([task({ outputSeconds: 10, imageCount: 5, originalInputVideoClipsSeconds: [1.1, 1.1] })]);
  assert.deepEqual(perClip.tasks[0].originalInputClipsSeconds, [1.1, 1.1]);
  assert.deepEqual(perClip.tasks[0].roundedInputClipsSeconds, [2, 2]);
  assert.equal(perClip.tasks[0].billedOriginalInputSeconds, 4);
  assert.equal(perClip.totalMicroUsd, 1_120_000); // 0.08*(10+4)

  const aggregateThenCeil = 1_040_000; // 0.08*(10+3)
  assert.notEqual(perClip.totalMicroUsd, aggregateThenCeil);

  // Sub-second clips are conservatively one whole second each, not zero.
  const tiny = quote([task({ outputSeconds: 0, originalInputVideoClipsSeconds: [0.2, 0.2] })]);
  assert.deepEqual(tiny.tasks[0].originalInputClipsSeconds, [0.2, 0.2]);
  assert.deepEqual(tiny.tasks[0].roundedInputClipsSeconds, [1, 1]);
  assert.equal(tiny.totalMicroUsd, 160_000);

  // Any fraction above whole seconds rounds up conservatively, even imperceptibly small.
  const barelyOver = quote([task({ outputSeconds: 0, originalInputVideoClipsSeconds: [1.0000001] })]);
  assert.deepEqual(barelyOver.tasks[0].roundedInputClipsSeconds, [2]);
  assert.equal(barelyOver.totalMicroUsd, 160_000);

  // Requested output must already be whole seconds at quote time.
  assert.equal(quote([task({ outputSeconds: 7 })]).tasks[0].billedOutputSeconds, 7);
  assert.throws(() => quote([task({ outputSeconds: 7.5 })]), /outputSeconds.*integer/i);
});

// ---------------------------------------------------------------- versioned rates + validation

test("future rate versions are accepted and reported instead of being hardcoded", () => {
  const future = structuredClone(MM);
  future.version = "minimax-h3-base-2027-01-01";
  future.sourceUrl = "https://platform.minimax.io/docs/pricing/overview?future";
  future.checkedAtIsoDate = "2027-01-01";
  future.rates.outputPerSecondMicroUsd["768P"] = 90_000;
  const priced = ca.quoteMiniMax({ rateSnapshot: future, operation: "generate", tasks: [task()] });
  assert.equal(priced.totalMicroUsd, 900_000);
  assert.equal(priced.basis.rateVersion, "minimax-h3-base-2027-01-01");
  assert.equal(priced.basis.checkedAtIsoDate, "2027-01-01");
  assert.ok(priced.compatibleEstimate.notes.some((n) => n.includes("minimax-h3-base-2027-01-01")));

  const futureVoice = structuredClone(EL);
  futureVoice.version = "elevenlabs-api-list-2027-01-01";
  futureVoice.per1kCharsMicroUsdByModel.eleven_future = 100_000;
  const voice = ca.quoteVoice({
    rateSnapshot: futureVoice,
    modelId: "eleven_future",
    inputText: "x".repeat(900),
  });
  assert.equal(voice.listCostMicroUsd, 90_000);
  assert.equal(voice.basis.rateVersion, "elevenlabs-api-list-2027-01-01");
});

test("invalid counts, mismatched rates, duplicate segments and overflow fail explicitly", () => {
  assert.throws(() => quote([task({ outputSeconds: -1 })]), /nonnegative/i);
  assert.throws(() => quote([task({ outputSeconds: Number.NaN })]), /nonnegative finite/i);
  assert.throws(() => quote([task({ outputSeconds: Number.POSITIVE_INFINITY })]), /nonnegative finite/i);
  assert.throws(() => quote([task({ imageCount: 1.5 })]), /imageCount.*integer/i);
  assert.throws(() => quote([task({ imageCount: -1 })]), /nonnegative/i);
  assert.throws(() => quote([task({ originalInputVideoClipsSeconds: [-0.1] })]), /nonnegative/i);
  assert.throws(
    () => quote([task({ segmentIndex: 0 }), task({ segmentIndex: 0 })]),
    /Duplicate segmentIndex/,
  );
  assert.throws(
    () => quote([task({ resolution: "768P" }), task({ segmentIndex: 1, resolution: "2K" })]),
    /same resolution/,
  );
  assert.throws(() => quote([task()], { operation: "create" as ca.MiniMaxOperation }), /Unknown MiniMax operation/);
  assert.throws(
    () => ca.quoteMiniMax({ rateSnapshot: EL as unknown as prov.MiniMaxRateSnapshot, operation: "generate", tasks: [task()] }),
    /belong to another provider/,
  );
  assert.throws(
    () => ca.quoteVoice({ rateSnapshot: MM as unknown as prov.ElevenLabsRateSnapshot, modelId: "eleven_v4", inputText: "hi" }),
    /belong to another provider/,
  );
  assert.throws(
    () => ca.quoteVoice({ rateSnapshot: EL, modelId: "eleven_unknown", inputText: "hi" }),
    /Unknown ElevenLabs model rate/,
  );
  assert.throws(
    () => ca.settleVoice({ rateSnapshot: EL, modelId: "eleven_v4", inputCharacters: 1.5 }),
    /inputCharacters.*integer/i,
  );
  assert.throws(
    () => ca.settleVoice({ rateSnapshot: EL, modelId: "eleven_v4", inputCharacters: 3, inputText: "abcd" }),
    /does not match/,
  );

  const overflowing = structuredClone(MM);
  overflowing.rates.outputPerSecondMicroUsd["768P"] = Number.MAX_SAFE_INTEGER;
  assert.throws(
    () => ca.quoteMiniMax({ rateSnapshot: overflowing, operation: "generate", tasks: [task({ outputSeconds: 2 })] }),
    /safe integer micro-USD range/,
  );
});

test("quotes are deterministic, pure and safe on frozen inputs", () => {
  const snapshot = deepFreeze(structuredClone(MM));
  const tasks = deepFreeze([
    task({ outputSeconds: 10, imageCount: 9, originalInputVideoClipsSeconds: [1.25, 2.75], baseVideoSeconds: 4 }),
  ]);
  const before = JSON.stringify({ snapshot, tasks });
  const first = ca.quoteMiniMax({ rateSnapshot: snapshot, operation: "generate", tasks });
  const second = ca.quoteMiniMax({ rateSnapshot: snapshot, operation: "generate", tasks });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ snapshot, tasks }), before);
  assert.equal(first.tasks[0].roundedInputClipsSeconds.join(","), "2,3");
});

// ---------------------------------------------------------------- settlement

test("settlement preserves fractional provider quantities and exact micro amounts", () => {
  const rawUsage = { output_seconds: 10.25, input_seconds: 3.333333, input_image_count: 9 };
  const result = settle([
    {
      segmentIndex: 0,
      resolution: "768P",
      requestedOutputSeconds: 11,
      requestedInputVideoSeconds: 4,
      requestedImageCount: 9,
      usage: { outputSeconds: 10.25, inputVideoSeconds: 3.333333, imageCount: 9 },
      rawUsage,
    },
  ]);
  const t = result.tasks[0];
  assert.equal(t.evidence, "usage_calculated");
  assert.equal(t.provisional, false);
  assert.equal(t.normalizedUsage.outputSeconds, 10.25);
  assert.equal(t.normalizedUsage.inputVideoSeconds, 3.333333);
  assert.equal(t.rawUsage, rawUsage, "raw usage is passed through by reference");
  assert.equal(t.lines.find((l) => l.kind === "output_video")?.quantity, 10.25);
  // 10.25*80,000 + ceil(3.333333*80,000) + 4*40,000 = 820,000 + 266,667 + 160,000
  assert.equal(result.confirmedMicroUsd, 1_246_667);
  assert.equal(result.amountMicroUsd, 1_246_667);
  assert.equal(result.provisional, false);
  assert.equal(result.compatibleEstimate?.totalUsd, 1.246667, "six-decimal precision is retained, not r2(4)");
  assert.deepEqual(result.findings, []);

  // Sub-micro fractions round up conservatively at the line level.
  const tiny = settle([
    {
      segmentIndex: 0,
      resolution: "768P",
      requestedOutputSeconds: 1,
      usage: { outputSeconds: 0.000001, inputVideoSeconds: 0, imageCount: 0 },
    },
  ]);
  assert.equal(tiny.tasks[0].lines[0].amountMicroUsd, 1); // 0.08 micro -> 1 micro
  assert.equal(tiny.confirmedMicroUsd, 1);

  // Provider fractions are not rounded up to whole seconds before pricing.
  const fractionalRegen = settle(
    [
      {
        segmentIndex: 0,
        resolution: "2K",
        requestedOutputSeconds: 2,
        usage: { outputSeconds: 1.234567, inputVideoSeconds: 0, imageCount: 0 },
      },
    ],
    { operation: "regenerate" },
  );
  assert.equal(fractionalRegen.tasks[0].normalizedUsage.outputSeconds, 1.234567);
  assert.equal(fractionalRegen.confirmedMicroUsd, 61_729); // ceil(1.234567*50,000)
});

test("missing and partial usage stay provisional without fabricating zero", () => {
  const missing = settle([
    {
      segmentIndex: 0,
      resolution: "768P",
      requestedOutputSeconds: 10,
      requestedImageCount: 5,
      usage: null,
      rawUsage: null,
    },
  ]);
  assert.equal(missing.tasks[0].evidence, "unknown");
  assert.equal(missing.tasks[0].provisional, true);
  assert.equal(missing.tasks[0].amountMicroUsd, null);
  assert.equal(missing.tasks[0].compatibleEstimate, null);
  assert.equal(missing.confirmedMicroUsd, null);
  assert.equal(missing.amountMicroUsd, null);
  assert.equal(missing.provisional, true);
  assert.deepEqual(missing.unresolvedSegments, [0]);
  assert.equal(missing.compatibleEstimate, null);
  assert.ok(missing.findings.some((f) => f.code === "missing_usage"));
  assert.notEqual(missing.tasks[0].amountMicroUsd, 0);

  const partial = settle([
    {
      segmentIndex: 0,
      resolution: "768P",
      requestedOutputSeconds: 10,
      usage: { outputSeconds: 10 },
    },
  ]);
  assert.equal(partial.tasks[0].evidence, "partial");
  assert.equal(partial.tasks[0].amountMicroUsd, null);
  assert.equal(partial.tasks[0].normalizedUsage.outputSeconds, 10);
  assert.equal(partial.tasks[0].normalizedUsage.inputVideoSeconds, null);
  assert.equal(partial.tasks[0].normalizedUsage.imageCount, null);
  assert.ok(partial.findings.some((f) => f.code === "partial_usage"));

  // Explicit reported zeros are a known $0, unlike missing usage.
  const explicitZero = settle([
    {
      segmentIndex: 0,
      resolution: "768P",
      requestedOutputSeconds: 0,
      usage: { outputSeconds: 0, inputVideoSeconds: 0, imageCount: 0 },
    },
  ]);
  assert.equal(explicitZero.tasks[0].evidence, "usage_calculated");
  assert.equal(explicitZero.tasks[0].provisional, false);
  assert.equal(explicitZero.tasks[0].amountMicroUsd, 0);
  assert.equal(explicitZero.provisional, false);

  // Partial Recast: settle the known segment once and leave the other unresolved.
  const partialMulti = settle([
    {
      segmentIndex: 0,
      resolution: "768P",
      requestedOutputSeconds: 10,
      usage: { outputSeconds: 10, inputVideoSeconds: 0, imageCount: 0 },
    },
    {
      segmentIndex: 1,
      resolution: "768P",
      requestedOutputSeconds: 10,
      usage: null,
    },
  ]);
  assert.equal(partialMulti.tasks[0].amountMicroUsd, 800_000);
  assert.equal(partialMulti.tasks[1].amountMicroUsd, null);
  assert.equal(partialMulti.confirmedMicroUsd, 800_000);
  assert.equal(partialMulti.amountMicroUsd, null);
  assert.equal(partialMulti.provisional, true);
  assert.deepEqual(partialMulti.unresolvedSegments, [1]);
  assert.equal(partialMulti.lines.length, 1);
  assert.equal(partialMulti.compatibleEstimate?.totalUsd, 0.8);
});

test("out-of-contract usage is priced at the contract rate and flagged for reconciliation", () => {
  const result = settle([
    {
      segmentIndex: 0,
      resolution: "768P",
      requestedOutputSeconds: 10,
      requestedInputVideoSeconds: 10,
      requestedImageCount: 9,
      usage: { outputSeconds: 12, inputVideoSeconds: 12, imageCount: 10 },
      rawUsage: { output_seconds: 11.5, input_seconds: 12, input_image_count: 10 },
    },
  ]);
  assert.equal(result.tasks[0].evidence, "usage_calculated");
  assert.equal(result.confirmedMicroUsd, 2_120_000); // 0.08*(12+12) + 0.04*5
  const codes = result.findings.map((f) => f.code);
  assert.ok(codes.includes("output_seconds_outside_request"));
  assert.ok(codes.includes("input_seconds_outside_manifest"));
  assert.ok(codes.includes("image_count_outside_manifest"));
  assert.ok(codes.includes("normalized_usage_mismatch"));
  assert.equal(
    result.findings.find((f) => f.code === "output_seconds_outside_request")?.reported,
    12,
  );
  assert.equal(
    result.findings.find((f) => f.code === "output_seconds_outside_request")?.expected,
    10,
  );
});

test("regeneration settlement excludes base_video and prices only original inputs", () => {
  const result = settle(
    [
      {
        segmentIndex: 0,
        resolution: "2K",
        requestedOutputSeconds: 10,
        requestedInputVideoSeconds: 10,
        requestedImageCount: 9,
        usage: { outputSeconds: 10, inputVideoSeconds: 10, imageCount: 9, baseVideoSeconds: 10 },
        rawUsage: { output_seconds: 10, input_seconds: 10, input_image_count: 9 },
      },
    ],
    { operation: "regenerate", regenerationRoute: "base_video" },
  );
  assert.equal(result.confirmedMicroUsd, 1_100_000); // not 1,600,000 with base_video
  assert.ok(result.findings.some((f) => f.code === "base_video_excluded_from_pricing"));
});

// ---------------------------------------------------------------- voice

test("900-character ElevenLabs examples use model-specific list prices without a second multiplier", () => {
  const quality = ca.quoteVoice({ rateSnapshot: EL, modelId: "eleven_v4", inputText: "a".repeat(900) });
  assert.equal(quality.inputCharacters, 900);
  assert.equal(quality.listCostMicroUsd, 72_000); // $0.072
  assert.equal(quality.listCostUsd, 0.072);
  assert.equal(quality.effectivePlanEstimate, null);

  const fast = ca.quoteVoice({ rateSnapshot: EL, modelId: "eleven_flash_v2_5", inputText: "a".repeat(900) });
  assert.equal(fast.listCostMicroUsd, 36_000); // $0.036

  // User effective-plan estimate is separate; its captured multiplier never changes list USD.
  const withPlan = ca.quoteVoice({
    rateSnapshot: EL,
    modelId: "eleven_v4",
    inputText: "a".repeat(900),
    reportedConsumption: { credits: 1500, unit: "opaque" },
    effectivePlan: { ratePer1kCharsMicroUsd: 100_000, modelMultiplier: 1.5 },
  });
  assert.equal(withPlan.listCostMicroUsd, 72_000);
  assert.deepEqual(withPlan.reportedConsumption, { credits: 1500, unit: "opaque" });
  assert.equal(withPlan.effectivePlanEstimate?.modelMultiplier, 1.5);
  assert.equal(withPlan.effectivePlanEstimate?.amountMicroUsd, 135_000); // 900*0.10*1.5/1000
  assert.ok(withPlan.compatibleEstimate.notes.some((n) => n.includes("no model multiplier")));

  const flashPlan = ca.quoteVoice({
    rateSnapshot: EL,
    modelId: "eleven_flash_v2_5",
    inputText: "a".repeat(900),
    effectivePlan: { ratePer1kCharsMicroUsd: 80_000, modelMultiplier: 2 },
  });
  assert.equal(flashPlan.listCostMicroUsd, 36_000);
  assert.equal(flashPlan.effectivePlanEstimate?.amountMicroUsd, 144_000);
});

test("voice counts raw Unicode code points and reports consumption separately", () => {
  assert.equal(ca.countVoiceCharacters("a😀\u00e9"), 3);
  assert.equal(ca.countVoiceCharacters("😀"), 1);
  assert.equal(ca.countVoiceCharacters(""), 0);

  const astral = ca.quoteVoice({ rateSnapshot: EL, modelId: "eleven_v4", inputText: "😀" });
  assert.equal(astral.inputCharacters, 1);
  assert.equal(astral.listCostMicroUsd, 80); // ceil(1*80,000/1000)

  const empty = ca.quoteVoice({ rateSnapshot: EL, modelId: "eleven_v4", inputText: "" });
  assert.equal(empty.listCostMicroUsd, 0);

  const settlement = ca.settleVoice({
    rateSnapshot: EL,
    modelId: "eleven_v4",
    inputText: "a😀\u00e9",
    reportedConsumption: 0,
  });
  assert.equal(settlement.inputCharacters, 3);
  assert.equal(settlement.listCostMicroUsd, 240);
  assert.equal(settlement.reportedConsumption, 0, "explicit zero consumption is preserved, not treated as missing");
  assert.equal(settlement.consumptionEvidence, "reported");
  assert.equal(settlement.provisional, false);
});

test("voice settlement with no established characters is provisional, not zero", () => {
  const missing = ca.settleVoice({ rateSnapshot: EL, modelId: "eleven_v4" });
  assert.equal(missing.inputCharacters, null);
  assert.equal(missing.listCostMicroUsd, null);
  assert.equal(missing.compatibleEstimate, null);
  assert.equal(missing.evidence, "unknown");
  assert.equal(missing.provisional, true);
  assert.ok(missing.findings.some((f) => f.code === "missing_usage"));
  assert.ok(missing.findings.some((f) => f.code === "reported_consumption_missing"));
  assert.notEqual(missing.listCostMicroUsd, 0);
});

// ---------------------------------------------------------------- episode aggregation + policy

test("§8.1 episode aggregates derive from quote amounts", () => {
  const six768 = quote(
    [0, 1, 2, 3, 4, 5].map((segmentIndex) =>
      task({ segmentIndex, outputSeconds: 10, imageCount: 5 }),
    ),
  );
  const six2k = quote(
    [0, 1, 2, 3, 4, 5].map((segmentIndex) =>
      task({ segmentIndex, resolution: "2K", outputSeconds: 10, imageCount: 5 }),
    ),
  );
  const voice = ca.quoteVoice({ rateSnapshot: EL, modelId: "eleven_v4", inputText: "a".repeat(900) });
  assert.equal(six768.totalMicroUsd, 4_800_000);
  assert.equal(six2k.totalMicroUsd, 7_800_000);
  assert.equal(
    ca.sumMicroUsd([six768.totalMicroUsd, voice.listCostMicroUsd]),
    4_872_000,
    "$4.872 at 768P with one 900-char quality pass",
  );
  assert.equal(ca.sumMicroUsd([six2k.totalMicroUsd, voice.listCostMicroUsd]), 7_872_000);

  const twelveTakes = quote(
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((segmentIndex) =>
      task({ segmentIndex, outputSeconds: 10, imageCount: 5 }),
    ),
  );
  const sixRegens = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    tasks: [0, 1, 2, 3, 4, 5].map((segmentIndex) =>
      task({ segmentIndex, resolution: "2K", outputSeconds: 10, imageCount: 5 }),
    ),
  });
  const fourRegens = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    tasks: [0, 1, 2, 3].map((segmentIndex) =>
      task({ segmentIndex, resolution: "2K", outputSeconds: 10, imageCount: 5 }),
    ),
  });
  assert.equal(twelveTakes.totalMicroUsd, 9_600_000);
  assert.equal(sixRegens.totalMicroUsd, 3_000_000);
  assert.equal(fourRegens.totalMicroUsd, 2_000_000);
  assert.equal(
    ca.sumMicroUsd([twelveTakes.totalMicroUsd, sixRegens.totalMicroUsd, voice.listCostMicroUsd]),
    12_672_000,
  );
  assert.equal(
    ca.sumMicroUsd([twelveTakes.totalMicroUsd, fourRegens.totalMicroUsd, voice.listCostMicroUsd]),
    11_672_000,
  );

  // §8.2 comparison uses quote amounts rather than a hardcoded break-even threshold.
  const preview = quote([task({ imageCount: 9 })]).totalMicroUsd;
  const regen = ca.quoteMiniMax({
    rateSnapshot: MM,
    operation: "regenerate",
    tasks: [task({ resolution: "2K", imageCount: 9 })],
  }).totalMicroUsd;
  const direct2k = quote([task({ resolution: "2K", imageCount: 9 })]).totalMicroUsd;
  assert.equal(preview + regen, 1_560_000);
  assert.equal(direct2k, 1_460_000);
  assert.ok(preview + regen > direct2k);

  assert.throws(() => ca.sumMicroUsd([Number.MAX_SAFE_INTEGER, 1]), /safe integer micro-USD range/);
});

test("known-zero charges exist only for explicit local/non-billable operations", () => {
  for (const operation of ca.LOCAL_ZERO_OPERATIONS) {
    const zero = ca.knownZeroCharge(operation);
    assert.equal(zero.amountMicroUsd, 0);
    assert.equal(zero.amountUsd, 0);
    assert.equal(zero.evidence, "confirmed_zero");
  }
  assert.equal(ca.knownZeroCharge("voice_file_reuse").operation, "voice_file_reuse");
  assert.equal("minimax" in ca.knownZeroCharge("compilation"), false);
  assert.throws(
    () => ca.knownZeroCharge("generate" as ca.LocalZeroOperation),
    /Unknown local zero operation/,
  );

  // A missing provider outcome is never converted into a known-zero charge.
  const missing = settle([
    { segmentIndex: 0, resolution: "768P", requestedOutputSeconds: 10, usage: null },
  ]);
  assert.equal(missing.tasks[0].amountMicroUsd, null);
  assert.notStrictEqual(missing.tasks[0].amountMicroUsd, ca.knownZeroCharge("compilation").amountMicroUsd);
});
