import { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  CheckCircle2,
  Clapperboard,
  Frame,
  ImagePlus,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  Wand2,
} from "lucide-react";
import {
  DOP_APERTURES,
  DOP_CAMERA_STOCKS,
  DOP_CATEGORIES,
  DOP_LENSES,
  DOP_LIGHTING_STYLES,
  DOP_PRESET_UI_META,
  DOP_TEMPOS,
  hasActiveOptics,
  type DopApertureId,
  type DopCameraStockId,
  type DopCategory,
  type DopLensId,
  type DopLightingStyleId,
  type DopOpticsDto,
  type DopTempoId,
} from "../../../shared/dop-catalog";
import {
  api,
  useEstimate,
  usePoll,
  type CostEstimate,
  type LookDto,
  type MotionPresetCatalogEntry,
  type Preset,
  type ProviderId,
  type ProviderModelInfoDto,
  type Upload,
} from "../lib/api";
import { chars, usd } from "../lib/format";
import { ElementSelectorChipList } from "./elements-vault";
import { DropTile } from "./media";
import { Button, Chips, Field, Seg, Switch, useStudio } from "./ui";
import { ConnectKeyNotice } from "./setup";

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

export type ExternalVideoSeed = {
  nonce: number;
  prompt?: string;
  firstFrame?: Upload | null;
  lastFrame?: Upload | null;
  aspect?: string;
  duration?: number;
  resolution?: string | null;
  characterId?: string;
  lookRevisionId?: string;
  motionPresetId?: string | null;
};

function compileDopPrompt(
  preset: MotionPresetCatalogEntry | null,
  fields: { action: string; setting: string; lighting: string; foreground: string },
  optics: DopOpticsDto,
): string {
  if (!preset) return "";
  const parts: string[] = [];
  parts.push(`Camera rig (${preset.name}): ${preset.description}`);
  const beatBits: string[] = [];
  if (fields.action.trim()) beatBits.push(`Subject action: ${fields.action.trim()}.`);
  if (fields.setting.trim()) beatBits.push(`Environment & setting: ${fields.setting.trim()}.`);
  if (fields.lighting.trim()) beatBits.push(`Lighting: ${fields.lighting.trim()}.`);
  if (fields.foreground.trim()) beatBits.push(`Foreground depth element: ${fields.foreground.trim()}.`);
  if (beatBits.length) parts.push(beatBits.join(" "));

  const opticDirectives: string[] = [];
  if (optics.cameraStock) {
    const s = DOP_CAMERA_STOCKS.find((x) => x.id === optics.cameraStock);
    if (s) opticDirectives.push(s.directive);
  }
  if (optics.lens) {
    const l = DOP_LENSES.find((x) => x.id === optics.lens);
    if (l) opticDirectives.push(l.directive);
  }
  if (optics.aperture) {
    const a = DOP_APERTURES.find((x) => x.id === optics.aperture);
    if (a) opticDirectives.push(a.directive);
  }
  if (optics.lightingStyle) {
    const ls = DOP_LIGHTING_STYLES.find((x) => x.id === optics.lightingStyle);
    if (ls) opticDirectives.push(ls.directive);
  }
  if (optics.tempo) {
    const t = DOP_TEMPOS.find((x) => x.id === optics.tempo);
    if (t) opticDirectives.push(t.directive);
  }
  if (opticDirectives.length) {
    parts.push(`Cinematography & optics: ${opticDirectives.join("; ")}.`);
  }
  return parts.join("\n\n");
}

export function MultiProviderVideoForm({
  activeModel,
  mode,
  catalog,
  seed,
  onSubmitted,
  onStageKeyframe,
}: {
  activeModel: ProviderModelInfoDto;
  mode: "custom" | "template";
  catalog: MotionPresetCatalogEntry[] | null;
  seed?: ExternalVideoSeed | null;
  onSubmitted: () => void;
  onStageKeyframe?: (seed: {
    prompt: string;
    characterId: string;
    lookRevisionId: string;
    elementRevisionIds: string[];
    aspect: string;
  }) => void;
}) {
  const studio = useStudio();

  const [prompt, setPrompt] = useState("");
  const [dopCategory, setDopCategory] = useState<"All" | DopCategory>("All");
  const [selectedPresetId, setSelectedPresetId] = useState<string>(() => catalog?.[0]?.id ?? "gentle-approach");
  const [dopAction, setDopAction] = useState("delivers a composed line directly toward camera");
  const [dopSetting, setDopSetting] = useState("architectural studio bathed in moody rainlight");
  const [dopLighting, setDopLighting] = useState("shaped soft key with subtle cyan rim separation");
  const [dopForeground, setDopForeground] = useState("");
  const [optics, setOptics] = useState<DopOpticsDto>({});

  const [aspect, setAspect] = useState<string>("16:9");
  const [duration, setDuration] = useState<number>(activeModel.durations?.[0] ?? 5);
  const [resolution, setResolution] = useState<string>(activeModel.resolutions?.[0] ?? "720p");
  const [generateAudio, setGenerateAudio] = useState<boolean>(true);
  const [firstFrame, setFirstFrame] = useState<Upload | null>(null);
  const [lastFrame, setLastFrame] = useState<Upload | null>(null);

  const [characterId, setCharacterId] = useState<string>("");
  const [lookRevisionId, setLookRevisionId] = useState<string>("");
  const [elementRevisionIds, setElementRevisionIds] = useState<string[]>([]);
  const [looks, setLooks] = useState<LookDto[]>([]);
  const [promotingLook, setPromotingLook] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const pendingLookRef = useRef<string | null>(null);
  const appliedSeedRef = useRef<number | null>(null);

  const characters = usePoll(() => api<{ presets: Preset[] }>("/api/presets").then((r) => r.presets), 0);

  useEffect(() => {
    if (!seed || appliedSeedRef.current === seed.nonce) return;
    appliedSeedRef.current = seed.nonce;
    if (seed.prompt !== undefined) setPrompt(seed.prompt);
    if (seed.firstFrame !== undefined) setFirstFrame(seed.firstFrame ?? null);
    if (seed.lastFrame !== undefined) setLastFrame(seed.lastFrame ?? null);
    if (seed.aspect) setAspect(seed.aspect);
    if (seed.duration) setDuration(seed.duration);
    if (seed.resolution) setResolution(seed.resolution);
    if (seed.motionPresetId) setSelectedPresetId(seed.motionPresetId);
    if (seed.characterId !== undefined) {
      pendingLookRef.current = seed.lookRevisionId ?? null;
      setCharacterId(seed.characterId);
      if (!seed.characterId) setLookRevisionId("");
    } else if (seed.lookRevisionId) {
      setLookRevisionId(seed.lookRevisionId);
    }
  }, [seed]);

  useEffect(() => {
    if (!characterId) {
      setLooks([]);
      setLookRevisionId("");
      pendingLookRef.current = null;
      return;
    }
    let alive = true;
    api<{ looks: LookDto[] }>(`/api/presets/${encodeURIComponent(characterId)}/looks`)
      .then((r) => {
        if (!alive) return;
        const locked = (r.looks ?? []).filter((l) => l.state === "locked");
        setLooks(locked);
        const requested = pendingLookRef.current;
        pendingLookRef.current = null;
        if (requested && locked.some((l) => l.id === requested)) {
          setLookRevisionId(requested);
        } else {
          const def = locked.find((l) => l.is_default) ?? locked[0];
          setLookRevisionId(def?.id ?? "");
        }
      })
      .catch(() => alive && setLooks([]));
    return () => {
      alive = false;
    };
  }, [characterId]);

  const activePreset = useMemo(() => {
    if (!catalog?.length) return null;
    return catalog.find((p) => p.id === selectedPresetId) ?? catalog[0] ?? null;
  }, [catalog, selectedPresetId]);

  const filteredPresets = useMemo(() => {
    if (!catalog) return [];
    if (dopCategory === "All") return catalog;
    return catalog.filter((p) => DOP_PRESET_UI_META[p.id]?.category === dopCategory);
  }, [catalog, dopCategory]);

  const compiledDop = useMemo(
    () =>
      mode === "template"
        ? compileDopPrompt(
            activePreset,
            { action: dopAction, setting: dopSetting, lighting: dopLighting, foreground: dopForeground },
            optics,
          )
        : "",
    [mode, activePreset, dopAction, dopSetting, dopLighting, dopForeground, optics],
  );

  const effectivePrompt = mode === "template" ? compiledDop : prompt.trim();
  const keyConnected = !!studio.status?.keys[activeModel.provider]?.present;
  const durations = activeModel.durations?.length ? activeModel.durations : [5, 8, 10];
  const effectiveDuration = durations.includes(duration) ? duration : durations[0] ?? 5;
  const resolutions = activeModel.resolutions ?? [];
  const effectiveResolution = resolutions.length
    ? resolutions.includes(resolution)
      ? resolution
      : resolutions[0]
    : null;

  const selectedCharacter = useMemo(
    () => (characters.data ?? []).find((c) => c.id === characterId) ?? null,
    [characters.data, characterId],
  );

  const reqBody = useMemo(() => {
    if (!effectivePrompt) return null;
    return {
      provider: activeModel.provider,
      model: activeModel.model,
      prompt: effectivePrompt,
      duration: effectiveDuration,
      aspect,
      ...(effectiveResolution ? { resolution: effectiveResolution } : {}),
      ...(activeModel.supportsNativeAudio ? { generateAudio } : {}),
      ...(activeModel.supportsStartFrame && firstFrame ? { firstFrame: firstFrame.path } : {}),
      ...(activeModel.supportsEndFrame && lastFrame ? { lastFrame: lastFrame.path } : {}),
      ...(lookRevisionId ? { lookRevisionId } : {}),
      ...(elementRevisionIds.length ? { elementRevisionIds } : {}),
      ...(mode === "template" && activePreset
        ? { motionPreset: { id: activePreset.id, version: activePreset.version } }
        : {}),
    };
  }, [
    activeModel,
    effectivePrompt,
    effectiveDuration,
    aspect,
    effectiveResolution,
    generateAudio,
    firstFrame,
    lastFrame,
    lookRevisionId,
    elementRevisionIds,
    mode,
    activePreset,
  ]);

  const est = useEstimate<EstimateProviderVideoResponse>("/api/estimate/provider-video", reqBody, !!reqBody);

  const handleUseLookPhotoAsStart = async () => {
    if (!lookRevisionId || promotingLook) return;
    setPromotingLook(true);
    try {
      const { upload } = await api<{ upload: Upload }>(
        `/api/character-looks/${encodeURIComponent(lookRevisionId)}/promote-upload`,
        { body: { ordinal: 1 } },
      );
      setFirstFrame(upload);
      studio.toast("Loaded Look Photo #1 as Start Frame");
    } catch (e) {
      studio.toast((e as Error).message, "error");
    } finally {
      setPromotingLook(false);
    }
  };

  const handleSubmit = async () => {
    if (!reqBody || !est.data || submitting) return;
    setSubmitting(true);
    try {
      await api("/api/jobs/provider-video", {
        body: {
          ...reqBody,
          label:
            mode === "template" && activePreset
              ? `${activePreset.name}: ${dopAction.slice(0, 48)}`
              : effectivePrompt.slice(0, 72),
          quoteId: est.data.quote.quoteId,
          idempotencyKey: crypto.randomUUID(),
        },
      });
      studio.toast(`${activeModel.label} video queued`);
      onSubmitted();
    } catch (e) {
      studio.toast((e as Error).message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="tool-scroll">
        <div className="row between">
          <span className="row">
            {mode === "template" ? <Camera size={18} /> : <Clapperboard size={18} />}
            <span className="strong" style={{ fontSize: 15 }}>
              {mode === "template" ? "28-Move DoP Camera Rig" : "Direct Video Shot"}
            </span>
          </span>
          <span className={`badge ${keyConnected ? "success" : "outline"}`}>
            {activeModel.gateway === "fal" ? "fal.ai" : activeModel.providerName}
          </span>
        </div>

        {!keyConnected && (
          <ConnectKeyNotice provider={activeModel.provider} name={activeModel.providerName}>
            Connect your <strong>{activeModel.providerName}</strong> key to render with {activeModel.label}. Estimates
            stay free.
          </ConnectKeyNotice>
        )}

        {mode === "template" ? (
          <>
            <div className="panel-section">
              <div className="panel-title">
                <span>Camera movement</span>
                <span className="xs faint num">{catalog?.length ?? 0} moves</span>
              </div>
              <Chips
                value={dopCategory}
                onChange={(v) => setDopCategory(v as "All" | DopCategory)}
                options={[
                  { value: "All", label: "All" },
                  ...DOP_CATEGORIES.map((c) => ({ value: c, label: c.split(",")[0] })),
                ]}
              />
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr",
                  gap: 6,
                  maxHeight: 240,
                  overflowY: "auto",
                  paddingRight: 2,
                }}
              >
                {filteredPresets.map((p) => {
                  const meta = DOP_PRESET_UI_META[p.id];
                  const selected = activePreset?.id === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setSelectedPresetId(p.id)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "9px 11px",
                        borderRadius: 7,
                        textAlign: "left",
                        cursor: "pointer",
                        background: selected ? "var(--accent-soft)" : "var(--surface)",
                        border: selected ? "1px solid var(--accent)" : "1px solid var(--border)",
                        color: "var(--text)",
                      }}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                        <svg width="28" height="20" viewBox="0 0 32 24" style={{ flexShrink: 0, color: "var(--accent)" }}>
                          <circle cx="16" cy="13" r="2.2" fill="currentColor" opacity="0.45" />
                          {(meta?.svgPaths ?? ["M8 12 H24"]).map((d, i) => (
                            <path
                              key={i}
                              d={d}
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          ))}
                        </svg>
                        <span style={{ minWidth: 0 }}>
                          <span className="xs strong" style={{ display: "block" }}>{p.name}</span>
                          <span className="xs faint" style={{ display: "block", fontSize: 11 }}>{meta?.category ?? "Cinema"}</span>
                        </span>
                      </span>
                      <span className="badge outline num" style={{ flexShrink: 0 }}>
                        {meta?.code ?? "CAM"}
                      </span>
                    </button>
                  );
                })}
              </div>
              {activePreset && <div className="xs faint">{activePreset.description}</div>}
            </div>

            <div className="panel-section">
              <div className="panel-title">Shot staging</div>
              <Field label="Subject & action">
                <input
                  className="input"
                  value={dopAction}
                  onChange={(e) => setDopAction(e.target.value)}
                  placeholder="walks calmly toward camera while rain drips off umbrella"
                />
              </Field>
              <div className="grid cols-2">
                <Field label="Setting">
                  <input
                    className="input"
                    value={dopSetting}
                    onChange={(e) => setDopSetting(e.target.value)}
                    placeholder="neon-lit Tokyo alley at midnight"
                  />
                </Field>
                <Field label="Lighting">
                  <input
                    className="input"
                    value={dopLighting}
                    onChange={(e) => setDopLighting(e.target.value)}
                    placeholder="wet asphalt reflections, tungsten key"
                  />
                </Field>
              </div>
              <Field label="Foreground depth (optional)">
                <input
                  className="input"
                  value={dopForeground}
                  onChange={(e) => setDopForeground(e.target.value)}
                  placeholder="out-of-focus glass window frame with raindrops"
                />
              </Field>
            </div>

            <details className="card pad" style={{ fontSize: 12 }}>
              <summary className="row between" style={{ cursor: "pointer", listStyle: "none" }}>
                <span className="row xs strong">
                  <SlidersHorizontal size={13} /> DoP Optical Rig (Stock, Lens, Stop)
                </span>
                {hasActiveOptics(optics) && <span className="badge accent">Active</span>}
              </summary>
              <div className="stack" style={{ gap: 8, marginTop: 10 }}>
                <div className="grid cols-2">
                  <Field label="Sensor / Film stock">
                    <select
                      className="select"
                      value={optics.cameraStock ?? ""}
                      onChange={(e) =>
                        setOptics((o) => ({ ...o, cameraStock: (e.target.value || undefined) as DopCameraStockId }))
                      }
                    >
                      <option value="">Default clean digital</option>
                      {DOP_CAMERA_STOCKS.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Cinema glass">
                    <select
                      className="select"
                      value={optics.lens ?? ""}
                      onChange={(e) => setOptics((o) => ({ ...o, lens: (e.target.value || undefined) as DopLensId }))}
                    >
                      <option value="">Standard prime</option>
                      {DOP_LENSES.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
                <div className="grid cols-3">
                  <Field label="Aperture">
                    <select
                      className="select"
                      value={optics.aperture ?? ""}
                      onChange={(e) =>
                        setOptics((o) => ({ ...o, aperture: (e.target.value || undefined) as DopApertureId }))
                      }
                    >
                      <option value="">Auto stop</option>
                      {DOP_APERTURES.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Lighting rig">
                    <select
                      className="select"
                      value={optics.lightingStyle ?? ""}
                      onChange={(e) =>
                        setOptics((o) => ({
                          ...o,
                          lightingStyle: (e.target.value || undefined) as DopLightingStyleId,
                        }))
                      }
                    >
                      <option value="">From staging</option>
                      {DOP_LIGHTING_STYLES.map((ls) => (
                        <option key={ls.id} value={ls.id}>
                          {ls.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Move tempo">
                    <select
                      className="select"
                      value={optics.tempo ?? ""}
                      onChange={(e) => setOptics((o) => ({ ...o, tempo: (e.target.value || undefined) as DopTempoId }))}
                    >
                      <option value="">Natural</option>
                      {DOP_TEMPOS.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
              </div>
            </details>
          </>
        ) : (
          <Field label="Shot prompt" aside={<span className="xs faint num">{chars(prompt)}/3500</span>}>
            <textarea
              className="textarea"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Cinematic tracking shot through a neon-lit Tokyo alley in pouring rain, 35mm anamorphic bokeh, atmospheric steam…"
            />
          </Field>
        )}

        {(activeModel.supportsStartFrame || activeModel.supportsEndFrame) && (
          <div className="panel-section">
            <div className="panel-title">
              <span>Keyframe anchors</span>
              <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
                {activeModel.supportsEndFrame ? "start + end interpolation" : "start frame i2v"}
              </span>
            </div>
            <div className={activeModel.supportsEndFrame ? "grid cols-2" : "stack"} style={{ gap: 10 }}>
              {activeModel.supportsStartFrame &&
                (firstFrame ? (
                  <div className="stack sm">
                    <div className="tile filled" style={{ aspectRatio: "16/10", minHeight: 0 }}>
                      <img src={firstFrame.url} alt="Start frame" />
                    </div>
                    <div className="row between xs">
                      <span className="muted truncate">Start: {firstFrame.name}</span>
                      <button type="button" className="btn ghost sm" onClick={() => setFirstFrame(null)}>
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <DropTile
                    compact
                    accept="image/jpeg,image/png,image/webp"
                    icon={<ImagePlus />}
                    title="Start frame"
                    hint="Optional keyframe"
                    onFiles={(u) => setFirstFrame(u[0] ?? null)}
                  />
                ))}
              {activeModel.supportsEndFrame &&
                (lastFrame ? (
                  <div className="stack sm">
                    <div className="tile filled" style={{ aspectRatio: "16/10", minHeight: 0 }}>
                      <img src={lastFrame.url} alt="End frame" />
                    </div>
                    <div className="row between xs">
                      <span className="muted truncate">End: {lastFrame.name}</span>
                      <button type="button" className="btn ghost sm" onClick={() => setLastFrame(null)}>
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <DropTile
                    compact
                    accept="image/jpeg,image/png,image/webp"
                    icon={<Frame />}
                    title="End frame"
                    hint="Optional tail frame"
                    onFiles={(u) => setLastFrame(u[0] ?? null)}
                  />
                ))}
            </div>
          </div>
        )}

        <div className="panel-section">
          <div className="panel-title">
            <span>Character & @Elements</span>
            <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
              continuity vault
            </span>
          </div>
          <div className="grid cols-2">
            <Field label="Character">
              <select className="select" value={characterId} onChange={(e) => setCharacterId(e.target.value)}>
                <option value="">None</option>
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
                value={lookRevisionId}
                disabled={!characterId || !looks.length}
                onChange={(e) => setLookRevisionId(e.target.value)}
              >
                {!looks.length ? (
                  <option value="">No locked looks</option>
                ) : (
                  looks.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.display_name}
                    </option>
                  ))
                )}
              </select>
            </Field>
          </div>

          <ElementSelectorChipList selectedIds={elementRevisionIds} onChange={setElementRevisionIds} />

          {lookRevisionId &&
            (activeModel.supportsReferenceImages ? (
              <div
                className="row xs"
                style={{
                  gap: 8,
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: "var(--surface-2)",
                  border: "1px solid var(--border)",
                }}
              >
                <CheckCircle2 size={14} style={{ color: "var(--ok)", flexShrink: 0 }} />
                <span>
                  <strong>Native Multi-Ref:</strong> passing up to {activeModel.maxReferenceImages ?? 3} locked photos
                  from this look directly into {activeModel.label}.
                </span>
              </div>
            ) : (
              <div
                className="stack sm"
                style={{
                  padding: "9px 11px",
                  borderRadius: 9,
                  background: "var(--surface-2)",
                  border: "1px solid var(--border-strong)",
                }}
              >
                <div className="xs">
                  <strong>{activeModel.label}</strong> animates from a start frame rather than multi-photo character
                  sheets. Lock{" "}
                  <strong>{selectedCharacter?.name ?? "your character"}</strong> cleanly with zero surprise charges:
                </div>
                <div className="row wrap" style={{ gap: 6 }}>
                  {activeModel.supportsStartFrame && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<ImagePlus />}
                      loading={promotingLook}
                      onClick={() => void handleUseLookPhotoAsStart()}
                    >
                      Use Look Photo #1 as Start Frame
                    </Button>
                  )}
                  {onStageKeyframe && (
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<Wand2 />}
                      onClick={() =>
                        onStageKeyframe({
                          prompt: effectivePrompt,
                          characterId,
                          lookRevisionId,
                          elementRevisionIds,
                          aspect,
                        })
                      }
                    >
                      Stage Keyframe First
                    </Button>
                  )}
                </div>
              </div>
            ))}
        </div>

        <div className="grid cols-2">
          <Field label="Aspect ratio">
            <Chips
              value={aspect}
              onChange={setAspect}
              options={["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"].map((r) => ({ value: r, label: r }))}
            />
          </Field>
          <Field label="Duration">
            <Chips
              value={String(effectiveDuration)}
              onChange={(v) => setDuration(Number(v))}
              options={durations.map((d) => ({ value: String(d), label: `${d}s` }))}
            />
          </Field>
        </div>

        {(resolutions.length > 1 || activeModel.supportsNativeAudio) && (
          <div className="grid cols-2" style={{ alignItems: "end" }}>
            {resolutions.length > 1 && effectiveResolution && (
              <Field label="Resolution">
                <Seg
                  block
                  value={effectiveResolution}
                  onChange={setResolution}
                  options={resolutions.map((r) => ({ value: r, label: r.toUpperCase() }))}
                />
              </Field>
            )}
            {activeModel.supportsNativeAudio && (
              <div
                className="row between"
                style={{
                  padding: "9px 12px",
                  borderRadius: 9,
                  border: "1px solid var(--border)",
                  background: "var(--surface-2)",
                }}
              >
                <span className="row xs strong" style={{ gap: 6 }}>
                  <Volume2 size={14} /> Native audio
                </span>
                <Switch on={generateAudio} onChange={setGenerateAudio} label="Native audio" />
              </div>
            )}
          </div>
        )}

        {mode === "template" && compiledDop && (
          <details className="card pad" style={{ fontSize: 12 }}>
            <summary className="xs muted" style={{ cursor: "pointer" }}>
              Inspect compiled DoP camera prompt
            </summary>
            <pre style={{ whiteSpace: "pre-wrap", margin: "8px 0 0", fontFamily: "var(--mono)", fontSize: 11.5 }}>
              {compiledDop}
            </pre>
          </details>
        )}
      </div>

      <div className="tool-foot">
        {est.data && (
          <div className="cost-line">
            <span className="xs muted">
              {activeModel.label} · {est.data.durationS}s{effectiveResolution ? ` · ${effectiveResolution}` : ""}
            </span>
            <strong className="num">{usd(est.data.estimate.totalUsd)}</strong>
          </div>
        )}
        {est.data?.warnings?.map((w) => (
          <div key={w} className="xs faint">
            {w}
          </div>
        ))}
        {est.error && <div className="field-error">{est.error}</div>}
        <Button
          variant="primary"
          size="lg"
          block
          icon={<Sparkles />}
          loading={submitting || est.loading}
          disabled={!keyConnected || !reqBody || !est.data || submitting || est.loading}
          onClick={() => void handleSubmit()}
        >
          Generate with {activeModel.providerName}
          {est.data && <span className="cost num">Est. {usd(est.data.estimate.totalUsd)}</span>}
        </Button>
      </div>
    </>
  );
}
