import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import puppeteer, { type HTTPRequest } from "puppeteer-core";
import { createServer } from "vite";

// Each browser test starts its own Vite dev server + headless Chrome and runs beside ~830 other tests
// (--test-concurrency=4). Locally this takes 3-12s; small CI runners have hit 45-60s under load.
const BROWSER_TEST_TIMEOUT_MS = 180_000;

const browserPath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));

test("reuse waits for real edits and restores adaptive reference ratio", { skip: browserPath ? false : "Chrome/Chromium not installed", timeout: BROWSER_TEST_TIMEOUT_MS }, async () => {
  const server = await createServer({ configFile: "vite.config.ts", server: { port: 0, strictPort: false } });
  await server.listen();
  const url = server.resolvedUrls!.local[0];
  const browser = await puppeteer.launch({ executablePath: browserPath!, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
  try {
    for (const edit of ["picker", "text", "button"] as const) {
      const page = await browser.newPage();
      const pending: HTTPRequest[] = [];
      const estimates: Record<string, unknown>[] = [];
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (!path.startsWith("/api/")) { void request.continue(); return; }
        if (path.endsWith("/reuse")) { pending.push(request); return; }
        let data: unknown = {};
        if (path === "/api/status") data = { ready: true, keys: { minimax: { present: true }, elevenlabs: { present: true } } };
        else if (path === "/api/spend") data = { overall: { spentUsd: 0 } };
        else if (path === "/api/jobs") data = { jobs: [], next_cursor: null };
        else if (path === "/api/estimate/generate") {
          estimates.push(JSON.parse(request.postData()!));
          data = { estimate: { totalUsd: 0, lines: [] }, warnings: [], quote: { quoteId: "local-test-quote", expiresAt: Date.now() + 60_000 } };
        }
        void request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
      });
      await page.goto(`${url}generate?reuse=local-reuse-${edit}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('textarea[placeholder^="Describe the shot"]');
      await page.waitForFunction(() => document.body.textContent?.includes("Loading the frozen setup"));
      assert.ok(pending.length > 0);
      if (edit === "picker") {
        // Clicking an already selected option also leaves the setup untouched.
        await page.locator('button::-p-text(5s)').click();
        await page.locator('button::-p-text(Add a voiceover)').click();
        await page.waitForSelector('[role="dialog"]');
        await page.locator('[role="dialog"] button[aria-label="Close"]').click();
      } else if (edit === "text") {
        await page.type('textarea[placeholder^="Describe the shot"]', "My own shot");
      } else {
        await page.locator('button::-p-text(16:9)').click();
      }
      const snapshot = { job_id: `local-reuse-${edit}`, available: true, mode: "ref2va", prompt: "Saved shot", aspect: "adaptive", resolution: "768P", duration_s: 5, media: [], note: "Saved locally" };
      await Promise.all(pending.map((request) => request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(snapshot) }).catch(() => {})));
      await page.waitForFunction(() => document.body.textContent?.includes("Saved locally"));
      if (edit === "picker") {
        assert.equal(await page.$eval('textarea[placeholder^="Describe the shot"]', (e) => (e as HTMLTextAreaElement).value), "Saved shot");
        assert.equal(await page.$eval('button::-p-text(Auto)', (e) => e.classList.contains("on")), true);
        await page.waitForFunction(() => document.body.textContent?.includes("Estimated cost"));
        assert.equal(estimates.at(-1)?.aspect, "adaptive");
      } else {
        assert.match(await page.$eval(".tool-panel", (e) => e.textContent ?? ""), /Your edits were kept/);
        if (edit === "text") assert.equal(await page.$eval('textarea[placeholder^="Describe the shot"]', (e) => (e as HTMLTextAreaElement).value), "My own shot");
        else assert.equal(await page.$eval('button::-p-text(16:9)', (e) => e.classList.contains("on")), true);
      }
      await page.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
});
