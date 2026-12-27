import fs from "node:fs";
import path from "node:path";
import { getDb } from "./db.js";
import { newId } from "./ids.js";
import { fileUrl, getJob, type Job } from "./jobs.js";
import { ffmpeg, probe, sha256File } from "./media.js";
import { paths } from "./paths.js";
import {
  EpisodeExportError,
  resolveEpisodeDeliverable,
} from "./episode-deliverable.js";
import { jobExportProvenance } from "./episode-export.js";
import { resolveFrozenSlotValues } from "./frozen-slot.js";
import { captionsForTake } from "./episode-captions.js";
import { currentWorkspaceId, getStudioContext, runWithStudioContext } from "./studio-context.js";
import { getTakeTrim } from "./episode-trims.js";
import { formatCaptions, trimCaptionCues } from "./caption-format.js";
import { createHash } from "node:crypto";
import { runMedia } from "./media-process.js";
import { showPartForRender } from "./show-package.js";
import { buildRoughCutGraph, filterPath, type MusicBed, type Segment } from "./rough-cut-graph.js";
import type { CaptionCue } from "../shared/caption-contracts.js";
import type {
  RoughCutOptions,
  RoughCutPlan,
  RoughCutStatus,
  ShowPart,
} from "../shared/rough-cut-contracts.js";

type Slot = { id: string; position: number; kept_job_id: string | null };
type Take = {
  slot: Slot;
  job: Job;
  path: string;
  sha256: string;
  variantId: string | null;
  info: Awaited<ReturnType<typeof probe>>;
};
type Selection = {
  episode: { id: string; title: string; air_date: string | null };
  entries: Array<{ slot: Slot; take: Take | null; reason: string | null }>;
};
type ShowInputs = Record<ShowPart, Awaited<ReturnType<typeof showPartForRender>> | null>;

export function roughCutOptions(
  raw: Partial<RoughCutOptions> = {},
): RoughCutOptions {
  const options = {
    missing: raw.missing ?? "block",
    aspect: raw.aspect ?? "majority",
    mode: raw.mode ?? "fit",
    size: raw.size ?? "source",
    slateSeconds: raw.slateSeconds ?? 2,
    burnCaptions: raw.burnCaptions ?? false,
    levelAudio: raw.levelAudio ?? true,
    sourceCredits: raw.sourceCredits ?? false,
    creditPosition: raw.creditPosition ?? "top",
    intro: raw.intro ?? false,
    outro: raw.outro ?? false,
    music: raw.music ?? false,
    duckMusic: raw.duckMusic ?? true,
  };
  if (
    !(["block", "skip", "slate"] as unknown[]).includes(options.missing) ||
    !(["majority", "9:16", "16:9", "1:1"] as unknown[]).includes(
      options.aspect,
    ) ||
    !(["fit", "fill"] as unknown[]).includes(options.mode) ||
    !(["source", "720p"] as unknown[]).includes(options.size) ||
    !(["top", "bottom"] as unknown[]).includes(options.creditPosition) ||
    typeof options.slateSeconds !== "number" ||
    !Number.isFinite(options.slateSeconds) ||
    options.slateSeconds < 1 ||
    options.slateSeconds > 5 ||
    [
      options.burnCaptions,
      options.levelAudio,
      options.sourceCredits,
      options.intro,
      options.outro,
      options.music,
      options.duckMusic,
    ].some((value) => typeof value !== "boolean")
  )
    throw new EpisodeExportError(
      "INVALID_SELECTION",
      "Invalid rough cut options.",
    );
  return options as RoughCutOptions;
}

async function select(episodeId: string): Promise<Selection> {
  const db = getDb();
  const episode = db
    .prepare("SELECT id, title, air_date FROM episodes WHERE id = ?")
    .get(episodeId) as Selection["episode"] | undefined;
  if (!episode || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(episodeId))
    throw new EpisodeExportError("EPISODE_NOT_FOUND", "Episode not found.");
  const slots = db
    .prepare(
      "SELECT id, position, kept_job_id FROM slots WHERE episode_id = ? ORDER BY position",
    )
    .all(episodeId) as Slot[];
  const entries: Selection["entries"] = [];
  for (const slot of slots) {
    let take: Take | null = null;
    let reason: string | null = null;
    const job = slot.kept_job_id ? getJob(slot.kept_job_id) : null;
    if (!slot.kept_job_id) reason = "No current keeper";
    else if (
      !job ||
      job.slotId !== slot.id ||
      job.episodeId !== episodeId ||
      !["h3_generate", "h3_recast", "h3_upscale", "mp_video", "mp_lipsync"].includes(job.kind) ||
      job.status !== "succeeded" ||
      job.verdict !== "kept"
    )
      reason = "Current keeper is unavailable or invalid";
    else {
      try {
        const deliverable = resolveEpisodeDeliverable(job);
        const info = await probe(deliverable.path);
        if (
          !info.width ||
          !info.height ||
          !info.durationS ||
          info.durationS <= 0
        )
          throw new Error("Video dimensions or duration unavailable");
        take = { slot, job, ...deliverable, info };
      } catch (error) {
        if (
          error instanceof EpisodeExportError &&
          (error.code === "TAMPERED_OUTPUT" ||
            error.details.unverifiable === true)
        )
          throw error;
        reason = (error as Error).message;
      }
    }
    entries.push({ slot, take, reason });
  }
  return { episode, entries };
}

// Whether a verified deliverable has audible sound, by content hash (files never change).
const audibleByHash = new Map<string, boolean>();
async function audible(take: Take): Promise<boolean> {
  if (!take.info.hasAudio) return false;
  const known = audibleByHash.get(take.sha256);
  if (known !== undefined) return known;
  const result = (await measureLoudness(take.path, "quick")) !== null;
  audibleByHash.set(take.sha256, result);
  return result;
}

export async function roughCutPlan(episodeId: string): Promise<RoughCutPlan> {
  const selection = await select(episodeId);
  const slots = [];
  for (const { slot, take, reason } of selection.entries)
    slots.push({
      slotId: slot.id,
      position: slot.position,
      jobId: take?.job.id ?? null,
      url: take ? fileUrl(take.path) : null,
      reason,
      // A take with no audible sound (no audio stream, or silence) plays as a silent slot.
      silent: take ? !(await audible(take)) : null,
      durationS: take?.info.durationS ?? null,
      trim: take ? getTakeTrim(slot.id, take.job.id) : null,
    });
  return { slots };
}

type WorkspaceRoughCutState = {
  tasks: Map<string, RoughCutStatus>;
  active: RoughCutStatus | null;
  activeOptions: string | null;
};

const roughCutStateByWorkspace = new Map<string, WorkspaceRoughCutState>();

function wsRoughCutState(): WorkspaceRoughCutState {
  const wsId = currentWorkspaceId();
  let st = roughCutStateByWorkspace.get(wsId);
  if (!st) {
    st = { tasks: new Map(), active: null, activeOptions: null };
    roughCutStateByWorkspace.set(wsId, st);
  }
  return st;
}

const ASPECTS = {
  "9:16": 9 / 16,
  "16:9": 16 / 9,
  "1:1": 1,
  "4:3": 4 / 3,
  "3:4": 3 / 4,
  "4:5": 4 / 5,
} as const;
type Aspect = keyof typeof ASPECTS;
const RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60];

function detectedAspect(take: Take): Aspect | null {
  const ratio =
    (take.info.width! * (take.info.sampleAspectRatio ?? 1)) / take.info.height!;
  const closest = (Object.keys(ASPECTS) as Aspect[]).sort(
    (a, b) =>
      Math.abs(Math.log(ratio / ASPECTS[a])) -
      Math.abs(Math.log(ratio / ASPECTS[b])),
  )[0];
  return Math.abs(Math.log(ratio / ASPECTS[closest])) <= 0.08 ? closest : null;
}

function canvasFor(takes: Take[], options: RoughCutOptions) {
  const categories = takes
    .map(detectedAspect)
    .filter((a): a is Aspect => a !== null);
  const counts = new Map<Aspect, number>();
  for (const a of categories) counts.set(a, (counts.get(a) ?? 0) + 1);
  // Stable iteration preserves the first slot when counts tie.
  const aspect =
    options.aspect === "majority"
      ? (categories.reduce<Aspect | null>(
          (best, a) => (!best || counts.get(a)! > counts.get(best)! ? a : best),
          null,
        ) ?? "9:16")
      : options.aspect;
  const [aw, ah] = aspect.split(":").map(Number);
  const sourceMax = Math.max(
    takes.length ? 2 : 1280,
    ...takes.map((t) =>
      Math.max(t.info.width! * (t.info.sampleAspectRatio ?? 1), t.info.height!),
    ),
  );
  const limit = options.size === "720p" ? 1280 : sourceMax;
  const factor =
    options.size === "720p"
      ? Math.min(limit / Math.max(aw, ah), 720 / Math.min(aw, ah))
      : limit / Math.max(aw, ah);
  const even = (n: number) => Math.max(2, 2 * Math.floor(n / 2));
  const rates = takes.flatMap((t) =>
    t.info.fps
      ? [
          RATES.reduce((best, r) =>
            Math.abs(r - t.info.fps!) < Math.abs(best - t.info.fps!) ? r : best,
          ),
        ]
      : [],
  );
  const fps =
    rates.reduce<number | null>(
      (best, r) =>
        best === null ||
        rates.filter((x) => x === r).length >
          rates.filter((x) => x === best).length
          ? r
          : best,
      null,
    ) ?? 30;
  return {
    width: even(aw * factor),
    height: even(ah * factor),
    fps,
    aspect,
    size: options.size,
  };
}

export { slateVideoFilter, subtitleFilter } from "./rough-cut-graph.js";

/**
 * Loudness levelling. Speech segments are brought to one integrated loudness so slots do not
 * jump in volume. When the gain would push the true peak over the ceiling, a 4x-oversampled
 * limiter takes off up to `maxLimitDb` of peak; a clip that would need more than that lands
 * under the target rather than being crushed (on real takes this is mostly a clip whose
 * loudness comes from a few short bursts). The music bed sits well under speech with a lower
 * ceiling and no limiter, so speech plus music cannot clip.
 */
export const LOUDNESS = {
  targetLufs: -14,
  ceilingDbtp: -2,
  maxLimitDb: 6,
  musicLufs: -28,
  musicCeilingDbtp: -18,
  maxBoostDb: 20,
} as const;

export type Loudness = { lufs: number; truePeakDb: number };

/** Integrated loudness and true peak of a file's first audio stream; null when silent. */
export async function measureLoudness(file: string, lane: "quick" | "render" = "render"): Promise<Loudness | null> {
  const { stderr } = await runMedia(
    lane,
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-map",
      "0:a:0",
      "-af",
      // Measure what the render levels: 48 kHz stereo, after the same up- or downmix.
      "aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,loudnorm=I=-14:TP=-2:LRA=11:print_format=json",
      "-f",
      "null",
      "-",
    ],
    { windowsHide: true, encoding: "utf8", maxBuffer: 16 << 20 },
  );
  const found = String(stderr).match(/\{[^{}]*"input_i"[^{}]*\}/);
  if (!found) return null;
  const measured = JSON.parse(found[0]) as { input_i?: string; input_tp?: string };
  const lufs = Number(measured.input_i);
  const truePeakDb = Number(measured.input_tp);
  if (!Number.isFinite(lufs) || !Number.isFinite(truePeakDb) || lufs < -60)
    return null;
  return { lufs, truePeakDb };
}

export function levelGain(
  measured: Loudness,
  targetLufs: number,
  ceilingDbtp: number,
  maxLimitDb = 0,
): number {
  const gain = Math.min(
    targetLufs - measured.lufs,
    ceilingDbtp + maxLimitDb - measured.truePeakDb,
    LOUDNESS.maxBoostDb,
  );
  return Math.round(gain * 100) / 100 || 0;
}

/** Peak reduction the limiter must supply after `gainDb`, in dB (0 when none is needed). */
export function limitNeeded(measured: Loudness, gainDb: number, ceilingDbtp: number): number {
  return Math.max(0, Math.round((measured.truePeakDb + gainDb - ceilingDbtp) * 100) / 100);
}

/** The gain, and when needed the oversampled peak limiter, as an audio filter prefix. */
export function levelFilter(level: { gain_db: number; limited_db: number } | null): string {
  if (!level) return "";
  const gain = level.gain_db ? `volume=${level.gain_db}dB,` : "";
  if (!level.limited_db) return gain;
  const limit = Math.pow(10, LOUDNESS.ceilingDbtp / 20).toFixed(4);
  return `${gain}aresample=192000,alimiter=limit=${limit}:attack=5:release=50:level=0:latency=1,aresample=48000,`;
}

/** How long each slot shows its source credit. */
export const CREDIT_SECONDS = 4;

/** "Source: …" wrapped to the canvas, at most three lines. */
export function creditText(
  citation: string,
  width: number,
  height: number,
): { text: string; fontSize: number } {
  const fontSize = Math.max(14, Math.round(Math.min(width, height) * 0.036));
  const perLine = Math.max(16, Math.floor((width * 0.84) / (fontSize * 0.62)));
  const words = `Source: ${citation.replace(/\s+/g, " ").trim()}`.split(" ");
  const lines: string[] = [];
  let line = "";
  for (let word of words) {
    while (word.length > perLine) {
      if (line) lines.push(line);
      lines.push(word.slice(0, perLine));
      word = word.slice(perLine);
      line = "";
    }
    if (!word) continue;
    if (!line) line = word;
    else if (line.length + 1 + word.length <= perLine) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > 3) {
    lines.length = 3;
    lines[2] = `${lines[2].slice(0, perLine - 1).trimEnd()}…`;
  }
  return { text: lines.join("\n"), fontSize };
}

/**
 * A source credit over the first seconds of a slot. "top" sits in the headroom above a
 * presenter (the default: at the bottom it covered a talking presenter's mouth on real
 * takes); "bottom" is a lower third above the caption area. The text comes from a file with
 * expansion off, so citations need no escaping.
 */
export function creditFilter(
  textFile: string,
  width: number,
  height: number,
  fontSize: number,
  seconds: number,
  position: "top" | "bottom" = "top",
): string {
  return [
    `drawtext=textfile='${filterPath(textFile)}'`,
    "expansion=none",
    "fontcolor=white",
    `fontsize=${fontSize}`,
    `line_spacing=${Math.round(fontSize * 0.3)}`,
    "box=1",
    "boxcolor=black@0.62",
    `boxborderw=${Math.round(fontSize * 0.45)}`,
    `x=${Math.round(width * 0.06)}`,
    position === "top" ? `y=${Math.round(height * 0.07)}` : `y=${Math.round(height * 0.76)}-text_h`,
    `enable='lt(t,${seconds})'`,
  ].join(":");
}

let slateLabels: boolean | undefined;
/** Whether this ffmpeg has drawtext (slate labels and source credits). */
async function canDrawText(): Promise<boolean> {
  if (slateLabels !== undefined) return slateLabels;
  try {
    await runMedia(
      "quick", "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=black:s=64x64:d=0.1",
        "-vf",
        "drawtext=text=test:fontcolor=white",
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
      ],
      { windowsHide: true },
    );
    slateLabels = true;
  } catch {
    slateLabels = false;
  }
  return slateLabels;
}

function cleanStaging(episodeId: string): void {
  const root = path.join(paths.exports, episodeId);
  if (!fs.existsSync(root)) return;
  const activeId = wsRoughCutState().active?.id;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(".staging-") ||
      entry.name === `.staging-${activeId}`
    )
      continue;
    const dir = path.join(root, entry.name);
    if (Date.now() - fs.statSync(dir).mtimeMs > 3600000)
      fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function roughCutStatus(
  episodeId: string,
  id: string,
): RoughCutStatus | null {
  const task = wsRoughCutState().tasks.get(id);
  return task?.episodeId === episodeId ? task : null;
}
export async function startRoughCut(
  episodeId: string,
  raw: Partial<RoughCutOptions>,
): Promise<RoughCutStatus> {
  const wsState = wsRoughCutState();
  const options = roughCutOptions(raw);
  const optionsKey = JSON.stringify(options);
  if (wsState.active) {
    if (wsState.active.episodeId === episodeId && wsState.activeOptions === optionsKey) return { ...wsState.active };
    throw new EpisodeExportError(
      "RENDER_BUSY",
      wsState.active.episodeId === episodeId
        ? "A rough cut with different options is already rendering for this episode; try again shortly."
        : "Another rough cut is rendering; try again shortly.",
    );
  }
  const id = newId("exp");
  const task: RoughCutStatus = {
    id,
    episodeId,
    state: "rendering",
    error: null,
    videoUrl: null,
    manifestUrl: null,
    captionPositions: [],
  };
  wsState.active = task;
  wsState.activeOptions = optionsKey;
  wsState.tasks.set(id, task);
  try {
    if (options.burnCaptions) {
      try {
        const { stdout: filters } = await runMedia("quick", "ffmpeg", ["-hide_banner", "-filters"], {
          encoding: "utf8",
          windowsHide: true,
        });
        if (!/^\s*\S+\s+subtitles\s/m.test(filters))
          throw new Error("missing subtitles filter");
      } catch {
        throw new EpisodeExportError(
          "EXPORT_FAILED",
          "Burn-in unavailable: ffmpeg's subtitles filter is not installed.",
        );
      }
    }
    if (options.sourceCredits && !(await canDrawText()))
      throw new EpisodeExportError(
        "EXPORT_FAILED",
        "Source credits unavailable: ffmpeg's drawtext filter is not installed.",
      );
    const show: ShowInputs = { intro: null, outro: null, music: null };
    for (const part of ["intro", "outro", "music"] as const)
      if (options[part]) show[part] = await showPartForRender(part);
    const selection = await select(episodeId);
    cleanStaging(episodeId);
    const missing = selection.entries
      .filter((e) => !e.take)
      .map((e) => ({
        position: e.slot.position,
        jobId: e.slot.kept_job_id,
        reason: e.reason,
      }));
    if (options.missing === "block" && missing.length)
      throw new EpisodeExportError(
        "MISSING_OUTPUTS",
        `Rough cut blocked: ${missing.map((m) => `slot ${m.position} (${m.reason})`).join("; ")}`,
        { missing },
      );
    if (!selection.entries.some((e) => e.take) && options.missing !== "slate")
      throw new EpisodeExportError(
        "NO_KEPT_TAKES",
        "No usable takes to render.",
      );
    if (!selection.entries.length)
      throw new EpisodeExportError("NO_KEPT_TAKES", "No slots to render.");
    const capturedCtx = getStudioContext();
    const runRender = () => render(selection, options, id, show);
    void (capturedCtx ? runWithStudioContext(capturedCtx, runRender) : runRender()).then(
      (result) => {
        if (wsState.active === task) { wsState.active = null; wsState.activeOptions = null; }
        Object.assign(task, result, { state: "complete" });
      },
      (error) => {
        if (wsState.active === task) { wsState.active = null; wsState.activeOptions = null; }
        Object.assign(task, {
          state: "failed",
          error: (error as Error).message,
        });
      },
    );
    return { ...task };
  } catch (error) {
    wsState.tasks.delete(id);
    if (wsState.active === task) { wsState.active = null; wsState.activeOptions = null; }
    throw error;
  }
}

/** Read only published manifests; staging and other export schemas are never history. */
export function listRoughCuts(episodeId: string) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(episodeId) ||
    !getDb().prepare("SELECT id FROM episodes WHERE id = ?").get(episodeId)
  ) {
    throw new EpisodeExportError("EPISODE_NOT_FOUND", "Episode not found.");
  }
  const root = path.join(paths.exports, episodeId);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      if (!entry.isDirectory() || !/^exp_[A-Za-z0-9_-]+$/.test(entry.name))
        return [];
      const dir = path.join(root, entry.name);
      try {
        const manifestPath = path.join(dir, "manifest.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (
          manifest.schema !== "h3-studio.episode-rough-cut.v1" ||
          manifest.episode?.id !== episodeId
        )
          return [];
        const names = fs
          .readdirSync(dir)
          .filter((name) => /^(episode|slot-\d+)\.(srt|vtt)$/.test(name));
        const safeFile = (name: string) => {
          const file = path.join(dir, name);
          if (!fs.lstatSync(file).isFile())
            throw new Error("Invalid export file");
          return fileUrl(file);
        };
        return [
          {
            id: entry.name,
            createdAt:
              typeof manifest.created_at === "string"
                ? manifest.created_at
                : fs.statSync(manifestPath).mtime.toISOString(),
            options: manifest.options,
            duration: manifest.output?.duration_s,
            canvas: manifest.canvas ?? {
              width: manifest.output?.width ?? null,
              height: manifest.output?.height ?? null,
              fps: 30,
              aspect: manifest.aspect ?? null,
              size: "720p",
            },
            videoUrl: safeFile("rough-cut.mp4"),
            manifestUrl: safeFile("manifest.json"),
            captionUrls: names.map((name) => ({ name, url: safeFile(name) })),
          },
        ];
      } catch {
        return [];
      }
    })
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    )
    .slice(0, 100);
}

async function render(
  selection: Selection,
  options: RoughCutOptions,
  id: string,
  show: ShowInputs,
): Promise<{
  videoUrl: string;
  manifestUrl: string;
  captionPositions: number[];
}> {
  const root = path.join(paths.exports, selection.episode.id);
  const staging = path.join(root, `.staging-${id}`);
  const final = path.join(root, id);
  fs.mkdirSync(staging, { recursive: true });
  try {
    const included = selection.entries.filter(
      (e) => e.take || options.missing === "slate",
    );
    const takes = included.flatMap((e) => (e.take ? [e.take] : []));
    const canvas = canvasFor(takes, options);
    const { width, height, fps, aspect } = canvas;
    const rate =
      fps === 24000 / 1001
        ? "24000/1001"
        : fps === 30000 / 1001
          ? "30000/1001"
          : fps === 60000 / 1001
            ? "60000/1001"
            : String(fps);
    const labels = included.some((e) => !e.take) && await canDrawText();
    const segments: Segment[] = [];
    const manifestEntries: unknown[] = [];
    const episodeCues: CaptionCue[] = [];
    const captionPositions: number[] = [];
    // Copied sources and credit text files; removed before the export is published.
    const scratch: string[] = [];
    let offset = 0;
    const frameDuration = (seconds: number) =>
      Math.ceil(seconds * fps - 1e-7) / fps;
    const copyVerified = (from: string, sha256: string, name: string, what: string) => {
      const to = path.join(staging, name);
      fs.copyFileSync(from, to);
      scratch.push(to);
      if (sha256File(to) !== sha256)
        throw new EpisodeExportError(
          "TAMPERED_OUTPUT",
          `${what} changed during export.`,
        );
      return to;
    };
    const level = async (file: string, hasAudio: boolean) => {
      if (!options.levelAudio || !hasAudio) return null;
      const measured = await measureLoudness(file);
      const gain = measured
        ? levelGain(measured, LOUDNESS.targetLufs, LOUDNESS.ceilingDbtp, LOUDNESS.maxLimitDb)
        : 0;
      return {
        measured_lufs: measured?.lufs ?? null,
        measured_true_peak_db: measured?.truePeakDb ?? null,
        gain_db: gain,
        limited_db: measured ? limitNeeded(measured, gain, LOUDNESS.ceilingDbtp) : 0,
      };
    };
    const addClip = (
      file: string,
      info: { hasAudio: boolean },
      duration: number,
      levelling: string,
      overlay: string,
      start = 0,
    ) => segments.push({ kind: "clip", file, hasAudio: info.hasAudio, ...(start > 0 ? { start } : {}), duration, levelling, overlay });
    const bookend = async (part: "intro" | "outro") => {
      const item = show[part];
      if (!item) return null;
      const file = copyVerified(
        item.snapshot.path,
        item.snapshot.sha256,
        `${part}${path.extname(item.snapshot.path)}`,
        `The show ${part}`,
      );
      const info = await probe(file);
      if (!info.durationS || !info.width || !info.height)
        throw new EpisodeExportError(
          "EXPORT_FAILED",
          `The show ${part} could not be read.`,
        );
      const duration = frameDuration(info.durationS);
      const audio = await level(file, info.hasAudio);
      const start = offset;
      addClip(file, info, duration, levelFilter(audio), "");
      offset += duration;
      return {
        name: item.asset.name,
        sha256: item.asset.sha256,
        job_id: item.asset.jobId,
        start_s: start,
        duration_s: duration,
        audio_level: audio,
      };
    };

    const intro = await bookend("intro");
    const slotsStart = offset;
    for (let n = 0; n < included.length; n++) {
      const { slot, take, reason } = included[n];
      if (take) {
        const savedTrim = getTakeTrim(slot.id, take.job.id);
        const validTrim =
          savedTrim &&
          savedTrim.inS >= 0 &&
          savedTrim.outS > savedTrim.inS &&
          savedTrim.inS < take.info.durationS! - 0.1
            ? { inS: savedTrim.inS, outS: Math.min(savedTrim.outS, take.info.durationS!) }
            : null;
        const trimIn = validTrim ? validTrim.inS : 0;
        const duration = frameDuration(validTrim ? validTrim.outS - validTrim.inS : take.info.durationS!);
        const source = copyVerified(
          take.path,
          take.sha256,
          `source-${n}.mp4`,
          `Slot ${slot.position}`,
        );
        const frozen = resolveFrozenSlotValues(take.job);
        let credit: { text: string; shown_s: number; position: "top" | "bottom" } | null = null;
        let overlay = "";
        if (options.sourceCredits && frozen.citation?.trim()) {
          const { text, fontSize } = creditText(frozen.citation, width, height);
          const file = path.join(staging, `credit-${n}.txt`);
          fs.writeFileSync(file, text);
          scratch.push(file);
          const shown = Math.min(CREDIT_SECONDS, duration);
          overlay = `,${creditFilter(file, width, height, fontSize, shown, options.creditPosition)}`;
          credit = { text, shown_s: shown, position: options.creditPosition };
        }
        const audio = await level(source, take.info.hasAudio);
        addClip(source, take.info, duration, levelFilter(audio), overlay, trimIn);
        let captions: { source: string; sha256: string } | null = null;
        try {
          const set = await captionsForTake(slot.id, take.job.id);
          const cues = validTrim
            ? trimCaptionCues(set.cues, trimIn, trimIn + duration)
            : set.cues
                .filter((c) => c.start < duration)
                .map((c) => ({ ...c, end: Math.min(c.end, duration) }));
          fs.writeFileSync(
            path.join(staging, `slot-${slot.position}.srt`),
            formatCaptions(cues, "srt"),
          );
          fs.writeFileSync(
            path.join(staging, `slot-${slot.position}.vtt`),
            formatCaptions(cues, "vtt"),
          );
          captionPositions.push(slot.position);
          episodeCues.push(
            ...cues.map((c) => ({
              ...c,
              start: c.start + offset,
              end: c.end + offset,
            })),
          );
          captions = {
            source: set.source,
            sha256: createHash("sha256")
              .update(JSON.stringify(cues))
              .digest("hex"),
          };
        } catch (error) {
          if (options.burnCaptions)
            throw new EpisodeExportError(
              "MISSING_OUTPUTS",
              `Slot ${slot.position} captions unavailable: ${(error as Error).message}`,
            );
        }
        manifestEntries.push({
          slot_id: slot.id,
          position: slot.position,
          job_id: take.job.id,
          variant_id: take.variantId,
          source_sha256: take.sha256,
          detected_aspect: detectedAspect(take),
          source: {
            width: take.info.width,
            height: take.info.height,
            duration_s: take.info.durationS,
          },
          ...(validTrim ? { trim: { in_s: validTrim.inS, out_s: validTrim.outS } } : {}),
          start_s: offset,
          duration_s: duration,
          transform: options.mode,
          ...frozen,
          provenance: jobExportProvenance(take.job),
          captions,
          credit,
          audio_level: audio,
        });
        offset += duration;
      } else {
        const duration = frameDuration(options.slateSeconds);
        segments.push({ kind: "slate", duration, position: slot.position, label: labels });
        manifestEntries.push({
          slot_id: slot.id,
          position: slot.position,
          slate: true,
          label_rendered: labels,
          reason,
          start_s: offset,
          duration_s: duration,
        });
        offset += duration;
      }
    }
    const slotsEnd = offset;
    const outro = await bookend("outro");
    fs.writeFileSync(
      path.join(staging, "episode.srt"),
      formatCaptions(episodeCues, "srt"),
    );
    fs.writeFileSync(
      path.join(staging, "episode.vtt"),
      formatCaptions(episodeCues, "vtt"),
    );
    let music: Record<string, unknown> | null = null;
    let bed: MusicBed | null = null;
    if (show.music) {
      // The bed sits at a fixed loudness well below the levelled speech.
      const file = copyVerified(
        show.music.snapshot.path,
        show.music.snapshot.sha256,
        `music${path.extname(show.music.snapshot.path)}`,
        "The show music",
      );
      const measured = await measureLoudness(file);
      const gain = measured
        ? levelGain(measured, LOUDNESS.musicLufs, LOUDNESS.musicCeilingDbtp)
        : -20;
      const duck = options.duckMusic !== false;
      bed = { file, gainDb: gain, start: slotsStart, duration: slotsEnd - slotsStart, total: offset, duck };
      music = {
        name: show.music.asset.name,
        sha256: show.music.asset.sha256,
        start_s: slotsStart,
        duration_s: bed.duration,
        measured_lufs: measured?.lufs ?? null,
        gain_db: gain,
        target_lufs: LOUDNESS.musicLufs,
        ducked: duck,
      };
    }
    const graph = buildRoughCutGraph({
      canvas: { width, height, rate },
      mode: options.mode,
      segments,
      music: bed,
      captionsFile: options.burnCaptions ? path.join(staging, "episode.srt") : null,
    });
    const out = path.join(staging, "rough-cut.mp4");
    await ffmpeg([
      ...graph.inputs,
      "-filter_complex",
      graph.filterComplex,
      "-map",
      "[v]",
      "-map",
      "[a]",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      out,
    ], "render");
    const output = await probe(out);
    for (const file of scratch) fs.rmSync(file, { force: true });
    const files = fs.readdirSync(staging).map((name) => ({
      name,
      bytes: fs.statSync(path.join(staging, name)).size,
      sha256: sha256File(path.join(staging, name)),
    }));
    const manifest = {
      created_at: new Date().toISOString(),
      canvas,
      files,
      schema: "h3-studio.episode-rough-cut.v1",
      episode: selection.episode,
      options,
      aspect,
      audio: options.levelAudio
        ? {
            levelled: true,
            target_lufs: LOUDNESS.targetLufs,
            true_peak_ceiling_db: LOUDNESS.ceilingDbtp,
          }
        : { levelled: false },
      intro,
      outro,
      music,
      entries: manifestEntries,
      skipped: selection.entries
        .filter((e) => !e.take && options.missing === "skip")
        .map((e) => ({
          slot_id: e.slot.id,
          position: e.slot.position,
          reason: e.reason,
        })),
      output: {
        sha256: sha256File(out),
        duration_s: output.durationS,
        width: output.width,
        height: output.height,
      },
    };
    fs.writeFileSync(
      path.join(staging, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    fs.renameSync(staging, final);
    return {
      videoUrl: fileUrl(path.join(final, "rough-cut.mp4")),
      manifestUrl: fileUrl(path.join(final, "manifest.json")),
      captionPositions,
    };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
