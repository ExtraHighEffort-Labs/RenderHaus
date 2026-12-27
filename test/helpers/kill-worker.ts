import fs from 'node:fs';
import path from 'node:path';
const { setKey } = await import('../../src/core/secrets.js');
const settings = await import('../../src/core/settings.js');
const svc = await import('../../src/core/services.js');
const jobs = await import('../../src/core/jobs.js');
const runner = await import('../../src/core/runner.js');
const spend = await import('../../src/core/spend.js');
const prov = await import('../../src/core/provenance.js');
const db = await import('../../src/core/db.js');
let id = process.env.TEST_JOB_ID;
if (!id) {
  setKey('minimax', 'mm-test-key-0123456789abcd');
  setKey('elevenlabs', 'el-test-key-0123456789abcd');
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100000 } });
  const job = process.env.TEST_PROVIDER === 'minimax'
    ? await svc.submitGenerate({ prompt: 'A test scene.', mode: 't2va', duration: 5, aspect: '16:9' }, { source: 'dashboard' }, { idempotencyKey: 'kill-test' })
    : await svc.submitVoice({ text: 'A short test sentence.', voiceId: 'voice1', modelTier: 'fast' }, { source: 'dashboard' }, { idempotencyKey: 'kill-test' });
  id = job.id;
  process.send?.({ event: 'job', id });
}
if (process.env.TEST_WATCH_DOWNLOAD || process.env.TEST_WATCH_PARTIAL) {
  const dir = path.join(process.env.H3_STUDIO_DATA_DIR!, 'jobs', id!);
  fs.mkdirSync(dir, { recursive: true });
  fs.watch(dir, (_event, name) => {
    const filename = name?.toString() ?? '';
    const file = path.join(dir, filename);
    if (filename === 'seg1.mp4' && fs.existsSync(file)) process.send?.({ event: 'downloaded' });
    if (filename.endsWith('.part') && fs.existsSync(file) && fs.statSync(file).size > 0) process.send?.({ event: 'partial' });
  });
}
runner.startRunner(25);
const timer = setInterval(async () => {
  const job = jobs.getJob(id!)!;
  if (!['failed', 'succeeded', 'canceled'].includes(job.status)) return;
  clearInterval(timer);
  await runner.stopRunnerAndDrain();
  const reservation = prov.getBudgetReservation(id!);
  const ledger = db.getDb().prepare('SELECT * FROM ledger WHERE job_id = ?').all(id!);
  const lease = db.getDb().prepare('SELECT lease_owner, lease_until FROM jobs WHERE id = ?').get(id!);
  process.send?.({ event: 'done', job: jobs.getJob(id!), reservation, ledger, lease, exposure: spend.providerExposure(job.provider) });
}, 25);

