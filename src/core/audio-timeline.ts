import fs from "node:fs";
import path from "node:path";
import { duration, type Production } from "../shared/production.js";
import type { SoundMix } from "../shared/motion.js";
import type { AssetSnapshot } from "./asset-store.js";
import { runMedia } from "./media-process.js";
import { ffmpeg } from "./media.js";

const sr=48000;
type Clip=SoundMix["clips"][number];

async function decode(source:string,seconds:number){
  const result=await runMedia("render","ffmpeg",["-v","error","-i",source,"-vn","-ar",String(sr),"-ac","1",
    "-t",String(seconds),"-f","f32le","pipe:1"],{windowsHide:true,encoding:"buffer",maxBuffer:128<<20,timeout:120000});
  const data:Buffer=result.stdout;
  return new Float32Array(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength));
}

function lowpass(input:Float32Array,hz:number) {
  const w=2*Math.PI*hz/sr, a=Math.sin(w)/1.414,c=Math.cos(w),d=1+a,b0=(1-c)/2/d,b1=(1-c)/d,a1=-2*c/d,a2=(1-a)/d;
  const output=new Float32Array(input.length);
  let x=0,xx=0,y=0,yy=0;
  for (let i=0;i<input.length;i++){
    const next=b0*input[i]+b1*x+b0*xx-a1*y-a2*yy;
    xx=x;x=input[i];yy=y;y=next;output[i]=y;
  }
  return output;
}

function interpolate(data: Float32Array,position:number) {
  const j=Math.floor(position),t=position-j;
  const a=data[j-1]||0,b=data[j]||0,c=data[j+1]||0,d=data[j+2]||0;
  return b+.5*t*(c-a+t*(2*a-5*b+4*c-d+t*(3*(b-c)+d-a)));
}

// Mono clip to equal-power stereo. Positions stay in seconds until sampling,
// including pre-roll, fractional speed changes and loop crossfades.
function addClip(bus:Float32Array, input:Float32Array, clip:Clip, volume:number) {
  const data=clip.lowPass?lowpass(lowpass(input,clip.lowPass),clip.lowPass):input;
  const from=clip.trim*sr;
  const until=Math.min(data.length,from+clip.length*clip.speed*sr);
  if(from>=data.length)throw new Error("Trim exceeds the source audio for "+clip.name);
  let peak=0,energy=0;
  for(let i=Math.floor(from);i<until;i++){
    peak=Math.max(peak,Math.abs(data[i]));
    energy+=data[i]*data[i];
  }
  const normalize=clip.level==="peak"?peak:clip.level==="rms"?Math.sqrt(energy/(until-from)):1;
  if(!normalize)return;
  const gain=volume*10**(clip.db/20)/normalize,angle=(clip.pan+1)*Math.PI/4;
  const left=gain*Math.cos(angle)*Math.SQRT2,right=gain*Math.sin(angle)*Math.SQRT2;
  const cross=Math.min((until-from)/2,Math.round((clip.loopFade??0)*sr));
  const period=until-from-cross;
  const end=Math.min(bus.length/2,(clip.at+clip.length)*sr);
  for(let i=Math.max(0,Math.ceil(clip.at*sr));i<end;i++){
    const elapsed=i/sr-clip.at;
    const env=Math.min(1,clip.fadeIn?elapsed/clip.fadeIn:1,clip.fadeOut?(clip.length-elapsed)/clip.fadeOut:1);
    if(env<=0)continue;
    const pos=elapsed*clip.speed*sr;
    const offset=clip.loopFade===undefined?pos:pos%period;
    let sample=interpolate(data,from+offset);
    if(clip.loopFade!==undefined && pos>=period && offset<cross) {
      const t=offset/cross;
      sample=sample*Math.sqrt(t)+interpolate(data,from+offset+period)*Math.sqrt(1-t);
    }
    bus[i*2]+=sample*env*left;
    bus[i*2+1]+=sample*env*right;
  }
}

export async function renderAudioTimeline(p:Production,media:Map<string,AssetSnapshot>,dir:string) {
  const settings=p.mix!,count=Math.round(sr*duration(p));
  const buses={voice:new Float32Array(count*2),bed:new Float32Array(count*2),effect:new Float32Array(count*2)};
  const levels={voice:p.voiceGain,bed:p.bedGain,effect:p.effectGain};
  const clips=settings.clips.filter(c=>!c.muted);
  for(const id of new Set(clips.map(c=>c.asset))){
    const asset=media.get(id);
    if(!asset || asset.mediaKind!=="audio")throw new Error("A mix source is unavailable.");
    const selected=clips.filter(c=>c.asset===id);
    const need=Math.min(asset.probe.durationS!+.1,Math.max(...selected.map(c=>c.trim+c.speed*c.length))+.1);
    const audio=await decode(asset.path,need);
    for(const clip of selected)addClip(buses[clip.bus],audio,clip,levels[clip.bus]);
  }
  const input=path.join(dir,"bus.f32");
  const pcm=["-f","f32le","-ar",String(sr),"-ac","2","-i",input];
  const {voice,bed,effect}=buses;
  if(settings.voiceLeveling && clips.some(c=>c.bus==="voice")){
    const leveled=path.join(dir,"leveled.f32");
    await fs.promises.writeFile(input,Buffer.from(voice.buffer));
    await ffmpeg([...pcm,"-af","highpass=f=70,equalizer=f=260:t=q:w=1:g=-1.5,equalizer=f=3600:t=q:w=1.1:g=1.5,"+
      "acompressor=threshold=0.12:ratio=2.4:attack=6:release=130:knee=6:makeup=1.4","-f","f32le",leveled],"render");
    const out=await fs.promises.readFile(leveled);
    voice.set(new Float32Array(out.buffer,out.byteOffset,Math.min(voice.length,out.byteLength/4)));
  }
  let envelope=0;
  for(let i=0;i<count;i++){
    const value=Math.abs(voice[i*2]);
    envelope=value>envelope?envelope+(value-envelope)*.004:envelope*.99988;
    const duck=1-settings.duck*Math.min(1,envelope/.12);
    for(let k=i*2;k<i*2+2;k++){
      effect[k]*=duck;
      voice[k]+=effect[k]+bed[k];
    }
  }
  await fs.promises.writeFile(input,Buffer.from(voice.buffer));
  const output=path.join(dir,"mix.m4a");
  await ffmpeg([...pcm,"-af","highpass=f=45,volume="+settings.masterDb+"dB,aresample=192000,alimiter=limit="+settings.ceiling+
    ":attack=3:release=60:level=false,aresample=48000","-c:a","aac","-ar","48000","-b:a","256k",output],"render");
  return output;
}
