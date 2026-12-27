import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Ban,
  Download,
  FolderPlus,
  Image,
  ImagePlus,
  LoaderCircle,
  Sparkles,
  UserPlus,
  Wand2,
} from "lucide-react";
import {
  api,
  isActive,
  useEstimate,
  usePoll,
  type CharacterLooksResponse,
  type EstimateKeyframeResponse,
  type Job,
  type KeyframeSheetPreset,
  type LookDto,
  type Preset,
  type ProviderId,
  type ProviderModelInfoDto,
  type StudioElementDto,
  type Upload,
} from "../lib/api";
import { ago, chars, STATUS, usd } from "../lib/format";
import { assetDraftsFromLook, nextAssetUid, serializeOrderedUploadIds } from "../lib/looks";
import { Button, Chips, Empty, Field, Popover, Seg, StatusBadge, useStudio } from "./ui";
import { ConnectKeyNotice } from "./setup";
import { DropTile, FileRow, ThumbGrid } from "./media";
import { ElementSelectorChipList } from "./elements-vault";
import { EnginePicker } from "./engine-picker";

const RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;

export type KeyframeLabSeed = {
  nonce: number;
  sheetPreset?: KeyframeSheetPreset;
  prompt?: string;
  characterId?: string;
  lookRevisionId?: string;
  elementRevisionIds?: string[];
  sourceUpload?: Upload | null;
  aspect?: string;
};

export function KeyframeLabForm({
  disabled,
  onSubmitted,
  initialPrompt,
  seed,
}: {
  disabled?: boolean;
  onSubmitted: () => void;
  initialPrompt?: string | null;
  seed?: KeyframeLabSeed | null;
}) {
  const studio = useStudio();
  const imageModels: ProviderModelInfoDto[] = useMemo(
    () => (studio.status?.capabilities?.models ?? []).filter((m) => m.kind === "image"),
    [studio.status?.capabilities?.models],
  );

  const [sheetPreset, setSheetPreset] = useState<KeyframeSheetPreset>("single");
  const displayedModels = useMemo(() => {
    if (sheetPreset !== "edit") return imageModels;
    const editCapable = imageModels.filter((m) => m.supportsImageEdit);
    return editCapable.length > 0 ? editCapable : imageModels;
  }, [imageModels, sheetPreset]);

  const [engineKey, setEngineKey] = useState<string>("minimax:image-01");
  const activeEngine =
    displayedModels.find((m) => `${m.provider}:${m.model}` === engineKey) ??
    displayedModels.find((m) => m.keyPresent) ??
    displayedModels[0] ??
    null;
  const selectedProvider = (activeEngine?.provider ?? "minimax") as ProviderId;
  const selectedModel = activeEngine?.model ?? "image-01";
  const keyConnected = !!studio.status?.keys[selectedProvider]?.present;

  const [prompt, setPrompt] = useState(() => initialPrompt ?? "");
  const [aspect, setAspect] = useState<string>("16:9");
  const [count, setCount] = useState<number>(1);
  const [quality, setQuality] = useState<"auto" | "low" | "medium" | "high">("auto");
  const [background, setBackground] = useState<"auto" | "opaque" | "transparent">("auto");
  const [characterId, setCharacterId] = useState<string>("");
  const [lookRevisionId, setLookRevisionId] = useState<string>("");
  const [elementRevisionIds, setElementRevisionIds] = useState<string[]>([]);
  const [sourceFrame, setSourceFrame] = useState<Upload | null>(null);
  const [refImages, setRefImages] = useState<Upload[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const pendingLookIdRef = useRef<string | null>(null);
  const appliedSeedRef = useRef<number | null>(null);

  const characters = usePoll(() => api<{ presets: Preset[] }>("/api/presets").then((r) => r.presets), 0);
  const [looks, setLooks] = useState<LookDto[]>([]);

  useEffect(() => {
    if (!seed || appliedSeedRef.current === seed.nonce) return;
    appliedSeedRef.current = seed.nonce;
    if (seed.sheetPreset) setSheetPreset(seed.sheetPreset);
    if (seed.prompt !== undefined) setPrompt(seed.prompt);
    if (seed.aspect && (RATIOS as readonly string[]).includes(seed.aspect)) setAspect(seed.aspect);
    if (seed.sourceUpload !== undefined) setSourceFrame(seed.sourceUpload ?? null);
    if (seed.elementRevisionIds !== undefined) setElementRevisionIds(seed.elementRevisionIds);
    if (seed.characterId !== undefined) {
      pendingLookIdRef.current = seed.lookRevisionId ?? null;
      setCharacterId(seed.characterId);
      if (!seed.characterId) setLookRevisionId("");
    } else if (seed.lookRevisionId) {
      setLookRevisionId(seed.lookRevisionId);
    }
  }, [seed]);

  useEffect(() => {
    if (sheetPreset === "edit" && activeEngine && !activeEngine.supportsImageEdit) {
      const preferred =
        imageModels.find((m) => m.supportsImageEdit && m.keyPresent) ??
        imageModels.find((m) => m.supportsImageEdit);
      if (preferred) setEngineKey(`${preferred.provider}:${preferred.model}`);
    }
  }, [sheetPreset, activeEngine, imageModels]);

  useEffect(() => {
    if (!characterId) {
      setLooks([]);
      setLookRevisionId("");
      pendingLookIdRef.current = null;
      return;
    }
    let alive = true;
    api<{ looks: LookDto[] }>(`/api/presets/${encodeURIComponent(characterId)}/looks`)
      .then((r) => {
        if (!alive) return;
        const locked = (r.looks ?? []).filter((l) => l.state === "locked");
        setLooks(locked);
        const requested = pendingLookIdRef.current;
        pendingLookIdRef.current = null;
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

  const combinedRefPaths = useMemo(() => {
    if (sheetPreset === "edit") {
      if (!sourceFrame) return null;
      return [sourceFrame.path, ...refImages.map((u) => u.path)];
    }
    return refImages.map((u) => u.path);
  }, [sheetPreset, sourceFrame, refImages]);

  const reqBody = useMemo(() => {
    if (!prompt.trim()) return null;
    if (sheetPreset === "edit" && (!combinedRefPaths || combinedRefPaths.length === 0)) return null;
    return {
      provider: selectedProvider,
      model: selectedModel,
      prompt: prompt.trim(),
      aspect,
      count,
      sheetPreset,
      ...(selectedProvider === "openai" ? { quality, background } : {}),
      ...(lookRevisionId ? { lookRevisionId } : {}),
      ...(elementRevisionIds.length ? { elementRevisionIds } : {}),
      ...(combinedRefPaths && combinedRefPaths.length ? { referenceImages: combinedRefPaths } : {}),
    };
  }, [
    selectedProvider,
    selectedModel,
    prompt,
    aspect,
    count,
    sheetPreset,
    quality,
    background,
    lookRevisionId,
    elementRevisionIds,
    combinedRefPaths,
  ]);

  const est = useEstimate<EstimateKeyframeResponse>("/api/estimate/image", reqBody, !!reqBody);

  const handleSubmit = async () => {
    if (!reqBody || !est.data || submitting) return;
    setSubmitting(true);
    try {
      const idempotencyKey = crypto.randomUUID();
      await api("/api/jobs/image", {
        body: {
          ...reqBody,
          quoteId: est.data.quote.quoteId,
          idempotencyKey,
        },
      });
      studio.toast(
        sheetPreset === "edit"
          ? `Image edit queued (${count} variation${count > 1 ? "s" : ""})`
          : `Keyframe job queued (${count} image${count > 1 ? "s" : ""})`,
      );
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
            {sheetPreset === "edit" ? <Wand2 size={18} /> : <Image size={18} />}
            <span className="strong" style={{ fontSize: 15 }}>
              {sheetPreset === "edit" ? "Keyframe Lab · Edit & Restyle" : "Keyframe Lab (Soul)"}
            </span>
          </span>
          <span className={`badge ${keyConnected ? "success" : "outline"}`}>{est.data?.model ?? selectedModel}</span>
        </div>

        <Field
          label="Lab mode"
          hint="Generate storyboard frames, edit/restyle an existing frame in-context, or build character continuity sheets."
        >
          <Seg
            block
            value={sheetPreset}
            onChange={setSheetPreset}
            options={[
              { value: "single", label: "Keyframe" },
              { value: "edit", label: "Edit / Restyle" },
              { value: "turnaround_3view", label: "3-View Sheet" },
              { value: "expressions_4up", label: "4-Up" },
            ]}
          />
        </Field>

        {displayedModels.length > 0 && (
          <Field
            label={sheetPreset === "edit" ? "In-context edit engine" : "Image engine"}
            hint={
              sheetPreset === "edit"
                ? "Showing models with native image-to-image / in-context edit support (FLUX Kontext, GPT-Image 2.6, Gemini 3 Image, Grok Imagine 2.0)."
                : undefined
            }
          >
            <EnginePicker
              ariaLabel={sheetPreset === "edit" ? "In-context edit engine" : "Image engine"}
              models={displayedModels}
              value={`${selectedProvider}:${selectedModel}`}
              onChange={(nextKey) => setEngineKey(nextKey)}
            />
          </Field>
        )}

        {!keyConnected && (
          <ConnectKeyNotice provider={selectedProvider} name={activeEngine?.providerName ?? selectedProvider}>
            Connect your <strong>{activeEngine?.providerName ?? selectedProvider}</strong> key to generate with{" "}
            {selectedModel}. Estimates stay free.
          </ConnectKeyNotice>
        )}

        {sheetPreset === "edit" && (
          <Field
            label="Source frame to edit"
            hint="Primary image preserved during restyling, wardrobe swaps, lighting shifts, or prop placement."
          >
            {sourceFrame ? (
              <div className="stack" style={{ gap: 8 }}>
                <div
                  style={{
                    position: "relative",
                    borderRadius: 10,
                    overflow: "hidden",
                    border: "1px solid var(--border-strong)",
                    maxHeight: 160,
                    background: "var(--bg-inset)",
                  }}
                >
                  <img
                    src={sourceFrame.url}
                    alt={sourceFrame.name}
                    style={{ width: "100%", height: 150, objectFit: "cover", display: "block" }}
                  />
                </div>
                <FileRow
                  icon={<ImagePlus />}
                  name={sourceFrame.name}
                  meta="Primary edit frame"
                  onRemove={() => setSourceFrame(null)}
                />
              </div>
            ) : (
              <DropTile
                compact
                accept="image/png,image/jpeg,image/webp"
                icon={<Wand2 />}
                title="Drop source image to edit"
                hint="Or click Edit Frame on any generated keyframe on the right"
                onFiles={(u) => setSourceFrame(u.find((f) => f.kind === "image") ?? null)}
              />
            )}
          </Field>
        )}

        <Field
          label={
            sheetPreset === "edit"
              ? "Edit instructions"
              : sheetPreset === "single"
                ? "Storyboard frame description"
                : "Character description"
          }
          aside={<span className="xs faint num">{chars(prompt)}/3500</span>}
        >
          <textarea
            className="textarea"
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              sheetPreset === "edit"
                ? "Change time of day to golden-hour sunset, add rain reflections on pavement, keep character identity and camera angle identical…"
                : sheetPreset === "single"
                  ? "Wide cinematic establishing shot of the anchor standing under neon rain outside the studio…"
                  : "Late-30s investigative reporter in a charcoal trench coat, sharp jawline, subtle glasses…"
            }
          />
        </Field>

        <div className="panel-section">
          <div className="panel-title">
            <span>Character & @Elements</span>
            <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
              optional continuity
            </span>
          </div>
          <div className="grid cols-2">
            <Field label="Character">
              <select className="select" value={characterId} onChange={(e) => setCharacterId(e.target.value)}>
                <option value="">None (from prompt)</option>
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
        </div>

        <Field
          label={sheetPreset === "edit" ? "Additional style / prop references" : "Extra reference images"}
          aside={<span className="xs faint num">{refImages.length}/4</span>}
        >
          <ThumbGrid items={refImages} onRemove={(idx) => setRefImages((xs) => xs.filter((_, i) => i !== idx))} numbered />
          {refImages.length < 4 && (
            <DropTile
              compact
              accept="image/png,image/jpeg,image/webp"
              multiple
              icon={<ImagePlus />}
              title="Drop reference image"
              onFiles={(u) => setRefImages((xs) => [...xs, ...u.filter((f) => f.kind === "image")].slice(0, 4))}
            />
          )}
        </Field>

        <div className="grid cols-2">
          <Field label="Aspect ratio">
            <Chips value={aspect} onChange={setAspect} options={RATIOS.map((r) => ({ value: r, label: r }))} />
          </Field>
          <Field label="Variations">
            <Seg
              block
              value={String(count)}
              onChange={(v) => setCount(Number(v))}
              options={["1", "2", "3", "4"].map((n) => ({ value: n, label: `${n}×` }))}
            />
          </Field>
        </div>

        {selectedProvider === "openai" && (
          <div className="grid cols-2">
            <Field label="OpenAI quality">
              <Seg
                block
                value={quality}
                onChange={setQuality}
                options={[
                  { value: "auto", label: "Auto" },
                  { value: "low", label: "Low" },
                  { value: "medium", label: "Med" },
                  { value: "high", label: "High" },
                ]}
              />
            </Field>
            <Field label="Background">
              <Seg
                block
                value={background}
                onChange={setBackground}
                options={[
                  { value: "auto", label: "Auto" },
                  { value: "opaque", label: "Opaque" },
                  { value: "transparent", label: "PNG Alpha" },
                ]}
              />
            </Field>
          </div>
        )}

        {est.data?.compiledPrompt && (
          <details className="card pad" style={{ fontSize: 12 }}>
            <summary className="xs muted" style={{ cursor: "pointer" }}>
              Inspect compiled continuity prompt
            </summary>
            <pre style={{ whiteSpace: "pre-wrap", margin: "8px 0 0", fontFamily: "var(--mono)", fontSize: 11.5 }}>
              {est.data.compiledPrompt}
            </pre>
          </details>
        )}
      </div>

      <div className="tool-foot">
        {est.data && (
          <div className="cost-line">
            <span>
              Estimated cost ({count} image{count > 1 ? "s" : ""})
            </span>
            <strong className="num">{usd(est.data.estimate.totalUsd, 4)}</strong>
          </div>
        )}
        {sheetPreset === "edit" && !sourceFrame && (
          <div className="xs muted" style={{ marginBottom: 6 }}>
            Attach a source frame above (or click <strong>Edit Frame</strong> on any keyframe) to price your edit.
          </div>
        )}
        {est.error && <div className="field-error">{est.error}</div>}
        <Button
          variant="primary"
          size="lg"
          block
          icon={sheetPreset === "edit" ? <Wand2 /> : <Sparkles />}
          loading={submitting || est.loading}
          disabled={disabled || !keyConnected || !reqBody || !est.data || submitting || est.loading}
          onClick={() => void handleSubmit()}
        >
          {sheetPreset === "edit" ? `Run edit${count > 1 ? "s" : ""}` : `Generate keyframe${count > 1 ? "s" : ""}`}
          {est.data && <span className="cost num">Est. {usd(est.data.estimate.totalUsd, 4)}</span>}
        </Button>
      </div>
    </>
  );
}

export function KeyframeResultsGrid({
  jobs,
  onRefresh,
  onSendToVideo,
  onEditFrame,
}: {
  jobs: Job[];
  onRefresh: () => void;
  onSendToVideo: (upload: Upload, promptText: string, slot?: "first" | "last") => void;
  onEditFrame?: (upload: Upload, promptText: string) => void;
}) {
  const studio = useStudio();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedIdxByJob, setSelectedIdxByJob] = useState<Record<string, number>>({});

  const elementsPoll = usePoll(() => api<{ elements: StudioElementDto[] }>("/api/elements").then((r) => r.elements), 0);
  const charactersPoll = usePoll(() => api<{ presets: Preset[] }>("/api/presets").then((r) => r.presets), 0);

  const draftElements = useMemo(() => {
    const out: { revId: string; label: string }[] = [];
    for (const el of elementsPoll.data ?? []) {
      const draft = el.revisions.find((r) => r.state === "draft" && r.assets.length < 4);
      if (draft) out.push({ revId: draft.id, label: `@${el.name} (${draft.displayName})` });
    }
    return out;
  }, [elementsPoll.data]);

  const activeCharacters = useMemo(
    () => (charactersPoll.data ?? []).filter((c) => !c.archived),
    [charactersPoll.data],
  );

  const promoteAndSend = async (job: Job, outputIndex: number, slot: "first" | "last") => {
    const k = `${job.id}:${outputIndex}:video:${slot}`;
    setBusyKey(k);
    try {
      const { upload } = await api<{ upload: Upload }>(`/api/jobs/${encodeURIComponent(job.id)}/promote-upload`, {
        body: { outputIndex },
      });
      onSendToVideo(upload, String(job.params?.prompt ?? ""), slot);
      studio.toast(
        slot === "last"
          ? "Loaded keyframe as End Frame in Video Studio"
          : "Loaded keyframe as Start Frame in Video Studio",
      );
    } catch (e) {
      studio.toast((e as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const promoteAndEdit = async (job: Job, outputIndex: number) => {
    if (!onEditFrame) return;
    const k = `${job.id}:${outputIndex}:edit`;
    setBusyKey(k);
    try {
      const { upload } = await api<{ upload: Upload }>(`/api/jobs/${encodeURIComponent(job.id)}/promote-upload`, {
        body: { outputIndex },
      });
      onEditFrame(upload, String(job.params?.prompt ?? ""));
      studio.toast("Loaded frame into Edit / Restyle lab");
    } catch (e) {
      studio.toast((e as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const promoteToElement = async (job: Job, outputIndex: number, revId: string) => {
    const k = `${job.id}:${outputIndex}:el`;
    setBusyKey(k);
    try {
      const { upload } = await api<{ upload: Upload }>(`/api/jobs/${encodeURIComponent(job.id)}/promote-upload`, {
        body: { outputIndex },
      });
      await api(`/api/element-revisions/${encodeURIComponent(revId)}`, {
        method: "PATCH",
        body: { addPaths: [upload.path] },
      });
      elementsPoll.refresh();
      studio.toast("Added keyframe to draft @Element");
    } catch (e) {
      studio.toast((e as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const promoteToCharacterLook = async (job: Job, outputIndex: number, character: Preset) => {
    const k = `${job.id}:${outputIndex}:look`;
    setBusyKey(k);
    try {
      const { upload } = await api<{ upload: Upload }>(`/api/jobs/${encodeURIComponent(job.id)}/promote-upload`, {
        body: { outputIndex },
      });
      const looksRes = await api<CharacterLooksResponse>(
        `/api/presets/${encodeURIComponent(character.id)}/looks`,
      );
      let targetDraft = (looksRes.looks ?? []).find((l) => l.state === "draft" && l.assets.length < 9) ?? null;
      if (!targetDraft) {
        const baseLocked =
          (looksRes.looks ?? []).find((l) => l.state === "locked" && l.is_default) ??
          (looksRes.looks ?? []).find((l) => l.state === "locked") ??
          null;
        const forkName = baseLocked
          ? `${baseLocked.display_name} (Edit)`.slice(0, 78)
          : "Studio Look";
        const created = await api<{ look: LookDto }>(
          `/api/presets/${encodeURIComponent(character.id)}/looks`,
          {
            body: {
              name: forkName,
              ...(baseLocked && baseLocked.assets.length < 9 ? { fromLookRevisionId: baseLocked.id } : {}),
            },
          },
        );
        targetDraft = created.look;
      }
      const existingDrafts = assetDraftsFromLook(targetDraft).filter((d) => d.source !== "missing");
      const nextDrafts = [
        ...existingDrafts,
        {
          uid: nextAssetUid(),
          source: "upload" as const,
          uploadId: upload.id,
          displayName: upload.name,
          viewKind: "other" as const,
          name: upload.name,
        },
      ];
      await api(`/api/character-looks/${encodeURIComponent(targetDraft.id)}`, {
        method: "PATCH",
        body: { orderedUploadIds: serializeOrderedUploadIds(nextDrafts) },
      });
      studio.toast(`Added variation #${outputIndex + 1} to ${character.name} (${targetDraft.display_name})`);
    } catch (e) {
      studio.toast((e as Error).message, "error");
    } finally {
      setBusyKey(null);
    }
  };

  if (!jobs.length) {
    return (
      <div className="card">
        <Empty icon={<Image />} title="No keyframes yet">
          Generate storyboard frames, restyle shots in-context, or build 3-view character turnaround sheets on the left,
          then send any variation straight into Video Studio or Character Looks with one click.
        </Empty>
      </div>
    );
  }

  return (
    <div className="takes">
      {jobs.map((job) => {
        const live = isActive(job);
        const imgs = job.outputs.filter((o) => o.kind === "image");
        const rawIdx = selectedIdxByJob[job.id] ?? 0;
        const selectedIdx = imgs.length > 0 ? Math.min(rawIdx, imgs.length - 1) : 0;
        const activeImg = imgs[selectedIdx] ?? imgs[0];
        return (
          <article key={job.id} className="take" data-job={job.id}>
            <div className="take-media landscape" onClick={() => studio.openTake(job.id)}>
              {activeImg ? (
                <img
                  src={activeImg.url}
                  alt={job.label ?? ""}
                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                  loading="lazy"
                />
              ) : (
                <div className="placeholder">
                  {job.status === "failed" ? <Ban /> : <LoaderCircle className={live ? "spin" : ""} />}
                  <span>{STATUS[job.status]?.label ?? job.status}</span>
                  {live && <div className="render-progress" />}
                </div>
              )}
              <div className="take-badges">
                <StatusBadge job={job} />
                {job.params?.sheetPreset === "edit" && <span className="badge outline">Edit</span>}
                {imgs.length > 1 && (
                  <span className="badge num">
                    #{selectedIdx + 1}/{imgs.length}
                  </span>
                )}
              </div>
            </div>
            <div className="take-body">
              {imgs.length > 1 && (
                <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                  {imgs.map((im, idx) => {
                    const isSel = idx === selectedIdx;
                    return (
                      <button
                        key={im.path || idx}
                        type="button"
                        onClick={() => setSelectedIdxByJob((prev) => ({ ...prev, [job.id]: idx }))}
                        title={`Select variation #${idx + 1}`}
                        style={{
                          padding: 0,
                          width: 38,
                          height: 26,
                          borderRadius: 6,
                          overflow: "hidden",
                          cursor: "pointer",
                          border: isSel ? "2px solid var(--accent)" : "1px solid var(--border)",
                          opacity: isSel ? 1 : 0.72,
                          background: "var(--bg-inset)",
                          position: "relative",
                        }}
                      >
                        <img
                          src={im.url}
                          alt={`Variation ${idx + 1}`}
                          style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                        />
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="take-title clamp-2">{job.label ?? job.id}</div>
              <div className="take-meta num">
                <span>
                  {job.params?.model ?? job.provider} · {job.params?.aspect ?? "16:9"} · {ago(job.created_at)}
                </span>
                <span>{usd(job.actual_usd ?? job.estimate_usd, 4)}</span>
              </div>
              {job.error && <div className="field-error clamp-2">{job.error}</div>}
              {imgs.length > 0 && (
                <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={<ArrowRight />}
                    loading={busyKey === `${job.id}:${selectedIdx}:video:first`}
                    onClick={() => void promoteAndSend(job, selectedIdx, "first")}
                  >
                    Start Frame
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={busyKey === `${job.id}:${selectedIdx}:video:last`}
                    onClick={() => void promoteAndSend(job, selectedIdx, "last")}
                    tip="Use as End Frame in Video Studio"
                  >
                    End Frame
                  </Button>
                  {onEditFrame && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Wand2 />}
                      loading={busyKey === `${job.id}:${selectedIdx}:edit`}
                      onClick={() => void promoteAndEdit(job, selectedIdx)}
                      tip="Restyle or edit this frame in-context"
                    >
                      Edit Frame
                    </Button>
                  )}
                  {activeCharacters.length > 0 && (
                    <Popover
                      align="right"
                      up
                      trigger={(_, toggle) => (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<UserPlus />}
                          loading={busyKey === `${job.id}:${selectedIdx}:look`}
                          onClick={toggle}
                          tip="Append selected frame to a Character draft look"
                        >
                          + Look
                        </Button>
                      )}
                    >
                      {(close) => (
                        <>
                          {activeCharacters.map((c) => (
                            <button
                              key={c.id}
                              className="menu-item"
                              onClick={() => {
                                close();
                                void promoteToCharacterLook(job, selectedIdx, c);
                              }}
                            >
                              {c.name}
                            </button>
                          ))}
                        </>
                      )}
                    </Popover>
                  )}
                  {draftElements.length > 0 && (
                    <Popover
                      align="right"
                      up
                      trigger={(_, toggle) => (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<FolderPlus />}
                          loading={busyKey === `${job.id}:${selectedIdx}:el`}
                          onClick={toggle}
                          tip="Add to draft @Element"
                        >
                          + @Element
                        </Button>
                      )}
                    >
                      {(close) => (
                        <>
                          {draftElements.map((d) => (
                            <button
                              key={d.revId}
                              className="menu-item"
                              onClick={() => {
                                close();
                                void promoteToElement(job, selectedIdx, d.revId);
                              }}
                            >
                              {d.label}
                            </button>
                          ))}
                        </>
                      )}
                    </Popover>
                  )}
                  {activeImg && (
                    <a className="btn ghost icon sm" href={activeImg.url} download={activeImg.name} title="Download">
                      <Download size={14} />
                    </a>
                  )}
                </div>
              )}
              {live && (job.status === "queued" || job.status === "waiting") && (
                <div className="take-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      await api(`/api/jobs/${job.id}/cancel`, { body: {} });
                      onRefresh();
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
