import { firstNextStep, type NextStep } from "./next-step";

export function compareNextStep(count: number): NextStep | null {
  return firstNextStep(
    count < 2 && { reason: "Select at least two finished videos to compare." },
    count > 4 && { reason: "Select no more than four takes to compare." },
  );
}

export function verdictNextStep(status: string, busy: boolean): NextStep | null {
  return firstNextStep(
    ["waiting", "queued", "submitting", "submitted", "processing", "downloading"].includes(status) &&
      { reason: "Wait for this take to finish before reviewing it." },
    status !== "succeeded" && !["waiting", "queued", "submitting", "submitted", "processing", "downloading"].includes(status) &&
      { reason: "Only finished takes can be kept or killed." },
    busy && { reason: "Wait for the verdict to finish saving." },
  );
}
export function rerollNextStep(hasProvenance: boolean, busy: boolean): NextStep | null {
  return firstNextStep(
    !hasProvenance && { reason: "This take has no frozen inputs; create a new setup instead." },
    busy && { reason: "Wait for the current reroll quote." },
  );
}
export function selectionNextStep(reason: string | null, selected: boolean, count: number): NextStep | null {
  return firstNextStep(reason ? { reason } : null, !selected && count >= 4 && { reason: "Clear a selection before adding another take." });
}

/** A new paid request can duplicate an unresolved submission. */
export function unknownOutcomeRerollHint(error: string | null): NextStep | null {
  return error?.startsWith("SUBMISSION_UNKNOWN") ? {
    reason: "The original request's outcome is unknown and may already have been charged. Verify it first in Settings → Budget & rates.",
    action: { id: "budget", label: "Open Budget & rates" },
  } : null;
}
