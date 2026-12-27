import { useState, type ReactNode } from "react";
import { curves, cameraAt, compositionSchema, type Composition, type Layer, type SoundMix } from "../../../shared/motion";
import { fonts, formats, type Catalog, type Format, type Production, type Scene } from "../../../shared/production";
import { Asset, Field, NumberField, Select } from "./production-inspector";

type TimelineProps={
  c:Composition; patch:(v:Partial<Composition>)=>void; media:Catalog; at:number; seek:(t:number)=>void;
};
function Selection({label,items,selected,choose}:{label:string;items:string[];selected:number;choose:(i:number)=>void}){
  return <Field label={label}><select name={label} value={selected} onChange={e=>choose(Number(e.target.value))}>
    {items.map((s,i)=><option key={i} value={i}>{s}</option>)}
  </select></Field>;
}
function Row({children}:{children:ReactNode}) {
  return <div className="ps-actions">{children}</div>;
}
function Typeface({value,catalog,change}:{value:string;catalog:Catalog;change:(s:string)=>void}){
  return <Field label="Font"><select name="font" value={value} onChange={e=>change(e.target.value)}>
    {fonts.map(f=><option key={f}>{f}</option>)}{catalog.fonts.map(f=><option value={f.id} key={f.id}>{f.name}</option>)}
  </select></Field>;
}
const seconds=(n:number)=>n.toFixed(3)+"s";
const num=(key:string,value:number,change:(v:number)=>void)=>
  <NumberField key={key} label={key} value={value} change={change} min={-1000000} max={1000000} step={.001}/>;

type Key = [number,...(number|string)[]];
function KeyEditor<T extends Key>({keys,labels,change,seek,at,add}:{keys:T[];labels:string[];change:(keys:T[])=>void;
  seek:(t:number)=>void;at:number;add?:()=>T}){
  const [selected,choose]=useState(0);
  const i=Math.max(0,Math.min(selected,keys.length-1)),row=keys[i];
  function update(column:number,value:number|string){
    const edit=[...row] as T;
    edit[column]=value;
    const list=keys.with(i,edit).sort((a,b)=>a[0]-b[0]);
    choose(list.indexOf(edit));change(list);
  }
  return <div className="ps-item">
    {row && <>
      <Selection label="Keyframe" items={keys.map((k,n)=>(n+1)+" · "+seconds(k[0])+" · "+k.slice(1).map(v=>typeof v==="number"?Number(v.toFixed(3)):v).join(" / "))}
        selected={i} choose={j=>{choose(j);seek(keys[j][0]);}}/>
      <div className="ps-grid">{row.map((v,j)=>typeof v==="number"?
        num(labels[j],v,n=>update(j,n)):
        <Select key={j} label="Easing" value={v} options={curves} change={v=>update(j,v)}/>)}</div>
    </>}
    <Row>
      {row && <button className="btn" onClick={()=>seek(row[0])}>Jump</button>}
      <button className="btn" onClick={()=>{
        const k=add?.()??[at,...row.slice(1)] as T;
        const next=[...keys,k].sort((a,b)=>a[0]-b[0]);choose(next.indexOf(k));change(next);
      }}>Insert at playhead</button>
      {keys.length>1 && <button className="btn" onClick={()=>change(keys.toSpliced(i,1))}>Delete key</button>}
    </Row>
  </div>;
}

export function ShotInspector({c,patch,media,at,seek}:TimelineProps){
  const [chosen,select]=useState(-1);
  const active=Math.max(0,c.shots.findLastIndex(s=>s.at<=at));
  const i=chosen<0?active:Math.min(c.shots.length-1,chosen),s=c.shots[i];
  const edit=(value:Partial<typeof s>)=>patch({shots:c.shots.with(i,{...s,...value})});
  return <>
    <h2>Recorded shots</h2>
    <small>Each frame map connects seconds on this timeline to frames in the original recording.</small>
    <Selection label="Shot" items={c.shots.map((shot,j)=>(j+1)+" · "+seconds(shot.at)+" · "+shot.name)} selected={i}
      choose={j=>{select(j);seek(c.shots[j].at);}}/>
    {s && <>
      <Field label="Shot name"><input name="shotName" value={s.name} onChange={e=>edit({name:e.target.value})}/></Field>
      <Asset label="Recording" media={media.media} kind="video" value={s.asset} change={asset=>asset && edit({asset})}/>
      <NumberField label="Start (s)" max={600} step={.001} value={s.at} change={at=>edit({at})}/>
      {s.guard && <small>Protected framing applies on source frames {s.guard.first}–{s.guard.last}. The visible right edge cannot exceed {s.guard.right}.</small>}
      <KeyEditor key={i} keys={s.frames} labels={["Time","Source frame"]} seek={seek} at={at} change={frames=>edit({frames})}/>
      <Row>
        <button className="btn" onClick={()=>select(-1)}>Follow playhead</button>
        <button className="btn" onClick={()=>{
          const next={...s,name:"New shot",at,frames:[[at,0] as [number,number]]};
          const shots=[...c.shots,next].sort((a,b)=>a.at-b.at);
          patch({shots});select(shots.indexOf(next));
        }}>Add shot</button>
        {c.shots.length>1 && <button className="btn" onClick={()=>patch({shots:c.shots.toSpliced(i,1)})}>Remove shot</button>}
      </Row>
    </>}
  </>;
}
function LayerInspector({c,patch,media,seek}:TimelineProps){
  const [kind,filter]=useState("text");
  const [selection,set]=useState("");
  const list=c.layers.filter(l=>!kind || l.kind===kind);
  const layer=list.find(l=>l.id===selection)??list[0];
  function edit(value:Partial<Layer>){
    patch({layers:c.layers.map(l=>l===layer?{...l,...value}:l)});
  }
  function field(k:string,v:unknown):ReactNode{
    if(k==="decimals"||k==="prefix"||k==="suffix")return;
    if(k==="id"||k==="kind"||k==="hidden"||k==="parent")return;
    if(k==="asset")return <Asset key={k} label="Image or recording" kind="visual" media={media.media} value={String(v)} change={asset=>asset && edit({asset})}/>;
    if(k==="font")return <Typeface key={k} value={String(v)} catalog={media} change={font=>edit({font})}/>;
    if(k==="text"||k==="path")return <Field key={k} label={k==="text"?"Layer text":"SVG path"}><textarea name={k} value={String(v)}
      rows={k==="path"?6:2} onChange={e=>edit({[k]:e.target.value})}/></Field>;
    if(k==="digits")return <NumberField key={k} label="Minimum digits" value={Number(v)} change={n=>edit({digits:Math.round(n)})} min={1} max={12} step={1}/>;
    if(typeof v==="number")return num(k,v,n=>edit({[k]:n}));
    if(typeof v==="string" && v.startsWith("#"))return <Field key={k} label={k}><input type="color" value={v.slice(0,7)}
      onChange={e=>edit({[k]:e.target.value+v.slice(7)})}/></Field>;
    if(Array.isArray(v) && typeof v[0]==="string")return <details key={k}><summary>{k} · {v[0]}</summary>
      <Select label="Channel" options={Object.keys(c.channels)} value={v[0]} change={name=>edit({[k]:[name,v[1],v[2]]})}/>
      {num("Multiplier",v[1],n=>edit({[k]:[v[0],n,v[2]]}))}{num("Offset",v[2],n=>edit({[k]:[v[0],v[1],n]}))}
    </details>;
    if(Array.isArray(v) && v.every(x=>typeof x==="number"))return <div key={k} className="ps-grid">
      {v.map((a,j)=>num(k+" "+(j+1),a,n=>edit({[k]:v.with(j,n)})))}</div>;
  }
  return <>
    <Field label="Layer type"><select name="layerKind" value={kind} onChange={e=>filter(e.target.value)}>
      <option value="">All layers</option>
      {[...new Set(c.layers.map(l=>l.kind))].map(k=><option key={k}>{k}</option>)}
    </select></Field>
    {layer && <>
      <Field label="Layer"><select value={layer.id} name="layer" onChange={e=>set(e.target.value)}>
        {list.map(l=><option key={l.id} value={l.id}>{l.id} {l.text?"· "+l.text:""}</option>)}
      </select></Field>
      <Row><button className="btn" onClick={()=>edit({hidden:!layer.hidden})}>{layer.hidden?"Show layer":"Hide layer"}</button>
        <button className="btn" onClick={()=>{
          let key:Layer|undefined=layer, start=0;
          while(key){start=Math.max(start,key.start??0);const parent:string|undefined=key.parent;key=c.layers.find(l=>l.id===parent);}
          seek(start+.3);
        }}>Jump to layer</button></Row>
      <div className="ps-item" key={layer.id}>
        {layer.parent && <small>Inside {layer.parent}</small>}
        {layer.kind==="counter" && <div className="ps-grid">
          <Field label="Prefix"><input name="prefix" maxLength={12} value={layer.prefix??""} onChange={e=>edit({prefix:e.target.value})}/></Field>
          <NumberField label="Decimals" min={0} max={6} step={1} value={layer.decimals??0} change={n=>edit({decimals:Math.round(n)})}/>
          <Field label="Suffix"><input name="suffix" maxLength={12} value={layer.suffix??""} onChange={e=>edit({suffix:e.target.value})}/></Field>
        </div>}
        {Object.entries(layer).map(([k,v])=>field(k,v))}
      </div>
    </>}
    <button className="btn" onClick={()=>{
      const id="Text "+(c.layers.length+1);
      patch({layers:[...c.layers,{id,kind:"text",text:"New title",x:80,y:100,size:56,fill:"#ffffff",font:"Inter",weight:700,rotate:0,scale:1}]});
      filter("text");set(id);
    }}>Add text layer</button>
    <button className="btn" onClick={()=>{
      let i=c.layers.length+1;
      while(c.layers.some(l=>l.id==="Counter "+i)||Object.hasOwn(c.channels,"Count "+i))i++;
      const id="Counter "+i,key="Count "+i;
      patch({channels:{...c.channels,[key]:[[0,0,"linear"],[1,99,"out3"]]},layers:[...c.layers,
        {id,kind:"counter",value:[key,1,0],digits:2,x:80,y:160,size:100,font:"Inter",weight:800,tracking:0,fill:"#ffffff"}]});
      filter("counter");set(id);
    }}>Add rolling counter</button>
  </>;
}

function SourceEditor({c,patch}:TimelineProps){
  const [text,write]=useState(()=>JSON.stringify(c,null,2));
  const [error,fail]=useState("");
  return <>
    <small>Edit the full motion data for this format, including vector geometry, ordering, masks and interpolation. Apply to preview before saving.</small>
    <Field label="Composition JSON"><textarea className="ps-json" spellCheck={false} value={text} rows={18} onChange={e=>write(e.target.value)}/></Field>
    <button className="btn" onClick={()=>{
      try{const value=compositionSchema.parse(JSON.parse(text));patch(value);fail("");}
      catch(e){fail((e as Error).message.slice(0,350));}
    }}>Apply composition</button>
    {error && <p role="alert">{error}</p>}
  </>;
}

export function AnimationInspector(props:TimelineProps){
  const {c,patch,seek,at,media}=props;
  const [section,set]=useState("Camera");
  const [channel,choose]=useState(Object.keys(c.channels)[0]??"");
  const style=c.subtitles;
  const change=(v:Partial<NonNullable<typeof style>>)=>style && patch({subtitles:{...style,...v}});
  return <>
    <h2>Motion tracks</h2>
    <Select label="Track" options={["Camera","Pointer","Layers","Channels","Subtitles","Source"]} value={section} change={set}/>
    {section==="Camera" && <>
      <small>Scale and the projected top-left corner describe framing. The camera zooms about a fixed pivot between keys.</small>
      <KeyEditor<Composition["camera"][number]> keys={c.camera} change={camera=>patch({camera})} labels={["Seconds","Scale","Left","Top","Easing"]} seek={seek} at={at}
        add={()=>{const {x,y,scale}=cameraAt(c,at);return [at,scale,x,y,"inOut5"];}}/>
    </>}
    {section==="Pointer" && <>
      <KeyEditor keys={c.pointer} change={pointer=>patch({pointer})} labels={["Seconds","X","Y","Bend"]} seek={seek} at={at}
        add={()=>[at,0,0,0]}/>
      <h3>Clicks</h3>
      <KeyEditor keys={c.clicks.map(n=>[n] as [number])} change={keys=>patch({clicks:keys.map(k=>k[0])})} labels={["Time"]} seek={seek} at={at}
        add={()=>[at]}/>
    </>}
    {section==="Layers" && <LayerInspector {...props}/>}
    {section==="Channels" && <>
      <Select label="Animation channel" value={channel} options={Object.keys(c.channels)} change={choose}/>
      {channel && <KeyEditor key={channel} keys={c.channels[channel]} labels={["Seconds","Value","Easing"]} seek={seek} at={at}
        change={keys=>patch({channels:{...c.channels,[channel]:keys}})}/>}
      <button className="btn" onClick={()=>{
        const id="Animation "+(Object.keys(c.channels).length+1);
        patch({channels:{...c.channels,[id]:[[at,0,"linear"],[at+1,1,"inOut"]]}});choose(id);
      }}>New channel</button>
    </>}
    {section==="Subtitles" && (style?<>
      <Select label="Caption treatment" value={style.treatment??"reveal"} options={["reveal","marker"] as const} change={treatment=>change({treatment})}/>
      {style.treatment==="marker" && <Field label="Maximum width (px)">
        <input type="number" name="maxWidth" placeholder="92% of frame" value={style.maxWidth??""} min={1} max={16384}
          onChange={e=>{if(!e.target.value)change({maxWidth:undefined});else if(e.target.validity.valid)change({maxWidth:e.target.valueAsNumber});}}/>
      </Field>}
      <Typeface catalog={media} value={style.font} change={font=>change({font})}/>
      <div className="ps-grid">{(["size","weight","tracking","x","y","height","leading"] as const).map(k=>num(k,style[k],v=>change({[k]:v})))}</div>
      <div className="ps-grid">{(["background","accent","text","idle"] as const).map(k=><Field key={k} label={k}>
        <input type="color" value={style[k]} onChange={e=>change({[k]:e.target.value})}/></Field>)}</div>
      {(["center","singleLine"] as const).map(k=><label key={k} className="ps-tick"><input type="checkbox" checked={style[k]}
        onChange={e=>change({[k]:e.target.checked})}/>{k==="center"?"Center lines":"Single line"}</label>)}
      <small>Use Audio to change the words, timing and emphasis.</small>
    </>:<button className="btn" onClick={()=>patch({subtitles:{font:"Inter",size:60,weight:800,tracking:-.02,x:64,y:120,height:86,leading:96,
      center:true,singleLine:false,accent:"#ff9933",text:"#ffffff",idle:"#eeeeee",background:"#111111"}})}>Add kinetic subtitles</button>)}
    {section==="Source" && <SourceEditor {...props}/>}
  </>;
}

export function MixInspector({mix,change,media,time,seek}:{mix:SoundMix;change:(mix:SoundMix)=>void;media:MediaList;time:number;seek:(v:number)=>void}){
  const [selected,set]=useState(0);
  const i=Math.max(0,Math.min(selected,mix.clips.length-1)),clip=mix.clips[i];
  const edit=(patch:Partial<typeof clip>)=>change({...mix,clips:mix.clips.with(i,{...clip,...patch})});
  return <>
    <h2>Sound timeline</h2>
    <div className="ps-grid">{(["masterDb","duck","ceiling"] as const).map(k=>num(k,mix[k],v=>change({...mix,[k]:v})))}</div>
    <label className="ps-tick"><input type="checkbox" checked={mix.voiceLeveling} onChange={e=>change({...mix,voiceLeveling:e.target.checked})}/>Level narration</label>
    {clip && <>
      <Selection label="Audio clip" items={mix.clips.map(c=>seconds(c.at)+" · "+c.name)} selected={i} choose={n=>{set(n);seek(mix.clips[n].at);}}/>
      <Field label="Clip name"><input name="audioName" value={clip.name} onChange={e=>edit({name:e.target.value})}/></Field>
      <Asset label="Audio source" value={clip.asset} kind="audio" media={media} change={asset=>asset && edit({asset})}/>
      <div className="ps-grid"><Select label="Bus" value={clip.bus} options={["voice","effect","bed"] as const} change={bus=>edit({bus})}/>
        <Select label="Level" value={clip.level} options={["gain","peak","rms"] as const} change={level=>edit({level})}/></div>
      <div key={i} className="ps-grid">{(["at","trim","length","db","pan","speed","fadeIn","fadeOut","lowPass","loopFade"] as const).map(k=>
        num(k,clip[k]??0,n=>edit({[k]:(k==="lowPass"||k==="loopFade") && !n?undefined:n})))}</div>
      <Row><button className="btn" onClick={()=>seek(clip.at)}>Jump</button>
        <button className="btn" onClick={()=>edit({muted:!clip.muted})}>{clip.muted?"Unmute":"Mute"}</button>
        <button className="btn" onClick={()=>change({...mix,clips:mix.clips.toSpliced(i,1)})}>Remove clip</button></Row>
    </>}
    <Asset label="Insert at playhead" value={null} kind="audio" media={media} change={asset=>{
      const input=media.find(v=>v.id===asset); if(!input)return;
      set(mix.clips.length);change({...mix,clips:[...mix.clips,{name:input.name,asset:input.id,bus:"effect",at:time,trim:0,length:Math.min(600,input.duration??1),
        db:-6,pan:0,speed:1,level:"gain",fadeIn:.002,fadeOut:.03,muted:false}]});
    }}/>
  </>;
}
type MediaList=Catalog["media"];

export function setupComposition(scene:Scene,format:Format,media:MediaList) {
  const id=scene.variants[format]?.source??scene.source;
  const source=media.find(m=>m.id===id);
  if(!source || source.kind!=="video")return;
  const {width,height}=formats[format],w=source.width??width,h=source.height??height;
  const scale=Math.min(width/w,height/h);
  const first=Math.round((scene.variants[format]?.trim??scene.trim)*(source.fps??30));
  const end=Math.min(scene.duration,(source.duration??scene.duration)-first/(source.fps??30));
  const last=Math.max(first,first+Math.floor(end*(source.fps??30))-1);
  return compositionSchema.parse({viewport:[w,h],shots:[{name:"Recording",at:0,asset:id,frames:[[0,first],[end,last]]}],
    camera:[[0,scale,(width-w*scale)/2,(height-h*scale)/2,"linear"]],layers:[{id:"Source",kind:"screen",shadow:.25}]});
}
