import { useEffect, useState } from "react";
import { CalendarDays, Clapperboard, Plus, Tv } from "lucide-react";
import { api, usePoll, type EpisodeSummary, type ShowDto, type ShowFormat } from "../lib/api";
import { usd } from "../lib/format";
import { navigate } from "../lib/router";
import { Button, Chips, Dialog, Empty, Field, PageHead, Progress, Skeleton, useStudio } from "../components/ui";

const SHOW_FORMAT_LABELS: Record<ShowFormat, string> = {
  cinema: "Cinema / Narrative",
  ad: "Commercial / Ad",
  music_video: "Music Video",
  news: "Newsroom",
  general: "General Studio",
};

export function NewShowDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (show: ShowDto) => void }) {
  const { toast } = useStudio();
  const [name, setName] = useState("");
  const [format, setFormat] = useState<ShowFormat>("cinema");
  const [description, setDescription] = useState("");
  const [requireCitations, setRequireCitations] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setName("");
      setFormat("cinema");
      setDescription("");
      setRequireCitations(false);
    }
  }, [open]);

  const onFormatChange = (next: ShowFormat) => {
    setFormat(next);
    setRequireCitations(next === "news");
  };

  const create = async () => {
    if (!name.trim()) {
      toast("Enter a show or project name", "error");
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ show: ShowDto }>("/api/shows", {
        body: {
          name: name.trim(),
          format,
          description: description.trim(),
          require_citations: requireCitations,
        },
      });
      toast(`Show "${r.show.name}" created`);
      onCreated(r.show);
      onClose();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New show / production container"
      description="Group episodes by format — short films, ad campaigns, music videos, or source-verified news shows."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={create} loading={busy}>Create show</Button>
        </>
      }
    >
      <form className="stack" onSubmit={(e) => (e.preventDefault(), void create())}>
        <Field label="Show or project name">
          <input className="input" autoFocus placeholder="Neon Rain · Short Film" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Format">
          <select className="select" value={format} onChange={(e) => onFormatChange(e.target.value as ShowFormat)}>
            {(Object.keys(SHOW_FORMAT_LABELS) as ShowFormat[]).map((f) => (
              <option key={f} value={f}>{SHOW_FORMAT_LABELS[f]}</option>
            ))}
          </select>
        </Field>
        <Field label="Description" optional>
          <input className="input" placeholder="Visual tone, aspect target, or campaign brief" value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <label className="row small" style={{ gap: 8, cursor: "pointer" }}>
          <input type="checkbox" checked={requireCitations} onChange={(e) => setRequireCitations(e.target.checked)} />
          <span>Require source citations on every slot (recommended for Newsroom shows)</span>
        </label>
      </form>
    </Dialog>
  );
}

export function NewEpisodeDialog({
  open,
  onClose,
  shows = [],
  defaultShowId = "",
}: {
  open: boolean;
  onClose: () => void;
  shows?: ShowDto[];
  defaultShowId?: string;
}) {
  const { toast } = useStudio();
  const today = new Date().toISOString().slice(0, 10);
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(today);
  const [slots, setSlots] = useState(6);
  const [showId, setShowId] = useState(defaultShowId);
  const [requireCitations, setRequireCitations] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTitle("");
      setDate(today);
      setSlots(6);
      setShowId(defaultShowId);
      const selectedShow = shows.find((s) => s.id === defaultShowId);
      setRequireCitations(selectedShow ? selectedShow.require_citations : true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultShowId]);

  const onShowChange = (nextId: string) => {
    setShowId(nextId);
    const found = shows.find((s) => s.id === nextId);
    if (found) setRequireCitations(found.require_citations);
  };

  const selectedShow = shows.find((s) => s.id === showId);
  const placeholderTitle = selectedShow ? `${selectedShow.name} · Ep 1` : `Studio Cut · ${date}`;

  const create = async () => {
    setBusy(true);
    try {
      const r = await api<{ episode: { id: string } }>("/api/episodes", {
        body: {
          title: title.trim() || placeholderTitle,
          air_date: date,
          slots,
          show_id: showId || null,
          require_citations: requireCitations,
        },
      });
      onClose();
      navigate(`/episodes/${r.episode.id}`);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New episode / sequence"
      description="An episode is an ordered timeline of shots or story slots — produce voice & video takes, trim, and export a finished cut."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={create} loading={busy}>Create episode</Button>
        </>
      }
    >
      <form className="stack" onSubmit={(e) => (e.preventDefault(), void create())}>
        {shows.length > 0 && (
          <Field label="Show / project" optional>
            <select className="select" value={showId} onChange={(e) => onShowChange(e.target.value)}>
              <option value="">Standalone episode</option>
              {shows.map((s) => (
                <option key={s.id} value={s.id}>{s.name} ({SHOW_FORMAT_LABELS[s.format]})</option>
              ))}
            </select>
          </Field>
        )}
        <Field label="Title">
          <input className="input" autoFocus placeholder={placeholderTitle} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <div className="grid cols-2">
          <Field label="Release / air date">
            <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Scene / story slots" hint="You can add or remove slots later.">
            <input className="input num" type="number" min={1} max={24} value={slots} onChange={(e) => setSlots(Math.max(1, Math.min(24, Number(e.target.value) || 1)))} />
          </Field>
        </div>
        <label className="row small" style={{ gap: 8, cursor: "pointer" }}>
          <input type="checkbox" checked={requireCitations} onChange={(e) => setRequireCitations(e.target.checked)} />
          <span>Require newsroom source citations before producing slots</span>
        </label>
      </form>
    </Dialog>
  );
}

export function Episodes({ startNew }: { startNew?: boolean }) {
  const shows = usePoll(() => api<{ shows: ShowDto[] }>("/api/shows").then((r) => r.shows), 10000);
  const [selectedShowId, setSelectedShowId] = useState<string>("");
  const eps = usePoll(
    () => api<{ episodes: EpisodeSummary[] }>(selectedShowId ? `/api/episodes?showId=${encodeURIComponent(selectedShowId)}` : "/api/episodes").then((r) => r.episodes),
    8000,
    [selectedShowId],
  );
  const [open, setOpen] = useState(!!startNew);
  const [openShow, setOpenShow] = useState(false);

  const showList = shows.data ?? [];

  return (
    <>
      <PageHead
        title="Shows & Episodes"
        sub="Organize narrative films, ad campaigns, music videos, or source-verified news shows into multi-shot episodes."
        actions={
          <div className="row" style={{ gap: 8 }}>
            <Button icon={<Clapperboard />} onClick={() => setOpenShow(true)}>New show</Button>
            <Button variant="primary" icon={<Plus />} onClick={() => setOpen(true)}>New episode</Button>
          </div>
        }
      />

      {showList.length > 0 && (
        <div className="row wrap between" style={{ marginBottom: 16, gap: 8 }}>
          <Chips
            value={selectedShowId}
            onChange={setSelectedShowId}
            options={[
              { value: "", label: "All shows" },
              ...showList.map((s) => ({
                value: s.id,
                label: `${s.name} · ${SHOW_FORMAT_LABELS[s.format]}`,
              })),
            ]}
          />
        </div>
      )}

      {eps.loading && !eps.data ? (
        <div className="grid cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} h={150} r={14} />)}</div>
      ) : !eps.data?.length ? (
        <div className="card">
          <Empty
            icon={<Tv />}
            title={selectedShowId ? "No episodes in this show yet" : "No episodes yet"}
            action={<Button variant="primary" icon={<Plus />} onClick={() => setOpen(true)}>Create an episode</Button>}
          >
            Create a cinema, ad, music video, or newsroom show — or jump straight into a multi-shot episode.
          </Empty>
        </div>
      ) : (
        <div className="grid cols-3">
          {eps.data.map((e) => {
            const parentShow = e.show_id ? showList.find((s) => s.id === e.show_id) : null;
            return (
              <a key={e.id} href={`/episodes/${e.id}`} className="card interactive" onClick={(ev) => (ev.preventDefault(), navigate(`/episodes/${e.id}`))}>
                <div className="card-head">
                  <div className="grow">
                    <h3 className="card-title truncate">{e.title}</h3>
                    <div className="xs faint row wrap" style={{ gap: 6, marginTop: 4 }}>
                      <span className="row" style={{ gap: 4 }}><CalendarDays size={12} /> {e.air_date ?? "No air date"}</span>
                      {parentShow && <span className="badge outline">{parentShow.name}</span>}
                      {e.require_citations === false && <span className="badge outline">Cinema mode</span>}
                    </div>
                  </div>
                  <span className={`badge ${e.progress.kept === e.progress.total ? "success" : ""}`}>{e.progress.kept}/{e.progress.total} kept</span>
                </div>
                <div className="card-body stack sm">
                  <Progress value={e.progress.pct} tone={e.progress.pct === 1 ? "ok" : undefined} />
                  <div className="row wrap xs muted">
                    {Object.entries(e.progress.byState).map(([k, v]) => (
                      <span key={k} className="badge">{v} {k}</span>
                    ))}
                    <span className="grow" />
                    <span className="num">{usd(e.spent_usd)}</span>
                  </div>
                </div>
              </a>
            );
          })}
        </div>
      )}
      <NewEpisodeDialog open={open} onClose={() => setOpen(false)} shows={showList} defaultShowId={selectedShowId} />
      <NewShowDialog
        open={openShow}
        onClose={() => setOpenShow(false)}
        onCreated={(s) => {
          void shows.refresh();
          setSelectedShowId(s.id);
        }}
      />
    </>
  );
}
