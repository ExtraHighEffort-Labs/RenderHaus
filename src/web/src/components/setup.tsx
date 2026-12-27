import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight, Check, CircleCheck, ExternalLink, Eye, EyeOff, KeyRound, ShieldCheck, Sparkles } from "lucide-react";
import { api, isCloudStatus, usePoll, type ConnectionTest, type Job } from "../lib/api";
import { cloudUnavailable } from "../lib/cloud-mode";
import { num } from "../lib/format";
import { navigate } from "../lib/router";
import { Button, Dialog, Field, useStudio } from "./ui";

export const PROVIDERS = {
  minimax: {
    name: "MiniMax",
    product: "MiniMax-H3 Cinema, Hailuo 2.3 & Image-01",
    powers: "H3 video + audio, Hailuo 2.3 / Fast, multi-shot recasting, 2K finals & Image-01",
    logo: <div className="provider-logo pl-minimax">MM</div>,
    where: "platform.minimax.io → Account → API Keys (pay-as-you-go key)",
    url: "https://platform.minimax.io/user-center/basic-information/interface-key",
    placeholder: "Paste your MiniMax API key",
  },
  runway: {
    name: "Runway",
    product: "Runway Dev API (Direct)",
    powers: "Gen-4.5, Gen-4 Aleph video edit, Gen-4 / Turbo, Gen-4 Image & Act-Two",
    logo: <div className="provider-logo pl-runway">RW</div>,
    where: "dev.runwayml.com → API Keys",
    url: "https://dev.runwayml.com",
    placeholder: "key_...",
  },
  kling: {
    name: "Kling AI (Direct)",
    product: "Official Kling 3.0 Direct API",
    powers: "Kling 3.0 + Native Audio, Kling 3.0 Omni, Video O1, Kling 2.6 & Lip-Sync",
    logo: <div className="provider-logo pl-kling">KL</div>,
    where: "app.klingai.com/global/dev/api-key → Access Key & Secret Key",
    url: "https://app.klingai.com/global/dev/api-key",
    placeholder: "AccessKey:SecretKey",
  },
  google: {
    name: "Google AI",
    product: "Gemini 3 & Veo 3.1 GA Direct",
    powers: "Veo 3.1 GA / Fast (4K + native audio), Gemini 3 Pro / 3.1 Flash Image & Imagen 4",
    logo: <div className="provider-logo pl-google">GG</div>,
    where: "aistudio.google.com → Get API key",
    url: "https://aistudio.google.com/apikey",
    placeholder: "AIzaSy...",
  },
  xai: {
    name: "xAI Grok Imagine",
    product: "xAI Direct Media API",
    powers: "Grok Imagine Video 1.5 + Native Audio (up to 15s) & Grok Imagine Image 2.0",
    logo: <div className="provider-logo pl-xai">XA</div>,
    where: "console.x.ai → API Keys",
    url: "https://console.x.ai",
    placeholder: "xai-...",
  },
  luma: {
    name: "Luma Labs",
    product: "Dream Machine Ray 3.2 Direct API",
    powers: "Ray 3.2 HDR, Ray 3, Ray 2 Flash (start + end keyframes) & Photon Image",
    logo: <div className="provider-logo pl-luma">LM</div>,
    where: "lumalabs.ai/dream-machine/api/keys → Create key",
    url: "https://lumalabs.ai/dream-machine/api/keys",
    placeholder: "luma-...",
  },
  openai: {
    name: "OpenAI GPT-Image",
    product: "OpenAI Direct Image API",
    powers: "GPT-Image 2.6 Sunburst / Flare, GPT-Image 2.5 & high-fidelity multi-image edits",
    logo: <div className="provider-logo pl-openai">OA</div>,
    where: "platform.openai.com → API keys",
    url: "https://platform.openai.com/api-keys",
    placeholder: "sk-proj-...",
  },
  bfl: {
    name: "Black Forest Labs",
    product: "BFL FLUX.2 Direct API",
    powers: "FLUX.2 Max / Pro / Flex / Klein & FLUX.1 Kontext Pro / Max in-context editing",
    logo: <div className="provider-logo pl-bfl">BF</div>,
    where: "dashboard.bfl.ai → API Keys",
    url: "https://dashboard.bfl.ai",
    placeholder: "Paste your BFL API key",
  },
  elevenlabs: {
    name: "ElevenLabs",
    product: "ElevenLabs v4 Voices",
    powers: "ElevenLabs v4, v3 & Flash v2.5 voiceovers with premade and cloned voices",
    logo: (
      <div className="provider-logo pl-eleven">
        <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor"><rect x="2" y="1" width="3" height="16" rx="1" /><rect x="9" y="1" width="3" height="16" rx="1" /></svg>
      </div>
    ),
    where: "elevenlabs.io → Developers → API Keys",
    url: "https://elevenlabs.io/app/developers/api-keys",
    placeholder: "Paste your ElevenLabs API key",
  },
  fal: {
    name: "fal.ai",
    product: "fal.ai Optional Fallback Gateway",
    powers: "Optional single-key fallback for FLUX.2, Kontext, Kling, Veo & Sync Lipsync",
    logo: <div className="provider-logo pl-fal">FL</div>,
    where: "fal.ai → Dashboard → Keys",
    url: "https://fal.ai/dashboard/keys",
    placeholder: "Paste your fal.ai key (key_id:key_secret)",
  },
} as const;
export type ProviderId = keyof typeof PROVIDERS;

export const FIRST_PARTY_MEDIA_PROVIDERS: ProviderId[] = [
  "minimax",
  "runway",
  "kling",
  "google",
  "xai",
  "luma",
  "openai",
  "bfl",
];

export function ConnectDialog({ provider, onClose }: { provider: ProviderId | null; onClose: () => void }) {
  const { refreshStatus, toast, status } = useStudio();
  const [key, setKey] = useState("");
  const [klingAk, setKlingAk] = useState("");
  const [klingSk, setKlingSk] = useState("");
  const [klingBearerMode, setKlingBearerMode] = useState(false);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConnectionTest | null>(null);
  useEffect(() => {
    setKey("");
    setKlingAk("");
    setKlingSk("");
    setKlingBearerMode(false);
    setError(null);
    setResult(null);
    setShow(false);
  }, [provider]);
  if (!provider) return null;
  const p = PROVIDERS[provider];
  const replacing = status?.keys[provider]?.present;

  const effectiveKey =
    provider === "kling" && !klingBearerMode
      ? klingAk.trim() && klingSk.trim()
        ? `${klingAk.trim()}:${klingSk.trim()}`
        : ""
      : key.trim();

  const save = async () => {
    if (effectiveKey.length < 8) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/settings/keys/${provider}`, { method: "PUT", body: { key: effectiveKey } });
      setKey("");
      setKlingAk("");
      setKlingSk("");
      const r = await api<{ test: ConnectionTest }>(`/api/settings/keys/${provider}/test`, { method: "POST" });
      setResult(r.test);
      refreshStatus();
      if (r.test.ok) toast(`${p.name} connected`);
      else setError(r.test.summary ?? r.test.error ?? "Connection test failed");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={
        <span className="row">
          {p.logo}
          <span>
            {replacing ? `Replace ${p.name} key` : `Connect ${p.name}`}
            <span className="card-desc" style={{ display: "block", marginTop: 2 }}>{p.powers}</span>
          </span>
        </span>
      }
      footer={
        result?.ok ? (
          <Button variant="primary" onClick={onClose} icon={<Check />}>Done</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" onClick={save} loading={busy} disabled={effectiveKey.length < 8}>
              Save & test connection
            </Button>
          </>
        )
      }
    >
      {result?.ok ? (
        <div className="stack">
          <div className="notice">
            <CircleCheck style={{ color: "var(--success)" }} />
            <div className="grow">
              <strong>Connected</strong>
              <span className="small muted">{result.summary}</span>
            </div>
          </div>
          {provider === "elevenlabs" && result.details?.characterLimit != null && (
            <div className="small muted num">
              {num(result.details.remaining)} of {num(result.details.characterLimit)} characters left this period ({result.details.tier}).
            </div>
          )}
        </div>
      ) : (
        <form className="stack" onSubmit={(e) => (e.preventDefault(), effectiveKey.length >= 8 && void save())}>
          {provider === "kling" && !klingBearerMode ? (
            <>
              <Field
                label="Kling Access Key (AK)"
                hint={<>Find your AK + SK at {p.where}. <a href={p.url} target="_blank" rel="noreferrer" style={{ color: "var(--accent-text)" }}>Open <ExternalLink size={11} style={{ verticalAlign: -1 }} /></a></>}
              >
                <input
                  className="input mono"
                  type="text"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Paste Access Key (AK)"
                  value={klingAk}
                  onChange={(e) => setKlingAk(e.target.value)}
                />
              </Field>
              <Field
                label="Kling Secret Key (SK)"
                error={error ?? undefined}
                hint={
                  <span className="row between" style={{ width: "100%" }}>
                    <span>RenderHaus signs short-lived HS256 JWT tokens locally per request.</span>
                    <button type="button" className="link-btn xs" onClick={() => setKlingBearerMode(true)} style={{ background: "none", border: 0, color: "var(--accent-text)", cursor: "pointer", padding: 0 }}>
                      Paste single token instead
                    </button>
                  </span>
                }
              >
                <div className="input-group">
                  <KeyRound />
                  <input
                    className={`input mono ${error ? "invalid" : ""}`}
                    type={show ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Paste Secret Key (SK)"
                    value={klingSk}
                    onChange={(e) => setKlingSk(e.target.value)}
                    style={{ paddingRight: 44 }}
                  />
                  <Button type="button" variant="ghost" size="sm" icon={show ? <EyeOff /> : <Eye />} tip={show ? "Hide" : "Show"} onClick={() => setShow(!show)} />
                </div>
              </Field>
            </>
          ) : (
            <Field
              label="API key"
              error={error ?? undefined}
              hint={
                <>
                  Find it at {p.where}. <a href={p.url} target="_blank" rel="noreferrer" style={{ color: "var(--accent-text)" }}>Open <ExternalLink size={11} style={{ verticalAlign: -1 }} /></a>
                  {provider === "kling" && (
                    <>
                      {" · "}
                      <button type="button" onClick={() => setKlingBearerMode(false)} style={{ background: "none", border: 0, color: "var(--accent-text)", cursor: "pointer", padding: 0 }}>
                        Use AK + SK fields
                      </button>
                    </>
                  )}
                </>
              }
            >
              <div className="input-group">
                <KeyRound />
                <input
                  className={`input mono ${error ? "invalid" : ""}`}
                  type={show ? "text" : "password"}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={p.placeholder}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  style={{ paddingRight: 44 }}
                />
                <Button type="button" variant="ghost" size="sm" icon={show ? <EyeOff /> : <Eye />} tip={show ? "Hide" : "Show"} onClick={() => setShow(!show)} />
              </div>
            </Field>
          )}
          <div className="notice info">
            <ShieldCheck style={{ color: "var(--success)" }} />
            <div className="grow small muted">
              Stored only on this computer in an owner-only file, shared with the Claude Code integration. It’s never shown again, logged, or sent back to the browser.
            </div>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/**
 * Inline "connect your key" notice. Self-host: shows `children` + a Connect button. Cloud: keys are
 * operator-managed, so it only says the engine is unavailable right now (no button, no key wording).
 */
export function ConnectKeyNotice({ provider, name, children }: { provider: ProviderId; name: string; children: ReactNode }) {
  const { status, connect } = useStudio();
  if (isCloudStatus(status)) {
    return (
      <div className="notice">
        <ShieldCheck size={16} />
        <div className="grow small">{cloudUnavailable(name)} Estimates stay free.</div>
      </div>
    );
  }
  return (
    <div className="notice">
      <KeyRound size={16} />
      <div className="grow small">{children}</div>
      <Button size="sm" variant="primary" onClick={() => connect(provider)}>
        Connect
      </Button>
    </div>
  );
}

/** First-run checklist: connect any first-party media engine, optional ElevenLabs voices, then make a first take. */
export function SetupChecklist() {
  const { status, connect } = useStudio();
  const jobs = usePoll(() => api<{ jobs: Job[] }>("/api/jobs?limit=1").then((r) => r.jobs), 0);
  if (!status) return null;
  const isCloud = isCloudStatus(status);
  const availableEngines = (Object.keys(PROVIDERS) as ProviderId[]).filter((id) => status.keys[id]?.present).length;
  const walletFunded = (status.wallet?.availableMicroUsd ?? 0) > 0 || (status.wallet?.heldMicroUsd ?? 0) > 0;
  const connectedMedia = (Object.keys(PROVIDERS) as ProviderId[])
    .filter((id) => id !== "elevenlabs" && status.keys[id]?.present)
    .map((id) => PROVIDERS[id].name);
  const steps = isCloud
    ? [
        {
          done: status.ready,
          title: `${availableEngines} of ${Object.keys(PROVIDERS).length} studio engines available`,
          desc: "Managed by RenderHaus Cloud — no API keys needed. Renders bill your wallet at 1:1 provider cost.",
          action: () => navigate("/settings/providers"),
          label: "View",
        },
        {
          done: walletFunded,
          title: walletFunded ? "At-cost studio wallet funded" : "Fund your 1:1 studio wallet ($20 min)",
          desc: "100% pass-through API credits that never expire. Unused holds on failed or canceled renders refund automatically.",
          action: () => navigate("/settings"),
          label: "Top up",
        },
        {
          done: !!jobs.data?.length,
          title: "Create your first take",
          desc: "Generate a video, keyframe, or voiceover — you’ll see the exact list-rate quote before anything is submitted.",
          action: () => navigate("/generate"),
          label: "Start",
        },
      ]
    : [
        {
          done: status.ready,
          title: connectedMedia.length ? `Media engines ready (${connectedMedia.join(", ")})` : "Connect any video or image engine",
          desc: "Connect MiniMax, Runway, Kling 3.0, Google Veo 3.1, xAI Grok, Luma Ray 3.2, OpenAI GPT-Image, or BFL FLUX.2 — any single key unlocks the studio.",
          action: () => connect("minimax"),
          label: "Connect",
        },
        {
          done: status.keys.elevenlabs.present,
          title: "Connect ElevenLabs (optional for voices)",
          desc: "Powers dialogue, narration, lip-sync & voiceover muxing across every video engine.",
          action: () => connect("elevenlabs"),
          label: "Connect",
        },
        {
          done: !!jobs.data?.length,
          title: "Create your first take",
          desc: "Generate a video, keyframe, or voiceover — you’ll see the exact list-rate quote before anything is submitted.",
          action: () => navigate("/generate"),
          label: "Start",
        },
      ];
  const doneCount = steps.filter((s) => s.done).length;
  if (status.ready && (!isCloud || walletFunded) && !!jobs.data?.length) return null;
  return (
    <section className="card pad-lg">
      <div className="row between top" style={{ marginBottom: 16 }}>
        <div>
          <span className="badge accent" style={{ marginBottom: 10 }}><Sparkles /> Getting started · {doneCount}/{steps.length}</span>
          <h2 className="section-title" style={{ fontSize: 18 }}>{isCloud ? "Your Cloud Studio is ready" : "Let’s get your studio running"}</h2>
          <p className="card-desc">
            {isCloud
              ? "Every provider key is pooled at 100% 1:1 list cost — fund your wallet when you’re ready to render."
              : "Connect whichever first-party API keys you use. Everything runs locally on this computer."}
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => navigate(isCloud ? "/settings" : "/settings/providers")}>
          {isCloud ? "Wallet & tokens" : "All 10 providers"}
        </Button>
      </div>
      <div className="steps-list">
        {steps.map((s, i) => (
          <div key={s.title} className={`step ${s.done ? "done" : ""}`}>
            <span className="step-check">{s.done ? <Check /> : i + 1}</span>
            <div className="grow">
              <div className="step-title">{s.title}</div>
              <div className="step-desc">{s.desc}</div>
            </div>
            {!s.done && (
              <Button size="sm" variant={steps.findIndex((x) => !x.done) === i ? "primary" : "default"} onClick={s.action} iconRight={<ArrowRight />}>
                {s.label}
              </Button>
            )}
          </div>
        ))}
      </div>
      {!status.ready && !isCloud && (
        <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 12 }}>
          {FIRST_PARTY_MEDIA_PROVIDERS.map((id) => (
            <Button key={id} size="sm" variant="ghost" onClick={() => connect(id)}>
              + {PROVIDERS[id].name}
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Context-aware key banner:
 * - When `provider` is passed, only prompts if THAT specific provider's key is missing.
 * - Otherwise only appears when zero media providers are connected (`!status.ready`).
 */
export function KeyGate({ provider }: { provider?: ProviderId } = {}) {
  const { status, connect } = useStudio();
  if (!status) return null;

  if (isCloudStatus(status)) {
    if (provider ? status.keys[provider]?.present : status.ready) return null;
    return (
      <div className="notice" style={{ marginBottom: 16 }}>
        <ShieldCheck />
        <div className="grow">
          <strong>{provider ? cloudUnavailable(PROVIDERS[provider].name) : "No engines are available on RenderHaus Cloud right now."}</strong>
          <span className="small muted">You can still dial in prompts and live cost quotes. Nothing is charged until a render is submitted.</span>
        </div>
      </div>
    );
  }

  if (provider) {
    if (status.keys[provider]?.present) return null;
    const p = PROVIDERS[provider];
    return (
      <div className="notice accent" style={{ marginBottom: 16 }}>
        <KeyRound />
        <div className="grow">
          <strong>Connect {p.name} to submit with this engine</strong>
          <span className="small muted">You can dial in prompts, frames and live cost quotes now — rendering on {p.name} requires its API key.</span>
        </div>
        <Button size="sm" variant="primary" onClick={() => connect(provider)}>
          Connect {p.name}
        </Button>
      </div>
    );
  }

  if (status.ready) return null;
  return (
    <div className="notice accent" style={{ marginBottom: 16 }}>
      <KeyRound />
      <div className="grow">
        <strong>Connect any first-party engine to start rendering</strong>
        <span className="small muted">You can explore and inspect live cost quotes now — connect MiniMax, Runway, Kling 3.0, Google AI, xAI Grok, Luma, OpenAI, or BFL when ready.</span>
      </div>
      <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
        {(["minimax", "runway", "kling", "google", "xai", "luma", "openai", "bfl"] as ProviderId[]).map((m) => (
          <Button key={m} size="sm" variant={m === "minimax" ? "primary" : "default"} onClick={() => connect(m)}>
            {PROVIDERS[m].name}
          </Button>
        ))}
      </div>
    </div>
  );
}
