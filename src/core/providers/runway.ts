import fs from "node:fs";
import path from "node:path";
import { mimeOf } from "../media.js";
import { ProviderConnectionChangedError } from "../provider-connection.js";
import { captureConnection, MissingKeyError } from "../secrets.js";
import { ProviderError, withReadRetry } from "./errors.js";
import { assertSafeDownloadUrl, assertSafeInlineMediaFile } from "./url-guard.js";

const RUNWAY_BASE = "https://api.dev.runwayml.com/v1";
const RUNWAY_VERSION = "2024-11-06";
const INLINE_RUNWAY_LIMIT_BYTES = 4_500_000; // Runway caps inline data URIs at ~5 MB; >4.5 MB uses /v1/uploads

function captureRunwayKey(expectedGeneration?: string): string {
  const captured = captureConnection("runway");
  if (!captured) throw new MissingKeyError("runway");
  if (expectedGeneration && captured.generation !== expectedGeneration) {
    throw new ProviderConnectionChangedError("runway");
  }
  return captured.key;
}

function runwayHeaders(key: string): Record<string, string> {
  return {
    Authorization: `Bearer ${key}`,
    "X-Runway-Version": RUNWAY_VERSION,
    "Content-Type": "application/json",
  };
}

function mapRunwayRatio(aspect: string, model: string): string {
  if (model === "act_two") {
    if (aspect === "9:16") return "720:1280";
    if (aspect === "1:1") return "960:960";
    if (aspect === "4:3") return "1104:832";
    if (aspect === "3:4") return "832:1104";
    return "1280:720";
  }
  switch (aspect) {
    case "9:16":
      return "720:1280";
    case "1:1":
      return "960:960";
    case "4:3":
      return "1104:832";
    case "3:4":
      return "832:1104";
    case "21:9":
      return "1584:672";
    default:
      return "1280:720";
  }
}

/**
 * Converts a local file into either a Base64 Data URI (<= 4.5 MB) or an ephemeral `runway://` URI
 * via Runway's official `/v1/uploads` endpoint so large driving videos work seamlessly from 127.0.0.1.
 */
export async function resolveRunwayMediaUri(localPath: string, key: string): Promise<string> {
  const st = assertSafeInlineMediaFile(localPath, 150 * 1024 * 1024);
  const mime = mimeOf(localPath);
  if (st.size <= INLINE_RUNWAY_LIMIT_BYTES) {
    const bytes = fs.readFileSync(localPath);
    return `data:${mime};base64,${bytes.toString("base64")}`;
  }

  const filename = path.basename(localPath);
  const initRes = await fetch(`${RUNWAY_BASE}/uploads`, {
    method: "POST",
    headers: runwayHeaders(key),
    body: JSON.stringify({ filename, type: "ephemeral" }),
    signal: AbortSignal.timeout(30_000),
  });
  const initData = (await initRes.json().catch(() => ({}))) as Record<string, any>;
  if (!initRes.ok || !initData.uploadUrl || !initData.runwayUri) {
    throw new ProviderError(
      "runway",
      initRes.status || 502,
      `runway_upload_${initRes.status}`,
      initData.error ?? `Runway ephemeral upload init failed (${initRes.status}).`,
      initRes.status === 429 || initRes.status >= 500,
    );
  }

  const safeUploadUrl = assertSafeDownloadUrl(String(initData.uploadUrl), "runway").toString();
  const bytes = fs.readFileSync(localPath);

  if (initData.fields && typeof initData.fields === "object") {
    const form = new FormData();
    for (const [k, v] of Object.entries(initData.fields as Record<string, string>)) {
      form.append(k, String(v));
    }
    form.append("file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
    const putRes = await fetch(safeUploadUrl, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!putRes.ok) {
      throw new ProviderError("runway", putRes.status, `runway_s3_${putRes.status}`, `Runway media upload failed (${putRes.status}).`, putRes.status >= 500);
    }
  } else {
    const putRes = await fetch(safeUploadUrl, {
      method: "PUT",
      headers: { "Content-Type": mime },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(120_000),
    });
    if (!putRes.ok) {
      throw new ProviderError("runway", putRes.status, `runway_put_${putRes.status}`, `Runway media upload failed (${putRes.status}).`, putRes.status >= 500);
    }
  }

  return String(initData.runwayUri);
}

export async function testRunwayKey(key: string): Promise<{ summary: string }> {
  const res = await fetch(`${RUNWAY_BASE}/organization`, {
    method: "GET",
    headers: runwayHeaders(key),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new ProviderError(
      "runway",
      res.status,
      `http_${res.status}`,
      `Runway key check failed (HTTP ${res.status}).`,
      res.status === 429 || res.status >= 500,
    );
  }
  const data = (await res.json().catch(() => ({}))) as { creditBalance?: number };
  const bal = typeof data.creditBalance === "number" ? ` · ${data.creditBalance.toLocaleString("en-US")} credits` : "";
  return { summary: `Key valid · Runway direct API ready (Gen-4.5, Gen-4 Turbo, Gen-4 Image & Act-Two)${bal}` };
}

export async function generateRunwayImages(input: {
  model: string;
  prompt: string;
  aspect: string;
  count: number;
  referencePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ id: string; imageUrls: string[] }> {
  const key = captureRunwayKey(input.expectedGeneration);
  const model = input.model || "gen4_image";
  const ratioMap: Record<string, string> = {
    "16:9": "1360:768",
    "9:16": "768:1360",
    "1:1": "1024:1024",
    "4:3": "1168:880",
    "3:4": "880:1168",
    "21:9": "1808:768",
  };
  const ratio = ratioMap[input.aspect] ?? "1360:768";
  const refs = (input.referencePaths ?? []).filter((p) => p && fs.existsSync(p)).slice(0, 3);
  const referenceImages: { uri: string }[] = [];
  for (const rPath of refs) {
    referenceImages.push({ uri: await resolveRunwayMediaUri(rPath, key) });
  }

  const urls: string[] = [];
  let firstId = "";

  for (let i = 0; i < input.count; i++) {
    const res = await fetch(`${RUNWAY_BASE}/text_to_image`, {
      method: "POST",
      headers: runwayHeaders(key),
      body: JSON.stringify({
        model,
        promptText: input.prompt,
        ratio,
        ...(referenceImages.length > 0 ? { referenceImages } : {}),
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !data.id) {
      throw new ProviderError(
        "runway",
        res.status || 502,
        `runway_img_${res.status}`,
        String(data.error ?? data.message ?? `Runway Image HTTP ${res.status}`),
        res.status === 429 || res.status >= 500,
      );
    }
    const id = String(data.id);
    if (!firstId) firstId = id;
    let imageUrl = "";
    for (let attempt = 0; attempt < 45; attempt++) {
      const polled = await pollRunwayTask(id);
      if (polled.status === "succeeded" && polled.videoUrl) {
        imageUrl = polled.videoUrl;
        break;
      }
      if (polled.status === "failed") {
        throw new ProviderError("runway", 422, "runway_img_failed", polled.error ?? "Runway image task failed.", false);
      }
      await new Promise((r) => setTimeout(r, process.env.H3_STUDIO_FAST_POLL === "1" ? 20 : 1200));
    }
    if (!imageUrl) throw new ProviderError("runway", 504, "runway_img_timeout", "Timed out polling Runway image task.", true);
    urls.push(imageUrl);
  }

  return { id: firstId || `runway_img_${Date.now()}`, imageUrls: urls };
}

export async function submitRunwayVideo(input: {
  model: string;
  prompt: string;
  seconds: number;
  aspect: string;
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  referenceImagePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ taskId: string }> {
  const key = captureRunwayKey(input.expectedGeneration);
  const ratio = mapRunwayRatio(input.aspect, input.model);
  const duration = input.seconds >= 8 ? 10 : 5;

  const promptImages: { uri: string; position: "first" | "last" }[] = [];
  if (input.firstFramePath) {
    promptImages.push({ uri: await resolveRunwayMediaUri(input.firstFramePath, key), position: "first" });
  }
  if (input.lastFramePath) {
    promptImages.push({ uri: await resolveRunwayMediaUri(input.lastFramePath, key), position: "last" });
  }

  const refs: { type: "image"; uri: string }[] = [];
  for (const refPath of (input.referenceImagePaths ?? []).slice(0, 3)) {
    refs.push({ type: "image", uri: await resolveRunwayMediaUri(refPath, key) });
  }

  // If neither frames nor references were supplied, use Runway's text_to_video endpoint; otherwise image_to_video.
  const hasVisualAnchors = promptImages.length > 0 || refs.length > 0;
  const endpoint = hasVisualAnchors ? `${RUNWAY_BASE}/image_to_video` : `${RUNWAY_BASE}/text_to_video`;

  const payload: Record<string, unknown> = {
    model: input.model || "gen4_turbo",
    promptText: input.prompt,
    ratio,
    duration,
  };
  if (promptImages.length === 1 && promptImages[0].position === "first") {
    payload.promptImage = promptImages[0].uri;
  } else if (promptImages.length > 0) {
    payload.promptImage = promptImages;
  }
  if (refs.length > 0) {
    payload.references = refs;
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers: runwayHeaders(key),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new ProviderError(
      "runway",
      res.status,
      `runway_${res.status}`,
      String(data.error ?? data.message ?? `Runway HTTP ${res.status}`),
      res.status === 429 || res.status >= 500,
      res.headers.get("retry-after"),
    );
  }
  if (!data.id) throw new ProviderError("runway", 502, "missing_id", "Runway task create returned no id.", false);
  return { taskId: String(data.id) };
}

export async function submitRunwayActTwo(input: {
  drivingVideoPath: string;
  characterImagePath: string;
  aspect: string;
  bodyControl?: boolean;
  expressionIntensity?: number;
  expectedGeneration?: string;
}): Promise<{ taskId: string }> {
  const key = captureRunwayKey(input.expectedGeneration);
  const drivingUri = await resolveRunwayMediaUri(input.drivingVideoPath, key);
  const characterUri = await resolveRunwayMediaUri(input.characterImagePath, key);
  const ratio = mapRunwayRatio(input.aspect, "act_two");

  const res = await fetch(`${RUNWAY_BASE}/character_performance`, {
    method: "POST",
    headers: runwayHeaders(key),
    body: JSON.stringify({
      model: "act_two",
      character: { type: "image", uri: characterUri },
      reference: { type: "video", uri: drivingUri },
      ratio,
      bodyControl: input.bodyControl ?? true,
      expressionIntensity: Math.min(5, Math.max(1, Math.round(input.expressionIntensity ?? 3))),
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new ProviderError(
      "runway",
      res.status,
      `runway_act2_${res.status}`,
      String(data.error ?? data.message ?? `Runway Act-Two HTTP ${res.status}`),
      res.status === 429 || res.status >= 500,
      res.headers.get("retry-after"),
    );
  }
  if (!data.id) throw new ProviderError("runway", 502, "missing_id", "Runway Act-Two returned no id.", false);
  return { taskId: String(data.id) };
}

export async function pollRunwayTask(taskId: string): Promise<{
  status: "processing" | "succeeded" | "failed";
  videoUrl?: string;
  error?: string;
}> {
  const key = captureRunwayKey();
  const data = await withReadRetry(async () => {
    const res = await fetch(`${RUNWAY_BASE}/tasks/${encodeURIComponent(taskId)}`, {
      headers: runwayHeaders(key),
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new ProviderError("runway", res.status, `runway_${res.status}`, `Runway task status ${res.status}`, res.status === 429 || res.status >= 500);
    }
    return json;
  });

  const st = String(data.status ?? "").toUpperCase();
  if (st === "PENDING" || st === "THROTTLED" || st === "RUNNING") {
    return { status: "processing" };
  }
  if (st === "SUCCEEDED") {
    const url = Array.isArray(data.output) ? data.output[0] : data.output;
    if (typeof url === "string" && url.trim()) {
      return { status: "succeeded", videoUrl: url.trim() };
    }
    return { status: "failed", error: "Runway task succeeded without an output URL." };
  }
  return {
    status: "failed",
    error: String(data.failure ?? data.failureCode ?? `Runway task status: ${st}`),
  };
}
