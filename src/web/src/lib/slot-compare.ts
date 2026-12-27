import type { Verdict } from "./api";

export type KeepPlan = {
  prior: { keeper: string | null; verdicts: Record<string, Verdict> };
  applied: { keeper: string | null; verdicts: Record<string, Verdict> };
};

/** Describe every actual change in the server's simulated keeper transaction. */
export function explainSlotKeep(plan: KeepPlan, targetId: string, names: Record<string, string>): string {
  const name = (id: string) => names[id] ? `${names[id]} (${id})` : id;
  const parts = [`${name(targetId)} becomes the slot keeper.`];
  for (const [id, before] of Object.entries(plan.prior.verdicts)) {
    const after = plan.applied.verdicts[id];
    if (id === targetId || before === after) continue;
    const role = id === plan.prior.keeper ? " (current keeper)" : "";
    parts.push(after === "superseded"
      ? `${name(id)}${role} becomes superseded.`
      : `${name(id)}${role} loses its ${before ?? "empty"} verdict${after ? ` and becomes ${after}` : ""}.`);
  }
  if (!plan.prior.keeper) parts.push("There is no current slot keeper.");
  parts.push("Spend and files stay.");
  return parts.join(" ");
}
