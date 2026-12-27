import { compositionSchema, type Composition } from "./motion.js";
import { sceneSchema, type Format, type Mark, type Scene } from "./production.js";

// A paint strip stores only changed frames. Play those frames at the time
// they were captured rather than racing through the strip at encoder speed.
export function recordingScene(asset: string, duration: number, marks: Mark[], formats: Format[],
  viewport: [number,number], frameMap?: [number,number][]): Scene {
  const length = Math.max(.5, frameMap?.at(-1)?.[0] ?? duration);
  const events = marks.filter(m => m.at < length);
  if (!frameMap?.length) return sceneSchema.parse({ source: asset, duration: length, marks: events, transition: "cut" });
  const [w,h] = viewport;
  const pointer: Composition["pointer"] = [];
  const clicks: number[] = [];
  for (const m of events) {
    if (m.kind === "focus") continue;
    const previous = pointer.at(-1);
    if (previous && m.at - previous[0] > .55) pointer.push([m.at-.52, previous[1], previous[2], 0]);
    pointer.push([m.at, m.x*w, m.y*h, .07]);
    if (m.kind === "click") clicks.push(m.at);
  }
  const composition = compositionSchema.parse({
    viewport, shots: [{ at:0, asset, name:"Screen recording", frames:frameMap }],
    pointer, clicks, camera: [[0,1,0,0,"step"]],
    layers: [{id:"Screen",kind:"screen",pad:0}, {id:"Pointer",kind:"cursor",size:1.8,fill:"#ffffff",stroke:"#171717"}],
  });
  return sceneSchema.parse({ duration:length, transition:"cut", marks:events,
    variants: Object.fromEntries(formats.map(f => [f, { composition }])) });
}
