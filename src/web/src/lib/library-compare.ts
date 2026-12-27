// Library Compare selection helpers. They are pure so selection/invalidation behavior is
// testable without a DOM.

export const COMPARE_MIN_TAKES = 2;
export const COMPARE_MAX_TAKES = 4;

/** Keep only ids that are still present and selectable, without duplicates, capped at four. */
export function pruneSelection(selection: readonly string[], selectableIds: readonly string[]): string[] {
  const allowed = new Set(selectableIds);
  const out: string[] = [];
  for (const id of selection) {
    if (!allowed.has(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= COMPARE_MAX_TAKES) break;
  }
  return out;
}

/** Toggle one take; non-selectable ids are ignored and the 2–4 constraint is never weakened. */
export function toggleSelection(selection: readonly string[], id: string, selectable: boolean): string[] {
  if (!selectable) return [...selection];
  if (selection.includes(id)) return selection.filter((existing) => existing !== id);
  if (selection.length >= COMPARE_MAX_TAKES) return [...selection];
  return [...selection, id];
}

/** Mounting requires 2–4 selected takes. */
export function canCompare(selection: readonly string[]): boolean {
  return selection.length >= COMPARE_MIN_TAKES && selection.length <= COMPARE_MAX_TAKES;
}
