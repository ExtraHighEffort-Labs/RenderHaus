// Focused help-text regression: the setup prompt advertises the final v1 tool set, and the
// voice/regeneration descriptions keep the corrected accounting and fallback wording.
// Source-only: no server, provider, key or network access.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getRegisteredToolNames } from "../src/mcp/tools.js";
import { setupPrompt } from "../src/server/mcp-setup.js";

const FINAL_TOOLS = getRegisteredToolNames();

test("setup prompt lists the registered MCP tools once each", () => {
  const prompt = setupPrompt("https://h3.example");
  for (const name of FINAL_TOOLS) {
    const matches = prompt.match(new RegExp(`\\b${name}\\b`, "g")) ?? [];
    assert.equal(matches.length, 1, `${name} should be advertised exactly once`);
  }
  assert.ok(prompt.includes(`List the ${FINAL_TOOLS.length} tools it exposes`));
});

test("MCP help keeps the captured-list voice basis and explicit regeneration fallback", () => {
  const source = fs.readFileSync(path.resolve("src/mcp/tools.ts"), "utf8");
  assert.match(source, /captured model-specific ElevenLabs list price/i);
  assert.match(source, /raw Unicode input characters/i);
  assert.match(source, /optional separate effective-plan estimate/i);
  assert.match(source, /never converted to dollars/i);
  assert.match(source, /definite whitelist refusal or expired-source refusal/i);
  assert.match(source, /base_video is excluded/i);
  assert.match(source, /first five per task/i);
  assert.match(source, /Auth, balance, network and ambiguous server errors never trigger fallback/i);
});


test("MCP recast help advertises locked look selections and the shared image limit", () => {
  const source = fs.readFileSync(path.resolve("src/mcp/tools.ts"), "utf8");
  assert.match(source, /character_id: z.string\(\)/);
  assert.match(source, /look_revision_id: z.string\(\)/);
  assert.match(source, /image_indices: z.array/);
  assert.match(source, /four images total/i);
});

test("README tool table and count match the registry", () => {
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  const section = readme.split("The tool set is ")[1];
  assert.ok(section);
  assert.match(section, new RegExp(`^${FINAL_TOOLS.length} tools:`));
  const table = section.split("\n\n")[1];
  const names = table.split("\n").flatMap((row) => [...(row.split("|")[1] ?? "").matchAll(/`([a-z][a-z0-9_]*)`/g)].map((m) => m[1]));
  assert.deepEqual(names.sort(), [...FINAL_TOOLS].sort());
});
