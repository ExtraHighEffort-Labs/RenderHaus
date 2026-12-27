// Bundle the tailnet MCP client (src/mcp/remote.ts) into one dependency-free file that the
// studio serves at /mcp/h3-studio-mcp.mjs. Claude Code machines only need Node 20+.
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

await build({
  entryPoints: ["src/mcp/remote.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: "dist/mcp-client/h3-studio-mcp.mjs",
  legalComments: "none",
  // The client is a single downloaded file, so it carries the version of the studio that built it.
  define: { __RENDERHAUS_VERSION__: JSON.stringify(version) },
  // Some bundled dependencies still call require(); give ESM output a working one.
  banner: { js: "import { createRequire as __h3Require } from 'node:module'; const require = __h3Require(import.meta.url);" },
  logLevel: "warning",
});
console.log("built dist/mcp-client/h3-studio-mcp.mjs");
