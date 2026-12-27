import test from "node:test";
import assert from "node:assert/strict";
import { applyCamera, cameraCommandSchema } from "../src/shared/camera-command.js";
import { directCamera, interactionTargets } from "../src/shared/camera-director.js";
import { cameraSettings, type CameraSettings } from "../src/shared/camera-settings.js";
import { recordingScene } from "../src/shared/directed-recording.js";
import { cameraAt, shotAt, tween } from "../src/shared/motion.js";
import { markSchema, sceneSchema, type Format, type Scene } from "../src/shared/production.js";
import { camera, frameRect } from "../src/shared/stage.js";

const asset="a".repeat(64);
const source={width:1920,height:1080};
const click=(at:number,x:number,y:number)=>markSchema.parse({at,x,y});
function plan(scene:Scene,format:Format="youtube",settings?:CameraSettings) {
  return directCamera({scene,format,source,captions:true,targets:interactionTargets(scene,format),settings});
}

test("anticipation, reading holds, quiet grouped clicks, smooth endpoints and late actions",()=>{
  const s=sceneSchema.parse({duration:11,marks:[click(2,.19,.25),click(2.4,.23,.22),click(5.4,.82,.68),click(10.9,.89,.12)]});
  const p=plan(s);
  assert.deepEqual(p.groups.map(g=>g.count),[2,1,1]);
  const [g,h]=p.groups;
  assert.ok(g.arrive<g.at && g.leave>=g.last+p.settings.hold && h.arrive<h.at);
  assert.ok(p.notes.some(n=>n.includes("reading time")));
  const applied=applyCamera(s,[p]);
  const pose=(at:number)=>camera(applied,at,"youtube","linear");
  assert.ok(pose(1.5).zoom>1 && pose(1.5).zoom<pose(2).zoom);
  assert.equal(pose(2).zoom,pose(3.5).zoom);
  assert.equal(pose(2).x,pose(3.5).x);
  assert.ok(pose(5.4).x>pose(2).x);
  assert.ok(tween(.001,"smoother")<1e-7 && 1-tween(.999,"smoother")<1e-7);
  assert.deepEqual(plan(s),p);
});

test("contain a whole control, at edges and after fast opposing clicks, with different caption gutters",()=>{
  const marks=[{...click(1.4,.04,.1),region:[0,.03,.38,.2]},click(1.6,.97,.9),
    {...click(4.2,.73,.3),region:[.56,.19,.4,.25]},click(7,.32,.92)];
  const s=sceneSchema.parse({duration:10,source:asset,fit:"cover",layout:"spotlight",title:"Import",marks,
    frames:[{at:0,x:.5,y:.5,zoom:1,titleY:.3,opacity:.76}],masks:[{x:.4,y:.2,width:.1,height:.1}],
    variants:{youtube:{x:.9,zoom:2},square:{size:1.2}}});
  const plans=[plan(s),plan(s,"tiktok")];
  const result=sceneSchema.parse(applyCamera(s,plans));
  assert.deepEqual(result.masks,s.masks);
  assert.deepEqual(result.frames,s.frames);
  assert.deepEqual(result.variants.square,s.variants.square);
  assert.notDeepEqual(plans[0].frames,plans[1].frames);
  assert.equal(result.variants.youtube?.zoom,undefined);
  for(const p of plans) {
    assert.equal(p.groups[0].count,2);
    assert.equal(result.variants[p.format]?.fit,"contain");
    for(const m of s.marks) {
      const pose=camera(result,m.at,p.format,"linear"), box=p.window;
      assert.equal(pose.titleY,.3);assert.equal(pose.opacity,.76);
      const r=frameRect(box,source,pose,"contain");
      const [x,y,w,h]=m.region??[m.x,m.y,0,0];
      assert.ok(r.x+x*r.w >= box.x-.01 && r.x+(x+w)*r.w <= box.x+box.w+.01);
      assert.ok(r.y+y*r.h >= box.y-.01 && r.y+(y+h)*r.h <= box.y+box.h+.01);
    }
  }
});

test("presets, zero intensity, idle scenes and independent recordings",()=>{
  const s=sceneSchema.parse({source:asset,duration:8,marks:[click(3,.12,.32)],
    variants:{tiktok:{source:"b".repeat(64)},x:{source:"c".repeat(64),targets:[click(3,.94,.5)]}}});
  assert.equal(plan(s,"tiktok").frames?.length,1);
  assert.equal(plan(s,"x").groups.length,1);
  assert.deepEqual(plan(s,"youtube",{intensity:0}).frames?.map(f=>f.zoom),[1]);
  const peak=(settings:CameraSettings)=>Math.max(...plan(s,"youtube",settings).frames!.map(f=>f.zoom));
  assert.ok(peak({preset:"steady"})<peak({preset:"brisk"}));
  assert.equal(cameraSettings({preset:"steady",hold:3}).hold,3);
  assert.throws(()=>markSchema.parse({...click(0,.5,.6),region:[.8,.3,.5,.1]}));
  assert.throws(()=>cameraCommandSchema.parse({id:"a",sceneIndex:0,formats:["x","x"],action:"inspect"}));
});

test("pointer stops are weaker than clicks, collective holds never reverse key order",()=>{
  const moves=[{...click(.5,.1,.1),kind:"move"},{...click(.55,.3,.2),kind:"move"},{...click(1,.6,.8),kind:"move"}];
  const s=sceneSchema.parse({duration:14,marks:moves});
  assert.equal(interactionTargets(s,"youtube").at(-1)?.at,1);
  s.marks.push({...click(2,.12,.1),hold:7},click(7,.73,.18),click(11,.91,.7));
  assert.equal(interactionTargets(s,"youtube").length,3);
  const p=plan(s);
  assert.ok(p.groups[0].leave>=9);
  assert.doesNotThrow(()=>sceneSchema.parse(applyCamera(s,[p])));
});

test("precision tracks use the clipped window, shot cuts, annotations and source protection",()=>{
  const s=sceneSchema.parse({duration:7,variants:{youtube:{composition:{
    viewport:[1200,800],camera:[[0,1,0,0,"linear"]],clicks:[1.6],pointer:[[1.6,176,260,0]],
    shots:[{name:"First",asset,at:0,frames:[[0,0]]},{name:"Next",asset,at:3,frames:[[3,1]]}],
    layers:[{kind:"rectangle",id:"Clip",x:100,y:120,width:1600,height:720,clip:true},
      {kind:"screen",id:"Source",parent:"Clip",x:-100,y:-120},
      {kind:"spot",id:"CTA",start:1.5,end:1.9,bounds:[98,200,150,78]},
      {kind:"highlight",id:"Total",start:3.03,bounds:[920,610,224,90]}],
  }}}});
  const p=plan(s);
  assert.deepEqual(p.window,{x:100,y:120,w:1600,h:720});
  assert.equal(p.groups.length,2);
  assert.equal(p.camera!.find(k=>k[0]===3)?.[4],"step");
  const c=sceneSchema.parse(applyCamera(s,[p])).variants.youtube!.composition!;
  assert.deepEqual(cameraAt(c,2.99),cameraAt(c,1.61));
  const pos=cameraAt(c,3);
  assert.ok(pos.x+pos.scale*920>=100 && pos.x+pos.scale*1144<=1700.01);
  assert.ok(pos.y+pos.scale*610>=120 && pos.y+pos.scale*700<=840.01);
  s.variants.youtube!.composition!.shots[0].guard={first:0,last:1,right:400};
  assert.throws(()=>plan(s),/protected/);
});

test("lossless capture keeps elapsed time, native pixels, click regions and the held source frames",()=>{
  const events=[{...click(1,.22,.53),region:[.2,.5,.2,.1] as [number,number,number,number]},click(3,.84,.66)];
  const s=recordingScene(asset,.05,events,["youtube","tiktok"],[960,540],[[0,0],[1.3,1],[5,2]]);
  const c=s.variants.youtube!.composition!;
  assert.equal(s.duration,5);
  assert.equal(shotAt(c,1.1)?.frame,0);
  assert.equal(shotAt(c,1.5)?.frame,1);
  assert.equal(interactionTargets(s,"youtube").length,2);
  assert.deepEqual(interactionTargets(s,"youtube")[0].region,events[0].region);
  assert.deepEqual(c.clicks,[1,3]);
  assert.deepEqual(s.variants.tiktok!.composition!.viewport,[960,540]);
  assert.ok(plan(s,"tiktok").camera!.length>=3);
});

test("a settled click can reveal a wide result without pushing the earlier fields out of view",()=>{
  const s=sceneSchema.parse({duration:9,marks:[click(1,.12,.31),click(3.3,.37,.34),click(6,.88,.44),
    {at:6.25,x:.43,y:.6,kind:"focus",region:[.12,.52,.65,.14]}]});
  const p=plan(s);
  const last=p.groups.at(-1)!;
  assert.ok(last.reveal && last.reveal.at>6 && last.reveal.arrive<7.5);
  const result=applyCamera(s,[p]);
  assert.ok(camera(result,6,"youtube","smooth").zoom>camera(result,7.5,"youtube","smooth").zoom);
  assert.ok(last.leave-last.reveal.arrive>=p.settings.hold);
  const prolonged=sceneSchema.parse({duration:12,marks:[{...click(1,.9,.4),hold:8},
    {at:1.25,x:.35,y:.4,kind:"focus",region:[.1,.22,.7,.48]},click(4,.2,.5)]});
  const longPlan=plan(prolonged);
  assert.equal(longPlan.groups.length,1);
  assert.doesNotThrow(()=>sceneSchema.parse(applyCamera(prolonged,[longPlan])));
});
