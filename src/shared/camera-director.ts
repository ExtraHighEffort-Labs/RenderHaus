import { cameraSettings, type CameraSettings, type Region } from "./camera-settings.js";
import { pointerAt, type Composition } from "./motion.js";
import { formats, type Format, type Frame, type Mark, type Scene } from "./production.js";
import { footageBox, type Rect } from "./stage.js";

const clamp = (v:number, lo:number, hi:number) => Math.max(lo,Math.min(hi,v));
const round = (v:number) => Math.round(v*1e6)/1e6;
const union = (a:Region,b:Region):Region => {
  const x=Math.min(a[0],b[0]), y=Math.min(a[1],b[1]);
  return [x,y,Math.max(a[0]+a[2],b[0]+b[2])-x,Math.max(a[1]+a[3],b[1]+b[3])-y];
};
function bounds(m:Mark):Region {
  const x=Math.max(0,m.x-.045),y=Math.max(0,m.y-.043);
  const point:Region=[x,y,Math.min(1,m.x+.045)-x,Math.min(1,m.y+.043)-y];
  return m.region ? union(m.region,point) : point;
}

export type CameraGroup = {
  at:number; last:number; region:Region; count:number; hold:number; label:string;
  kind:Mark["kind"]; arrive:number; leave:number;
  reveal?:{at:number;region:Region;arrive:number};
};
export type CameraPlan = {
  format:Format; settings:Required<CameraSettings>; window:Rect;
  groups:CameraGroup[]; frames?:Frame[]; camera?:Composition["camera"]; notes:string[];
  evidence?:Mark[];
};

// Resolve the visible portion of a translated/clipped screen. Do not try to
// flatten rotating, animated or duplicated screen rigs onto a single camera.
function screenBox(c:Composition,format:Format,captions:boolean):Rect {
  const {width,height}=formats[format];
  const layers=new Map(c.layers.map(l=>[l.id,l]));
  const screens=c.layers.filter(l=>l.kind==="screen"&&!l.hidden);
  if(screens.length!==1)throw Error("Choose a composition with one visible screen.");
  let node= screens[0];
  const chain=[node];
  while(node.parent){node=layers.get(node.parent)!;chain.unshift(node);}
  let x=0,y=0,left=0,top=0,right=width,bottom=height;
  for(const l of chain) {
    if(l.hidden || l.rotate || (l.scale??1)!==1 || (l.sx??1)!==1 || (l.sy??1)!==1 ||
       Array.isArray(l.x)||Array.isArray(l.y)||l.space==="source")
      throw Error("Use a static, unscaled screen group to direct this camera.");
    x+=(l.x??0)-(l.anchor?.[0]??0); y+=(l.y??0)-(l.anchor?.[1]??0);
    if(l.clip){
      if(l.kind!=="rectangle" || typeof l.width!=="number" || typeof l.height!=="number")
        throw Error("The automatic camera needs a fixed rectangular screen clip.");
      left=Math.max(left,x);top=Math.max(top,y);
      right=Math.min(right,x+l.width);bottom=Math.min(bottom,y+l.height);
    }
  }
  const sub=captions && c.subtitles;
  if(sub){
    const end=sub.y+sub.height+(sub.singleLine?0:sub.leading);
    if(end>top && sub.y<bottom){
      if(sub.y>(bottom+top)/2)bottom=sub.y;
      else if(end<(bottom+top)/2)top=end;
    }
  }
  left=Math.max(0,left-x);top=Math.max(0,top-y);
  right=Math.min(width,right-x);bottom=Math.min(height,bottom-y);
  if(right-left<32||bottom-top<32)throw Error("The visible screen area is too small.");
  return {x:left,y:top,w:right-left,h:bottom-top};
}

// Capture changes and annotations are evidence, not additional clicks. A
// stationary pointer is only used if neither stronger signal is available.
export function interactionTargets(s:Scene,format:Format,detected:Mark[]=[]):Mark[] {
  const variant=s.variants[format], c=variant?.composition;
  const independent=(variant?.source && variant.source!==s.source) ||
    (c?.shots.length && s.source && !c.shots.some(shot=>shot.asset===s.source));
  const marks=variant?.targets ?? (independent ? [] : s.marks);
  const events=marks.filter(m=>m.kind!=="move");
  const moves=marks.filter(m=>m.kind==="move");
  if(c && !variant?.targets){
    const [w,h]=c.viewport;
    if(c.pointer.length){
      for(const at of c.clicks){
        if(at<0 || at>=s.duration)continue;
        const p=pointerAt(c,at);
        if(p.x<0||p.y<0||p.x>w||p.y>h)continue;
        if(!events.some(m=>m.kind==="click" && Math.abs(m.at-at)<.035))
          events.push({at,x:p.x/w,y:p.y/h,kind:"click",label:""});
      }
      for(const [at,x,y] of c.pointer)if(at>=0&&at<s.duration&&x>=0&&x<=w&&y>=0&&y<=h)
        moves.push({at,x:x/w,y:y/h,kind:"move",label:""});
    }
    for(const l of c.layers){
      if(!l.bounds||l.hidden||!["spot","highlight","strike"].includes(l.kind))continue;
      const [x,y,bw,bh]=l.bounds,at=Math.max(0,l.start??0);
      if(at>=s.duration||bw<=0||bh<=0||x<0||y<0||x+bw>w||y+bh>h)continue;
      const region:Region=[x/w,y/h,bw/w,bh/h];
      const click=events.find(m=>m.kind==="click"&&m.at>=at-.06&&m.at<=(l.end??at+.65)
        &&m.x*w>=x&&m.x*w<=x+bw&&m.y*h>=y&&m.y*h<=y+bh);
      if(click) {
        // Copy before augmenting any caller-supplied marks.
        const i=events.indexOf(click);
        events[i]={...click,region:click.region?union(click.region,region):region};
      } else events.push({at,region,x:(x+bw/2)/w,y:(y+bh/2)/h,kind:"focus",label:""});
    }
  }
  for(const d of detected){
    const echo=events.some(m=>{
      if(Math.abs(m.at-d.at)>=.45 || (d.region && d.region[2]>.18))return false;
      const [x,y,w,h]=bounds(m);
      return d.x>=x-.025 && d.x<=x+w+.025 && d.y>=y-.025 && d.y<=y+h+.025;
    });
    if(!echo)events.push(d);
  }
  if(events.length)return events.toSorted((a,b)=>a.at-b.at);
  const points=moves.toSorted((a,b)=>a.at-b.at);
  return points.filter((m,i)=>{
    const next=points[i+1],prev=points[i-1];
    const dwell=(next?.at??s.duration)-m.at;
    return dwell>=.65 || (dwell>=.36 && (!prev || m.at-prev.at>.12 || Math.hypot(prev.x-m.x,prev.y-m.y)<.04));
  });
}

type Size = {width:number;height:number};
type Pose = {scale:number;x:number;y:number};
type Options = {
  scene:Scene; format:Format; source:Size; captions:boolean; targets:Mark[]; settings?:CameraSettings;
};
export function directCamera({scene:s,format,source,captions,targets,settings:input}:Options):CameraPlan {
  const settings=cameraSettings(input);
  const {lead,hold,intensity}=settings;
  const c=s.variants[format]?.composition;
  const box=c?screenBox(c,format,captions):footageBox(s,format,captions);
  const [w,h]=c?.viewport??[source.width,source.height];
  if(!(w>0&&h>0))throw Error("A visual source with dimensions is required.");
  const fit=Math.min(box.w/w,box.h/h);
  const cover=Math.max(box.w/w,box.h/h);
  // Directed tracks express zoom from a contained overview. Even a wide
  // dialog can be revealed in a portrait cut without changing other formats.
  const base=fit;
  // Avoid very soft close-ups on a low-density recording. The user's
  // intensity still controls the available overzoom for small controls.
  const density=Math.min(source.width/w,source.height/h);
  const maxScale=Math.min(c?100:Infinity,fit*6,Math.max(fit*(1+intensity),density*(1+intensity*.24)));
  const notes=new Set<string>();
  const keys:Composition["camera"]=[],frames:Frame[]=[],groups:CameraGroup[]=[];
  const plan:CameraPlan={format,settings,window:box,groups,notes:[],...(c?{camera:keys}:{frames})};

  // Use aspect-aware context rather than a fixed crop around a pointer.
  // The whole padded control or group must fit, including edge controls.
  const capacity=(r:Region)=>Math.min(box.w/(w*(r[2]+.125)),box.h/(h*(r[3]+.145)));
  const view=(region:Region,kind:Mark["kind"],previous?:Pose):Pose=>{
    const [rx,ry,rw,rh]=region;
    const strength=kind==="move" ? .55 : kind==="focus" ? .88 : 1;
    const detail=1+intensity*strength*(box.h>box.w?1.82:1.56);
    const goal=(fit+(Math.min(cover,fit*2.45)-fit)*Math.min(1,intensity*2))*detail;
    let scale=clamp(Math.min(goal,capacity(region)),base,maxScale);
    // A few pixels of letterboxing are distracting on a detail shot.
    if (scale<cover && scale>cover*.975 && cover<=maxScale &&
        (rw+.05)*w*cover<=box.w && (rh+.05)*h*cover<=box.h) scale=cover;
    // Keep a neighboring column heading or sidebar intact when a modest
    // shift to the edge still leaves breathing room around the full group.
    const visibleWidth=box.w/(w*scale);
    const left=rx+rw/2<.5;
    const edgeWidth=(left ? rx+rw : 1-rx)+.03;
    const align=visibleWidth<.9 && edgeWidth<=visibleWidth*1.06 &&
      Math.min(rx+rw/2,1-rx-rw/2)<visibleWidth*.67;
    if (align) scale=Math.max(base,Math.min(scale,box.w/(w*edgeWidth)));
    function anchor(start:number,length:number,size:number,extent:number,preferred?:number) {
      const visible=extent/(size*scale);
      if (visible>=1) return .5;
      const mid=start+length/2;
      const center=preferred==null ? mid : clamp(preferred,start+length+.025-visible/2,start-.025+visible/2);
      return clamp(center,visible/2,1-visible/2);
    }
    return {scale,x:anchor(rx,rw,w,box.w,align ? (left?0:1) : previous?.x),y:anchor(ry,rh,h,box.h,previous?.y)};
  };
  const distance=(a:Pose,b:Pose)=>Math.hypot((a.x-b.x)*w/box.w,(a.y-b.y)*h/box.h)*Math.min(a.scale,b.scale);
  const overview={scale:base,x:.5,y:.5};
  function key(at:number,pose:Pose,cut=false){
    at=round(at);
    if(c){
      const x=box.x+box.w/2-pose.x*w*pose.scale, y=box.y+box.h/2-pose.y*h*pose.scale;
      const k:Composition["camera"][number]=[at,round(pose.scale),round(x),round(y),cut?"step":"smoother"];
      if(keys.at(-1)?.[0]===at)keys.pop();
      keys.push(k);
    }else{
      if(frames.at(-1)?.at===at)frames.pop();
      frames.push({at,x:round(pose.x),y:round(pose.y),zoom:round(pose.scale/base),opacity:1,ease:"smoother"});
    }
  }
  const cuts=[0,...new Set((c?.shots??[]).slice(1).map(a=>a.at).filter(t=>t>0&&t<s.duration)),s.duration];
  const sorted=targets.filter(t=>t.at>=0&&t.at<s.duration).toSorted((a,b)=>a.at-b.at);
  let cursor=0;
  for(let i=1;i<cuts.length;i++){
    const start=cuts[i-1],end=cuts[i];
    const beats:CameraGroup[]=[];
    while(cursor<sorted.length && sorted[cursor].at<end) {
      const m=sorted[cursor++],r=bounds(m);
      const read=m.hold??Math.max(hold,Math.min(3,.45+m.label.length*.045));
      const last=beats.at(-1);
      if(last){
        const gap=m.at-last.last,area=union(last.region,r);
        const prior=view(last.region,last.kind),candidate=view(r,m.kind);
        const near=distance(prior,candidate)<.26 && Math.abs(Math.log(candidate.scale/prior.scale))<.2;
        // A new result outside a control should be visible after the press.
        // If there's space to read it, pull back after the click. Otherwise
        // establish both regions in a single frame before the click.
        const next=Math.min(end,sorted[cursor]?.at??end);
        const reserve=next<end ? Math.max(.48,lead)+.15 : 0;
        const revealTime=Math.min(.94,Math.max(.55,lead*.85));
        if(m.kind==="focus" && last.kind==="click" && gap<=.55 && !last.reveal
          && capacity(area)<prior.scale*.9 && next-m.at>=Math.max(revealTime+read,last.hold-gap)+reserve){
          last.reveal={at:m.at,region:area,arrive:m.at+revealTime};
          last.last=m.at;last.count++;last.hold=Math.max(read,last.hold-gap-revealTime);
          continue;
        }
        // Avoid a pan that would consume the reading hold. Fast sequences
        // get one wider view, even when this means sacrificing magnification.
        const rush=gap<last.hold+Math.max(.48,lead*.64);
        if(!last.reveal && (rush || (near && gap<hold+2.25 && capacity(area)>base*1.12))){
          last.region=area;last.count++;last.last=m.at;
          last.hold=Math.max(read,last.hold-gap);
          if(m.kind==="click")last.kind="click";
          if(!last.label)last.label=m.label;
          continue;
        }
      }
      beats.push({at:m.at,last:m.at,count:1,hold:read,region:r,label:m.label,kind:m.kind,arrive:m.at,leave:end});
    }
    if(!beats.length || !intensity){
      key(start,overview,i>1);
      continue;
    }
    let current=overview;
    let earliest=start;
    for(const [j,b] of beats.entries()){
      const pose=view(b.region,b.kind);
      const delta=distance(current,pose), zoom=Math.abs(Math.log(pose.scale/current.scale));
      const travel=clamp(lead*(.69+.52*Math.min(1.6,delta)+.44*zoom),.3,2.8);
      const settle=Math.max(start,b.at-Math.min(.14,lead*.15));
      const depart=Math.max(earliest,settle-travel);
      if(!j && (settle-depart<.32 || settle-depart<travel*.61)){
        // Never race from an establishing view to an immediate first click.
        key(start,pose,i>1); b.arrive=start;
      } else {
        if(!j)key(start,current,i>1);
        const prior=beats[j-1];
        if(prior)prior.leave=depart;
        if (j || depart>start) key(depart,current);
        key(settle,pose);
        b.arrive=settle;
      }
      current=pose;
      earliest=Math.min(end,b.last+b.hold);
      if(b.reveal){
        key(b.reveal.at,pose);
        current=view(b.reveal.region,"focus",pose);
        key(b.reveal.arrive,current);
        earliest=Math.min(end,b.reveal.arrive+b.hold);
      }
      groups.push(b);
    }
    const last=beats.at(-1)!;
    if(end-earliest>Math.max(1.65,lead*2) && end===s.duration){
      last.leave=earliest;
      key(earliest,current);
      key(Math.min(end-.12,earliest+lead*1.24),overview);
    }
    for(const b of beats)if(b.leave-b.last+.001<b.hold)
      notes.add("A cut or the end of the scene limits reading time. Extend the shot for a longer hold.");
  }
  if(!sorted.length)notes.add("No interaction or stable change found. The camera stays wide.");
  if(!intensity)notes.add("Intensity is zero. The camera stays wide.");
  if(c?.shots.some(shot=>shot.guard)) {
    // A protected source edge applies between keys too. Require an explicit
    // authored camera on those shots rather than risk disclosing another area.
    throw Error("This shot has a protected boundary. Keep its manual camera.");
  }
  plan.notes=[...notes];
  return plan;
}
