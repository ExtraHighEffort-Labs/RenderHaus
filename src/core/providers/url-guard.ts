import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { kindOf } from "../media.js";
import { assertPathInsideWorkspace, paths } from "../paths.js";
import { PlanError } from "../h3plan.js";
import { ProviderError } from "./errors.js";
import type { ProviderId } from "../secrets.js";

const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024; // 512 MiB hard ceiling per media download
const MAX_INLINE_DATA_URI_BYTES = 50 * 1024 * 1024; // 50 MiB ceiling for base64 data URIs

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC6598 CGNAT / Tailscale
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrReservedIp(host: string): boolean {
  const clean = normalizeHost(host);
  const v = net.isIP(clean);
  if (v === 4) return isPrivateOrReservedIpv4(clean);
  if (v === 6) {
    if (clean === "::" || clean === "::1") return true;
    if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) return true; // fe80::/10
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // fc00::/7 unique local
    const v4Mapped = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4Mapped) return isPrivateOrReservedIpv4(v4Mapped[1]);
    return false;
  }
  return false;
}

function matchesHostSuffix(hostname: string, allowedHosts: readonly string[]): boolean {
  const host = normalizeHost(hostname);
  return allowedHosts.some((allowed) => {
    const target = allowed.toLowerCase().replace(/^\./, "");
    return host === target || host.endsWith(`.${target}`);
  });
}

/**
 * Validates a URL before attaching a provider API key header. Prevents a compromised or malformed
 * upstream payload (`status_url`, `polling_url`, `video.uri`) from exfiltrating credentials to an
 * off-origin or internal host.
 */
export function assertHttpsProviderUrl(
  provider: ProviderId,
  rawUrl: string,
  allowedHosts: readonly string[],
  label = "provider URL",
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderError(provider, 502, "invalid_provider_url", `Invalid ${label} returned by ${provider}.`, false);
  }
  if (parsed.protocol !== "https:") {
    throw new ProviderError(provider, 502, "insecure_provider_url", `Refused non-HTTPS ${label} for ${provider}.`, false);
  }
  if (parsed.username || parsed.password) {
    throw new ProviderError(provider, 502, "invalid_provider_url", `Refused credentialed ${label} for ${provider}.`, false);
  }
  if (isPrivateOrReservedIp(parsed.hostname) || !matchesHostSuffix(parsed.hostname, allowedHosts)) {
    throw new ProviderError(
      provider,
      502,
      "untrusted_provider_host",
      `Refused untrusted host "${parsed.hostname}" in ${label} for ${provider}.`,
      false,
    );
  }
  return parsed;
}

/**
 * Validates an unauthenticated signed CDN download URL so provider output URLs cannot target
 * plaintext HTTP, localhost, private LANs, Tailscale CGNAT, or cloud metadata endpoints.
 */
export function assertSafeDownloadUrl(rawUrl: string, provider: ProviderId = "minimax"): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderError(provider, 502, "invalid_download_url", "Invalid media download URL.", false);
  }
  if (parsed.protocol !== "https:") {
    throw new ProviderError(provider, 502, "insecure_download_url", "Refused non-HTTPS media download URL.", false);
  }
  if (parsed.username || parsed.password) {
    throw new ProviderError(provider, 502, "invalid_download_url", "Refused credentialed media download URL.", false);
  }
  const host = normalizeHost(parsed.hostname);
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isPrivateOrReservedIp(host)
  ) {
    throw new ProviderError(provider, 502, "unsafe_download_host", `Refused unsafe download host "${host}".`, false);
  }
  return parsed;
}

/**
 * Guards inline local file reads used for provider base64 data URIs so neither studio secrets/DB
 * nor non-media or oversize multi-hundred-MB files can be read into V8 heap.
 */
export function assertSafeInlineMediaFile(localPath: string, maxBytes = MAX_INLINE_DATA_URI_BYTES): fs.Stats {
  if (!localPath) {
    throw new PlanError("Inline media file not found.");
  }
  const safeCandidate = assertPathInsideWorkspace(localPath);
  if (!fs.existsSync(safeCandidate)) {
    throw new PlanError("Inline media file not found.");
  }
  const resolved = fs.realpathSync(safeCandidate);
  const secretsResolved = fs.existsSync(paths.secrets) ? fs.realpathSync(paths.secrets) : path.resolve(paths.secrets);
  const dbResolved = fs.existsSync(paths.db) ? fs.realpathSync(paths.db) : path.resolve(paths.db);
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const base = path.basename(resolved).toLowerCase();
  if (
    norm(resolved) === norm(secretsResolved) ||
    norm(resolved).startsWith(norm(dbResolved)) ||
    base === "secrets.json" ||
    base.startsWith(".env") ||
    !kindOf(resolved)
  ) {
    throw new PlanError("Refused to read non-media or sensitive file for inline upload.");
  }
  const st = fs.statSync(resolved);
  if (!st.isFile()) {
    throw new PlanError("Inline media path is not a regular file.");
  }
  if (st.size > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    throw new PlanError(`Inline media file exceeds the ${maxMb} MB limit.`);
  }
  return st;
}

/**
 * Streams a fetch Response body to `destPath + ".part"` with a strict byte ceiling, then renames
 * atomically to `destPath`. Prevents multi-hundred-MB MP4 downloads from buffering in V8 heap.
 */
export async function streamResponseToFile(
  res: Response,
  destPath: string,
  provider: ProviderId,
  maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
): Promise<number> {
  if (!res.body) {
    throw new ProviderError(provider, 502, "empty_download_body", `${provider} download returned an empty body.`, false);
  }
  const declaredLen = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new ProviderError(provider, 413, "download_too_large", `Media download exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`, false);
  }
  const tmp = `${destPath}.part`;
  let written = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      written += chunk.byteLength;
      if (written > maxBytes) {
        cb(new ProviderError(provider, 413, "download_too_large", `Media download exceeded ${Math.round(maxBytes / (1024 * 1024))} MB limit.`, false));
        return;
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body as any), limiter, fs.createWriteStream(tmp));
    fs.renameSync(tmp, destPath);
    return written;
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}
