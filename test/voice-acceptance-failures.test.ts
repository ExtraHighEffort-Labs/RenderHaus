import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "voice-acceptance-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const realFetch = globalThis.fetch;
let requestId: string | null = null;
let posts = 0;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  if (url.pathname === "/v1/models") return json([{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true, maximum_text_length_per_request: 40000 }]);
  if (url.pathname.startsWith("/v1/text-to-speech/")) {
    posts++;
    return new Response(Buffer.from("invalid mp3 data"), { headers: { "content-type": "audio/mpeg", "character-cost": "17", ...(requestId ? { "request-id": requestId } : {}) } });
  }
  throw new Error(`Unexpected provider request: ${url}`);
}) as typeof fetch;

const core = async () => ({
  svc: await import("../src/core/services.js"),
  voice: await import("../src/core/voice.js"),
  jobs: await import("../src/core/jobs.js"),
  prov: await import("../src/core/provenance.js"),
  db: await import("../src/core/db.js"),
  settings: await import("../src/core/settings.js"),
  secrets: await import("../src/core/secrets.js"),
  runner: await import("../src/core/runner.js"),
  paths: await import("../src/core/paths.js"),
});

before(async () => {
  const { settings, secrets } = await core();
  secrets.setKey("minimax", "mm-acceptance-test-key-0123456789");
  secrets.setKey("elevenlabs", "el-acceptance-test-key-0123456789");
  settings.updateSettings({ budget: { enabled: true, minimaxUsd: 100, elevenlabsChars: 100_000 } });
});

after(async () => {
  (await core()).runner.stopRunner();
  globalThis.fetch = realFetch;
});

for (const scenario of ["write failure with request ID", "probe failure without request ID"] as const) {
  test(`accepted TTS survives ${scenario} without a zero settlement`, async () => {
    const { svc, voice, jobs, prov, db, paths } = await core();
    const hasId = scenario.startsWith("write");
    requestId = hasId ? "accepted-write-request" : null;
    const beforePosts = posts;
    const job = await svc.submitVoice({ text: "Accepted speech", voiceId: "voice1", modelTier: "fast" }, { source: "dashboard" });
    const outputPath = path.join(paths.jobDir(job.id), "voice.mp3");
    if (hasId) {
      // A directory at the output path makes writeFileSync fail independently of permissions.
      fs.mkdirSync(outputPath);
    }
    let atWrite: { state: string; requestId: string | null; header: number | null } | undefined;
    const writeFile = fs.writeFileSync;
    (fs as any).writeFileSync = (...args: any[]) => {
      if (args[0] === outputPath) {
        const attempt = prov.getProviderTaskCosts(job.id)[0];
        const current = jobs.getJob(job.id)!;
        atWrite = { state: attempt.state, requestId: attempt.providerTaskId, header: (current.providerMeta as any)?.characterCostHeader ?? null };
      }
      return (writeFile as any)(...args);
    };
    try { await voice.advanceVoice(job); }
    finally { (fs as any).writeFileSync = writeFile; }
    assert.deepEqual(atWrite, { state: "accepted", requestId, header: 17 }, "acceptance and response evidence were durable before writing");
    const done = jobs.getJob(job.id)!;
    assert.equal(posts - beforePosts, 1, "no second paid request");
    assert.equal(done.status, "failed");
    assert.match(done.error ?? "", /accepted/i);
    assert.equal(done.actualUsd, null);
    const attempt = prov.getProviderTaskCosts(job.id)[0];
    assert.equal(attempt.state, "accepted");
    assert.notEqual(attempt.evidence, "confirmed_zero");
    assert.equal(attempt.providerTaskId, requestId);
    assert.equal(done.providerTaskId, requestId);
    assert.equal((done.providerMeta as any).requestId, requestId);
    assert.equal((done.providerMeta as any).characterCostHeader, 17);
    assert.ok(attempt.inputManifestSha256, "acceptance remains bound to the frozen request");
    assert.equal(db.getDb().prepare("SELECT * FROM ledger WHERE job_id = ?").get(job.id), undefined);
    assert.equal(prov.getBudgetReservation(job.id)!.state, "open");
    assert.equal(prov.getBudgetReservation(job.id)!.characterState, "reserved");
  });
}
