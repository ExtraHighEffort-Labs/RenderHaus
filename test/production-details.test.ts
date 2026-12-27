import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { alignedCaptions, formatCaptions } from "../src/core/caption-format.js";
import { paintFrame } from "../src/shared/stage.js";
import { paintComposition } from "../src/shared/compositor.js";
import { compositionSchema } from "../src/shared/motion.js";
import { productionSchema } from "../src/shared/production.js";
import { recordWebsite } from "../src/mcp/record-website.js";

test("production captions preserve real word positions after unspoken voice directions", () => {
  const characters = [..."[quietly] First [with surprise] second!"];
  const alignment = {
    characters, characterStartTimesSeconds: characters.map((_,i)=>i/10),
    characterEndTimesSeconds: characters.map((_,i)=>(i+1)/10),
  };
  const cues = alignedCaptions(alignment,5,true);
  assert.equal(cues.map(c=>c.text).join(" "), "First second!");
  assert.deepEqual(cues.flatMap(c=>c.words), [
    {start:1,end:1.5,accent:false}, {start:3.2,end:3.9,accent:false},
  ]);
  assert.equal(alignedCaptions(alignment,5)[0].words,undefined);
});

test("subtitle-only cues stay in SRT and WebVTT without appearing in simple scene frames",()=>{
  const p=productionSchema.parse({name:"Captions",scenes:[{transition:"cut"}],
    captions:[{start:0,end:2,text:"Sidecar only",hidden:true}]});
  const draw=()=>{
    const ctx=createCanvas(1080,1080).getContext("2d");
    const mosaic=createCanvas(48,48).getContext("2d") as unknown as CanvasRenderingContext2D;
    paintFrame(ctx as unknown as CanvasRenderingContext2D,p,0,1,"square",{mosaic});
    return Buffer.from(ctx.getImageData(115,900,850,112).data);
  };
  const hidden=draw();
  for(const fmt of ["srt","vtt"] as const)assert.match(formatCaptions(p.captions,fmt),/Sidecar only/);
  p.burnCaptions=false;
  assert.ok(draw().equals(hidden));
  p.burnCaptions=true;
  p.captions[0].hidden=false;
  assert.ok(!draw().equals(hidden));
});

test("lossless capture rejects oversized or ambiguous inputs before opening a browser",async()=>{
  const upload=async()=>{throw Error("should not upload");};
  const base={url:"http://localhost/",actions:[],density:3};
  await assert.rejects(recordWebsite(base,upload),/density/);
  await assert.rejects(recordWebsite({...base,capture:"lossless",height:1800},upload),/megapixels/);
  await assert.rejects(recordWebsite({...base,density:1,url:"file:///demo"},upload),/HTTP/);
});

test("counter interpolates through a carry and a marker stays within the configured line width",()=>{
  const p=productionSchema.parse({name:"Proof",fps:60,kit:{background:"#000000"},scenes:[{}],captions:[
    {text:"Very long caption text with timing",start:0,end:2},
  ]});
  const spec={
    viewport:[400,250],camera:[[0,1,0,0,"linear"]],shots:[],
    layers:[{id:"Tally",kind:"counter",value:["Count",1,0],digits:2,x:200,y:115,align:"center",fill:"#ffffff",size:105}],
    channels:{Count:[[0,9,"linear"],[1,10,"linear"]]},
    subtitles:{font:"Inter",size:38,x:0,y:170,center:true,singleLine:true,weight:700,tracking:0,height:60,leading:65,
      background:"#111111",text:"#ffffff",idle:"#dddddd",accent:"#ffe600",treatment:"marker",maxWidth:260},
  };
  const c=compositionSchema.parse(spec);
  assert.throws(()=>compositionSchema.parse({...spec,layers:[{id:"Number",kind:"counter"}]}),/counter/);
  const draw=(t:number)=>{
    const ctx=createCanvas(400,250).getContext("2d");
    paintComposition(ctx as unknown as CanvasRenderingContext2D,p,c,t,t,400,250,()=>undefined,()=>{throw Error("No paths");});
    assert.equal(ctx.getImageData(40,197,1,1).data[0],0);
    assert.equal(ctx.getImageData(365,197,1,1).data[0],0);
    // The first frame enters below its final baseline. The center of the
    // line stays inside its backdrop throughout the motion.
    assert.ok(ctx.getImageData(100,200,1,1).data[0]>0);
    return ctx.getImageData(0,0,400,155).data;
  };
  assert.notDeepEqual(draw(0),draw(.55));
  assert.notDeepEqual(draw(.55),draw(1));
  assert.deepEqual(draw(1),draw(1.8));
});
