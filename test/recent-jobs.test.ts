// Focused contract for the shared internal recent-jobs helper (fetchRecentJobs) that keeps the
// Generate/Recast/Episode/TakeDrawer recent lists working under the server's 1..100 page cap.
// Real SQLite + real HTTP routes for the pagination/limit contracts (no live traffic), plus a
// mocked-fetch section for cursor-cycle/overlap bounds that the real server never produces.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3recent-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

const realFetch = globalThis.fetch;
let app: any;

// Every URL the web transport asks for, so tests can assert the actual internal client URLs.
const requested: string[] = [];

type SeedSpec = { id: string; lane: string; createdAt: number };

function seed(rows: SeedSpec[]): void {
  const db = (globalThis as any).__h3recentDb;
  const ins = db.prepare(
    `INSERT INTO jobs (id, provider, kind, lane, label, status, params, estimate, estimate_usd, source, created_at, updated_at)
     VALUES (?, 'minimax', 'h3_generate', ?, ?, 'canceled', '{}', '{}', 0, 'dashboard', ?, ?)`,
  );
  for (const r of rows) ins.run(r.id, r.lane, `row ${r.id}`, r.createdAt, r.createdAt);
}

before(async () => {
  const dbMod = await import("../src/core/db.js");
  (globalThis as any).__h3recentDb = dbMod.getDb();
  const appMod = await import("../src/server/app.js");
  app = appMod.app;
  // The web api() transport only ever sees relative dashboard paths; bridge them to the real
  // app so the helper exercises the same internal client URLs the shipped pages use.
  globalThis.fetch = ((input: any, init?: any) => {
    const url = String(input);
    requested.push(url);
    return app.fetch(new Request(`http://127.0.0.1:4310${url}`, { ...init, headers: { ...(init?.headers as any), host: "127.0.0.1:4310" } }));
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* Windows keeps the SQLite file mapped for the process lifetime */
  }
});

test("the API still rejects oversized pages with 400 (backend validation is untouched)", async () => {
  const { api, ApiError } = await import("../src/web/src/lib/api.js");
  await assert.rejects(api("/api/jobs?limit=200"), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 400);
    assert.match(error.message, /limit must be an integer from 1 to 100/);
    return true;
  });
});

test("helper fetches the recent 300 as three bounded server pages of <=100", async () => {
  const { fetchRecentJobs } = await import("../src/web/src/lib/recent-jobs.js");
  const rows: SeedSpec[] = [];
  for (let i = 0; i < 320; i++) rows.push({ id: `j${String(i).padStart(4, "0")}`, lane: i % 2 ? "recast" : "generate", createdAt: 1_700_000_000_000 + i * 1000 });
  seed(rows);

  requested.length = 0;
  const jobs = await fetchRecentJobs({}, 300);
  assert.equal(jobs.length, 300);
  assert.equal(requested.length, 3);
  const limits = requested.map((u) => Number(new URL(u, "http://x").searchParams.get("limit")));
  assert.deepEqual(limits, [100, 100, 100]);
  assert.ok(limits.every((n) => n >= 1 && n <= 100), "every request stays inside the server page cap");
  assert.ok(requested[1].includes("cursor=") && requested[2].includes("cursor="), "pages chain through the server cursor");
  const ids = jobs.map((j) => j.id);
  assert.equal(new Set(ids).size, 300, "no duplicate ids across pages");
  const sorted = [...ids].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  assert.deepEqual(ids, sorted, "stable newest-first order is preserved");
  assert.deepEqual(jobs.map((j) => j.id).slice(0, 3), ["j0319", "j0318", "j0317"]);
});

test("helper keeps the Generate/Recast lane filter on every page and fills 120 as 100+20", async () => {
  const { fetchRecentJobs } = await import("../src/web/src/lib/recent-jobs.js");
  requested.length = 0;
  const jobs = await fetchRecentJobs({ lane: "generate" }, 120);
  assert.equal(jobs.length, 120);
  assert.ok(jobs.every((j) => j.lane === "generate"), "the lane filter holds across cursor pages");
  assert.equal(requested.length, 2);
  assert.equal(requested[0], "/api/jobs?lane=generate&limit=100");
  assert.equal(requested[1], "/api/jobs?lane=generate&limit=20&cursor=" + new URL(requested[1], "http://x").searchParams.get("cursor"));
  assert.deepEqual(requested.map((u) => Number(new URL(u, "http://x").searchParams.get("limit"))), [100, 20]);
});

test("helper stops at the end of history instead of walking it", async () => {
  const { fetchRecentJobs } = await import("../src/web/src/lib/recent-jobs.js");
  const voiceRows: SeedSpec[] = [];
  for (let i = 0; i < 45; i++) voiceRows.push({ id: `v${String(i).padStart(4, "0")}`, lane: "voice", createdAt: 1_800_000_000_000 + i * 1000 });
  seed(voiceRows);

  requested.length = 0;
  const jobs = await fetchRecentJobs({ lane: "voice" }, 120);
  assert.equal(jobs.length, 45, "fewer rows than requested are all returned");
  assert.equal(requested.length, 1, "a last page without a next cursor ends the walk");
  assert.equal(requested[0], "/api/jobs?lane=voice&limit=100");
});

test("helper want bounds and web error shape are enforced client-side", async () => {
  const { fetchRecentJobs } = await import("../src/web/src/lib/recent-jobs.js");
  await assert.rejects(fetchRecentJobs({}, 0), /want must be an integer from 1 to 300/);
  await assert.rejects(fetchRecentJobs({}, 301), /want must be an integer from 1 to 300/);
});

// ---------------------------------------------------------------- mocked-fetch bounds (cycle/overlap)

type Page = { jobs: { id: string; lane?: string }[]; total: number; limit: number; next_cursor: string | null };

function withMockedPages(pagesFor: (url: URL) => Page): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input), "http://x");
    urls.push(String(input));
    return new Response(JSON.stringify(pagesFor(url)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return urls;
}

test("a repeating cursor terminates the walk instead of looping forever", async () => {
  const { fetchRecentJobs } = await import("../src/web/src/lib/recent-jobs.js");
  const row = (i: number) => ({ id: `c${i}` });
  const urls = withMockedPages(() => ({ jobs: [row(1)], total: 1000, limit: 100, next_cursor: "again" }));
  const jobs = await fetchRecentJobs({}, 300);
  assert.equal(jobs.length, 1, "the overlapping row is returned once");
  assert.equal(urls.length, 2, "the repeated cursor is detected and stops further requests");
});

test("overlapping rows across pages are deduped in stable order", async () => {
  const { fetchRecentJobs } = await import("../src/web/src/lib/recent-jobs.js");
  let call = 0;
  withMockedPages(() => {
    call++;
    if (call === 1) return { jobs: [{ id: "a" }, { id: "b" }], total: 3, limit: 2, next_cursor: "x" } as Page;
    return { jobs: [{ id: "b" }, { id: "c" }], total: 3, limit: 2, next_cursor: null } as Page;
  });
  const jobs = await fetchRecentJobs({}, 3);
  assert.deepEqual(jobs.map((j) => j.id), ["a", "b", "c"]);
});
