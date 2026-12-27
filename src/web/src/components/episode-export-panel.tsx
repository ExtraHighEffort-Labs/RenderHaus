import { useEffect, useMemo, useState } from "react";
import type { ContactSheetExportDto, KeptAssetExportDto } from "../../../shared/delivery-contracts";
import { ApiError } from "../lib/api";
import { keptSlotChoices, requestContactSheet, requestKeptAssetExport } from "../lib/delivery-export";
import { Button } from "./ui";
import "./delivery-export.css";

export type EpisodeExportEpisode = {
  id: string;
  title: string;
  slots: Array<{ id: string; position: number; kept_job_id: string | null; preset?: { name: string } | null }>;
};

export type EpisodeExportPanelProps = {
  episode: EpisodeExportEpisode;
  /** Optional controlled selection of current kept job ids; omitted = panel state. */
  selectedJobIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  onContactSheet?: (result: ContactSheetExportDto) => void;
  onAssetsExported?: (result: KeptAssetExportDto) => void;
  disabled?: boolean;
  disabledReason?: string | null;
  className?: string;
};

type MissingDetail = { position: number; jobId: string; reason: string };

function errorDetails(e: unknown): { message: string; missing: MissingDetail[] } {
  const message = (e as Error).message;
  if (e instanceof ApiError && e.body && Array.isArray((e.body as any).missing)) {
    return { message, missing: (e.body as any).missing };
  }
  return { message, missing: [] };
}

/**
 * Standalone I11 episode export panel. It lists the current kept slot choices, lets the user
 * select a subset (one per slot, always sorted by slot position) and explicitly exports a
 * contact sheet or the kept assets. Nothing is exported automatically on mount.
 */
export function EpisodeExportPanel({
  episode,
  selectedJobIds,
  onSelectionChange,
  onContactSheet,
  onAssetsExported,
  disabled,
  disabledReason,
  className = "",
}: EpisodeExportPanelProps) {
  const choices = useMemo(() => keptSlotChoices(episode), [episode]);
  const choiceKey = choices.map((c) => c.jobId).join("|");
  const [ownSelected, setOwnSelected] = useState<string[]>(() => choices.map((c) => c.jobId));
  const [busy, setBusy] = useState<"contact" | "assets" | null>(null);
  const [error, setError] = useState<{ message: string; missing: MissingDetail[] } | null>(null);
  const [contact, setContact] = useState<ContactSheetExportDto | null>(null);
  const [assets, setAssets] = useState<KeptAssetExportDto | null>(null);

  useEffect(() => {
    const valid = new Set(choices.map((c) => c.jobId));
    setOwnSelected((prev) => prev.filter((id) => valid.has(id)));
  }, [episode.id, choiceKey]);

  useEffect(() => {
    if (selectedJobIds !== undefined) setOwnSelected(selectedJobIds.filter((id) => choices.some((c) => c.jobId === id)));
  }, [selectedJobIds?.join("|")]);

  const selected = selectedJobIds !== undefined ? selectedJobIds.filter((id) => choices.some((c) => c.jobId === id)) : ownSelected;
  const selectedSet = new Set(selected);
  const isDisabled = !!disabled;

  function update(next: string[]) {
    if (selectedJobIds === undefined) setOwnSelected(next);
    onSelectionChange?.(next);
  }

  function toggle(jobId: string) {
    update(selectedSet.has(jobId) ? selected.filter((id) => id !== jobId) : [...selected, jobId]);
  }

  async function runContact() {
    setBusy("contact");
    setError(null);
    try {
      const out = await requestContactSheet(episode.id, selected);
      setContact(out);
      onContactSheet?.(out);
    } catch (e) {
      setError(errorDetails(e));
    } finally {
      setBusy(null);
    }
  }

  async function runAssets() {
    setBusy("assets");
    setError(null);
    try {
      const out = await requestKeptAssetExport(episode.id);
      setAssets(out);
      onAssetsExported?.(out);
    } catch (e) {
      setError(errorDetails(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className={`de-episode-export ${className}`.trim()} aria-labelledby="de-export-title">
      <div className="de-head">
        <div>
          <h3 id="de-export-title">Episode export</h3>
          <p className="de-sub">Local contact sheet and provenance-aware kept-asset export. Nothing is generated until you choose an export.</p>
        </div>
      </div>
      {disabled && disabledReason && <p className="de-note de-warn">{disabledReason}</p>}
      <fieldset className="de-slot-list" disabled={isDisabled || !!busy}>
        <legend>Current kept takes</legend>
        {!choices.length && <p className="de-note">No current kept video takes. Keep a take in a slot before exporting.</p>}
        {choices.map((c) => (
          <label key={c.jobId} className="de-slot-row">
            <input type="checkbox" checked={selectedSet.has(c.jobId)} onChange={() => toggle(c.jobId)} />
            <span className="de-slot-label">{c.label}</span>
            <span className="de-mono">{c.jobId}</span>
          </label>
        ))}
      </fieldset>
      <div className="de-actions">
        <Button variant="primary" loading={busy === "contact"} disabled={isDisabled || !!busy || !selected.length} onClick={() => void runContact()}>
          Export contact sheet
        </Button>
        <Button variant="default" loading={busy === "assets"} disabled={isDisabled || !!busy || !choices.length} onClick={() => void runAssets()}>
          Export kept assets
        </Button>
        <Button variant="ghost" disabled={isDisabled || !!busy || !choices.length} onClick={() => update(choices.map((c) => c.jobId))}>
          Select all kept
        </Button>
      </div>
      <div aria-live="polite" aria-busy={!!busy}>
        {error && (
          <div className="de-error-block">
            <p className="de-note de-error">{error.message}</p>
            {!!error.missing.length && (
              <ul className="de-missing">
                {error.missing.map((m) => (
                  <li key={`${m.position}-${m.jobId}`}>
                    Slot {m.position} · {m.jobId}: {m.reason}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {contact && (
        <div className="de-result">
          <h4>Contact sheet ready</h4>
          <p className="de-note">
            {contact.slots.length} slot{contact.slots.length === 1 ? "" : "s"} · {contact.width}×{contact.height} · 4 columns
          </p>
          <div className="de-actions">
            <a className="de-link" href={contact.pngUrl} target="_blank" rel="noreferrer">
              Open PNG
            </a>
            <a className="de-link" href={contact.pngUrl} download>
              Download PNG
            </a>
            <a className="de-link" href={contact.manifestUrl} target="_blank" rel="noreferrer">
              Open JSON manifest
            </a>
            <a className="de-link" href={contact.manifestUrl} download>
              Download manifest
            </a>
          </div>
        </div>
      )}
      {assets && (
        <div className="de-result">
          <h4>Kept assets exported</h4>
          <p className="de-note">
            {assets.items.length} file{assets.items.length === 1 ? "" : "s"} + manifest
            {assets.missing.length ? ` · slots without a kept take: ${assets.missing.join(", ")}` : ""}
          </p>
          <ul className="de-files">
            {assets.items.map((item) => (
              <li key={item.job_id}>
                <a className="de-link" href={item.url} download>
                  Slot {item.position} · {item.character ?? item.job_id}
                </a>
                <span className="de-mono">{item.sha256.slice(0, 12)}…</span>
              </li>
            ))}
          </ul>
          <div className="de-actions">
            <a className="de-link" href={assets.manifest_url} target="_blank" rel="noreferrer">
              Open JSON manifest
            </a>
            <a className="de-link" href={assets.manifest_url} download>
              Download manifest
            </a>
          </div>
        </div>
      )}
    </section>
  );
}
