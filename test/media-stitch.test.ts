import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { stitch } from "../src/core/media.js";

test("H3 stitching pads each short or absent audio stream to its video segment boundary", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-stitch-audio-"));
  const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
  try {
    const short = path.join(dir, "short.mp4");
    const silent = path.join(dir, "silent.mp4");
    const full = path.join(dir, "full.mp4");
    const output = path.join(dir, "stitched.mp4");
    ff("-f", "lavfi", "-i", "color=s=160x120:r=24:d=2", "-f", "lavfi", "-i", "sine=f=440:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", short);
    ff("-f", "lavfi", "-i", "color=s=160x120:r=24:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", silent);
    ff("-f", "lavfi", "-i", "color=s=160x120:r=24:d=2", "-f", "lavfi", "-i", "sine=f=880:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", full);
    await stitch([{ file: short, trimTo: 2 }, { file: silent, trimTo: 1 }, { file: full, trimTo: 2 }], "h3", null, output);
    const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", output, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], { maxBuffer: 8 << 20 });
    const rms = (start: number, end: number) => {
      let sum = 0;
      for (let i = start * 8000; i < end * 8000; i++) sum += pcm.readInt16LE(i * 2) ** 2;
      return Math.sqrt(sum / ((end - start) * 8000));
    };
    assert.ok(rms(0.1, 0.4) > 500, "first segment audio remains audible");
    assert.ok(rms(1, 1.5) < 100, "short first audio is padded with silence");
    assert.ok(rms(2.2, 2.8) < 100, "missing second audio stays silent");
    assert.ok(rms(3.2, 3.7) > 500, "third audio starts at its own video boundary");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
