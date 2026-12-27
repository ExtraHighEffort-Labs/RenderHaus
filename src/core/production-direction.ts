import { applyCamera, inspectCamera } from "../shared/camera-command.js";
import { interactionTargets } from "../shared/camera-director.js";
import { cameraSettings } from "../shared/camera-settings.js";
import { captionStyle, chooseBeats, directionCommand, matchPhrase, placeCharacter, sceneWords,
  suggestAccents, type DirectionOptions } from "../shared/direction.js";
import { duration, productionSchema, productionStyleSchema, type Production } from "../shared/production.js";
import { PlanError } from "./h3plan.js";
import { planCameras, readDocument, requireMedia, saveDocument } from "./productions.js";

export async function planDirection(input:Production, a:DirectionOptions) {
  const p=structuredClone(input), i=a.sceneIndex;
  let s=p.scenes[i];
  if(!s)throw new PlanError("Scene index unavailable.");
  if(a.targets && (a.formats.length!==1 || a.targets.some(t=>t.at>=s.duration)))
    throw new PlanError("Supply targets inside a single layout and scene.");
  const style=p.kit.style??productionStyleSchema.parse({});
  const words=a.narration?sceneWords(p,i):[];
  const reports=[];
  const offset=duration({scenes:p.scenes.slice(0,i)});
  for(const f of a.formats){
    const v=s.variants[f]={...s.variants[f]};
    if(a.targets)v.targets=a.targets;
    if(a.style && v.composition)v.composition.subtitles=captionStyle(p,f);
    const settings=cameraSettings(a.settings?.preset?a.settings:{...(v.direction??p.kit.camera),...a.settings});
    const evidence=interactionTargets(s,f);
    const shouldAnalyze=a.analyze??!evidence.some(m=>m.result || m.kind==="focus");
    const detected=shouldAnalyze?await planCameras(s,[f],p.burnCaptions&&!!words.length,settings,undefined,true):[];
    // Regroup detector regions and measured controls on the narration clock.
    const signals=detected[0]?.evidence??evidence;
    const beats=chooseBeats(signals,words,s.duration,settings.hold);
    const framed={...s,variants:{...s.variants,[f]:{...v,targets:beats.map(b=>b.target)}}};
    const [camera]=await planCameras(framed,[f],p.burnCaptions&&p.captions.length>0,settings,undefined,false);
    const first=words[0]?.start??0;
    const anchor=a.transitionPhrase?matchPhrase(words,a.transitionPhrase,0)?.start:first;
    if(a.transitionPhrase && anchor==null)throw new PlanError("Transition phrase was not found in this scene.");
    if(a.style){
      const at=Math.max(0,Math.min(a.transitionPhrase?s.duration:.4,anchor??0)-style.transitionTime);
      v.bridges=style.transition==="cut"?[]:[{kind:style.transition,at,duration:style.transitionTime,color:p.kit.accent}];
    }
    if(a.character){
      if(!v.composition)throw new PlanError("Use a motion track for vector character layers.");
      try{v.composition=placeCharacter(v.composition,p,f,Math.max(0,(beats[0]?.spoken?.start??first)-.35));}
      catch(e){throw new PlanError((e as Error).message);}
    }
    if(a.emphasis){
      v.accents=suggestAccents(beats,p,i,f,camera);
      v.focusWindow=camera.window;
    }
    if(!a.preserveCamera)s=applyCamera(s,[camera]);
    p.scenes[i]=s;
    reports.push({format:f,camera,beats,accents:v.accents,bridges:v.bridges,
      ...(a.preserveCamera?{preserved:inspectCamera(s,f)}:{})});
  }
  if(a.sound){
    const sound=style.resultSound;
    if(!sound)throw new PlanError("Choose a result sound in the kit first.");
    const times=reports[0].beats.filter(b=>b.target.result).map(b=>b.target.at)
      .filter((time,j,list)=>!j || time-list[j-1]>=1.25).slice(0,8);
    if(p.mix){
      p.mix.clips=p.mix.clips.filter(c=>c.directedScene!==i);
      const length=requireMedia(sound,"audio").probe.durationS??.5;
      for(const at of times)p.mix.clips.push({name:"Result "+(i+1),asset:sound,bus:"effect",at:offset+at,trim:0,
        length:Math.min(length,s.duration-at),speed:1,pan:0,db:Math.max(-120,20*Math.log10(Math.max(.000001,style.soundGain))-10),
        level:"peak",fadeIn:.004,fadeOut:.06,muted:!style.soundGain,directedScene:i});
    }else s.effects=[...s.effects.filter(e=>!e.directed),...times.map(at=>({asset:sound,at,gain:style.soundGain,directed:true}))];
  }
  return {project:productionSchema.parse(p),reports, timing:words.length?words.every(w=>w.aligned)?"words":"estimated":"interaction"};
}

export async function directProduction(raw:unknown) {
  const a=directionCommand.parse(raw);
  const doc=readDocument("production",a.id,a.revision);
  const s=doc.value.scenes[a.sceneIndex];
  if(!s)throw new PlanError("Scene index unavailable.");
  const current=a.formats.map(f=>({...inspectCamera(s,f),accents:s.variants[f]?.accents,bridges:s.variants[f]?.bridges}));
  if(a.action==="inspect")return {id:a.id,revision:doc.revision,tracks:current,style:doc.value.kit.style};
  if(a.action==="restore"){
    if(!a.revision || !a.replace || !a.restoreRevision || a.restoreRevision>=a.revision)
      throw new PlanError("Restoring the full production requires the current revision, an earlier revision and replace.");
    const old=readDocument("production",a.id,a.restoreRevision);
    const saved=saveDocument("production",old.value,a.id,a.revision);
    return {id:saved.id,revision:saved.revision,restored:a.restoreRevision};
  }
  const requiresReplace=current.some(c=>c.needsReplacement || c.accents?.length || c.bridges?.length);
  if(a.action==="apply" && (!a.revision || (requiresReplace&&!a.replace)))
    throw new PlanError("Supply the current revision and confirm existing tracks with replace.");
  const {project,...report}=await planDirection(doc.value,a);
  const revision=a.action==="apply"?saveDocument("production",project,a.id,a.revision).revision:doc.revision;
  return {id:a.id,revision,requiresReplace,...report};
}
