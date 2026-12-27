import fs from "node:fs";
import { mimeOf } from "../media.js";
import { ProviderConnectionChangedError } from "../provider-connection.js";
import { captureConnection, MissingKeyError } from "../secrets.js";
import { ProviderError, withReadRetry } from "./errors.js";
import { assertSafeInlineMediaFile } from "./url-guard.js";

function lumaBaseUrl(): string {
  return (process.env.LUMA_API_BASE || "https://api.lumalabs.ai/dream-machine/v1").replace(/\/+$/, "");
}

function captureLumaKey(expectedGeneration?: string): string {
  const captured = captureConnection("luma");
  if (!captured) throw new MissingKeyError("luma");
  if (expectedGeneration && captured.generation !== expectedGeneration) {
    throw new ProviderConnectionChangedError("luma");
  }
  return captured.key;
}

function dataUriMedia(localPath: string): string {
  assertSafeInlineMediaFile(localPath);
  const bytes = fs.readFileSync(localPath);
  return `data:${mimeOf(localPath)};base64,${bytes.toString("base64")}`;
}

export async function testLumaKey(key: string): Promise<{ summary: string }> {
  const res = await fetch(`${lumaBaseUrl()}/credits`, {
    method: "GET",
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new ProviderError(
      "luma",
      res.status,
      `http_${res.status}`,
      `Luma Labs key check failed (HTTP ${res.status}).`,
      res.status === 429 || res.status >= 500,
    );
  }
  const data = (await res.json().catch(() => ({}))) as { credit_balance?: number };
  const bal = typeof data.credit_balance === "number" ? ` · ${data.credit_balance.toLocaleString("en-US")} credits` : "";
  return { summary: `Key valid · Luma Labs direct API ready (Ray 3.2, Ray 3 & Photon)${bal}` };
}

export async function submitLumaVideo(input: {
  model: string;
  prompt: string;
  seconds: number;
  aspect: string;
  resolution?: string | null;
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  expectedGeneration?: string;
}): Promise<{ taskId: string }> {
  const key = captureLumaKey(input.expectedGeneration);
  const model = input.model || "ray-3-2";
  const aspectRatio = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(input.aspect) ? input.aspect : "16:9";
  const duration = input.seconds >= 8 ? "9s" : "5s";
  const resolution = input.resolution === "1080p" ? "1080p" : "720p";

  const keyframes: Record<string, { type: "image"; url: string }> = {};
  if (input.firstFramePath && fs.existsSync(input.firstFramePath)) {
    keyframes.frame0 = { type: "image", url: dataUriMedia(input.firstFramePath) };
  }
  if (input.lastFramePath && fs.existsSync(input.lastFramePath)) {
    keyframes.frame1 = { type: "image", url: dataUriMedia(input.lastFramePath) };
  }

  const payload: Record<string, unknown> = {
    model,
    prompt: input.prompt,
    aspect_ratio: aspectRatio,
    duration,
    resolution,
    ...(Object.keys(keyframes).length > 0 ? { keyframes } : {}),
  };

  const res = await fetch(`${lumaBaseUrl()}/generations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new ProviderError(
      "luma",
      res.status,
      `luma_${res.status}`,
      String(data.detail ?? data.error ?? `Luma Labs HTTP ${res.status}`),
      res.status === 429 || res.status >= 500,
      res.headers.get("retry-after"),
    );
  }
  if (!data.id) throw new ProviderError("luma", 502, "missing_id", "Luma Labs generation returned no id.", false);
  return { taskId: String(data.id) };
}

export async function pollLumaVideo(taskId: string): Promise<{
  status: "processing" | "succeeded" | "failed";
  videoUrl?: string;
  error?: string;
}> {
  const key = captureLumaKey();
  const data = await withReadRetry(async () => {
    const res = await fetch(`${lumaBaseUrl()}/generations/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new ProviderError(
        "luma",
        res.status,
        `luma_${res.status}`,
        `Luma Labs task status ${res.status}`,
        res.status === 429 || res.status >= 500,
      );
    }
    return json;
  });

  const st = String(data.state ?? data.status ?? "").toLowerCase();
  if (st === "queued" || st === "dreaming" || st === "processing" || st === "in_progress") {
    return { status: "processing" };
  }
  if (st === "completed" || st === "succeeded") {
    const url = data.assets?.video ?? data.video?.url;
    if (typeof url === "string" && url.trim()) {
      return { status: "succeeded", videoUrl: url.trim() };
    }
    return { status: "failed", error: "Luma Labs task completed without a video asset URL." };
  }
  return {
    status: "failed",
    error: String(data.failure_reason ?? data.detail ?? `Luma Labs task state: ${st || "failed"}`),
  };
}

export async function generateLumaImages(input: {
  model: string;
  prompt: string;
  aspect: string;
  count: number;
  referencePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ id: string; imageUrls: string[] }> {
  const key = captureLumaKey(input.expectedGeneration);
  const model = input.model || "photon-1";
  const aspectRatio = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].includes(input.aspect) ? input.aspect : "16:9";
  const refs = (input.referencePaths ?? []).filter((p) => p && fs.existsSync(p)).slice(0, 4);

  const characterRef = refs.length > 0
    ? { identity0: { images: refs.map((p) => dataUriMedia(p)) } }
    : undefined;

  const urls: string[] = [];
  let firstId = "";

  for (let i = 0; i < input.count; i++) {
    const res = await fetch(`${lumaBaseUrl()}/generations/image`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model,
        prompt: input.prompt,
        aspect_ratio: aspectRatio,
        ...(characterRef ? { character_ref: characterRef } : {}),
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new ProviderError(
        "luma",
        res.status,
        `luma_img_${res.status}`,
        String(data.detail ?? data.error ?? `Luma Photon HTTP ${res.status}`),
        res.status === 429 || res.status >= 500,
      );
    }
    const id = String(data.id ?? "");
    if (!firstId) firstId = id;
    let imageUrl = "";
    for (let attempt = 0; attempt < 45; attempt++) {
      const pRes = await fetch(`${lumaBaseUrl()}/generations/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      const pJson = (await pRes.json().catch(() => ({}))) as Record<string, any>;
      const st = String(pJson.state ?? "").toLowerCase();
      if (st === "completed" && pJson.assets?.image) {
        imageUrl = String(pJson.assets.image);
        break;
      }
      if (st === "failed") {
        throw new ProviderError("luma", 422, "luma_img_failed", String(pJson.failure_reason ?? "Luma image generation failed."), false);
      }
      await new Promise((r) => setTimeout(r, process.env.H3_STUDIO_FAST_POLL === "1" ? 20 : 1200));
    }
    if (!imageUrl) throw new ProviderError("luma", 504, "luma_img_timeout", "Timed out polling Luma image result.", true);
    urls.push(imageUrl);
  }
  return { id: firstId || `luma_img_${Date.now()}`, imageUrls: urls };
}
