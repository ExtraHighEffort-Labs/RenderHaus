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

// All API responses are intercepted locally; neither the server nor a provider is contacted.
test("template actions require a second review after their displayed price changes", { skip: browserPath ? false : "Chrome/Chromium not installed", timeout: BROWSER_TEST_TIMEOUT_MS }, async () => {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "episode-template-vite-"));
  const server = await createServer({ configFile: "vite.config.ts", cacheDir, server: { port: 0, strictPort: false }, plugins: [{ name: "block-test-api-proxy", configureServer(vite) { vite.middlewares.use("/api", (_req, res) => { res.statusCode = 503; res.end(); }); } }] });
  await server.listen();
  const browser = await puppeteer.launch({ executablePath: browserPath!, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
  try {
    for (const scenario of [
      { action: "run", changed: "voice", requiresReview: true }, { action: "run", changed: "video", requiresReview: true },
      { action: "voice", changed: "voice", requiresReview: true }, { action: "voice", changed: "video", requiresReview: false }, { action: "run", changed: "none", requiresReview: false },
      { action: "voice", changed: "none", requiresReview: false },
    ] as const) {
      const page = await browser.newPage();
      page.setDefaultTimeout(15_000);
      // First load compiles the Vite bundle; loaded CI runners need far longer than an action does.
      page.setDefaultNavigationTimeout(30_000);
      let price = { voice: 0.10, video: 1.20 };
      let changeOnAction = scenario.changed !== "none";
      const submitted: { path: string; body: any }[] = [];
      const slot = { id: "slot", position: 1, state: "ready", preset_id: null, preset: null, script: "A reviewed line", citation: "Source", notes: "", video_mode: "ref2va", source_video: null, motion_preset_id: "desk-topview", motion_preset_version: 1, template: { id: "desk-topview", name: "Desk overview" }, look_revision_id: null, shot_fields: { action: "move papers", setting: "desk", lighting: "soft", look: "natural" }, duration_mode: "explicit", requested_duration: 8, requested_aspect: "9:16", resolution_policy: "preview_first", target_resolution: "2K", blockers: [], takes: [], voice_job: null, kept_job_id: null };
      const episode = { id: "test", title: "Price review", slots: [slot], progress: { kept: 0, total: 1, pct: 0 }, spent_usd: 0, reserved_usd: 0, legacy_usd: 0 };
      const catalog = [{ id: "desk-topview", version: 1, name: "Desk overview", description: "Desk", active: true, defaults: { duration: 8, aspect: "9:16", resolution: "768P" }, fieldSchema: { requiresCharacter: false, fields: ["action", "setting", "lighting", "look"].map((key) => ({ key })), duration: { default: 8 }, aspect: { default: "9:16" }, resolution: { defaultTarget: "2K" } } }];
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (!path.startsWith("/api/")) { void request.continue(); return; }
        let data: unknown = {};
        if (path === "/api/status") data = { ready: true, keys: { minimax: { present: true }, elevenlabs: { present: true } } };
        else if (path === "/api/spend") data = { overall: { spentUsd: 0 } };
        else if (path === "/api/episodes/test") data = { episode };
        else if (path === "/api/presets") data = { presets: [] };
        else if (path === "/api/motion-presets") data = { presets: catalog };
        else if (path === "/api/jobs") data = { jobs: [], next_cursor: null };
        else if (path === "/api/slots/slot/estimate") {
          const body = JSON.parse(request.postData() ?? "{}");
          if (body.template?.motionPreset && changeOnAction) {
            changeOnAction = false;
            price = { ...price, [scenario.changed]: scenario.changed === "voice" ? 0.20 : 1.80 };
          }
          const cost = (totalUsd: number) => ({ totalUsd, lines: [], notes: [], units: { kind: "seconds", value: 15 } });
          data = { voice: { estimate: cost(price.voice), quote: { quoteId: "local-voice-quote", expiresAt: Date.now() + 60_000 }, characters: 15, modelId: "local", voiceId: "local", warnings: [] }, video: { estimate: cost(price.video), provisional: true, worstCaseSeconds: 15, referenceImages: 0, warnings: [] }, customVideo: null, totalUsd: price.voice + price.video, ready: true, blockers: [], warnings: [] };
        } else if (path === "/api/slots/slot/run" || path === "/api/slots/slot/voice") {
          submitted.push({ path, body: JSON.parse(request.postData() ?? "{}") });
          data = { voice: { id: "voice" }, video: { id: "video" } };
        } else if (path === "/api/slots/slot") data = { episode };
        else if (path === "/api/presets/compile") data = {};
        else if (path === "/api/estimate/preset") data = {};
        void request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
      });
      try {
        await page.goto(`${server.resolvedUrls!.local[0]}episodes/test`, { waitUntil: "domcontentloaded" });
        const button = scenario.action === "run" ? "Produce slot · voice → video" : "Voice only";
        await page.waitForFunction((label) => [...document.querySelectorAll("button")].some((e) => e.textContent?.includes(label) && !e.disabled), {}, button);
        await page.locator(`button::-p-text(${button})`).click();
        if (scenario.requiresReview) {
          await page.waitForFunction(() => document.body.textContent?.includes("Review the refreshed estimate"));
          assert.equal(submitted.length, 0, `${scenario.action}: changed ${scenario.changed} must not submit`);
          const refreshed = scenario.changed === "voice" ? "$0.2000" : "$1.80";
          await page.waitForFunction((amount) => document.body.textContent?.includes(amount), {}, refreshed);
          await page.waitForFunction((label) => [...document.querySelectorAll("button")].some((e) => e.textContent?.includes(label) && !e.disabled), {}, button);
          await page.locator(`button::-p-text(${button})`).click();
        }
        await page.waitForFunction(() => document.body.textContent?.includes("Review slot estimate"));
        assert.equal(submitted.length, 0, "confirmation precedes paid admission");
        await page.locator("button::-p-text(Queue)").click();
        await page.waitForFunction(() => document.body.textContent?.includes("Voice queued") || document.body.textContent?.includes("Voice and video queued"));
        assert.equal(submitted.length, 1, `${scenario.action}: exactly one admission after review`);
        assert.equal(submitted[0].path, `/api/slots/slot/${scenario.action}`);
        assert.equal(submitted[0].body.voiceQuoteId, "local-voice-quote");
      } catch (e) { console.error("SCENARIO", scenario, await page.evaluate(() => document.body.innerText)); throw e; } finally { await page.close(); }
    }
  } finally { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); }
});
