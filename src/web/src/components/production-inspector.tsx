import { useId, useState, type ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { camera } from "../../../shared/stage";
import { cameraSettings } from "../../../shared/camera-settings";
import {
  duration, easings, fonts, formats, layouts, motions, resolveScene, transitions,
  type BrandKit, type Catalog, type Format, type Media, type Production, type Scene,
} from "../../../shared/production";
import { api } from "../lib/api";
import { useVoices } from "./pickers";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="ps-field"><span>{label}</span>{children}</label>;
}
export function NumberField({ label, value, change, min = 0, max = 1, step = 0.01 }: {
  label: string; value: number; change: (n: number) => void; min?: number; max?: number; step?: number;
}) {
  const [draft, edit] = useState<string>();
  return <Field label={label}><input type="number" name={label} min={min} max={max} step={step}
    value={draft ?? Number(value.toFixed(3))}
    onChange={e => {
      edit(e.target.value);
      const n = e.target.valueAsNumber;
      if (Number.isFinite(n) && n >= min && n <= max) change(n);
    }} onBlur={() => edit(undefined)} /></Field>;
}
export function Select<T extends string>({ label, value, change, options }: {
  label: string; value: T; change: (value: T) => void; options: readonly T[];
}) {
  return <Field label={label}><select name={label} value={value} onChange={e => change(e.target.value as T)}>
    {options.map(o => <option key={o} value={o}>{o}</option>)}
  </select></Field>;
}
export function Asset({ label, value, change, media, kind }: {
  label: string; value: string | null; change: (value: string | null) => void; media: Media[]; kind: Media["kind"] | "visual";
}) {
  return <Field label={label}><select name={label} value={value ?? ""} onChange={e => change(e.target.value || null)}>
    <option value="">None</option>
    {media.filter(m => kind === "visual" ? m.kind !== "audio" : m.kind === kind).map(m =>
      <option key={m.id} value={m.id}>{m.name}{m.duration ? " · " + m.duration.toFixed(1) + "s" : ""}</option>)}
  </select></Field>;
}
function Remove({ label, remove }: { label: string; remove: () => void }) {
  return <button type="button" className="btn" aria-label={"Remove " + label} onClick={remove}><Trash2 /></button>;
}
function Tick({ label, value, change }: { label: string; value: boolean; change: (v: boolean) => void }) {
  return <label className="ps-tick"><input type="checkbox" name={label} checked={value} onChange={e => change(e.target.checked)} />{label}</label>;
}

export function KitInspector({ kit: k, catalog, change, save }: {
  kit: BrandKit; catalog: Catalog; change: (patch: Partial<BrandKit>) => void; save: (updateId?: string) => void;
}) {
  const voices = useVoices();
  const list = useId();
  const [selected, select] = useState("");
  const previous = catalog.kits.find(s => s.id === selected);
  return <>
    <h2>Brand kit</h2>
    <Field label="Saved kits"><select name="kit" value={selected} onChange={e => {
      select(e.target.value);
      const match = catalog.kits.find(s => s.id === e.target.value);
      if (match) change({camera:undefined,style:undefined,...match.value});
    }}><option value="">Current snapshot</option>{catalog.kits.map(s => <option key={s.id} value={s.id}>{s.value.name} · v{s.revision}</option>)}</select></Field>
    <Field label="Brand name"><input name="brand" value={k.name} maxLength={100} onChange={e => change({ name: e.target.value })} /></Field>
    {k.camera && <small>Default camera · {k.camera.preset ?? "guided"} · Adjust under Motion</small>}
    <div className="ps-grid">{(["background", "foreground", "accent"] as const).map(key =>
      <Field key={key} label={key}><input type="color" name={key} value={k[key]} onChange={e => change({ [key]: e.target.value })} /></Field>)}</div>
    <Field label="Typeface"><select name="Typeface" value={k.font} onChange={e=>change({font:e.target.value})}>
      {fonts.map(f=><option key={f}>{f}</option>)}
      {catalog.fonts.map(f=><option key={f.id} value={f.id}>{f.name}</option>)}
    </select></Field>
    <div className="ps-grid"><Select label="Text motion" options={motions} value={k.motion} change={motion => change({ motion })} />
      <Select label="Easing" value={k.easing} options={easings} change={easing => change({ easing })} /></div>
    <Asset kind="image" media={catalog.media} label="Logo" value={k.logo} change={logo => change({ logo })} />
    <Asset kind="visual" media={catalog.media} label="Mascot image or looping clip" value={k.mascot} change={mascot => change({ mascot })} />
    <h3>Narrator</h3>
    <Field label="ElevenLabs voice ID"><input name="voiceId" list={list} value={k.voiceId} onChange={e => change({ voiceId: e.target.value })} /></Field>
    <datalist id={list}>{voices.data?.voices.map(v => <option key={v.voice_id} value={v.voice_id}>{v.name}</option>)}</datalist>
    <Select label="Voice model" options={["eleven_v4", "eleven_v3", "eleven_multilingual_v2", "eleven_flash_v2_5"] as const}
      value={k.modelId} change={modelId => change({ modelId })} />
    <div className="ps-grid">
      <NumberField label="Stability" value={k.stability} change={stability => change({ stability })} />
      <NumberField label="Similarity" value={k.similarity} change={similarity => change({ similarity })} />
    </div>
    <Asset kind="audio" media={catalog.media} label="Click sound" value={k.clickSound} change={clickSound => change({ clickSound })} />
    <Asset kind="audio" media={catalog.media} label="Transition sound" value={k.revealSound} change={revealSound => change({ revealSound })} />
    <div className="ps-actions">
      <button className="btn primary" onClick={() => save()}>Save new kit</button>
      {previous && <button className="btn" onClick={() => save(previous.id)}>Update v{previous.revision}</button>}
    </div>
    <small>Saving a kit leaves existing productions unchanged. Save this cut to keep its current settings.</small>
  </>;
}

export function SceneInspector({ scene: s, media, format, change, store }: {
  scene: Scene; media: Media[]; format: Format; change: (patch: Partial<Scene>) => void; store: () => void;
}) {
  const variant = s.variants[format] ?? {};
  const adapt = (patch: typeof variant) => change({ variants: { ...s.variants, [format]: { ...variant, ...patch } } });
  const source = media.find(m => m.id === s.source);
  return <>
    <h2>Scene</h2>
    <Field label="Headline"><input name="headline" value={s.title} maxLength={130} onChange={e => change({ title: e.target.value })} /></Field>
    <Field label="Supporting line"><textarea name="subtitle" rows={2} maxLength={180} value={s.subtitle} onChange={e => change({ subtitle: e.target.value })} /></Field>
    <Asset kind="visual" label="Footage or screenshot" value={s.source} media={media} change={source => change({ source, trim: 0 })} />
    {source && <small>Replacing keeps the motion, masks and text. Check masks against new footage.</small>}
    <div className="ps-grid">
      <NumberField label="Duration (s)" min={0.5} max={120} value={s.duration} change={duration => change({ duration })} />
      <NumberField label="Trim in (s)" max={source?.duration ?? 86400} value={s.trim} change={trim => change({ trim })} />
    </div>
    {source?.duration && s.duration + s.trim > source.duration + 0.1 && <small>The last frame holds for {(s.duration + s.trim - source.duration).toFixed(1)} s.</small>}
    <div className="ps-grid">
      <Select label="Layout" value={s.layout} options={layouts} change={layout => change({ layout })} />
      <Select label="Transition" value={s.transition} options={transitions} change={transition => change({ transition })} />
      <Select label={variant.fit ? "Format framing" : "Framing"} value={variant.fit ?? s.fit} options={["contain", "cover"] as const}
        change={fit => variant.fit ? adapt({fit}) : change({ fit })} />
    </div>
    <Tick label="Show mascot" value={s.mascot} change={mascot => change({ mascot })} />
    <details><summary>Adjust {formats[format].label} only</summary>
      <Asset kind="visual" label="Alternate recording" media={media} value={variant.source??null} change={source=>adapt({source:source??undefined,trim:undefined})}/>
      <NumberField label="Alternate trim (s)" max={86400} value={variant.trim??(variant.source?0:s.trim)} change={trim=>adapt({trim})}/>
      <Field label="Alternate headline"><input value={variant.title ?? s.title} name="alternate" onChange={e => adapt({ title: e.target.value })} /></Field>
      <div className="ps-grid">{(["x", "y", "zoom", "size"] as const).map(key => <NumberField key={key} label={key === "size" ? "Type scale" : key}
        min={key === "zoom" ? 1 : key === "size" ? 0.5 : 0} max={key === "zoom" ? 6 : key === "size" ? 2 : 1}
        value={variant[key] ?? (key === "x" || key === "y" ? 0.5 : 1)} change={v => adapt({ [key]: v })} />)}</div>
      <button className="btn" onClick={() => change({ variants: { ...s.variants, [format]: undefined } })}>Reset to automatic</button>
    </details>
    <button className="btn" onClick={store}>Save reusable scene</button>
  </>;
}

export function MotionInspector({ project: p, scene: s, at, format, change, run, seek }: {
  project: Production; scene: Scene; at: number; format: Format; change: (patch: Partial<Scene>) => void;
  run: (fn: () => Promise<void>) => void; seek: (time: number) => void;
}) {
  const now = Math.max(0, Math.min(s.duration - 0.01, Math.round(at * 100) / 100));
  const pose = camera(s, now, format, p.kit.easing);
  const variant = s.variants[format];
  const frames = variant?.frames ?? s.frames;
  const shot = resolveScene(s,format);
  const marks = shot.marks;
  const separate = variant?.targets || (variant?.source && variant.source!==s.source);
  const local = (patch: NonNullable<typeof variant>) => change({variants:{...s.variants,[format]:{...variant,...patch}}});
  const setMarks = (marks:Scene["marks"]) => separate ? local({targets:marks}) : change({marks});
  const setFrames = (frames:Scene["frames"]) => variant?.frames
    ? local(frames.length ? {frames} : {frames:undefined,direction:undefined,fit:undefined}) : change({frames});
  function update<K extends "frames" | "masks" | "marks">(key: K, i: number, patch?: Partial<Scene[K][number]>) {
    const rows = [...({frames,marks,masks:s.masks})[key]];
    if (!patch) rows.splice(i, 1);
    else rows[i] = { ...rows[i], ...patch };
    if (key==="frames") setFrames((rows as Scene["frames"]).sort((a,b)=>a.at-b.at));
    else if (key==="marks") setMarks(rows as Scene["marks"]);
    else change({ [key]: rows });
  }
  return <>
    <h2>Motion &amp; privacy</h2>
    {!frames.length && <Tick label="Follow interactions" value={s.follow} change={follow => change({ follow })} />}
    <small>Pause and click the preview to mark a click, or enter coordinates below. X and Y run from 0 to 1 across the original source.</small>
    <div className="ps-actions">
      <button className="btn" onClick={() => setMarks([...marks, { at: now, kind: "click", x: 0.5, y: 0.5, label: "" }])}>Add click</button>
      <button className="btn" disabled={!shot.source} onClick={() => run(async () => {
        const result = await api<{ marks: Scene["marks"] }>("/api/productions/focus", { body: shot });
        setMarks([...marks.filter(m => m.kind !== "focus" || m.label), ...result.marks]);
      })}>Detect highlights</button>
    </div>
    <details open={marks.length > 0 && marks.length <= 4}><summary>Interactions ({marks.length}){separate ? " · "+format : ""}</summary>
      {marks.map((m, i) => <div className="ps-item" key={i}>
        <div className="ps-actions"><button className="btn" onClick={() => seek(m.at)}>Go to {m.at.toFixed(2)}s</button>
          <Remove label={"interaction " + (i + 1)} remove={() => update("marks", i)} /></div>
        <div className="ps-grid">{(["at", "x", "y"] as const).map(key => <NumberField key={key} label={key}
          max={key === "at" ? s.duration - 0.01 : 1} value={m[key]} change={n => update("marks", i, { [key]: n })} />)}</div>
        <Select label="Action" options={["click","move","focus"] as const} value={m.kind} change={kind => update("marks", i, { kind })} />
        <NumberField label="Reading time (s)" min={.25} max={10} value={m.hold ?? cameraSettings(variant?.direction ?? p.kit.camera).hold}
          change={hold=>update("marks",i,{hold})}/>
        {m.region && <button className="btn" onClick={()=>update("marks",i,{region:undefined})}>Clear detected bounds</button>}
        <Field label="Callout"><input name="callout" maxLength={70} value={m.label} onChange={e => update("marks", i, { label: e.target.value })} /></Field>
      </div>)}
    </details>
    <h3>Camera keyframes</h3>
    <small>{variant?.frames ? formats[format].label+" only." : "Shared track."} Easing controls the move into each keyframe.</small>
    {variant?.frames && <button className="btn" onClick={()=>setFrames([])}>Return to shared camera</button>}
    {frames.map((f, i) => <div className="ps-item" key={i}>
      <div className="ps-actions"><button className="btn" onClick={() => seek(f.at)}>Go to {f.at.toFixed(2)}s</button>
        <Remove label={"keyframe " + (i + 1)} remove={() => update("frames", i)} /></div>
      <div className="ps-grid">{(["at","x","y","zoom","opacity","titleY"] as const).filter(key=>
        !variant?.frames || !s.frames.length || (key!=="opacity" && key!=="titleY")).map(key =>
        <NumberField key={key} label={key} value={f[key] ?? 0.5} min={key === "zoom" ? 1 : 0} max={key === "zoom" ? 6 : key === "at" ? s.duration - 0.01 : 1}
          change={n => update("frames", i, { [key]: n })} />)}</div>
      <Select label="Ease" options={easings} value={f.ease ?? p.kit.easing} change={ease => update("frames", i, { ease })} />
    </div>)}
    <button className="btn" disabled={frames.some(f => f.at === now)} onClick={() => setFrames([...frames,
      { at: now, x: pose.x, y: pose.y, zoom: pose.zoom, opacity: pose.opacity }].sort((a, b) => a.at - b.at))}><Plus />Keyframe at {now.toFixed(2)}s</button>
    <h3>Privacy masks</h3>
    <small>Use cover for secrets. Blur softens details. Review the whole motion before sharing.</small>
    {s.masks.map((m, i) => <div key={i} className="ps-item">
      <Select label="Treatment" value={m.mode} options={["blur","cover"] as const} change={mode => update("masks", i, { mode })} />
      <div className="ps-grid">{(["x","y","width","height","start","end"] as const).map(key => <NumberField key={key} label={key}
        value={m[key] ?? s.duration} max={key === "start" || key === "end" ? s.duration : 1} change={n => update("masks", i, { [key]: n })} />)}</div>
      <Remove label={"mask " + (i + 1)} remove={() => update("masks", i)} />
    </div>)}
    <button className="btn" onClick={() => change({ masks: [...s.masks, { mode: "blur", x: 0.35, y: 0.4, width: 0.3, height: 0.12, start: 0 }] })}><Plus />Add mask</button>
  </>;
}

export function AudioInspector({ p, s, media, change, patch, at, generate, sync }: {
  p: Production; s: Scene; media: Media[]; change: (v: Partial<Production>) => void; patch: (v: Partial<Scene>) => void;
  at: number; generate: (effect?: { text: string; seconds: number }) => void; sync: () => void;
}) {
  const [effect, setEffect] = useState("");
  const [seconds, setSeconds] = useState(1);
  return <>
    <h2>Audio &amp; captions</h2>
    <Field label="Narration script"><textarea name="script" rows={5} maxLength={10000} value={p.script} onChange={e => change({ script: e.target.value })} /></Field>
    {!p.mix && <>
    <small>{p.kit.voiceId ? p.kit.voiceId + " · " + p.kit.modelId : "Choose an ElevenLabs voice in Brand first."}</small>
    <button className="btn primary" disabled={!p.kit.voiceId || !p.script.trim()} onClick={() => generate()}>Review narration cost</button>
    <Asset label="Narration" value={p.narration} media={media} kind="audio" change={narration => change({ narration })} />
    <Asset label="Background audio" value={p.bed} media={media} kind="audio" change={bed => change({ bed })} />
    <div className="ps-grid">{(["voiceGain","sourceGain","bedGain","effectGain"] as const).map(key =>
      <NumberField key={key} label={key.replace("Gain", " level")} max={2} value={p[key]} change={n => change({ [key]: n })} />)}</div>
    <small>Export ducks background audio under speech and limits peaks. Preview levels are approximate.</small>
    <h3>Sound effects</h3>
    <Tick label="Use kit sounds on clicks and transitions" value={p.autoSound} change={autoSound => change({ autoSound })} />
    <Field label="Describe a sound"><input name="effect" maxLength={450} value={effect} onChange={e => setEffect(e.target.value)} /></Field>
    <NumberField label="Length (s)" min={0.5} max={30} step={0.1} value={seconds} change={setSeconds} />
    <button className="btn" disabled={!effect.trim()} onClick={() => generate({ text: effect, seconds })}>Review effect cost</button>
    <Asset label="Add a sound at the playhead" kind="audio" media={media} value={null}
      change={asset => asset && patch({ effects: [...s.effects, { asset, at: Math.min(at, s.duration - 0.01), gain: 1 }] })} />
    {s.effects.map((fx, i) => <div className="ps-item" key={i}>
      <strong>{media.find(m => m.id === fx.asset)?.name}</strong>
      <div className="ps-grid">{(["at","gain"] as const).map(k => <NumberField key={k} label={k} value={fx[k]} max={k === "at" ? s.duration - 0.01 : 2}
        change={n => patch({ effects: s.effects.map((v, j) => i === j ? { ...v, [k]: n } : v) })} />)}</div>
      <Remove label={"sound " + (i + 1)} remove={() => patch({ effects: s.effects.filter((_, j) => i !== j) })} />
    </div>)}
    </>}
    <h3>Captions</h3>
    <Tick label="Burn into video" value={p.burnCaptions} change={burnCaptions => change({ burnCaptions })} />
    {!p.mix && <button className="btn" onClick={sync}>Sync from narration</button>}
    {p.captions.map((cue, i) => {
      const edit = (v: Partial<typeof cue>) => change({ captions: p.captions.map((c, j) => i === j ? { ...c, ...v } : c) });
      return <div className="ps-item" key={i}>
        <Field label={"Caption " + (i + 1)}><textarea name="caption" rows={2} value={cue.text} onChange={e => edit({ text: e.target.value })} /></Field>
        <Tick label="Use only in subtitle files" value={!!cue.hidden} change={hidden=>edit({hidden})} />
        {cue.words && <details><summary>Word timing &amp; emphasis</summary>
          {cue.words.map((word,j)=>{
            const update=(v:Partial<typeof word>)=>edit({words:cue.words!.map((w,n)=>n===j?{...w,...v}:w)});
            return <div key={j} className="ps-item">
              <Tick label={cue.text.split(/\s+/)[j]??"Word "+(j+1)} value={word.accent} change={accent=>update({accent})} />
              <div className="ps-grid">{(["start","end"] as const).map(k=><NumberField key={k} label={"Word "+k} max={duration(p)}
                step={.001} value={word[k]} change={v=>update({[k]:v})}/>)}</div>
            </div>;
          })}
        </details>}
        <div className="ps-grid">{(["start","end"] as const).map(key =>
          <NumberField key={key} label={key} max={duration(p)} value={cue[key]} change={n => edit({ [key]: n })} />)}</div>
        <Remove label={"caption " + (i + 1)} remove={() => change({ captions: p.captions.filter((_, j) => i !== j) })} />
      </div>;
    })}
    <button className="btn" onClick={() => {
      const start = p.captions.at(-1)?.end ?? 0;
      change({ captions: [...p.captions, { start, end: Math.min(start + 2, duration(p)), text: "Caption" }] });
    }} disabled={(p.captions.at(-1)?.end ?? 0) >= duration(p)}>Add caption</button>
  </>;
}
