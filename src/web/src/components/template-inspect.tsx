// Exact-request inspector for motion-template shots (spec §3.1 "Inspect request"):
// compiled final prompt, mode, duration/resolution/ratio, ordered media, template/look/
// compiler versions, full cost lines with basis and warnings, and quote status.
// Presentational only — the parent owns fetching and the quote-review state.

import { useState } from "react";
import { ChevronDown, Clock3, FileAudio, ImageIcon, ShieldCheck, TriangleAlert } from "lucide-react";
import { usd } from "../lib/format";
import type { CompilePresetResponse, EstimatePresetResponse } from "../lib/api";
import type { QuoteFlow, ReviewedQuote } from "../lib/template-form-state";

const quoteCountdown = (quote: ReviewedQuote, now: number): string => {
  const ms = quote.expiresAt - now;
  if (ms <= 0) return "expired";
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
};

const BASIS_LABEL: Record<string, string> = {
  audio: "matched to the voice take",
  explicit: "explicit duration",
  "worst-case-pending": "worst case while the voice renders",
};

export function TemplateInspect({
  compiled,
  flow,
  now,
  error,
}: {
  compiled: CompilePresetResponse | null;
  flow: QuoteFlow;
  now: number;
  error: string | null;
}) {
  const [open, setOpen] = useState(false);
  const quote = flow.phase === "reviewed" || flow.phase === "stale" ? flow.quote : null;
  const c = compiled;
  return (
    <div className="tpl-inspect">
      <button type="button" className="tpl-inspect-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="row" style={{ gap: 7 }}>
          <ShieldCheck size={14} />
          <span className="strong" style={{ fontSize: 13 }}>Inspect exact request</span>
        </span>
        <span className="row" style={{ gap: 8 }}>
          {quote && (
            <span className={`badge outline ${quote.expiresAt - now <= 0 ? "danger" : ""}`}>
              <Clock3 size={11} /> {quoteCountdown(quote, now)}
            </span>
          )}
          <ChevronDown size={15} className="faint" style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform var(--t) var(--ease)" }} />
        </span>
      </button>

      {open && (
        <div className="tpl-inspect-body stack sm">
          {error && (
            <div className="tpl-inspect-error">
              <TriangleAlert size={13} /> {error}
            </div>
          )}
          {!error && !c && <div className="xs faint">Complete the form to compile the exact request.</div>}

          {c && (
            <>
              <div className="tpl-facts">
                <span><span className="faint">Mode</span><b>{c.compiled.mode === "ref2va" ? "Reference" : "Text only"}</b></span>
                <span><span className="faint">Duration</span><b className="num">{c.compiled.params.duration}s{c.validation.duration.provisional ? "*" : ""}</b></span>
                <span><span className="faint">Ratio</span><b>{c.compiled.params.ratio}</b></span>
                <span><span className="faint">Creation</span><b>{c.compiled.params.resolution}</b></span>
                <span><span className="faint">Target</span><b>{c.validation.resolution.target}{c.validation.resolution.policy === "preview_first" ? " · preview first" : " · direct"}</b></span>
                <span><span className="faint">Basis</span><b>{BASIS_LABEL[c.validation.duration.basis] ?? c.validation.duration.basis}</b></span>
              </div>
              {c.validation.duration.provisional && (
                <div className="xs faint">* The voice take is still rendering; 15s is reserved and the exact duration resolves before submission.</div>
              )}

              <div>
                <div className="menu-label">Ordered media</div>
                {c.compiled.orderedMedia.length ? (
                  c.compiled.orderedMedia.map((m) => (
                    <div key={`${m.role}-${m.order}`} className="tpl-media-row">
                      <span className="badge outline num">{m.order}</span>
                      <span className="row" style={{ gap: 6 }}>
                        {m.role === "reference_image" ? <ImageIcon size={13} className="faint" /> : <FileAudio size={13} className="faint" />}
                        {m.role === "reference_image" ? "Reference image" : "Reference audio"}
                      </span>
                      <span className="mono faint truncate">{m.id.length > 24 ? `${m.id.slice(0, 12)}…${m.id.slice(-8)}` : m.id}</span>
                    </div>
                  ))
                ) : (
                  <div className="xs faint">No references — text-only shot.</div>
                )}
              </div>

              <div>
                <div className="menu-label">Versions</div>
                <div className="xs muted" style={{ lineHeight: 1.7 }}>
                  Template <b>{c.compiled.templateSnapshot.id}</b> v{c.compiled.templateSnapshot.version}
                  {" · "}compiler <b>{c.compiled.templateSnapshot.compilerVersion}</b>
                  {c.compiled.lookSnapshot && (
                    <>{" · "}look <b>{c.compiled.lookSnapshot.lookName || c.compiled.lookSnapshot.lookRevisionId}</b> <span className="mono faint">{c.compiled.lookSnapshot.lookRevisionId.slice(0, 14)}…</span></>
                  )}
                </div>
              </div>

              <div>
                <div className="menu-label">Final prompt sent to MiniMax-H3</div>
                <pre className="tpl-prompt">{c.compiled.finalPrompt}</pre>
              </div>
            </>
          )}

          {quote && (
            <div>
              <div className="menu-label">Cost basis · quote {quote.quoteId.slice(0, 14)}…</div>
              <table className="tpl-cost">
                <tbody>
                  {quote.estimate.lines.map((l, i) => (
                    <tr key={i}>
                      <td>{l.label}</td>
                      <td className="num">{l.qty} {l.unit}</td>
                      <td className="num">${l.rate.toFixed(4)}</td>
                      <td className="num">{usd(l.usd)}</td>
                    </tr>
                  ))}
                  <tr className="tpl-cost-total">
                    <td colSpan={3}>Total</td>
                    <td className="num">{usd(quote.estimate.totalUsd)}</td>
                  </tr>
                </tbody>
              </table>
              <div className="xs faint" style={{ marginTop: 6, lineHeight: 1.6 }}>
                Rates {quote.basis.rateVersion} (checked {quote.basis.rateCheckedAtIsoDate}) · {quote.basis.referenceImages} reference image{quote.basis.referenceImages === 1 ? "" : "s"}
                {quote.basis.audioReady ? " · voice audio ready" : quote.basis.duration.provisional ? " · voice pending" : " · no voice reference"}
              </div>
              {quote.estimate.notes.map((n) => (
                <div key={n} className="xs faint">{n}</div>
              ))}
            </div>
          )}

          {flow.phase === "estimating" && <div className="xs faint">Compiling and pricing the current request…</div>}

          {(c?.warnings.length || quote?.warnings.length || flow.phase === "stale") && (
            <div className="stack" style={{ gap: 6 }}>
              {flow.phase === "stale" && (
                <div className="tpl-inspect-error">
                  <TriangleAlert size={13} /> {flow.reason}
                </div>
              )}
              {[...(c?.warnings ?? []), ...(quote?.warnings ?? [])].map((w) => (
                <div key={w} className="xs" style={{ color: "var(--warning)" }}>{w}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
