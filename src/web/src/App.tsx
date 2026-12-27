import { Suspense, lazy, useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError, api, isCloudStatus, type Status } from "./lib/api";
import { cloudUnavailable, setCloudMode } from "./lib/cloud-mode";
import { useRoute, useTheme } from "./lib/router";
import { Skeleton, StudioCtx, useConfirm, useToasts } from "./components/ui";
import { Sidebar, Topbar, useRecentJobs } from "./components/shell";
import { ConnectDialog, PROVIDERS, type ProviderId } from "./components/setup";
import { TakeDrawer } from "./components/media";
import { CloudTopUpDialog } from "./components/cloud-wallet";

const Home = lazy(() => import("./pages/Home").then((m) => ({ default: m.Home })));
const ProductStudio = lazy(() => import("./pages/ProductStudio"));
const Library = lazy(() => import("./pages/Library").then((m) => ({ default: m.Library })));
const Generate = lazy(() => import("./pages/Generate").then((m) => ({ default: m.Generate })));
const Recast = lazy(() => import("./pages/Recast").then((m) => ({ default: m.Recast })));
const VoiceStudio = lazy(() => import("./pages/Voice").then((m) => ({ default: m.VoiceStudio })));
const Episodes = lazy(() => import("./pages/Episodes").then((m) => ({ default: m.Episodes })));
const EpisodeWorkspace = lazy(() => import("./pages/Episode").then((m) => ({ default: m.EpisodeWorkspace })));
const Characters = lazy(() => import("./pages/Characters").then((m) => ({ default: m.Characters })));
const Usage = lazy(() => import("./pages/Usage").then((m) => ({ default: m.Usage })));
const Settings = lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings })));

export function App() {
  const { path, query } = useRoute();
  const [theme, setTheme] = useTheme();
  const [status, setStatus] = useState<Status | null>(null);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("h3.sidebar") === "collapsed");
  const [mobileNav, setMobileNav] = useState(false);
  const [connectFor, setConnectFor] = useState<ProviderId | null>(null);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [takeId, setTakeId] = useState<string | null>(null);
  const linkedTake = path === "/library" ? query.get("take") : null;
  const showTake = linkedTake ?? takeId;
  const openTake = (id: string) => {
    if (path !== "/library") { setTakeId(id); return; }
    const params = new URLSearchParams(location.search);
    params.set("take", id);
    history.replaceState(null, "", `${location.pathname}?${params}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  const closeTake = () => {
    setTakeId(null);
    if (path === "/library" && location.search) {
      const params = new URLSearchParams(location.search);
      params.delete("take");
      history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }
  };
  const [bump, setBump] = useState(0);
  const toasts = useToasts();
  const confirm = useConfirm();
  const recent = useRecentJobs();

  const refreshStatus = useCallback(
    () =>
      void api<Status>("/api/status")
        .then(setStatus)
        .catch((err: unknown) => {
          if (err instanceof ApiError && err.status === 401 && !location.pathname.startsWith("/cloud/")) {
            window.location.assign("/cloud/login");
          }
        }),
    [],
  );
  useEffect(() => {
    refreshStatus();
    const t = setInterval(refreshStatus, 20000);
    return () => clearInterval(t);
  }, [refreshStatus]);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const topup = params.get("topup");
    if (topup === "success") {
      toasts.push("Credits added to your studio wallet!");
      refreshStatus();
      params.delete("topup");
      history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
    } else if (topup === "open") {
      setTopUpOpen(true);
      params.delete("topup");
      history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
    }
  }, [refreshStatus, toasts]);
  useEffect(() => localStorage.setItem("h3.sidebar", collapsed ? "collapsed" : "open"), [collapsed]);

  const seg = path.split("/").filter(Boolean);
  let page: ReactNode;
  let title: ReactNode;
  let full = false;
  switch (seg[0] ?? "") {
    case "":
      page = <Home />;
      title = "Home";
      break;
    case "library":
      page = <Library key={bump} />;
      title = "Library";
      break;
    case "studio":
      page = <ProductStudio id={seg[1]} query={query} />;
      title = "Product Studio";
      break;
    case "generate":
      page = <Generate audio={query.get("audio")} reuse={query.get("reuse")} tab={query.get("tab")} initialPrompt={query.get("prompt")} />;
      title = "Video Studio";
      full = true;
      break;
    case "recast":
      page = (
        <Recast
          reuse={query.get("reuse")}
          initialMode={query.get("mode")}
          videoJobId={query.get("videoJob")}
          voiceJobId={query.get("voiceJob")}
        />
      );
      title = "Recast";
      full = true;
      break;
    case "voice":
      page = <VoiceStudio initialText={query.get("text")} />;
      title = "Voice";
      full = true;
      break;
    case "episodes":
      if (seg[1]) {
        page = <EpisodeWorkspace id={decodeURIComponent(seg[1])} />;
        title = "Episode";
        full = true;
      } else {
        page = <Episodes startNew={query.get("new") === "1"} />;
        title = "Episodes";
      }
      break;
    case "characters":
      page = <Characters />;
      title = "Characters";
      break;
    case "usage":
      page = <Usage />;
      title = "Usage";
      break;
    case "settings":
      page = <Settings section={seg[1] ?? ""} onOpenTopUp={() => setTopUpOpen(true)} />;
      title = "Settings";
      break;
    default:
      page = <Home />;
      title = "Home";
  }

  const cloud = isCloudStatus(status);
  setCloudMode(cloud);
  // Cloud tenants never paste keys: engines are operator-managed pools.
  const connect = (id: ProviderId | null) => {
    if (id && cloud) {
      toasts.push(cloudUnavailable(PROVIDERS[id]?.name ?? id), "info");
      return;
    }
    setConnectFor(id);
  };

  return (
    <StudioCtx.Provider
      value={{
        status,
        refreshStatus,
        toast: toasts.push,
        confirm: confirm.confirm,
        connect,
        openTake,
      }}
    >
      <div className="spectrum-bar" aria-hidden="true">
        <i /><i /><i /><i /><i /><i />
      </div>
      <div className={`app ${collapsed ? "collapsed" : ""}`}>
        <Sidebar
          path={path}
          collapsed={collapsed}
          onCollapse={() => setCollapsed((c) => !c)}
          open={mobileNav}
          onClose={() => setMobileNav(false)}
          activeCount={recent.jobs.filter((j) => ["waiting", "queued", "submitting", "submitted", "processing", "downloading"].includes(j.status)).length}
        />
        <div className="main-col">
          <Topbar title={title} onMenu={() => setMobileNav(true)} theme={theme} setTheme={setTheme} jobs={recent.jobs} freshness={recent.freshness} retry={recent.refresh} onOpenTopUp={() => setTopUpOpen(true)} />
          <main className={`main ${full ? "full" : ""}`} key={path}>
            <Suspense fallback={<div style={{ padding: 24 }}><Skeleton h={320} r={14} /></div>}>
              {page}
            </Suspense>
          </main>
        </div>
      </div>
      {!cloud && <ConnectDialog provider={connectFor} onClose={() => setConnectFor(null)} />}
      <CloudTopUpDialog open={topUpOpen} onClose={() => setTopUpOpen(false)} />
      <TakeDrawer jobId={showTake} onClose={closeTake} onChange={() => (recent.refresh(), setBump((b) => b + 1))} />
      {confirm.view}
      {toasts.view}
    </StudioCtx.Provider>
  );
}
