import { useState } from "react";
import { ArrowRight, ArrowUpRight, AudioLines, Clapperboard, Frame, LoaderCircle, Sparkles, Star, Tv, UserRoundPen } from "lucide-react";
import { api, isActive, usePoll, type EpisodeSummary, type Job, type SpendSummary } from "../lib/api";
import { ago, KIND_LABEL, STATUS, usd } from "../lib/format";
import { navigate } from "../lib/router";
import { Button, Empty, Progress, Skeleton, useStudio } from "../components/ui";
import { SetupChecklist, PROVIDERS, type ProviderId } from "../components/setup";
import { TakeGrid } from "../components/media";

const TILES = [
  {
    to: "/generate",
    cls: "qi-video",
    bar: "qt-video",
    ns: "h3 · gen-4.5 · kling-3.0 · veo-3.1",
    rate: "1:1 Direct",
    icon: <Clapperboard />,
    title: "Video & DoP Rig",
    desc: "MiniMax H3, Runway Gen-4.5, Kling 3.0, Veo 3.1, Grok Imagine 1.5 & Luma Ray 3.2 with 28 DoP moves.",
  },
  {
    to: "/recast",
    cls: "qi-recast",
    bar: "qt-recast",
    ns: "recast · act-two · lip-sync",
    rate: "$0.05–$0.10/s",
    icon: <UserRoundPen />,
    title: "Recast & Lip-Sync",
    desc: "Swap actors with H3 Recast, drive faces with Runway Act-Two, or sync dialogue via Kling Lip-Sync.",
  },
  {
    to: "/voice",
    cls: "qi-voice",
    bar: "qt-voice",
    ns: "elevenlabs-v4 · flash-v2.5",
    rate: "1:1 chars",
    icon: <AudioLines />,
    title: "Voiceover Studio",
    desc: "ElevenLabs v4, v3 & Flash v2.5 premade and cloned voices with exact character-level quotes.",
  },
  {
    to: "/episodes?new=1",
    cls: "qi-episode",
    bar: "qt-episode",
    ns: "desk · rough-cut · srt",
    rate: "NLE + 2K",
    icon: <Tv />,
    title: "Episodic Production",
    desc: "Multi-slot scripts, SHA-256 pinned cast looks, local FFmpeg rough-cut assembly & SRT captions.",
  },
];

const QUICK_PROMPTS = [
  { label: "35mm tungsten dolly-in", target: "video" as const, text: "35mm anamorphic dolly-in on a rain-slicked Tokyo alley at midnight, sodium vapor reflections, shallow depth of field." },
  { label: "Character turnaround sheet", target: "keyframes" as const, text: "Neutral studio turnaround contact sheet of a weathered deep-sea salvager in brass dive harness, soft key light, crisp detail." },
  { label: "Deadpan anchor cold open", target: "voice" as const, text: "[deadpan] Good evening. Tonight our lead story was rendered in one take at exact provider cost." },
];

function PixelDecor() {
  return (
    <svg
      width="156"
      height="88"
      viewBox="0 0 156 88"
      aria-hidden
      style={{ position: "absolute", right: 16, top: 14, opacity: 0.85, pointerEvents: "none" }}
    >
      <rect x="108" y="8" width="8" height="8" fill="#6e42ff" />
      <rect x="120" y="8" width="8" height="8" fill="#a8ff2a" />
      <rect x="132" y="20" width="8" height="8" fill="#6e42ff" />
      <rect x="96" y="20" width="6" height="6" fill="#7dd8ff" />
      <rect x="144" y="8" width="6" height="6" fill="#7dd8ff" />
      <rect x="120" y="32" width="6" height="6" fill="#a8ff2a" />
      <rect x="84" y="12" width="4" height="4" fill="#6e42ff" opacity="0.6" />
      <rect x="136" y="44" width="6" height="6" fill="#6e42ff" opacity="0.55" />
      <rect x="108" y="44" width="4" height="4" fill="#7dd8ff" opacity="0.7" />
    </svg>
  );
}

export function Home() {
  const { openTake, status, connect } = useStudio();
  const [quickTarget, setQuickTarget] = useState<"video" | "keyframes" | "models" | "voice">("video");
  const [quickText, setQuickText] = useState("");

  const jobs = usePoll(() => api<{ jobs: Job[] }>("/api/jobs?limit=60").then((r) => r.jobs), 5000);
  const spend = usePoll(() => api<SpendSummary>("/api/spend?analytics=0"), 15000);
  const eps = usePoll(() => api<{ episodes: EpisodeSummary[] }>("/api/episodes").then((r) => r.episodes), 0);
  const all = jobs.data ?? [];
  const active = all.filter(isActive);
  const recent = all.filter((j) => j.status === "succeeded" && j.provider !== "elevenlabs" && j.verdict !== "killed" && j.verdict !== "superseded").slice(0, 8);
  const s = spend.data;
  const b = s?.budget;
  const ep = eps.data?.[0];
  const isCloud = !!status?.wallet;

  const launchQuick = () => {
    const clean = quickText.trim();
    if (quickTarget === "voice") {
      navigate(clean ? `/voice?text=${encodeURIComponent(clean)}` : "/voice");
      return;
    }
    const params = new URLSearchParams();
    if (quickTarget === "keyframes") params.set("tab", "keyframes");
    if (quickTarget === "models") params.set("tab", "models");
    if (clean) params.set("prompt", clean);
    navigate(`/generate${params.size ? `?${params}` : ""}`);
  };

  return (
    <div className="stack xl">
      <section className="hero-deck">
        <PixelDecor />
        <div className="hero-deck-grid">
          <div>
            <div className="hero-eyebrow">
              <span>renderhaus / {isCloud ? "cloud-studio" : "local-studio"}</span>
              <span>·</span>
              <span>{isCloud ? "100% 1:1 API rates" : "10 direct APIs · 0% markup"}</span>
            </div>
            <h1 className="hello">You built the product. Now show it off.</h1>
            <p className="page-sub" style={{ marginTop: 8 }}>
              Record a walkthrough, direct a film or turn your latest feature into a narrated launch video. Edit every scene in RenderHaus.
            </p>
            <div className="cloud-pill-strip">
              <button type="button" className="btn primary" onClick={() => navigate("/studio")}>Open Product Studio <ArrowRight size={15} /></button>
              <button type="button" className="cloud-mod-pill cmp-1" onClick={() => navigate("/generate")}>
                Cinema Video
              </button>
              <button type="button" className="cloud-mod-pill cmp-2" onClick={() => navigate("/generate?tab=template")}>
                28-Move DoP Rig
              </button>
              <button type="button" className="cloud-mod-pill cmp-3" onClick={() => navigate("/generate?tab=keyframes")}>
                Keyframe Lab
              </button>
              <button type="button" className="cloud-mod-pill cmp-4" onClick={() => navigate("/generate?tab=models")}>
                Multi-Model Router
              </button>
            </div>
            <div className="hero-prompt-chips">
              {QUICK_PROMPTS.map((qp) => (
                <button
                  key={qp.label}
                  type="button"
                  className="hero-prompt-chip"
                  onClick={() => {
                    setQuickTarget(qp.target);
                    setQuickText(qp.text);
                  }}
                >
                  {qp.label} →
                </button>
              ))}
            </div>
          </div>

          <form
            className="hero-composer"
            onSubmit={(e) => {
              e.preventDefault();
              launchQuick();
            }}
          >
            <div className="row between xs mono faint">
              <span>QUICK DIRECT COMPOSER</span>
              <span>↵ OPEN WORKBENCH</span>
            </div>
            <input
              value={quickText}
              onChange={(e) => setQuickText(e.target.value)}
              placeholder="What shot, keyframe, or voice line are we building today?"
            />
            <div className="hero-composer-foot">
              <div className="chips">
                <button type="button" className={`chip ${quickTarget === "video" ? "on" : ""}`} onClick={() => setQuickTarget("video")}>
                  <Clapperboard /> Video
                </button>
                <button type="button" className={`chip ${quickTarget === "keyframes" ? "on" : ""}`} onClick={() => setQuickTarget("keyframes")}>
                  <Frame /> Keyframes
                </button>
                <button type="button" className={`chip ${quickTarget === "models" ? "on" : ""}`} onClick={() => setQuickTarget("models")}>
                  <Sparkles /> Models
                </button>
                <button type="button" className={`chip ${quickTarget === "voice" ? "on" : ""}`} onClick={() => setQuickTarget("voice")}>
                  <AudioLines /> Voice
                </button>
              </div>
              <Button type="submit" size="sm" variant="primary" iconRight={<ArrowRight />}>
                Open
              </Button>
            </div>
          </form>
        </div>
      </section>

      <SetupChecklist />

      <div className="quick">
        {TILES.map((t) => (
          <a key={t.to} href={t.to} className={`card interactive quick-tile ${t.bar}`} onClick={(e) => (e.preventDefault(), navigate(t.to))}>
            <div className="quick-head">
              <div className={`quick-icon ${t.cls}`}>{t.icon}</div>
              <span className="badge outline">{t.rate}</span>
            </div>
            <div>
              <div className="quick-ns">{t.ns}</div>
              <h3 style={{ marginTop: 3 }}>{t.title}</h3>
              <p>{t.desc}</p>
            </div>
          </a>
        ))}
      </div>

      {/* fal-inspired 3-column live studio telemetry strip */}
      <div className="telemetry-strip">
        <div className="card telemetry-cell">
          <div className="telemetry-kicker">
            <span>{isCloud ? "Available wallet" : "Period spend"}</span>
            <button type="button" className="btn ghost sm" onClick={() => navigate(isCloud ? "/settings" : "/usage")}>
              {isCloud ? "Ledger" : "Analytics"} <ArrowUpRight size={12} />
            </button>
          </div>
          <div className="telemetry-val num">
            {isCloud && status?.wallet ? usd(status.wallet.availableUsd) : s ? usd(s.overall.spentUsd) : "—"}
          </div>
          <div className="xs faint num">
            {isCloud && status?.wallet
              ? `${usd(status.wallet.heldUsd)} reserved across active jobs`
              : s
                ? `${all.length} recent jobs in studio log`
                : "Loading spend ledger…"}
          </div>
        </div>

        <div className="card telemetry-cell">
          <div className="telemetry-kicker">
            <span>Cost per kept asset</span>
            <Star size={13} style={{ color: "var(--accent-text)" }} />
          </div>
          <div className="telemetry-val num" style={{ color: "var(--accent-text)" }}>
            {s?.overall.costPerKeptUsd != null ? usd(s.overall.costPerKeptUsd) : "—"}
          </div>
          <div className="xs faint">
            Preview at 768p ($0.08/s), upgrade keepers to 2K ($0.05/s)
          </div>
        </div>

        <div className="card telemetry-cell">
          <div className="telemetry-kicker">
            <span>Active render queue</span>
            <span className={`badge ${active.length > 0 ? "accent live" : ""}`}>
              {active.length > 0 && <span className="dot" />}
              {active.length} active
            </span>
          </div>
          <div className="telemetry-val num">{recent.length} ready</div>
          <div className="xs faint">
            {ep ? `Latest cut: ${ep.title} (${ep.progress.kept}/${ep.progress.total} kept)` : "No episodic cuts started yet"}
          </div>
        </div>
      </div>

      <div className="split">
        <section className="stack" style={{ minWidth: 0 }}>
          <div className="section-head" style={{ margin: 0 }}>
            <div className="row" style={{ gap: 8 }}>
              <h2 className="section-title">Recent takes</h2>
              <span className="badge">{recent.length}</span>
            </div>
            <Button size="sm" variant="ghost" iconRight={<ArrowRight />} onClick={() => navigate("/library")}>
              Open Library
            </Button>
          </div>
          {jobs.loading && !jobs.data ? (
            <div className="takes dense">{[0, 1, 2, 3].map((i) => <Skeleton key={i} h={290} r={10} />)}</div>
          ) : (
            <TakeGrid
              dense
              jobs={recent}
              all={all}
              onChange={jobs.refresh}
              empty={
                <div className="card dot-stage">
                  <Empty icon={<Clapperboard />} title="Cutting table is clear" action={<Button variant="primary" onClick={() => navigate("/generate")}>Direct your first shot</Button>}>
                    Completed takes land here with SHA-256 provenance, exact micro-USD cost, and 1-click 2K finishing.
                  </Empty>
                </div>
              }
            />
          )}
        </section>

        <aside className="stack lg">
          {!isCloud && status && (
            <section className="card">
              <div className="card-head">
                <div>
                  <h3 className="card-title">Direct API Engines</h3>
                  <p className="card-desc">Click any engine badge to connect or manage keys.</p>
                </div>
                <Button size="sm" variant="ghost" iconRight={<ArrowUpRight />} onClick={() => navigate("/settings/providers")}>
                  Manage
                </Button>
              </div>
              <div className="card-body">
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(Object.keys(PROVIDERS) as ProviderId[]).map((pid) => {
                    const ready = !!status.keys[pid]?.present;
                    return (
                      <button
                        key={pid}
                        type="button"
                        className={`chip ${ready ? "on" : ""}`}
                        onClick={() => (ready ? navigate("/settings/providers") : connect(pid))}
                        title={ready ? `${PROVIDERS[pid].name} connected` : `Connect ${PROVIDERS[pid].name}`}
                      >
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: "50%",
                            background: ready ? "var(--success)" : "var(--text-3)",
                          }}
                        />
                        {PROVIDERS[pid].name.replace(" (Direct)", "").replace(" GPT-Image", "")}
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>
          )}
          <section className="card">
            <div className="card-head">
              <h3 className="card-title">Live Queue</h3>
              <span className="badge">{active.length}</span>
            </div>
            <div className="card-body" style={{ paddingTop: 10 }}>
              {active.length === 0 ? (
                <div className="small faint">Idle. Active provider jobs stream status updates here automatically.</div>
              ) : (
                <div className="stack sm" style={{ margin: "0 -6px" }}>
                  {active.slice(0, 5).map((j) => (
                    <button key={j.id} className="activity-item" style={{ border: 0, background: "transparent", textAlign: "left", cursor: "pointer" }} onClick={() => openTake(j.id)}>
                      <span className="activity-thumb"><LoaderCircle className="spin" style={{ color: "var(--accent-text)" }} /></span>
                      <span className="grow">
                        <span className="truncate small strong" style={{ display: "block" }}>{j.label ?? KIND_LABEL[j.kind]}</span>
                        <span className="xs faint mono">{STATUS[j.status]?.label} · {ago(j.created_at)}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>

          {b?.enabled && !isCloud && (
            <section className="card">
              <div className="card-head">
                <h3 className="card-title">Monthly Guardrails</h3>
                <Button size="sm" variant="ghost" iconRight={<ArrowUpRight />} onClick={() => navigate("/settings/budget")}>Caps</Button>
              </div>
              <div className="card-body stack sm">
                <span className="xs faint mono">Resets {new Date(b.resetsAt).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })} UTC</span>
                <div className="row between xs muted num">
                  <span>MiniMax</span>
                  <span>{usd(b.minimaxUsedUsd)} / {usd(b.minimaxUsd)}</span>
                </div>
                <Progress value={b.minimaxUsedUsd / Math.max(b.minimaxUsd, 1e-9)} />
                <div className="row between xs muted num" style={{ marginTop: 4 }}>
                  <span>ElevenLabs</span>
                  <span>{b.elevenlabsUsedChars.toLocaleString()} / {b.elevenlabsChars.toLocaleString()} ch</span>
                </div>
                <Progress value={b.elevenlabsUsedChars / Math.max(b.elevenlabsChars, 1)} />
              </div>
            </section>
          )}

          {ep && (
            <a className="card interactive" href={`/episodes/${ep.id}`} onClick={(e) => (e.preventDefault(), navigate(`/episodes/${ep.id}`))}>
              <div className="card-head">
                <div>
                  <div className="xs faint mono">ACTIVE EPISODE</div>
                  <h3 className="card-title" style={{ marginTop: 3 }}>{ep.title}</h3>
                </div>
                <ArrowUpRight size={15} className="faint" />
              </div>
              <div className="card-body stack sm">
                <Progress value={ep.progress.pct} />
                <div className="xs muted num">
                  {ep.progress.kept} of {ep.progress.total} slots kept · {usd(ep.spent_usd)}
                </div>
              </div>
            </a>
          )}
        </aside>
      </div>
    </div>
  );
}
