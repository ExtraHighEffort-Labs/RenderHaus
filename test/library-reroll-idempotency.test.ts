import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

// Each browser test starts its own Vite dev server + headless Chrome and runs beside ~830 other tests
// (--test-concurrency=4). Locally this takes 3-12s; small CI runners have hit 45-60s under load.
const BROWSER_TEST_TIMEOUT_MS = 180_000;

const browserPath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));

test("Library retains uncertain reroll keys across jobs and retires only admitted keys", { skip: browserPath ? false : "Chrome/Chromium not installed", timeout: BROWSER_TEST_TIMEOUT_MS }, async () => {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "library-reroll-vite-"));
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    server = await createServer({
      configFile: "vite.config.ts", cacheDir, server: { port: 0, strictPort: false },
      plugins: [{ name: "block-test-backend-proxy", configureServer(vite) {
        for (const route of ["/api", "/files"]) vite.middlewares.use(route, (_req, res) => { res.statusCode = 503; res.end(); });
      } }],
    });
    await server.listen();
    browser = await puppeteer.launch({ executablePath: browserPath!, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    const page = await browser.newPage();
    const attempts: { jobId: string; key: string }[] = [];
    const jobs = ["A", "B"].map((id) => ({
      id, label: `Take ${id}`, provider: "minimax", kind: "h3_generate", status: "succeeded",
      verdict: null, created_at: Date.now(), params: {}, estimate_usd: 1, actual_usd: null,
      provenance: { operation: "generate", rootJobId: id, retryOf: null, motionPresetId: null, motionPresetVersion: null, characterId: null, lookRevisionId: null, compilerVersion: "test", manifestSha256: "test", rateVersion: null }, is_current_keeper: false, outputs: [],
    }));
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (!path.startsWith("/api/")) { void request.continue(); return; }
      let data: unknown = {};
      if (path === "/api/status") data = { ready: true, keys: { minimax: { present: true }, elevenlabs: { present: true } } };
      else if (path === "/api/spend") data = { overall: { spentUsd: 0 } };
      else if (path === "/api/jobs") data = { jobs, total: jobs.length, limit: 50, next_cursor: null };
      else if (path.startsWith("/api/estimate/reroll/")) data = { quote: { quoteId: "local-quote" }, estimate: { totalUsd: 1, lines: [{ label: "Video", qty: 1, unit: "take", rate: 1, usd: 1 }], notes: [] } };
      else if (/^\/api\/jobs\/[AB]\/reroll$/.test(path)) {
        const jobId = path.split("/")[3];
        const body = JSON.parse(request.postData()!);
        attempts.push({ jobId, key: body.idempotencyKey });
        // Simulate an uncertain response for each job; no request leaves this browser.
        if (attempts.filter((attempt) => attempt.jobId === jobId).length === 1) {
          void request.abort("failed");
          return;
        }
        data = { job: { id: `admitted-${jobId}` } };
      }
      void request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
    });
    await page.goto(`${server.resolvedUrls!.local[0]}library`, { waitUntil: "domcontentloaded" });
    const waitForLibrary = () => page.waitForFunction(() =>
      !!document.querySelector('input[placeholder="Search labels and saved params"]') && document.querySelectorAll("article").length === 2,
    );
    await waitForLibrary();

    const submit = async (jobId: string, succeeds: boolean) => {
      await page.$$eval("article", (cards, id) => {
        const card = cards.find((item) => item.textContent?.includes(`Take ${id}`));
        const button = [...(card?.querySelectorAll("button") ?? [])].find((item) => item.textContent?.includes("Reroll…"));
        if (!button) throw new Error(`Reroll button missing for ${id}`);
        button.click();
      }, jobId);
      await page.waitForFunction((id) => document.body.textContent?.includes(`Reroll ${id} at the current rate`), {}, jobId);
      await page.locator("button::-p-text(Confirm reroll)").click();
      if (succeeds) await page.waitForFunction(() => !document.body.textContent?.includes("Confirm reroll"));
      else {
        await page.waitForSelector(".field-error");
        await page.locator("button::-p-text(Cancel)").click();
      }
    };

    await submit("A", false);
    await page.evaluate(() => { history.pushState(null, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await page.waitForFunction(() => [...document.querySelectorAll("h2")].some((heading) => heading.textContent === "Recent takes"));
    await page.evaluate(() => { history.pushState(null, "", "/library"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await waitForLibrary();
    await submit("B", false);
    await submit("B", true);
    await submit("A", true);
    await submit("A", true);
    assert.deepEqual(attempts.map((a) => a.jobId), ["A", "B", "B", "A", "A"]);
    assert.ok(attempts[0].key);
    assert.notEqual(attempts[0].key, attempts[1].key);
    assert.equal(attempts[1].key, attempts[2].key, "B retries its uncertain operation");
    assert.equal(attempts[0].key, attempts[3].key, "A survives B's failure and admission");
    assert.notEqual(attempts[3].key, attempts[4].key, "A admission retires only A's key");
  } finally {
    await browser?.close();
    await server?.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
