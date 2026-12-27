import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Set before importing any application module: this test must never use the checkout's data.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "elevenlabs-body-read-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const realFetch = globalThis.fetch;
const el = await import("../src/core/providers/elevenlabs.js");
const secrets = await import("../src/core/secrets.js");

before(() => secrets.setKey("elevenlabs", "el-body-read-test-key-0123456789"));
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

for (const withId of [true, false]) {
  test(`a 2xx audio body read failure preserves acceptance evidence ${withId ? "with" : "without"} a request ID`, async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(new ReadableStream({
        start(controller) { controller.error(new Error("stream broke")); },
      }), { status: 200, headers: { "content-type": "audio/mpeg", "character-cost": "17", ...(withId ? { "request-id": "req-body-error" } : {}) } });
    }) as typeof fetch;

    await assert.rejects(el.tts("voice1", { text: "hello", model_id: "eleven_flash_v2_5" }), (error: unknown) => {
      assert.ok(error instanceof el.TtsResponseBodyError);
      assert.equal(error.requestId, withId ? "req-body-error" : null);
      assert.equal(error.characterCost, 17);
      assert.equal(error.contentType, "audio/mpeg");
      return true;
    });
    assert.equal(calls, 1, "a paid request is never retried after body failure");
  });
}

test("charged credits require finite numeric, nondecreasing provider counters", async () => {
  let counters: [unknown, unknown] = [0, 0];
  globalThis.fetch = (async () => {
    const response = new Response("{}", { headers: { "content-type": "application/json" } });
    response.json = async () => ({ history: [{
      history_item_id: "history-1", request_id: "request-1", date_unix: 1,
      character_count_change_from: counters[0], character_count_change_to: counters[1],
    }], has_more: false });
    return response;
  }) as typeof fetch;
  for (const invalid of [["10", 20], [null, 20], [NaN, 20], [10, Infinity], [20, 10], [-1e308, 1e308]] as [unknown, unknown][]) {
    counters = invalid;
    assert.equal(await el.chargedCredits("request-1", "voice1"), null, `invalid counters ${String(invalid)}`);
  }
  counters = [10, 25];
  const valid = await el.chargedCredits("request-1", "voice1");
  assert.equal(valid?.credits, 15);
  assert.equal(valid?.changeFrom, 10);
  assert.equal(valid?.changeTo, 25);
  counters = [10, 10];
  assert.equal((await el.chargedCredits("request-1", "voice1"))?.credits, 0);
});
