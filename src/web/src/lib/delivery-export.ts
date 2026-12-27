import { api, type Job } from "./api";
import type {
  ContactSheetExportDto,
  DeliveryResponseDto,
  DeliverySoundtrackDto,
  KeptAssetExportDto,
} from "../../../shared/delivery-contracts";

// I11 web adapters. These are pure HTTP calls to the local studio; the components never
// construct export paths or contact a provider.

export type DeliveryResponse = DeliveryResponseDto & { job: Job };

export async function requestDelivery(jobId: string, soundtrack: DeliverySoundtrackDto): Promise<DeliveryResponse> {
  return api<DeliveryResponse>(`/api/jobs/${encodeURIComponent(jobId)}/delivery`, { method: "POST", body: { soundtrack } });
}

export async function requestContactSheet(episodeId: string, jobIds?: string[] | null): Promise<ContactSheetExportDto> {
  const body = jobIds && jobIds.length ? { jobIds } : {};
  const r = await api<{ export: ContactSheetExportDto }>(`/api/episodes/${encodeURIComponent(episodeId)}/contact-sheet`, { method: "POST", body });
  return r.export;
}

export async function requestKeptAssetExport(episodeId: string): Promise<KeptAssetExportDto> {
  const r = await api<{ export: KeptAssetExportDto }>(`/api/episodes/${encodeURIComponent(episodeId)}/export`, { method: "POST" });
  return r.export;
}

export type KeptSlotChoice = {
  slotId: string;
  position: number;
  jobId: string;
  label: string;
};

/** Current kept video choices, in slot order, for the Episode export panel. */
export function keptSlotChoices(episode: {
  slots: Array<{ id: string; position: number; kept_job_id: string | null; preset?: { name: string } | null }>;
}): KeptSlotChoice[] {
  return episode.slots
    .filter((s) => !!s.kept_job_id)
    .sort((a, b) => a.position - b.position)
    .map((s) => ({
      slotId: s.id,
      position: s.position,
      jobId: s.kept_job_id!,
      label: `#${s.position} ${s.preset?.name ?? "kept take"}`,
    }));
}
