import fs from "node:fs";
import { getDb, json } from "./db.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot, type AssetSnapshot } from "./asset-store.js";
import { resolveEpisodeDeliverable } from "./episode-deliverable.js";
import { PlanError } from "./h3plan.js";
import { fileUrl, getJob } from "./jobs.js";
import { probe } from "./media.js";
import { assertPathInsideWorkspace } from "./paths.js";
import type { ShowAsset, ShowPackage, ShowPart } from "../shared/rough-cut-contracts.js";

// The show package: one intro, one outro and one music bed that every rough cut can use.
// Each file is copied into the immutable managed asset store when it is chosen, so a render
// verifies the exact bytes that were picked. Nothing here calls a provider or spends money.

const KEY = "showPackage";
export const SHOW_PARTS: ShowPart[] = ["intro", "outro", "music"];
const LIMITS = { intro: [0.5, 30], outro: [0.5, 30], music: [1, 1800] } as const;

type Stored = Partial<Record<ShowPart, Omit<ShowAsset, "url">>>;

function stored(): Stored {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as { value: string } | undefined;
  return (row ? json<Stored>(row.value, {}) : {}) ?? {};
}

function save(value: Stored): void {
  getDb()
    .prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(KEY, JSON.stringify(value));
}

function assertPart(part: string): asserts part is ShowPart {
  if (!(SHOW_PARTS as string[]).includes(part)) throw new PlanError("Choose intro, outro or music.");
}

export function getShowPackage(): ShowPackage {
  const s = stored();
  const view = (part: ShowPart): ShowAsset | null => {
    const item = s[part];
    if (!item) return null;
    const snap = getAssetSnapshot(item.sha256);
    return { ...item, url: snap && fs.existsSync(snap.path) ? fileUrl(snap.path) : null };
  };
  return { intro: view("intro"), outro: view("outro"), music: view("music") };
}

/** Choose a show part from a file on the studio (an upload) or from a finished video take. */
export async function setShowPart(part: string, source: { path?: unknown; jobId?: unknown }): Promise<ShowPackage> {
  assertPart(part);
  let file: string;
  let name: string;
  let jobId: string | null = null;
  if (typeof source.jobId === "string" && source.jobId) {
    if (part === "music") throw new PlanError("Music must be an audio file, not a take.");
    const job = getJob(source.jobId);
    if (
      !job ||
      job.status !== "succeeded" ||
      job.provider !== "minimax" ||
      !["h3_generate", "h3_recast", "h3_upscale"].includes(job.kind)
    )
      throw new PlanError("Choose a finished video take.");
    file = resolveEpisodeDeliverable(job).path;
    name = job.label ?? job.id;
    jobId = job.id;
  } else if (typeof source.path === "string" && source.path) {
    const safePath = assertPathInsideWorkspace(source.path);
    if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) throw new PlanError("File not found on the studio. Upload it first.");
    file = safePath;
    name = file.split(/[\\/]/).pop() ?? "file";
  } else throw new PlanError("Give a file path or a take id.");

  const info = await probe(file);
  const wanted = part === "music" ? "audio" : "video";
  if (info.kind !== wanted) throw new PlanError(part === "music" ? "Music must be an audio file (mp3, wav, m4a, aac, ogg or flac)." : `The ${part} must be a video file.`);
  const [min, max] = LIMITS[part];
  if (!info.durationS || info.durationS < min || info.durationS > max)
    throw new PlanError(`The ${part} must be ${min}–${max} seconds long; this file is ${info.durationS ? info.durationS.toFixed(1) : "of unknown length"}.`);
  if (wanted === "video" && (!info.width || !info.height)) throw new PlanError(`The ${part} has no readable picture.`);
  if (part === "music" && !info.hasAudio) throw new PlanError("The music file has no sound.");

  const snap = await snapshotAsset(file);
  const next = stored();
  next[part] = { part, sha256: snap.sha256, name, jobId, kind: wanted, durationS: info.durationS, width: info.width, height: info.height, hasAudio: info.hasAudio, setAt: new Date().toISOString() };
  save(next);
  return getShowPackage();
}

export function clearShowPart(part: string): ShowPackage {
  assertPart(part);
  const next = stored();
  delete next[part];
  save(next);
  return getShowPackage();
}

/** The verified managed copy a render may use; throws when the part is unset or changed. */
export async function showPartForRender(part: ShowPart): Promise<{ asset: Omit<ShowAsset, "url">; snapshot: AssetSnapshot }> {
  const asset = stored()[part];
  if (!asset) throw new PlanError(`No show ${part} is set. Add one under Rough cut → Intro, outro and music.`);
  const snapshot = getAssetSnapshot(asset.sha256);
  if (!snapshot) throw new PlanError(`The show ${part} file is missing from the studio. Choose it again.`);
  await verifyAssetSnapshot(snapshot);
  return { asset, snapshot };
}
