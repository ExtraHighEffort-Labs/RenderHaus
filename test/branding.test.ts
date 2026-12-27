import { test } from "node:test";
import assert from "node:assert/strict";
import { setupPrompt, mcpConfig } from "../src/server/mcp-setup.js";

test("MCP setup uses RenderHaus copy while retaining existing connection identifiers", () => {
  const base = "https://example.test";
  const prompt = setupPrompt(base);
  assert.match(prompt, /Set up the RenderHaus MCP server/);
  assert.match(prompt, /RenderHaus reachable/);
  assert.match(prompt, /"name": "h3-studio"/);
  assert.match(prompt, /\/mcp\/h3-studio-mcp\.mjs/);
  assert.match(prompt, /claude mcp add h3-studio/);

  const config = mcpConfig(base);
  assert.equal(config.clientUrl, `${config.base}/mcp/h3-studio-mcp.mjs`);
  assert.ok(config.config.mcpServers["h3-studio"]);
});
