import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Page } from "puppeteer-core";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Mark, Media } from "../shared/production.js";

export const recordShape = {
  url: z.string().url().describe("Authorized local app or website, http(s), no credentials."),
  actions: z.array(z.strictObject({
    action: z.enum(["click", "hover", "type", "scroll", "wait", "select", "frame", "slide"]),
    value: z.number().optional().describe("Exact target value for a horizontal range input."),
    observe: z.array(z.strictObject({
      selector:z.string().min(1).max(300), label:z.string().max(70), phrase:z.string().max(100).optional(),
      priority:z.number().min(0).max(1).optional(),
    })).max(12).optional().describe("Opt in to capturing changed visible text and bounds from these public demo outputs only."),
    selector: z.string().min(1).max(400).optional().describe("CSS target. Frame centers an element in the viewport without clicking it."),
    text: z.string().max(250).optional().describe("Public demo text only. Never supply secrets."),
    label: z.string().max(70).optional().describe("Publishable callout on the clicked control."),
    scroll: z.number().int().min(-4000).max(4000).optional(),
    waitMs: z.number().int().min(0).max(10000).default(800),
    watch: z.array(z.string().min(1).max(300)).max(20).optional().describe("Return visible control bounds in CSS pixels after this action, for directing the camera."),
  })).max(60),
  ready: z.string().min(1).max(400).optional().describe("Wait for this visible selector before starting capture."),
  publicDiagnostics: z.boolean().default(false).describe("For a public demo only, include up to 240 characters of visible page text when a control cannot be located."),
  sameOrigin: z.boolean().default(false).describe("Limit page requests to the starting origin and inline data."),
  capture: z.enum(["live","lossless"]).default("live").describe("Lossless records Chrome paint changes plus settled action frames as an editable 60fps source strip. Use frameMap to restore elapsed time."),
  density: z.number().int().min(1).max(3).default(1).describe("Pixels per CSS pixel for lossless screen detail."),
  width: z.number().int().min(480).max(1920).default(1440),
  height: z.number().int().min(360).max(1920).default(900),
};
const recordSchema = z.object(recordShape);

// Keep UI evidence local. Only explicitly named, visible display text may
// leave the page. Never inspect input values or hidden content as results.
async function readOutputs(page:Page, selectors:string[]) {
  if(!selectors.length)return [];
  return page.evaluate(list=>list.map(sel=>{
    const el=document.querySelector(sel);
    if(!(el instanceof HTMLElement) || el.matches("input,textarea,select,[contenteditable]") ||
       el.closest("[hidden],[aria-hidden=true]") || !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))return null;
    const box=el.getBoundingClientRect();
    const x=Math.max(0,box.left),y=Math.max(0,box.top);
    const w=Math.min(innerWidth,box.right)-x,h=Math.min(innerHeight,box.bottom)-y;
    const text=el.innerText.replace(/\s+/g," ").trim().slice(0,100);
    if(w<=0 || h<=0 || !text)return null;
    return {text,region:[x/innerWidth,y/innerHeight,w/innerWidth,h/innerHeight] as [number,number,number,number]};
  }),selectors);
}

async function slide(page:Page, selector:string, value?:number) {
  const r=await page.$eval(selector,node=>{
    if(!(node instanceof HTMLInputElement) || node.type!=="range" || node.disabled)return null;
    const {left,top,width,height}=node.getBoundingClientRect();
    return {left,top,width,height,min:Number(node.min||0),max:Number(node.max||100),from:node.valueAsNumber,
      rtl:getComputedStyle(node).direction==="rtl"};
  });
  if(!r || value==null || value<r.min || value>r.max || r.max<=r.min || r.width<=r.height)
    throw Error("Choose an enabled horizontal range and a value inside its limits.");
  const x=(v:number)=>r.left+8+((r.rtl?r.max-v:v-r.min)/(r.max-r.min))*(r.width-16);
  const y=r.top+r.height/2;
  await page.mouse.move(x(r.from),y);
  await page.mouse.down();
  try{
    for(let i=1;i<=18;i++){
      const u=i/18;
      await page.mouse.move(x(r.from+(value-r.from)*u*u*(3-2*u)),y);
      await wait(30);
    }
  } finally { await page.mouse.up(); }
  for(let i=0;i<5;i++){
    const reached=await page.$eval(selector,e=>(e as HTMLInputElement).valueAsNumber);
    if(Math.abs(reached-value)<1e-7)return {start:x(r.from),end:x(value),y};
    await page.focus(selector);
    await page.keyboard.press(reached<value?"ArrowUp":"ArrowDown");
  }
  throw Error("The slider did not reach the requested step.");
}

function browserPath() {
  const paths = [process.env.RENDERHAUS_BROWSER,
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  const executable = paths.find((p): p is string => !!p && fs.existsSync(p));
  if (!executable) throw new Error("Set RENDERHAUS_BROWSER to the installed Chrome or Edge executable on the MCP client.");
  return executable;
}

let recording = false;

// Keep the pixels Chrome paints. Silent holds consume no extra source frames.
// Explicit checkpoints also preserve a last frame after an async UI settles.
async function capturePaints(page: Page, dir: string) {
  const cdp = await page.createCDPSession();
  const viewport = page.viewport()!;
  const density = viewport.deviceScaleFactor ?? 1;
  const width = viewport.width * density, height = viewport.height * density;
  const frameMap: [number,number][] = [];
  const start = performance.now();
  let bytes = 0, exceeded = false, stopped = false;
  let previous: Buffer | undefined;
  const append = (data: Buffer, checkpoint = false) => {
    // Mixed CSS-sized and device-sized PNGs silently reset the FFmpeg input
    // graph. Verify the PNG IHDR before committing any source frame.
    if (data.readUInt32BE(16) !== width || data.readUInt32BE(20) !== height)
      throw new Error("Browser returned " + data.readUInt32BE(16) + "×" + data.readUInt32BE(20) +
        " pixels for a " + width + "×" + height + " capture.");
    if (!checkpoint && previous?.equals(data)) return frameMap.length - 1;
    previous = data;
    bytes += data.length;
    if (bytes > 320 * 1024 ** 2 || frameMap.length >= 1800) {
      exceeded = true;
      return -1;
    }
    const frame = frameMap.length;
    fs.writeFileSync(path.join(dir, frame + ".png"), data);
    frameMap.push([Math.round(performance.now() - start) / 1000, frame]);
    return frame;
  };
  let failure: unknown;
  let explicitScale: number | undefined;
  const grab = async (checkpoint = false) => {
    // Use the same CDP session as the viewport emulation. On hosts where
    // Chromium normalizes surface screenshots, request a scaled clip of
    // the current visual viewport at paint time, before PNG encoding.
    if (explicitScale === undefined) {
      const png = Buffer.from(await page.screenshot({type:"png",fromSurface:true,captureBeyondViewport:false}));
      if (png.readUInt32BE(16) === width && png.readUInt32BE(20) === height) return append(png,checkpoint);
      explicitScale = width / png.readUInt32BE(16);
    }
    const {cssVisualViewport: vp} = await cdp.send("Page.getLayoutMetrics");
    const clip = {x:vp.pageX,y:vp.pageY,width:viewport.width,height:viewport.height,scale:explicitScale};
    const {data} = await cdp.send("Page.captureScreenshot", {format:"png",fromSurface:true,captureBeyondViewport:true,clip});
    return append(Buffer.from(data,"base64"),checkpoint);
  };
  // Chrome's screencast stream can use logical pixels even with an emulated
  // high-DPI viewport. Read the actual compositor surface in that case.
  let sampling: Promise<void> | undefined;
  if (density > 1) {
    await grab(true);
    sampling = (async () => {
      while (!stopped && !exceeded) {
        await wait(33);
        if (!stopped) await grab();
      }
    })().catch(err => { failure = err; });
  } else {
    cdp.on("Page.screencastFrame", ({data, sessionId}) => {
      if (!stopped && !failure && !exceeded) {
        try { append(Buffer.from(data,"base64")); } catch (err) { failure = err; }
      }
      void cdp.send("Page.screencastFrameAck", {sessionId}).catch(() => {});
    });
    await cdp.send("Page.startScreencast", {format:"png", everyNthFrame:1});
  }
  return {
    frameMap,
    elapsed: () => Math.round(performance.now() - start) / 1000,
    checkpoint: async () => {
      const frame = await grab(true);
      if (failure) throw failure;
      if (exceeded) throw new Error("Shorten this lossless recording or lower the capture density.");
      return frame;
    },
    stop: async () => {
      stopped = true;
      if (sampling) await sampling;
      else await cdp.send("Page.stopScreencast");
      await cdp.detach();
      if (failure) throw failure;
      if (exceeded) throw new Error("Shorten this lossless recording or lower the capture density.");
    },
  };
}

// Runs only on the stdio client, never via a server-side URL fetch or a user's signed-in profile.
export async function recordWebsite(raw: z.input<typeof recordSchema>, upload: (file: string) => Promise<Media>) {
  const a = recordSchema.parse(raw);
  const url = new URL(a.url);
  const lossless = a.capture === "lossless";
  if ((!lossless && a.density !== 1) || a.width*a.height*a.density**2 > 12000000)
    throw new Error("Use density with lossless recording, up to 12 megapixels per frame.");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Use an HTTP(S) demo URL without embedded credentials.");
  if (recording) throw new Error("A website capture is already active.");
  const executablePath = browserPath();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rhc-"));
  recording = true;
  try {
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      headless: true, executablePath, userDataDir: path.join(dir, "p"),
      args: ["--no-first-run", "--no-default-browser-check", "--hide-scrollbars",
        ...(lossless && a.density > 1 ? ["--force-device-scale-factor=" + a.density] : [])],
      defaultViewport: { width: a.width, height: a.height, deviceScaleFactor: a.density },
    });
    const file = path.join(dir, lossless ? "demo-" + a.width * a.density + "x" + a.height * a.density + ".mkv" : "demo.webm");
    const marks: Mark[] = [];
    const timedMarks: Mark[] = [];
    const results: Mark[] = [];
    const drags: {label:string; start:number; end:number; from:number; to:number; y:number}[] = [];
    const checkpoints: {label?:string; at:number; frame?:number; bounds:(number[]|null)[]}[] = [];
    let strip: Awaited<ReturnType<typeof capturePaints>> | undefined;
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      const failures=new Set<string>();
      page.on("requestfailed",req=>failures.add(req.resourceType()+": "+(req.failure()?.errorText??"failed")));
      page.on("pageerror",e=>failures.add(e instanceof Error ? e.name : "script error"));
      const control=async(selector:string,timeout=10000)=>{
        try{return await page.waitForSelector(selector,{visible:true,timeout});}
        catch{
          const summary=await page.evaluate(include=>({
            inputs:document.querySelectorAll("input").length,buttons:document.querySelectorAll("button").length,
            ...(include?{page:document.body?.innerText.slice(0,240)}:{})
          }),a.publicDiagnostics).catch(()=>({}));
          throw Error("Demo control unavailable. "+JSON.stringify({selector,...summary,failures:[...failures].slice(0,5)}));
        }
      };
      if (a.sameOrigin) {
        await page.setRequestInterception(true);
        page.on("request", req => {
          const target = new URL(req.url());
          void (target.origin === url.origin || target.protocol === "data:" ? req.continue() : req.abort()).catch(() => {});
        });
      }
      const res = await page.goto(url.href, { waitUntil: "domcontentloaded" });
      if (!res?.ok()) throw new Error("The demo page did not load successfully.");
      if (a.ready) await control(a.ready,30000);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const recorder = lossless ? (strip = await capturePaints(page, dir)) :
        await page.screencast({ path: file as `${string}.webm`, format: "webm", fps: 30 });
      const start = performance.now();
      const now = () => Math.round(performance.now() - start) / 1000;
      try {
        await wait(400);
        if (strip) await strip.checkpoint();
        for (const action of a.actions) {
          if (now() > 110) throw new Error("Split this recording into scenes under two minutes.");
          const watched=action.observe??[];
          const selectors=watched.map(o=>o.selector);
          const before=await readOutputs(page,selectors);
          let actionAt=strip?.elapsed()??now();
          const index=timedMarks.length;
          const stripIndex=marks.length;
          if (action.action === "scroll") await page.mouse.wheel({ deltaY: action.scroll ?? 450 });
          else if (action.action === "frame") {
            if (!action.selector) throw new Error("Pick a control to frame.");
            const target = await control(action.selector);
            await target!.evaluate(el => el.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"}));
          } else if (action.action !== "wait") {
            if (!action.selector) throw new Error("Select a control with a CSS selector.");
            const el = await control(action.selector);
            if (!el) throw new Error("Demo control unavailable.");
            await el.scrollIntoView();
            const { x, y } = await el.clickablePoint();
            const mark = { x: x / a.width, y: y / a.height };
            if (mark.x < 0 || mark.x > 1 || mark.y < 0 || mark.y > 1) throw new Error("Control outside the recorded viewport.");
            await page.mouse.move(x, y, { steps: 12 });
            const box = await el.boundingBox();
            const event: Mark = { ...mark, at: strip ? strip.frameMap.length / 60 : now(),
              kind: action.action === "hover" ? "move" : "click", label: action.label ?? "" };
            if (box) {
              const left = Math.max(0, box.x), top = Math.max(0, box.y);
              const width = Math.min(a.width, box.x + box.width) - left, height = Math.min(a.height, box.y + box.height) - top;
              if (width > 0 && height > 0) event.region = [left/a.width, top/a.height, width/a.width, height/a.height];
            }
            marks.push(event);
            timedMarks.push({ ...event, at: strip?.elapsed() ?? event.at });
            actionAt=timedMarks.at(-1)!.at;
            if (action.action === "slide") {
              const drag=await slide(page,action.selector,action.value);
              const end=strip?.elapsed()??now();
              drags.push({label:event.label,start:actionAt,end,from:drag.start/a.width,to:drag.end/a.width,y:drag.y/a.height});
              event.x=timedMarks.at(-1)!.x=drag.start/a.width;
              timedMarks.push({...event,at:end,x:drag.end/a.width,kind:"move"});
            } else if (action.action === "select") {
              const value = action.text ?? "";
              if (!(await el.select(value)).includes(value)) throw new Error("Demo option unavailable.");
            } else if (action.action !== "hover") await el.click();
            if (action.action === "type") {
              if (await el.evaluate(node => node.matches('input[type="password"]'))) throw new Error("Do not enter credentials in a demo.");
              await el.type(action.text ?? "", { delay: 28 });
            }
          }
          await wait(action.waitMs);
          if(action.selector && timedMarks[index]?.kind==="click"){
            const present=await page.evaluate(selector=>{
              const el=document.querySelector(selector);
              return !!el && el.checkVisibility({visibilityProperty:true,opacityProperty:true});
            },action.selector);
            if(!present){
              // Visibility was lost between samples. End the ring just
              // after the click, before the next settled frame.
              timedMarks[index].visibleUntil=Math.min(actionAt+.12,strip?.elapsed()??now());
              marks[stripIndex].visibleUntil=strip?strip.frameMap.length/60:timedMarks[index].visibleUntil;
            }
          }
          const after=await readOutputs(page,selectors);
          after.forEach((out,i)=>{
            if(!out || out.text===before[i]?.text)return;
            const {label,phrase,priority}=watched[i], [x,y,w,h]=out.region;
            const weight=priority??(/^[+−-]/.test(out.text) ? .98 : /\d/.test(out.text) ? .8 : .6);
            results.push({at:strip?.elapsed()??now(),x:x+w/2,y:y+h/2,region:out.region,kind:"focus",label,phrase,
              result:{actionAt,previous:before[i]?.text??"",current:out.text,priority:weight}});
          });
          if (strip || action.watch) {
            const bounds = await page.evaluate(selectors => selectors.map(sel => {
              const box = document.querySelector(sel)?.getBoundingClientRect();
              return box && box.width && box.height && box.right>0 && box.bottom>0 && box.left<innerWidth && box.top<innerHeight
                ? [box.x,box.y,box.width,box.height] : null;
            }),action.watch ?? []);
            const frame = strip ? await strip.checkpoint() : undefined;
            checkpoints.push({label:action.label,at:frame===undefined?now():frame/60,frame,bounds});
          }
        }
        await wait(600);
        if (strip) await strip.checkpoint();
      } finally {
        await recorder.stop();
      }
    } finally { await browser.close(); }
    if (strip) {
      await promisify(execFile)("ffmpeg",["-nostdin","-v","error","-framerate","60","-i",path.join(dir,"%d.png"),
        "-threads","3","-c:v","libx264rgb","-crf","0","-preset","veryfast","-g","30","-pix_fmt","rgb24",file],
        {windowsHide:true,timeout:180000});
    }
    const media = await upload(file);
    return { media, marks, timedMarks, results, drags, duration: media.duration, checkpoints, frameMap:strip?.frameMap };
  } finally {
    recording = false;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
