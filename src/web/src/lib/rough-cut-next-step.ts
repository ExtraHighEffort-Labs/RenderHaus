import type { RoughCutOptions, RoughCutPlan } from "../../../shared/rough-cut-contracts";
import type { NextStep } from "./next-step";

export function roughCutNextStep(plan: RoughCutPlan | null, options: RoughCutOptions, rendering: boolean, burnUnavailable: boolean): NextStep | null {
  if (rendering) return { reason: "A render is already running." };
  if (!plan) return { reason: "Waiting for the current takes." };
  if (!plan.slots.length) return { reason: "Add a slot before continuing." };
  const missing = plan.slots.filter(s => !s.url).map(s => s.position);
  if (options.missing === "block" && missing.length) {
    const positions = missing.length === 1 ? `${missing[0]}` : `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}`;
    return { reason: `Slot${missing.length === 1 ? "" : "s"} ${positions} ${missing.length === 1 ? "has" : "have"} no usable take — choose Skip or Slate, or keep a take.`, action: { id: "skip", label: "Choose Skip" } };
  }
  if (options.missing === "skip" && missing.length === plan.slots.length) return { reason: "No usable takes to play or render. Choose Slate or keep a take.", action: { id: "slate", label: "Choose Slate" } };
  if (options.missing === "slate" && (!Number.isFinite(options.slateSeconds) || options.slateSeconds < 1 || options.slateSeconds > 5)) return { reason: "Slate duration must be between 1 and 5 seconds." };
  if (options.burnCaptions && burnUnavailable) return { reason: "Burn-in unavailable on this server.", action: { id: "disable-burn", label: "Turn off burn-in" } };
  return null;
}
