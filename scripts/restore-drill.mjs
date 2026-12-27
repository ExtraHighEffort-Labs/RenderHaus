import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config, completeSnapshots, dbInfo, hash, root, safeRelative, statusFile } from './backup-common.mjs';

function mappedPath(value, manifest) {
  const relative = path.relative(manifest.sourceDataDir, value);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Reference outside original data directory: ${value}`);
  return safeRelative(relative.split(path.sep).join('/'));
}

export function verifyReferences(dbFile, manifest, dir, entries) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  function check(relative, expected) {
    safeRelative(relative);
    const entry = entries.get(relative);
    if (!entry || !fs.existsSync(path.join(dir, relative))) throw new Error(`Referenced file missing: ${relative}`);
    if (expected && entry.sha256 !== expected) throw new Error(`Referenced file hash mismatch: ${relative}`);
  }
  try {
    for (const row of db.prepare('SELECT relative_path, sha256 FROM asset_blobs').all()) check(row.relative_path, row.sha256);
    for (const row of db.prepare('SELECT outputs, params FROM jobs').all()) {
      for (const output of JSON.parse(row.outputs)) check(mappedPath(output.path, manifest), output.sha256);
      const params = JSON.parse(row.params);
      for (const variant of params.deliveryVariants || []) check(mappedPath(variant.outputPath, manifest), variant.sha256);
      for (const segment of params.segments || []) {
        if (segment.rawOutputMedia?.relativePath) check(segment.rawOutputMedia.relativePath, segment.rawOutputMedia.sha256);
      }
    }
    for (const row of db.prepare('SELECT path FROM uploads').all()) check(mappedPath(row.path, manifest));
  } finally { db.close(); }
  for (const entry of entries.values()) {
    if (!entry.path.startsWith('exports/') || !entry.path.endsWith('/manifest.json')) continue;
    const exported = JSON.parse(fs.readFileSync(path.join(dir, entry.path), 'utf8'));
    for (const item of exported.items || []) check(mappedPath(item.file, manifest), item.sha256);
  }
}

async function boot(dir, expected) {
  // The restored database may contain queued paid work. Disable its runnable states in the
  // disposable copy and block outbound networking in the child even if code attempts it.
  const db = new DatabaseSync(path.join(dir, 'studio.sqlite'));
  db.exec("UPDATE jobs SET status = 'failed' WHERE status IN ('waiting', 'queued', 'submitting', 'submitted', 'processing', 'downloading')");
  db.close();
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); });
  });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'production', H3_STUDIO_PORT: String(port), H3_STUDIO_DATA_DIR: dir, H3_STUDIO_HOSTS: '127.0.0.1,localhost' };
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'scripts', 'drill-network-block.mjs')).href, path.join(root, 'dist', 'server', 'index.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    let health;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(`Drill server exited: ${child.exitCode}: ${stderr}`);
      try { health = await fetch(`http://127.0.0.1:${port}/api/health`); if (health.ok) break; } catch { /* wait for startup */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!health?.ok || !(await health.json()).ok) throw new Error('Drill server health check failed');
    const response = await fetch(`http://127.0.0.1:${port}/api/jobs?limit=1`);
    if (!response.ok) throw new Error(`Job list failed: ${response.status}`);
    const body = await response.json();
    if (body.total !== expected) throw new Error(`Job count mismatch: ${body.total} != ${expected}`);
  } finally {
    child.kill();
    await new Promise(resolve => { if (child.exitCode !== null) resolve(); else { child.once('exit', resolve); setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000).unref(); } });
  }
}

export async function runDrill(name) {
  const options = config();
  let temp;
  const started = Date.now();
  try {
    const snapshots = completeSnapshots(options.backup);
    const snapshot = name || snapshots[0];
    if (!snapshot || !snapshots.includes(snapshot)) throw new Error('Complete snapshot not found');
    const source = path.join(options.backup, snapshot);
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'));
    if (manifest.version !== 1 || !Array.isArray(manifest.files)) throw new Error('Invalid manifest');
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-restore-drill-'));
    const entries = new Map();
    for (const file of manifest.files) {
      const relative = safeRelative(file.path);
      if (relative.split('/').includes('secrets.json') || entries.has(relative)) throw new Error(`Invalid manifest entry: ${relative}`);
      const from = path.join(source, relative);
      const to = path.join(temp, relative);
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      fs.copyFileSync(from, to);
      if (fs.statSync(to).size !== file.size || hash(to) !== file.sha256) throw new Error(`Manifest mismatch: ${relative}`);
      entries.set(relative, file);
    }
    const info = dbInfo(path.join(temp, 'studio.sqlite'));
    if (info.integrity.join(',') !== 'ok' || info.foreignKeys.length || JSON.stringify(info.counts) !== JSON.stringify(manifest.counts)) throw new Error('Database checks failed');
    verifyReferences(path.join(temp, 'studio.sqlite'), manifest, temp, entries);
    await boot(temp, info.counts.jobs);
    const report = { lastRun: new Date().toISOString(), result: 'ok', snapshot, counts: info.counts, durationMs: Date.now() - started };
    statusFile(options.status, 'drill', report);
    return report;
  } catch (error) {
    statusFile(options.status, 'drill', { lastRun: new Date().toISOString(), result: 'fail', error: error.message });
    throw error;
  } finally { if (temp) fs.rmSync(temp, { recursive: true, force: true }); }
}

// Run only when invoked directly. /opt/h3-studio is a symlink to the release, and Node gives
// import.meta.url the real path, so compare real paths.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runDrill(process.argv[2]), null, 2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
