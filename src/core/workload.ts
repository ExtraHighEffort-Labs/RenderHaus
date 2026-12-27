export class WorkloadError extends Error {}

type AcquireOptions = { signal?: AbortSignal; timeoutMs?: number; critical?: boolean };

/** A bounded, FIFO semaphore for process-local work. */
export class WorkloadLimiter {
  private active = 0;
  private maxSeen = 0;
  private rejected = 0;
  private totalWaitedMs = 0;
  private lastRejection = 0;
  private queue: { start: number; grant: () => void; reject: (error: Error) => void }[] = [];

  constructor(readonly name: string, readonly limit: number, readonly maxQueue = 100) {
    if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(maxQueue) || maxQueue < 0) {
      throw new Error("Invalid workload limiter configuration.");
    }
  }

  acquire(options: AcquireOptions = {}): Promise<() => void> {
    const { signal, timeoutMs, critical } = options;
    if (signal?.aborted) return Promise.reject(new Error(`${this.name} acquisition aborted.`));
    if (this.active < this.limit && this.queue.length === 0) return Promise.resolve(this.take());
    if (!critical && this.queue.length >= this.maxQueue) {
      this.rejected++;
      this.lastRejection = Date.now();
      return Promise.reject(new WorkloadError(`${this.name} workload queue is full; try again later.`));
    }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const entry = {
        start: Date.now(),
        grant: () => {
          cleanup();
          this.totalWaitedMs += Date.now() - entry.start;
          resolve(this.take());
        },
        reject: (error: Error) => {
          const index = this.queue.indexOf(entry);
          if (index < 0) return;
          this.queue.splice(index, 1);
          cleanup();
          this.totalWaitedMs += Date.now() - entry.start;
          this.rejected++;
          this.lastRejection = Date.now();
          reject(error);
        },
      };
      const abort = () => entry.reject(new Error(`${this.name} acquisition aborted.`));
      this.queue.push(entry);
      signal?.addEventListener("abort", abort, { once: true });
      if (!critical && timeoutMs !== undefined) timer = setTimeout(() => entry.reject(new WorkloadError(`${this.name} workload wait timed out.`)), timeoutMs);
    });
  }

  private take(): () => void {
    this.active++;
    this.maxSeen = Math.max(this.maxSeen, this.active);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.queue.shift()?.grant();
    };
  }

  async run<T>(fn: () => Promise<T>, options: AcquireOptions = {}): Promise<T> {
    const release = await this.acquire(options);
    try { return await fn(); } finally { release(); }
  }

  stats(now = Date.now()) {
    return {
      limit: this.limit, active: this.active, queued: this.queue.length, maxSeen: this.maxSeen,
      rejected: this.rejected, totalWaitedMs: this.totalWaitedMs,
      oldestQueuedMs: this.queue.length ? now - this.queue[0].start : 0,
      lastRejection: this.lastRejection || null,
    };
  }
}

export const mediaLimiter = new WorkloadLimiter("media", 2);
export const renderLimiter = new WorkloadLimiter("media render", 1);
export const uploadLimiter = new WorkloadLimiter("provider upload", 2);
export const downloadLimiter = new WorkloadLimiter("provider download", 2);
export const dashboardUploadLimiter = new WorkloadLimiter("dashboard upload", 3, 0);

const throttles: Record<string, number> = {};
export function countThrottle(provider: string, callType: string): void {
  const key = `${provider}.${callType}`;
  throttles[key] = (throttles[key] ?? 0) + 1;
}

export function getWorkloadStats() {
  return {
    limiters: { media: mediaLimiter.stats(), render: renderLimiter.stats(), upload: uploadLimiter.stats(), download: downloadLimiter.stats(), dashboardUpload: dashboardUploadLimiter.stats() },
    throttles: { ...throttles },
  };
}

export function workloadHealth(stats: ReturnType<typeof getWorkloadStats>, now = Date.now()) {
  const names = { media: "media", render: "media render", upload: "provider upload", download: "provider download", dashboardUpload: "dashboard upload" };
  const issues: string[] = [];
  for (const [key, name] of Object.entries(names)) {
    const state = stats.limiters[key as keyof typeof stats.limiters];
    if (state.oldestQueuedMs > 120_000) issues.push(`${name} queue waiting ${Math.floor(state.oldestQueuedMs / 60_000)} min`);
    if (state.lastRejection !== null && now - state.lastRejection < 3_600_000) {
      issues.push(`${name} recently rejected work (total ${state.rejected})`);
    }
  }
  return { id: "workload" as const, status: issues.length ? "warn" as const : "ok" as const, value: stats,
    threshold: { queueMs: 120_000, rejectionWindowMs: 3_600_000 },
    message: issues.length ? `${issues.join("; ")}.` : "Workload limits are healthy." };
}
