import fs from "node:fs";
import path from "node:path";
import { mimeOf } from "../media.js";
import { ProviderConnectionChangedError } from "../provider-connection.js";
import { captureConnection, MissingKeyError, type ProviderId } from "../secrets.js";
import { downloadLimiter } from "../workload.js";
import { ProviderError, withReadRetry } from "./errors.js";
import { assertHttpsProviderUrl, assertSafeDownloadUrl, assertSafeInlineMediaFile, streamResponseToFile } from "./url-guard.js";

const BFL_ALLOWED_HOSTS = ["bfl.ai", "bfl.ml"] as const;
const GOOGLE_ALLOWED_HOSTS = ["googleapis.com"] as const;

async function fetchAuthMediaResponse(
  provider: ProviderId,
  url: string,
  authHeaders: Record<string, string>,
  timeoutMs = 120_000,
): Promise<Response> {
  const res = await fetch(url, {
    headers: authHeaders,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) {
      throw new ProviderError(provider, 502, "empty_redirect", `${provider} media redirect had no Location header.`, false);
    }
    const resolved = new URL(loc, url).toString();
    const safeCdnUrl = assertSafeDownloadUrl(resolved, provider).toString();
    // Follow signed CDN redirect WITHOUT forwarding the provider API key.
    return fetch(safeCdnUrl, { signal: AbortSignal.timeout(timeoutMs) });
  }
  return res;
}

function captureKey(provider: ProviderId, expectedGeneration?: string): string {
  const captured = captureConnection(provider);
  if (!captured) throw new MissingKeyError(provider);
  if (expectedGeneration && captured.generation !== expectedGeneration) {
    throw new ProviderConnectionChangedError(provider);
  }
  return captured.key;
}

function readInlineBase64(localPath: string): { base64: string; mime: string; bytes: Buffer } {
  assertSafeInlineMediaFile(localPath);
  const bytes = fs.readFileSync(localPath);
  const mime = mimeOf(localPath);
  return { base64: bytes.toString("base64"), mime, bytes };
}

// ---------------------------------------------------------------- OpenAI (GPT-Image 2.6 Sunburst/Flare, 2.5 & Multi-Image Edits — Sora retired Sept 2026)

export async function testOpenAiKey(key: string): Promise<{ summary: string }> {
  const res = await fetch("https://api.openai.com/v1/models", {
    method: "GET",
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new ProviderError("openai", res.status, `http_${res.status}`, `OpenAI key check failed (HTTP ${res.status}).`, res.status === 429 || res.status >= 500);
  }
  return { summary: "Key valid · OpenAI direct API ready (GPT-Image 2.6 Sunburst/Flare, 2.5 & In-Context Edits)" };
}

export async function generateOpenAiImages(input: {
  model: string;
  prompt: string;
  aspect: string;
  count: number;
  referencePaths?: string[];
  quality?: "low" | "medium" | "high" | "auto";
  background?: "transparent" | "opaque" | "auto";
  expectedGeneration?: string;
}): Promise<{ id: string; imageUrls?: string[]; imageBuffers?: { bytes: Buffer; ext: string }[] }> {
  const key = captureKey("openai", input.expectedGeneration);
  const size = input.aspect === "9:16" || input.aspect === "3:4" ? "1024x1536" : input.aspect === "1:1" ? "1024x1024" : "1536x1024";
  const refs = (input.referencePaths ?? []).filter((p) => p && fs.existsSync(p));
  const model = input.model || "gpt-image-2.6-flare";

  let res: Response;
  if (refs.length > 0) {
    // Multi-image reference / in-context edit via OpenAI's official /v1/images/edits multipart endpoint
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", input.prompt);
    form.append("n", String(input.count));
    form.append("size", size);
    if (input.quality && input.quality !== "auto") form.append("quality", input.quality);
    if (input.background && input.background !== "auto") form.append("background", input.background);
    for (const refPath of refs.slice(0, 8)) {
      const { bytes, mime } = readInlineBase64(refPath);
      const fieldName = refs.length > 1 ? "image[]" : "image";
      form.append(fieldName, new Blob([new Uint8Array(bytes)], { type: mime }), path.basename(refPath));
    }
    res = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
  } else {
    res = await fetch("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        prompt: input.prompt,
        n: input.count,
        size,
        ...(input.quality && input.quality !== "auto" ? { quality: input.quality } : {}),
        ...(input.background && input.background !== "auto" ? { background: input.background } : {}),
      }),
      signal: AbortSignal.timeout(120_000),
    });
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const msg = data.error?.message ?? `OpenAI HTTP ${res.status}`;
    throw new ProviderError("openai", res.status, data.error?.code ?? `http_${res.status}`, msg, res.status === 429 || res.status >= 500, res.headers.get("retry-after"));
  }
  const items: any[] = Array.isArray(data.data) ? data.data : [];
  const buffers = items
    .filter((x) => typeof x.b64_json === "string")
    .map((x) => ({ bytes: Buffer.from(x.b64_json, "base64"), ext: "png" }));
  const urls = items.map((x) => x.url).filter((u): u is string => typeof u === "string");
  if (!buffers.length && !urls.length) {
    throw new ProviderError("openai", 502, "empty_images", "OpenAI returned no images.", false);
  }
  return {
    id: String(data.created ? `oai_img_${data.created}` : `oai_img_${Date.now()}`),
    ...(buffers.length ? { imageBuffers: buffers } : {}),
    ...(urls.length ? { imageUrls: urls } : {}),
  };
}

// ---------------------------------------------------------------- Black Forest Labs (FLUX.2 Pro/Max/Flex/Klein & Kontext Pro/Max)

export async function testBflKey(key: string): Promise<{ summary: string }> {
  const res = await fetch("https://api.bfl.ai/v1/credits", {
    method: "GET",
    headers: { "x-key": key },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new ProviderError("bfl", res.status, `http_${res.status}`, `BFL key check failed (HTTP ${res.status}).`, res.status === 429 || res.status >= 500);
  }
  const data = (await res.json().catch(() => ({}))) as { credits?: number };
  return { summary: `Key valid · Black Forest Labs direct API ready (FLUX.2 & Kontext)${typeof data.credits === "number" ? ` · ${data.credits} credits` : ""}` };
}

export async function generateBflImages(input: {
  model: string;
  prompt: string;
  aspect: string;
  count: number;
  referencePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ id: string; imageUrls: string[] }> {
  const key = captureKey("bfl", input.expectedGeneration);
  const model = input.model || "flux-2-pro";
  const isKontext = model.startsWith("flux-kontext");
  const isFlux2 = model.startsWith("flux-2");
  const dims: Record<string, [number, number]> = {
    "16:9": [1344, 768],
    "21:9": [1440, 640],
    "9:16": [768, 1344],
    "4:3": [1152, 864],
    "3:4": [864, 1152],
    "1:1": [1024, 1024],
  };
  const [width, height] = dims[input.aspect] ?? [1344, 768];
  const refs = (input.referencePaths ?? []).filter((p) => p && fs.existsSync(p));
  const refPayloads: Record<string, string> = {};
  if ((isKontext || isFlux2) && refs.length > 0) {
    const maxRefs = isKontext ? 4 : 8;
    refs.slice(0, maxRefs).forEach((refPath, idx) => {
      const { base64 } = readInlineBase64(refPath);
      const field = idx === 0 ? "input_image" : `input_image_${idx + 1}`;
      refPayloads[field] = base64;
    });
  } else if (refs.length > 0) {
    // Legacy flux-pro-1.1 image_prompt fallback
    refPayloads.image_prompt = readInlineBase64(refs[0]).base64;
  }

  const urls: string[] = [];
  let firstId = "";

  for (let i = 0; i < input.count; i++) {
    const bodyPayload: Record<string, unknown> = isKontext
      ? { prompt: input.prompt, aspect_ratio: input.aspect, ...refPayloads }
      : { prompt: input.prompt, width, height, ...refPayloads };

    const res = await fetch(`https://api.bfl.ai/v1/${encodeURIComponent(model)}`, {
      method: "POST",
      headers: { "x-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(45_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      throw new ProviderError("bfl", res.status, `bfl_${res.status}`, `BFL ${res.status}: ${JSON.stringify(data.detail ?? data)}`, res.status === 429 || res.status >= 500);
    }
    const id = String(data.id ?? "");
    if (!firstId) firstId = id;
    const rawPollUrl = String(data.polling_url ?? `https://api.bfl.ai/v1/get_result?id=${encodeURIComponent(id)}`);
    const pollUrl = assertHttpsProviderUrl("bfl", rawPollUrl, BFL_ALLOWED_HOSTS, "BFL polling_url").toString();
    let sampleUrl = "";
    for (let attempt = 0; attempt < 45; attempt++) {
      const pRes = await fetch(pollUrl, { headers: { "x-key": key }, redirect: "error", signal: AbortSignal.timeout(15_000) });
      const pJson = (await pRes.json().catch(() => ({}))) as Record<string, any>;
      if (pJson.status === "Ready" && pJson.result?.sample) {
        sampleUrl = String(pJson.result.sample);
        break;
      }
      if (pJson.status === "Error" || pJson.status === "Failed") {
        throw new ProviderError("bfl", 422, "bfl_failed", String(pJson.details ?? "BFL generation failed."), false);
      }
      await new Promise((r) => setTimeout(r, process.env.H3_STUDIO_FAST_POLL === "1" ? 20 : 1200));
    }
    if (!sampleUrl) throw new ProviderError("bfl", 504, "bfl_timeout", "Timed out polling BFL image result.", true);
    urls.push(sampleUrl);
  }
  return { id: firstId || `bfl_${Date.now()}`, imageUrls: urls };
}

// ---------------------------------------------------------------- Google AI (Veo 3.1 GA, Gemini 3 / Nano Banana & Imagen 4)

export async function testGoogleKey(key: string): Promise<{ summary: string }> {
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
    method: "GET",
    headers: { "x-goog-api-key": key },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new ProviderError("google", res.status, `http_${res.status}`, `Google API key check failed (HTTP ${res.status}).`, res.status === 429 || res.status >= 500);
  }
  return { summary: "Key valid · Google AI direct API ready (Veo 3.1 GA, Gemini 3 / Nano Banana & Imagen 4)" };
}

export async function generateGoogleImages(input: {
  model: string;
  prompt: string;
  aspect: string;
  count: number;
  referencePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ id: string; imageBuffers: { bytes: Buffer; ext: string }[] }> {
  const key = captureKey("google", input.expectedGeneration);
  const model = input.model || "gemini-3.1-flash-image-preview";
  const aspectRatio = ["16:9", "9:16", "4:3", "3:4", "1:1"].includes(input.aspect) ? input.aspect : "16:9";
  const refs = (input.referencePaths ?? []).filter((p) => p && fs.existsSync(p));

  // Multimodal Gemini Native Image (Nano Banana Pro / 2.1): supports up to 10 character/element refs + in-context editing
  if (model.startsWith("gemini-")) {
    const buffers: { bytes: Buffer; ext: string }[] = [];
    const refParts = refs.slice(0, 10).map((refPath) => {
      const { base64, mime } = readInlineBase64(refPath);
      return { inlineData: { mimeType: mime, data: base64 } };
    });

    for (let i = 0; i < input.count; i++) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: {
          "x-goog-api-key": key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contents: [{ parts: [...refParts, { text: input.prompt }] }],
          generationConfig: {
            responseModalities: ["IMAGE"],
            imageConfig: { aspectRatio },
          },
        }),
        signal: AbortSignal.timeout(90_000),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (!res.ok) {
        const msg = data.error?.message ?? `Google Gemini Image HTTP ${res.status}`;
        throw new ProviderError("google", res.status, `google_${res.status}`, msg, res.status === 429 || res.status >= 500);
      }
      const parts: any[] = data.candidates?.[0]?.content?.parts ?? [];
      for (const p of parts) {
        const inline = p.inlineData ?? p.inline_data;
        if (inline && typeof inline.data === "string") {
          const mime = String(inline.mimeType ?? inline.mime_type ?? "image/png");
          const ext = mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
          buffers.push({ bytes: Buffer.from(inline.data, "base64"), ext });
          break;
        }
      }
    }
    if (!buffers.length) {
      throw new ProviderError("google", 502, "empty_images", "Google Gemini Image returned no image bytes.", false);
    }
    return { id: `google_gemini_img_${Date.now()}`, imageBuffers: buffers };
  }

  // Imagen 4 / Imagen 3 (:predict)
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:predict`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      instances: [{ prompt: input.prompt }],
      parameters: { sampleCount: input.count, aspectRatio },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    const msg = data.error?.message ?? `Google Imagen HTTP ${res.status}`;
    throw new ProviderError("google", res.status, `google_${res.status}`, msg, res.status === 429 || res.status >= 500);
  }
  const preds: any[] = Array.isArray(data.predictions) ? data.predictions : [];
  const buffers = preds
    .filter((p) => typeof p.bytesBase64Encoded === "string")
    .map((p) => ({ bytes: Buffer.from(p.bytesBase64Encoded, "base64"), ext: "png" }));
  if (!buffers.length) throw new ProviderError("google", 502, "empty_images", "Google Imagen returned no image bytes.", false);
  return { id: `google_img_${Date.now()}`, imageBuffers: buffers };
}

export async function submitGoogleVideo(input: {
  model: string;
  prompt: string;
  seconds: number;
  aspect: string;
  resolution?: string | null;
  generateAudio?: boolean;
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  referenceImagePaths?: string[];
  expectedGeneration?: string;
}): Promise<{ operationName: string }> {
  const key = captureKey("google", input.expectedGeneration);
  const model = input.model || "veo-3.1-generate-001";
  const isVeo3 = model.startsWith("veo-3");
  const aspectRatio = input.aspect === "9:16" ? "9:16" : "16:9";
  const durationSeconds = isVeo3
    ? ([4, 6, 8].find((d) => d >= Math.round(input.seconds)) ?? 8)
    : Math.min(8, Math.max(5, Math.round(input.seconds)));

  const instance: Record<string, unknown> = { prompt: input.prompt };
  if (input.firstFramePath && fs.existsSync(input.firstFramePath)) {
    const { base64, mime } = readInlineBase64(input.firstFramePath);
    instance.image = { bytesBase64Encoded: base64, mimeType: mime };
  }

  const parameters: Record<string, unknown> = {
    aspectRatio,
    durationSeconds,
  };
  if (isVeo3 && input.resolution && (input.resolution === "1080p" || input.resolution === "720p" || input.resolution === "4k")) {
    parameters.resolution = input.resolution;
  }
  if (isVeo3 && input.generateAudio !== undefined) {
    parameters.generateAudio = !!input.generateAudio;
  }
  if (input.lastFramePath && fs.existsSync(input.lastFramePath)) {
    const { base64, mime } = readInlineBase64(input.lastFramePath);
    parameters.lastFrame = { bytesBase64Encoded: base64, mimeType: mime };
  }
  const refs = (input.referenceImagePaths ?? []).filter((p) => p && fs.existsSync(p)).slice(0, 3);
  if (isVeo3 && refs.length > 0 && !instance.image) {
    parameters.referenceImages = refs.map((refPath) => {
      const { base64, mime } = readInlineBase64(refPath);
      return {
        image: { bytesBase64Encoded: base64, mimeType: mime },
        referenceType: "asset",
      };
    });
  }

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:predictLongRunning`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      instances: [instance],
      parameters,
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new ProviderError("google", res.status, `google_${res.status}`, data.error?.message ?? `Google Veo HTTP ${res.status}`, res.status === 429 || res.status >= 500);
  }
  if (!data.name) throw new ProviderError("google", 502, "missing_op", "Google Veo returned no operation name.", false);
  return { operationName: String(data.name) };
}

export async function pollGoogleVideo(operationName: string): Promise<{ status: "processing" | "succeeded" | "failed"; videoUri?: string; error?: string }> {
  const key = captureKey("google");
  const cleanOp = operationName.replace(/^\/+/, "");
  const data = await withReadRetry(async () => {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/${cleanOp}`, {
      headers: { "x-goog-api-key": key },
      signal: AbortSignal.timeout(20_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw new ProviderError("google", res.status, `google_${res.status}`, `Google Veo status ${res.status}`, res.status === 429 || res.status >= 500);
    return json;
  });
  if (!data.done) return { status: "processing" };
  if (data.error) return { status: "failed", error: String(data.error.message ?? "Google Veo operation failed.") };
  const uri =
    data.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri ??
    data.response?.videos?.[0]?.uri;
  if (!uri) return { status: "failed", error: "Google Veo completed without a video URI." };
  return { status: "succeeded", videoUri: String(uri) };
}

export async function downloadGoogleVideoTo(uri: string, destPath: string): Promise<number> {
  const key = captureKey("google");
  const safeUri = assertHttpsProviderUrl("google", uri, GOOGLE_ALLOWED_HOSTS, "Google Veo video URI").toString();
  return downloadLimiter.run(async () => {
    const res = await fetchAuthMediaResponse("google", safeUri, { "x-goog-api-key": key }, 120_000);
    if (!res.ok) throw new ProviderError("google", res.status, `dl_${res.status}`, `Google Veo download failed (${res.status})`, res.status >= 500);
    return streamResponseToFile(res, destPath, "google");
  }, { timeoutMs: 180_000 });
}
