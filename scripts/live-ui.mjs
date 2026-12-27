// Drives the REAL dashboard UI in headless Edge (the dashboard door), like a person would.
//   node scripts/live-ui.mjs voice <voiceId> "<script>"
//   node scripts/live-ui.mjs recast <clip.mp4> <photo.png> "<name>" "<mapping prompt>"
//   node scripts/live-ui.mjs upscale|keep|kill <route> <jobId>
// Set H3_DRY=1 to stop right before the paid click (prints the cost the UI shows).
// Without H3_DRY this spends real money through the providers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";

const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const BASE = process.env.H3_URL ?? "http://127.0.0.1:4310";
const DRY = process.env.H3_DRY === "1";
const PROFILE = process.env.RENDERHAUS_BROWSER_PROFILE ?? path.join(os.tmpdir(), "renderhaus-browser-profile");
const [flow, ...args] = process.argv.slice(2);

const browser = await puppeteer.launch({ executablePath: EDGE, headless: true, userDataDir: PROFILE, args: ["--no-first-run"] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 1000 });

/** Wait for an enabled button whose text starts with `text` (optionally inside `scope`) and return it. */
const button = async (text, scope = "body") =>
  (await page.waitForFunction(
    (t, s) => [...document.querySelectorAll(`${s} button, ${s} a.btn`)].find((b) => b.textContent.trim().startsWith(t) && !b.disabled),
    { timeout: 30000 },
    text,
    scope,
  )).asElement();
const shownCost = () => page.$eval(".btn.primary .cost", (e) => e.textContent.trim()).catch(() => null);
const toast = async () => {
  await page.waitForSelector(".toast", { timeout: 60000 });
  return page.$eval(".toast", (e) => e.textContent.trim());
};

try {
  if (flow === "voice") {
    const [voiceId, script] = args;
    const voices = await (await fetch(`${BASE}/api/voices`)).json();
    const name = voices.voices.find((v) => v.voice_id === voiceId)?.name.split(" - ")[0];
    if (!name) throw new Error(`voice ${voiceId} not in the cached library`);
    await page.goto(`${BASE}/voice`, { waitUntil: "networkidle0" });
    await page.click(".voice-current");
    await page.waitForSelector(".dialog input");
    await page.type(".dialog input", name);
    await page.waitForFunction((n) => document.querySelector(".dialog .voice-option")?.textContent.includes(n), { timeout: 20000 }, name);
    await page.click(".dialog .voice-option");
    await page.type("textarea.script", script);
    await page.waitForFunction(() => document.querySelector(".btn.primary .cost"), { timeout: 20000 });
    console.log("cost shown in UI:", await shownCost());
    if (!DRY) {
      await (await button("Generate speech")).click();
      console.log("toast:", await toast());
    }
  } else if (flow === "recast") {
    const [clip, photo, who, mapping] = args;
    await page.goto(`${BASE}/recast`, { waitUntil: "networkidle0" });
    await (await page.$$('input[type="file"]'))[0].uploadFile(clip);
    await page.waitForFunction(() => /render part/.test(document.body.textContent), { timeout: 60000 });
    await (await page.$$('input[type="file"]'))[0].uploadFile(photo); // the cast tile is now the first file input
    await page.waitForSelector('input[placeholder^="Who is Image 1"]', { timeout: 30000 });
    await page.type('input[placeholder^="Who is Image 1"]', who);
    await page.type('textarea[placeholder^="e.g. The anchor"]', mapping);
    await page.waitForFunction(() => document.querySelector(".btn.primary .cost"), { timeout: 30000 });
    console.log("cost shown in UI:", await shownCost());
    if (!DRY) {
      await (await button("Recast at 768p")).click();
      console.log("toast:", await toast());
    }
  } else if (["upscale", "keep", "kill"].includes(flow)) {
    const [route, jobId] = args;
    await page.goto(`${BASE}${route}`, { waitUntil: "networkidle0" });
    const card = `[data-job="${jobId}"]`;
    await page.waitForSelector(card, { timeout: 20000 });
    if (flow === "upscale") {
      await page.click(`${card} .take-actions .pop-anchor button`);
      await (await button("Upgrade to 2K", card)).click();
      const confirm = await button("Upgrade ·", ".dialog");
      console.log("UI shows:", await confirm.evaluate((e) => e.textContent.trim()));
      if (!DRY) {
        await confirm.click();
        console.log("toast:", await toast());
      }
    } else {
      await (await button(flow === "keep" ? "Keep" : "Kill", card)).click();
      console.log("toast:", await toast());
    }
  } else {
    throw new Error("flow must be voice, recast, upscale, keep or kill");
  }
} finally {
  await browser.close();
}
