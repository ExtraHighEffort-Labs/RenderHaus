import { useMemo, useRef, useState } from "react";
import { Check, ChevronsUpDown, FileAudio, Mic, Pause, Play, RefreshCw, Search, Upload, X } from "lucide-react";
import { api, mainOutput, usePoll, type Job, type Upload as UploadT, type Voice } from "../lib/api";
import { hue, initials, secs } from "../lib/format";
import { Button, Dialog } from "./ui";
import { AudioPlayer, useUploader } from "./media";

const shortName = (n: string) => n.split(" - ")[0];
const CATEGORY_LABEL: Record<string, string> = { cloned: "Cloned", professional: "Professional", generated: "Designed", premade: "Premade" };

export function useVoices() {
  return usePoll(() => api<{ voices: Voice[]; cachedAt: number | null }>("/api/voices"), 0);
}

function PreviewButton({ url }: { url: string | null }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [on, setOn] = useState(false);
  if (!url) return null;
  return (
    <span
      role="button"
      tabIndex={0}
      className="btn ghost sm icon"
      aria-label={on ? "Stop preview" : "Play preview"}
      onClick={(e) => {
        e.stopPropagation();
        if (on) ref.current?.pause();
        else void ref.current?.play();
      }}
    >
      <audio ref={ref} src={url} preload="none" onPlay={() => setOn(true)} onPause={() => setOn(false)} onEnded={() => setOn(false)} />
      {on ? <Pause /> : <Play />}
    </span>
  );
}

export function VoiceAvatar({ name, size = 30 }: { name: string; size?: number }) {
  return (
    <span className="avatar" style={{ background: hue(name), width: size, height: size, fontSize: size * 0.38 }}>
      {initials(shortName(name))}
    </span>
  );
}

/** Voice selector: current-voice row that opens a searchable library dialog. */
export function VoicePicker({ value, onChange, label = "Choose a voice" }: { value: string; onChange: (id: string, name: string) => void; label?: string }) {
  const voices = useVoices();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const list = voices.data?.voices ?? [];
  const current = list.find((v) => v.voice_id === value);
  const filtered = list.filter((v) => !q || `${v.name} ${v.description ?? ""} ${v.category} ${Object.values(v.labels).join(" ")}`.toLowerCase().includes(q.toLowerCase()));
  const groups = ["cloned", "professional", "generated", "premade"].map((g) => ({ g, items: filtered.filter((v) => (v.category ?? "premade") === g) })).filter((x) => x.items.length);
  return (
    <>
      <button type="button" className="voice-current" onClick={() => setOpen(true)}>
        {current ? <VoiceAvatar name={current.name} /> : <span className="avatar" style={{ background: "var(--surface-3)", color: "var(--text-3)" }}><Mic size={14} /></span>}
        <span className="grow">
          <span className="truncate strong" style={{ display: "block" }}>{current ? shortName(current.name) : value ? value : label}</span>
          <span className="xs faint truncate" style={{ display: "block" }}>
            {current ? `${CATEGORY_LABEL[current.category ?? "premade"] ?? current.category}${current.labels?.accent ? ` · ${current.labels.accent}` : ""}${current.labels?.gender ? ` · ${current.labels.gender}` : ""}` : `${list.length} voices in your ElevenLabs account`}
          </span>
        </span>
        <ChevronsUpDown size={16} className="faint" />
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Voice library"
        description="Every voice in your ElevenLabs account — premade, cloned and professional."
        wide
      >
        <div className="stack">
          <div className="row">
            <div className="input-group grow">
              <Search />
              <input className="input" autoFocus placeholder="Search by name, accent, style…" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <Button
              icon={<RefreshCw />}
              loading={refreshing}
              onClick={async () => {
                setRefreshing(true);
                try {
                  voices.setData(await api("/api/voices?refresh=1"));
                } finally {
                  setRefreshing(false);
                }
              }}
            >
              Sync
            </Button>
          </div>
          <div style={{ maxHeight: "52vh", overflowY: "auto", margin: "0 -6px" }}>
            {groups.map(({ g, items }) => (
              <div key={g} style={{ marginBottom: 8 }}>
                <div className="menu-label">{CATEGORY_LABEL[g] ?? g} · {items.length}</div>
                {items.map((v) => (
                  <button
                    key={v.voice_id}
                    type="button"
                    className={`voice-option ${v.voice_id === value ? "on" : ""}`}
                    onClick={() => (onChange(v.voice_id, v.name), setOpen(false))}
                  >
                    <VoiceAvatar name={v.name} />
                    <span className="grow">
                      <span className="strong truncate" style={{ display: "block" }}>{shortName(v.name)}</span>
                      <span className="xs faint truncate" style={{ display: "block" }}>
                        {[v.labels?.description ?? v.name.split(" - ")[1], v.labels?.accent, v.labels?.age, v.labels?.gender].filter(Boolean).join(" · ") || v.description || "—"}
                      </span>
                    </span>
                    <PreviewButton url={v.preview_url} />
                    {v.voice_id === value && <Check size={16} style={{ color: "var(--accent-text)" }} />}
                  </button>
                ))}
              </div>
            ))}
            {!groups.length && <div className="empty"><p>No voices match “{q}”.</p></div>}
          </div>
        </div>
      </Dialog>
    </>
  );
}

export type AudioChoice = { jobId?: string; path?: string; label: string; url?: string } | null;

/** Attach a voiceover to a video job: pick a take from the Voice studio, or upload a file. */
export function VoiceTakePicker({ value, onChange }: { value: AudioChoice; onChange: (v: AudioChoice) => void }) {
  const takes = usePoll(() => api<{ jobs: Job[] }>("/api/jobs?provider=elevenlabs&limit=60").then((r) => r.jobs), 5000);
  const [open, setOpen] = useState(false);
  const { busy, take } = useUploader((u: UploadT[]) => (onChange({ path: u[0].path, label: u[0].name, url: u[0].url }), setOpen(false)));
  const fileRef = useRef<HTMLInputElement>(null);
  const options = useMemo(
    () =>
      (takes.data ?? [])
        .filter((j) => j.verdict !== "killed" && j.status !== "failed" && j.status !== "canceled")
        .sort((a, b) => Number(b.verdict === "kept") - Number(a.verdict === "kept") || b.created_at - a.created_at),
    [takes.data],
  );
  const selected = value?.jobId ? options.find((o) => o.id === value.jobId) : null;
  const selUrl = (selected && mainOutput(selected)?.url) ?? value?.url;
  return (
    <div className="stack sm">
      {value ? (
        <div className="file-row">
          <div className="ficon"><FileAudio /></div>
          <div className="grow">
            <div className="truncate small strong">{selected ? selected.params?.text ?? selected.label : value.label}</div>
            <div className="xs faint">
              {selected ? `${(selected.params?.voiceName ?? "Voice").split(" - ")[0]} · ${mainOutput(selected)?.durationS ? secs(mainOutput(selected)!.durationS) : "generating…"}` : "Uploaded file"}
            </div>
          </div>
          <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>Change</Button>
          <Button variant="ghost" size="sm" icon={<X />} tip="Remove voice" onClick={() => onChange(null)} />
        </div>
      ) : (
        <button type="button" className="tile compact" onClick={() => setOpen(true)}>
          <Mic />
          <span className="tile-title">Add a voiceover</span>
          <span className="tile-hint">Lip sync and timing follow the voice</span>
        </button>
      )}
      {selUrl && <AudioPlayer src={selUrl} seed={value?.jobId ?? value?.label ?? "v"} compact />}
      <Dialog open={open} onClose={() => setOpen(false)} title="Choose a voiceover" description="Takes from the Voice studio. Kept takes are listed first." wide>
        <div className="stack">
          <div style={{ maxHeight: "50vh", overflowY: "auto" }} className="stack sm">
            {options.map((j) => {
              const out = mainOutput(j);
              return (
                <div key={j.id} className="history-item">
                  <div className="row between">
                    <span className="row">
                      <VoiceAvatar name={j.params?.voiceName ?? "V"} size={24} />
                      <span className="small strong">{(j.params?.voiceName ?? "Voice").split(" - ")[0]}</span>
                      {j.verdict === "kept" && <span className="badge solid">Kept</span>}
                      {j.status !== "succeeded" && <span className="badge accent live"><span className="dot" />Generating</span>}
                    </span>
                    <Button size="sm" variant={value?.jobId === j.id ? "primary" : "default"} onClick={() => (onChange({ jobId: j.id, label: j.label ?? j.id, url: out?.url }), setOpen(false))}>
                      {value?.jobId === j.id ? "Selected" : "Use"}
                    </Button>
                  </div>
                  <div className="small clamp-2">{j.params?.text ?? j.label}</div>
                  {out && <AudioPlayer src={out.url} seed={j.id} compact />}
                </div>
              );
            })}
            {!options.length && <div className="empty"><p>No voice takes yet. Create one in the Voice studio, or upload a file.</p></div>}
          </div>
          <div className="row between">
            <span className="xs faint">MP3 or WAV, 2–15 seconds.</span>
            <Button icon={<Upload />} loading={busy} onClick={() => fileRef.current?.click()}>Upload audio</Button>
            <input ref={fileRef} type="file" hidden accept="audio/mpeg,audio/wav,.mp3,.wav" onChange={(e) => (void take(e.target.files), (e.target.value = ""))} />
          </div>
        </div>
      </Dialog>
    </div>
  );
}
