#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { app } from "../server/app.js";
import { getDb } from "../core/db.js";
import { ensureDirs } from "../core/paths.js";
import { log } from "../core/log.js";
import { startRunner, stopRunnerAndDrain } from "../core/runner.js";
import { resolveLocal, type Backend } from "./backend.js";
import { registerTools, VERSION } from "./tools.js";
import { installLocalShutdown, ToolDrain, trackServerRequests } from "./shutdown.js";

// Local RenderHaus MCP server (stdio): same machine as the dashboard. It calls the studio's
// HTTP API in-process (same guards, same data dir, same secrets store) and runs the job
// worker, so jobs started here keep moving even if the dashboard isn't open.
// For the production studio on the tailnet use dist/mcp/remote.js (or the single-file
// client served at https://<studio>/mcp/h3-studio-mcp.mjs) instead.

const PORT = process.env.H3_STUDIO_PORT || "4310";
const ORIGIN = `http://127.0.0.1:${PORT}`;

const local: Backend = {
  mode: "local",
  base: ORIGIN,
  async raw(method, urlPath, init = {}) {
    const headers: Record<string, string> = { host: `127.0.0.1:${PORT}`, "X-H3-Studio": "1", "X-H3-Source": "mcp", ...(init.headers ?? {}) };
    let body = init.body;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    return app.fetch(new Request(ORIGIN + urlPath, { method, headers, body }));
  },
  async prepareFile(p) {
    return resolveLocal(p);
  },
};

ensureDirs();
getDb();
startRunner(1500, "mcp");
const server = new McpServer({ name: "h3-studio", title: "RenderHaus", version: VERSION });
const tools = new ToolDrain();
trackServerRequests(server, tools);
registerTools(server, local);
installLocalShutdown(server, tools, stopRunnerAndDrain);
await server.connect(new StdioServerTransport());
log("info", "mcp", "RenderHaus MCP server (local) ready on stdio");
