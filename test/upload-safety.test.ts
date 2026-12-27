import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "h3-upload-safety-"));
process.env.H3_STUDIO_DATA_DIR = path.join(tmp, "data");
const { ensureDirs, paths } = await import("../src/core/paths.js");
const { saveUpload } = await import("../src/core/services.js");
const { app } = await import("../src/server/app.js");
ensureDirs();

test("a rejected media upload leaves no untracked file or directory", async () => {
  await assert.rejects(saveUpload("bad.mp4", Buffer.from("not a video")));
  assert.deepEqual(fs.readdirSync(paths.uploads), []);
});

test("oversized upload requests are rejected before multipart parsing", async () => {
  const res = await app.fetch(new Request("http://localhost:4310/api/uploads", {
    method: "POST",
    headers: {
      host: "localhost:4310",
      "x-h3-studio": "1",
      "content-length": String(250 * 1024 * 1024 + 1),
      "content-type": "multipart/form-data; boundary=example",
    },
    body: "not a multipart body",
  }));
  assert.equal(res.status, 413);
  assert.equal((await res.json() as { code: string }).code, "payload_too_large");
  assert.deepEqual(fs.readdirSync(paths.uploads), []);
});

test("concurrent uploads are rejected before reading another body", async () => {
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const pending = Array.from({ length: 3 }, () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controllers.push(controller); } });
    return app.fetch(new Request("http://localhost:4310/api/uploads", {
      method: "POST", headers: { host: "localhost:4310", "x-h3-studio": "1" }, body, duplex: "half",
    } as RequestInit));
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const response = await app.fetch(new Request("http://localhost:4310/api/uploads", {
    method: "POST", headers: { host: "localhost:4310", "x-h3-studio": "1" }, body: "unused",
  }));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "5");
  controllers.forEach((controller) => controller.close());
  await Promise.all(pending);
});
