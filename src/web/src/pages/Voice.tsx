import { useEffect, useRef, useState } from "react";
import { ArrowRight, AudioLines, Gauge, Sparkles, Zap } from "lucide-react";
import { api, mainOutput, usePoll, type CostEstimate, type Job, type Preset } from "../lib/api";
import { ago, chars, secs, usd } from "../lib/format";
import { navigate } from "../lib/router";
import { Button, Empty, useReady, useStudio } from "../components/ui";
import { AudioPlayer, useTakeActions, VerdictButtons } from "../components/media";
import { VoiceAvatar, VoicePicker, useVoices } from "../components/pickers";
import { KeyGate } from "../components/setup";
import { rawAcceptFresh, rawQuoteExpired, rawQuoteFrom, rawQuoteStale, rawRequestChanged, rawReviewed, rawSubmitReady, requestKeyOf, useRawEstimate, useRawQuoteSubmit, type RawQuoteFlow } from "../lib/raw-quote";
import { NextStepHint } from "../components/next-step-hint";
import { voiceNextStep } from "../lib/voice-next-step";

const STARTERS = [
  "[stern] Good evening. An AI ran out of credits, so it spent someone else’s.",
  "[cheerful] Kelly Latency here, live from the render queue.",
  "[deadpan] In other news, the model says it’s fine. It is not fine.",
];

function HistoryItem({ job, onChange }: { job: Job; onChange: () => void }) {
  const a = useTakeActions(job, onChange);
  const out = mainOutput(job);
  return (
    <div className="history-item" data-job={job.id}>
      <div className="row between">
        <span className="row">
          <VoiceAvatar name={job.params?.voiceName ?? "Voice"} size={22} />
          <span className="xs strong truncate">{(job.params?.voiceName ?? "Voice").split(" - ")[0]}</span>
        </span>
        <span className="xs faint">{job.verdict === "kept" ? <span className="badge solid">Kept</span> : job.verdict === "killed" ? "Killed" : ago(job.created_at)}</span>
      </div>
      <div className="small clamp-2">{job.params?.text}</div>
      {out ? <AudioPlayer src={out.url} seed={job.id} compact /> : <div className="xs faint">{job.status === "failed" ? job.error : "Generating…"}</div>}
      <div className="row between xs faint num">
        <span>{out?.durationS ? secs(out.durationS) : "—"} · {job.params?.characters} chars · {job.params?.modelId?.replace("eleven_", "")}</span>
        <span>{job.actual_usd != null ? usd(job.actual_usd, 4) : `~${usd(job.estimate_usd, 4)}`}</span>
      </div>
      {job.status === "succeeded" && (
        <div className="row">
          <VerdictButtons job={job} actions={a} />
          <span className="grow" />
          <Button size="sm" variant="ghost" iconRight={<ArrowRight />} onClick={() => navigate(`/generate?audio=${job.id}`)}>Use in video</Button>
        </div>
      )}
    </div>
  );
}

export function VoiceStudio({ initialText }: { initialText?: string | null } = {}) {
  const ready = useReady();
  const studio = useStudio();
  const { toast } = studio;
  const voices = useVoices();
  const presets = usePoll(() => api<{ presets: Preset[] }>("/api/presets").then((r) => r.presets), 0);
  const [voiceId, setVoiceId] = useState("");
  const [text, setText] = useState(() => initialText ?? "");
  const [tier, setTier] = useState<"fast" | "quality">("fast");
  const [tab, setTab] = useState<"settings" | "history">("settings");
  const [flow, setFlow] = useState<RawQuoteFlow>({ phase: "idle", notice: null });
  const [now, setNow] = useState(() => Date.now());
  const [quoteNonce, setQuoteNonce] = useState(0);
  const expiredRefresh = useRef<string | null>(null);
  const takes = usePoll(() => api<{ jobs: Job[] }>("/api/jobs?provider=elevenlabs&limit=80").then((r) => r.jobs), 2500);
  const voice = voices.data?.voices.find((v) => v.voice_id === voiceId);
  const body = voiceId && text.trim() ? { text, voiceId, modelTier: tier } : null;
  type VoiceEstimate = { estimate: CostEstimate; warnings: string[]; characters: number; modelId: string; quote: { quoteId: string; expiresAt: number } };
  const est = useRawEstimate<VoiceEstimate>("/api/estimate/voice", body, !!body, quoteNonce);
  const bodyKey = requestKeyOf(body);
  const currentKey = useRef(bodyKey);
  currentKey.current = bodyKey;
  useEffect(() => {
    setFlow((f) => rawRequestChanged(f));
  }, [bodyKey]);
  useEffect(() => {
    if (est.data && est.key && bodyKey && est.key === bodyKey && !est.loading) {
      setFlow((f) => est.isCurrent() ? rawReviewed(f, bodyKey, rawQuoteFrom(est.data!)) : f);
    }
  }, [est.data, est.key, bodyKey, est.loading]);
  useEffect(() => {
    if (flow.phase !== "reviewed" && flow.phase !== "stale") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [flow.phase]);
  useEffect(() => {
    if ((flow.phase === "reviewed" || flow.phase === "stale") && rawQuoteExpired(flow.quote, now) && expiredRefresh.current !== flow.quote.quoteId) {
      expiredRefresh.current = flow.quote.quoteId;
      setQuoteNonce((n) => n + 1);
    }
  }, [flow, now]);
  const reviewed = bodyKey ? rawSubmitReady(flow, bodyKey, now) : null;
  const shownEstimate = est.key === bodyKey && !est.loading ? est.data : null;
  const submitted = useRawQuoteSubmit<VoiceEstimate>({
    estimatePath: "/api/estimate/voice",
    body,
    reviewed,
    onStale: (fresh, reason, isCurrent) => {
      if (bodyKey && currentKey.current === bodyKey) setFlow((f) => isCurrent() && f.phase !== "idle" && f.requestKey === bodyKey ? rawQuoteStale(f, bodyKey, fresh, reason) : f);
    },
    onStaleError: (isCurrent) => {
      if (!bodyKey || !reviewed || currentKey.current !== bodyKey) return;
      expiredRefresh.current = null;
      setFlow((f) => isCurrent() && f.phase !== "idle" && f.requestKey === bodyKey ? rawQuoteStale(f, bodyKey, { ...reviewed, expiresAt: 0 }, "The price must be refreshed.") : f);
    },
    submitJob: async ({ quoteId, idempotencyKey }) => {
      await api("/api/jobs/voice", { body: { ...body, label: `${(voice?.name ?? "Voice").split(" - ")[0]}: ${text.trim().slice(0, 60)}`, quoteId, idempotencyKey } });
    },
  });
  const nextStep = voiceNextStep({ text: !!text.trim(), voice: !!voiceId, statusLoaded: !!studio.status,
    minimaxConnected: !!studio.status?.keys.minimax.present, elevenlabsConnected: !!studio.status?.keys.elevenlabs.present,
    busy: submitted.busy || est.loading, stale: flow.phase === "stale", estimateError: est.error, reviewed: !!reviewed });
  const nextAction = (id: string) => {
    if (id === "script") document.getElementById("voice-script")?.focus();
    else if (id === "voice") { setTab("settings"); window.setTimeout(() => document.getElementById("voice-picker")?.querySelector<HTMLElement>("button")?.click(), 0); }
    else if (id === "connect-minimax") studio.connect("minimax");
    else if (id === "connect-elevenlabs") studio.connect("elevenlabs");
    else if (id === "retry-price") setQuoteNonce((n) => n + 1);
    else if (id === "review-price") document.getElementById("voice-review-price")?.focus();
  };
  const n = chars(text.trim());

  const submit = async () => {
    if (!reviewed || !bodyKey) return;
    const submittedKey = bodyKey;
    const outcome = await submitted.submit();
    if (outcome.ok) {
      if (outcome.current && currentKey.current === submittedKey) {
        setFlow({ phase: "idle", notice: "Queued. Review the fresh price for another take." });
        setQuoteNonce((n) => n + 1);
      }
      toast("Generating speech…", "info");
      setTab("history");
      takes.refresh();
    } else if (!outcome.stale) {
      toast(outcome.message, "error");
    }
  };

  const history = takes.data ?? [];
  const charPresets = (presets.data ?? []).filter((p) => p.voice_id);

  return (
    <div className="voice-layout">
      <section className="voice-editor">
        <div style={{ padding: "18px 24px 0" }}>
          <div className="ns-bar" style={{ marginBottom: 12 }}>
            <div className="stack sm" style={{ gap: 4 }}>
              <div className="ns-path">
                <span className="ns-owner">renderhaus</span>
                <span className="slash">/</span>
                <span>elevenlabs/{tier === "fast" ? "v4-turbo-tts" : "v4-flagship-tts"}</span>
              </div>
              <div className="row wrap" style={{ gap: 6 }}>
                <span className="badge accent">Audio Synthesis</span>
                <span className="badge success">$ 1:1 Character Rate</span>
                {voice && <span className="badge outline">{voice.name}</span>}
              </div>
            </div>
            {reviewed && (
              <span className="badge solid" style={{ height: 26, padding: "0 10px" }}>
                Est. {usd(reviewed.totalUsd, 4)}
              </span>
            )}
          </div>
          <KeyGate />
        </div>
        <textarea
          id="voice-script"
          className="script"
          aria-label="Script"
          placeholder="Start typing, or paste the script you want to turn into speech…  Tip: direction tags like [stern] or [whispering] shape the delivery."
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {!text && (
          <div className="starter-chips">
            <span className="xs faint" style={{ width: "100%" }}>Get started with</span>
            {STARTERS.map((s) => (
              <button key={s} type="button" className="chip" onClick={() => setText(s)}>{s}</button>
            ))}
          </div>
        )}
        <div className="voice-bar">
          <div className="row wrap small muted num">
            <span>{n.toLocaleString()} characters</span>
            <span className="faint">·</span>
            <span>≈ {Math.round(n / 14)}s of speech</span>
            {shownEstimate && (
              <>
                <span className="faint">·</span>
                <span>{shownEstimate.modelId}</span>
              </>
            )}
          </div>
          <div className="row">
            {est.error && <span className="field-error">{est.error} <Button size="sm" variant="ghost" onClick={() => setQuoteNonce((n) => n + 1)}>Retry price</Button></span>}
            {submitted.notice && <span className="field-error">{submitted.notice}</span>}
            <Button aria-describedby={nextStep ? "voice-next-step" : undefined} variant="primary" size="lg" icon={<Sparkles />} loading={submitted.busy || est.loading} disabled={!ready || !body || !reviewed || est.loading} onClick={submit}>
              Generate speech
              {reviewed && <span className="cost num">Est. {usd(reviewed.totalUsd, 4)}</span>}
            </Button>
          </div>
        </div>
        {nextStep && <div style={{ padding: "0 24px 12px" }}><NextStepHint id="voice-next-step" step={nextStep} onAction={nextAction} /></div>}
        {flow.phase === "stale" && flow.requestKey === bodyKey && (
          <div className="field-error" style={{ padding: "0 24px 12px" }}>
            <span>{flow.reason} Review the updated price before submitting.</span>
            <Button id="voice-review-price" size="sm" variant="ghost" disabled={est.loading || rawQuoteExpired(flow.quote, now)} onClick={() => setFlow((f) => f.phase === "stale" && !rawQuoteExpired(f.quote, Date.now()) && !est.loading ? rawAcceptFresh(f) : f)}>
              Accept updated price{flow.previousUsd != null ? ` (${usd(flow.previousUsd, 4)} → ${usd(flow.quote.totalUsd, 4)})` : ` (${usd(flow.quote.totalUsd, 4)})`}
            </Button>
          </div>
        )}
      </section>

      <aside className="voice-side">
        <div className="tabs">
          <button className={`tab ${tab === "settings" ? "on" : ""}`} onClick={() => setTab("settings")}>Settings</button>
          <button className={`tab ${tab === "history" ? "on" : ""}`} onClick={() => setTab("history")}>
            History <span className="badge">{history.length}</span>
          </button>
        </div>
        <div className="voice-side-body">
          {tab === "settings" ? (
            <>
              <div className="panel-section">
                <div className="panel-title">Voice</div>
                <div id="voice-picker"><VoicePicker value={voiceId} onChange={(id) => setVoiceId(id)} /></div>
                {charPresets.length > 0 && (
                  <div className="chips">
                    {charPresets.map((p) => (
                      <button key={p.id} type="button" className={`chip ${voiceId === p.voice_id ? "on" : ""}`} onClick={() => setVoiceId(p.voice_id!)}>
                        <VoiceAvatar name={p.name} size={18} /> {p.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="panel-section">
                <div className="panel-title">Model</div>
                <button type="button" className={`model-card ${tier === "fast" ? "on" : ""}`} onClick={() => setTier("fast")}>
                  <span className="row"><span className="row strong"><Zap size={15} /> Fast</span><span className="badge success">½ credits</span></span>
                  <span className="xs muted">Eleven v4 Turbo · low latency, great for drafts and dialogue.</span>
                </button>
                <button type="button" className={`model-card ${tier === "quality" ? "on" : ""}`} onClick={() => setTier("quality")}>
                  <span className="row"><span className="row strong"><Gauge size={15} /> Quality</span><span className="badge">Most expressive</span></span>
                  <span className="xs muted">Eleven v4 · the flagship model for final takes.</span>
                </button>
              </div>
              <div className="notice">
                <AudioLines />
                <div className="grow xs muted">
                  The estimate uses the model-specific ElevenLabs list price for the submitted characters. Reported credits are tracked separately.
                </div>
              </div>
              {shownEstimate?.warnings?.map((w) => <div key={w} className="xs faint">{w}</div>)}
            </>
          ) : history.length ? (
            history.map((j) => <HistoryItem key={j.id} job={j} onChange={takes.refresh} />)
          ) : (
            <Empty icon={<AudioLines />} title="No voiceovers yet">Takes you generate appear here with a player, cost and keep/kill.</Empty>
          )}
        </div>
      </aside>
    </div>
  );
}
