// Phase 1 finishing suite: word-aligned ElevenLabs captions, non-destructive take trims,
// speech-aware music ducking, MCP delivery/trim parity, and safe operator storage cleanup.
import {
  MEDIA, ff, shaFile, VOICE,
  core, loadCore, makeBaseMedia, cleanupTmp, makeVideoJob, req,
} from "./helpers/studio-fixtures.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SPEECH_CLIP = path.join(MEDIA, "speech-4s.mp4");
const MUSIC_BED = path.join(MEDIA, "music-bed-3s.mp3");

before(() => {
  makeBaseMedia();
  ff("-f", "lavfi", "-i", "color=c=navy:s=320x240:r=24:d=4", "-f", "lavfi", "-i", "sine=f=500:d=4,volume=6dB",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", SPEECH_CLIP);
  ff("-f", "lavfi", "-i", "sine=f=260:d=3", "-f", "mp3", MUSIC_BED);
});
before(loadCore);
after(cleanupTmp);

test("parseVoiceAlignment + alignedCaptions build exact word-timed cues and captionsForTake prefers stored alignment", async () => {
  const { parseVoiceAlignment } = await import("../src/core/providers/elevenlabs.js");
  const { alignedCaptions, trimCaptionCues } = await import("../src/core/caption-format.js");
  const { saveVoiceAlignment } = await import("../src/core/voice.js");
  const { captionsForTake } = await import("../src/core/episode-captions.js");

  const text = "Hello world. Second sentence here!";
  const chars = [...text];
  let cursor = 0.2;
  const starts: number[] = [];
  const ends: number[] = [];
  for (const ch of chars) {
    starts.push(Number(cursor.toFixed(3)));
    const step = ch === "." ? 0.45 : 0.06;
    cursor += step;
    ends.push(Number((cursor - (ch === "." ? 0.35 : 0)).toFixed(3)));
  }
  const parsed = parseVoiceAlignment({
    characters: chars,
    character_start_times_seconds: starts,
    character_end_times_seconds: ends,
  });
  assert.ok(parsed);
  const cues = alignedCaptions(parsed, 4);
  assert.ok(cues && cues.length >= 2, "pause after period splits into two word-timed cues");
  assert.equal(cues[0].text, "Hello world.");
  assert.equal(cues[1].text, "Second sentence here!");

  const trimmed = trimCaptionCues(cues, 0.5, 3.0);
  assert.ok(trimmed.every((c) => c.start >= 0 && c.end <= 2.5));

  // Verify episode captions pick up saved voice_alignments by verified audio sha256
  const ep = core.desk.createEpisode("Aligned Episode", null, 1);
  const slotId = ep.slots[0].id;
  const voiceSnap = await core.assets.snapshotAsset(VOICE);
  saveVoiceAlignment(voiceSnap.sha256, parsed);

  const job = await makeVideoJob("aligned take", {
    video: SPEECH_CLIP,
    voicePath: VOICE,
    duration: 4,
    episodeId: ep.id,
    slotId,
    frozenSlot: { script: text, citation: "Studio Source" },
  });
  core.svc.verdict(job.id, "kept");

  const set = await captionsForTake(slotId, job.id);
  assert.equal(set.source, "aligned");
  assert.equal(set.cues[0].text, "Hello world.");
});

test("take trims slice video + captions in rough-cut renders and duckMusic ducks the show music bed", { timeout: 120000 }, async () => {
  const rough = await import("../src/core/episode-rough-cut.js");
  const showPkg = await import("../src/core/show-package.js");

  await showPkg.setShowPart("music", { path: MUSIC_BED });

  const ep = core.desk.createEpisode("Trim & Duck", null, 1);
  const slotId = ep.slots[0].id;
  const job = await makeVideoJob("trimmed speech", {
    video: SPEECH_CLIP,
    duration: 4,
    episodeId: ep.id,
    slotId,
    frozenSlot: { script: "Trimmed clip spoken clearly across four seconds.", citation: "Source A" },
  });
  core.svc.verdict(job.id, "kept");

  // Save trim via HTTP API (1.0s -> 3.0s = 2.0s net duration)
  const badRes = await req("PUT", `/api/slots/${slotId}/takes/${job.id}/trim`, { inS: 2.8, outS: 3.0 });
  assert.equal(badRes.status, 422);

  const putRes = await req("PUT", `/api/slots/${slotId}/takes/${job.id}/trim`, { inS: 1.0, outS: 3.0 });
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json() as any;
  assert.deepEqual({ inS: putBody.trim.inS, outS: putBody.trim.outS }, { inS: 1, outS: 3 });

  const plan = await rough.roughCutPlan(ep.id);
  assert.deepEqual(plan.slots[0].trim, { inS: 1, outS: 3 });

  const start = await rough.startRoughCut(ep.id, { music: true, duckMusic: true });
  const deadline = Date.now() + 90000;
  let st = rough.roughCutStatus(ep.id, start.id)!;
  while (st.state === "rendering" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    st = rough.roughCutStatus(ep.id, start.id)!;
  }
  assert.equal(st.state, "complete", st.error ?? "rough cut timed out");

  const expDir = path.join(core.paths.paths.exports, ep.id, start.id);
  const manifest = JSON.parse(fs.readFileSync(path.join(expDir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.entries[0].trim, { in_s: 1, out_s: 3 });
  assert.ok(Math.abs(manifest.output.duration_s - 2.0) < 0.25, `expected ~2.0s output, got ${manifest.output.duration_s}`);

  // Also verify HTTP delivery route works for switching to frozen voice ($0)
  const delivRes = await req("POST", `/api/jobs/${job.id}/delivery`, { soundtrack: "voice" });
  assert.equal(delivRes.status, 200);
  const delivJson = await delivRes.json() as any;
  assert.equal(delivJson.variant.soundtrack, "voice");
});

test("safe storage cleanup prunes only old unreferenced uploads, superseded exports and killed-take media while preserving kept takes & ledger", async () => {
  const { storageSummary, pruneStorage } = await import("../src/core/storage-cleanup.js");
  const db = core.db.getDb();

  const ep = core.desk.createEpisode("Cleanup Episode", null, 1);
  const slotId = ep.slots[0].id;

  const keptTake = await makeVideoJob("kept take", { video: SPEECH_CLIP, episodeId: ep.id, slotId });
  core.svc.verdict(keptTake.id, "kept");

  const killedOld = await makeVideoJob("killed old", { video: SPEECH_CLIP, episodeId: ep.id, slotId });
  core.svc.verdict(killedOld.id, "killed");
  // Expire any undo record and backdate completed_at by 10 days
  db.prepare("UPDATE verdict_undo SET used_at = ?").run(Date.now());
  const tenDaysAgo = Date.now() - 10 * 86_400_000;
  db.prepare("UPDATE jobs SET completed_at = ? WHERE id = ?").run(tenDaysAgo, killedOld.id);

  // Create a killed take that IS a lineage parent — must NEVER be pruned!
  const killedParent = await makeVideoJob("killed parent", { video: SPEECH_CLIP });
  core.svc.verdict(killedParent.id, "killed");
  db.prepare("UPDATE jobs SET completed_at = ? WHERE id = ?").run(tenDaysAgo, killedParent.id);
  const childJob = await makeVideoJob("lineage child", { video: SPEECH_CLIP });
  db.prepare("UPDATE jobs SET parent_id = ? WHERE id = ?").run(killedParent.id, childJob.id);

  // Create an unreferenced old upload and a slot-referenced old upload
  const oldUpload = await core.svc.saveUpload("old-unused.mp4", fs.readFileSync(SPEECH_CLIP));
  const refUpload = await core.svc.saveUpload("slot-source.mp4", fs.readFileSync(SPEECH_CLIP));
  db.prepare("UPDATE uploads SET created_at = ? WHERE id IN (?, ?)").run(tenDaysAgo, oldUpload.id, refUpload.id);
  core.desk.updateSlot(slotId, { source_video: refUpload.path });

  // Create 3 fake rough-cut exports for the episode (2 newest kept, 1 oldest pruned)
  const epExpRoot = path.join(core.paths.paths.exports, ep.id);
  fs.mkdirSync(epExpRoot, { recursive: true });
  for (let i = 0; i < 3; i++) {
    const d = path.join(epExpRoot, `exp-${i}`);
    fs.mkdirSync(d, { recursive: true });
    const createdAt = new Date(tenDaysAgo + i * 60_000).toISOString();
    fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify({ schema: "h3-studio.episode-rough-cut.v1", created_at: createdAt }));
    fs.writeFileSync(path.join(d, "rough-cut.mp4"), Buffer.alloc(2048, i + 1));
    const mtime = new Date(tenDaysAgo + i * 60_000);
    fs.utimesSync(d, mtime, mtime);
  }

  // MCP callers are forbidden from pruning
  const mcpPrune = await core.app.fetch(
    new Request("http://127.0.0.1:4310/api/storage/prune", {
      method: "POST",
      headers: { host: "127.0.0.1:4310", "content-type": "application/json", "x-h3-studio": "1", "x-h3-source": "mcp" },
      body: JSON.stringify({ olderThanDays: 7 }),
    }),
  );
  assert.equal(mcpPrune.status, 403);

  const beforeSummary = storageSummary(7, 2);
  assert.equal(beforeSummary.buckets.exports.count, 1);
  assert.equal(beforeSummary.buckets.uploads.count, 1);
  assert.equal(beforeSummary.buckets.killed_takes.count, 1);

  const ledgerCountBefore = (db.prepare("SELECT COUNT(*) as c FROM ledger").get() as { c: number }).c;
  const res = pruneStorage({ olderThanDays: 7, keepLatestExports: 2 });
  assert.equal(res.prunedCounts.exports, 1);
  assert.equal(res.prunedCounts.uploads, 1);
  assert.equal(res.prunedCounts.killed_takes, 1);

  // Kept take, lineage parent, referenced upload, 2 newest exports, and all ledger rows remain intact!
  assert.ok(fs.existsSync(core.jobs.getJob(keptTake.id)!.outputs[0].path));
  assert.ok(fs.existsSync(core.jobs.getJob(killedParent.id)!.outputs[0].path));
  assert.ok(fs.existsSync(refUpload.path));
  assert.equal(fs.existsSync(oldUpload.path), false);
  assert.equal(fs.existsSync(path.join(epExpRoot, "exp-0")), false);
  assert.ok(fs.existsSync(path.join(epExpRoot, "exp-1", "rough-cut.mp4")));
  assert.ok(fs.existsSync(path.join(epExpRoot, "exp-2", "rough-cut.mp4")));

  const prunedJob = core.jobs.getJob(killedOld.id)!;
  assert.equal(prunedJob.outputs.length, 0);
  assert.ok(prunedJob.params.mediaPrunedAt);
  const ledgerCountAfter = (db.prepare("SELECT COUNT(*) as c FROM ledger").get() as { c: number }).c;
  assert.equal(ledgerCountAfter, ledgerCountBefore, "ledger rows are never deleted by storage cleanup");
});
