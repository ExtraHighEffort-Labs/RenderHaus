// Pure web-side output selection for I11 delivery variants. This module has no runtime
// imports, so the root bridge can reuse it in Library/Episode without pulling server code.

export type SelectableOutput = {
  url: string;
  name: string;
  role?: string;
  /** Public job output uses snake_case; keep camelCase as a tolerated legacy/alias field. */
  variant_id?: string | null;
  variantId?: string;
};

export type SelectableJob = {
  outputs: SelectableOutput[];
  delivery?: { selectedId?: string | null } | null;
};

export type PrimaryOutput<T extends SelectableOutput> = {
  output: T | null;
  source: "selected-delivery" | "historical-main" | "missing-selected" | "none";
  selectedVariantId: string | null;
  missingSelected: boolean;
  reason: string | null;
};

/**
 * Resolve the exact output a player/download should use.
 *
 * - An explicit `delivery.selectedId` selects only the output whose `variant_id` (public
 *   snake_case) or `variantId` alias matches. A missing selected output returns
 *   `missing-selected` with no output; it never silently falls back to another variant or
 *   the historical main take.
 * - With no selection, the historical `role:"main"` output is used.
 * - The original main output is never mutated by this helper.
 */
export function resolvePrimaryOutput<T extends SelectableOutput>(job: { outputs: T[]; delivery?: { selectedId?: string | null } | null }): PrimaryOutput<T> {
  const selectedId = typeof job.delivery?.selectedId === "string" && job.delivery.selectedId.trim() ? job.delivery.selectedId : null;
  if (selectedId) {
    const selected = job.outputs.find((o) => o.variant_id === selectedId || o.variantId === selectedId);
    if (selected) return { output: selected, source: "selected-delivery", selectedVariantId: selectedId, missingSelected: false, reason: null };
    return {
      output: null,
      source: "missing-selected",
      selectedVariantId: selectedId,
      missingSelected: true,
      reason: `Selected delivery variant ${selectedId} is not present in this take's outputs. The historical main take is preserved but is not substituted.`,
    };
  }
  const main = job.outputs.find((o) => o.role === "main");
  if (main) return { output: main, source: "historical-main", selectedVariantId: null, missingSelected: false, reason: null };
  return { output: null, source: "none", selectedVariantId: null, missingSelected: false, reason: "This take has no playable output." };
}
