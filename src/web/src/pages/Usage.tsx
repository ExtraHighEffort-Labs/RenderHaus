import { useEffect, useMemo, useState } from "react";
import { AudioLines, ChartColumn, CircleAlert, Clapperboard, Download, Film, Layers, RefreshCw, Settings2, Star } from "lucide-react";
import { api, usePoll, type SpendReport, type UsageGroupDto } from "../lib/api";
import { KIND_LABEL, num, usd } from "../lib/format";
import { navigate, useRoute } from "../lib/router";
import { Button, Empty, Field, PageHead, Progress, Seg, Skeleton, Stat, StatusBadge, useStudio } from "../components/ui";

type Range = "7" | "30" | "90" | "all";
type GroupKey = "template" | "character" | "look" | "episode" | "slot";

const RANGE_DAYS: Record<Exclude<Range, "all">, number> = { "7": 7, "30": 30, "90": 90 };

const STATUS_OPTIONS = ["", "active", "waiting", "queued", "submitting", "submitted", "processing", "downloading", "succeeded", "failed", "canceled"];
const VERDICT_OPTIONS = ["", "kept", "killed", "superseded", "unreviewed"];

const microToUsd = (micro: number | null | undefined) => (micro == null ? null : micro / 1_000_000);

function SpendChart({ daily, days }: { daily: SpendReport["daily"]; days: number }) {
  const data = useMemo(() => {
    const key = (t: number) => new Date(t).toISOString().slice(0, 10);
    const out: { day: string; mm: number; el: number }[] = [];
    for (let i = days - 1; i >= 0; i--) out.push({ day: key(Date.now() - i * 86400000), mm: 0, el: 0 });
    const idx = new Map(out.map((o, i) => [o.day, i]));
    for (const row of daily) {
      const i = idx.get(row.day);
      if (i == null) continue;
      if (row.provider === "minimax") out[i].mm += row.usd;
      else out[i].el += row.usd;
    }
    return out;
  }, [daily, days]);
  const max = Math.max(0.01, ...data.map((d) => d.mm + d.el));
  const W = 800;
  const H = 220;
  const pad = { l: 44, r: 8, t: 10, b: 24 };
  const bw = (W - pad.l - pad.r) / data.length;
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const ticks = [0, max / 2, max];
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Daily spend">
      {ticks.map((t, i) => (
        <g key={i}>
          <line className="grid-line" x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} />
          <text x={pad.l - 8} y={y(t) + 4} textAnchor="end">{usd(t, t < 1 ? 2 : 0)}</text>
        </g>
      ))}
      {data.map((d, i) => {
        const x = pad.l + i * bw + bw * 0.18;
        const w = Math.max(2, bw * 0.64);
        const hm = (H - pad.t - pad.b) * (d.mm / max);
        const he = (H - pad.t - pad.b) * (d.el / max);
        return (
          <g key={d.day}>
            <title>{`${d.day}: MiniMax ${usd(d.mm)}, ElevenLabs ${usd(d.el, 4)}`}</title>
            {d.mm > 0 && <rect className="bar-mm" x={x} y={H - pad.b - hm} width={w} height={hm} rx={3} />}
            {d.el > 0 && <rect className="bar-el" x={x} y={H - pad.b - hm - Math.max(he, 2)} width={w} height={Math.max(he, 2)} rx={2} />}
            {(i === 0 || i === data.length - 1 || days <= 7 || i % Math.ceil(data.length / 6) === 0) && (
              <text x={x + w / 2} y={H - 6} textAnchor="middle">{new Date(d.day + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function GroupTable({ rows, empty }: { rows: UsageGroupDto[]; empty: string }) {
  if (!rows.length) return <Empty icon={<Layers />} title="No matching rows">{empty}</Empty>;
  return (
    <div className="card table-wrap">
      <table className="table">
        <thead>
          <tr><th>Group</th><th className="r">Jobs</th><th className="r">Confirmed</th><th className="r hide-m">Killed</th><th className="r hide-m">Pending / held</th></tr>
        </thead>
        <tbody>
          {rows.map((g) => (
            <tr key={`${g.key}:${g.label}:${g.version ?? ""}`}>
              <td>
                <div className="strong small">{g.label}</div>
                {g.key.startsWith("__") || g.label === "Unknown/Legacy" || g.label === "Unassigned" ? <span className="badge outline">{g.label}</span> : null}
              </td>
              <td className="r num">{g.jobs}</td>
              <td className="r num strong">{usd(g.confirmedUsd)}</td>
              <td className="r num hide-m">{usd(microToUsd(g.killedMicroUsd))}</td>
              <td className="r num hide-m">{usd(microToUsd(g.provisionalMicroUsd + g.reservedMicroUsd + g.unknownMicroUsd))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Usage() {
  const { openTake } = useStudio();
  const route = useRoute();
  const params = route.query;
  const range = (["7", "30", "90", "all"].includes(params.get("range") ?? "") ? params.get("range") : "30") as Range;
  const group = (["template", "character", "look", "episode", "slot"].includes(params.get("group") ?? "") ? params.get("group") : "template") as GroupKey;
  const [chartRange, setChartRange] = useState<7 | 30 | 90>(range === "all" ? 90 : Number(range) as 7 | 30 | 90);
  useEffect(() => setChartRange(range === "all" ? 90 : Number(range) as 7 | 30 | 90), [range]);
  const spendUrl = useMemo(() => {
    const p = new URLSearchParams(params.toString());
    p.delete("group");
    p.delete("range");
    if (range !== "all" && !p.get("createdFrom")) p.set("createdFrom", new Date(Date.now() - RANGE_DAYS[range] * 86400000).toISOString());
    const qs = p.toString();
    return `/api/spend${qs ? `?${qs}` : ""}`;
  }, [params, range]);
  const s = usePoll(() => api<SpendReport>(spendUrl), 8000, [spendUrl]);
  const d = s.data;
  const a = d?.analytics;
  const b = d?.budget;
  const prod = a?.production;
  const kept = a?.kept;
  const input = a?.inputQuantities;
  const groups = a?.groups;
  const options = d?.filterOptions;

  const setParam = (key: string, value: string | null) => {
    const p = new URLSearchParams(params.toString());
    if (!value || value === "all" && (key === "provider" || key === "verdict")) p.delete(key);
    else p.set(key, value);
    navigate(`/usage${p.toString() ? `?${p}` : ""}`, { replace: true });
  };
  const setRange = (next: Range) => {
    const p = new URLSearchParams(params.toString());
    p.delete("createdFrom");
    p.delete("createdTo");
    p.set("range", next);
    if (next !== "all") p.set("createdFrom", new Date(Date.now() - RANGE_DAYS[next] * 86400000).toISOString());
    navigate(`/usage?${p}`, { replace: true });
    setChartRange(next === "all" ? 90 : Number(next) as 7 | 30 | 90);
  };
  const clearFilters = () => navigate("/usage?range=30", { replace: true });
  const templateValue = params.get("motionPresetId") && params.get("motionPresetVersion") ? `${params.get("motionPresetId")}:${params.get("motionPresetVersion")}` : "";
  const setTemplate = (v: string) => {
    const p = new URLSearchParams(params.toString());
    p.delete("motionPresetId");
    p.delete("motionPresetVersion");
    if (v) {
      const [id, version] = v.split(":");
      p.set("motionPresetId", id);
      p.set("motionPresetVersion", version);
    }
    navigate(`/usage?${p}`, { replace: true });
  };
  const csv = () => {
    const href = spendUrl.replace("/api/spend", "/api/spend.csv");
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = `h3-studio-usage-${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
  };
  const groupRows: Record<GroupKey, UsageGroupDto[]> = {
    template: groups?.byTemplateVersion ?? [],
    character: groups?.byCharacter ?? [],
    look: groups?.byLook ?? [],
    episode: groups?.byEpisode ?? [],
    slot: groups?.bySlot ?? [],
  };
  const mm = groups?.byProvider.find((g) => g.key === "minimax");
  const el = groups?.byProvider.find((g) => g.key === "elevenlabs");
  const killedJobs = groups?.byVerdict.find((g) => g.key === "killed")?.jobs ?? 0;
  const ratio = kept?.costPerKeptVideoSecondUsd ?? null;
  const ratioUnknown = kept == null || kept.finalVideos === 0 || kept.totalSeconds === 0 || kept.unknownDurations > 0;
  const ratioBadge = kept && kept.unknownDurations > 0 ? "Unknown duration" : kept && !kept.ratioExact ? "Incomplete charges" : null;

  if (!d && s.loading)
    return (
      <>
        <PageHead title="Usage" sub="Loading full-history analytics…" />
        <div className="grid cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} h={120} r={14} />)}</div>
      </>
    );

  return (
    <>
      <PageHead
        title="Usage"
        sub="Full-history, read-only accounting across MiniMax and ElevenLabs. Confirmed spend, unresolved exposure and kept-final seconds are separate; unknown is never shown as zero."
        actions={<Button icon={<Download />} onClick={csv} disabled={!d}>Export CSV</Button>}
      />

      {s.error && (
        <div className="notice danger" style={{ marginBottom: 14 }}>
          <CircleAlert />
          <div className="grow"><strong>Couldn't load Usage</strong><span>{s.error}</span></div>
          <Button size="sm" icon={<RefreshCw />} onClick={() => void s.refresh()}>Retry</Button>
        </div>
      )}

      {d && (
        <>
          <section className="card" style={{ marginBottom: 16 }}>
            <div className="card-body stack">
              <div className="row between">
                <div><h3 className="card-title">Filters</h3><p className="card-desc">Filters intersect. The URL keeps the selection; CSV uses the same full-history scope.</p></div>
                <Button size="sm" variant="ghost" onClick={clearFilters}>Clear</Button>
              </div>
              <div className="grid cols-4 keep-2">
                <Field label="Provider">
                  <select className="select" value={params.get("provider") ?? ""} onChange={(e) => setParam("provider", e.target.value || null)}>
                    <option value="">All providers</option>
                    <option value="minimax">MiniMax</option>
                    <option value="runway">Runway</option>
                    <option value="kling">Kling AI (Direct)</option>
                    <option value="google">Google AI</option>
                    <option value="xai">xAI Grok Imagine</option>
                    <option value="luma">Luma Labs</option>
                    <option value="openai">OpenAI GPT-Image</option>
                    <option value="bfl">Black Forest Labs</option>
                    <option value="elevenlabs">ElevenLabs</option>
                    <option value="fal">fal.ai</option>
                  </select>
                </Field>
                <Field label="Status">
                  <select className="select" value={params.get("status") ?? ""} onChange={(e) => setParam("status", e.target.value || null)}>
                    {STATUS_OPTIONS.map((v) => <option key={v || "all"} value={v}>{v ? v : "All statuses"}</option>)}
                  </select>
                </Field>
                <Field label="Verdict">
                  <select className="select" value={params.get("verdict") ?? ""} onChange={(e) => setParam("verdict", e.target.value || null)}>
                    {VERDICT_OPTIONS.map((v) => <option key={v || "all"} value={v}>{v ? v : "All verdicts"}</option>)}
                  </select>
                </Field>
                <Field label="Window" hint="UTC creation time">
                  <select className="select" value={range} onChange={(e) => setRange(e.target.value as Range)}>
                    <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="all">All history</option>
                  </select>
                </Field>
                <Field label="Template version">
                  <select className="select" value={templateValue} onChange={(e) => setTemplate(e.target.value)}>
                    <option value="">All templates</option>
                    {(options?.templates ?? []).map((o) => <option key={`${o.id}:${o.version}`} value={`${o.id}:${o.version}`}>{o.label} ({o.count})</option>)}
                  </select>
                </Field>
                <Field label="Character">
                  <select className="select" value={params.get("characterId") ?? ""} onChange={(e) => setParam("characterId", e.target.value || null)}>
                    <option value="">All characters</option>
                    {(options?.characters ?? []).map((o) => <option key={o.id} value={o.id}>{o.label} ({o.count})</option>)}
                  </select>
                </Field>
                <Field label="Look">
                  <select className="select" value={params.get("lookRevisionId") ?? ""} onChange={(e) => setParam("lookRevisionId", e.target.value || null)}>
                    <option value="">All looks</option>
                    {(options?.looks ?? []).map((o) => <option key={o.id} value={o.id}>{o.label} ({o.count})</option>)}
                  </select>
                </Field>
                <Field label="Episode">
                  <select className="select" value={params.get("episodeId") ?? ""} onChange={(e) => setParam("episodeId", e.target.value || null)}>
                    <option value="">All episodes</option>
                    {(options?.episodes ?? []).map((o) => <option key={o.id} value={o.id}>{o.label} ({o.count})</option>)}
                  </select>
                </Field>
                <Field label="Slot">
                  <select className="select" value={params.get("slotId") ?? ""} onChange={(e) => setParam("slotId", e.target.value || null)}>
                    <option value="">All slots</option>
                    {(options?.slots ?? []).map((o) => <option key={o.id} value={o.id}>{o.label} ({o.count})</option>)}
                  </select>
                </Field>
              </div>
            </div>
          </section>

          <div className="grid cols-4 keep-2">
            <Stat highlight label="Cost per kept second" icon={<Star />} value={ratioUnknown ? "Unknown" : usd(ratio, 4)} foot={`${num(kept?.totalSeconds ?? 0)} known kept s · ${num(kept?.knownDurations ?? 0)} final(s)${kept?.unknownDurations ? ` · ${kept.unknownDurations} unknown` : ""}${ratioBadge ? ` · ${ratioBadge}` : ""}`} />
            <Stat label="Confirmed production" icon={<ChartColumn />} value={usd(prod?.confirmedUsd)} foot={`${num(a?.completeness.counts.jobs ?? 0)} jobs · ${num(prod?.confirmedMicroUsd ?? 0)} µUSD`} />
            <Stat label="Killed spend" icon={<Film />} value={usd(prod?.killedUsd)} foot={`Current verdict · ${num(killedJobs)} killed job(s)`} />
            <Stat label="Reserved exposure" icon={<Settings2 />} value={usd(microToUsd(prod?.reservedMicroUsd))} foot={`${num(a?.completeness.counts.reservedJobs ?? 0)} open reservation(s)`} />
          </div>
          <div className="grid cols-4 keep-2" style={{ marginTop: 14 }}>
            <Stat label="Pending estimate" icon={<Layers />} value={usd(microToUsd(prod?.provisionalMicroUsd))} foot="Provisional, not confirmed" />
            <Stat label="Unknown exposure" icon={<CircleAlert />} value={usd(microToUsd(prod?.unknownMicroUsd))} foot={`${num(a?.completeness.counts.unknownJobs ?? 0)} unresolved job(s)`} />
            <Stat label="Submitted raw chars" icon={<AudioLines />} value={num(input?.rawInputCharacters ?? 0)} foot="ElevenLabs input characters" />
            <Stat
              label="Reported credits"
              icon={<AudioLines />}
              value={input?.reportedConsumptionCredits == null ? "Unknown" : num(input.reportedConsumptionCredits)}
              foot={`${input?.reportedConsumptionUnit ?? "credits"} · ${input?.reportedConsumptionEvidence ?? "unavailable"}`}
            />
          </div>
          <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: "wrap" }}>
            {a?.completeness.confirmedComplete ? <span className="badge success">Charges complete</span> : <span className="badge warning">Charges incomplete — badges below</span>}
            {kept?.unknownDurations ? <span className="badge warning">{kept.unknownDurations} kept duration(s) unknown</span> : <span className="badge success">Kept durations known</span>}
            {(prod?.legacyBaselineMicroUsd ?? 0) > 0 && <span className="badge outline">Legacy baseline {usd(prod?.legacyBaselineUsd)} — usage not reconstructed</span>}
            <span className="badge outline">Raw input chars and provider credits are distinct</span>
          </div>
          {a?.completeness.issues.length ? (
            <div className="notice warning" style={{ marginTop: 14 }}>
              <CircleAlert />
              <div className="grow"><strong>How exact is this view?</strong>{a.completeness.issues.map((issue) => <div className="small" key={issue}>{issue}</div>)}</div>
            </div>
          ) : null}

          <div className="split" style={{ marginTop: 16 }}>
            <section className="card">
              <div className="card-head">
                <div>
                  <h3 className="card-title">Daily recorded spend</h3>
                  <div className="legend" style={{ marginTop: 6 }}>
                    <span><i style={{ background: "var(--accent)" }} />MiniMax</span>
                    <span><i style={{ background: "var(--info)" }} />ElevenLabs</span>
                  </div>
                </div>
                <Seg value={String(chartRange) as "7" | "30" | "90"} onChange={(v) => setChartRange(Number(v) as 7 | 30 | 90)} options={[{ value: "7", label: "7d" }, { value: "30", label: "30d" }, { value: "90", label: "90d" }]} />
              </div>
              <div className="card-body"><SpendChart daily={d.daily} days={chartRange} /></div>
            </section>
            <section className="card">
              <div className="card-head">
                <div>
                  <h3 className="card-title">This month / monthly cap</h3>
                  <p className="card-desc">{b?.enabled ? "Submissions past a cap are refused." : "Off — no caps enforced."}</p>
                </div>
                <Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => navigate("/settings/budget")}>Edit</Button>
              </div>
              <div className="card-body stack lg">
                <div className="stack sm">
                  <div className="row between small"><span className="muted">MiniMax</span><span className="num strong">{usd(b?.minimaxUsedUsd)} <span className="faint">/ {usd(b?.minimaxUsd)}</span></span></div>
                  <Progress value={(b?.minimaxUsedUsd ?? 0) / Math.max(b?.minimaxUsd ?? 1, 1e-9)} />
                  <div className="xs faint num">{usd(b?.minimaxSettledUsd)} settled · {usd(b?.minimaxInFlightUsd)} reserved by running jobs</div>
                </div>
                <div className="stack sm">
                  <div className="row between small"><span className="muted">ElevenLabs</span><span className="num strong">{num(b?.elevenlabsUsedChars ?? 0)} <span className="faint">/ {num(b?.elevenlabsChars ?? 0)} chars</span></span></div>
                  <Progress value={(b?.elevenlabsUsedChars ?? 0) / Math.max(b?.elevenlabsChars ?? 1, 1)} />
                  <div className="xs faint num">{num(b?.elevenlabsSettledChars ?? 0)} settled · {num(b?.elevenlabsInFlightChars ?? 0)} reserved</div>
                </div>
                <div className="xs faint">Resets {b && new Date(b.resetsAt).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })} (UTC). Caps are operator settings; this read view never changes them.</div>
              </div>
            </section>
          </div>

          <div className="section-head"><h2 className="section-title">Providers & lanes</h2></div>
          <div className="grid cols-2">
            <div className="card table-wrap">
              <table className="table">
                <thead><tr><th>Provider</th><th className="r">Confirmed</th><th className="r hide-m">Jobs</th><th className="r hide-m">Killed</th></tr></thead>
                <tbody>
                  {[{ label: "MiniMax", g: mm }, { label: "ElevenLabs", g: el }].map(({ label, g }) => (
                    <tr key={label}><td>{label}</td><td className="r num strong">{usd(g?.confirmedUsd ?? 0)}</td><td className="r num hide-m">{g?.jobs ?? 0}</td><td className="r num hide-m">{usd(microToUsd(g?.killedMicroUsd))}</td></tr>
                  ))}
                </tbody>
              </table>
              <div className="card-foot"><span className="xs faint">Voice: {a?.voice.jobs ?? 0} job(s), {usd(a?.voice.confirmedUsd ?? 0)} counted once even when many videos reuse the file.</span></div>
            </div>
            <div className="card table-wrap">
              <table className="table">
                <thead><tr><th>Lane</th><th className="r">Confirmed</th><th className="r hide-m">Jobs</th><th className="r hide-m">Kept</th></tr></thead>
                <tbody>
                  {Object.entries(d.byLane).map(([lane, x]) => {
                    const confirmed = groups?.byLane.find((g) => g.key === lane)?.confirmedUsd ?? x.spentUsd;
                    return <tr key={lane}><td style={{ textTransform: "capitalize" }}>{lane === "desk" ? "Episodes" : lane}</td><td className="r num strong">{usd(confirmed)}</td><td className="r num hide-m">{x.jobs}</td><td className="r num hide-m">{x.kept}</td></tr>;
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="section-head">
            <h2 className="section-title">Frozen attribution</h2>
            <Seg value={group} onChange={(v) => setParam("group", v)} options={[
              { value: "template", label: "Template" }, { value: "character", label: "Character" }, { value: "look", label: "Look" },
              { value: "episode", label: "Episode" }, { value: "slot", label: "Slot" },
            ]} />
          </div>
          <GroupTable rows={groupRows[group]} empty="No jobs match this attribution and filter scope." />

          <div className="section-head"><h2 className="section-title">Kept finals & lineage</h2></div>
          <div className="grid cols-2">
            <section className="card">
              <div className="card-head"><div><h3 className="card-title">Kept final videos</h3><p className="card-desc">Actual delivered seconds; unknown durations never fall back to requested seconds.</p></div></div>
              <div className="card-body">
                {kept?.finals.length ? (
                  <div className="stack sm">
                    {kept.finals.slice(0, 20).map((f) => (
                      <button type="button" key={f.jobId} className="file-row" style={{ textAlign: "left", font: "inherit" }} onClick={() => openTake(f.jobId)}>
                        <span className="ficon"><Film size={15} /></span>
                        <span className="grow"><span className="strong small mono">{f.jobId}</span><span className="xs faint">{f.slotId ?? "No slot"} · {f.durationSeconds == null ? "Unknown duration" : `${f.durationSeconds.toFixed(2)} s`} · {f.durationSource}</span></span>
                      </button>
                    ))}
                    {kept.finals.length > 20 && <div className="xs faint">+ {kept.finals.length - 20} more kept finals (all included in totals/CSV).</div>}
                  </div>
                ) : <Empty icon={<Film />} title="No kept final video">Cost per kept second stays Unknown until a final is kept.</Empty>}
              </div>
            </section>
            <section className="card">
              <div className="card-head"><div><h3 className="card-title">Lineage chain cost</h3><p className="card-desc">Chain cost includes every charged attempt in the lineage; it is not the same as one job's charge.</p></div></div>
              <div className="card-body">
                {a?.lineages.length ? (
                  <div className="table-wrap">
                    <table className="table">
                      <thead><tr><th>Root</th><th className="r">Jobs</th><th className="r">Chain cost</th><th className="r hide-m">Killed</th><th className="r hide-m">Kept final</th></tr></thead>
                      <tbody>
                        {a.lineages.slice(0, 20).map((l) => (
                          <tr key={l.rootJobId}>
                            <td className="mono small" style={{ maxWidth: 220 }}><span className="truncate">{l.rootJobId}</span></td>
                            <td className="r num">{l.jobs}</td>
                            <td className="r num strong">{usd(l.chainConfirmedUsd)}</td>
                            <td className="r num hide-m">{usd(microToUsd(l.killedMicroUsd))}</td>
                            <td className="r hide-m">{l.keptFinalVideoId ? <Button size="sm" variant="ghost" onClick={() => openTake(l.keptFinalVideoId!)}>Open</Button> : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {a.lineages.length > 20 && <div className="xs faint" style={{ padding: 10 }}>Top 20 by chain cost; totals/CSV include all {a.lineages.length} lineages.</div>}
                  </div>
                ) : <Empty icon={<Layers />} title="No charged lineage">Charged attempts appear here after a job is admitted.</Empty>}
              </div>
            </section>
          </div>

          <div className="section-head">
            <h2 className="section-title">Filtered history</h2>
            <span className="xs faint num">Showing {d.jobs.length} of {d.jobsTotal}{d.jobsTruncated ? " (bounded diagnostic; CSV is complete)" : ""}</span>
          </div>
          {d.jobs.length ? (
            <div className="card table-wrap">
              <table className="table">
                <thead>
                  <tr><th>Job</th><th className="hide-m">Type</th><th>Status</th><th className="r hide-m">Estimate</th><th className="r">Job actual (this job only)</th></tr>
                </thead>
                <tbody>
                  {d.jobs.map((j) => (
                    <tr key={j.id} className="click" onClick={() => openTake(j.id)}>
                      <td style={{ maxWidth: 420 }}><div className="truncate strong small">{j.label ?? j.id}</div><div className="xs faint mono">{new Date(j.createdAt).toLocaleString()}</div></td>
                      <td className="hide-m muted small">{KIND_LABEL[j.kind] ?? j.kind} · {j.provider === "minimax" ? "MiniMax" : "ElevenLabs"}</td>
                      <td><StatusBadge job={j} /></td>
                      <td className="r num hide-m muted">{usd(j.estimateUsd)}</td>
                      <td className="r num strong">{j.actualUsd != null ? usd(j.actualUsd) : "Unknown"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {d.jobsTruncated && <div className="card-foot"><span className="xs warning">Diagnostic list is capped at {d.jobsLimit}; totals and CSV include all {d.jobsTotal} matching jobs.</span><Button size="sm" icon={<Download />} onClick={csv}>Download full CSV</Button></div>}
            </div>
          ) : (
            <div className="card"><Empty icon={<ChartColumn />} title="No matching jobs">Adjust the filters or wait for the first settled take. Totals are still computed from the full database.</Empty></div>
          )}
        </>
      )}
    </>
  );
}
