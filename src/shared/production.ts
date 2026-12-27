import { z } from "zod";
import { compositionSchema, mixSchema, typeface } from "./motion.js";
import { cameraSettingsSchema, regionSchema } from "./camera-settings.js";

// All times are in seconds. Points and masks are in normalized *source* space.
// A saved production includes the kit snapshot so updating a kit never retargets an old cut.
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
const media = digest.nullable().default(null);
const unit = z.number().min(0).max(1);
const time = z.number().min(0).max(600);
const volume = z.number().min(0).max(2);
const name = z.string().trim().min(1).max(100);
const hex = z.string().regex(/^#[\da-f]{6}$/i);
export const easings = ["linear", "smooth", "ease-in", "ease-out", "smoother"] as const;
export const fonts = ["Inter", "Space Grotesk", "JetBrains Mono"] as const;
export const layouts = ["hero", "tour", "spotlight", "outro"] as const;
export const transitions = ["fade", "wipe", "slide", "cut"] as const;
export const motions = ["rise", "type", "pop", "still"] as const;
export const formats = {
  youtube: { label: "YouTube", width: 1920, height: 1080 },
  tiktok: { label: "TikTok / Reels / Shorts", width: 1080, height: 1920 },
  instagram: { label: "Instagram feed", width: 1080, height: 1350 },
  x: { label: "X", width: 1600, height: 900 },
  square: { label: "Square", width: 1080, height: 1080 },
};
export type Format = keyof typeof formats;
export const formatSchema = z.enum(Object.keys(formats) as [Format, ...Format[]]);
export const accents = ["highlight","arrow","underline","spotlight","callout","number"] as const;
export const accentSchema = z.strictObject({
  kind:z.enum(accents), at:time, end:time, region:regionSchema, label:z.string().max(100).default(""),
  color:hex.optional(), from:z.number().optional(), to:z.number().optional(),
  prefix:z.string().max(12).optional(), suffix:z.string().max(12).optional(), decimals:z.number().int().min(0).max(6).optional(),
  enter:z.number().min(.04).max(3).default(.26), ease:z.enum(easings).default("smoother"),
  scale:z.number().min(.3).max(3).default(1), manual:z.boolean().optional(), hidden:z.boolean().optional(),
}).refine(a=>a.end>a.at && (a.kind!=="number" || a.to!=null),"Give the accent a duration and a numeric target for counters.");
export type Accent=z.infer<typeof accentSchema>;
export const productionStyleSchema=z.strictObject({
  captionFont:typeface.default("Inter"), captionSize:z.number().min(18).max(125).default(52),
  captionInk:hex.default("#fff9e9"), captionPaper:hex.default("#181615"),
  treatment:z.enum(["marker","reveal"]).default("marker"),
  captionBottom:z.number().min(.04).max(.35).default(.13),
  transition:z.enum(transitions).default("wipe"), transitionTime:z.number().min(.08).max(1.5).default(.32),
  emphasis:z.enum(["off","sparse","balanced"]).default("balanced"), highlight:hex.default("#ffda42"),
  mascotMotion:z.enum(["still","spring","peek","nod"]).default("spring"),
  character:compositionSchema.refine(c=>!c.shots.length && !c.layers.some(l=>l.asset || l.kind==="screen"),
    "Kit characters use vector layers and channels. Use the kit mascot for imported images.").optional(),
  resultSound:media, soundGain:volume.default(.55),
});
export type ProductionStyle=z.infer<typeof productionStyleSchema>;
export const bridgeSchema=z.strictObject({
  at:time, duration:z.number().min(.04).max(2), kind:z.enum(transitions), color:hex,
});
export const kitSchema = z.strictObject({
  name: name.default("Studio"),
  background: hex.default("#101125"), foreground: hex.default("#fafaff"), accent: hex.default("#b9fa68"),
  font: typeface.default("Space Grotesk"), logo: media, mascot: media,
  motion: z.enum(motions).default("rise"), easing: z.enum(easings).default("smoother"),
  voiceId: z.string().trim().max(100).default(""),
  modelId: z.enum(["eleven_v4", "eleven_v3", "eleven_multilingual_v2", "eleven_flash_v2_5"]).default("eleven_multilingual_v2"),
  stability: unit.default(0.5), similarity: unit.default(0.75),
  clickSound: media, revealSound: media,
  camera: cameraSettingsSchema.optional(),
  style:productionStyleSchema.optional(),
});
const point = { x: unit, y: unit };
export const markSchema = z.strictObject({
  ...point, at: time, kind: z.enum(["click", "move", "focus"]).default("click"),
  label: z.string().max(70).default(""),
  region: regionSchema.optional().describe("Normalized target [left, top, width, height] in the recording."),
  hold: z.number().min(0.25).max(10).optional(),
  phrase: z.string().trim().max(100).optional().describe("Spoken phrase to follow in the aligned transcript."),
  visibleUntil: time.optional().describe("Scene time when the control leaves the screen. Stop emphasis before this frame."),
  emphasis:z.enum([...accents,"none"]).optional(),
  result: z.strictObject({
    previous:z.string().max(100), current:z.string().max(100), priority:unit,
    actionAt:time,
  }).optional().describe("Observed public output and the time of the action that changed it."),
});
export const frameSchema = z.strictObject({
  ...point, at: time, zoom: z.number().min(1).max(6),
  ease: z.enum(easings).optional(), titleY: unit.optional(), opacity: unit.default(1),
});
export const maskSchema = z.strictObject({
  ...point, width: unit.positive(), height: unit.positive(),
  start: time.default(0), end: time.optional(), mode: z.enum(["blur", "cover"]).default("blur"),
}).refine(m => m.x + m.width <= 1.000001 && m.y + m.height <= 1.000001 && (m.end === undefined || m.end > m.start),
  "Keep masks inside the source and set end after start.");
const override = z.strictObject({
  source: digest.optional(), trim: z.number().min(0).max(86400).optional(),
  composition: compositionSchema.optional(),
  frames: z.array(frameSchema).min(1).max(600).optional(),
  fit: z.enum(["contain", "cover"]).optional(),
  direction: cameraSettingsSchema.optional(),
  targets: z.array(markSchema).max(2000).optional(),
  accents:z.array(accentSchema).max(200).optional(),
  focusWindow:z.strictObject({x:z.number(),y:z.number(),w:z.number().positive(),h:z.number().positive()}).optional(),
  bridges:z.array(bridgeSchema).max(100).optional(),
  x: unit.optional(), y: unit.optional(), zoom: z.number().min(1).max(6).optional(),
  size: z.number().min(0.5).max(2).optional(), title: z.string().max(130).optional(),
});
export const sceneSchema = z.strictObject({
  title: z.string().max(130).default(""), subtitle: z.string().max(180).default(""),
  duration: z.number().min(0.5).max(120).default(5),
  layout: z.enum(layouts).default("tour"), transition: z.enum(transitions).default("fade"),
  source: media, trim: z.number().min(0).max(86400).default(0),
  fit: z.enum(["contain", "cover"]).default("contain"),
  follow: z.boolean().default(true), mascot: z.boolean().default(true),
  marks: z.array(markSchema).max(2000).default([]), masks: z.array(maskSchema).max(24).default([]),
  frames: z.array(frameSchema).max(100).default([]),
  variants: z.partialRecord(formatSchema, override).default({}),
  effects: z.array(z.strictObject({ asset: digest, at: time, gain: volume.default(1), directed:z.boolean().optional() })).max(20).default([]),
}).superRefine((s, ctx) => {
  for (const [format,v] of Object.entries(s.variants)) {
    if(v?.accents?.some(a=>a.end>s.duration+.00001) || v?.bridges?.some(b=>b.at>=s.duration))
      ctx.addIssue({code:"custom",path:["variants",format],message:"Keep emphasis and transitions inside the scene."});
    v?.frames?.forEach((f,i,a)=>{
      if(f.at>=s.duration || (i>0 && f.at<=a[i-1].at))
        ctx.addIssue({code:"custom",path:["variants",format,"frames",i],message:"Keep camera keys in order and inside the scene."});
    });
    if(v?.targets?.some(t=>t.at>=s.duration))
      ctx.addIssue({code:"custom",path:["variants",format,"targets"],message:"Target outside the scene."});
  }
  for (const [key, values] of Object.entries({ frames: s.frames, marks: s.marks, effects: s.effects })) {
    values.forEach(({ at }, i) => {
      if (at >= s.duration || (key === "frames" && i > 0 && at <= values[i - 1].at))
        ctx.addIssue({ code: "custom", path: [key, i], message: "Keep events inside the scene and keyframes in increasing time order." });
    });
  }
  if (s.masks.some(m => m.start >= s.duration || (m.end ?? 0) > s.duration))
    ctx.addIssue({ code: "custom", path: ["masks"], message: "Mask timing exceeds the scene." });
});
export const cueSchema = z.strictObject({
  start: time, end: time, text: z.string().trim().min(1).max(300), hidden:z.boolean().optional(),
  words: z.array(z.strictObject({ start:time, end:time, accent:z.boolean() })).max(300).optional(),
});
export const productionSchema = z.strictObject({
  fps: z.union([z.literal(30),z.literal(60)]).default(30),
  shutter: z.number().min(0).max(1).default(0),
  mix: mixSchema.optional(),
  name, kit: kitSchema.prefault({}), episodeId: z.string().max(100).nullable().default(null),
  scenes: z.array(sceneSchema).min(1).max(50),
  script: z.string().max(10000).default(""), narration: media, bed: media,
  voiceGain: volume.default(1), bedGain: volume.default(0.18), sourceGain: volume.default(0.65), effectGain: volume.default(0.7),
  captions: z.array(cueSchema).max(1000).default([]), burnCaptions: z.boolean().default(true),
  autoSound: z.boolean().default(true),
}).superRefine((p, ctx) => {
  const length = duration(p);
  if (length > 600) ctx.addIssue({ code: "custom", path: ["scenes"], message: "A production can run up to 10 minutes." });
  p.captions.forEach((c, i) => {
    if (c.start >= c.end || c.end > length + 0.00001 || (i && c.start < p.captions[i - 1].end))
      ctx.addIssue({ code: "custom", path: ["captions", i], message: "Use ordered, non-overlapping captions within the cut." });
  });
});

export type BrandKit = z.output<typeof kitSchema>;
export type Mark = z.output<typeof markSchema>;
export type Frame = z.output<typeof frameSchema>;
export type Scene = z.output<typeof sceneSchema>;
export type Production = z.output<typeof productionSchema>;
export type Media = {
  id: string; name: string; kind: "image" | "video" | "audio"; url: string;
  width?: number | null; height?: number | null; duration: number | null; hasAudio: boolean; fps?:number|null;
};
export type Saved<T> = { id: string; revision: number; updated: number; value: T };
export type Entry = Omit<Saved<unknown>, "value"> & { name: string };
export type ExportResult = {
  id: string; productionId: string; revision: number; state: "rendering" | "ready" | "failed";
  progress: number; error?: string; reusedScenes?: number; files: { name: string; url: string }[];
};
export type FontFile = { id:string; name:string; url:string };
export type Catalog = { productions: Entry[]; kits: Saved<BrandKit>[]; components: Saved<Scene>[]; media: Media[]; fonts:FontFile[] };
export function resolveScene(s: Scene, format:Format): Scene {
  const v = s.variants[format];
  return v ? { ...s, fit: v.fit ?? s.fit, source: v.source ?? s.source, trim: v.trim ?? (v.source ? 0 : s.trim),
    marks: v.targets ?? (v.direction && v.source && v.source!==s.source ? [] : s.marks) } : s;
}
export function projectFonts(p:Production) {
  const names = new Set([p.kit.font]);
  if(p.kit.style)names.add(p.kit.style.captionFont);
  for(const l of p.kit.style?.character?.layers??[])if(l.font)names.add(l.font);
  for(const s of p.scenes) for(const v of Object.values(s.variants)){
    const c = v?.composition;
    if(c?.subtitles) names.add(c.subtitles.font);
    for(const l of c?.layers ?? []) if(l.font) names.add(l.font);
  }
  return [...names].filter(f=>/^rh[a-f0-9]{64}$/.test(f));
}
export function duration(p: { scenes: { duration: number }[] }) {
  return p.scenes.reduce((sum, s) => sum + s.duration, 0);
}

export function assets(p: Production): Map<string, Media["kind"] | "visual"> {
  const ids = new Map<string, Media["kind"] | "visual">();
  for (const scene of p.scenes) if (scene.source) ids.set(scene.source, "visual");
  for (const s of p.scenes) for(const v of Object.values(s.variants)){
    if(v?.source) ids.set(v.source,"visual");
    for (const shot of v?.composition?.shots ?? []) ids.set(shot.asset,"video");
    for (const l of v?.composition?.layers ?? []) if(l.asset) ids.set(l.asset,"visual");
  }
  for(const clip of p.mix?.clips ?? []) ids.set(clip.asset,"audio");
  if (p.kit.mascot) ids.set(p.kit.mascot, "visual");
  if (p.kit.logo) ids.set(p.kit.logo, "image");
  if (p.kit.style?.resultSound) ids.set(p.kit.style.resultSound,"audio");
  for (const id of [p.narration, p.bed, p.kit.clickSound, p.kit.revealSound, ...p.scenes.flatMap(s => s.effects.map(e => e.asset))])
    if (id) ids.set(id, "audio");
  return ids;
}

export const templates = ["launch", "walkthrough", "feature"] as const;
export const briefSchema = z.strictObject({
  name, feature: name, source: media, kitId: z.string().max(80).optional(),
  camera: z.union([z.literal(false),cameraSettingsSchema]).optional(),
  seconds: z.number().min(6).max(120).default(30),
  template: z.enum(templates).default("launch"), script: z.string().max(10000).default(""),
  cta: z.string().max(100).default("Try it today"),
  marks: z.array(markSchema).max(2000).default([]),
});
export function compose(raw: z.input<typeof briefSchema>, kit?: BrandKit): Production {
  const b = briefSchema.parse(raw);
  const base = { source: b.source, marks: b.marks, duration: b.seconds, title: b.feature };
  const edge = Math.min(3, Math.floor(b.seconds * 2) / 10);
  if (b.template === "launch" && b.marks.some(m => m.at >= b.seconds - 2 * edge))
    throw new z.ZodError([{ code: "custom", path: ["marks"], message: "The capture exceeds the demo scene. Choose walkthrough or increase the total seconds." }]);
  const scenes = b.template === "launch" ? [
    { layout: "hero", title: b.name, subtitle: b.feature, duration: edge, transition: "slide" },
    { ...base, layout: "tour", transition: "wipe", duration: b.seconds - 2 * edge },
    { layout: "outro", title: b.cta, subtitle: b.name, duration: edge, transition: "fade" },
  ] : b.template === "feature" ? [
    { ...base, layout: "spotlight", subtitle: b.name, transition: "slide",
      frames: b.marks.length ? [] : [{ at: 0, x: 0.5, y: 0.5, zoom: 1 }, { at: b.seconds * 0.8, x: 0.6, y: 0.4, zoom: 1.3 }] },
  ] : [{ ...base, layout: "tour", transition: "cut" }];
  return productionSchema.parse({ name: b.name, kit, scenes, script: b.script });
}

export function soundCues(s: Scene, kit: BrandKit, auto: boolean) {
  const effects = [...s.effects];
  if (auto) {
    if (kit.revealSound && s.transition !== "cut") effects.push({ at: 0, asset: kit.revealSound, gain: 0.65 });
    let last = -1;
    for (const m of s.marks.toSorted((a, b) => a.at - b.at)) {
      if (m.kind === "click" && m.at - last >= 0.25 && kit.clickSound) {
        effects.push({ asset: kit.clickSound, at: m.at, gain: 0.8 });
        last = m.at;
      }
    }
  }
  return effects;
}

export const voiceRequest = (p: Production) => ({
  text: p.script, voiceId: p.kit.voiceId, modelId: p.kit.modelId,
  voiceSettings: { stability: p.kit.stability, similarity_boost: p.kit.similarity },
});
