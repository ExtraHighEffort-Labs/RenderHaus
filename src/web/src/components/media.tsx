import { TAKE_ACTION_PRICE_TITLE, takeActionEstimateLabel } from "../lib/take-action-label";
import { reviewCostLabel } from "../lib/library-cost";
import { TakeProvenance } from "./take-provenance";
import { TakeNotesEditor } from "./take-notes";
import { navigate } from "../lib/router";
import { unknownOutcomeRerollHint } from "../lib/library-next-step";
import { NextStepHint } from "./next-step-hint";
import { pollFreshnessLabel } from "../lib/poll-freshness";
import { CastLooksSummary } from "./cast-looks-summary";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Ban, Clapperboard, Copy, Download, Ellipsis, FileAudio, FileVideo, LoaderCircle, Pause, Play, RotateCcw, Sparkles, Star, Trash2, Upload, X } from "lucide-react";
import { api, isActive, mainOutput, posterOutput, upload, usePoll, type CostEstimate, type Job, type JobEvent, type Upload as UploadT } from "../lib/api";
import { ago, bytes, KIND_LABEL, MODE_LABEL, secs, STATUS, usd } from "../lib/format";
import { Button, Drawer, Empty, Popover, StatusBadge, useReady, useStudio } from "./ui";
import { DeliveryControls } from "./delivery-controls";
import { resolvePrimaryOutput } from "../lib/output-selection";
import { fetchRecentJobs } from "../lib/recent-jobs";
import { runTakeAction, type ActionLedger, type ActionQuote, type TakeActionKind } from "../lib/take-action-flow";

// Uncertain paid actions keep their operation key even if the drawer/card unmounts; success or a
// definite rejection removes it. The map is per browser session only (never persisted).
const pendingTakeActionKeys = new Map<string, string>();

// A ready file can still lack confirmed usage. Keep its request-priced display visibly
// provisional; actual_usd alone is not evidence that the amount was settled.
function takeCostLabel(job: Job, precision = 2): string {
  return reviewCostLabel(job, precision);
}

// ---------------------------------------------------------------- uploads

export function useUploader(onFiles: (u: UploadT[]) => void) {
  const { toast } = useStudio();
  const [busy, setBusy] = useState(false);
  const take = async (files: FileList | File[] | null) => {
    if (!files || !files.length) return;
    setBusy(true);
    try {
      onFiles(await upload([...files]));
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return { busy, take };
}

/** Dashed drop tile. Click or drop files. */
export function DropTile({ accept, multiple, icon, title, hint, onFiles, compact, square, disabled, describedBy, className = "" }: { disabled?: boolean; describedBy?: string; accept: string; multiple?: boolean; icon?: ReactNode; title: string; hint?: string; onFiles: (u: UploadT[]) => void; compact?: boolean; square?: boolean; className?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const { busy, take } = useUploader(onFiles);
  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      aria-describedby={describedBy}
      className={`tile ${over ? "over" : ""} ${compact ? "compact" : ""} ${square ? "square" : ""} ${className}`}
      onClick={() => !disabled && ref.current?.click()}
      onKeyDown={(e) => !disabled && (e.key === "Enter" || e.key === " ") && ref.current?.click()}
      onDragOver={(e) => (e.preventDefault(), setOver(true))}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => (e.preventDefault(), setOver(false), !disabled && void take(e.dataTransfer.files))}
    >
      <input ref={ref} type="file" hidden accept={accept} multiple={multiple} onChange={(e) => (void take(e.target.files), (e.target.value = ""))} />
      {busy ? <LoaderCircle className="spin" /> : icon ?? <Upload />}
      <span className="tile-title">{busy ? "Uploading…" : title}</span>
      {hint && !busy && <span className="tile-hint">{hint}</span>}
    </div>
  );
}

export function ThumbGrid({ items, onRemove, numbered = true, add }: { items: { url: string; name?: string }[]; onRemove?: (i: number) => void; numbered?: boolean; add?: ReactNode }) {
  return (
    <div className="thumb-grid">
      {items.map((it, i) => (
        <div className="thumb" key={it.url + i} title={it.name}>
          <img src={it.url} alt={it.name ?? `Image ${i + 1}`} />
          {numbered && <span className="idx">{i + 1}</span>}
          {onRemove && (
            <button className="rm" type="button" onClick={() => onRemove(i)} aria-label="Remove">
              <X />
            </button>
          )}
        </div>
      ))}
      {add}
    </div>
  );
}

export function FileRow({ icon, name, meta, onRemove }: { icon: ReactNode; name: string; meta?: string; onRemove?: () => void }) {
  return (
    <div className="file-row">
      <div className="ficon">{icon}</div>
      <div className="grow">
        <div className="truncate small strong">{name}</div>
        {meta && <div className="xs faint">{meta}</div>}
      </div>
      {onRemove && <Button variant="ghost" size="sm" icon={<X />} tip="Remove" onClick={onRemove} />}
    </div>
  );
}

// ---------------------------------------------------------------- take actions

async function fetchTakeQuote(kind: TakeActionKind, id: string): Promise<ActionQuote> {
  const path = kind === "reroll" ? `/api/estimate/reroll/${encodeURIComponent(id)}` : `/api/estimate/upscale/${encodeURIComponent(id)}`;
  const r = await api<{ estimate: CostEstimate; quote: { quoteId: string }; note?: string | null; warnings?: string[] }>(path);
  return { quoteId: r.quote.quoteId, totalUsd: r.estimate.totalUsd, estimate: r.estimate, note: r.note ?? null, warnings: r.warnings };
}

export function useTakeActions(job: Job, onChange: () => void) {
  const { toast, confirm } = useStudio();
  const [busy, setBusy] = useState<string | null>(null);
  // One operation key per logical action; retained across uncertain retries/stale reviews and
  // retired after an accepted response. Lives for this card/drawer instance only.
  const ledgerRef = useRef<ActionLedger>({ key: null, kind: null, jobId: null });

  const run = async (key: string, fn: () => Promise<unknown>, msg?: string) => {
    setBusy(key);
    try {
      await fn();
      if (msg) toast(msg);
      onChange();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(null);
    }
  };

  const submit = (kind: TakeActionKind, id: string, args: { quoteId: string; idempotencyKey: string }) =>
    api(`/api/jobs/${encodeURIComponent(id)}/${kind === "reroll" ? "reroll" : "upscale"}`, { body: args });

  const paidAction = async (kind: TakeActionKind) => {
    const warning = kind === "reroll" ? unknownOutcomeRerollHint(job.error) : null;
    if (warning) {
      const proceed = await confirm({
        title: "Original request outcome unknown",
        body: <div className="stack sm"><span>{warning.reason}</span>
          <a href="/settings/budget">Open Budget & rates</a>
        </div>,
        confirm: "Continue to quote",
      });
      if (!proceed) return;
    }
    setBusy(kind);
    try {
      const result = await runTakeAction(
        {
          fetchQuote: fetchTakeQuote,
          submit,
          confirm: (req) =>
            confirm({
              title: req.kind === "upscale" ? "Upgrade to 2K" : "Generate this take again?",
              body: (
                <div className="stack sm">
                  {req.stale && (
                    <span className="small" style={{ color: "var(--warning)" }}>
                      The price changed from {usd(req.previousUsd)} to {usd(req.quote.totalUsd)}. Review the fresh quote again — nothing was submitted.
                    </span>
                  )}
                  <span>
                    {req.kind === "upscale"
                      ? "MiniMax-H3 re-renders this 768p take at 2K at the current rate. The original inputs are billed again."
                      : "Same frozen inputs and settings, new take at the current rate."}
                  </span>
                  <div className="cost-breakdown num">
                    {req.quote.estimate.lines.map((l, i) => (
                      <div key={i}>
                        {l.label}: {l.qty}
                        {l.unit} × ${l.rate} = {usd(l.usd)}
                      </div>
                    ))}
                  </div>
                  <strong>Estimated total: {usd(req.quote.totalUsd)}</strong>
                  {req.quote.note && <span className="xs faint">{req.quote.note}</span>}
                  {req.quote.warnings?.map((w) => <span key={w} className="xs faint">{w}</span>)}
                </div>
              ),
              confirm: `${req.kind === "upscale" ? "Upgrade" : "Reroll"} · estimated ${usd(req.quote.totalUsd)}`,
            }),
          mintKey: () => crypto.randomUUID(),
          pendingKeys: pendingTakeActionKeys,
        },
        ledgerRef.current,
        kind,
        job.id,
      );
      if (result.status === "submitted") {
        toast(kind === "upscale" ? "2K render started" : "New take queued");
        onChange();
      } else if (result.status === "error") {
        toast(result.message, "error");
      }
    } finally {
      setBusy(null);
    }
  };

  return {
    busy,
    keep: () => run("keep", () => api(`/api/jobs/${job.id}/verdict`, { body: { verdict: "kept" } }), "Take kept"),
    kill: () => run("kill", () => api(`/api/jobs/${job.id}/verdict`, { body: { verdict: "killed" } }), "Take killed"),
    clear: () => run("clear", () => api(`/api/jobs/${job.id}/verdict`, { body: { verdict: null } }), "Verdict cleared"),
    cancel: () => run("cancel", () => api(`/api/jobs/${job.id}/cancel`, { body: {} }), "Canceled"),
    reroll: () => paidAction("reroll"),
    upscale: () => paidAction("upscale"),
  };
}

export const canUpscale = (j: Job, all: Job[]) =>
  j.status === "succeeded" && j.provider === "minimax" && j.kind !== "h3_upscale" && j.params?.resolution === "768P" && j.verdict !== "killed" &&
  !all.some((x) => x.parent_id === j.id && x.kind === "h3_upscale" && x.status !== "failed" && x.status !== "canceled");

// ---------------------------------------------------------------- cards

function TakeMenu({ job, all, actions }: { job: Job; all: Job[]; actions: ReturnType<typeof useTakeActions> }) {
  const ready = useReady();
  const { openTake } = useStudio();
  const out = mainOutput(job);
  return (
    <Popover
      align="right"
      up
      trigger={(_, toggle) => <Button size="sm" icon={<Ellipsis />} tip="More" onClick={toggle} />}
    >
      {(close) => (
        <>
          <button className="menu-item" onClick={() => (close(), openTake(job.id))}>
            <Clapperboard /> Details
          </button>
          {canUpscale(job, all) && (
            <button title={TAKE_ACTION_PRICE_TITLE} className="menu-item" disabled={!ready} onClick={() => (close(), void actions.upscale())}>
              <Sparkles /> Upgrade to 2K…
            </button>
          )}
          {(job.status === "succeeded" || job.status === "failed") && (
            <button title={TAKE_ACTION_PRICE_TITLE} className="menu-item" disabled={!ready} onClick={() => (close(), void actions.reroll())}>
              <RotateCcw /> Reroll…
            </button>
          )}
          {out && (
            <a className="menu-item" href={out.url} download={out.name} onClick={close}>
              <Download /> Download
            </a>
          )}
          {job.verdict && (
            <button className="menu-item" onClick={() => (close(), void actions.clear())}>
              <X /> Clear verdict
            </button>
          )}
        </>
      )}
    </Popover>
  );
}

/** Keep / Kill are toggles: pressing the active one again clears the verdict. */
export function VerdictButtons({ job, actions, size = "sm" }: { job: Job; actions: ReturnType<typeof useTakeActions>; size?: "sm" | "md" }) {
  if (job.status !== "succeeded") return null;
  const kept = job.verdict === "kept";
  const killed = job.verdict === "killed";
  return (
    <>
      <Button
        size={size}
        className={kept ? "toggle-on" : ""}
        icon={<Star fill={kept ? "currentColor" : "none"} />}
        loading={actions.busy === "keep" || (kept && actions.busy === "clear")}
        onClick={kept ? actions.clear : actions.keep}
        tip={kept ? "Click to un-keep" : "Keep this take"}
      >
        <span className="lbl">{kept ? "Kept" : "Keep"}</span>
      </Button>
      <Button
        size={size}
        variant={killed ? "default" : "ghost"}
        className={killed ? "toggle-off" : ""}
        icon={<Ban />}
        loading={actions.busy === "kill" || (killed && actions.busy === "clear")}
        onClick={killed ? actions.clear : actions.kill}
        tip={killed ? "Click to restore" : "Kill this take"}
      >
        <span className="lbl">{killed ? "Killed" : "Kill"}</span>
      </Button>
    </>
  );
}

export function VideoTake({ job, all, onChange, landscape }: { job: Job; all: Job[]; onChange: () => void; landscape?: boolean }) {
  const { openTake } = useStudio();
  // Delivery responses update this local copy immediately (player + download), then the
  // parent refresh reconciles with the shared polling state. Historical main stays intact.
  const [current, setCurrent] = useState(job);
  useEffect(() => setCurrent(job), [job]);
  const actions = useTakeActions(current, onChange);
  const primary = resolvePrimaryOutput(current);
  const out = primary.output;
  const poster = posterOutput(current);
  const vref = useRef<HTMLVideoElement>(null);
  const segs: any[] = current.params?.segments ?? [];
  const live = isActive(current);
  const meta = [
    current.kind === "h3_upscale"
      ? "2K"
      : typeof current.params?.resolution === "string" && current.params.resolution
        ? current.params.resolution
        : current.provider !== "minimax"
          ? String(current.params?.model ?? current.provider)
          : "768p",
    out?.durationS ? secs(out.durationS) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const deliveryEligible =
    current.provider === "minimax" &&
    current.status === "succeeded" &&
    ["h3_generate", "h3_recast", "h3_upscale"].includes(current.kind) &&
    !!current.delivery &&
    (current.delivery.variants.length > 0 || !!current.delivery.selectedId || current.delivery.availability.h3.available || current.delivery.availability.voice.available);
  return (
    <article className={`take ${current.verdict === "kept" || current.verdict === "killed" ? current.verdict : ""}`} data-job={current.id}>
      <div
        className={`take-media ${landscape ? "landscape" : ""}`}
        onClick={() => openTake(current.id)}
        onMouseEnter={() => vref.current?.play().catch(() => {})}
        onMouseLeave={() => {
          if (vref.current) (vref.current.pause(), (vref.current.currentTime = 0));
        }}
      >
        {out ? (
          out.kind === "image" || current.kind === "img_generate" ? (
            <>
              <img src={out.url} alt={current.label ?? ""} style={{ width: "100%", height: "100%", objectFit: "cover" }} loading="lazy" />
              <div className="shade" />
            </>
          ) : (
            <>
              <video ref={vref} src={out.url} poster={poster?.url} muted loop playsInline preload="none" />
              <div className="shade" />
              <div className="take-play">
                <span>
                  <Play />
                </span>
              </div>
            </>
          )
        ) : (
          <div className="placeholder">
            {current.status === "failed" || primary.missingSelected ? <Ban /> : <LoaderCircle className={live ? "spin" : ""} />}
            <span>
              {primary.missingSelected ? "Delivery variant unavailable" : STATUS[current.status]?.label ?? current.status}
              {segs.length > 1 && live ? ` · ${segs.filter((s) => s.status === "succeeded").length}/${segs.length} parts` : ""}
            </span>
            {live && <div className="render-progress" />}
          </div>
        )}
        <div className="take-badges">
          {current.verdict || !out ? <StatusBadge job={current} /> : <span />}
          {meta && out && <span className="badge num">{meta}</span>}
        </div>
      </div>
      <div className="take-body">
        <div className="take-title clamp-2" title={current.label ?? ""}>
          {current.label ?? current.id}
        </div>
        <div className="take-meta num">
          <span className="truncate">
            {KIND_LABEL[current.kind]}
            {current.source === "mcp" ? " · Claude Code" : ""} · {ago(current.created_at)}
          </span>
          <span title={current.actual?.basis ?? "Estimate"}>{takeCostLabel(current)}</span>
        </div>
        {current.kind === "h3_recast" && <CastLooksSummary castLooks={current.castLooks} />}
        {primary.missingSelected && <div className="field-error clamp-2">{primary.reason}</div>}
        {current.error && <div className="field-error clamp-2">{current.error}</div>}
        <div className="take-actions">
          {current.status === "succeeded" ? (
            <VerdictButtons job={current} actions={actions} />
          ) : current.status === "waiting" || current.status === "queued" ? (
            <Button size="sm" variant="ghost" onClick={actions.cancel} loading={actions.busy === "cancel"}>
              Cancel
            </Button>
          ) : (
            <span className="grow" />
          )}
          <TakeMenu job={current} all={all} actions={actions} />
        </div>
        {deliveryEligible && (
          <details className="take-delivery">
            <summary className="xs faint">Local delivery (no charge)</summary>
            <DeliveryControls
              jobId={current.id}
              job={current}
              onJobUpdated={(next) => {
                setCurrent(next);
                onChange();
              }}
            />
          </details>
        )}
      </div>
    </article>
  );
}

/** Deterministic pseudo-waveform (visual only) seeded from the job id. */
function bars(seed: string, n = 48): number[] {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const r = ((h >>> 0) % 1000) / 1000;
    const env = Math.sin((i / n) * Math.PI) * 0.6 + 0.4;
    out.push(Math.max(0.12, Math.min(1, r * env + 0.1)));
  }
  return out;
}

export function AudioPlayer({ src, seed, compact }: { src: string; seed: string; compact?: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [p, setP] = useState(0);
  const b = useMemo(() => bars(seed, compact ? 36 : 48), [seed, compact]);
  return (
    <div className="audio-row">
      <audio
        ref={ref}
        src={src}
        preload="none"
        onTimeUpdate={(e) => setP(e.currentTarget.currentTime / (e.currentTarget.duration || 1))}
        onEnded={() => (setPlaying(false), setP(0))}
        onPause={() => setPlaying(false)}
        onPlay={() => setPlaying(true)}
      />
      <button className={`play-btn ${compact ? "sm" : ""}`} type="button" aria-label={playing ? "Pause" : "Play"} onClick={() => (playing ? ref.current?.pause() : ref.current?.play())}>
        {playing ? <Pause /> : <Play style={{ marginLeft: 2 }} />}
      </button>
      <div
        className="wave"
        onClick={(e) => {
          const a = ref.current;
          if (!a) return;
          const r = e.currentTarget.getBoundingClientRect();
          const frac = (e.clientX - r.left) / r.width;
          if (a.duration) a.currentTime = frac * a.duration;
          else void a.play();
        }}
      >
        {b.map((v, i) => (
          <i key={i} className={i / b.length < p ? "on" : ""} style={{ height: `${v * 100}%` }} />
        ))}
      </div>
    </div>
  );
}

export function AudioTake({ job, all, onChange, extra }: { job: Job; all: Job[]; onChange: () => void; extra?: ReactNode }) {
  const actions = useTakeActions(job, onChange);
  const out = mainOutput(job);
  return (
    <article className={`take ${job.verdict === "kept" || job.verdict === "killed" ? job.verdict : ""}`} data-job={job.id}>
      <div className="audio-take">
        <div className="row between">
          <StatusBadge job={job} />
          <span className="xs faint">
            {job.source === "mcp" ? "Claude Code · " : ""}
            {ago(job.created_at)}
          </span>
        </div>
        <div className="take-title clamp-2">{job.params?.text ?? job.label}</div>
        {out ? <AudioPlayer src={out.url} seed={job.id} /> : <div className="render-progress" style={{ width: "100%", background: "var(--surface-3)" }} />}
        <div className="take-meta num">
          <span className="truncate">
            {(job.params?.voiceName ?? "Voice").split(" - ")[0]} · {out?.durationS ? secs(out.durationS) : `${job.params?.characters ?? 0} chars`}
          </span>
          <span title={job.actual?.basis ?? "Estimate"}>{takeCostLabel(job, 4)}</span>
        </div>
        {job.error && <div className="field-error clamp-2">{job.error}</div>}
        <div className="take-actions">
          {job.status === "succeeded" ? <VerdictButtons job={job} actions={actions} /> : <span className="grow" />}
          {extra}
          <TakeMenu job={job} all={all} actions={actions} />
        </div>
      </div>
    </article>
  );
}

export function TakeGrid({ jobs, all, onChange, empty, dense }: { jobs: Job[]; all?: Job[]; onChange: () => void; empty?: ReactNode; dense?: boolean }) {
  if (!jobs.length) return <>{empty}</>;
  return (
    <div className={`takes ${dense ? "dense" : ""}`}>
      {jobs.map((j) =>
        j.provider === "elevenlabs" ? <AudioTake key={j.id} job={j} all={all ?? jobs} onChange={onChange} /> : <VideoTake key={j.id} job={j} all={all ?? jobs} onChange={onChange} />,
      )}
    </div>
  );
}

// ---------------------------------------------------------------- detail drawer

function relUrl(p: string, dataDir: string | null | undefined): string | null {
  const norm = (s: string) => s.replace(/\\/g, "/");
  const a = norm(p);
  if (!dataDir) {
    if (/^(assets|uploads|presets|jobs|exports)\//i.test(a) && !a.includes("..")) {
      return "/files/" + a.split("/").map(encodeURIComponent).join("/");
    }
    return null;
  }
  const d = norm(dataDir).replace(/\/$/, "");
  return a.toLowerCase().startsWith(d.toLowerCase() + "/") ? "/files/" + a.slice(d.length + 1).split("/").map(encodeURIComponent).join("/") : null;
}

export function TakeDrawer({ jobId, onClose, onChange }: { jobId: string | null; onClose: () => void; onChange: () => void }) {
  const { status, toast } = useStudio();
  const d = usePoll(() => (jobId ? api<{ job: Job; events: JobEvent[] }>(`/api/jobs/${jobId}`) : Promise.resolve(null)), 3000, [jobId]);
  const all = usePoll(() => fetchRecentJobs({}, 300), 0, [jobId]);
  // Retained poll data can belong to the previously opened take.
  const job = d.data?.job.id === jobId ? d.data.job : undefined;
  const refresh = () => (d.refresh(), all.refresh(), onChange());
  const actions = useTakeActions(job ?? ({ id: "" } as Job), refresh);
  const [estimates, setEstimates] = useState<{ id: string; reroll: number | null; upscale: number | null } | null>(null);
  useEffect(() => {
    if (!jobId) { setEstimates(null); return; }
    let active = true;
    setEstimates(null);
    // A free quote per action on opening; confirmation always fetches a fresh quote.
    void Promise.all(["reroll", "upscale"].map((kind) =>
      fetchTakeQuote(kind as TakeActionKind, jobId).then((quote) => quote.totalUsd).catch(() => null),
    )).then(([reroll, upscale]) => { if (active) setEstimates({ id: jobId, reroll, upscale }); });
    return () => { active = false; };
  }, [jobId]);
  if (!jobId) return null;
  const primary = job ? resolvePrimaryOutput(job) : null;
  const out = primary?.output ?? undefined;
  const p = job?.params ?? {};
  const refs: string[] = [...(p.firstFrame ? [p.firstFrame] : []), ...(p.lastFrame ? [p.lastFrame] : []), ...(p.referenceImages ?? [])];
  return (
    <Drawer
      open
      onClose={onClose}
      title={
        job ? (
          <span className="strong truncate">{job.label || KIND_LABEL[job.kind]}</span>
        ) : (
          "Loading…"
        )
      }
      footer={
        job && (
          <>
            {job.status === "succeeded" && <VerdictButtons job={job} actions={actions} size="md" />}
            {all.data && canUpscale(job, all.data) && (
              <div className="stack sm">
                <Button title={TAKE_ACTION_PRICE_TITLE} icon={<Sparkles />} onClick={actions.upscale} loading={actions.busy === "upscale"}>
                  Upgrade to 2K…
                </Button>
                <span className="xs faint">{estimates?.id === jobId ? takeActionEstimateLabel(estimates.upscale, "upscale") : "Loading estimate…"}</span>
              </div>
            )}
            {job.kind !== "img_generate" && (job.status === "succeeded" || job.status === "failed") && (
              <div className="stack sm">
                <NextStepHint id="drawer-reroll-warning" step={unknownOutcomeRerollHint(job.error)} onAction={() => { onClose(); navigate("/settings/budget"); }} />
                <Button title={TAKE_ACTION_PRICE_TITLE} variant="ghost" icon={<RotateCcw />} aria-describedby={unknownOutcomeRerollHint(job.error) ? "drawer-reroll-warning" : undefined} onClick={actions.reroll}>
                  Reroll…
                </Button>
                <span className="xs faint">{estimates?.id === jobId ? takeActionEstimateLabel(estimates.reroll, "reroll") : "Loading estimate…"}</span>
              </div>
            )}
            {(job.status === "waiting" || job.status === "queued") && (
              <Button variant="danger" icon={<Trash2 />} onClick={actions.cancel}>
                Cancel
              </Button>
            )}
            <span className="grow" />
            {out && (
              <a className="btn ghost icon" href={out.url} download={out.name} data-tip="Download" aria-label="Download">
                <Download />
              </a>
            )}
          </>
        )
      }
    >
      {pollFreshnessLabel(d.freshness) && <div className="xs faint" role="status">{pollFreshnessLabel(d.freshness)?.replace(/ Retry$/, "")} {d.freshness.failures >= 3 && <button onClick={() => void d.refresh()}>Retry</button>}</div>}
      {!job ? (
        <div className="skeleton" style={{ height: 320 }} />
      ) : (
        <>
          {job.provider === "elevenlabs" ? (
            <div className="card pad">{out ? <AudioPlayer src={out.url} seed={job.id} /> : <div className="muted">{STATUS[job.status]?.label}</div>}</div>
          ) : job.kind === "img_generate" || out?.kind === "image" ? (
            job.outputs.length > 0 ? (
              <div className={`grid ${job.outputs.length > 1 ? "cols-2" : ""}`} style={{ gap: 8 }}>
                {job.outputs.map((imgOut, idx) => (
                  <img
                    key={idx}
                    src={imgOut.url}
                    alt={imgOut.name}
                    style={{ width: "100%", maxHeight: "52vh", objectFit: "contain", borderRadius: 12, background: "var(--surface-2)" }}
                  />
                ))}
              </div>
            ) : (
              <div className="card" style={{ aspectRatio: "16/10", display: "grid", placeItems: "center" }}>
                <Empty icon={isActive(job) ? <LoaderCircle className="spin" /> : <Ban />} title={STATUS[job.status]?.label ?? job.status}>
                  {isActive(job) ? "Rendering keyframe image…" : job.error ?? undefined}
                </Empty>
              </div>
            )
          ) : out ? (
            <video src={out.url} poster={posterOutput(job)?.url} controls playsInline style={{ width: "100%", maxHeight: "52vh", borderRadius: 12, background: "#000" }} />
          ) : (
            <div className="card" style={{ aspectRatio: "16/10", display: "grid", placeItems: "center" }}>
              <Empty icon={isActive(job) ? <LoaderCircle className="spin" /> : <Ban />} title={STATUS[job.status]?.label ?? job.status}>
                {isActive(job) ? "MiniMax-H3 is rendering this take. It usually takes 3–6 minutes." : job.error ?? undefined}
              </Empty>
            </div>
          )}

          <div className="stack sm">
            <div className="strong" style={{ fontSize: 15 }}>{job.label}</div>
            <CastLooksSummary castLooks={job.castLooks} />
            {primary?.missingSelected && <div className="notice danger"><Ban /><div className="grow small">{primary.reason}</div></div>}
            {job.error && <div className="notice danger"><Ban /><div className="grow small">{job.error}</div></div>}
          </div>

          <div className="card">
            <dl style={{ margin: 0, padding: "4px 16px" }}>
              {[
                ["Type", `${KIND_LABEL[job.kind]}${p.mode ? ` · ${MODE_LABEL[p.mode] ?? p.mode}` : ""}`],
                job.provider === "minimax" ? ["Output", `${job.kind === "h3_upscale" ? "2K" : p.resolution ?? ""}${p.ratio && p.ratio !== "adaptive" ? ` · ${p.ratio}` : ""}${out?.durationS ? ` · ${secs(out.durationS)}` : ""}${out ? ` · ${bytes(out.bytes)}` : ""}`] : ["Voice", `${p.voiceName ?? p.voiceId} · ${p.modelId}`],
                job.provider === "elevenlabs" ? ["Script", `${p.characters} characters`] : null,
                ["Started from", job.source === "mcp" ? "Claude Code (MCP)" : "Dashboard"],
                ["Created", new Date(job.created_at).toLocaleString()],
              ]
                .filter(Boolean)
                .map((r) => (
                  <div className="kv" key={(r as string[])[0]}>
                    <dt>{(r as string[])[0]}</dt>
                    <dd>{(r as string[])[1]}</dd>
                  </div>
                ))}
            </dl>
          </div>

          <div className="card pad stack sm">
            <div className="row between">
              <span className="strong">Cost</span>
              <span className="num strong">{takeCostLabel(job, (job.actual_usd ?? job.estimate_usd) < 0.1 ? 4 : 2)}</span>
            </div>
            <div className="cost-breakdown num">
              {(job.actual && takeCostLabel(job) !== "Unknown" && !takeCostLabel(job).startsWith("est ") ? job.actual : job.estimate).lines.map((l, i) => (
                <div key={i} className="row between">
                  <span className="truncate">{l.label}</span>
                  <span>
                    {l.qty}
                    {l.unit} · {usd(l.usd, l.usd < 0.1 ? 4 : 2)}
                  </span>
                </div>
              ))}
            </div>
            <div className="xs faint">{job.actual && takeCostLabel(job) !== "Unknown" && !takeCostLabel(job).startsWith("est ") ? job.actual.basis : job.estimate_usd > 0 ? `Estimate before submit · ${usd(job.estimate_usd)}` : "Cost unknown"}</div>
          </div>

          {(p.finalPrompt || p.prompt) && (
            <div className="stack sm">
              <div className="row between">
                <span className="panel-title">Prompt sent</span>
                <Button size="sm" variant="ghost" icon={<Copy />} onClick={() => void navigator.clipboard.writeText(p.finalPrompt ?? p.prompt).then(() => toast("Prompt copied"))}>
                  Copy
                </Button>
              </div>
              <div className="card pad small muted" style={{ whiteSpace: "pre-wrap" }}>{p.finalPrompt ?? p.prompt}</div>
            </div>
          )}

          {(refs.length > 0 || p.sourceVideo || p.audioPath) && (
            <div className="stack sm">
              <span className="panel-title">Inputs</span>
              {refs.length > 0 && (
                <ThumbGrid items={refs.map((r) => ({ url: relUrl(r, status?.dataDir) ?? "", name: r.split(/[\\/]/).pop() })).filter((x) => x.url)} />
              )}
              {p.sourceVideo && <FileRow icon={<FileVideo />} name={p.sourceVideo.split(/[\\/]/).pop()} meta={`Source clip · ${p.segments?.length ?? 1} part${(p.segments?.length ?? 1) > 1 ? "s" : ""}`} />}
              {p.audioPath && <FileRow icon={<FileAudio />} name={p.audioPath.split(/[\\/]/).pop()} meta={`Voice reference · soundtrack: ${p.soundtrack}`} />}
            </div>
          )}

          {p.segments?.length > 1 && (
            <div className="stack sm">
              <span className="panel-title">Parts</span>
              {p.segments.map((s: any) => (
                <div key={s.index} className="row between small">
                  <span>
                    Part {s.index + 1} · {s.start}s–{s.end}s
                  </span>
                  <span className="faint mono">{s.taskId ?? "—"}</span>
                  <span className="badge">{s.status}</span>
                </div>
              ))}
            </div>
          )}

          <TakeProvenance job={job} />
          {job.provider === "minimax" && all.data && !canUpscale(job, all.data) && <div className="xs faint">Upgrade to 2K unavailable: a finished, non-killed 768P base take with no existing active or finished 2K child is required. The server checks the frozen inputs before admission.</div>}
          <div className="stack sm"><span className="panel-title">Review notes</span><TakeNotesEditor key={job.id} jobId={job.id} initialNotes={job.review_notes} onSaved={onChange} /></div>
          <div className="stack sm">
            <span className="panel-title">Activity</span>
            <div className="stack sm">
              {(d.data?.events ?? []).filter((e) => e.message).map((e, i) => (
                <div key={i} className="row top small">
                  <span className="faint num" style={{ width: 64, flex: "none" }}>{new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                  <span className="muted">{e.message}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </Drawer>
  );
}

