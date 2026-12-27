import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { Context } from "hono";
import { getDataDir, insideDataDir, paths } from "../core/paths.js";
import { mimeOf } from "../core/media.js";
import { getStudioContext } from "../core/studio-context.js";

// Serves job outputs, uploads, preset references, exports and managed character-look assets
// from the active workspace's data dir with HTTP Range support, so <video> and <audio> previews
// can seek. In Cloud mode, `BlobStoreAdapter.resolveReadUrl` can redirect settled files to
// short-lived signed Cloudflare R2 URLs (`$0` egress).
//
// Containment is checked twice: lexically with path.relative (never `startsWith`, which lets a
// sibling like `data/presets-evil` pass a `data/presets` prefix) and on real paths, so a
// symlink or Windows junction cannot redirect a request outside the allowed directory. Managed
// look assets additionally require the exact canonical `assets/<sha256>/asset.<ext>` shape.
// The secrets file and the database are never served, directly or through a link.

const CANONICAL_ASSET = /^assets\/([0-9a-f]{64})\/(asset\.[a-z0-9]+)$/;

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * True only when `abs` is a regular file whose real path is exactly `root/<relative>` — no
 * symlink/junction component and no sibling-prefix escape. The allowed root itself must also
 * resolve to its expected child of the real data dir (a junctioned `jobs/` cannot pop out).
 * Missing paths fail closed.
 */
function safeManagedFile(abs: string, root: string, dataDir: string): boolean {
  let realRoot: string;
  let realAbs: string;
  let realData: string;
  let st: fs.Stats;
  try {
    realRoot = fs.realpathSync(root);
    realAbs = fs.realpathSync(abs);
    realData = fs.realpathSync(dataDir);
    st = fs.lstatSync(abs);
  } catch {
    return false;
  }
  if (!st.isFile() || st.isSymbolicLink()) return false;
  if (!isStrictlyInside(realRoot, realAbs)) return false;
  if (!samePath(realRoot, path.join(realData, path.basename(root)))) return false;
  const expected = path.join(realRoot, path.relative(root, abs));
  return samePath(expected, realAbs);
}

export function serveDataFile(c: Context, relUrlPath: string): Response {
  const rawParts = relUrlPath.split("/").map(decodeURIComponent);
  if (rawParts.some((p) => !p || p.startsWith("."))) return c.text("Not found", 404);
  const dataDir = getDataDir();
  const rel = rawParts.join(path.sep);
  const abs = path.resolve(dataDir, rel);
  const base = path.basename(abs);
  const never = new Set([path.resolve(paths.secrets), path.resolve(paths.db)]);
  if (!insideDataDir(abs) || never.has(abs) || base.startsWith(".") || base.startsWith("studio.sqlite") || base.endsWith(".tmp")) {
    return c.text("Not found", 404);
  }

  const fromData = path.relative(dataDir, abs).split(path.sep).join("/");
  const assetRoot = path.resolve(dataDir, "assets");
  const dataRoots = [paths.jobs, paths.uploads, paths.presets, paths.exports].map((p) => path.resolve(p));

  // If Cloud R2 tiering has an offloaded signed URL for this valid workspace-relative path, redirect cleanly.
  const ctx = getStudioContext();
  if (ctx?.blobStore?.resolveReadUrl) {
    const isAllowedPrefix = CANONICAL_ASSET.test(fromData) || dataRoots.some((r) => isStrictlyInside(r, abs));
    if (isAllowedPrefix) {
      const signedUrl = ctx.blobStore.resolveReadUrl({
        workspaceId: ctx.workspaceId,
        relativePath: fromData,
        rangeHeader: c.req.header("range") ?? null,
      });
      if (signedUrl && signedUrl.startsWith("https://")) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: signedUrl,
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
    }
  }

  let allowed: boolean;
  if (CANONICAL_ASSET.test(fromData)) {
    allowed = safeManagedFile(abs, assetRoot, dataDir);
  } else {
    const root = dataRoots.find((r) => isStrictlyInside(r, abs));
    allowed = !!root && safeManagedFile(abs, root, dataDir);
  }
  if (!allowed) return c.text("Not found", 404);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return c.text("Not found", 404);

  const size = fs.statSync(abs).size;
  const type = mimeOf(abs);
  const range = c.req.header("range");
  const common = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
  };
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      let start = m[1] ? Number(m[1]) : size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : size - 1;
      if (!m[1]) end = size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      const stream = Readable.toWeb(fs.createReadStream(abs, { start, end })) as ReadableStream;
      return new Response(stream, {
        status: 206,
        headers: { ...common, "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${size}` },
      });
    }
  }
  const stream = Readable.toWeb(fs.createReadStream(abs)) as ReadableStream;
  return new Response(stream, { status: 200, headers: { ...common, "Content-Length": String(size) } });
}
