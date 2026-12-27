/** Tracks pages requested by the user, including a load-more still in flight. */
export function createLibraryPageDepth() {
  let loaded = 1;
  let requested = 1;
  return {
    reset() { loaded = 1; requested = 1; },
    // A failed refresh may leave an outstanding reservation; retrying load-more
    // requests that same page rather than reserving another one.
    reserveNext() { requested = Math.max(requested, loaded + 1); },
    completeNext() { loaded++; requested = loaded; },
    cancelNext() { requested = loaded; },
    reconciled(actual: number) { loaded = actual; requested = actual; },
    get requested() { return requested; },
  };
}
