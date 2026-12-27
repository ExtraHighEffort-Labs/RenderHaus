import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { addCue, deleteCue, mergeCue, nudgeCue, splitCue, validateCaptionCues } from "../lib/caption-editing";
import type { CaptionCue, CaptionSet } from "../../../shared/caption-contracts";
import { Button, Field, Skeleton, useStudio } from "./ui";

type Props = { slotId: string; jobId: string; duration: number | null; time: number; playing: boolean; onCues: (cues: CaptionCue[]) => void; onSeek: (time: number) => void };

export function CaptionEditor({ slotId, jobId, duration, time, playing, onCues, onSeek }: Props) {
  const { confirm, toast } = useStudio();
  const [set, setSet] = useState<CaptionSet | null>(null);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/api/slots/${encodeURIComponent(slotId)}/takes/${encodeURIComponent(jobId)}/captions`;
  useEffect(() => {
    let live = true;
    setSet(null); setError(null); onCues([]);
    api<{ captions: CaptionSet }>(url).then(({ captions }) => {
      if (live) { setSet(captions); setSaved(JSON.stringify(captions.cues)); onCues(captions.cues); }
    }).catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [url]);
  const update = (cues: CaptionCue[]) => { if (set) { setSet({ ...set, cues }); onCues(cues); } };
  const dirty = !!set && JSON.stringify(set.cues) !== saved;
  const problem = set ? validateCaptionCues(set.cues, duration) : null;
  async function save(reset = false) {
    if (reset && !await confirm({ title: "Reset captions to estimate?", body: "This replaces the saved and unsaved edits for this take.", confirm: "Reset captions", danger: true })) return;
    setBusy(true); setError(null);
    try {
      const result = await api<{ captions: CaptionSet }>(reset ? `${url}/reset` : url, reset ? { method: "POST" } : { method: "PUT", body: { cues: set?.cues } });
      setSet(result.captions); setSaved(JSON.stringify(result.captions.cues)); onCues(result.captions.cues);
      toast(reset ? "Captions reset to estimate" : "Captions saved");
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  function change(index: number, patch: Partial<CaptionCue>) {
    if (set) update(set.cues.map((cue, i) => i === index ? { ...cue, ...patch } : cue));
  }
  return <div className="caption-editor">
    {error && <p className="rough-error" role="alert">{error}</p>}
    {!set && !error && <Skeleton h={80} />}
    {set && <>
      <div className="rough-meta"><span className="badge">{set.source === "aligned" ? "Word-timed" : set.source === "estimated" ? "Estimated timing" : "Edited"}</span>{dirty && <strong>Unsaved changes</strong>}</div>
      {set.warning && <p className="rough-warning" role="note">{set.warning}</p>}
      {set.cues.map((cue, i) => <CueRow key={i} cue={cue} index={i} active={playing && time >= cue.start && time < cue.end} last={i === set.cues.length - 1}
        onChange={patch => change(i, patch)} onSeek={() => onSeek(cue.start)}
        onNudge={(edge, delta) => update(nudgeCue(set.cues, i, edge, delta))}
        onSplit={cursor => update(splitCue(set.cues, i, cursor))} onMerge={() => update(mergeCue(set.cues, i))}
        onDelete={() => update(deleteCue(set.cues, i))} onAdd={() => update(addCue(set.cues, i, duration))} />)}
      {!set.cues.length && <Button size="sm" onClick={() => update(addCue([], -1, duration))}>Add cue</Button>}
      {problem && <p className="rough-error" role="alert">{problem}</p>}
      <div className="rough-actions">
        <Button variant="primary" disabled={!dirty || !!problem || busy} onClick={() => void save()}>Save captions</Button>
        <Button disabled={busy} onClick={() => void save(true)}>Reset to estimate</Button>
      </div>
    </>}
  </div>;
}

type CueRowProps = { cue: CaptionCue; index: number; active: boolean; last: boolean; onChange: (patch: Partial<CaptionCue>) => void; onSeek: () => void; onNudge: (edge: "start" | "end", delta: number) => void; onSplit: (cursor?: number) => void; onMerge: () => void; onDelete: () => void; onAdd: () => void };
function CueRow({ cue, index, active, last, onChange, onSeek, onNudge, onSplit, onMerge, onDelete, onAdd }: CueRowProps) {
  const [cursor, setCursor] = useState<number | undefined>();
  return <div className={`caption-cue ${active ? "active" : ""}`}>
    <div className="cue-head"><Button size="sm" variant="ghost" onClick={onSeek}>Cue {index + 1} · seek</Button>{active && <span className="badge accent">Playing</span>}</div>
    <div className="cue-times">{(["start", "end"] as const).map(edge => <div className="cue-time" key={edge}>
      <Field label={`${edge === "start" ? "Start" : "End"} (seconds)`}>
        <input className="input" type="number" step="0.01" min="0" value={Number.isNaN(cue[edge]) ? "" : cue[edge]} onChange={e => onChange({ [edge]: e.target.value === "" ? NaN : Number(e.target.value) })} />
      </Field>
      <div className="rough-actions"><Button size="sm" aria-label={`Nudge cue ${index + 1} ${edge} back 0.1 seconds`} onClick={() => onNudge(edge, -0.1)}>−0.1</Button><Button size="sm" aria-label={`Nudge cue ${index + 1} ${edge} forward 0.1 seconds`} onClick={() => onNudge(edge, 0.1)}>+0.1</Button></div>
    </div>)}</div>
    <Field label={`Cue ${index + 1} text`}><textarea className="textarea" value={cue.text} onSelect={e => setCursor(e.currentTarget.selectionStart)} onChange={e => onChange({ text: e.target.value })} /></Field>
    <div className="rough-actions"><Button size="sm" onClick={() => onSplit(cursor)}>Split at cursor</Button><Button size="sm" disabled={last} onClick={onMerge}>Merge with next</Button><Button size="sm" onClick={onAdd}>Add cue after</Button><Button size="sm" variant="ghost" onClick={onDelete}>Delete cue</Button></div>
  </div>;
}
