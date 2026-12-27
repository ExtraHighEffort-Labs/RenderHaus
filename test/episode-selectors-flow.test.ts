import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import puppeteer, { type HTTPRequest } from "puppeteer-core";
import { createServer } from "vite";

// Each browser test starts its own Vite dev server + headless Chrome and runs beside ~830 other tests
// (--test-concurrency=4). Locally this takes 3-12s; small CI runners have hit 45-60s under load.
const BROWSER_TEST_TIMEOUT_MS = 180_000;

const browserPath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));

test("character and video selections can revert while their previous save is in flight", { skip: browserPath ? false : "Chrome/Chromium not installed", timeout: BROWSER_TEST_TIMEOUT_MS }, async () => {
  // Intercepted requests are mocked in the browser; never forward a late request to a live backend.
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "episode-selectors-vite-"));
  const server = await createServer({ configFile: "vite.config.ts", cacheDir, server: { port: 0, strictPort: false }, plugins: [{ name: "block-test-api-proxy", configureServer(vite) { vite.middlewares.use("/api", (_req, res) => { res.statusCode = 503; res.end(); }); } }] });
  await server.listen();
  const browser = await puppeteer.launch({ executablePath: browserPath!, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
  try {
    for (const field of ["preset_id", "video_mode"] as const) {
      const page = await browser.newPage();
      const writes: Record<string, unknown>[] = [];
      let held: HTTPRequest | undefined;
      let firstReceived!: () => void;
      const firstRequest = new Promise<void>((resolve) => { firstReceived = resolve; });
      const presets = [
        { id: "a", name: "Alpha", role: "", ref_images: [], voice_id: null },
        { id: "b", name: "Beta", role: "", ref_images: [], voice_id: null },
      ];
      let slot: Record<string, any> = { id: `slot-${field}`, position: 1, state: "draft", preset_id: "a", preset: presets[0], video_mode: "ref2va", source_video: null, script: "Line", citation: "Source", notes: "", blockers: [], takes: [], template: null, waiting_videos: [] };
      const episode = () => ({ id: "ep-test", title: "Test", slots: [slot], progress: { kept: 0, total: 1, pct: 0 }, spent_usd: 0, reserved_usd: 0, legacy_usd: 0 });
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (!path.startsWith("/api/")) { void request.continue(); return; }
        if (request.method() === "PATCH" && path === `/api/slots/slot-${field}`) {
          const patch = JSON.parse(request.postData()!);
          writes.push(patch);
          if (writes.length === 1) { held = request; firstReceived(); return; }
          slot = { ...slot, ...patch };
          void request.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ episode: episode() }) });
          return;
        }
        let data: unknown = {};
        if (path === "/api/status") data = { ready: true, keys: { minimax: { present: true }, elevenlabs: { present: true } } };
        else if (path === "/api/spend") data = { overall: { spentUsd: 0 } };
        else if (path === "/api/jobs") data = { jobs: [], next_cursor: null };
        else if (path === "/api/presets") data = { presets };
        else if (path === "/api/episodes/ep-test") data = { episode: episode() };
        else if (path.endsWith("/estimate")) data = { blockers: [], warnings: [], voice: null, customVideo: null };
        void request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
      });
      await page.goto(`${server.resolvedUrls!.local[0]}episodes/ep-test`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("select.select");
      if (field === "preset_id") {
        await page.select("select.select", "b");
        await page.waitForFunction(() => (document.querySelector("select.select") as HTMLSelectElement)?.value === "b");
      } else {
        await page.locator('button::-p-text(Recast)').click();
        await page.waitForFunction(() => [...document.querySelectorAll('button[role="tab"]')].some((e) => e.textContent?.trim() === "Recast" && e.getAttribute("aria-selected") === "true"));
      }
      await firstRequest;
      assert.ok(held, "the first PATCH remains in flight");
      if (field === "preset_id") {
        await page.select("select.select", "a");
        await page.waitForFunction(() => (document.querySelector("select.select") as HTMLSelectElement)?.value === "a");
      } else {
        await page.locator('button::-p-text(References)').click();
        await page.waitForFunction(() => [...document.querySelectorAll('button[role="tab"]')].some((e) => e.textContent?.trim() === "References" && e.getAttribute("aria-selected") === "true"));
      }
      const reverted = page.waitForResponse((response) => response.request().method() === "PATCH" && JSON.parse(response.request().postData() ?? "{}")[field] === (field === "preset_id" ? "a" : "ref2va"));
      const firstPatch = writes[0];
      slot = { ...slot, ...firstPatch };
      await held!.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ episode: episode() }) });
      await reverted;
      assert.deepEqual(writes.map((w) => w[field]), field === "preset_id" ? ["b", "a"] : ["recast", "ref2va"]);
      assert.equal(slot[field], field === "preset_id" ? "a" : "ref2va");
      await page.close();
    }
  } finally {
    await browser.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
