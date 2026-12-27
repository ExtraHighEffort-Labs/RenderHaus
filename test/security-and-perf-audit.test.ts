import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-audit-"));
const DATA = path.join(TMP, "data");
process.env.H3_STUDIO_DATA_DIR = DATA;

const IMG_FIXTURE = path.join(TMP, "ref.png");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=0x224466:s=128x128:d=0.1", "-frames:v", "1", IMG_FIXTURE], {
  stdio: "ignore",
  windowsHide: true,
});

const { redact } = await import("../src/core/log.js");
const { setKey, closeSecretsForTest } = await import("../src/core/secrets.js");
const { getDb, closeDb } = await import("../src/core/db.js");
const { paths } = await import("../src/core/paths.js");
const {
  assertHttpsProviderUrl,
  assertSafeDownloadUrl,
  assertSafeInlineMediaFile,
  streamResponseToFile,
} = await import("../src/core/providers/url-guard.js");
const { fileToDataUri, pollFalVideoQueue } = await import("../src/core/providers/fal.js");
const { createShow } = await import("../src/core/shows.js");
const desk = await import("../src/core/desk.js");
const svc = await import("../src/core/services.js");
const { app } = await import("../src/server/app.js");

after(() => {
  closeDb();
  if (typeof (closeSecretsForTest as any) === "function") (closeSecretsForTest as any)();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const H: Record<string, string> = {
  host: "127.0.0.1:4310",
  origin: "http://127.0.0.1:4310",
  "x-h3-studio": "1",
  "content-type": "application/json",
};

function api(method: string, p: string, body?: unknown) {
  return app.fetch(
    new Request(`http://127.0.0.1:4310${p}`, {
      method,
      headers: H,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

test("1. redact() scrubs fal Key id:secret, x-key, x-goog-api-key, Bearer, and ?key= query strings", () => {
  const sample = [
    "Authorization: Key fal_id_12345:fal_secret_abcdef987654",
    "header Key abcdef12:9876543210secret",
    '{"x-key": "bfl_live_secret_token_123456"}',
    "x-goog-api-key=AIzaSyMockSecretKeyValue12345",
    "https://generativelanguage.googleapis.com/v1beta/files/123?key=AIzaSyQuerySecret99999&alt=media",
    "Bearer sk-proj-supersecretkeyvalue12345",
  ].join(" | ");

  const scrubbed = redact(sample);
  assert.ok(!scrubbed.includes("fal_secret_abcdef987654"), scrubbed);
  assert.ok(!scrubbed.includes("9876543210secret"), scrubbed);
  assert.ok(!scrubbed.includes("bfl_live_secret_token_123456"), scrubbed);
  assert.ok(!scrubbed.includes("AIzaSyMockSecretKeyValue12345"), scrubbed);
  assert.ok(!scrubbed.includes("AIzaSyQuerySecret99999"), scrubbed);
  assert.ok(!scrubbed.includes("sk-proj-supersecretkeyvalue12345"), scrubbed);
  assert.match(scrubbed, /\[redacted\]/);
});

test("2. Provider URL guards block non-HTTPS, off-origin key exfiltration, localhost, private LAN, Tailscale, and cloud metadata", async () => {
  // Valid provider polling URLs pass
  assert.equal(
    assertHttpsProviderUrl("fal", "https://queue.fal.run/fal-ai/kling/requests/123/status", ["fal.run", "fal.ai"]).hostname,
    "queue.fal.run",
  );
  assert.equal(assertHttpsProviderUrl("bfl", "https://api.us1.bfl.ai/v1/get_result?id=1", ["bfl.ai", "bfl.ml"]).hostname, "api.us1.bfl.ai");

  // Off-origin, non-HTTPS, credentialed, or private-IP polling URLs are rejected before sending keys
  for (const bad of [
    "http://queue.fal.run/fal-ai/requests/1/status",
    "https://evil.example.com/fal-ai/requests/1/status",
    "https://queue.fal.run.evil.example/status",
    "https://user:pass@queue.fal.run/status",
    "https://127.0.0.1/status",
  ]) {
    assert.throws(() => assertHttpsProviderUrl("fal", bad, ["fal.run", "fal.ai"]), /Refused|Invalid/);
  }

  // pollFalVideoQueue refuses untrusted statusUrl before making any network call
  setKey("fal", "fal_test_id:fal_test_secret_123456");
  await assert.rejects(
    () =>
      pollFalVideoQueue({
        requestId: "req_1",
        statusUrl: "https://attacker.example/steal-key",
        responseUrl: "https://queue.fal.run/fal-ai/requests/req_1",
      }),
    /untrusted host/i,
  );

  // Download URLs allow signed HTTPS CDNs and block SSRF targets
  assert.equal(assertSafeDownloadUrl("https://cdn.fal.media/files/out.mp4").protocol, "https:");
  for (const unsafe of [
    "http://cdn.fal.media/files/out.mp4",
    "https://localhost:4310/api/status",
    "https://127.0.0.1/secret",
    "https://10.0.0.5/internal",
    "https://172.20.0.1/internal",
    "https://192.168.1.50/router",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.100.100.100/tailscale",
    "https://[::1]/loopback",
    "https://[fd00::1]/ula",
    "https://nas.local/share.mp4",
  ]) {
    assert.throws(() => assertSafeDownloadUrl(unsafe), /Refused|Invalid/, `should block ${unsafe}`);
  }
});

test("3. streamResponseToFile streams cleanly and aborts + cleans up .part when body exceeds maxBytes", async () => {
  const okDest = path.join(TMP, "stream-ok.bin");
  const okBytes = await streamResponseToFile(new Response(Buffer.from("hello-renderhaus")), okDest, "openai", 1024);
  assert.equal(okBytes, 16);
  assert.equal(fs.readFileSync(okDest, "utf8"), "hello-renderhaus");
  assert.equal(fs.existsSync(`${okDest}.part`), false);

  const bigDest = path.join(TMP, "stream-overflow.bin");
  const chunkStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(64));
      controller.enqueue(new Uint8Array(64));
      controller.close();
    },
  });
  await assert.rejects(
    () => streamResponseToFile(new Response(chunkStream), bigDest, "openai", 80),
    /exceeded|exceeds/i,
  );
  assert.equal(fs.existsSync(bigDest), false);
  assert.equal(fs.existsSync(`${bigDest}.part`), false);
});

test("4. fileToDataUri and /api/inspect-clip reject secrets.json, studio.sqlite, non-media, and oversize inline files", async () => {
  getDb();
  assert.ok(fileToDataUri(IMG_FIXTURE).startsWith("data:image/png;base64,"));

  // Reject secrets.json and studio.sqlite
  assert.throws(() => fileToDataUri(paths.secrets), /Refused/);
  assert.throws(() => fileToDataUri(paths.db), /Refused/);

  // Reject non-media text file
  const txtFile = path.join(TMP, "notes.txt");
  fs.writeFileSync(txtFile, "not media");
  assert.throws(() => fileToDataUri(txtFile), /Refused/);

  // Reject oversize inline media
  assert.throws(() => assertSafeInlineMediaFile(IMG_FIXTURE, 10), /exceeds/);

  // /api/inspect-clip rejects secrets.json and studio.sqlite
  const secRes = await api("POST", "/api/inspect-clip", { path: paths.secrets });
  assert.equal(secRes.status, 400);
  const dbRes = await api("POST", "/api/inspect-clip", { path: paths.db });
  assert.equal(dbRes.status, 400);
});

test("5. HTTP responses include X-Content-Type-Options: nosniff and /files/* sets a sandbox CSP", async () => {
  const health = await api("GET", "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");

  const up = await svc.saveUpload("frame.png", fs.readFileSync(IMG_FIXTURE));
  const rel = path.relative(DATA, up.path).split(path.sep).join("/");
  const fileRes = await app.fetch(new Request(`http://127.0.0.1:4310/files/${rel}`, { headers: { host: "127.0.0.1:4310" } }));
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get("x-content-type-options"), "nosniff");
  assert.match(fileRes.headers.get("content-security-policy") ?? "", /sandbox/);
});

test("6. Batched listEpisodes() matches getEpisode() summaries across multiple shows and citation rules", () => {
  const cinema = createShow({ name: "Audit Cinema", format: "cinema" });
  const news = createShow({ name: "Audit News", format: "news" });

  const ep1 = desk.createEpisode("Scene One", null, 3, { show_id: cinema.id });
  const ep2 = desk.createEpisode("Nightly Brief", "2026-11-12", 2, { show_id: news.id });
  const s1 = desk.getEpisode(ep1.id)!.slots[0];
  desk.updateSlot(s1.id, { script: "Action hero enters frame." });

  const s2 = desk.getEpisode(ep2.id)!.slots[0];
  desk.updateSlot(s2.id, { script: "Breaking market headline." });

  const listed = desk.listEpisodes();
  for (const summary of listed) {
    const full = desk.getEpisode(summary.id)!;
    assert.equal(summary.title, full.title);
    assert.equal(summary.show_id, full.show_id);
    assert.equal(summary.show_name, full.show_name);
    assert.equal(summary.show_format, full.show_format);
    assert.equal(summary.require_citations, full.require_citations);
    assert.deepEqual(summary.progress, full.progress);
    assert.equal(summary.spent_usd, full.spent_usd);
    assert.equal(summary.reserved_usd, full.reserved_usd);
    assert.equal(summary.legacy_usd, full.legacy_usd);
  }

  const cinemaOnly = desk.listEpisodes({ show_id: cinema.id });
  assert.equal(cinemaOnly.length, 1);
  assert.equal(cinemaOnly[0].id, ep1.id);
});
