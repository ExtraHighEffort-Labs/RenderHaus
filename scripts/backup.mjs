import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, completeSnapshots, dbInfo, hash, mediaDirs, root, statusFile, walk } from './backup-common.mjs';
import { verifyReferences } from './restore-drill.mjs';

function acquireLock(dir) {
  const lock = path.join(dir, '.backup.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }));
      fs.closeSync(fd);
      return () => fs.unlinkSync(lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const record = JSON.parse(fs.readFileSync(lock, 'utf8'));
        if (!Number.isInteger(record.pid) || record.pid <= 0 || !Number.isFinite(Date.parse(record.timestamp))) throw new Error('invalid lock');
        try { process.kill(record.pid, 0); } catch (e) { if (e.code === 'ESRCH') stale = true; }
      } catch {
        stale = Date.now() - fs.statSync(lock).mtimeMs > 86400000;
      }
      if (!stale || attempt) throw new Error('Backup lock is held by another process');
      fs.unlinkSync(lock);
    }
  }
}

export function prune(dir, keep, now = Date.now()) {
  const snapshots = completeSnapshots(dir);
  const retained = new Set(snapshots.slice(0, 1));
  for (const [period, limit] of Object.entries(keep)) {
    const seen = new Set();
    for (const name of snapshots) {
      const date = new Date(name.slice(0, 10));
      if (!Number.isFinite(date.getTime())) continue;
      let key = date.toISOString().slice(0, 10);
      if (period === 'weekly') {
        const day = date.getUTCDay() || 7;
        date.setUTCDate(date.getUTCDate() - day + 1);
        key = date.toISOString().slice(0, 10);
      } else if (period === 'monthly') key = key.slice(0, 7);
      if (!seen.has(key) && seen.size < limit) {
        seen.add(key);
        retained.add(name);
      }
    }
  }
  const removed = snapshots.filter(name => !retained.has(name));
  for (const name of removed) fs.rmSync(path.join(dir, name), { recursive: true });
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || snapshots.includes(entry.name) || !/^\d{4}-\d\d-\d\dT/.test(entry.name)) continue;
    const target = path.join(dir, entry.name);
    if (now - fs.statSync(target).mtimeMs > 86400000) fs.rmSync(target, { recursive: true });
  }
  return removed;
}

function retentionValue(name, fallback) {
  const value = process.env[name] ?? String(fallback);
  if (!/^\d+$/.test(value) || Number(value) > 10000) throw new Error(`Invalid ${name}`);
  return Number(value);
}

// Copy and hash in one pass; callers re-stat the source before publishing the entry.
export function copyAndHash(source, target) {
  const digest = crypto.createHash("sha256");
  const input = fs.openSync(source, "r");
  let output;
  try {
    output = fs.openSync(target, "wx", 0o600);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let count;
    while ((count = fs.readSync(input, buffer, 0, buffer.length, null)) > 0) {
      digest.update(buffer.subarray(0, count));
      let written = 0;
      while (written < count) written += fs.writeSync(output, buffer, written, count - written);
    }
    return digest.digest("hex");
  } finally {
    fs.closeSync(input);
    if (output !== undefined) fs.closeSync(output);
  }
}

export function pushArgs(destination, target, previous) {
  const args = ["-aH", "--exclude=/COMPLETE"];
  // rsync treats an absent link-dest as a plain copy, so no remote probe is needed.
  if (previous) args.push(`--link-dest=../${previous}`);
  return [...args, "--", `${destination}${path.sep}`, `${target.replace(/\/$/, "")}/${path.basename(destination)}/`];
}

function rsync(args) {
  const result = spawnSync("rsync", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(`rsync failed: ${result.error?.message || result.stderr}`);
  }
}

export function runBackup({ verifyAll = process.argv.includes("--verify-all") || process.env.BACKUP_VERIFY_ALL === "1", copy = copyAndHash, transfer = rsync } = {}) {
  const options = config();
  const started = new Date();
  let release;
  let snapshot;
  let offServer = 'not_configured';
  let completed = false;
  try {
    fs.mkdirSync(options.backup, { recursive: true, mode: 0o700 });
    release = acquireLock(options.backup);
    const previous = completeSnapshots(options.backup)[0];
    let previousFiles = new Map();
    if (previous) {
      const manifest = JSON.parse(fs.readFileSync(path.join(options.backup, previous, 'manifest.json'), 'utf8'));
      previousFiles = new Map(manifest.files.map(file => [file.path, file]));
    }
    snapshot = `${started.toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}`;
    const destination = path.join(options.backup, snapshot);
    fs.mkdirSync(destination, { mode: 0o700 });
    const db = new DatabaseSync(path.join(options.data, 'studio.sqlite'), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=8000');
      // VACUUM INTO reads one SQLite transaction, including committed WAL pages, while writers
      // continue; its output is a consistent point-in-time database without WAL sidecars.
      db.exec(`VACUUM INTO '${path.join(destination, 'studio.sqlite').replace(/'/g, "''")}'`);
    } finally { db.close(); }
    const info = dbInfo(path.join(destination, 'studio.sqlite'));
    if (info.integrity.join(',') !== 'ok') throw new Error(`Database integrity check failed: ${info.integrity}`);
    const files = [{ path: 'studio.sqlite', size: fs.statSync(path.join(destination, 'studio.sqlite')).size, sha256: hash(path.join(destination, 'studio.sqlite')) }];
    const skipped = [];
    // Verification below makes skipped database references fatal while transient extras can vanish.
    for (const dir of mediaDirs) {
      for (const relative of walk(path.join(options.data, dir), dir, skipped)) {
        const source = path.join(options.data, relative);
        const target = path.join(destination, relative);
        try {
          const before = fs.statSync(source);
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
          const old = previousFiles.get(relative);
          const oldPath = previous && path.join(options.backup, previous, relative);
          let digest;
          if (old && old.size === before.size && old.mtimeMs === before.mtimeMs &&
              typeof old.sha256 === "string" && fs.existsSync(oldPath)) {
            fs.linkSync(oldPath, target);
            digest = old.sha256;
          } else {
            digest = copy(source, target);
          }
          const after = fs.statSync(source);
          if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
            throw new Error("changed during copy");
          }
          if (verifyAll && hash(target) !== digest) throw new Error(`Hash mismatch: ${relative}`);
          files.push({ path: relative, size: before.size, mtimeMs: before.mtimeMs, sha256: digest });
        } catch (error) {
          fs.rmSync(target, { force: true });
          if (error.code !== "ENOENT" && error.message !== "changed during copy") throw error;
          skipped.push({ path: relative, reason: error.code === "ENOENT" ? "disappeared during copy" : error.message });
        }
      }
    }
    let revision = null;
    try { revision = fs.readFileSync(path.join(root, 'REVISION'), 'utf8').trim(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const manifest = { version: 1, sourceDataDir: options.data, startedAt: started.toISOString(), endedAt: new Date().toISOString(), revision, integrity: info.integrity, counts: info.counts, files, skipped };
    verifyReferences(path.join(destination, 'studio.sqlite'), manifest, destination, new Map(files.map(file => [file.path, file])));
    fs.writeFileSync(path.join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(destination, 'COMPLETE'), '', { mode: 0o600 });
    completed = true;
    const removed = prune(options.backup, { daily: retentionValue('BACKUP_KEEP_DAILY', 7), weekly: retentionValue('BACKUP_KEEP_WEEKLY', 4), monthly: retentionValue('BACKUP_KEEP_MONTHLY', 6) });
    if (process.env.BACKUP_PUSH) {
      offServer = 'fail';
      const target = process.env.BACKUP_PUSH_TARGET;
      if (process.env.BACKUP_PUSH !== 'rsync' || !target || target.startsWith('-')) throw new Error('Invalid backup push configuration');
      transfer(pushArgs(destination, target, previous));
      // Publish the marker only after all snapshot content has arrived remotely.
      transfer(["-a", "--", path.join(destination, "COMPLETE"), `${target.replace(/\/$/, "")}/${snapshot}/`]);
      if (process.env.BACKUP_PUSH_PRUNE === '1') {
        if (completeSnapshots(options.backup).length < 2) throw new Error('Remote pruning requires at least two complete local snapshots');
        if (removed.length) {
          // Only generated snapshot names may become rsync filter patterns.
          const names = removed.filter(name => /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:-\d{3})?Z-[a-zA-Z0-9-]+$/.test(name));
          if (names.length) {
            const empty = fs.mkdtempSync(path.join(options.backup, '.remote-prune-'));
            try {
              const filters = names.map(name => `--include=/${name}/***`);
              transfer(['-a', '--delete', ...filters, '--exclude=/*', '--', `${empty}${path.sep}`, `${target.replace(/\/$/, '')}/`]);
            } finally { fs.rmSync(empty, { recursive: true, force: true }); }
          }
        }
      }
      offServer = 'ok';
    }
    statusFile(options.status, 'backup', { lastRun: new Date().toISOString(), result: 'ok', offServer, snapshot, bytes: files.reduce((sum, f) => sum + f.size, 0), durationMs: Date.now() - started.getTime() });
    return snapshot;
  } catch (error) {
    statusFile(options.status, 'backup', { lastRun: new Date().toISOString(), result: completed ? 'ok' : 'fail', offServer, snapshot, error: error.message });
    throw error;
  } finally { if (release) release(); }
}

// Run only when invoked directly. /opt/h3-studio is a symlink to the release, and Node gives
// import.meta.url the real path, so compare real paths.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(`Backup complete: ${runBackup()}`); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
