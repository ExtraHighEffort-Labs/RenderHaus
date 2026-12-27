#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { check, remoteBackend } from "./backend.js";
import { registerTools, VERSION } from "./tools.js";

// RenderHaus MCP client for Claude Code machines on the tailnet (stdio).
//   node h3-studio-mcp.mjs --server https://studio.example.com           # MCP server for Claude Code
//   node h3-studio-mcp.mjs --server https://studio.example.com --check   # connectivity self-test
// Local files passed to tools are uploaded to the studio automatically. No API keys here:
// they live only in the studio's Settings.

const argv = process.argv.slice(2);
const at = argv.indexOf("--server");
const url = (at >= 0 ? argv[at + 1] : undefined) ?? process.env.RENDERHAUS_URL ?? process.env.H3_STUDIO_URL;
const tokenAt = argv.indexOf("--token");
const token = (tokenAt >= 0 ? argv[tokenAt + 1] : undefined) ?? process.env.RENDERHAUS_TOKEN ?? process.env.H3_STUDIO_TOKEN ?? null;

if (argv.includes("--version")) {
  process.stdout.write(`h3-studio-mcp ${VERSION}\n`);
  process.exit(0);
}
if (!url || !/^https?:\/\//.test(url)) {
  process.stderr.write("Usage: node h3-studio-mcp.mjs --server https://studio.example.com [--token rh_live_...] [--check] [--no-startup-check]\n");
  process.exit(2);
}

const backend = remoteBackend(url, { token });
if (argv.includes("--check")) {
  // Let the process end on its own: process.exit() while fetch's keep-alive socket is still
  // closing trips a libuv assertion on Windows.
  process.exitCode = await check(backend);
} else if (!argv.includes("--no-startup-check") && !(await startupCheck(backend.base, token))) {
  process.exitCode = 1;
} else {
  const server = new McpServer({ name: "h3-studio", title: "RenderHaus", version: VERSION });
  registerTools(server, backend);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`RenderHaus MCP client ${VERSION} → ${backend.base}\n`);
}

async function startupCheck(base: string, bearerToken: string | null): Promise<boolean> {
  let cause = "unknown error";
  let advice = "Check the studio address and connection.";
  const headers: Record<string, string> = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {};
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${base}/api/health`, { headers, signal: AbortSignal.timeout(8_000) });
      const health = res.status === 200 ? await res.json().catch((e: unknown) => {
        if (e instanceof SyntaxError) return null;
        throw e;
      }) as { name?: unknown } | null : null;
      if (res.status === 200 && health?.name === "h3-studio") return true;
      cause = res.status !== 200 ? `HTTP ${res.status}` : "invalid health identity";
      advice = "That address answers, but it isn't a RenderHaus studio.";
    } catch (e) {
      const error = e as Error & { cause?: { code?: string; message?: string } };
      cause = error.cause?.code ?? (error.name === "TimeoutError" ? "timeout" : error.message);
      if (cause === "ERR_TLS_CERT_ALTNAME_INVALID") {
        advice = "The name resolves outside the tailnet. Check Tailscale DNS (a split-DNS route for this name), or use the address shown in the studio's Settings → Claude Code.";
      } else if (cause === "ENOTFOUND" || cause === "EAI_AGAIN") {
        advice = 'This machine may not be on the tailnet, or "Use Tailscale DNS" is off.';
      } else if (cause === "ECONNREFUSED" || cause === "timeout") {
        advice = "The studio may be down or the tailnet disconnected.";
      } else {
        advice = "Check the studio address and connection.";
      }
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  process.stderr.write(`RenderHaus startup check failed for ${base}: ${cause}. ${advice} Use --no-startup-check to start offline.\n`);
  return false;
}
