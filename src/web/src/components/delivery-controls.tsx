import { useEffect, useMemo, useState } from "react";
import type { JobDeliveryDto, DeliverySoundtrackDto } from "../../../shared/delivery-contracts";
import { api, type Job } from "../lib/api";
import { requestDelivery } from "../lib/delivery-export";
import { Button } from "./ui";
import "./delivery-export.css";

export type DeliveryControlsProps = {
  jobId: string;
  /** Current job DTO from the shared core; its additive `delivery` field has availability. */
  job?: Job | null;
  /** Optional initial delivery state when a parent already has it. */
  initialDelivery?: JobDeliveryDto | null;
  onJobUpdated?: (job: Job) => void;
  disabled?: boolean;
  disabledReason?: string | null;
  className?: string;
};

/**
 * Standalone I11 delivery controls. The user explicitly chooses H3 native audio or the frozen
 * voice reference; nothing is generated from an effect. No price is shown because this is a
 * local rebuild with zero provider charge.
 */
export function DeliveryControls({ jobId, job, initialDelivery, onJobUpdated, disabled, disabledReason, className = "" }: DeliveryControlsProps) {
  const [delivery, setDelivery] = useState<JobDeliveryDto | null>(job?.delivery ?? initialDelivery ?? null);
  const [busy, setBusy] = useState<DeliverySoundtrackDto | null>(null);
  const [loading, setLoading] = useState(!job?.delivery && !initialDelivery);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (job?.delivery) setDelivery(job.delivery);
  }, [job?.id, job?.delivery]);

  useEffect(() => {
    if (job?.delivery || initialDelivery) return;
    let live = true;
    setLoading(true);
    api<{ job: Job }>(`/api/jobs/${encodeURIComponent(jobId)}`)
      .then((r) => {
        if (live && r.job.delivery) setDelivery(r.job.delivery);
      })
      .catch((e) => live && setError((e as Error).message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [jobId, job?.delivery, initialDelivery]);

  const variants = useMemo(() => [...(delivery?.variants ?? [])].sort((a, b) => b.createdAt - a.createdAt), [delivery]);
  const availability = delivery?.availability;
  const isDisabled = !!disabled || loading;
  const h3 = availability?.h3 ?? { available: false, reason: "Delivery availability is not loaded for this take." };
  const voice = availability?.voice ?? { available: false, reason: "Delivery availability is not loaded for this take." };

  async function choose(soundtrack: DeliverySoundtrackDto) {
    setBusy(soundtrack);
    setError(null);
    setNotice(null);
    try {
      const out = await requestDelivery(jobId, soundtrack);
      setDelivery(out.delivery);
      onJobUpdated?.(out.job);
      setNotice(out.reused ? `${soundtrack === "h3" ? "H3 native-audio" : "Frozen voice"} delivery reused verified version ${out.variant.id}.` : `Created ${soundtrack === "h3" ? "H3 native-audio" : "frozen voice"} delivery version ${out.variant.id}.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className={`de-delivery ${className}`.trim()} aria-labelledby="de-delivery-title">
      <div className="de-head">
        <div>
          <h3 id="de-delivery-title">Local delivery</h3>
          <p className="de-sub">Rebuilt on this computer from the verified provider raw segments. No provider call or charge.</p>
        </div>
      </div>
      {disabled && disabledReason && <p className="de-note de-warn">{disabledReason}</p>}
      {loading && <p className="de-note">Loading delivery availability…</p>}
      <fieldset className="de-choice-grid" disabled={isDisabled || !!busy}>
        <legend className="de-sr">Choose delivery audio</legend>
        <div className={`de-choice ${delivery?.selectedId && variants.find((v) => v.id === delivery.selectedId)?.soundtrack === "h3" ? "is-selected" : ""}`}>
          <div className="de-choice-title">H3 native audio</div>
          <p>Restores the provider take's own audio from the raw segments.</p>
          {!h3.available && <p className="de-note">{h3.reason}</p>}
          <Button variant="default" block loading={busy === "h3"} disabled={isDisabled || !!busy || !h3.available} onClick={() => void choose("h3")} aria-label="Rebuild with H3 native audio">
            Use H3 audio
          </Button>
        </div>
        <div className={`de-choice ${delivery?.selectedId && variants.find((v) => v.id === delivery.selectedId)?.soundtrack === "voice" ? "is-selected" : ""}`}>
          <div className="de-choice-title">Frozen voice reference</div>
          <p>Applies the take's saved voice reference locally, padding silence; the line is never clipped.</p>
          {!voice.available && <p className="de-note">{voice.reason}</p>}
          <Button variant="default" block loading={busy === "voice"} disabled={isDisabled || !!busy || !voice.available} onClick={() => void choose("voice")} aria-label="Rebuild with the frozen voice reference">
            Use frozen voice
          </Button>
        </div>
      </fieldset>
      <div aria-live="polite" aria-busy={!!busy}>
        {notice && <p className="de-note">{notice}</p>}
        {error && <p className="de-note de-error">{error}</p>}
      </div>
      <div className="de-versions">
        <h4>Delivery versions</h4>
        {!variants.length && <p className="de-note">No local delivery variant has been built yet. The original take remains available.</p>}
        {variants.map((v, i) => (
          <div key={v.id} className={`de-version ${v.selected ? "is-selected" : ""}`}>
            <div>
              <strong>Version {variants.length - i}</strong> <span className="de-pill">{v.soundtrack === "h3" ? "H3 audio" : "Voice"}</span>
              {v.selected && <span className="de-pill de-pill-on">selected</span>}
              <div className="de-meta">
                {v.durationS.toFixed(2)} s · {v.width ?? "?"}×{v.height ?? "?"} · sha {v.sha256.slice(0, 12)}…
              </div>
            </div>
            <a className="de-link" href={v.url} target="_blank" rel="noreferrer">
              Open
            </a>
          </div>
        ))}
      </div>
    </section>
  );
}
