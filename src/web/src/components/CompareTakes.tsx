import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Ban, CircleAlert, Pause, Play, RotateCcw, Star, Volume2, VolumeX, X } from "lucide-react";
import { secs, usd } from "../lib/format";
import {
  ComparePlaybackController,
  compareSelectionError,
  effectiveDurationS,
  formatTimecode,
  isSafeMediaUrl,
  validateCompareTakes,
  type ComparePlaybackSnapshot,
  type CompareTake,
} from "../lib/compare-playback";
import { Button } from "./ui";
import "./compare-takes.css";

/**
 * Reusable Library Compare surface (build spec §3.4).
 *
 * Integration: map 2–4 selected succeeded video jobs to `CompareTake` values, then pass
 * `onKeep`, `onKill` and `onClose`. This component performs no API/provider work; verdict
 * callbacks belong to the parent. Audio-only takes must set `mediaKind: "audio"` (or never be
 * selected); they render disabled with a reason and mount no decoder.
 */
export type CompareTakesProps = {
  takes: readonly CompareTake[];
  onKeep: (take: CompareTake) => void | Promise<unknown>;
  onKill: (take: CompareTake) => void | Promise<unknown>;
  onClose: () => void;
  title?: string;
  className?: string;
  renderNotes?: (take: CompareTake) => ReactNode;
  summary?: ReactNode;
};

// Re-export the DTO/API from the component entry so Library integration imports one module.
export type {
  CompareMediaInput,
  CompareMediaLike,
  ComparePlaybackIssue,
  ComparePlaybackSnapshot,
  ComparePlayResult,
  CompareResync,
  CompareTake,
  CompareTakeIssue,
  CompareTakeMediaKind,
  CompareTakeValidation,
  CompareTakeVerdict,
} from "../lib/compare-playback";
export {
  COMPARE_DRIFT_THRESHOLD_MS,
  COMPARE_MAX_TAKES,
  COMPARE_MIN_TAKES,
  ComparePlaybackController,
  compareSelectionError,
  effectiveDurationS,
  formatTimecode,
  isSafeMediaUrl,
  validateCompareTakes,
} from "../lib/compare-playback";

const EMPTY_SNAPSHOT: ComparePlaybackSnapshot = {
  playing: false,
  masterId: null,
  timeS: 0,
  durationS: 0,
  audibleId: null,
  errors: {},
  endedIds: [],
};

const LETTERS = ["A", "B", "C", "D"];

function actionMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim().slice(0, 240);
  return "That verdict could not be saved.";
}

function verdictBadge(take: CompareTake) {
  if (take.verdict === "kept") return <span className="badge solid">Kept</span>;
  if (take.verdict === "killed") return <span className="badge">Killed</span>;
  if (take.verdict === "superseded") return <span className="badge info">Superseded</span>;
  return null;
}

export function CompareTakes({ takes, onKeep, onKill, onClose, title = "Compare takes", className = "", renderNotes, summary }: CompareTakesProps) {
  const reactId = useId();
  const titleId = `compare-title-${reactId}`;
  const listenId = `compare-listen-${reactId}`;

  const validations = useMemo(() => validateCompareTakes(takes), [takes]);
  const playable = useMemo(() => validations.filter((entry) => entry.playable), [validations]);
  const selectionError = useMemo(() => compareSelectionError(validations), [validations]);
  // Recreate the controller when the playable set or a media source/duration changes, even if
  // the parent keeps the same array identity. Metadata-verdict changes keep playback intact.
  const playableKey = useMemo(
    () => playable.map((entry) => `${entry.take.id}\u0000${entry.take.videoUrl ?? ""}\u0000${entry.take.durationS ?? ""}`).join("\u0001"),
    [playable],
  );

  const mediaRefs = useRef(new Map<string, HTMLVideoElement>());
  const controllerRef = useRef<ComparePlaybackController | null>(null);
  const [snapshot, setSnapshot] = useState<ComparePlaybackSnapshot>(EMPTY_SNAPSHOT);
  const [busy, setBusy] = useState<{ id: string; kind: "keep" | "kill" } | null>(null);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    const controller = new ComparePlaybackController(
      playable.flatMap((entry) => {
        const element = mediaRefs.current.get(entry.take.id);
        return element ? [{ id: entry.take.id, media: element, providedDurationS: entry.take.durationS }] : [];
      }),
    );
    controllerRef.current = controller;
    setSnapshot(controller.snapshot());
    setActionErrors({});
    setBusy(null);

    const cleanups: Array<() => void> = [];
    for (const entry of playable) {
      const element = mediaRefs.current.get(entry.take.id);
      if (!element) continue;
      const id = entry.take.id;
      const onEnded = () => {
        controller.handleEnded(id);
        setSnapshot(controller.snapshot());
      };
      const onError = () => {
        controller.reportMediaError(id, "This video could not load.");
        setSnapshot(controller.snapshot());
      };
      const onDuration = () => setSnapshot(controller.snapshot());
      element.addEventListener("ended", onEnded);
      element.addEventListener("error", onError);
      element.addEventListener("loadedmetadata", onDuration);
      element.addEventListener("durationchange", onDuration);
      cleanups.push(() => {
        element.removeEventListener("ended", onEnded);
        element.removeEventListener("error", onError);
        element.removeEventListener("loadedmetadata", onDuration);
        element.removeEventListener("durationchange", onDuration);
      });
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
      controller.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
    // `playableKey` captures ids, URLs and published durations; verdict/label changes do not reset playback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playableKey]);

  // Drift sampling and time display. Only runs during playback; always cleared on pause, take
  // changes and unmount.
  useEffect(() => {
    if (!snapshot.playing) return;
    const timer = window.setInterval(() => {
      const controller = controllerRef.current;
      if (!controller) return;
      controller.sample();
      setSnapshot(controller.snapshot());
    }, 100);
    return () => window.clearInterval(timer);
  }, [snapshot.playing]);

  const canCompare = playable.length >= 2;
  const durationS = snapshot.durationS;
  const allEnded = playable.length > 0 && snapshot.endedIds.length >= playable.length && !snapshot.playing;
  const toggleLabel = snapshot.playing ? "Pause all takes" : allEnded ? "Replay all takes" : "Play all takes";
  const audibleId = snapshot.audibleId && playable.some((entry) => entry.take.id === snapshot.audibleId) ? snapshot.audibleId : "";

  const togglePlayback = () => {
    const controller = controllerRef.current;
    if (!controller || !canCompare) return;
    if (snapshot.playing) {
      controller.pause();
      setSnapshot(controller.snapshot());
      return;
    }
    void controller.play().then(
      () => setSnapshot(controller.snapshot()),
      () => setSnapshot(controller.snapshot()),
    );
  };

  const seek = (value: number) => {
    const controller = controllerRef.current;
    if (!controller) return;
    void controller.seek(value).then(
      () => setSnapshot(controller.snapshot()),
      () => setSnapshot(controller.snapshot()),
    );
    setSnapshot(controller.snapshot());
  };

  const listen = (id: string) => {
    const controller = controllerRef.current;
    if (!controller) return;
    controller.setAudible(id || null);
    setSnapshot(controller.snapshot());
  };

  const runVerdict = async (kind: "keep" | "kill", take: CompareTake) => {
    setBusy({ id: take.id, kind });
    setActionErrors((current) => {
      const next = { ...current };
      delete next[take.id];
      return next;
    });
    try {
      await (kind === "keep" ? onKeep(take) : onKill(take));
    } catch (error) {
      setActionErrors((current) => ({ ...current, [take.id]: actionMessage(error) }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={`compare ${className}`.trim()} aria-labelledby={titleId}>
      <header className="compare-head">
        <div className="grow">
          <h2 className="compare-title" id={titleId}>
            {title}
          </h2>
          <p className="compare-sub">One shared playhead. Audio starts muted; Listen unmutes one take.</p>
        </div>
        <Button variant="ghost" size="sm" icon={<X />} tip="Close compare" onClick={onClose} />
      </header>

      {selectionError && (
        <div className="notice warning compare-notice" role="status">
          <CircleAlert />
          <div className="grow small">{selectionError}</div>
        </div>
      )}

      {summary}
      <div className="compare-grid">
        {validations.map((entry, index) => {
          const take = entry.take;
          const playableEntry = entry.playable;
          const mediaError = snapshot.errors[take.id];
          const actionError = actionErrors[take.id];
          const actualDuration = mediaRefs.current.get(take.id)?.duration;
          const shownDuration = effectiveDurationS(take.durationS, actualDuration);
          const keepBusy = busy?.id === take.id && busy.kind === "keep";
          const killBusy = busy?.id === take.id && busy.kind === "kill";
          const tileBusy = busy?.id === take.id;
          const reasonId = `compare-reason-${reactId}-${index}`;
          const poster = isSafeMediaUrl(take.posterUrl) ? take.posterUrl : undefined;
          const cost = take.costLabel ?? (typeof take.costUsd === "number" && Number.isFinite(take.costUsd) ? usd(take.costUsd) : null);
          const meta = [take.resolution, take.slot ? `Slot ${take.slot}` : null, take.preset, take.look, take.version].filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0,
          );

          return (
            <article
              key={`${take.id}-${index}`}
              className={`compare-tile ${playableEntry ? "" : "unavailable"} ${take.verdict === "kept" ? "kept" : take.verdict === "killed" ? "killed" : ""}`.trim()}
              aria-label={`Take ${LETTERS[index] ?? index + 1}: ${take.label || take.id}`}
            >
              <div className="compare-media">
                {playableEntry ? (
                  <video
                    ref={(element) => {
                      if (element) mediaRefs.current.set(take.id, element);
                      else mediaRefs.current.delete(take.id);
                    }}
                    src={take.videoUrl ?? undefined}
                    poster={poster}
                    muted
                    playsInline
                    preload="metadata"
                    aria-label={`${take.label} video`}
                  />
                ) : (
                  <div className="compare-placeholder">
                    <Ban />
                    <span>{entry.reason ?? "This take cannot be compared."}</span>
                  </div>
                )}
                <span className="compare-letter" aria-hidden="true">
                  {LETTERS[index] ?? index + 1}
                </span>
                <span className="compare-verdict">{verdictBadge(take)}</span>
                {mediaError && (
                  <div className="compare-tile-error" role="alert">
                    <Ban />
                    <span>{mediaError}</span>
                  </div>
                )}
              </div>

              <div className="compare-body">
                <div className="compare-label" title={take.label}>
                  {take.label || take.id}
                </div>
                <div className="compare-meta num">
                  {shownDuration > 0 && <span>{secs(shownDuration)}</span>}
                  {meta.map((item, metaIndex) => (
                    <span key={`${item}-${metaIndex}`} title={item}>
                      {item}
                    </span>
                  ))}
                  {cost && (
                    <span title={take.costBasis ?? undefined}>
                      {cost}
                      {take.costBasis ? ` · ${take.costBasis}` : ""}
                    </span>
                  )}
                </div>

                {(!playableEntry || tileBusy) && <div className="compare-reason" id={reasonId}>{!playableEntry ? entry.reason ?? "This take cannot be compared." : "Wait for the verdict to finish saving."}</div>}
                {actionError && (
                  <div className="field-error" role="alert">
                    <CircleAlert size={13} /> {actionError}
                  </div>
                )}

                {renderNotes?.(take)}
                <div className="compare-actions">
                  <Button
                    size="sm"
                    className={take.verdict === "kept" ? "toggle-on" : ""}
                    icon={<Star fill={take.verdict === "kept" ? "currentColor" : "none"} />}
                    loading={keepBusy}
                    disabled={!playableEntry || tileBusy}
                    aria-describedby={!playableEntry || tileBusy ? reasonId : undefined}
                    onClick={() => void runVerdict("keep", take)}
                    aria-label={`Keep take ${LETTERS[index] ?? index + 1}: ${take.label || take.id}`}
                  >
                    {take.verdict === "kept" ? "Kept" : "Keep"}
                  </Button>
                  <Button
                    size="sm"
                    variant={take.verdict === "killed" ? "default" : "ghost"}
                    className={take.verdict === "killed" ? "toggle-off" : ""}
                    icon={<Ban />}
                    loading={killBusy}
                    disabled={!playableEntry || tileBusy}
                    aria-describedby={!playableEntry || tileBusy ? reasonId : undefined}
                    onClick={() => void runVerdict("kill", take)}
                    aria-label={`Kill take ${LETTERS[index] ?? index + 1}: ${take.label || take.id}`}
                  >
                    {take.verdict === "killed" ? "Killed" : "Kill"}
                  </Button>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {(!canCompare || durationS <= 0 || playable.length === 0) && (
        <div className="compare-reason" id={`compare-transport-reason-${reactId}`}>
          {!canCompare ? "Select at least two playable takes for shared playback." : "Waiting for video duration."}
        </div>
      )}
      <div className="compare-transport" role="group" aria-label="Shared comparison playback">
        <Button
          variant="primary"
          size="sm"
          icon={snapshot.playing ? <Pause /> : allEnded ? <RotateCcw /> : <Play />}
          onClick={togglePlayback}
          disabled={!canCompare}
          aria-describedby={!canCompare ? `compare-transport-reason-${reactId}` : undefined}
          aria-label={toggleLabel}
        >
          {snapshot.playing ? "Pause" : allEnded ? "Replay" : "Play all"}
        </Button>

        <input
          className="compare-seek"
          type="range"
          min={0}
          max={Math.max(durationS, 0)}
          step={0.05}
          value={Math.min(Math.max(snapshot.timeS, 0), Math.max(durationS, 0))}
          onChange={(event) => seek(Number(event.currentTarget.value))}
          disabled={!canCompare || durationS <= 0}
          aria-describedby={!canCompare || durationS <= 0 ? `compare-transport-reason-${reactId}` : undefined}
          aria-label="Seek all takes"
          aria-valuetext={`${formatTimecode(snapshot.timeS)} of ${formatTimecode(durationS)}`}
        />

        <span className="compare-time num" aria-live="off">
          {formatTimecode(snapshot.timeS)} <span className="faint">/ {formatTimecode(durationS)}</span>
        </span>

        <label className="compare-listen" htmlFor={listenId}>
          {audibleId ? <Volume2 /> : <VolumeX />}
          <span className="compare-listen-label">Listen</span>
          <select id={listenId} value={audibleId} onChange={(event) => listen(event.currentTarget.value)} disabled={playable.length === 0} aria-describedby={playable.length === 0 ? `compare-transport-reason-${reactId}` : undefined}>
            <option value="">All muted</option>
            {playable.map((entry, index) => (
              <option key={entry.take.id} value={entry.take.id}>
                {LETTERS[index] ?? index + 1} — {entry.take.label || entry.take.id}
              </option>
            ))}
          </select>
        </label>
      </div>
    </section>
  );
}

export default CompareTakes;
