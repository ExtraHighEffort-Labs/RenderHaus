import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts, loadImage, type Canvas } from "@napi-rs/canvas";
import { fonts, formats, resolveScene, duration, type Format, type Production } from "../shared/production.js";
import { camera, paintFrame, type Visual } from "../shared/stage.js";
import type { AssetSnapshot } from "./asset-store.js";
import { withMediaProcess } from "./media-process.js";
import { ffmpeg } from "./media.js";
import { assertPathInsideWorkspace, getDataDir } from "./paths.js";
import { exposures, motionRenderer } from "./motion-render.js";

for (const name of fonts) {
  const slug = name.toLowerCase().replaceAll(" ", "-");
  const file = import.meta.resolve("@fontsource-variable/" + slug + "/files/" + slug + "-latin-wght-normal.woff2");
  GlobalFonts.registerFromPath(fileURLToPath(file), name);
}

function processFor(args: string[]) {
  const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", ...args],
    { windowsHide: true, timeout: 30 * 60_000 });
  let message = "";
  child.stderr.on("data", b => { if (message.length < 1024) message += b; });
  child.stdin.on("error", () => { /* close resolves the process error */ });
  const closed = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("FFmpeg failed. " + message)));
  });
  void closed.catch(() => {});
  return { child, closed };
}

function visual(image: Canvas | Awaited<ReturnType<typeof loadImage>>): Visual {
  return { image: image as unknown as CanvasImageSource, width: image.width, height: image.height };
}

async function* frames(asset: AssetSnapshot, trim: number, count: number, fps: number, loop = false) {
  if (asset.mediaKind === "image") {
    const still = visual(await loadImage(asset.path));
    for (let i = 0; i < count; i++) yield still;
    return;
  }
  const scale = Math.min(1, 2560 / Math.max(asset.probe.width!, asset.probe.height!));
  const width = Math.max(1, Math.round(asset.probe.width! * scale)), height = Math.max(1, Math.round(asset.probe.height! * scale));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const pixels = ctx.createImageData(width, height);
  const decoder = processFor(["-threads", "2", ...(loop ? ["-stream_loop", "-1"] : []), "-ss", String(trim), "-i", asset.path, "-an",
    "-vf", "fps=" + fps + ",scale=" + width + ":" + height, "-frames:v", String(count),
    "-threads", "2", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"]);
  let seen = 0, offset = 0;
  try {
    for await (const chunk of decoder.child.stdout as AsyncIterable<Buffer>) {
      for (let i = 0; i < chunk.length;) {
        const n = Math.min(pixels.data.length - offset, chunk.length - i);
        pixels.data.set(chunk.subarray(i, i + n), offset);
        i += n; offset += n;
        if (offset === pixels.data.length) {
          ctx.putImageData(pixels, 0, 0);
          offset = 0; seen++;
          yield visual(canvas);
        }
      }
    }
    await decoder.closed;
    if (!seen || offset) throw new Error("No complete frame at the selected trim point.");
    // A short replacement holds on its last frame without moving later scenes.
    while (seen++ < count) yield visual(canvas);
  } finally {
    if (decoder.child.exitCode === null) decoder.child.kill();
    await decoder.closed.catch(() => {});
  }
}

async function checksum(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// Keep one replaceable video-only segment per scene position and format. Cached
// frames are private, outside the file server and backups. A miss is always safe.
async function reuse(file: string, key: string, target: string) {
  try {
    const meta = JSON.parse(await fs.promises.readFile(file + ".json", "utf8"));
    if (meta.key !== key) return false;
    await fs.promises.copyFile(file, target, fs.constants.COPYFILE_FICLONE);
    if (await checksum(target) === meta.digest) return true;
  } catch { /* deleted, stale or unreadable cache */ }
  await fs.promises.rm(target, { force: true });
  return false;
}

export async function renderVideo(id: string, p: Production, media: Map<string, AssetSnapshot>, format: Format, mix: string,
  output: string, progress: (fraction: number) => void) {
  const cache = assertPathInsideWorkspace(path.join(getDataDir(), "scene-cache", id, format), getDataDir());
  const staging = path.dirname(mix);
  const fps = p.fps ?? 30;
  const parts: string[] = [];
  let reused = 0;
  await withMediaProcess("render", async () => {
    const { width, height } = formats[format];
    const canvas = createCanvas(width, height);
    const blend = exposures(width, height);
    const ctx = canvas.getContext("2d") as unknown as CanvasRenderingContext2D;
    const mosaic = createCanvas(48, 48).getContext("2d") as unknown as CanvasRenderingContext2D;
    const mascotAsset = p.kit.mascot ? media.get(p.kit.mascot) : undefined;
    const logo = p.kit.logo ? visual(await loadImage(media.get(p.kit.logo)!.path)) : undefined;
    let position = 0, start = 0;
    for (const [i, base] of p.scenes.entries()) {
      const scene=resolveScene(base,format);
      const end = Math.round((start + scene.duration) * fps);
      const filename = format + "-" + i + ".mp4";
      const target = path.join(staging, filename);
      const cached = path.join(cache, filename);
      const key = createHash("sha256").update(JSON.stringify({
        renderer: 7, width, height, fps, shutter:p.shutter, format, index: i, count: p.scenes.length,
        start, end, scene:{...scene, variants:{[format]:scene.variants[format]}}, kit: p.kit,
        captions: p.burnCaptions ? p.captions.filter(c=>c.start<=end/fps+.1 && c.end>=start-.1) : [],
      })).digest("hex");
      parts.push("file " + filename, "duration " + ((end - position) / fps).toFixed(9));
      if (await reuse(cached, key, target)) {
        position = end;
        start += scene.duration;
        reused++;
        progress(position / (duration(p) * fps));
        continue;
      }
      const comp=scene.variants[format]?.composition;
      const span=(scene.variants[format]?.direction?.shutter ?? 0)/fps;
      const render=comp && motionRenderer(p,comp,format,media,path.join(staging,format+"-frames-"+i));
      const encoder = processFor(["-f", "rawvideo", "-pix_fmt", "rgba", "-s", width + "x" + height, "-r", String(fps),
        "-i", "pipe:0", "-an", "-c:v", "libx264", "-threads", "4", "-preset", comp?"medium":"veryfast",
        ...(comp ? ["-vf","scale=out_color_matrix=bt709:out_range=tv,format=yuv420p","-colorspace","bt709",
          "-color_primaries","bt709","-color_trc","bt709","-color_range","tv","-g",String(fps*2)] : []),
        "-crf", comp?"13":"17", "-pix_fmt", "yuv420p", target]);
      try {
        const stream = !render && scene.source ? frames(media.get(scene.source)!, scene.trim, end - position, fps) : undefined;
        const character = !render && scene.mascot && mascotAsset ? frames(mascotAsset, 0, end - position, fps, true) : undefined;
        try {
          while (position < end) {
            const source = stream ? (await stream.next()).value : undefined;
            const mascot = character ? (await character.next()).value : undefined;
            if (stream && !source) throw new Error("Source ended before the next frame.");
            const t=Math.max(0, position / fps - start);
            const draw = (u:number) => {
              paintFrame(ctx, p, i, t, format, { source:source || undefined, logo, mascot:mascot || undefined, mosaic }, t+span*u);
              return canvas.data();
            };
            let samples=1;
            if (!render && span>0 && source) {
              // Move only the lens. The captured frame, masks and graphics
              // stay on the same timeline tick throughout the exposure.
              const a=camera(scene,t,format,p.kit.easing), b=camera(scene,t+span,format,p.kit.easing);
              const travel=Math.hypot(a.x-b.x,a.y-b.y)*a.zoom + Math.abs(Math.log(b.zoom/a.zoom));
              samples=Math.min(10,Math.max(1,Math.ceil(travel*Math.max(width,height)/1.5)));
            }
            const pixels=render ? await render(t,start) : samples>1 ? await blend(samples,draw) : draw(0);
            // data() shares the backing store. Wait for the write before painting again.
            await new Promise<void>((resolve, reject) => encoder.child.stdin.write(pixels, err => err ? reject(err) : resolve()));
            if (++position % 15 === 0) progress(position / (duration(p) * fps));
          }
          if (stream) await stream.next();
          if (character) await character.next();
        } finally { await Promise.all([stream?.return(), character?.return()]); }
        encoder.child.stdin.end();
        await encoder.closed;
      } finally {
        if (encoder.child.exitCode === null) encoder.child.kill();
        await encoder.closed.catch(() => {});
      }
      start += scene.duration;
      try {
        await fs.promises.mkdir(cache, { recursive: true });
        const digest = await checksum(target);
        // Never write through an existing cache entry or a link in its place.
        await fs.promises.copyFile(target, target + ".tmp", fs.constants.COPYFILE_FICLONE);
        await fs.promises.writeFile(target + ".json", JSON.stringify({ key, digest }));
        await fs.promises.rename(target + ".tmp", cached);
        await fs.promises.rename(target + ".json", cached + ".json");
      } catch { /* cache space is optional */ }
    }
  });
  const list = path.join(staging, format + ".ffconcat");
  await fs.promises.writeFile(list, "ffconcat version 1.0\n" + parts.join("\n") + "\n");
  // The concat demuxer can omit color characteristics from the final AVC
  // parameter sets. Signal the matrix, primaries and transfer used by the painter.
  const rec709=p.scenes.every(s=>s.variants[format]?.composition);
  await ffmpeg(["-f", "concat", "-safe", "1", "-i", list, "-i", mix, "-map", "0:v", "-map", "1:a",
    "-c", "copy", ...(rec709 ? ["-bsf:v","h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0",
      "-color_primaries","bt709","-color_trc","bt709","-colorspace","bt709"] : []),
    "-movflags", "+faststart", output], "render");
  return reused;
}
