import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./paths.js";
import type {
  DeliveryAvailabilityDto,
  DeliveryRecipeDto,
  DeliverySoundtrackDto,
  DeliverySourceHashesDto,
  JobDeliveryDto,
} from "../shared/delivery-contracts.js";

// Pure read-side helpers shared by jobs.publicJob and the delivery service. They never mutate
// a job and never contact a provider; the delivery service performs the strict hash checks.

export type StoredDeliveryVariant = {
  id: string;
  soundtrack: DeliverySoundtrackDto;
  outputPath: string;
  outputName: string;
  sha256: string;
  bytes: number;
  durationS: number;
  width: number | null;
  height: number | null;
  createdAt: number;
  recipe: DeliveryRecipeDto;
  sourceHashes: DeliverySourceHashesDto;
  /** Canonical identity of the source/recipe; equal keys may reuse a verified variant. */
  recipeKey: string;
};

export function storedDeliveryVariants(job: { params: Record<string, any> }): StoredDeliveryVariant[] {
  const raw = job.params?.deliveryVariants;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is StoredDeliveryVariant => !!v && typeof v === "object" && typeof v.id === "string" && typeof v.outputPath === "string");
}

function managedExists(relativePath: unknown): boolean {
  if (typeof relativePath !== "string" || !relativePath) return false;
  try {
    return fs.existsSync(path.join(getDataDir(), ...relativePath.split("/")));
  } catch {
    return false;
  }
}

export function deliveryAvailability(job: {
  provider: string;
  kind: string;
  status: string;
  params: Record<string, any>;
}): { h3: DeliveryAvailabilityDto; voice: DeliveryAvailabilityDto } {
  if (job.provider !== "minimax" || !["h3_generate", "h3_recast", "h3_upscale"].includes(job.kind)) {
    const reason = "Local delivery is only available for finished MiniMax-H3 video takes.";
    return { h3: { available: false, reason }, voice: { available: false, reason } };
  }
  if (job.status !== "succeeded") {
    const reason = "The take must finish before a delivery variant can be rebuilt.";
    return { h3: { available: false, reason }, voice: { available: false, reason } };
  }
  const segments: any[] = Array.isArray(job.params?.segments) ? job.params.segments : [];
  const missingRaw = segments.filter((s) => !s?.rawOutputMedia || !managedExists(s.rawOutputMedia.relativePath));
  const h3: DeliveryAvailabilityDto =
    !segments.length || missingRaw.length
      ? { available: false, reason: "The verified managed raw provider segments are missing; delivery is blocked rather than using a stitched or remixed file." }
      : { available: true, reason: null };
  const voicePath = job.params?.audioPath;
  const voice: DeliveryAvailabilityDto =
    typeof voicePath === "string" && fs.existsSync(voicePath)
      ? { available: true, reason: null }
      : { available: false, reason: "This take has no frozen voice reference; only the H3 native-audio delivery can be rebuilt." };
  return { h3, voice };
}

export function publicJobDelivery(job: {
  params: Record<string, any>;
  provider: string;
  kind: string;
  status: string;
  id?: string;
}, fileUrl: (abs: string) => string): JobDeliveryDto {
  const variants = storedDeliveryVariants(job);
  const selectedId = typeof job.params?.selectedDeliveryId === "string" ? job.params.selectedDeliveryId : null;
  return {
    selectedId,
    variants: variants.map((v) => ({
      id: v.id,
      soundtrack: v.soundtrack,
      outputName: v.outputName,
      url: fileUrl(v.outputPath),
      sha256: v.sha256,
      bytes: v.bytes,
      durationS: v.durationS,
      width: v.width,
      height: v.height,
      createdAt: v.createdAt,
      recipe: v.recipe,
      sourceHashes: v.sourceHashes,
      selected: v.id === selectedId,
    })),
    availability: deliveryAvailability(job),
  };
}
