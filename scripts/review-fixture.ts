/**
 * Isolated developer review fixture for H3 Studio (I12A).
 *
 * WHAT THIS IS
 *   A throw-away, loopback-only server that runs the REAL app (real Hono HTTP routes, real
 *   services, real SQLite schema/migrations, real job runner) against a fresh temporary data
 *   directory, with every provider network call replaced by an in-process mock. It exists so a
 *   reviewer can click through Generate / Episode / Library / Characters / Usage on a desktop
 *   and a phone without touching production data, real keys or real money.
 *
 * WHAT THIS IS NOT
 *   Not a mock frontend, not an HTML mock-up, not a benchmark of generated media quality.
 *   Media bytes are synthetic (ffmpeg test tones + test patterns) and only prove that the
 *   real pipeline moves files end to end.
 *
 * SAFETY MODEL (all enforced in code below)
 *   - Data dir is always a fresh `mkdtemp` directory under `os.tmpdir()`, set into
 *     H3_STUDIO_DATA_DIR BEFORE any app/core module is imported. No `--data-dir` flag exists,
 *     nothing is copied from `./data` or the user's home, and the script refuses to boot if the
 *     resolved data dir is not inside its own temp root.
 *   - `globalThis.fetch` is replaced with a throwing guard BEFORE the app is imported. Only the
 *     documented MiniMax, ElevenLabs and synthetic-CDN routes are answered; every other
 *     outbound URL throws. There is deliberately no fallback to the real fetch.
 *   - No API key is read from the environment. Fake keys are seeded through the existing
 *     Settings routes (PUT /api/settings/keys/:provider), so nothing about key handling is
 *     special-cased for the fixture.
 *   - Budgets stay enabled and small.
 *   - Binds 127.0.0.1 on an ephemeral port. H3_STUDIO_PUBLIC_URL and H3_STUDIO_HOSTS are
 *     cleared so /api/mcp-config and /api/health can only ever point at this fixture.
 *   - The temp directory is never deleted by this script: a parent review session can inspect
 *     the DB, jobs, logs and lease. Remove it yourself when you are done (see STOP below).
 *
 * RUN
 *   node --import tsx scripts/review-fixture.ts
 *   (needs a built dashboard: `npm run build:web`, or `npm run build` for everything)
 *
 *   OPT-IN full-v1 review fixture (same isolation, still `$0`, default mode unchanged):
 *   node --import tsx scripts/review-fixture.ts --full-v1
 *   Adds: two deliberately
 *   unresolved provider submissions (MiniMax SUBMISSION_UNKNOWN + ElevenLabs TTS unknown), and
 *   1,005 explicitly fictional legacy/canceled history-only rows for full-history/CSV/paging
 *   review. The two unresolved jobs are seeded through the normal services + runner, with the
 *   mock provider answering and then dropping the response. No invoice is fabricated, no media
 *   is rendered for the history rows, and no operator closure is applied automatically.
 *
 * STOP
 *   The lease JSON prints `pid`. Stop it explicitly:
 *     Stop-Process -Id <pid>              (Windows)
 *     kill <pid>                          (POSIX)
 *   Then delete the temp folder named in the lease's `tempRoot` when you no longer need it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------- opt-in full review mode

/** The only extra mode switch. Absence means the unchanged I12A demo fixture. */
export const FULL_V1_FLAG = "--full-v1";

/** 1,005 intentionally fictional history-only rows (full history / CSV / paging review). */
export const FULL_V1_HISTORY_ROWS = 1005;

export function fullV1Requested(argv: readonly string[] = process.argv.slice(2)): boolean {
  return argv.includes(FULL_V1_FLAG);
}

// ---------------------------------------------------------------- mock network surface

/** The only hosts the fixture will answer. Everything else throws (never falls back). */
export const FIXTURE_HOSTS = {
  minimax: "api.minimax.io",
  elevenlabs: "api.elevenlabs.io",
  /** Reserved TLD: cannot resolve, and the guard answers it before DNS would ever be consulted. */
  cdn: "cdn.h3-review-fixture.invalid",
} as const;

export type MockRoute = "minimax" | "elevenlabs" | "cdn" | null;

/** Classify an outbound URL. `null` means "not mocked"; callers must refuse it. */
export function classifyMockUrl(raw: string): MockRoute {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (host === FIXTURE_HOSTS.minimax) return "minimax";
  if (host === FIXTURE_HOSTS.elevenlabs) return "elevenlabs";
  if (host === FIXTURE_HOSTS.cdn) return "cdn";
  return null;
}

export class UnmockedNetworkError extends Error {
  constructor(method: string, url: string) {
    super(
      `[review-fixture] refused outbound request ${method} ${url} — this fixture only answers mocked MiniMax/ElevenLabs/synthetic-CDN traffic and never falls back to the real network.`,
    );
    this.name = "UnmockedNetworkError";
  }
}

// ---------------------------------------------------------------- temp layout

export type FixtureDirs = { root: string; dataDir: string; cacheDir: string; logDir: string };

/**
 * Fresh ephemeral workspace. Everything the fixture writes lives under `root`, and `root` is
 * always a unique directory inside `os.tmpdir()`.
 */
export function makeFixtureTempRoot(prefix = "h3-review-fixture-"): FixtureDirs {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const tmp = path.resolve(os.tmpdir());
  const rel = path.relative(tmp, path.resolve(root));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`[review-fixture] refusing to use a data dir outside os.tmpdir(): ${root}`);
  }
  const dirs: FixtureDirs = {
    root,
    dataDir: path.join(root, "data"),
    cacheDir: path.join(root, "mock-cache"),
    logDir: path.join(root, "logs"),
  };
  for (const d of [dirs.dataDir, dirs.cacheDir, dirs.logDir]) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

/** True when `p` resolves inside `parent` (used for the data-dir and cache-dir guards). */
export function isInside(parent: string, p: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(p));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// ---------------------------------------------------------------- small utilities

const sha256Hex = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function ffmpeg(args: string[]): void {
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { windowsHide: true, maxBuffer: 16 << 20 });
}

type ProbedMedia = { durationS: number | null; width: number | null; height: number | null; hasAudio: boolean; hasVideo: boolean };

function ffprobe(file: string): ProbedMedia {
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file],
    { windowsHide: true, encoding: "utf8", maxBuffer: 4 << 20 },
  );
  const j = JSON.parse(out) as {
    format?: { duration?: string };
    streams?: { codec_type?: string; width?: number; height?: number }[];
  };
  const v = j.streams?.find((s) => s.codec_type === "video");
  const dur = j.format?.duration ? Number(j.format.duration) : NaN;
  return {
    durationS: Number.isFinite(dur) ? dur : null,
    width: v?.width ?? null,
    height: v?.height ?? null,
    hasAudio: !!j.streams?.some((s) => s.codec_type === "audio"),
    hasVideo: !!v,
  };
}

/**
 * Synthetic 768P raw-take envelope (fixture-only; mirrors the base_video acceptance rules the
 * 2K regeneration path checks against the parent take). A 768P fixture take must be 24 fps with
 * an audio track, both sides multiples of 32, a pixel AREA inside [768×768 .. 1344×768], and a
 * counted frame total between 107 and 362 in 17-frame steps.
 */
export const RAW_768 = {
  fps: 24,
  block: 32,
  minArea: 589_824, // 768 × 768
  maxArea: 1_032_192, // 1344 × 768
  minFrames: 107,
  maxFrames: 362,
  frameStep: 17,
} as const;

export type TakePlan = { width: number; height: number; frames: number; durationS: number };

/** Requested 4–15 s, quantised onto the fixture's 17-frame grid inside 107..362 frames. */
export function syntheticFrameCount(requestedSeconds: number): number {
  const seconds = Number.isFinite(requestedSeconds) ? Math.min(15, Math.max(4, requestedSeconds)) : 6;
  const natural = Math.round(seconds * RAW_768.fps);
  const maxSteps = Math.floor((RAW_768.maxFrames - RAW_768.minFrames) / RAW_768.frameStep);
  const steps = Math.min(maxSteps, Math.max(0, Math.round((natural - RAW_768.minFrames) / RAW_768.frameStep)));
  return RAW_768.minFrames + steps * RAW_768.frameStep;
}

const snapDown = (n: number) => Math.max(RAW_768.block, Math.floor(n / RAW_768.block) * RAW_768.block);
const snapUp = (n: number) => Math.max(RAW_768.block, Math.ceil(n / RAW_768.block) * RAW_768.block);

/**
 * Dimensions for one synthetic 768P take: honour the requested aspect as closely as the
 * envelope allows (multiples of 32, area inside the base_video window), preferring the larger
 * frame when two candidates are equally faithful. 2K plans are simply 2× the 768P plan — the
 * area/frame envelope applies to 768P fallback bases, not to finished 2K takes.
 */
export function outputDimensions(ratio: string | null | undefined, resolution: "768P" | "2K", fallback?: { width: number | null; height: number | null }): { width: number; height: number } {
  const r = ratio && /^\d+:\d+$/.test(ratio) ? ratio : null;
  let aspect: number;
  if (r) {
    const [a, b] = r.split(":").map(Number);
    aspect = a / b;
  } else if (fallback?.width && fallback?.height && fallback.width > 0 && fallback.height > 0) {
    aspect = fallback.width / fallback.height;
  } else {
    aspect = 16 / 9;
  }
  if (!Number.isFinite(aspect) || aspect <= 0) aspect = 16 / 9;

  let best: { width: number; height: number; area: number; error: number } | null = null;
  for (let h = 256; h <= 1536; h += RAW_768.block) {
    const ideal = h * aspect;
    for (const w of new Set([snapDown(ideal), snapUp(ideal)])) {
      if (w < 256 || w > 5760) continue;
      const area = w * h;
      if (area < RAW_768.minArea || area > RAW_768.maxArea) continue;
      const error = Math.abs(Math.log(w / h) - Math.log(aspect));
      if (!best || error < best.error - 1e-9 || (Math.abs(error - best.error) <= 1e-9 && area > best.area)) {
        best = { width: w, height: h, area, error };
      }
    }
  }
  // The envelope always has a solution for aspects in [0.4, 2.5]; fall back defensively.
  const base = best ?? { width: 1024, height: 576 };
  return resolution === "2K" ? { width: base.width * 2, height: base.height * 2 } : { width: base.width, height: base.height };
}

/** Everything the renderer needs: geometry plus the exact frame count the file will carry. */
export function rawTakePlan(
  ratio: string | null | undefined,
  resolution: "768P" | "2K",
  requestedSeconds: number,
  fallback?: { width: number | null; height: number | null },
): TakePlan {
  const dims = outputDimensions(ratio, resolution, fallback);
  const frames = syntheticFrameCount(requestedSeconds);
  return { width: dims.width, height: dims.height, frames, durationS: +(frames / RAW_768.fps).toFixed(6) };
}

/**
 * Render one deterministic synthetic take: 24 fps H.264 + AAC, exactly `plan.frames` frames and
 * exactly the same audio duration. The frame count is requested explicitly so encoder padding can
 * never drift the file outside the acceptance window; the BILLED quantity stays the requested
 * duration (see usageFor), never this file length.
 */
export function renderTakeFile(dir: string, key: string, plan: TakePlan, o: { hue: number; toneHz: number }): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${key}.mp4`);
  if (fs.existsSync(file)) return file;
  const tmp = `${file}.${process.pid}.tmp.mp4`;
  const seconds = plan.durationS.toFixed(6);
  ffmpeg([
    "-f", "lavfi", "-i", `testsrc2=s=${plan.width}x${plan.height}:r=${RAW_768.fps}:d=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=${o.toneHz}:sample_rate=48000:duration=${seconds}`,
    "-frames:v", String(plan.frames),
    "-t", seconds,
    "-vf", `hue=h=${o.hue},format=yuv420p`,
    "-r", String(RAW_768.fps), "-g", String(RAW_768.fps),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    tmp,
  ]);
  fs.renameSync(tmp, file);
  return file;
}

// ---------------------------------------------------------------- the mock provider

export type MockCounters = Record<string, number>;

export type MockRequestFact = { at: number; route: string; method: string; endpoint: string };

/** One-shot ambiguous-transport injection, used by the opt-in full-v1 seed only. */
export type MockFaultTarget = "minimax.create" | "elevenlabs.tts";

export type MockProvider = {
  /** Drop-in replacement for globalThis.fetch. Throws on any unmocked URL. */
  fetch: typeof fetch;
  counters: MockCounters;
  /** Rolling list of answered calls (no request bodies, no keys). */
  log: () => MockRequestFact[];
  /** Media cache paths currently materialised. */
  cachedMedia: () => string[];
  /** Arm a one-shot fault: the mock records the provider object, then throws before replying. */
  armFault: (target: MockFaultTarget) => void;
  /** Last provider task created by the mock (fake remote ID; safe to expose in the lease). */
  lastTaskId: () => string | null;
  /** Last official history item + its audio cache file (fake IDs; the file is fixture-only). */
  lastHistoryItem: () => { historyItemId: string; requestId: string; audioFile: string } | null;
};

type MockHistoryItem = {
  history_item_id: string;
  request_id: string;
  date_unix: number;
  character_count_change_from: number;
  character_count_change_to: number;
  voice_id: string;
  model_id: string;
  text: string;
  settings: Record<string, unknown> | null;
  source: "TTS";
  content_type: "audio/mpeg";
  voice_name: string | null;
};

/**
 * Fields the read-only lease view may expose. It is an allowlist on purpose: the on-disk lease
 * never carries keys, and the live view must not be able to start carrying them either.
 */
const LEASE_VIEW_FIELDS = [
  "fixture",
  "isolated",
  "note",
  "pid",
  "url",
  "host",
  "port",
  "tempRoot",
  "dataDir",
  "mediaCacheDir",
  "leasePath",
  "logs",
  "mode",
  "health",
  "stop",
] as const;

/**
 * `GET /__fixture/lease` answer. The on-disk lease is a STARTUP snapshot, so returning it
 * verbatim made mock counters look frozen while the parent generated takes. This view keeps the
 * startup identity + seed summary but always reports the LIVE counters and request facts of the
 * running process. Read-only and key-free: only allowlisted lease fields survive, request facts
 * carry route/method/path (no bodies, no script text, no signed CDN URLs).
 */
export function liveLeaseView(
  base: Record<string, any>,
  live: { counters: MockCounters; calls: MockRequestFact[]; cachedMediaCount: number; at?: number },
): Record<string, any> {
  const view: Record<string, any> = {};
  for (const f of LEASE_VIEW_FIELDS) if (base[f] !== undefined) view[f] = base[f];
  const counters = { ...live.counters };
  const totalRequests = Object.values(counters).reduce((a, b) => a + b, 0);
  view.readOnly = true;
  view.live = true;
  view.countersUpdatedAt = new Date(live.at ?? Date.now()).toISOString();
  view.modelMockCounters = counters;
  view.network = { ...(base.network ?? {}), mockCounters: counters };
  // The startup values stay visible but explicitly labelled, so a stale zero can never be
  // mistaken for current activity.
  view.startupMockCounters = base.modelMockCounters ?? null;
  view.mockCalls = {
    totalRequests,
    tracked: live.calls.length,
    recent: live.calls.slice(-25).map((c) => ({ at: new Date(c.at).toISOString(), route: c.route, method: c.method, endpoint: c.endpoint })),
  };
  view.cachedMediaCount = live.cachedMediaCount;
  view.seeded = base.seeded ?? null; // startup seed summary (ids/state/spend), never regenerated
  return view;
}

/**
 * The exact body `GET /__fixture/lease` serves: read the startup lease from disk (identity, seed
 * summary, stop instructions) and overlay the live provider counters/facts of this process.
 */
export function readLiveLease(
  leasePath: string,
  live: { counters: MockCounters; calls: MockRequestFact[]; cachedMediaCount: number; at?: number },
): Record<string, any> {
  return liveLeaseView(JSON.parse(fs.readFileSync(leasePath, "utf8")), live);
}

const VOICES = [
  { voice_id: "vx_fixture_anchor", name: "Marlow Fenn (fixture clone)", category: "cloned", description: "Synthetic clone used by the review fixture.", labels: { accent: "American", use_case: "narration", fixture: "1" }, preview_url: null },
  { voice_id: "vx_fixture_narrator", name: "Fixture Narrator", category: "premade", description: "Synthetic premade narrator.", labels: { accent: "British", use_case: "narration" }, preview_url: null },
  { voice_id: "vx_fixture_alt", name: "Fixture Alt", category: "premade", description: "Synthetic alternate voice.", labels: { accent: "American", use_case: "conversational" }, preview_url: null },
];

const MODELS = [
  { model_id: "eleven_v4", name: "Eleven v4", can_do_text_to_speech: true, maximum_text_length_per_request: 10_000, model_rates: { character_cost_multiplier: 1 } },
  { model_id: "eleven_flash_v2_5", name: "Eleven Flash v2.5", can_do_text_to_speech: true, maximum_text_length_per_request: 40_000, model_rates: { character_cost_multiplier: 0.5 } },
  { model_id: "eleven_flash_v2", name: "Eleven Flash v2", can_do_text_to_speech: true, maximum_text_length_per_request: 30_000, model_rates: { character_cost_multiplier: 0.5 } },
  { model_id: "eleven_multilingual_v2", name: "Eleven Multilingual v2", can_do_text_to_speech: true, maximum_text_length_per_request: 10_000, model_rates: { character_cost_multiplier: 1 } },
  { model_id: "eleven_v4_turbo", name: "Eleven v4 Turbo (dialogue only)", can_do_text_to_speech: false, maximum_text_length_per_request: 10_000 },
];

type MockTask = {
  id: string;
  kind: "generate" | "regeneration";
  /** The original request body, kept so a regeneration reports the source request's roles. */
  body: any;
  /** Duration / ratio / resolution resolved from the request (or its source task). */
  durationS: number;
  ratio: string | null;
  resolution: "768P" | "2K";
  refDims: { width: number | null; height: number | null } | null;
  polls: number;
  outputKey: string;
  usage: Record<string, number>;
  file: string;
};

type MockUpload = { fileId: string; durationS: number | null; width: number | null; height: number | null };

/**
 * Build the mocked provider surface. Pure with respect to the network: it renders media into
 * `cacheDir` and answers from memory; it never opens a socket and never calls the real fetch.
 */
export function createMockProvider(opts: { cacheDir: string }): MockProvider {
  const { cacheDir } = opts;
  const takesDir = path.join(cacheDir, "takes");
  const ttsDir = path.join(cacheDir, "tts");
  const uploadsDir = path.join(cacheDir, "uploads");
  for (const d of [takesDir, ttsDir, uploadsDir]) fs.mkdirSync(d, { recursive: true });

  const counters: MockCounters = {};
  const timeline: { at: number; route: string; method: string; endpoint: string }[] = [];
  const tasks = new Map<string, MockTask>();
  const uploads = new Map<string, MockUpload>();
  const history: MockHistoryItem[] = [];
  const historyAudio = new Map<string, string>();
  let uploadSeq = 0;
  let historySeq = 0;
  let historyFrom = 2400;
  let lastTaskId: string | null = null;
  let lastHistoryItem: MockHistoryItem | null = null;
  let nextFault: MockFaultTarget | null = null;

  const bump = (route: string) => {
    counters[route] = (counters[route] ?? 0) + 1;
  };

  const consumeFault = (target: MockFaultTarget): boolean => {
    if (nextFault !== target) return false;
    nextFault = null;
    return true;
  };

  // ---- media rendering (deterministic per request) ----

  function renderTake(key: string, plan: TakePlan, o: { hue: number; toneHz: number }): string {
    return renderTakeFile(takesDir, key, plan, o);
  }

  function renderSpeech(text: string, voiceId: string, modelId: string): { file: string; seconds: number } {
    const key = sha256Hex(`${voiceId}|${modelId}|${text}`).slice(0, 24);
    const file = path.join(ttsDir, `${key}.mp3`);
    const seconds = Math.max(2.2, Math.min(13, [...text].length / 15 + 1.2));
    if (!fs.existsSync(file)) {
      const hz = 420 + (parseInt(key.slice(0, 2), 16) % 6) * 45; // speech-ish tone, distinct from H3's native bed
      const tmp = `${file}.${process.pid}.tmp.mp3`;
      ffmpeg([
        "-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=44100:duration=${seconds.toFixed(3)}`,
        "-af", "tremolo=f=4.5:d=0.75,volume=0.55",
        "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", "-ac", "1",
        tmp,
      ]);
      fs.renameSync(tmp, file);
    }
    const probed = ffprobe(file);
    return { file, seconds: probed.durationS ?? seconds };
  }

  function cacheUpload(fileId: string, bytes: Buffer, name: string): MockUpload {
    const file = path.join(uploadsDir, `${fileId}-${name.replace(/[^\w.\-]+/g, "_")}`);
    fs.writeFileSync(file, bytes);
    const pr = ffprobe(file);
    const meta: MockUpload = { fileId, durationS: pr.durationS, width: pr.width, height: pr.height };
    uploads.set(fileId, meta);
    return meta;
  }

  // ---- usage derivation from the ORIGINAL request roles ----

  /**
   * Billed quantities come from the request's own content roles, separately from the quote:
   * images are counted by image_url roles, input seconds by video/audio roles, and `base_video`
   * is excluded (it is the already-billed 768P take being upgraded, not new input).
   */
  function usageFor(body: any, outputSeconds: number): Record<string, number> {
    let images = 0;
    let inputVideoSeconds = 0;
    let inputAudioSeconds = 0;
    const content = Array.isArray(body?.content) ? body.content : [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "image_url") images++;
      if (item.type === "video_url" && item.role !== "base_video") {
        const m = /^mm_file:\/\/(\d+)$/.exec(String(item.video_url?.url ?? ""));
        inputVideoSeconds += (m && uploads.get(m[1])?.durationS) || 0;
      }
      if (item.type === "audio_url") {
        const m = /^mm_file:\/\/(\d+)$/.exec(String(item.audio_url?.url ?? ""));
        inputAudioSeconds += (m && uploads.get(m[1])?.durationS) || 0;
      }
    }
    return {
      output_seconds: outputSeconds,
      input_seconds: +inputVideoSeconds.toFixed(3),
      input_audio_seconds: +inputAudioSeconds.toFixed(3),
      input_image_count: images,
      total_seconds: +(outputSeconds + inputVideoSeconds).toFixed(3),
    };
  }

  function takeFor(task: MockTask): string {
    // The 768P envelope is derived from the REQUESTED (billed) duration; the file's exact frame
    // count is a synthetic encoder fact and never feeds the billed quantity.
    const plan = rawTakePlan(task.ratio, task.resolution, task.durationS, task.refDims ?? undefined);
    const seed = parseInt(task.outputKey.slice(0, 6), 16);
    return renderTake(task.outputKey, plan, {
      hue: seed % 360,
      toneHz: 170 + (seed % 5) * 30, // native H3 bed, deliberately not the voice tone
    });
  }

  /** Request facts resolved once, from the request (or, for a regeneration, from its source task). */
  function taskFacts(kind: MockTask["kind"], body: any) {
    const source = kind === "regeneration" && typeof body?.source_task_id === "string" ? tasks.get(String(body.source_task_id)) : null;
    const seconds = Math.max(4, Math.min(15, Number(source?.durationS ?? body?.duration) || 6));
    const resolution: "768P" | "2K" = (source?.resolution ?? body?.resolution) === "2K" ? "2K" : "768P";
    const ratio = typeof (source?.ratio ?? body?.ratio) === "string" ? String(source?.ratio ?? body?.ratio) : null;
    const ref = Array.isArray(body?.content) ? body.content.find((i: any) => i?.type === "video_url" && i.role === "reference_video") : null;
    const refId = ref ? /^mm_file:\/\/(\d+)$/.exec(String(ref.video_url?.url ?? ""))?.[1] : null;
    const refMeta = refId ? uploads.get(refId) : null;
    return { seconds, resolution, ratio, refDims: refMeta ? { width: refMeta.width, height: refMeta.height } : source?.refDims ?? null, sourceBody: source?.body ?? null };
  }

  function createTask(kind: MockTask["kind"], body: any): string {
    const outputKey = sha256Hex(`${kind}|${JSON.stringify(body)}`).slice(0, 32);
    const id = `mmtask_${outputKey.slice(0, 20)}`;
    const facts = taskFacts(kind, body);
    tasks.set(id, {
      id,
      kind,
      body,
      durationS: facts.seconds,
      ratio: facts.ratio,
      resolution: facts.resolution,
      refDims: facts.refDims,
      polls: 0,
      outputKey,
      usage: usageFor(facts.sourceBody ?? body, facts.seconds),
      file: "",
    });
    lastTaskId = id;
    return id;
  }

  // ---- handlers ----

  function minimax(req: Request, url: URL): Response | Promise<Response> {
    const p = url.pathname;
    if (req.method === "POST" && p === "/v1/files/upload") {
      return (async () => {
        const form = await req.formData();
        const blob = form.get("file");
        if (!(blob instanceof Blob)) return jsonResponse(400, { base_resp: { status_code: 1004, status_msg: "missing file" } });
        const bytes = Buffer.from(await blob.arrayBuffer());
        const fileId = String(parseInt(sha256Hex(bytes).slice(0, 14), 16));
        cacheUpload(fileId, bytes, (blob as File).name || `upload-${++uploadSeq}`);
        bump("minimax.upload");
        // The client reads `file_id` from the raw text so int64 ids keep precision.
        return new Response(JSON.stringify({ file: { file_id: fileId }, base_resp: { status_code: 0, status_msg: "success" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })();
    }
    if (req.method === "POST" && p === "/v2/video_generation") {
      return (async () => {
        const body = JSON.parse((await req.text()) || "{}");
        const id = createTask("generate", body);
        bump("minimax.create");
        // Full-v1 seed: the provider accepted and stored the task, but the local caller never
        // learns the ID. That is a real ambiguous transport outcome, not a rejection.
        if (consumeFault("minimax.create")) throw new TypeError("fetch failed (fixture: ambiguous MiniMax submission)");
        return jsonResponse(200, { task_id: id, base_resp: { status_code: 0, status_msg: "success" } });
      })();
    }
    if (req.method === "POST" && p === "/v2/video_regeneration") {
      return (async () => {
        const body = JSON.parse((await req.text()) || "{}");
        const id = createTask("regeneration", body);
        bump("minimax.regenerate");
        return jsonResponse(200, { task_id: id, base_resp: { status_code: 0, status_msg: "success" } });
      })();
    }
    if (req.method === "GET" && p === "/v2/query/video_generation") {
      bump("minimax.keycheck");
      return jsonResponse(200, { total: tasks.size, items: [], base_resp: { status_code: 0, status_msg: "success" } });
    }
    const q = /^\/v2\/query\/video_generation\/(.+)$/.exec(p);
    if (req.method === "GET" && q) {
      const task = tasks.get(decodeURIComponent(q[1]));
      if (!task) return jsonResponse(404, { type: "error", error: { type: "not_found", message: `no task ${q[1]}`, http_code: 404 } });
      task.polls++;
      bump("minimax.query");
      if (task.polls < 2) {
        return jsonResponse(200, {
          task: {
            id: task.id,
            model: "MiniMax-H3",
            status: "running",
            created_at: Math.floor(Date.now() / 1000),
            // Read metadata is not model output: it lets read-only reconciliation prove model,
            // task type, window and requested duration while still refusing content identity.
            duration: task.durationS,
            resolution: task.resolution,
            ratio: task.ratio ?? undefined,
            task_type: task.kind === "regeneration" ? "regeneration" : "generation",
          },
          base_resp: { status_code: 0 },
        });
      }
      if (!task.file) task.file = takeFor(task);
      return jsonResponse(200, {
        task: {
          id: task.id,
          model: "MiniMax-H3",
          status: "succeeded",
          created_at: Math.floor(Date.now() / 1000),
          content: { url: `https://${FIXTURE_HOSTS.cdn}/takes/${task.outputKey}.mp4` },
          resolution: task.resolution,
          duration: task.durationS,
          ratio: task.ratio ?? undefined,
          // Documented read metadata used by read-only reconciliation. Output metadata cannot
          // prove the original prompt/content, which is exactly why an unbound ID stays unresolved.
          task_type: task.kind === "regeneration" ? "regeneration" : "generation",
          usage: task.usage,
        },
        base_resp: { status_code: 0 },
      });
    }
    const del = /^\/v2\/video_generation\/(.+)$/.exec(p);
    if (req.method === "DELETE" && del) {
      const id = decodeURIComponent(del[1]);
      const task = tasks.get(id);
      if (task) tasks.set(id, { ...task, polls: -1 });
      bump("minimax.cancel");
      return jsonResponse(200, { action: "cancel", status: "cancelled", base_resp: { status_code: 0 } });
    }
    return jsonResponse(404, { type: "error", error: { type: "unmocked_endpoint", message: `${req.method} ${p}`, http_code: 404 } });
  }

  function elevenlabs(req: Request, url: URL): Response | Promise<Response> {
    const p = url.pathname;
    if (req.method === "GET" && p === "/v1/user/subscription") {
      bump("elevenlabs.subscription");
      return jsonResponse(200, {
        tier: "creator",
        status: "active",
        character_count: historyFrom,
        character_limit: 40_000,
        next_character_count_reset_unix: 1_793_000_000,
        can_extend_character_limit: false,
        currency: "usd",
      });
    }
    if (req.method === "GET" && p === "/v2/voices") {
      bump("elevenlabs.voices");
      const size = Number(url.searchParams.get("page_size") ?? 100);
      return jsonResponse(200, { voices: VOICES.slice(0, Math.max(1, Math.min(size, VOICES.length))), has_more: false, next_page_token: null, total_count: VOICES.length });
    }
    if (req.method === "GET" && p === "/v1/models") {
      bump("elevenlabs.models");
      return jsonResponse(200, MODELS);
    }
    if (req.method === "POST" && p === "/v1/history") return jsonResponse(405, { detail: { code: "method_not_allowed", message: "GET only" } });
    if (req.method === "GET" && p === "/v1/history") {
      bump("elevenlabs.history");
      const pageSize = Math.max(1, Math.min(100, Math.round(Number(url.searchParams.get("page_size") ?? 20))));
      const voice = url.searchParams.get("voice_id");
      const model = url.searchParams.get("model_id");
      const source = url.searchParams.get("source");
      const after = Number(url.searchParams.get("date_after_unix"));
      const before = Number(url.searchParams.get("date_before_unix"));
      let rows = history.filter(
        (h) =>
          (!voice || h.voice_id === voice) &&
          (!model || h.model_id === model) &&
          (!source || h.source === source) &&
          (!Number.isFinite(after) || h.date_unix >= after) &&
          (!Number.isFinite(before) || h.date_unix <= before),
      );
      // Official list paging is newest-first; `start_after_history_item_id` moves past that item.
      const token = url.searchParams.get("start_after_history_item_id");
      if (token) {
        const at = rows.findIndex((h) => h.history_item_id === token);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      const page = rows.slice(0, pageSize);
      return jsonResponse(200, {
        history: page,
        has_more: rows.length > page.length,
        last_history_item_id: page[page.length - 1]?.history_item_id ?? null,
      });
    }
    const audioRead = /^\/v1\/history\/([^/]+)\/audio$/.exec(p);
    if (req.method === "GET" && audioRead) {
      const id = decodeURIComponent(audioRead[1]);
      const item = history.find((h) => h.history_item_id === id);
      const file = item ? historyAudio.get(item.history_item_id) : null;
      if (!item || !file || !fs.existsSync(file)) {
        return jsonResponse(404, { detail: [{ loc: ["path", "history_item_id"], msg: "Not found", type: "value_error" }] });
      }
      bump("elevenlabs.history_audio");
      return new Response(fs.readFileSync(file), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }
    const itemRead = /^\/v1\/history\/([^/]+)$/.exec(p);
    if (req.method === "GET" && itemRead) {
      const id = decodeURIComponent(itemRead[1]);
      const item = history.find((h) => h.history_item_id === id);
      if (!item) return jsonResponse(404, { detail: [{ loc: ["path", "history_item_id"], msg: "Not found", type: "value_error" }] });
      bump("elevenlabs.history_item");
      return jsonResponse(200, item);
    }
    const tts = /^\/v1\/text-to-speech\/([^/]+)(?:\/with-timestamps)?$/.exec(p);
    if (req.method === "POST" && tts) {
      return (async () => {
        const voiceId = decodeURIComponent(tts[1]);
        const body = JSON.parse((await req.text()) || "{}");
        const text = String(body?.text ?? "");
        const modelId = String(body?.model_id ?? "eleven_flash_v2_5");
        const { file } = renderSpeech(text, voiceId, modelId);
        // Credits actually charged = characters × the model's documented multiplier, which is
        // what ElevenLabs' own history yields. Reported separately from the quote so the job's
        // settle path (history → character-cost header → script estimate) is exercised for real.
        const multiplier = MODELS.find((m) => m.model_id === modelId)?.model_rates?.character_cost_multiplier ?? 1;
        const credits = Math.max(1, Math.round([...text].length * multiplier));
        const requestId = `reqfix_${sha256Hex(`${voiceId}|${modelId}|${text}|${historySeq}`).slice(0, 20)}`;
        const item: MockHistoryItem = {
          history_item_id: `histfix_${++historySeq}`,
          request_id: requestId,
          date_unix: Math.floor(Date.now() / 1000),
          character_count_change_from: historyFrom,
          character_count_change_to: historyFrom + credits,
          voice_id: voiceId,
          model_id: modelId,
          // Documented history fields the real read-only verifier requires. They mirror the
          // request exactly (as the provider's own history does) and never become billed money.
          text,
          settings: body?.voice_settings && typeof body.voice_settings === "object" ? body.voice_settings : null,
          source: "TTS",
          content_type: "audio/mpeg",
          voice_name: VOICES.find((v) => v.voice_id === voiceId)?.name ?? null,
        };
        history.unshift(item);
        historyAudio.set(item.history_item_id, file);
        historyFrom += credits;
        lastHistoryItem = item;
        bump("elevenlabs.tts");
        // Full-v1 seed: the official history item + audio now exist, but the local caller gets
        // no response. Reconciliation can later read that item; this seed never recovers it.
        if (consumeFault("elevenlabs.tts")) throw new TypeError("fetch failed (fixture: ambiguous TTS submission)");
        return new Response(fs.readFileSync(file), {
          status: 200,
          headers: { "content-type": "audio/mpeg", "character-cost": String(credits), "request-id": requestId },
        });
      })();
    }
    return jsonResponse(404, { detail: { code: "unmocked_endpoint", message: `${req.method} ${p}` } });
  }

  function cdn(req: Request, url: URL): Response {
    bump("cdn.download");
    const name = path.basename(url.pathname);
    if (!/^[0-9a-f]{8,64}\.mp4$/.test(name)) return jsonResponse(404, { error: "not a fixture take" });
    const file = path.join(takesDir, name);
    if (!isInside(takesDir, file) || !fs.existsSync(file)) return jsonResponse(404, { error: "unknown take" });
    return new Response(fs.readFileSync(file), { status: 200, headers: { "content-type": "video/mp4", "content-length": String(fs.statSync(file).size) } });
  }

  const fetchImpl = async (input: any, init?: any): Promise<Response> => {
    const req = input instanceof Request ? new Request(input.url, input) : new Request(String(input), init);
    const route = classifyMockUrl(req.url);
    if (!route) throw new UnmockedNetworkError(req.method, req.url);
    const url = new URL(req.url);
    timeline.push({ at: Date.now(), route, method: req.method, endpoint: url.pathname });
    if (timeline.length > 400) timeline.splice(0, timeline.length - 400);
    if (route === "minimax") return minimax(req, url);
    if (route === "elevenlabs") return elevenlabs(req, url);
    return cdn(req, url);
  };

  return {
    fetch: fetchImpl as unknown as typeof fetch,
    counters,
    log: () => [...timeline],
    cachedMedia: () => [...fs.readdirSync(takesDir).map((f) => path.join(takesDir, f)), ...fs.readdirSync(ttsDir).map((f) => path.join(ttsDir, f))],
    armFault: (target: MockFaultTarget) => {
      nextFault = target;
    },
    lastTaskId: () => lastTaskId,
    lastHistoryItem: () => (lastHistoryItem ? { historyItemId: lastHistoryItem.history_item_id, requestId: lastHistoryItem.request_id, audioFile: historyAudio.get(lastHistoryItem.history_item_id) ?? "" } : null),
  };
}

// ---------------------------------------------------------------- seeding

const FIXTURE_CHARACTER = {
  name: "Marlow Fenn",
  role: "felt anchor",
  lookPrompt: "hand-felted wool puppet with visible stitched seams, button eyes, warm studio key light",
  voiceId: "vx_fixture_anchor",
  voiceName: "Marlow Fenn (fixture clone)",
  voiceSettingsByModel: { eleven_flash_v2_5: { stability: 0.42, similarity_boost: 0.71 }, eleven_v4: { stability: 0.5 } },
};

const LOCKED_LOOK = {
  name: "Marlow · felt anchor",
  visualLook: "Hand-felted wool puppet, oatmeal fleece, teal linen shirt, stitched brows, soft key light from camera left.",
  continuityNotes: "Keep the seam stitching on the left cheek, the two-button jacket and the warm 3200K key. No glasses.",
  views: [
    { displayName: "front", viewKind: "front_portrait" },
    { displayName: "three-quarter left", viewKind: "left_threequarter" },
    { displayName: "three-quarter right", viewKind: "right_threequarter" },
  ] as const,
};

const DRAFT_LOOK = {
  name: "Marlow · winter coat (draft)",
  visualLook: "Same felt anchor in a charcoal wool overcoat and rust scarf; same face, seams and eye buttons.",
  continuityNotes: "Draft idea for the winter episode. Coat buttons are wood, not brass.",
};

function log(...parts: unknown[]) {
  const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  process.stdout.write(`[review-fixture] ${line}\n`);
}

/**
 * Boot the isolated fixture. Everything with a side effect lives here so importing this module
 * (for the safety test) is inert.
 */
export async function main(): Promise<void> {
  const started = Date.now();
  const fullV1 = fullV1Requested();

  // ---- 1. isolation, before any app/core import ----
  const dirs = makeFixtureTempRoot();
  process.env.H3_STUDIO_DATA_DIR = dirs.dataDir;
  // Never inherit a production identity: /api/health and /api/mcp-config must only ever point here.
  delete process.env.H3_STUDIO_PUBLIC_URL;
  delete process.env.H3_STUDIO_HOSTS;
  // Fast polling so a mocked take settles in ~1 s instead of minutes. Test-only app switch.
  process.env.H3_STUDIO_FAST_POLL = "1";

  const leasePath = path.join(dirs.root, "lease.json");
  const writeLease = (extra: Record<string, unknown> = {}) => {
    const lease = {
      fixture: "h3-studio-review-fixture",
      isolated: true,
      note: "Loopback-only mock provider fixture. Synthetic media; not a quality benchmark. No production data or keys.",
      pid: process.pid,
      url: extra.url ?? null,
      host: "127.0.0.1",
      tempRoot: dirs.root,
      dataDir: dirs.dataDir,
      mediaCacheDir: dirs.cacheDir,
      leasePath,
      logs: { fixture: path.join(dirs.logDir, "fixture.log"), note: "stdout/stderr of the launched process also carry these lines" },
      ...extra,
    };
    fs.writeFileSync(leasePath, JSON.stringify(lease, null, 2));
    return lease;
  };
  writeLease();

  // ---- 2. the throwing network guard, before app/model code loads ----
  const mock = createMockProvider({ cacheDir: dirs.cacheDir });
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock.fetch;
  process.on("exit", () => {
    globalThis.fetch = realFetch;
  });
  // Prove the guard in THIS process: an unknown host is refused by the mock itself, never
  // passed to the real fetch. The result is metadata only (no URL, no headers).
  let guardProbe: { refused: boolean; errorName: string | null } = { refused: false, errorName: null };
  try {
    await mock.fetch("https://unmocked-guard-probe.h3-review-fixture.invalid/never");
  } catch (e) {
    guardProbe = { refused: e instanceof UnmockedNetworkError, errorName: (e as Error)?.name ?? null };
  }
  if (!guardProbe.refused) throw new Error("[review-fixture] refusing to boot: the fixture network guard did not refuse an unmocked host");

  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const srcBase = pathToFileURL(srcDir + path.sep).href;
  const load = (rel: string) => import(new URL(rel, srcBase).href);

  const { app } = (await load("server/app.js")) as any;
  const pathsMod = (await load("core/paths.js")) as any;
  const dbMod = (await load("core/db.js")) as any;
  const runnerMod = (await load("core/runner.js")) as any;

  if (!isInside(dirs.root, pathsMod.DATA_DIR) || path.resolve(pathsMod.DATA_DIR) === path.resolve(process.cwd(), "data")) {
    throw new Error(`[review-fixture] refusing to boot: DATA_DIR ${pathsMod.DATA_DIR} is not inside ${dirs.root}`);
  }
  if (!fs.existsSync(path.join(pathsMod.paths.web, "index.html"))) {
    throw new Error(`[review-fixture] dashboard build missing at ${pathsMod.paths.web} — run \`npm run build:web\` first.`);
  }

  pathsMod.ensureDirs();
  dbMod.getDb();

  // ---- 3. in-process HTTP helpers (real routes, no sockets) ----
  const HOST = "127.0.0.1";
  const call = async (method: string, pathname: string, body?: unknown): Promise<any> => {
    const headers: Record<string, string> = { host: HOST, "x-h3-studio": "1" };
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await app.fetch(new Request(`http://${HOST}${pathname}`, { method, headers, body: payload }));
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${typeof data === "string" ? data : JSON.stringify(data)}`);
    return data;
  };

  const uploadFile = async (file: string, mime = "application/octet-stream") => {
    const fd = new FormData();
    fd.set("file", new File([fs.readFileSync(file)], path.basename(file), { type: mime }));
    const out = await call("POST", "/api/uploads", fd);
    return out.uploads[0];
  };
  const uploadImage = (file: string) => uploadFile(file, "image/png");

  // ---- 4. fake keys through the real Settings routes ----
  await call("PUT", "/api/settings/keys/minimax", { key: "mm-fixture-key-not-a-real-secret-0001" });
  await call("PUT", "/api/settings/keys/elevenlabs", { key: "el-fixture-key-not-a-real-secret-0002" });
  // Test both connections: this also warms the voice + model caches through the mock.
  await call("POST", "/api/settings/keys/minimax/test");
  await call("POST", "/api/settings/keys/elevenlabs/test");
  await call("PATCH", "/api/settings", { budget: { enabled: true, minimaxUsd: 5, elevenlabsChars: 10_000 } });

  // ---- 5. camera template catalog ----
  const catalog = await call("GET", "/api/motion-presets");

  // ---- 6. synthetic reference views (3 ordered views, H3-valid) ----
  const pngDir = path.join(dirs.root, "refs");
  fs.mkdirSync(pngDir, { recursive: true });
  const viewColors = ["0x2f4f63", "0x6b4f3a", "0x3a5a44"];
  const viewFiles = LOCKED_LOOK.views.map((v, i) => {
    const file = path.join(pngDir, `marlow-${v.viewKind}.png`);
    ffmpeg(["-f", "lavfi", "-i", `gradients=s=512x768:r=1:c0=${viewColors[i]}:c1=0xd8c7a8`, "-frames:v", "1", "-update", "1", file]);
    return file;
  });

  const uploads = [] as { id: string; path: string; name: string }[];
  for (const f of viewFiles) uploads.push(await uploadImage(f));

  // ---- 7. character + locked look + editable draft ----
  const { preset: character } = await call("POST", "/api/presets", {
    name: FIXTURE_CHARACTER.name,
    role: FIXTURE_CHARACTER.role,
    voice_id: FIXTURE_CHARACTER.voiceId,
    voice_name: FIXTURE_CHARACTER.voiceName,
    look_prompt: FIXTURE_CHARACTER.lookPrompt,
    voice_settings_by_model: FIXTURE_CHARACTER.voiceSettingsByModel,
  });

  // Compatibility reference set FIRST (no default look yet, so this is the documented legacy
  // copy path). A locked default look is immutable afterwards, which is the behaviour under test.
  for (const f of viewFiles) await call("POST", `/api/presets/${character.id}/images`, { path: f });

  const createdLook = await call("POST", `/api/presets/${character.id}/looks`, { name: LOCKED_LOOK.name });
  // Copy the uploaded views into the managed asset store in reference order.
  await call("PATCH", `/api/character-looks/${createdLook.look.id}`, { orderedUploadIds: uploads.map((u) => u.id) });
  const withAssets = await call("GET", `/api/character-looks/${createdLook.look.id}`);
  const ordered = withAssets.look.assets.map((a: any, i: number) => ({
    assetSha256: a.assetSha256,
    displayName: LOCKED_LOOK.views[i]?.displayName ?? a.displayName,
    viewKind: LOCKED_LOOK.views[i]?.viewKind ?? "front",
  }));
  await call("PATCH", `/api/character-looks/${createdLook.look.id}`, {
    orderedUploadIds: ordered,
    visualLook: LOCKED_LOOK.visualLook,
    continuityNotes: LOCKED_LOOK.continuityNotes,
  });
  const validated = await call("POST", `/api/character-looks/${createdLook.look.id}/validate`);
  const locked = await call("POST", `/api/character-looks/${createdLook.look.id}/lock`);
  await call("POST", `/api/presets/${character.id}/default-look`, { lookRevisionId: locked.look.id });

  const draft = await call("POST", `/api/presets/${character.id}/looks`, { name: DRAFT_LOOK.name, fromLookRevisionId: locked.look.id });
  await call("PATCH", `/api/character-looks/${draft.look.id}`, {
    name: DRAFT_LOOK.name,
    visualLook: DRAFT_LOOK.visualLook,
    continuityNotes: DRAFT_LOOK.continuityNotes,
  });

  // ---- 8. runner on: mocked jobs settle in about a second ----
  runnerMod.startRunner(250);

  const waitJob = async (jobId: string, timeoutMs = 90_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { job } = await call("GET", `/api/jobs/${jobId}`);
      if (["succeeded", "failed", "canceled"].includes(job.status)) return job;
      if (Date.now() > deadline) throw new Error(`job ${jobId} did not settle (last status ${job.status})`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };

  // ---- 9. one episode: kept Custom, killed template, ready template, empty Custom ----
  const { episode } = await call("POST", "/api/episodes", { title: "The Felt Report — Episode 1", air_date: "2026-11-02", slots: 4 });
  const [slot1, slot2, slot3, slot4] = episode.slots;

  const CUSTOM_SCRIPT = "Good evening. I'm Marlow Fenn, and tonight we're stitching the week back together — one felt seam at a time.";
  const TEMPLATE_SCRIPT = "Here in the workshop, the light does most of the talking. Watch the seams catch it.";
  const READY_SCRIPT = "And this is the desk where every episode starts: a lamp, a ledger, and a pot of too-strong tea.";

  await call("PATCH", `/api/slots/${slot1.id}`, {
    preset_id: character.id,
    script: CUSTOM_SCRIPT,
    citation: "Fixture ledger, entry 12-A (synthetic source)",
    notes: "Custom references lane. Hand-authored run for the review fixture.",
    video_mode: "ref2va",
  });
  const run1 = await call("POST", `/api/slots/${slot1.id}/run`, { idempotencyKey: "fixture-slot-1-run" });
  if (run1.videoError) throw new Error(`slot 1 video: ${run1.videoError.message}`);
  const voice1 = await waitJob(run1.voice.id);
  const video1 = await waitJob(run1.video.id);
  if (video1.status !== "succeeded") throw new Error(`slot 1 video failed: ${video1.error}`);
  await call("POST", `/api/jobs/${video1.id}/verdict`, { verdict: "kept" });

  const lockedPresent = catalog.presets.some((p: any) => p.id === "locked-presenter");
  if (!lockedPresent) throw new Error("locked-presenter template missing from the catalog");
  await call("PATCH", `/api/slots/${slot2.id}`, {
    preset_id: character.id,
    script: TEMPLATE_SCRIPT,
    citation: "Fixture ledger, entry 12-B (synthetic source)",
    notes: "keep the record",
    video_mode: "ref2va",
    motion_preset_id: "locked-presenter",
    look_revision_id: locked.look.id,
    shot_fields: { action: "folding a felt sample", setting: "a lamp-lit workbench", lighting: "warm 3200K key from camera left", look: "oatmeal fleece, teal linen shirt" },
    duration_mode: "explicit",
    requested_duration: 8,
    requested_aspect: "9:16",
    resolution_policy: "preview_first",
    target_resolution: "2K",
    notes_choice: "keep_record",
  });
  const run2 = await call("POST", `/api/slots/${slot2.id}/run`, { idempotencyKey: "fixture-slot-2-run" });
  if (run2.videoError) throw new Error(`slot 2 video: ${run2.videoError.message}`);
  const voice2 = await waitJob(run2.voice.id);
  const video2 = await waitJob(run2.video.id);
  if (video2.status !== "succeeded") throw new Error(`slot 2 video failed: ${video2.error}`);
  await call("POST", `/api/jobs/${video2.id}/verdict`, { verdict: "killed" });

  await call("PATCH", `/api/slots/${slot3.id}`, {
    script: READY_SCRIPT,
    citation: "Fixture ledger, entry 12-C (synthetic source)",
    notes: "Desk top view, no character — ready but not generated.",
    video_mode: "ref2va",
    motion_preset_id: "desk-topview",
    shot_fields: { action: "turning a page in the ledger", setting: "a cluttered desk with a brass lamp", lighting: "single warm desk lamp, deep shadows", look: "ink, brass and dark oak" },
    duration_mode: "auto",
    requested_aspect: "9:16",
    resolution_policy: "preview_first",
    target_resolution: "768P",
    notes_choice: "keep_record",
  });
  // slot4 stays an empty Custom slot on purpose (the "nothing chosen yet" state).

  // ---- 10. one standalone recast take in the Library ----
  const sourceClip = path.join(dirs.root, "recast-source.mp4");
  ffmpeg([
    "-f", "lavfi", "-i", "gradients=s=1280x720:r=24:c0=0x1a2430:c1=0x8a6a4a",
    "-f", "lavfi", "-i", "sine=frequency=210:sample_rate=48000",
    "-t", "5", "-r", "24", "-vf", "format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30",
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", sourceClip,
  ]);
  const sourceUpload = await uploadFile(sourceClip, "video/mp4");
  const recast = await call("POST", "/api/jobs/recast", {
    sourceVideo: sourceUpload.path,
    cast: [{ path: uploads[0].path, name: FIXTURE_CHARACTER.name }],
    mappingPrompt: "The presenter becomes Image 1 (Marlow Fenn), keeping the same felt anchor and stitched seams.",
    resolution: "768P",
    soundtrack: "source",
    label: "Recast · workshop pickup",
  });
  const recastJob = await waitJob(recast.job.id);
  if (recastJob.status !== "succeeded") throw new Error(`recast failed: ${recastJob.error}`);
  await call("POST", `/api/jobs/${recastJob.id}/verdict`, { verdict: "kept" });

  // ---- 11. opt-in full-v1: unresolved submissions + fictional history-only rows ----
  // Everything here still goes through the real services/runner/routes against the temp DB.
  // The mock provider is the only "provider"; it accepts and stores the fake remote objects,
  // then drops the response so the local job genuinely lands in SUBMISSION_UNKNOWN.
  let fullV1Seed: Record<string, any> | null = null;
  if (fullV1) {
    const jobsMod = (await load("core/jobs.js")) as any;
    const provenanceMod = (await load("core/provenance.js")) as any;
    const db = dbMod.getDb();
    const counterDelta = (before: Record<string, number>, after: Record<string, number>): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const delta = (after[key] ?? 0) - (before[key] ?? 0);
        if (delta) out[key] = delta;
      }
      return out;
    };
    const unresolvedRow = async (jobId: string): Promise<any> => {
      const rows = ((await call("GET", "/api/reconciliation/unresolved")).jobs ?? []) as any[];
      const row = rows.find((r) => r.jobId === jobId);
      if (!row) throw new Error(`full-v1 seed: job ${jobId} is not in the unresolved list`);
      return row;
    };

    // (a) MiniMax t2va 4 s request: provider accepted a task, but the local caller never saw
    // the ID. No ledger row is created; the reservation stays open and the fake task is exposed
    // for read-only UI reconciliation only.
    const MM_PROMPT = "Fixture unresolved sample: a felt anchor turns toward a lamp-lit workbench, four seconds, no cuts.";
    const mmCallsBefore = { ...mock.counters };
    mock.armFault("minimax.create");
    const mmRun = await call("POST", "/api/jobs/generate", {
      prompt: MM_PROMPT,
      mode: "t2va",
      aspect: "16:9",
      duration: 4,
      idempotencyKey: "fixture-full-v1-unresolved-minimax-4s",
    });
    const mmJob = await waitJob(mmRun.job.id);
    if (mmJob.status !== "failed" || !/SUBMISSION_UNKNOWN/.test(mmJob.error ?? "")) {
      throw new Error(`full-v1 seed: MiniMax submission did not end SUBMISSION_UNKNOWN (status ${mmJob.status}, error ${mmJob.error})`);
    }
    const mmRemoteTaskId = mock.lastTaskId();
    if (!mmRemoteTaskId) throw new Error("full-v1 seed: the mock provider did not record a fake MiniMax task");
    const mmUnresolved = await unresolvedRow(mmJob.id);
    const mmCalls = counterDelta(mmCallsBefore, mock.counters);
    if (mmUnresolved.reservationState !== "open" || !(mmUnresolved.reservedUsd > 0)) {
      throw new Error(`full-v1 seed: MiniMax reservation is not held (${JSON.stringify({ state: mmUnresolved.reservationState, reservedUsd: mmUnresolved.reservedUsd })})`);
    }

    // (b) ElevenLabs TTS request: the official history item + audio exist, but the response is
    // dropped. The local job keeps its frozen script/model/voice/settings, the raw character
    // count stays held, and no new TTS is needed for the later read-only recovery.
    const EL_TEXT =
      "This line was submitted once. The response never arrived, so the fixture keeps its characters held until an operator reads the official history.";
    const elCallsBefore = { ...mock.counters };
    mock.armFault("elevenlabs.tts");
    const elRun = await call("POST", "/api/jobs/voice", {
      text: EL_TEXT,
      preset: FIXTURE_CHARACTER.name,
      modelTier: "fast",
      idempotencyKey: "fixture-full-v1-unresolved-elevenlabs-tts",
    });
    const elJob = await waitJob(elRun.job.id);
    if (elJob.status !== "failed" || !/SUBMISSION_UNKNOWN/.test(elJob.error ?? "")) {
      throw new Error(`full-v1 seed: ElevenLabs submission did not end SUBMISSION_UNKNOWN (status ${elJob.status}, error ${elJob.error})`);
    }
    const elHistory = mock.lastHistoryItem();
    if (!elHistory?.historyItemId || !elHistory.requestId) throw new Error("full-v1 seed: the mock provider did not record a fake ElevenLabs history item");
    const elUnresolved = await unresolvedRow(elJob.id);
    const elCalls = counterDelta(elCallsBefore, mock.counters);
    const elParams = elJob.params as Record<string, any>;
    if (elUnresolved.reservationState !== "open" || !(elUnresolved.inputCharactersHeld > 0)) {
      throw new Error(`full-v1 seed: ElevenLabs raw characters are not held (${JSON.stringify({ state: elUnresolved.reservationState, held: elUnresolved.inputCharactersHeld })})`);
    }
    if (elUnresolved.inputCharactersHeld !== elParams.characters) {
      throw new Error(`full-v1 seed: held characters ${elUnresolved.inputCharactersHeld} differ from frozen raw characters ${elParams.characters}`);
    }

    // (c) 1,005 explicitly fictional legacy/canceled history-only rows. They are inserted via
    // the shared jobs service, immediately canceled before the runner can claim them, backdated
    // behind every playable demo take, and carry no ledger/reservation/output/media/verdict.
    // The whole loop is synchronous, so the runner cannot observe a queued sample.
    const demoJobIds = [video1.id, voice1.id, video2.id, voice2.id, recastJob.id];
    const demoCreatedAt = demoJobIds.map((id) => (db.prepare("SELECT created_at FROM jobs WHERE id = ?").get(id) as { created_at: number }).created_at);
    const oldestDemoCreatedAt = Math.min(...demoCreatedAt);
    const historyOnlyIds: string[] = [];
    const historyOnlyCreatedAt: number[] = [];
    const historyCallsBefore = { ...mock.counters };
    const sampleEstimate = {
      provider: "minimax",
      totalUsd: 0,
      lines: [],
      units: { kind: "seconds", value: 0 },
      notes: ["FICTIONAL SAMPLE — history only; no provider request, charge or reservation."],
    };
    const firstSampleCreatedAt = oldestDemoCreatedAt - 400 * 24 * 3600_000;
    for (let i = 0; i < FULL_V1_HISTORY_ROWS; i++) {
      const createdAt = firstSampleCreatedAt + i * 60_000;
      const sample = jobsMod.createJob({
        provider: "minimax",
        kind: "h3_generate",
        lane: "generate",
        label: `FICTIONAL SAMPLE ${String(i + 1).padStart(4, "0")}/${FULL_V1_HISTORY_ROWS} — legacy canceled (history only)`,
        params: { fictionalSample: true, historyOnly: true, sampleIndex: i + 1 },
        estimate: sampleEstimate,
        source: "dashboard",
      });
      jobsMod.patchJob(
        sample.id,
        {
          status: "canceled",
          actualUsd: null,
          completedAt: createdAt + 1000,
          error: "FICTIONAL SAMPLE — legacy/canceled history row; no provider request, charge, reservation, media or keep verdict.",
        },
        "Fictional history-only sample (no provider call)",
      );
      db.prepare("UPDATE jobs SET created_at = ?, submitted_at = NULL, completed_at = ?, updated_at = ? WHERE id = ?").run(createdAt, createdAt + 1000, createdAt, sample.id);
      historyOnlyIds.push(sample.id);
      historyOnlyCreatedAt.push(createdAt);
    }
    const historyCalls = counterDelta(historyCallsBefore, mock.counters);
    if (Object.keys(historyCalls).length) {
      throw new Error(`full-v1 seed: history-only rows made provider calls (${JSON.stringify(historyCalls)})`);
    }

    fullV1Seed = {
      mode: "full-v1",
      flag: FULL_V1_FLAG,
      caps: { minimaxUsd: 5, elevenlabsChars: 10_000 },
      fabricatedLedger: false,
      unresolved: {
        minimax: {
          jobId: mmJob.id,
          remoteTaskId: mmRemoteTaskId,
          jobStatus: mmJob.status,
          errorCode: "SUBMISSION_UNKNOWN",
          state: mmUnresolved.state,
          reservationState: mmUnresolved.reservationState,
          reservedUsd: mmUnresolved.reservedUsd,
          knownChargeUsd: mmUnresolved.knownChargeUsd,
          inputCharactersHeld: mmUnresolved.inputCharactersHeld,
          requestedDurationS: mmUnresolved.requestedDurationS,
          providerCalls: mmCalls,
          note: "Unbound fake provider task. Metadata-only reads are possible; original content cannot be proven, so funds stay held. Closure is an explicit later operator action.",
        },
        elevenlabs: {
          jobId: elJob.id,
          historyItemId: elHistory.historyItemId,
          requestId: elHistory.requestId,
          jobStatus: elJob.status,
          errorCode: "SUBMISSION_UNKNOWN",
          state: elUnresolved.state,
          modelId: elParams.modelId,
          voiceId: elParams.voiceId,
          voiceSettings: elParams.voiceSettings ?? null,
          rawCharacters: elParams.characters,
          heldCharacters: elUnresolved.inputCharactersHeld,
          characterState: elUnresolved.characterState,
          reservationState: elUnresolved.reservationState,
          reservedUsd: elUnresolved.reservedUsd,
          knownChargeUsd: elUnresolved.knownChargeUsd,
          rateVersion: provenanceMod.ELEVENLABS_RATE_V1.version,
          providerCalls: elCalls,
          note: "Official mock history item + audio exist. Read-only recovery only; this seed makes no further TTS call and never closes the item.",
        },
      },
      historyOnly: {
        count: FULL_V1_HISTORY_ROWS,
        labelPrefix: "FICTIONAL SAMPLE",
        status: "canceled",
        createdBeforeDemoJobs: true,
        oldestCreatedAt: new Date(historyOnlyCreatedAt[0]).toISOString(),
        newestCreatedAt: new Date(historyOnlyCreatedAt[historyOnlyCreatedAt.length - 1]).toISOString(),
        demoJobsOldestCreatedAt: new Date(oldestDemoCreatedAt).toISOString(),
        noMedia: true,
        noLedger: true,
        noReservation: true,
        noVerdicts: true,
        providerCallsDuringSeeding: historyCalls,
        sampleJobIds: historyOnlyIds.slice(0, 3),
        note: "Explicitly fictional legacy/canceled rows for full-history, CSV and paging review. They do not create media, ledger rows, reservations or keep verdicts.",
      },
    };
    log(
      `FULL_V1 seeded: mm ${mmJob.id}/${mmRemoteTaskId} ($${mmUnresolved.reservedUsd.toFixed(4)} held), ` +
        `el ${elJob.id}/${elHistory.historyItemId} (${elUnresolved.inputCharactersHeld} chars held), ${FULL_V1_HISTORY_ROWS} fictional history rows, 0 extra calls`,
    );
  }

  // ---- 12. confirm the fixture is idle and self-consistent ----
  const finalEpisode = (await call("GET", `/api/episodes/${episode.id}`)).episode;
  // status=active keeps the query inside the server's 1..100 page cap; `total` counts the whole
  // filtered set, so backdated history rows cannot hide still-active work behind a page.
  const activePage = await call("GET", "/api/jobs?status=active&limit=100");
  if (activePage.total > 0) throw new Error(`fixture seeded ${activePage.total} still-active job(s); expected an idle fixture`);
  const spend = await call("GET", "/api/spend");
  const healthy = await call("GET", "/api/health");

  const seeded = {
    characterId: character.id,
    lockedLookId: locked.look.id,
    draftLookId: draft.look.id,
    episodeId: episode.id,
    slots: [
      { id: slot1.id, kind: "custom ref2va", state: finalEpisode.slots[0]?.state, keptJobId: video1.id, voiceJobId: voice1.id },
      { id: slot2.id, kind: "template locked-presenter", state: finalEpisode.slots[1]?.state, killedJobId: video2.id, voiceJobId: voice2.id },
      { id: slot3.id, kind: "template desk-topview", state: finalEpisode.slots[2]?.state },
      { id: slot4.id, kind: "custom (empty)", state: finalEpisode.slots[3]?.state },
    ],
    library: { recastJobId: recastJob.id, keptVideoJobId: video1.id, killedVideoJobId: video2.id },
    lookValidation: { ok: validated.validation.ok, presentImages: validated.validation.presentImageCount },
    spendUsd: spend.overall.spentUsd,
    budget: spend.budget,
    ...(fullV1Seed ? { fullV1: fullV1Seed } : {}),
  };

  // ---- 13. serve: real app + fixture identity ----
  if (process.env.H3_REVIEW_FIXTURE_SEED_ONLY === "1") {
    log("SEED_ONLY " + JSON.stringify({ tempRoot: dirs.root, seeded, counters: mock.counters }));
    return;
  }

  const { serve } = (await import("@hono/node-server")) as any;
  const BADGE =
    '<div id="h3-review-fixture-badge" aria-hidden="true" style="position:fixed;right:12px;bottom:12px;z-index:2147483647;' +
    'font:600 11px/1.4 ui-sans-serif,system-ui,sans-serif;letter-spacing:.02em;color:#0b2b22;background:#8ee6bd;' +
    'border:1px solid #0b2b22;border-radius:999px;padding:5px 10px;box-shadow:0 2px 10px rgba(0,0,0,.35);pointer-events:none">' +
    "REVIEW FIXTURE · isolated mock data · $0</div>";

  const liveSnapshot = () => ({ counters: mock.counters, calls: mock.log(), cachedMediaCount: mock.cachedMedia().length, at: Date.now() });
  const networkSummary = {
    mode: "mocked",
    realFetchRestoredOnExit: true,
    unmockedUrlPolicy: "throw",
    hosts: FIXTURE_HOSTS,
    unmockedProbe: guardProbe,
  };

  const fixtureState = () => {
    const live = liveSnapshot();
    return {
      fixture: "h3-studio-review-fixture",
      isolated: true,
      readOnly: true,
      tempRoot: dirs.root,
      dataDir: dirs.dataDir,
      startedAt: new Date(started).toISOString(),
      countersUpdatedAt: new Date(live.at).toISOString(),
      network: networkSummary,
      modelMockCounters: { ...live.counters },
      mockCalls: { totalRequests: Object.values(live.counters).reduce((a, b) => a + b, 0), tracked: live.calls.length, recent: live.calls.slice(-25) },
      recentMockCalls: live.calls.slice(-25),
      cachedMediaCount: live.cachedMediaCount,
      seeded,
    };
  };

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/__fixture/state") return jsonResponse(200, fixtureState());
    if (url.pathname === "/__fixture/lease") {
      // Live view of the startup lease: counters/request facts come from THIS process, never
      // from the frozen file written at boot.
      return jsonResponse(200, readLiveLease(leasePath, liveSnapshot()));
    }
    const res = await app.fetch(req);
    const html = (res.headers.get("content-type") ?? "").includes("text/html");
    if (html && req.method !== "HEAD") {
      const text = await res.text();
      const injected = text.includes("</body>") ? text.replace("</body>", `${BADGE}</body>`) : text + BADGE;
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      headers.set("cache-control", "no-store");
      headers.set("x-h3-review-fixture", "1");
      headers.set("x-h3-review-fixture-mode", "isolated-mock-provider");
      return new Response(injected, { status: res.status, statusText: res.statusText, headers });
    }
    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
    out.headers.set("x-h3-review-fixture", "1");
    out.headers.set("x-h3-review-fixture-mode", "isolated-mock-provider");
    return out;
  };

  const port = await new Promise<number>((resolve, reject) => {
    try {
      serve({ fetch: handler, port: 0, hostname: "127.0.0.1" }, (info: { port: number }) => resolve(info.port));
    } catch (e) {
      reject(e);
    }
  });
  const url = `http://127.0.0.1:${port}`;

  const lease = writeLease({
    url,
    port,
    mode: fullV1 ? "isolated mock provider + full-v1 review seed (no real network)" : "isolated mock provider (no real network)",
    network: { ...networkSummary, mockCounters: mock.counters },
    modelMockCounters: mock.counters,
    seeded,
    health: { ok: healthy.ok, publicUrl: healthy.publicUrl },
    stop: {
      how: `Stop-Process -Id ${process.pid}   (Windows)   |   kill ${process.pid}   (POSIX)`,
      then: `Delete ${dirs.root} when the review is finished. Nothing was written outside it.`,
      doNotDeleteUntil: "until the parent review session ends — the lease, logs and job outputs live there",
    },
  });

  log("================================================================");
  log(fullV1 ? "H3 STUDIO REVIEW FIXTURE — FULL V1 SEED, ISOLATED MOCK PROVIDERS, $0 SPEND" : "H3 STUDIO REVIEW FIXTURE — ISOLATED, MOCK PROVIDERS, $0 SPEND");
  log(`URL              ${url}`);
  log(`lease            ${leasePath}`);
  log(`temp data        ${dirs.dataDir}`);
  log(`synthetic media  ${dirs.cacheDir}`);
  log(`pid              ${process.pid}`);
  log(`network          only ${FIXTURE_HOSTS.minimax} / ${FIXTURE_HOSTS.elevenlabs} / ${FIXTURE_HOSTS.cdn}; anything else throws`);
  log("================================================================");
  log("LEASE " + JSON.stringify(lease));
  fs.appendFileSync(path.join(dirs.logDir, "fixture.log"), JSON.stringify(lease, null, 2) + "\n");

  // Keep the process alive until stopped explicitly.
  await new Promise<void>(() => {});
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
const self = fileURLToPath(import.meta.url);
if (invoked && path.resolve(invoked) === path.resolve(self)) {
  main().catch((e) => {
    process.stderr.write(`[review-fixture] FAILED: ${(e as Error)?.stack ?? e}\n`);
    process.exitCode = 1;
  });
}
