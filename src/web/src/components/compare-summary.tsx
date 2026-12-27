import { useEffect, useState } from "react";
import { api, type Job, type ReuseSetupDto } from "../lib/api";
import { loadSummary, makeSummaryInput, promptDiff, referenceLabels, summaryRows, type SummaryResult } from "../lib/library-compare-summary";
import type { CompareTake } from "../lib/compare-playback";

export function CompareSummary({ takes }: { takes: readonly CompareTake[] }) {
  const [results, setResults] = useState<SummaryResult[] | null>(null);
  const [all, setAll] = useState(false);
  const key = takes.map((take) => take.id).join("|");

  useEffect(() => {
    let active = true;
    setResults(null);
    void loadSummary(takes, async (id) => {
      const [reuse, detail] = await Promise.all([
        api<ReuseSetupDto>(`/api/jobs/${encodeURIComponent(id)}/reuse`),
        api<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`),
      ]);
      return makeSummaryInput(reuse, detail.job);
    }).then((values) => { if (active) setResults(values); });
    return () => { active = false; };
    // The IDs define the selected set; reopening Compare refreshes details.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const available = results?.flatMap((result, index) => result.input ? [{ index, input: result.input }] : []) ?? [];
  const rows = summaryRows(available.map(({ input }) => input));
  const baseline = results?.[0]?.input;
  return (
    <section className="card pad stack sm">
      <div className="row between">
        <strong>What changed</strong>
        <label className="xs"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show all</label>
      </div>
      {!results && <div className="xs faint">Loading comparison details…</div>}
      {results?.map((result, index) => result.error &&
        <div className="field-error" key={takes[index].id}>Details unavailable for take {String.fromCharCode(65 + index)}: {result.error}</div>,
      )}
      {rows.filter((row) => all || row.different).map((row) => (
        <div key={row.label} className="stack sm">
          <strong className="xs">{row.label}</strong>
          {available.map(({ input, index }, position) => <div className="small" key={takes[index].id} style={{ overflowWrap: "anywhere" }}>
            <strong>{String.fromCharCode(65 + index)}:</strong>{" "}
            {row.label === "Reference inputs" ? <>
              {input.references.length} {input.references.length === 1 ? "reference" : "references"}
              {referenceLabels(input.references, baseline?.references ?? []).map((reference, i) =>
                <div key={i} title={reference.sha256}>{reference.role} · {reference.sha256.slice(0, 8)}{baseline ? ` · ${reference.comparison}` : ""}</div>,
              )}
            </> : row.label === "Prompt" && index > 0 && baseline?.prompt != null && input.prompt != null
              ? promptDiff(baseline.prompt, input.prompt).map((part, i) => part.kind === "added"
                ? <ins key={i}>{part.text}</ins> : part.kind === "removed" ? <del key={i}>{part.text}</del> : <span key={i}>{part.text}</span>)
              : row.values[position]}
          </div>)}
        </div>
      ))}
    </section>
  );
}
