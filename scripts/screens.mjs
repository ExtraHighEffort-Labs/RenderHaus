// Dashboard screenshots with headless Edge (puppeteer-core, no bundled browser).
// usage: [H3_THEME=light] node scripts/screens.mjs <outDir> <name>=<path>[@mobile[:scrollY]] ...
// One browser at a time, a short dedicated profile dir, never the owner's normal profile.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";

const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
const PROFILE = process.env.RENDERHAUS_BROWSER_PROFILE ?? path.join(os.tmpdir(), "renderhaus-browser-profile");
const BASE = process.env.H3_URL ?? "http://127.0.0.1:4310";
const [outDir, ...shots] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });

const browser = await puppeteer.launch({ executablePath: EDGE, headless: true, userDataDir: PROFILE, args: ["--no-first-run", "--no-default-browser-check", "--hide-scrollbars"] });
try {
  for (const spec of shots) {
    const eq = spec.indexOf("=");
    const name = spec.slice(0, eq);
    const [rest, clickText] = spec.slice(eq + 1).split("#click=");
    const [route, variant = ""] = rest.split("@");
    const [kind, scroll] = variant.split(":");
    const mobile = kind === "mobile";
    const page = await browser.newPage();
    // H3_THEME=light|dark|system pins the dashboard theme for this run.
    await page.evaluateOnNewDocument((t) => localStorage.setItem("h3.theme", t), process.env.H3_THEME ?? "dark");
    await page.setViewport(mobile ? { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } : { width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.goto(BASE + route, { waitUntil: "networkidle0" });
    await page.evaluate(() => document.fonts.ready);
    await new Promise((r) => setTimeout(r, 900));
    if (clickText) {
      // Click the first button/link/card whose text starts with clickText (or matches a CSS selector).
      await page.evaluate((t) => {
        const el = t.startsWith("css:") ? document.querySelector(t.slice(4)) : [...document.querySelectorAll("button, a, [role=button]")].find((b) => b.textContent.trim().startsWith(t));
        el?.click();
      }, clickText);
      await new Promise((r) => setTimeout(r, 1200));
    }
    const file = path.join(outDir, `${name}.png`);
    // Phones: capture the viewport (the fixed tab bar would float mid-page in a full-page capture),
    // optionally scrolled to `@mobile:<y>`.
    if (mobile && scroll) await page.evaluate((y) => window.scrollTo(0, y), Number(scroll));
    if (mobile) await new Promise((r) => setTimeout(r, 300));
    await page.screenshot({ path: file, fullPage: !mobile && !clickText });
    console.log(file);
    await page.close();
  }
} finally {
  await browser.close();
}
