import { cameraAt, lerp, pointerAt, shotAt, tween, valueAt, type Animated, type Composition, type Layer } from "./motion.js";
import type { Production } from "./production.js";
import { locate, redact, type Visual } from "./stage.js";
import type { Scene } from "./production.js";
import { paintAccents, paintBridges } from "./emphasis.js";

type Pen = CanvasRenderingContext2D;
type Camera = ReturnType<typeof cameraAt>;
type Sources = (asset:string, frame:number, scale:number) => Visual | undefined;
const tau = Math.PI*2, rad = Math.PI/180;
const clamp = (x:number) => Math.min(1,Math.max(0,x));
function rect(g:Pen,x:number,y:number,w:number,h:number,r:number) {
  g.beginPath(); g.roundRect(x,y,w,h,Math.max(0,Math.min(r,w/2,h/2)));
}
function circle(g:Pen,x:number,y:number,r:number) {
  g.beginPath();g.arc(x,y,Math.max(0,r),0,tau);
}
function face(g:Pen,family:string,weight:number,size:number,tracking:number,stretch?:number) {
  g.font=weight+" "+size+"px "+family;
  // Skia accepts the OpenType axes directly. Browsers also get a CSS width
  // descriptor for variable fonts via FontFace.
  (g as Pen & {fontVariationSettings:string}).fontVariationSettings=
    (stretch ? '"wdth" '+stretch+', ' : '')+'"wght" '+weight;
  if(stretch && "fontStretch" in g && typeof document !== "undefined")
    g.font=weight+" "+stretch+"% "+size+"px "+family;
  g.letterSpacing=(size*tracking).toFixed(2)+"px";
}
function text(g:Pen,l:Layer,t:number,baseFont:string){
  const copy=l.text??"", px=l.size??48;
  face(g,l.font??baseFont,l.weight??700,px,l.tracking??0,l.stretch);
  const width=g.measureText(copy).width;
  const x=l.align==="center"?-width/2:l.align==="right"?-width:0;
  if(l.chip) {
    const pad=l.pad??px*.42, height=px*1.42;
    const left=x-pad, top=-height/2-px*.36;
    if(l.shadow){
      g.save();g.globalAlpha*=l.shadow;g.fillStyle="#05040f";
      rect(g,left+5,top+12,width+pad*2,height,px*.26);g.fill();g.restore();
    }
    rect(g,left,top,width+pad*2,height,px*.26);g.fillStyle=l.chip;g.fill();
  }
  if(l.fill)g.fillStyle=l.fill;
  if(l.stagger!==undefined) {
    const letters=[...copy], widths=letters.map(ch=>g.measureText(ch).width);
    const full=widths.reduce((s,v)=>s+v,0);
    g.scale(Math.min(1,(l.maxWidth??Infinity)/Math.max(1,full)),1);
    let pos=l.align==="center"?-full/2:l.align==="right"?-full:0;
    letters.forEach((ch,i)=>{
      const q=tween((t-(l.start??0)-i*(l.stagger??0))/Math.max(.001,l.reveal??.25),"back");
      g.save();g.translate(pos,(1-q)*(l.rise??px));g.rotate((1-q)*(l.tilt??0)*rad);
      g.fillText(ch,0,0);g.restore();pos+=widths[i];
    });
  }else{
    if(l.maxWidth && l.maxWidth>0 && width>l.maxWidth)g.scale(l.maxWidth/width,1);
    if(l.stroke)g.strokeText(copy,x,0);
    g.fillText(copy,x,0);
  }
}

// Each higher wheel only turns during a carry. Counting down reverses the travel.
function counter(g:Pen,l:Layer,value:number,baseFont:string) {
  const px=l.size??72, decimals=l.decimals??0;
  const exact=Math.abs(value)*10**decimals;
  const num=decimals && Math.abs(exact-Math.round(exact))<1e-7 ? Math.round(exact) : exact;
  face(g,l.font??baseFont,l.weight??700,px,0,l.stretch);
  const places=Math.max((l.digits??1)+decimals,String(Math.floor(num)).length);
  const step=Math.max(...Array.from("0123456789",d=>g.measureText(d).width))+px*(l.tracking??0);
  const decimalWidth=decimals ? g.measureText(".").width : 0;
  const pre=l.prefix?g.measureText(l.prefix).width:0,post=l.suffix?g.measureText(l.suffix).width:0;
  const width=(places+Number(value<0))*step+decimalWidth+pre+post;
  g.scale(Math.min(1,(l.maxWidth??Infinity)/Math.max(1,width)),1);
  g.translate(l.align==="center"?-width/2:l.align==="right"?-width:0,0);
  g.textAlign="center";
  if(value<0){g.fillText("−",step/2,0);g.translate(step,0);}
  if(l.prefix){g.fillText(l.prefix,pre/2,0);g.translate(pre,0);}
  if(l.suffix)g.fillText(l.suffix,places*step+decimalWidth+post/2,0);
  if(decimals)g.fillText(".",(places-decimals)*step+decimalWidth/2,0);
  rect(g,-px*.1,-px*.86,places*step+decimalWidth+px*.2,px,0);g.clip();
  for(let i=0;i<places;i++){
    const divisor=10**(places-i-1), digit=Math.floor(num/divisor)%10;
    const phase=clamp(num%divisor-divisor+1), x=(i+.5)*step+(i>=places-decimals?decimalWidth:0);
    g.fillText(String(digit),x,-phase*px);
    if(phase>0)g.fillText(String((digit+1)%10),x,(1-phase)*px);
  }
}

// The editable transcript is the only copy of the words. Timing/accents attach
// by ordinal, so changing the copy never leaves stale lettering on the canvas.
function subtitles(g:Pen,c:Composition,p:Production,t:number,w:number){
  const style=c.subtitles;
  if(!style || !p.burnCaptions)return;
  const px=style.size;
  for(const cue of p.captions){
    if(cue.hidden || t<cue.start-.05 || t>=cue.end+.02)continue;
    const out=tween((t-cue.end+.07)/.09,"in2");
    const marker=style.treatment==="marker";
    if(marker && (t<cue.start || t>=cue.end))continue;
    const groups=style.singleLine?[cue.text]:cue.text.split("\n");
    let ix=0;
    const count=cue.text.trim().split(/\s+/).length;
    groups.forEach((line,li)=>{
      const tokens=line.trim().split(/\s+/).map(word=>{
        const i=ix++, times=cue.words?.[i];
        return {word, start:times?.start??lerp(cue.start,cue.end,i/count),
          end:times?.end??lerp(cue.start,cue.end,(i+1)/count), accent:times?.accent};
      });
      const t0=tokens[0].start-.05;
      if(t<t0)return;
      g.save();face(g,style.font,style.weight,px,style.tracking);
      let x=0,end=0;const gap=px*.225;
      const positions=tokens.map(token=>{
        const start=x;
        x+=g.measureText(token.word).width;
        const right=x;x+=gap;return {start,right};
      });
      if(marker){
        const h=style.height, width=x-gap, pad=px*.38;
        const k=Math.min(1,(style.maxWidth??w*.92)/(width+pad*2));
        const enter=tween((t-cue.start)/.13,"out4");
        g.translate(style.center?w/2-width*k/2:style.x,style.y+li*style.leading+h/2+(1-enter)*px*.26);
        g.scale(k,1);
        rect(g,-pad,-h/2,width+pad*2,h,px*.16);g.fillStyle=style.background;g.fill();
        const active=Math.max(0,tokens.findLastIndex(token=>token.start<=t));
        const a=positions[Math.max(0,active-1)],b=positions[active];
        const f=tween((t-tokens[active].start)/.09,"out4");
        const left=lerp(a.start,b.start,f)-gap*.45,right=lerp(a.right,b.right,f)+gap*.45;
        // Clip both the moving ink and its inverted lettering to the same
        // shape, keeping words legible even halfway between two markers.
        tokens.forEach((word,i)=>{
          g.fillStyle=word.accent?style.accent:i<active?style.idle:style.text;
          g.fillText(word.word,positions[i].start,px*.34);
        });
        rect(g,left,-h*.39,right-left,h*.78,px*.105);g.fillStyle=style.accent;g.fill();g.clip();
        g.fillStyle=style.background;
        tokens.forEach((word,i)=>g.fillText(word.word,positions[i].start,px*.34));
        g.restore();return;
      }
      tokens.forEach((word,i)=>{
        if(t<word.start-.06)return;
        end=Math.max(end,lerp(positions[i-1]?.right??0,positions[i].right,tween((t-word.start+.06)/.15,"out4")));
      });
      const h=style.height;
      g.globalAlpha*=1-out;
      g.translate(style.center?w/2-(x-gap)/2:style.x,style.y+li*style.leading+h/2-out*16);
      g.scale(1,tween((t-t0)/.2,"back"));
      g.save();g.globalAlpha*=.22;g.fillStyle="#05040f";rect(g,-24,-h/2+10,end+52,h,22);g.fill();g.restore();
      rect(g,-26,-h/2,end+52,h,22);g.fillStyle=style.background;g.fill();g.clip();
      tokens.forEach((token,i)=>{
        const d=t-token.start+.045;if(d<=0)return;
        g.save();g.translate(positions[i].start,(1-tween(d/.16,"out3"))*34);
        g.globalAlpha*=clamp(d/.07);
        g.fillStyle=token.accent?style.accent:t<token.end+.06?style.text:style.idle;
        g.fillText(token.word,0,px*.35);g.restore();
      });
      g.restore();
    });
  }
}

export function assertFraming(c:Composition,t:number,width:number) {
  const active=shotAt(c,t);
  const guard=active?.shot.guard;
  if(guard && active && active.frame>=guard.first && active.frame<=guard.last) {
    const m=cameraAt(c,t);
    if((width-m.x)/m.scale>guard.right) throw new Error("Protected source boundary in view at "+t.toFixed(3)+"s.");
  }
}
function screen(g:Pen,c:Composition,t:number,w:number,h:number,m:Camera,source:Sources,l:Layer,scene:Scene,scratch?:Pen) {
  const active=shotAt(c,t);
  if(!active)return;
  assertFraming(c,t,w);
  const [vw,vh]=c.viewport;
  const {x,y,scale:k}=m,sw=vw*k,sh=vh*k;
  const edge=x>0 || y>0 || x+sw<w || y+sh<h;
  const r=(l.pad??16)*Math.min(k,1.4);
  if(edge && l.shadow){
    g.save();g.globalAlpha*=l.shadow;g.fillStyle="#05040f";
    rect(g,x+4,y+26,sw,sh,r+4);g.fill();g.restore();
  }
  const src=source(active.shot.asset,active.frame,k);
  if(!src)return;
  g.save();
  if(edge){rect(g,x,y,sw,sh,r);g.clip();}
  const x0=clamp(-x/sw), y0=clamp(-y/sh), x1=clamp((w-x)/sw), y1=clamp((h-y)/sh);
  if(x1>x0 && y1>y0){
    g.imageSmoothingEnabled=true;g.imageSmoothingQuality="high";
    g.drawImage(src.image,x0*src.width,y0*src.height,(x1-x0)*src.width,(y1-y0)*src.height,
      x+x0*sw,y+y0*sh,(x1-x0)*sw,(y1-y0)*sh);
    if(scene.masks.length){
      if(!scratch)throw new Error("Masks require a private drawing surface.");
      redact(g,scratch,src,{x,y,w:sw,h:sh},scene.masks,Math.min(t,scene.duration-.000001));
    }
  }
  g.restore();
  if(edge && l.stroke){rect(g,x,y,sw,sh,r);g.stroke();}
}

function cursor(g:Pen,c:Composition,t:number,m:Camera,l:Layer,path:(d:string)=>Path2D){
  if(!c.pointer.length)return;
  let press=0;
  const size=l.size??2.7;
  for(const at of c.clicks){
    const u=(t-at)/.34;
    if(u>0 && u<1){
      const p=pointerAt(c,at);
      g.save();g.globalAlpha*=1-u;g.strokeStyle=l.chip??"#ffffff";
      g.lineWidth=(14*(1-u)+2)*(l.line??1);
      circle(g,m.x+p.x*m.scale,m.y+p.y*m.scale,(18+62*tween(u,"out3"))*(l.line??1));g.stroke();g.restore();
    }
    press=Math.max(press,t<at-.05?0:t<at?(t-at+.05)/.05:1-(t-at)/.13);
  }
  if(c.hide.some(([a,b])=>t>a&&t<b))return;
  const p=pointerAt(c,t),k=size*(1-.14*press);
  const arrow=path(l.path??"M0 0 L0 25.5 L6.2 19.8 L10.4 29.5 L15 27.5 L10.8 18 L19 17.6Z");
  g.translate(m.x+p.x*m.scale,m.y+p.y*m.scale);g.scale(k,k);g.lineJoin="round";
  g.save();g.translate(1.6,2.6);g.globalAlpha*=.28;g.fillStyle="#000";g.fill(arrow);g.restore();
  g.lineWidth=4.4;g.stroke(arrow);g.fill(arrow);
}
function annotation(g:Pen,l:Layer,m:Camera,amount:number,w:number,h:number){
  if(!l.bounds || amount<=0)return;
  const [left,top,bw,bh]=l.bounds, k=m.scale, x=m.x+left*k,y=m.y+top*k;
  if(l.kind==="spot"){
    const p=(l.pad??5)*k, gap=(1-amount)*120;
    const r=Math.min((l.size??10)*k,bh*k/2+p)+gap/2;
    g.globalAlpha*=amount;g.beginPath();g.rect(0,0,w,h);
    g.roundRect(x-p-gap,y-p-gap,bw*k+2*(p+gap),bh*k+2*(p+gap),r);
    g.save();g.globalAlpha*=l.dim??.5;g.fill("evenodd");g.restore();
    rect(g,x-p-gap,y-p-gap,bw*k+2*(p+gap),bh*k+2*(p+gap),r);g.stroke();
  }else if(l.kind==="strike"){
    g.lineWidth=(l.line??2.1)*k;g.lineCap="round";g.beginPath();
    g.moveTo(x-3*k,y+bh*.62*k);g.lineTo(x-3*k+(bw+6)*k*amount,y+bh*(.62-.18*amount)*k);g.stroke();
  }else{
    g.globalCompositeOperation="multiply";g.translate(x-2*k,y);g.transform(1,-.012,-.1,1,0,0);
    rect(g,0,-1.5*k,(bw+4)*k*amount,(bh+3)*k,3*k);g.fill();
  }
}

const byParent = new WeakMap<Composition,Map<string,Layer[]>>();
function tree(c:Composition) {
  const hit=byParent.get(c);if(hit)return hit;
  const map=new Map<string,Layer[]>();
  for(const l of c.layers){
    const id=l.parent??"";
    if(!map.has(id))map.set(id,[]);
    map.get(id)!.push(l);
  }
  byParent.set(c,map);return map;
}
export function paintComposition(g:Pen,p:Production,c:Composition,t:number,clock:number,w:number,h:number,
  source:Sources,path:(d:string)=>Path2D,scratch?:Pen,footageTime=t) {
  const m=cameraAt(c,t),groups=tree(c);
  const scene=p.scenes[locate(p,clock).index];
  const variant=Object.values(scene.variants).find(v=>v?.composition===c);
  const v=(a?:Animated,f=0)=>valueAt(c,t,a,f);
  g.save();g.fillStyle=p.kit.background;g.fillRect(0,0,w,h);
  function draw(l:Layer) {
    if(l.hidden || t<(l.start??-Infinity) || t>=(l.end??Infinity))return;
    const alpha=clamp(v(l.alpha,1)),s=v(l.scale,1);
    if(!alpha || Math.abs(s)<1e-6)return;
    g.save();g.globalAlpha*=alpha;
    const x=v(l.x),y=v(l.y);
    if(l.space==="source")g.translate(m.x+m.scale*x,m.y+m.scale*y);else g.translate(x,y);
    g.rotate(v(l.rotate)*rad);g.scale(v(l.sx,1)*s,v(l.sy,1)*s);
    if(l.anchor)g.translate(-l.anchor[0],-l.anchor[1]);
    if(l.fill)g.fillStyle=l.fill;
    if(l.stroke)g.strokeStyle=l.stroke;
    g.lineWidth=l.line??1;g.lineJoin="round";g.lineCap="round";
    const width=v(l.width),height=v(l.height),r=Math.max(0,v(l.radius));
    switch(l.kind){
      case "group": break;
      case "screen": {
        screen(g,c,footageTime,w,h,m,source,l,scene,scratch);
        paintAccents(g,scene,variant?.accents,p.kit,
          {x:m.x,y:m.y,w:c.viewport[0]*m.scale,h:c.viewport[1]*m.scale},
          variant?.focusWindow??{x:0,y:0,w,h},footageTime);
        break;
      }
      case "text": text(g,l,t,p.kit.font);break;
      case "counter": counter(g,l,v(l.value),p.kit.font);break;
      case "image": {
        const b=l.bounds??[0,0,...c.viewport];
        const src=source(l.asset!,l.frame??0,width/b[2]);
        if(src){
          const fx=src.width/c.viewport[0],fy=src.height/c.viewport[1];
          g.imageSmoothingEnabled=true;g.imageSmoothingQuality="high";
          g.drawImage(src.image,b[0]*fx,b[1]*fy,b[2]*fx,b[3]*fy,0,0,width,height);
        }
        if(l.stroke)g.strokeRect(0,0,width,height);
        break;
      }
      case "cursor":cursor(g,c,t,m,l,path);break;
      case "highlight":case "strike":case "spot":annotation(g,l,m,v(l.width,1),w,h);break;
      default: {
        const d=l.kind==="path"?path(l.path??""):undefined;
        if(l.kind==="rectangle")rect(g,0,0,width,height,r);
        else if(l.kind==="circle")circle(g,0,0,r);
        else if(l.kind==="ellipse"){g.beginPath();g.ellipse(0,0,Math.max(0,width),Math.max(0,height),0,0,tau);}
        else if(l.kind==="arc"){g.beginPath();g.moveTo(0,0);g.arc(0,0,r,v(l.from),v(l.to,tau));g.closePath();}
        else if(l.kind==="bezier"){
          const a=l.points!.map(point=>v(point));
          g.beginPath();g.moveTo(a[0],a[1]);g.bezierCurveTo(a[2],a[3],a[4],a[5],a[6],a[7]);
        } else if(!d) throw new Error("Unsupported motion layer: "+l.kind);
        if(l.fill){if(d)g.fill(d);else g.fill();}
        if(l.stroke){if(d)g.stroke(d);else g.stroke();}
        if(l.clip){if(d)g.clip(d);else g.clip();}
      }
    }
    for(const child of groups.get(l.id)??[])draw(child);
    g.restore();
  }
  for(const layer of groups.get("")??[])draw(layer);
  subtitles(g,c,p,clock,w);
  paintBridges(g,variant,t,w,h);
  g.restore();
}
