export type PollFreshness = { failures: number; updatedAt: number | null };

export function pollSuccess(now: number): PollFreshness {
  return { failures: 0, updatedAt: now };
}

export function pollFailure(state: PollFreshness): PollFreshness {
  return { ...state, failures: state.failures + 1 };
}

export function pollDelay(baseMs: number, failures: number): number {
  // Cap the exponential delay at eight times the normal polling interval.
  return baseMs * Math.min(8, 2 ** Math.min(failures, 3));
}

export function pollFreshnessLabel(state: PollFreshness): string | null {
  if (!state.failures) return null;
  if (state.failures >= 3) return "Couldn't refresh — Retry";
  return state.updatedAt === null
    ? "Reconnecting…"
    : `Updated ${new Date(state.updatedAt).toLocaleTimeString()} · reconnecting…`;
}
