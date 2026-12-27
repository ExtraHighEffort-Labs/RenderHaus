import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { promisify } from "node:util";
import { mediaLimiter, renderLimiter } from "./workload.js";

const exec = promisify(execFile);
const criticalMedia = new AsyncLocalStorage<boolean>();
export type MediaLane = "quick" | "render";

// Propagate paid-result priority through helpers without changing request-path behavior.
export function withCriticalMedia<T>(fn: () => Promise<T>): Promise<T> {
  return criticalMedia.run(true, fn);
}

export async function withMediaProcess<T>(lane: MediaLane, fn: () => Promise<T>): Promise<T> {
  const options = criticalMedia.getStore() ? { critical: true } : { timeoutMs: 300_000 };
  const run = () => mediaLimiter.run(fn, options);
  return lane === "quick" ? run() : renderLimiter.run(run, options);
}

export async function runMedia(lane: MediaLane, bin: string, args: string[], options: any): Promise<{ stdout: any; stderr: any }> {
  return withMediaProcess(lane, () => exec(bin, args, options) as any);
}
