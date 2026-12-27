import { test, after } from "node:test";
import assert from "node:assert/strict";
import { api, ApiError } from "../src/web/src/lib/api.js";

const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; });

test("the web client preserves structured errors and exposes legacy error text to template controls", async () => {
  globalThis.fetch = (async (url: any, init: any) => {
    assert.equal(url, "/api/jobs/preset");
    assert.equal(init.headers["X-H3-Studio"], "1");
    return new Response(JSON.stringify({ error: "Connect both providers in Settings.", code: "keys_missing", missing: ["minimax"] }), { status: 412 });
  }) as typeof fetch;
  await assert.rejects(api("/api/jobs/preset", { body: {} }), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 412);
    assert.equal(error.body.message, "Connect both providers in Settings.");
    assert.equal(error.message, error.body.message);
    assert.deepEqual(error.body.missing, ["minimax"]);
    return true;
  });
});

test("an explicit error message and its validation fields survive the web adapter", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Compatibility text", message: "Review the changed request.", code: "INVALID_TEMPLATE_INPUT", fields: ["duration"], retryable: false }), { status: 422 })) as typeof fetch;
  await assert.rejects(api("/api/jobs/preset", { body: {} }), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.message, "Review the changed request.");
    assert.equal(error.body.message, error.message);
    assert.deepEqual(error.body.fields, ["duration"]);
    assert.equal(error.body.retryable, false);
    return true;
  });
});
