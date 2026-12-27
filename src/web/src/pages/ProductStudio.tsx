import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Copy, Download, Film, Plus, Save, Trash2, Upload } from "lucide-react";
import { api, upload, usePoll, type EpisodeSummary, type Job, type JobSearchPage } from "../lib/api";
import { navigate } from "../lib/router";
import { useStudio } from "../components/ui";
import { ProductionStage, ScreenRecorder } from "../components/production-stage";
import { CameraInspector } from "../components/camera-inspector";
import { DirectionInspector, StyleInspector } from "../components/direction-inspector";
import { applyCamera, inspectCamera } from "../../../shared/camera-command";
import type { CameraPlan } from "../../../shared/camera-director";
import { Asset, AudioInspector, Field, KitInspector, MotionInspector, SceneInspector, Select } from "../components/production-inspector";
import { duration, formats, sceneSchema, templates, type BrandKit, type Catalog, type ExportResult, type Format,
  type Media, type Production, type Saved, type Scene } from "../../../shared/production";
import { locate } from "../../../shared/stage";
import { AnimationInspector, MixInspector, ShotInspector, setupComposition } from "../components/track-inspector";
import type { Composition } from "../../../shared/motion";
import "./product-studio.css";

const root = "/api/productions";
const post = <T,>(path: string, body: unknown) => api<T>(root + path, { body });
const tools = ["Scene", "Motion", "Brand", "Audio", "Export"] as const;
type Tool = typeof tools[number];

export default function ProductStudio({ id, query }: { id?: string; query: URLSearchParams }) {
  const listing = usePoll(() => api<Catalog>(root), 0);
  const doc = usePoll(() => id ? api<Saved<Production>>(root + "/documents/production/" + encodeURIComponent(id)) : Promise.resolve(null), 0, [id]);
  const error = listing.error || doc.error;
  if (error) return <p role="alert">{error}</p>;
  if (!listing.data || (id && !doc.data)) return <p role="status">Opening Product Studio…</p>;
  return <div className="ps">
    {doc.data
      ? <Editor initial={doc.data} query={query} catalog={listing.data} reload={listing.refresh} />
      : <Launcher catalog={listing.data} />}
  </div>;
}

function Launcher({ catalog }: { catalog: Catalog }) {
  const [name, setName] = useState("");
  const [feature, setFeature] = useState("");
  const [kitId, kit] = useState("");
  const [template, select] = useState<typeof templates[number]>("launch");
  const [source, setSource] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [episodeId, episode] = useState("");
  const [error, fail] = useState("");
  const episodes = usePoll(() => api<{ episodes: EpisodeSummary[] }>("/api/episodes"), 0);
  async function create() {
    setPending(true);
    try {
      const doc = episodeId ? await post<Saved<Production>>("/episode", { episodeId, kitId: kitId || undefined })
        : await post<Saved<Production>>("/compose", { name, feature, kitId: kitId || undefined, template, source });
      navigate("/studio/" + doc.id);
    } catch (e) { fail((e as Error).message); }
    finally { setPending(false); }
  }
  return <>
    <div className="ps-lead">
      <div><span className="ps-kicker">EffortKit / RenderHaus</span>
        <h1>You built the product.<br />Now show it off.</h1>
        <p>Start with a feature, a walkthrough or a cut from Episodes. Bring in footage, record a window and shape the story scene by scene.</p>
      </div>
      <form className="ps-panel" aria-label="New production" method="post" onSubmit={e => { e.preventDefault(); void create(); }}>
        <h2>New production</h2>
        <Field label="Starting point"><select name="episode" value={episodeId} onChange={e => episode(e.target.value)}>
          <option value="">New product video</option>
          {episodes.data?.episodes.filter(e => e.progress.kept > 0).map(e => <option key={e.id} value={e.id}>Episode · {e.title}</option>)}
        </select></Field>
        {!episodeId && <>
          <Field label="Product name"><input name="product" required maxLength={100} value={name} placeholder="Your app" onChange={e => setName(e.target.value)} /></Field>
          <Field label="Feature to show"><input name="feature" required maxLength={100} value={feature} placeholder="Project Knowledge" onChange={e => setFeature(e.target.value)} /></Field>
          <Select label="Template" value={template} options={templates} change={select} />
          <small>{{ launch: "Three scenes with a title, 24-second demo and closing line.", walkthrough: "One full 30-second walkthrough.", feature: "A split-screen reveal with a slow push in." }[template]}</small>
          {catalog.media.length > 0 && <Asset kind="visual" media={catalog.media} label="Start with footage" value={source} change={setSource} />}
        </>}
        <Field label="Brand kit"><select name="brand" onChange={e => kit(e.target.value)} value={kitId}>
          <option value="">Studio defaults</option>{catalog.kits.map(k => <option key={k.id} value={k.id}>{k.value.name}</option>)}
        </select></Field>
        {error && <p role="alert">{error}</p>}
        <button type="submit" className="btn primary" disabled={pending}><Plus />{pending ? "Preparing…" : "Create production"}</button>
      </form>
    </div>
    <h2>Saved productions</h2>
    {!catalog.productions.length && <p>Your first cut will appear here. Agent-created productions open in the same editor.</p>}
    <div className="ps-library">{catalog.productions.map(s => <a key={s.id} href={"/studio/" + s.id} className="ps-panel">
      <Film /><strong>{s.name}</strong><small>Revision {s.revision} · {new Date(s.updated).toLocaleString()}</small>
    </a>)}</div>
  </>;
}

function Editor({ initial, query, catalog, reload }: { initial: Saved<Production>; query: URLSearchParams; catalog: Catalog; reload: () => void }) {
  const { toast, confirm, status } = useStudio();
  const [saved, setSaved] = useState(initial);
  const [p, setDraft] = useState<Production>(initial.value);
  const [history, remember] = useState<Production[]>([]);
  const [future, redo] = useState<Production[]>([]);
  function edit(value:Production) {
    if(p===value)return;
    remember(prev=>[...prev.slice(-19),p]);
    redo([]);
    setDraft(value);
  }
  function step(back:boolean) {
    const source=back?history:future, result=source.at(-1);
    if(!result)return;
    (back?remember:redo)(source.slice(0,-1));
    (back?redo:remember)(prev=>[...prev,p]);
    play(false);setDraft(result);seek(Math.min(time,duration(result)-.001));
  }
  const requested = Number(query.get("record"));
  const handoff = query.has("record") && query.get("revision") === String(initial.revision) && !!p.scenes[requested];
  const initialIndex = handoff ? requested : Math.max(0, initial.value.scenes.findIndex(s => s.layout === "tour" || s.layout === "spotlight"));
  const [time, seek] = useState(() => duration({ scenes: initial.value.scenes.slice(0, initialIndex) }) + Math.min(1, initial.value.scenes[initialIndex].duration / 2));
  const [playing, play] = useState(false);
  const [format, choose] = useState<Format>(query.get("format")==="tiktok"?"tiktok":"youtube");
  const [tab, show] = useState<Tool>("Scene");
  const [working, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const busy = working || recording;
  const [error, fail] = useState("");
  const [targets, setTargets] = useState<Format[]>(["youtube","tiktok"]);
  const available=(Object.keys(formats) as Format[]).filter(f=>p.scenes.every(s=>
    !Object.values(s.variants).some(v=>v?.composition) || s.variants[f]?.composition));
  const [pages, setPages] = useState(true);
  const [taskId, setTask] = useState("");
  const [revision, chooseRevision] = useState(initial.revision);
  const input = useRef<HTMLInputElement>(null);
  const jobs = usePoll(() => api<JobSearchPage>("/api/jobs?status=succeeded&limit=100"), 15000);
  const deliveries = usePoll(() => api<ExportResult[]>(root + "/exports/" + saved.id), taskId ? 1500 : 0, [saved.id, taskId]);
  const { index, start, at } = locate(p, time);
  const scene = p.scenes[index];
  const dirty = p !== saved.value;
  const comp=scene.variants[format]?.composition;
  const total = duration(p);
  const jump=(t:number)=>{play(false);seek(Math.min(total,Math.max(0,t)));};
  const current = deliveries.data?.find(d => d.id === taskId);
  useEffect(() => {
    if (current && current.state !== "rendering") setTask("");
    else if (!taskId && deliveries.data?.some(d => d.state === "rendering")) setTask(deliveries.data.find(d => d.state === "rendering")!.id);
  }, [current, deliveries.data, taskId]);
  useEffect(() => {
    if (!dirty && !recording) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, recording]);
  const change = (v: Partial<Production>) => { play(false); edit({ ...p, ...v }); };
  const patch = (v: Partial<Scene>) => {
    change({ scenes: p.scenes.map((s, i) => i === index ? { ...s, ...v } : s) });
    if (v.duration && at >= v.duration) seek(start + v.duration / 2);
  };
  function updateComposition(value:Partial<Composition>){
    patch({variants:{...scene.variants,[format]:{...scene.variants[format],composition:{...comp,...value} as Composition}}});
  }
  const tracks=comp && {c:comp,at,media:catalog,patch:updateComposition,seek:(t:number)=>jump(start+t)};
  function go(i: number, scenes = p.scenes) {
    play(false);
    seek(duration({ scenes: scenes.slice(0, i) }) + Math.min(0.8, scenes[i].duration / 2));
  }
  function arrange(scenes: Scene[], i: number) { change({ scenes }); go(i, scenes); }
  function insert(s: Scene) { arrange(p.scenes.toSpliced(index + 1, 0, s), index + 1); }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    play(false); setBusy(true); fail("");
    try { await fn(); }
    catch (e) { fail((e as Error).message); }
    finally { setBusy(false); }
  }
  async function save(copy = false, project = p, base = saved) {
    if (project === base.value && !copy) return base;
    const doc = await post<Saved<Production>>("/documents", {
      kind: "production", value: project, ...(copy ? {} : { id: base.id, revision: base.revision }),
    });
    if (copy) { navigate("/studio/" + doc.id); return doc; }
    setSaved(doc); setDraft(doc.value); chooseRevision(doc.revision);
    return doc;
  }
  async function pin(ids: { uploadId?: string; jobId?: string }) {
    const media = await post<Media>("/media", ids);
    reload();
    return media;
  }
  async function add(list: File[] | string, recording?: Scene["marks"]) {
    const imported: Media[] = [];
    if (typeof list === "string") imported.push(await pin({ jobId: list }));
    else for (const file of list) {
      const [up] = await upload([file]);
      imported.push(await pin({ uploadId: up.id }));
    }
    const source = imported.find(a => a.kind !== "audio");
    if (source && comp) {
      toast("Choose this source under Recorded shots.","info");
    } else if (source && (recording || !scene.source)) {
      const next: Partial<Scene> = { source: source.id, trim: 0 };
      const blank = !scene.source && !scene.frames.length && !scene.marks.length && !scene.masks.length;
      if (source.duration && (recording || (blank && source.kind === "video"))) {
        if (recording && blank && !p.captions.length && !Object.keys(scene.variants).length)
          next.duration = Math.min(120, Math.max(0.5, Number(source.duration.toFixed(2))));
        const moves = (recording ?? []).filter(m => m.at < (next.duration ?? scene.duration));
        try {
          const result = await post<{ marks: Scene["marks"] }>("/focus", { ...scene, ...next });
          next.marks = [...scene.marks, ...moves, ...result.marks];
        } catch {
          next.marks = [...scene.marks, ...moves];
          toast("Footage imported. Automatic focus was unavailable.", "info");
        }
        if (!scene.source && next.marks.length) {
          const fresh = { ...scene, ...next };
          const layouts = (["youtube","tiktok"] as const).filter(f =>
            !scene.variants[f]?.source && !inspectCamera(scene,f).needsReplacement);
          if (layouts.length) try {
            const plans = await post<CameraPlan[]>("/camera/plan", { scene:fresh, formats:layouts, settings:p.kit.camera,
              captions:p.burnCaptions && !!p.captions.length, analyze:false });
            next.variants=applyCamera(fresh,plans).variants;
          } catch {
            toast("Footage imported. Review the interactions in Motion and plan the camera again.", "info");
          }
        }
      }
      patch(next);
    }
    toast(imported.length + " asset(s) added to this studio.");
  }
  async function captions(project: Production) {
    const r = await post<{ cues: Production["captions"]; timing: string }>("/captions",
      { script: project.script, narration: project.narration, length: duration(project) });
    toast(r.timing === "aligned" ? "Synced to ElevenLabs timestamps." : "Estimated from the script and duration. Review timing.", "info");
    return r.cues;
  }
  async function generate(effect?: { text: string; seconds: number }) {
    const doc = await save();
    const body = { id: doc.id, revision: doc.revision, effect };
    const quote = await post<{ quote: { quoteId: string }; estimate: { totalUsd: number }; modelId: string }>("/audio", { ...body, step: "estimate" });
    const dry = status?.settings.dryRun;
    const price = dry ? "$0 dry run" : "$" + quote.estimate.totalUsd.toFixed(5);
    if (!await confirm({ title: effect ? "Generate a sound effect?" : "Generate narration?",
      body: <p>{quote.modelId} · {price} · {effect?.text ?? p.script}</p>, confirm: "Generate · " + price })) return;
    const result = await post<{ job: Job }>("/audio", { ...body, step: "submit", quoteId: quote.quote.quoteId,
      idempotencyKey: "production-" + quote.quote.quoteId });
    let job = result.job;
    for (let i = 0; i < 90 && !["succeeded","failed","canceled"].includes(job.status); i++) {
      await new Promise(r => setTimeout(r, 1000));
      job = (await api<{ job: Job }>("/api/jobs/" + job.id)).job;
    }
    if (job.status !== "succeeded") throw new Error(job.error || "Check this audio job in Library before submitting again.");
    const audio = await pin({ jobId: job.id });
    const next = structuredClone(doc.value);
    if (effect) next.scenes[index].effects.push({ at: Math.min(at, scene.duration - 0.01), asset: audio.id, gain: 1 });
    else {
      next.narration = audio.id;
      edit(next);
      next.captions = await captions(next);
    }
    await save(false, next, doc);
    toast("Audio added to the saved cut.");
  }
  return <>
    <div className="ps-header">
      <a className="btn" href="/studio" aria-label="All productions"><ArrowLeft /></a>
      <input className="ps-name" aria-label="Production name" value={p.name} maxLength={100} disabled={busy} onChange={e => change({ name: e.target.value })} />
      <span className="ps-kicker">{dirty ? "Unsaved" : "Saved"} · v{saved.revision}</span>
      <button type="button" disabled={!history.length || busy} className="btn" onClick={()=>step(true)}>Undo</button>
      <button type="button" disabled={!future.length || busy} className="btn" onClick={()=>step(false)}>Redo</button>
      <button className="btn" disabled={busy} onClick={() => run(async () => { await save(true); })}><Copy />Save copy</button>
      <button className="btn primary" disabled={busy || !dirty} onClick={() => run(async () => { await save(); toast("Production saved."); })}><Save />Save</button>
    </div>
    {query.has("record") && <p role="status">{handoff ? "Record your application window, then save the scene for the agent." : "The original capture request changed. Check the selected scene before recording."}</p>}
    {error && <p className="ps-error" role="alert">{error}</p>}
    {working && <p role="status">Working on this cut…</p>}
    <div className="ps-workspace">
      <div className="ps-edit">
        <div className="ps-actions">
          <ScreenRecorder complete={(file, moves) => run(() => add([file], moves))} error={fail} disabled={busy}
            recording={active => { play(false); setRecording(active); }} />
          <input ref={input} type="file" hidden multiple accept=".mp4,.m4v,.mov,.webm,.mkv,.png,.jpg,.jpeg,.webp,.mp3,.wav,.m4a,.aac,.ogg,.flac"
            onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ""; if (files.length) void run(() => add(files)); }} />
          <button className="btn" disabled={busy} onClick={() => input.current?.click()}><Upload />Import media</button>
          <select aria-label="Use a Library take" value="" disabled={busy} onChange={e => { const id = e.target.value; if (id) void run(() => add(id)); }}>
            <option value="">From Library…</option>
            {jobs.data?.jobs.map(j => <option key={j.id} value={j.id}>{j.label || j.id}</option>)}
          </select>
          <select aria-label="Preview format" value={format} onChange={e => choose(e.target.value as Format)}>
            {Object.entries(formats).map(([id, f]) => <option key={id} value={id}>{f.label} · {f.width} × {f.height}{available.includes(id as Format)?"":" · Unconfigured"}</option>)}
          </select>
        </div>
        <ProductionStage project={p} media={catalog.media} format={format} time={Math.min(time, total)} seek={seek} playing={playing}
          cover={(x, y, width, height) => {
            if (busy) return;
            patch({ masks: [...scene.masks, { mode: "cover", x, y, width, height, start: 0 }] });
            show("Motion");
          }}
          play={play} point={(x, y) => {
            if (busy) return;
            const v=scene.variants[format];
            const click={ kind:"click" as const, at:Math.min(at, scene.duration - 0.01), x,y,label:"" };
            if (v?.targets || (v?.source && v.source!==scene.source))
              patch({variants:{...scene.variants,[format]:{...v,targets:[...v.targets??[],click]}}});
            else patch({marks:[...scene.marks,click]});
            show("Motion");
          }} />
        {comp && <div className="ps-precision">
          <div className="ps-actions">
            <button className="btn" aria-label="Previous frame" onClick={()=>jump((Math.round(time*p.fps)-1)/p.fps)}><ArrowLeft/></button>
            <output>Frame {Math.min(Math.round(time*p.fps)+1,Math.round(total*p.fps))} / {Math.round(total*p.fps)} · {p.fps} fps</output>
            <button className="btn" aria-label="Next frame" onClick={()=>jump((Math.round(time*p.fps)+1)/p.fps)}><ArrowRight/></button>
          </div>
          <div className="ps-track" aria-label="Recorded shots">{comp.shots.map((s,i)=>
            <button key={i} aria-pressed={i===comp.shots.findLastIndex(v=>at>=v.at)} onClick={()=>jump(start+s.at)}>
              <small>{s.at.toFixed(2)}s</small><strong>{s.name}</strong>
            </button>)}</div>
          <div className="ps-ruler" aria-label="Camera moves">{comp.camera.map(([t],i)=>t<=scene.duration &&
            <i key={i} title={"Camera · "+t.toFixed(3)+"s"} style={{left:t/scene.duration*100+"%"}} />)}</div>
        </div>}
        <div className="ps-track" aria-label="Scene timeline">
          {p.scenes.map((s, i) => <button key={i} style={{ flexGrow: s.duration }} aria-pressed={index === i}
            onClick={() => go(i)}><small>{String(i + 1).padStart(2, "0")} · {s.duration.toFixed(1)}s</small><strong>{s.title || s.layout}</strong></button>)}
        </div>
        <div className="ps-actions">
          <button className="btn" disabled={busy || !index} aria-label="Move scene earlier" onClick={() => arrange(p.scenes.toSpliced(index - 1, 2, scene, p.scenes[index - 1]), index - 1)}><ArrowLeft /></button>
          <button className="btn" disabled={busy || index === p.scenes.length - 1} aria-label="Move scene later" onClick={() => arrange(p.scenes.toSpliced(index, 2, p.scenes[index + 1], scene), index + 1)}><ArrowRight /></button>
          <button className="btn" disabled={busy} onClick={() => insert(sceneSchema.parse({}))}><Plus />Scene</button>
          <button className="btn" disabled={busy} onClick={() => insert(structuredClone(scene))}><Copy />Duplicate</button>
          <button className="btn" disabled={busy || p.scenes.length === 1} aria-label="Remove scene" onClick={() => arrange(p.scenes.toSpliced(index, 1), Math.max(0, index - 1))}><Trash2 /></button>
          {catalog.components.length > 0 && <select aria-label="Insert reusable scene" value="" disabled={busy} onChange={e => {
            const component = catalog.components.find(c => c.id === e.target.value);
            if (component) insert(component.value);
          }}><option value="">Reuse scene…</option>{catalog.components.map(c => <option key={c.id} value={c.id}>{c.value.title || c.value.layout}</option>)}</select>}
        </div>
        {comp?<small>Motion uses the recording and camera for {formats[format].label}. Switch formats to edit the other cut. Preview uses proxies. Export samples the original pixels.</small>
          :scene.source ? <small>Pause, then click the footage to mark an interaction or drag over a private area to cover it.</small>
          : (scene.layout === "tour" || scene.layout === "spotlight") && <strong>Record a window or import footage for this scene.</strong>}
        <small>Record a tab, window or display for up to two minutes. Recordings upload to this studio when you stop. Only export after reviewing your masks.</small>
        {saved.revision > 1 && <div className="ps-actions">
          <select aria-label="Earlier revision" value={revision} onChange={e => chooseRevision(Number(e.target.value))}>
            {Array.from({ length: saved.revision }, (_, i) => <option key={i} value={i + 1}>Revision {i + 1}</option>)}
          </select>
          <button disabled={busy} className="btn" onClick={() => run(async () => {
            const old = await api<Saved<Production>>(root + "/documents/production/" + saved.id + "?revision=" + revision);
            edit(old.value); go(0, old.value.scenes);
          })}>Load as draft</button>
        </div>}
      </div>
      <div className="ps-panel ps-inspector">
        <div className="ps-tabs">{tools.map(t => <button key={t} aria-pressed={t === tab} onClick={() => show(t)}>{t}</button>)}</div>
        <fieldset disabled={busy} className="ps-fields">
          <legend className="ps-kicker">Scene {index + 1} / {p.scenes.length} · {at.toFixed(2)}s</legend>
          {tab === "Scene" && (tracks?<><ShotInspector key={format+index} {...tracks}/>
            <Field label="Scene name"><input value={scene.title} onChange={e=>patch({title:e.target.value})}/></Field>
            <Field label="Scene length (s)"><input type="number" min={.5} max={120} step={.001} value={scene.duration}
              onChange={e=>{const duration=e.target.valueAsNumber;if(duration>0 && duration<=120)patch({duration});}}/></Field>
            <button className="btn" onClick={()=>run(async()=>{await post("/documents",{kind:"component",value:scene});reload();toast("Motion scene saved.");})}>Save reusable scene</button>
          </>:<SceneInspector key={index} scene={scene} media={catalog.media} format={format} change={patch}
            store={() => run(async () => { await post("/documents", { kind: "component", value: scene }); reload(); toast("Scene saved for reuse."); })} />)}
          {tab==="Motion" && (comp ? comp.shots.length>0 : !!(scene.variants[format]?.source ?? scene.source)) &&
            <DirectionInspector key={"direction-"+index+format} project={p} index={index} format={format} at={at}
              run={run} seek={v=>jump(start+v)} apply={value=>{play(false);edit(value)}}/>}
          {tab==="Motion" && (comp ? comp.shots.length>0 : !!(scene.variants[format]?.source ?? scene.source)) &&
            <CameraInspector key={index+format} scene={scene} format={format} kit={p.kit.camera} change={patch}
              captions={p.burnCaptions && !!p.captions.length} run={run} seek={v=>jump(start+v)}
              remember={camera=>{change({kit:{...p.kit,camera}}); toast("Camera default set. Save the kit in Brand to reuse it.");}}/>}
          {tab === "Motion" && (tracks?<AnimationInspector key={format+index} {...tracks}/>:<>
            <button className="btn" onClick={()=>{
              const value=setupComposition(scene,format,catalog.media);
              if(value) updateComposition(value);
              else toast("Select a recording for this scene first.","info");
            }}>Create motion tracks for this format</button>
            <MotionInspector key={index+format} project={p} scene={scene} at={at} format={format} change={patch} run={run} seek={v => { play(false); seek(start + v); }} /></>)}
          {tab==="Brand" && <Field label="Import typeface"><input type="file" accept=".ttf,.otf,.woff,.woff2" onChange={e=>{
            const file=e.target.files?.[0];if(!file)return;
            void run(async()=>{const form=new FormData();form.append("file",file);
              const font=await api<{id:string}>(root+"/fonts",{form});reload();change({kit:{...p.kit,font:font.id}});
            });
          }}/></Field>}
          {tab==="Brand" && <StyleInspector kit={p.kit} catalog={catalog} change={v=>change({kit:{...p.kit,...v}})}/>}
          {tab === "Brand" && <KitInspector kit={p.kit} catalog={catalog} change={v => change({ kit: { ...p.kit, ...v } })}
            save={id => run(async () => {
              const prev = catalog.kits.find(k => k.id === id);
              const kit = await post<Saved<BrandKit>>("/documents", { kind: "kit", value: p.kit, id, revision: prev?.revision });
              reload(); toast(kit.value.name + " saved to Brand kits.");
            })} />}
          {tab==="Audio" && (p.mix?<MixInspector mix={p.mix} media={catalog.media} change={mix=>change({mix})} time={time} seek={jump}/>:<button className="btn" onClick={()=>run(async()=>{
            if(await confirm({title:"Enable a multitrack mix?",body:"The mix replaces simple audio and source sound. Add each desired audio clip to the timeline."}))
              change({mix:{clips:[],duck:.3,voiceLeveling:true,masterDb:0,ceiling:.9}});
          })}>Enable multitrack mix</button>)}
          {tab === "Audio" && <AudioInspector p={p} s={scene} at={at} media={catalog.media} change={change} patch={patch}
            generate={effect => run(() => generate(effect))} sync={() => run(async () => change({ captions: await captions(p) }))} />}
          {tab === "Export" && <>
            <h2>Export production</h2>
            <Field label="Frame rate"><select name="fps" value={p.fps} onChange={e=>change({fps:Number(e.target.value) as 30|60})}>
              <option value={30}>30 fps</option><option value={60}>60 fps</option></select></Field>
            {scene.variants[format]?.direction?.shutter != null ?
              <small>This camera uses its own shutter of {Math.round(360*scene.variants[format]!.direction!.shutter!)}°. Adjust it in Motion.</small>
              :comp && <Field label={"Motion shutter · "+Math.round(360*p.shutter)+"°"}><input type="range" min={0} max={1} step={.05}
              value={p.shutter} onChange={e=>change({shutter:e.target.valueAsNumber})}/></Field>}
            <small>Save and render {total.toFixed(2)} seconds at {p.fps} fps. Each format uses its own framing and typography.</small>
            {(Object.keys(formats) as Format[]).map(f => <label key={f} className="ps-tick"><input type="checkbox" disabled={!available.includes(f)} checked={targets.includes(f)&&available.includes(f)}
              onChange={e => setTargets(e.target.checked ? [...targets, f] : targets.filter(t => t !== f))} />
              {formats[f].label} · {formats[f].width} × {formats[f].height}</label>)}
            <label className="ps-tick"><input type="checkbox" checked={pages} onChange={e => setPages(e.target.checked)} />GitHub Pages demo</label>
            {pages && targets.length > 0 && <small>Unzip into your Pages folder for a clickable {formats[targets[0]].label} demo. Chapters use scene titles and labeled clicks.</small>}
            <button className="btn primary" disabled={!!taskId || !targets.some(f=>available.includes(f))} onClick={() => run(async () => {
              const doc = await save();
              const task = await post<ExportResult>("/export", { id: doc.id, revision: doc.revision, formats: targets.filter(f=>available.includes(f)), pages });
              setTask(task.id);
            })}><Download />Save &amp; export</button>
            {deliveries.error && <p role="alert">{deliveries.error}</p>}
            {deliveries.data?.map(task => <div key={task.id} className="ps-item">
              <strong>Revision {task.revision} · {task.state}</strong>
              {!!task.reusedScenes && <small>Reused {task.reusedScenes} rendered scene(s) across the selected formats.</small>}
              {task.state === "rendering" && <progress aria-label="Rendering" value={task.progress} max={100} />}
              {task.error && <p role="alert">{task.error}</p>}
              {task.files.map(file => <a href={file.url} download={file.name} key={file.name}><Download size={14} /> {file.name}</a>)}
            </div>)}
          </>}
        </fieldset>
      </div>
    </div>
  </>;
}
