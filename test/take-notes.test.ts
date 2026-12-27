import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-notes-"));
process.env.H3_STUDIO_DATA_DIR = temp;
test("notes validate, persist, filter, and require the mutation guard", async () => {
  const { createJob } = await import("../src/core/jobs.js");
  const { searchJobs, saveTakeNotes, getTakeNotes, validateTakeNotes } = await import("../src/core/gallery.js");
  const { app } = await import("../src/server/app.js");
  const job = createJob({ provider: "minimax", kind: "h3_generate", lane: "generate", label: "notes test", params: {}, source: "dashboard", estimate: { provider: "minimax", totalUsd: 1, lines: [], units: { kind: "seconds", value: 4 }, notes: [] } });
  assert.throws(() => validateTakeNotes({ note: "x".repeat(281), tags: [] }));
  assert.throws(() => validateTakeNotes({ note: "", tags: ["x".repeat(41)] }));
  assert.throws(() => validateTakeNotes({ note: "", tags: ["one", "ONE"] }));
  assert.throws(() => saveTakeNotes("missing", { note: "", tags: [] }));
  const notes = { note: "special delivery", tags: ["face drift", "custom"] };
  const blocked = await app.fetch(new Request(`http://127.0.0.1:4310/api/jobs/${job.id}/notes`, { method: "POST", headers: { host: "127.0.0.1:4310", "content-type": "application/json" }, body: JSON.stringify(notes) }));
  assert.equal(blocked.status, 403);
  const saved = await app.fetch(new Request(`http://127.0.0.1:4310/api/jobs/${job.id}/notes`, { method: "POST", headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", "x-h3-studio": "1", "content-type": "application/json" }, body: JSON.stringify(notes) }));
  assert.equal(saved.status, 200);
  const { closeDb } = await import("../src/core/db.js");
  closeDb();
  const persisted = getTakeNotes(job.id);
  assert.deepEqual({ note: persisted.note, tags: persisted.tags }, notes);
  assert.equal(typeof persisted.updated_at, "number");
  assert.equal(searchJobs({ q: "special delivery" }).jobs[0].id, job.id);
  assert.equal(searchJobs({ q: "face drift" }).jobs[0].id, job.id);
  const reread = searchJobs({ q: "custom" }).jobs[0];
  assert.deepEqual(reread.review_notes, persisted);
  for (const input of ["{", JSON.stringify({ note: "x".repeat(281), tags: [] }), JSON.stringify({ note: "", tags: Array(21).fill("x") }), JSON.stringify({ note: "", tags: ["x", "X"] })]) {
    const response = await app.fetch(new Request(`http://127.0.0.1:4310/api/jobs/${job.id}/notes`, { method: "POST", headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", "x-h3-studio": "1", "content-type": "application/json" }, body: input }));
    assert.equal(response.status, 400);
  }
  const missing = await app.fetch(new Request("http://127.0.0.1:4310/api/jobs/missing/notes", { method: "POST", headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", "x-h3-studio": "1", "content-type": "application/json" }, body: JSON.stringify(notes) }));
  assert.equal(missing.status, 404);
  closeDb(); fs.rmSync(temp, { recursive: true, force: true });
});