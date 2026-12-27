// I02/I05 prerequisite tests for the immutable local asset store: content-addressed copies,
// dedup/concurrent publication, fail-closed corruption, source independence and managed-path
// boundaries. Real ffmpeg/ffprobe build and probe synthetic fixtures; no network, no provider
// calls, isolated H3_STUDIO_DATA_DIR. Metadata is checked against the exact I01 asset_blobs
// columns (no schema change is made by this module).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-assets-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

// Any accidental network attempt must fail the suite instead of escaping.
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("network access attempted by the asset-store tests");
}) as typeof fetch;

const store = await import("../src/core/asset-store.js");
const dbmod = await import("../src/core/db.js");

const MEDIA = path.join(TMP, "media");
fs.mkdirSync(MEDIA, { recursive: true });

const ff = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
const png = (file: string, size: string) => ff("-f", "lavfi", "-i", `testsrc2=s=${size}:d=1`, "-frames:v", "1", file);

const IMAGE = path.join(MEDIA, "still.png");
const IMAGE2 = path.join(MEDIA, "second.png");
const CONCURRENT = path.join(MEDIA, "concurrent.png");
const ESCAPE = path.join(MEDIA, "escape.png");
const VIDEO = path.join(MEDIA, "clip.mp4");
const AUDIO = path.join(MEDIA, "tone.mp3");
const CORRUPT_AUDIO = path.join(MEDIA, "corrupt.mp3");
const LOST_AUDIO = path.join(MEDIA, "lost.mp3");

png(IMAGE, "96x64");
png(IMAGE2, "80x48");
png(CONCURRENT, "100x60");
png(ESCAPE, "120x72");
ff("-f", "lavfi", "-i", "testsrc2=s=160x96:r=12:d=1", "-f", "lavfi", "-i", "sine=f=440:d=1",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", VIDEO);
ff("-f", "lavfi", "-i", "sine=f=220:d=1", "-c:a", "libmp3lame", AUDIO);
ff("-f", "lavfi", "-i", "sine=f=330:d=1", "-c:a", "libmp3lame", CORRUPT_AUDIO);
ff("-f", "lavfi", "-i", "sine=f=550:d=1", "-c:a", "libmp3lame", LOST_AUDIO);

after(() => {
  globalThis.fetch = realFetch;
});

const sha256Of = (file: string): string => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const blobRow = (sha: string): Record<string, any> | undefined =>
  dbmod.getDb().prepare("SELECT * FROM asset_blobs WHERE sha256 = ?").get(sha) as Record<string, any> | undefined;
const isAssetStoreError = (code: string) => (e: unknown) => e instanceof store.AssetStoreError && e.code === code;

test("snapshots an image into a managed content-addressed blob and records I01 metadata", async () => {
  const sourceBytes = sha256Of(IMAGE);
  const sourceSize = fs.statSync(IMAGE).size;

  const snap = await store.snapshotAsset(IMAGE);

  assert.equal(snap.sha256, sourceBytes);
  assert.equal(snap.bytes, sourceSize);
  assert.equal(snap.mediaKind, "image");
  assert.equal(snap.probe.kind, "image");
  assert.equal(snap.probe.bytes, sourceSize);
  assert.equal(snap.probe.width, 96);
  assert.equal(snap.probe.height, 64);
  assert.equal(snap.probe.hasAudio, false);
  assert.match(snap.sha256, /^[0-9a-f]{64}$/);
  assert.equal(snap.relativePath, `assets/${sourceBytes}/asset.png`);
  assert.equal(path.resolve(snap.path), path.resolve(DATA, snap.relativePath));
  assert.ok(path.resolve(snap.path).startsWith(path.resolve(DATA, "assets") + path.sep));
  assert.equal(sha256Of(snap.path), sourceBytes);
  assert.equal(sha256Of(IMAGE), sourceBytes, "the source file must not be modified");
  assert.equal(fs.statSync(IMAGE).size, sourceSize);

  // Exact I01 asset_blobs columns (order included); this module adds no schema.
  const columns = (dbmod.getDb().prepare("PRAGMA table_info(asset_blobs)").all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(columns, ["sha256", "relative_path", "bytes", "media_kind", "validated_meta_json", "validated_at", "created_at"]);

  const row = blobRow(sourceBytes);
  assert.ok(row);
  assert.equal(row.relative_path, snap.relativePath);
  assert.equal(row.bytes, sourceSize);
  assert.equal(row.media_kind, "image");
  assert.equal(row.validated_at, snap.validatedAt);
  assert.ok(Number.isInteger(row.created_at));
  assert.deepEqual(JSON.parse(row.validated_meta_json), snap.probe);

  await store.verifyAssetSnapshot(snap);
  assert.deepEqual(store.getAssetSnapshot(sourceBytes), snap);
  assert.equal(store.getAssetSnapshot("f".repeat(64)), null);
});

test("supports video and audio with probe-compatible metadata", async () => {
  const video = await store.snapshotAsset(VIDEO);
  assert.equal(video.mediaKind, "video");
  assert.equal(video.probe.kind, "video");
  assert.equal(video.probe.width, 160);
  assert.equal(video.probe.height, 96);
  assert.ok((video.probe.durationS ?? 0) > 0);
  assert.equal(video.probe.bytes, fs.statSync(VIDEO).size);
  assert.equal(video.relativePath, `assets/${video.sha256}/asset.mp4`);
  await store.verifyAssetSnapshot(video);

  const audio = await store.snapshotAsset(AUDIO);
  assert.equal(audio.mediaKind, "audio");
  assert.equal(audio.probe.kind, "audio");
  assert.equal(audio.probe.hasAudio, true);
  assert.equal(audio.probe.width, null);
  assert.equal(audio.probe.height, null);
  assert.ok((audio.probe.durationS ?? 0) > 0);
  assert.equal(audio.relativePath, `assets/${audio.sha256}/asset.mp3`);
  await store.verifyAssetSnapshot(audio);
});

test("dedupes identical bytes across filenames and concurrent publication", async () => {
  const renamed = path.join(MEDIA, "renamed-concurrent.png");
  fs.copyFileSync(CONCURRENT, renamed);
  const expectedSha = sha256Of(CONCURRENT);

  const results = await Promise.all(Array.from({ length: 8 }, () => store.snapshotAsset(CONCURRENT)));
  const fromOtherName = await store.snapshotAsset(renamed);

  for (const snap of [...results, fromOtherName]) {
    assert.equal(snap.sha256, expectedSha);
    assert.equal(snap.relativePath, `assets/${expectedSha}/asset.png`);
    assert.equal(snap.path, results[0].path);
    assert.equal(snap.validatedAt, results[0].validatedAt);
  }

  const rows = dbmod.getDb().prepare("SELECT sha256 FROM asset_blobs WHERE sha256 = ?").all(expectedSha) as { sha256: string }[];
  assert.equal(rows.length, 1, "concurrent publication must produce exactly one asset_blobs row");
  assert.deepEqual(fs.readdirSync(path.dirname(results[0].path)), [path.basename(results[0].path)]);
  assert.equal(sha256Of(results[0].path), expectedSha);

  await store.verifyAssetSnapshot(results[0]);
  await store.verifyAssetSnapshot(fromOtherName);
});

test("source edits and removal never alter an already-published snapshot", async () => {
  const mutable = path.join(MEDIA, "mutable.png");
  fs.copyFileSync(IMAGE, mutable);
  const first = await store.snapshotAsset(mutable);
  const firstDigest = sha256Of(first.path);

  // Same filename, new valid bytes: a distinct digest is published and the first blob stays.
  fs.copyFileSync(IMAGE2, mutable);
  const second = await store.snapshotAsset(mutable);
  assert.notEqual(second.sha256, first.sha256);
  assert.notEqual(second.path, first.path);
  assert.equal(sha256Of(first.path), firstDigest);
  await store.verifyAssetSnapshot(first);
  await store.verifyAssetSnapshot(second);

  // Removing the source does not affect either managed snapshot.
  fs.rmSync(mutable);
  await store.verifyAssetSnapshot(first);
  await store.verifyAssetSnapshot(second);
  assert.equal(sha256Of(first.path), firstDigest);
  await assert.rejects(store.snapshotAsset(mutable), isAssetStoreError("SOURCE_NOT_FOUND"));
});

test("detects a corrupt blob and refuses to overwrite it from an intact source", async () => {
  const source = path.join(MEDIA, "corrupt-source.mp3");
  fs.copyFileSync(CORRUPT_AUDIO, source);
  const snap = await store.snapshotAsset(source);

  fs.writeFileSync(snap.path, Buffer.from("corrupted managed bytes"));
  await assert.rejects(store.verifyAssetSnapshot(snap), isAssetStoreError("SNAPSHOT_CORRUPT"));

  // The source still hashes to the original digest, but the existing (corrupt) blob is never
  // silently replaced or silently re-copied over.
  assert.equal(sha256Of(source), snap.sha256);
  await assert.rejects(store.snapshotAsset(source), (e: unknown) =>
    e instanceof store.AssetStoreError && (e.code === "SNAPSHOT_CORRUPT" || e.code === "BLOB_CONFLICT"));
  assert.equal(fs.readFileSync(snap.path, "utf8"), "corrupted managed bytes");
  assert.ok(fs.existsSync(source), "a failed snapshot must not delete the caller's source");
});

test("a missing managed blob fails closed instead of regenerating from the source", async () => {
  const source = path.join(MEDIA, "lost-source.mp3");
  fs.copyFileSync(LOST_AUDIO, source);
  const snap = await store.snapshotAsset(source);
  fs.rmSync(snap.path);

  await assert.rejects(store.verifyAssetSnapshot(snap), isAssetStoreError("SNAPSHOT_CORRUPT"));
  await assert.rejects(store.snapshotAsset(source), isAssetStoreError("SNAPSHOT_CORRUPT"));
  assert.equal(fs.existsSync(snap.path), false);
  assert.ok(fs.existsSync(source));
});

test("rejects missing, non-file, unsupported and undecodable sources without publishing", async () => {
  await assert.rejects(store.snapshotAsset(path.join(MEDIA, "missing.png")), isAssetStoreError("SOURCE_NOT_FOUND"));

  const directory = path.join(MEDIA, "folder.png");
  fs.mkdirSync(directory, { recursive: true });
  await assert.rejects(store.snapshotAsset(directory), isAssetStoreError("SOURCE_NOT_FILE"));

  const unsupported = path.join(MEDIA, "notes.txt");
  fs.writeFileSync(unsupported, "not media");
  await assert.rejects(store.snapshotAsset(unsupported), isAssetStoreError("UNSUPPORTED_MEDIA"));

  const invalid = path.join(MEDIA, "invalid.png");
  fs.writeFileSync(invalid, "this is not a png");
  await assert.rejects(store.snapshotAsset(invalid), isAssetStoreError("INVALID_MEDIA"));

  const empty = path.join(MEDIA, "empty.png");
  fs.writeFileSync(empty, Buffer.alloc(0));
  await assert.rejects(store.snapshotAsset(empty), isAssetStoreError("EMPTY_MEDIA"));

  const staging = path.join(DATA, "assets", ".staging");
  if (fs.existsSync(staging)) {
    assert.deepEqual(fs.readdirSync(staging), [], "failed snapshots must clean up only their own staging file");
  }
});

test("verify rejects tampered DTO fields and non-managed paths", async () => {
  const snap = await store.snapshotAsset(IMAGE);

  await assert.rejects(
    store.verifyAssetSnapshot({ ...snap, sha256: "0".repeat(64) }),
    (e: unknown) => e instanceof store.AssetStoreError && (e.code === "SNAPSHOT_INVALID" || e.code === "PATH_ESCAPE"),
  );
  await assert.rejects(
    store.verifyAssetSnapshot({ ...snap, relativePath: "../escape/asset.png" }),
    isAssetStoreError("PATH_ESCAPE"),
  );
  await assert.rejects(
    store.verifyAssetSnapshot({ ...snap, path: path.join(TMP, "outside.png") }),
    isAssetStoreError("SNAPSHOT_INVALID"),
  );
  await assert.rejects(
    store.verifyAssetSnapshot({ ...snap, bytes: snap.bytes + 1 }),
    (e: unknown) => e instanceof store.AssetStoreError && (e.code === "SNAPSHOT_INVALID" || e.code === "SNAPSHOT_CORRUPT"),
  );
  await assert.rejects(
    store.verifyAssetSnapshot({ ...snap, probe: { ...snap.probe, kind: "audio" } }),
    isAssetStoreError("SNAPSHOT_INVALID"),
  );
});

test("rejects a digest-directory symlink escaping the managed asset root", async (t) => {
  const source = path.join(MEDIA, "escape-source.png");
  fs.copyFileSync(ESCAPE, source);
  const sha = sha256Of(source);
  assert.equal(blobRow(sha), undefined, "escape fixture must not already be published");

  const assets = path.join(DATA, "assets");
  const outside = path.join(TMP, "outside-assets");
  fs.mkdirSync(assets, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const link = path.join(assets, sha);

  try {
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  } catch (e) {
    if (process.platform === "win32") {
      t.skip(`Windows could not create the directory junction: ${(e as NodeJS.ErrnoException).code}`);
      return;
    }
    throw e;
  }

  try {
    await assert.rejects(store.snapshotAsset(source), isAssetStoreError("PATH_ESCAPE"));
    assert.deepEqual(fs.readdirSync(outside), [], "no managed bytes may be written outside DATA_DIR/assets");
    assert.equal(blobRow(sha), undefined);
  } finally {
    // Remove the link itself, never its target: a Windows junction is removed with rmdir, a POSIX
    // directory symlink with unlink (rmdir on a symlink is ENOTDIR on Linux).
    if (process.platform === "win32") fs.rmdirSync(link);
    else fs.unlinkSync(link);
  }
});
