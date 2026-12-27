import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api, posterOutput, type Episode, type Slot, type SlotRunEstimate, type SlotState } from "../lib/api";
import { usd } from "../lib/format";
import { episodeProduceNextStep } from "../lib/episode-next-step";
import { batchExposureBasis } from "../lib/batch-exposure";
import { slotEditQueue } from "../lib/slot-edit-queue";
import { Button, Dialog, Field, useStudio } from "./ui";
import { SlotPriceReview } from "./SlotPriceReview";
import "./batch-run.css";

type BatchItem = {
  slotId: string; position: number; estimate: SlotRunEstimate & { exposureBasis?: { seconds: number | null; resolution: string; requested: boolean } }; exposureUsd: number;
  state: string; voiceJobId: string | null; videoJobId: string | null; reason: string | null; freshEstimate: SlotRunEstimate | null;
};
type Batch = {
  id: string; state: string; capUsd: number | null; exposureUsd: number; reservedUsd: number;
  headroom: { period: string; resetsAt: string; minimaxUsd: number | null; elevenlabsChars: number | null }; items: BatchItem[];
};

const activeStatuses = new Set(["waiting", "queued", "submitting", "submitted", "processing", "downloading"]);
const stateLabels: Record<SlotState, string> = { empty: "Draft", ready: "Ready", voice: "Voice", rendering: "Rendering", review: "Review", kept: "Kept" };

export function BatchRun({ episode, selectedSlotId, onSelectSlot, refresh }: {
  episode: Episode; selectedSlotId: string | null; onSelectSlot: (id: string) => void;
  refresh: () => void | Promise<void>;
}) {
  const { status, openTake } = useStudio();
  const [selected, setSelected] = useState<string[]>([]);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [open, setOpen] = useState(false);
  const [cap, setCap] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setVersion] = useState(0);
  const base = `/api/episodes/${episode.id}/batches`;
  const queueFor = (slot: Slot) => slotEditQueue(slot.id, async (patch) => {
    const result = await api<{ episode: Episode }>(`/api/slots/${slot.id}`, { method: "PATCH", body: patch });
    return result.episode.slots.find((item) => item.id === slot.id) as unknown as Record<string, unknown> | undefined;
  });

  useEffect(() => {
    let alive = true;
    api<{ batch: Batch | null }>(`${base}/latest`).then((result) => {
      if (!alive) return;
      setBatch(result.batch);
      if (result.batch?.capUsd != null) setCap(String(result.batch.capUsd));
      else if (result.batch) setCap(String(Math.min(result.batch.exposureUsd, result.batch.headroom.minimaxUsd ?? Infinity)));
    }).catch((err: Error) => alive && setError(err.message));
    return () => { alive = false; };
  }, [base]);

  useEffect(() => {
    if (!batch || batch.state === "reviewed" || busy) return;
    const timer = window.setInterval(() => {
      void api<{ batch: Batch | null }>(`${base}/latest`).then((result) => {
        if (result.batch?.id === batch.id) setBatch(result.batch);
      }).catch(() => { /* The existing outcome remains visible until the next refresh. */ });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [base, batch?.id, batch?.state, busy]);

  const slotIds = episode.slots.map((slot) => slot.id).join(",");
  useEffect(() => {
    const unsubscribe = episode.slots.map((slot) => {
      const queue = queueFor(slot);
      let refreshing = false;
      return queue.subscribe(() => {
        setVersion((value) => value + 1);
        if (queue.needsRefresh && !refreshing) {
          refreshing = true;
          const revision = queue.revision;
          void Promise.resolve(refresh()).then(() => queue.refreshed(revision)).finally(() => { refreshing = false; });
        }
      });
    });
    return () => unsubscribe.forEach((fn) => fn());
    // A queue outlives its editor; subscribe again only when the slot list changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slotIds]);

  const reason = (slot: Slot) => {
    const queue = queueFor(slot);
    return episodeProduceNextStep({
      busy: slot.takes.some((job) => activeStatuses.has(job.status)),
      saving: queue.hasPendingEdits, saveError: !!queue.error,
      citation: !!slot.citation.trim(), script: !!slot.script.trim(), character: !!slot.preset_id,
      ready: !!status?.ready, minimax: !!status?.keys.minimax.present, elevenlabs: !!status?.keys.elevenlabs.present,
      estimateLoading: false, estimateError: null, blockers: slot.blockers, priced: true,
    });
  };
  const readySlots = episode.slots.filter((slot) => !reason(slot));
  const validSelection = selected.filter((id) => readySlots.some((slot) => slot.id === id));

  const review = async (ids: string[]) => {
    setError(null);
    setBusy(true);
    try {
      if (!ids.length || ids.some((id) => !readySlots.some((slot) => slot.id === id))) {
        throw new Error("Wait for edits to save and select ready slots.");
      }
      const result = await api<{ batch: Batch }>(`${base}/review`, { body: { slotIds: ids } });
      setBatch(result.batch);
      setCap(String(Math.min(result.batch.exposureUsd, result.batch.headroom.minimaxUsd ?? Infinity)));
      setOpen(true);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };

  const completePrices = !!batch && batch.items.every((item) =>
    item.estimate.voice && (item.estimate.video ?? item.estimate.customVideo));
  const videoUsd = completePrices
    ? batch!.items.reduce((sum, item) => sum + item.exposureUsd - item.estimate.voice!.estimate.totalUsd, 0)
    : null;
  const characters = completePrices
    ? batch!.items.reduce((sum, item) => sum + item.estimate.voice!.estimate.units.value, 0)
    : null;
  const capNumber = Number(cap);
  const capTooLow = !!batch && (!cap.trim() || !Number.isFinite(capNumber) || capNumber < batch.exposureUsd);
  const capTooHigh = !!batch && batch.headroom.minimaxUsd != null && capNumber > batch.headroom.minimaxUsd + 1e-9;
  const headroomExceeded = !!batch && (videoUsd == null || characters == null || (batch.headroom.minimaxUsd != null && videoUsd > batch.headroom.minimaxUsd + 1e-9) ||
    (batch.headroom.elevenlabsChars != null && characters > batch.headroom.elevenlabsChars));
  const changedEdits = !!batch && batch.items.some((item) => {
    const slot = episode.slots.find((s) => s.id === item.slotId);
    return !slot || queueFor(slot).hasPendingEdits || !!queueFor(slot).error;
  });
  const drop = batch?.items.slice().sort((a, b) => b.exposureUsd - a.exposureUsd)[0];
  const queue = async () => {
    if (!batch || capTooLow || capTooHigh || headroomExceeded || changedEdits) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ batch: Batch }>(`${base}/${batch.id}/queue`, { body: { capUsd: capNumber } });
      setBatch(result.batch);
      await refresh();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };
  const remaining = batch?.items
    .filter((item) => ["refused", "needs_review", "not_admitted"].includes(item.state))
    .map((item) => item.slotId) ?? [];

  return <>
    <div className="batch-toolbar">
      <Button size="sm" onClick={() => setSelected(readySlots.map((slot) => slot.id))} disabled={!readySlots.length}>Select all ready</Button>
      <Button size="sm" variant="primary" loading={busy && !open} disabled={!validSelection.length}
        onClick={() => void review(validSelection)}>Review batch ({validSelection.length})</Button>
      {batch && <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>Latest batch</Button>}
      {error && !open && <div className="field-error">{error}</div>}
    </div>
    <div className="ep-scenes-list">
      {episode.slots.map((slot) => {
        const step = reason(slot);
        const kept = slot.takes.find((job) => job.id === slot.kept_job_id);
        const poster = kept && posterOutput(kept)?.url;
        return <div className="batch-slot" key={slot.id}>
          <label className="batch-check">
            <input type="checkbox" checked={validSelection.includes(slot.id)} disabled={!!step}
              onChange={(event) => setSelected((ids) => event.target.checked
                ? [...ids, slot.id] : ids.filter((id) => id !== slot.id))}
              aria-label={`Select slot ${slot.position}`} />
          </label>
          <button className={`scene-item ${selectedSlotId === slot.id ? "on" : ""}`} onClick={() => onSelectSlot(slot.id)}>
            <span className="scene-thumb">{poster ? <><img src={poster} alt="" /><span className="n">{slot.position}</span></> : slot.position}</span>
            <span className="grow scene-meta" style={{ minWidth: 0 }}>
              <span className="small strong truncate" style={{ display: "block" }}>{slot.preset?.name ?? "No character"}</span>
              <span className="xs faint truncate" style={{ display: "block" }}>{slot.script || slot.shot_fields?.action || "Empty slot"}</span>
              <span className="xs faint">{stateLabels[slot.state]} · {step?.reason ?? "Ready for batch"}</span>
            </span>
          </button>
        </div>;
      })}
    </div>
    {createPortal(<div className="batch-dialog-root"><Dialog open={open && !!batch} onClose={() => setOpen(false)} title={batch?.state === "reviewed" ? "Review batch" : "Batch results"} wide
      footer={<>
        <Button variant="ghost" onClick={() => setOpen(false)}>Close</Button>
        {batch?.state === "reviewed" ? <Button variant="primary" loading={busy}
          disabled={capTooLow || capTooHigh || headroomExceeded || changedEdits} onClick={() => void queue()}>Queue batch</Button> :
          remaining.length > 0 && <Button onClick={() => void review(remaining)} loading={busy}>Re-review remaining</Button>}
      </>}>
      {batch && <div className="batch-review stack">
        {batch.state === "reviewed" ? <>
          <p>Review the estimates before queuing. Final charges depend on provider usage.</p>
          <div className="batch-summary">
            <div><span>Reserved at admission (maximum exposure)</span><strong title={String(batch.exposureUsd)}>{usd(batch.exposureUsd)}</strong></div>
            <div className="xs muted">Monthly caps reset {new Date(batch.headroom.resetsAt).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })} (UTC)</div>
            <div><span>MiniMax headroom this month</span><strong title={batch.headroom.minimaxUsd == null ? undefined : String(batch.headroom.minimaxUsd)}>{batch.headroom.minimaxUsd == null ? "Guard off" : usd(batch.headroom.minimaxUsd)}</strong></div>
            <div><span>ElevenLabs headroom this month</span><strong>{batch.headroom.elevenlabsChars == null ? "Guard off" : `${batch.headroom.elevenlabsChars.toLocaleString()} characters`}</strong></div>
          </div>
          <p className="small muted">This batch would reserve up to <span title={videoUsd == null ? undefined : String(videoUsd)}>{usd(videoUsd)}</span> for MiniMax and {characters == null ? "—" : characters.toLocaleString()} ElevenLabs characters.</p>
          <Field label="Batch spending cap (USD)" hint="The cap limits the reviewed maximum exposure, not the final charge.">
            <input className="input" type="number" min="0" max={batch.headroom.minimaxUsd ?? undefined} step="0.000001" value={cap} onChange={(event) => setCap(event.target.value)} />
          </Field>
          {(capTooLow || capTooHigh || headroomExceeded || changedEdits) && <div className="field-error">
            {changedEdits ? "Wait for slot edits to save and review again." : headroomExceeded ? "This batch exceeds provider headroom." : capTooHigh ? "The cap exceeds MiniMax headroom." : "Maximum exposure exceeds the batch cap."}
            {drop && !changedEdits ? ` Remove slot ${drop.position} first, then review the selection again.` : ""}
          </div>}
          {batch.items.map((item) => <div key={item.slotId} className="batch-details">
            <strong>Slot {item.position} · <span title={String(item.exposureUsd)}>{usd(item.exposureUsd)}</span> maximum exposure</strong>
            <div className="small muted">{batchExposureBasis(item.estimate.exposureBasis)}</div>
          </div>)}
        </> : <>
          <p>Some slots may be admitted while others need attention. Admitted jobs continue independently.</p>
          <div className="batch-summary">
            <div><span>Recorded open reservations</span><strong title={String(batch.reservedUsd)}>{usd(batch.reservedUsd)}</strong></div>
            <div><span>Reviewed maximum</span><strong title={String(batch.exposureUsd)}>{usd(batch.exposureUsd)}</strong></div>
          </div>
          {batch.items.some((item) => item.state === "unknown") && <p className="small muted">An unknown outcome may have exposure that is not yet reflected in the recorded reservations.</p>}
          {batch.items.map((item) => <div className="batch-result" key={item.slotId}>
            <strong>Slot {item.position} · {item.state.replaceAll("_", " ")}</strong>
            {item.reason && <div className="small muted">{item.reason}</div>}
            {item.freshEstimate && <details>
              <summary>Fresh estimate — review required</summary>
              <SlotPriceReview value={item.freshEstimate} action="run" />
            </details>}
            <div className="row wrap">
              {item.voiceJobId && <Button size="sm" variant="ghost" onClick={() => openTake(item.voiceJobId!)}>Voice {item.voiceJobId}</Button>}
              {item.videoJobId && <Button size="sm" variant="ghost" onClick={() => openTake(item.videoJobId!)}>Video {item.videoJobId}</Button>}
            </div>
          </div>)}
        </>}
        {error && <div className="field-error">{error}</div>}
      </div>}
    </Dialog></div>, document.body)}
  </>;
}
