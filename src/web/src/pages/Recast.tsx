import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  CircleAlert,
  Drama,
  Film,
  ImagePlus,
  Mic,
  Sparkles,
  UserRoundPen,
  X,
} from "lucide-react";
import {
  api,
  useEstimate,
  usePoll,
  type CostEstimate,
  type LookDto,
  type Preset,
  type ProviderId,
  type ProviderModelInfoDto,
  type ReuseSetupDto,
  type Upload,
} from "../lib/api";
import { secs, usd } from "../lib/format";
import { Button, Chips, Empty, Field, Seg, Skeleton, Switch, useStudio } from "../components/ui";
import { DropTile, FileRow, TakeGrid } from "../components/media";
import { VoiceTakePicker, type AudioChoice } from "../components/pickers";
import { ResolutionAdvicePanel } from "../components/resolution-advice";
import {
  rawAcceptFresh,
  rawQuoteExpired,
  rawQuoteFrom,
  rawQuoteStale,
  rawRequestChanged,
  rawReviewed,
  rawSubmitReady,
  requestKeyOf,
  useRawEstimate,
  useRawQuoteSubmit,
  type RawQuoteFlow,
} from "../lib/raw-quote";
import { fetchRecentJobs } from "../lib/recent-jobs";
import { ConnectKeyNotice, KeyGate } from "../components/setup";
import { NextStepHint } from "../components/next-step-hint";
import { recastNextStep } from "../lib/recast-next-step";
import { EnginePicker } from "../components/engine-picker";
import { frozenSelection, mapRecastCast, reuseRecastCast, reuseUpload, type RecastCast } from "../lib/recast-cast";
import { createReuseEditGuard, reuseMediaInputs } from "../lib/library-pages";
import { RecastCastEditor } from "../components/recast-cast-editor";

type Inspect = {
  durationS: number;
  width: number | null;
  height: number | null;
  cuts: number[];
  shots: number[];
  chunks: { start: number; end: number }[];
  error: string | null;
  hasAudio: boolean;
};
type Soundtrack = "auto" | "source" | "h3" | "voice";
type RecastTab = "h3" | "act_two" | "lipsync";

type EstimateProviderVideoResponse = {
  estimate: CostEstimate;
  quote: { quoteId: string; expiresAt: number };
  requestHash: string;
  manifestHash: string;
  provider: ProviderId;
  model: string;
  durationS: number;
  warnings?: string[];
};

function Step({ n, title, hint, children }: { n: number; title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel-section">
      <div className="row">
        <span className="step-check" style={{ width: 22, height: 22, fontSize: 11.5 }}>
          {n}
        </span>
        <span className="strong">{title}</span>
        {hint && (
          <span className="xs faint" style={{ marginLeft: "auto" }}>
            {hint}
          </span>
        )}
      </div>
      {children}
    </section>
  );
}

export function Recast({
  reuse,
  initialMode,
  videoJobId,
  voiceJobId,
}: {
  reuse?: string | null;
  initialMode?: string | null;
  videoJobId?: string | null;
  voiceJobId?: string | null;
}) {
  const studio = useStudio();
  const { toast } = studio;
  const parseTab = (m?: string | null): RecastTab =>
    m === "act_two" ? "act_two" : m === "lipsync" ? "lipsync" : "h3";
  const [tab, setTab] = useState<RecastTab>(() => parseTab(initialMode));

  // H3 Motion Recast state
  const [clip, setClip] = useState<(Upload & { inspect?: Inspect }) | null>(null);
  const [cast, setCast] = useState<RecastCast[]>([]);
  const [reuseMessage, setReuseMessage] = useState("");
  const reuseGuard = useRef(createReuseEditGuard());
  const [mapping, setMapping] = useState("");
  const [audio, setAudio] = useState<AudioChoice>(null);
  const [soundtrack, setSoundtrack] = useState<Soundtrack>("auto");
  const [resolution, setResolution] = useState<"768P" | "2K">("768P");
  const [targetResolution, setTargetResolution] = useState<"768P" | "2K">("768P");
  const [assumedKeep, setAssumedKeep] = useState("");
  const [flow, setFlow] = useState<RawQuoteFlow>({ phase: "idle", notice: null });
  const [now, setNow] = useState(() => Date.now());
  const [quoteNonce, setQuoteNonce] = useState(0);
  const refreshedQuote = useRef<string | null>(null);
  const [filter, setFilter] = useState<"all" | "review" | "kept">("all");

  // Runway Act-Two state
  const [actDrivingClip, setActDrivingClip] = useState<Upload | null>(null);
  const [actCharacterId, setActCharacterId] = useState<string>("");
  const [actLookRevisionId, setActLookRevisionId] = useState<string>("");
  const [actLooks, setActLooks] = useState<LookDto[]>([]);
  const [actPortrait, setActPortrait] = useState<Upload | null>(null);
  const [actBodyControl, setActBodyControl] = useState<boolean>(true);
  const [actIntensity, setActIntensity] = useState<number>(3);
  const [actAspect, setActAspect] = useState<string>("16:9");
  const [actSubmitting, setActSubmitting] = useState(false);
  const pendingActLookRef = useRef<string | null>(null);

  // Lip-Sync state
  const lipsyncModels: ProviderModelInfoDto[] = useMemo(
    () => (studio.status?.capabilities?.models ?? []).filter((m) => m.supportsLipsync),
    [studio.status?.capabilities?.models],
  );
  const [lipsyncKey, setLipsyncKey] = useState<string>("kling:kling-lip-sync");
  const activeLipsyncModel =
    lipsyncModels.find((m) => `${m.provider}:${m.model}` === lipsyncKey) ??
    lipsyncModels.find((m) => m.keyPresent) ??
    lipsyncModels[0] ??
    null;
  const [lipVideo, setLipVideo] = useState<Upload | null>(null);
  const [lipAudio, setLipAudio] = useState<AudioChoice>(() =>
    voiceJobId ? { jobId: voiceJobId, label: `Voice take ${voiceJobId.slice(0, 8)}` } : null,
  );
  const [lipSubmitting, setLipSubmitting] = useState(false);

  const characters = usePoll(() => api<{ presets: Preset[] }>("/api/presets").then((r) => r.presets), 0);

  const takes = usePoll(
    async () => {
      const [recasts, lipsyncs] = await Promise.all([
        fetchRecentJobs({ lane: "recast" }, 100),
        fetchRecentJobs({ lane: "lipsync" }, 60),
      ]);
      const byId = new Map<string, (typeof recasts)[number]>();
      for (const j of [...recasts, ...lipsyncs]) byId.set(j.id, j);
      return [...byId.values()].sort((a, b) => b.created_at - a.created_at);
    },
    3000,
  );

  useEffect(() => {
    if (!initialMode || reuse) return;
    setTab(parseTab(initialMode));
  }, [initialMode, reuse]);

  // Preload lip-sync source video & voice take when navigated from Episode take action
  useEffect(() => {
    if (!videoJobId) return;
    let alive = true;
    setTab("lipsync");
    if (voiceJobId) setLipAudio({ jobId: voiceJobId, label: `Voice take ${voiceJobId.slice(0, 8)}` });
    api<{ upload: Upload }>(`/api/jobs/${encodeURIComponent(videoJobId)}/promote-upload`, {
      body: { outputIndex: 0, kind: "video" },
    })
      .then((r) => {
        if (alive) setLipVideo(r.upload);
      })
      .catch((e) => alive && toast((e as Error).message, "error"));
    return () => {
      alive = false;
    };
  }, [videoJobId, voiceJobId, toast]);

  useEffect(() => {
    if (!actCharacterId) {
      setActLooks([]);
      setActLookRevisionId("");
      pendingActLookRef.current = null;
      return;
    }
    let alive = true;
    api<{ looks: LookDto[] }>(`/api/presets/${encodeURIComponent(actCharacterId)}/looks`)
      .then((r) => {
        if (!alive) return;
        const locked = (r.looks ?? []).filter((l) => l.state === "locked");
        setActLooks(locked);
        const requested = pendingActLookRef.current;
        pendingActLookRef.current = null;
        if (requested && locked.some((l) => l.id === requested)) {
          setActLookRevisionId(requested);
        } else {
          const def = locked.find((l) => l.is_default) ?? locked[0];
          setActLookRevisionId(def?.id ?? "");
        }
      })
      .catch(() => alive && setActLooks([]));
    return () => {
      alive = false;
    };
  }, [actCharacterId]);

  // H3 Motion Recast pricing & submission
  const minimaxConnected = !!studio.status?.keys.minimax.present;
  const elevenlabsConnected = !!studio.status?.keys.elevenlabs.present;
  const h3Ready = minimaxConnected && (!audio || elevenlabsConnected);

  const mappedCast = mapRecastCast(cast);
  const body =
    tab === "h3" && clip && mappedCast && mapping.trim()
      ? {
          sourceVideo: clip.path,
          cast: mappedCast,
          mappingPrompt: mapping,
          resolution,
          targetResolution,
          audioReference: audio ? { jobId: audio.jobId, path: audio.path } : null,
          soundtrack,
          ...(assumedKeep.trim() ? { assumedKeepRate: Number(assumedKeep) / 100 } : {}),
        }
      : null;
  type RecastEstimate = {
    estimate: CostEstimate;
    warnings: string[];
    segments: { start: number; end: number; duration: number }[];
    quote: { quoteId: string; expiresAt: number };
    resolutionAdvice?: import("../lib/api").ResolutionAdviceDto | null;
  };
  const est = useRawEstimate<RecastEstimate>("/api/estimate/recast", body, !!body, quoteNonce);
  const bodyKey = requestKeyOf(body);
  useEffect(() => {
    if (est.data && est.key && bodyKey && est.key === bodyKey && !est.loading)
      setFlow((f) => (est.isCurrent() ? rawReviewed(f, bodyKey, rawQuoteFrom(est.data!)) : f));
  }, [est.data, est.key, bodyKey, est.loading]);
  useEffect(() => {
    setFlow((f) => rawRequestChanged(f));
  }, [bodyKey]);
  useEffect(() => {
    if (flow.phase !== "reviewed" && flow.phase !== "stale") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [flow.phase]);
  useEffect(() => {
    if (
      (flow.phase === "reviewed" || flow.phase === "stale") &&
      flow.requestKey === bodyKey &&
      rawQuoteExpired(flow.quote, now)
    ) {
      const refreshId = `${flow.requestKey}:${flow.quote.quoteId}`;
      if (refreshedQuote.current !== refreshId) {
        refreshedQuote.current = refreshId;
        setQuoteNonce((n) => n + 1);
      }
    }
  }, [flow, now, bodyKey]);
  const reviewed = bodyKey ? rawSubmitReady(flow, bodyKey, now) : null;
  const submitted = useRawQuoteSubmit<RecastEstimate>({
    estimatePath: "/api/estimate/recast",
    body,
    reviewed,
    onStale: (fresh, reason, isCurrent) =>
      bodyKey &&
      setFlow((f) =>
        isCurrent() && f.phase !== "idle" && f.requestKey === bodyKey ? rawQuoteStale(f, bodyKey, fresh, reason) : f,
      ),
    onStaleError: (isCurrent) =>
      setFlow((f) =>
        isCurrent() && bodyKey && f.phase !== "idle" && f.requestKey === bodyKey
          ? rawQuoteStale(f, bodyKey, { ...f.quote, expiresAt: 0 }, "A fresh estimate is required.")
          : f,
      ),
    submitJob: async ({ quoteId, idempotencyKey }) => {
      await api("/api/jobs/recast", { body: { ...body, label: mapping.slice(0, 80), quoteId, idempotencyKey } });
    },
  });
  const nextStep = recastNextStep({
    clip: !!clip,
    cast: !!cast.length,
    members: cast,
    mapping: !!mapping.trim(),
    statusLoaded: !!studio.status,
    minimaxConnected,
    elevenlabsConnected: audio ? elevenlabsConnected : true,
    busy: submitted.busy || est.loading,
    stale: flow.phase === "stale",
    estimateError: est.error,
    reviewed: !!reviewed,
  });
  const nextAction = (id: string) => {
    if (id === "clip" || id === "cast") document.getElementById(`recast-${id}`)?.querySelector<HTMLElement>("input")?.click();
    else if (id.startsWith("member-")) {
      const target = document.getElementById(`recast-${id}`);
      const member = id.match(/^member-(\d+)-/);
      (target ?? (member ? document.getElementById(`recast-member-${member[1]}`) : null))?.focus();
    } else if (id === "mapping") document.getElementById("recast-mapping")?.focus();
    else if (id === "connect-minimax") studio.connect("minimax");
    else if (id === "connect-elevenlabs") studio.connect("elevenlabs");
    else if (id === "retry-price") setQuoteNonce((n) => n + 1);
    else if (id === "review-price") document.getElementById("recast-review-price")?.focus();
  };

  // Runway Act-Two pricing & submission
  const runwayConnected = !!studio.status?.keys.runway?.present;
  const actBody = useMemo(() => {
    if (tab !== "act_two" || !actDrivingClip) return null;
    if (!actLookRevisionId && !actPortrait) return null;
    return {
      provider: "runway" as const,
      model: "act_two",
      sourceVideo: actDrivingClip.path,
      ...(actLookRevisionId ? { lookRevisionId: actLookRevisionId } : {}),
      ...(!actLookRevisionId && actPortrait ? { firstFrame: actPortrait.path } : {}),
      bodyControl: actBodyControl,
      expressionIntensity: actIntensity,
      aspect: actAspect,
    };
  }, [tab, actDrivingClip, actLookRevisionId, actPortrait, actBodyControl, actIntensity, actAspect]);

  const actEst = useEstimate<EstimateProviderVideoResponse>(
    "/api/estimate/provider-video",
    actBody,
    !!actBody,
  );

  const submitActTwo = async () => {
    if (!actBody || !actEst.data || actSubmitting) return;
    setActSubmitting(true);
    try {
      await api("/api/jobs/provider-video", {
        body: {
          ...actBody,
          label: `Act-Two: ${actDrivingClip?.name ?? "performance"}`.slice(0, 72),
          quoteId: actEst.data.quote.quoteId,
          idempotencyKey: crypto.randomUUID(),
        },
      });
      toast("Runway Act-Two performance queued");
      takes.refresh();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setActSubmitting(false);
    }
  };

  // Lip-Sync pricing & submission
  const lipsyncProvider = (activeLipsyncModel?.provider ?? "kling") as ProviderId;
  const lipsyncConnected = !!studio.status?.keys[lipsyncProvider]?.present;
  const lipBody = useMemo(() => {
    if (tab !== "lipsync" || !activeLipsyncModel || !lipVideo || !lipAudio) return null;
    if (!lipAudio.jobId && !lipAudio.path) return null;
    return {
      provider: activeLipsyncModel.provider,
      model: activeLipsyncModel.model,
      sourceVideo: lipVideo.path,
      ...(lipAudio.jobId ? { audioJobId: lipAudio.jobId } : { audioPath: lipAudio.path }),
    };
  }, [tab, activeLipsyncModel, lipVideo, lipAudio]);

  const lipEst = useEstimate<EstimateProviderVideoResponse>(
    "/api/estimate/provider-video",
    lipBody,
    !!lipBody,
  );

  const submitLipsync = async () => {
    if (!lipBody || !lipEst.data || !activeLipsyncModel || lipSubmitting) return;
    setLipSubmitting(true);
    try {
      await api("/api/jobs/provider-video", {
        body: {
          ...lipBody,
          label: `Lip-Sync: ${lipVideo?.name ?? "clip"}`.slice(0, 72),
          quoteId: lipEst.data.quote.quoteId,
          idempotencyKey: crypto.randomUUID(),
        },
      });
      toast(`${activeLipsyncModel.label} queued`);
      takes.refresh();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setLipSubmitting(false);
    }
  };

  // Reuse setup across H3 Recast, Runway Act-Two, and Lip-Sync
  useEffect(() => {
    if (!reuse) return;
    let alive = true;
    const revision = reuseGuard.current.capture();
    setReuseMessage("Loading saved setup…");
    api<ReuseSetupDto>(`/api/jobs/${encodeURIComponent(reuse)}/reuse`)
      .then(async (data) => {
        if (!alive) return;
        if (!data.available) {
          setReuseMessage(data.unavailable_reason ?? "Saved setup is unavailable.");
          return;
        }
        if (!reuseGuard.current.unchanged(revision)) {
          setReuseMessage("Your edits were kept; the saved setup was not applied.");
          return;
        }
        const media = reuseMediaInputs(data.media);
        const source = data.media.find((m) => m.role === "reference_video");
        const video = source ? reuseUpload(source) : null;

        if (data.kind === "mp_lipsync") {
          setTab("lipsync");
          if (data.provider && data.model) setLipsyncKey(`${data.provider}:${data.model}`);
          setLipVideo(video);
          setLipAudio(media.audio);
          setReuseMessage(`Lip-Sync setup loaded from ${data.job_id}.`);
          return;
        }

        if (data.kind === "mp_video" && data.model === "act_two") {
          setTab("act_two");
          setActDrivingClip(video);
          if (data.aspect) setActAspect(data.aspect);
          if (data.look) {
            pendingActLookRef.current = data.look.lookRevisionId;
            setActCharacterId(data.character?.id ?? data.look.characterId);
          } else if (media.images[0]) {
            setActPortrait(media.images[0]);
          }
          setReuseMessage(`Runway Act-Two setup loaded from ${data.job_id}.`);
          return;
        }

        if (data.kind !== "h3_recast") {
          setReuseMessage(data.unavailable_reason ?? "This is not a Recast setup.");
          return;
        }
        setTab("h3");
        const members = reuseRecastCast(data.cast);
        if (!video || !members) {
          setReuseMessage("The frozen source or cast images are unavailable.");
          return;
        }
        const resolved = await Promise.all(
          members.map(async (member, index) => {
            if (member.kind !== "frozen") return member;
            try {
              const result = await api<{ look: LookDto }>(
                `/api/character-looks/${encodeURIComponent(member.frozenFrom.lookRevisionId)}`,
              );
              return { ...member, selection: frozenSelection(data.cast[index], result.look) };
            } catch {
              return member;
            }
          }),
        );
        if (!alive || !reuseGuard.current.unchanged(revision)) {
          if (alive) setReuseMessage("Your edits were kept; the saved setup was not applied.");
          return;
        }
        setClip(video);
        setCast(resolved);
        setMapping(data.prompt ?? "");
        setAudio(media.audio);
        if (data.resolution === "768P" || data.resolution === "2K") {
          setResolution(data.resolution);
          setTargetResolution(data.resolution);
        }
        setReuseMessage(`Setup from ${data.job_id}. Frozen look images are shown below.`);
        void api<Inspect>("/api/inspect-clip", { body: { path: video.path } })
          .then((inspect) => {
            if (alive) setClip((current) => (current?.path === video.path ? { ...current, inspect } : current));
          })
          .catch(() => {});
      })
      .catch((e) => {
        if (alive) setReuseMessage((e as Error).message);
      });
    return () => {
      alive = false;
    };
  }, [reuse]);

  const onClip = async (u: Upload[]) => {
    const c = u[0];
    setClip(c);
    try {
      const inspect = await api<Inspect>("/api/inspect-clip", { body: { path: c.path } });
      setClip({ ...c, inspect });
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };

  const submit = async () => {
    if (!reviewed) return;
    const outcome = await submitted.submit();
    if (outcome.ok) {
      if (outcome.current) {
        setFlow({ phase: "idle", notice: "Queued. Review the fresh price for another take." });
        setQuoteNonce((n) => n + 1);
      }
      toast("Recast queued — about 3–6 minutes per part");
      takes.refresh();
    } else if (!outcome.stale) {
      toast(outcome.message, "error");
    }
  };

  const ins = clip?.inspect;
  const all = takes.data ?? [];
  const shown = all.filter((j) =>
    filter === "kept" ? j.verdict === "kept" : filter === "review" ? j.status === "succeeded" && !j.verdict : true,
  );
  const activeGateProvider: ProviderId =
    tab === "act_two" ? "runway" : tab === "lipsync" ? lipsyncProvider : "minimax";

  return (
    <div className="tool">
      <aside className="tool-panel">
        <div className="studio-tabs" role="tablist" aria-label="Recast mode">
          {(
            [
              { value: "h3" as const, label: "01 · H3 Recast", icon: <UserRoundPen /> },
              { value: "act_two" as const, label: "02 · Act-Two", icon: <Drama /> },
              { value: "lipsync" as const, label: "03 · Lip-Sync", icon: <Mic /> },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={tab === opt.value}
              className={`studio-tab ${tab === opt.value ? "on" : ""}`}
              onClick={() => setTab(opt.value)}
            >
              {opt.icon}
              <span>{opt.label}</span>
            </button>
          ))}
        </div>

        {tab === "act_two" ? (
          <>
            <div className="tool-scroll">
              <div className="row between">
                <span className="row">
                  <Drama size={18} />
                  <span className="strong" style={{ fontSize: 15 }}>Runway Act-Two Performance</span>
                </span>
                <span className={`badge ${runwayConnected ? "success" : "outline"}`}>Runway Direct</span>
              </div>
              <div className="xs faint" style={{ marginTop: -8 }}>
                Drive any locked Character Look or portrait with a live-action facial and upper-body performance clip.
              </div>

              {reuse && reuseMessage && <div className="notice small">{reuseMessage}</div>}

              {!runwayConnected && (
                <ConnectKeyNotice provider="runway" name="Runway">
                  Connect your <strong>Runway</strong> API key in Settings to run Act-Two. Estimates stay free.
                </ConnectKeyNotice>
              )}

              <Step n={1} title="Driving performance video" hint="3–30 s">
                {actDrivingClip ? (
                  <div className="card" style={{ overflow: "hidden" }}>
                    <video
                      src={actDrivingClip.url}
                      controls
                      playsInline
                      style={{ width: "100%", maxHeight: 200, background: "#000" }}
                    />
                    <div style={{ padding: "8px 12px" }} className="row between">
                      <span className="small strong truncate">{actDrivingClip.name}</span>
                      <Button size="sm" variant="ghost" icon={<X />} onClick={() => setActDrivingClip(null)} />
                    </div>
                  </div>
                ) : (
                  <DropTile
                    accept="video/mp4,video/quicktime,video/webm,.mp4,.mov"
                    icon={<Film />}
                    title="Upload driving performance"
                    hint="Actor face & gesture clip (MP4 / MOV)"
                    onFiles={(u) => setActDrivingClip(u[0] ?? null)}
                  />
                )}
              </Step>

              <Step n={2} title="Target character" hint="locked look or portrait">
                <div className="grid cols-2">
                  <Field label="Character">
                    <select
                      className="select"
                      value={actCharacterId}
                      onChange={(e) => setActCharacterId(e.target.value)}
                    >
                      <option value="">Upload portrait below</option>
                      {(characters.data ?? []).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Locked look">
                    <select
                      className="select"
                      value={actLookRevisionId}
                      disabled={!actCharacterId || !actLooks.length}
                      onChange={(e) => setActLookRevisionId(e.target.value)}
                    >
                      {!actLooks.length ? (
                        <option value="">No locked looks</option>
                      ) : (
                        actLooks.map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.display_name}
                          </option>
                        ))
                      )}
                    </select>
                  </Field>
                </div>
                {!actLookRevisionId &&
                  (actPortrait ? (
                    <FileRow
                      icon={<ImagePlus />}
                      name={actPortrait.name}
                      meta="Character portrait"
                      onRemove={() => setActPortrait(null)}
                    />
                  ) : (
                    <DropTile
                      compact
                      accept="image/png,image/jpeg,image/webp"
                      icon={<ImagePlus />}
                      title="Or drop character portrait"
                      hint="PNG, JPG, WEBP"
                      onFiles={(u) => setActPortrait(u[0] ?? null)}
                    />
                  ))}
              </Step>

              <Step n={3} title="Motion & expression controls">
                <div
                  className="row between"
                  style={{
                    padding: "8px 12px",
                    borderRadius: 9,
                    border: "1px solid var(--border)",
                    background: "var(--surface-2)",
                  }}
                >
                  <div className="stack" style={{ gap: 2 }}>
                    <span className="xs strong">Upper-body & gesture transfer</span>
                    <span className="xs faint">Transfer head, shoulder, and hand motion alongside facial acting</span>
                  </div>
                  <Switch on={actBodyControl} onChange={setActBodyControl} label="Upper-body & gesture transfer" />
                </div>

                <Field label="Expression intensity">
                  <Seg
                    block
                    value={String(actIntensity)}
                    onChange={(v) => setActIntensity(Number(v))}
                    options={[
                      { value: "1", label: "1 · Subtle" },
                      { value: "2", label: "2" },
                      { value: "3", label: "3 · Natural" },
                      { value: "4", label: "4" },
                      { value: "5", label: "5 · Bold" },
                    ]}
                  />
                </Field>

                <Field label="Output aspect ratio">
                  <Chips
                    value={actAspect}
                    onChange={setActAspect}
                    options={["16:9", "9:16", "1:1", "4:3", "3:4"].map((r) => ({ value: r, label: r }))}
                  />
                </Field>
              </Step>
            </div>

            <div className="tool-foot">
              {actEst.data && (
                <div className="cost-line">
                  <span>Runway Act-Two · {actEst.data.durationS}s</span>
                  <strong className="num">{usd(actEst.data.estimate.totalUsd)}</strong>
                </div>
              )}
              {actEst.error && <div className="field-error">{actEst.error}</div>}
              <Button
                variant="primary"
                size="lg"
                block
                icon={<Sparkles />}
                loading={actSubmitting || actEst.loading}
                disabled={!runwayConnected || !actBody || !actEst.data || actSubmitting || actEst.loading}
                onClick={() => void submitActTwo()}
              >
                Run Act-Two Performance
                {actEst.data && <span className="cost num">Est. {usd(actEst.data.estimate.totalUsd)}</span>}
              </Button>
            </div>
          </>
        ) : tab === "lipsync" ? (
          <>
            <div className="tool-scroll">
              <div className="row between">
                <span className="row">
                  <Mic size={18} />
                  <span className="strong" style={{ fontSize: 15 }}>Studio Lip-Sync</span>
                </span>
                <span className={`badge ${lipsyncConnected ? "success" : "outline"}`}>
                  {activeLipsyncModel?.providerName ?? "Lip-Sync"}
                </span>
              </div>
              <div className="xs faint" style={{ marginTop: -8 }}>
                Sync any rendered Runway Gen-4.5, Kling 3.0, Veo 3.1, Grok Imagine, or Luma character shot to an ElevenLabs dialogue take.
              </div>

              {reuse && reuseMessage && <div className="notice small">{reuseMessage}</div>}

              {lipsyncModels.length > 0 && (
                <Field label="Lip-sync engine">
                  <EnginePicker
                    ariaLabel="Lip-sync engine"
                    models={lipsyncModels}
                    value={activeLipsyncModel ? `${activeLipsyncModel.provider}:${activeLipsyncModel.model}` : lipsyncKey}
                    onChange={(nextKey) => setLipsyncKey(nextKey)}
                  />
                </Field>
              )}

              {activeLipsyncModel && !lipsyncConnected && (
                <ConnectKeyNotice provider={activeLipsyncModel.provider} name={activeLipsyncModel.providerName}>
                  Connect your <strong>{activeLipsyncModel.providerName}</strong> key to run{" "}
                  {activeLipsyncModel.label}. Estimates stay free.
                </ConnectKeyNotice>
              )}

              <Step n={1} title="Source video clip" hint="MP4 or MOV">
                {lipVideo ? (
                  <div className="card" style={{ overflow: "hidden" }}>
                    <video
                      src={lipVideo.url}
                      controls
                      playsInline
                      style={{ width: "100%", maxHeight: 200, background: "#000" }}
                    />
                    <div style={{ padding: "8px 12px" }} className="row between">
                      <span className="small strong truncate">{lipVideo.name}</span>
                      <Button size="sm" variant="ghost" icon={<X />} onClick={() => setLipVideo(null)} />
                    </div>
                  </div>
                ) : (
                  <DropTile
                    accept="video/mp4,video/quicktime,video/webm,.mp4,.mov"
                    icon={<Film />}
                    title="Drop rendered video clip"
                    hint="Or click Lip-Sync Pass on an Episode take"
                    onFiles={(u) => setLipVideo(u[0] ?? null)}
                  />
                )}
              </Step>

              <Step n={2} title="Dialogue voiceover" hint="ElevenLabs take or audio file">
                <VoiceTakePicker value={lipAudio} onChange={setLipAudio} />
              </Step>
            </div>

            <div className="tool-foot">
              {lipEst.data && (
                <div className="cost-line">
                  <span>
                    {activeLipsyncModel?.label} · {lipEst.data.durationS}s
                  </span>
                  <strong className="num">{usd(lipEst.data.estimate.totalUsd)}</strong>
                </div>
              )}
              {lipEst.error && <div className="field-error">{lipEst.error}</div>}
              <Button
                variant="primary"
                size="lg"
                block
                icon={<Mic />}
                loading={lipSubmitting || lipEst.loading}
                disabled={!lipsyncConnected || !lipBody || !lipEst.data || lipSubmitting || lipEst.loading}
                onClick={() => void submitLipsync()}
              >
                Run Lip-Sync
                {lipEst.data && <span className="cost num">Est. {usd(lipEst.data.estimate.totalUsd)}</span>}
              </Button>
            </div>
          </>
        ) : (
          <>
            <div
              className="tool-scroll"
              onChangeCapture={() => reuseGuard.current.markEdited()}
              onDropCapture={() => reuseGuard.current.markEdited()}
              onClickCapture={() => reuseGuard.current.markEdited()}
            >
              <div className="row between">
                <span className="row">
                  <UserRoundPen size={18} />
                  <span className="strong" style={{ fontSize: 15 }}>Recast footage</span>
                </span>
                <span className="badge outline">MiniMax-H3</span>
              </div>
              <div className="xs faint" style={{ marginTop: -8 }}>
                Replace the people in a clip. Motion, camera, cuts and soundtrack come from your footage.
              </div>

              {reuse && <div className="notice small">{reuseMessage}</div>}
              <div id="recast-clip">
                <Step n={1} title="Source clip" hint="5–30 s · shots ≤ 15 s">
                  {clip ? (
                    <div className="card" style={{ overflow: "hidden" }}>
                      <video
                        src={clip.url}
                        controls
                        playsInline
                        style={{ width: "100%", maxHeight: 240, background: "#000" }}
                      />
                      <div style={{ padding: "10px 12px" }} className="stack sm">
                        <div className="row between">
                          <span className="small strong truncate">{clip.name}</span>
                          <Button size="sm" variant="ghost" icon={<X />} tip="Remove" onClick={() => setClip(null)} />
                        </div>
                        <div className="xs muted num">
                          {secs(clip.durationS)} · {clip.width}×{clip.height}
                          {ins
                            ? ` · ${ins.shots.length} shot${ins.shots.length > 1 ? "s" : ""} · ${ins.chunks.length} render part${ins.chunks.length > 1 ? "s" : ""}`
                            : " · finding cuts…"}
                        </div>
                        {ins && ins.shots.length > 1 && (
                          <div className="row" style={{ gap: 2 }} aria-label="Shots">
                            {ins.shots.map((s, i) => (
                              <span
                                key={i}
                                title={`Shot ${i + 1}: ${s}s`}
                                style={{
                                  flex: s,
                                  height: 6,
                                  borderRadius: 3,
                                  background: s > 15 ? "var(--danger)" : "var(--surface-3)",
                                }}
                              />
                            ))}
                          </div>
                        )}
                        {ins?.error && (
                          <div className="field-error">
                            <CircleAlert size={13} /> {ins.error}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <DropTile
                      accept="video/mp4,video/quicktime,.mp4,.mov"
                      icon={<Film />}
                      title="Upload footage"
                      hint="MP4 or MOV · drag & drop"
                      onFiles={onClip}
                    />
                  )}
                </Step>
              </div>

              <div id="recast-cast">
                <Step n={2} title="Cast">
                  <RecastCastEditor cast={cast} onChange={setCast} />
                </Step>
              </div>

              <Step n={3} title="Who becomes whom">
                <textarea
                  id="recast-mapping"
                  className="textarea"
                  rows={3}
                  placeholder="e.g. The anchor at the desk becomes Image 1. The guest on the left becomes Image 2."
                  value={mapping}
                  onChange={(e) => setMapping(e.target.value)}
                />
              </Step>

              <Step n={4} title="Voiceover" hint="optional">
                <VoiceTakePicker value={audio} onChange={setAudio} />
              </Step>

              <Field label="Soundtrack in the final video">
                <Seg
                  block
                  value={soundtrack}
                  onChange={setSoundtrack}
                  options={[
                    { value: "auto", label: "Auto" },
                    { value: "source", label: "Original" },
                    { value: "h3", label: "H3 audio" },
                    { value: "voice", label: "Voice only" },
                  ]}
                />
                <span className="field-hint">
                  {soundtrack === "auto"
                    ? "Keeps your clip’s audio — or H3’s performance of the voiceover when one is attached."
                    : soundtrack === "source"
                      ? "The original soundtrack from your clip."
                      : soundtrack === "h3"
                        ? "The audio H3 generates with the video."
                        : "Just the voiceover, lined up with the performance."}
                </span>
              </Field>

              <div className="panel-section">
                <div className="panel-title">
                  <span>Quality</span>
                </div>
                <Chips
                  value={resolution}
                  onChange={setResolution}
                  options={[
                    { value: "768P", label: "768p preview · $0.08/s" },
                    { value: "2K", label: "2K final · $0.13/s" },
                  ]}
                />
                <div className="panel-title" style={{ marginTop: 6 }}>
                  <span>Finishing target</span>
                </div>
                <Chips
                  value={targetResolution}
                  onChange={(v) => {
                    setTargetResolution(v);
                    if (v === "768P") setResolution("768P");
                  }}
                  options={[
                    { value: "2K", label: "Finish at 2K" },
                    { value: "768P", label: "768P only", disabled: resolution === "2K" },
                  ]}
                />
              </div>

              <ResolutionAdvicePanel
                advice={est.data?.resolutionAdvice ?? null}
                currentChoice={resolution === "2K" ? "direct2K" : "preview768"}
                assumed={assumedKeep}
                onAssumedChange={setAssumedKeep}
                disabled={!h3Ready}
                onUseRecommendation={(choice) => {
                  if (choice === "direct2K") {
                    setResolution("2K");
                    setTargetResolution("2K");
                  } else {
                    setResolution("768P");
                  }
                }}
              />
            </div>

            <div className="tool-foot">
              {est.data && (
                <div className="cost-line">
                  <span>
                    Estimated cost
                    {est.data.segments.length > 1 ? ` · ${est.data.segments.length} parts` : ""} · output + source
                    seconds
                  </span>
                  <strong className="num">
                    {usd(
                      (reviewed ?? (flow.phase === "stale" ? flow.quote : null))?.totalUsd ??
                        est.data.estimate.totalUsd,
                    )}
                  </strong>
                </div>
              )}
              {flow.phase === "stale" && flow.requestKey === bodyKey && (
                <div className="field-error" style={{ gap: 6 }}>
                  <span>{flow.reason} Review the updated price before submitting.</span>
                  <Button
                    id="recast-review-price"
                    size="sm"
                    variant="ghost"
                    disabled={rawQuoteExpired(flow.quote, Date.now()) || est.loading}
                    onClick={() =>
                      setFlow((f) =>
                        f.phase === "stale" && !rawQuoteExpired(f.quote, Date.now()) ? rawAcceptFresh(f) : f,
                      )
                    }
                  >
                    Accept updated price
                    {flow.previousUsd != null ? ` (${usd(flow.previousUsd)} → ${usd(flow.quote.totalUsd)})` : ""}
                  </Button>
                </div>
              )}
              {est.error && (
                <div className="field-error">
                  {est.error}{" "}
                  <Button size="sm" variant="ghost" onClick={() => setQuoteNonce((n) => n + 1)}>
                    Retry estimate
                  </Button>
                </div>
              )}
              {submitted.notice && (
                <div className="field-error">
                  {submitted.notice}{" "}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      submitted.setNotice(null);
                      setQuoteNonce((n) => n + 1);
                    }}
                  >
                    Refresh estimate
                  </Button>
                </div>
              )}
              {est.data?.warnings?.map((w) => (
                <div key={w} className="xs faint">
                  {w}
                </div>
              ))}
              <Button
                aria-describedby={nextStep ? "recast-next-step" : undefined}
                variant="primary"
                size="lg"
                block
                loading={submitted.busy || est.loading}
                disabled={!h3Ready || !body || !reviewed || submitted.busy || est.loading}
                onClick={submit}
                icon={<Sparkles />}
              >
                Recast at {resolution === "2K" ? "2K" : "768p"}
                {reviewed && <span className="cost num">Est. {usd(reviewed.totalUsd)}</span>}
              </Button>
              <NextStepHint id="recast-next-step" step={nextStep} onAction={nextAction} />
            </div>
          </>
        )}
      </aside>

      <section className="tool-results">
        <div className="ns-bar">
          <div className="stack sm" style={{ gap: 4 }}>
            <div className="ns-path">
              <span className="ns-owner">renderhaus</span>
              <span className="slash">/</span>
              <span>
                {tab === "act_two"
                  ? "runway/act-two-performance"
                  : tab === "lipsync"
                    ? `${activeLipsyncModel?.provider ?? "kling"}/${activeLipsyncModel?.model ?? "lip-sync"}`
                    : "hailuo-h3/recast-motion-lock"}
              </span>
            </div>
            <div className="row wrap" style={{ gap: 6 }}>
              <span className="badge info">
                {tab === "lipsync" ? "Audio-to-Video" : "Performance Transfer"}
              </span>
              <span className="badge success">$ 1:1 At-Cost</span>
              <span className="badge outline">
                {tab === "h3" ? "Auto Cut-Stitch" : "SHA-256 Provenance"}
              </span>
            </div>
          </div>
          {tab === "h3" && reviewed && (
            <span className="badge solid" style={{ height: 26, padding: "0 10px" }}>
              Est. {usd(reviewed.totalUsd)}
            </span>
          )}
        </div>
        <KeyGate provider={activeGateProvider} />
        <div className="tool-results-head">
          <h2 className="section-title">Recasts & performances</h2>
          <Seg
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: `All ${all.length ? all.length : ""}` },
              { value: "review", label: "To review" },
              { value: "kept", label: "Kept" },
            ]}
          />
        </div>
        {takes.loading && !takes.data ? (
          <div className="takes">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} h={340} r={14} />
            ))}
          </div>
        ) : (
          <TakeGrid
            jobs={shown}
            all={all}
            onChange={takes.refresh}
            empty={
              <div className="card">
                <Empty
                  icon={<UserRoundPen />}
                  title={all.length ? "Nothing here yet" : "Recast, perform, or lip-sync your first clip"}
                >
                  {all.length
                    ? "Try another filter."
                    : "Switch between H3 Motion Recast (multi-shot cut-stitch), Runway Act-Two character performance, and Studio Lip-Sync on the left."}
                </Empty>
              </div>
            }
          />
        )}
      </section>
    </div>
  );
}
