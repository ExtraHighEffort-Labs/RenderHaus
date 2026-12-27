import fs from "node:fs";
import { mimeOf } from "../media.js";
import { ProviderConnectionChangedError } from "../provider-connection.js";
import { captureConnection, MissingKeyError } from "../secrets.js";
import { ProviderError, withReadRetry } from "./errors.js";
import { assertHttpsProviderUrl, assertSafeInlineMediaFile } from "./url-guard.js";

const FAL_RUN_BASE = "https://fal.run";
const FAL_QUEUE_BASE = "https://queue.fal.run";
const FAL_ALLOWED_HOSTS = ["fal.run", "fal.ai"] as const;

function captureFalKey(expectedGeneration?: string): string {
  const captured = captureConnection("fal");
  if (!captured) throw new MissingKeyError("fal");
  if (expectedGeneration && captured.generation !== expectedGeneration) {
    throw new ProviderConnectionChangedError("fal");
  }
  return captured.key;
}

export function fileToDataUri(localPath: string): string {
  assertSafeInlineMediaFile(localPath);
  const bytes = fs.readFileSync(localPath);
  return `data:${mimeOf(localPath)};base64,${bytes.toString("base64")}`;
}

function mapAspectToFalSize(aspect: string): string {
  switch (aspect) {
    case "16:9":
    case "21:9":
      return "landscape_16_9";
    case "9:16":
      return "portrait_16_9";
    case "4:3":
      return "landscape_4_3";
    case "3:4":
      return "portrait_4_3";
    default:
      return "square_hd";
  }
}

export async function testFalKey(key: string): Promise<{ summary: string }> {
  const res = await fetch("https://api.fal.ai/v1/models?limit=1", {
    method: "GET",
    headers: { Authorization: `Key ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new ProviderError("fal", res.status, `http_${res.status}`, `fal.ai key check failed (HTTP ${res.status}).`, res.status === 429 || res.status >= 500);
  }
  return { summary: "Key valid · fal.ai unified gateway ready (FLUX, Kling, Veo, Sync Lipsync)" };
}

export async function generateFalImages(input: {
  model: string;
  prompt: string;
  aspect: string;
  count: number;
  referencePaths: string[];
  expectedGeneration?: string;
}): Promise<{ id: string; imageUrls: string[] }> {
  const key = captureFalKey(input.expectedGeneration);
  const endpoint = input.model.replace(/^\/+/, "");
  const payload: Record<string, unknown> = {
    prompt: input.prompt,
    image_size: mapAspectToFalSize(input.aspect),
    num_images: input.count,
  };
  if (input.referencePaths.length > 0 && fs.existsSync(input.referencePaths[0])) {
    payload.image_url = fileToDataUri(input.referencePaths[0]);
  }
  const res = await fetch(`${FAL_RUN_BASE}/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail ?? data);
    throw new ProviderError("fal", res.status, `fal_${res.status}`, `fal.ai ${res.status}: ${detail}`, res.status === 429 || res.status >= 500, res.headers.get("retry-after"));
  }
  const images = Array.isArray(data.images) ? data.images : data.image ? [data.image] : [];
  const imageUrls = images.map((img: any) => (typeof img === "string" ? img : img?.url)).filter(Boolean);
  if (!imageUrls.length) {
    throw new ProviderError("fal", 502, "empty_images", "fal.ai returned no image URLs.", false);
  }
  return {
    id: String(data.request_id ?? res.headers.get("x-fal-request-id") ?? `fal_${Date.now()}`),
    imageUrls,
  };
}

export type FalQueueTicket = {
  requestId: string;
  statusUrl: string;
  responseUrl: string;
};

export async function submitFalVideoQueue(input: {
  endpoint: string;
  payload: Record<string, unknown>;
  expectedGeneration?: string;
}): Promise<FalQueueTicket> {
  const key = captureFalKey(input.expectedGeneration);
  const cleanEndpoint = input.endpoint.replace(/^\/+/, "");
  const res = await fetch(`${FAL_QUEUE_BASE}/${cleanEndpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input.payload),
    signal: AbortSignal.timeout(45_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail ?? data);
    throw new ProviderError("fal", res.status, `fal_${res.status}`, `fal.ai queue ${res.status}: ${detail}`, res.status === 429 || res.status >= 500, res.headers.get("retry-after"));
  }
  const requestId = String(data.request_id ?? "");
  if (!requestId) throw new ProviderError("fal", 502, "missing_request_id", "fal.ai queue did not return request_id.", false);
  return {
    requestId,
    statusUrl: String(data.status_url ?? `${FAL_QUEUE_BASE}/${cleanEndpoint}/requests/${requestId}/status`),
    responseUrl: String(data.response_url ?? `${FAL_QUEUE_BASE}/${cleanEndpoint}/requests/${requestId}`),
  };
}

export async function pollFalVideoQueue(ticket: FalQueueTicket): Promise<{ status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED"; videoUrl?: string; error?: string }> {
  const key = captureFalKey();
  const statusUrl = assertHttpsProviderUrl("fal", ticket.statusUrl, FAL_ALLOWED_HOSTS, "fal.ai status_url").toString();
  const responseUrl = assertHttpsProviderUrl("fal", ticket.responseUrl, FAL_ALLOWED_HOSTS, "fal.ai response_url").toString();
  const statusData = await withReadRetry(async () => {
    const res = await fetch(statusUrl, {
      method: "GET",
      headers: { Authorization: `Key ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new ProviderError("fal", res.status, `fal_status_${res.status}`, `fal.ai status ${res.status}`, res.status === 429 || res.status >= 500, res.headers.get("retry-after"));
    }
    return json;
  });

  const st = String(statusData.status ?? "IN_PROGRESS").toUpperCase();
  if (st === "IN_QUEUE" || st === "IN_PROGRESS") {
    return { status: st };
  }
  if (st !== "COMPLETED") {
    return { status: "FAILED", error: String(statusData.error ?? `fal.ai status: ${st}`) };
  }

  const resultData = await withReadRetry(async () => {
    const res = await fetch(responseUrl, {
      method: "GET",
      headers: { Authorization: `Key ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new ProviderError("fal", res.status, `fal_result_${res.status}`, `fal.ai result ${res.status}`, res.status === 429 || res.status >= 500, res.headers.get("retry-after"));
    }
    return json;
  });

  const videoUrl =
    resultData.video?.url ??
    resultData.video_url ??
    resultData.output?.video?.url ??
    (Array.isArray(resultData.videos) ? resultData.videos[0]?.url : undefined);
  if (!videoUrl || typeof videoUrl !== "string") {
    return { status: "FAILED", error: "fal.ai completed without returning a video URL." };
  }
  return { status: "COMPLETED", videoUrl };
}
