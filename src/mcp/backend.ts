import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// Transport for the MCP tools. Both front doors speak the same HTTP API:
// - local:  in-process (the Hono app is called directly, same data dir as the dashboard)
// - remote: fetch over the tailnet to a remote studio, e.g. https://studio.example.com
// The tools never see an API key: keys live only in the studio's Settings store.

export type Backend = {
  mode: "local" | "remote";
  /** Base URL for human-facing links (dashboard + previews). */
  base: string;
  /** Raw HTTP call against the studio API. */
  raw(method: string, urlPath: string, init?: { body?: BodyInit; json?: unknown; headers?: Record<string, string> }): Promise<Response>;
  /** Turn a path on THIS machine into a path the studio can read (remote: uploads it). */
  prepareFile(localPath: string): Promise<string>;
};

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function request<T = any>(b: Backend, method: string, urlPath: string, json?: unknown): Promise<T> {
  const res = await b.raw(method, urlPath, json === undefined ? undefined : { json });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 300) };
  }
  if (!res.ok) {
    const msg = data.error ?? `${res.status} ${res.statusText}`;
    throw new ApiError(b.mode === "remote" && res.status === 412 ? `${msg} (${b.base}/settings)` : msg, res.status);
  }
  return data as T;
}

export async function download(b: Backend, urlPath: string, dest: string): Promise<number> {
  const res = await b.raw("GET", urlPath);
  if (!res.ok || !res.body) throw new ApiError(`Download failed: ${res.status}`, res.status);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(dest));
  return fs.statSync(dest).size;
}

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".m4v": "video/mp4", ".mkv": "video/x-matroska",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".flac": "audio/flac",
};

export function resolveLocal(p: string): string {
  const abs = path.resolve(process.cwd(), p);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`File not found on this machine: ${p}`);
  return abs;
}

export type RemoteBackendOptions = {
  /** Optional Bearer token (`rh_live_...` / `RENDERHAUS_TOKEN`) for RenderHaus Cloud or token-gated studios. */
  token?: string | null;
};

/** Remote backend: HTTPS to the studio (tailnet or RenderHaus Cloud); local files are uploaded on demand. */
export function remoteBackend(baseUrl: string, opts: RemoteBackendOptions = {}): Backend {
  const base = baseUrl.replace(/\/$/, "");
  const token = opts.token?.trim() || null;
  const uploaded = new Map<string, string>(); // abs path + size + mtime -> server path
  const b: Backend = {
    mode: "remote",
    base,
    async raw(method, urlPath, init = {}) {
      const headers: Record<string, string> = {
        "X-H3-Studio": "1",
        "X-H3-Source": "mcp",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {}),
      };
      let body = init.body;
      if (init.json !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(init.json);
      }
      try {
        return await fetch(base + urlPath, { method, headers, body, signal: AbortSignal.timeout(method === "GET" ? 120_000 : 600_000) });
      } catch (e) {
        const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
        const hint = token
          ? "Check the studio URL, network connection, and RENDERHAUS_TOKEN."
          : 'This machine must be on the tailnet with "Use Tailscale DNS" on.';
        throw new Error(`Can't reach RenderHaus at ${base} (${cause}). ${hint}`);
      }
    },
    async prepareFile(localPath) {
      const abs = resolveLocal(localPath);
      const st = fs.statSync(abs);
      const key = `${abs}|${st.size}|${st.mtimeMs}`;
      const hit = uploaded.get(key);
      if (hit) return hit;
      const type = MIME[path.extname(abs).toLowerCase()];
      if (!type) throw new Error(`Unsupported file type: ${path.basename(abs)}`);
      const form = new FormData();
      form.append("file", await fs.openAsBlob(abs, { type }), path.basename(abs));
      const res = await b.raw("POST", "/api/uploads", { body: form });
      const data = (await res.json().catch(() => ({}))) as { uploads?: { path: string }[]; error?: string };
      if (!res.ok || !data.uploads?.[0]) throw new ApiError(`Upload of ${path.basename(abs)} failed: ${data.error ?? res.status}`, res.status);
      uploaded.set(key, data.uploads[0].path);
      return data.uploads[0].path;
    },
  };
  return b;
}

/** `--check`: prove this machine can reach the studio, then exit. */
export async function check(b: Backend): Promise<number> {
  try {
    const health = await request<{ ok: boolean; name: string; version?: string; revision: string | null }>(b, "GET", "/api/health");
    const status = await request<{ keys: Record<string, { present: boolean; hint: string | null }>; ready: boolean }>(b, "GET", "/api/status");
    const k = (p: string) => (status.keys[p]?.present ? `connected (${status.keys[p].hint})` : "NOT connected — add it in Settings");
    process.stdout.write(
      [
        `RenderHaus reachable at ${b.base} (version ${health.version ?? "unknown"}, revision ${health.revision ?? "dev"})`,
        `MiniMax:    ${k("minimax")}`,
        `ElevenLabs: ${k("elevenlabs")}`,
        status.ready ? "Ready to generate." : `Generation is off until both keys are added at ${b.base}/settings`,
      ].join("\n") + "\n",
    );
    return 0;
  } catch (e) {
    process.stderr.write(`RenderHaus check failed: ${(e as Error).message}\n`);
    return 1;
  }
}
