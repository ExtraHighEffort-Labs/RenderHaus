import fs from "node:fs";
import path from "node:path";
import { getDb, json } from "./db.js";
import { PlanError } from "./h3plan.js";
import { ACTIVE_STATUSES, patchJob } from "./jobs.js";
import { canonicalRealPath, getDataDir, insideDataDir, paths } from "./paths.js";
import { getStudioContext } from "./studio-context.js";
import { getShowPackage } from "./show-package.js";

export type CleanupTarget = "exports" | "uploads" | "killed_takes";

export type StorageBucketSummary = {
  count: number;
  bytes: number;
};

export type StorageSummary = {
  dataDir: string | null;
  totalBytes: number;
  olderThanDays: number;
  keepLatestExports: number;
  reclaimableBytes: number;
  buckets: {
    exports: StorageBucketSummary;
    uploads: StorageBucketSummary;
    killed_takes: StorageBucketSummary;
  };
};

export type PruneOptions = {
  olderThanDays?: number;
  keepLatestExports?: number;
  targets?: CleanupTarget[];
  nowMs?: number;
};

export type PruneResult = {
  prunedBytes: number;
  prunedCounts: {
    exports: number;
    uploads: number;
    killed_takes: number;
  };
  summary: StorageSummary;
};

function dirSize(target: string): number {
  if (!fs.existsSync(target)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(target, entry.name);
    try {
      if (entry.isDirectory()) total += dirSize(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    } catch {
      /* transient staging file */
    }
  }
  return total;
}

const DATA_SIZE_TTL_MS = 10_000;
let cachedDataSize: { dir: string; bytes: number; at: number } | null = null;

function totalDataDirBytes(forceRefresh = false): number {
  const now = Date.now();
  const curDir = getDataDir();
  if (!forceRefresh && cachedDataSize && cachedDataSize.dir === curDir && now - cachedDataSize.at < DATA_SIZE_TTL_MS) {
    return cachedDataSize.bytes;
  }
  const bytes = dirSize(curDir);
  cachedDataSize = { dir: curDir, bytes, at: now };
  return bytes;
}

function isRegularNonSymlinkPath(target: string): boolean {
  try {
    const st = fs.lstatSync(target);
    return !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function normalizeDays(raw: unknown, fallback = 7): number {
  const n = raw === undefined || raw === null || raw === "" ? fallback : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 3650) {
    throw new PlanError("olderThanDays must be between 0 and 3650.");
  }
  return n;
}

function normalizeKeepExports(raw: unknown, fallback = 2): number {
  const n = raw === undefined || raw === null || raw === "" ? fallback : Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1 || n > 100) {
    throw new PlanError("keepLatestExports must be between 1 and 100.");
  }
  return n;
}

type PrunableExport = { dir: string; bytes: number };
type PrunableUpload = { id: string | null; filePath: string; bytes: number };
type PrunableKilledTake = { jobId: string; dir: string; bytes: number; params: Record<string, unknown> };

function collectCandidates(olderThanDays: number, keepLatestExports: number, nowMs = Date.now()) {
  const cutoffMs = nowMs - olderThanDays * 86_400_000;
  const db = getDb();

  // 1. Superseded exports per episode + schema kind (never touching .staging-* or newest N).
  const exportsList: PrunableExport[] = [];
  if (fs.existsSync(paths.exports)) {
    for (const epEntry of fs.readdirSync(paths.exports, { withFileTypes: true })) {
      if (!epEntry.isDirectory() || epEntry.name.startsWith(".")) continue;
      const epDir = path.join(paths.exports, epEntry.name);
      const bySchema = new Map<string, Array<{ dir: string; sortTime: number; mtimeMs: number; bytes: number }>>();
      for (const exp of fs.readdirSync(epDir, { withFileTypes: true })) {
        if (!exp.isDirectory() || exp.name.startsWith(".")) continue;
        const expDir = path.join(epDir, exp.name);
        if (!insideDataDir(expDir)) continue;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(expDir).mtimeMs;
        } catch {
          continue;
        }
        let schema = "unknown";
        let sortTime = mtimeMs;
        const manifestFile = path.join(expDir, "manifest.json");
        if (fs.existsSync(manifestFile)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { schema?: string; created_at?: string };
            if (typeof parsed.schema === "string") schema = parsed.schema;
            const parsedTime = parsed.created_at ? Date.parse(parsed.created_at) : NaN;
            if (Number.isFinite(parsedTime)) sortTime = parsedTime;
          } catch {
            /* keep mtime fallback */
          }
        }
        const group = bySchema.get(schema) ?? [];
        group.push({ dir: expDir, sortTime, mtimeMs, bytes: dirSize(expDir) });
        bySchema.set(schema, group);
      }
      for (const group of bySchema.values()) {
        group.sort((a, b) => b.sortTime - a.sortTime);
        for (const item of group.slice(keepLatestExports)) {
          if (item.mtimeMs <= cutoffMs) {
            exportsList.push({ dir: item.dir, bytes: item.bytes });
          }
        }
      }
    }
  }

  // 2. Unreferenced uploads older than cutoff.
  // Compare canonical paths: rows, slot/preset references and the directory walk may spell the same
  // file differently (e.g. a Windows 8.3 short data dir vs its expanded form).
  const pathKey = (p: string): string => {
    const abs = path.resolve(p);
    try {
      return canonicalRealPath(abs);
    } catch {
      return abs;
    }
  };
  const referencedPaths = new Set<string>();
  const slotSources = db.prepare("SELECT source_video FROM slots WHERE source_video IS NOT NULL").all() as { source_video: string }[];
  for (const r of slotSources) referencedPaths.add(pathKey(r.source_video));

  const presetRefs = db.prepare("SELECT ref_images FROM presets").all() as { ref_images: string }[];
  for (const r of presetRefs) {
    for (const p of json<string[]>(r.ref_images, [])) {
      if (typeof p === "string" && p) referencedPaths.add(pathKey(p));
    }
  }

  const activeJobs = db
    .prepare(`SELECT params FROM jobs WHERE status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})`)
    .all(...ACTIVE_STATUSES) as { params: string }[];
  const activeParamBlobs = activeJobs.map((j) => j.params);

  const isUploadReferenced = (filePath: string): boolean => {
    const resolved = path.resolve(filePath);
    if (referencedPaths.has(pathKey(resolved))) return true;
    const base = path.basename(resolved);
    return activeParamBlobs.some((blob) => blob.includes(base));
  };

  const uploadsList: PrunableUpload[] = [];
  const seenUploadPaths = new Set<string>();
  const uploadRows = db.prepare("SELECT id, path, created_at FROM uploads").all() as { id: string; path: string; created_at: number }[];
  for (const row of uploadRows) {
    const resolved = path.resolve(row.path);
    seenUploadPaths.add(pathKey(resolved));
    if (row.created_at > cutoffMs) continue;
    if (!insideDataDir(resolved) || isUploadReferenced(resolved)) continue;
    let bytes = 0;
    if (fs.existsSync(resolved)) {
      try {
        bytes = fs.statSync(resolved).size;
      } catch {
        continue;
      }
    }
    uploadsList.push({ id: row.id, filePath: resolved, bytes });
  }
  if (fs.existsSync(paths.uploads)) {
    for (const entry of fs.readdirSync(paths.uploads, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      const full = path.resolve(path.join(paths.uploads, entry.name));
      if (seenUploadPaths.has(pathKey(full)) || !insideDataDir(full) || isUploadReferenced(full)) continue;
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs <= cutoffMs) {
          uploadsList.push({ id: null, filePath: full, bytes: st.size });
        }
      } catch {
        /* ignore */
      }
    }
  }

  // 3. Killed takes older than cutoff whose media files are not protected by any slot,
  // lineage child, dependency, undo record, or show package. Ledger & DB rows stay intact.
  const protectedJobIds = new Set<string>();
  const slotJobRows = db
    .prepare("SELECT kept_job_id, voice_job_id, video_job_id FROM slots")
    .all() as { kept_job_id: string | null; voice_job_id: string | null; video_job_id: string | null }[];
  for (const r of slotJobRows) {
    if (r.kept_job_id) protectedJobIds.add(r.kept_job_id);
    if (r.voice_job_id) protectedJobIds.add(r.voice_job_id);
    if (r.video_job_id) protectedJobIds.add(r.video_job_id);
  }
  const relRows = db
    .prepare("SELECT parent_id, depends_on FROM jobs WHERE parent_id IS NOT NULL OR depends_on IS NOT NULL")
    .all() as { parent_id: string | null; depends_on: string | null }[];
  for (const r of relRows) {
    if (r.parent_id) protectedJobIds.add(r.parent_id);
    if (r.depends_on) protectedJobIds.add(r.depends_on);
  }
  const showPkg = getShowPackage();
  for (const part of [showPkg.intro, showPkg.outro, showPkg.music]) {
    if (part?.jobId) protectedJobIds.add(part.jobId);
  }
  const undoBlobs = (db.prepare("SELECT prior_json, applied_json FROM verdict_undo WHERE used_at IS NULL").all() as {
    prior_json: string;
    applied_json: string;
  }[]).map((u) => `${u.prior_json} ${u.applied_json}`);

  const killedRows = db
    .prepare(
      "SELECT id, params, outputs, completed_at FROM jobs WHERE verdict = 'killed' AND status = 'succeeded' AND completed_at IS NOT NULL AND completed_at <= ?",
    )
    .all(cutoffMs) as { id: string; params: string; outputs: string; completed_at: number }[];

  const killedList: PrunableKilledTake[] = [];
  for (const row of killedRows) {
    if (protectedJobIds.has(row.id)) continue;
    if (undoBlobs.some((b) => b.includes(row.id))) continue;
    const dir = path.join(paths.jobs, row.id);
    if (!insideDataDir(dir)) continue;
    const bytes = dirSize(dir);
    const outputs = json<unknown[]>(row.outputs, []);
    if (bytes === 0 && outputs.length === 0) continue;
    killedList.push({
      jobId: row.id,
      dir,
      bytes,
      params: json<Record<string, unknown>>(row.params, {}),
    });
  }

  return { exportsList, uploadsList, killedList };
}

export function storageSummary(rawDays?: unknown, rawKeepExports?: unknown, nowMs = Date.now()): StorageSummary {
  const olderThanDays = normalizeDays(rawDays, 7);
  const keepLatestExports = normalizeKeepExports(rawKeepExports, 2);
  const { exportsList, uploadsList, killedList } = collectCandidates(olderThanDays, keepLatestExports, nowMs);

  const exportsBytes = exportsList.reduce((sum, x) => sum + x.bytes, 0);
  const uploadsBytes = uploadsList.reduce((sum, x) => sum + x.bytes, 0);
  const killedBytes = killedList.reduce((sum, x) => sum + x.bytes, 0);

  return {
    dataDir: getStudioContext()?.credentialBroker?.allowUserKeys === false ? null : getDataDir(),
    totalBytes: totalDataDirBytes(),
    olderThanDays,
    keepLatestExports,
    reclaimableBytes: exportsBytes + uploadsBytes + killedBytes,
    buckets: {
      exports: { count: exportsList.length, bytes: exportsBytes },
      uploads: { count: uploadsList.length, bytes: uploadsBytes },
      killed_takes: { count: killedList.length, bytes: killedBytes },
    },
  };
}

export function pruneStorage(opts: PruneOptions = {}): PruneResult {
  const olderThanDays = normalizeDays(opts.olderThanDays, 7);
  const keepLatestExports = normalizeKeepExports(opts.keepLatestExports, 2);
  const nowMs = opts.nowMs ?? Date.now();
  const allowed: CleanupTarget[] = ["exports", "uploads", "killed_takes"];
  const targets = opts.targets ?? allowed;
  if (!Array.isArray(targets) || targets.some((t) => !allowed.includes(t))) {
    throw new PlanError("targets must be a subset of exports, uploads, killed_takes.");
  }
  const targetSet = new Set<CleanupTarget>(targets);
  const { exportsList, uploadsList, killedList } = collectCandidates(olderThanDays, keepLatestExports, nowMs);
  const db = getDb();

  let prunedBytes = 0;
  const prunedCounts = { exports: 0, uploads: 0, killed_takes: 0 };

  if (targetSet.has("exports")) {
    for (const item of exportsList) {
      if (!insideDataDir(item.dir) || !isRegularNonSymlinkPath(item.dir)) continue;
      fs.rmSync(item.dir, { recursive: true, force: true });
      prunedBytes += item.bytes;
      prunedCounts.exports += 1;
    }
  }

  if (targetSet.has("uploads")) {
    const delUpload = db.prepare("DELETE FROM uploads WHERE id = ?");
    for (const item of uploadsList) {
      if (insideDataDir(item.filePath) && fs.existsSync(item.filePath)) {
        if (!isRegularNonSymlinkPath(item.filePath)) continue;
        fs.rmSync(item.filePath, { force: true });
      }
      if (item.id) delUpload.run(item.id);
      prunedBytes += item.bytes;
      prunedCounts.uploads += 1;
    }
  }

  if (targetSet.has("killed_takes")) {
    const prunedIso = new Date(nowMs).toISOString();
    for (const item of killedList) {
      if (insideDataDir(item.dir) && fs.existsSync(item.dir)) {
        if (!isRegularNonSymlinkPath(item.dir)) continue;
        fs.rmSync(item.dir, { recursive: true, force: true });
      }
      patchJob(item.jobId, {
        outputs: [],
        params: { ...item.params, mediaPrunedAt: prunedIso },
      });
      prunedBytes += item.bytes;
      prunedCounts.killed_takes += 1;
    }
  }

  cachedDataSize = null;
  const remainingExports = targetSet.has("exports") ? [] : exportsList;
  const remainingUploads = targetSet.has("uploads") ? [] : uploadsList;
  const remainingKilled = targetSet.has("killed_takes") ? [] : killedList;
  const remExportsBytes = remainingExports.reduce((sum, x) => sum + x.bytes, 0);
  const remUploadsBytes = remainingUploads.reduce((sum, x) => sum + x.bytes, 0);
  const remKilledBytes = remainingKilled.reduce((sum, x) => sum + x.bytes, 0);

  return {
    prunedBytes,
    prunedCounts,
    summary: {
      dataDir: getStudioContext()?.credentialBroker?.allowUserKeys === false ? null : getDataDir(),
      totalBytes: totalDataDirBytes(true),
      olderThanDays,
      keepLatestExports,
      reclaimableBytes: remExportsBytes + remUploadsBytes + remKilledBytes,
      buckets: {
        exports: { count: remainingExports.length, bytes: remExportsBytes },
        uploads: { count: remainingUploads.length, bytes: remUploadsBytes },
        killed_takes: { count: remainingKilled.length, bytes: remKilledBytes },
      },
    },
  };
}
