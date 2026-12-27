import { WorkloadError } from "./workload.js";
import crypto from "node:crypto";
import fs from "node:fs";
import type { Stats } from "node:fs";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { getDb, json } from "./db.js";
import { mimeOf, probe, kindOf, type MediaKind, type ProbeResult } from "./media.js";
import { assertPathInsideWorkspace, getDataDir } from "./paths.js";
import { currentWorkspaceId, getStudioContext } from "./studio-context.js";

// Immutable local asset store (spec A5 `asset_blobs`) and the I02/I05 prerequisite for
// managed inputs. Callers hand in a local media path; the store copies the bytes it actually
// read into `data/assets/<sha256>/asset.<ext>`, validates the copy with the existing media
// probe, publishes it without overwriting anything and only then records metadata.
//
// Content is addressed by SHA-256, so the same bytes from any caller reuse one canonical
// file/row. The API deliberately has no output-path argument: every managed path is derived
// here and checked to stay inside DATA_DIR/assets (including after realpath). This module
// makes no provider calls, reads no secrets and never deletes historical assets; it only
// removes its own staging file after a failure.

export type AssetSnapshot = {
  sha256: string;
  /** Absolute managed path (inside DATA_DIR). */
  path: string;
  /** Path relative to DATA_DIR, using forward slashes: `assets/<sha256>/asset.<ext>`. */
  relativePath: string;
  bytes: number;
  mediaKind: MediaKind;
  /** Same shape as media.probe() so manifests can record it unchanged. */
  probe: ProbeResult;
  /** Epoch ms of the first successful validation; stable across dedup/reuse. */
  validatedAt: number;
};

export type AssetStoreErrorCode =
  | "INVALID_INPUT"
  | "SOURCE_NOT_FOUND"
  | "SOURCE_NOT_FILE"
  | "UNSUPPORTED_MEDIA"
  | "EMPTY_MEDIA"
  | "INVALID_MEDIA"
  | "BLOB_CONFLICT"
  | "PATH_ESCAPE"
  | "SNAPSHOT_INVALID"
  | "SNAPSHOT_CORRUPT"
  | "NOT_REGISTERED";

export class AssetStoreError extends Error {
  constructor(
    public readonly code: AssetStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AssetStoreError";
  }
}

const ASSET_ROOT_NAME = "assets";
const STAGING_NAME = ".staging";
const assetsDir = () => path.join(getDataDir(), ASSET_ROOT_NAME);
const stagingDir = () => path.join(assetsDir(), STAGING_NAME);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const CANONICAL_BASENAME = /^asset\.[a-z0-9]+$/;
const MEDIA_KINDS: readonly MediaKind[] = ["image", "video", "audio"];

type AssetBlobRow = {
  sha256: string;
  relative_path: string;
  bytes: number;
  media_kind: string;
  validated_meta_json: string | null;
  validated_at: number | null;
  created_at: number;
};

function fail(code: AssetStoreErrorCode, message: string): never {
  throw new AssetStoreError(code, message);
}

function errorCode(e: unknown): string | undefined {
  if (typeof e === "object" && e !== null && "code" in e) {
    const code = (e as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

/** True when `child` is strictly below `parent` (not equal, no `..` escape, not absolute-other). */
function isStrictlyInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Validate a stored/DTO relative path and resolve it under DATA_DIR. Only the canonical
 * `assets/<64 hex>/asset.<ext>` shape is accepted, so a caller cannot smuggle traversal or an
 * arbitrary location into verify/get.
 */
function resolveManagedRelative(relativePath: string, expectedSha?: string): string {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    fail("SNAPSHOT_INVALID", "An asset snapshot needs a nonempty relativePath.");
  }
  const normalized = relativePath.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (
    parts.length !== 3 ||
    parts[0] !== ASSET_ROOT_NAME ||
    !SHA256_HEX.test(parts[1]) ||
    !CANONICAL_BASENAME.test(parts[2])
  ) {
    fail("PATH_ESCAPE", `Asset path is not a canonical managed relative path: ${relativePath}`);
  }
  if (expectedSha && parts[1] !== expectedSha) {
    fail("SNAPSHOT_INVALID", `Asset path ${relativePath} does not belong to sha256 ${expectedSha}.`);
  }
  const dataDir = getDataDir();
  const abs = path.resolve(dataDir, parts[0], parts[1], parts[2]);
  if (!isStrictlyInside(dataDir, abs)) {
    fail("PATH_ESCAPE", `Asset path escapes DATA_DIR: ${relativePath}`);
  }
  return abs;
}

/** Resolve and confirm the managed root itself is DATA_DIR/assets, not a symlink elsewhere. */
async function managedRoot(): Promise<{ real: string }> {
  const dataDir = getDataDir();
  const targetAssetsDir = assetsDir();
  await fsp.mkdir(targetAssetsDir, { recursive: true });
  const dataReal = await fsp.realpath(dataDir);
  const assetsReal = await fsp.realpath(targetAssetsDir);
  const expected = path.join(dataReal, ASSET_ROOT_NAME);
  if (!samePath(assetsReal, expected)) {
    fail("PATH_ESCAPE", `Managed asset root ${targetAssetsDir} resolves outside DATA_DIR/assets (${assetsReal}).`);
  }
  return { real: assetsReal };
}

/**
 * Create a managed subdirectory and confirm its realpath is exactly the expected child of the
 * managed root. Rejects pre-existing symlinks/junctions that would let a write escape.
 */
async function ensureManagedDir(dir: string, rootReal: string, expectedName: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  const real = await fsp.realpath(dir);
  const expected = path.join(rootReal, expectedName);
  if (!isStrictlyInside(rootReal, real) || !samePath(real, expected)) {
    fail("PATH_ESCAPE", `Managed path ${dir} resolves outside the asset store (${real}).`);
  }
  return real;
}

/**
 * Confirm a published blob is a regular file at the canonical digest location. This is the
 * boundary check used before any existing blob is reused; it does not look at content.
 */
async function assertManagedFileLocation(abs: string, sha256: string, rootReal: string): Promise<void> {
  let dirReal: string;
  try {
    dirReal = await fsp.realpath(path.dirname(abs));
  } catch (e) {
    if (errorCode(e) === "ENOENT") fail("SNAPSHOT_CORRUPT", `Managed blob directory is missing for ${sha256}.`);
    throw e;
  }
  const expectedDir = path.join(rootReal, sha256);
  if (!isStrictlyInside(rootReal, dirReal) || !samePath(dirReal, expectedDir)) {
    fail("PATH_ESCAPE", `Managed blob directory for ${sha256} resolves outside the asset store (${dirReal}).`);
  }

  let st: Stats;
  try {
    st = await fsp.lstat(abs);
  } catch (e) {
    if (errorCode(e) === "ENOENT") fail("SNAPSHOT_CORRUPT", `Managed blob file is missing for ${sha256}.`);
    throw e;
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    fail("PATH_ESCAPE", `Managed blob ${abs} is not a regular file.`);
  }

  let real: string;
  try {
    real = await fsp.realpath(abs);
  } catch (e) {
    if (errorCode(e) === "ENOENT") fail("SNAPSHOT_CORRUPT", `Managed blob file is missing for ${sha256}.`);
    throw e;
  }
  const expectedAbs = path.join(expectedDir, path.basename(abs));
  if (!isStrictlyInside(rootReal, real) || !samePath(real, expectedAbs)) {
    fail("PATH_ESCAPE", `Managed blob ${abs} resolves outside the asset store (${real}).`);
  }
}

async function sha256OfFile(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Location + size + digest check for an already-published blob. Never re-encodes/substitutes. */
async function assertManagedBlobFile(
  abs: string,
  sha256: string,
  bytes: number,
  rootReal: string,
): Promise<void> {
  await assertManagedFileLocation(abs, sha256, rootReal);
  let size: number;
  try {
    size = (await fsp.stat(abs)).size;
  } catch (e) {
    if (errorCode(e) === "ENOENT") fail("SNAPSHOT_CORRUPT", `Managed blob file is missing for ${sha256}.`);
    throw e;
  }
  if (size !== bytes) {
    fail("SNAPSHOT_CORRUPT", `Managed blob ${sha256} is ${size} bytes, expected ${bytes}.`);
  }
  let digest: string;
  try {
    digest = await sha256OfFile(abs);
  } catch (e) {
    if (errorCode(e) === "ENOENT") fail("SNAPSHOT_CORRUPT", `Managed blob file is missing for ${sha256}.`);
    throw e;
  }
  if (digest !== sha256) {
    fail("SNAPSHOT_CORRUPT", `Managed blob bytes do not match sha256 ${sha256}.`);
  }
}

function parseProbe(metaJson: string | null): ProbeResult | null {
  if (!metaJson) return null;
  const meta = json<Record<string, unknown> | null>(metaJson, null);
  if (!meta || typeof meta !== "object") return null;
  const kind = meta.kind;
  if (typeof kind !== "string" || !MEDIA_KINDS.includes(kind as MediaKind)) return null;
  if (typeof meta.bytes !== "number" || !Number.isInteger(meta.bytes) || meta.bytes <= 0) return null;
  if (typeof meta.hasAudio !== "boolean") return null;
  if (meta.durationS !== null && typeof meta.durationS !== "number") return null;
  if (meta.width !== null && typeof meta.width !== "number") return null;
  if (meta.height !== null && typeof meta.height !== "number") return null;
  if (meta.formatName !== null && typeof meta.formatName !== "string") return null;
  return meta as unknown as ProbeResult;
}

function selectBlob(sha256: string): AssetBlobRow | undefined {
  return getDb()
    .prepare(
      `SELECT sha256, relative_path, bytes, media_kind, validated_meta_json, validated_at, created_at
         FROM asset_blobs WHERE sha256 = ?`,
    )
    .get(sha256) as AssetBlobRow | undefined;
}

function assertRowMatches(
  row: AssetBlobRow,
  sha256: string,
  relativePath: string,
  bytes: number,
  mediaKind: MediaKind,
): void {
  if (
    row.sha256 !== sha256 ||
    row.relative_path !== relativePath ||
    row.bytes !== bytes ||
    row.media_kind !== mediaKind
  ) {
    fail(
      "BLOB_CONFLICT",
      `asset_blobs already records ${sha256} with different bytes/path/kind; refusing to overwrite it.`,
    );
  }
}

function snapshotFromRow(row: AssetBlobRow): AssetSnapshot {
  const sha256 = row.sha256;
  if (!SHA256_HEX.test(sha256)) fail("BLOB_CONFLICT", `asset_blobs contains an invalid sha256: ${sha256}.`);
  const relativePath = String(row.relative_path).replace(/\\/g, "/");
  const abs = resolveManagedRelative(relativePath, sha256);
  const mediaKind = row.media_kind as MediaKind;
  if (!MEDIA_KINDS.includes(mediaKind)) {
    fail("BLOB_CONFLICT", `asset_blobs contains an invalid media_kind for ${sha256}: ${row.media_kind}.`);
  }
  if (!Number.isInteger(row.bytes) || row.bytes <= 0) {
    fail("BLOB_CONFLICT", `asset_blobs contains invalid byte length for ${sha256}.`);
  }
  const probed = parseProbe(row.validated_meta_json);
  if (!probed || probed.kind !== mediaKind || probed.bytes !== row.bytes) {
    fail("BLOB_CONFLICT", `asset_blobs has no compatible validation metadata for ${sha256}.`);
  }
  const validatedAt = row.validated_at ?? row.created_at;
  if (!Number.isInteger(validatedAt) || validatedAt < 0) {
    fail("BLOB_CONFLICT", `asset_blobs has no valid validation timestamp for ${sha256}.`);
  }
  return { sha256, path: abs, relativePath, bytes: row.bytes, mediaKind, probe: probed, validatedAt };
}

function assertSnapshotShape(snapshot: AssetSnapshot): void {
  if (!snapshot || typeof snapshot !== "object") fail("SNAPSHOT_INVALID", "Asset snapshot must be an object.");
  if (typeof snapshot.sha256 !== "string" || !SHA256_HEX.test(snapshot.sha256)) {
    fail("SNAPSHOT_INVALID", "Asset snapshot sha256 must be 64 lowercase hex characters.");
  }
  if (!Number.isInteger(snapshot.bytes) || snapshot.bytes <= 0) {
    fail("SNAPSHOT_INVALID", "Asset snapshot bytes must be a positive integer.");
  }
  if (!MEDIA_KINDS.includes(snapshot.mediaKind)) {
    fail("SNAPSHOT_INVALID", `Asset snapshot has an unknown mediaKind: ${String(snapshot.mediaKind)}.`);
  }
  if (typeof snapshot.relativePath !== "string" || snapshot.relativePath.length === 0) {
    fail("SNAPSHOT_INVALID", "Asset snapshot relativePath is required.");
  }
  if (typeof snapshot.path !== "string" || !path.isAbsolute(snapshot.path)) {
    fail("SNAPSHOT_INVALID", "Asset snapshot path must be an absolute managed path.");
  }
  if (!Number.isInteger(snapshot.validatedAt) || snapshot.validatedAt < 0) {
    fail("SNAPSHOT_INVALID", "Asset snapshot validatedAt must be a nonnegative integer.");
  }
  const probed = snapshot.probe;
  if (!probed || typeof probed !== "object") fail("SNAPSHOT_INVALID", "Asset snapshot probe is required.");
  if (probed.kind !== snapshot.mediaKind || probed.bytes !== snapshot.bytes) {
    fail("SNAPSHOT_INVALID", "Asset snapshot probe is inconsistent with its mediaKind/bytes.");
  }
}

/**
 * Cross-check probe facts against the declared kind. A `.png` extension is not trusted on its
 * own: the opened content must describe the matching stream type and be usable by the provider
 * validators that consume media.probe() metadata.
 */
function validateProbe(probed: ProbeResult, mediaKind: MediaKind, bytes: number, label: string): void {
  if (probed.kind !== mediaKind) {
    fail("INVALID_MEDIA", `${label} is ${probed.kind}, not ${mediaKind}.`);
  }
  if (!Number.isInteger(probed.bytes) || probed.bytes !== bytes) {
    fail("INVALID_MEDIA", `${label} probe byte count ${probed.bytes} does not match the copied ${bytes} bytes.`);
  }
  const format = (probed.formatName ?? "").toLowerCase();
  const imageFormat = /png|jpeg|jpg|webp|bmp|tiff/.test(format);
  const videoFormat = /mp4|mov|matroska|webm|avi|mpeg/.test(format);
  const audioFormat = /mp3|wav|flac|ogg|aac|m4a/.test(format);

  if (mediaKind === "image") {
    if (!imageFormat) fail("INVALID_MEDIA", `${label} is not a decodable image container (${format || "unknown"}).`);
    if (!probed.width || !probed.height || probed.width <= 0 || probed.height <= 0) {
      fail("INVALID_MEDIA", `${label} has no usable image dimensions.`);
    }
    if (probed.hasAudio) fail("INVALID_MEDIA", `${label} unexpectedly carries an audio stream.`);
    return;
  }

  if (mediaKind === "video") {
    if (imageFormat || (audioFormat && !videoFormat)) {
      fail("INVALID_MEDIA", `${label} is not a video container (${format || "unknown"}).`);
    }
    if (!probed.width || !probed.height || probed.width <= 0 || probed.height <= 0) {
      fail("INVALID_MEDIA", `${label} has no usable video dimensions.`);
    }
    if (probed.durationS == null || !Number.isFinite(probed.durationS) || probed.durationS <= 0) {
      fail("INVALID_MEDIA", `${label} has no usable video duration.`);
    }
    return;
  }

  if (imageFormat) fail("INVALID_MEDIA", `${label} is an image, not audio.`);
  if (!probed.hasAudio) fail("INVALID_MEDIA", `${label} has no decodable audio stream.`);
  if (probed.width != null || probed.height != null) {
    fail("INVALID_MEDIA", `${label} carries a video stream, not audio only.`);
  }
  if (probed.durationS == null || !Number.isFinite(probed.durationS) || probed.durationS <= 0) {
    fail("INVALID_MEDIA", `${label} has no usable audio duration.`);
  }
}

/** Canonical extension derived from probed content, so identical bytes pick the same basename. */
function canonicalExtension(probed: ProbeResult): string {
  const format = (probed.formatName ?? "").toLowerCase();
  if (format.includes("png")) return "png";
  if (format.includes("jpeg") || format.includes("jpg") || format.includes("mjpeg")) return "jpg";
  if (format.includes("webp")) return "webp";
  if (format.includes("matroska") || format.includes("webm")) return "mkv";
  if (format.includes("mp4") || format.includes("mov")) return probed.kind === "audio" ? "m4a" : "mp4";
  if (format.includes("mp3")) return "mp3";
  if (format.includes("wav")) return "wav";
  if (format.includes("flac")) return "flac";
  if (format.includes("ogg")) return "ogg";
  if (format.includes("aac")) return "aac";
  return "bin";
}

async function probeCopiedBytes(stagingPath: string, label: string): Promise<ProbeResult> {
  try {
    return await probe(stagingPath);
  } catch (e) {
    if (e instanceof WorkloadError) throw e;
    fail("INVALID_MEDIA", `${label} is not a decodable supported media file: ${describeError(e)}`);
  }
}

/** Best-effort removal of the staging file only, and only after re-confirming it is in staging. */
async function cleanupStaging(stagingPath: string, stagingReal: string): Promise<void> {
  try {
    const dirReal = await fsp.realpath(path.dirname(stagingPath));
    if (!samePath(dirReal, stagingReal)) return;
    await fsp.rm(stagingPath, { force: true });
  } catch {
    /* best effort; never touch anything outside our own staging directory */
  }
}

/**
 * Publish staging bytes at the canonical final path without ever replacing an existing file.
 * Hard-link creation is exclusive; on filesystems without hard links a same-volume rename is
 * used only after confirming the destination is still absent. If the destination already
 * exists, its bytes are verified against the expected digest before reuse.
 */
async function publishExclusive(
  stagingPath: string,
  finalPath: string,
  sha256: string,
  bytes: number,
  rootReal: string,
): Promise<void> {
  try {
    await fsp.link(stagingPath, finalPath);
    await assertManagedFileLocation(finalPath, sha256, rootReal);
    return;
  } catch (e) {
    const code = errorCode(e);
    if (e instanceof AssetStoreError) throw e;
    if (code === "EEXIST") {
      await assertManagedBlobFile(finalPath, sha256, bytes, rootReal);
      return;
    }
    if (!["EPERM", "ENOTSUP", "ENOSYS", "EXDEV"].includes(code ?? "")) {
      fail("BLOB_CONFLICT", `Could not publish managed asset ${sha256}: ${describeError(e)}`);
    }
  }

  // Fallback for filesystems that cannot create hard links (same volume, so rename is atomic).
  let existing: Stats | null = null;
  try {
    existing = await fsp.lstat(finalPath);
  } catch (e) {
    if (errorCode(e) !== "ENOENT") throw e;
  }
  if (existing) {
    await assertManagedBlobFile(finalPath, sha256, bytes, rootReal);
    return;
  }
  await fsp.rename(stagingPath, finalPath);
  await assertManagedFileLocation(finalPath, sha256, rootReal);
}

function registerBlob(
  sha256: string,
  relativePath: string,
  bytes: number,
  mediaKind: MediaKind,
  probed: ProbeResult,
): AssetBlobRow {
  const now = Date.now();
  try {
    getDb()
      .prepare(
        `INSERT INTO asset_blobs (sha256, relative_path, bytes, media_kind, validated_meta_json, validated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO NOTHING`,
      )
      .run(sha256, relativePath, bytes, mediaKind, JSON.stringify(probed), now, now);
  } catch (e) {
    const raced = selectBlob(sha256);
    if (!raced) {
      fail("BLOB_CONFLICT", `Could not register asset blob ${sha256}: ${describeError(e)}`);
    }
  }
  const row = selectBlob(sha256);
  if (!row) fail("BLOB_CONFLICT", `Asset blob ${sha256} disappeared while it was being registered.`);
  assertRowMatches(row, sha256, relativePath, bytes, mediaKind);
  return row;
}

/**
 * Copy `localPath` into the managed asset store and return its immutable snapshot.
 *
 * The digest covers the bytes written to staging (not a later re-read of the mutable source).
 * Identical bytes always resolve to `assets/<sha256>/asset.<ext>`; an existing blob whose bytes
 * or metadata disagree fails closed rather than being replaced.
 */
export async function snapshotAsset(localPath: string): Promise<AssetSnapshot> {
  if (typeof localPath !== "string" || localPath.trim().length === 0) {
    fail("INVALID_INPUT", "snapshotAsset needs a nonempty local file path.");
  }
  const source = assertPathInsideWorkspace(localPath);
  const mediaKind = kindOf(source);
  if (!mediaKind) {
    fail("UNSUPPORTED_MEDIA", `Unsupported media type: ${path.basename(source)}`);
  }

  let sourceHandle: FileHandle;
  try {
    sourceHandle = await fsp.open(source, "r");
  } catch (e) {
    if (errorCode(e) === "ENOENT") fail("SOURCE_NOT_FOUND", `Source media file not found: ${source}`);
    fail("SOURCE_NOT_FILE", `Could not open a regular source media file: ${source} (${describeError(e)})`);
  }

  let stagingPath: string | null = null;
  let stagingReal: string | null = null;
  try {
    const stat = await sourceHandle.stat();
    if (!stat.isFile()) fail("SOURCE_NOT_FILE", `Source media is not a regular file: ${source}`);

    const root = await managedRoot();
    const curStaging = stagingDir();
    stagingReal = await ensureManagedDir(curStaging, root.real, STAGING_NAME);

    const ext = path.extname(source).toLowerCase();
    if (!/^\.[a-z0-9]{1,8}$/.test(ext)) fail("UNSUPPORTED_MEDIA", `Unsupported media type: ${path.basename(source)}`);
    stagingPath = path.join(curStaging, `${process.pid}-${crypto.randomUUID()}${ext}`);

    const out = await fsp.open(stagingPath, "wx");
    let copied = 0;
    let digest = "";
    try {
      const hash = crypto.createHash("sha256");
      const buffer = Buffer.allocUnsafe(1 << 20);
      for (;;) {
        const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, copied);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        let written = 0;
        while (written < bytesRead) {
          const { bytesWritten } = await out.write(buffer, written, bytesRead - written, copied + written);
          if (bytesWritten === 0) fail("INVALID_MEDIA", `Could not copy source media ${source}.`);
          written += bytesWritten;
        }
        copied += bytesRead;
      }
      await out.sync();
      digest = hash.digest("hex");
    } finally {
      await out.close();
    }

    if (copied === 0) fail("EMPTY_MEDIA", `Source media is empty: ${source}`);

    const probed = await probeCopiedBytes(stagingPath, path.basename(source));
    validateProbe(probed, mediaKind, copied, path.basename(source));

    const relativePath = `${ASSET_ROOT_NAME}/${digest}/asset.${canonicalExtension(probed)}`;
    const finalPath = resolveManagedRelative(relativePath, digest);

    // Reuse a registered blob only after its exact bytes and location verify. A missing or
    // altered blob fails closed: the source is never silently re-copied over it.
    const registered = selectBlob(digest);
    if (registered) {
      assertRowMatches(registered, digest, relativePath, copied, mediaKind);
      await assertManagedBlobFile(finalPath, digest, copied, root.real);
      return snapshotFromRow(registered);
    }

    await ensureManagedDir(path.dirname(finalPath), root.real, digest);
    await publishExclusive(stagingPath, finalPath, digest, copied, root.real);
    const row = registerBlob(digest, relativePath, copied, mediaKind, probed);
    try {
      getStudioContext()?.blobStore?.onFileCommitted?.({
        workspaceId: currentWorkspaceId(),
        relativePath,
        absPath: finalPath,
        bytes: copied,
        mime: mimeOf(finalPath),
      });
    } catch {
      /* background offload notification must never block asset snapshot */
    }
    return snapshotFromRow(row);
  } finally {
    await sourceHandle.close();
    if (stagingPath && stagingReal) await cleanupStaging(stagingPath, stagingReal);
  }
}

/**
 * Verify bytes/hash, decodability and the managed location of a snapshot before reuse or
 * regeneration. Timestamps are not identity: they may differ only if the caller mutated them,
 * and content checks do not depend on them. No re-encoding or substitution happens here.
 */
export async function verifyAssetSnapshot(snapshot: AssetSnapshot): Promise<void> {
  assertSnapshotShape(snapshot);
  const abs = resolveManagedRelative(snapshot.relativePath, snapshot.sha256);
  if (!samePath(abs, snapshot.path)) {
    fail("SNAPSHOT_INVALID", `Snapshot path ${snapshot.path} is not the managed path ${abs}.`);
  }

  const row = selectBlob(snapshot.sha256);
  if (!row) fail("NOT_REGISTERED", `Asset ${snapshot.sha256} is not registered in asset_blobs.`);
  if (
    row.sha256 !== snapshot.sha256 ||
    row.relative_path !== snapshot.relativePath ||
    row.bytes !== snapshot.bytes ||
    row.media_kind !== snapshot.mediaKind
  ) {
    fail("SNAPSHOT_INVALID", `Snapshot metadata does not match asset_blobs for ${snapshot.sha256}.`);
  }

  const root = await managedRoot();
  await assertManagedBlobFile(abs, snapshot.sha256, snapshot.bytes, root.real);

  let probed: ProbeResult;
  try {
    probed = await probe(abs);
  } catch (e) {
    if (e instanceof WorkloadError) throw e;
    fail("SNAPSHOT_CORRUPT", `Managed asset ${snapshot.sha256} is no longer decodable: ${describeError(e)}`);
  }
  validateProbe(probed, snapshot.mediaKind, snapshot.bytes, `Managed asset ${snapshot.sha256}`);
}

/** Registered snapshot lookup by digest; returns null only when no such blob is recorded. */
export function getAssetSnapshot(sha256: string): AssetSnapshot | null {
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) {
    fail("INVALID_INPUT", "getAssetSnapshot needs a 64-character lowercase hex sha256.");
  }
  const row = selectBlob(sha256);
  return row ? snapshotFromRow(row) : null;
}
