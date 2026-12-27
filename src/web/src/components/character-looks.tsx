import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Archive, ArrowDown, ArrowUp, CircleAlert, CircleCheck, Ellipsis, GitFork, ImageOff, ImagePlus, Lock, Plus, RefreshCw, Star, TriangleAlert, X } from "lucide-react";
import { ApiError, api, usePoll, type CharacterLook, type CharacterLookAsset, type CharacterLooksResponse, type Preset, type VoiceSettingsByModel } from "../lib/api";
import { ago, bytes } from "../lib/format";
import { Button, Dialog, Empty, Field, Popover, Skeleton, Switch, useStudio } from "./ui";
import { DropTile } from "./media";
import { VoicePicker } from "./pickers";
import { LookVoiceSection } from "./look-voice";
import {
  CONTINUITY_NOTES_MAX,
  LOOK_NAME_MAX,
  LOOK_VIEW_KINDS,
  VIEW_KIND_LABELS,
  asViewKind,
  assetDraftsFromLook,
  assetsDirty,
  buildCharacterVoiceSettings,
  buildVoiceConfig,
  characterVoiceSettingsDirty,
  checkContinuityNotesInput,
  checkLookNameInput,
  checkVisualLookInput,
  codePoints,
  moveAsset,
  nextAssetUid,
  normalizeNotes,
  pendingMissingEntries,
  serializeOrderedUploadIds,
  stableJson,
  voiceConfigDirty,
  VISUAL_LOOK_MAX,
  type LookAssetDraft,
  type LookViewKind,
} from "../lib/looks";
import { NextStepHint } from "./next-step-hint";
import { defaultLookNextStep, imageActionNextStep, lockLookNextStep } from "../lib/characters-next-step";
import "../looks.css";

// Versioned character looks (higgsfield build spec §3.2, task I06b): the character-detail look
// workflow — revision rail, draft editing (name/continuity/visual style/voice), ordered
// reference images with explicit add/remove/reorder, per-image validation findings, explicit
// Lock, fork-from-locked, default and archive decisions. No provider calls happen here.

const LOOK_STATE_LABEL: Record<CharacterLook["state"], string> = { draft: "Draft", locked: "Locked", archived: "Archived" };

function LookStateBadge({ state }: { state: CharacterLook["state"] }) {
  return <span className={`badge ${state === "locked" ? "success" : state === "draft" ? "warning" : ""}`}>{LOOK_STATE_LABEL[state]}</span>;
}

function lookError(e: unknown): { message: string; code?: string; status?: number } {
  if (e instanceof ApiError) return { message: e.message, code: e.code, status: e.status };
  return { message: e instanceof Error ? e.message : String(e) };
}

const suggestForkName = (look: CharacterLook): string => {
  const suffix = " — new draft";
  const base = [...look.display_name.replace(/\s*·\s*new draft\s*$/i, "")].slice(0, LOOK_NAME_MAX - [...suffix].length).join("");
  return base + suffix;
};

// ---------------------------------------------------------------- dialogs

function LookNameDialog({
  open,
  onClose,
  title,
  description,
  initial,
  confirmLabel,
  busy,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  initial: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(initial);
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) setName(initial);
  }, [open, initial]); // eslint-disable-line react-hooks/exhaustive-deps
  const check = checkLookNameInput(name);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          {!check.ok && (
            <NextStepHint
              id={hintId}
              step={{ reason: check.message || "Enter a look name.", action: { id: "name", label: "Fix: look name" } }}
              onAction={() => inputRef.current?.focus()}
            />
          )}
          <Button variant="primary" loading={busy} disabled={!check.ok} aria-describedby={!check.ok ? hintId : undefined} onClick={() => void onConfirm(name.trim())}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <Field label="Look name" optional={false} error={check.message} aside={<span className="xs faint num">{codePoints(name)}/{LOOK_NAME_MAX}</span>}>
        <input ref={inputRef} className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} aria-label="Look name" />
      </Field>
    </Dialog>
  );
}

/** Archiving the default look requires an explicit decision: a locked replacement, or clear the default. */
function ArchiveDefaultDialog({
  look,
  replacements,
  busy,
  onClose,
  onConfirm,
}: {
  look: CharacterLook;
  replacements: CharacterLook[];
  busy?: boolean;
  onClose: () => void;
  onConfirm: (newDefaultLookRevisionId: string | null) => void;
}) {
  const [choice, setChoice] = useState<string>("");
  const hintId = useId();
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Archive “${look.display_name}”?`}
      description="It is this character's default look. Choose what happens to the default — another look is never selected silently."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          {!choice && (
            <NextStepHint
              id={hintId}
              step={{ reason: "Choose what happens to the default before archiving.", action: { id: "choice", label: "Choose a default" } }}
              onAction={() => document.querySelector<HTMLInputElement>('input[name="default-choice"]')?.focus()}
            />
          )}
          <Button variant="danger" loading={busy} disabled={!choice} aria-describedby={!choice ? hintId : undefined} onClick={() => onConfirm(choice === "__clear__" ? null : choice)}>
            Archive look
          </Button>
        </>
      }
    >
      <div className="stack sm" role="radiogroup" aria-label="Default look decision">
        <label className="file-row" style={{ cursor: "pointer" }}>
          <input type="radio" name="default-choice" checked={choice === "__clear__"} onChange={() => setChoice("__clear__")} />
          <span className="grow">
            <span className="small strong">Clear the default (no default look)</span>
            <span className="xs faint" style={{ display: "block" }}>New forms will ask you to select a look until a default is set.</span>
          </span>
        </label>
        {replacements.map((r) => (
          <label key={r.id} className="file-row" style={{ cursor: "pointer" }}>
            <input type="radio" name="default-choice" checked={choice === r.id} onChange={() => setChoice(r.id)} />
            <span className="grow">
              <span className="small strong">{r.display_name} <span className="xs faint">rev {r.revision}</span></span>
              <span className="xs faint" style={{ display: "block" }}>Becomes the default for future forms</span>
            </span>
          </label>
        ))}
        {!replacements.length && <span className="xs faint">No other locked look is available — clearing is the only choice.</span>}
      </div>
      <p className="xs faint" style={{ marginTop: 10 }}>Archiving hides the look from new selections; its bytes, slots and history are preserved.</p>
    </Dialog>
  );
}

// ---------------------------------------------------------------- findings

function LookFindings({ look }: { look: CharacterLook }) {
  const v = look.validation;
  return (
    <div className="stack sm">
      <div className="row wrap" style={{ gap: 8 }}>
        <span className={`badge ${v.lockable ? "success" : "danger"}`}>
          {v.lockable ? <CircleCheck /> : <CircleAlert />}
          {v.lockable ? "Lockable" : `${v.lockBlockers.length} blocker${v.lockBlockers.length === 1 ? "" : "s"}`}
        </span>
        <span className="badge outline num">{v.presentImageCount}/{v.imageCount} references present</span>
        <span className="xs faint">Checked {v.checkedAt ? ago(v.checkedAt) : "—"}</span>
      </div>
      <div className="look-findings">
        {v.errors.map((f, i) => (
          <div className="look-finding error" key={`e${i}`}>
            <CircleAlert />
            {f.ordinal != null && <span className="ord">#{f.ordinal}</span>}
            <span>{f.message}</span>
          </div>
        ))}
        {v.warnings.map((f, i) => (
          <div className="look-finding warning" key={`w${i}`}>
            <TriangleAlert />
            {f.ordinal != null && <span className="ord">#{f.ordinal}</span>}
            <span><span className="strong">Studio guidance · </span>{f.message}</span>
          </div>
        ))}
        {!v.errors.length && !v.warnings.length && (
          <span className="xs faint">No validation findings. Validation checks local files only — it is not an identity score.</span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- asset rows

function AssetRow({
  draft,
  ordinal,
  editable,
  disabled,
  busy,
  health,
  onName,
  onViewKind,
  onMove,
  onRemove,
  canUp,
  canDown,
}: {
  draft: LookAssetDraft;
  ordinal: number;
  editable: boolean;
  disabled?: boolean;
  busy?: boolean;
  health: CharacterLook["validation"]["images"][number] | undefined;
  onName?: (v: string) => void;
  onViewKind?: (v: LookViewKind | null) => void;
  onMove?: (delta: -1 | 1) => void;
  onRemove?: () => void;
  canUp?: boolean;
  canDown?: boolean;
}) {
  const issue = draft.source === "missing" ? draft.issue : health && health.errors.length ? health.errors[0].message : null;
  const warn = health && health.warnings.length ? health.warnings[0].message : null;
  return (
    <div className={`asset-row ${draft.source === "missing" ? "missing" : ""}`}>
      <div className="media">
        {draft.source === "asset" && draft.url ? (
          <img src={draft.url} alt={draft.displayName} />
        ) : draft.source === "upload" ? (
          <ImagePlus size={18} />
        ) : (
          <ImageOff size={18} />
        )}
        <span className="asset-ord">{ordinal}</span>
      </div>
      <div className="meta">
        {editable ? (
          <input
            className="input asset-name-input"
            value={draft.displayName}
            aria-label={`Reference ${ordinal} display name`}
            disabled={disabled || draft.source === "missing"}
            onChange={(e) => onName?.(e.target.value)}
          />
        ) : (
          <span className="small strong truncate">{draft.displayName}</span>
        )}
        <div className="facts">
          {draft.source === "asset" && <span className="mono" title={draft.assetSha256}>sha {draft.assetSha256.slice(0, 12)}…</span>}
          {draft.source === "upload" && <span>uploaded · {draft.name}</span>}
          {draft.source === "missing" && (
            <span className="mono truncate" title={draft.legacySourcePath}>{draft.legacySourcePath}</span>
          )}
          {health?.width != null && health?.height != null && <span className="num">{health.width}×{health.height}</span>}
          {health?.bytes != null && <span>{bytes(health.bytes)}</span>}
          {draft.source !== "upload" && health && <span>{health.decodable ? "decoded" : "not decodable"}</span>}
          {health?.aspect != null && <span className="num">aspect {health.aspect.toFixed(2)}</span>}
          {editable ? (
            <select
              className="select asset-kind-select"
              value={draft.source === "missing" ? "" : (draft.viewKind ?? "")}
              aria-label={`Reference ${ordinal} view kind`}
              disabled={disabled || draft.source === "missing"}
              onChange={(e) => onViewKind?.(e.target.value ? asViewKind(e.target.value) : null)}
            >
              <option value="">View kind…</option>
              {LOOK_VIEW_KINDS.map((k) => (
                <option key={k} value={k}>{VIEW_KIND_LABELS[k]}</option>
              ))}
            </select>
          ) : (
            draft.source !== "missing" && draft.viewKind && <span>{VIEW_KIND_LABELS[draft.viewKind]}</span>
          )}
        </div>
        {issue && (
          <span className="asset-issue">
            <CircleAlert /> {issue}
          </span>
        )}
        {!issue && warn && (
          <span className="asset-issue" style={{ color: "var(--warning)" }}>
            <TriangleAlert /> {warn}
          </span>
        )}
      </div>
      {editable && (
        <>
        <div className="acts">
          <Button size="sm" variant="ghost" icon={<ArrowUp />} tip={canUp ? `Move reference ${ordinal} up` : "Already first"} aria-label={canUp ? `Move reference ${ordinal} up` : `Reference ${ordinal}: already first`} disabled={!!busy || !!disabled || !canUp} onClick={() => onMove?.(-1)} />
          <Button size="sm" variant="ghost" icon={<ArrowDown />} tip={canDown ? `Move reference ${ordinal} down` : "Already last"} aria-label={canDown ? `Move reference ${ordinal} down` : `Reference ${ordinal}: already last`} disabled={!!busy || !!disabled || !canDown} onClick={() => onMove?.(1)} />
          <Button size="sm" variant="ghost" icon={<X />} tip={`Remove reference ${ordinal}`} aria-label={`Remove reference ${ordinal}`} disabled={!!busy || !!disabled} onClick={() => onRemove?.()} />
        </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- look detail

export function LookDetail({
  character,
  look,
  looks,
  readOnly,
  characterSettingsByModel,
  onChanged,
  onSelectLook,
}: {
  character: Preset;
  look: CharacterLook;
  looks: CharacterLook[];
  readOnly: boolean;
  /** Character-level voice defaults (fresh from the panel) — the inheritance basis for this look. */
  characterSettingsByModel: VoiceSettingsByModel;
  onChanged: () => void;
  onSelectLook: (id: string) => void;
}) {
  const { toast, confirm } = useStudio();
  const hintId = useId();
  const detailRef = useRef<HTMLElement>(null);
  const editable = !readOnly && look.state === "draft";

  const [name, setName] = useState(look.display_name);
  const [notes, setNotes] = useState(look.continuity_notes);
  const [visual, setVisual] = useState(look.visual_look ?? "");
  const [assets, setAssets] = useState<LookAssetDraft[]>(() => assetDraftsFromLook(look));
  const [voiceId, setVoiceId] = useState<string | null>(look.voice.config?.voiceId ?? null);
  const [sbm, setSbm] = useState<VoiceSettingsByModel>(() => ({ ...(look.voice.config?.settingsByModel ?? {}) }));
  const [voiceProblem, setVoiceProblem] = useState<string | null>(null);
  const [voiceEditorVersion, setVoiceEditorVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmMissing, setConfirmMissing] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);
  const [archiveDefaultOpen, setArchiveDefaultOpen] = useState(false);

  const nameCheck = checkLookNameInput(name);
  const notesCheck = checkContinuityNotesInput(notes);
  const visualCheck = checkVisualLookInput(visual);
  const assetsChanged = assetsDirty(assets, look);
  const voiceChanged = voiceConfigDirty(voiceId, sbm, look);
  const fieldsChanged =
    name.trim() !== look.display_name.trim() ||
    normalizeNotes(notes) !== normalizeNotes(look.continuity_notes) ||
    visual.trim() !== (look.visual_look ?? "").trim();
  const dirty = editable && (fieldsChanged || assetsChanged || voiceChanged);
  const storedMissing = look.assets.filter((a: CharacterLookAsset) => a.missing);

  const resetForm = (saved: CharacterLook = look) => {
    setName(saved.display_name);
    setNotes(saved.continuity_notes);
    setVisual(saved.visual_look ?? "");
    setAssets(assetDraftsFromLook(saved));
    setVoiceId(saved.voice.config?.voiceId ?? null);
    setSbm({ ...(saved.voice.config?.settingsByModel ?? {}) });
    setVoiceProblem(null);
    setVoiceEditorVersion((v) => v + 1);
  };

  // Server data (fresh after every action/refresh) resyncs the form only while it is clean,
  // so a background refresh never overwrites unsaved draft edits.
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!dirtyRef.current) resetForm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [look.id, look.updated_at, look.state]);

  const healthFor = (d: LookAssetDraft) =>
    d.source === "asset" ? look.validation.images.find((im) => im.assetSha256 === d.assetSha256) : undefined;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      const err = lookError(e);
      toast(err.message, "error");
      if (err.status === 403 || err.code === "LOOK_LOCKED" || err.code === "VALIDATION_FAILED") onChanged();
    } finally {
      setBusy(null);
    }
  };

  const doSave = () =>
    run("save", async () => {
      const body: Record<string, unknown> = {
        name: name.trim(),
        continuityNotes: normalizeNotes(notes),
        visualLook: visual.trim() || null,
        voiceConfig: buildVoiceConfig(voiceId, sbm),
      };
      // orderedUploadIds is sent only when the reference list itself changed, so name/notes-only
      // edits keep unrecoverable missing legacy entries in place at their ordinal.
      if (assetsChanged) body.orderedUploadIds = serializeOrderedUploadIds(assets);
      const r = await api<{ look: CharacterLook }>(`/api/character-looks/${look.id}`, { method: "PATCH", body });
      resetForm(r.look);
      toast(`Saved “${r.look.display_name}”`);
      onChanged();
    });

  const trySave = () => {
    if (assetsChanged && storedMissing.length) {
      setConfirmMissing(true);
      return;
    }
    void doSave();
  };

  const validate = () =>
    run("validate", async () => {
      const r = await api<{ validation: CharacterLook["validation"] }>(`/api/character-looks/${look.id}/validate`, { body: {} });
      const v = r.validation;
      toast(v.ok ? `Validated · ${v.presentImageCount}/${v.imageCount} references present` : `Validation found ${v.errors.length} issue${v.errors.length === 1 ? "" : "s"}`, v.ok ? "success" : "error");
      onChanged();
    });

  const lock = async () => {
    if (dirty) {
      toast("Save or discard your draft changes before locking.", "error");
      return;
    }
    const ok = await confirm({
      title: `Lock “${look.display_name}”?`,
      body:
        "Locking verifies every reference file, then freezes the images, their order and this look's settings. A locked revision can never be edited — you can create a new draft from it later. Locking records the input bytes; it does not guarantee how generated takes turn out.",
      confirm: "Lock look",
    });
    if (!ok) return;
    await run("lock", async () => {
      await api(`/api/character-looks/${look.id}/lock`, { body: {} });
      toast(`“${look.display_name}” is locked`);
      onChanged();
    });
  };

  const fork = (forkName: string) =>
    run("fork", async () => {
      const r = await api<{ look: CharacterLook }>(`/api/presets/${look.character_id}/looks`, { body: { name: forkName, fromLookRevisionId: look.id } });
      setForkOpen(false);
      onSelectLook(r.look.id);
      toast(`Draft “${r.look.display_name}” created from rev ${look.revision}`);
      onChanged();
    });

  const makeDefault = () =>
    run("default", async () => {
      await api(`/api/presets/${look.character_id}/default-look`, { body: { lookRevisionId: look.id } });
      toast(`“${look.display_name}” is the default for future forms`);
      onChanged();
    });

  const archiveLook = (decision: { newDefaultLookRevisionId?: string | null } | null) =>
    run("archive", async () => {
      await api(`/api/character-looks/${look.id}/archive`, { body: decision ?? {} });
      setArchiveDefaultOpen(false);
      toast("Look archived — bytes, slots and history are preserved");
      onChanged();
    });

  const archive = async () => {
    if (look.is_default) {
      setArchiveDefaultOpen(true);
      return;
    }
    const ok = await confirm({
      title: `Archive “${look.display_name}”?`,
      body: "It disappears from new selections. Takes, slots and provenance that already use it stay reviewable.",
      confirm: "Archive look",
      danger: true,
    });
    if (ok) await archiveLook(null);
  };

  const replacementLooks = looks.filter((l) => l.id !== look.id && l.state === "locked");
  const canSave = nameCheck.ok && notesCheck.ok && visualCheck.ok && !voiceProblem;
  const dropping = pendingMissingEntries(assets);
  const lockStep = lockLookNextStep({ dirty, lockable: look.validation.lockable,
    firstError: look.validation.lockBlockers[0] ?? look.validation.errors[0]?.message });
  const defaultStep = defaultLookNextStep(look.state);
  const addStep = imageActionNextStep({ full: assets.length >= 9 });
  const focusArea = (id: string) => {
    const selector = id === "save" ? ".dirty-bar" : id === "lock" ? "[data-lock]" : ".asset-list, .panel-section";
    detailRef.current?.querySelector<HTMLElement>(selector)?.scrollIntoView({ block: "center" });
  };

  return (
    <section ref={detailRef} className="card" aria-label={`Look ${look.display_name}`}>
      <div className="card-head look-detail-head">
        <div className="row wrap">
          <LookStateBadge state={look.state} />
          {look.is_default && (
            <span className="badge solid"><Star size={11} fill="currentColor" /> Default</span>
          )}
          <span className="xs faint num">rev {look.revision} · {look.look_key}</span>
          {look.locked_at && <span className="xs faint">locked {ago(look.locked_at)}</span>}
        </div>
        <div className="row wrap">
          {editable && (
            <>
              <Button size="sm" variant="ghost" icon={<RefreshCw />} loading={busy === "validate"} onClick={validate}>Validate</Button>
              <Button data-lock size="sm" variant="primary" icon={<Lock />} loading={busy === "lock"} disabled={busy !== null || !!lockStep} aria-describedby={lockStep ? `${hintId}-lock` : undefined} onClick={lock}>Lock</Button>
            </>
          )}
          {editable && <NextStepHint id={`${hintId}-lock`} step={lockStep} onAction={focusArea} />}
          {editable && <><Button size="sm" variant="ghost" disabled aria-describedby={`${hintId}-default`}>Set default</Button>
            <NextStepHint id={`${hintId}-default`} step={defaultStep} onAction={focusArea} /></>}
          {look.state === "locked" && !readOnly && (
            <>
              <Button size="sm" variant="primary" icon={<GitFork />} onClick={() => setForkOpen(true)}>Create draft from this look</Button>
              <Button size="sm" variant="ghost" loading={busy === "default"} disabled={look.is_default || !!defaultStep} aria-describedby={defaultStep ? `${hintId}-default` : undefined} onClick={makeDefault}>
                {look.is_default ? "Default" : "Set default"}
              </Button>
              <NextStepHint id={`${hintId}-default`} step={defaultStep} />
            </>
          )}
          {look.state !== "archived" && !readOnly && (
            <Button size="sm" variant="ghost" icon={<Archive />} loading={busy === "archive"} onClick={archive}>Archive</Button>
          )}
        </div>
      </div>
      <div className="card-body stack lg">
        {look.state === "locked" && (
          <div className="notice info">
            <Lock />
            <div className="grow small">
              <strong>Locked — read-only.</strong> The reference bytes, order and settings are frozen. Create a draft from this look to change anything; history is never rewritten.
            </div>
          </div>
        )}
        {look.state === "archived" && (
          <div className="notice">
            <Archive />
            <div className="grow small"><strong>Archived.</strong> Hidden from new selections; its bytes and history are preserved for review.</div>
          </div>
        )}

        <div className="grid cols-2" style={{ alignItems: "start" }}>
          <div className="panel-section">
            <div className="panel-title">
              <span>Reference images</span>
              <span className="xs faint num" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
                {assets.length}/9 {storedMissing.length ? `· ${storedMissing.length} missing` : ""}
              </span>
            </div>
            {assets.length ? (
              <div className="asset-list">
                {assets.map((d, i) => (
                  <AssetRow
                    key={d.uid}
                    draft={d}
                    ordinal={editable ? i + 1 : (look.assets[i]?.ordinal ?? i + 1)}
                    editable={editable}
                    busy={busy !== null}
                    health={healthFor(d)}
                    onName={(v) => setAssets((xs) => xs.map((x) => (x.uid === d.uid && x.source !== "missing" ? { ...x, displayName: v } : x)))}
                    onViewKind={(v) => setAssets((xs) => xs.map((x) => (x.uid === d.uid && x.source !== "missing" ? { ...x, viewKind: v } : x)))}
                    onMove={(delta) => setAssets((xs) => moveAsset(xs, i, delta))}
                    onRemove={() => setAssets((xs) => xs.filter((x) => x.uid !== d.uid))}
                    canUp={i > 0}
                    canDown={i < assets.length - 1}
                  />
                ))}
              </div>
            ) : (
              <Empty icon={<ImagePlus />} title="No references yet">Add 1–9 images (3–5 recommended) to this draft, then validate and lock.</Empty>
            )}
            {editable && (
              <DropTile
                square={false}
                disabled={busy !== null || !!addStep}
                describedBy={addStep ? `${hintId}-add` : undefined}
                compact
                accept="image/png,image/jpeg,image/webp"
                multiple
                icon={<ImagePlus />}
                title={assets.length < 9 ? "Add reference images" : "Look is full (9/9)"}
                hint="PNG, JPG or WEBP · order is the prompt's reference order"
                onFiles={(us) => {
                  const room = Math.max(0, 9 - assets.length);
                  if (us.length > room) toast(`Added ${room} of ${us.length} — a look holds at most 9 images.`, "error");
                  setAssets((xs) => [
                    ...xs,
                    ...us.slice(0, Math.max(0, 9 - xs.length)).map((u) => ({ uid: nextAssetUid(), source: "upload" as const, uploadId: u.id, name: u.name, displayName: u.name, viewKind: null as LookViewKind | null })),
                  ]);
                }}
              />
            )}
            {editable && <NextStepHint id={`${hintId}-add`} step={addStep} onAction={focusArea} />}
            <span className="xs faint">Missing legacy entries keep their ordinal until you explicitly remove or replace them — they are never dropped silently.</span>
          </div>

          <div className="stack">
            <Field
              label="Look name"
              error={editable ? nameCheck.message : undefined}
              aside={<span className="xs faint num">{codePoints(name)}/{LOOK_NAME_MAX}</span>}
            >
              <input className="input" value={name} aria-label="Look name" disabled={!editable} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field
              label="Continuity notes"
              optional
              hint="Frozen with the look and added to prompts using it."
              error={editable ? notesCheck.message : undefined}
              aside={<span className="xs faint num">{codePoints(normalizeNotes(notes))}/{CONTINUITY_NOTES_MAX}</span>}
            >
              <textarea className="textarea" style={{ minHeight: 72 }} value={notes} aria-label="Continuity notes" disabled={!editable} onChange={(e) => setNotes(e.target.value)} placeholder="Grey suit, red tie; keeps notes in left hand." />
            </Field>
            <Field
              label="Visual style"
              optional
              hint="How the look should be rendered; replaces the template's default style text."
              error={editable ? visualCheck.message : undefined}
              aside={<span className="xs faint num">{codePoints(visual)}/{VISUAL_LOOK_MAX}</span>}
            >
              <input className="input" value={visual} aria-label="Visual style" disabled={!editable} onChange={(e) => setVisual(e.target.value)} placeholder="Preserve the medium, texture and color style of the references." />
            </Field>
            <LookVoiceSection
              key={voiceEditorVersion}
              voiceId={voiceId}
              onVoiceId={setVoiceId}
              settingsByModel={sbm}
              onSettings={setSbm}
              disabled={!editable}
              characterVoiceId={look.voice.character_voice_id}
              characterVoiceName={character.voice_name ?? character.voice_id}
              characterSettings={characterSettingsByModel}
              onProblem={setVoiceProblem}
            />
          </div>
        </div>

        <div className="panel-section">
          <div className="panel-title"><span>Validation · local files only</span></div>
          <LookFindings look={look} />
        </div>
      </div>

      {dirty && (
        <div className="card-foot dirty-bar">
          <span className="small strong">Unsaved draft changes</span>
          {assetsChanged && dropping.length > 0 && (
            <span className="xs" style={{ color: "var(--warning)" }}>Saving removes {dropping.length} missing reference{dropping.length === 1 ? "" : "s"}</span>
          )}
          {voiceProblem && <span className="xs field-error">{voiceProblem}</span>}
          <span className="grow" />
          <Button variant="ghost" disabled={busy !== null} onClick={() => resetForm()}>Discard</Button>
          <Button variant="primary" loading={busy === "save"} disabled={!canSave || busy !== null} onClick={trySave}>Save look</Button>
        </div>
      )}

      <Dialog
        open={confirmMissing}
        onClose={() => setConfirmMissing(false)}
        title="Remove missing references?"
        description="The saved order cannot include missing legacy files — they have no copied bytes."
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmMissing(false)}>Cancel</Button>
            <Button
              variant="primary"
              loading={busy === "save"}
              onClick={() => {
                setConfirmMissing(false);
                void doSave();
              }}
            >
              Remove {dropping.length} missing &amp; save
            </Button>
          </>
        }
      >
        <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>
          {dropping.map((a) => (
            <li key={a.uid}>
              {a.displayName} {a.legacySourcePath ? <span className="xs faint mono">({a.legacySourcePath})</span> : null}
            </li>
          ))}
        </ul>
        <p className="xs faint" style={{ marginTop: 10 }}>This is the explicit removal the look API requires; every other reference keeps its new position.</p>
      </Dialog>

      <LookNameDialog
        open={forkOpen}
        onClose={() => setForkOpen(false)}
        title="Create draft from this look"
        description={`A new draft revision (${look.revision + 1}) copies these references and settings. “${look.display_name}” stays locked and unchanged.`}
        initial={suggestForkName(look)}
        confirmLabel="Create draft"
        busy={busy === "fork"}
        onConfirm={fork}
      />

      {archiveDefaultOpen && (
        <ArchiveDefaultDialog
          look={look}
          replacements={replacementLooks}
          busy={busy === "archive"}
          onClose={() => setArchiveDefaultOpen(false)}
          onConfirm={(id) => void archiveLook({ newDefaultLookRevisionId: id })}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------- panel

export function CharacterLooksPanel({ character, onCharacterChange }: { character: Preset; onCharacterChange: () => void }) {
  const { toast, confirm } = useStudio();
  const readOnly = character.archived === true;
  const [includeArchived, setIncludeArchived] = useState(readOnly);
  const res = usePoll(
    () => api<CharacterLooksResponse>(`/api/presets/${character.id}/looks${includeArchived ? "?includeArchived=1" : ""}`),
    0,
    [character.id, includeArchived],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  // Character-level voice defaults (I06b2/I06c contract: PATCH /api/presets/:id
  // voice_settings_by_model). Until the backend field ships, a successful save is echoed locally
  // so inherited effective displays refresh; once GET returns the map it is authoritative.
  const [settingsEcho, setSettingsEcho] = useState<VoiceSettingsByModel | null>(null);
  const [charSettings, setCharSettings] = useState<VoiceSettingsByModel>(() => buildCharacterVoiceSettings(character.voice_settings_by_model));
  const [charVoiceEditorVersion, setCharVoiceEditorVersion] = useState(0);
  const [charProblem, setCharProblem] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const data = res.data;
  const looks = data?.looks ?? [];
  const selected =
    looks.find((l) => l.id === selectedId) ??
    looks.find((l) => l.id === data?.character.default_look_id && l.state !== "archived") ??
    looks.find((l) => l.state !== "archived") ??
    looks[0] ??
    null;

  const serverSettingsKey = stableJson(character.voice_settings_by_model);
  const charStored = useMemo(
    () => buildCharacterVoiceSettings(character.voice_settings_by_model !== undefined ? character.voice_settings_by_model : settingsEcho),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [serverSettingsKey, settingsEcho],
  );
  const settingsDirty = characterVoiceSettingsDirty(charSettings, charStored);
  const settingsDirtyRef = useRef(settingsDirty);
  settingsDirtyRef.current = settingsDirty;
  useEffect(() => {
    if (!settingsDirtyRef.current) setCharSettings(buildCharacterVoiceSettings(charStored));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [character.id, serverSettingsKey]);

  const refresh = () => {
    void res.refresh();
    onCharacterChange();
  };

  const patchVoice = async (id: string, name: string) => {
    try {
      await api(`/api/presets/${character.id}`, { method: "PATCH", body: { name: character.name, voice_id: id, voice_name: name } });
      toast("Character default voice saved");
      refresh();
    } catch (e) {
      toast(lookError(e).message, "error");
    }
  };

  // Explicit save of the character-level model settings. The payload carries only concrete
  // overrides (provider-default fields are omitted); sibling fields and unrelated models are
  // preserved. Refreshes character + look inherited displays without touching dirty look drafts
  // or the selected revision (LookDetail resyncs its form only while clean).
  const saveSettings = async () => {
    if (readOnly || charProblem) return;
    setSavingSettings(true);
    try {
      const payload = buildCharacterVoiceSettings(charSettings);
      await api(`/api/presets/${character.id}`, { method: "PATCH", body: { name: character.name, voice_settings_by_model: payload } });
      setSettingsEcho(payload);
      toast("Character voice defaults saved — future jobs inherit them");
      refresh();
    } catch (e) {
      toast(lookError(e).message, "error");
    } finally {
      setSavingSettings(false);
    }
  };

  const createLook = async (name: string) => {
    setCreating(true);
    try {
      const r = await api<{ look: CharacterLook }>(`/api/presets/${character.id}/looks`, { body: { name } });
      setNewOpen(false);
      setSelectedId(r.look.id);
      toast(`Draft “${r.look.display_name}” created`);
      refresh();
    } catch (e) {
      toast(lookError(e).message, "error");
      if (lookError(e).status === 403) refresh();
    } finally {
      setCreating(false);
    }
  };

  const firstUrl = character.ref_image_urls.find(Boolean);

  return (
    <div className="stack lg">
      <section className="card" aria-label={`${character.name} details`}>
        <div className="card-head">
          <div className="row">
            <div className="thumb" style={{ width: 44, height: 44, borderRadius: 12 }}>
              {firstUrl ? <img src={firstUrl} alt="" /> : <span className="grid" style={{ placeItems: "center", height: "100%" }}><ImagePlus size={18} className="faint" /></span>}
            </div>
            <div>
              <h3 className="card-title">
                {character.name} {readOnly && <span className="badge">Archived</span>}
              </h3>
              <div className="row" style={{ gap: 6, marginTop: 4 }}>
                {character.role && <span className="badge" style={{ textTransform: "capitalize" }}>{character.role}</span>}
                <span className="xs faint">{character.voice_name ?? character.voice_id ?? "no voice chosen"}</span>
              </div>
            </div>
          </div>
          {!readOnly && (
            <div className="row" style={{ gap: 6 }}>
              <Button size="sm" variant="primary" icon={<Plus />} onClick={() => setNewOpen(true)}>New look</Button>
              <Popover align="right" trigger={(_, toggle) => <Button size="sm" variant="ghost" icon={<Ellipsis />} tip="Character options" onClick={toggle} />}>
                {(close) => (
                  <button
                    type="button"
                    className="menu-item"
                    style={{ color: "var(--danger)" }}
                    onClick={async () => {
                      close();
                      if (
                        await confirm({
                          title: `Archive ${character.name}?`,
                          body: "Archiving removes the character from new selections. Slots, takes and history stay in the Library; nothing is deleted.",
                          confirm: "Archive",
                          danger: true,
                        })
                      ) {
                        try {
                          await api(`/api/presets/${character.id}`, { method: "DELETE" });
                          toast(`${character.name} archived`);
                          refresh();
                        } catch (e) {
                          toast(lookError(e).message, "error");
                        }
                      }
                    }}
                  >
                    <Archive /> Archive character
                  </button>
                )}
              </Popover>
            </div>
          )}
        </div>
        <div className="card-body stack lg">
          <div className="panel-section">
            <div className="panel-title"><span>Character voice defaults</span></div>
            {readOnly ? (
              <div className="basis-note">{character.voice_name ?? character.voice_id ?? "No voice chosen"}</div>
            ) : (
              <VoicePicker value={character.voice_id ?? ""} label="Choose a default voice" onChange={(id, name) => void patchVoice(id, name)} />
            )}
            <LookVoiceSection
              key={charVoiceEditorVersion}
              level="character"
              settingsByModel={charSettings}
              onSettings={setCharSettings}
              disabled={readOnly}
              onProblem={setCharProblem}
            />
            <span className="xs faint">
              Looks without their own voice or model override inherit these defaults. Changes apply to future jobs only —
              locked look bytes, history and queued voices never change. Saving here is local and generates nothing.
            </span>
            {settingsDirty && (
              <div className="row wrap" style={{ padding: "10px 12px", border: "1px solid color-mix(in srgb, var(--accent) 35%, transparent)", borderRadius: "var(--r-lg)", background: "var(--surface-2)" }}>
                {charProblem ? (
                  <span className="xs field-error">{charProblem}</span>
                ) : (
                  <span className="xs" style={{ color: "var(--warning)" }}>Unsaved character voice defaults</span>
                )}
                <span className="grow" />
                <Button size="sm" variant="ghost" disabled={savingSettings} onClick={() => { setCharSettings(buildCharacterVoiceSettings(charStored)); setCharProblem(null); setCharVoiceEditorVersion((v) => v + 1); }}>Discard</Button>
                <Button size="sm" variant="primary" loading={savingSettings} disabled={!!charProblem} onClick={() => void saveSettings()}>Save defaults</Button>
              </div>
            )}
          </div>

          <div className="panel-section">
            <div className="panel-title">
              <span>Look revisions</span>
              <span className="row" style={{ gap: 6 }}>
                <span className="xs faint">Show archived</span>
                <Switch on={includeArchived} onChange={setIncludeArchived} label="Show archived looks" />
              </span>
            </div>
            {res.loading && !data ? (
              <Skeleton h={40} />
            ) : looks.length ? (
              <div className="look-rail" role="tablist" aria-label="Look revisions">
                {looks.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    role="tab"
                    aria-selected={selected?.id === l.id}
                    className={`look-item ${selected?.id === l.id ? "on" : ""}`}
                    onClick={() => setSelectedId(l.id)}
                  >
                    <LookStateBadge state={l.state} />
                    <span className="name">
                      <span className="small strong truncate" style={{ display: "block" }}>{l.display_name}</span>
                      <span className="xs faint truncate" style={{ display: "block" }}>
                        {l.assets.length} ref{l.assets.length === 1 ? "" : "s"} · {l.is_default ? "default" : `rev ${l.revision}`}
                      </span>
                    </span>
                    {l.is_default && <Star size={13} fill="currentColor" style={{ color: "var(--accent-text)", flex: "none" }} />}
                  </button>
                ))}
              </div>
            ) : (
              <span className="xs faint">No look revisions yet — create the first draft.</span>
            )}
          </div>
        </div>
      </section>

      {res.error && <div className="notice danger"><CircleAlert /><div className="grow small">{res.error}</div></div>}

      {selected ? (
        <LookDetail
          key={selected.id}
          character={character}
          look={selected}
          looks={looks}
          readOnly={readOnly}
          characterSettingsByModel={charStored}
          onChanged={refresh}
          onSelectLook={setSelectedId}
        />
      ) : !res.loading && !readOnly ? (
        <section className="card">
          <Empty icon={<ImagePlus />} title="No looks yet" action={<Button variant="primary" icon={<Plus />} onClick={() => setNewOpen(true)}>Create the first look</Button>}>
            A look is a named, ordered reference set with continuity notes and optional voice settings. Draft, validate, then lock it.
          </Empty>
        </section>
      ) : null}

      <LookNameDialog
        open={newOpen}
        onClose={() => setNewOpen(false)}
        title="New look"
        description="A fresh draft with an empty reference set. Fork an existing revision instead to copy its images."
        initial=""
        confirmLabel="Create draft"
        busy={creating}
        onConfirm={createLook}
      />
    </div>
  );
}
