/**
 * Module-level RenderHaus Cloud flag for pure helpers (next-step builders) that have no React
 * context. `App` sets it from `/api/status`; components should prefer `isCloudStatus(status)`.
 */
let cloudMode = false;

export function setCloudMode(next: boolean): void {
  cloudMode = next;
}

export function isCloudMode(): boolean {
  return cloudMode;
}

/** Copy used wherever self-host would say "connect your API key". */
export function cloudUnavailable(providerName: string): string {
  return `${providerName} isn't available on RenderHaus Cloud right now.`;
}
