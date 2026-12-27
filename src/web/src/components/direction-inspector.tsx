import { useId, useState } from "react";
import { accents, accentSchema, bridgeSchema, easings, fonts, formats, markSchema, productionStyleSchema, transitions,
  type Accent, type BrandKit, type Catalog, type Format, type Mark, type Production, type ProductionStyle, type Scene } from "../../../shared/production";
import { interactionTargets } from "../../../shared/camera-director";
import type { Beat } from "../../../shared/direction";
import { api } from "../lib/api";
import { Asset, Field, NumberField, Select } from "./production-inspector";

function DataEditor({label,value,apply}:{label:string;value:unknown;apply:(data:unknown)=>void}) {
  const [draft,set]=useState<string>();
  const [error,fail]=useState("");
  return <details><summary>{label}</summary>
    <Field label={label+" JSON"}><textarea rows={9} name={label} className="ps-json" spellCheck={false}
      value={draft??JSON.stringify(value,null,2)} onChange={e=>set(e.target.value)}/></Field>
    <button className="btn" type="button" onClick={()=>{
      try{apply(JSON.parse(draft??JSON.stringify(value)));fail("");set(undefined);}
      catch(e){fail((e as Error).message.slice(0,300));}
    }}>Apply {label.toLowerCase()}</button>
    {error && <p role="alert">{error}</p>}
  </details>;
}

export function StyleInspector({kit,change,catalog}:{kit:BrandKit;change:(patch:Partial<BrandKit>)=>void;catalog:Catalog}){
  const style=kit.style??productionStyleSchema.parse({});
  const set=(patch:Partial<ProductionStyle>)=>change({style:{...style,...patch}});
  return <details className="ps-direction">
    <summary>Production style</summary>
    <small>Use the display face, camera defaults and sound assets in this kit. Save it in Brand and apply to a draft in Motion.</small>
    <Select label="Emphasis" value={style.emphasis} options={["off","sparse","balanced"]} change={emphasis=>set({emphasis})}/>
    <div className="ps-grid">
      <Select label="Transition" value={style.transition} options={transitions} change={transition=>set({transition})}/>
      <NumberField label="Seconds" min={.08} max={1.5} value={style.transitionTime} change={transitionTime=>set({transitionTime})}/>
    </div>
    <Select label="Character entrance" value={style.mascotMotion} options={["spring","peek","nod","still"]} change={mascotMotion=>set({mascotMotion})}/>
    <DataEditor label="Vector character" value={style.character??null} apply={character=>change({style:productionStyleSchema.parse({...style,character:character??undefined})})}/>
    <Field label="Caption face"><select name="Caption face" value={style.captionFont} onChange={e=>set({captionFont:e.target.value})}>
      {fonts.map(f=><option key={f}>{f}</option>)}
      {catalog.fonts.map(f=><option key={f.id} value={f.id}>{f.name}</option>)}
    </select></Field>
    <div className="ps-grid">
      <Select label="Treatment" value={style.treatment} options={["marker","reveal"]} change={treatment=>set({treatment})}/>
      <NumberField label="Size" value={style.captionSize} min={18} max={125} step={1} change={captionSize=>set({captionSize})}/>
      <NumberField label="Bottom inset" min={.04} max={.35} value={style.captionBottom} change={captionBottom=>set({captionBottom})}/>
    </div>
    <div className="ps-grid">{(["highlight","captionInk","captionPaper"] as const).map((k,i)=>
      <Field key={k} label={["Highlight","Ink","Paper"][i]}><input name={k} type="color" value={style[k]} onChange={e=>set({[k]:e.target.value})}/></Field>)}</div>
    <Asset label="Result sound" value={style.resultSound} change={resultSound=>set({resultSound})} kind="audio" media={catalog.media}/>
    <NumberField label="Sound level" max={2} value={style.soundGain} change={soundGain=>set({soundGain})}/>
    <button type="button" className="btn" onClick={()=>change({style:kit.style?undefined:style})}>{kit.style?"Clear production style":"Use these defaults"}</button>
  </details>;
}

function Evidence({marks,seek,change}:{marks:Mark[];seek:(at:number)=>void;change:(marks:Mark[])=>void}){
  const [selected,select]=useState(0);
  const i=Math.min(selected,marks.length-1), mark=marks[i], result=mark?.result;
  if(!mark)return null;
  const update=(patch:Partial<Mark>)=>change(marks.with(i,{...mark,...patch}));
  return <details>
    <summary>Match interactions to words · {marks.length}</summary>
    <Field label="Recorded event"><select name="Recorded event" value={i} onChange={e=>select(Number(e.target.value))}>
      {marks.map((m,n)=><option key={n} value={n}>{m.at.toFixed(2)}s · {m.label || m.kind}</option>)}
    </select></Field>
    {result && <><small>Changed from {result.previous || "unavailable"} to {result.current || "unavailable"}</small>
      <NumberField label="Result priority" value={result.priority} change={priority=>update({result:{...result,priority}})}/></>}
    <Field label="Spoken phrase"><input name="Spoken phrase" maxLength={100} placeholder={mark.label}
      value={mark.phrase??""} onChange={e=>update({phrase:e.target.value||undefined})}/></Field>
    <Field label="Preferred emphasis"><select name="Preferred emphasis" value={mark.emphasis??""}
      onChange={e=>update({emphasis:(e.target.value || undefined) as Mark["emphasis"]})}>
      <option value="">Automatic</option>{[...accents,"none"].map(k=><option key={k}>{k}</option>)}
    </select></Field>
    <label className="ps-tick"><input type="checkbox" checked={mark.hold!=null}
      onChange={e=>update({hold:e.target.checked?1.5:undefined})}/>Set reading time</label>
    {mark.hold!=null && <NumberField label="Read for (s)" value={mark.hold} min={.25} max={10} change={hold=>update({hold})}/>}
    <button type="button" className="btn" onClick={()=>seek(mark.at)}>Jump to event</button>
  </details>;
}

type Preview={project:Production;timing:string;reports:{format:Format;beats:Beat[];accents?:Accent[];camera:{notes:string[]}}[]};
export function DirectionInspector({project,index,format,at,run,seek,apply}:{
  project:Production;index:number;format:Format;at:number;run:(fn:()=>Promise<void>)=>void;seek:(at:number)=>void;apply:(p:Production)=>void;
}){
  const s=project.scenes[index], v=s.variants[format]??{}, list=v.accents??[];
  const [options,set]=useState({style:false,narration:true,emphasis:true,character:false,sound:false,both:false,
    preserveCamera:false,transitionPhrase:"",analysis:"automatic"});
  const [preview,review]=useState<{source:Production;plan:Preview}>();
  const uid=useId();
  const toggle=(patch:Partial<typeof options>)=>{set({...options,...patch});review(undefined)};
  const edit=(next:Partial<NonNullable<Scene["variants"][Format]>>)=>apply({...project,scenes:project.scenes.with(index,
    {...s,variants:{...s.variants,[format]:{...v,...next}}})});
  const update=(i:number,patch:Partial<Accent>)=>edit({accents:list.with(i,{...list[i],...patch,manual:true})});
  const plan=preview?.source===project?preview.plan:undefined;
  const marks=v.targets??interactionTargets(s,format);
  const pair:Format[]=["youtube","tiktok"];
  const paired=pair.includes(format)&&pair.every(f=>{
    const track=s.variants[f];
    return track?.composition ? track.composition.shots.length>0 : !!(track?.source??s.source);
  });
  const flags=[
    ["narration","Follow spoken words"],["emphasis","Create visual emphasis"],["style","Apply kit captions and transitions"],
    ["preserveCamera","Keep my camera keys"],
    ["character","Insert kit character"],["sound","Place result sounds in shared audio"],["both","Direct portrait and landscape"],
  ] as const;
  return <details className="ps-direction">
    <summary>Direct from results and narration</summary>
    <small>Changed outputs take priority over cursor activity. Use spoken phrases and normalized bounds in Interaction evidence to refine the plan.</small>
    <fieldset><legend>Direction</legend>{flags.map(([k,label])=><div className="ps-tick" key={k}>
      <input type="checkbox" name={k} id={uid+k} checked={options[k]} disabled={k==="character"&&(!project.kit.style?.character||!v.composition) || k==="sound"&&!project.kit.style?.resultSound || k==="both"&&!paired}
        onChange={e=>toggle({[k]:e.target.checked})}/><label htmlFor={uid+k}>{label}</label>
    </div>)}</fieldset>
    <Select label="Detect pixel changes" options={["automatic","always","never"]} value={options.analysis} change={analysis=>toggle({analysis})}/>
    <Evidence marks={marks} seek={seek} change={targets=>edit({targets})}/>
    {options.style && options.narration && <Field label="Reveal on phrase"><input name="transitionPhrase" value={options.transitionPhrase} maxLength={100}
      onChange={e=>toggle({transitionPhrase:e.target.value})}/></Field>}
    <button type="button" className="btn" onClick={()=>run(async()=>{
      const {both,transitionPhrase,analysis,...flags}=options;
      const plan=await api<Preview>("/api/productions/direct/plan",{body:{project,options:{...flags,sceneIndex:index,
        formats:both&&paired?pair:[format],analyze:analysis==="automatic"?undefined:analysis==="always",
        transitionPhrase:options.style&&options.narration&&transitionPhrase||undefined}}});
      review({source:project,plan});
    })}>Plan direction</button>
    {plan && <>
      <div role="status"><small>Timing · {plan.timing}</small>
        {plan.reports.map(r=><details key={r.format}>
          <summary>{formats[r.format].label} · {r.beats.length} cues · {r.accents?.length??0} accents</summary>
          {r.beats.map((b,i)=><button type="button" className="btn" key={i} onClick={()=>seek(b.target.at)}>
            {b.target.at.toFixed(2)}s · {b.target.label || b.evidence} · {b.spoken?"spoken":"visual"} · {b.target.hold?.toFixed(2)}s hold
          </button>)}
          <small>{options.preserveCamera?"Current camera retained.":r.camera.notes.join(" ")}</small>
        </details>)}</div>
      <button type="button" className="btn primary" onClick={()=>{apply(plan.project);review(undefined)}}>Replace selected tracks</button>
    </>}
    <DataEditor label="Interaction evidence" value={marks} apply={data=>edit({targets:markSchema.array().max(2000).parse(data)})}/>
    {v.targets && <button className="btn" type="button" onClick={()=>edit({targets:undefined})}>Follow original marks</button>}
    <DataEditor label="Transition timing" value={v.bridges??[]} apply={data=>edit({bridges:bridgeSchema.array().max(100).parse(data)})}/>
    <h3>Visual emphasis · {list.length}</h3>
    {list.map((a,i)=><details key={i}>
      <summary>{a.at.toFixed(2)}s · {a.kind} · {a.label}</summary>
      <Select label="Emphasis type" options={accents} value={a.kind} change={kind=>update(i,{kind,to:a.to??0})}/>
      <Select label="Emphasis easing" options={easings} value={a.ease} change={ease=>update(i,{ease})}/>
      <Field label="Emphasis color"><input name="Emphasis color" type="color" value={a.color??project.kit.style?.highlight??project.kit.accent}
        onChange={e=>update(i,{color:e.target.value})}/></Field>
      <Field label="Label"><input name="label" value={a.label} maxLength={100} onChange={e=>update(i,{label:e.target.value})}/></Field>
      <div className="ps-grid">{(["at","end","scale","enter"] as const).map(k=><NumberField key={k} label={k} value={a[k]}
        min={k==="scale" ? .3 : k==="enter" ? .04 : 0} max={k==="scale"||k==="enter"?3:s.duration} change={n=>update(i,{[k]:n})}/>)}</div>
      <div className="ps-grid">{a.region.map((x,j)=><NumberField key={j} label={["Left","Top","Width","Height"][j]} value={x}
        change={n=>update(i,{region:a.region.with(j,n) as Accent["region"]})}/>)}</div>
      {a.kind==="number" && <div className="ps-grid">{(["from","to"] as const).map(k=>
        <NumberField key={k} label={k} value={a[k]??0} min={-1e12} max={1e12} change={n=>update(i,{[k]:n})}/>)}</div>}
      <div className="ps-actions">
        <button className="btn" type="button" onClick={()=>seek(a.at)}>Jump</button>
        <button className="btn" type="button" onClick={()=>update(i,{hidden:!a.hidden})}>{a.hidden?"Show":"Hide"}</button>
        <button className="btn" type="button" onClick={()=>edit({accents:list.toSpliced(i,1)})}>Remove</button>
      </div>
    </details>)}
    <button type="button" className="btn" onClick={()=>edit({accents:[...list,accentSchema.parse({kind:"arrow",at:Math.min(at,s.duration-.1),
      end:Math.min(at+1.3,s.duration),region:[.4,.44,.2,.12],manual:true})]})}>Add emphasis at playhead</button>
    <DataEditor label="All emphasis properties" value={list} apply={data=>edit({accents:accentSchema.array().max(200).parse(data)})}/>
  </details>;
}
