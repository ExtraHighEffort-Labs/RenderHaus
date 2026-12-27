// I09 mount contract (higgsfield build spec §§3.3, 5.1, 6, 10): the Settings → Budget & rates
// section renders the existing UnresolvedSubmissions component as THE reconcile + audited-zero
// flow. The dashboard has no React render rig, so this checks the couplings that can silently
// drift: every endpoint the mounted UI calls is registered on the real server, the reads are
// free/stable on a fresh isolated studio, and Settings holds exactly one unresolved list (the
// I09B read-only card is replaced, not duplicated). No network, no keys, no spend.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-settings-mount-"));
process.env.H3_STUDIO_DATA_DIR = path.join(TMP, "data");

globalThis.fetch = (async () => {
  throw new Error("network disabled in settings-mount tests");
}) as typeof fetch;

const { app } = await import("../src/server/app.js");

const ROUTES = new Set((app as unknown as { routes: { method: string; path: string }[] }).routes.map((r) => `${r.method} ${r.path}`));
const GET = (p: string) => app.fetch(new Request(`http://127.0.0.1:4310${p}`, { method: "GET", headers: { host: "127.0.0.1:4310" } }));

test("every endpoint the mounted UnresolvedSubmissions UI calls is registered on the server", () => {
  for (const route of ["GET /api/reconciliation/unresolved", "POST /api/jobs/:id/reconcile", "POST /api/jobs/:id/reconcile-zero"]) {
    assert.ok(ROUTES.has(route), `missing route ${route}`);
  }
});

test("GET /api/reconciliation/unresolved is a free read: empty on a fresh studio, identical across calls", async () => {
  const first = await GET("/api/reconciliation/unresolved");
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { jobs: [] });
  const second = await GET("/api/reconciliation/unresolved");
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { jobs: [] });
});

test("the spend endpoint the Settings budget guard refreshes after a reconcile/zero still answers", async () => {
  const res = await GET("/api/spend?analytics=0");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { budget: unknown; unresolved: unknown[] };
  assert.equal(typeof body.budget, "object");
  assert.ok(Array.isArray(body.unresolved));
});

test("Settings mounts UnresolvedSubmissions once, wired to the host page, with no leftover read-only list", () => {
  const settings = fs.readFileSync(new URL("../src/web/src/pages/Settings.tsx", import.meta.url), "utf8");
  const component = fs.readFileSync(new URL("../src/web/src/components/unresolved-submissions.tsx", import.meta.url), "utf8");

  assert.ok(settings.includes('from "../components/unresolved-submissions"'), "Settings imports the component");
  const mounts = settings.match(/<UnresolvedSubmissions/g) ?? [];
  assert.equal(mounts.length, 1, "exactly one mount, no duplicated list/screen");
  const mount = settings.slice(settings.indexOf("<UnresolvedSubmissions"));
  assert.match(mount, /onChanged=/, "host refresh hook wired");
  assert.match(mount, /onOpenJob=/, "existing job navigation wired");
  assert.ok(!settings.includes("Read-only list."), "the replaced I09B read-only card copy is gone");

  assert.ok(component.includes("/api/reconciliation/unresolved"), "component reads the registered list route");
  assert.ok(component.includes("/reconcile-zero"), "component posts audited zero closures");
  assert.ok(component.includes("/reconcile"), "component posts read-only verification");
});
