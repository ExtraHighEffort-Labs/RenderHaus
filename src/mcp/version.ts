import fs from "node:fs";
import { fileURLToPath } from "node:url";

// The bundled tailnet client has the release version baked in at build time
// (scripts/build-mcp-client.mjs); the local stdio server reads the package manifest
// two levels up from dist/mcp (or src/mcp under tsx).
declare const __RENDERHAUS_VERSION__: string | undefined;

function manifestVersion(): string {
  try {
    const version = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")).version;
    return typeof version === "string" && version ? version : "unknown";
  } catch {
    return "unknown";
  }
}

export const VERSION: string = typeof __RENDERHAUS_VERSION__ === "string" ? __RENDERHAUS_VERSION__ : manifestVersion();
