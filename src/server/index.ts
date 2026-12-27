import { serve } from "@hono/node-server";
import { app } from "./app.js";
import { getDb } from "../core/db.js";
import { ensureDirs } from "../core/paths.js";
import { log } from "../core/log.js";
import { startRunner, stopRunnerAndDrain } from "../core/runner.js";
import { recordServerBoot } from "../core/ops-health.js";

// Dashboard server: binds to 127.0.0.1 by default (or RENDERHAUS_BIND=0.0.0.0 inside Docker) and runs the shared job worker.
const PORT = Number(process.env.RENDERHAUS_PORT || process.env.H3_STUDIO_PORT || 4310);
const BIND_HOST = process.env.RENDERHAUS_BIND || process.env.H3_STUDIO_BIND || "127.0.0.1";

ensureDirs();
getDb();
recordServerBoot();
startRunner();
const server = serve({ fetch: app.fetch, port: PORT, hostname: BIND_HOST }, (info) => {
  log("info", "http", `RenderHaus dashboard on http://${BIND_HOST}:${info.port}`);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "http", `${signal}: stopping HTTP admission and draining jobs`);
  // Begin both operations immediately: requests already in progress may finish,
  // but the runner must not claim any more work while they do.
  const httpClosed = new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  const jobsDrained = stopRunnerAndDrain();
  void Promise.all([httpClosed, jobsDrained]).then(() => {
    log("info", "http", "HTTP connections and active jobs drained");
  }).catch((error: unknown) => {
    log("error", "http", `Shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
