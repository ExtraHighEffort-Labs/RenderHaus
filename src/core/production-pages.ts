import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import { formats, type Production, type Format } from "../shared/production.js";

function html(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Only rendered pixels, published copy and timing leave the workspace. No originals,
// job manifests, voice IDs, provider settings or absolute URLs in this archive.
export function demoPage(p: Production, format: Format) {
  let at = 0;
  const steps: string[] = [];
  const step = (time: number, text: string) => {
    steps.push('<li><button type="button" data-time="' + time.toFixed(3) + '">' +
      '<span>' + String(steps.length + 1).padStart(2, "0") + '</span> ' + html(text) + '</button></li>');
  };
  for (const scene of p.scenes) {
    step(at, scene.variants[format]?.title || scene.title || "Scene " + (steps.length + 1));
    for (const mark of scene.marks.toSorted((a, b) => a.at - b.at))
      if (mark.label && mark.kind !== "move") step(at + mark.at, mark.label);
    at += scene.duration;
  }
  const { width, height } = formats[format];
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + html(p.name) + '</title><link rel="stylesheet" href="./demo.css"><script defer src="./demo.js"></script></head>',
    '<body><main><header>' + html(p.kit.name) + '</header><h1>' + html(p.name) + '</h1><div>',
    '<video playsinline controls preload="metadata" width="' + width + '" height="' + height + '" src="./demo.mp4">',
    p.captions.length ? '<track kind="captions" label="Captions" src="./captions.vtt"' + (p.burnCaptions ? "" : " default") + '>' : "",
    '</video><nav aria-label="Demo chapters"><label><input type="checkbox" id="guided"> Pause at each step</label><ol>' + steps.join("") + '</ol></nav></div>',
    '<section aria-label="Step controls"><button type="button" id="previous">Previous step</button><button type="button" id="next">Next step</button></section>',
    p.captions.length ? '<details><summary>Transcript</summary><p>' + p.captions.map(c => html(c.text)).join(" ") + '</p></details>' : "",
    '</main></body></html>',
  ].join("\n");
}

const playback = `const video = document.querySelector("video");
const steps = [...document.querySelectorAll("button[data-time]")];
const guided = document.querySelector("#guided");
const previous = document.querySelector("#previous");
const next = document.querySelector("#next");
let selected = 0;
function visit(index) {
  selected = index;
  video.currentTime = Number(steps[index].dataset.time);
  video.play().catch(() => video.focus());
}
steps.forEach((step, index) => step.addEventListener("click", () => visit(index)));
previous.addEventListener("click", () => visit(Math.max(0,selected-1)));
next.addEventListener("click", () => visit((selected+1)%steps.length));
function highlight() {
  const active = steps.filter(s => Number(s.dataset.time) <= video.currentTime + 0.001).pop();
  const index = Math.max(0, steps.indexOf(active));
  if (guided.checked && index > selected && !video.seeking) video.pause();
  selected = index;
  previous.disabled = selected === 0;
  next.textContent = selected === steps.length-1 ? "Replay" : "Next step";
  for (const step of steps) {
    if (step === active) step.setAttribute("aria-current","step");
    else step.removeAttribute("aria-current");
  }
}
video.addEventListener("timeupdate", highlight);
highlight();`;

export async function pagesArchive(dir: string, p: Production, format: Format) {
  const zip = new ZipFile();
  const done = pipeline(zip.outputStream, fs.createWriteStream(path.join(dir, "github-pages.zip")));
  zip.addBuffer(Buffer.from(demoPage(p, format)), "index.html");
  zip.addBuffer(Buffer.from(playback), "demo.js");
  zip.addBuffer(Buffer.from(`
body{background:${p.kit.background};color:${p.kit.foreground};font:1rem/1.5 system-ui,sans-serif;margin:0}
main{width:min(92%,85rem);margin:5vh auto;overflow-wrap:anywhere}
header,span{color:${p.kit.accent};letter-spacing:.08em;font-weight:700}
h1{font-size:clamp(1.6rem,2vw + 1rem,3.4rem);margin:.4em 0}
div{display:grid;grid-template-columns:minmax(0,1fr) min(30%,22rem);gap:1rem}
video{width:100%;height:auto;max-height:75vh;background:#000;border-radius:1rem}
nav{max-height:75vh;overflow:auto}ol{list-style:none;padding:0;margin:0}
button{border:none;border-inline-start:.2rem solid transparent;background:transparent;color:inherit;cursor:pointer;text-align:start;padding:1rem;width:100%;font:inherit}
span{margin-inline-end:1em}button[aria-current],button:hover{border-color:${p.kit.accent};background:${p.kit.accent}18}
button:focus-visible{outline:.15rem solid currentColor;outline-offset:-.25rem}
label{display:block;padding:1rem;cursor:pointer}input{accent-color:${p.kit.accent}}
section{display:flex;gap:.75rem;margin-block:1rem}
section button{width:auto;border:1px solid currentColor;border-radius:.5rem}button:disabled{opacity:.5;cursor:default}
details{margin-block:1.5rem}@media(max-width:48rem){div{grid-template-columns:1fr}}
`), "demo.css");
  zip.addFile(path.join(dir, format + ".mp4"), "demo.mp4", { compress: false });
  if (p.captions.length) zip.addFile(path.join(dir, "captions.vtt"), "captions.vtt");
  zip.end();
  await done;
}
