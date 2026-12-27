import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Camera, CircleAlert, Clapperboard, FileVideo, Frame, ImagePlus, Sparkles, Type, UsersRound, Video } from "lucide-react";
import {
  ApiError,
  api,
  usePoll,
  type CostEstimate,
  type Job,
  type KeyframeSheetPreset,
  type MotionPresetCatalogEntry,
  type ProviderModelInfoDto,
  type ReuseSetupDto,
  type Upload,
} from "../lib/api";
import { chars, usd } from "../lib/format";
import { Button, Chips, Empty, Field, Seg, Skeleton, useStudio } from "../components/ui";
import { DropTile, FileRow, TakeGrid, ThumbGrid } from "../components/media";
import { VoiceTakePicker, type AudioChoice } from "../components/pickers";
import { KeyGate } from "../components/setup";
import { navigate } from "../lib/router";
import { TemplateForm, type TemplateGenerateOperation, type TemplateSubmitOutcome } from "../components/template-form";
import { formStateIdentity, initialTemplateFormState, type TemplateFormSeed } from "../lib/template-form-state";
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
import { createReuseEditGuard, reuseMediaInputs } from "../lib/library-pages";
import { NextStepHint } from "../components/next-step-hint";
import { generateNextStep } from "../lib/generate-next-step";
import { KeyframeLabForm, KeyframeResultsGrid, type KeyframeLabSeed } from "../components/keyframe-lab";
import { MultiProviderVideoForm, type ExternalVideoSeed } from "../components/multi-provider-video-form";
import { EnginePicker } from "../components/engine-picker";

type Mode = "ref2va" | "t2va" | "fl2va";
const MODE_HELP: Record<Mode, string> = {
  ref2va: "Lock characters and style with reference images, clips and a voiceover. Best for recurring characters.",
  t2va: "Describe the shot in words. Sound is generated with the video.",
  fl2va: "Give a start frame and/or an end frame; H3 animates between them.",
};
const SUGGESTIONS: Record<Mode, string[]> = {
  ref2va: [
    "Image 1 sits at the news desk and delivers the line to camera; slow push-in.",
    "Image 1 reports live in heavy rain, hood dripping, handheld camera.",
    "Two-shot at the desk: Image 1 turns to Image 2 and reacts.",
  ],
  t2va: [
    "A felt-puppet news anchor slams a stack of papers on the desk and says “Good evening.”",
    "Rain-soaked city street at night, neon reflections, slow dolly forward.",
    "Close-up of a vintage microphone on a desk, studio lights flicker on.",
  ],
  fl2va: [
    "The character’s scowl slowly breaks into a smug smile.",
    "Camera glides from the first frame to the last in one smooth move.",
  ],
};
const RATIOS = ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"];

function RatioIcon({ r }: { r: string }) {
  if (r === "adaptive") return <Sparkles />;
  const [w, h] = r.split(":").map(Number);
  const s = 14 / Math.max(w, h);
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <rect
        x={(14 - w * s) / 2 + 0.75}
        y={(14 - h * s) / 2 + 0.75}
        width={w * s - 1.5}
        height={h * s - 1.5}
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}

// Track the template's actual form state, rather than clicks that only open or close its pickers.
function TrackedTemplateForm({ onEdit, ...props }: ComponentProps<typeof TemplateForm> & { onEdit: () => void }) {
  const previous = useRef(formStateIdentity(initialTemplateFormState(props.seed)));
  return (
    <div
      style={{ display: "contents" }}
      onInputCapture={(event) => {
        // Invalid scenario text is local to TemplateForm and therefore absent from its snapshot.
        const target = event.target;
        if (
          target instanceof Element &&
          !target.closest('[role="dialog"]') &&
          ((target instanceof HTMLInputElement && target.type !== "file") || target instanceof HTMLTextAreaElement)
        )
          onEdit();
      }}
    >
      <TemplateForm
        {...props}
        onChange={(snapshot) => {
          const identity = formStateIdentity(snapshot.state);
          if (identity !== previous.current) onEdit();
          previous.current = identity;
          props.onChange?.(snapshot);
        }}
      />
    </div>
  );
}

export function Generate({
  audio: preAudio,
  reuse,
  tab,
  initialPrompt,
}: {
  audio?: string | null;
  reuse?: string | null;
  tab?: string | null;
  initialPrompt?: string | null;
}) {
  const studio = useStudio();
  const validTab = (t?: string | null): "custom" | "template" | "keyframes" =>
    t === "template" || t === "keyframes" ? t : "custom";
  const [route, setRoute] = useState<"custom" | "template" | "keyframes">(() => validTab(tab));
  const [videoEngineKey, setVideoEngineKey] = useState<string>(() =>
    tab === "models" ? "runway:gen4.5" : "minimax:MiniMax-H3",
  );
  const [keyframeSeed, setKeyframeSeed] = useState<KeyframeLabSeed | null>(null);
  const [externalSeed, setExternalSeed] = useState<ExternalVideoSeed | null>(null);

  const videoEngines: ProviderModelInfoDto[] = useMemo(
    () => (studio.status?.capabilities?.models ?? []).filter((m) => m.kind === "video" && !m.supportsActTwo),
    [studio.status?.capabilities?.models],
  );
  const activeVideoEngine = useMemo(
    () => videoEngines.find((m) => `${m.provider}:${m.model}` === videoEngineKey) ?? videoEngines[0] ?? null,
    [videoEngines, videoEngineKey],
  );
  const isMinimaxEngine = !activeVideoEngine || activeVideoEngine.model === "MiniMax-H3";

  const [catalog, setCatalog] = useState<MotionPresetCatalogEntry[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(() => (initialPrompt ? "t2va" : "ref2va"));
  const [prompt, setPrompt] = useState(() => initialPrompt ?? "");
  const [images, setImages] = useState<Upload[]>([]);
  const [videos, setVideos] = useState<Upload[]>([]);
  const [first, setFirst] = useState<Upload | null>(null);
  const [last, setLast] = useState<Upload | null>(null);
  const [audio, setAudio] = useState<AudioChoice>(preAudio ? { jobId: preAudio, label: "Voice take" } : null);
  const [duration, setDuration] = useState<string>(preAudio ? "auto" : "5");
  const [resolution, setResolution] = useState<"768P" | "2K">("768P");
  const [targetResolution, setTargetResolution] = useState<"768P" | "2K">("768P");
  const [assumedKeep, setAssumedKeep] = useState("");
  const [flow, setFlow] = useState<RawQuoteFlow>({ phase: "idle", notice: null });
  const [now, setNow] = useState(() => Date.now());
  const [quoteNonce, setQuoteNonce] = useState(0);
  const refreshedQuote = useRef<string | null>(null);
  const [aspect, setAspect] = useState("9:16");
  const [filter, setFilter] = useState<"all" | "review" | "kept">("all");
  const [reuseData, setReuseData] = useState<ReuseSetupDto | null>(null);
  const [reuseError, setReuseError] = useState<string | null>(null);
  const [reuseSeed, setReuseSeed] = useState<TemplateFormSeed | null>(null);
  const [reuseEdited, setReuseEdited] = useState(false);
  const reuseGuard = useRef(createReuseEditGuard());
  const currentReuse = useRef(reuse);
  currentReuse.current = reuse;

  const takes = usePoll(() => fetchRecentJobs({ lane: "generate" }, 120), 3000);
  const keyframeTakes = usePoll(
    () => (route === "keyframes" ? fetchRecentJobs({ lane: "image" }, 80) : Promise.resolve([])),
    3000,
    [route],
  );

  const customActive = route === "custom" && isMinimaxEngine;

  useEffect(() => {
    if (!tab || reuse) return;
    if (tab === "models") {
      setRoute("custom");
      setVideoEngineKey((prev) => (prev === "minimax:MiniMax-H3" ? "runway:gen4.5" : prev));
    } else {
      setRoute(validTab(tab));
    }
  }, [tab, reuse]);

  // A catalog failure keeps the Custom route untouched.
  useEffect(() => {
    if (catalog || catalogError) return;
    let alive = true;
    api<{ presets: MotionPresetCatalogEntry[] }>("/api/motion-presets")
      .then((r) => alive && setCatalog(r.presets ?? []))
      .catch((e: Error) => alive && setCatalogError(e.message));
    return () => {
      alive = false;
    };
  }, [catalog, catalogError]);

  // I10 "Reuse setup": a LOCAL preview of the frozen snapshot. No provider/upload call happens
  // here, and unavailable originals never fall back to current files or the latest look.
  useEffect(() => {
    if (!reuse) return;
    let alive = true;
    const revision = reuseGuard.current.capture();
    setReuseError(null);
    setReuseEdited(false);
    setReuseData(null);
    setReuseSeed(null);
    setRoute("custom");
    setPrompt("");
    setImages([]);
    setVideos([]);
    setFirst(null);
    setLast(null);
    setAudio(null);
    api<ReuseSetupDto>(`/api/jobs/${encodeURIComponent(reuse)}/reuse`)
      .then((r) => {
        if (!alive || currentReuse.current !== reuse) return;
        setReuseData(r);
        if (!r.available) return;
        if (!reuseGuard.current.unchanged(revision)) {
          setReuseEdited(true);
          return;
        }
        const media = reuseMediaInputs(r.media);
        if (r.kind === "img_generate") {
          setRoute("keyframes");
          const sheetPreset = ((r.template_request as any)?.sheetPreset ?? "single") as KeyframeSheetPreset;
          setKeyframeSeed({
            nonce: Date.now(),
            sheetPreset,
            prompt: r.prompt ?? "",
            aspect: r.aspect ?? "16:9",
            characterId: r.character?.id ?? r.look?.characterId ?? "",
            lookRevisionId: r.look?.lookRevisionId ?? "",
            sourceUpload: sheetPreset === "edit" ? (media.images[0] ?? null) : null,
          });
          return;
        }
        if (r.kind === "mp_video" && r.provider && r.model) {
          setVideoEngineKey(`${r.provider}:${r.model}`);
          setRoute(r.template ? "template" : "custom");
          setExternalSeed({
            nonce: Date.now(),
            prompt: r.prompt ?? "",
            firstFrame: media.first ?? null,
            lastFrame: media.last ?? null,
            aspect: r.aspect ?? "16:9",
            duration: r.duration_s ?? undefined,
            resolution: (r.resolution as string | null) ?? null,
            characterId: r.character?.id ?? r.look?.characterId ?? "",
            lookRevisionId: r.look?.lookRevisionId ?? "",
            motionPresetId: r.template?.id ?? null,
          });
          return;
        }
        setVideoEngineKey("minimax:MiniMax-H3");
        if (r.template_request) {
          const req = r.template_request as any;
          setReuseSeed({
            presetId: req.motionPreset?.id ?? r.template?.id ?? null,
            fields: {
              action: req.fields?.action ?? "",
              setting: req.fields?.setting ?? "",
              lighting: req.fields?.lighting ?? "",
              look: req.fields?.look ?? "",
              foreground: req.fields?.foreground ?? "",
            },
            characterId: r.character?.id ?? r.look?.characterId ?? null,
            lookRevisionId: r.look?.lookRevisionId ?? null,
            speaking: !!r.script,
            script: r.script ?? "",
            audio: media.audio ? { path: media.audio.path } : null,
            durationMode: typeof req.duration === "number" ? "explicit" : "auto",
            durationSeconds: typeof req.duration === "number" ? req.duration : 10,
            aspect: req.aspect ?? "9:16",
            resolutionPolicy: req.resolutionPolicy ?? "preview_first",
            targetResolution: req.targetResolution ?? "2K",
            deliverySoundtrack: req.deliverySoundtrack ?? "h3",
            assumedKeepRate: typeof req.expectedKeepRate === "number" ? req.expectedKeepRate : null,
          });
          setRoute("template");
        } else if (r.mode === "t2va" || r.mode === "fl2va" || r.mode === "ref2va") {
          setMode(r.mode);
          setPrompt(r.prompt ?? "");
          if (r.resolution === "768P" || r.resolution === "2K") {
            setResolution(r.resolution);
            setTargetResolution(r.resolution);
          }
          if (r.aspect && (RATIOS.includes(r.aspect) || (r.mode === "ref2va" && r.aspect === "adaptive")))
            setAspect(r.aspect);
          else if (r.mode === "t2va") setAspect("9:16");
          if (r.duration_s != null) setDuration(String(r.duration_s));
          setImages(media.images);
          setVideos(media.videos);
          setFirst(media.first);
          setLast(media.last);
          setAudio(media.audio);
        }
      })
      .catch((e) => alive && currentReuse.current === reuse && setReuseError((e as Error).message));
    return () => {
      alive = false;
    };
  }, [reuse]);

  const submitTemplate = async (op: TemplateGenerateOperation): Promise<TemplateSubmitOutcome> => {
    try {
      const r = await api<{ job: Job }>("/api/jobs/preset", {
        body: { ...op.request, quoteId: op.quote.quoteId, idempotencyKey: op.idempotencyKey },
      });
      return { ok: true, job: r.job };
    } catch (e) {
      if (e instanceof ApiError)
        return { ok: false, status: e.status, body: (e.body as Record<string, unknown>) ?? { message: e.message } };
      return { ok: false, status: 0, body: { code: "NETWORK", message: (e as Error).message, retryable: true } };
    }
  };

  const hasAudio = mode === "ref2va" && !!audio;
  const minimaxConnected = !!studio.status?.keys.minimax.present;
  const elevenlabsConnected = !!studio.status?.keys.elevenlabs.present;
  const h3CustomReady = minimaxConnected && (!hasAudio || elevenlabsConnected);

  const effectiveDuration = duration === "auto" && !hasAudio ? "5" : duration;
  const body =
    customActive && prompt.trim()
      ? {
          prompt,
          mode,
          referenceImages: mode === "ref2va" ? images.map((i) => i.path) : [],
          referenceVideos: mode === "ref2va" ? videos.map((v) => v.path) : [],
          firstFrame: mode === "fl2va" ? first?.path : undefined,
          lastFrame: mode === "fl2va" ? last?.path : undefined,
          audioReference: hasAudio ? { jobId: audio!.jobId, path: audio!.path } : null,
          duration: effectiveDuration === "auto" ? "auto" : Number(effectiveDuration),
          resolution,
          targetResolution,
          aspect: mode === "fl2va" ? "adaptive" : aspect,
          ...(assumedKeep.trim() ? { assumedKeepRate: Number(assumedKeep) / 100 } : {}),
        }
      : null;
  type GenerateEstimate = {
    estimate: CostEstimate;
    warnings: string[];
    resolvedDuration: number;
    quote: { quoteId: string; expiresAt: number };
    resolutionAdvice?: import("../lib/api").ResolutionAdviceDto | null;
  };
  const est = useRawEstimate<GenerateEstimate>("/api/estimate/generate", body, !!body, quoteNonce);
  const bodyKey = requestKeyOf(body);

  // The fresh price becomes the reviewed quote for exactly this request; any edit invalidates it.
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
  // An expired reviewed quote is unusable: fetch a free fresh price (never a submit).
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
  const submitted = useRawQuoteSubmit<GenerateEstimate>({
    estimatePath: "/api/estimate/generate",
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
      await api("/api/jobs/generate", { body: { ...body, label: prompt.slice(0, 80), quoteId, idempotencyKey } });
    },
  });

  const nextStep = generateNextStep({
    prompt: !!prompt.trim(),
    statusLoaded: !!studio.status,
    minimaxConnected,
    elevenlabsConnected: hasAudio ? elevenlabsConnected : true,
    busy: submitted.busy || est.loading,
    stale: flow.phase === "stale",
    estimateError: est.error,
    reviewed: !!reviewed,
  });
  const nextAction = (id: string) => {
    if (id === "prompt") document.getElementById("generate-prompt")?.focus();
    else if (id === "connect-minimax") studio.connect("minimax");
    else if (id === "connect-elevenlabs") studio.connect("elevenlabs");
    else if (id === "retry-price") setQuoteNonce((n) => n + 1);
    else if (id === "review-price") document.getElementById("generate-review-price")?.focus();
  };

  const submit = async () => {
    if (!reviewed) return;
    const outcome = await submitted.submit();
    if (outcome.ok) {
      if (outcome.current) {
        setFlow({ phase: "idle", notice: "Queued. Review the fresh price for another take." });
        setQuoteNonce((n) => n + 1);
      }
      studio.toast("Video queued — it usually takes 3–6 minutes");
      takes.refresh();
    } else if (!outcome.stale) {
      studio.toast(outcome.message, "error");
    }
  };

  const all = takes.data ?? [];
  const shown = all.filter((j) =>
    filter === "kept" ? j.verdict === "kept" : filter === "review" ? j.status === "succeeded" && !j.verdict : true,
  );

  return (
    <div className="tool">
      <aside
        className="tool-panel"
        onChangeCapture={(event) => {
          // Uploads finish asynchronously; protect a selected file before the upload resolves.
          const target = event.target;
          if (target instanceof HTMLInputElement && target.type === "file" && target.files?.length)
            reuseGuard.current.markEdited();
        }}
        onDropCapture={(event) => {
          if (event.dataTransfer.files.length) reuseGuard.current.markEdited();
        }}
      >
        <div className="studio-tabs" role="tablist" aria-label="Studio mode">
          {(
            [
              { value: "custom" as const, label: "01 · Shot", icon: <Type /> },
              { value: "template" as const, label: "02 · DoP Rig", icon: <Camera /> },
              { value: "keyframes" as const, label: "03 · Keyframes", icon: <Frame /> },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={route === opt.value}
              className={`studio-tab ${route === opt.value ? "on" : ""}`}
              onClick={() => {
                const next = opt.value === "template" && !catalog ? "custom" : opt.value;
                if (next !== route) reuseGuard.current.markEdited();
                setRoute(next);
              }}
            >
              {opt.icon}
              <span>{opt.label}</span>
            </button>
          ))}
        </div>
        {route !== "keyframes" && videoEngines.length > 0 && (
          <div style={{ padding: "12px 18px 12px", borderBottom: "1px solid var(--border)" }} className="stack sm">
            <Field label="Video engine">
              <EnginePicker
                ariaLabel="Video engine"
                models={videoEngines}
                value={activeVideoEngine ? `${activeVideoEngine.provider}:${activeVideoEngine.model}` : videoEngineKey}
                onChange={(nextKey) => {
                  reuseGuard.current.markEdited();
                  setVideoEngineKey(nextKey);
                }}
              />
            </Field>
            {catalogError && route === "custom" && (
              <div className="xs faint">Camera templates are unavailable right now ({catalogError}).</div>
            )}
          </div>
        )}
        {reuse && (
          <div className="panel-section" style={{ borderBottom: "1px solid var(--border)" }}>
            <div className="panel-title">
              <span>Reuse setup</span>
              <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
                local preview · free
              </span>
            </div>
            {reuseError ? (
              <div className="field-error">
                <CircleAlert size={13} /> {reuseError}
              </div>
            ) : !reuseData ? (
              <div className="xs faint">Loading the frozen setup…</div>
            ) : (
              <div className="stack" style={{ gap: 4 }}>
                <div className="xs">
                  From <span className="strong">{reuseData.job_id}</span>
                  {reuseData.template ? ` · ${reuseData.template.id} v${reuseData.template.version}` : ""}
                  {reuseData.look ? ` · ${reuseData.look.displayName} r${reuseData.look.revision}` : ""}
                  {reuseData.script ? " · script saved" : ""}
                  {reuseData.rate ? ` · rate ${reuseData.rate.version}` : ""}
                </div>
                {reuseData.media.length > 0 && (
                  <div className="xs faint">
                    {reuseData.media
                      .map((m) => `${m.role} ${m.sha256.slice(0, 8)}${m.present ? "" : " (missing)"}`)
                      .join(" · ")}
                  </div>
                )}
                {!reuseData.available && (
                  <div className="field-error">
                    <CircleAlert size={13} /> {reuseData.unavailable_reason}
                  </div>
                )}
                {reuseEdited && <div className="xs faint">Your edits were kept; the saved setup was not applied.</div>}
                <div className="xs faint">{reuseData.note}</div>
                <div className="row" style={{ gap: 6 }}>
                  <Button size="sm" variant="ghost" onClick={() => navigate("/library")}>
                    Back to Library
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
        {route === "keyframes" ? (
          <KeyframeLabForm
            initialPrompt={initialPrompt}
            seed={keyframeSeed}
            onSubmitted={() => keyframeTakes.refresh()}
          />
        ) : !isMinimaxEngine && activeVideoEngine ? (
          <MultiProviderVideoForm
            activeModel={activeVideoEngine}
            mode={route === "template" ? "template" : "custom"}
            catalog={catalog}
            seed={externalSeed}
            onSubmitted={() => takes.refresh()}
            onStageKeyframe={(s) => {
              setKeyframeSeed({
                nonce: Date.now(),
                sheetPreset: "single",
                prompt: s.prompt,
                characterId: s.characterId,
                lookRevisionId: s.lookRevisionId,
                elementRevisionIds: s.elementRevisionIds,
                aspect: s.aspect,
              });
              setRoute("keyframes");
            }}
          />
        ) : route === "template" && catalog ? (
          <TrackedTemplateForm
            onEdit={() => reuseGuard.current.markEdited()}
            key={`${reuse ?? "new"}-${reuseSeed ? "seed" : "plain"}`}
            seed={reuseSeed}
            catalog={catalog}
            engineLabel={activeVideoEngine?.model ?? "MiniMax-H3"}
            onSubmit={submitTemplate}
            onSubmitted={(job) => {
              studio.toast(`Video queued (${job.id.slice(0, 10)}…) — it usually takes 3–6 minutes`);
              takes.refresh();
            }}
            disabled={!minimaxConnected}
          />
        ) : (
          <>
            <div className="tool-scroll">
              <div className="row between">
                <span className="row">
                  <Clapperboard size={18} />
                  <span className="strong" style={{ fontSize: 15 }}>Generate video</span>
                </span>
                <span className="badge outline">MiniMax-H3</span>
              </div>

              <div className="panel-section">
                <Seg
                  block
                  value={mode}
                  onChange={(m) => {
                    if (m !== mode) reuseGuard.current.markEdited();
                    setMode(m);
                    if (m !== "ref2va" && duration === "auto") setDuration("5");
                    if (m === "t2va" && aspect === "adaptive") setAspect("9:16");
                  }}
                  options={[
                    { value: "ref2va", label: "References", icon: <UsersRound /> },
                    { value: "t2va", label: "Text", icon: <Type /> },
                    { value: "fl2va", label: "Frames", icon: <Frame /> },
                  ]}
                />
                <div className="xs faint">{MODE_HELP[mode]}</div>
              </div>

              {mode === "ref2va" && (
                <>
                  <div className="panel-section">
                    <div className="panel-title">
                      <span>Characters & style</span>
                      <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
                        {images.length}/9 · first 5 free
                      </span>
                    </div>
                    <ThumbGrid
                      items={images}
                      onRemove={(i) => {
                        reuseGuard.current.markEdited();
                        setImages(images.filter((_, j) => j !== i));
                      }}
                      add={
                        images.length < 9 ? (
                          <DropTile
                            square
                            accept="image/png,image/jpeg,image/webp"
                            multiple
                            icon={<ImagePlus />}
                            title="Add"
                            onFiles={(u) => {
                              reuseGuard.current.markEdited();
                              setImages([...images, ...u].slice(0, 9));
                            }}
                          />
                        ) : undefined
                      }
                    />
                    <div className="xs faint">Refer to them in the prompt as Image 1, Image 2…</div>
                  </div>
                  <div className="panel-section">
                    <div className="panel-title">
                      <span>Reference clips</span>
                      <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
                        optional · 2–15 s
                      </span>
                    </div>
                    {videos.map((v, i) => (
                      <FileRow
                        key={v.id}
                        icon={<FileVideo />}
                        name={v.name}
                        meta={`Video ${i + 1} · ${v.durationS?.toFixed(1)} s`}
                        onRemove={() => {
                          reuseGuard.current.markEdited();
                          setVideos(videos.filter((_, j) => j !== i));
                        }}
                      />
                    ))}
                    {videos.length < 3 && (
                      <DropTile
                        compact
                        accept="video/mp4,video/quicktime"
                        icon={<Video />}
                        title="Add a reference clip"
                        hint="MP4 or MOV, 15 s total"
                        onFiles={(u) => {
                          reuseGuard.current.markEdited();
                          setVideos([...videos, ...u].slice(0, 3));
                        }}
                      />
                    )}
                  </div>
                  <div className="panel-section">
                    <div className="panel-title">
                      <span>Voiceover</span>
                      <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
                        optional
                      </span>
                    </div>
                    <VoiceTakePicker
                      value={audio}
                      onChange={(a) => {
                        if (JSON.stringify(a) !== JSON.stringify(audio)) reuseGuard.current.markEdited();
                        setAudio(a);
                        if (a) setDuration("auto");
                        else if (duration === "auto") setDuration("5");
                      }}
                    />
                  </div>
                </>
              )}

              {mode === "fl2va" && (
                <div className="panel-section">
                  <div className="panel-title">Frames</div>
                  <div className="grid cols-2" style={{ gap: 10 }}>
                    {[
                      { label: "Start frame", v: first, set: setFirst },
                      { label: "End frame", v: last, set: setLast },
                    ].map((f) =>
                      f.v ? (
                        <div key={f.label} className="stack sm">
                          <div className="tile filled" style={{ aspectRatio: "1", minHeight: 0 }}>
                            <img src={f.v.url} alt={f.label} />
                          </div>
                          <div className="row between xs">
                            <span className="muted">{f.label}</span>
                            <button
                              className="btn ghost sm"
                              onClick={() => {
                                reuseGuard.current.markEdited();
                                f.set(null);
                              }}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      ) : (
                        <DropTile
                          key={f.label}
                          square
                          accept="image/png,image/jpeg,image/webp"
                          icon={<ImagePlus />}
                          title={f.label}
                          hint="Image"
                          onFiles={(u) => {
                            reuseGuard.current.markEdited();
                            f.set(u[0]);
                          }}
                        />
                      ),
                    )}
                  </div>
                </div>
              )}

              <Field label="Prompt" aside={<span className="xs faint num">{chars(prompt)}/7000</span>}>
                <textarea
                  id="generate-prompt"
                  className="textarea"
                  rows={5}
                  placeholder="Describe the shot: who, what happens, camera, mood…"
                  value={prompt}
                  onChange={(e) => {
                    reuseGuard.current.markEdited();
                    setPrompt(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (
                      (e.metaKey || e.ctrlKey) &&
                      e.key === "Enter" &&
                      h3CustomReady &&
                      body &&
                      reviewed &&
                      !submitted.busy &&
                      !est.loading
                    ) {
                      e.preventDefault();
                      void submit();
                    }
                  }}
                />
              </Field>
              {!prompt && (
                <div className="chips">
                  {SUGGESTIONS[mode].map((s) => (
                    <button
                      key={s}
                      type="button"
                      className="chip"
                      style={{ height: "auto", padding: "6px 10px", textAlign: "left" }}
                      onClick={() => {
                        reuseGuard.current.markEdited();
                        setPrompt(s);
                      }}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              )}

              <div className="panel-section">
                <div className="panel-title">Duration</div>
                <Chips
                  value={duration}
                  onChange={(v) => {
                    if (v !== duration) reuseGuard.current.markEdited();
                    setDuration(v);
                  }}
                  options={[
                    ...(hasAudio ? [{ value: "auto", label: "Match voice" }] : []),
                    ...["4", "5", "6", "8", "10", "15"].map((d) => ({ value: d, label: `${d}s` })),
                  ]}
                />
              </div>
              {mode !== "fl2va" && (
                <div className="panel-section">
                  <div className="panel-title">Aspect ratio</div>
                  <Chips
                    value={aspect}
                    onChange={(v) => {
                      if (v !== aspect) reuseGuard.current.markEdited();
                      setAspect(v);
                    }}
                    options={[
                      ...(mode === "ref2va" ? [{ value: "adaptive", label: "Auto" }] : []),
                      ...RATIOS.map((r) => ({ value: r, label: r })),
                    ].map((o) => ({ ...o, icon: <RatioIcon r={o.value} /> }))}
                  />
                </div>
              )}
              <div className="panel-section">
                <div className="panel-title">Quality</div>
                <Chips
                  value={resolution}
                  onChange={(v) => {
                    if (v !== resolution) reuseGuard.current.markEdited();
                    setResolution(v);
                  }}
                  options={[
                    { value: "768P", label: "768p preview · $0.08/s" },
                    { value: "2K", label: "2K final · $0.13/s" },
                  ]}
                />
                <div className="xs faint">Tip: preview at 768p, then upgrade the keeper to 2K for $0.05/s.</div>
                <div className="panel-title" style={{ marginTop: 6 }}>
                  <span>Finishing target</span>
                </div>
                <Chips
                  value={targetResolution}
                  onChange={(v) => {
                    if (v !== targetResolution) reuseGuard.current.markEdited();
                    setTargetResolution(v);
                    if (v === "768P") setResolution("768P");
                  }}
                  options={[
                    { value: "2K", label: "Finish at 2K" },
                    { value: "768P", label: "768P only", disabled: resolution === "2K" },
                  ]}
                />
                <div className="xs faint">
                  Your creation choice above is what gets submitted; the target only prices a possible 2K finish.
                </div>
              </div>

              <ResolutionAdvicePanel
                advice={est.data?.resolutionAdvice ?? null}
                currentChoice={resolution === "2K" ? "direct2K" : "preview768"}
                assumed={assumedKeep}
                onAssumedChange={(v) => {
                  if (v !== assumedKeep) reuseGuard.current.markEdited();
                  setAssumedKeep(v);
                }}
                disabled={!h3CustomReady}
                onUseRecommendation={(choice) => {
                  if (
                    (choice === "direct2K" && (resolution !== "2K" || targetResolution !== "2K")) ||
                    (choice !== "direct2K" && resolution !== "768P")
                  )
                    reuseGuard.current.markEdited();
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
              {flow.phase === "stale" && flow.requestKey === bodyKey && (
                <div className="field-error" style={{ gap: 6 }}>
                  <span>{flow.reason} Review the updated price before submitting.</span>
                  <Button
                    id="generate-review-price"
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
              {est.data && (
                <div className="cost-line">
                  <span>
                    Estimated cost
                    {est.data.estimate.lines.length > 1
                      ? ` · ${est.data.estimate.lines
                          .filter((l) => l.usd > 0)
                          .map((l) => l.label.replace(/ @.*/, ""))
                          .join(" + ")}`
                      : ""}
                    {!reviewed && !est.loading ? " · review needed" : ""}
                  </span>
                  <strong className="num">
                    {usd(
                      (reviewed ?? (flow.phase === "stale" ? flow.quote : null))?.totalUsd ??
                        est.data.estimate.totalUsd,
                    )}
                  </strong>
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
                aria-describedby={nextStep ? "generate-next-step" : undefined}
                variant="primary"
                size="lg"
                block
                loading={submitted.busy || est.loading}
                disabled={!h3CustomReady || !body || !reviewed || submitted.busy || est.loading}
                onClick={submit}
                icon={<Sparkles />}
              >
                Generate
                {reviewed && <span className="cost num">Est. {usd(reviewed.totalUsd)}</span>}
              </Button>
              <NextStepHint id="generate-next-step" step={nextStep} onAction={nextAction} />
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
                {route === "keyframes"
                  ? "keyframe-lab"
                  : !isMinimaxEngine && activeVideoEngine
                    ? `${activeVideoEngine.provider}/${activeVideoEngine.model}`
                    : route === "template"
                      ? "dop-camera-rig"
                      : mode === "ref2va"
                        ? "hailuo-h3/reference-to-video"
                        : mode === "fl2va"
                          ? "hailuo-h3/frames-to-video"
                          : "hailuo-h3/text-to-video"}
              </span>
            </div>
            <div className="row wrap" style={{ gap: 6 }}>
              <span className="badge accent">
                {route === "keyframes" ? "Keyframe Lab" : activeVideoEngine?.model ?? "MiniMax-H3"}
              </span>
              {route !== "keyframes" && activeVideoEngine && (
                <span className="badge success num">{usd(activeVideoEngine.rateUsd, 3)}/s · 1:1 Direct</span>
              )}
              <span className="badge outline">SHA-256 Provenance</span>
            </div>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {customActive && reviewed && (
              <span className="badge solid" style={{ height: 26, padding: "0 10px" }}>
                Est. {usd(reviewed.totalUsd)}
              </span>
            )}
            <span className="kbd desktop-only">⌘↵</span>
          </div>
        </div>
        <KeyGate provider={route === "keyframes" ? undefined : activeVideoEngine?.provider ?? "minimax"} />
        {route === "keyframes" ? (
          <>
            <div className="tool-results-head">
              <h2 className="section-title">Your keyframes & character sheets</h2>
            </div>
            {keyframeTakes.loading && !keyframeTakes.data ? (
              <div className="takes">
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} h={300} r={14} />
                ))}
              </div>
            ) : (
              <KeyframeResultsGrid
                jobs={keyframeTakes.data ?? []}
                onRefresh={keyframeTakes.refresh}
                onSendToVideo={(u, promptText, slot = "first") => {
                  setRoute("custom");
                  if (isMinimaxEngine) {
                    setMode("fl2va");
                    if (slot === "last") setLast(u);
                    else setFirst(u);
                    if (!prompt.trim() && promptText) setPrompt(promptText);
                  } else {
                    setExternalSeed({
                      nonce: Date.now(),
                      ...(slot === "last" ? { lastFrame: u } : { firstFrame: u }),
                      ...(promptText ? { prompt: promptText } : {}),
                    });
                  }
                }}
                onEditFrame={(u) => {
                  setKeyframeSeed({
                    nonce: Date.now(),
                    sheetPreset: "edit",
                    sourceUpload: u,
                    prompt: "",
                  });
                  setRoute("keyframes");
                }}
              />
            )}
          </>
        ) : (
          <>
            <div className="tool-results-head">
              <h2 className="section-title">Your videos</h2>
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
                      icon={<Clapperboard />}
                      title={all.length ? "Nothing here yet" : "Your first video starts on the left"}
                    >
                      {all.length
                        ? "Try another filter."
                        : "Pick any video engine (MiniMax H3, Runway Gen-4.5, Kling 3.0, Veo 3.1, Grok Imagine 1.5, or Luma Ray 3.2), review the exact 1:1 quote, and queue a take."}
                    </Empty>
                  </div>
                }
              />
            )}
          </>
        )}
      </section>
    </div>
  );
}
