import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createMockProvider,
  classifyMockUrl,
  isInside,
  makeFixtureTempRoot,
  readLiveLease,
  UnmockedNetworkError,
  FIXTURE_HOSTS,
} from "../scripts/review-fixture.ts";

// Safety contract for the developer review fixture (I12A). These assertions cover the two
// properties that actually protect the owner's machine and production studio — the temp-only
// data dir and the closed network guard — not the fixture's seeding behaviour.

test("review fixture: the data dir is always a fresh directory inside os.tmpdir()", () => {
  const a = makeFixtureTempRoot();
  const b = makeFixtureTempRoot();
  try {
    assert.notEqual(a.root, b.root, "each boot gets its own temp root");
    for (const dirs of [a, b]) {
      const tmp = path.resolve(os.tmpdir());
      assert.ok(isInside(tmp, dirs.root), `${dirs.root} is inside ${tmp}`);
      assert.ok(isInside(dirs.root, dirs.dataDir), "data dir lives inside the temp root");
      assert.ok(isInside(dirs.root, dirs.cacheDir), "media cache lives inside the temp root");
      assert.ok(fs.existsSync(dirs.dataDir) && fs.existsSync(dirs.cacheDir));
      // Never the repository's real runtime data directory.
      assert.notEqual(path.resolve(dirs.dataDir), path.resolve(process.cwd(), "data"));
    }
  } finally {
    for (const dirs of [a, b]) fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test("review fixture: path containment refuses escapes", () => {
  const dirs = makeFixtureTempRoot();
  try {
    assert.equal(isInside(dirs.root, path.join(dirs.root, "data", "x")), true);
    assert.equal(isInside(dirs.root, path.join(dirs.root, "..", "outside")), false);
    assert.equal(isInside(dirs.root, path.resolve(dirs.root)), false, "the root itself is not 'inside'");
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test("review fixture: only mocked provider hosts are classified; look-alikes are not", () => {
  assert.equal(classifyMockUrl(`https://${FIXTURE_HOSTS.minimax}/v2/video_generation`), "minimax");
  assert.equal(classifyMockUrl(`https://${FIXTURE_HOSTS.elevenlabs}/v1/models`), "elevenlabs");
  assert.equal(classifyMockUrl(`https://${FIXTURE_HOSTS.cdn}/takes/abc.mp4`), "cdn");
  for (const rejected of [
    "https://studio.example.com/api/status",
    "https://api.openai.com/v1/models",
    "https://api.minimax.io.evil.example/v2/video_generation",
    "https://api.elevenlabs.io.evil.example/v1/models",
    "http://127.0.0.1:9999/api/health",
    "ftp://api.minimax.io/v2/video_generation",
    "not a url",
  ]) {
    assert.equal(classifyMockUrl(rejected), null, `${rejected} must not be treated as mocked`);
  }
});

test("review fixture: an unmocked outbound request throws and never falls back to the real fetch", async () => {
  const dirs = makeFixtureTempRoot();
  const original = globalThis.fetch;
  let fallbackCalls = 0;
  globalThis.fetch = (async () => {
    fallbackCalls++;
    throw new Error("real network must never be reached from the fixture");
  }) as typeof fetch;
  try {
    const mock = createMockProvider({ cacheDir: dirs.cacheDir });
    for (const url of ["https://studio.example.com/api/status", "https://api.openai.com/v1/chat/completions", "https://example.com/"]) {
      await assert.rejects(
        () => mock.fetch(url),
        (e: unknown) => e instanceof UnmockedNetworkError && /never falls back/.test((e as Error).message),
        `${url} must be refused`,
      );
    }
    assert.equal(fallbackCalls, 0, "the guard answered (refused) without touching the real fetch");
    assert.ok(!fs.existsSync(path.join(dirs.cacheDir, "takes", "x.mp4")), "no media was rendered for refused requests");
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test("review fixture: the lease view reports LIVE mock counters, not the startup snapshot", async () => {
  const dirs = makeFixtureTempRoot();
  try {
    const mock = createMockProvider({ cacheDir: dirs.cacheDir });
    // Exactly what the on-disk lease contains at boot: a frozen snapshot with zero counters.
    const startupLease = {
      fixture: "h3-studio-review-fixture",
      isolated: true,
      pid: 1,
      url: "http://127.0.0.1:1",
      modelMockCounters: { "minimax.create": 0 },
      network: { unmockedUrlPolicy: "throw", hosts: FIXTURE_HOSTS, mockCounters: { "minimax.create": 0 } },
      seeded: { characterId: "pr_fixture", spendUsd: 0 },
      stop: { how: "test" },
    };
    const leasePath = path.join(dirs.root, "lease.json");
    fs.writeFileSync(leasePath, JSON.stringify(startupLease, null, 2));
    // The endpoint body is built from the file on disk, not from memory.
    const view = () => readLiveLease(leasePath, { counters: mock.counters, calls: mock.log(), cachedMediaCount: mock.cachedMedia().length, at: Date.now() });

    assert.equal(view().modelMockCounters["minimax.create"] ?? 0, 0, "no provider traffic yet");

    const res = await mock.fetch(`https://${FIXTURE_HOSTS.minimax}/v2/video_generation`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer fixture-not-a-real-key" },
      body: JSON.stringify({ model: "MiniMax-H3", content: [{ type: "text", text: "synthetic line" }], resolution: "768P", duration: 6, ratio: "9:16" }),
    });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).task_id, "the mock create was answered");

    const after = view();
    assert.equal(after.modelMockCounters["minimax.create"], 1, "top-level counters follow the running process");
    assert.equal(after.network.mockCounters["minimax.create"], 1, "network counters follow the running process");
    assert.ok(after.mockCalls.totalRequests >= 1 && after.mockCalls.recent.some((c: { endpoint: string }) => c.endpoint === "/v2/video_generation"));
    assert.equal(after.readOnly, true);
    assert.equal(after.live, true);
    assert.ok(typeof after.countersUpdatedAt === "string" && after.countersUpdatedAt.length > 0);

    // The frozen boot snapshot is untouched and still readable, but clearly labelled as startup.
    assert.deepEqual(startupLease.modelMockCounters, { "minimax.create": 0 });
    assert.deepEqual(after.startupMockCounters, { "minimax.create": 0 });
    assert.equal(after.seeded.characterId, "pr_fixture", "the seed summary still identifies the boot data");
    assert.equal(after.stop.how, "test", "stop instructions survive the live view");

    // Read-only and key-free: no auth headers, no request bodies, no signed URLs.
    const text = JSON.stringify(after);
    assert.ok(!/authorization|bearer|xi-api-key|api[_-]?key|token=|signature=/i.test(text), "the lease view carries no credentials");
    assert.ok(!text.includes("synthetic line"), "request bodies never appear in the fact list");

    // A successful mock call must not open the door for anything else.
    await assert.rejects(
      () => mock.fetch("https://studio.example.com/api/status"),
      (e: unknown) => e instanceof UnmockedNetworkError,
      "unknown outbound still throws after a mock create",
    );
  } finally {
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
