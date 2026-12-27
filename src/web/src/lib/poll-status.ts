import type { PollFreshness } from "./poll-freshness";

type Entry = { freshness: PollFreshness; retry: () => void };
const entries = new Map<symbol, Entry>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function reportPoll(id: symbol, entry: Entry | null) {
  if (entry?.freshness.failures) entries.set(id, entry);
  else entries.delete(id);
  notify();
}

export function subscribePolls(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function failedPolls(): Entry[] {
  return [...entries.values()].sort((a, b) => b.freshness.failures - a.freshness.failures);
}
