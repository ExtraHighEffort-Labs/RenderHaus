// I10 Compare playback contract tests (build spec §3.4 / §10 Gallery).
// Pure controller + validation tests with video-like fakes and virtual time. No DOM, no network,
// no React test renderer and no new dependencies.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMPARE_DRIFT_THRESHOLD_MS,
  ComparePlaybackController,
  compareSelectionError,
  effectiveDurationS,
  formatTimecode,
  isSafeMediaUrl,
  validateCompareTakes,
  type CompareMediaLike,
  type CompareTake,
} from "../src/web/src/lib/compare-playback.js";

class FakeMedia implements CompareMediaLike {
  currentTime = 0;
  duration: number;
  paused = true;
  ended = false;
  muted = false;
  playCalls = 0;
  pauseCalls = 0;
  rejectPlay: Error | null = null;

  constructor(duration: number) {
    this.duration = duration;
  }

  play(): Promise<void> {
    this.playCalls++;
    if (this.rejectPlay) return Promise.reject(this.rejectPlay);
    this.paused = false;
    this.ended = false;
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls++;
    this.paused = true;
  }

  finish(): void {
    this.currentTime = this.duration;
    this.paused = true;
    this.ended = true;
  }
}

const media = (...durations: number[]) =>
  durations.map((duration, index) => ({ id: String.fromCharCode(97 + index), media: new FakeMedia(duration) }));

const take = (overrides: Partial<CompareTake> = {}): CompareTake => ({
  id: "job-a",
  label: "Take A",
  videoUrl: "/files/jobs/job-a/out.mp4",
  durationS: 5,
  status: "succeeded",
  verdict: null,
  ...overrides,
});

test("validation rejects audio-only, failed, unsafe, duplicate and over-limit selections", () => {
  const takes: CompareTake[] = [
    take({ id: "a", label: "A" }),
    take({ id: "b", label: "B" }),
    take({ id: "c", label: "C" }),
    take({ id: "d", label: "D" }),
    take({ id: "e", label: "E" }),
  ];
  const four = validateCompareTakes(takes.slice(0, 4));
  assert.deepEqual(four.map((v) => v.playable), [true, true, true, true]);
  assert.equal(compareSelectionError(four), null);

  const fifth = validateCompareTakes(takes)[4];
  assert.equal(fifth.playable, false);
  assert.equal(fifth.code, "too-many-takes");

  const audio = validateCompareTakes([take({ id: "a", mediaKind: "audio" })])[0];
  assert.equal(audio.code, "audio-only");
  assert.equal(audio.playable, false);
  assert.match(audio.reason ?? "", /[Aa]udio-only/);

  const failed = validateCompareTakes([take({ id: "a", status: "failed" })])[0];
  assert.equal(failed.code, "not-succeeded");

  const missing = validateCompareTakes([take({ id: "a", videoUrl: null })])[0];
  assert.equal(missing.code, "missing-video-url");

  const unsafe = validateCompareTakes([take({ id: "a", videoUrl: "javascript:alert(1)" })])[0];
  assert.equal(unsafe.code, "unsafe-video-url");

  const duplicate = validateCompareTakes([take({ id: "a" }), take({ id: "a" })])[1];
  assert.equal(duplicate.code, "duplicate-id");

  assert.equal(isSafeMediaUrl("/files/jobs/a/out.mp4"), true);
  assert.equal(isSafeMediaUrl("https://h3.example/files/a.mp4"), true);
  assert.equal(isSafeMediaUrl("//evil.example/a.mp4"), false);
  assert.equal(isSafeMediaUrl("/\\evil.example/a.mp4"), false);
  assert.equal(isSafeMediaUrl("javascript:alert(1)"), false);
});

test("selection error requires two playable entries and keeps per-tile reasons", () => {
  const one = validateCompareTakes([take({ id: "a" })]);
  assert.match(compareSelectionError(one) ?? "", /at least 2/);

  const mixed = validateCompareTakes([take({ id: "a" }), take({ id: "b", mediaKind: "audio" })]);
  assert.equal(mixed[0].playable, true);
  assert.equal(mixed[1].playable, false);
  assert.match(compareSelectionError(mixed) ?? "", /\(1 ready\)/);

  const two = validateCompareTakes([take({ id: "a" }), take({ id: "b" })]);
  assert.equal(compareSelectionError(two), null);
});

test("shared play/pause/seek drives every track and clamps each to its own duration", async () => {
  const [a, b] = media(4, 8);
  const controller = new ComparePlaybackController([a, b]);
  assert.equal(a.media.muted, true);
  assert.equal(b.media.muted, true);
  assert.equal(controller.snapshot().playing, false, "never autoplays");

  await controller.play();
  assert.equal(a.media.playCalls, 1);
  assert.equal(b.media.playCalls, 1);
  assert.equal(controller.snapshot().playing, true);
  assert.equal(controller.snapshot().masterId, "a");

  await controller.seek(2);
  assert.equal(a.media.currentTime, 2);
  assert.equal(b.media.currentTime, 2);
  assert.equal(controller.snapshot().playing, true);
  assert.equal(controller.snapshot().timeS, 2);

  controller.pause();
  assert.equal(controller.snapshot().playing, false);
  assert.equal(a.media.paused, true);
  assert.equal(b.media.paused, true);

  await controller.seek(20);
  assert.equal(a.media.currentTime, 4);
  assert.equal(b.media.currentTime, 8);
});

test("actual media duration overrides the provided duration for clamping and timeline", async () => {
  const a = { id: "a", media: new FakeMedia(0), providedDurationS: 10 };
  const b = { id: "b", media: new FakeMedia(8), providedDurationS: 10 };
  const controller = new ComparePlaybackController([a, b]);
  assert.equal(effectiveDurationS(10, 0), 10);
  assert.equal(controller.durationS(), 10, "published duration is the fallback");

  a.media.duration = 4;
  a.media.currentTime = 0;
  assert.equal(effectiveDurationS(10, 4), 4);
  assert.equal(controller.durationS(), 8);

  await controller.seek(6);
  assert.equal(a.media.currentTime, 4, "shorter actual duration clamps its own seek");
  assert.equal(b.media.currentTime, 6);
  assert.deepEqual(controller.snapshot().endedIds, ["a"]);
});

test("an ended shorter master holds its last frame while the longer track continues", () => {
  const [a, b] = media(3, 8);
  const controller = new ComparePlaybackController([a, b]);
  void controller.play();

  a.media.finish();
  controller.handleEnded("a");
  const afterShort = controller.snapshot();
  assert.equal(a.media.currentTime, 3, "holds the final frame");
  assert.equal(a.media.ended, true);
  assert.equal(b.media.currentTime, 0);
  assert.equal(b.media.paused, false, "longer take keeps playing");
  assert.equal(afterShort.playing, true);
  assert.equal(afterShort.masterId, "b", "ended shortest is not the shared master");
  assert.deepEqual(afterShort.endedIds, ["a"]);

  b.media.finish();
  controller.handleEnded("b");
  const afterAll = controller.snapshot();
  assert.equal(afterAll.playing, false);
  assert.equal(afterAll.timeS, 8);
  assert.deepEqual(afterAll.endedIds, ["a", "b"]);
});

test("sample alone promotes a missed ended master without stopping the others", async () => {
  const [a, b] = media(3, 8);
  const controller = new ComparePlaybackController([a, b]);
  await controller.play();

  // Simulate a missed/delayed `ended` event: the fake flags ended and the sampler sees it.
  a.media.finish();
  const resyncs = controller.sample();
  assert.deepEqual(resyncs, []);
  const snap = controller.snapshot();
  assert.equal(snap.playing, true);
  assert.equal(snap.masterId, "b");
  assert.deepEqual(snap.endedIds, ["a"]);
  assert.equal(b.media.paused, false);
  assert.equal(a.media.currentTime, 3);
});

test("seek beyond the shorter duration starts the longer take and replay rewinds all", async () => {
  const [a, b] = media(3, 8);
  const controller = new ComparePlaybackController([a, b]);
  await controller.play();
  await controller.seek(5);

  assert.equal(a.media.currentTime, 3);
  assert.equal(a.media.paused, true);
  assert.equal(b.media.currentTime, 5);
  assert.equal(controller.snapshot().playing, true);
  assert.equal(controller.snapshot().masterId, "b");
  assert.deepEqual(controller.snapshot().endedIds, ["a"]);

  await controller.seek(20);
  assert.equal(controller.snapshot().playing, false);
  assert.deepEqual(controller.snapshot().endedIds, ["a", "b"]);

  await controller.play();
  assert.equal(a.media.currentTime, 0);
  assert.equal(b.media.currentTime, 0);
  assert.equal(controller.snapshot().playing, true);
  assert.deepEqual(controller.snapshot().endedIds, []);
});

test("sample resyncs >100 ms drift and leaves smaller drift alone", async () => {
  const [a, b] = media(8, 8);
  const controller = new ComparePlaybackController([a, b]);
  await controller.play();

  a.media.currentTime = 2;
  b.media.currentTime = 2.15;
  const fixed = controller.sample();
  assert.equal(fixed.length, 1);
  assert.equal(fixed[0].id, "b");
  assert.equal(fixed[0].driftMs, 150);
  assert.equal(b.media.currentTime, 2);

  b.media.currentTime = 2.05;
  assert.deepEqual(controller.sample(), [], `below the ${COMPARE_DRIFT_THRESHOLD_MS} ms threshold`);

  a.media.currentTime = 4;
  b.media.currentTime = 3.5;
  const backward = controller.sample();
  assert.equal(backward.length, 1);
  assert.equal(b.media.currentTime, 4);
});

test("audio is all-muted by default and the Listen state permits exactly one track", async () => {
  const [a, b] = media(5, 5);
  const controller = new ComparePlaybackController([a, b]);
  assert.deepEqual(controller.snapshot().audibleId, null);
  assert.equal(a.media.muted, true);
  assert.equal(b.media.muted, true);

  controller.setAudible("b");
  assert.equal(controller.snapshot().audibleId, "b");
  assert.equal(a.media.muted, true);
  assert.equal(b.media.muted, false);

  controller.setAudible("a");
  assert.equal(a.media.muted, false);
  assert.equal(b.media.muted, true);

  controller.setAudible("not-a-take");
  assert.equal(controller.snapshot().audibleId, null);
  assert.equal(a.media.muted, true);
  assert.equal(b.media.muted, true);

  controller.setAudible("a");
  await controller.play();
  assert.equal(a.media.muted, false, "play re-applies the single audible track");
  assert.equal(b.media.muted, true);
});

test("a rejected play() is visible per tile and does not stop the other tiles", async () => {
  const [a, b] = media(5, 5);
  a.media.rejectPlay = new Error("autoplay blocked");
  const controller = new ComparePlaybackController([a, b]);

  const result = await controller.play();
  assert.equal(result.ok, false);
  assert.equal(a.media.playCalls, 1);
  assert.equal(b.media.playCalls, 1);
  assert.match(controller.snapshot().errors.a ?? "", /could not start/);
  assert.equal(controller.snapshot().errors.b, undefined);
  assert.equal(controller.snapshot().playing, true);
  assert.equal(controller.snapshot().masterId, "b", "failed master is promoted");
});

test("dispose pauses, clears and makes the controller inert and idempotent", async () => {
  const [a, b] = media(5, 5);
  const controller = new ComparePlaybackController([a, b]);
  await controller.play();
  const pausesBefore = a.media.pauseCalls;

  controller.setAudible("a");
  controller.reportMediaError("b", "decode failed");
  assert.match(controller.snapshot().errors.b ?? "", /decode failed/);

  controller.dispose();
  assert.equal(a.media.pauseCalls, pausesBefore + 1);
  assert.equal(controller.snapshot().playing, false);
  assert.equal(controller.snapshot().durationS, 0);
  assert.deepEqual(controller.snapshot().errors, {});

  const calls = a.media.playCalls;
  const disposed = await controller.play();
  assert.equal(disposed.ok, false);
  assert.equal(a.media.playCalls, calls, "no playback after dispose");
  controller.setAudible(null);
  controller.dispose();
  assert.equal(a.media.playCalls, calls);
});

test("timecode formatting is finite and clamps negative input", () => {
  assert.equal(formatTimecode(0), "0:00.0");
  assert.equal(formatTimecode(4.24), "0:04.2");
  assert.equal(formatTimecode(61.9), "1:01.9");
  assert.equal(formatTimecode(Number.NaN), "0:00.0");
  assert.equal(formatTimecode(-3), "0:00.0");
});
