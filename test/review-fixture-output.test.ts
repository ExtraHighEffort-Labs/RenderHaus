import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { RAW_768, outputDimensions, rawTakePlan, renderTakeFile, syntheticFrameCount } from "../scripts/review-fixture.ts";

// Synthetic 768P take contract (I12B). The 2K regeneration path only accepts a parent take that
// is 24 fps, carries audio, has both sides divisible by 32, a pixel area inside the base_video
// window, and 107–362 frames. These tests render real files and measure them with ffprobe —
// they never trust the plan's own numbers.

type Probed = { width: number; height: number; fps: number | null; frames: number | null; hasAudio: boolean };

function probe(file: string): Probed {
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_type,width,height,r_frame_rate,nb_frames", "-of", "json", file],
    { windowsHide: true, encoding: "utf8", maxBuffer: 4 << 20 },
  );
  const j = JSON.parse(out) as { streams?: { codec_type?: string; width?: number; height?: number; r_frame_rate?: string; nb_frames?: string }[] };
  const v = j.streams?.find((s) => s.codec_type === "video");
  const rate = v?.r_frame_rate ? v.r_frame_rate.split("/").map(Number) : null;
  return {
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    fps: rate ? (rate[1] ? rate[0] / rate[1] : rate[0]) : null,
    frames: v?.nb_frames ? Number(v.nb_frames) : null,
    hasAudio: !!j.streams?.some((s) => s.codec_type === "audio"),
  };
}

const aspectOf = (ratio: string) => {
  const [a, b] = ratio.split(":").map(Number);
  return a / b;
};

test("768P fixture geometry honours the requested aspect inside the base_video area window", () => {
  for (const ratio of ["9:16", "16:9", "4:3", "1:1", "3:4", "21:9"]) {
    const { width, height } = outputDimensions(ratio, "768P");
    const area = width * height;
    assert.equal(width % RAW_768.block, 0, `${ratio}: width ${width} is a multiple of 32`);
    assert.equal(height % RAW_768.block, 0, `${ratio}: height ${height} is a multiple of 32`);
    assert.ok(width >= 256 && height >= 256, `${ratio}: ${width}x${height} keeps usable sides`);
    assert.ok(area >= RAW_768.minArea, `${ratio}: area ${area} >= ${RAW_768.minArea}`);
    assert.ok(area <= RAW_768.maxArea, `${ratio}: area ${area} <= ${RAW_768.maxArea}`);
    // "As closely as possible": every offered aspect lands within 1% of the requested ratio.
    assert.ok(Math.abs(width / height - aspectOf(ratio)) < 0.01, `${ratio}: ${width}x${height} aspect ${(width / height).toFixed(4)}`);
    // 2K takes are not fallback bases: they are just twice the 768P plan.
    const wide = outputDimensions(ratio, "2K");
    assert.deepEqual(wide, { width: width * 2, height: height * 2 }, `${ratio}: 2K doubles the 768P plan`);
  }
});

test("768P fixture frame counts stay on the 107..362 / 17-frame grid", () => {
  for (let seconds = 4; seconds <= 15; seconds++) {
    const frames = syntheticFrameCount(seconds);
    assert.ok(frames >= RAW_768.minFrames && frames <= RAW_768.maxFrames, `${seconds}s -> ${frames} frames in range`);
    assert.equal((frames - RAW_768.minFrames) % RAW_768.frameStep, 0, `${seconds}s -> ${frames} frames on the 17-frame grid`);
  }
  assert.equal(syntheticFrameCount(4), 107, "the shortest request clamps up to the first valid frame count");
  assert.equal(syntheticFrameCount(15), 362, "the longest request clamps to the last valid frame count");
  assert.equal(syntheticFrameCount(1), 107, "out-of-range short requests clamp, never sign a 1 s take");
  assert.equal(syntheticFrameCount(99), 362, "out-of-range long requests clamp");
});

test("rendered 768P takes are real 24fps, audio-bearing, 32-aligned base_video candidates", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "h3-review-fixture-out-"));
  try {
    const cases = [
      { ratio: "9:16", seconds: 5, label: "portrait" },
      { ratio: "16:9", seconds: 6, label: "landscape" },
      { ratio: "21:9", seconds: 8, label: "wide" },
      { ratio: "16:9", seconds: 4, label: "lowest frame count" },
      { ratio: "16:9", seconds: 15, label: "highest frame count" },
    ];
    for (const [i, c] of cases.entries()) {
      const plan = rawTakePlan(c.ratio, "768P", c.seconds);
      const file = renderTakeFile(root, `case-${i}`, plan, { hue: 37 * i, toneHz: 200 + i * 10 });
      const pr = probe(file);
      const where = `${c.label} (${c.ratio}, ${c.seconds}s)`;

      // Measured, not planned.
      assert.equal(pr.width, plan.width, `${where}: width ${pr.width}`);
      assert.equal(pr.height, plan.height, `${where}: height ${pr.height}`);
      assert.equal(pr.width % RAW_768.block, 0, `${where}: width is 32-aligned`);
      assert.equal(pr.height % RAW_768.block, 0, `${where}: height is 32-aligned`);
      const area = pr.width * pr.height;
      assert.ok(area >= RAW_768.minArea && area <= RAW_768.maxArea, `${where}: measured area ${area} is inside the base_video window`);
      assert.ok(Math.abs(pr.width / pr.height - aspectOf(c.ratio)) < 0.01, `${where}: measured aspect ${(pr.width / pr.height).toFixed(4)}`);
      assert.equal(pr.fps, 24, `${where}: measured ${pr.fps} fps`);
      assert.equal(pr.frames, plan.frames, `${where}: measured ${pr.frames} frames`);
      assert.ok(pr.frames! >= RAW_768.minFrames && pr.frames! <= RAW_768.maxFrames, `${where}: frames inside 107..362`);
      assert.equal((pr.frames! - RAW_768.minFrames) % RAW_768.frameStep, 0, `${where}: frames on the 17-frame grid`);
      assert.ok(pr.hasAudio, `${where}: carries an audio track`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the billed quantity stays the requested duration, not the encoder's frame padding", () => {
  // 5 s requested: the synthetic file carries the nearest valid frame count (5.167 s), while the
  // mock's usage reports the requested 5 s. The two are deliberately different numbers.
  const plan = rawTakePlan("9:16", "768P", 5);
  assert.equal(plan.frames, 124);
  assert.ok(Math.abs(plan.durationS - 124 / 24) < 1e-6, "file duration is the frame count over 24 fps");
  assert.notEqual(plan.durationS, 5);
});
