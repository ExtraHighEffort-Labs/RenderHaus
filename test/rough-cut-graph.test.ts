// The rough-cut ffmpeg graph is a pure function of resolved segments: no files, no ffmpeg.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRoughCutGraph, filterPath, musicBedFilters, subtitleFilter, type ClipSegment } from "../src/core/rough-cut-graph.js";

const canvas = { width: 720, height: 1280, rate: "24" };
const clip = (file: string, over: Partial<ClipSegment> = {}): ClipSegment => ({ kind: "clip", file, hasAudio: true, duration: 4, levelling: "", overlay: "", ...over });

test("clips and slates keep their order; inputs count only clips", () => {
  const graph = buildRoughCutGraph({
    canvas,
    mode: "fit",
    segments: [clip("a.mp4"), { kind: "slate", duration: 2, position: 2, label: true }, clip("c.mp4", { hasAudio: false })],
    music: null,
    captionsFile: null,
  });
  assert.deepEqual(graph.inputs, ["-i", "a.mp4", "-i", "c.mp4"]);
  const parts = graph.filterComplex.split(";");
  assert.match(parts[0], /^\[0:v\].*force_original_aspect_ratio=decrease,pad=720:1280.*\[v0\]$/);
  assert.match(parts[1], /^\[0:a\]aresample=48000.*\[a0\]$/);
  assert.match(parts[2], /^color=c=black:s=720x1280:r=24:d=2,drawtext=text='Slot 2'.*\[v1\]$/);
  assert.match(parts[3], /^anullsrc=.*atrim=duration=2.*\[a1\]$/);
  assert.match(parts[4], /^\[1:v\].*\[v2\]$/, "the second clip is input 1 but segment 2");
  assert.match(parts[5], /^anullsrc=.*atrim=duration=4.*\[a2\]$/, "a clip without audio gets silence");
  assert.equal(parts[6], "[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[base][mix]");
  assert.deepEqual(parts.slice(7), ["[mix]anull[a]", "[base]null[v]"]);
});

test("fill crops, levelling and overlays are inserted, and captions burn in", () => {
  const graph = buildRoughCutGraph({
    canvas,
    mode: "fill",
    segments: [clip("a.mp4", { levelling: "volume=3dB,", overlay: ",drawtext=textfile='c.txt'" })],
    music: null,
    captionsFile: "C:\\x\\episode.srt",
  });
  const parts = graph.filterComplex.split(";");
  assert.match(parts[0], /force_original_aspect_ratio=increase,crop=720:1280/);
  assert.match(parts[0], /setpts=PTS-STARTPTS,drawtext=textfile='c\.txt'\[v0\]$/);
  assert.match(parts[1], /channel_layouts=stereo,volume=3dB,apad,/);
  assert.match(parts.at(-1)!, /^\[base\]subtitles=filename='C\\:\/x\/episode\.srt':original_size=720x1280:.*\[v\]$/);
});

test("the music bed loops after the clip inputs, under the slots only", () => {
  const bed = { file: "bed.mp3", gainDb: -12.5, start: 3, duration: 12, total: 17 };
  const graph = buildRoughCutGraph({ canvas, mode: "fit", segments: [clip("intro.mp4"), clip("a.mp4")], music: bed, captionsFile: null });
  assert.deepEqual(graph.inputs.slice(-4), ["-stream_loop", "-1", "-i", "bed.mp3"]);
  const [bedFilter, mix] = musicBedFilters(2, bed);
  assert.match(bedFilter, /^\[2:a\].*volume=-12\.5dB,atrim=duration=12,.*afade=t=in:d=0\.5,afade=t=out:st=10\.5:d=1\.5,adelay=3000\|3000,apad,atrim=duration=17\[bed\]$/);
  assert.equal(mix, "[mix][bed]amerge=inputs=2,pan=stereo|c0=c0+c2|c1=c1+c3[a]");
  assert.ok(graph.filterComplex.endsWith(`${bedFilter};${mix};[base]null[v]`));
});

test("filterPath escapes drive colons, backslashes and apostrophes across both ffmpeg filter passes", () => {
  const tricky = "C:\\Users\\O'Brien\\exports\\sub[1],a;b.srt";
  assert.equal(filterPath(tricky), "C\\:/Users/O'\\\\\\''Brien/exports/sub[1],a;b.srt");
  assert.match(subtitleFilter(tricky, 720, 1280), /^subtitles=filename='C\\:\/Users\/O'\\\\\\''Brien\/exports\/sub\[1\],a;b\.srt':/);
});

test("trimmed clips slice [start, start+duration] and ducked music wires sidechaincompress", () => {
  const bed = { file: "bed.mp3", gainDb: -14, start: 0, duration: 2.5, total: 2.5, duck: true };
  const graph = buildRoughCutGraph({
    canvas,
    mode: "fit",
    segments: [clip("a.mp4", { start: 0.75, duration: 2.5 })],
    music: bed,
    captionsFile: null,
  });
  const parts = graph.filterComplex.split(";");
  assert.match(parts[0], /trim=start=0\.75:duration=2\.5,setpts=PTS-STARTPTS\[v0\]$/);
  assert.match(parts[1], /atrim=start=0\.75:duration=2\.5,asetpts=PTS-STARTPTS,apad,atrim=duration=2\.5,asetpts=PTS-STARTPTS\[a0\]$/);
  const bedParts = musicBedFilters(1, bed);
  assert.equal(bedParts.length, 4);
  assert.equal(bedParts[1], "[mix]asplit=2[speech][sc]");
  assert.match(bedParts[2], /^\[bed_raw\]\[sc\]sidechaincompress=threshold=0\.02:ratio=6:attack=20:release=350\[bed\]$/);
  assert.equal(bedParts[3], "[speech][bed]amerge=inputs=2,pan=stereo|c0=c0+c2|c1=c1+c3[a]");
});
