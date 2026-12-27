export type LineageView<T> = { jobId: string | null; data: T | null; error: string | null };

/** Keep each lineage result bound to the most recent open action and filter view. */
export function createLineageLoader<T>(
  load: (jobId: string) => Promise<T>,
  publish: (view: LineageView<T>) => void,
  currentView: () => string | number,
) {
  let selected: string | null = null;
  let generation = 0;
  let active = true;
  const empty = () => ({ jobId: null, data: null, error: null });

  const clear = () => {
    selected = null;
    generation++;
    if (active) publish(empty());
  };
  return {
    clear,
    dispose() { active = false; generation++; },
    toggle(jobId: string) {
      if (!active) return;
      if (selected === jobId) { clear(); return; }
      selected = jobId;
      const request = ++generation;
      const view = currentView();
      const isCurrent = () => active && generation === request && currentView() === view;
      publish({ jobId, data: null, error: null });
      void Promise.resolve().then(() => load(jobId)).then(
        (data) => { if (isCurrent()) publish({ jobId, data, error: null }); },
        (error: unknown) => { if (isCurrent()) publish({ jobId, data: null, error: (error as Error).message }); },
      );
    },
  };
}
