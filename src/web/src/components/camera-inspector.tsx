import { useId, useState } from "react";
import { applyCamera, inspectCamera } from "../../../shared/camera-command";
import { cameraSettings, type CameraSettings } from "../../../shared/camera-settings";
import type { CameraPlan } from "../../../shared/camera-director";
import { formats, type Format, type Scene } from "../../../shared/production";
import { api } from "../lib/api";
import { NumberField, Select } from "./production-inspector";

type Props = {
  scene: Scene; format: Format; captions: boolean; kit?: CameraSettings;
  change: (value: Partial<Scene>) => void; remember: (settings: CameraSettings) => void;
  run: (fn: () => Promise<void>) => void; seek: (t: number) => void;
};

export function CameraInspector({scene, format, captions, kit, change, remember, run, seek}: Props) {
  const variant = scene.variants[format];
  const [settings, set] = useState(() => cameraSettings(variant?.direction ?? kit));
  const [both, chooseBoth] = useState(false);
  const [analyze, scan] = useState(true);
  const [review, show] = useState<{ scene:Scene; plans:CameraPlan[] }>();
  const [undo, backup] = useState<{ before:Scene["variants"]; after:Scene["variants"] }>();
  const slider = useId();
  const plans = review?.scene === scene ? review.plans : undefined;
  const percent = Math.round(settings.intensity*100) + "%";
  const pair: Format[] = ["youtube","tiktok"];
  const supportsPair = pair.includes(format) && pair.every(f => {
    const v = scene.variants[f];
    return v?.composition ? v.composition.shots.length : !!(v?.source ?? scene.source);
  });
  const selected = both && supportsPair ? pair : [format];
  const name = formats[format].label;
  const replacing = selected.some(f => inspectCamera(scene,f).needsReplacement);
  const revise = (v:CameraSettings) => { set(cameraSettings(v.preset ? v : {...settings,...v})); show(undefined); };
  const plan = () => run(async () => {
    const result = await api<CameraPlan[]>("/api/productions/camera/plan", {
      body:{scene, formats:selected, settings, captions, analyze},
    });
    show({scene, plans:result});
  });
  return <section className="ps-item ps-camera" aria-label="Automatic camera">
    <h2>Automatic camera</h2>
    <Select label="Camera preset" options={["steady","guided","brisk"] as const}
      value={settings.preset} change={preset => revise({preset})}/>
    <div className="ps-field">
      <label htmlFor={slider}>Movement intensity <output htmlFor={slider}>{percent}</output></label>
      <input id={slider} name="intensity" type="range" min={0} max={100} step={1} value={settings.intensity*100}
        aria-valuetext={percent} onChange={e=>revise({intensity:e.target.valueAsNumber/100})}/>
    </div>
    <details><summary>Timing and motion blur</summary>
      <div className="ps-grid">
        <NumberField label="Lead (s)" min={.2} max={3} step={.05} value={settings.lead} change={lead=>revise({lead})}/>
        <NumberField label="Hold (s)" min={.25} max={6} step={.05} value={settings.hold} change={hold=>revise({hold})}/>
        <NumberField label="Shutter °" max={360} step={1} value={Math.round(settings.shutter*360)} change={n=>revise({shutter:n/360})}/>
      </div>
      <small>Lead starts a move before the click. Hold gives viewers time to read. Zero shutter keeps moving frames sharp.</small>
      <div className="ps-actions">
        <button className="btn" onClick={()=>remember(settings)}>Use as kit default</button>
        {kit && <button className="btn" onClick={()=>revise(cameraSettings(kit))}>Load kit default</button>}
      </div>
    </details>
    <label className="ps-tick"><input type="checkbox" checked={analyze}
      onChange={e=>{scan(e.target.checked);show(undefined);}}/>Detect screen changes</label>
    {supportsPair && <label className="ps-tick"><input type="checkbox" checked={both}
      onChange={e=>{chooseBoth(e.target.checked);show(undefined);}}/>Plan portrait and landscape</label>}
    <small>{selected.length===1 ? name + " only" : "Independent framing for each recording"} · Review before applying</small>
    <div className="ps-actions">
      <button className="btn" onClick={plan}>Plan camera</button>
      {undo?.after===scene.variants && <button className="btn" onClick={()=>{
        change({variants:undo.before}); backup(undefined); show(undefined);
      }}>Undo camera</button>}
    </div>
    {plans && <>
      {plans.map(p=><div key={p.format} className="ps-camera-review">
        <strong>{formats[p.format].label} · {(p.frames ?? p.camera)?.length} keys</strong>
        {p.groups.map((g,i)=><button key={i} className="btn" onClick={()=>seek(g.at)}>
          {g.at.toFixed(2)}s · {g.label || g.kind} · {g.reveal ? "Reveal result" : g.count>1 ? g.count+" grouped" : (g.leave-g.last).toFixed(1)+"s hold"}
        </button>)}
        {p.notes.map(n=><small key={n}>{n}</small>)}
      </div>)}
      <button className="btn primary" onClick={()=>{
        const {variants}=applyCamera(scene,plans);
        backup({before:scene.variants,after:variants});
        change({variants}); show(undefined);
      }}>{replacing ? "Replace camera keys" : "Apply camera"}</button>
    </>}
    {variant?.direction && <small>{name} has an editable camera. Changes to timing and intensity take effect when you apply a new plan.</small>}
  </section>;
}
