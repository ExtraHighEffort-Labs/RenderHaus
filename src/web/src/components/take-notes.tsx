import { useEffect, useState } from "react";
import { api, type TakeNotes } from "../lib/api";
import { Button } from "./ui";

const QUICK_TAGS = ["good delivery", "face drift", "lip sync off", "camera wrong", "audio issue"];

type NotesProps = { jobId: string; initialNotes?: TakeNotes; onSaved?: (notes: TakeNotes) => void };

export function TakeNotesEditor({ jobId, initialNotes, onSaved }: NotesProps) {
  const [notes, setNotes] = useState<TakeNotes | null>(initialNotes ?? null);
  const [tag, setTag] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setNotes(initialNotes ?? null);
    setError(null);
    // The detail/list response already contains notes; only fetch for older callers.
    if (!initialNotes) {
      api<TakeNotes>(`/api/jobs/${encodeURIComponent(jobId)}/notes`).then(
        (value) => { if (alive) setNotes(value); },
        (e) => { if (alive) setError(e.message); },
      );
    }
    return () => { alive = false; };
  }, [jobId]);

  const toggle = (value: string) => setNotes((current) => current && ({
    ...current,
    tags: current.tags.includes(value) ? current.tags.filter((t) => t !== value) : [...current.tags, value],
  }));
  const save = async () => {
    if (!notes || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await api<TakeNotes>(`/api/jobs/${encodeURIComponent(jobId)}/notes`, { method: "POST", body: notes });
      setNotes(saved);
      onSaved?.(saved);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack sm">
      {error && <div className="field-error" role="alert">{error}</div>}
      {notes && <>
        <label className="xs">Note
          <textarea className="input" maxLength={280} value={notes.note} onChange={(e) => setNotes({ ...notes, note: e.target.value })} />
        </label>
        <div className="row wrap" style={{ gap: 4 }}>
          {QUICK_TAGS.map((value) => <label className="xs" key={value}>
            <input type="checkbox" checked={notes.tags.includes(value)} onChange={() => toggle(value)} /> {value}
          </label>)}
        </div>
        <div className="row wrap" style={{ gap: 4 }}>
          {notes.tags.filter((value) => !QUICK_TAGS.includes(value)).map((value) =>
            <button type="button" key={value} onClick={() => toggle(value)} aria-label={`Remove ${value}`}>{value} ×</button>,
          )}
        </div>
        <div className="row">
          <input className="input" maxLength={40} aria-label="Custom tag" value={tag} onChange={(e) => setTag(e.target.value)} />
          <Button size="sm" disabled={!tag.trim()} onClick={() => {
            if (!notes.tags.includes(tag.trim())) toggle(tag.trim());
            setTag("");
          }}>Add tag</Button>
        </div>
        <Button size="sm" loading={busy} onClick={() => void save()}>Save notes</Button>
      </>}
    </div>
  );
}

export function TakeNotesDetails(props: NotesProps) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="xs">Review notes</summary>
      {open && <TakeNotesEditor {...props} />}
    </details>
  );
}
