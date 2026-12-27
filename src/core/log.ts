import fs from "node:fs";
import path from "node:path";
import { paths, ensureDirs } from "./paths.js";
import { allSecretValues } from "./secrets.js";

// Every string that leaves the process through a log line, a job record or an error
// message goes through redact(): saved key values and auth-header shapes are scrubbed.
const AUTH_PATTERNS: RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._\-:]{8,}/gi,
  /(Authorization["']?\s*[:=]\s*["']?Key\s+)[A-Za-z0-9._\-:]{8,}/gi,
  /(\bKey\s+)[A-Za-z0-9._\-]+:[A-Za-z0-9._\-]{6,}/g,
  /(xi-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-:]{8,}/gi,
  /(x-goog-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-:]{8,}/gi,
  /(x-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-:]{8,}/gi,
  /(api[_-]?key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-:]{8,}/gi,
  /([?&](?:api[_-]?)?key=)[A-Za-z0-9._\-:%]{8,}/gi,
  /\b(rh_(?:live|test)_)[A-Za-z0-9_\-]{8,}/g,
];

export function redact(input: unknown): string {
  let s = typeof input === "string" ? input : input instanceof Error ? input.message : JSON.stringify(input);
  if (s === undefined) return "";
  for (const secret of allSecretValues()) {
    if (secret.length >= 8) s = s.split(secret).join("[redacted]");
  }
  for (const re of AUTH_PATTERNS) s = s.replace(re, "$1[redacted]");
  return s;
}

type Level = "info" | "warn" | "error";

// stdout is reserved for the MCP stdio transport, so all logging goes to stderr + a file.
export function log(level: Level, scope: string, msg: unknown, extra?: unknown): void {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} [${scope}] ${redact(msg)}${extra === undefined ? "" : " " + redact(extra)}`;
  process.stderr.write(line + "\n");
  try {
    ensureDirs();
    fs.appendFileSync(path.join(paths.logs, "studio.log"), line + "\n");
  } catch {
    /* logging must never throw */
  }
}
