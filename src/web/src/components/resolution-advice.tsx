// I08: shared advisory resolution panel. It compares the three I07B quote amounts the server
// returned and shows the keep-rate evidence/scenarios. It never submits, keeps, upgrades or
// changes a cap; changing the form is an explicit operator click.

import type { ResolutionAdviceDto } from "../lib/api";
import { usd } from "../lib/format";
import { Button, Field } from "./ui";

const CHOICE_LABEL = { preview768: "Preview 768P", direct2K: "Direct 2K" } as const;
const pct = (v: number | null | undefined) => (v == null ? "—" : `${+(v * 100).toFixed(2)}%`);

export type ResolutionAdvicePanelProps = {
  advice: ResolutionAdviceDto | null | undefined;
  /** Optional basis line (e.g. the provisional 15 s pending-voice ceiling behind planned advice). */
  basisNote?: string | null;
  /** Explicit strategy currently selected in the form (for the "your choice" line). */
  currentChoice: "preview768" | "direct2K";
  assumed: string;
  onAssumedChange: (value: string) => void;
  assumedError?: string | null;
  /** Set the EXISTING form control; only called from the explicit button. */
  onUseRecommendation?: (choice: "preview768" | "direct2K") => void;
  disabled?: boolean;
};

export function ResolutionAdvicePanel({
  advice,
  basisNote,
  currentChoice,
  assumed,
  onAssumedChange,
  assumedError,
  onUseRecommendation,
  disabled,
}: ResolutionAdvicePanelProps) {
  return (
    <div className="panel-section" aria-label="Resolution advice">
      <div className="panel-title">
        <span>Resolution advice</span>
        <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>advisory only</span>
      </div>

      <Field
        label="Assumed keep rate"
        optional
        error={assumedError}
        hint="Share of previews you expect to keep — quote-only and always labelled assumed, never measured."
      >
        <div className="row" style={{ gap: 6 }}>
          <input
            className="input"
            inputMode="decimal"
            placeholder="e.g. 60"
            value={assumed}
            disabled={disabled}
            onChange={(e) => onAssumedChange(e.target.value)}
            style={{ maxWidth: 110 }}
          />
          <span className="xs faint">%</span>
        </div>
      </Field>

      {!advice ? (
        <div className="xs faint">Advice appears once this request has a fresh price.</div>
      ) : (
        <>
          <div className="row between" style={{ alignItems: "flex-start" }}>
            <span className="stack" style={{ gap: 2 }}>
              <span className="small strong">
                {advice.target === "768P" ? "768P-only shot" : `Recommended: ${CHOICE_LABEL[advice.recommendation]}`}
              </span>
              <span className="xs faint">
                {advice.explicit.isExplicit
                  ? `Your choice: ${CHOICE_LABEL[advice.explicit.choice!]} — preserved.`
                  : `Your form choice: ${CHOICE_LABEL[currentChoice]}. The form is authoritative; the recommendation never switches it.`}
              </span>
            </span>
            {onUseRecommendation && advice.recommendation !== currentChoice && (
              <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onUseRecommendation(advice.recommendation)}>
                Use recommendation
              </Button>
            )}
          </div>

          <div className="stack" style={{ gap: 3 }}>
            <div className="row between xs">
              <span className="muted">Preview 768P now</span>
              <span className="num">{usd(advice.amounts.preview768MicroUsd / 1_000_000)}</span>
            </div>
            <div className="row between xs">
              <span className="muted">Direct 2K now</span>
              <span className="num">{usd(advice.amounts.direct2KMicroUsd / 1_000_000)}</span>
            </div>
            <div className="row between xs">
              <span className="muted">
                Conditional finishing {advice.target === "768P" ? "(not used for a 768P final)" : ""}
              </span>
              <span className="num">{advice.target === "768P" ? "—" : usd(advice.amounts.regenerationMicroUsd / 1_000_000)}</span>
            </div>
          </div>

          {advice.target === "2K" && (
            <div className="xs faint">
              {advice.finishing.availability === "unavailable"
                ? `Finishing unavailable: ${advice.finishing.reason ?? "this source is not eligible."}`
                : `Break-even keep rate: ${
                    advice.breakEven.kind === "finite"
                      ? pct(advice.breakEven.keepRate)
                      : advice.breakEven.kind === "preview_always_cheaper"
                        ? "preview always cheaper"
                        : advice.breakEven.kind === "direct_always_cheaper"
                          ? "direct always cheaper"
                          : "not applicable"
                  }. Ties recommend Direct 2K.`}
            </div>
          )}

          {basisNote && <div className="xs faint">{basisNote}</div>}

          <div className="xs faint">
            {advice.keepRate.basis === "measured"
              ? `${advice.keepRate.label} (${pct(advice.keepRate.rate)}).`
              : advice.keepRate.basis === "assumed"
                ? `Assumed keep rate ${pct(advice.keepRate.rate)} (not measured).`
                : "No measured keep rate (fewer than 10 reviewed matching shots)."}
            {advice.identity.reason ? ` ${advice.identity.reason}` : ""}
          </div>

          {advice.scenarios.length > 0 && (
            <div className="stack" style={{ gap: 2 }}>
              {advice.scenarios.map((s) => (
                <div key={s.label} className="row between xs">
                  <span className="muted">{s.label}: preview + finishing ≈ {usd(s.previewExpectedMicroUsd / 1_000_000)}</span>
                  <span className="num">{CHOICE_LABEL[s.cheaper]} cheaper</span>
                </div>
              ))}
            </div>
          )}

          <div className="xs" style={{ lineHeight: 1.45 }}>
            {advice.rationale.slice(0, 2).map((line) => (
              <div key={line}>{line}</div>
            ))}
            <div className="faint">Advisory only. Nothing is generated, kept, upgraded or spent automatically.</div>
          </div>
        </>
      )}
    </div>
  );
}
