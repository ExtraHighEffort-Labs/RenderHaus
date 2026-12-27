import fs from "node:fs";
import path from "node:path";
import { mimeOf } from "../media.js";
import { ProviderConnectionChangedError } from "../provider-connection.js";
import { captureConnection, MissingKeyError } from "../secrets.js";
import { ProviderError, withReadRetry } from "./errors.js";
import { assertSafeInlineMediaFile } from "./url-guard.js";

function xaiBaseUrl(): string {
  return (process.env.XAI_API_BASE || "https://api.x.ai/v1").replace(/\/+$/, "");
}

function captureXaiKey(expectedGeneration?: string): string {
  const captured = captureConnection("xai");
  if (!captured) throw new MissingKeyError("xai");
  if (expectedGeneration && captured.generation !== expectedGeneration) {
    throw new ProviderConnectionChangedError("xai");
  }
  return captured.key;
}

function readInlineMedia(localPath: string): { bytes: Buffer; mime: string; dataUri: string } {
  assertSafeInlineMediaFile(localPath);
  const bytes = fs.readFileSync(localPath);
  const mime = mimeOf(localPath);
  return { bytes, mime, dataUri: `data:${mime};base64,${bytes.toString("base64")}` };
}

export async function testXaiKey(key: string): Promise<{ summary: string }> {
  const res = await fetch(`${xaiBaseUrl()}/models`, {
    method: "GET",
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new ProviderError(
      "xai",
      res.status,
      `http_${res.status}`,
      `xAI key check failed (HTTP ${res.status}).`,
      res.status === 429 || res.status >= 500,
    );
  }
  return { summary: "Key valid · xAI direct API ready (Grok Imagine Video 1.5 + Native Audio & Image 2.0)" };
}

export async function generateXaiImages(input: {
  model: string;
  prompt: string;
  aspect: string;
  count: number;
  referencePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ id: string; imageUrls?: string[]; imageBuffers?: { bytes: Buffer; ext: string }[] }> {
  const key = captureXaiKey(input.expectedGeneration);
  const model = input.model || "grok-imagine-image-2.0";
  const aspectRatio = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(input.aspect) ? input.aspect : "16:9";
  const refs = (input.referencePaths ?? []).filter((p) => p && fs.existsSync(p));

  let res: Response;
  if (refs.length > 0) {
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", input.prompt);
    form.append("n", String(input.count));
    form.append("aspect_ratio", aspectRatio);
    for (const refPath of refs.slice(0, 5)) {
      const { bytes, mime } = readInlineMedia(refPath);
      const fieldName = refs.length > 1 ? "image[]" : "image";
      form.append(fieldName, new Blob([new Uint8Array(bytes)], { type: mime }), path.basename(refPath));
    }
    res = await fetch(`${xaiBaseUrl()}/images/edits`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
  } else {
    res = await fetch(`${xaiBaseUrl()}/images/generations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        prompt: input.prompt,
        n: input.count,
        aspect_ratio: aspectRatio,
        response_format: "b64_json",
      }),
      signal: AbortSignal.timeout(120_000),
    });
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const msg = data.error?.message ?? data.error ?? `xAI Image HTTP ${res.status}`;
    throw new ProviderError(
      "xai",
      res.status,
      `xai_${res.status}`,
      String(msg),
      res.status === 429 || res.status >= 500,
      res.headers.get("retry-after"),
    );
  }

  const items: any[] = Array.isArray(data.data) ? data.data : [];
  const buffers = items
    .filter((x) => typeof x.b64_json === "string")
    .map((x) => ({ bytes: Buffer.from(x.b64_json, "base64"), ext: "png" }));
  const urls = items.map((x) => x.url).filter((u): u is string => typeof u === "string");

  if (!buffers.length && !urls.length) {
    throw new ProviderError("xai", 502, "empty_images", "xAI Grok Imagine returned no images.", false);
  }

  return {
    id: String(data.id ?? (data.created ? `xai_img_${data.created}` : `xai_img_${Date.now()}`)),
    ...(buffers.length ? { imageBuffers: buffers } : {}),
    ...(urls.length ? { imageUrls: urls } : {}),
  };
}

export async function submitXaiVideo(input: {
  model: string;
  prompt: string;
  seconds: number;
  aspect: string;
  resolution?: string | null;
  firstFramePath?: string | null;
  referenceImagePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ taskId: string }> {
  const key = captureXaiKey(input.expectedGeneration);
  const model = input.model || "grok-imagine-video-1.5";
  const aspectRatio = ["16:9", "9:16", "1:1", "4:3", "3:4"].includes(input.aspect) ? input.aspect : "16:9";
  const duration = Math.min(15, Math.max(4, Math.round(input.seconds)));
  const resolution = input.resolution === "1080p" ? "1080p" : "720p";

  const payload: Record<string, unknown> = {
    model,
    prompt: input.prompt,
    duration,
    aspect_ratio: aspectRatio,
    resolution,
  };

  if (input.firstFramePath && fs.existsSync(input.firstFramePath)) {
    payload.image = { url: readInlineMedia(input.firstFramePath).dataUri };
  }

  const refs = (input.referenceImagePaths ?? []).filter((p) => p && fs.existsSync(p)).slice(0, 5);
  if (refs.length > 0 && !payload.image) {
    payload.reference_images = refs.map((p) => ({ url: readInlineMedia(p).dataUri }));
  }

  const res = await fetch(`${xaiBaseUrl()}/videos/generations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const msg = data.error?.message ?? data.error ?? `xAI Video HTTP ${res.status}`;
    throw new ProviderError(
      "xai",
      res.status,
      `xai_video_${res.status}`,
      String(msg),
      res.status === 429 || res.status >= 500,
      res.headers.get("retry-after"),
    );
  }
  const taskId = data.request_id ?? data.id;
  if (!taskId) throw new ProviderError("xai", 502, "missing_id", "xAI video create returned no request_id.", false);
  return { taskId: String(taskId) };
}

export async function pollXaiVideo(taskId: string): Promise<{
  status: "processing" | "succeeded" | "failed";
  videoUrl?: string;
  error?: string;
}> {
  const key = captureXaiKey();
  const data = await withReadRetry(async () => {
    const res = await fetch(`${xaiBaseUrl()}/videos/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new ProviderError(
        "xai",
        res.status,
        `xai_${res.status}`,
        `xAI video status ${res.status}`,
        res.status === 429 || res.status >= 500,
      );
    }
    return json;
  });

  const st = String(data.status ?? data.state ?? "").toLowerCase();
  if (st === "pending" || st === "queued" || st === "in_progress" || st === "processing" || st === "running") {
    return { status: "processing" };
  }
  if (st === "done" || st === "completed" || st === "succeeded") {
    const url = data.video?.url ?? data.url ?? data.data?.[0]?.url;
    if (typeof url === "string" && url.trim()) {
      return { status: "succeeded", videoUrl: url.trim() };
    }
    return { status: "failed", error: "xAI video completed without a download URL." };
  }
  return {
    status: "failed",
    error: String(data.error?.message ?? data.error ?? `xAI video status: ${st || "failed"}`),
  };
}
