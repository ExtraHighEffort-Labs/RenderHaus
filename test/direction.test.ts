import test from "node:test";
import assert from "node:assert/strict";
import { chooseBeats, matchPhrase, parseAmount, placeCharacter, sceneWords, suggestAccents } from "../src/shared/direction.js";
import { accentSchema, markSchema, productionSchema, type Mark } from "../src/shared/production.js";
import { numberLabel, paintAccents } from "../src/shared/emphasis.js";
import { compositionSchema } from "../src/shared/motion.js";
import { createCanvas } from "@napi-rs/canvas";
import { directCamera } from "../src/shared/camera-director.js";

const result=(label:string,value:string,priority:number,phrase?:string):Mark=>markSchema.parse({
  at:1.6,x:.78,y:.23,kind:"focus",label,phrase,region:[.70,.18,.16,.10],
  result:{actionAt:1,previous:"$8.50",current:value,priority},
});
const input=markSchema.parse({at:1,x:.18,y:.75});
const project=()=>productionSchema.parse({name:"Sandbox",scenes:[{duration:2},{duration:9}],kit:{style:{}},
  captions:[{start:5,end:6.7,text:"Look at sales",words:[{start:5,end:5.3,accent:false},{start:5.4,end:5.6,accent:false},{start:5.75,end:6.7,accent:true}]},
    {start:8,end:9.5,text:"Then margin"}]});

test("scene clock follows word boundaries, estimates missing words and prioritizes a narrated output",()=>{
  const p=project(), words=sceneWords(p,1);
  assert.deepEqual(matchPhrase(words,"at sales!",1),{start:3.4,end:4.7});
  assert.equal(words.at(-1)?.aligned,false);
  const beats=chooseBeats([input,result("Spinner","42",.8),result("Price","$9",.75,"sales"),
    result("Margin","+$0.50",1)],words,9,1);
  assert.deepEqual(beats.map(b=>b.target.at),[1,3.75,6.75]);
  assert.equal(beats[1].evidence,"changed output");
  assert.ok(beats[1].target.hold!>=1.25);
  assert.equal(beats[0].target.at,input.at);
  assert.equal(input.hold,undefined);
  const plain=chooseBeats([input,result("A","1",.2),result("B","2",.94)],[],9,1.2);
  assert.equal(plain.length,2);
  assert.equal(plain[1].target.label,"B");
});

test("do not anticipate nonexistent results or follow a stale number into the next action",()=>{
  const words=sceneWords(project(),1);
  const r=result("Margin","$12.30",1);
  const beats=chooseBeats([input,r,{...input,at:3.2}],words,9,1.2);
  const changed=beats.find(b=>b.target.result);
  assert.ok(changed && changed.target.at>=r.at && changed.target.at<3.2);
  assert.equal(changed.spoken,undefined);
  const delayed=chooseBeats([input,{...r,at:3.3},{...input,at:3.2}],words,9,1.2);
  assert.equal(delayed.some(b=>b.target.result),false);
  const fixed=chooseBeats([{...r,hold:.75}],words,9,1.2);
  assert.equal(fixed[0].target.hold,.75);
});

test("animated values retain sign, decimal precision and grouping",()=>{
  assert.deepEqual(parseAmount("+$1,243.50"),{prefix:"+$",value:1243.5,decimals:2,suffix:""});
  assert.equal(parseAmount("1,25"),undefined);
  assert.equal(parseAmount("Order #123"),undefined);
  const cue=accentSchema.parse({at:0,end:1,kind:"number",region:[.2,.4,.4,.1],prefix:"+$",to:1243.5,decimals:2});
  assert.equal(numberLabel(cue,1),"+$1,243.50");
  assert.throws(()=>accentSchema.parse({...cue,to:undefined}));
  assert.throws(()=>accentSchema.parse({...cue,end:0}));
});

test("measured emphasis yields to manual accents and masks, including during painting",()=>{
  const p=project(),s=p.scenes[1],r=result("Sales","+$120.00",1);
  const beats=chooseBeats([input,r],sceneWords(p,1),9,1.2);
  const plan=directCamera({scene:s,format:"youtube",captions:true,source:{width:1440,height:900},targets:beats.map(b=>b.target)});
  const first=suggestAccents(beats,p,1,"youtube",plan);
  const amount=first.find(a=>a.kind==="number")!;
  assert.equal(amount.to,120);
  const manual={...amount,manual:true,kind:"arrow" as const};
  s.variants.youtube={accents:[manual]};
  assert.deepEqual(suggestAccents(beats,p,1,"youtube",plan).filter(a=>a.at===amount.at),[manual]);
  s.masks.push({mode:"cover",x:.7,y:.18,width:.2,height:.1,start:0});
  const g=createCanvas(500,300).getContext("2d"),area={x:0,y:0,w:500,h:300};
  paintAccents(g as unknown as CanvasRenderingContext2D,s,[amount],p.kit,area,area,amount.at+.3);
  assert.equal(g.getImageData(0,0,500,300).data.some(Boolean),false);
  assert.ok(!suggestAccents(beats,p,1,"tiktok",plan).some(a=>a.kind==="number"));
});

test("kit character expansion preserves the original rig and isolates channel references",()=>{
  const p=project(),base=compositionSchema.parse({viewport:[300,300],layers:[],shots:[],camera:[[0,1,0,0,"linear"]]});
  const rig=compositionSchema.parse({...base,channels:{Tilt:[[0,1,"sine"]]},layers:[{id:"Head",kind:"group",rotate:["Tilt",1,0]}]});
  p.kit.style!.character=rig;
  const c=compositionSchema.parse(placeCharacter(base,p,"tiktok",.5));
  assert.deepEqual(c.layers[1].rotate,["KitActor.Tilt",1,0]);
  assert.equal(c.channels["KitActor.Tilt"][0][0],.5);
  assert.equal(rig.channels.Tilt[0][0],0);
  assert.throws(()=>placeCharacter(c,p,"tiktok",1),/already/);
});

test("a clicked control can disappear before the reading hold ends",()=>{
  const p=project(),s=p.scenes[1],event={...input,visibleUntil:1.12};
  const beats=chooseBeats([event],[],9,1.4);
  const plan=directCamera({scene:s,format:"youtube",captions:false,source:{width:1200,height:780},targets:[event]});
  const [a]=suggestAccents(beats,p,1,"youtube",plan);
  assert.equal(a.end,1.12);
  assert.ok(a.at<event.at);
});
