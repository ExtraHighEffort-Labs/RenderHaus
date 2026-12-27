import { useEffect, useRef, useState } from "react";
import { paintComposition } from "../../../shared/compositor";
import { shotAt, type Composition } from "../../../shared/motion";
import { formats, projectFonts, type Format, type Media, type Production } from "../../../shared/production";
import type { Visual } from "../../../shared/stage";

const loaded = new Map<string,Promise<void>>();
export async function registerTypeface(id:string) {
  const existing=loaded.get(id);
  if(existing)return existing;
  const pending=(async()=>{
    const font=new FontFace(id,'url("/api/productions/fonts/'+id+'")',{weight:"100 1000",stretch:"50% 200%",display:"swap"});
    await font.load();
    document.fonts.add(font);
  })();
  loaded.set(id,pending);
  try{await pending;}catch(e){loaded.delete(id);throw e;}
}

type ElementSource = HTMLVideoElement|HTMLImageElement;
export function MotionPreview({p,media,c,time,at,format}:{
  p:Production;media:Media[];c:Composition;time:number;at:number;format:Format
}) {
  const canvas=useRef<HTMLCanvasElement>(null);
  const [scratch]=useState(()=>{const s=document.createElement("canvas");s.width=s.height=48;return s.getContext("2d")!;});
  const {width,height}=formats[format];
  const elements=useRef(new Map<string,ElementSource>());
  const [problem,fail]=useState("");
  const [revision,update]=useState(0);
  const paths=useRef(new Map<string,Path2D>());
  useEffect(()=>{
    const local=elements.current;
    const vectors=paths.current;
    const refresh=()=>update(r=>r+1);
    fail("");
    void Promise.all(projectFonts(p).map(registerTypeface)).then(refresh).catch(()=>fail("A project font failed to load."));
    const add=(key:string,id:string)=>{
      if(local.has(key))return;
      const item=media.find(m=>m.id===id);
      if(!item){fail("Missing source media.");return;}
      const el=item.kind==="image"?new Image():document.createElement("video");
      el.onerror=()=>fail("Unable to preview "+item.name);
      if(el instanceof HTMLVideoElement){
        el.muted=true;el.playsInline=true;el.preload="auto";
        el.onloadeddata=refresh;el.onseeked=refresh;
      }else el.onload=refresh;
      local.set(key,el);
      el.src=item.url;
    };
    for(const s of c.shots)add("shot-"+s.asset,s.asset);
    for(const l of c.layers)if(l.asset)add(l.asset+"-"+(l.frame??0),l.asset);
    return ()=>{
      vectors.clear();
      for(const el of local.values()){
        el.onerror=null;
        if(el instanceof HTMLVideoElement){el.onloadeddata=el.onseeked=null;el.removeAttribute("src");el.load();}
        else el.onload=null;
      }
      local.clear();
    };
  },[media,format,c.shots,c.layers.filter(l=>l.asset).map(l=>l.asset+"-"+l.frame).join(","),projectFonts(p).join(",")]);
  useEffect(()=>{
    const active=shotAt(c,at);
    function source(id:string,frame:number):Visual|undefined{
      const key=id===active?.shot.asset && active.frame===frame?"shot-"+id:id+"-"+frame;
      const el=elements.current.get(key);
      if(el instanceof HTMLVideoElement){
        if(el.readyState<1 || !Number.isFinite(el.duration))return;
        const rate=media.find(m=>m.id===id)?.fps??p.fps;
        const pos=Math.min(el.duration-.001,(frame+.25)/rate);
        if(!el.seeking && Math.abs(el.currentTime-pos)>.2/rate)el.currentTime=Math.max(0,pos);
        if(el.readyState>=2 && el.videoWidth)return {image:el,width:el.videoWidth,height:el.videoHeight};
      }else if(el?.naturalWidth)return {image:el,width:el.naturalWidth,height:el.naturalHeight};
    }
    const g=canvas.current!.getContext("2d")!;
    try{
      g.reset();
      paintComposition(g,p,c,at,time,width,height,source,d=>{
        const cache=paths.current;
        if(!cache.has(d))cache.set(d,new Path2D(d));
        return cache.get(d)!;
      },scratch);
      fail("");
    }catch(e){
      g.reset();fail((e as Error).message);
    }
  },[p,c,at,time,width,height,media,revision]);
  return <>
    <canvas ref={canvas} width={width} height={height} className="ps-composite" aria-label={p.name+" · "+formats[format].label} />
    {problem && <p role="alert">{problem}</p>}
  </>;
}
