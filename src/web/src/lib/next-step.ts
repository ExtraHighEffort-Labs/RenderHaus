// Shared "why can't I do this yet" contract (U3). For each primary or paid control a page
// derives the single most important reason the control is blocked right now and, where one
// exists, one direct action that fixes it. Derivation stays in pure, node-tested functions
// over page state; the page maps `action.id` to its own handler and NextStepHint renders it.

export type NextStepAction = {
  /** Page-local id the page maps to a handler, e.g. "focus-citation" or "connect-elevenlabs". */
  id: string;
  label: string;
};

export type NextStep = {
  reason: string;
  action?: NextStepAction;
};

export type NextStepCheck = NextStep | null | undefined | false;

/** Checks are listed in priority order; the first blocking one wins. */
export function firstNextStep(...checks: NextStepCheck[]): NextStep | null {
  for (const check of checks) if (check) return check;
  return null;
}
