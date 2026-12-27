import { createCanvas, loadImage, Path2D as SkiaPath, type Canvas } from "@napi-rs/canvas";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs";
import type { AssetSnapshot } from "./asset-store.js";
import { paintComposition } from "../shared/compositor.js";
import { shotAt, type Composition } from "../shared/motion.js";
import { formats, type Production, type Format } from "../shared/production.js";
import type { Visual } from "../shared/stage.js";

const exec = promisify(execFile);
type Picture={native:Visual;half:Visual};
type Sample={asset:string;frame:number};
function visual(image:Canvas|Awaited<ReturnType<typeof loadImage>>):Visual {
  return {image:image as unknown as CanvasImageSource,width:image.width,height:image.height};
}

// Exact source frame numbers matter for retimed UI footage. Decode short runs
// rather than seeking by timestamps in containers with rounded time bases.
class FrameBank {
  private images=new Map<string,Picture>();
  private current="";
  private pathCache=new Map<string,Path2D>();
  constructor(readonly media:Map<string,AssetSnapshot>,readonly dir:string,readonly viewport:number) {}
  vector=(d:string)=>{
    let hit=this.pathCache.get(d);
    if(!hit){
      hit=new SkiaPath(d) as unknown as Path2D;
      this.pathCache.set(d,hit);
    }
    return hit;
  };
  get=(id:string,n:number,k:number)=>{
    const hit=this.images.get(id+"-"+n);
    if(!hit)throw new Error("Missing motion source frame "+n);
    return k<=hit.native.width/this.viewport*.56 ? hit.half : hit.native;
  };
  async prepare(samples:Sample[]){
    // Keep every distinct source for this exposure. Only spend spare cache
    // slots on recent frames that aren't part of the current composition.
    const required=new Map<string,Sample>();
    for(const sample of samples)required.set(sample.asset+"-"+sample.frame,sample);
    const spare=Math.max(0,8-required.size);
    const idle=[...this.images.keys()].filter(key=>!required.has(key));
    for(let i=0;i<idle.length-spare;i++)this.images.delete(idle[i]);
    for(const [key,sample] of required)await this.load(key,sample);
  }
  private async load(key:string,{asset,frame}:Sample){
    const hit=this.images.get(key);
    if(hit){this.images.delete(key);this.images.set(key,hit);return;}
    const snap=this.media.get(asset)!;
    let file=snap.path;
    if(snap.mediaKind==="video"){
      const index=Math.floor(frame/48)*48;
      const block=asset+"-"+index;
      if(block!==this.current){
        if(this.current)await fs.promises.rm(path.join(this.dir,this.current),{force:true,recursive:true});
        const folder=path.join(this.dir,block);
        fs.mkdirSync(folder,{recursive:true});
        await exec("ffmpeg",["-v","error","-nostdin","-threads","3","-protocol_whitelist","file,pipe","-i",file,
          "-an","-vf","select=between(n\\,"+index+"\\,"+(index+47)+")","-frames:v","48","-fps_mode","passthrough",
          "-threads","4","-compression_level","1","-pix_fmt","rgb24","-start_number",String(index),path.join(folder,"%d.png")],
          {windowsHide:true,timeout:120000});
        this.current=block;
      }
      file=path.join(this.dir,block,frame+".png");
    }
    if(!fs.existsSync(file))throw new Error("Source frame "+frame+" does not exist.");
    const img=await loadImage(file);
    const half=createCanvas(Math.max(1,img.width>>1),Math.max(1,img.height>>1));
    const g=half.getContext("2d");
    g.imageSmoothingEnabled=true;g.imageSmoothingQuality="high";g.drawImage(img,0,0,half.width,half.height);
    this.images.set(key,{native:visual(img),half:visual(half)});
  }
}

// Reuse one accumulation buffer. Canvas.data() aliases the next drawing,
// so consume each exposure before asking for another.
export function exposures(width:number, height:number) {
  let sums: Uint16Array | undefined;
  return async (count:number, draw:(fraction:number)=>Promise<Uint8ClampedArray>|Buffer) => {
    sums ??= new Uint16Array(width * height * 4);
    sums.fill(0);
    for (let i=0; i<count; i++) {
      const data = await draw(i/count);
      for (let j=0; j<data.length; j++) sums[j]+=data[j];
    }
    const pixels=Buffer.allocUnsafe(sums.length);
    for(let i=0;i<pixels.length;i++)pixels[i]=(sums[i]+(count>>1))/count;
    return pixels;
  };
}

// Evaluate the actual motion graph at each exposure. Directed screen recordings
// keep one source frame and its masks while the camera moves. Authored motion
// compositions retain their original subframe retiming.
export function motionRenderer(p:Production,c:Composition,format:Format,media:Map<string,AssetSnapshot>,dir:string){
  const {width:w,height:h}=formats[format], fps=p.fps??30;
  const bank=new FrameBank(media,dir,c.viewport[0]);
  const full=createCanvas(w,h),small=createCanvas(w>>3,h>>3);
  const scratch=createCanvas(48,48).getContext("2d") as unknown as CanvasRenderingContext2D;
  const blend=exposures(w,h);
  const scene=p.scenes.find(s=>s.variants[format]?.composition===c);
  const direction=scene?.variants[format]?.direction;
  const shutter=direction?.shutter ?? p.shutter ?? 0;
  const overlays=c.layers.filter(l=>l.kind==="image"&&l.asset&&!l.hidden);
  const draw=async(canvas:Canvas,t:number,start:number,footageTime=t)=>{
    const active=shotAt(c,footageTime);
    const samples:Sample[]=[];
    if(active)samples.push({asset:active.shot.asset,frame:active.frame});
    for(const layer of overlays)if((layer.start??0)<=t && (layer.end??Infinity)>t)
      samples.push({asset:layer.asset!,frame:layer.frame??0});
    await bank.prepare(samples);
    const g=canvas.getContext("2d",{willReadFrequently:true});
    g.reset();const scale=canvas===full?1:.125;
    g.setTransform(scale,0,0,scale,0,0);
    paintComposition(g as unknown as CanvasRenderingContext2D,p,c,t,t+start,w,h,bank.get,bank.vector,scratch,footageTime);
    return g.getImageData(0,0,canvas.width,canvas.height).data;
  };
  return async (t:number,start:number) => {
    const boundary=c.shots.find(s=>s.at>t)?.at ?? Infinity;
    const span=direction ? Math.min(shutter/fps, Math.max(0, Math.min(boundary,scene?.duration??Infinity)-t-1e-7)) : shutter/fps;
    let count=1;
    if(span>0){
      const a=await draw(small,t,start),b=await draw(small,t+span,start,direction?t:undefined);
      let moving=0;
      for(let j=0;j<a.length;j+=4)
        if(Math.abs(a[j]-b[j])+Math.abs(a[j+1]-b[j+1])+Math.abs(a[j+2]-b[j+2])>36)moving++;
      const ratio=moving*4/a.length;
      count=ratio<.004?1:ratio<.03?4:ratio<.1?7:ratio<.22?10:14;
    }
    if(count===1)return Buffer.from((await draw(full,t,start)).buffer);
    return blend(count,u=>draw(full,t+span*u,start,direction?t:undefined));
  };
}
