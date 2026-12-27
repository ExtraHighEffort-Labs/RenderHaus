import fs from "node:fs";
import { insideDataDir } from "./paths.js";
import { sha256File } from "./media.js";
import { storedDeliveryVariants } from "./delivery-availability.js";
import type { Job } from "./jobs.js";

export type EpisodeExportErrorCode =
  | "EPISODE_NOT_FOUND"
  | "INVALID_SELECTION"
  | "NO_KEPT_TAKES"
  | "NOT_CURRENT_KEPT"
  | "MISSING_OUTPUTS"
  | "TAMPERED_OUTPUT"
  | "CONTACT_SHEET_FAILED"
  | "EXPORT_FAILED"
  | "RENDER_BUSY";

export class EpisodeExportError extends Error {
  readonly code: EpisodeExportErrorCode;
  constructor(code: EpisodeExportErrorCode, message: string, public readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "EpisodeExportError";
    this.code = code;
  }
}

function selectedVariant(job: Job) {
  const id = typeof job.params?.selectedDeliveryId === "string" ? job.params.selectedDeliveryId : null;
  if (!id) return null;
  const variant = storedDeliveryVariants(job).find((v) => v.id === id);
  if (!variant) throw new EpisodeExportError("MISSING_OUTPUTS", `Selected delivery variant ${id} is not recorded on job ${job.id}.`);
  return variant;
}

function verifiedFilePath(file: string, label: string): string {
  let real: string;
  try {
    real = fs.realpathSync.native(file);
  } catch {
    throw new EpisodeExportError("MISSING_OUTPUTS", `${label} is missing: ${file}`);
  }
  if (!insideDataDir(real)) throw new EpisodeExportError("TAMPERED_OUTPUT", `${label} resolves outside the managed data root.`);
  if (!fs.statSync(real).isFile()) throw new EpisodeExportError("MISSING_OUTPUTS", `${label} is not a regular file.`);
  return real;
}

export function resolveEpisodeDeliverable(job: Job): { path: string; sha256: string; variantId: string | null } {
  const variant = selectedVariant(job);
  if (variant) {
    const file = verifiedFilePath(variant.outputPath, `Delivery variant ${variant.id}`);
    const actual = sha256File(file);
    if (actual !== variant.sha256) throw new EpisodeExportError("TAMPERED_OUTPUT", `Delivery variant ${variant.id} failed hash verification; export is blocked.`);
    return { path: file, sha256: actual, variantId: variant.id };
  }
  const main = job.outputs.find((o) => o.role === "main");
  if (!main) throw new EpisodeExportError("MISSING_OUTPUTS", `Job ${job.id} has no main take output.`);
  const file = verifiedFilePath(main.path, `Job ${job.id} take`);
  if (typeof main.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(main.sha256)) {
    throw new EpisodeExportError("MISSING_OUTPUTS", `Job ${job.id} main take has no valid creation-time SHA-256; legacy unhashed output cannot be verified. Create a verified delivery variant to export it.`, { unverifiable: true });
  }
  const actual = sha256File(file);
  if (actual !== main.sha256) throw new EpisodeExportError("TAMPERED_OUTPUT", `Job ${job.id} main take failed hash verification; export is blocked.`);
  return { path: file, sha256: actual, variantId: null };
}

