// Shared setup for test files that need an isolated studio with synthetic media and kept takes.
// Import this module before anything else: it points H3_STUDIO_DATA_DIR at a fresh temp dir,
// and core modules load only through loadCore(), after that. Real ffmpeg, no keys, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-i11-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

export const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });
export const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 64 << 20 });
export const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
export const shaFile = (f: string) => sha(fs.readFileSync(f));

export const RAW = path.join(MEDIA, "raw-440.mp4");
export const RAW_TAMPER = path.join(MEDIA, "raw-tamper.mp4");
export const VOICE = path.join(MEDIA, "voice-220.mp3");
export const VOICE_LOST = path.join(MEDIA, "voice-lost-225.mp3");
export const RED = path.join(MEDIA, "red.mp4");
export const GREEN = path.join(MEDIA, "green.mp4");

export function makeBaseMedia(): void {
  ff("-f", "lavfi", "-i", "testsrc2=s=768x768:r=24:d=4", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", RAW);
  ff("-f", "lavfi", "-i", "testsrc2=s=768x768:r=24:d=1", "-f", "lavfi", "-i", "sine=f=660:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", RAW_TAMPER);
  ff("-f", "lavfi", "-i", "sine=f=220:d=3", "-f", "mp3", VOICE);
  ff("-f", "lavfi", "-i", "sine=f=225:d=3", "-f", "mp3", VOICE_LOST);
  ff("-f", "lavfi", "-i", "color=c=0xE02020:s=320x240:r=24:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", RED);
  ff("-f", "lavfi", "-i", "color=c=0x20C040:s=240x320:r=24:d=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", GREEN);
}

export type Core = Awaited<ReturnType<typeof load>>;
export async function load() {
  return {
    paths: await import("../../src/core/paths.js"),
    jobs: await import("../../src/core/jobs.js"),
    prov: await import("../../src/core/provenance.js"),
    spend: await import("../../src/core/spend.js"),
    db: await import("../../src/core/db.js"),
    media: await import("../../src/core/media.js"),
    assets: await import("../../src/core/asset-store.js"),
    regen: await import("../../src/core/h3-regeneration.js"),
    delivery: await import("../../src/core/delivery.js"),
    epx: await import("../../src/core/episode-export.js"),
    deliverable: await import("../../src/core/episode-deliverable.js"),
    desk: await import("../../src/core/desk.js"),
    svc: await import("../../src/core/services.js"),
    cost: await import("../../src/core/cost.js"),
    app: (await import("../../src/server/app.js")).app,
  };
}

export let core: Core;
/** Load the core modules (after the data dir is set) and create the job and export folders. */
export async function loadCore(): Promise<void> {
  core = await load();
  fs.mkdirSync(core.paths.paths.jobs, { recursive: true });
  fs.mkdirSync(core.paths.paths.exports, { recursive: true });
}

export function cleanupTmp(): void {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* best-effort temp cleanup */
  }
}

export function estimate(secs: number) {
  return core.cost.estimateH3({ resolution: "768P", outputSeconds: secs, inputVideoSeconds: 0, referenceImages: 0, audioReferences: 1 });
}

export type MakeJobOpts = {
  video?: string;
  raw?: string;
  voice?: boolean;
  voicePath?: string;
  duration?: number;
  trimTo?: number | null;
  episodeId?: string | null;
  slotId?: string | null;
  frozenSlot?: Record<string, unknown> | null;
  motionPreset?: { id: string; version: number } | null;
  look?: Record<string, unknown> | null;
  finalPrompt?: string;
  /** Ledger evidence recorded for the take; false = none (provisional displayed total only). */
  ledger?: false | { usd: number; evidence?: "usage_calculated" | "confirmed_zero" | "partial" | "legacy_unverified"; rateVersion?: string; basis?: string };
  /** Overrides the displayed jobs.actual_usd total (never trusted as evidence). */
  actualUsd?: number;
};

export async function makeVideoJob(label: string, opts: MakeJobOpts = {}) {
  const video = opts.video ?? RAW;
  const rawPath = opts.raw ?? video;
  const duration = opts.duration ?? 4;
  const finalPrompt = opts.finalPrompt ?? `Frozen prompt for ${label}`;
  const rawRec = await core.regen.snapshotRawProviderOutput(rawPath);
  const voiceSource = opts.voicePath ?? VOICE;
  const voiceSnap = opts.voice === false ? null : await core.assets.snapshotAsset(voiceSource);
  const trimTo = opts.trimTo === undefined ? null : opts.trimTo;
  const job = core.jobs.createJob({
    provider: "minimax",
    kind: "h3_generate",
    lane: "desk",
    label,
    params: {
      mode: "ref2va",
      prompt: finalPrompt,
      finalPrompt,
      resolution: "768P",
      duration,
      ratio: "adaptive",
      referenceImages: [],
      referenceVideos: [],
      audioReference: voiceSnap ? { path: voiceSource } : null,
      audioPath: voiceSnap?.path ?? null,
      soundtrack: "h3",
      warnings: [],
      segments: [{ index: 0, start: 0, end: duration, durationParam: duration, trimTo, status: "succeeded", taskId: `task_${label}`, output: video, rawOutputMedia: rawRec }],
    },
    estimate: estimate(duration),
    episodeId: opts.episodeId ?? null,
    slotId: opts.slotId ?? null,
    source: "dashboard",
  });
  const main = path.join(core.paths.jobDir(job.id), "take.mp4");
  fs.copyFileSync(video, main);
  const info = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", main], { encoding: "utf8" });
  core.jobs.patchJob(job.id, {
    status: "succeeded",
    actualUsd: opts.actualUsd ?? 0.4,
    actual: { provider: "minimax", totalUsd: opts.actualUsd ?? 0.4, lines: [], units: { kind: "seconds", value: duration }, notes: [], basis: "synthetic ledger basis" },
    outputs: [{ path: main, name: "take.mp4", kind: "video", mime: "video/mp4", bytes: fs.statSync(main).size, durationS: Number(info.trim()) || duration, role: "main", sha256: shaFile(main) }],
  });
  const ledger = opts.ledger === undefined ? { usd: 0.4 } : opts.ledger;
  if (ledger) {
    core.spend.recordSpend(job, ledger.usd, { kind: "seconds", value: duration }, ledger.basis ?? "synthetic ledger basis", {
      evidenceState: ledger.evidence ?? "usage_calculated",
      ...(ledger.rateVersion ? { rateVersion: ledger.rateVersion } : {}),
    });
  }

  const voiceEntry = voiceSnap
    ? { kind: "audio" as const, role: "reference_audio" as const, ordinal: 1, sha256: voiceSnap.sha256, relativePath: voiceSnap.relativePath, bytes: voiceSnap.bytes, probe: { durationS: 3 } }
    : null;
  const segmentTextSha = sha(Buffer.from(finalPrompt, "utf8"));
  const manifest = {
    manifestVersion: 1 as const,
    compiler: { version: "h3studio-raw-v1", motionPreset: opts.motionPreset ? { ...opts.motionPreset } : null },
    provider: "minimax" as const,
    model: "MiniMax-H3",
    mode: "ref2va" as const,
    finalPrompt,
    request: { durationS: duration, ratio: "adaptive", resolution: "768P" as const },
    character: null,
    look: opts.look ?? null,
    media: voiceEntry ? [voiceEntry] : [],
    segments: [{ preparationVersion: 1 as const, segmentIndex: 1, text: finalPrompt, textSha256: segmentTextSha, preparedMedia: voiceEntry ? [voiceEntry] : [] }],
    voice: voiceSnap
      ? {
          jobId: null,
          script: null,
          modelId: null,
          settings: null,
          inputCharacters: null,
          audio: { sha256: voiceSnap.sha256, relativePath: voiceSnap.relativePath, bytes: voiceSnap.bytes, durationS: 3, originalDurationS: null },
        }
      : null,
    recast: null,
    delivery: { soundtrack: "h3" as const, trimRecipe: null, stitchRecipe: null },
    outputs: null,
  };
  core.prov.createJobProvenance({
    jobId: job.id,
    operation: "generate",
    motionPreset: opts.motionPreset ?? null,
    frozenSlot: opts.frozenSlot ?? null,
    compilerVersion: "h3studio-raw-v1",
    manifest,
    rateSnapshot: core.prov.MINIMAX_H3_RATE_V1,
    routeDecision: { route: "test-fixture" },
  });
  return core.jobs.getJob(job.id)!;
}

export function req(method: string, p: string, body?: unknown) {
  return core.app.fetch(
    new Request(`http://127.0.0.1:4310${p}`, {
      method,
      headers: { host: "127.0.0.1:4310", ...(body !== undefined ? { "content-type": "application/json", "x-h3-studio": "1" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

export async function noNetwork<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error("network is forbidden in local delivery concurrency tests");
  }) as typeof fetch;
  try {
    const out = await fn();
    assert.equal(calls, 0, "zero network/provider calls");
    return out;
  } finally {
    globalThis.fetch = real;
  }
}
