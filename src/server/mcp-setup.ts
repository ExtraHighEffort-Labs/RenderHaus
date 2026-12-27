import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../core/paths.js";
import { getRegisteredToolNames } from "../mcp/tools.js";

// How a Claude Code machine connects its MCP client to this studio.
// - Local install (dashboard on this computer): stdio server that reads the shared data dir.
// - Remote / Tailnet (RENDERHAUS_PUBLIC_URL or H3_STUDIO_PUBLIC_URL set, e.g. https://studio.example.com):
//   a single-file stdio client downloaded from the studio itself. It talks to the HTTP API over
//   the tailnet and uploads local files on the fly; keys never leave the server.

export const PUBLIC_URL = (process.env.RENDERHAUS_PUBLIC_URL ?? process.env.H3_STUDIO_PUBLIC_URL ?? "").replace(/\/$/, "");
export const CLIENT_FILE = path.join(ROOT, "dist", "mcp-client", "h3-studio-mcp.mjs");

export function revision(): string | null {
  try {
    return fs.readFileSync(path.join(ROOT, "REVISION"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export function setupPrompt(base: string): string {
  const tools = getRegisteredToolNames();
  return [
    "Set up the RenderHaus MCP server for Claude Code on this machine.",
    "",
    `RenderHaus runs at ${base} and is only reachable over my Tailscale tailnet. All provider API keys stay on that server — never ask me for keys and never put them in env vars or config files.`,
    "",
    "1. Check that Node.js 20 or newer is installed (`node -v`). If it isn't, stop and tell me.",
    `2. Check this machine can reach the studio: \`curl -fsS ${base}/api/health\` should return JSON with "name": "h3-studio". If it fails, tell me this device needs to be on the tailnet with "Use Tailscale DNS" on, and stop.`,
    `3. Create the folder ~/.h3-studio (on Windows: %USERPROFILE%\\.h3-studio) and download ${base}/mcp/h3-studio-mcp.mjs into it as h3-studio-mcp.mjs.`,
    `4. Run \`node <absolute path to h3-studio-mcp.mjs> --server ${base} --check\` and confirm it prints "RenderHaus reachable".`,
    `5. Register it for all my projects: \`claude mcp add h3-studio --scope user -- node "<absolute path to h3-studio-mcp.mjs>" --server ${base}\` (replace any existing h3-studio entry first with \`claude mcp remove h3-studio --scope user\`).`,
    `6. Run \`claude mcp list\` and confirm h3-studio shows as connected. The client checks the studio when it starts, so if it shows as failed, run the step 4 command again to see why.`,
    `7. Tell me it's done and that I need to start a new Claude Code session (or run /mcp) to load the tools. List the ${tools.length} tools it exposes: ${tools.join(", ")}.`,
  ].join("\n");
}

export function mcpConfig(requestBase: string) {
  const base = PUBLIC_URL || requestBase;
  const localEntry = path.join(ROOT, "dist", "mcp", "index.js").split(path.sep).join("/");
  if (PUBLIC_URL) {
    return {
      mode: "remote" as const,
      base,
      clientUrl: `${base}/mcp/h3-studio-mcp.mjs`,
      clientBuilt: fs.existsSync(CLIENT_FILE),
      // $HOME expands in bash, zsh and PowerShell alike; Claude Code stores the absolute path.
      cli: `claude mcp add h3-studio --scope user -- node "$HOME/.h3-studio/h3-studio-mcp.mjs" --server ${base}`,
      config: { mcpServers: { "h3-studio": { type: "stdio", command: "node", args: ["<your home folder>/.h3-studio/h3-studio-mcp.mjs", "--server", base] } } },
      prompt: setupPrompt(base),
    };
  }
  return {
    mode: "local" as const,
    base,
    clientUrl: `${base}/mcp/h3-studio-mcp.mjs`,
    clientBuilt: fs.existsSync(CLIENT_FILE),
    built: fs.existsSync(localEntry),
    cli: `claude mcp add h3-studio --scope user -- node "${localEntry}"`,
    config: { mcpServers: { "h3-studio": { type: "stdio", command: "node", args: [localEntry] } } },
    prompt: setupPrompt(base),
  };
}
