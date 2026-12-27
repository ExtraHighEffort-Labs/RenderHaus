import fs from "node:fs";
import path from "node:path";
import { newId } from "./ids.js";
import { ffmpegAvailable, probe } from "./media.js";
import { dataRelativePath, getDataDir, insideDataDir, paths } from "./paths.js";

// Local-only episode contact sheet: one frame from each selected kept take, composited by
// ffmpeg into a labelled PNG plus a JSON provenance manifest under the managed exports root.
// This module never calls a provider, never accepts a caller output path, and never writes
// outside DATA_DIR/exports/<episodeId>/<server-generated-exportId>/.

import { runMedia as run } from "./media-process.js";

export const CONTACT_SHEET_COLUMNS = 4;
export const CONTACT_SHEET_CELL_WIDTH = 240;
export const CONTACT_SHEET_CELL_HEIGHT = 426;
export const CONTACT_SHEET_LABEL_HEIGHT = 56;
export const CONTACT_SHEET_HEADER_HEIGHT = 64;
export const CONTACT_SHEET_GAP = 16;
export const CONTACT_SHEET_MARGIN = 16;
export const CONTACT_SHEET_BACKGROUND = "#111111";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FRAME_STRATEGY = "min(actual_duration_s/2,2)" as const;
const PNG_NAME = "contact-sheet.png";
const MANIFEST_NAME = "manifest.json";

export type ContactSheetErrorCode =
  | "INVALID_EPISODE"
  | "INVALID_SELECTION"
  | "NO_TAKES"
  | "DUPLICATE_POSITION"
  | "MISSING_INPUT"
  | "UNSAFE_PATH"
  | "INVALID_MEDIA"
  | "FFMPEG_UNAVAILABLE"
  | "FONT_UNAVAILABLE"
  | "FRAME_EXTRACTION_FAILED"
  | "COMPOSE_FAILED"
  | "OUTPUT_INVALID";

export class ContactSheetError extends Error {
  readonly code: ContactSheetErrorCode;

  constructor(code: ContactSheetErrorCode, message: string) {
    super(message);
    this.name = "ContactSheetError";
    this.code = code;
  }
}

function fail(code: ContactSheetErrorCode, message: string): never {
  throw new ContactSheetError(code, message);
}

export interface ContactSheetEpisode {
  id: string;
  title: string;
  airDate?: string | null;
}

export interface ContactSheetCostBasisInput {
  currency?: string | null;
  amountUsd?: number | "Unknown" | null;
  basis?: string | null;
  evidence?: string | null;
  rateVersion?: string | null;
  provider?: string | null;
  /** Open held reservation exposure (USD); separate from the confirmed amountUsd. */
  reservedUsd?: number | null;
}

export interface ContactSheetTemplateRefInput {
  id?: string | null;
  version?: string | number | null;
  hash?: string | null;
  label?: string | null;
}

export interface ContactSheetLookRefInput {
  revisionId?: string | null;
  hash?: string | null;
  label?: string | null;
}

/** Frozen provenance supplied by the caller. Missing values stay null; nothing is invented. */
export interface ContactSheetProvenanceInput {
  template?: ContactSheetTemplateRefInput | null;
  look?: ContactSheetLookRefInput | null;
  manifestHash?: string | null;
  assetHashes?: Record<string, string> | null;
  versions?: Record<string, string | number> | null;
  /** I11: exact frozen prompt and regeneration/export hashes; null/absent stays unknown. */
  finalPrompt?: string | null;
  segmentHashes?: string[] | null;
  rawOutputHashes?: string[] | null;
  deliveryHashes?: string[] | null;
  deliveryId?: string | null;
  costBasis?: ContactSheetCostBasisInput | null;
}

export interface ContactSheetTakeInput {
  /** 1-based episode slot position. Must be unique across the request. */
  slotPosition: number;
  /** Opaque shared-core job id for the selected kept take. */
  jobId: string;
  /** Managed local video path (real path must remain inside DATA_DIR). */
  videoPath: string;
  /** Frozen job snapshot. null means unknown; the current editable slot is never substituted. */
  script: string | null;
  citation: string | null;
  /** Only "kept" is accepted; the service must additionally verify episode ownership. */
  verdict: string;
  provenance?: ContactSheetProvenanceInput | null;
}

export interface ContactSheetRequest {
  episode: ContactSheetEpisode;
  takes: ContactSheetTakeInput[];
}

export interface ContactSheetCostBasisNormalized {
  currency: string | null;
  amountUsd: number | "Unknown" | null;
  basis: string | null;
  evidence: string | null;
  rateVersion: string | null;
  provider: string | null;
  reservedUsd: number | null;
}

export interface ContactSheetTemplateRefNormalized {
  id: string | null;
  version: string | number | null;
  hash: string | null;
  label: string | null;
}

export interface ContactSheetLookRefNormalized {
  revisionId: string | null;
  hash: string | null;
  label: string | null;
}

export interface ContactSheetProvenanceNormalized {
  template: ContactSheetTemplateRefNormalized | null;
  look: ContactSheetLookRefNormalized | null;
  manifestHash: string | null;
  assetHashes: Record<string, string> | null;
  versions: Record<string, string | number> | null;
  finalPrompt: string | null;
  segmentHashes: string[] | null;
  rawOutputHashes: string[] | null;
  deliveryHashes: string[] | null;
  deliveryId: string | null;
  costBasis: ContactSheetCostBasisNormalized | null;
}

export interface ContactSheetSlotManifest {
  position: number;
  job_id: string;
  verdict: "kept";
  script: string | null;
  citation: string | null;
  source_video: string;
  actual: { duration_s: number; width: number; height: number };
  frame: { time_s: number; width: number; height: number; column: number; row: number; x: number; y: number };
  provenance: ContactSheetProvenanceNormalized | null;
  provenance_status: "provided" | "unavailable";
  cost_basis: ContactSheetCostBasisNormalized | null;
}

export interface ContactSheetManifest {
  schema: "h3-studio.episode-contact-sheet.v1";
  kind: "episode-contact-sheet";
  generated_at: string;
  exporter: { app: "h3-studio"; version: 1 };
  episode: { id: string; title: string; air_date: string | null };
  layout: {
    background: string;
    columns: number;
    cell_width: number;
    cell_height: number;
    label_height: number;
    header_height: number;
    gap: number;
    margin: number;
    width: number;
    height: number;
  };
  frame_strategy: typeof FRAME_STRATEGY;
  selection: { source: "caller-provided-kept-takes"; take_count: number; positions: number[]; job_ids: string[] };
  slots: ContactSheetSlotManifest[];
  files: { png: string; manifest: string; png_url: string; manifest_url: string };
}

export interface ContactSheetSlotResult {
  position: number;
  jobId: string;
  verdict: "kept";
  durationS: number;
  frameTimeS: number;
  script: string | null;
  citation: string | null;
  sourceVideo: string;
  source: { width: number; height: number; durationS: number };
  frame: { width: number; height: number; column: number; row: number; x: number; y: number };
  provenance: ContactSheetProvenanceNormalized | null;
}

export interface ContactSheetResult {
  exportId: string;
  episodeId: string;
  pngPath: string;
  manifestPath: string;
  pngUrl: string;
  manifestUrl: string;
  width: number;
  height: number;
  columns: number;
  cell: { width: number; height: number; labelHeight: number };
  slots: ContactSheetSlotResult[];
  manifest: ContactSheetManifest;
}

type ProbedTake = {
  position: number;
  jobId: string;
  verdict: "kept";
  videoPath: string;
  relativeVideo: string;
  script: string | null;
  citation: string | null;
  provenance: ContactSheetProvenanceNormalized | null;
  durationS: number;
  sourceWidth: number;
  sourceHeight: number;
  frameTimeS: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") fail("INVALID_SELECTION", `${field} must be a string when supplied`);
  if (value.length > 20_000) fail("INVALID_SELECTION", `${field} is too long`);
  return value;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string") fail("INVALID_SELECTION", `${field} must be a string`);
  if (value.length > 20_000) fail("INVALID_SELECTION", `${field} is too long`);
  return value;
}

/** Frozen legacy fields may be explicitly unknown; null is preserved, never invented. */
function nullableString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return requiredString(value, field);
}

function optionalVersion(value: unknown, field: string): string | number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("INVALID_SELECTION", `${field} must be finite`);
    return value;
  }
  if (typeof value === "string") {
    if (value.length > 256) fail("INVALID_SELECTION", `${field} is too long`);
    return value;
  }
  fail("INVALID_SELECTION", `${field} must be a string or number when supplied`);
}

function normalizedTemplate(value: unknown): ContactSheetTemplateRefNormalized | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) fail("INVALID_SELECTION", "provenance.template must be an object when supplied");
  return {
    id: optionalString(value.id, "provenance.template.id"),
    version: optionalVersion(value.version, "provenance.template.version"),
    hash: optionalString(value.hash, "provenance.template.hash"),
    label: optionalString(value.label, "provenance.template.label"),
  };
}

function normalizedLook(value: unknown): ContactSheetLookRefNormalized | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) fail("INVALID_SELECTION", "provenance.look must be an object when supplied");
  return {
    revisionId: optionalString(value.revisionId, "provenance.look.revisionId"),
    hash: optionalString(value.hash, "provenance.look.hash"),
    label: optionalString(value.label, "provenance.look.label"),
  };
}

function normalizedCostBasis(value: unknown): ContactSheetCostBasisNormalized | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) fail("INVALID_SELECTION", "provenance.costBasis must be an object when supplied");
  let amount: number | "Unknown" | null = null;
  if (value.amountUsd === "Unknown") amount = "Unknown";
  else if (typeof value.amountUsd === "number") {
    if (!Number.isFinite(value.amountUsd) || value.amountUsd < 0) fail("INVALID_SELECTION", "provenance.costBasis.amountUsd must be a non-negative finite number");
    amount = value.amountUsd;
  } else if (value.amountUsd !== undefined && value.amountUsd !== null) {
    fail("INVALID_SELECTION", 'provenance.costBasis.amountUsd must be a number, "Unknown" or null');
  }
  return {
    currency: optionalString(value.currency, "provenance.costBasis.currency"),
    amountUsd: amount,
    basis: optionalString(value.basis, "provenance.costBasis.basis"),
    evidence: optionalString(value.evidence, "provenance.costBasis.evidence"),
    rateVersion: optionalString(value.rateVersion, "provenance.costBasis.rateVersion"),
    provider: optionalString(value.provider, "provenance.costBasis.provider"),
    reservedUsd:
      value.reservedUsd === undefined || value.reservedUsd === null
        ? null
        : typeof value.reservedUsd === "number" && Number.isFinite(value.reservedUsd) && value.reservedUsd >= 0
          ? value.reservedUsd
          : fail("INVALID_SELECTION", "provenance.costBasis.reservedUsd must be a non-negative finite number"),
  };
}

function normalizedHashes(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) fail("INVALID_SELECTION", "provenance.assetHashes must be an object when supplied");
  const entries = Object.entries(value);
  if (entries.length > 500) fail("INVALID_SELECTION", "provenance.assetHashes has too many entries");
  const out: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (!key || key.length > 256) fail("INVALID_SELECTION", "provenance.assetHashes contains an invalid key");
    if (typeof raw !== "string" || raw.length > 256) fail("INVALID_SELECTION", `provenance.assetHashes.${key} must be a short string`);
    out[key] = raw;
  }
  return out;
}

function normalizedVersions(value: unknown): Record<string, string | number> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) fail("INVALID_SELECTION", "provenance.versions must be an object when supplied");
  const entries = Object.entries(value);
  if (entries.length > 500) fail("INVALID_SELECTION", "provenance.versions has too many entries");
  const out: Record<string, string | number> = {};
  for (const [key, raw] of entries) {
    if (!key || key.length > 256) fail("INVALID_SELECTION", "provenance.versions contains an invalid key");
    if (typeof raw !== "string" && typeof raw !== "number") fail("INVALID_SELECTION", `provenance.versions.${key} must be a string or number`);
    out[key] = raw;
  }
  return out;
}

function normalizedStringArray(value: unknown, field: string): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) fail("INVALID_SELECTION", `${field} must be an array when supplied`);
  if (value.length > 500) fail("INVALID_SELECTION", `${field} has too many entries`);
  return value.map((v, i) => {
    if (typeof v !== "string" || v.length > 256) fail("INVALID_SELECTION", `${field}[${i}] must be a short string`);
    return v;
  });
}

function normalizedProvenance(value: unknown): ContactSheetProvenanceNormalized | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) fail("INVALID_SELECTION", "provenance must be an object when supplied");
  return {
    template: normalizedTemplate(value.template),
    look: normalizedLook(value.look),
    manifestHash: optionalString(value.manifestHash, "provenance.manifestHash"),
    assetHashes: normalizedHashes(value.assetHashes),
    versions: normalizedVersions(value.versions),
    finalPrompt: optionalString(value.finalPrompt, "provenance.finalPrompt"),
    segmentHashes: normalizedStringArray(value.segmentHashes, "provenance.segmentHashes"),
    rawOutputHashes: normalizedStringArray(value.rawOutputHashes, "provenance.rawOutputHashes"),
    deliveryHashes: normalizedStringArray(value.deliveryHashes, "provenance.deliveryHashes"),
    deliveryId: optionalString(value.deliveryId, "provenance.deliveryId"),
    costBasis: normalizedCostBasis(value.costBasis),
  };
}

function validateEpisode(value: unknown): { id: string; title: string; airDate: string | null } {
  if (!isRecord(value)) fail("INVALID_EPISODE", "episode must be an object");
  if (typeof value.id !== "string" || !SAFE_ID.test(value.id)) {
    fail("INVALID_EPISODE", "episode.id must be an opaque safe id ([A-Za-z0-9][A-Za-z0-9._-]{0,127})");
  }
  if (typeof value.title !== "string") fail("INVALID_EPISODE", "episode.title must be a string");
  if (value.title.length > 1_000) fail("INVALID_EPISODE", "episode.title is too long");
  let airDate: string | null = null;
  if (value.airDate !== undefined && value.airDate !== null) {
    if (typeof value.airDate !== "string") fail("INVALID_EPISODE", "episode.airDate must be a string or null");
    if (value.airDate.length > 100) fail("INVALID_EPISODE", "episode.airDate is too long");
    airDate = value.airDate;
  }
  return { id: value.id, title: value.title, airDate };
}

type ValidatedTake = {
  position: number;
  jobId: string;
  verdict: "kept";
  videoPath: string;
  script: string | null;
  citation: string | null;
  provenance: ContactSheetProvenanceNormalized | null;
};

function validateTake(value: unknown, index: number): ValidatedTake {
  const where = `takes[${index}]`;
  if (!isRecord(value)) fail("INVALID_SELECTION", `${where} must be an object`);

  const position = value.slotPosition;
  if (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > 10_000) {
    fail("INVALID_SELECTION", `${where}.slotPosition must be a positive integer`);
  }
  if (value.verdict !== "kept") {
    fail("INVALID_SELECTION", `${where}.verdict must be "kept"; killed or unselected takes cannot be exported`);
  }
  if (typeof value.jobId !== "string" || !SAFE_ID.test(value.jobId)) {
    fail("INVALID_SELECTION", `${where}.jobId must be an opaque safe id`);
  }
  if (typeof value.videoPath !== "string" || !value.videoPath) {
    fail("MISSING_INPUT", `${where}.videoPath must name a managed local video file`);
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync.native(value.videoPath);
  } catch {
    fail("MISSING_INPUT", `${where}.videoPath does not exist: ${value.videoPath}`);
  }
  if (!insideDataDir(realPath)) {
    fail("UNSAFE_PATH", `${where}.videoPath resolves outside the managed data root`);
  }
  let isFile = false;
  try {
    isFile = fs.statSync(realPath).isFile();
  } catch {
    fail("MISSING_INPUT", `${where}.videoPath cannot be read`);
  }
  if (!isFile) fail("MISSING_INPUT", `${where}.videoPath is not a regular file`);

  return {
    position,
    jobId: value.jobId,
    verdict: "kept",
    videoPath: realPath,
    script: nullableString(value.script, `${where}.script`),
    citation: nullableString(value.citation, `${where}.citation`),
    provenance: normalizedProvenance(value.provenance),
  };
}

function errorTail(error: unknown): string {
  const e = error as { stderr?: unknown; message?: unknown };
  const raw = typeof e?.stderr === "string" ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString("utf8") : "";
  const text = (raw || (typeof e?.message === "string" ? e.message : "unknown error")).trim();
  return text.slice(-800);
}

function fontCandidate(): string {
  const explicit = process.env.H3_STUDIO_CONTACT_SHEET_FONT;
  if (explicit) {
    if (fs.existsSync(explicit) && fs.statSync(explicit).isFile()) return explicit;
    fail("FONT_UNAVAILABLE", `H3_STUDIO_CONTACT_SHEET_FONT does not name a readable font file: ${explicit}`);
  }
  const winDir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  const candidates = [
    path.join(winDir, "Fonts", "arial.ttf"),
    path.join(winDir, "Fonts", "segoeui.ttf"),
    path.join(winDir, "Fonts", "tahoma.ttf"),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/Library/Fonts/Arial.ttf",
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  fail("FONT_UNAVAILABLE", "No usable label font found; set H3_STUDIO_CONTACT_SHEET_FONT to a local .ttf/.otf/.ttc file");
}

function labelText(value: string, maxLength: number): string {
  const oneLine = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength - 1)}…` : oneLine;
}

function fileUrl(abs: string): string {
  return "/files/" + dataRelativePath(abs).split(path.sep).map(encodeURIComponent).join("/");
}

function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function createExportId(episodeRoot: string): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = newId("exp");
    if (!fs.existsSync(path.join(episodeRoot, id))) return id;
  }
  fail("OUTPUT_INVALID", "Could not allocate a unique export id");
}

async function extractFrame(videoPath: string, frameTimeS: number, outPath: string): Promise<{ width: number; height: number }> {
  try {
    await run(
      "quick", "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-ss", frameTimeS.toFixed(3), "-i", videoPath, "-frames:v", "1", "-an", "-sn", outPath],
      { windowsHide: true, maxBuffer: 16 << 20 },
    );
  } catch (error) {
    fail("FRAME_EXTRACTION_FAILED", `ffmpeg could not extract a frame at ${frameTimeS.toFixed(3)}s: ${errorTail(error)}`);
  }
  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    fail("FRAME_EXTRACTION_FAILED", `ffmpeg produced no frame at ${frameTimeS.toFixed(3)}s`);
  }
  const frame = await probe(outPath);
  if (frame.kind !== "image" || !frame.width || !frame.height) {
    fail("FRAME_EXTRACTION_FAILED", "The extracted frame is not a readable image");
  }
  return { width: frame.width, height: frame.height };
}

type LayoutCell = { column: number; row: number; x: number; y: number };

async function composeSheet(input: {
  workDir: string;
  outPath: string;
  width: number;
  height: number;
  frames: string[];
  cells: LayoutCell[];
  labels: { file: string; size: number; color: string; x: number; y: number }[];
  fontFile: string;
}): Promise<void> {
  const args: string[] = [];
  for (const frame of input.frames) args.push("-loop", "1", "-i", frame);

  const filters: string[] = [`color=c=0x111111:s=${input.width}x${input.height}:d=1:r=1,format=rgba[bg]`];
  for (let i = 0; i < input.frames.length; i++) {
    filters.push(
      `[${i}:v]scale=${CONTACT_SHEET_CELL_WIDTH}:${CONTACT_SHEET_CELL_HEIGHT}:force_original_aspect_ratio=decrease:flags=lanczos,` +
        `pad=${CONTACT_SHEET_CELL_WIDTH}:${CONTACT_SHEET_CELL_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0x111111,setsar=1,format=rgba[v${i}]`,
    );
  }

  let last = "bg";
  for (let i = 0; i < input.frames.length; i++) {
    const cell = input.cells[i];
    filters.push(`[${last}][v${i}]overlay=x=${cell.x}:y=${cell.y}:shortest=1[o${i}]`);
    last = `o${i}`;
  }

  const drawtext = input.labels.map(
    (label) =>
      `drawtext=fontfile=${input.fontFile}:textfile=${label.file}:expansion=none:fontsize=${label.size}:fontcolor=${label.color}:x=${label.x}:y=${label.y}`,
  );
  filters.push(`[${last}]${drawtext.join(",")}[out]`);

  args.push("-filter_complex", filters.join(";"), "-map", "[out]", "-frames:v", "1", "-update", "1", input.outPath);
  try {
    await run("render", "ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], {
      cwd: input.workDir,
      windowsHide: true,
      maxBuffer: 32 << 20,
    });
  } catch (error) {
    fail("COMPOSE_FAILED", `ffmpeg could not compose the contact sheet: ${errorTail(error)}`);
  }
}

/**
 * Build a local PNG contact sheet and provenance manifest for an episode's selected kept
 * takes. The caller (service layer) must verify episode ownership and kept selection against
 * the database before calling; this helper independently rejects non-kept, duplicate,
 * missing, non-video and out-of-root inputs and never contacts a provider.
 */
export async function buildEpisodeContactSheet(request: ContactSheetRequest): Promise<ContactSheetResult> {
  if (!isRecord(request)) fail("INVALID_SELECTION", "request must be an object");
  const episode = validateEpisode(request.episode);
  if (!Array.isArray(request.takes) || request.takes.length === 0) {
    fail("NO_TAKES", "No selected kept takes were supplied for the contact sheet");
  }

  const validated = request.takes.map((take, i) => validateTake(take, i));
  const seen = new Set<number>();
  for (const take of validated) {
    if (seen.has(take.position)) fail("DUPLICATE_POSITION", `Slot position ${take.position} appears more than once`);
    seen.add(take.position);
  }
  validated.sort((a, b) => a.position - b.position);

  const available = await ffmpegAvailable();
  if (!available.ffmpeg || !available.ffprobe) {
    const missing = [!available.ffmpeg ? "ffmpeg" : null, !available.ffprobe ? "ffprobe" : null].filter(Boolean).join(" and ");
    fail("FFMPEG_UNAVAILABLE", `${missing} is required for a local contact sheet`);
  }

  const probed: ProbedTake[] = await Promise.all(
    validated.map(async (take) => {
      let info: Awaited<ReturnType<typeof probe>>;
      try {
        info = await probe(take.videoPath);
      } catch (error) {
        fail("INVALID_MEDIA", `Could not probe ${take.jobId}: ${errorTail(error)}`);
      }
      if (info.kind !== "video") fail("INVALID_MEDIA", `${take.jobId} is not a video file`);
      if (info.durationS === null || !Number.isFinite(info.durationS) || info.durationS <= 0) {
        fail("INVALID_MEDIA", `${take.jobId} has no usable video duration`);
      }
      if (!info.width || !info.height) fail("INVALID_MEDIA", `${take.jobId} has no readable video dimensions`);
      const frameTimeS = Number(Math.min(info.durationS / 2, 2).toFixed(3));
      if (!(frameTimeS > 0)) fail("INVALID_MEDIA", `${take.jobId} is too short to extract a frame`);
      return {
        position: take.position,
        jobId: take.jobId,
        verdict: take.verdict,
        videoPath: take.videoPath,
        relativeVideo: dataRelativePath(take.videoPath).split(path.sep).join("/"),
        script: take.script,
        citation: take.citation,
        provenance: take.provenance,
        durationS: info.durationS,
        sourceWidth: info.width,
        sourceHeight: info.height,
        frameTimeS,
      };
    }),
  );

  const rowCount = Math.ceil(probed.length / CONTACT_SHEET_COLUMNS);
  const width = CONTACT_SHEET_MARGIN * 2 + CONTACT_SHEET_COLUMNS * CONTACT_SHEET_CELL_WIDTH + (CONTACT_SHEET_COLUMNS - 1) * CONTACT_SHEET_GAP;
  const height =
    CONTACT_SHEET_MARGIN * 2 +
    CONTACT_SHEET_HEADER_HEIGHT +
    rowCount * (CONTACT_SHEET_CELL_HEIGHT + CONTACT_SHEET_LABEL_HEIGHT) +
    (rowCount - 1) * CONTACT_SHEET_GAP;

  const cells: LayoutCell[] = probed.map((_, i) => {
    const column = i % CONTACT_SHEET_COLUMNS;
    const row = Math.floor(i / CONTACT_SHEET_COLUMNS);
    return {
      column,
      row,
      x: CONTACT_SHEET_MARGIN + column * (CONTACT_SHEET_CELL_WIDTH + CONTACT_SHEET_GAP),
      y: CONTACT_SHEET_MARGIN + CONTACT_SHEET_HEADER_HEIGHT + row * (CONTACT_SHEET_CELL_HEIGHT + CONTACT_SHEET_LABEL_HEIGHT + CONTACT_SHEET_GAP),
    };
  });

  const sourceFont = fontCandidate();
  let fontExtension = path.extname(sourceFont).toLowerCase();
  if (!/^\.[a-z0-9]{1,5}$/.test(fontExtension)) fontExtension = ".ttf";
  const fontName = `label-font${fontExtension}`;

  const episodeRoot = path.join(paths.exports, episode.id);
  const episodeRootExisted = fs.existsSync(episodeRoot);
  fs.mkdirSync(episodeRoot, { recursive: true });

  const exportId = createExportId(episodeRoot);
  const finalDir = path.join(episodeRoot, exportId);
  const stagingDir = path.join(episodeRoot, `.staging-${exportId}`);
  const workDir = path.join(stagingDir, "work");
  const outDir = path.join(stagingDir, "out");
  const pngPath = path.join(finalDir, PNG_NAME);
  const manifestPath = path.join(finalDir, MANIFEST_NAME);

  let published = false;
  try {
    if (!within(episodeRoot, stagingDir) || !path.basename(stagingDir).startsWith(".staging-")) {
      fail("OUTPUT_INVALID", "Refusing to create an unsafe staging directory");
    }
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.copyFileSync(sourceFont, path.join(workDir, fontName));

    const labels: { file: string; size: number; color: string; x: number; y: number }[] = [];
    const headerLabel = "header.txt";
    fs.writeFileSync(
      path.join(workDir, headerLabel),
      // Portable label fonts cannot render every title's CJK/emoji glyphs. Keep the
      // full title in the manifest and identify this sheet with its stable episode ID.
      `Episode contact sheet · ${labelText(episode.id, 80)}`,
      "utf8",
    );
    labels.push({ file: headerLabel, size: 20, color: "0xF2F2F2", x: CONTACT_SHEET_MARGIN, y: CONTACT_SHEET_MARGIN + 18 });

    const framePaths: string[] = [];
    const frameSizes: { width: number; height: number }[] = [];
    for (let i = 0; i < probed.length; i++) {
      const take = probed[i];
      const ordinal = String(take.position).padStart(2, "0");
      const framePath = path.join(workDir, `frame-${ordinal}-${i}.png`);
      frameSizes.push(await extractFrame(take.videoPath, take.frameTimeS, framePath));
      framePaths.push(framePath);

      const slotFile = `slot-${ordinal}-${i}-a.txt`;
      const jobFile = `slot-${ordinal}-${i}-b.txt`;
      fs.writeFileSync(path.join(workDir, slotFile), `Slot ${take.position} · kept`, "utf8");
      fs.writeFileSync(path.join(workDir, jobFile), take.jobId, "utf8");
      const cell = cells[i];
      const jobFontSize = Math.max(9, Math.min(12, Math.floor(230 / Math.max(1, take.jobId.length * 0.62))));
      labels.push({
        file: slotFile,
        size: 17,
        color: "0xFFFFFF",
        x: cell.x,
        y: cell.y + CONTACT_SHEET_CELL_HEIGHT + 8,
      });
      labels.push({
        file: jobFile,
        size: jobFontSize,
        color: "0xB8B8B8",
        x: cell.x,
        y: cell.y + CONTACT_SHEET_CELL_HEIGHT + 36,
      });
    }

    const pngOut = path.join(outDir, PNG_NAME);
    await composeSheet({
      workDir,
      outPath: pngOut,
      width,
      height,
      frames: framePaths,
      cells,
      labels,
      fontFile: fontName,
    });

    if (!fs.existsSync(pngOut) || fs.statSync(pngOut).size === 0) fail("OUTPUT_INVALID", "The contact sheet image was not written");
    const actual = await probe(pngOut);
    if (actual.kind !== "image" || actual.width !== width || actual.height !== height) {
      fail("OUTPUT_INVALID", `The contact sheet has unexpected dimensions ${actual.width ?? "?"}x${actual.height ?? "?"}; expected ${width}x${height}`);
    }

    const pngUrl = fileUrl(pngPath);
    const manifestUrl = fileUrl(manifestPath);
    const slots: ContactSheetSlotManifest[] = probed.map((take, i) => ({
      position: take.position,
      job_id: take.jobId,
      verdict: "kept",
      script: take.script,
      citation: take.citation,
      source_video: take.relativeVideo,
      actual: { duration_s: take.durationS, width: take.sourceWidth, height: take.sourceHeight },
      frame: {
        time_s: take.frameTimeS,
        width: frameSizes[i].width,
        height: frameSizes[i].height,
        column: cells[i].column,
        row: cells[i].row,
        x: cells[i].x,
        y: cells[i].y,
      },
      provenance: take.provenance,
      provenance_status: take.provenance ? "provided" : "unavailable",
      cost_basis: take.provenance?.costBasis ?? null,
    }));

    const manifest: ContactSheetManifest = {
      schema: "h3-studio.episode-contact-sheet.v1",
      kind: "episode-contact-sheet",
      generated_at: new Date().toISOString(),
      exporter: { app: "h3-studio", version: 1 },
      episode: { id: episode.id, title: episode.title, air_date: episode.airDate },
      layout: {
        background: CONTACT_SHEET_BACKGROUND,
        columns: CONTACT_SHEET_COLUMNS,
        cell_width: CONTACT_SHEET_CELL_WIDTH,
        cell_height: CONTACT_SHEET_CELL_HEIGHT,
        label_height: CONTACT_SHEET_LABEL_HEIGHT,
        header_height: CONTACT_SHEET_HEADER_HEIGHT,
        gap: CONTACT_SHEET_GAP,
        margin: CONTACT_SHEET_MARGIN,
        width,
        height,
      },
      frame_strategy: FRAME_STRATEGY,
      selection: {
        source: "caller-provided-kept-takes",
        take_count: slots.length,
        positions: slots.map((s) => s.position),
        job_ids: slots.map((s) => s.job_id),
      },
      slots,
      files: { png: PNG_NAME, manifest: MANIFEST_NAME, png_url: pngUrl, manifest_url: manifestUrl },
    };

    fs.writeFileSync(path.join(outDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    try {
      fs.renameSync(outDir, finalDir);
    } catch (error) {
      fail("OUTPUT_INVALID", `Could not publish the contact sheet export: ${errorTail(error)}`);
    }
    published = true;

    return {
      exportId,
      episodeId: episode.id,
      pngPath,
      manifestPath,
      pngUrl,
      manifestUrl,
      width,
      height,
      columns: CONTACT_SHEET_COLUMNS,
      cell: { width: CONTACT_SHEET_CELL_WIDTH, height: CONTACT_SHEET_CELL_HEIGHT, labelHeight: CONTACT_SHEET_LABEL_HEIGHT },
      slots: probed.map((take, i) => ({
        position: take.position,
        jobId: take.jobId,
        verdict: "kept",
        durationS: take.durationS,
        frameTimeS: take.frameTimeS,
        script: take.script,
        citation: take.citation,
        sourceVideo: take.relativeVideo,
        source: { width: take.sourceWidth, height: take.sourceHeight, durationS: take.durationS },
        frame: {
          width: frameSizes[i].width,
          height: frameSizes[i].height,
          column: cells[i].column,
          row: cells[i].row,
          x: cells[i].x,
          y: cells[i].y,
        },
        provenance: take.provenance,
      })),
      manifest,
    };
  } finally {
    try {
      if (within(episodeRoot, stagingDir) && path.basename(stagingDir).startsWith(".staging-") && fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      if (!published && !episodeRootExisted && fs.existsSync(episodeRoot)) fs.rmdirSync(episodeRoot);
    } catch {
      /* temp cleanup is best effort and must not hide the export result */
    }
  }
}
