import { z } from "zod";

// The document is inert data. Numeric properties can link to a named scalar
// animation with an optional multiplier and offset, never executable expressions.
const n = z.number().min(-1000000).max(1000000);
const time = z.number().min(-600).max(1200);
const id = z.string().regex(/^[\w .-]{1,96}$/);
const color = z.string().regex(/^#[\da-f]{6}([\da-f]{2})?$/i);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const typeface = z.union([z.enum(["Inter","Space Grotesk","JetBrains Mono"]), z.string().regex(/^rh[a-f0-9]{64}$/)]);
export const curves = ["linear","in2","out2","in3","out3","in4","out4","out5","inOut","inOut5","smoother","sine","back","step"] as const;
const curve = z.enum(curves);
const track = z.array(z.tuple([time,n,curve])).min(1).max(4000);
const prop = z.union([n, z.tuple([id,n,n])]);
const span = z.tuple([time,time]);
const box = z.tuple([n,n,n,n]);
const stroke = z.strictObject({
  id, parent: id.optional(), kind: z.enum(["group","rectangle","circle","ellipse","arc","path","bezier","text","counter","image","screen","highlight","strike","spot","cursor"]),
  hidden: z.boolean().optional(), start: time.optional(), end: time.optional(),
  x: prop.optional(), y: prop.optional(), rotate: prop.optional(), scale: prop.optional(),
  sx: prop.optional(), sy: prop.optional(), alpha: prop.optional(), anchor: z.tuple([n,n]).optional(),
  width: prop.optional(), height: prop.optional(), radius: prop.optional(),
  fill: color.optional(), stroke: color.optional(), line: n.optional(), clip: z.boolean().optional(),
  path: z.string().max(20000).optional(), points: z.array(prop).max(8).optional(),
  from: prop.optional(), to: prop.optional(), bounds: box.optional(), pad:n.optional(), dim:n.optional(),
  text: z.string().max(500).optional(), size: z.number().positive().max(800).optional(), font: typeface.optional(),
  value: prop.optional(), digits: z.number().int().min(1).max(12).optional(),
  decimals:z.number().int().min(0).max(6).optional(),
  prefix:z.string().max(12).optional(),suffix:z.string().max(12).optional(),
  weight: n.optional(), stretch: n.optional(), tracking: n.optional(), align: z.enum(["left","center","right"]).optional(),
  chip: color.optional(), shadow: n.optional(), stagger: n.optional(), rise: n.optional(), tilt: n.optional(),
  reveal: n.optional(), maxWidth: n.optional(), space: z.enum(["screen","source"]).optional(),
  asset: hash.optional(), frame: z.number().int().nonnegative().optional(),
});
export const shotSchema = z.strictObject({
  name: id, at: time, asset: hash,
  frames: z.array(z.tuple([time, z.number().int().min(0).max(999999)])).min(1).max(2000),
  guard: z.strictObject({ first:n,last:n,right:n }).optional(),
});
export const compositionSchema = z.strictObject({
  viewport: z.tuple([z.number().positive().max(16384),z.number().positive().max(16384)]),
  shots: z.array(shotSchema).max(100),
  camera: z.array(z.tuple([time,z.number().min(0.001).max(100),n,n,curve])).min(1).max(2000),
  pointer: z.array(z.tuple([time,n,n,n])).max(4000).default([]),
  clicks: z.array(time).max(1000).default([]), hide: z.array(span).max(100).default([]),
  channels: z.record(id,track).default({}), layers: z.array(stroke).max(1000),
  subtitles: z.strictObject({
    treatment:z.enum(["reveal","marker"]).optional(), maxWidth:z.number().positive().max(16384).optional(),
    font:typeface, size:n, x:n, y:n, center:z.boolean(), singleLine:z.boolean(), height:n, leading:n,
    accent: color, background:color, text:color, idle:color, weight:n, tracking:n,
  }).optional(),
}).superRefine((spec, ctx) => {
  const fail = (message:string) => ctx.addIssue({code:"custom",message});
  const check = (keys: number[]) => {
    if (keys.some((t,i) => i > 0 && keys[i-1] > t)) fail("Keep timeline keys in time order.");
  };
  check(spec.camera.map(k=>k[0])); check(spec.shots.map(k=>k.at)); check(spec.pointer.map(k=>k[0]));
  for (const s of spec.shots) check(s.frames.map(k=>k[0]));
  for (const keys of Object.values(spec.channels)) check(keys.map(k=>k[0]));
  const depth = new Map<string, number>();
  for (const l of spec.layers) {
    const level = l.parent ? (depth.get(l.parent) ?? 100) + 1 : 0;
    if (depth.has(l.id) || level > 20) fail("Layer names must be unique. Place parents before children within 20 levels.");
    depth.set(l.id,level);
    if (l.kind === "image" && !l.asset) fail("Image layer needs an asset.");
    if (l.kind === "counter" && l.value === undefined) fail("Bind a number or animation channel to the counter.");
    if (l.kind === "bezier" && l.points?.length !== 8) fail("Bezier layers require four points.");
    if (l.kind === "screen" && !spec.shots.length) fail("Add a shot before drawing the screen.");
    for (const [key,v] of Object.entries(l)) {
      for (const item of key === "points" ? l.points ?? [] : [v]) {
        if (Array.isArray(item) && typeof item[0] === "string" && !Object.hasOwn(spec.channels,item[0]))
          fail("Missing animation channel " + item[0]);
      }
    }
  }
});
export const audioClipSchema = z.strictObject({
  name:z.string().min(1).max(140), asset:hash, bus:z.enum(["voice","effect","bed"]),
  at:time, trim:z.number().min(0).max(86400), length:z.number().positive().max(600),
  speed:z.number().min(0.1).max(5).default(1), pan:z.number().min(-1).max(1).default(0),
  db:z.number().min(-120).max(36), level:z.enum(["gain","peak","rms"]).default("gain"),
  fadeIn:time.nonnegative().default(0), fadeOut:time.nonnegative().default(0),
  lowPass:z.number().min(20).max(22000).optional(), loopFade:z.number().min(0).max(30).optional(),
  muted:z.boolean().default(false),
  directedScene:z.number().int().min(0).max(49).optional(),
});
export const mixSchema = z.strictObject({
  clips:z.array(audioClipSchema).max(512), masterDb:z.number().min(-90).max(30).default(0),
  voiceLeveling:z.boolean().default(true), duck:z.number().min(0).max(1).default(0.3),
  ceiling:z.number().min(.1).max(1).default(.9),
});
export type SoundMix = z.infer<typeof mixSchema>;
export type Composition = z.infer<typeof compositionSchema>;
export type Layer = z.infer<typeof stroke>;
export type Animated = z.infer<typeof prop>;
export type Curve = z.infer<typeof curve>;
export type Shot = z.infer<typeof shotSchema>;
export function tween(u:number, e:Curve) {
  const x = Math.max(0,Math.min(1,u));
  switch (e) {
    case "step": return x === 1 ? 1 : 0;
    case "linear": return x;
    case "smoother": return x**3 * (10 + x * (6*x - 15));
    case "in2": return x*x;
    case "in3": return x**3;
    case "in4": return x**4;
    case "out2": return 1-(1-x)**2;
    case "out3": return 1-(1-x)**3;
    case "out4": return 1-(1-x)**4;
    case "out5": return 1-(1-x)**5;
    case "inOut": return x < .5 ? 4*x**3 : 1-(-2*x+2)**3/2;
    case "inOut5": return x < .5 ? 16*x**5 : 1-(-2*x+2)**5/2;
    case "sine": return .5-.5*Math.cos(Math.PI*x);
    case "back": return 1+2.7*(x-1)**3+1.7*(x-1)**2;
  }
}
export const lerp = (a:number,b:number,t:number) => a+(b-a)*t;
function pair<K extends [number,...unknown[]]>(keys:K[], t:number) {
  let lo=0, hi=keys.length;
  while(lo<hi){const mid=(hi+lo)>>1; if(keys[mid][0]<=t) lo=mid+1; else hi=mid;}
  const a=keys[Math.max(0,lo-1)], b=keys[Math.min(lo,keys.length-1)];
  return {a,b,u:a===b?0:(t-a[0])/(b[0]-a[0])};
}
export function valueAt(c:Composition,t:number,p:Animated|undefined,fallback=0) {
  if (p===undefined || typeof p==="number") return p ?? fallback;
  const {a,b,u}=pair(c.channels[p[0]],t);
  return p[2]+p[1]*lerp(a[1],b[1],tween(u,b[2]));
}
export function cameraAt(c:Composition,t:number) {
  const {a,b,u}=pair(c.camera,t);
  if(a===b) return {scale:a[1],x:a[2],y:a[3]};
  const f=tween(u,b[4]);
  const scale=Math.exp(lerp(Math.log(a[1]),Math.log(b[1]),f));
  // Interpolate the projected camera origin by scale for a fixed zoom pivot.
  const w=Math.abs(b[1]-a[1]) < a[1]*.02 ? f : (scale-a[1])/(b[1]-a[1]);
  return {scale,x:lerp(a[2],b[2],w),y:lerp(a[3],b[3],w)};
}
export function shotAt(c:Composition,t:number) {
  const shot=c.shots.findLast(s=>s.at<=t) ?? c.shots[0];
  if (!shot) return;
  const {a,b,u}=pair(shot.frames,t);
  return {shot, frame: Math.floor(lerp(a[1],b[1],u)+1e-6)};
}
export function pointerAt(c:Composition,t:number) {
  const {a,b,u}=pair(c.pointer,t);
  const f=tween(u,"inOut"), arc=b[3]*Math.sin(Math.PI*f);
  return {x:lerp(a[1],b[1],f)-(b[2]-a[2])*arc,y:lerp(a[2],b[2],f)+(b[1]-a[1])*arc};
}
