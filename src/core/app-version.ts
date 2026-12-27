import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./paths.js";

// The release version (e.g. 0.1.1a) comes from package.json, which every release ships;
// see src/shared/version.ts for how versions advance.
function manifestVersion(): string {
  try {
    const version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
    return typeof version === "string" && version ? version : "unknown";
  } catch {
    return "unknown";
  }
}

export const APP_VERSION = manifestVersion();
