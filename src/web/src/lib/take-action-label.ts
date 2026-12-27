/** A list action opens price review; a drawer price is always provisional. */
export const TAKE_ACTION_PRICE_TITLE = "Shows the current estimate before anything is charged";
export function takeActionEstimateLabel(total: number | null, kind: "reroll" | "upscale"): string {
  const amount = total != null && Number.isFinite(total) ? `est. $${total.toFixed(2)}` : "Estimate unavailable";
  return kind === "upscale" ? `${amount} · 2K includes input-material charges` : amount;
}
