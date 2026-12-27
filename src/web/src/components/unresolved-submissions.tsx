import { useCallback, useEffect, useId, useRef, useState } from "react";
import "./unresolved-submissions.css";

// I09C standalone operator component. It owns its CSS and wire types so I09B can mount it in
// Settings → Budget & rates without sharing mutable page state. It never reads or stores keys,
// never auto-fills an evidence ID, never auto-retries a paid call and never refreshes on a
// timer (the only mutations are explicit operator actions).

export type UnresolvedAttemptDto = {
  segmentIndex: number;
  attemptIndex: number;
  state: string;
  evidence: string;
  providerTaskId: string | null;
  calculatedMicroUsd: number | null;
  reconciledAt: number | null;
};

export type ManualZeroAuditDto = {
  at: number;
  actor: string;
  reason: string;
  billingReference: string;
  amountReleasedUsd: number;
  charactersReleased: number;
  knownChargeUsd: number;
  jobSource: "dashboard" | "mcp";
};

export type UnresolvedSubmissionDto = {
  jobId: string;
  provider: "minimax" | "elevenlabs";
  kind: string;
  lane: string;
  label: string | null;
  jobStatus: string;
  source: "dashboard" | "mcp";
  createdAt: number;
  submittedAt: number | null;
  completedAt: number | null;
  model: string | null;
  requestedDurationS: number | null;
  requestedDurationsS: number[];
  requestedCharacters: number | null;
  knownChargeUsd: number;
  reservedUsd: number;
  inputCharactersHeld: number;
  characterState: string | null;
  reservationState: "open" | "released" | null;
  moneyResolved: boolean;
  state: string;
  unresolvedAttempts: UnresolvedAttemptDto[];
  attachedTaskIds: string[];
  manualZero: ManualZeroAuditDto | null;
  canReconcile: boolean;
  canManualZero: boolean;
  blockers: string[];
};

export type ReconcileEvidenceDto = {
  provider: "minimax" | "elevenlabs";
  providerTaskId: string;
  checkedAt: number;
  account: { verified: boolean; note: string };
  model: { expected: string | null; actual: string | null; verified: boolean };
  taskType: { expected: string | null; actual: string | null; verified: boolean };
  creationWindow: { startMs: number; endMs: number; actualMs: number | null; verified: boolean } | null;
  duration: { expectedS: number[]; actualS: number | null; segmentIndex: number | null; verified: boolean } | null;
  content: {
    verified: boolean;
    reason: string;
    scriptSha256?: string;
    scriptLength?: number;
    historyItemId?: string;
    requestId?: string;
    credits?: number | null;
    manifestSha256?: string;
  };
  status: string | null;
  usage: {
    outputSeconds?: number;
    inputSeconds?: number;
    credits?: number | null;
    characters?: number | null;
    characterCountChangeFrom?: number | null;
    characterCountChangeTo?: number | null;
    listCostMicroUsd?: number | null;
    rateVersion?: string | null;
    reportedCredits?: number | null;
    effectivePlanEstimateMicroUsd?: number | null;
  } | null;
};

export type ReconcileResultDto = {
  jobId: string;
  outcome: string;
  matched: boolean;
  reason: string;
  evidence: ReconcileEvidenceDto | null;
};

export type ManualZeroResultDto = {
  jobId: string;
  idempotent: boolean;
  audit: ManualZeroAuditDto;
};

export type UnresolvedSubmissionsProps = {
  /** Optional preloaded rows (server DTO). The component still offers an explicit Refresh. */
  initialJobs?: UnresolvedSubmissionDto[];
  /** Called after a successful verify/close so the host page can refresh its own data. */
  onChanged?: (jobId: string, action: "verify" | "manual-zero") => void;
  /** Optional host navigation; omit to render no "Open job" affordance. */
  onOpenJob?: (jobId: string) => void;
  /** Where the existing Settings provider-key cards live. Keys are never entered here. */
  settingsHref?: string;
  apiBase?: string;
  title?: string;
  className?: string;
};

/** Pure UI contract helper (also useful to a host page for its own submit-button state). */
export function manualZeroReady(reason: string, billingReference: string, confirmed: boolean): boolean {
  return !!reason.trim() && !!billingReference.trim() && confirmed;
}

function usd(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "$0.00";
  if (Math.abs(value) < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function chars(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString("en-US") : "—";
}

function when(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function stateLabel(state: string): string {
  switch (state) {
    case "running":
      return "Running";
    case "partial":
      return "Partial charge · unresolved remainder";
    case "unknown":
      return "Outcome unknown";
    case "characters_held":
      return "Characters held";
    case "operator_closed":
      return "Operator-recorded no-charge closure";
    case "operator_closed_characters_held":
      return "No-charge recorded · characters held";
    default:
      return "Unresolved";
  }
}

function failureNotice(message: string): string {
  return message;
}

export function UnresolvedSubmissions({
  initialJobs,
  onChanged,
  onOpenJob,
  settingsHref = "/settings/providers",
  apiBase = "",
  title = "Unresolved submissions",
  className = "",
}: UnresolvedSubmissionsProps) {
  const [jobs, setJobs] = useState<UnresolvedSubmissionDto[]>(initialJobs ?? []);
  const [loading, setLoading] = useState(initialJobs == null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [taskIds, setTaskIds] = useState<Record<string, string>>({});
  const [taskErrors, setTaskErrors] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, ReconcileResultDto>>({});
  const [busy, setBusy] = useState<Record<string, "verify" | "manual-zero" | undefined>>({});
  const [zeroFor, setZeroFor] = useState<UnresolvedSubmissionDto | null>(null);
  const [zeroReason, setZeroReason] = useState("");
  const [zeroReference, setZeroReference] = useState("");
  const [zeroConfirmed, setZeroConfirmed] = useState(false);
  const [zeroError, setZeroError] = useState<string | null>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const headingId = useId();

  const request = useCallback(
    async <T,>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> => {
      const res = await fetch(`${apiBase}${path}`, {
        method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
        headers: {
          "X-H3-Studio": "1",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { error: text };
      }
      if (!res.ok) throw new Error(data.message ?? data.error ?? res.statusText);
      return data as T;
    },
    [apiBase],
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await request<{ jobs: UnresolvedSubmissionDto[] }>("/api/reconciliation/unresolved");
      setJobs(r.jobs);
    } catch (e) {
      setError(failureNotice((e as Error).message));
    } finally {
      setLoading(false);
    }
  }, [request]);

  useEffect(() => {
    void refresh();
    // Explicitly no interval: this component never mutates or polls on a timer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (zeroFor) reasonRef.current?.focus();
  }, [zeroFor]);

  const verify = async (job: UnresolvedSubmissionDto) => {
    const taskId = (taskIds[job.jobId] ?? "").trim();
    if (!taskId) {
      setTaskErrors((m) => ({ ...m, [job.jobId]: "Paste a provider task/request ID first." }));
      return;
    }
    setTaskErrors((m) => ({ ...m, [job.jobId]: "" }));
    setBusy((m) => ({ ...m, [job.jobId]: "verify" }));
    setNotice(null);
    try {
      const r = await request<{ result: ReconcileResultDto }>(`/api/jobs/${encodeURIComponent(job.jobId)}/reconcile`, {
        body: { providerTaskId: taskId },
      });
      setResults((m) => ({ ...m, [job.jobId]: r.result }));
      if (r.result.outcome === "recovered") {
        setNotice("Provider history verified the request and recovered the existing audio read-only. No new paid task was created.");
      } else if (r.result.outcome === "attached") {
        setNotice("Task verified and attached. Polling/download resumes read-only; no new paid task was created.");
      } else if (r.result.outcome === "recovery_failed") {
        setNotice(r.result.reason);
      }
      onChanged?.(job.jobId, "verify");
      await refresh();
    } catch (e) {
      setTaskErrors((m) => ({ ...m, [job.jobId]: failureNotice((e as Error).message) }));
    } finally {
      setBusy((m) => ({ ...m, [job.jobId]: undefined }));
    }
  };

  const openZero = (job: UnresolvedSubmissionDto) => {
    setZeroFor(job);
    setZeroReason("");
    setZeroReference("");
    setZeroConfirmed(false);
    setZeroError(null);
  };

  const closeZero = () => {
    if (busy[zeroFor?.jobId ?? ""] === "manual-zero") return;
    setZeroFor(null);
  };

  const submitZero = async () => {
    if (!zeroFor || !manualZeroReady(zeroReason, zeroReference, zeroConfirmed)) return;
    const job = zeroFor;
    setBusy((m) => ({ ...m, [job.jobId]: "manual-zero" }));
    setZeroError(null);
    try {
      const r = await request<{ result: ManualZeroResultDto }>(`/api/jobs/${encodeURIComponent(job.jobId)}/reconcile-zero`, {
        body: { reason: zeroReason.trim(), billingReference: zeroReference.trim() },
      });
      setNotice(
        r.result.idempotent
          ? "This exact operator-recorded closure already existed; nothing was applied or released twice."
          : "Operator-recorded no-charge closure appended. Known confirmed charges were kept; raw ElevenLabs characters were not freed.",
      );
      setZeroFor(null);
      onChanged?.(job.jobId, "manual-zero");
      await refresh();
    } catch (e) {
      setZeroError(failureNotice((e as Error).message));
    } finally {
      setBusy((m) => ({ ...m, [job.jobId]: undefined }));
    }
  };

  const totalReserved = jobs.reduce((a, j) => a + j.reservedUsd, 0);
  const totalChars = jobs.reduce((a, j) => a + j.inputCharactersHeld, 0);

  return (
    <section className={`us-root ${className}`.trim()} aria-labelledby={headingId}>
      <header className="us-head">
        <div>
          <h3 className="us-title" id={headingId}>
            {title}
          </h3>
          <p className="us-sub">
            Unknown or incomplete provider outcomes. Verification below is read-only and never creates another paid task. A manual no-charge closure is an
            operator record — not a provider refund, and not proof that a request never ran.
          </p>
        </div>
        <button type="button" className="us-btn us-btn-ghost" onClick={() => void refresh()} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      <div className="us-summary" aria-live="polite">
        <span>
          <strong>{jobs.length}</strong> unresolved
        </span>
        <span>
          <strong>{usd(totalReserved)}</strong> reserved exposure
        </span>
        <span>
          <strong>{chars(totalChars)}</strong> raw ElevenLabs characters held
        </span>
      </div>

      <p className="us-keys">
        Provider keys are managed only in{" "}
        <a href={settingsHref}>Settings → Providers</a>. The only key needed here is the existing provider key for the read-only verification; never paste a
        key into this panel.
      </p>

      {error ? (
        <div className="us-banner us-banner-bad" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="us-banner us-banner-ok" role="status">
          {notice}
        </div>
      ) : null}

      {!loading && !jobs.length ? (
        <div className="us-empty">
          <strong>Nothing unresolved.</strong>
          <span>Every job has a confirmed outcome or a recorded operator closure.</span>
        </div>
      ) : null}

      <ul className="us-list">
        {jobs.map((job) => {
          const result = results[job.jobId];
          const jobBusy = busy[job.jobId];
          return (
            <li className="us-item" key={job.jobId}>
              <div className="us-item-head">
                <div className="us-item-title">
                  <strong>{job.label || job.jobId}</strong>
                  <span className="us-mono">{job.jobId}</span>
                </div>
                <div className="us-badges">
                  <span className="us-badge">{job.provider === "minimax" ? "MiniMax" : "ElevenLabs"}</span>
                  <span className="us-badge">{job.kind}</span>
                  <span className={`us-badge ${job.state === "running" ? "warn" : ""}`}>{stateLabel(job.state)}</span>
                  {job.source === "mcp" ? <span className="us-badge warn">MCP</span> : null}
                </div>
              </div>

              <dl className="us-facts">
                <div>
                  <dt>Known confirmed charge</dt>
                  <dd>{usd(job.knownChargeUsd)}</dd>
                </div>
                <div>
                  <dt>Unresolved reserved exposure</dt>
                  <dd>{usd(job.reservedUsd)}</dd>
                </div>
                <div>
                  <dt>Raw characters held</dt>
                  <dd>{chars(job.inputCharactersHeld)}</dd>
                </div>
                <div>
                  <dt>Model / requested amount</dt>
                  <dd>
                    {job.model ?? "Unknown model"}
                    {job.requestedCharacters != null
                      ? ` · ${chars(job.requestedCharacters)} chars`
                      : job.requestedDurationsS.length
                        ? ` · ${job.requestedDurationsS.join(" + ")} s`
                        : ""}
                  </dd>
                </div>
                <div>
                  <dt>Job state</dt>
                  <dd>
                    {job.jobStatus} · created {when(job.createdAt)}
                  </dd>
                </div>
                <div>
                  <dt>Reservation</dt>
                  <dd>
                    {job.reservationState ?? "none"}
                    {job.provider === "elevenlabs" && job.characterState ? ` · characters ${job.characterState}` : ""}
                  </dd>
                </div>
              </dl>

              {job.blockers.length ? (
                <ul className="us-blockers">
                  {job.blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              ) : null}

              {job.manualZero ? (
                <div className="us-audit">
                  <strong>Operator-recorded closure</strong>
                  <span>
                    {when(job.manualZero.at)} · {job.manualZero.actor} · released {usd(job.manualZero.amountReleasedUsd)} · known charge kept{" "}
                    {usd(job.manualZero.knownChargeUsd)} · characters released {chars(job.manualZero.charactersReleased)} · job origin{" "}
                    {job.manualZero.jobSource === "mcp" ? "MCP" : "dashboard"}
                  </span>
                  <span>
                    Reason: {job.manualZero.reason} · Provider billing reference: <span className="us-mono">{job.manualZero.billingReference}</span>
                  </span>
                </div>
              ) : null}

              {job.canReconcile ? (
                <div className="us-verify">
                  <label htmlFor={`us-task-${job.jobId}`}>Provider task ID</label>
                  <div className="us-verify-row">
                    <input
                      id={`us-task-${job.jobId}`}
                      className="us-input us-mono"
                      value={taskIds[job.jobId] ?? ""}
                      onChange={(e) => {
                        const value = e.target.value;
                        setTaskIds((m) => ({ ...m, [job.jobId]: value }));
                        setTaskErrors((m) => ({ ...m, [job.jobId]: "" }));
                        setResults((m) => {
                          if (!m[job.jobId]) return m;
                          const next = { ...m };
                          delete next[job.jobId];
                          return next;
                        });
                      }}
                      placeholder="Paste the provider task/request ID (never auto-filled)"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={jobBusy === "verify"}
                    />
                    <button
                      type="button"
                      className="us-btn us-btn-primary"
                      onClick={() => void verify(job)}
                      disabled={jobBusy === "verify" || !(taskIds[job.jobId] ?? "").trim()}
                    >
                      {jobBusy === "verify" ? "Verifying…" : "Verify read-only"}
                    </button>
                  </div>
                  {taskErrors[job.jobId] ? (
                    <p className="us-inline-error" role="alert">
                      {taskErrors[job.jobId]}
                    </p>
                  ) : null}
                  <p className="us-hint">
                    MiniMax's documented query returns output metadata only, never the original prompt/media, so a new MiniMax task ID stays unresolved. An
                    ElevenLabs history item can prove the frozen script/model/voice and recover the existing audio read-only.
                  </p>
                </div>
              ) : null}

              {result ? (
                <div className={`us-result ${result.matched ? "ok" : "warn"}`} aria-live="polite">
                  <div className="us-result-head">
                    <strong>{result.matched ? "Verified" : "Not attached"}</strong>
                    <span className="us-mono">{result.outcome}</span>
                  </div>
                  <p>{result.reason}</p>
                  {result.evidence ? (
                    <dl className="us-evidence">
                      <div>
                        <dt>Account</dt>
                        <dd>{result.evidence.account.verified ? "verified" : "not proven"} — {result.evidence.account.note}</dd>
                      </div>
                      <div>
                        <dt>Model</dt>
                        <dd>
                          {result.evidence.model.expected ?? "—"} → {result.evidence.model.actual ?? "—"} {result.evidence.model.verified ? "✓" : "✗"}
                        </dd>
                      </div>
                      <div>
                        <dt>Task type</dt>
                        <dd>
                          {result.evidence.taskType.expected ?? "—"} → {result.evidence.taskType.actual ?? "—"}{" "}
                          {result.evidence.taskType.verified ? "✓" : "✗"}
                        </dd>
                      </div>
                      <div>
                        <dt>Creation window</dt>
                        <dd>
                          {result.evidence.creationWindow
                            ? `${when(result.evidence.creationWindow.actualMs)} · allowed ${when(result.evidence.creationWindow.startMs)} – ${when(
                                result.evidence.creationWindow.endMs,
                              )}`
                            : "not established"}
                        </dd>
                      </div>
                      <div>
                        <dt>Requested duration</dt>
                        <dd>
                          {result.evidence.duration
                            ? `${result.evidence.duration.expectedS.join(" + ") || "—"} s → ${result.evidence.duration.actualS ?? "—"} s`
                            : "not applicable"}
                        </dd>
                      </div>
                      <div>
                        <dt>Content identity</dt>
                        <dd>
                          {result.evidence.content.verified ? "verified" : "not proven"} — {result.evidence.content.reason}
                        </dd>
                      </div>
                      {result.evidence.content.manifestSha256 ? (
                        <div>
                          <dt>Frozen binding</dt>
                          <dd className="us-mono">{result.evidence.content.manifestSha256.slice(0, 16)}…</dd>
                        </div>
                      ) : null}
                    </dl>
                  ) : null}
                </div>
              ) : null}

              <div className="us-actions">
                {onOpenJob ? (
                  <button type="button" className="us-btn us-btn-ghost" onClick={() => onOpenJob(job.jobId)}>
                    Open job
                  </button>
                ) : null}
                {job.canManualZero ? (
                  <button type="button" className="us-btn us-btn-danger" onClick={() => openZero(job)}>
                    Record no-charge closure…
                  </button>
                ) : null}
              </div>

              {job.inputCharactersHeld > 0 ? (
                <p className="us-char-note">
                  ElevenLabs raw characters stay conservatively held/consumed unless provider verification proves the request never ran. A $0 plan invoice,
                  refund or cancelled/failed status is not that proof.
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>

      {zeroFor ? (
        <div className="us-overlay" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && closeZero()}>
          <div
            className="us-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`us-zero-title-${zeroFor.jobId}`}
            onKeyDown={(e) => e.key === "Escape" && closeZero()}
          >
            <div className="us-dialog-head">
              <div>
                <h4 id={`us-zero-title-${zeroFor.jobId}`}>Record an operator no-charge closure</h4>
                <p>{zeroFor.label || zeroFor.jobId}</p>
              </div>
              <button type="button" className="us-btn us-btn-ghost" onClick={closeZero} aria-label="Close dialog">
                Close
              </button>
            </div>

            <dl className="us-facts us-dialog-facts">
              <div>
                <dt>Known confirmed charge (kept)</dt>
                <dd>{usd(zeroFor.knownChargeUsd)}</dd>
              </div>
              <div>
                <dt>Unresolved monetary remainder</dt>
                <dd>{usd(zeroFor.reservedUsd)}</dd>
              </div>
              <div>
                <dt>Raw characters held after closure</dt>
                <dd>{chars(zeroFor.inputCharactersHeld)}</dd>
              </div>
            </dl>

            <div className="us-warning">
              <strong>This does not refund or erase anything.</strong> It appends an immutable operator audit record and closes only the unresolved monetary
              remainder. Known confirmed charges stay. ElevenLabs raw input characters are <em>not</em> freed merely because the plan invoice/refund is $0; they
              remain held/consumed unless provider verification proves the request never ran. Failed/cancelled status is not a refund claim.
            </div>

            <label className="us-field" htmlFor={`us-zero-reason-${zeroFor.jobId}`}>
              Reason
              <textarea
                id={`us-zero-reason-${zeroFor.jobId}`}
                ref={reasonRef}
                className="us-input us-textarea"
                value={zeroReason}
                onChange={(e) => setZeroReason(e.target.value)}
                maxLength={1000}
                rows={3}
                placeholder="What did the provider billing record show, and why is this portion a no-charge outcome?"
              />
            </label>
            <label className="us-field" htmlFor={`us-zero-ref-${zeroFor.jobId}`}>
              Provider billing reference
              <input
                id={`us-zero-ref-${zeroFor.jobId}`}
                className="us-input us-mono"
                value={zeroReference}
                onChange={(e) => setZeroReference(e.target.value)}
                maxLength={200}
                placeholder="Invoice, statement line, billing console reference or support case"
                autoComplete="off"
              />
            </label>
            <label className="us-confirm">
              <input type="checkbox" checked={zeroConfirmed} onChange={(e) => setZeroConfirmed(e.target.checked)} />
              <span>
                I checked the provider billing record and explicitly confirm this operator-recorded no-charge closure. I understand known charges are retained and
                raw ElevenLabs characters are not freed by this action.
              </span>
            </label>

            {zeroError ? (
              <p className="us-inline-error" role="alert">
                {zeroError}
              </p>
            ) : null}

            <div className="us-dialog-actions">
              <button type="button" className="us-btn us-btn-ghost" onClick={closeZero} disabled={busy[zeroFor.jobId] === "manual-zero"}>
                Cancel
              </button>
              <button
                type="button"
                className="us-btn us-btn-danger"
                disabled={!manualZeroReady(zeroReason, zeroReference, zeroConfirmed) || busy[zeroFor.jobId] === "manual-zero"}
                onClick={() => void submitZero()}
              >
                {busy[zeroFor.jobId] === "manual-zero" ? "Recording…" : "Record no-charge closure"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default UnresolvedSubmissions;
