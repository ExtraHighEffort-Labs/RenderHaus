import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'renderhaus-kill-'));
const video = path.join(tmp, 'video.mp4');
const audio = path.join(tmp, 'audio.mp3');
const hash = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
before(() => {
  execFileSync('ffmpeg', ['-y','-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=red:s=320x240:r=10:d=1','-c:v','libx264','-pix_fmt','yuv420p',video]);
  execFileSync('ffmpeg', ['-y','-hide_banner','-loglevel','error','-f','lavfi','-i','sine=f=440:d=1',audio]);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

type Scenario = 'create' | 'poll' | 'partial' | 'downloaded' | 'tts' | 'history';
async function run(scenario: Scenario) {
  const provider = ['tts','history'].includes(scenario) ? 'elevenlabs' : 'minimax';
  const dir = fs.mkdtempSync(path.join(tmp, `${scenario}-`));
  let paid = 0, id = '', killed = false;
  let child: ChildProcess | undefined;
  let log = '';
  const start = (restart: boolean) => {
    const c = spawn(process.execPath, ['--import', pathToFileURL(path.resolve('test/helpers/kill-preload.mjs')).href, '--import', 'tsx', path.resolve('test/helpers/kill-worker.ts')], {
      env: { ...process.env, H3_STUDIO_DATA_DIR: dir, H3_STUDIO_FAST_POLL: '1', TEST_VIDEO: video, TEST_AUDIO: audio, TEST_PROVIDER: provider, ...(restart ? { TEST_JOB_ID: id } : {}), ...(!restart && scenario === 'downloaded' ? { TEST_WATCH_DOWNLOAD: '1' } : {}), ...(!restart && scenario === 'partial' ? { TEST_WATCH_PARTIAL: '1' } : {}) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    c.stdout!.on('data', b => { log += b.toString(); });
    c.stderr!.on('data', b => { log += b.toString(); });
    child = c;
    let stopping = false;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { c.kill('SIGKILL'); reject(new Error(`Timeout: ${scenario}, restart=${restart}, job=${id}\n${log}`)); }, 25000);
      c.on('error', e => { clearTimeout(timer); reject(e); });
      c.on('exit', (code, signal) => { if (!stopping) { clearTimeout(timer); reject(new Error(`Unexpected exit: ${code}/${signal}, ${scenario}\n${log}`)); } });
      c.on('message', (m: any) => {
        if (m.event === 'job') id = m.id;
        if (m.event === 'create' || m.event === 'tts') paid++;
        const kill = !restart && (m.event === scenario);
        if (kill) { killed = true; stopping = true; c.kill('SIGKILL'); c.once('exit', () => { clearTimeout(timer); resolve(null); }); return; }
        if (m.id && ['create','poll','download','tts','history'].includes(m.event)) c.send({ reply: m.id, partial: !restart && scenario === 'partial' && m.event === 'download' });
        if (m.event === 'done') { stopping = true; c.kill('SIGKILL'); c.once('exit', () => { clearTimeout(timer); resolve(m); }); }
      });
    });
  };
  try {
    await start(false);
    assert.ok(id);
    const db = new DatabaseSync(path.join(dir, 'studio.sqlite'));
    const before = db.prepare('SELECT status, provider_task_id FROM jobs WHERE id = ?').get(id) as any;
    if (['poll', 'partial', 'downloaded'].includes(scenario)) assert.equal(before.provider_task_id, 'task-1');
    if (scenario === 'history') {
      assert.equal(before.provider_task_id, 'request-1');
      assert.equal(hash(path.join(dir, 'jobs', id, 'voice.mp3')), hash(audio));
    }
    if (scenario === 'partial') {
      const files = fs.readdirSync(path.join(dir, 'jobs', id));
      const part = files.find(f => f.endsWith('.part'));
      assert.ok(part);
      assert.ok(fs.statSync(path.join(dir, 'jobs', id, part)).size < fs.statSync(video).size);
      assert.equal(files.includes('seg1.mp4'), false);
    }
    db.prepare('UPDATE jobs SET lease_until = ?, next_run_at = 0 WHERE id = ?').run(Date.now() - 1, id);
    db.close();
    const result = await start(true);
    assert.equal(paid, 1, 'no repeated paid request across processes');
    assert.equal(result.lease.lease_owner, null);
    const unknown = ['create', 'tts', 'history'].includes(scenario);
    if (unknown) {
      assert.equal(result.job.status, 'failed');
      assert.match(result.job.error, /outcome unknown/i);
      assert.equal(result.job.actualUsd, null);
      assert.equal(result.ledger.length, 0);
      assert.equal(result.reservation.state, 'open');
      assert.ok(result.reservation.remainingMicroUsd > 0);
      assert.equal(result.exposure.settledUsd, 0);
      assert.equal(result.exposure.reservedUsd, result.reservation.remainingMicroUsd / 1e6);
    } else {
      assert.equal(result.job.status, 'succeeded', result.job.error);
      assert.equal(result.ledger.length, 1);
      assert.ok(result.ledger[0].amount_usd > 0);
      assert.equal(result.reservation.state, 'released');
      assert.equal(result.exposure.settledUsd, result.ledger[0].amount_usd);
      assert.equal(result.exposure.reservedUsd, 0);
      const main = result.job.outputs.find((o: any) => o.role === 'main');
      assert.equal(hash(main.path), hash(video));
      assert.equal(main.sha256, hash(video));
      assert.equal(fs.statSync(main.path).size, fs.statSync(video).size);
      assert.equal(hash(path.join(dir, 'jobs', id, 'seg1.mp4')), hash(video));
    }
  } finally { child?.kill('SIGKILL'); }
}
for (const scenario of ['create', 'poll', 'partial', 'downloaded', 'tts', 'history'] as const) {
  test(`hard kill during ${scenario} preserves paid recovery`, { timeout: 60000 }, () => run(scenario));
}



