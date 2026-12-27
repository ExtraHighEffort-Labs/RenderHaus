import fs from "node:fs";
import path from "node:path";
import { getDb } from "../db.js";
import { mimeOf, sha256File } from "../media.js";
import type { ConnectionOptions } from "../provider-connection.js";
import { ProviderConnectionChangedError, uploadCachePurpose, WIRE_UPLOAD_PURPOSE } from "../provider-connection.js";
import { captureConnection, currentConnectionGeneration, MissingKeyError, requireKey } from "../secrets.js";
import { ProviderError, withReadRetry, withRetry } from "./errors.js";
import { assertSafeDownloadUrl, streamResponseToFile } from "./url-guard.js";
import { uploadLimiter, downloadLimiter, countThrottle } from "../workload.js";

// MiniMax client for the base MiniMax-H3 video model only, built against
// platform.minimax.io docs (see docs/providers/minimax.md):
//   POST /v2/video_generation            create task (content[] with roles)
//   GET  /v2/query/video_generation/{id} poll (queued|running|succeeded|failed|cancelled)
//   GET  /v2/query/video_generation      list (used as the key check; no balance API exists)
//   POST /v2/video_regeneration          768P -> 2K
//   POST /v1/files/upload                purpose=video_generation_input -> mm_file://{file_id}

export const H3_MODEL = "MiniMax-H3";
const BASE = "https://api.minimax.io";
// Uploaded generation inputs are valid for 7 days; re-upload after 6 to stay clear of expiry.
const UPLOAD_TTL_MS = 6 * 24 * 3600 * 1000;

/**
 * §4.1: the documented 64 MB JSON request cap, applied to the exact serialized UTF-8 body
 * (not to the sum of local file sizes — data URIs expand ~4/3). The spec directs a
 * conservative decimal limit for MB boundaries, so 64 MB means 64,000,000 bytes inclusive.
 * A body of exactly this many bytes is permitted; the first byte over is rejected locally.
 */
export const MAX_ENCODED_REQUEST_BYTES = 64_000_000;

/**
 * Local pre-submit guard: the encoded body exceeded the provider cap. Distinct from a
 * provider error, so recovery classifies it as a definitive rejection — no request was
 * sent and nothing was billed. The message carries sizes only, never media bytes or keys.
 */
export class RequestBodyTooLargeError extends Error {
  constructor(public readonly encodedBytes: number) {
    super(
      `Encoded request body is ${encodedBytes.toLocaleString("en-US")} bytes; MiniMax caps the JSON request body at ${MAX_ENCODED_REQUEST_BYTES.toLocaleString("en-US")} bytes (64 MB). Use smaller reference media — nothing was submitted and no inputs were modified.`,
    );
    this.name = "RequestBodyTooLargeError";
  }
}

export type H3Role = "first_frame" | "last_frame" | "reference_image" | "reference_video" | "reference_audio" | "base_video";
export type H3ContentItem =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string }; role?: H3Role }
  | { type: "video_url"; video_url: { url: string }; role: H3Role }
  | { type: "audio_url"; audio_url: { url: string }; role: H3Role };

export type H3CreateBody = {
  model: typeof H3_MODEL;
  content: H3ContentItem[];
  resolution: "768P" | "2K";
  duration: number; // integer 4..15
  ratio?: string; // adaptive | 21:9 | 16:9 | 4:3 | 1:1 | 3:4 | 9:16
};

export type H3Usage = {
  total_seconds?: number;
  input_seconds?: number;
  output_seconds?: number;
  input_image_count?: number;
  input_audio_seconds?: number;
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
};

export type H3Task = {
  id: string;
  model: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  error?: { code: string; message: string };
  created_at?: number;
  updated_at?: number;
  content?: { url?: string; prompt?: string };
  resolution?: string;
  duration?: number;
  usage?: H3Usage;
  ratio?: string;
  task_type?: string;
  modality?: string;
};

async function call(pathname: string, init: RequestInit & { key?: string } = {}): Promise<{ text: string; json: any }> {
  const key = init.key ?? requireKey("minimax");
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${key}`);
  if (init.body && !(init.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const res = await fetch(BASE + pathname, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(120_000) });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  // H3 endpoints: {type:"error", error:{type,message,http_code}}; file endpoints: base_resp{status_code,status_msg}.
  if (!res.ok || json?.type === "error") {
    const errType = json?.error?.type ?? `http_${res.status}`;
    const msg = json?.error?.message ?? json?.base_resp?.status_msg ?? (text.slice(0, 300) || res.statusText);
    if (res.status === 429) {
      const type = pathname.startsWith("/v1/files/") ? "upload" :
        init.method === "POST" ? "create" : init.method === "DELETE" ? "cancel" : "task";
      countThrottle("minimax", type);
    }
    throw new ProviderError("minimax", res.status, errType, `MiniMax ${res.status} ${errType}: ${msg}`, res.status === 429 || res.status >= 500, res.headers.get("retry-after"));
  }
  const sc = json?.base_resp?.status_code;
  if (sc !== undefined && sc !== 0) {
    if (sc === 1002 && (!init.method || init.method === "GET")) countThrottle("minimax", "task");
    const retryable = [1000, 1001, 1002, 1024, 1033, 1039, 1041, 2045].includes(sc);
    throw new ProviderError("minimax", res.status, String(sc), `MiniMax error ${sc}: ${json.base_resp.status_msg}`, retryable);
  }
  return { text, json };
}

/** Key check. MiniMax exposes no balance/quota endpoint; listing recent tasks validates auth. */
export async function testKey(key: string): Promise<{ recentTasks: number; lastTask: H3Task | null }> {
  const { json } = await withReadRetry(() => call(`/v2/query/video_generation?page_num=1&page_size=1`, { key }), 2);
  return { recentTasks: Number(json?.total ?? 0), lastTask: json?.items?.[0] ?? null };
}

/**
 * Upload a local file with purpose video_generation_input and return an mm_file:// reference.
 * Cached by content hash AND connection generation, so the same cast photo isn't uploaded per
 * take but a replaced Settings key can never reuse another account's file ID (§4.1/§9).
 *
 * The key and generation are captured together before the cache lookup. A delayed response
 * from a superseded connection is refused before it can publish a cache row, so it can never
 * be reused by the new account and is never handed to a create call.
 */
export async function uploadLocal(localPath: string, opts: ConnectionOptions = {}): Promise<string> {
  const sha = sha256File(localPath);
  const connection = captureConnection("minimax");
  if (!connection) throw new MissingKeyError("minimax");
  if (opts.expectedGeneration && connection.generation !== opts.expectedGeneration) {
    throw new ProviderConnectionChangedError("minimax");
  }
  const purpose = uploadCachePurpose(connection.generation);
  const db = getDb();
  const cached = db
    .prepare("SELECT file_id, uploaded_at FROM provider_files WHERE sha256 = ? AND provider = 'minimax' AND purpose = ?")
    .get(sha, purpose) as { file_id: string; uploaded_at: number } | undefined;
  if (cached && Date.now() - cached.uploaded_at < UPLOAD_TTL_MS) {
    assertConnectionCurrent(connection.generation);
    return `mm_file://${cached.file_id}`;
  }

  const { text } = await uploadLimiter.run(() => withRetry(async () => {
    const form = new FormData();
    // The wire purpose stays exactly the documented value; the generation only namespaces
    // the local cache row.
    form.set("purpose", WIRE_UPLOAD_PURPOSE);
    const buf = fs.readFileSync(localPath);
    form.set("file", new Blob([buf], { type: mimeOf(localPath) }), path.basename(localPath));
    return call("/v1/files/upload", { method: "POST", body: form, key: connection.key, signal: AbortSignal.timeout(300_000) });
  }), { timeoutMs: 300_000 });
  // file_id is documented as int64: read it from the raw text so large ids keep full precision.
  const m = /"file_id"\s*:\s*"?(\d+)"?/.exec(text);
  if (!m) throw new ProviderError("minimax", 200, "no_file_id", "MiniMax upload returned no file_id", false);
  // Fail closed when the connection changed while the upload was in flight: publishing this
  // row under the new generation would hand the new account an old account's file ID.
  assertConnectionCurrent(connection.generation);
  db.prepare(
    `INSERT INTO provider_files (sha256, provider, purpose, file_id, meta, uploaded_at) VALUES (?, 'minimax', ?, ?, ?, ?)
     ON CONFLICT(sha256, provider, purpose) DO UPDATE SET file_id = excluded.file_id, meta = excluded.meta, uploaded_at = excluded.uploaded_at`,
  ).run(
    sha,
    purpose,
    m[1],
    JSON.stringify({ name: path.basename(localPath), connectionGeneration: connection.generation }),
    Date.now(),
  );
  return `mm_file://${m[1]}`;
}

function assertConnectionCurrent(generation: string): void {
  if (currentConnectionGeneration("minimax") !== generation) throw new ProviderConnectionChangedError("minimax");
}

/** True when the cached upload id belongs to the currently captured connection generation. */
function isUploadOwnedByConnection(fileId: string, generation: string): boolean {
  return !!getDb()
    .prepare("SELECT 1 AS ok FROM provider_files WHERE provider = 'minimax' AND purpose = ? AND file_id = ? LIMIT 1")
    .get(uploadCachePurpose(generation), fileId);
}

const MM_FILE_URL = /^mm_file:\/\/(.+)$/;

function collectMmFileIds(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    const m = MM_FILE_URL.exec(value);
    if (m) out.add(m[1]);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectMmFileIds(v, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectMmFileIds(v, out);
  }
}

/**
 * §9 cross-call guard: every mm_file:// reference in a create/regeneration body must have
 * been uploaded/cached under the connection that is about to send it. A key replacement
 * between preparation and dispatch therefore fails closed before the paid request rather
 * than sending stale file IDs to a different account. Inline data: URLs are untouched (they
 * carry bytes, not account-owned IDs) and are counted by the encoded-body cap.
 */
function assertUploadsBelongToConnection(body: unknown, generation: string): void {
  const ids = new Set<string>();
  collectMmFileIds(body, ids);
  for (const id of ids) {
    if (!isUploadOwnedByConnection(id, generation)) throw new ProviderConnectionChangedError("minimax");
  }
}

/** Exact serialized UTF-8 JSON body size, guarded before any provider network call. */
function encodeRequestBody(body: unknown): string {
  const encoded = JSON.stringify(body);
  if (typeof encoded !== "string") throw new ProviderError("minimax", 200, "unserializable_body", "MiniMax request body could not be serialized.", false);
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > MAX_ENCODED_REQUEST_BYTES) throw new RequestBodyTooLargeError(bytes);
  return encoded;
}

/** Inline alternative to the file API (documented: data:<mime>;base64,...). Body cap is 64 MB. */
export function dataUri(localPath: string): string {
  return `data:${mimeOf(localPath)};base64,${fs.readFileSync(localPath).toString("base64")}`;
}

// MiniMax does not document that 429 guarantees non-acceptance; never resend a create.
// https://platform.minimax.io/docs/guides/rate-limits
async function createOnce(pathname: string, body: unknown, opts: ConnectionOptions = {}): Promise<string> {
  // Both guards run before the first network attempt: exact encoded size first (local,
  // independent of any account), then connection/upload ownership.
  const encoded = encodeRequestBody(body);
  const connection = captureConnection("minimax");
  if (!connection) throw new MissingKeyError("minimax");
  if (opts.expectedGeneration && connection.generation !== opts.expectedGeneration) {
    throw new ProviderConnectionChangedError("minimax");
  }
  assertUploadsBelongToConnection(body, connection.generation);
  assertConnectionCurrent(connection.generation);
  const { json } = await call(pathname, { method: "POST", body: encoded, key: connection.key });
  if (!json?.task_id) throw new ProviderError("minimax", 200, "no_task_id", "MiniMax returned no task_id", false);
  return String(json.task_id);
}

export function createVideoTask(body: H3CreateBody, opts: ConnectionOptions = {}): Promise<string> {
  if (body.model !== H3_MODEL) throw new Error("Only the base MiniMax-H3 model is supported.");
  return createOnce("/v2/video_generation", body, opts);
}

export type RegenBody =
  | { model: typeof H3_MODEL; source_task_id: string; resolution: "2K" }
  | { model: typeof H3_MODEL; content: H3ContentItem[]; resolution: "2K" };

export function createRegeneration(body: RegenBody, opts: ConnectionOptions = {}): Promise<string> {
  // §4.3: the source-task and content variants are mutually exclusive. This is a local
  // precondition, so a caller that accidentally sets both never reaches the provider.
  const hasSource = Object.prototype.hasOwnProperty.call(body, "source_task_id");
  const hasContent = Object.prototype.hasOwnProperty.call(body, "content");
  if (hasSource === hasContent) {
    return Promise.reject(new Error("MiniMax regeneration takes exactly one of source_task_id or content; both/neither is never sent."));
  }
  return createOnce("/v2/video_regeneration", body, opts);
}

/**
 * Read-only task query (docs: GET /v2/query/video_generation/{task_id}, last 7 days only).
 * Reconciliation uses a single bounded request; the runner keeps the existing 3-attempt
 * transient retry policy.
 */
export async function queryTask(taskId: string, opts: { attempts?: number } = {}): Promise<H3Task> {
  const { json } = await withReadRetry(() => call(`/v2/query/video_generation/${encodeURIComponent(taskId)}`), opts.attempts ?? 3);
  return json.task as H3Task;
}

export async function cancelTask(taskId: string): Promise<{ action: string; status: string }> {
  const { json } = await call(`/v2/video_generation/${encodeURIComponent(taskId)}`, { method: "DELETE" });
  return json;
}

export const IMAGE_MODEL = "image-01";

export type MiniMaxImageCreateBody = {
  model?: string;
  prompt: string;
  aspect_ratio?: string;
  n?: number;
  subject_reference?: { type: "character"; image_file: string }[];
};

export async function generateImages(
  body: MiniMaxImageCreateBody,
  opts: ConnectionOptions = {},
): Promise<{ id: string; imageUrls: string[]; successCount: number }> {
  const connection = captureConnection("minimax");
  if (!connection) throw new MissingKeyError("minimax");
  if (opts.expectedGeneration && connection.generation !== opts.expectedGeneration) {
    throw new ProviderConnectionChangedError("minimax");
  }
  const payload: Record<string, unknown> = {
    model: body.model ?? IMAGE_MODEL,
    prompt: body.prompt,
    aspect_ratio: body.aspect_ratio ?? "16:9",
    n: body.n ?? 1,
    response_format: "url",
    prompt_optimizer: false,
  };
  if (body.subject_reference?.length) {
    payload.subject_reference = body.subject_reference;
  }
  const encoded = encodeRequestBody(payload);
  assertConnectionCurrent(connection.generation);
  const { json } = await call("/v1/image_generation", { method: "POST", body: encoded, key: connection.key });
  const urls: string[] = Array.isArray(json?.data?.image_urls) ? json.data.image_urls : [];
  if (!urls.length) {
    throw new ProviderError("minimax", 200, "no_images", "MiniMax image_generation returned no image_urls", false);
  }
  return {
    id: String(json?.id ?? `img_${Date.now()}`),
    imageUrls: urls,
    successCount: Number(json?.metadata?.success_count ?? urls.length),
  };
}

/** Output URLs are time-limited signed links: download immediately, no auth header. */
export async function downloadTo(url: string, dest: string): Promise<number> {
  const safeUrl = assertSafeDownloadUrl(url, "minimax").toString();
  return downloadLimiter.run(async () => {
    const res = await withReadRetry(async () => {
      const r = await fetch(safeUrl, { signal: AbortSignal.timeout(300_000) });
      if (r.status === 429) countThrottle("minimax", "download");
      if (!r.ok || !r.body) throw new ProviderError("minimax", r.status, "download_failed", `Download failed: HTTP ${r.status}`, r.status === 429 || r.status >= 500, r.headers.get("retry-after"));
      return r;
    });
    return streamResponseToFile(res, dest, "minimax");
  }, { timeoutMs: 300_000 });
}

export async function submitHailuoVideo(input: {
  model: string;
  prompt: string;
  seconds: number;
  resolution?: string | null;
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  expectedGeneration?: string;
}): Promise<{ taskId: string }> {
  const connection = captureConnection("minimax");
  if (!connection) throw new MissingKeyError("minimax");
  if (input.expectedGeneration && connection.generation !== input.expectedGeneration) {
    throw new ProviderConnectionChangedError("minimax");
  }
  const duration = input.seconds >= 8 ? 10 : 6;
  const resolution = input.resolution === "1080P" && duration === 6 ? "1080P" : "768P";
  const payload: Record<string, unknown> = {
    model: input.model || "MiniMax-Hailuo-2.3",
    prompt: input.prompt,
    duration,
    resolution,
  };
  if (input.firstFramePath && fs.existsSync(input.firstFramePath)) {
    const bytes = fs.readFileSync(input.firstFramePath);
    payload.first_frame_image = `data:${mimeOf(input.firstFramePath)};base64,${bytes.toString("base64")}`;
  }
  if (input.lastFramePath && fs.existsSync(input.lastFramePath)) {
    const bytes = fs.readFileSync(input.lastFramePath);
    payload.last_frame_image = `data:${mimeOf(input.lastFramePath)};base64,${bytes.toString("base64")}`;
  }
  const encoded = encodeRequestBody(payload);
  assertConnectionCurrent(connection.generation);
  const { json } = await call("/v1/video_generation", { method: "POST", body: encoded, key: connection.key });
  const taskId = json?.task_id ?? json?.id;
  if (!taskId) throw new ProviderError("minimax", 502, "missing_task_id", "MiniMax Hailuo returned no task_id.", false);
  return { taskId: String(taskId) };
}

export async function pollHailuoVideo(taskId: string): Promise<{
  status: "processing" | "succeeded" | "failed";
  videoUrl?: string;
  error?: string;
}> {
  const { json } = await withReadRetry(() => call(`/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`));
  const st = String(json?.status ?? "").toLowerCase();
  if (st === "preparing" || st === "queueing" || st === "queued" || st === "processing" || st === "running") {
    return { status: "processing" };
  }
  if (st === "success" || st === "succeeded") {
    const fileId = json?.file_id;
    if (fileId) {
      const { json: fileJson } = await withReadRetry(() => call(`/v1/files/retrieve?file_id=${encodeURIComponent(String(fileId))}`));
      const dlUrl = fileJson?.file?.download_url ?? fileJson?.download_url;
      if (typeof dlUrl === "string" && dlUrl.trim()) {
        return { status: "succeeded", videoUrl: dlUrl.trim() };
      }
    }
    if (typeof json?.video_url === "string" && json.video_url.trim()) {
      return { status: "succeeded", videoUrl: json.video_url.trim() };
    }
    return { status: "failed", error: "MiniMax Hailuo task succeeded without a download URL." };
  }
  return {
    status: "failed",
    error: String(json?.base_resp?.status_msg ?? `MiniMax Hailuo status: ${st || "failed"}`),
  };
}
