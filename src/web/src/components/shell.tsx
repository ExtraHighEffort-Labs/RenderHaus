import { PollConnectionStatus } from "./poll-connection-status";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, AudioLines, Camera, ChartColumn, Clapperboard, FlaskConical, Frame, House, LibraryBig, LoaderCircle, Menu, Monitor, Moon, PanelLeftClose, PanelLeftOpen, Plus, Search, Settings, Sparkles, Sun, Tv, UserRoundPen, UsersRound, Wallet,
} from "lucide-react";
import { api, isActive, isCloudStatus, posterOutput, usePoll, type Job, type SpendSummary } from "../lib/api";
import { ago, KIND_LABEL, STATUS, usd } from "../lib/format";
import { navigate, type ThemePref } from "../lib/router";
import { pollFreshnessLabel, type PollFreshness } from "../lib/poll-freshness";
import { Button, Popover, Progress, useStudio } from "./ui";
import { HealthIndicator } from "./studio-health";
import { CloudWalletPill, DotMatrixIcon } from "./cloud-wallet";

export function Logo({ size = 26 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 28 28" aria-hidden>
      <rect width="28" height="28" rx="6" fill="var(--text)" />
      {/* Faceted cinema gate + pixel corner registration */}
      <path
        d="M9 7h6.5L19 10.5V14h-3.5V11.5L14 10H11.5v8H14l1.5-1.5V15H19v3.5L15.5 22H9a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z"
        fill="var(--bg)"
      />
      <rect x="19" y="6" width="3" height="3" rx="0.6" fill="#6e42ff" />
      <rect x="19" y="19" width="3" height="3" rx="0.6" fill="#a8ff2a" />
    </svg>
  );
}

const NAV: { group?: string; items: { to: string; label: string; icon: ReactNode }[] }[] = [
  { items: [{ to: "/", label: "Home", icon: <House /> }, { to: "/library", label: "Library", icon: <LibraryBig /> }] },
  {
    group: "Direct & Generate",
    items: [
      { to: "/studio", label: "Product Studio", icon: <Monitor /> },
      { to: "/generate", label: "Video Studio", icon: <Clapperboard /> },
      { to: "/recast", label: "Recast", icon: <UserRoundPen /> },
      { to: "/voice", label: "Voice", icon: <AudioLines /> },
    ],
  },
  { group: "Continuity", items: [{ to: "/episodes", label: "Episodes", icon: <Tv /> }, { to: "/characters", label: "Characters", icon: <UsersRound /> }] },
  { group: "Telemetry", items: [{ to: "/usage", label: "Usage", icon: <ChartColumn /> }, { to: "/settings", label: "Settings", icon: <Settings /> }] },
];

export const CREATE_ITEMS = [
  { to: "/studio", label: "Make a product demo", desc: "Record, animate and export social video", icon: <Monitor /> },
  { to: "/generate", label: "Direct a video", desc: "MiniMax H3, Hailuo 2.3 & DoP rigs", icon: <Clapperboard /> },
  { to: "/generate?tab=keyframes", label: "Keyframe Lab", desc: "GPT-Image 2.6, FLUX.2 & Gemini 3", icon: <Frame /> },
  { to: "/generate?tab=models", label: "Multi-model playground", desc: "Runway Gen-4.5, Kling 3.0, Veo 3.1, Grok & Luma", icon: <Sparkles /> },
  { to: "/recast", label: "Recast & Lip-Sync", desc: "H3 Recast, Act-Two & Kling Lip-Sync", icon: <UserRoundPen /> },
  { to: "/voice", label: "Create a voiceover", desc: "ElevenLabs v4, v3 & Flash v2.5", icon: <AudioLines /> },
  { to: "/episodes?new=1", label: "New episode", desc: "Multi-slot rough cut & captions", icon: <Tv /> },
];

function NavLink({ to, label, icon, active, count, onNavigate }: { to: string; label: string; icon: ReactNode; active: boolean; count?: ReactNode; onNavigate: () => void }) {
  return (
    <a
      href={to}
      className={`nav-item ${active ? "active" : ""}`}
      data-tip={undefined}
      title={label}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) return;
        e.preventDefault();
        navigate(to);
        onNavigate();
      }}
    >
      {icon}
      <span className="nav-text">{label}</span>
      {count}
    </a>
  );
}

export function Sidebar({ path, collapsed, onCollapse, open, onClose, activeCount }: { path: string; collapsed: boolean; onCollapse: () => void; open: boolean; onClose: () => void; activeCount: number }) {
  const { status } = useStudio();
  const spend = usePoll(() => api<SpendSummary>("/api/spend?analytics=0"), 15000);
  const b = spend.data?.budget;
  const isActivePath = (to: string) => (to === "/" ? path === "/" : path === to || path.startsWith(to + "/"));
  const mmFrac = b ? b.minimaxUsedUsd / Math.max(b.minimaxUsd, 1e-9) : 0;
  const isCloud = isCloudStatus(status);
  return (
    <>
      {open && <div className="overlay mobile-only" style={{ display: "block" }} onClick={onClose} />}
      <nav className={`sidebar ${open ? "open" : ""}`} aria-label="Main">
        <a
          href="/"
          className="brand"
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            navigate("/");
            onClose();
          }}
        >
          <Logo />
          <div className="brand-text">
            <div className="brand-name">
              <span>RenderHaus</span>
              <span className="brand-italic">{isCloud ? "Cloud" : "Studio"}</span>
            </div>
            <div className="brand-sub">{status ? `${isCloud ? "1:1 pass-through" : "local byok"} · ` : ""}v{__RENDERHAUS_VERSION__}</div>
          </div>
        </a>
        <Popover
          trigger={(_, toggle) => (
            <Button variant="primary" block className="create-btn" icon={<Plus />} onClick={toggle} tip={collapsed ? "Create" : undefined}>
              <span className="btn-label">New Take</span>
            </Button>
          )}
        >
          {(close) => (
            <div style={{ width: 256 }}>
              <div className="menu-label">Create in studio</div>
              {CREATE_ITEMS.map((c) => (
                <button key={c.to} className="menu-item" onClick={() => (close(), navigate(c.to), onClose())}>
                  {c.icon}
                  <span>
                    {c.label}
                    <span className="desc">{c.desc}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </Popover>
        {NAV.map((g, i) => (
          <div className="nav-group" key={i}>
            {g.group && <div className="nav-label">{g.group}</div>}
            {g.items.map((it) => (
              <NavLink
                key={it.to}
                {...it}
                active={isActivePath(it.to)}
                onNavigate={onClose}
                count={it.to === "/library" && activeCount > 0 ? <span className="count live">{activeCount} live</span> : undefined}
              />
            ))}
          </div>
        ))}
        <div className="sidebar-foot">
          {b && b.enabled && !isCloud && (
            <a className="side-card" href="/usage" onClick={(e) => (e.preventDefault(), navigate("/usage"), onClose())}>
              <div className="row between">
                <span className="title">Monthly cap</span>
                <span className="xs faint num">
                  {usd(b.minimaxUsedUsd)} / {usd(b.minimaxUsd)}
                </span>
              </div>
              <Progress value={mmFrac} tone={mmFrac > 0.9 ? "bad" : mmFrac > 0.7 ? "warn" : undefined} />
              <div className="xs faint num">
                Voice {Math.round(b.elevenlabsUsedChars).toLocaleString()} / {b.elevenlabsChars.toLocaleString()} ch
              </div>
            </a>
          )}
          {isCloud && status?.wallet && (
            <a className="side-card" href="/settings/cloud" onClick={(e) => (e.preventDefault(), navigate("/settings/cloud"), onClose())}>
              <div className="row between">
                <span className="title">1:1 API Pass-Through</span>
                <span className="badge accent">0% markup</span>
              </div>
              <div className="xs faint num">
                Avail {usd(status.wallet.availableUsd)}{status.wallet.heldUsd > 0 ? ` · Held ${usd(status.wallet.heldUsd)}` : ""}
              </div>
            </a>
          )}
          {status && !status.ready && !isCloud && (
            <a className="side-card" href="/settings/providers" onClick={(e) => (e.preventDefault(), navigate("/settings/providers"), onClose())}>
              <span className="title">Connect engines</span>
              <span className="xs faint">10 direct APIs · 0% markup</span>
            </a>
          )}
          <button className="nav-item desktop-only" onClick={onCollapse} title={collapsed ? "Expand sidebar" : "Collapse sidebar"} style={{ border: 0, background: "transparent", cursor: "pointer" }}>
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            <span className="nav-text">Collapse rail</span>
          </button>
        </div>
      </nav>
    </>
  );
}

function CommandPalette({
  open,
  onClose,
  theme,
  setTheme,
  isCloud,
  onOpenTopUp,
  dryRun,
  onToggleDryRun,
}: {
  open: boolean;
  onClose: () => void;
  theme: ThemePref;
  setTheme: (t: ThemePref) => void;
  isCloud: boolean;
  onOpenTopUp?: () => void;
  dryRun?: boolean;
  onToggleDryRun?: () => void;
}) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQ("");
      setIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const commands = useMemo(
    () => [
      { id: "video", group: "Direct", label: "Video Studio · Custom Shot", desc: "renderhaus/minimax-h3/reference-to-video", icon: <Clapperboard />, run: () => navigate("/generate") },
      { id: "camera", group: "Direct", label: "DoP Camera Rig & Presets", desc: "28 grounded camera moves + optical rig", icon: <Camera />, run: () => navigate("/generate?tab=template") },
      { id: "models", group: "Direct", label: "Multi-Model Playground", desc: "Gen-4.5, Kling 3.0, Veo 3.1, Grok Imagine 1.5 & Ray 3.2", icon: <Sparkles />, run: () => navigate("/generate?tab=models") },
      { id: "keyframes", group: "Direct", label: "Keyframe Lab", desc: "GPT-Image 2.6, FLUX.2 Max/Pro & Gemini 3 Image", icon: <Frame />, run: () => navigate("/generate?tab=keyframes") },
      { id: "recast", group: "Direct", label: "Recast & Lip-Sync Studio", desc: "H3 Recast, Runway Act-Two & Kling Lip-Sync", icon: <UserRoundPen />, run: () => navigate("/recast") },
      { id: "voice", group: "Direct", label: "Voiceover Studio", desc: "ElevenLabs v4, v3 & Flash v2.5 voices", icon: <AudioLines />, run: () => navigate("/voice") },
      { id: "ep-new", group: "Production", label: "Create New Episode", desc: "Multi-slot storyboard, script & rough-cut NLE", icon: <Tv />, run: () => navigate("/episodes?new=1") },
      { id: "episodes", group: "Production", label: "All Shows & Episodes", desc: "Manage productions and rough cuts", icon: <Tv />, run: () => navigate("/episodes") },
      { id: "characters", group: "Production", label: "Characters & @Elements Vault", desc: "SHA-256 locked continuity looks", icon: <UsersRound />, run: () => navigate("/characters") },
      { id: "library", group: "Studio", label: "Media Library & Compare", desc: "Inspect provenance, A/B compare & upgrade to 2K", icon: <LibraryBig />, run: () => navigate("/library") },
      { id: "usage", group: "Studio", label: "Usage & Cost Analytics", desc: "Micro-USD spend breakdown & CSV export", icon: <ChartColumn />, run: () => navigate("/usage") },
      { id: "settings", group: "Studio", label: isCloud ? "Cloud Wallet, API Tokens & Settings" : "Provider Keys, Caps & MCP Setup", desc: isCloud ? "Wallet, Claude Code tokens, spending limits & engines" : "Configure studio & Claude Code MCP", icon: <Settings />, run: () => navigate("/settings") },
      ...(isCloud && onOpenTopUp
        ? [{ id: "topup", group: "Billing", label: "Top Up At-Cost Studio Credits", desc: "100% pass-through API rates · $20 min", icon: <Wallet />, run: () => onOpenTopUp() }]
        : []),
      ...(!isCloud && onToggleDryRun
        ? [
            {
              id: "dryrun",
              group: "Studio",
              label: dryRun ? "Disable $0 Dry-Run Sandbox" : "Enable $0 Dry-Run Sandbox",
              desc: "Simulate all 10 video, image & voice engines locally at $0.00 spend",
              icon: <FlaskConical />,
              run: () => onToggleDryRun(),
            },
          ]
        : []),
      {
        id: "theme",
        group: "Appearance",
        label: `Switch to ${theme === "light" ? "Dark" : "Light"} Mode`,
        desc: "Toggle Daylight Paper / Obsidian Darkroom",
        icon: theme === "light" ? <Moon /> : <Sun />,
        run: () => setTheme(theme === "light" ? "dark" : "light"),
      },
    ],
    [dryRun, isCloud, onOpenTopUp, onToggleDryRun, setTheme, theme],
  );

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return commands;
    return commands.filter((c) => `${c.label} ${c.desc} ${c.group}`.toLowerCase().includes(term));
  }, [commands, q]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
      } else if (e.key === "Enter" && filtered[idx]) {
        e.preventDefault();
        const target = filtered[idx];
        onClose();
        target.run();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filtered, idx, onClose, open]);

  if (!open) return null;
  return (
    <>
      <div className="overlay" onClick={onClose} />
      <div className="cmd-dialog" role="dialog" aria-modal="true" aria-label="Studio command palette">
        <div className="cmd-input-row">
          <Search />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setIdx(0);
            }}
            placeholder="Jump to tool, playground, character vault, or action…"
          />
          <span className="kbd">ESC</span>
        </div>
        <div className="cmd-list">
          {filtered.length === 0 ? (
            <div className="small faint" style={{ padding: "18px 12px", textAlign: "center" }}>
              No matching studio commands for “{q}”.
            </div>
          ) : (
            filtered.map((c, i) => (
              <button
                key={c.id}
                type="button"
                className={`menu-item ${i === idx ? "active" : ""}`}
                onMouseEnter={() => setIdx(i)}
                onClick={() => {
                  onClose();
                  c.run();
                }}
              >
                {c.icon}
                <span className="grow truncate">
                  {c.label}
                  <span className="desc">{c.desc}</span>
                </span>
                <ArrowUpRight size={13} style={{ opacity: i === idx ? 0.9 : 0.3 }} />
              </button>
            ))
          )}
        </div>
        <div className="cmd-foot">
          <span>↑↓ navigate · ↵ open</span>
          <span>renderhaus command</span>
        </div>
      </div>
    </>
  );
}

function ActivityMenu({ jobs, freshness, retry }: { jobs: Job[]; freshness: PollFreshness; retry: () => void }) {
  const { openTake } = useStudio();
  const active = jobs.filter(isActive);
  const recent = jobs.filter((j) => !isActive(j)).slice(0, 5);
  return (
    <Popover
      align="right"
      trigger={(_, toggle) => (
        <Button variant="ghost" size="sm" onClick={toggle} icon={active.length ? <LoaderCircle className="spin" style={{ color: "var(--accent-text)" }} /> : <Activity />}>
          <span className="desktop-only">{active.length ? `${active.length} rendering` : "Activity"}</span>
        </Button>
      )}
    >
      {(close) => (
        <div style={{ width: 340 }}>
          {pollFreshnessLabel(freshness) && <div className="xs faint" role="status" style={{ padding: "6px 10px" }}>{pollFreshnessLabel(freshness)?.replace(/ Retry$/, "")} {freshness.failures >= 3 && <button onClick={retry}>Retry</button>}</div>}
          <div className="menu-label">In progress · {active.length}</div>
          {active.length === 0 && <div className="small faint" style={{ padding: "4px 10px 10px" }}>Nothing rendering right now.</div>}
          {active.map((j) => (
            <button key={j.id} className="menu-item" onClick={() => (close(), openTake(j.id))}>
              <LoaderCircle className="spin" style={{ color: "var(--accent-text)" }} />
              <span className="grow truncate">
                {j.label ?? KIND_LABEL[j.kind]}
                <span className="desc">
                  {KIND_LABEL[j.kind]} · {STATUS[j.status]?.label} · started {ago(j.created_at)}
                </span>
              </span>
            </button>
          ))}
          <div className="divider" />
          <div className="menu-label">Recent completions</div>
          {recent.map((j) => {
            const poster = posterOutput(j);
            return (
              <button key={j.id} className="menu-item" onClick={() => (close(), openTake(j.id))}>
                <span className="activity-thumb" style={{ width: 28, height: 28 }}>
                  {poster ? <img src={poster.url} alt="" /> : j.provider === "elevenlabs" ? <AudioLines /> : <Clapperboard />}
                </span>
                <span className="grow truncate">
                  {j.label ?? KIND_LABEL[j.kind]}
                  <span className="desc">
                    {STATUS[j.status]?.label} · {ago(j.completed_at ?? j.created_at)}
                  </span>
                </span>
              </button>
            );
          })}
          <div className="divider" />
          <button className="menu-item" onClick={() => (close(), navigate("/library"))}>
            <LibraryBig /> Open Library
          </button>
        </div>
      )}
    </Popover>
  );
}

function ThemeMenu({ theme, setTheme }: { theme: ThemePref; setTheme: (t: ThemePref) => void }) {
  const opts: { v: ThemePref; label: string; icon: ReactNode }[] = [
    { v: "light", label: "Daylight Paper", icon: <Sun /> },
    { v: "dark", label: "Obsidian Dark", icon: <Moon /> },
    { v: "system", label: "System", icon: <Monitor /> },
  ];
  const resolvedLight =
    theme === "light" || (theme === "system" && typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: light)").matches);
  return (
    <Popover
      align="right"
      trigger={(_, toggle) => (
        <Button variant="default" size="sm" icon={resolvedLight ? <Sun /> : <Moon />} tip="Switch studio theme" onClick={toggle} className="theme-pill">
          <span className="mono theme-lbl" style={{ fontSize: 11 }}>
            {resolvedLight ? "Light" : "Dark"}
          </span>
        </Button>
      )}
    >
      {(close) => (
        <>
          <div className="menu-label">Studio theme</div>
          {opts.map((o) => (
            <button key={o.v} className="menu-item" onClick={() => (setTheme(o.v), close())}>
              {o.icon}
              {o.label}
              {theme === o.v && <span className="check">✓</span>}
            </button>
          ))}
        </>
      )}
    </Popover>
  );
}

export function Topbar({ title, onMenu, theme, setTheme, jobs, freshness, retry, onOpenTopUp }: { title: ReactNode; onMenu: () => void; theme: ThemePref; setTheme: (t: ThemePref) => void; jobs: Job[]; freshness: PollFreshness; retry: () => void; onOpenTopUp?: () => void }) {
  const { status, refreshStatus, toast } = useStudio();
  const spend = usePoll(() => api<SpendSummary>("/api/spend?analytics=0"), 20000);
  const b = spend.data;
  const [cmdOpen, setCmdOpen] = useState(false);
  const [togglingDryRun, setTogglingDryRun] = useState(false);
  const dryRun = Boolean(status?.settings?.dryRun);

  const toggleDryRun = async () => {
    if (togglingDryRun) return;
    const next = !dryRun;
    setTogglingDryRun(true);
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
    } finally {
      setTogglingDryRun(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <header className="topbar">
        <Button variant="ghost" size="sm" className="mobile-only" icon={<Menu />} tip="Menu" onClick={onMenu} />
        <span className="mobile-only">
          <Logo size={22} />
        </span>
        <div className="crumbs truncate">
          <span className="crumb-ns desktop-only">renderhaus</span>
          <span className="sep desktop-only">/</span>
          <span>{title}</span>
        </div>
        <div className="spacer" />
        <button type="button" className="cmd-trigger desktop-only" onClick={() => setCmdOpen(true)} title="Open studio command bar (Ctrl+K)">
          <Search />
          <span className="cmd-text">Search tools, models, studio…</span>
          <span className="kbd">⌘K</span>
        </button>
        {status && !isCloudStatus(status) && (
          <button
            type="button"
            className={`dryrun-pill ${dryRun ? "active" : ""}`}
            disabled={togglingDryRun}
            onClick={() => void toggleDryRun()}
            title={
              dryRun
                ? "Dry-Run ($0) active: every model renders sample MP4/PNG/MP3 locally at $0.00 spend. Click to disable."
                : "Enable $0 Dry-Run mode to test all 10 engines without API keys or spend"
            }
          >
            <FlaskConical />
            <span className="mono dryrun-lbl">{dryRun ? "Dry-Run · $0" : "Dry-Run"}</span>
          </button>
        )}
        <HealthIndicator />
        <PollConnectionStatus />
        <ActivityMenu jobs={jobs} freshness={freshness} retry={retry} />
        {status?.wallet && onOpenTopUp ? (
          <CloudWalletPill onOpenTopUp={onOpenTopUp} />
        ) : (
          b && (
            <button type="button" className="credits-pill desktop-only" onClick={() => navigate("/usage")} title="Spend this period">
              <DotMatrixIcon />
              <span className="credits-lbl">Spend:</span>
              <span className="num">{usd(b.overall.spentUsd)}</span>
            </button>
          )
        )}
        <ThemeMenu theme={theme} setTheme={setTheme} />
      </header>
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        theme={theme}
        setTheme={setTheme}
        isCloud={isCloudStatus(status)}
        onOpenTopUp={onOpenTopUp}
        dryRun={dryRun}
        onToggleDryRun={() => void toggleDryRun()}
      />
    </>
  );
}

/** Shared poll of recent jobs for the activity menu + nav counts. */
export function useRecentJobs() {
  const r = usePoll(() => api<{ jobs: Job[] }>("/api/jobs?limit=25").then((x) => x.jobs), 4000);
  const [jobs, setJobs] = useState<Job[]>([]);
  useEffect(() => {
    if (r.data) setJobs(r.data);
  }, [r.data]);
  return { jobs, refresh: r.refresh, freshness: r.freshness };
}
