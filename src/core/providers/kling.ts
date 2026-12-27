import crypto from "node:crypto";
import fs from "node:fs";
import { mimeOf } from "../media.js";
import { ProviderConnectionChangedError } from "../provider-connection.js";
import { captureConnection, MissingKeyError } from "../secrets.js";
import { ProviderError, withReadRetry } from "./errors.js";
import { assertSafeInlineMediaFile } from "./url-guard.js";

function klingBaseUrl(): string {
  return (process.env.KLING_API_BASE || "https://api.klingai.com/v1").replace(/\/+$/, "");
}

function base64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

/**
 * Builds an Authorization Bearer token for Kling Direct:
 * - If the stored credential is `accessKey:secretKey`, signs a 30-minute RFC 7519 HS256 JWT.
 * - Otherwise uses the credential directly as a Bearer token.
 */
export function buildKlingBearerToken(rawCredential: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const trimmed = rawCredential.trim();
  const sep = trimmed.indexOf(":");
  if (sep > 0 && sep < trimmed.length - 1) {
    const ak = trimmed.slice(0, sep).trim();
    const sk = trimmed.slice(sep + 1).trim();
    const header = base64UrlJson({ alg: "HS256", typ: "JWT" });
    const payload = base64UrlJson({
      iss: ak,
      exp: nowSec + 1800,
      nbf: nowSec - 5,
    });
    const signingInput = `${header}.${payload}`;
    const sig = crypto.createHmac("sha256", sk).update(signingInput).digest("base64url");
    return `${signingInput}.${sig}`;
  }
  return trimmed;
}

function captureKlingBearer(expectedGeneration?: string): string {
  const captured = captureConnection("kling");
  if (!captured) throw new MissingKeyError("kling");
  if (expectedGeneration && captured.generation !== expectedGeneration) {
    throw new ProviderConnectionChangedError("kling");
  }
  return buildKlingBearerToken(captured.key);
}

function rawBase64Media(localPath: string): string {
  assertSafeInlineMediaFile(localPath);
  return fs.readFileSync(localPath).toString("base64");
}

function dataUriMedia(localPath: string): string {
  assertSafeInlineMediaFile(localPath);
  const bytes = fs.readFileSync(localPath);
  return `data:${mimeOf(localPath)};base64,${bytes.toString("base64")}`;
}

export type KlingTaskEndpoint = "text2video" | "image2video" | "lip-sync";

export async function testKlingKey(rawKey: string): Promise<{ summary: string }> {
  const token = buildKlingBearerToken(rawKey);
  const res = await fetch(`${klingBaseUrl()}/videos/text2video?pageNum=1&pageSize=1`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { code?: number; message?: string };
  if (!res.ok || (typeof data.code === "number" && data.code !== 0)) {
    throw new ProviderError(
      "kling",
      res.status || 401,
      `kling_${data.code ?? res.status}`,
      data.message ?? `Kling Direct key check failed (HTTP ${res.status}).`,
      res.status === 429 || res.status >= 500,
    );
  }
  return { summary: "Key valid · Kling AI Official Direct API ready (Kling 3.0 + Audio, Video O1, 2.6 & Lip-Sync)" };
}

export async function submitKlingVideo(input: {
  model: string;
  prompt: string;
  seconds: number;
  aspect: string;
  generateAudio?: boolean;
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  expectedGeneration?: string;
}): Promise<{ taskId: string; endpoint: KlingTaskEndpoint }> {
  const token = captureKlingBearer(input.expectedGeneration);
  const modelName = input.model || "kling-v3";
  const isV3 = modelName.startsWith("kling-v3");
  const supportsAudio = isV3 || modelName === "kling-v2-6";
  const duration = isV3
    ? String(Math.min(15, Math.max(3, Math.round(input.seconds))))
    : input.seconds >= 8 ? "10" : "5";
  const aspectRatio = input.aspect === "9:16" ? "9:16" : input.aspect === "1:1" ? "1:1" : "16:9";
  const hasFrames = !!(input.firstFramePath || input.lastFramePath);
  const endpoint: KlingTaskEndpoint = hasFrames ? "image2video" : "text2video";

  const payload: Record<string, unknown> = {
    model_name: modelName,
    prompt: input.prompt,
    mode: "pro",
    duration,
    aspect_ratio: aspectRatio,
  };
  if (supportsAudio && input.generateAudio !== undefined) {
    payload.sound = input.generateAudio ? "on" : "off";
  }
  if (input.firstFramePath) {
    payload.image = rawBase64Media(input.firstFramePath);
  }
  if (input.lastFramePath) {
    payload.image_tail = rawBase64Media(input.lastFramePath);
  }

  const res = await fetch(`${klingBaseUrl()}/videos/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || (typeof json.code === "number" && json.code !== 0)) {
    throw new ProviderError(
      "kling",
      res.status || 422,
      `kling_${json.code ?? res.status}`,
      String(json.message ?? `Kling ${endpoint} HTTP ${res.status}`),
      res.status === 429 || res.status >= 500,
      res.headers.get("retry-after"),
    );
  }
  const taskId = json.data?.task_id ?? json.task_id;
  if (!taskId) throw new ProviderError("kling", 502, "missing_id", "Kling Direct returned no task_id.", false);
  return { taskId: String(taskId), endpoint };
}

export async function submitKlingLipsync(input: {
  sourceVideoPath: string;
  audioPath: string;
  expectedGeneration?: string;
}): Promise<{ taskId: string; endpoint: KlingTaskEndpoint }> {
  const token = captureKlingBearer(input.expectedGeneration);
  const payload = {
    input: {
      mode: "audio2video",
      video_url: dataUriMedia(input.sourceVideoPath),
      audio_type: "file",
      audio_file: rawBase64Media(input.audioPath),
    },
  };

  const res = await fetch(`${klingBaseUrl()}/videos/lip-sync`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || (typeof json.code === "number" && json.code !== 0)) {
    throw new ProviderError(
      "kling",
      res.status || 422,
      `kling_lipsync_${json.code ?? res.status}`,
      String(json.message ?? `Kling lip-sync HTTP ${res.status}`),
      res.status === 429 || res.status >= 500,
      res.headers.get("retry-after"),
    );
  }
  const taskId = json.data?.task_id ?? json.task_id;
  if (!taskId) throw new ProviderError("kling", 502, "missing_id", "Kling lip-sync returned no task_id.", false);
  return { taskId: String(taskId), endpoint: "lip-sync" };
}

export async function pollKlingTask(
  endpoint: KlingTaskEndpoint,
  taskId: string,
): Promise<{ status: "processing" | "succeeded" | "failed"; videoUrl?: string; error?: string }> {
  const token = captureKlingBearer();
  const json = await withReadRetry(async () => {
    const res = await fetch(`${klingBaseUrl()}/videos/${endpoint}/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || (typeof data.code === "number" && data.code !== 0)) {
      throw new ProviderError(
        "kling",
        res.status || 502,
        `kling_${data.code ?? res.status}`,
        String(data.message ?? `Kling status HTTP ${res.status}`),
        res.status === 429 || res.status >= 500,
      );
    }
    return data;
  });

  const taskData = json.data ?? json;
  const st = String(taskData.task_status ?? "").toLowerCase();
  if (st === "submitted" || st === "processing" || st === "queued") {
    return { status: "processing" };
  }
  if (st === "succeed" || st === "succeeded") {
    const url = taskData.task_result?.videos?.[0]?.url;
    if (typeof url === "string" && url.trim()) {
      return { status: "succeeded", videoUrl: url.trim() };
    }
    return { status: "failed", error: "Kling task succeeded without a video URL." };
  }
  return {
    status: "failed",
    error: String(taskData.task_status_msg ?? `Kling task status: ${st || "failed"}`),
  };
}
