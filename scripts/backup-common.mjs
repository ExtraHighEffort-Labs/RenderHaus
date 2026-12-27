import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const mediaDirs = ['assets', 'jobs', 'exports', 'uploads', 'presets'];
export const tables = ['jobs', 'ledger', 'job_provenance', 'character_looks', 'episodes', 'slots'];
export function hash(file) {
  const digest = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, count));
    return digest.digest('hex');
  } finally { fs.closeSync(fd); }
}
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function config() {
  const data = path.resolve(process.env.H3_STUDIO_DATA_DIR || path.join(root, 'data'));
  return {
    data,
    backup: path.resolve(process.env.H3_STUDIO_BACKUP_ROOT || '/var/lib/h3-studio-backups'),
    status: path.resolve(process.env.H3_STUDIO_OPS_STATUS_DIR || path.join(data, 'ops-status')),
  };
}

export function statusFile(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${name}.json`);
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, target);
}

export function completeSnapshots(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^\d{4}-\d\d-\d\dT/.test(entry.name) && fs.existsSync(path.join(dir, entry.name, 'COMPLETE')))
    .map(entry => entry.name).sort().reverse();
}

export function dbInfo(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]);
    const foreignKeys = db.prepare('PRAGMA foreign_key_check').all();
    const counts = Object.fromEntries(tables.map(table => [table, Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)]));
    return { integrity, foreignKeys, counts };
  } finally { db.close(); }
}

export function walk(dir, prefix = '', skipped = []) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') { skipped.push({ path: prefix, reason: 'disappeared during walk' }); return files; }
    throw error;
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('.staging-') || /\.part$|\.tmp(?:\.|$)/.test(entry.name)) {
      skipped.push({ path: relative, reason: 'temporary' });
    } else if (entry.isDirectory()) files.push(...walk(full, relative, skipped));
    else if (entry.isFile() && entry.name !== 'secrets.json') files.push(relative);
    else if (!entry.isFile()) throw new Error(`Unsupported filesystem entry: ${full}`);
  }
  return files;
}

export function safeRelative(relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.startsWith('/') || relative.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe manifest path: ${relative}`);
  }
  return relative;
}
