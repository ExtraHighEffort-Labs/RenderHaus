// Local-media integration tests for the episode contact-sheet helper. Real ffmpeg is used
// against synthetic clips in an isolated H3_STUDIO_DATA_DIR; provider/network calls are
// forbidden and must stay at zero.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-contact-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

const DATA_DIR = process.env.H3_STUDIO_DATA_DIR;
const MEDIA = path.join(TMP, "outside-media");
const ff = (...args: string[]) =>
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 64 << 20 });

type ContactSheetModule = typeof import("../src/core/contact-sheet.js");
type MediaModule = typeof import("../src/core/media.js");
type PathsModule = typeof import("../src/core/paths.js");

let cs: ContactSheetModule;
let media: MediaModule;
let paths: PathsModule;

let RED = "";
let GREEN = "";
let BLUE = "";
let PHOTO = "";
let OUTSIDE = "";
const MISSING = () => path.join(paths.paths.jobs, "job_missing_004", "take.mp4");

function jobVideo(jobId: string): string {
  const dir = path.join(paths.paths.jobs, jobId);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "take.mp4");
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

before(async () => {
  cs = await import("../src/core/contact-sheet.js");
  media = await import("../src/core/media.js");
  paths = await import("../src/core/paths.js");
  fs.mkdirSync(paths.paths.jobs, { recursive: true });
  fs.mkdirSync(MEDIA, { recursive: true });

  RED = jobVideo("job_red_001");
  GREEN = jobVideo("job_green_002");
  BLUE = jobVideo("job_blue_003");
  PHOTO = jobVideo("job_photo_005").replace(/take\.mp4$/, "frame.png");
  OUTSIDE = path.join(MEDIA, "outside.mp4");

  ff("-f", "lavfi", "-i", "color=c=0xFF2020:s=320x240:r=10:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", RED);
  ff("-f", "lavfi", "-i", "color=c=0x20C040:s=240x320:r=10:d=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", GREEN);
  ff("-f", "lavfi", "-i", "color=c=0x2040FF:s=640x360:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", BLUE);
  ff("-f", "lavfi", "-i", "color=c=0xFF2020:s=64x64:d=1", "-frames:v", "1", PHOTO);
  ff("-f", "lavfi", "-i", "color=c=0xFFE020:s=64x64:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", OUTSIDE);
});

after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* temp test data is best-effort cleanup */
  }
});

function rawRegion(file: string, x: number, y: number, w: number, h: number): Buffer {
  return execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `crop=${w}:${h}:${x}:${y}`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { maxBuffer: 64 << 20 },
  );
}

function pixel(file: string, x: number, y: number): [number, number, number] {
  const b = rawRegion(file, x, y, 1, 1);
  return [b[0], b[1], b[2]];
}

function nonBackgroundPixels(file: string, x: number, y: number, w: number, h: number): number {
  const b = rawRegion(file, x, y, w, h);
  let count = 0;
  for (let i = 0; i + 2 < b.length; i += 3) {
    if (Math.abs(b[i] - 17) > 6 || Math.abs(b[i + 1] - 17) > 6 || Math.abs(b[i + 2] - 17) > 6) count++;
  }
  return count;
}

function baseTake(over: Record<string, unknown> = {}) {
  return {
    slotPosition: 1,
    jobId: "job_red_001",
    videoPath: RED,
    script: 'Good evening. "Tonight" — 日本語.',
    citation: "https://example.com/source — 'quote'",
    verdict: "kept",
    ...over,
  };
}

const EPISODE = { id: "ep_contact_test", title: "Contact sheet test", airDate: "2026-10-24" };

test("builds an ordered, undistorted, labelled PNG and matching provenance manifest offline", async () => {
  const title = `Chet's "quoted": 100% %{pts} — 日本語 🎬 \\ path\nsecond line`;
  const script = `Line with 'single', "double", :colon, text='x':y=0, %{eif\\:1\\:d} and 日本語。`;
  const citation = `https://example.com/a?b="c"&d='e' — 引用 #1`;
  const redHash = sha256(RED);

  let fetchCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error("network access is forbidden in contact-sheet tests");
  }) as typeof fetch;

  try {
    const result = await cs.buildEpisodeContactSheet({
      episode: { id: EPISODE.id, title, airDate: EPISODE.airDate },
      takes: [
        baseTake({ slotPosition: 3, jobId: "job_blue_003", videoPath: BLUE, script, citation }),
        baseTake({
          slotPosition: 1,
          jobId: "job_red_001",
          videoPath: RED,
          script,
          citation,
          provenance: {
            template: { id: "locked-presenter", version: 1, hash: "tpl-hash" },
            look: { revisionId: "look_001", hash: "look-hash" },
            manifestHash: "manifest-hash",
            assetHashes: { "01-front.png": "asset-hash" },
            versions: { app: "1.2.3", template: 1 },
            costBasis: {
              currency: "USD",
              amountUsd: 0.4,
              basis: "MiniMax-H3 768P rate card",
              evidence: "job.actualUsd",
              rateVersion: "2026-10",
              provider: "MiniMax",
            },
          },
        }),
        baseTake({
          slotPosition: 2,
          jobId: "job_green_002",
          videoPath: GREEN,
          script,
          citation,
          provenance: { costBasis: { amountUsd: "Unknown", basis: null } },
        }),
      ],
    });

    assert.deepEqual(result.slots.map((s) => s.position), [1, 2, 3], "takes sorted by slot position");
    assert.deepEqual(result.slots.map((s) => s.jobId), ["job_red_001", "job_green_002", "job_blue_003"]);
    assert.deepEqual(result.slots.map((s) => s.frameTimeS), [2, 2, 0.5], "min(duration/2, 2s) from the actual probe");
    assert.equal(result.columns, 4);
    assert.equal(result.cell.width, 240);
    assert.equal(result.cell.height, 426);
    assert.equal(result.width, 1040, "4 × 240px columns + gaps + margins");
    assert.equal(result.height, 578, "one row + header + label strip");

    for (const file of [result.pngPath, result.manifestPath]) {
      assert.ok(fs.existsSync(file), `${file} exists`);
      assert.ok(fs.statSync(file).size > 0, `${file} is non-empty`);
    }
    const png = await media.probe(result.pngPath);
    assert.equal(png.kind, "image");
    assert.equal(png.width, result.width);
    assert.equal(png.height, result.height);

    assert.deepEqual(fs.readdirSync(path.dirname(result.pngPath)).sort(), ["contact-sheet.png", "manifest.json"]);
    assert.deepEqual(
      fs.readdirSync(path.join(paths.paths.exports, EPISODE.id)).filter((n) => n.startsWith(".staging-")),
      [],
      "no staging directories remain",
    );

    const manifest = JSON.parse(fs.readFileSync(result.manifestPath, "utf8"));
    assert.deepEqual(manifest, result.manifest);
    assert.equal(manifest.schema, "h3-studio.episode-contact-sheet.v1");
    assert.equal(manifest.episode.id, EPISODE.id);
    assert.equal(manifest.episode.title, title, "literal title bytes, including newline, are preserved");
    assert.equal(manifest.episode.air_date, EPISODE.airDate);
    assert.equal(manifest.frame_strategy, "min(actual_duration_s/2,2)");
    assert.deepEqual(manifest.selection.positions, [1, 2, 3]);
    assert.deepEqual(manifest.selection.job_ids, ["job_red_001", "job_green_002", "job_blue_003"]);
    assert.deepEqual(manifest.layout, {
      background: "#111111",
      columns: 4,
      cell_width: 240,
      cell_height: 426,
      label_height: 56,
      header_height: 64,
      gap: 16,
      margin: 16,
      width: 1040,
      height: 578,
    });

    const [s1, s2, s3] = manifest.slots;
    assert.equal(s1.script, script);
    assert.equal(s1.citation, citation);
    assert.equal(s1.source_video, "jobs/job_red_001/take.mp4");
    assert.equal(s1.actual.width, 320);
    assert.equal(s1.actual.height, 240);
    assert.ok(Math.abs(s1.actual.duration_s - 4) < 0.1);
    assert.equal(s1.frame.width, 320);
    assert.equal(s1.frame.height, 240);
    assert.equal(s1.provenance_status, "provided");
    assert.deepEqual(s1.provenance.template, { id: "locked-presenter", version: 1, hash: "tpl-hash", label: null });
    assert.deepEqual(s1.provenance.look, { revisionId: "look_001", hash: "look-hash", label: null });
    assert.equal(s1.provenance.manifestHash, "manifest-hash");
    assert.deepEqual(s1.provenance.assetHashes, { "01-front.png": "asset-hash" });
    assert.deepEqual(s1.provenance.versions, { app: "1.2.3", template: 1 });
    assert.equal(s1.cost_basis.amountUsd, 0.4);
    assert.equal(s1.cost_basis.rateVersion, "2026-10");
    assert.equal(s2.provenance_status, "provided", "cost-only provenance is still provided");
    assert.equal(s2.cost_basis.amountUsd, "Unknown", "unknown cost is preserved, never fabricated as zero");
    assert.equal(s2.cost_basis.basis, null);
    assert.equal(s2.provenance.template, null);
    assert.equal(s3.provenance_status, "unavailable");
    assert.equal(s3.provenance, null);
    assert.equal(s3.cost_basis, null);
    assert.ok(Math.abs(s3.actual.duration_s - 1) < 0.1);
    assert.equal(s3.frame.time_s, 0.5);

    assert.match(result.pngUrl, new RegExp(`^/files/exports/${EPISODE.id}/exp_[^/]+/contact-sheet\\.png$`));
    assert.match(result.manifestUrl, new RegExp(`^/files/exports/${EPISODE.id}/exp_[^/]+/manifest\\.json$`));

    // #111111 background in the outer margin.
    assert.deepEqual(pixel(result.pngPath, 4, 4), [17, 17, 17]);
    // Images stayed undistorted in their cells; sampled cell centres show slot order RGB.
    const centre = (i: number): [number, number, number] => {
      const column = i % 4;
      const row = Math.floor(i / 4);
      const x = 16 + column * (240 + 16) + 120;
      const y = 16 + 64 + row * (426 + 56 + 16) + 213;
      return pixel(result.pngPath, x, y);
    };
    const red = centre(0);
    const green = centre(1);
    const blue = centre(2);
    assert.ok(red[0] > 180 && red[1] < 90 && red[2] < 90, `slot 1 is red, got ${red}`);
    assert.ok(green[1] > 120 && green[0] < 90 && green[2] < 90, `slot 2 is green, got ${green}`);
    assert.ok(blue[2] > 180 && blue[0] < 90 && blue[1] < 90, `slot 3 is blue, got ${blue}`);

    // Visible text in the header and in the first cell's label strip.
    assert.ok(nonBackgroundPixels(result.pngPath, 16, 16, 1000, 40) > 80, "header label is drawn");
    assert.ok(nonBackgroundPixels(result.pngPath, 16, 16 + 64 + 426, 240, 56) > 40, "slot/job label strip is drawn");

    assert.equal(sha256(RED), redHash, "source video is unchanged");
    assert.equal(fetchCalls, 0, "no network/provider traffic");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a second export gets a new id and preserves earlier exports", async () => {
  const first = await cs.buildEpisodeContactSheet({ episode: EPISODE, takes: [baseTake()] });
  const second = await cs.buildEpisodeContactSheet({ episode: EPISODE, takes: [baseTake()] });
  assert.notEqual(first.exportId, second.exportId);
  assert.ok(fs.existsSync(first.pngPath));
  assert.ok(fs.existsSync(first.manifestPath));
  assert.ok(fs.existsSync(second.pngPath));
  assert.deepEqual(
    fs.readdirSync(path.join(paths.paths.exports, EPISODE.id)).filter((n) => n.startsWith(".staging-")),
    [],
  );
});

test("rejects invalid, non-kept, duplicate, missing and out-of-root selections before publishing", async () => {
  const reject = async (request: unknown, code: string) => {
    await assert.rejects(
      () => cs.buildEpisodeContactSheet(request as any),
      (error: any) => {
        assert.equal(error.name, "ContactSheetError");
        assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
        return true;
      },
    );
  };

  const episode = { id: "ep_reject_test", title: "Rejects", airDate: null };
  await reject({ episode, takes: [] }, "NO_TAKES");
  await reject({ episode: { id: "../evil", title: "x" }, takes: [baseTake()] }, "INVALID_EPISODE");
  await reject({ episode, takes: [baseTake({ verdict: "killed" })] }, "INVALID_SELECTION");
  await reject({ episode, takes: [baseTake({ verdict: "review" })] }, "INVALID_SELECTION");
  await reject({ episode, takes: [baseTake({ slotPosition: 0 })] }, "INVALID_SELECTION");
  await reject({ episode, takes: [baseTake({ slotPosition: 1.5 })] }, "INVALID_SELECTION");
  await reject(
    { episode, takes: [baseTake({ slotPosition: 1 }), baseTake({ slotPosition: 1, jobId: "job_green_002", videoPath: GREEN })] },
    "DUPLICATE_POSITION",
  );
  await reject({ episode, takes: [baseTake({ videoPath: MISSING() })] }, "MISSING_INPUT");
  await reject({ episode, takes: [baseTake({ videoPath: OUTSIDE })] }, "UNSAFE_PATH");
  await reject({ episode, takes: [baseTake({ videoPath: PHOTO })] }, "INVALID_MEDIA");
  await reject({ episode, takes: [baseTake({ jobId: "../escape" })] }, "INVALID_SELECTION");

  // A symlink that resolves outside DATA_DIR must be rejected even though the link entry itself is managed.
  const link = jobVideo("job_link_006");
  let linkTested = false;
  try {
    fs.symlinkSync(OUTSIDE, link, "file");
    linkTested = true;
  } catch (error: any) {
    if (error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
  }
  if (linkTested) {
    await reject({ episode, takes: [baseTake({ jobId: "job_link_006", videoPath: link })] }, "UNSAFE_PATH");
  }

  assert.equal(fs.existsSync(path.join(paths.paths.exports, "ep_reject_test")), false, "failed selections publish nothing");
  assert.equal(fs.existsSync(path.join(TMP, "evil")), false, "episode id traversal writes nothing");
});

test("fails clearly when ffmpeg is unavailable", async () => {
  const exportsBefore = fs.readdirSync(path.join(paths.paths.exports, EPISODE.id)).length;
  const oldPath = process.env.PATH;
  process.env.PATH = "";
  try {
    await assert.rejects(
      () => cs.buildEpisodeContactSheet({ episode: EPISODE, takes: [baseTake()] }),
      (error: any) => {
        assert.equal(error.name, "ContactSheetError");
        assert.equal(error.code, "FFMPEG_UNAVAILABLE");
        return true;
      },
    );
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  }
  assert.equal(
    fs.readdirSync(path.join(paths.paths.exports, EPISODE.id)).length,
    exportsBefore,
    "a missing-ffmpeg failure publishes nothing",
  );
});
