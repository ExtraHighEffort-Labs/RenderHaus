import { useEffect, useRef, useState } from "react";
import { api, ApiError, mainOutput, upload, type Episode } from "../lib/api";
import { roughCutNextStep } from "../lib/rough-cut-next-step";
import type { RoughCutOptions, RoughCutPlan, RoughCutStatus, ShowPackage, ShowPart, TakeTrim } from "../../../shared/rough-cut-contracts";
import type { CaptionCue } from "../../../shared/caption-contracts";
import { CaptionEditor } from "./caption-editor";
import { NextStepHint } from "./next-step-hint";
import { Button, Chips, Field, Seg, Switch } from "./ui";
import "./rough-cut.css";

type HistoryItem = { id: string; createdAt: string; options: RoughCutOptions; duration: number; canvas: { width: number; height: number; fps: number }; videoUrl: string; manifestUrl: string; captionUrls: { name: string; url: string }[] };
const initialOptions: RoughCutOptions = { missing: "block", aspect: "majority", mode: "fit", size: "source", slateSeconds: 2, burnCaptions: false, levelAudio: true, sourceCredits: false, creditPosition: "top", intro: false, outro: false, music: false, duckMusic: true };
const SHOW_PARTS: { part: ShowPart; label: string; accept: string }[] = [
  { part: "intro", label: "Intro", accept: "video/*" },
  { part: "outro", label: "Outro", accept: "video/*" },
  { part: "music", label: "Music bed", accept: "audio/*" },
];

export function RoughCutPanel({ episode }: { episode: Episode }) {
  const episodeId = episode.id;
  const [options, setOptions] = useState(initialOptions);
  const [show, setShow] = useState<ShowPackage | null>(null);
  useEffect(() => {
    // Turn each part on when the show has one; the switches can still turn them off.
    api<{ showPackage: ShowPackage }>("/api/show-package").then(r => {
      setShow(r.showPackage);
      setOptions(o => ({ ...o, intro: !!r.showPackage.intro, outro: !!r.showPackage.outro, music: !!r.showPackage.music }));
    }).catch(e => setError(e.message));
  }, []);
  function showChanged(part: ShowPart, next: ShowPackage) {
    setShow(next);
    setOptions(o => ({ ...o, [part]: !!next[part] }));
  }
  const [plan, setPlan] = useState<RoughCutPlan | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [cues, setCues] = useState<CaptionCue[]>([]);
  const [index, setIndex] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [playbackStarted, setPlaybackStarted] = useState(false);
  const [task, setTask] = useState<RoughCutStatus | null>(null);
  const [started, setStarted] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [burnUnavailable, setBurnUnavailable] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [switchingVoiceJobId, setSwitchingVoiceJobId] = useState<string | null>(null);
  const player = useRef<HTMLVideoElement>(null);
  const base = `/api/episodes/${encodeURIComponent(episodeId)}`;
  const refreshPlan = () => api<{ plan: RoughCutPlan }>(`${base}/rough-cut/plan`).then(r => setPlan(r.plan)).catch(e => setError(e.message));
  const refreshHistory = () => api<{ exports: HistoryItem[] }>(`${base}/rough-cuts`).then(r => setHistory(r.exports)).catch(e => setError(e.message));
  useEffect(() => { setPlan(null); setIndex(0); void refreshPlan(); void refreshHistory(); }, [episodeId]);
  useEffect(() => {
    if (task?.state !== "rendering") return;
    let live = true;
    const poll = async () => {
      try {
        const result = await api<{ task: RoughCutStatus }>(`${base}/rough-cut/${encodeURIComponent(task.id)}`);
        if (!live) return;
        setTask(result.task);
        if (result.task.state === "complete") void refreshHistory();
      } catch (e) {
        if (!live) return;
        if (e instanceof ApiError && e.status === 404) {
          setTask(null); setError("The render was interrupted, possibly by a server restart. History has been refreshed."); void refreshHistory();
        } else setError(`Could not refresh render status: ${(e as Error).message}`);
      }
    };
    const timer = window.setInterval(() => { setElapsed(Math.floor((Date.now() - started) / 1000)); void poll(); }, 1500);
    return () => { live = false; clearInterval(timer); };
  }, [episodeId, task?.id, task?.state, started]);
  const slots = plan?.slots ?? [];
  const slot = slots[index];
  const episodeSlot = episode.slots.find(s => s.id === slot?.slotId);
  const take = episodeSlot?.takes.find(t => t.id === slot?.jobId);
  const duration = slot?.durationS ?? (take ? mainOutput(take)?.durationS ?? null : null);
  useEffect(() => {
    if (playing && slot?.url) void player.current?.play().catch(() => setPlaying(false));
  }, [playing, index, slot?.url]);
  function advance() {
    const next = slots.findIndex((s, i) => i > index && (s.url || options.missing === "slate"));
    if (next < 0) { setPlaying(false); setPlaybackStarted(false); } else { setIndex(next); setTime(0); }
  }
  useEffect(() => {
    if (!playing || !slot || slot.url || options.missing !== "slate") return;
    const timer = window.setTimeout(advance, options.slateSeconds * 1000);
    return () => clearTimeout(timer);
  }, [playing, index, options.missing, options.slateSeconds]);
  const playHint = roughCutNextStep(plan, { ...options, burnCaptions: false }, false, false);
  const renderHint = roughCutNextStep(plan, options, task?.state === "rendering" || submitting, burnUnavailable);
  function hintAction(action: string) {
    if (action === "skip" || action === "slate") setOptions(o => ({ ...o, missing: action }));
    if (action === "disable-burn") setOptions(o => ({ ...o, burnCaptions: false }));
  }
  function playThrough() {
    if (playbackStarted) { setPlaying(true); return; }
    const first = slots.findIndex(s => s.url || options.missing === "slate");
    if (first >= 0) { setIndex(first); if (first === index && player.current) player.current.currentTime = 0; setPlaybackStarted(true); setPlaying(true); }
  }
  async function useFrozenVoice(jobId: string) {
    setError(null);
    setSwitchingVoiceJobId(jobId);
    try {
      await api(`/api/jobs/${encodeURIComponent(jobId)}/delivery`, { method: "POST", body: { soundtrack: "voice" } });
      await refreshPlan();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSwitchingVoiceJobId(null);
    }
  }
  async function render() {
    setError(null); setSubmitting(true);
    try {
      const result = await api<{ task: RoughCutStatus }>(`${base}/rough-cut`, { method: "POST", body: options });
      setTask(result.task); setStarted(Date.now()); setElapsed(0);
    } catch (e) {
      const message = (e as Error).message;
      if (message.includes("Burn-in unavailable")) setBurnUnavailable(true);
      setError(message);
    } finally { setSubmitting(false); }
  }
  return <section className="rough-cut" aria-labelledby="rough-title">
    <header><h3 id="rough-title">Rough cut</h3><p className="rough-sub">Preview your episode, trim takes, adjust captions, and render a local video.</p></header>
    <section className="rough-section" aria-labelledby="rough-preview-title">
      <div className="rough-section-head"><div><h4 id="rough-preview-title">1. Preview & trim</h4><p className="rough-sub">Play current deliverables in slot order and set non-destructive In/Out points.</p></div><Button size="sm" onClick={() => void refreshPlan()}>Refresh takes</Button></div>
      <div className="rough-slots" aria-label="Jump to slot">{slots.map((s, i) => {
        const detail = episode.slots.find(item => item.id === s.slotId);
        const job = detail?.takes.find(t => t.id === s.jobId);
        const rawLen = s.durationS ?? (job ? mainOutput(job)?.durationS : null);
        const trimmedLen = s.trim ? Math.max(0, s.trim.outS - s.trim.inS) : null;
        const state = s.url ? (s.trim ? "Trimmed" : "Kept") : options.missing === "skip" ? "Skipped" : options.missing === "slate" ? "Slate" : "Missing";
        return <button type="button" className={`rough-slot ${i === index ? "selected" : ""}`} key={s.slotId} aria-pressed={i === index} onClick={() => { setPlaying(false); setPlaybackStarted(false); player.current?.pause(); setIndex(i); setTime(0); }}>
          <strong>Slot {s.position}</strong><span>{detail?.preset?.name ?? "No character"}</span><span>{trimmedLen != null ? `${trimmedLen.toFixed(1)}s (trimmed)` : rawLen != null ? `${rawLen.toFixed(1)}s` : s.url ? "Duration unknown" : options.missing === "slate" ? `${options.slateSeconds}s` : "—"}</span><span className="badge">{state}</span>
        </button>;
      })}</div>
      {slot && (slot.url ? <div className="rough-video"><video ref={player} key={slot.url} controls onPlay={() => setPlaying(true)} onPause={e => { if (!e.currentTarget.ended) setPlaying(false); }} onTimeUpdate={e => setTime(e.currentTarget.currentTime)} onEnded={advance} src={slot.url} /><div className="caption-overlay">{cues.find(c => time >= c.start && time < c.end)?.text}</div></div> : <div className="rough-slate">Slot {slot.position} · {options.missing === "slate" ? "Slate" : slot.reason ?? "No usable take"}</div>)}
      {slot?.jobId && slot.url && <TakeTrimControls key={`${slot.slotId}:${slot.jobId}`} slotId={slot.slotId} jobId={slot.jobId} duration={duration} trim={slot.trim ?? null} playhead={time} onSaved={() => void refreshPlan()} onError={setError} />}
      <div className="rough-actions"><Button variant="primary" disabled={!!playHint} aria-describedby={playHint ? "rough-play-hint" : undefined} onClick={playing ? () => { player.current?.pause(); setPlaying(false); } : playThrough}>{playing ? "Pause" : "Play through"}</Button></div>
      <NextStepHint id="rough-play-hint" step={playHint} onAction={hintAction} />
      <SilentSlotsWarning silentSlots={slots.filter(s => s.silent)} busyJobId={switchingVoiceJobId} onUseVoice={useFrozenVoice} />
    </section>
    <section className="rough-section" aria-labelledby="rough-caption-title"><h4 id="rough-caption-title">2. Captions {slot ? `· Slot ${slot.position}` : ""}</h4>
      {slot?.jobId ? <CaptionEditor key={slot.jobId} slotId={slot.slotId} jobId={slot.jobId} duration={duration} time={time} playing={playing} onCues={setCues} onSeek={t => { if (player.current) { player.current.currentTime = t; setTime(t); } }} /> : <p className="rough-sub">Select a kept take to edit its captions.</p>}
    </section>
    <section className="rough-section" aria-labelledby="rough-render-title"><h4 id="rough-render-title">3. Render</h4>
      <RenderOptions options={options} setOptions={setOptions} />
      <ShowPackageControls show={show} options={options} setOptions={setOptions} onChange={showChanged} onError={setError} />
      <div className="rough-actions"><Button variant="primary" disabled={!!renderHint} aria-describedby={renderHint ? "rough-render-hint" : undefined} onClick={() => void render()}>Render rough cut</Button></div>
      <NextStepHint id="rough-render-hint" step={renderHint} onAction={hintAction} />
      <div aria-live="polite" className="rough-status">
        {task?.state === "rendering" && <><p>Rendering locally · {elapsed}s elapsed</p><div className="rough-progress" role="progressbar" aria-label="Rendering rough cut"><i /></div></>}
        {task?.state === "failed" && <div><p className="rough-error">Render failed: {task.error}</p><Button size="sm" disabled={!!renderHint} onClick={() => void render()}>Retry</Button></div>}
        {task?.state === "complete" && <p>Render complete. Your downloads are in history below.</p>}
        {error && <p className="rough-error">{error}</p>}
      </div>
      <History items={history} />
    </section>
  </section>;
}

function TakeTrimControls({ slotId, jobId, duration, trim, playhead, onSaved, onError }: { slotId: string; jobId: string; duration: number | null; trim: TakeTrim | null; playhead: number; onSaved: () => void; onError: (msg: string | null) => void }) {
  const maxS = duration ?? trim?.outS ?? 5;
  const [inS, setInS] = useState<string>(String(trim?.inS ?? 0));
  const [outS, setOutS] = useState<string>(String(trim?.outS ?? Number(maxS.toFixed(2))));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setInS(String(trim?.inS ?? 0));
    setOutS(String(trim?.outS ?? Number(maxS.toFixed(2))));
  }, [trim?.inS, trim?.outS, maxS]);

  const url = `/api/slots/${encodeURIComponent(slotId)}/takes/${encodeURIComponent(jobId)}/trim`;
  async function save() {
    setSaving(true); onError(null);
    try {
      await api(url, { method: "PUT", body: { inS: Number(inS), outS: Number(outS) } });
      onSaved();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  async function reset() {
    setSaving(true); onError(null);
    try {
      await api(url, { method: "DELETE" });
      onSaved();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return <div className="rough-trim" aria-label="Trim kept take">
    <Field label="Trim in (s)"><input className="input" type="number" min="0" max={maxS} step="0.1" value={inS} onChange={e => setInS(e.target.value)} /></Field>
    <Button size="sm" disabled={saving} onClick={() => setInS(playhead.toFixed(2))}>Set In</Button>
    <Field label="Trim out (s)"><input className="input" type="number" min="0.5" max={maxS} step="0.1" value={outS} onChange={e => setOutS(e.target.value)} /></Field>
    <Button size="sm" disabled={saving} onClick={() => setOutS(playhead.toFixed(2))}>Set Out</Button>
    <Button size="sm" variant="primary" loading={saving} onClick={() => void save()}>Save trim</Button>
    {trim && <Button size="sm" variant="ghost" disabled={saving} onClick={() => void reset()}>Reset trim</Button>}
    {duration != null && <span className="rough-sub" style={{ margin: "0 0 6px" }}>Clip: {duration.toFixed(2)}s</span>}
  </div>;
}

function RenderOptions({ options, setOptions }: { options: RoughCutOptions; setOptions: React.Dispatch<React.SetStateAction<RoughCutOptions>> }) {
  return <div className="rough-options">
    <div><span className="rough-label">Missing slots</span><Seg value={options.missing} options={[{ value: "block", label: "Block" }, { value: "skip", label: "Skip" }, { value: "slate", label: "Slate" }]} onChange={missing => setOptions(o => ({ ...o, missing }))} /></div>
    {options.missing === "slate" && <Field label="Slate seconds"><input className="input" type="number" min="1" max="5" step="0.5" value={Number.isNaN(options.slateSeconds) ? "" : options.slateSeconds} onChange={e => setOptions(o => ({ ...o, slateSeconds: e.target.value === "" ? NaN : Number(e.target.value) }))} /></Field>}
    <div><span className="rough-label">Canvas aspect</span><Chips value={options.aspect} options={[{ value: "majority", label: "Majority" }, { value: "9:16", label: "9:16" }, { value: "16:9", label: "16:9" }, { value: "1:1", label: "1:1" }]} onChange={aspect => setOptions(o => ({ ...o, aspect }))} /></div>
    <div><span className="rough-label">Scale</span><Seg value={options.mode} options={[{ value: "fit", label: "Fit" }, { value: "fill", label: "Fill" }]} onChange={mode => setOptions(o => ({ ...o, mode }))} /></div>
    <div><span className="rough-label">Size</span><Seg value={options.size} options={[{ value: "source", label: "Source" }, { value: "720p", label: "720p" }]} onChange={size => setOptions(o => ({ ...o, size }))} /></div>
    <div className="rough-switch"><Switch label="Burn captions into video" on={options.burnCaptions} onChange={burnCaptions => setOptions(o => ({ ...o, burnCaptions }))} /><span>Burn captions into video</span></div>
    <div className="rough-switch"><Switch label="Level the sound" on={options.levelAudio} onChange={levelAudio => setOptions(o => ({ ...o, levelAudio }))} /><span>Level the sound so slots match in volume</span></div>
    <div className="rough-switch"><Switch label="Show source credits" on={options.sourceCredits} onChange={sourceCredits => setOptions(o => ({ ...o, sourceCredits }))} /><span>Show each slot's source on screen for 4 seconds</span></div>
    {options.sourceCredits && <div><span className="rough-label">Credit position</span><Seg value={options.creditPosition} options={[{ value: "top", label: "Top" }, { value: "bottom", label: "Bottom" }]} onChange={creditPosition => setOptions(o => ({ ...o, creditPosition }))} /></div>}
    {options.music && <div className="rough-switch"><Switch label="Duck music under speech" on={options.duckMusic !== false} onChange={duckMusic => setOptions(o => ({ ...o, duckMusic }))} /><span>Duck music automatically under speech</span></div>}
  </div>;
}

type TakeCandidate = { id: string; label: string | null; kind: string; created_at: number };

function ShowPackageControls({ show, options, setOptions, onChange, onError }: { show: ShowPackage | null; options: RoughCutOptions; setOptions: React.Dispatch<React.SetStateAction<RoughCutOptions>>; onChange: (part: ShowPart, next: ShowPackage) => void; onError: (message: string | null) => void }) {
  const [busy, setBusy] = useState<ShowPart | null>(null);
  const [pickingPart, setPickingPart] = useState<ShowPart | null>(null);
  const [candidates, setCandidates] = useState<TakeCandidate[]>([]);
  const inputs = useRef<Partial<Record<ShowPart, HTMLInputElement | null>>>({});

  async function openTakePicker(part: ShowPart) {
    if (pickingPart === part) { setPickingPart(null); return; }
    setPickingPart(part);
    try {
      const r = await api<{ jobs: TakeCandidate[] }>("/api/jobs?provider=minimax&status=succeeded&limit=25");
      setCandidates(r.jobs);
    } catch (e) {
      onError((e as Error).message);
    }
  }

  async function change(part: ShowPart, file: File | null) {
    setBusy(part); onError(null);
    try {
      const path = file ? (await upload([file]))[0].path : null;
      const result = await api<{ showPackage: ShowPackage }>(`/api/show-package/${part}`, path ? { method: "PUT", body: { path } } : { method: "DELETE" });
      onChange(part, result.showPackage);
      setPickingPart(null);
    } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  }

  async function chooseTake(part: ShowPart, jobId: string) {
    if (!jobId) return;
    setBusy(part); onError(null);
    try {
      const result = await api<{ showPackage: ShowPackage }>(`/api/show-package/${part}`, { method: "PUT", body: { jobId } });
      onChange(part, result.showPackage);
      setPickingPart(null);
    } catch (e) { onError((e as Error).message); } finally { setBusy(null); }
  }

  return <div className="rough-show" aria-label="Intro, outro and music">
    <span className="rough-label">Intro, outro and music · shared by every episode</span>
    {SHOW_PARTS.map(({ part, label, accept }) => {
      const item = show?.[part] ?? null;
      return <div key={part} style={{ display: "grid", gap: 6 }}>
        <div className="rough-show-row">
          <Switch label={`Add ${label.toLowerCase()}`} on={!!item && options[part]} onChange={on => setOptions(o => ({ ...o, [part]: on && !!item }))} />
          <span className="rough-show-name"><strong>{label}</strong> {item ? `${item.name} · ${item.durationS.toFixed(1)}s` : "Not set"}</span>
          <input ref={el => { inputs.current[part] = el; }} type="file" accept={accept} hidden onChange={e => { const file = e.target.files?.[0] ?? null; e.target.value = ""; if (file) void change(part, file); }} />
          <Button size="sm" loading={busy === part} disabled={!!busy} onClick={() => inputs.current[part]?.click()}>{item ? "Replace file" : "Choose file"}</Button>
          {part !== "music" && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void openTakePicker(part)}>{pickingPart === part ? "Close" : "Pick take"}</Button>}
          {item && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void change(part, null)}>Remove</Button>}
        </div>
        {pickingPart === part && (
          <div className="rough-show-row" style={{ paddingLeft: 44 }}>
            <select className="input" style={{ maxWidth: 340 }} defaultValue="" onChange={e => void chooseTake(part, e.target.value)}>
              <option value="" disabled>{candidates.length ? "Select a finished video take…" : "No finished video takes yet"}</option>
              {candidates.map(c => <option key={c.id} value={c.id}>{c.label ? `${c.label} (${c.id})` : c.id}</option>)}
            </select>
          </div>
        )}
      </div>;
    })}
  </div>;
}

/** Kept takes with no audible sound play as silent slots; offer a 1-click switch to frozen voice. */
function SilentSlotsWarning({ silentSlots, busyJobId, onUseVoice }: { silentSlots: RoughCutPlan["slots"]; busyJobId: string | null; onUseVoice: (jobId: string) => Promise<void> }) {
  if (!silentSlots.length) return null;
  const positions = silentSlots.map(s => s.position);
  const list = positions.length === 1 ? `Slot ${positions[0]} has` : `Slots ${positions.slice(0, -1).join(", ")} and ${positions.at(-1)} have`;
  return <div className="rough-warning">
    <span>{list} no audible sound. Switch {positions.length === 1 ? "it" : "them"} to the verified frozen voiceover ($0 local mux) before rendering:</span>
    <div className="rough-actions">
      {silentSlots.filter(s => !!s.jobId).map(s => (
        <Button key={s.slotId} size="sm" loading={busyJobId === s.jobId} disabled={!!busyJobId} onClick={() => void onUseVoice(s.jobId!)}>
          Slot {s.position}: Use frozen voice
        </Button>
      ))}
    </div>
  </div>;
}

function History({ items }: { items: HistoryItem[] }) {
  return <div className="rough-history"><h5>Render history</h5>{!items.length && <p className="rough-sub">No completed rough cuts yet.</p>}{items.map(item => <article className="rough-history-item" key={item.id}>
    <strong>{new Date(item.createdAt).toLocaleString()}</strong><p className="rough-sub">{item.duration?.toFixed(1)}s · {item.canvas.width}×{item.canvas.height} @ {Number(item.canvas.fps.toFixed(2))} fps</p>
    <p className="rough-sub">{item.options.missing} missing · {item.options.aspect} · {item.options.mode} · {item.options.size}{item.options.burnCaptions ? " · captions burned in" : ""}{item.options.levelAudio ? " · sound levelled" : ""}{item.options.sourceCredits ? ` · source credits${item.options.creditPosition === "bottom" ? " (bottom)" : ""}` : ""}{item.options.intro ? " · intro" : ""}{item.options.outro ? " · outro" : ""}{item.options.music ? ` · music${item.options.duckMusic === false ? "" : " (ducked)"}` : ""}</p>
    <div className="rough-downloads"><a href={item.videoUrl} download>Download video</a><a href={item.manifestUrl} download>Manifest</a>{item.captionUrls.map(file => <a key={file.name} href={file.url} download>{file.name.replace(/^episode\./, "Episode ").replace(/^slot-(\d+)\./, "Slot $1 ").replace(/(srt|vtt)$/i, (format) => format.toUpperCase())}</a>)}</div>
  </article>)}</div>;
}
