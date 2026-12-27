import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "voice-audio-validation-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const { validateVoiceAudio } = await import("../src/core/voice-audio.js");
const wavFile = path.join(tmp, "valid.wav");
execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=f=220:d=1", wavFile]);
const wav = fs.readFileSync(wavFile);
const dataOffset = wav.indexOf(Buffer.from("data"));
assert.ok(dataOffset >= 0);
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("fully decodes valid speech and rejects a late damaged sample", async () => {
  const valid = await validateVoiceAudio(wavFile);
  assert.equal(valid.hasAudio, true);
  assert.ok(valid.durationS && valid.durationS > 0);
  const damaged = path.join(tmp, "damaged.wav");
  // Many valid samples precede an incomplete PCM sample; a partial decode is not enough.
  fs.writeFileSync(damaged, wav.subarray(0, dataOffset + 8 + 5001));
  await assert.rejects(validateVoiceAudio(damaged), /decod/i);
});

test("rejects oversized audio before invoking external decoders", async () => {
  const oversized = path.join(tmp, "oversized.mp3");
  fs.writeFileSync(oversized, "x");
  fs.truncateSync(oversized, 100 * 1024 * 1024 + 1);
  await assert.rejects(validateVoiceAudio(oversized), /size limit/i);
});
