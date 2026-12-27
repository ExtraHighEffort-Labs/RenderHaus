import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { paths, ensureDirs } from "./paths.js";
import { getStudioContext } from "./studio-context.js";
import { isDryRunEnabled } from "./settings.js";
import {
  jobConnectionGeneration,
  newConnectionGeneration,
  ProviderConnectionChangedError,
  ProviderConnectionUnavailableError,
} from "./provider-connection.js";

// Local secrets store shared by the dashboard server and the MCP server.
// - One JSON file in the data dir, owner-only (0600 on POSIX; on Windows the file's ACL is
//   reset to the current user only via icacls, the Windows equivalent of 0600).
// - Re-read on every use, so a key saved in the dashboard is live in an already running
//   MCP server without a restart.
// - Nothing in this module returns a key to callers outside the provider clients; the
//   dashboard only ever sees `KeyStatus` (masked hint).

export type ProviderId = "minimax" | "elevenlabs" | "fal" | "openai" | "bfl" | "google" | "runway" | "kling" | "xai" | "luma";
export const CORE_PROVIDERS: ProviderId[] = ["minimax", "elevenlabs"];
/** Providers capable of rendering video or keyframe images (connecting any one unlocks the studio). */
export const MEDIA_PROVIDERS: ProviderId[] = ["minimax", "runway", "kling", "google", "xai", "luma", "openai", "bfl", "fal"];
export const PROVIDERS: ProviderId[] = ["minimax", "elevenlabs", "runway", "kling", "google", "xai", "luma", "openai", "bfl", "fal"];
export const PROVIDER_NAMES: Record<ProviderId, string> = {
  minimax: "MiniMax",
  elevenlabs: "ElevenLabs",
  runway: "Runway",
  kling: "Kling AI (Direct)",
  google: "Google Gemini / Veo",
  xai: "xAI Grok Imagine",
  luma: "Luma Labs",
  openai: "OpenAI GPT-Image",
  bfl: "Black Forest Labs",
  fal: "fal.ai",
};

type Stored = { key: string; savedAt: number };
/**
 * Opaque, non-secret identity of the account behind a saved key. Rotating it invalidates
 * every cached provider file ID from the previous account (§4.1/§9). It is never derived
 * from the key and carries no key material.
 */
type ConnectionState = { generation: string; rotatedAt: number };
type SecretsFile = Partial<Record<ProviderId, Stored>> & {
  __connections?: Partial<Record<ProviderId, ConnectionState>>;
};

export type ConnectionCapture = {
  /** The API key captured in the same atomic read as its generation. */
  key: string;
  /** Non-secret cache namespace for exactly that key. */
  generation: string;
};

export type KeyStatus = {
  present: boolean;
  hint: string | null; // e.g. "••••a1b2"
  savedAt: number | null;
  dryRun?: boolean;
};

export type StoreProtection = "posix-0600" | "windows-acl-owner-only" | "unprotected" | "no-file";

function read(): SecretsFile {
  try {
    return JSON.parse(fs.readFileSync(paths.secrets, "utf8")) as SecretsFile;
  } catch {
    return {};
  }
}

let lastProtection: StoreProtection = "no-file";

/** Principals named in a file's DACL, as `icacls` prints them (e.g. `NT AUTHORITY\\SYSTEM`). */
function aclPrincipals(file: string): string[] {
  const out = execFileSync("icacls", [file], { encoding: "utf8", windowsHide: true });
  return out
    .split(/\r?\n/)
    .filter((l) => l.includes(":("))
    .map((line) => {
      // The first ACE shares its line with the path, which may itself contain spaces.
      const at = line.toLowerCase().indexOf(file.toLowerCase());
      const body = (at >= 0 ? line.slice(at + file.length) : line).trim();
      return body.slice(0, body.indexOf(":(")).trim();
    })
    .filter(Boolean);
}

/**
 * Restrict a file to its owner: 0600 on POSIX; on Windows drop inherited ACEs, grant the current user
 * full control, then remove every other principal. `/inheritance:r` alone leaves EXPLICIT grants
 * (e.g. SYSTEM / Administrators that some hosts stamp on new files) in place.
 */
export function restrictToOwner(file: string): StoreProtection {
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o600);
    return "posix-0600";
  }
  try {
    const me = os.userInfo().username;
    const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${me}` : me;
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], { stdio: "ignore", windowsHide: true });
    for (const principal of aclPrincipals(file)) {
      if (principal.split("\\").pop()!.toLowerCase() === me.toLowerCase()) continue;
      execFileSync("icacls", [file, "/remove", principal], { stdio: "ignore", windowsHide: true });
    }
    const left = aclPrincipals(file);
    return left.length === 1 && left[0].toLowerCase().endsWith(me.toLowerCase()) ? "windows-acl-owner-only" : "unprotected";
  } catch {
    return "unprotected";
  }
}

const lockDown = restrictToOwner;

function write(data: SecretsFile): void {
  ensureDirs();
  const tmp = path.join(path.dirname(paths.secrets), `.secrets.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  lockDown(tmp);
  // On Windows a scanner can briefly hold a just-written file; retry the atomic swap.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, paths.secrets);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 8 || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60 * (i + 1));
    }
  }
  lastProtection = lockDown(paths.secrets);
}

export function maskKey(key: string): string {
  return `••••${key.slice(-4)}`;
}

function rotateConnectionIn(data: SecretsFile, provider: ProviderId, at: number): void {
  data.__connections = {
    ...(data.__connections ?? {}),
    [provider]: { generation: newConnectionGeneration(), rotatedAt: at },
  };
}

/**
 * Capture the saved key and its connection generation in ONE atomic read. Both live in the
 * same secrets file, so a key replacement can never be observed with the previous
 * generation (or vice versa). Returns null when no key is saved.
 *
 * Installs that predate connection generations simply have no `__connections` entry yet;
 * the first capture mints a fresh generation and re-reads the persisted file before
 * returning. Legacy upload-cache rows use the bare wire purpose and never match the
 * namespaced purpose derived from this generation.
 */
export function captureConnection(provider: ProviderId): ConnectionCapture | null {
  const ctx = getStudioContext();
  const broker = ctx?.credentialBroker;
  const userAllowed = broker?.allowUserKeys !== false;

  if (userAllowed) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const data = read();
      const key = data[provider]?.key;
      if (!key) break;
      const generation = data.__connections?.[provider]?.generation;
      if (generation) return { key, generation };
      rotateConnectionIn(data, provider, Date.now());
      write(data);
      // Loop: return the generation that actually won on disk, not a possibly-clobbered one.
    }
    if (read()[provider]?.key) {
      throw new Error("Could not initialise the provider connection generation.");
    }
  }

  if (broker && ctx) {
    return broker.capture(ctx.workspaceId, provider);
  }
  return null;
}

/** Current opaque generation, or null when none has been recorded yet. Never returns a key. */
export function currentConnectionGeneration(provider: ProviderId): string | null {
  const ctx = getStudioContext();
  const broker = ctx?.credentialBroker;
  if (broker?.allowUserKeys !== false) {
    const localGen = read().__connections?.[provider]?.generation;
    if (localGen && read()[provider]?.key) return localGen;
    if (!broker && localGen && !isDryRunEnabled()) return localGen;
  }
  if (broker && ctx) {
    return broker.capture(ctx.workspaceId, provider)?.generation ?? null;
  }
  if (!ctx && isDryRunEnabled()) return "dry-run-v1";
  return read().__connections?.[provider]?.generation ?? null;
}

/**
 * Enforce the connection identity persisted with a queued job immediately before a paid
 * send. Returns the saved generation so the provider call can bind its captured key to it.
 *
 * - Legacy job (no generation): fail closed without stamping an assumed generation.
 * - Key replaced/removed after admission: fail closed before the request.
 * - Read-only polling/downloading is unaffected because it does not call this.
 */
export function assertJobConnection(provider: ProviderId, params: unknown): string {
  const saved = jobConnectionGeneration(params);
  if (!saved) throw new ProviderConnectionUnavailableError(provider);
  if (currentConnectionGeneration(provider) !== saved) throw new ProviderConnectionChangedError(provider);
  return saved;
}

/** Provider clients only. Never pass the return value to logs, job records or HTTP responses. */
export function getKey(provider: ProviderId): string | null {
  const ctx = getStudioContext();
  const broker = ctx?.credentialBroker;
  if (broker?.allowUserKeys !== false) {
    const local = read()[provider]?.key;
    if (local) return local;
  }
  if (broker && ctx) {
    return broker.capture(ctx.workspaceId, provider)?.key ?? null;
  }
  return null;
}

export class ByokNotAllowedError extends Error {
  constructor(msg = "Provider API keys are managed by the RenderHaus Cloud operator; renders draw from your wallet at 1:1 provider cost.") {
    super(msg);
  }
}

export function setKey(provider: ProviderId, raw: string): KeyStatus {
  const ctx = getStudioContext();
  if (ctx?.credentialBroker && ctx.credentialBroker.allowUserKeys === false) {
    throw new ByokNotAllowedError();
  }
  const key = raw.trim();
  if (key.length < 16 || /\s/.test(key)) throw new Error("That doesn't look like an API key (too short or contains spaces).");
  const data = read();
  const at = Date.now();
  data[provider] = { key, savedAt: at };
  // A replacement must never reuse the previous account's cached upload IDs (§4.1/§9).
  // Rotated in the same atomic write as the key, so captureConnection can never observe a
  // new key with the old generation.
  rotateConnectionIn(data, provider, at);
  write(data);
  return keyStatus(provider);
}

export function deleteKey(provider: ProviderId): void {
  const ctx = getStudioContext();
  if (ctx?.credentialBroker && ctx.credentialBroker.allowUserKeys === false) {
    throw new ByokNotAllowedError();
  }
  const data = read();
  delete data[provider];
  // Removal also invalidates the cache namespace; re-adding a key rotates again.
  rotateConnectionIn(data, provider, Date.now());
  write(data);
}

export function keyStatus(provider: ProviderId): KeyStatus {
  const ctx = getStudioContext();
  const broker = ctx?.credentialBroker;
  if (broker?.allowUserKeys !== false) {
    const s = read()[provider];
    if (s) return { present: true, hint: maskKey(s.key), savedAt: s.savedAt };
  }
  if (broker && ctx) {
    const brokerStatus = broker.status(ctx.workspaceId, provider);
    if (brokerStatus) return brokerStatus;
  }
  if (!ctx && isDryRunEnabled()) {
    return { present: true, hint: "Dry-Run ($0)", savedAt: null, dryRun: true };
  }
  return { present: false, hint: null, savedAt: null };
}

export function allKeyStatus(): Record<ProviderId, KeyStatus> {
  return {
    minimax: keyStatus("minimax"),
    elevenlabs: keyStatus("elevenlabs"),
    runway: keyStatus("runway"),
    kling: keyStatus("kling"),
    google: keyStatus("google"),
    xai: keyStatus("xai"),
    luma: keyStatus("luma"),
    openai: keyStatus("openai"),
    bfl: keyStatus("bfl"),
    fal: keyStatus("fal"),
  };
}

export function storeProtection(): StoreProtection {
  if (!fs.existsSync(paths.secrets)) return "no-file";
  if (process.platform !== "win32") {
    return (fs.statSync(paths.secrets).mode & 0o077) === 0 ? "posix-0600" : "unprotected";
  }
  if (lastProtection !== "no-file") return lastProtection;
  try {
    const out = execFileSync("icacls", [paths.secrets], { encoding: "utf8", windowsHide: true });
    const aces = out.split(/\r?\n/).filter((l) => l.includes(":("));
    return aces.length === 1 && aces[0].includes(os.userInfo().username) ? "windows-acl-owner-only" : "unprotected";
  } catch {
    return "unprotected";
  }
}

/** Every saved key value, for the redactor. Connection generations are not secrets. */
export function allSecretValues(): string[] {
  const data = read();
  const out: string[] = [];
  const pushSecret = (k?: string) => {
    if (!k) return;
    if (!out.includes(k)) out.push(k);
    // Composite credentials (e.g. Kling ak:sk or fal key_id:secret) also redact individual halves.
    if (k.includes(":")) {
      for (const part of k.split(":")) {
        if (part.length >= 8 && !out.includes(part)) out.push(part);
      }
    }
  };
  for (const p of PROVIDERS) pushSecret(data[p]?.key);
  const ctx = getStudioContext();
  if (ctx?.credentialBroker) {
    for (const p of PROVIDERS) {
      pushSecret(ctx.credentialBroker.capture(ctx.workspaceId, p)?.key);
    }
  }
  return out;
}

export class MissingKeyError extends Error {
  constructor(public provider: ProviderId) {
    super(
      getStudioContext()?.credentialBroker?.allowUserKeys === false
        ? `${PROVIDER_NAMES[provider] ?? provider} is not available on RenderHaus Cloud right now.`
        : `No ${PROVIDER_NAMES[provider] ?? provider} API key saved — add keys in the RenderHaus dashboard Settings.`,
    );
  }
}

export function requireKey(provider: ProviderId): string {
  const k = getKey(provider);
  if (!k) throw new MissingKeyError(provider);
  return k;
}
