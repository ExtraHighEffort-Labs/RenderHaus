import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { compositionSchema, cameraAt, pointerAt, shotAt, valueAt } from "../src/shared/motion.js";
import { createCanvas } from "@napi-rs/canvas";
import { motionRenderer } from "../src/core/motion-render.js";
import { assertFraming } from "../src/shared/compositor.js";
import { productionSchema, resolveScene } from "../src/shared/production.js";

const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rh-motion-"));
process.env.RENDERHAUS_DATA_DIR=dir;
const {closeDb}=await import("../src/core/db.js");
const {getAssetSnapshot,snapshotAsset}=await import("../src/core/asset-store.js");
const {saveUpload}=await import("../src/core/services.js");
const {ffmpeg,probe,sha256File}=await import("../src/core/media.js");
const {saveDocument,importMedia,readDocument}=await import("../src/core/productions.js");
const {saveFont,readFont}=await import("../src/core/production-fonts.js");
const {startExport,exportStatus}=await import("../src/core/production-export.js");
const {runWithStudioContext}=await import("../src/core/studio-context.js");
after(()=>{closeDb();fs.rmSync(dir,{force:true,recursive:true,maxRetries:5});});

const spec={
  viewport:[160,90],camera:[[0,1,0,0,"linear"],[1,4,-90,-60,"linear"]],
  shots:[{name:"Feature",at:0,asset:"a".repeat(64),frames:[[0,2],[.5,7],[.5,10],[1,14]],guard:{first:10,last:14,right:60}}],
  channels:{angle:[[0,0,"linear"],[1,90,"linear"]]},pointer:[[0,10,10,0],[1,20,10,.1]],
  layers:[{kind:"screen",id:"Screen"}],
};
test("fixed camera pivot, discrete jump, hidden edge, arced pointer and linked channels",()=>{
  const c=compositionSchema.parse(spec);
  assert.equal(shotAt(c,.499)?.frame,6);
  assert.equal(shotAt(c,.5)?.frame,10);
  const m=cameraAt(c,.5);
  assert.equal(m.scale,2);
  assert.equal(m.x+30*m.scale,30);
  assert.equal(pointerAt(c,.5).y,11);
  assert.equal(valueAt(c,.5,["angle",2,10]),100);
  assert.throws(()=>assertFraming(c,.5,160),/Protected/);
  assert.doesNotThrow(()=>assertFraming(c,.25,160));
  assert.throws(()=>compositionSchema.parse({...spec,layers:[{id:"x",kind:"path",parent:"x"}]}));
  assert.throws(()=>compositionSchema.parse({...spec,layers:[{id:"x",kind:"group",x:["missing",1,0]}]}));
});

test("motion frames keep all simultaneous overlays even beyond the eight-picture cache",async()=>{
  const media=new Map<string,Awaited<ReturnType<typeof snapshotAsset>>>();
  const layers=[];
  for(let i=0;i<9;i++){
    const tile=createCanvas(32,32),ctx=tile.getContext("2d");
    ctx.fillStyle="rgb("+(20+i*20)+",0,0)";
    ctx.fillRect(0,0,32,32);
    const file=path.join(dir,"tile"+i+".png");
    fs.writeFileSync(file,tile.toBuffer("image/png"));
    const snapshot=await snapshotAsset(file),asset=snapshot.sha256;
    media.set(asset,snapshot);
    layers.push({kind:"image",id:"tile"+i,asset,x:i*72,width:64,height:64,end:i===8 ? .5 : 1});
  }
  const p=productionSchema.parse({name:"Tiles",scenes:[{duration:1,variants:{square:{composition:{
    viewport:[32,32],shots:[],camera:[[0,1,0,0,"linear"]],layers,
  }}}}]});
  const draw=motionRenderer(p,p.scenes[0].variants.square!.composition!,"square",media,dir);
  for(const t of [.1,.6,.2]){
    const pixels=await draw(t,0);
    for(let i=0;i<(t<.5?9:8);i++)assert.equal(pixels[4*(32*1080+i*72+32)],20+i*20);
  }
});

test("real font bytes persist in the workspace and cannot cross into another one",()=>{
  const bytes=fs.readFileSync("node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2");
  const f=saveFont("Brand.woff2",bytes);
  assert.equal(f.id,saveFont("Again.woff2",bytes).id);
  assert.deepEqual(Buffer.from(readFont(f.id).data),bytes);
  assert.throws(()=>saveFont("Bad.ttf",Buffer.alloc(50)),/Choose/);
  runWithStudioContext({workspaceId:"isolated",dataDir:path.join(dir,"separate")},()=>{
    assert.throws(()=>saveDocument("kit",{name:"Another kit",font:f.id}),/Missing/);
  });
  const doc=saveDocument("kit",{name:"Kit",font:f.id});
  assert.equal(readDocument("kit",doc.id).value.font,f.id);
});

async function render(id:string,formats:string[],reviewFrames?:number[]){
  let task=startExport({id,revision:1,formats,reviewFrames});
  while(task.state==="rendering"){await wait(100);task=exportStatus(task.id);}
  assert.equal(task.state,"ready",task.error);
  return path.join(dir,"exports",task.id);
}
function pixel(file:string,frame=0){
  return execFileSync("ffmpeg",["-v","error","-i",file,"-vf","select=eq(n\\,"+frame+"),scale=1:1","-frames:v","1",
    "-f","rawvideo","-pix_fmt","rgb24","pipe:1"],{windowsHide:true});
}

test("native 60 fps cut uses separate recordings, preserves MKV and maps exact frame indices", {timeout:90000},async()=>{
  async function fixture(color:string){
    const file=path.join(dir,color+".mkv");
    await ffmpeg(["-f","lavfi","-i","color=c="+color+":size=160x90:r=60:d=0.5","-vf","drawbox=color=white:t=fill:enable=eq(n\\,1)",
      "-c:v","libx264rgb","-qp","0",file],"render");
    const source=await importMedia({uploadId:(await saveUpload(color+".mkv",fs.readFileSync(file))).id,original:true});
    assert.equal(getAssetSnapshot(source.id)?.sha256,sha256File(file));
    return source.id;
  }
  const red=await fixture("red"),blue=await fixture("blue");
  const scene={duration:.5,transition:"cut",source:red,variants:{tiktok:{source:blue}}};
  const p=productionSchema.parse({name:"Test",fps:60,scenes:[scene]});
  assert.equal(resolveScene(p.scenes[0],"tiktok").source,blue);
  const simple=saveDocument("production",p);
  const base=await render(simple.id,["youtube","tiktok"]);
  assert.ok(pixel(path.join(base,"youtube.mp4"))[0]>150);
  assert.ok(pixel(path.join(base,"tiktok.mp4"))[2]>65);
  function track(asset:string,scale:number){
    return {composition:{...spec,camera:[[0,scale,0,0,"linear"]],shots:[{at:0,name:"Test shot",asset,frames:[[0,0],[1/60,1],[2/60,2]]}]}};
  }
  const motion=saveDocument("production",{name:"Mapped",fps:60,shutter:.5,scenes:[{duration:.5,
    variants:{youtube:track(red,12),tiktok:track(blue,22)}}]});
  assert.throws(()=>startExport({id:motion.id,revision:1,formats:["square"]}),/motion tracks/);
  const delivery=await render(motion.id,["youtube","tiktok"]);
  for(const f of ["youtube","tiktok"]){
    const mp4=path.join(delivery,f+".mp4"),info=await probe(mp4);
    assert.equal(info.fps,60);assert.equal(info.durationS,.5);
    const initial=pixel(mp4);
    assert.ok(initial[f==="youtube"?0:2]>210);
    assert.ok(pixel(mp4,1).every(v=>v>220),"native intermediate white frame must survive");
    assert.ok(pixel(mp4,2)[1]<60);
  }
  const review=await render(motion.id,["youtube"],[1,2]);
  assert.ok(pixel(path.join(review,"youtube-1.png")).every(v=>v>220));
  assert.ok(pixel(path.join(review,"youtube-2.png"))[1]<60);

  // A paint change inside the exposure must not ghost the next UI state
  // onto the previous frame. Both the preview proof and MP4 use this path.
  const strip=track(red,12);
  strip.composition.shots[0].frames=[[0,0],[.002,0],[.002,1],[1/60,1]];
  const directed=saveDocument("production",{name:"Directed",fps:60,scenes:[{duration:.5,
    variants:{youtube:{...strip,direction:{shutter:1}}}}]});
  const exposure=await render(directed.id,["youtube"],[0,1]);
  assert.ok(pixel(path.join(exposure,"youtube-0.png"))[1]<40);
  assert.ok(pixel(path.join(exposure,"youtube-1.png")).every(v=>v>220));
});
