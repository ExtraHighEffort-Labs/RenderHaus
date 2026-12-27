import type { Accent, BrandKit, Format, Scene } from "./production.js";
import type { Rect } from "./stage.js";
import { tween } from "./motion.js";

type Pen = CanvasRenderingContext2D;
type Track = NonNullable<Scene["variants"][Format]>;
const clamp = (x:number,min:number,max:number) => Math.max(min,Math.min(max,x));
const curve = {linear:"linear", smooth:"inOut", smoother:"smoother", "ease-in":"in3", "ease-out":"out3"} as const;

export function numberLabel(cue: Accent, u:number) {
  const from=cue.from??0, to=cue.to??0, digits=cue.decimals??0;
  const value=from+(to-from)*tween(u,"out4");
  return (cue.prefix??"")+value.toLocaleString("en-US",{minimumFractionDigits:digits,maximumFractionDigits:digits})+(cue.suffix??"");
}

// Paint in output pixels after redaction. The anchor always travels in source
// coordinates. Avoid reproducing an observed value when it overlaps a mask.
export function paintAccents(g:Pen, scene:Scene, cues:Accent[]|undefined, kit:BrandKit,
  image:Rect, frame:Rect, t:number) {
  for(const a of cues??[]){
    if(a.hidden || t<a.at || t>=a.end)continue;
    const [rx,ry,rw,rh]=a.region;
    if(scene.masks.some(m=>t>=m.start && t<(m.end??Infinity) &&
      m.x<rx+rw && m.y<ry+rh && m.x+m.width>rx && m.y+m.height>ry))continue;
    const x=image.x+rx*image.w,y=image.y+ry*image.h,w=rw*image.w,h=rh*image.h;
    if(x+w<frame.x || x>frame.x+frame.w || y+h<frame.y || y>frame.y+frame.h)continue;
    const u=tween((t-a.at)/Math.min(a.enter,(a.end-a.at)*.45),curve[a.ease]);
    if(!u)continue;
    const k=Math.min(1,frame.w/840,frame.h/520)*a.scale;
    const color=a.color??kit.style?.highlight??kit.accent;
    const cx=x+w/2, cy=y+h/2;
    g.save();
    g.globalAlpha*=tween((a.end-t)/.12,"out2");
    g.lineCap="round";g.lineJoin="round";
    g.fillStyle=g.strokeStyle=color;
    if(a.kind==="spotlight" || a.kind==="highlight"){
      const p=k*(7+(1-u)*24),radius=Math.min(h*.23+3*k,20*k);
      g.globalAlpha*=u;
      if(a.kind==="spotlight"){
        g.beginPath();g.rect(frame.x,frame.y,frame.w,frame.h);
        g.roundRect(x-p,y-p,w+2*p,h+2*p,radius);g.fillStyle="#10101470";g.fill("evenodd");
      }
      g.beginPath();g.roundRect(x-p,y-p,w+2*p,h+2*p,radius);
      if(a.kind==="highlight"){g.fillStyle=color+"36";g.fill();}
      g.strokeStyle="#171615";g.lineWidth=10*k;g.stroke();
      g.strokeStyle=color;g.lineWidth=6*k;g.stroke();
    }else if(a.kind==="underline"){
      g.beginPath();g.moveTo(x,y+h+4*k);g.quadraticCurveTo(cx-(1-u)*w/2,y+h-3*k,x+w*u,y+h+3*k);
      g.lineWidth=13*k;g.strokeStyle="#171615";g.stroke();g.lineWidth=8*k;g.strokeStyle=color;g.stroke();
    }else if(a.kind==="arrow"){
      const side=cx>frame.x+frame.w/2?1:-1;
      const space=side>0?x-frame.x:frame.x+frame.w-x-w;
      g.translate(space>132*k?(side>0?x-13*k:x+w+13*k):cx,space>132*k?cy:(cy>frame.y+frame.h/2?y-13*k:y+h+13*k));
      g.rotate(space>132*k?(side>0?0:Math.PI):(cy>frame.y+frame.h/2?Math.PI/2:-Math.PI/2));
      g.scale(k*u,k*u);g.translate(-5+5*Math.sin((t-a.at)*10),0);
      g.beginPath();g.moveTo(-120,-45);g.quadraticCurveTo(-94,-3,-39,-9);
      for(const [dx,dy] of [[-42,-31],[0,0],[-42,31],[-39,10]])g.lineTo(dx,dy);
      g.quadraticCurveTo(-99,18,-120,-45);g.closePath();g.lineWidth=5;g.strokeStyle="#171615";g.fill();g.stroke();
    }else{
      const count=a.kind==="number";
      const label=count?numberLabel(a,(t-a.at)/Math.min(.78,(a.end-a.at)*.65)):a.label;
      const px=(count?68:44)*k;
      g.font="850 "+px+"px "+kit.font;
      const width=Math.min(frame.w-30,Math.max(g.measureText(label).width,count?g.measureText(numberLabel(a,1)).width:0)+px);
      const height=px*1.45;
      const top=cy>frame.y+frame.h/2?y-height-22*k:y+h+22*k;
      g.translate(clamp(cx,frame.x+width/2+10,frame.x+frame.w-width/2-10),
        clamp(top,frame.y+8,frame.y+frame.h-height-8)+height/2);
      const pop=tween(u,"back");
      g.scale(.82+.18*pop,.82+.18*pop);g.globalAlpha*=u;
      g.fillStyle="#171615";g.beginPath();g.roundRect(-width/2,height*-.5+7*k,width,height,14*k);g.fill();
      g.beginPath();g.roundRect(-width/2,-height/2,width,height,14*k);g.fillStyle=color;g.fill();
      g.lineWidth=5*k;g.strokeStyle="#171615";g.stroke();
      g.fillStyle="#171615";g.textAlign="center";g.fillText(label,0,.35*px,Math.max(1,width-px*.65));
    }
    g.restore();
  }
}

export function paintBridges(g:Pen, track:Track|undefined, t:number, w:number,h:number) {
  for(const b of track?.bridges??[]){
    if(t<b.at || t>=b.at+b.duration || b.kind==="cut")continue;
    const u=(t-b.at)/b.duration, phase=tween(u,"smoother");
    g.save();g.fillStyle=b.color;
    if(b.kind==="fade"){g.globalAlpha*=1-u;g.fillRect(0,0,w,h);}
    else if(b.kind==="slide")g.fillRect(0,phase*h,w,h);
    else{
      g.beginPath();g.moveTo(phase*1.14*w,0);g.lineTo(w,0);g.lineTo(w,h);
      g.lineTo((phase*1.14-.14)*w,h);g.fill();
    }
    g.restore();
  }
}
