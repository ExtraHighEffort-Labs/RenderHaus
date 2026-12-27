// Opt-in integration check. Run after building, on an isolated desktop, with
// RENDERHAUS_BROWSER pointing to a Chromium executable. No signed-in profile or provider.
import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import puppeteer from "puppeteer-core";

test("bundled agent records a synthetic web app, saves a branded promo and reopens it in the studio", { timeout: 240000 }, async t => {
  const exec = process.env.RENDERHAUS_BROWSER;
  assert.ok(exec, "Set RENDERHAUS_BROWSER to an installed browser");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rhp-"));
  process.env.RENDERHAUS_DATA_DIR = path.join(dir, "data");
  const { app } = await import("../dist/server/app.js");
  const { closeDb } = await import("../dist/core/db.js");
  const { updateSettings } = await import("../dist/core/settings.js");
  const { startRunner, stopRunnerAndDrain } = await import("../dist/core/runner.js");
  updateSettings({ dryRun: true });
  startRunner(200);
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    if (new URL(request.url).pathname === "/fixture") return new Response(
      '<!doctype html><html lang="en"><title>Fixture</title><body><main><h1>Demo notebook</h1>' +
      '<button id="show">Project Knowledge</button><section hidden><h2>Notes</h2><input aria-label="Query" /></section></main>' +
      '<input type="range" aria-label="Preview" min="0" max="20" value="4"><output>8</output>' +
      '<script>document.querySelector("button").onclick=()=>document.querySelector("section").hidden=false;' +
      'document.querySelector("[type=range]").oninput=e=>document.querySelector("output").innerText=2*e.target.value</script></body></html>',
      { headers: { "Content-Type": "text/html" } });
    return app.fetch(request);
  } });
  if (!server.listening) await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const client = new Client({ name: "product-check", version: "1" });
  try {
    const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/mcp-client/h3-studio-mcp.mjs", "--server", base],
      env: { PATH: process.env.PATH, TEMP: dir, TMP: dir, TMPDIR: dir, RENDERHAUS_BROWSER: exec } });
    await client.connect(transport);
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError, name + " " + response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    const capture = await call("production_record", { url: base + "/fixture", width: 960, height: 600, actions: [
      { action: "click", selector: "#show", label: "Open Project Knowledge", waitMs: 800 },
      { action: "type", selector: "input", text: "Find my reference", label: "Find a note", waitMs: 1200 },
    ] });
    assert.ok(capture.duration > 2, "Expected more than two seconds of usable footage, got " + capture.duration);
    assert.equal(capture.marks.length, 2);
    assert.ok(capture.marks.every(m=>m.region[2]>0 && m.region[3]>0));
    t.diagnostic("Recorded " + capture.duration + "s and " + capture.marks.length + " actions.");
    const kit = await call("production_document", { kind: "kit", kit: { name: "Labs", voiceId: "rh_dryrun_aria", motion: "pop" } });
    const strip = await call("production_record", {url:base+"/fixture",width:960,height:600,capture:"lossless",
      sameOrigin:true,direct:{name:"Camera trial",kitId:kit.id,settings:{preset:"steady"}},
      actions:[{action:"wait",waitMs:1000},{action:"click",selector:"#show",waitMs:900},
        {action:"slide",selector:"[type=range]",value:13,observe:[{selector:"output",label:"Total",priority:1}],waitMs:700}]});
    assert.equal(strip.results[0].result.previous,"8");
    assert.equal(strip.results[0].result.current,"26");
    assert.ok(strip.drags[0].to>strip.drags[0].from);
    const snap = await call("production_document",{id:strip.production.id});
    assert.equal(snap.value.fps,60);
    assert.ok(snap.value.scenes[0].duration > strip.duration);
    const tracked = await call("production_camera",{action:"inspect",id:snap.id,sceneIndex:0,formats:["youtube","tiktok"]});
    assert.ok(tracked.tracks.every(t=>t.settings.preset==="steady" && t.camera.length>=2));
    assert.notDeepEqual(tracked.tracks[0].camera,tracked.tracks[1].camera);
    t.diagnostic("Lossless MCP capture generated editable, independently framed cameras.");
    let doc = await call("production_compose", { brief: { name: "Demo", feature: "Project Knowledge", source: capture.media.id,
      marks: capture.marks, kitId: kit.id, script: "All your notes are just one click away." } });
    const audio = { id: doc.id, revision: doc.revision };
    const estimate = await call("production_audio", { ...audio, step: "estimate" });
    const job = await call("production_audio", { ...audio, step: "submit", quoteId: estimate.quote.quoteId, idempotencyKey: "demo-record" });
    for (let n = 0; n < 60; n++) {
      const result = await call("job_status", { job_id: job.jobId });
      if (result.status === "succeeded") break;
      await wait(200);
    }
    doc = await call("production_attach", { ...audio, target: "narration", jobId: job.jobId });
    assert.ok(doc.value.captions.length);
    const browser = await puppeteer.launch({ executablePath: exec, headless: true, userDataDir: path.join(dir, "p") });
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", err => errors.push(err.message));
      await page.setRequestInterception(true);
      page.on("request", req => req.url().startsWith(base + "/") ? req.continue() : req.abort());
      await page.setViewport({ width: 1440, height: 900 });
      await page.goto(snap.editor);
      await page.waitForSelector(".ps-tabs");
      await page.click(".ps-tabs button:nth-child(2)");
      await page.waitForSelector('select[name="Keyframe"]');
      await page.select('select[name="Keyframe"]',"1");
      await page.select('select[name="Easing"]',"sine");
      const changed=page.waitForResponse(r=>r.url().endsWith("/api/productions/documents") && r.request().method()==="POST");
      await page.click(".ps-header .primary");
      const edited=await (await changed).json();
      assert.equal(edited.revision,2);
      await page.waitForFunction(()=>document.querySelector(".ps-header").textContent.includes("v2"));
      await page.reload();
      await page.waitForSelector(".ps-tabs");
      await page.click(".ps-tabs button:nth-child(2)");
      await page.waitForSelector('select[name="Keyframe"]');
      await page.select('select[name="Keyframe"]',"1");
      assert.equal(await page.$eval('select[name="Easing"]',el=>el.value),"sine");
      const editedCamera=await call("production_camera",{action:"inspect",id:snap.id,sceneIndex:0,formats:["youtube","tiktok"]});
      assert.equal(editedCamera.tracks[0].camera[1][4],"sine");
      assert.deepEqual(editedCamera.tracks[1].camera,tracked.tracks[1].camera);
      const restored=await call("production_camera",{action:"edit",revision:2,id:snap.id,sceneIndex:0,formats:["youtube"],camera:tracked.tracks[0].camera});
      const proof=await call("production_export",{id:snap.id,revision:restored.revision,formats:["youtube","tiktok"],reviewFrames:[0,30]});
      let ready=proof;
      while(ready.state==="rendering"){await wait(250);ready=await call("production_status",{exportId:proof.id});}
      assert.equal(ready.state,"ready",ready.error);
      assert.equal(ready.files.filter(f=>f.name.endsWith(".png")).length,4);
      t.diagnostic("Saved and reopened a camera key in the UI, refined via MCP and exported four proof frames.");
      await page.goto(doc.editor);
      await page.waitForSelector("canvas");
      await page.waitForSelector('input[name="headline"]');
      assert.equal(await page.$eval('input[name="headline"]', el => el.value), "Project Knowledge");
      await page.type('input[name="headline"]', " workflow");
      const saved = page.waitForResponse(res => res.url().endsWith("/api/productions/documents") && res.request().method() === "POST");
      await page.click(".ps-header .primary");
      const response = await saved;
      assert.equal(response.status(), 200, await response.text());
      assert.equal((await response.json()).revision, 3);
      await page.waitForFunction(() => document.querySelector(".ps-header").textContent.includes("v3"));
      await page.click(".ps-tabs button:nth-child(2)");
      await page.waitForSelector('input[name="callout"]');
      await page.select('select[name="Camera preset"]',"brisk");
      assert.equal(await page.$eval('input[name="intensity"]',el=>el.value),"90");
      const clickCamera = async label => {
        await page.waitForFunction(label=>Array.from(document.querySelectorAll(".ps-camera button")).some(b=>b.textContent===label && !b.disabled),{},label);
        await page.evaluate(label=>Array.from(document.querySelectorAll(".ps-camera button")).find(b=>b.textContent===label).click(),label);
      };
      await clickCamera("Plan camera");
      await clickCamera("Replace camera keys");
      await page.waitForSelector('select[name="Ease"]');
      await clickCamera("Undo camera");
      t.diagnostic("Previewed, replaced and restored a format camera in Motion.");
      for (const width of [1440, 390]) {
        await page.setViewport({ width, height: 900 });
        await wait(250);
        const layout = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, stage: document.querySelector("canvas").clientWidth }));
        t.diagnostic("Viewport " + width + " · " + JSON.stringify(layout));
        assert.ok(layout.width <= width && layout.stage > 200);
      }
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
    doc = await call("production_document", { id: doc.id });
    assert.equal(doc.value.scenes[1].title, "Project Knowledge workflow");
    const task = await call("production_export", { id: doc.id, revision: doc.revision, formats: ["youtube","tiktok"], pages: true });
    let status;
    do {
      await wait(500);
      status = await call("production_status", { exportId: task.id });
    } while (status.state === "rendering");
    assert.equal(status.state, "ready", status.error);
    const downloaded = await call("production_status", { exportId: task.id, directory: process.env.RH_SMOKE_OUTPUT || dir });
    for (const f of downloaded.files) assert.ok(fs.statSync(f.local).size > 0);
    t.diagnostic("Reopened revision " + doc.revision + ", exported " + downloaded.files.map(f => f.name).join(", "));
    const zip = downloaded.files.find(f => f.name.endsWith(".zip")).local;
    const pages = path.join(dir, "pages");
    fs.mkdirSync(pages);
    if (process.platform === "win32") execFileSync("tar.exe", ["-xf", zip, "-C", pages], { windowsHide: true });
    else execFileSync("unzip", ["-q", zip, "-d", pages]);
    assert.deepEqual(fs.readdirSync(pages).sort(), ["captions.vtt","demo.css","demo.js","demo.mp4","index.html"]);
    const player = await puppeteer.launch({ executablePath: exec, headless: true, userDataDir: path.join(dir, "q") });
    try {
      const page = await player.newPage();
      await page.goto(pathToFileURL(path.join(pages, "index.html")).href);
      await page.waitForFunction(() => document.querySelector("video").duration === 30);
      assert.equal((await page.$$("button[data-time]")).length, 5);
      await page.click("#guided");
      await page.click("#next");
      await page.waitForFunction(() => {
        const v = document.querySelector("video");
        return v.currentTime > 3 && v.paused && document.querySelector('[aria-current="step"]').textContent.includes("Open Project Knowledge");
      }, { timeout: 6000 });
      await page.click("#previous");
      await page.waitForFunction(() => document.querySelector('[aria-current="step"]').textContent.includes("workflow"));
      t.diagnostic("Unpacked the Pages archive, played the video, paused at a labeled click and returned to the previous chapter.");

      // Exercise the real MediaRecorder and upload using only synthetic pixels. The
      // operating system desktop and the actual share chooser stay untouched.
      await page.setRequestInterception(true);
      page.on("request", req => req.url().startsWith(base + "/") ? req.continue() : req.abort());
      await page.goto(doc.editor + "?record=1&revision=3");
      await page.waitForSelector(".ps-stage");
      await page.evaluate(() => {
        navigator.mediaDevices.getDisplayMedia = async () => {
          const canvas = document.createElement("canvas");
          canvas.width = 320; canvas.height = 180;
          const ctx = canvas.getContext("2d");
          const stream = canvas.captureStream(20);
          const timer = setInterval(() => {
            ctx.fillStyle = "white"; ctx.fillRect(0, 0, 320, 180);
            ctx.fillStyle = "blue"; ctx.fillRect((performance.now() / 7) % 250, 30, 40, 40);
            if (!stream.active) clearInterval(timer);
          }, 50);
          return stream;
        };
      });
      await page.click(".ps-edit .ps-actions button");
      await page.waitForFunction(() => document.body.textContent.includes("Stop recording"));
      await wait(1400);
      await page.click(".ps-edit .ps-actions button");
      await page.waitForFunction(() => document.querySelector('select[name="Footage or screenshot"]').selectedOptions[0]?.textContent.includes("Recording-"));
      t.diagnostic("Synthetic display stream passed through MediaRecorder, import and preview.");
    } finally { await player.close(); }
  } finally {
    await client.close();
    await stopRunnerAndDrain();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
