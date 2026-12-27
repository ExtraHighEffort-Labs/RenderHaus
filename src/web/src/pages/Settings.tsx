import { useEffect, useState, type ReactNode } from "react";
import { CircleCheck, CircleAlert, Copy, FlaskConical, HardDrive, KeyRound, PlugZap, RefreshCw, ShieldCheck, Terminal, Trash2, Wallet } from "lucide-react";
import { api, isCloudStatus, usePoll, type ConnectionTest, type SpendSummary } from "../lib/api";
import { ago, bytes, num, usd } from "../lib/format";
import { navigate } from "../lib/router";
import { Button, Field, PageHead, Progress, Switch, useStudio } from "../components/ui";
import { UnresolvedSubmissions } from "../components/unresolved-submissions";
import { StudioHealth } from "../components/studio-health";
import { PROVIDERS, type ProviderId } from "../components/setup";
import { CloudWalletAndTokensSection } from "../components/cloud-wallet";

const SECTIONS: { id: string; label: string; icon: ReactNode }[] = [
  { id: "providers", label: "Providers", icon: <PlugZap /> },
  { id: "budget", label: "Budget & rates", icon: <Wallet /> },
  { id: "claude-code", label: "Claude Code", icon: <Terminal /> },
  { id: "health", label: "Studio health", icon: <CircleAlert /> },
  { id: "storage", label: "Data & privacy", icon: <HardDrive /> },
];

function CodeBlock({ text }: { text: string }) {
  const { toast } = useStudio();
  return (
    <pre className="code-block">
      {text}
      <Button size="sm" icon={<Copy />} onClick={() => void navigator.clipboard.writeText(text).then(() => toast("Copied to clipboard"))}>Copy</Button>
    </pre>
  );
}

/** Cloud tenants: read-only engine availability. Keys are operator-managed pools; nothing to connect. */
function CloudEngineCard({ id }: { id: ProviderId }) {
  const { status } = useStudio();
  const p = PROVIDERS[id];
  const available = Boolean(status?.keys[id]?.present);
  return (
    <section className="card provider-card">
      <div>
        <div className="card-head">
          <div className="row" style={{ alignItems: "flex-start" }}>
            {p.logo}
            <div style={{ minWidth: 0 }}>
              <h3 className="card-title">{p.name}</h3>
              <p className="card-desc" style={{ marginTop: 3, lineHeight: 1.45 }}>{p.powers}</p>
            </div>
          </div>
          {available ? (
            <span className="badge success" style={{ flexShrink: 0 }}><CircleCheck /> Available</span>
          ) : (
            <span className="badge" style={{ flexShrink: 0 }}>Unavailable</span>
          )}
        </div>
      </div>
      <div className="card-foot">
        <span className="xs muted">
          <ShieldCheck size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
          {available ? "Billed from your wallet at 1:1 provider cost" : "Not offered on RenderHaus Cloud right now"}
        </span>
      </div>
    </section>
  );
}

function ProviderCard({ id }: { id: ProviderId }) {
  const { status, connect, confirm, refreshStatus, toast } = useStudio();
  const [testing, setTesting] = useState(false);
  const p = PROVIDERS[id];
  const key = status?.keys[id];
  const test: ConnectionTest | null = status?.settings.lastTest[id] ?? null;
  const runTest = async () => {
    setTesting(true);
    try {
      const r = await api<{ test: ConnectionTest }>(`/api/settings/keys/${id}/test`, { method: "POST" });
      toast(r.test.ok ? `${p.name}: connection OK` : `${p.name}: ${r.test.summary}`, r.test.ok ? "success" : "error");
      refreshStatus();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setTesting(false);
    }
  };
  const remove = async () => {
    if (!(await confirm({ title: `Remove ${p.name} key?`, body: `Generation pauses until you connect ${p.name} again. Existing takes are kept.`, confirm: "Remove key", danger: true }))) return;
    await api(`/api/settings/keys/${id}`, { method: "DELETE" });
    refreshStatus();
    toast(`${p.name} key removed`, "info");
  };
  const d = test?.details ?? {};
  const isSimulated = Boolean(key?.dryRun);
  const hasRealKey = Boolean(key?.present && !isSimulated);
  return (
    <section className="card provider-card">
      <div>
        <div className="card-head">
          <div className="row" style={{ alignItems: "flex-start" }}>
            {p.logo}
            <div style={{ minWidth: 0 }}>
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                <h3 className="card-title">{p.name}</h3>
                <span className="xs mono faint">{id === "fal" ? "gateway" : "direct 1:1"}</span>
              </div>
              <p className="card-desc" style={{ marginTop: 3, lineHeight: 1.45 }}>{p.powers}</p>
            </div>
          </div>
          {!key?.present ? (
            <span className="badge" style={{ flexShrink: 0 }}>Not connected</span>
          ) : isSimulated ? (
            <span className="badge accent" style={{ flexShrink: 0 }}><FlaskConical /> Dry-Run ($0)</span>
          ) : test && !test.ok ? (
            <span className="badge danger" style={{ flexShrink: 0 }}><CircleAlert /> Check key</span>
          ) : (
            <span className="badge success" style={{ flexShrink: 0 }}><CircleCheck /> Connected</span>
          )}
        </div>
        <div className="card-body stack">
          {hasRealKey ? (
            <>
              <div className="key-display">
                <KeyRound size={15} className="faint" />
                <span className="grow truncate">{key?.hint}</span>
                <span className="xs faint" style={{ fontFamily: "var(--font)", flexShrink: 0 }}>saved {ago(key?.savedAt ?? null)}</span>
              </div>
              {test && (
                <div className="small muted">
                  {id === "elevenlabs" && test.ok && d.characterLimit != null ? (
                    <div className="stack sm">
                      <div className="row between num">
                        <span><span className="strong" style={{ color: "var(--text)" }}>{num(d.remaining)}</span> characters left · {d.tier}</span>
                        <span className="xs faint">{num(d.characterCount)} / {num(d.characterLimit)}</span>
                      </div>
                      <Progress value={d.characterCount / Math.max(1, d.characterLimit)} />
                      {d.resetsAt && <span className="xs faint">Resets {new Date(d.resetsAt * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · tested {ago(test.at)}</span>}
                    </div>
                  ) : (
                    <span>{test.summary ?? (test.ok ? `Connected${test.latencyMs != null ? ` (${test.latencyMs} ms)` : ""}` : (test.error ?? "Connection check failed"))}{test.at ? ` · tested ${ago(test.at)}` : ""}</span>
                  )}
                </div>
              )}
            </>
          ) : isSimulated ? (
            <div className="xs muted" style={{ lineHeight: 1.5 }}>
              Simulated locally via <span className="mono strong">Dry-Run ($0)</span> — connect a real key anytime (`{p.where}`).
            </div>
          ) : (
            <div className="xs muted" style={{ lineHeight: 1.5 }}>
              Key source: <span className="mono">{p.where}</span>
            </div>
          )}
        </div>
      </div>
      <div className="card-foot">
        {status?.cloud && !status.cloud.allowUserKeys ? (
          <span className="xs muted">
            <ShieldCheck size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
            {key?.present ? "Managed by RenderHaus Cloud · 100% at-cost API pass-through" : "Not enabled in this cloud pool"}
          </span>
        ) : hasRealKey ? (
          <>
            <div className="row">
              <Button size="sm" icon={<RefreshCw />} loading={testing} onClick={runTest}>Test connection</Button>
              <Button size="sm" variant="ghost" onClick={() => connect(id)}>Replace key</Button>
            </div>
            <Button size="sm" variant="ghost" icon={<Trash2 />} onClick={remove}>Remove</Button>
          </>
        ) : (
          <Button variant="primary" onClick={() => connect(id)}>Connect {p.name}</Button>
        )}
      </div>
    </section>
  );
}

const USD_CAP_PROVIDERS: { id: ProviderId; label: string }[] = [
  { id: "elevenlabs", label: "ElevenLabs monthly spend ceiling for new effects" },
  { id: "runway", label: "Runway monthly cap" },
  { id: "kling", label: "Kling AI (Direct) monthly cap" },
  { id: "google", label: "Google AI monthly cap" },
  { id: "xai", label: "xAI Grok Imagine monthly cap" },
  { id: "luma", label: "Luma Labs monthly cap" },
  { id: "openai", label: "OpenAI GPT-Image monthly cap" },
  { id: "bfl", label: "Black Forest Labs monthly cap" },
  { id: "fal", label: "fal.ai monthly cap" },
];

function BudgetSection() {
  const cloud = isCloudStatus(useStudio().status);
  const { status, refreshStatus, toast, openTake } = useStudio();
  const spend = usePoll(() => api<SpendSummary>("/api/spend?analytics=0"), 15000);
  const [rate, setRate] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [mm, setMm] = useState("");
  const [el, setEl] = useState("");
  const [providerCaps, setProviderCaps] = useState<Record<string, string>>({
    runway: "15",
    kling: "15",
    google: "15",
    xai: "15",
    luma: "15",
    openai: "15",
    bfl: "15",
    fal: "15",
  });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!status) return;
    setRate(String(status.settings.elRatePer1kChars));
    setEnabled(status.settings.budget.enabled);
    setMm(String(status.settings.budget.minimaxUsd));
    setEl(String(status.settings.budget.elevenlabsChars));
    const caps = status.settings.budget.providerCapsUsd ?? {};
    const next: Record<string, string> = {};
    for (const p of USD_CAP_PROVIDERS) {
      next[p.id] = String(caps[p.id] ?? 15);
    }
    setProviderCaps(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.settings.elRatePer1kChars, status?.settings.budget.enabled, status?.settings.budget.minimaxUsd, status?.settings.budget.elevenlabsChars, status?.settings.budget.providerCapsUsd]);
  const save = async () => {
    setSaving(true);
    try {
      const parsedCaps: Record<string, number> = {};
      for (const p of USD_CAP_PROVIDERS) {
        parsedCaps[p.id] = Number(providerCaps[p.id] ?? 15);
      }
      await api("/api/settings", {
        method: "PATCH",
        body: {
          ...(cloud ? {} : { elRatePer1kChars: Number(rate) }),
          budget: {
            enabled,
            minimaxUsd: Number(mm),
            elevenlabsChars: Number(el),
            providerCapsUsd: parsedCaps,
          },
        },
      });
      refreshStatus();
      toast("Budget & rates saved");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setSaving(false);
    }
  };
  const b = spend.data?.budget;
  const mmCard = status?.rateCards?.minimax;
  const elCard = status?.rateCards?.elevenlabs;
  const microUsd = (micro: number | null | undefined) => (micro == null ? "Unknown" : usd(micro / 1_000_000, 4));
  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">{cloud ? "Monthly spending limits" : "Budget guard"}</h3>
            <p className="card-desc">
              {cloud
                ? "Optional self-limits on top of your wallet balance. When on, any job that would push this month's spend past a cap is refused."
                : "Refuses any job that would push settled + in-flight + new spend past a cap."}
            </p>
          </div>
          <Switch on={enabled} onChange={setEnabled} label="Budget guard" />
        </div>
        <div className="card-body stack lg">
          <div className="grid cols-2">
            <Field label="MiniMax monthly cap" hint="US dollars">
              <input className="input num" inputMode="decimal" value={mm} onChange={(e) => setMm(e.target.value)} disabled={!enabled} />
            </Field>
            <Field label="ElevenLabs monthly cap" hint="Characters">
              <input className="input num" inputMode="numeric" value={el} onChange={(e) => setEl(e.target.value)} disabled={!enabled} />
            </Field>
          </div>
          <div className="grid cols-2">
            {USD_CAP_PROVIDERS.map((p) => (
              <Field key={p.id} label={p.label} hint="US dollars">
                <input
                  className="input num"
                  inputMode="decimal"
                  value={providerCaps[p.id] ?? "15"}
                  onChange={(e) => setProviderCaps((prev) => ({ ...prev, [p.id]: e.target.value }))}
                  disabled={!enabled}
                />
              </Field>
            ))}
          </div>
          {b && (
            <div className="grid cols-2">
              <div className="stack sm">
                <div className="xs muted">Monthly caps reset {new Date(b.resetsAt).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })} (UTC)</div>
                <div className="row between xs muted num"><span>MiniMax this month / monthly cap</span><span>{usd(b.minimaxUsedUsd)} / {usd(b.minimaxUsd)}</span></div>
                <Progress value={b.minimaxUsedUsd / Math.max(b.minimaxUsd, 1e-9)} />
              </div>
              <div className="stack sm">
                <div className="row between xs muted num"><span>ElevenLabs this month / monthly cap</span><span>{num(b.elevenlabsUsedChars)} / {num(b.elevenlabsChars)}</span></div>
                <Progress value={b.elevenlabsUsedChars / Math.max(b.elevenlabsChars, 1)} />
              </div>
            </div>
          )}
          <div className="xs faint">Caps are read here, edited here, and never reset from a read route or MCP tool.</div>
        </div>
      </section>

      {!cloud && (
        <UnresolvedSubmissions
          onChanged={() => {
            void spend.refresh();
            refreshStatus();
          }}
          onOpenJob={openTake}
        />
      )}

      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">Rates</h3>
            <p className="card-desc">
              {cloud
                ? "Renders are billed from your wallet at these pinned 1:1 provider list rates. Historical jobs keep their recorded rate snapshots."
                : "Pinned list rate cards price new jobs. Historical jobs keep their recorded rate snapshots; nothing is repriced here."}
            </p>
          </div>
        </div>
        <div className="card-body stack lg">
          {!cloud && <Field label="ElevenLabs effective-plan estimate (optional)" hint="Used only for local estimates at $/1,000 characters. This is not an invoice, billing statement, or proof of actual cash cost. Historical jobs keep their recorded rate.">
            <div className="input-group" style={{ maxWidth: 240 }}>
              <span style={{ position: "absolute", left: 12, color: "var(--text-3)" }}>$</span>
              <input className="input num" style={{ paddingLeft: 24 }} inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} />
            </div>
          </Field>}
          <div className="stack sm">
            <div className="field-label">MiniMax-H3 pinned list card</div>
            {mmCard ? (
              <>
                <div className="xs faint">Version {mmCard.version} · checked {mmCard.checkedAtIsoDate} · <a href={mmCard.sourceUrl} target="_blank" rel="noreferrer">{mmCard.sourceUrl.replace(/^https?:\/\//, "")}</a></div>
                <div className="card table-wrap">
                  <table className="table">
                    <tbody>
                      <tr><td>Output · 768P</td><td className="r num">{microUsd(mmCard.rates.outputPerSecondMicroUsd["768P"])} / second</td></tr>
                      <tr><td>Output · 2K</td><td className="r num">{microUsd(mmCard.rates.outputPerSecondMicroUsd["2K"])} / second</td></tr>
                      <tr><td>Input video · 768P / 2K</td><td className="r num">{microUsd(mmCard.rates.inputVideoPerSecondMicroUsd["768P"])} / {microUsd(mmCard.rates.inputVideoPerSecondMicroUsd["2K"])} per second</td></tr>
                      <tr><td>Reference images</td><td className="r num">first {mmCard.rates.freeReferenceImages} free, then {microUsd(mmCard.rates.extraReferenceImageMicroUsd)} each</td></tr>
                      <tr><td>Audio references</td><td className="r num">{mmCard.rates.audioReferenceMicroUsd === 0 ? "free" : `${microUsd(mmCard.rates.audioReferenceMicroUsd)} each`}</td></tr>
                      <tr><td>768P → 2K regeneration</td><td className="r num">{microUsd(mmCard.rates.regeneration.outputPerSecondMicroUsd)} / second + inputs</td></tr>
                    </tbody>
                  </table>
                </div>
              </>
            ) : <div className="xs faint">Pinned MiniMax rate card unavailable.</div>}
          </div>
          <div className="stack sm">
            <div className="field-label">ElevenLabs pinned list card</div>
            {elCard ? (
              <>
                <div className="xs faint">Version {elCard.version} · checked {elCard.checkedAtIsoDate} · <a href={elCard.sourceUrl} target="_blank" rel="noreferrer">{elCard.sourceUrl.replace(/^https?:\/\//, "")}</a></div>
                <div className="card table-wrap">
                  <table className="table">
                    <thead><tr><th>Model</th><th className="r">List rate</th></tr></thead>
                    <tbody>
                      {Object.entries(elCard.per1kCharsMicroUsdByModel).map(([model, micro]) => (
                        <tr key={model}><td className="mono small">{model}</td><td className="r num">{microUsd(micro)} / 1k characters</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {!cloud && <div className="xs faint">List API rate, not your plan invoice. The optional effective-plan estimate above is separate.</div>}
              </>
            ) : <div className="xs faint">Pinned ElevenLabs rate card unavailable.</div>}
          </div>
        </div>
        <div className="card-foot">
          <span className="xs faint">{cloud ? "Only your spending limits are editable. Pinned historical rates never change." : "Only the optional estimate and caps are editable. Pinned historical rates never change."}</span>
          <Button variant="primary" loading={saving} onClick={save}>Save changes</Button>
        </div>
      </section>
    </>
  );
}

const TOOLS: [string, string][] = [
  ["production_catalog · production_import · production_record", "Choose a kit, pin footage or capture a workflow"],
  ["production_compose · production_document · production_focus", "Create and edit studio timelines, kits and scenes"],
  ["production_camera", "Plan, inspect and edit the camera for each format"],
  ["production_direct", "Follow narration, highlight changed outputs and apply production styles"],
  ["production_audio · production_attach", "Quote narration and effects, mix and align captions"],
  ["production_export · production_status", "Render social video and interactive Pages packages"],
  ["h3_generate", "MiniMax-H3 video from text, frames or references (+ voice)"],
  ["h3_recast", "Recast footage with ordered cast photos"],
  ["el_generate_voice", "ElevenLabs voiceover by voice id or character"],
  ["h3_estimate / el_estimate", "Cost only — nothing is submitted"],
  ["job_status · job_wait · list_jobs", "Progress, costs and output files"],
  ["job_download", "Save a finished take on this computer"],
  ["take_verdict · job_select_delivery · spend_summary", "Keep/kill, switch local soundtrack ($0) and full-history spend analytics"],
  ["desk_episode · desk_run_slot · desk_take_trim", "Produce slots, trim takes and assemble episodes"],
];

type McpConfig = { mode: "local" | "remote"; base: string; clientUrl: string; clientBuilt: boolean; built?: boolean; cli: string; config: unknown; prompt: string };

function ClaudeSection() {
  const mcp = usePoll(() => api<McpConfig>("/api/mcp-config"), 0);
  const m = mcp.data;
  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">Connect Claude Code</h3>
            <p className="card-desc">
              {m?.mode === "remote"
                ? `Any computer on your tailnet can drive this studio from Claude Code. Local files are uploaded automatically; keys never leave ${m.base.replace(/^https?:\/\//, "")}.`
                : "Drive the studio from Claude Code over MCP — same jobs, keys and ledger. No environment variables needed."}
            </p>
          </div>
          {m?.mode === "remote" && <span className="badge success">Tailnet</span>}
        </div>
        <div className="card-body stack lg">
          {m && (
            <>
              <Field label="Easiest · paste this prompt into Claude Code" hint="Claude downloads the client, checks the connection and registers the MCP server for all your projects.">
                <CodeBlock text={m.prompt} />
              </Field>
              <div className="divider" />
              {m.mode === "remote" ? (
                <>
                  <Field label="Or by hand · 1. Download the client (Node 20+)" hint={m.clientBuilt ? undefined : "The client bundle isn't built on the server yet."}>
                    <CodeBlock text={`mkdir -p "$HOME/.h3-studio" && curl -fsSL ${m.clientUrl} -o "$HOME/.h3-studio/h3-studio-mcp.mjs"`} />
                  </Field>
                  <Field label="2. Check the connection">
                    <CodeBlock text={`node "$HOME/.h3-studio/h3-studio-mcp.mjs" --server ${m.base} --check`} />
                  </Field>
                  <Field label="3. Register it with Claude Code">
                    <CodeBlock text={m.cli} />
                  </Field>
                </>
              ) : (
                <>
                  <Field label="Or by hand · run once in a terminal">
                    <CodeBlock text={m.cli} />
                  </Field>
                  <Field label="…or paste into .mcp.json / ~/.claude.json" hint={m.built ? null : "Run `npm run build` first so the server file exists."}>
                    <CodeBlock text={JSON.stringify(m.config, null, 2)} />
                  </Field>
                </>
              )}
            </>
          )}
        </div>
      </section>
      <section className="card">
        <div className="card-head"><h3 className="card-title">Available tools</h3></div>
        <div className="card-body">
          {TOOLS.map(([n, d]) => (
            <div key={n} className="kv"><dt className="mono" style={{ color: "var(--text)" }}>{n}</dt><dd className="muted">{d}</dd></div>
          ))}
        </div>
      </section>
    </>
  );
}

type StorageSummaryDto = {
  dataDir: string;
  totalBytes: number;
  olderThanDays: number;
  keepLatestExports: number;
  reclaimableBytes: number;
  buckets: {
    exports: { count: number; bytes: number };
    uploads: { count: number; bytes: number };
    killed_takes: { count: number; bytes: number };
  };
};

function StorageSection() {
  const { status, confirm, toast } = useStudio();
  const [days, setDays] = useState(7);
  const [summary, setSummary] = useState<StorageSummaryDto | null>(null);
  const [pruning, setPruning] = useState(false);

  const loadSummary = (d = days) => {
    void api<{ summary: StorageSummaryDto }>(`/api/storage/summary?olderThanDays=${d}`)
      .then((r) => setSummary(r.summary))
      .catch(() => {});
  };

  useEffect(() => { loadSummary(days); }, [days]);

  const runCleanup = async () => {
    if (!summary || summary.reclaimableBytes <= 0) return;
    const ok = await confirm({
      title: `Reclaim ${bytes(summary.reclaimableBytes)} of local media?`,
      body: `Removes superseded exports, unreferenced uploads and killed-take media older than ${days} day(s). Kept takes, locked character looks, active lineage ancestors and spend/provenance records are never touched.`,
      confirm: "Clean up files",
      danger: true,
    });
    if (!ok) return;
    setPruning(true);
    try {
      const r = await api<{ result: { prunedBytes: number; summary: StorageSummaryDto } }>("/api/storage/prune", {
        method: "POST",
        body: { olderThanDays: days },
      });
      setSummary(r.result.summary);
      toast(`Reclaimed ${bytes(r.result.prunedBytes)}`, "success");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setPruning(false);
    }
  };

  if (!status) return null;
  if (isCloudStatus(status)) {
    return (
      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">Data & privacy</h3>
            <p className="card-desc">Your assets and job records live in your private RenderHaus Cloud workspace. Selected inputs are sent to the AI provider you pick only when you run a generation.</p>
          </div>
          <span className="badge success"><ShieldCheck /> Private workspace</span>
        </div>
        <div className="card-body">
          <div className="kv"><dt>Workspace</dt><dd>Private to your account</dd></div>
          <div className="kv"><dt>Provider credentials</dt><dd>Managed by RenderHaus Cloud — you never need or see API keys</dd></div>
          <div className="kv"><dt>Billing</dt><dd>Prepaid wallet at 1:1 provider list cost</dd></div>
          <div className="kv"><dt>Logs & job records</dt><dd>Every log line and stored error is redacted</dd></div>
        </div>
      </section>
    );
  }
  return (
    <>
      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">Data & privacy</h3>
            <p className="card-desc">Assets and job records are stored on this studio. Selected inputs are transmitted to MiniMax and/or ElevenLabs only when you run a generation. The dashboard answers only on allowed localhost or tailnet host names.</p>
          </div>
          <span className="badge success"><ShieldCheck /> Studio-stored</span>
        </div>
        <div className="card-body">
          <div className="kv"><dt>Data folder</dt><dd className="mono">{status.dataDir ?? "Managed Cloud Workspace"}</dd></div>
          <div className="kv">
            <dt>API key storage</dt>
            <dd>{{ "posix-0600": "Owner-only file (0600)", "windows-acl-owner-only": "Owner-only file (Windows ACL, equivalent of 0600)", unprotected: "Not restricted — check file permissions", "no-file": "No keys saved yet" }[status.secretsProtection] ?? status.secretsProtection}</dd>
          </div>
          <div className="kv"><dt>Keys in the browser</dt><dd>Never — only a masked hint (last 4 characters) is shown</dd></div>
          <div className="kv"><dt>Keys in logs & job records</dt><dd>Never — every log line and stored error is redacted</dd></div>
          <div className="kv"><dt>ffmpeg</dt><dd>{status.ffmpeg.ffmpeg && status.ffmpeg.ffprobe ? "Installed" : "Missing — needed for clip analysis and stitching"}</dd></div>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">Storage cleanup</h3>
            <p className="card-desc">Safely reclaim disk space from superseded exports, unreferenced uploads and killed-take media. Kept takes, locked character looks, lineage ancestors and all SQLite spend/audit records stay untouched.</p>
          </div>
          {summary && <span className="badge">{bytes(summary.totalBytes)} total</span>}
        </div>
        <div className="card-body stack">
          <div className="row between">
            <Field label="Prune items older than">
              <select className="input" style={{ width: 160 }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
                <option value={0}>Any age (0 days)</option>
                <option value={3}>3 days</option>
                <option value={7}>7 days (default)</option>
                <option value={14}>14 days</option>
                <option value={30}>30 days</option>
              </select>
            </Field>
            <Button size="sm" icon={<RefreshCw />} onClick={() => loadSummary(days)}>Refresh</Button>
          </div>
          {summary && (
            <div>
              <div className="kv"><dt>Superseded exports (keeps newest {summary.keepLatestExports}/episode)</dt><dd className="num">{summary.buckets.exports.count} · {bytes(summary.buckets.exports.bytes)}</dd></div>
              <div className="kv"><dt>Unreferenced uploads</dt><dd className="num">{summary.buckets.uploads.count} · {bytes(summary.buckets.uploads.bytes)}</dd></div>
              <div className="kv"><dt>Killed-take media files</dt><dd className="num">{summary.buckets.killed_takes.count} · {bytes(summary.buckets.killed_takes.bytes)}</dd></div>
              <div className="kv"><dt className="strong">Reclaimable now</dt><dd className="num strong">{bytes(summary.reclaimableBytes)}</dd></div>
            </div>
          )}
        </div>
        <div className="card-foot">
          <span className="xs faint">Ledger, provenance and kept assets are never deleted.</span>
          <Button variant="danger" icon={<Trash2 />} loading={pruning} disabled={!summary || summary.reclaimableBytes <= 0} onClick={runCleanup}>
            Clean up reclaimable files
          </Button>
        </div>
      </section>
    </>
  );
}

export function Settings({ section, onOpenTopUp }: { section: string; onOpenTopUp?: () => void }) {
  const { status, refreshStatus, toast } = useStudio();
  const isCloud = isCloudStatus(status);
  const dryRun = Boolean(status?.settings?.dryRun);
  const setDryRun = async (next: boolean) => {
    try {
      await api("/api/settings", { method: "PATCH", body: { dryRun: next } });
      refreshStatus();
      toast(
        next
          ? "Dry-Run ($0) ON — all 10 engines unlocked locally with zero spend"
          : "Dry-Run OFF — switched back to live BYOK keys",
        next ? "success" : "info",
      );
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };
  const realConnectedCount = (Object.keys(PROVIDERS) as ProviderId[]).filter((id) => status?.keys[id]?.present && !status?.keys[id]?.dryRun).length;
  const sections = isCloud
    ? [
        { id: "cloud", label: "Wallet & tokens", icon: <KeyRound /> },
        // Cloud: engines are operator-managed; MCP setup lives in Wallet & tokens (token-based).
        ...SECTIONS.filter((s) => s.id !== "claude-code").map((s) => (s.id === "providers" ? { ...s, label: "Engines" } : s)),
      ]
    : SECTIONS;
  const availableEngines = (Object.keys(PROVIDERS) as ProviderId[]).filter((id) => status?.keys[id]?.present).length;
  const defaultSec = isCloud && (!section || section === "providers") ? "cloud" : "providers";
  const cur = sections.some((s) => s.id === section) ? section : defaultSec;
  return (
    <>
      <PageHead title="Settings" sub={isCloud ? "Wallet, engines, spending limits and privacy." : "Providers, budget, integrations and privacy."} />
      <div className="settings">
        <nav className="settings-nav">
          {sections.map((s) => (
            <a key={s.id} href={`/settings/${s.id}`} className={`nav-item ${cur === s.id ? "active" : ""}`} onClick={(e) => (e.preventDefault(), navigate(`/settings/${s.id}`, { replace: true }))}>
              {s.icon}
              {s.label}
            </a>
          ))}
        </nav>
        <div className="settings-body">
          {cur === "cloud" && isCloud && <CloudWalletAndTokensSection onOpenTopUp={onOpenTopUp ?? (() => {})} />}
          {cur === "providers" && isCloud && (
            <>
              <div className="card pad" style={{ background: "var(--bento-lavender)", borderColor: "color-mix(in srgb, var(--accent) 22%, transparent)" }}>
                <div className="row between wrap">
                  <div>
                    <div className="xs mono strong" style={{ color: "var(--accent-text)", textTransform: "uppercase", letterSpacing: "0.05em" }}>
                      Managed by RenderHaus Cloud · 1:1 provider cost
                    </div>
                    <div className="card-title" style={{ marginTop: 4, fontSize: 16 }}>No API keys needed</div>
                    <p className="card-desc" style={{ maxWidth: 620 }}>
                      Every engine runs on RenderHaus Cloud's provider accounts. Renders are billed from your wallet at the provider's list rate, with no markup.
                    </p>
                  </div>
                  <span className="badge solid">{availableEngines} / {Object.keys(PROVIDERS).length} available</span>
                </div>
              </div>
              <div className="providers-grid">
                {(Object.keys(PROVIDERS) as ProviderId[]).map((id) => <CloudEngineCard key={id} id={id} />)}
              </div>
            </>
          )}
          {cur === "providers" && !isCloud && (
            <>
              <div
                className="card pad"
                style={{
                  background: "var(--bento-lavender)",
                  borderColor: "color-mix(in srgb, var(--accent) 22%, transparent)",
                }}
              >
                <div className="row between wrap">
                  <div>
                    <div className="xs mono strong" style={{ color: "var(--accent-text)", textTransform: "uppercase", letterSpacing: "0.05em" }}>
                      100% Direct First-Party APIs · Zero Markup
                    </div>
                    <div className="card-title" style={{ marginTop: 4, fontSize: 16 }}>
                      Bring any single API key to unlock the studio
                    </div>
                    <p className="card-desc" style={{ maxWidth: 620 }}>
                      Keys stay encrypted on this machine in owner-only storage and talk directly to MiniMax, Runway, Kling 3.0, Google Veo 3.1, xAI Grok, Luma Ray 3.2, OpenAI GPT-Image 2.6, BFL FLUX.2, and ElevenLabs v4.
                    </p>
                  </div>
                  <span className="badge solid">
                    {dryRun ? `Dry-Run ($0) · ${realConnectedCount} live` : `${realConnectedCount} / 10 connected`}
                  </span>
                </div>
              </div>
              {!isCloud && (
                <div
                  className="card pad stack sm"
                  style={{
                    background: dryRun ? "var(--bento-lime)" : "var(--surface)",
                    borderColor: dryRun ? "color-mix(in srgb, var(--accent) 32%, transparent)" : "var(--border)",
                  }}
                >
                  <Switch
                    on={dryRun}
                    onChange={(v) => void setDryRun(v)}
                    label="$0 Dry-Run Sandbox (Test All 10 Engines Without API Keys)"
                  />
                  <p className="card-desc" style={{ maxWidth: 680 }}>
                    Unlocks every video, image, DoP camera template, episode, and voice model locally using instant FFmpeg preview slates at $0.00 spend. Even connected keys are bypassed while active.
                  </p>
                </div>
              )}
              <div className="xs mono muted" style={{ fontWeight: 600, letterSpacing: "0.05em", textTransform: "uppercase" }}>
                First-Party Video &amp; Image Engines (Direct APIs)
              </div>
              <div className="providers-grid">
                <ProviderCard id="minimax" />
                <ProviderCard id="runway" />
                <ProviderCard id="kling" />
                <ProviderCard id="google" />
                <ProviderCard id="xai" />
                <ProviderCard id="luma" />
                <ProviderCard id="openai" />
                <ProviderCard id="bfl" />
              </div>
              <div className="xs mono muted" style={{ fontWeight: 600, letterSpacing: "0.05em", textTransform: "uppercase", marginTop: 6 }}>
                Voiceover &amp; Optional Fallback Gateway
              </div>
              <div className="providers-grid">
                <ProviderCard id="elevenlabs" />
                <ProviderCard id="fal" />
              </div>
            </>
          )}
          {cur === "budget" && <BudgetSection />}
          {cur === "claude-code" && !isCloud && <ClaudeSection />}
          {cur === "storage" && <StorageSection />}
          {cur === "health" && <StudioHealth />}
        </div>
      </div>
    </>
  );
}
