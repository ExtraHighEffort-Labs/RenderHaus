import { z } from "zod";
import { cameraCommandSchema } from "./camera-command.js";
import { type CameraPlan } from "./camera-director.js";
import { cameraSettingsSchema, type Region } from "./camera-settings.js";
import { type Composition } from "./motion.js";
import { accentSchema, duration, formats, markSchema, productionStyleSchema,
  type Accent, type Format, type Mark, type Production } from "./production.js";

export const directionOptions=z.strictObject({
  sceneIndex:z.number().int().min(0).max(49),
  formats:cameraCommandSchema.shape.formats,
  settings:cameraSettingsSchema.optional(),
  narration:z.boolean().default(true),
  preserveCamera:z.boolean().default(false).describe("Keep authored camera keys and framing while generating other tracks."),
  analyze:z.boolean().optional().describe("Include local pixel changes in addition to recorded outputs."),
  emphasis:z.boolean().default(true),
  style:z.boolean().default(false).describe("Apply kit typography, transition and caption defaults to selected formats."),
  character:z.boolean().default(false).describe("Insert the kit character as editable layers on a motion track."),
  sound:z.boolean().default(false).describe("Add result sounds to the shared mix or scene effects."),
  transitionPhrase:z.string().trim().min(1).max(100).optional(),
  targets:z.array(markSchema).max(2000).optional().describe("One format only. Optional replacement evidence, including observed changes and spoken phrases."),
});
export const directionCommand=directionOptions.extend({
  id:z.string().min(1).max(100),revision:z.number().int().positive().optional(),
  action:z.enum(["plan","apply","inspect","restore"]),replace:z.boolean().optional(),
  restoreRevision:z.number().int().positive().optional(),
});
export type DirectionOptions=z.infer<typeof directionOptions>;
export type Beat = {target:Mark; spoken?:{start:number;end:number}; score:number; evidence:string};
const clean=(v:string)=>v.toLowerCase().replace(/[^\p{L}\p{N}]/gu,"");
const local=(v:number)=>Math.round(v*10000)/10000;

export function sceneWords(p:Production,index:number){
  const start=duration({scenes:p.scenes.slice(0,index)}),end=start+p.scenes[index].duration;
  return p.captions.flatMap(c=>{
    const tokens=c.text.trim().split(/\s+/);
    return tokens.map((token,i)=>{
      const a=c.words?.[i], at=a?.start??c.start+(c.end-c.start)*i/tokens.length;
      const until=a?.end??c.start+(c.end-c.start)*(i+1)/tokens.length;
      return {text:clean(token),start:local(Math.max(0,at-start)),end:local(Math.min(end,until)-start),aligned:!!a};
    });
  }).filter(w=>w.text && w.start<p.scenes[index].duration && w.end>0);
}
type Words=ReturnType<typeof sceneWords>;
export function matchPhrase(words:Words,phrase:string,near:number) {
  const tokens=phrase.trim().split(/\s+/).map(clean).filter(Boolean);
  if(!tokens.length)return;
  let best:{start:number;end:number}|undefined;
  for(const [i,w] of words.entries()){
    if(!tokens.every((token,j)=>words[i+j]?.text===token))continue;
    if(!best || Math.abs(w.start-near)<Math.abs(best.start-near))
      best={start:w.start,end:words[i+tokens.length-1].end};
  }
  return best;
}

// A physical click remains at its recorded time. A result can wait for the
// corresponding phrase, but must never appear before the data is on screen.
export function chooseBeats(events:Mark[],words:Words,length:number,hold:number) {
  const clicks=events.filter(m=>m.kind==="click").map(m=>m.at).sort((a,b)=>a-b);
  const selected:Beat[]=[];
  const ranked=events.map(event=>{
    const actionAt=clicks.findLast(t=>t<=event.at && event.at-t<=1.5);
    const region=event.region;
    const inferred=event.kind==="focus" && !event.result && !event.label && region && actionAt!==undefined;
    // Pixel-only recordings supply a position but no readable amount. Keep
    // these lower priority than measured DOM outputs for the same action.
    const m:Mark=inferred ? {...event,result:{actionAt,previous:"",current:"",
      priority:Math.min(.59,.35+region[2]*region[3]*3)}} : event;
    const r=m.result;
    const deadline=clicks.find(t=>t>(r?.actionAt??m.at)+.04)??length;
    const phrase=m.phrase || m.label;
    const hit=matchPhrase(words,phrase,m.at);
    const spoken=hit && hit.end>=m.at-.45 && hit.start<deadline && (m.phrase || r || Math.abs(hit.start-m.at)<4) ? hit : undefined;
    const at=m.kind==="click"?m.at:Math.max(m.at,spoken?.start??m.at);
    const score=(spoken?3:0)+(r?r.priority: m.kind==="click"?1:m.label ? .75:.35);
    const read=m.hold??Math.max(hold,(spoken?.end??at)-at+.32);
    const target={...m,at,hold:Math.min(10,read)};
    return {target,spoken,score,deadline,fixed:m.hold!=null,evidence:inferred?"changed region":r?"changed output":m.kind==="click"?"control":m.kind==="move"?"pointer pause":"focus"};
  }).sort((a,b)=>b.score-a.score);
  const fixedHolds=new Set<Mark>();
  for(const {deadline,fixed,...beat} of ranked){
    const m=beat.target;
    if(m.at>=length || (m.result && m.at>=deadline))continue;
    if(m.result && selected.some(b=>b.target.result?.actionAt===m.result!.actionAt &&
       (!beat.spoken || Math.abs(b.target.at-m.at)<.7)))continue;
    if(m.kind!=="click" && !m.result && selected.some(b=>Math.abs(b.target.at-m.at)<.65))continue;
    if(m.result && !beat.spoken){
      // Let the viewer see the input before travelling to a distinct output.
      const reaction=Math.max(m.at,m.result.actionAt+Math.min(1.45,hold+.35));
      if(reaction+.55<deadline)m.at=reaction;
    }
    if(fixed)fixedHolds.add(m);
    selected.push(beat);
  }
  const ordered=selected.sort((a,b)=>a.target.at-b.target.at);
  for(const [i,b] of ordered.entries()){
    const m=b.target, next=ordered[i+1]?.target;
    if(fixedHolds.has(m))continue;
    if(next?.result && m.kind==="click" && next.result.actionAt===m.at && next.at-m.at>=1)
      m.hold=Math.max(.25,Math.min(m.hold!,next.at-m.at-.82));
    if(!next && b.spoken && words.length && length-m.at<6)
      m.hold=Math.max(m.hold!,words.at(-1)!.end-m.at+.2);
  }
  return ordered;
}

export function parseAmount(text:string) {
  const match=/^([+−-]?[$€£¥]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,6}))?(%?)$/.exec(text.trim());
  if(!match)return;
  const value=Number(match[2].replaceAll(",","")+"."+(match[3]??""));
  if(!Number.isFinite(value)||value>1e12)return;
  return {value,prefix:match[1],decimals:match[3]?.length??0,suffix:match[4]};
}

export function suggestAccents(beats:Beat[],p:Production,index:number,f:Format,plan:CameraPlan) {
  const s=p.scenes[index],style=p.kit.style??productionStyleSchema.parse({});
  const manual=(s.variants[f]?.accents??[]).filter(a=>a.manual);
  const generated:Accent[]=[];
  const interval=style.emphasis==="sparse"?1.65:.82;
  for(const b of [...beats].sort((a,b)=>b.score-a.score)){
    const m=b.target;
    if(manual.length+generated.length>=200)break;
    if(m.emphasis==="none" || style.emphasis==="off" || m.kind==="move")continue;
    const at=Math.max(0,m.at-(m.result?0:m.visibleUntil!=null ? .32 : .16));
    const x=Math.max(0,m.x-.05), y=Math.max(0,m.y-.04);
    const region:Region=m.region??[x,y,Math.min(.1,1-x),Math.min(.08,1-y)];
    if(region[2]*region[3]>.45)continue;
    const stop=s.variants[f]?.composition?.shots.find(shot=>shot.at>m.at)?.at??s.duration;
    const group=plan.groups.find(g=>m.at>=g.at && m.at<=g.last);
    const following=beats.find(o=>o.target.at>m.at+.3 && o.target.kind==="click");
    const cut=following?following.target.at-(following.target.visibleUntil!=null ? .4 : .25):s.duration;
    const end=Math.min(stop,cut,s.duration,m.visibleUntil??Infinity,group?.leave??Infinity,at+Math.max(.82,Math.min(3,m.hold??plan.settings.hold)));
    if(end-at<.38 || [...manual,...generated].some(a=>a.at<end+.06 && a.end+.06>at || Math.abs(a.at-at)<interval))continue;
    const amount=parseAmount(m.result?.current??"");
    const prior=parseAmount(m.result?.previous??"");
    const kind=m.emphasis??(amount && m.result!.priority>.9?"number":
      m.result?"underline":m.kind==="click"? (region[2]>.32?"highlight":"spotlight"):
      m.label? "callout" : region[2]<.16?"arrow":"highlight");
    if(s.masks.some(mask=>mask.start<end && (mask.end??s.duration)>at &&
      mask.x<region[0]+region[2] && mask.y<region[1]+region[3] && mask.x+mask.width>region[0] && mask.y+mask.height>region[1]))continue;
    generated.push(accentSchema.parse({at:local(at),end:local(end),region,label:m.label,color:style.highlight,
      kind:kind==="number"&&!amount?"callout":kind,...(amount?{to:amount.value,from:prior?.prefix===amount.prefix?prior.value:0,
        decimals:amount.decimals,prefix:amount.prefix,suffix:amount.suffix}:{})}));
    if(generated.length+manual.length>=200)break;
  }
  return [...generated,...manual].sort((a,b)=>a.at-b.at);
}

export function captionStyle(p:Production,f:Format){
  const style=p.kit.style??productionStyleSchema.parse({}),{width,height}=formats[f];
  const size=style.captionSize*(height>width?1.06:1), h=size*1.56;
  return {treatment:style.treatment,font:style.captionFont,accent:style.highlight,background:style.captionPaper,
    text:style.captionInk,idle:style.captionInk,weight:830,tracking:-.028,size,x:0,
    maxWidth:width*(height>width ? .83 : .8),y:height*(1-style.captionBottom)-h/2,
    height:h,leading:h+8,center:true,singleLine:true};
}

// Expand the reusable rig into normal, individually editable layers. Namespace
// channels and bindings to avoid retargeting any authored transforms.
export function placeCharacter(c:Composition,p:Production,f:Format,at:number) {
  const rig=p.kit.style?.character;
  if(!rig)throw Error("Choose a kit with a vector character.");
  const prefix="KitActor.";
  if(c.layers.some(l=>l.id.startsWith(prefix)) || Object.keys(c.channels).some(k=>k.startsWith(prefix)))
    throw Error("This scene already has a kit character. Edit its motion tracks.");
  const {width,height}=formats[f],size=Math.min(width,height)*.23;
  const channels={...c.channels};
  for(const [name,keys] of Object.entries(rig.channels))
    channels[prefix+name]=keys.map(([time,v,e])=>[time+at,v,e]);
  const pose=p.kit.style!.mascotMotion;
  if(pose!=="still")channels[prefix+"Arrival"]=[[at,0,"linear"],[at+.45,1,"back"]];
  const layers=rig.layers.map(l=>{
    const copy=structuredClone(l);
    copy.id=prefix+l.id;copy.parent=prefix+(l.parent??"Root");
    if(copy.start!=null)copy.start+=at;
    if(copy.end!=null)copy.end+=at;
    const remap=(v:unknown)=>{if(Array.isArray(v) && typeof v[0]==="string")v[0]=prefix+v[0]};
    for(const v of Object.values(copy))remap(v);
    copy.points?.forEach(remap);
    return copy;
  });
  const factor=size/Math.max(...rig.viewport);
  const root:Composition["layers"][number]={id:prefix+"Root",kind:"group",start:at,x:width-size*.7,y:height*.25,
    anchor:[rig.viewport[0]/2,rig.viewport[1]/2],scale:factor};
  if(pose==="spring")root.scale=[prefix+"Arrival",factor,0];
  if(pose==="peek")root.x=[prefix+"Arrival",-size*1.5,width+size*.8];
  if(pose==="nod")root.rotate=[prefix+"Arrival",28,-28];
  return {...c,channels,layers:[...c.layers,root,...layers]};
}
