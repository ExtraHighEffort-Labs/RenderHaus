import { formats, resolveScene, type Format, type Frame, type Production, type Scene, type Mark } from "./production.js";
import { paintAccents, paintBridges } from "./emphasis.js";

// The React scrubber and offline renderer both paint this display list at an absolute
// playhead time. No browser animation clock, random positions or layout measurements.
type Pen = CanvasRenderingContext2D;
export type Visual = { image: CanvasImageSource; width: number; height: number };
export type StageMedia = {
  source?: Visual; mascot?: Visual; logo?: Visual;
  mosaic: Pen;
};

const mix = (a: number, b: number, n: number) => a + (b - a) * n;
const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));
export function ease(n: number, curve: Frame["ease"]) {
  const t = clamp(n);
  if (curve === "ease-in") return t ** 3;
  if (curve === "ease-out") return 1 - (1 - t) ** 3;
  if (curve === "smooth") return t * t * (3 - 2 * t);
  if (curve === "smoother") return t ** 3 * (t * (6 * t - 15) + 10);
  return t;
}

export function locate(p: Production, time: number) {
  let start = 0;
  for (let i = 0; i < p.scenes.length; i++) {
    const s = p.scenes[i];
    if (time < start + s.duration || i === p.scenes.length - 1)
      return { index: i, start, at: clamp(time - start, 0, s.duration) };
    start += s.duration;
  }
  throw new Error("Add a scene first.");
}

function interpolate<T extends { at: number; x: number; y: number }>(samples: T[], t: number, curve: Frame["ease"]) {
  const a = samples.findLast(f => f.at <= t) ?? samples[0];
  const b = samples.find(f => f.at > t) ?? a;
  const u = ease((t - a.at) / (b.at - a.at || 1), curve);
  return { x: mix(a.x, b.x, u), y: mix(a.y, b.y, u), a, b, u };
}

export function camera(s: Scene, t: number, format: Format, curve: Frame["ease"]) {
  const variant = s.variants[format];
  const points = (variant?.targets ?? (variant?.direction && variant.source && variant.source !== s.source ? [] : s.marks))
    .toSorted((a, b) => a.at - b.at);
  const path = points.filter(m => m.kind !== "focus");
  const cursor = path.length ? interpolate(path, t, "smooth") : undefined;
  const active = points.filter(m => m.kind !== "move");
  const mark = active.findLast(m => m.at <= t && t - m.at < 1.8);
  const portrait = formats[format].width < formats[format].height;
  let x = 0.5, y = 0.5, zoom = 1, opacity = 1, titleY: number | undefined;
  const frames = variant?.frames ?? s.frames;
  if (frames.length) {
    const k = interpolate(frames, t, frames.find(f => f.at > t)?.ease ?? curve);
    x = k.x; y = k.y;
    zoom = variant?.frames ? Math.exp(mix(Math.log(k.a.zoom), Math.log(k.b.zoom), k.u)) : mix(k.a.zoom, k.b.zoom, k.u);
    if (variant?.frames && k.a.zoom !== k.b.zoom) {
      // Match the fixed zoom pivot of precision tracks in projected space.
      const weight = (zoom-k.a.zoom)/(k.b.zoom-k.a.zoom);
      x = mix(k.a.x*k.a.zoom, k.b.x*k.b.zoom, weight)/zoom;
      y = mix(k.a.y*k.a.zoom, k.b.y*k.b.zoom, weight)/zoom;
    }
    // A format camera must not erase a title or opacity animation.
    const style = variant?.frames && s.frames.length
      ? interpolate(s.frames, t, s.frames.find(f => f.at > t)?.ease ?? curve) : k;
    opacity = mix(style.a.opacity, style.b.opacity, style.u);
    if (style.a.titleY != null || style.b.titleY != null) titleY = mix(style.a.titleY ?? 0.5, style.b.titleY ?? 0.5, style.u);
  } else if (s.follow && points.length) {
    const next = active.find(m => m.at > t && m.at - t < 0.55);
    const target = next ?? mark;
    const amount = target ? ease((t - target.at + 0.55) / 0.55, curve) * ease((target.at + 1.8 - t) / 0.6, curve) : 0;
    const tracking = active.length ? interpolate(active, t + 0.15, curve) : cursor!;
    x = mix(cursor?.x ?? tracking.x, tracking.x, amount * 0.4);
    y = mix(cursor?.y ?? tracking.y, tracking.y, amount * 0.4);
    zoom += amount * (portrait ? 1.0 : 0.55);
  }
  return { x: variant?.x ?? x, y: variant?.y ?? y, zoom: variant?.zoom ?? zoom, opacity, titleY, cursor, mark };
}

export type Rect = { x: number; y: number; w: number; h: number };
// Both the director and the painter must use the same title and caption gutters.
export function footageBox(s: Scene, format: Format, captions: boolean): Rect {
  const {width:w,height:h}=formats[format], pad=Math.min(w,h)*0.074;
  const split=s.layout==="spotlight" && w>=h;
  const top=split ? 0.15 : (s.variants[format]?.title ?? s.title) || s.subtitle ? (h>w ? 0.31 : 0.24) : 0.115;
  return {x:split?w*.43:pad,y:h*top,w:split?w*.57-pad:w-2*pad,h:h*((captions ? .82 : .91)-top)};
}
export function frameRect(box: Rect, source: Pick<Visual, "width" | "height">, pose: ReturnType<typeof camera>, fit: Scene["fit"]) {
  const factor = (fit === "cover" ? Math.max : Math.min)(box.w / source.width, box.h / source.height) * pose.zoom;
  const w = source.width * factor, h = source.height * factor;
  const offset = (area: number, size: number, focus: number) => size <= area ? (area - size) / 2 : clamp(area / 2 - focus * size, area - size, 0);
  return { x: box.x + offset(box.w, w, pose.x), y: box.y + offset(box.h, h, pose.y), w, h };
}

function round(g: Pen, r: Rect, radius: number) {
  g.beginPath();
  g.roundRect(r.x, r.y, r.w, r.h, radius);
}

function textBlock(g: Pen, value: string, rect: Rect, size: number, family: string, weight: number, centered = false, bottom = false) {
  if (!value) return;
  let lines: string[] = [];
  // Fit the whole string before revealing text so type-on titles retain line breaks.
  do {
    g.font = weight + " " + size + "px \"" + family + "\"";
    lines = [];
    let line = "";
    for (const word of value.split(/\s+/)) {
      if (line && g.measureText(line + " " + word).width > rect.w) { lines.push(line); line = ""; }
      if (line) line += " ";
      for (const ch of word) {
        if (line && g.measureText(line + ch).width > rect.w) { lines.push(line); line = ""; }
        line += ch;
      }
    }
    if (line) lines.push(line);
    if (lines.length * size * 1.14 <= rect.h || size <= 8) break;
    size *= 0.91;
  } while (true);
  g.textAlign = centered ? "center" : "left";
  g.textBaseline = "middle";
  const y = rect.y + (rect.h - lines.length * size * 1.14) * (bottom ? 1 : 0.5);
  lines.forEach((line, i) => g.fillText(line, rect.x + (centered ? rect.w / 2 : 0), y + (i + 0.5) * size * 1.14, rect.w));
}

export function redact(g: Pen, scratch: Pen, src: Visual, r: Rect, masks: Scene["masks"], t: number) {
  for (const m of masks.toSorted((a, b) => Number(a.mode === "cover") - Number(b.mode === "cover"))) {
    if (t < m.start || t >= (m.end ?? Infinity)) continue;
    const x = r.x + m.x * r.w, y = r.y + m.y * r.h, w = m.width * r.w, h = m.height * r.h;
    g.fillStyle = "#12131a";
    g.fillRect(Math.floor(x) - 2, Math.floor(y) - 2, Math.ceil(w) + 5, Math.ceil(h) + 5);
    if (m.mode === "cover") continue;
    // Downsample and soften a separate copy. The opaque underpaint also covers
    // subpixel edges and works in canvases without filter support.
    const sw = clamp(Math.round(m.width * 44), 1, 44), sh = clamp(Math.round(m.height * 44), 1, 44);
    scratch.clearRect(0, 0, 48, 48);
    scratch.drawImage(src.image, m.x * src.width, m.y * src.height, m.width * src.width, m.height * src.height, 0, 0, sw, sh);
    g.save();
    g.beginPath(); g.rect(x - 1, y - 1, w + 2, h + 2); g.clip();
    if ("filter" in g) g.filter = "blur(10px)";
    g.drawImage(scratch.canvas, 0, 0, sw, sh, x - 2, y - 2, w + 4, h + 4);
    g.restore();
  }
}

function pointer(g: Pen, x: number, y: number, u: number, accent: string, mark: Mark | undefined, t: number) {
  g.save(); g.translate(x, y); g.scale(u, u);
  if (mark?.kind === "click" && t - mark.at < 0.55) {
    const n = (t - mark.at) / 0.55;
    g.strokeStyle = accent; g.lineWidth = 5 * (1 - n);
    g.beginPath(); g.arc(0, 0, 10 + 48 * ease(n, "ease-out"), 0, Math.PI * 2); g.stroke();
  }
  g.beginPath(); g.moveTo(0, 0); g.lineTo(9, 32); g.lineTo(15, 21); g.lineTo(28, 20); g.closePath();
  g.lineJoin = "round"; g.strokeStyle = "#141424"; g.lineWidth = 5; g.stroke(); g.fillStyle = "#fff"; g.fill();
  g.restore();
}

export function paintFrame(g: Pen, p: Production, index: number, t: number, format: Format, media: StageMedia, cameraTime = t) {
  const s = resolveScene(p.scenes[index],format), kit = p.kit, { width: w, height: h } = formats[format];
  const u = Math.min(w, h) / 1080, portrait = h > w, pad = Math.min(w, h) * 0.074;
  const pose = camera(s, t, format, kit.easing), variant = s.variants[format];
  if (cameraTime !== t) {
    const { x, y, zoom } = camera(s, cameraTime, format, kit.easing);
    Object.assign(pose, { x, y, zoom });
  }
  const intro = ease(t / Math.min(0.55, s.duration / 3), kit.easing);
  const split = s.layout === "spotlight" && !portrait;
  const title = variant?.title ?? s.title;
  const time = p.scenes.slice(0, index).reduce((n, scene) => n + scene.duration, t);
  const caption = p.burnCaptions && p.captions.find(c => !c.hidden && c.start <= time && time < c.end);
  const box = footageBox(s,format,p.captions.length > 0 && p.burnCaptions);
  g.save();
  g.fillStyle = kit.background; g.fillRect(0, 0, w, h);
  const gradient = g.createRadialGradient(w * (0.82 - 0.1 * t / s.duration), h * 0.15, 0, w * 0.8, h * 0.14, w);
  gradient.addColorStop(0, kit.accent + "36"); gradient.addColorStop(1, kit.background + "00");
  g.fillStyle = gradient; g.fillRect(0, 0, w, h);
  g.globalAlpha = pose.opacity;
  if (s.transition === "fade") g.globalAlpha *= intro;
  if (s.transition === "slide") g.translate((1 - intro) * w, 0);
  if (s.transition === "wipe") { g.beginPath(); g.rect(0, 0, intro * w, h); g.clip(); }

  let actual: Rect | undefined;
  if (media.source) {
    const r = frameRect(box, media.source, pose, s.fit);
    actual = r;
    const frame = { x: Math.max(box.x, r.x), y: Math.max(box.y, r.y), w: Math.min(box.w, r.w), h: Math.min(box.h, r.h) };
    g.save();
    round(g, frame, 24 * u);
    g.fillStyle = kit.background; g.shadowColor = "#0007"; g.shadowBlur = 38 * u; g.shadowOffsetY = 15 * u; g.fill();
    g.shadowColor = "transparent"; g.clip();
    g.drawImage(media.source.image, r.x, r.y, r.w, r.h);
    redact(g, media.mosaic, media.source, r, s.masks, Math.min(t, s.duration - 0.000001));
    paintAccents(g,s,variant?.accents,kit,r,frame,t);
    if (pose.cursor && pose.cursor.a.kind !== "focus") {
      pointer(g, r.x + pose.cursor.x * r.w, r.y + pose.cursor.y * r.h, u, kit.accent, pose.mark, t);
    }
    if (pose.mark && !variant?.accents) {
      const m = pose.mark, px = r.x + m.x * r.w, py = r.y + m.y * r.h;
      g.strokeStyle = kit.accent; g.lineWidth = 4 * u;
      g.beginPath(); g.arc(px, py, 43 * u, 0, 2 * Math.PI); g.stroke();
      if (m.label) {
        const width = Math.min(frame.w, 420 * u), height = Math.min(frame.h, 90 * u);
        const label = { x: clamp(px - width / 2, frame.x, frame.x + frame.w - width),
          y: clamp(py + (py > frame.y + frame.h / 2 ? -150 : 58) * u, frame.y, frame.y + frame.h - height), w: width, h: height };
        round(g, label, 18 * u); g.fillStyle = kit.accent; g.fill();
        g.fillStyle = kit.background;
        textBlock(g, m.label, { ...label, x: label.x + width * 0.05, w: width * 0.9 }, 33 * u, kit.font, 700, true);
      }
    }
    g.restore();
    round(g, frame, 24 * u); g.strokeStyle = kit.foreground + "50"; g.lineWidth = 2 * u; g.stroke();
  }

  if (media.logo) {
    const logo = media.logo, scale = Math.min(w * 0.18 / logo.width, 60 * u / logo.height);
    g.drawImage(logo.image, pad, 38 * u, logo.width * scale, logo.height * scale);
  } else {
    g.fillStyle = kit.accent;
    textBlock(g, kit.name.toUpperCase(), { x: pad, y: 38 * u, w: w * 0.6, h: 48 * u }, 30 * u, kit.font, 700);
  }
  const center = !s.source;
  const titleBox = center ? { x: pad, y: h * 0.26, w: w - 2 * pad, h: h * 0.32 }
    : split ? { x: pad, y: h * 0.27, w: w * 0.39 - pad, h: h * 0.24 }
    : { x: pad, y: h * (portrait ? 0.09 : 0.087), w: w - pad * 2, h: h * (portrait ? 0.12 : 0.083) };
  if (pose.titleY != null) titleBox.y = clamp(pose.titleY * h - titleBox.h / 2, 0, h - titleBox.h - h * 0.1);
  g.save();
  if (kit.motion === "rise") g.translate(0, (1 - intro) * 85 * u);
  if (kit.motion === "pop") {
    const cx = titleBox.x + titleBox.w / 2, cy = titleBox.y + titleBox.h / 2;
    g.translate(cx, cy); g.scale(0.75 + intro * 0.25, 0.75 + intro * 0.25); g.translate(-cx, -cy);
  }
  if (kit.motion === "type") {
    g.beginPath(); g.rect(0, 0, w * Math.ceil(intro * 35) / 35, h); g.clip();
  }
  g.fillStyle = s.layout === "outro" ? kit.accent : kit.foreground;
  textBlock(g, title, titleBox, (center ? 146 : split ? 100 : 76) * u * (variant?.size ?? 1), kit.font, 700, center);
  g.fillStyle = center ? kit.accent : kit.foreground;
  textBlock(g, s.subtitle, { ...titleBox, y: titleBox.y + titleBox.h, h: h * (center || split ? 0.105 : portrait ? 0.082 : 0.054) },
    (center ? 56 : 39) * u, kit.font, 500, center);
  g.restore();
  if (s.mascot && media.mascot) {
    const mascot = media.mascot, size = (center ? 185 : 120) * u;
    const scale = size / Math.max(mascot.width, mascot.height);
    const action=kit.style?.mascotMotion, still=action? action==="still" : kit.motion==="still";
    g.save(); g.translate(w - pad - size / 2+(action==="peek"?(1-intro)*size*2:0), h * 0.835 + (still ? 0 : 10 * u * Math.sin(t * 3.4)));
    if (!still) g.rotate(Math.sin(t * 3) * (action==="nod" ? .19 : .09));
    if(action==="spring")g.scale(intro,intro);
    g.scale(scale, scale); g.drawImage(mascot.image, -mascot.width / 2, -mascot.height / 2, mascot.width, mascot.height); g.restore();
  }
  g.fillStyle = kit.accent;
  g.fillRect(pad, h - 38 * u, (w - 2 * pad) * (index + t / s.duration) / p.scenes.length, 5 * u);
  g.restore();

  if (caption) {
    g.save();
    const rect = { x: w * 0.105, y: h * 0.835, w: w * 0.79, h: h * 0.1 };
    const style=kit.style;
    if(style)rect.y=h*(1-style.captionBottom)-rect.h/2;
    round(g, rect, 22 * u); g.fillStyle = style?.captionPaper??"#080912ed"; g.fill(); g.fillStyle = style?.captionInk??"#fff";
    textBlock(g, caption.text, { ...rect, x: rect.x + pad / 3, w: rect.w - pad * 2 / 3 }, (style?.captionSize??48)*u, style?.captionFont??kit.font, 600, true);
    g.restore();
  }
  paintBridges(g,variant,t,w,h);
  return actual && s.transition === "slide" ? { ...actual, x: actual.x + (1 - intro) * w } : actual;
}
