import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getStudioContext } from "./studio-context.js";

// Resolve the repo root from this file, not from process.cwd(): Claude Code starts the
// MCP server from whatever directory it was launched in, and both doors must share
// one data dir.
function findRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const pkg = path.join(dir, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        if (JSON.parse(fs.readFileSync(pkg, "utf8")).name === "renderhaus") return dir;
      } catch {
        /* keep walking */
      }
    }
    dir = path.dirname(dir);
  }
  throw new Error("RenderHaus package root not found");
}

export const ROOT = findRoot();

// RENDERHAUS_DATA_DIR / H3_STUDIO_DATA_DIR relocates default runtime data (used by Docker & tests).
// In multi-tenant Cloud mode, `StudioContext.dataDir` overrides this per workspace via AsyncLocalStorage.
export const DATA_DIR = path.resolve(process.env.RENDERHAUS_DATA_DIR || process.env.H3_STUDIO_DATA_DIR || path.join(ROOT, "data"));

export function getDataDir(): string {
  const ctxDir = getStudioContext()?.dataDir;
  return ctxDir ? path.resolve(ctxDir) : DATA_DIR;
}

export const paths = {
  get db(): string {
    return path.join(getDataDir(), "studio.sqlite");
  },
  get secrets(): string {
    return path.join(getDataDir(), "secrets.json");
  },
  get jobs(): string {
    return path.join(getDataDir(), "jobs");
  },
  get uploads(): string {
    return path.join(getDataDir(), "uploads");
  },
  get presets(): string {
    return path.join(getDataDir(), "presets");
  },
  get exports(): string {
    return path.join(getDataDir(), "exports");
  },
  get logs(): string {
    return path.join(getDataDir(), "logs");
  },
  web: path.join(ROOT, "dist", "web"),
};

export function ensureDirs(): void {
  const base = getDataDir();
  for (const p of [base, paths.jobs, paths.uploads, paths.presets, paths.exports, paths.logs]) {
    fs.mkdirSync(p, { recursive: true });
  }
}

export function jobDir(jobId: string): string {
  const dir = path.join(paths.jobs, jobId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export class WorkspacePathError extends Error {
  public readonly status: 400 | 403;
  public readonly code: string;
  constructor(message: string, status: 400 | 403 = 403, code = "WORKSPACE_PATH_FORBIDDEN") {
    super(message);
    this.name = "WorkspacePathError";
    this.status = status;
    this.code = code;
  }
}

export function isMultiTenantStudioContext(): boolean {
  const ctx = getStudioContext();
  if (!ctx) return false;
  return ctx.credentialBroker?.allowUserKeys === false || Boolean(ctx.workspaceId && ctx.workspaceId !== "local");
}

export function isProtectedControlFilename(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return (
    base === "secrets.json" ||
    base === "studio.sqlite" ||
    base === "studio.sqlite-wal" ||
    base === "studio.sqlite-shm" ||
    base.startsWith("studio.sqlite") ||
    base === ".env" ||
    base.startsWith(".env.")
  );
}

function normPath(p: string): string {
  const r = path.resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/**
 * Canonical on-disk path. Prefers the OS resolver (`realpathSync.native`): on Windows it also expands
 * 8.3 short names (`C:\Users\RUNNER~1` -> `C:\Users\runneradmin`) and normalises case, which the JS
 * `realpathSync` does not. Every containment comparison must canonicalise BOTH sides the same way,
 * because callers commonly hand us `realpathSync.native()` output.
 */
export function canonicalRealPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return fs.realpathSync(p);
  }
}

/**
 * `abs` relative to the active data dir, tolerant of the two spellings of the root: the configured
 * path (possibly an 8.3 short path on Windows) and its canonical form. Returns the plain relative
 * path when `abs` is outside both (callers that need containment must still use `insideDataDir`).
 */
export function dataRelativePath(abs: string): string {
  const base = getDataDir();
  const inside = (r: string) => Boolean(r) && !r.startsWith("..") && !path.isAbsolute(r);
  const rel = path.relative(base, abs);
  if (inside(rel)) return rel;
  try {
    const canonRel = path.relative(canonicalRealPath(base), abs);
    if (inside(canonRel)) return canonRel;
  } catch {
    /* data dir not on disk yet */
  }
  return rel;
}

function isStrictlyInsideReal(realBase: string, realTarget: string): boolean {
  const nb = normPath(realBase);
  const nt = normPath(realTarget);
  const prefix = nb.endsWith(path.sep) ? nb : nb + path.sep;
  return nt.startsWith(prefix);
}

function resolveRealOrAncestor(candidateAbs: string, enforceJail: boolean): string {
  const tail: string[] = [];
  let cur = path.resolve(candidateAbs);
  for (let i = 0; i < 40; i++) {
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch {
      st = null;
    }
    if (st) {
      try {
        const realCur = canonicalRealPath(cur);
        return tail.length > 0 ? path.join(realCur, ...tail.reverse()) : realCur;
      } catch {
        if (enforceJail && st.isSymbolicLink()) {
          throw new WorkspacePathError("Symlink target cannot be verified inside the active workspace.", 403);
        }
        return tail.length > 0 ? path.join(cur, ...tail.reverse()) : cur;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return path.resolve(candidateAbs);
}

/**
 * Resolves relative paths against the active `dataDir` and, whenever running inside a
 * multi-tenant `StudioContext` (or when an explicit `dataDir` is supplied), enforces that the
 * resolved `realpathSync` target resides strictly inside `realpathSync(dataDir) + path.sep`.
 * Protected studio control files (`studio.sqlite*`, `secrets.json`, `.env*`) are always rejected.
 */
export function assertPathInsideWorkspace(candidatePath: string, dataDir?: string): string {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0 || candidatePath.includes("\0")) {
    throw new WorkspacePathError("A valid media file path is required.", 400, "INVALID_WORKSPACE_PATH");
  }
  const trimmed = candidatePath.trim();
  const enforceJail = dataDir !== undefined || isMultiTenantStudioContext();
  const ctrlStatus: 400 | 403 = enforceJail ? 403 : 400;
  if (isProtectedControlFilename(trimmed)) {
    throw new WorkspacePathError("Refused protected studio control file.", ctrlStatus);
  }
  const baseDir = path.resolve(dataDir ?? getDataDir());
  let resolved: string;
  if (path.isAbsolute(trimmed)) {
    resolved = path.resolve(trimmed);
  } else if (enforceJail) {
    resolved = path.resolve(baseDir, trimmed);
  } else {
    const inData = path.resolve(baseDir, trimmed);
    resolved = fs.existsSync(inData) ? inData : path.resolve(trimmed);
  }

  if (isProtectedControlFilename(resolved)) {
    throw new WorkspacePathError("Refused protected studio control file.", ctrlStatus);
  }

  const realTarget = resolveRealOrAncestor(resolved, enforceJail);
  if (isProtectedControlFilename(realTarget)) {
    throw new WorkspacePathError("Refused protected studio control file.", ctrlStatus);
  }

  if (enforceJail) {
    const realBase = fs.existsSync(baseDir) ? canonicalRealPath(baseDir) : baseDir;
    if (!isStrictlyInsideReal(realBase, realTarget)) {
      throw new WorkspacePathError("Path escapes the active studio workspace.", 403);
    }
  }

  return realTarget;
}

/** True when `p` resolves inside the active workspace's data directory (guards file serving against traversal & symlinks). */
export function insideDataDir(p: string): boolean {
  const baseDir = getDataDir();
  const abs = path.resolve(p);
  if (isProtectedControlFilename(abs)) return false;
  try {
    const realBase = fs.existsSync(baseDir) ? canonicalRealPath(baseDir) : baseDir;
    // Cheap lexical gate first; accept either spelling of the root (configured vs canonical), since
    // callers may pass an already-canonical path while the configured data dir is an 8.3 short path.
    const lexicallyInside = (base: string) => {
      const rel = path.relative(base, abs);
      return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
    };
    if (!lexicallyInside(baseDir) && !lexicallyInside(realBase)) return false;
    const realTarget = resolveRealOrAncestor(abs, true);
    if (isProtectedControlFilename(realTarget)) return false;
    return isStrictlyInsideReal(realBase, realTarget);
  } catch {
    return false;
  }
}
