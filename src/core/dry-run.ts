import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { getJob, patchJob, type Job, type JobOutput } from "./jobs.js";
import { ffmpegAvailable, makePoster, mimeOf, probe, sha256File, stitch } from "./media.js";
import { runMedia } from "./media-process.js";
import { getDataDir, jobDir } from "./paths.js";
import { snapshotAsset } from "./asset-store.js";
import { snapshotRawProviderOutput } from "./h3-regeneration.js";
import {
  advanceProviderTaskCost,
  atomicWrite,
  getProviderTaskCosts,
  recordProviderTaskCost,
  type JobOperation,
} from "./provenance.js";
import { releaseReservationIfOpen } from "./admission.js";
import { recordSpend } from "./spend.js";
import type { CostEstimate } from "./cost.js";
import type { H3Params } from "./h3plan.js";

function dimensionsForAspect(aspectRaw: string | null | undefined, highRes = false): { w: number; h: number } {
  const aspect = String(aspectRaw || "16:9").trim();
  const scale = highRes ? 1.5 : 1;
  const even = (n: number) => Math.max(64, Math.round((n * scale) / 2) * 2);
  switch (aspect) {
    case "9:16":
      return { w: even(720), h: even(1280) };
    case "1:1":
      return { w: even(960), h: even(960) };
    case "21:9":
      return { w: even(1280), h: even(548) };
    case "4:3":
      return { w: even(960), h: even(720) };
    case "3:4":
      return { w: even(720), h: even(960) };
    case "3:2":
      return { w: even(1080), h: even(720) };
    case "2:3":
      return { w: even(720), h: even(1080) };
    default:
      return { w: even(1280), h: even(720) };
  }
}

/** Pure-Node fallback PNG encoder in case FFmpeg is unavailable on a machine. */
function fallbackSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const w = Math.min(width, 512);
  const h = Math.min(height, 512);
  const rowBytes = 1 + w * 3;
  const raw = Buffer.alloc(rowBytes * h);
  for (let y = 0; y < h; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < w; x++) {
      const px = rowStart + 1 + x * 3;
      const grad = Math.round(((x + y) / (w + h)) * 48);
      raw[px] = Math.min(255, rgb[0] + grad);
      raw[px + 1] = Math.min(255, rgb[1] + Math.round(grad * 0.6));
      raw[px + 2] = Math.min(255, rgb[2] + grad);
    }
  }
  const idat = zlib.deflateSync(raw);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const PALETTES: Array<{ hex: string; rgb: [number, number, number] }> = [
  { hex: "0x1b1536", rgb: [27, 21, 54] },
  { hex: "0x102838", rgb: [16, 40, 56] },
  { hex: "0x1f2b16", rgb: [31, 43, 22] },
  { hex: "0x331824", rgb: [51, 24, 36] },
];

async function synthesizeDryRunPng(opts: {
  destPath: string;
  aspect: string;
  index: number;
  referenceImage?: string | null;
}): Promise<void> {
  const { w, h } = dimensionsForAspect(opts.aspect, false);
  const pal = PALETTES[opts.index % PALETTES.length];
  const ff = await ffmpegAvailable();
  if (ff.ffmpeg) {
    try {
      if (opts.referenceImage && fs.existsSync(opts.referenceImage)) {
        await runMedia(
          "quick",
          "ffmpeg",
          [
            "-y",
            "-i",
            opts.referenceImage,
            "-vf",
            `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},eq=contrast=1.06:saturation=1.12`,
            "-frames:v",
            "1",
            opts.destPath,
          ],
          { windowsHide: true },
        );
        if (fs.existsSync(opts.destPath)) return;
      }
      await runMedia(
        "quick",
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          `testsrc2=size=${w}x${h}:rate=1`,
          "-ss",
          String(opts.index + 1),
          "-frames:v",
          "1",
          opts.destPath,
        ],
        { windowsHide: true },
      );
      if (fs.existsSync(opts.destPath)) return;
    } catch {
      // Fall through to pure-Node PNG encoder
    }
  }
  fs.writeFileSync(opts.destPath, fallbackSolidPng(w, h, pal.rgb));
}

async function synthesizeDryRunMp4(opts: {
  destPath: string;
  aspect: string;
  seconds: number;
  highRes?: boolean;
  sourceImage?: string | null;
  sourceVideo?: string | null;
}): Promise<void> {
  const { w, h } = dimensionsForAspect(opts.aspect, opts.highRes);
  const dur = Math.max(2, Math.min(10, Math.round(opts.seconds || 5)));
  const ff = await ffmpegAvailable();
  if (!ff.ffmpeg) {
    throw new Error("Dry-Run video synthesis requires local FFmpeg on PATH.");
  }

  if (opts.sourceVideo && fs.existsSync(opts.sourceVideo)) {
    await runMedia(
      "render",
      "ffmpeg",
      [
        "-y",
        "-stream_loop",
        "-1",
        "-i",
        opts.sourceVideo,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=261.63:duration=${dur}`,
        "-t",
        String(dur),
        "-vf",
        `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=24,format=yuv420p`,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "23",
        "-c:a",
        "aac",
        "-af",
        "volume=0.06,afade=t=in:st=0:d=0.25,afade=t=out:st=" + Math.max(0.2, dur - 0.35) + ":d=0.3",
        "-shortest",
        "-movflags",
        "+faststart",
        opts.destPath,
      ],
      { windowsHide: true },
    );
    return;
  }

  if (opts.sourceImage && fs.existsSync(opts.sourceImage)) {
    const sw = Math.round((w * 1.12) / 2) * 2;
    const sh = Math.round((h * 1.12) / 2) * 2;
    await runMedia(
      "render",
      "ffmpeg",
      [
        "-y",
        "-loop",
        "1",
        "-i",
        opts.sourceImage,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=293.66:duration=${dur}`,
        "-t",
        String(dur),
        "-vf",
        `scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${w}:${h}:'(iw-ow)/2':'(ih-oh)/2',fps=24,format=yuv420p`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "22",
        "-c:a",
        "aac",
        "-af",
        "volume=0.06,afade=t=in:st=0:d=0.25,afade=t=out:st=" + Math.max(0.2, dur - 0.35) + ":d=0.3",
        "-shortest",
        "-movflags",
        "+faststart",
        opts.destPath,
      ],
      { windowsHide: true },
    );
    return;
  }

  await runMedia(
    "render",
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${w}x${h}:rate=24`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=329.63:duration=${dur}`,
      "-t",
      String(dur),
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "23",
      "-c:a",
      "aac",
      "-af",
      "volume=0.06,afade=t=in:st=0:d=0.25,afade=t=out:st=" + Math.max(0.2, dur - 0.35) + ":d=0.3",
      "-shortest",
      "-movflags",
      "+faststart",
      opts.destPath,
    ],
    { windowsHide: true },
  );
}

async function synthesizeDryRunMp3(destPath: string, text: string): Promise<number> {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const dur = Math.max(1.8, Math.min(12, Math.round(Math.max(words / 2.6, text.length / 15) * 10) / 10));
  const ff = await ffmpegAvailable();
  if (!ff.ffmpeg) {
    throw new Error("Dry-Run voice synthesis requires local FFmpeg on PATH.");
  }
  await runMedia(
    "quick",
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=220:sample_rate=44100:duration=${dur}`,
      "-af",
      `volume=0.09,afade=t=in:st=0:d=0.15,afade=t=out:st=${Math.max(0.15, dur - 0.25)}:d=0.2`,
      "-ar",
      "44100",
      "-ac",
      "1",
      "-b:a",
      "128k",
      destPath,
    ],
    { windowsHide: true },
  );
  return dur;
}

function zeroActual(
  job: Job,
  unitLabel: string,
  qty: number,
  unit: string,
  unitKind: "seconds" | "images" | "characters",
): CostEstimate & { basis: string } {
  const listUsd = job.estimate?.totalUsd ?? 0;
  return {
    provider: job.provider as any,
    totalUsd: 0,
    totalMicroUsd: 0,
    lines: [
      {
        label: `${unitLabel} · Dry-Run ($0)`,
        qty,
        unit,
        rate: 0,
        usd: 0,
      },
    ],
    units: { kind: unitKind, value: qty },
    notes: [
      `Dry-Run ($0) sandbox — synthesized locally with zero provider API calls (list estimate would be $${listUsd.toFixed(2)}).`,
    ],
    evidence: "confirmed_zero",
    basis: "Dry-Run ($0) local simulation — no provider API called or billed.",
  };
}

async function advanceDryRunVoice(job: Job, ctl: { extend: () => void }): Promise<void> {
  ctl.extend();
  const params = (job.params ?? {}) as Record<string, unknown>;
  const text = String(params.text ?? "RenderHaus dry-run voice test.");
  const modelId = String(params.modelId ?? "eleven_v4");
  const chars = Number(params.characters ?? [...text].length);
  const taskId = `dryrun_tts_${job.id}`;

  const existing = getProviderTaskCosts(job.id);
  const attemptIndex = existing.length + 1;
  recordProviderTaskCost({
    jobId: job.id,
    segmentIndex: 1,
    attemptIndex,
    operation: "voice",
    state: "submitting",
    submittedAt: Date.now(),
  });

  const dir = jobDir(job.id);
  fs.mkdirSync(dir, { recursive: true });
  const effect = job.kind === "el_sfx";
  const file = path.join(dir, effect ? "effect.mp3" : "voice.mp3");
  const synthDur = effect ? Number(params.seconds) : await synthesizeDryRunMp3(file, text);
  if (effect) await runMedia("render", "ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i",
    "anoisesrc=color=pink:amplitude=0.08:duration=" + synthDur, "-af", "afade=t=out:st=0:d=" + synthDur, file], { windowsHide: true });
  ctl.extend();

  const pr = await probe(file).catch(() => null);
  const durationS = pr?.durationS ?? synthDur;
  const bytes = fs.statSync(file).size;
  const audioSha = sha256File(file);
  const outputs: JobOutput[] = [
    {
      path: file,
      name: path.basename(file),
      kind: "audio",
      mime: "audio/mpeg",
      bytes,
      durationS,
      role: "main",
      sha256: audioSha,
    },
  ];
  const actual = effect ? zeroActual(job, "Sound effect", synthDur, "s", "seconds")
    : zeroActual(job, `${modelId} voiceover`, chars, "characters", "characters");

  atomicWrite(() => {
    advanceProviderTaskCost(job.id, 1, attemptIndex, {
      state: "terminal",
      providerTaskId: taskId,
      reportedUsage: { ...(effect ? { seconds: synthDur } : { characters: chars }), modelId, dryRun: true },
      calculatedMicroUsd: 0,
      evidence: "confirmed_zero",
      reconciledAt: Date.now(),
    });
    const done = patchJob(
      job.id,
      {
        status: "succeeded",
        providerTaskId: taskId,
        outputs,
        actual,
        actualUsd: 0,
        completedAt: Date.now(),
      },
      `Dry-Run ($0) ${effect ? "sound effect" : "voice"} ready: ${durationS.toFixed(1)}s`,
    );
    recordSpend(done, 0, { kind: effect ? "seconds" : "characters", value: 0 }, "Dry-Run ($0) simulation — not billed.", {
      evidenceState: "confirmed_zero",
    });
    releaseReservationIfOpen(job.id, "Dry-Run voice settled at $0");
  });
}

async function advanceDryRunImage(job: Job, ctl: { extend: () => void }): Promise<void> {
  ctl.extend();
  const params = (job.params ?? {}) as Record<string, unknown>;
  const count = Math.max(1, Math.min(4, Number(params.count ?? 1)));
  const aspect = String(params.aspect ?? "16:9");
  const model = String(params.model ?? "keyframe");
  const refs = Array.isArray(params.referenceImages) ? (params.referenceImages as string[]) : [];
  const taskId = `dryrun_img_${job.id}`;

  const existing = getProviderTaskCosts(job.id);
  const attemptIndex = existing.length + 1;
  patchJob(job.id, { status: "submitting", submittedAt: Date.now() }, `Dry-Run ($0): synthesizing ${count} keyframe(s) (${job.provider}/${model})`);
  recordProviderTaskCost({
    jobId: job.id,
    segmentIndex: 1,
    attemptIndex,
    operation: "generate",
    state: "submitting",
    submittedAt: Date.now(),
  });

  const outDir = path.join(getDataDir(), "jobs", job.id);
  fs.mkdirSync(outDir, { recursive: true });
  const outputs: JobOutput[] = [];

  for (let i = 0; i < count; i++) {
    ctl.extend();
    const fileName = count === 1 ? "keyframe.png" : `keyframe-${i + 1}.png`;
    const dest = path.join(outDir, fileName);
    await synthesizeDryRunPng({
      destPath: dest,
      aspect,
      index: i,
      referenceImage: refs[0] ?? null,
    });
    const snap = await snapshotAsset(dest);
    outputs.push({
      path: dest,
      name: fileName,
      kind: "image",
      mime: mimeOf(dest),
      bytes: snap.bytes,
      durationS: null,
      role: i === 0 ? "main" : "segment",
      sha256: snap.sha256,
    });
  }

  const actual = zeroActual(job, `${model} keyframe`, outputs.length, outputs.length === 1 ? "image" : "images", "images");

  atomicWrite(() => {
    advanceProviderTaskCost(job.id, 1, attemptIndex, {
      state: "terminal",
      providerTaskId: taskId,
      reportedUsage: { images: outputs.length, model, dryRun: true },
      calculatedMicroUsd: 0,
      evidence: "confirmed_zero",
      reconciledAt: Date.now(),
    });
    const done = patchJob(
      job.id,
      {
        status: "succeeded",
        providerTaskId: taskId,
        outputs,
        actual,
        actualUsd: 0,
        completedAt: Date.now(),
      },
      `Dry-Run ($0): generated ${outputs.length} keyframe(s)`,
    );
    recordSpend(done, 0, { kind: "images", value: 0 }, "Dry-Run ($0) simulation — not billed.", {
      evidenceState: "confirmed_zero",
    });
    releaseReservationIfOpen(job.id, "Dry-Run image settled at $0");
  });
}

async function advanceDryRunProviderVideo(job: Job, ctl: { extend: () => void }): Promise<void> {
  ctl.extend();
  const params = (job.params ?? {}) as Record<string, unknown>;
  const model = String(params.model ?? "video");
  const aspect = String(params.aspect ?? "16:9");
  const requestedDur = Math.max(2, Math.min(10, Number(params.duration ?? 5)));
  const costOp: JobOperation = job.kind === "mp_lipsync" ? "recast" : "generate";
  const fastPoll = process.env.H3_STUDIO_FAST_POLL === "1";

  if (!params.dryRunAccepted) {
    const existing = getProviderTaskCosts(job.id);
    const attemptIndex = existing.length + 1;
    const taskId = `dryrun_vid_${job.id}`;
    recordProviderTaskCost({
      jobId: job.id,
      segmentIndex: 1,
      attemptIndex,
      operation: costOp,
      state: "accepted",
      providerTaskId: taskId,
      submittedAt: Date.now(),
    });
    patchJob(
      job.id,
      {
        status: "processing",
        submittedAt: Date.now(),
        providerTaskId: taskId,
        params: { ...params, dryRunAccepted: true, acceptedAttemptIndex: attemptIndex },
        nextRunAt: Date.now() + (fastPoll ? 80 : 650),
      },
      `Dry-Run ($0): simulating ${job.provider}/${model} (${requestedDur}s)`,
    );
    return;
  }

  const attemptIndex = Number(params.acceptedAttemptIndex ?? 1);
  const outDir = path.join(getDataDir(), "jobs", job.id);
  fs.mkdirSync(outDir, { recursive: true });
  const shouldMuxVoice = Boolean(params.muxVoiceAfterRender);
  const rawFileName = job.kind === "mp_lipsync" ? "lipsync.mp4" : shouldMuxVoice ? "raw-video.mp4" : "video.mp4";
  const rawDestPath = path.join(outDir, rawFileName);
  const refs = Array.isArray(params.referenceImages) ? (params.referenceImages as string[]) : [];
  const sourceImage = (typeof params.firstFrame === "string" && params.firstFrame) || refs[0] || null;
  const sourceVideo = typeof params.sourceVideo === "string" && params.sourceVideo ? params.sourceVideo : null;

  patchJob(job.id, { status: "downloading" }, `Dry-Run ($0): rendering local preview slate (${model})`);
  await synthesizeDryRunMp4({
    destPath: rawDestPath,
    aspect,
    seconds: requestedDur,
    highRes: String(params.resolution ?? "").toUpperCase() === "2K" || String(params.resolution ?? "").toLowerCase() === "1080p",
    sourceImage,
    sourceVideo,
  });
  ctl.extend();

  const rawSnap = await snapshotAsset(rawDestPath);
  const rawProbed = await probe(rawDestPath).catch(() => null);
  const deliveredSeconds = Math.max(1, Math.round(rawProbed?.durationS ?? requestedDur));

  const outputs: JobOutput[] = [];
  let mainDestPath = rawDestPath;
  let mainFileName = rawFileName;
  let mainSnap = rawSnap;
  let mainProbed = rawProbed;

  if (shouldMuxVoice) {
    let voicePath = typeof params.audioPath === "string" && params.audioPath ? params.audioPath : null;
    if (!voicePath && typeof params.voiceJobIdForMux === "string" && params.voiceJobIdForMux) {
      const vj = getJob(params.voiceJobIdForMux);
      const aOut = vj?.outputs.find((o) => o.kind === "audio") ?? vj?.outputs[0];
      if (aOut?.path && fs.existsSync(aOut.path)) voicePath = aOut.path;
    }
    if (voicePath && fs.existsSync(voicePath) && (await ffmpegAvailable()).ffmpeg) {
      const muxedPath = path.join(outDir, "video.mp4");
      await stitch([{ file: rawDestPath, trimTo: null }], "voice", voicePath, muxedPath, 0);
      if (fs.existsSync(muxedPath)) {
        mainDestPath = muxedPath;
        mainFileName = "video.mp4";
        mainSnap = await snapshotAsset(muxedPath);
        mainProbed = await probe(muxedPath).catch(() => rawProbed);
        outputs.push({
          path: rawDestPath,
          name: rawFileName,
          kind: "video",
          mime: mimeOf(rawDestPath),
          bytes: rawSnap.bytes,
          durationS: rawProbed?.durationS ?? deliveredSeconds,
          role: "segment",
          sha256: rawSnap.sha256,
        });
      }
    }
  }

  outputs.unshift({
    path: mainDestPath,
    name: mainFileName,
    kind: "video",
    mime: mimeOf(mainDestPath),
    bytes: mainSnap.bytes,
    durationS: mainProbed?.durationS ?? deliveredSeconds,
    role: "main",
    sha256: mainSnap.sha256,
  });

  const posterPath = path.join(outDir, "poster.jpg");
  if (await makePoster(mainDestPath, posterPath).catch(() => false)) {
    outputs.push({
      path: posterPath,
      name: "poster.jpg",
      kind: "image",
      mime: "image/jpeg",
      bytes: fs.statSync(posterPath).size,
      durationS: null,
      role: "poster",
    });
  }

  const actual = zeroActual(job, `${job.provider}/${model}`, deliveredSeconds, "seconds", "seconds");

  atomicWrite(() => {
    advanceProviderTaskCost(job.id, 1, attemptIndex, {
      state: "terminal",
      providerTaskId: job.providerTaskId ?? undefined,
      reportedUsage: { seconds: deliveredSeconds, model, dryRun: true },
      calculatedMicroUsd: 0,
      evidence: "confirmed_zero",
      reconciledAt: Date.now(),
    });
    const done = patchJob(
      job.id,
      {
        status: "succeeded",
        outputs,
        actual,
        actualUsd: 0,
        completedAt: Date.now(),
      },
      `Dry-Run ($0): delivered ${deliveredSeconds}s video (${job.provider}/${model})`,
    );
    recordSpend(done, 0, { kind: "seconds", value: 0 }, "Dry-Run ($0) simulation — not billed.", {
      evidenceState: "confirmed_zero",
    });
    releaseReservationIfOpen(job.id, "Dry-Run video settled at $0");
  });
}

async function advanceDryRunH3(job: Job, ctl: { extend: () => void }): Promise<void> {
  ctl.extend();
  const p = structuredClone(job.params) as H3Params & { dryRunAccepted?: boolean };
  const fastPoll = process.env.H3_STUDIO_FAST_POLL === "1";

  // Resolve deferred voice dependency if present (e.g. Episode Run or voice-synced H3 shot)
  if (!p.audioPath && p.audioReference?.jobId) {
    const vj = getJob(p.audioReference.jobId);
    const aOut = vj?.outputs.find((o) => o.kind === "audio") ?? vj?.outputs[0];
    if (aOut?.path && fs.existsSync(aOut.path)) {
      p.audioPath = aOut.path;
      const vDur = aOut.durationS ?? (await probe(aOut.path).catch(() => null))?.durationS ?? 5;
      if (p.segments?.length && p.duration === "auto") {
        const matched = Math.max(2, Math.min(10, Math.ceil(vDur)));
        p.segments[0] = { ...p.segments[0], end: matched, durationParam: matched };
      }
    }
  }

  const op: JobOperation = p.mode === "upscale" ? "regenerate" : p.mode === "recast" ? "recast" : "generate";

  if (!p.dryRunAccepted) {
    for (const seg of p.segments) {
      const segIdx = seg.index + 1;
      const taskId = `dryrun_h3_${job.id}_s${segIdx}`;
      seg.taskId = taskId;
      seg.status = "submitted";
      seg.attemptIndex = 1;
      recordProviderTaskCost({
        jobId: job.id,
        segmentIndex: segIdx,
        attemptIndex: 1,
        operation: op,
        state: "accepted",
        providerTaskId: taskId,
        submittedAt: Date.now(),
      });
    }
    p.dryRunAccepted = true;
    patchJob(
      job.id,
      {
        status: "processing",
        submittedAt: Date.now(),
        providerTaskId: p.segments.map((s) => s.taskId).join(","),
        params: p,
        nextRunAt: Date.now() + (fastPoll ? 80 : 650),
      },
      `Dry-Run ($0): simulating MiniMax-H3 (${p.segments.length} segment${p.segments.length === 1 ? "" : "s"})`,
    );
    return;
  }

  const dir = jobDir(job.id);
  fs.mkdirSync(dir, { recursive: true });
  const highRes = p.mode === "upscale" || p.resolution === "2K";
  const aspect = p.ratio && p.ratio !== "adaptive" ? p.ratio : "16:9";
  const refImg = p.referenceImages?.[0] ?? null;
  const srcVid = p.sourceVideo ?? null;

  patchJob(job.id, { status: "downloading" }, "Dry-Run ($0): assembling H3 cinema take");

  for (const seg of p.segments) {
    ctl.extend();
    const out = path.join(dir, `${p.mode === "upscale" ? "2k_" : ""}seg${seg.index + 1}.mp4`);
    await synthesizeDryRunMp4({
      destPath: out,
      aspect,
      seconds: seg.durationParam || 5,
      highRes,
      sourceImage: refImg,
      sourceVideo: srcVid,
    });
    seg.output = out;
    seg.status = "succeeded";
    try {
      seg.rawOutputMedia = await snapshotRawProviderOutput(out);
    } catch {
      seg.rawOutputMedia = undefined;
    }
  }

  const main = path.join(dir, "take.mp4");
  if (p.segments.length === 1 && p.soundtrack === "h3") {
    fs.copyFileSync(p.segments[0].output!, main);
  } else {
    const audioFile = p.soundtrack === "source" ? p.sourceVideo ?? null : p.soundtrack === "voice" ? p.audioPath ?? null : null;
    await stitch(
      p.segments.map((s) => ({ file: s.output!, trimTo: s.trimTo })),
      p.soundtrack,
      audioFile,
      main,
      0,
    );
  }
  ctl.extend();

  const info = await probe(main);
  const mainHash = sha256File(main);
  const outputs: JobOutput[] = [
    {
      path: main,
      name: "take.mp4",
      kind: "video",
      mime: "video/mp4",
      bytes: info.bytes,
      durationS: info.durationS,
      role: "main",
      sha256: mainHash,
    },
  ];
  const posterPath = path.join(dir, "poster.jpg");
  if (await makePoster(main, posterPath).catch(() => false)) {
    outputs.push({
      path: posterPath,
      name: "poster.jpg",
      kind: "image",
      mime: "image/jpeg",
      bytes: fs.statSync(posterPath).size,
      durationS: null,
      role: "poster",
    });
  }

  const deliveredSeconds = Math.max(1, Math.round(info.durationS ?? p.segments.reduce((a, s) => a + (s.durationParam || 5), 0)));
  const actual = zeroActual(job, `MiniMax-H3 (${highRes ? "2K" : p.resolution})`, deliveredSeconds, "seconds", "seconds");

  atomicWrite(() => {
    for (const seg of p.segments) {
      advanceProviderTaskCost(job.id, seg.index + 1, seg.attemptIndex ?? 1, {
        state: "terminal",
        providerTaskId: seg.taskId ?? undefined,
        reportedUsage: { output_seconds: seg.durationParam, dryRun: true },
        calculatedMicroUsd: 0,
        evidence: "confirmed_zero",
        reconciledAt: Date.now(),
      });
    }
    const done = patchJob(
      job.id,
      {
        status: "succeeded",
        params: p,
        outputs,
        actual,
        actualUsd: 0,
        completedAt: Date.now(),
        error: null,
      },
      `Dry-Run ($0) take ready: ${info.durationS?.toFixed(1) ?? deliveredSeconds}s, ${info.width ?? 1280}×${info.height ?? 720}`,
    );
    recordSpend(done, 0, { kind: "seconds", value: 0 }, "Dry-Run ($0) simulation — not billed.", {
      evidenceState: "confirmed_zero",
    });
    releaseReservationIfOpen(job.id, "Dry-Run H3 settled at $0");
  });
}

export async function advanceDryRunJob(job: Job, ctl: { extend: () => void }): Promise<void> {
  if (job.provider === "elevenlabs") return advanceDryRunVoice(job, ctl);
  if (job.kind === "img_generate") return advanceDryRunImage(job, ctl);
  if (job.kind === "mp_video" || job.kind === "mp_lipsync") return advanceDryRunProviderVideo(job, ctl);
  return advanceDryRunH3(job, ctl);
}
