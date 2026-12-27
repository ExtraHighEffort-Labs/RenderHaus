import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-undo-"));
process.env.H3_STUDIO_DATA_DIR = path.join(temp, "data");
const { getDb, closeDb } = await import("../src/core/db.js");
const { applyVerdict, previewSlotKeep, keepSlotTake, undoSlotVerdict, latestVerdictUndo } = await import("../src/core/gallery.js");
const { explainSlotKeep } = await import("../src/web/src/lib/slot-compare.js");
const { libraryComparable } = await import("../src/web/src/lib/library-delivery.js");
const db = getDb();
db.prepare("INSERT INTO episodes (id,title,created_at,updated_at) VALUES ('e','Episode',1,1)").run();
db.prepare("INSERT INTO slots (id,episode_id,position,created_at,updated_at) VALUES ('s','e',1,1,1)").run();
const insert = db.prepare(`INSERT INTO jobs (id,provider,kind,lane,status,params,estimate,estimate_usd,outputs,parent_id,verdict,slot_id,source,created_at,updated_at)
 VALUES (?, 'minimax', ?, 'desk', 'succeeded', '{}', '{}', 0, '[]', ?, ?, 's', 'dashboard', 1, 1)`);
insert.run('a','h3_generate',null,'kept');
insert.run('b','h3_generate',null,null);
insert.run('final','h3_upscale','a',null);
db.prepare("UPDATE slots SET kept_job_id = 'a' WHERE id = 's'").run();
const state = () => ({ keeper: (db.prepare("SELECT kept_job_id FROM slots WHERE id='s'").get() as any).kept_job_id,
  verdicts: db.prepare("SELECT id,verdict FROM jobs ORDER BY id").all() });
const names = { a: 'Take A', b: 'Take B', final: 'Final' };

test('shared eligibility rejects unfinished and missing output', () => {
  const base = { provider: 'minimax', status: 'succeeded', outputs: [] };
  assert.equal(libraryComparable(base).comparable, false);
  assert.match(libraryComparable({ ...base, status: 'processing' }).reason!, /processing/);
  assert.match(libraryComparable({ ...base, provider: 'elevenlabs' }).reason!, /Audio/);
  assert.equal(libraryComparable({ ...base, outputs: [{ path: '', name: '', kind: 'video', role: 'main', mime: 'video/mp4', bytes: 1, durationS: 1, url: '/files/x' }] }).comparable, true);
});
test('plain replacement is explained and undo restores exactly; second undo refused', () => {
  const before = state();
  const plan = previewSlotKeep('s','b');
  assert.match(explainSlotKeep(plan as any,'b',names), /Take A \(a\) \(current keeper\) loses its kept verdict/);
  const { undoId } = keepSlotTake('s','b',plan);
  assert.ok(undoId); assert.equal(latestVerdictUndo('s')?.id, undoId);
  undoSlotVerdict('s',undoId!); assert.deepEqual(state(),before);
  assert.throws(() => undoSlotVerdict('s',undoId!), /already been used/);
});
test('preview supersede and no-keeper explanation reflect actual rules', () => {
  const plan = previewSlotKeep('s','final');
  assert.match(explainSlotKeep(plan as any,'final',names), /Take A \(a\) \(current keeper\) becomes superseded/);
  applyVerdict('a',null);
  const empty = previewSlotKeep('s','b');
  assert.match(explainSlotKeep(empty as any,'b',names), /There is no current slot keeper/);
  applyVerdict('a','kept');
});
test('undo refuses intervening changes and expiry', () => {
  const plan = previewSlotKeep('s','b');
  const { undoId } = keepSlotTake('s','b',plan);
  applyVerdict('a','killed');
  assert.throws(() => undoSlotVerdict('s',undoId!), /changed since/);
  db.prepare('UPDATE verdict_undo SET created_at = ? WHERE id = ?').run(Date.now()-600001,undoId!);
  assert.throws(() => undoSlotVerdict('s',undoId!), /expired/);
  assert.equal(latestVerdictUndo('s'),null);
});
test('changed plan cannot be confirmed', () => {
  const plan = previewSlotKeep('s','a');
  applyVerdict('b',null);
  assert.throws(() => keepSlotTake('s','a',plan), /changed/);
});
test('ordinary verdict path records slot keep undo', () => {
  const before = state();
  applyVerdict('b', 'kept');
  const record = latestVerdictUndo('s');
  assert.ok(record);
  undoSlotVerdict('s', record.id);
  assert.deepEqual(state(), before);
});
test('undo route is CSRF guarded and conflicts are 409', async () => {
  const { app } = await import('../src/server/app.js');
  const url = 'http://127.0.0.1:4310/api/slots/s/verdict-undo/missing';
  const denied = await app.request(url, { method: 'POST', headers: { host: '127.0.0.1:4310' } });
  assert.equal(denied.status, 403);
  const conflict = await app.request(url, { method: 'POST', headers: { host: '127.0.0.1:4310', 'x-h3-studio': '1' } });
  assert.equal(conflict.status, 409);
});
process.on('exit', () => { closeDb(); fs.rmSync(temp,{recursive:true,force:true}); });

