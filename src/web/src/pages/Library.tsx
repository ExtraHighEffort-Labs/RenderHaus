import { reuseRoute } from "../lib/reuse-route";
import { CastLooksSummary } from "../components/cast-looks-summary";
import { TAKE_ACTION_PRICE_TITLE } from "../lib/take-action-label";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, Clapperboard, GitBranch, LibraryBig, RefreshCw, Recycle, Search, Star, X } from "lucide-react";
import { ApiError, api, isActive, type GalleryJob, type JobSearchPage, type LineageDto, type Job, type CostEstimate } from "../lib/api";
import { DeliveryControls } from "../components/delivery-controls";
import { libraryComparable, libraryTakeSource, mergeGalleryJob } from "../lib/library-delivery";
import { ago, dayLabel, secs, usd } from "../lib/format";
import { navigate, useRoute } from "../lib/router";
import { Button, Empty, PageHead, Skeleton, useStudio } from "../components/ui";
import { canCompare, pruneSelection, toggleSelection } from "../lib/library-compare";
import { CompareTakes, type CompareTake } from "../components/CompareTakes";
import { operationKeyFor, type IdempotencyLedger } from "../lib/template-form-state";
import { reloadLibraryPages, loadNextLibraryPage, toggleLibraryVerdict } from "../lib/library-pages";
import { createLineageLoader, type LineageView } from "../lib/lineage-loader";
import { createLibraryPageDepth } from "../lib/library-page-depth";
import { reviewCostBasis, reviewCostLabel } from "../lib/library-cost";
import { compareNextStep, verdictNextStep, rerollNextStep, selectionNextStep, unknownOutcomeRerollHint } from "../lib/library-next-step";
import { CompareSummary } from "../components/compare-summary";
import { TakeNotesDetails } from "../components/take-notes";
import { NextStepHint } from "../components/next-step-hint";

// I10 Library: server-side filtered pagination (URL-persisted), lineage, 2–4 take Compare and
// a local Reuse preview / reviewed reroll. No provider call happens from mounting or filtering.

// Keep uncertain rerolls through Library remounts while the app remains loaded.
const rerollLedgers = new Map<string, IdempotencyLedger>();

const FILTERS = [
  [
    "provider",
    "Provider",
    [
      ["", "Any"],
      ["minimax", "MiniMax"],
      ["runway", "Runway"],
      ["kling", "Kling Direct"],
      ["google", "Google AI"],
      ["xai", "xAI Grok"],
      ["luma", "Luma Labs"],
      ["openai", "OpenAI GPT-Image"],
      ["bfl", "Black Forest Labs"],
      ["elevenlabs", "ElevenLabs"],
      ["fal", "fal.ai"],
    ],
  ],
  ["status", "Status", [["", "Any"], ["review", "To review"], ["active", "Rendering"], ["succeeded", "Ready"], ["failed", "Failed"], ["canceled", "Canceled"]]],
  ["verdict", "Verdict", [["", "Any"], ["kept", "Kept"], ["killed", "Killed"], ["superseded", "Superseded"], ["none", "Unreviewed"]]],
  ["lane", "Lane", [["", "Any"], ["generate", "Generate"], ["recast", "Recast"], ["image", "Keyframes"], ["lipsync", "Lip-Sync"], ["voice", "Voice"], ["desk", "Desk"]]],
  [
    "kind",
    "Kind",
    [
      ["", "Any"],
      ["h3_generate", "H3 Video"],
      ["mp_video", "Studio Video"],
      ["h3_recast", "Recast"],
      ["h3_upscale", "2K final"],
      ["mp_lipsync", "Lip-Sync"],
      ["img_generate", "Keyframe"],
      ["el_tts", "Voice"],
      ["el_sfx", "Sound effect"],
    ],
  ],
] as const;

function isSelectable(job: GalleryJob) {
  return libraryComparable(job).comparable;
}
function selectionReason(job: GalleryJob): string | null {
  return libraryComparable(job).reason;
}

function versionLabel(job: GalleryJob): string | null {
  const p = job.provenance;
  if (!p) return null;
  const parts: string[] = [];
  if (p.motionPresetId) parts.push(`${p.motionPresetId} v${p.motionPresetVersion ?? "?"}`);
  if (p.characterId) parts.push(p.characterName ?? "Character unknown");
  if (p.lookRevisionId) parts.push(p.lookName ? `${p.lookName} rev ${p.lookRevision ?? "?"}` : "Look unknown");
  return parts.length ? parts.join(" · ") : `compiler ${p.compilerVersion}`;
}

function compareTake(job: GalleryJob): CompareTake {
  // Cards and Compare share exactly the selected-delivery source; a missing selected variant is
  // never substituted with the historical main take.
  const source = libraryTakeSource(job);
  return {
    id: job.id,
    label: job.label ?? job.id,
    videoUrl: source.url,
    posterUrl: source.posterUrl,
    durationS: source.durationS,
    status: job.status,
    verdict: job.verdict,
    mediaKind: "video",
    preset: job.provenance?.motionPresetId ?? null,
    look: job.provenance?.lookRevisionId ?? null,
    slot: job.slot_id,
    resolution: typeof job.params?.resolution === "string" ? job.params.resolution : null,
    version: versionLabel(job),
    costLabel: reviewCostLabel(job),
    costBasis: reviewCostBasis(job),
  };
}

export function Library() {
  const { query } = useRoute();
  const studio = useStudio();
  const filterQuery = new URLSearchParams(query);
  filterQuery.delete("take");
  const qs = filterQuery.toString();
  const [jobs, setJobs] = useState<GalleryJob[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);
  const [lineageState, setLineageState] = useState<LineageView<LineageDto>>({ jobId: null, data: null, error: null });
  const { jobId: lineageFor, data: lineage, error: lineageError } = lineageState;
  const [actionError, setActionError] = useState<string | null>(null);
  const [reroll, setReroll] = useState<{ jobId: string; quoteId: string; totalUsd: number; estimate: CostEstimate; stale?: boolean; previousUsd?: number; note?: string } | null>(null);
  const [rerollBusy, setRerollBusy] = useState(false);
  const [verdictBusy, setVerdictBusy] = useState<string[]>([]);

  const requestSeq = useRef(0);
  const pageDepth = useRef(createLibraryPageDepth());
  const paging = useRef(false);
  const refreshing = useRef(false);
  const verdictPending = useRef(new Set<string>());
  const rerollPending = useRef(false);
  const currentView = useRef(qs);
  const viewEpoch = useRef(0);
  if (currentView.current !== qs) viewEpoch.current++;
  currentView.current = qs;
  const view = viewEpoch.current;
  const mounted = useRef(true);
  const refreshCurrent = useRef<() => Promise<void>>(async () => {});
  const lineageLoader = useRef<ReturnType<typeof createLineageLoader<LineageDto>> | null>(null);

  useEffect(() => {
    const loader = createLineageLoader<LineageDto>(
      (id) => api<LineageDto>(`/api/jobs/${encodeURIComponent(id)}/lineage`),
      setLineageState,
      () => viewEpoch.current,
    );
    lineageLoader.current = loader;
    return () => { loader.dispose(); lineageLoader.current = null; };
  }, []);
  useEffect(() => { lineageLoader.current?.clear(); }, [qs]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; requestSeq.current++; };
  }, []);

  // Drop ids that are no longer selectable (failed/removed/audio) without widening the 2–4 rule.
  useEffect(() => {
    const selectable = jobs.filter(isSelectable).map((j) => j.id);
    setSelection((current) => {
      const next = pruneSelection(current, selectable);
      return next.length === current.length && next.every((id, i) => id === current[i]) ? current : next;
    });
  }, [jobs]);

  const setParam = useCallback(
    (key: string, value: string | null) => {
      const next = new URLSearchParams(location.search);
      if (value) next.set(key, value);
      else next.delete(key);
      next.delete("cursor");
      navigate(`/library${next.toString() ? `?${next}` : ""}`, { replace: true });
    },
    [],
  );

  const fetchPage = useCallback(
    async (cursor?: string | null) => {
      const params = new URLSearchParams(qs);
      params.delete("cursor");
      if (cursor) params.set("cursor", cursor);
      return api<JobSearchPage>(`/api/jobs?${params.toString()}`);
    },
    [qs],
  );

  useEffect(() => {
    let alive = true;
    const seq = ++requestSeq.current;
    pageDepth.current.reset();
    paging.current = false;
    refreshing.current = false;
    setLoadingMore(false);
    setLoading(jobs.length === 0);
    setError(null);
    setMoreError(null);
    setSelection([]);
    setCompareOpen(false);
    setReroll(null);
    fetchPage(null)
      .then((page) => {
        if (!alive || viewEpoch.current !== view || requestSeq.current !== seq) return;
        setJobs(page.jobs);
        setTotal(page.total);
        setNextCursor(page.next_cursor);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive || viewEpoch.current !== view || requestSeq.current !== seq) return;
        setError((e as Error).message);
        setLoading(false);
      });
    return () => {
      alive = false;
      requestSeq.current++;
    };
  }, [fetchPage, view]);

  const refresh = useCallback(async () => {
    if (!mounted.current || viewEpoch.current !== view) return;
    const seq = ++requestSeq.current;
    const isCurrent = () => mounted.current && viewEpoch.current === view && requestSeq.current === seq;
    refreshing.current = true;
    paging.current = false;
    setLoadingMore(false);
    try {
      const page = await reloadLibraryPages(fetchPage, pageDepth.current.requested, isCurrent);
      if (!page) return;
      setJobs(page.jobs);
      setTotal(page.total);
      setNextCursor(page.nextCursor);
      pageDepth.current.reconciled(page.pageCount);
      setError(null);
    } catch (e) {
      if (isCurrent()) setError((e as Error).message);
    } finally {
      if (isCurrent()) {
        refreshing.current = false;
        setLoading(false);
      }
    }
  }, [fetchPage, view]);
  refreshCurrent.current = refresh;

  // A delivery response updates the card/Compare immediately from the real job DTO while keeping
  // the Gallery-only provenance/keeper fields; the free list refresh then reconciles with the
  // server's paged view. No paid or local-generation call happens on mount.
  const applyJobUpdate = useCallback((next: Job) => {
    if (!mounted.current) return;
    if (viewEpoch.current !== view) { void refreshCurrent.current(); return; }
    setJobs((current) => current.map((j) => (j.id === next.id ? mergeGalleryJob(j, next) : j)));
    void refresh();
  }, [refresh, view]);

  const loadMore = async () => {
    if (!nextCursor || paging.current || refreshing.current) return;
    const seq = ++requestSeq.current;
    const isCurrent = () => mounted.current && viewEpoch.current === view && requestSeq.current === seq;
    paging.current = true;
    // Reserve the page before the request: a refresh may supersede it while it is pending.
    pageDepth.current.reserveNext();
    setLoadingMore(true);
    setMoreError(null);
    try {
      const result = await loadNextLibraryPage(
        { jobs, cursor: nextCursor, selection, total, error: null }, fetchPage,
      );
      if (!isCurrent()) return;
      if (result.error) {
        pageDepth.current.cancelNext();
        setMoreError(result.error);
      } else {
        // Preserve any updates made to already loaded cards while the request was in flight.
        setJobs((current) => {
          const seen = new Set(current.map((job) => job.id));
          return [...current, ...result.jobs.filter((job) => !seen.has(job.id))];
        });
        setNextCursor(result.cursor);
        setTotal(result.total);
        pageDepth.current.completeNext();
      }
    } finally {
      if (isCurrent()) { paging.current = false; setLoadingMore(false); }
    }
  };

  const toggleSelect = (job: GalleryJob) => {
    setSelection((current) => toggleSelection(current, job.id, isSelectable(job)));
  };

  const selectedJobs = useMemo(() => selection.map((id) => jobs.find((j) => j.id === id)).filter((j): j is GalleryJob => !!j), [selection, jobs]);
  const selectedTakes = useMemo(() => selectedJobs.map(compareTake), [selectedJobs]);

  const applyVerdict = async (jobId: string, verdict: "kept" | "killed" | null) => {
    if (verdictPending.current.has(jobId)) return;
    verdictPending.current.add(jobId);
    setVerdictBusy((current) => [...current, jobId]);
    const operationView = view;
    setActionError(null);
    try {
      const r = await api<{ job: Job }>(`/api/jobs/${encodeURIComponent(jobId)}/verdict`, { method: "POST", body: { verdict } });
      if (!mounted.current) return;
      if (viewEpoch.current !== operationView) { await refreshCurrent.current(); return; }
      setJobs((current) => current.map((j) => (j.id === jobId ? { ...j, ...r.job, provenance: j.provenance, is_current_keeper: verdict === "kept" } : j)));
      await refresh();
    } catch (e) {
      if (mounted.current && viewEpoch.current === operationView) setActionError((e as Error).message);
    } finally {
      verdictPending.current.delete(jobId);
      if (mounted.current) setVerdictBusy((current) => current.filter((id) => id !== jobId));
    }
  };

  const openLineage = (jobId: string) => lineageLoader.current?.toggle(jobId);

  const startReroll = async (jobId: string) => {
    if (rerollPending.current) return;
    const warning = unknownOutcomeRerollHint(jobs.find((job) => job.id === jobId)?.error ?? null);
    if (warning && !await studio.confirm({
      title: "Original request outcome unknown",
      body: <div className="stack sm"><span>{warning.reason}</span><a href="/settings/budget">Open Budget & rates</a></div>,
      confirm: "Continue to quote",
    })) return;
    rerollPending.current = true;
    const operationView = view;
    setActionError(null);
    setRerollBusy(true);
    try {
      const r = await api<{ quote: { quoteId: string }; estimate: CostEstimate; note?: string }>(`/api/estimate/reroll/${encodeURIComponent(jobId)}`);
      if (mounted.current && viewEpoch.current === operationView) setReroll({ jobId, quoteId: r.quote.quoteId, totalUsd: r.estimate.totalUsd, estimate: r.estimate, note: r.note });
    } catch (e) {
      if (mounted.current && viewEpoch.current === operationView) setActionError((e as Error).message);
    } finally {
      rerollPending.current = false;
      if (mounted.current) setRerollBusy(false);
    }
  };

  const confirmReroll = async () => {
    if (!reroll || rerollPending.current) return;
    rerollPending.current = true;
    const operationView = view;
    setRerollBusy(true);
    setActionError(null);
    const key = JSON.stringify({ jobId: reroll.jobId });
    const op = operationKeyFor(rerollLedgers.get(key) ?? null, key, () => crypto.randomUUID());
    rerollLedgers.set(key, op.ledger);
    try {
      await api<{ job: Job }>(`/api/jobs/${encodeURIComponent(reroll.jobId)}/reroll`, {
        method: "POST",
        body: { quoteId: reroll.quoteId, idempotencyKey: op.key },
      });
      rerollLedgers.delete(key);
      if (mounted.current && viewEpoch.current === operationView) setReroll(null);
      if (mounted.current) await refreshCurrent.current();
    } catch (e) {
      if (!mounted.current || viewEpoch.current !== operationView) return;
      const err = e as ApiError;
      if (err.status === 409 && String((err.body as any)?.code ?? "").toUpperCase() === "QUOTE_STALE") {
        try {
          const fresh = await api<{ quote: { quoteId: string }; estimate: CostEstimate; note?: string }>(`/api/estimate/reroll/${encodeURIComponent(reroll.jobId)}`);
          if (mounted.current && viewEpoch.current === operationView) setReroll({ jobId: reroll.jobId, quoteId: fresh.quote.quoteId, totalUsd: fresh.estimate.totalUsd, estimate: fresh.estimate, stale: true, previousUsd: reroll.totalUsd, note: fresh.note });
        } catch {
          if (mounted.current && viewEpoch.current === operationView) {
            setReroll(null);
            setActionError("The reroll price changed and the fresh quote could not be fetched. Try again.");
          }
        }
      } else {
        setActionError((e as Error).message);
      }
    } finally {
      rerollPending.current = false;
      if (mounted.current) setRerollBusy(false);
    }
  };

  const groups = useMemo(() => {
    const m = new Map<string, GalleryJob[]>();
    for (const j of jobs) m.set(dayLabel(j.created_at), [...(m.get(dayLabel(j.created_at)) ?? []), j]);
    return [...m.entries()];
  }, [jobs]);

  return (
    <>
      <PageHead
        title="Library"
        sub="Every take from every lane. Filters and paging are server-side; Compare reads 2–4 succeeded videos without downloading the rest."
      />

      <div className="row wrap between" style={{ marginBottom: 14, gap: 8 }}>
        {FILTERS.map(([key, label, options]) => (
          <label key={key} className="row" style={{ gap: 5 }}>
            <span className="xs faint">{label}</span>
            <select className="select" value={query.get(key) ?? ""} onChange={(e) => setParam(key, e.target.value || null)}>
              {options.map(([value, text]) => (
                <option key={value || "any"} value={value}>{text}</option>
              ))}
            </select>
          </label>
        ))}
        <label className="row" style={{ gap: 5 }}>
          <span className="xs faint">Page</span>
          <select className="select" value={query.get("limit") ?? "50"} onChange={(e) => setParam("limit", e.target.value === "50" ? null : e.target.value)}>
            <option value="50">50</option>
            <option value="100">100</option>
          </select>
        </label>
        <div className="input-group search-box">
          <Search />
          <input className="input" placeholder="Search labels and saved params" defaultValue={query.get("q") ?? ""} onKeyDown={(e) => { if (e.key === "Enter") setParam("q", (e.target as HTMLInputElement).value || null); }} />
        </div>
        <Button variant="ghost" size="sm" icon={<RefreshCw />} onClick={() => void refresh()}>Refresh</Button>
      </div>

      <div className="row wrap" style={{ marginBottom: 12, gap: 8 }}>
        {[
          ["motionPresetId", "Template ID"],
          ["motionPresetVersion", "Template version"],
          ["characterId", "Character"],
          ["lookRevisionId", "Look revision"],
          ["episodeId", "Episode"],
          ["slotId", "Slot"],
        ].map(([key, placeholder]) => (
          <input
            key={key}
            className="input"
            style={{ maxWidth: 170 }}
            placeholder={placeholder}
            defaultValue={query.get(key) ?? ""}
            onKeyDown={(e) => { if (e.key === "Enter") setParam(key, (e.target as HTMLInputElement).value.trim() || null); }}
          />
        ))}
        <span className="xs faint">{total} take{total === 1 ? "" : "s"} match · showing {jobs.length}</span>
      </div>

      {selection.length > 0 && (
        <div className="card row between" style={{ padding: "8px 12px", marginBottom: 10 }}>
          <span className="small">{selection.length} selected (2–4 succeeded videos)</span>
          <span className="row" style={{ gap: 6 }}>
            <NextStepHint id="library-compare-reason" step={compareNextStep(selection.length)} />
            <Button size="sm" aria-describedby={compareNextStep(selection.length) ? "library-compare-reason" : undefined} disabled={!canCompare(selection)} onClick={() => setCompareOpen(true)}>Compare {selection.length >= 2 ? selection.length : ""}</Button>
            <Button size="sm" variant="ghost" icon={<X />} onClick={() => (setSelection([]), setCompareOpen(false))}>Clear</Button>
          </span>
        </div>
      )}

      {actionError && <div className="field-error" style={{ marginBottom: 10 }}><CircleAlert size={13} /> {actionError}</div>}

      {compareOpen && canCompare(selection) && (
        <div style={{ marginBottom: 18 }}>
          <CompareTakes
            summary={<CompareSummary takes={selectedTakes} />}
            takes={selectedTakes}
            onKeep={async (take) => { await applyVerdict(take.id, "kept"); }}
            onKill={async (take) => { await applyVerdict(take.id, "killed"); }}
            onClose={() => setCompareOpen(false)}
            renderNotes={(take) => <TakeNotesDetails jobId={take.id} initialNotes={selectedJobs.find((job) => job.id === take.id)?.review_notes} onSaved={(notes) => setJobs((current) => current.map((j) => j.id === take.id ? { ...j, review_notes: notes } : j))} />}
          />
        </div>
      )}

      {reroll && (
        <div className="card" style={{ padding: 12, marginBottom: 12 }}>
          <div className="row between wrap" style={{ gap: 8 }}>
            <span className="small">
              Reroll {reroll.jobId} at the current rate: <strong className="num">{usd(reroll.totalUsd)}</strong>
              {reroll.stale ? <span className="xs" style={{ color: "var(--warning)" }}> · price updated from {usd(reroll.previousUsd)} — review again</span> : null}
            </span>
            <span className="row" style={{ gap: 6 }}>
              {rerollBusy && <span id="reroll-confirm-busy" className="xs faint">Wait for the reroll request to finish.</span>}
              <Button size="sm" loading={rerollBusy} aria-describedby={rerollBusy ? "reroll-confirm-busy" : undefined} onClick={() => void confirmReroll()}>{reroll.stale ? "Accept updated price & reroll" : "Confirm reroll"}</Button>
              <Button size="sm" variant="ghost" disabled={rerollBusy} aria-describedby={rerollBusy ? "reroll-confirm-busy" : undefined} onClick={() => setReroll(null)}>Cancel</Button>
            </span>
          </div>
          <div className="cost-breakdown num">{reroll.estimate.lines.map((line, index) => (
            <div key={index}>{line.label}: {line.qty} {line.unit} × ${line.rate} = {usd(line.usd)}</div>
          ))}</div>
          {reroll.note && <div className="xs faint" style={{ marginTop: 6 }}>{reroll.note}</div>}
          <div className="xs faint">The refreshed quote is bound to the saved frozen inputs; a changed price always needs this explicit confirmation.</div>
        </div>
      )}

      {loading ? (
        <div className="takes">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} h={300} r={14} />)}</div>
      ) : error && jobs.length === 0 ? (
        <div className="card" style={{ padding: 16 }}>
          <div className="field-error"><CircleAlert size={14} /> {error}</div>
          <Button variant="ghost" size="sm" onClick={() => void refresh()}>Try again</Button>
        </div>
      ) : jobs.length === 0 ? (
        <div className="card">
          <Empty icon={<LibraryBig />} title="No takes match these filters" action={<Button onClick={() => navigate("/library")}>Clear filters</Button>}>
            Filters are saved in the URL, so you can share or bookmark this view.
          </Empty>
        </div>
      ) : (
        <div className="stack xl">
          {error && <div className="notice warning" role="status">Results may be stale: {error} <Button size="sm" onClick={() => void refresh()}>Retry</Button></div>}
          {groups.map(([day, list]) => (
            <section key={day} className="stack">
              <div className="row between">
                <h2 className="section-title">{day}</h2>
                <span className="xs faint">{list.length} shown</span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 12 }}>
                {list.map((job) => {
                  const source = libraryTakeSource(job);
                  const reason = selectionReason(job);
                  const deliveryEligible =
                    job.provider === "minimax" &&
                    job.status === "succeeded" &&
                    ["h3_generate", "h3_recast", "h3_upscale"].includes(job.kind) &&
                    !!job.delivery;
                  const selected = selection.includes(job.id);
                  const active = isActive(job);
                  const verdictStep = verdictNextStep(job.status, verdictBusy.includes(job.id));
                  const selectionStep = selectionNextStep(reason, selected, selection.length);
                  const selectionReasonId = active ? `verdict-reason-${job.id}` : `select-reason-${job.id}`;
                  return (
                    <article key={job.id} className="card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 7, outline: selected ? "2px solid var(--accent)" : undefined }}>
                      <div className="row between">
                        <label className="row" style={{ gap: 6, cursor: reason ? "not-allowed" : "pointer" }} title={reason ?? "Select for Compare"}>
                          <input type="checkbox" aria-describedby={selectionStep ? selectionReasonId : undefined} checked={selected} disabled={!!reason || (selection.length >= 4 && !selected)} onChange={() => toggleSelect(job)} />
                          <span className="xs faint">compare</span>
                        </label>
                        <span className="badge outline num">
                          {job.kind === "h3_upscale"
                            ? "2K"
                            : job.kind === "el_sfx" ? "effect" : job.kind === "el_tts"
                              ? "voice"
                              : job.kind === "img_generate"
                                ? "keyframe"
                                : job.kind === "mp_lipsync"
                                  ? "lipsync"
                                  : "video"}
                        </span>
                      </div>
                      {!active && <NextStepHint id={`select-reason-${job.id}`} step={selectionStep} />}
                      <div className="tile filled" style={{ aspectRatio: "16 / 9", minHeight: 0, position: "relative" }}>
                        {source.url ? (
                          <video key={source.url} src={source.url} poster={source.posterUrl ?? undefined} preload="metadata" controls playsInline style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        ) : job.kind === "img_generate" && source.posterUrl ? (
                          <img src={source.posterUrl} alt={job.label ?? job.id} loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        ) : source.missingSelected ? (
                          <div className="row" style={{ height: "100%", justifyContent: "center", alignItems: "center" }} title={source.reason ?? undefined}><CircleAlert size={18} /></div>
                        ) : job.kind === "el_tts" || job.kind === "el_sfx" ? (
                          <div className="row" style={{ height: "100%", justifyContent: "center", alignItems: "center" }}><Star size={18} /></div>
                        ) : (
                          <div className="row" style={{ height: "100%", justifyContent: "center", alignItems: "center" }}><Clapperboard size={18} /></div>
                        )}
                      </div>
                      <div className="small strong truncate" title={job.label ?? job.id}>{job.label ?? job.id}</div>
                      <div className="xs faint row wrap" style={{ gap: 6 }}>
                        <span className={`badge ${job.verdict === "kept" ? "solid" : ""}`}>{job.verdict ?? job.status}</span>
                        {job.is_current_keeper && <span className="badge accent">current keeper</span>}
                        {source.durationS != null && <span className="num">{secs(source.durationS)}</span>}
                        {typeof job.params?.resolution === "string" && <span>{job.params.resolution}</span>}
                        <span>{ago(job.created_at)}</span>
                      </div>
                      {source.missingSelected && <div className="field-error"><CircleAlert size={12} /> {source.reason}</div>}
                      <div className="xs faint" title={[job.provenance?.characterId, job.provenance?.lookRevisionId].filter(Boolean).join(" · ")}>{versionLabel(job) ?? "Legacy take · saved params only"}</div>
                      {job.kind === "h3_recast" && <CastLooksSummary castLooks={job.castLooks} />}
                      <div className="row between xs">
                        <span className="num">{reviewCostLabel(job)}</span>
                        <span className="truncate faint" title={job.actual?.basis ?? undefined}>{reviewCostBasis(job)}</span>
                      </div>
                      {job.review_notes && <div className="stack sm">
                        {job.review_notes.tags.length > 0 && <div className="row wrap" style={{ gap: 4 }}>
                          {job.review_notes.tags.map((tag) => <span className="badge outline" key={tag}>{tag}</span>)}
                        </div>}
                        {job.review_notes.note && <div className="xs truncate" title={job.review_notes.note}>{job.review_notes.note}</div>}
                      </div>}
                      <NextStepHint id={`verdict-reason-${job.id}`} step={verdictStep} />
                      <div className="row wrap" style={{ gap: 4 }}>
                        <Button size="sm" onClick={() => studio.openTake(job.id)}>Details</Button>
                        <Button size="sm" variant="ghost" onClick={() => void applyVerdict(job.id, toggleLibraryVerdict(job.verdict, "kept"))} aria-describedby={verdictStep ? `verdict-reason-${job.id}` : undefined} disabled={job.status !== "succeeded" || verdictBusy.includes(job.id)}>
                          {job.verdict === "kept" ? "Clear keep" : "Keep"}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void applyVerdict(job.id, toggleLibraryVerdict(job.verdict, "killed"))} aria-describedby={verdictStep ? `verdict-reason-${job.id}` : undefined} disabled={job.status !== "succeeded" || verdictBusy.includes(job.id)}>
                          {job.verdict === "killed" ? "Clear kill" : "Kill"}
                        </Button>
                        {reuseRoute(job) && <Button size="sm" variant="ghost" icon={<Recycle />} onClick={() => navigate(reuseRoute(job)!)}>Reuse</Button>}
                        {job.kind !== "h3_upscale" && <Button title={TAKE_ACTION_PRICE_TITLE} size="sm" variant="ghost" loading={rerollBusy} disabled={!!rerollNextStep(!!job.provenance, rerollBusy)} aria-describedby={rerollNextStep(!!job.provenance, rerollBusy) ? `reroll-reason-${job.id}` : undefined} onClick={() => void startReroll(job.id)}>Reroll…</Button>}
                        {job.kind === "h3_upscale" && <Button title={TAKE_ACTION_PRICE_TITLE} size="sm" variant="ghost" loading={rerollBusy} disabled={!!rerollNextStep(!!job.provenance, rerollBusy)} aria-describedby={rerollNextStep(!!job.provenance, rerollBusy) ? `reroll-reason-${job.id}` : undefined} onClick={() => void startReroll(job.id)}>Reroll 2K…</Button>}
                        <Button size="sm" variant="ghost" icon={<GitBranch />} onClick={() => void openLineage(job.id)}>Lineage</Button>
                      </div>
                      <NextStepHint id={`reroll-reason-${job.id}`} step={rerollNextStep(!!job.provenance, rerollBusy)} />
                      {deliveryEligible && (
                        <details className="card-delivery">
                          <summary className="xs faint">Local delivery (no charge)</summary>
                          <DeliveryControls jobId={job.id} job={job} onJobUpdated={applyJobUpdate} />
                        </details>
                      )}
                      {lineageFor === job.id && (
                        <div className="stack" style={{ gap: 4, borderTop: "1px solid var(--border)", paddingTop: 6 }}>
                          {lineageError ? (
                            <div className="field-error">{lineageError}</div>
                          ) : !lineage ? (
                            <div className="xs faint">Loading lineage…</div>
                          ) : (
                            <>
                              <div className="xs faint">
                                {lineage.ancestors.length} ancestor(s) · {lineage.descendants.length} descendant(s) · keeper {lineage.keeper_job_id ?? "none"}
                                {lineage.truncated ? " · truncated at 500 nodes" : ""}
                              </div>
                              <div className="xs faint">
                                Chain confirmed {lineage.chain.confirmed_usd != null ? usd(lineage.chain.confirmed_usd) : "Unknown"} · {lineage.chain.unknown_jobs} unknown job(s)
                                {lineage.legacy ? " · legacy context" : ""}
                              </div>
                              {[...lineage.ancestors, ...lineage.descendants].slice(0, 8).map((n) => (
                                <div key={`${n.id}-${n.missing ? "missing" : "node"}`} className="xs row between">
                                  <span className="truncate">{n.missing ? `missing ancestor ${n.id}` : `${n.operation ?? "?"} · ${n.label ?? n.id}`}</span>
                                  <span className="faint">{n.missing ? "unavailable" : n.verdict ?? n.status}</span>
                                </div>
                              ))}
                            </>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
          {nextCursor && (
            <div className="row" style={{ justifyContent: "center" }}>
              {moreError && <span className="field-error" role="alert">{moreError}</span>}
              {loadingMore && <span id="library-more-busy" className="xs faint">Loading more takes…</span>}
              <Button variant="ghost" loading={loadingMore} aria-describedby={loadingMore ? "library-more-busy" : undefined} onClick={() => void loadMore()}>{moreError ? "Retry" : `Load more (${Math.max(0, total - jobs.length)} left)`}</Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
