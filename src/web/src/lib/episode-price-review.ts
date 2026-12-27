import type { CostEstimate, SlotRunEstimate } from "./api";

export type CustomSlotAction = "run" | "voice" | "video";

/** Compare the amounts the selected action can spend, including whether video is provisional. */
export function customPriceChange(action: CustomSlotAction, reviewed: SlotRunEstimate, fresh: SlotRunEstimate): { before: string; after: string } | null {
  const amounts = (value: SlotRunEstimate) => ({
    voice: action === "video" ? null : value.voice?.estimate.totalUsd ?? null,
    video: action === "voice" ? null : value.customVideo?.estimate.totalUsd ?? null,
    provisional: action === "voice" ? null : value.customVideo?.provisional ?? null,
  });
  const before = JSON.stringify(amounts(reviewed));
  const after = JSON.stringify(amounts(fresh));
  return before === after ? null : { before, after };
}

/** Preserve the server quote lines for the paid-action review. */
export function slotPriceReview(value: SlotRunEstimate, action: CustomSlotAction) {
  const parts: { name: string; provisional: boolean; worstCaseSeconds: number | null; estimate: CostEstimate }[] = [];
  if (action !== "video" && value.voice) parts.push({ name: "Voice", provisional: false, worstCaseSeconds: null, estimate: value.voice.estimate });
  const video = value.video ?? value.customVideo;
  if (action !== "voice" && video) parts.push({ name: "Video", provisional: video.provisional, worstCaseSeconds: video.worstCaseSeconds ?? null, estimate: video.estimate });
  return { parts, totalUsd: parts.length ? parts.reduce((sum, part) => sum + part.estimate.totalUsd, 0) : null, provisional: parts.some((part) => part.provisional) };
}
