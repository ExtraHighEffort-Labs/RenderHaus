// Production runs the ops scripts through /opt/h3-studio, a symlink to the release folder. Node
// resolves the real path for import.meta.url, so each script must still recognise that it was
// invoked directly when started through a link (a junction on Windows needs no privileges).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

test("ops scripts run when started through a linked release folder", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "rh-entry-"));
  const link = path.join(temp, "current");
  fs.symlinkSync(path.resolve("scripts"), link, "junction");
  const posts: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/api/ops/health") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ checks: [{ id: "disk", status: "ok", message: "fine" }] }));
      return;
    }
    let body = ""; req.on("data", chunk => body += chunk);
    req.on("end", () => { posts.push(body); res.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const run = (script: string, args: string[], env: NodeJS.ProcessEnv) => new Promise<number | null>(resolve => {
    spawn(process.execPath, [path.join(link, script), ...args], { env: { ...process.env, ...env }, stdio: "ignore" }).on("close", resolve);
  });
  try {
    const state = path.join(temp, "state");
    assert.equal(await run("ops-check.mjs", [], { H3_STUDIO_PORT: String(port), H3_OPS_CHECK_STATE_DIR: state, ALERTMANAGER_URL: "" }), 0);
    assert.ok(fs.existsSync(path.join(state, "state.json")), "ops-check ran through the link");
    assert.equal(await run("alert-notify.mjs", ["--test"], { ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/alert` }), 0);
    assert.equal(posts.length, 1, "alert-notify ran through the link");
    assert.match(posts[0], /AlertDeliveryTest/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(link, { recursive: false, force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
