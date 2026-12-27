import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../src/core/db.js';
import { statusFileCheck } from '../src/core/ops-health.js';

const root = path.resolve('.');
function fixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'h3-backup-test-'));
  const data = path.join(temp, 'data');
  const backup = path.join(temp, 'backup');
  fs.mkdirSync(data);
  const db = new DatabaseSync(path.join(data, 'studio.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  for (const migration of MIGRATIONS) db.exec(migration);
  db.exec(`PRAGMA user_version=${MIGRATIONS.length}`);
  db.close();
  fs.mkdirSync(path.join(data, 'jobs', 'one'), { recursive: true });
  fs.writeFileSync(path.join(data, 'jobs', 'one', 'take.mp4'), 'test media');
  fs.writeFileSync(path.join(data, 'secrets.json'), 'synthetic secret');
  const env = { ...process.env, H3_STUDIO_DATA_DIR: data, H3_STUDIO_BACKUP_ROOT: backup, H3_STUDIO_OPS_STATUS_DIR: path.join(temp, 'status'), BACKUP_PUSH: '' };
  const run = (script: string, ...args: string[]) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { temp, data, backup, env, run, close: () => fs.rmSync(temp, { recursive: true, force: true }) };
}

test('snapshot manifest, deduplication, exclusions and drill', () => {
  const f = fixture();
  try {
    const first = f.run('backup.mjs'); assert.equal(first.status, 0, first.stderr);
    const firstName = fs.readdirSync(f.backup).find(x => x.startsWith('20'))!;
    const manifest = JSON.parse(fs.readFileSync(path.join(f.backup, firstName, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.integrity, ['ok']);
    assert.equal(manifest.counts.jobs, 0);
    assert.ok(manifest.files.some((x: any) => x.path === 'jobs/one/take.mp4'));
    assert.ok(!manifest.files.some((x: any) => x.path.includes('secrets.json')));
    const oldName = '2020-01-01T00-00-00-000Z-fixture';
    fs.renameSync(path.join(f.backup, firstName), path.join(f.backup, oldName));
    const second = f.run('backup.mjs'); assert.equal(second.status, 0, second.stderr);
    const names = fs.readdirSync(f.backup).filter(x => x.startsWith('20')).sort();
    const oldFile = path.join(f.backup, names[0], 'jobs/one/take.mp4');
    const newFile = path.join(f.backup, names[1], 'jobs/one/take.mp4');
    assert.equal(fs.statSync(oldFile).ino, fs.statSync(newFile).ino);
    const drill = f.run('restore-drill.mjs'); assert.equal(drill.status, 0, drill.stderr);
    const status = statusFileCheck('backup', path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'backup.json'), Date.now(), 86400000);
    assert.equal(status.status, 'warn');
    assert.equal(statusFileCheck('drill', path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'drill.json'), Date.now(), 86400000).status, 'ok');
    fs.writeFileSync(newFile, 'corrupt');
    const bad = f.run('restore-drill.mjs'); assert.notEqual(bad.status, 0);
    assert.equal(statusFileCheck('drill', path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'drill.json'), Date.now(), 86400000).status, 'fail');
  } finally { f.close(); }
});

test('changed media is copied and missing or corrupt files fail the drill', () => {
  const f = fixture();
  try {
    assert.equal(f.run('backup.mjs').status, 0);
    const old = fs.readdirSync(f.backup)[0];
    fs.renameSync(path.join(f.backup, old), path.join(f.backup, '2020-01-01T00-00-00-000Z-old'));
    fs.writeFileSync(path.join(f.data, 'jobs/one/take.mp4'), 'changed media');
    assert.equal(f.run('backup.mjs').status, 0);
    const names = fs.readdirSync(f.backup).sort();
    assert.notEqual(fs.statSync(path.join(f.backup, names[0], 'jobs/one/take.mp4')).ino, fs.statSync(path.join(f.backup, names[1], 'jobs/one/take.mp4')).ino);
    fs.unlinkSync(path.join(f.backup, names[1], 'jobs/one/take.mp4'));
    assert.notEqual(f.run('restore-drill.mjs').status, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'drill.json'), 'utf8')).result, 'fail');
    fs.writeFileSync(path.join(f.backup, names[1], 'jobs/one/take.mp4'), 'changed media');
    fs.writeFileSync(path.join(f.backup, names[1], 'studio.sqlite'), 'broken');
    assert.notEqual(f.run('restore-drill.mjs').status, 0);
  } finally { f.close(); }
});

test('lock refuses a live owner and recovers a dead owner', () => {
  const f = fixture();
  try {
    fs.mkdirSync(f.backup);
    const lock = path.join(f.backup, '.backup.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }));
    assert.notEqual(f.run('backup.mjs').status, 0);
    assert.equal(statusFileCheck('backup', path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'backup.json'), Date.now(), 86400000).status, 'fail');
    fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, timestamp: new Date().toISOString() }));
    assert.equal(f.run('backup.mjs').status, 0);
    assert.equal(fs.existsSync(lock), false);
  } finally { f.close(); }
});

test('retention keeps the newest and period representatives', async () => {
  const f = fixture();
  try {
    fs.mkdirSync(f.backup);
    for (const name of ['2025-01-01T00-00-00Z-a', '2025-01-02T00-00-00Z-b', '2025-01-08T00-00-00Z-c', '2025-02-01T00-00-00Z-d']) {
      fs.mkdirSync(path.join(f.backup, name));
      fs.writeFileSync(path.join(f.backup, name, 'COMPLETE'), '');
    }
    const { prune } = await import('../scripts/backup.mjs');
    prune(f.backup, { daily: 1, weekly: 1, monthly: 2 });
    assert.deepEqual(fs.readdirSync(f.backup).sort(), ['2025-01-08T00-00-00Z-c', '2025-02-01T00-00-00Z-d']);
    prune(f.backup, { daily: 0, weekly: 0, monthly: 0 });
    assert.deepEqual(fs.readdirSync(f.backup), ['2025-02-01T00-00-00Z-d']);
  } finally { f.close(); }
});

test('online database snapshot is consistent while transactions are written', async () => {
  const f = fixture();
  const { spawn } = await import('node:child_process');
  const ready = path.join(f.temp, 'ready');
  const writer = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const fs = require('node:fs');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA busy_timeout=8000');
    fs.writeFileSync(process.argv[2], 'ready');
    let n = 0;
    setInterval(() => {
      db.exec('BEGIN IMMEDIATE');
      db.prepare("INSERT OR REPLACE INTO settings VALUES ('a', ?)").run(String(n));
      db.prepare("INSERT OR REPLACE INTO settings VALUES ('b', ?)").run(String(n++));
      db.exec('COMMIT');
    }, 1);
  `, path.join(f.data, 'studio.sqlite'), ready], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(fs.existsSync(ready), 'writer did not start');
    const result = f.run('backup.mjs');
    assert.equal(result.status, 0, result.stderr);
    const name = fs.readdirSync(f.backup)[0];
    const db = new DatabaseSync(path.join(f.backup, name, 'studio.sqlite'), { readOnly: true });
    try {
      const values = db.prepare("SELECT value FROM settings WHERE key IN ('a', 'b') ORDER BY key").all();
      assert.equal(values.length, 2);
      assert.equal(values[0].value, values[1].value);
    } finally { db.close(); }
  } finally {
    writer.kill();
    await new Promise(resolve => writer.once('exit', resolve));
    f.close();
  }
});

test('database media references are verified before completing a snapshot', () => {
  const f = fixture();
  try {
    const db = new DatabaseSync(path.join(f.data, 'studio.sqlite'));
    const output = path.join(f.data, 'jobs/one/take.mp4');
    db.prepare(`INSERT INTO jobs (id, provider, kind, lane, status, params, estimate, estimate_usd, outputs, source, created_at, updated_at)
      VALUES ('job', 'minimax', 'h3_generate', 'generate', 'succeeded', '{}', '{}', 0, ?, 'dashboard', 1, 1)`)
      .run(JSON.stringify([{ path: output, kind: 'video' }]));
    db.close();
    const backup = f.run('backup.mjs');
    assert.equal(backup.status, 0, backup.stderr);
    const drill = f.run('restore-drill.mjs');
    assert.equal(drill.status, 0, drill.stderr);
    fs.unlinkSync(output);
    const missing = f.run('backup.mjs');
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Referenced file missing/);
  } finally { f.close(); }
});

test('drill network guard blocks provider fetch', () => {
  const result = spawnSync(process.execPath, ['--import', new URL('../scripts/drill-network-block.mjs', import.meta.url).href, '-e', "try { fetch('https://invalid.example'); process.exit(2) } catch (e) { if (!e.message.includes('disabled')) process.exit(3) }"], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('rsync push uses hard-link preservation and reports failures', { skip: process.platform !== 'linux' }, () => {
  const f = fixture();
  try {
    const bin = path.join(f.temp, 'bin');
    fs.mkdirSync(bin);
    const args = path.join(f.temp, 'rsync-args');
    fs.writeFileSync(path.join(bin, 'rsync'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$RSYNC_ARGS"\nexit "${RSYNC_EXIT:-0}"\n', { mode: 0o755 });
    Object.assign(f.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, RSYNC_ARGS: args, BACKUP_PUSH: 'rsync', BACKUP_PUSH_TARGET: 'test@host:/dedicated' });
    assert.equal(f.run('backup.mjs').status, 0);
    assert.match(fs.readFileSync(args, 'utf8'), /-aH/);
    assert.doesNotMatch(fs.readFileSync(args, 'utf8'), /--delete/);
    assert.equal(statusFileCheck('backup', path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'backup.json'), Date.now(), 86400000).status, 'ok');
    Object.assign(f.env, { RSYNC_EXIT: '1' });
    assert.notEqual(f.run('backup.mjs').status, 0);
    assert.equal(statusFileCheck('backup', path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'backup.json'), Date.now(), 86400000).status, 'fail');
  } finally { f.close(); }
});


test('temporary and changing unreferenced files are skipped', async () => {
  const f = fixture();
  const oldEnv = { ...process.env };
  try {
    Object.assign(process.env, f.env);
    fs.writeFileSync(path.join(f.data, 'jobs/one/inflight.part'), 'partial');
    const { runBackup, copyAndHash } = await import('../scripts/backup.mjs');
    const name = runBackup({ copy(source: string, target: string) {
      const digest = copyAndHash(source, target);
      if (source.endsWith('take.mp4')) fs.appendFileSync(source, 'changed');
      return digest;
    } });
    const manifest = JSON.parse(fs.readFileSync(path.join(f.backup, name, 'manifest.json'), 'utf8'));
    assert.ok(manifest.skipped.some((x: any) => x.path.endsWith('.part') && x.reason === 'temporary'));
    assert.ok(manifest.skipped.some((x: any) => x.path.endsWith('take.mp4') && /changed/.test(x.reason)));
  } finally { process.env = oldEnv; f.close(); }
});

test('push arguments never delete by default and units protect live data', async () => {
  const { pushArgs } = await import('../scripts/backup.mjs');
  assert.deepEqual(pushArgs('/backup/new', 'host:/backups', 'old'), [
    '-aH', '--exclude=/COMPLETE', '--link-dest=../old', '--', `/backup/new${path.sep}`, 'host:/backups/new/',
  ]);
  assert.ok(!pushArgs('/backup/new', 'host:/backups', null).some((arg: string) => arg.includes('delete')));
  for (const name of ['backup', 'restore-drill']) {
    const contents = fs.readFileSync(path.join(root, `deploy/h3-studio-${name}.service`), 'utf8');
    const directives = new Map(contents.split(/\r?\n/).filter(line => line.includes('=')).map(line => {
      const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)];
    }));
    for (const [key, value] of Object.entries({ ProtectSystem: 'strict', ReadOnlyPaths: '/var/lib/h3-studio', ReadWritePaths: '/var/lib/h3-studio-backups /var/lib/h3-studio/ops-status', PrivateTmp: 'true', NoNewPrivileges: 'true', ProtectHome: 'read-only', TimeoutStartSec: '6h' })) assert.equal(directives.get(key), value);
  }
});


test('changing a referenced file remains fatal', async () => {
  const f = fixture(); const oldEnv = { ...process.env };
  try {
    const db = new DatabaseSync(path.join(f.data, 'studio.sqlite'));
    db.prepare(`INSERT INTO jobs (id, provider, kind, lane, status, params, estimate, estimate_usd, outputs, source, created_at, updated_at)
      VALUES ('job', 'minimax', 'h3_generate', 'generate', 'succeeded', '{}', '{}', 0, ?, 'dashboard', 1, 1)`)
      .run(JSON.stringify([{ path: path.join(f.data, 'jobs/one/take.mp4'), kind: 'video' }]));
    db.close(); Object.assign(process.env, f.env);
    const { runBackup, copyAndHash } = await import('../scripts/backup.mjs');
    assert.throws(() => runBackup({ copy(source: string, target: string) {
      const digest = copyAndHash(source, target);
      if (source.endsWith('take.mp4')) fs.appendFileSync(source, 'changed');
      return digest;
    } }), /Referenced file missing/);
  } finally { process.env = oldEnv; f.close(); }
});

test('off-server failure retains a complete local snapshot and pruning is guarded', async () => {
  const f = fixture(); const oldEnv = { ...process.env };
  try {
    Object.assign(process.env, f.env, { BACKUP_PUSH: 'rsync', BACKUP_PUSH_TARGET: 'host:/backups' });
    const { runBackup } = await import('../scripts/backup.mjs');
    assert.throws(() => runBackup({ transfer() { throw new Error('transfer failed'); } }), /transfer failed/);
    const status = JSON.parse(fs.readFileSync(path.join(f.env.H3_STUDIO_OPS_STATUS_DIR, 'backup.json'), 'utf8'));
    assert.equal(status.result, 'ok'); assert.equal(status.offServer, 'fail');
    assert.ok(fs.existsSync(path.join(f.backup, status.snapshot, 'COMPLETE')));
    // Retention leaves only the new snapshot, so remote deletion cannot run.
    Object.assign(process.env, { BACKUP_PUSH_PRUNE: '1', BACKUP_KEEP_DAILY: '0', BACKUP_KEEP_WEEKLY: '0', BACKUP_KEEP_MONTHLY: '0' });
    const calls: string[][] = [];
    assert.throws(() => runBackup({ transfer(args: string[]) { calls.push(args); } }), /at least two complete/);
    assert.equal(calls.length, 2); assert.ok(calls.every(args => !args.includes('--delete')));
  } finally { process.env = oldEnv; f.close(); }
});

test('verify-all detects damage in a linked previous snapshot', async () => {
  const f = fixture(); const oldEnv = { ...process.env };
  try {
    Object.assign(process.env, f.env);
    const { runBackup } = await import('../scripts/backup.mjs');
    const first = runBackup();
    fs.writeFileSync(path.join(f.backup, first, 'jobs/one/take.mp4'), 'bad media!');
    assert.throws(() => runBackup({ verifyAll: true }), /Hash mismatch/);
  } finally { process.env = oldEnv; f.close(); }
});
