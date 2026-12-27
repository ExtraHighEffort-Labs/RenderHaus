import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-timeout-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const { isRetryableProviderReadError, ProviderError, withReadRetry, withRetry } = await import("../src/core/providers/errors.js");

test("read timeouts retry within their attempt limit; aborts and business errors do not", async () => {
  const timeout = new DOMException("deadline", "TimeoutError");
  let attempts = 0;
  assert.equal(await withReadRetry(async () => {
    if (++attempts === 1) throw timeout;
    return "ok";
  }, 2, 0), "ok");
  assert.equal(attempts, 2);
  assert.equal(isRetryableProviderReadError(timeout), true);
  for (const error of [new DOMException("canceled", "AbortError"), new ProviderError("minimax", 400, "bad", "bad request", false)]) {
    attempts = 0;
    await assert.rejects(withReadRetry(async () => { attempts++; throw error; }, 3, 0), (e: unknown) => e === error);
    assert.equal(attempts, 1);
  }
  attempts = 0;
  await assert.rejects(withRetry(async () => { attempts++; throw timeout; }, 3, 0), (e: unknown) => e === timeout);
  assert.equal(attempts, 1, "non-read operations do not gain timeout retries");
});

test("MiniMax task reads retry timeouts, bounded reads and paid creates do not", async () => {
  const realFetch = globalThis.fetch;
  try {
    const { setKey } = await import("../src/core/secrets.js");
    const minimax = await import("../src/core/providers/minimax.js");
    setKey("minimax", "test-timeout-key-123456789");
    let requests = 0;
    globalThis.fetch = (async () => {
      if (++requests === 1) throw new DOMException("deadline", "TimeoutError");
      return new Response(JSON.stringify({ task: { id: "task-1", status: "running" } }), { status: 200 });
    }) as typeof fetch;
    assert.equal((await minimax.queryTask("task-1", { attempts: 2 })).id, "task-1");
    assert.equal(requests, 2);

    globalThis.fetch = (async () => { requests++; throw new DOMException("deadline", "TimeoutError"); }) as typeof fetch;
    requests = 0;
    await assert.rejects(minimax.queryTask("task-1", { attempts: 1 }), { name: "TimeoutError" });
    assert.equal(requests, 1);
    requests = 0;
    await assert.rejects(minimax.createVideoTask({ model: minimax.H3_MODEL, content: [{ type: "text", text: "test" }], duration: 5, resolution: "768P" }), { name: "TimeoutError" });
    assert.equal(requests, 1, "uncertain paid submission must not be sent twice");
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("throttled reads honour Retry-After and create 429 is never resubmitted", async () => {
  const { retryAfterMs } = await import("../src/core/providers/errors.js");
  const { getWorkloadStats } = await import("../src/core/workload.js");
  assert.equal(retryAfterMs("2", 0), 2000);
  assert.equal(retryAfterMs("Thu, 01 Jan 1970 00:00:03 GMT", 1000), 2000);
  let attempts = 0;
  const start = Date.now();
  await withReadRetry(async () => {
    if (++attempts === 1) throw new ProviderError("minimax", 429, "rate", "rate", true, "0.03");
  }, 2, 0);
  assert.ok(Date.now() - start >= 25);
  const realFetch = globalThis.fetch;
  try {
    const { setKey } = await import("../src/core/secrets.js");
    const minimax = await import("../src/core/providers/minimax.js");
    setKey("minimax", "test-rate-key-123456789");
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return new Response("{}", { status: 429, headers: { "retry-after": "1" } });
    }) as typeof fetch;
    const before = getWorkloadStats().throttles["minimax.task"] ?? 0;
    await assert.rejects(minimax.queryTask("task", { attempts: 1 }));
    assert.equal(getWorkloadStats().throttles["minimax.task"], before + 1);
    requests = 0;
    await assert.rejects(minimax.createVideoTask({ model: minimax.H3_MODEL, content: [{ type: "text", text: "test" }], duration: 5, resolution: "768P" }));
    assert.equal(requests, 1);
    const elevenlabs = await import("../src/core/providers/elevenlabs.js");
    setKey("elevenlabs", "test-rate-key-987654321");
    requests = 0;
    await assert.rejects(elevenlabs.tts("voice", { text: "test", model_id: "test" }));
    assert.equal(requests, 1, "speech submission is not repeated");
  } finally {
    globalThis.fetch = realFetch;
  }
});
