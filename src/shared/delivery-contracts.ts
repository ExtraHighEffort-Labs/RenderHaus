// Transport-only DTOs for I11 local delivery variants and Episode provenance export.
// Types only: no runtime behavior, no filesystem/provider access.

export type DeliverySoundtrackDto = "h3" | "voice";

export type DeliveryAvailabilityDto = { available: boolean; reason: string | null };

export type DeliveryRecipeSegmentDto = {
  index: number;
  rawSha256: string;
  trimTo: number | null;
  durationS: number;
};

export type DeliveryRecipeAudioDto =
  | { kind: "h3-native" }
  | { kind: "voice"; sha256: string; durationS: number; delayS: number };

export type DeliveryRecipeDto = {
  soundtrack: DeliverySoundtrackDto;
  totalDurationS: number;
  segments: DeliveryRecipeSegmentDto[];
  audio: DeliveryRecipeAudioDto | null;
  voiceJobId: string | null;
};

export type DeliverySourceHashesDto = {
  rawSegments: string[];
  voice: string | null;
  manifestSha256: string | null;
};

export type DeliveryVariantDto = {
  id: string;
  soundtrack: DeliverySoundtrackDto;
  outputName: string;
  url: string;
  sha256: string;
  bytes: number;
  durationS: number;
  width: number | null;
  height: number | null;
  createdAt: number;
  recipe: DeliveryRecipeDto;
  sourceHashes: DeliverySourceHashesDto;
  selected: boolean;
};

export type JobDeliveryDto = {
  selectedId: string | null;
  variants: DeliveryVariantDto[];
  availability: { h3: DeliveryAvailabilityDto; voice: DeliveryAvailabilityDto };
};

export type DeliveryRequestDto = { soundtrack: DeliverySoundtrackDto };

export type DeliveryResponseDto = {
  delivery: JobDeliveryDto;
  variant: DeliveryVariantDto;
  reused: boolean;
};

// ---------------------------------------------------------------- contact-sheet DTOs

export type ContactSheetCostBasisDto = {
  currency: string | null;
  amountUsd: number | "Unknown" | null;
  basis: string | null;
  evidence: string | null;
  rateVersion: string | null;
  provider: string | null;
  /** Open held reservation exposure (USD); deliberately separate from the confirmed amountUsd. */
  reservedUsd?: number | null;
};

export type ContactSheetProvenanceDto = {
  template: { id: string | null; version: string | number | null; hash: string | null; label: string | null } | null;
  look: { revisionId: string | null; hash: string | null; label: string | null } | null;
  manifestHash: string | null;
  assetHashes: Record<string, string> | null;
  versions: Record<string, string | number> | null;
  finalPrompt: string | null;
  segmentHashes: string[] | null;
  rawOutputHashes: string[] | null;
  deliveryHashes: string[] | null;
  deliveryId: string | null;
  costBasis: ContactSheetCostBasisDto | null;
};

export type ContactSheetSlotDto = {
  position: number;
  jobId: string;
  verdict: "kept";
  durationS: number;
  frameTimeS: number;
  script: string | null;
  citation: string | null;
  sourceVideo: string;
  source: { width: number; height: number; durationS: number };
  frame: { width: number; height: number; column: number; row: number; x: number; y: number };
  provenance: ContactSheetProvenanceDto | null;
};

export type ContactSheetManifestDto = {
  schema: "h3-studio.episode-contact-sheet.v1";
  kind: "episode-contact-sheet";
  generated_at: string;
  exporter: { app: "h3-studio"; version: number };
  episode: { id: string; title: string; air_date: string | null };
  layout: Record<string, unknown>;
  frame_strategy: string;
  selection: { source: string; take_count: number; positions: number[]; job_ids: string[] };
  slots: unknown[];
  files: { png: string; manifest: string; png_url: string; manifest_url: string };
};

/** Public contact-sheet response: safe URLs, no arbitrary caller path. */
export type ContactSheetExportDto = {
  exportId: string;
  episodeId: string;
  pngUrl: string;
  manifestUrl: string;
  width: number;
  height: number;
  columns: number;
  cell: { width: number; height: number; labelHeight: number };
  slots: ContactSheetSlotDto[];
  manifest: ContactSheetManifestDto;
};

// ---------------------------------------------------------------- kept-asset export DTOs

export type KeptAssetExportItemDto = {
  position: number;
  character: string | null;
  script: string | null;
  citation: string | null;
  job_id: string;
  file: string;
  url: string;
  duration_s: number | null;
  width: number | null;
  height: number | null;
  cost_usd: number | null;
  delivery_variant_id: string | null;
  sha256: string;
  provenance: ContactSheetProvenanceDto | null;
  provenance_status: "provided" | "unavailable";
};

export type KeptAssetExportDto = {
  schema: "h3-studio.episode-kept-assets.v1";
  kind: "episode-kept-assets";
  episode: { id: string; title: string; air_date: string | null };
  exported_at: string;
  exportId: string;
  dir: string;
  items: KeptAssetExportItemDto[];
  missing: number[];
  manifest_url: string;
};
