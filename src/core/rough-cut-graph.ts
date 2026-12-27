// The ffmpeg graph for an episode rough cut, as a pure function of resolved facts. It reads no
// files, measures nothing and runs nothing: episode-rough-cut.ts copies and verifies sources,
// measures loudness and writes caption and credit files, then hands this module plain values.

export type GraphCanvas = { width: number; height: number; rate: string };
/** A video segment: the show intro or outro, or a slot's kept take. */
export type ClipSegment = {
  kind: "clip";
  file: string;
  hasAudio: boolean;
  /** Optional non-destructive trim in-point (seconds from start of `file`). */
  start?: number;
  duration: number;
  /** Audio filter prefix for loudness levelling ("" when none). */
  levelling: string;
  /** Video filter suffix, e.g. ",drawtext=…" for a source credit ("" when none). */
  overlay: string;
};
/** A black slate standing in for a missing slot. */
export type SlateSegment = { kind: "slate"; duration: number; position: number; label: boolean };
export type Segment = ClipSegment | SlateSegment;
/** The show music bed, looped under the slots from `start` for `duration` seconds. */
export type MusicBed = { file: string; gainDb: number; start: number; duration: number; total: number; duck?: boolean };
export type RoughCutGraph = { inputs: string[]; filterComplex: string };

/** A file path quoted for an ffmpeg filter option (`'...'` in filtergraph + option pass). */
export function filterPath(file: string): string {
  return file
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "'\\\\\\''");
}

export function subtitleFilter(
  file: string,
  width: number,
  height: number,
): string {
  const escaped = filterPath(file);
  // SRT has libass's default 288-unit PlayResY, even with original_size.
  // Convert desired pixel measurements to that coordinate system. Constrain the
  // font by width as well so a 42-character line fits a narrow portrait canvas.
  const units = 288 / height;
  const pixelSize = Math.min(
    height * (height > width ? 0.045 : 0.055),
    width * 0.038,
  );
  const size = +(pixelSize * units).toFixed(2);
  const outline = +(2 * units).toFixed(2);
  const vertical = Math.round(height * 0.08 * units);
  const horizontal = Math.round(width * 0.06 * units);
  const style = `FontName=Arial,FontSize=${size},Outline=${outline},MarginV=${vertical},MarginL=${horizontal},MarginR=${horizontal},WrapStyle=2`;
  return `subtitles=filename='${escaped}':original_size=${width}x${height}:force_style='${style}'`;
}

/** Build a silent slate even when the optional drawtext probe failed. */
export function slateVideoFilter(
  width: number,
  height: number,
  rate: string,
  duration: number,
  position: number,
  label: boolean,
  index: number,
): string {
  const text = label
    ? `,drawtext=text='Slot ${position}':fontcolor=white:fontsize=48:x=(w-text_w)/2:y=(h-text_h)/2`
    : "";
  return `color=c=black:s=${width}x${height}:r=${rate}:d=${duration}${text},format=yuv420p,setsar=1[v${index}]`;
}

const silence = (index: number, duration: number) =>
  `anullsrc=r=48000:cl=stereo,atrim=duration=${duration},asetpts=PTS-STARTPTS[a${index}]`;

/**
 * Video and audio for one clip. Display pixels are normalized before fit/fill, and each
 * stream's time base is reset so concat receives matching video and padded stereo audio.
 */
export function clipFilters(input: number, index: number, clip: ClipSegment, canvas: GraphCanvas, mode: "fit" | "fill"): string[] {
  const { width, height, rate } = canvas;
  const start = clip.start && clip.start > 0 ? clip.start : 0;
  const videoTrim = start > 0 ? `trim=start=${start}:duration=${clip.duration}` : `trim=duration=${clip.duration}`;
  const audioSlice = start > 0 ? `atrim=start=${start}:duration=${clip.duration},asetpts=PTS-STARTPTS,` : "";
  const scale =
    mode === "fit"
      ? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`
      : `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
  return [
    `[${input}:v]scale=trunc(iw*sar/2)*2:ih,setsar=1,${scale},setsar=1,fps=${rate},format=yuv420p,${videoTrim},setpts=PTS-STARTPTS${clip.overlay}[v${index}]`,
    clip.hasAudio
      ? `[${input}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,${audioSlice}${clip.levelling}apad,atrim=duration=${clip.duration},asetpts=PTS-STARTPTS[a${index}]`
      : silence(index, clip.duration),
  ];
}

export function slateFilters(index: number, slate: SlateSegment, canvas: GraphCanvas): string[] {
  return [
    slateVideoFilter(canvas.width, canvas.height, canvas.rate, slate.duration, slate.position, slate.label, index),
    silence(index, slate.duration),
  ];
}

/**
 * The music bed loops under the slots only (not the intro or outro), fades in and out, and is
 * summed with the concatenated speech; `[mix]` and `[bed]` become `[a]`. When `bed.duck` is
 * enabled, `sidechaincompress` dips the music smoothly while speech is active.
 */
export function musicBedFilters(input: number, bed: MusicBed): string[] {
  const fadeIn = Math.min(0.5, bed.duration / 4);
  const fadeOut = Math.min(1.5, bed.duration / 2);
  const delay = Math.round(bed.start * 1000);
  const baseBed = `[${input}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,volume=${bed.gainDb}dB,atrim=duration=${bed.duration},asetpts=PTS-STARTPTS,afade=t=in:d=${fadeIn},afade=t=out:st=${bed.duration - fadeOut}:d=${fadeOut},adelay=${delay}|${delay},apad,atrim=duration=${bed.total}`;
  if (bed.duck) {
    return [
      `${baseBed}[bed_raw]`,
      "[mix]asplit=2[speech][sc]",
      "[bed_raw][sc]sidechaincompress=threshold=0.02:ratio=6:attack=20:release=350[bed]",
      "[speech][bed]amerge=inputs=2,pan=stereo|c0=c0+c2|c1=c1+c3[a]",
    ];
  }
  return [
    `${baseBed}[bed]`,
    "[mix][bed]amerge=inputs=2,pan=stereo|c0=c0+c2|c1=c1+c3[a]",
  ];
}

/** The whole rough cut: inputs in segment order (then the music bed) and the filter graph. */
export function buildRoughCutGraph(plan: {
  canvas: GraphCanvas;
  mode: "fit" | "fill";
  segments: Segment[];
  music: MusicBed | null;
  /** Episode SRT to burn in, or null. */
  captionsFile: string | null;
}): RoughCutGraph {
  const inputs: string[] = [];
  const filters: string[] = [];
  let input = 0;
  plan.segments.forEach((segment, index) => {
    if (segment.kind === "clip") {
      inputs.push("-i", segment.file);
      filters.push(...clipFilters(input, index, segment, plan.canvas, plan.mode));
      input++;
    } else filters.push(...slateFilters(index, segment, plan.canvas));
  });
  const count = plan.segments.length;
  filters.push(`${Array.from({ length: count }, (_, n) => `[v${n}][a${n}]`).join("")}concat=n=${count}:v=1:a=1[base][mix]`);
  if (plan.music) {
    inputs.push("-stream_loop", "-1", "-i", plan.music.file);
    filters.push(...musicBedFilters(input, plan.music));
  } else filters.push("[mix]anull[a]");
  filters.push(plan.captionsFile ? `[base]${subtitleFilter(plan.captionsFile, plan.canvas.width, plan.canvas.height)}[v]` : "[base]null[v]");
  return { inputs, filterComplex: filters.join(";") };
}
