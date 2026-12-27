import { usd } from "./format";
export function reviewCostLabel(job: { actual_usd: number | null; estimate_usd: number; actual: { evidence?: string; provisional?: boolean } | null }, precision = 2): string {
  const evidence = job.actual?.evidence;
  const unknown = job.actual_usd == null || evidence === "unknown" || (job.actual_usd === 0 && evidence !== "confirmed_zero" && evidence !== "usage_calculated");
  if (unknown) return job.estimate_usd > 0 ? `est ${usd(job.estimate_usd, precision)}` : "Unknown";
  const provisional = job.actual?.provisional || evidence === "request_estimate" || evidence === "partial";
  return `${usd(job.actual_usd!, precision)}${provisional ? " · provisional" : ""}`;
}
/** Pair the amount with the evidence behind it without implying an unknown cost is settled. */
export function reviewCostBasis(job: { actual_usd: number | null; estimate_usd: number; actual: { basis?: string; evidence?: string; provisional?: boolean } | null }): string {
  const label = reviewCostLabel(job);
  if (label === "Unknown") return "Cost unknown";
  if (label.startsWith("est ")) return "estimate";
  return job.actual?.basis ?? "Cost basis unknown";
}
