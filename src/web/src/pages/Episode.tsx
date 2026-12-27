import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown, ArrowLeft, ArrowUp, AudioLines, BookOpen, Camera, CircleAlert, Clapperboard, Ellipsis, Film, LayoutPanelLeft, ListChecks,
  Plus, Quote, RefreshCw, Sparkles, Trash2, Type, UserRoundPen,
} from "lucide-react";
import {
  ApiError, api, mainOutput, posterOutput, useEstimate, usePoll,
  type Episode, type Job, type MotionPresetCatalogEntry, type Preset, type ProviderId, type Slot, type SlotRunEstimate, type SlotState, type Upload,
} from "../lib/api";
import { chars, secs, usd } from "../lib/format";
import { navigate } from "../lib/router";
import { fetchRecentJobs } from "../lib/recent-jobs";
import { Button, Dialog, Empty, Field, Popover, Progress, Seg, Skeleton, useReady, useStudio } from "../components/ui";
import { AudioTake, DropTile, VideoTake } from "../components/media";
import { VoiceAvatar } from "../components/pickers";
import { KeyGate } from "../components/setup";
import { EpisodeExportPanel } from "../components/episode-export-panel";
import { RoughCutPanel } from "../components/rough-cut-panel";
import { BatchRun } from "../components/batch-run";
import { frozenSlotValues } from "../lib/frozen-slot-values";
import { customPriceChange } from "../lib/episode-price-review";
import { SlotPriceReview } from "../components/SlotPriceReview";
import { episodeProduceNextStep } from "../lib/episode-next-step";
import { NextStepHint } from "../components/next-step-hint";
import { CompareTakes } from "../components/CompareTakes";
import { CompareSummary } from "../components/compare-summary";
import { libraryComparable, libraryTakeSource } from "../lib/library-delivery";
import { canCompare, pruneSelection, toggleSelection } from "../lib/library-compare";
import { compareNextStep, selectionNextStep } from "../lib/library-next-step";
import { explainSlotKeep, type KeepPlan } from "../lib/slot-compare";

type CustomReviewedEstimate = SlotRunEstimate & { customVideo: (NonNullable<SlotRunEstimate["customVideo"]> & { quote?: { quoteId: string; expiresAt: number }; reviewFingerprint?: string; voiceReviewFingerprint?: string }) | null };
import { slotEditQueue } from "../lib/slot-edit-queue";
import { TemplateForm, type TemplateFormSnapshot, type TemplateGenerateOperation, type TemplateSubmitOutcome } from "../components/template-form";
import { EnginePicker } from "../components/engine-picker";
import {
  initialTemplateFormState,
  operationAdmitted,
  operationKeyFor,
  presetMeta,
  slotPatchFromTemplateState,
  slotRunSemanticKey,
  slotSaveBlocksPaid,
  slotSaveAcked,
  slotSaveIntent,
  initialSlotSaveState,
  type EpisodeSlotPatch,
  type IdempotencyLedger,
  type SlotSaveState,
  type TemplateFormSeed,
} from "../lib/template-form-state";

const STATES: SlotState[] = ["empty", "ready", "voice", "rendering", "review", "kept"];
const STATE_LABEL: Record<SlotState, string> = { empty: "Draft", ready: "Ready", voice: "Voice", rendering: "Rendering", review: "Review", kept: "Kept" };
const STATE_BADGE: Record<SlotState, string> = { empty: "", ready: "info", voice: "accent", rendering: "accent live", review: "warning", kept: "solid" };

type NotesChoice = "use_action" | "keep_record";
type TemplateRoute = "custom" | "template";


function keptPoster(s: Slot): string | undefined {
  const t = s.takes.find((x) => x.id === s.kept_job_id);
  return t ? posterOutput(t)?.url : undefined;
}

function usableSlotVoice(slot: Slot): Job | null {
  const candidates = [slot.voice_job, ...slot.takes.filter((t) => t.provider === "elevenlabs")].filter((j): j is Job => !!j);
  return candidates.find((j) => j.status !== "failed" && j.status !== "canceled") ?? null;
}

function templateSeedFor(slot: Slot, catalog: MotionPresetCatalogEntry[] | null, notesChoice: NotesChoice | null, hasTemplate: boolean): TemplateFormSeed {
  const entry = catalog?.find((c) => c.id === slot.motion_preset_id) ?? null;
  const meta = entry ? presetMeta(entry) : null;
  const voice = usableSlotVoice(slot);
  const action = notesChoice === "use_action" && !hasTemplate ? slot.notes.trim() : slot.shot_fields?.action ?? "";
  return {
    presetId: slot.motion_preset_id,
    fields: {
      action,
      setting: slot.shot_fields?.setting ?? "",
      lighting: slot.shot_fields?.lighting ?? "",
      look: slot.shot_fields?.look ?? "",
      foreground: slot.shot_fields?.foreground ?? "",
    },
    optics: slot.dop_optics ?? {},
    elementRevisionIds: slot.element_revision_ids ?? [],
    characterId: slot.preset_id,
    lookRevisionId: slot.look_revision_id,
    speaking: !!slot.script.trim(),
    script: slot.script,
    audio: voice ? { jobId: voice.id } : null,
    durationMode: slot.duration_mode,
    durationSeconds: slot.requested_duration ?? meta?.defaultDuration ?? 10,
    aspect: slot.requested_aspect,
    resolutionPolicy: slot.resolution_policy,
    targetResolution: slot.target_resolution,
    deliverySoundtrack: voice ? "voice" : "h3",
  };
}

function NotesChoicePanel({ notes, onChoose }: { notes: string; onChoose: (choice: NotesChoice) => void }) {
  return (
    <div className="card pad stack">
      <div className="row" style={{ gap: 7 }}>
        <CircleAlert size={15} style={{ color: "var(--warning)", flex: "none" }} />
        <span className="strong small">This slot already has camera notes</span>
      </div>
      <div className="small muted" style={{ whiteSpace: "pre-wrap" }}>{notes}</div>
      <div className="xs faint">
        Choose explicitly. Your notes always stay in the slot record; the template only receives the fields you pick here.
      </div>
      <div className="row wrap">
        <Button size="sm" onClick={() => onChoose("use_action")}>Use notes as the action</Button>
        <Button size="sm" variant="ghost" onClick={() => onChoose("keep_record")}>Keep notes in the slot record</Button>
      </div>
    </div>
  );
}

function WaitingVideos({ slot }: { slot: Slot }) {
  const waiting = slot.waiting_videos ?? [];
  if (!waiting.length) return null;
  return (
    <div className="card pad stack sm">
      <div className="panel-title">Queued videos</div>
      {waiting.map((w) => (
        <div key={w.job_id} className="stack" style={{ gap: 3 }}>
          <div className="row between xs">
            <span className="badge outline">{w.status}</span>
            <span className="mono faint">{w.job_id.slice(0, 10)}…</span>
          </div>
          <div className="xs muted"><span className="faint">Frozen script:</span> {w.script?.trim() || "(silent)"}</div>
          <div className="xs faint">
            {w.motion_preset ? `${w.motion_preset.id} v${w.motion_preset.version}` : "Custom shot"}
            {w.look_revision_id ? ` · look ${w.look_revision_id.slice(0, 10)}…` : ""}
            {w.voice_job_id ? ` · voice ${w.voice_job ? `${w.voice_job.status} ${w.voice_job.id.slice(0, 8)}…` : w.voice_job_id}` : ""}
          </div>
        </div>
      ))}
      <div className="xs faint">Queued jobs keep this snapshot; editing the slot cannot retarget them.</div>
    </div>
  );
}

function SlotEditor({
  slot,
  presets,
  episodeId,
  requireCitations = true,
  onChange,
  all,
  catalog,
  catalogError,
}: {
  slot: Slot;
  presets: Preset[];
  episodeId: string;
  requireCitations?: boolean;
  onChange: () => void | Promise<void>;
  all: Job[];
  catalog: MotionPresetCatalogEntry[] | null;
  catalogError: string | null;
}) {
  const ready = useReady();
  const { toast, confirm, status, connect } = useStudio();
  const editQueue = slotEditQueue(slot.id, async (patch) => {
    const result = await api<{ episode: Episode }>(`/api/slots/${slot.id}`, { method: "PATCH", body: patch });
    return result.episode.slots.find((item) => item.id === slot.id) as unknown as Record<string, unknown> | undefined;
  });
  editQueue.reconcile(slot as unknown as Record<string, unknown>);
  const currentSlot = { ...slot, ...editQueue.values } as Slot;
  const [draft, setDraft] = useState({ script: currentSlot.script, citation: currentSlot.citation, notes: currentSlot.notes });
  const [busy, setBusy] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [, setQueueVersion] = useState(0);
  const [runNotice, setRunNotice] = useState<string | null>(null);
  const hasSavedTemplate = Object.prototype.hasOwnProperty.call(editQueue.values, "motion_preset_id") ? !!currentSlot.motion_preset_id : !!slot.template;
  const [route, setRoute] = useState<TemplateRoute>(editQueue.route ?? ((hasSavedTemplate || editQueue.templateDraft) ? "template" : "custom"));
  const [notesChoice, setNotesChoice] = useState<NotesChoice | null>(editQueue.templateDraft?.notesChoice ?? null);
  const [formKey, setFormKey] = useState(0);
  const [estimateVersion, setEstimateVersion] = useState(0);
  const [attachVoice, setAttachVoice] = useState(false);
  /** Quote-only mirror of the form's assumed keep rate: feeds the matching free estimate, never persists. */
  const [assumedForEstimate, setAssumedForEstimate] = useState<number | null>(null);
  const attachVoiceFrom = useRef<string | null>(null);

  const voiceLedger = useRef<IdempotencyLedger>(null);
  const runLedger = useRef<IdempotencyLedger>(null);
  const formSnapshotRef = useRef<TemplateFormSnapshot | null>(null);
  const saveState = useRef<SlotSaveState>(initialSlotSaveState(""));
  const baselineFor = useRef<string>("");
  const [saveError, setSaveError] = useState<string | null>(null);


  // One baseline per mounted slot: the form's first emit for an existing configuration is a
  // no-op save, while a newly selected template is persisted on the next real change. A layout
  // effect runs before TemplateForm's passive onChange effect, so that first emit is recognized.
  // This is only the ACK baseline — nothing is considered saved until a PATCH succeeds.
  useLayoutEffect(() => {
    if (!catalog || baselineFor.current === slot.id) return;
    baselineFor.current = slot.id;
    const seed = templateSeedFor(currentSlot, catalog, null, hasSavedTemplate);
    const meta = catalog.find((c) => c.id === seed.presetId) ?? null;
    const patch = seed.presetId && meta ? slotPatchFromTemplateState(initialTemplateFormState(seed), presetMeta(meta), null, hasSavedTemplate) : null;
    saveState.current = initialSlotSaveState(patch ? JSON.stringify(patch) : "");
    setSaveError(editQueue.error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, slot.id]);

  // The queue is shared by every mount of this slot. Its cleanup flushes edits instead of
  // discarding the debounce; a remount sees pending/failed values and joins the same writes.
  useEffect(() => {
    let revision = editQueue.revision;
    const refreshAfterAck = (ackRevision: number) => {
      void Promise.resolve(onChange()).then(() => editQueue.refreshed(ackRevision));
    };
    const unsubscribe = editQueue.subscribe(() => {
      setQueueVersion((v) => v + 1);
      setSaving(editQueue.saving);
      setSaveError(editQueue.error);
      saveState.current = { ...saveState.current, error: editQueue.error };
      if (editQueue.revision !== revision) {
        revision = editQueue.revision;
        if (editQueue.lastAckIntent !== null) saveState.current = slotSaveAcked(saveState.current, editQueue.lastAckIntent);
        setEstimateVersion((v) => v + 1);
        refreshAfterAck(revision);
      }
    });
    setSaveError(editQueue.error);
    if (editQueue.needsRefresh) refreshAfterAck(revision);
    return () => { unsubscribe(); void editQueue.flush(); };
    // The queue and callback identify this mounted slot, not each poll refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editQueue]);

  // After a Voice/Produce action, remount the form once when the refreshed slot exposes the
  // new (possibly pending) voice take, so its inspector/price reflects the queued audio.
  useEffect(() => {
    if (!attachVoice) return;
    const id = usableSlotVoice(slot)?.id ?? null;
    if (id && id !== attachVoiceFrom.current) {
      setAttachVoice(false);
      setFormKey((k) => k + 1);
    }
  }, [attachVoice, slot]);

  const applySaveState = (next: SlotSaveState) => {
    saveState.current = next;
    setSaveError(next.error);
  };

  const scheduleSave = (patch: EpisodeSlotPatch) => editQueue.update(patch, JSON.stringify(patch));
  const flushSave = async () => {
    await editQueue.flush();
    saveState.current = { ...saveState.current, error: editQueue.error };
  };
  const retrySave = async () => {
    await editQueue.retry();
    saveState.current = { ...saveState.current, error: editQueue.error };
  };
  const persistCitation = async () => {
    await flushSave();
    if (editQueue.error) throw new Error(editQueue.error);
  };

  const onFormChange = (snapshot: TemplateFormSnapshot) => {
    formSnapshotRef.current = snapshot;
    // Quote-only assumption mirror: changes the matching free estimate's advice, nothing else.
    setAssumedForEstimate(snapshot.state.assumedKeepRate ?? null);
    const state = snapshot.state;
    if (!state.presetId) { editQueue.templateDraft = { state, notesChoice }; return; }
    const meta = catalog?.find((c) => c.id === state.presetId) ?? null;
    if (!meta) { editQueue.templateDraft = { state, notesChoice }; return; }
    const pm = presetMeta(meta);
    if ((pm.requiresCharacter && !state.lookRevisionId) || (pm.hasForeground && !state.fields.foreground.trim())) {
      editQueue.templateDraft = { state, notesChoice };
      return;
    }
    editQueue.templateDraft = null;
    const patch = slotPatchFromTemplateState(state, pm, notesChoice, hasSavedTemplate);
    // The serialized patch only becomes "saved" when its PATCH is ACKed; until then it stays
    // the pending intent, so a failed save keeps the slot visibly unsaved instead of being
    // silently treated as persisted.
    const next = slotSaveIntent(saveState.current, JSON.stringify(patch));
    if (next === saveState.current) return;
    applySaveState(next);
    scheduleSave(patch);
  };

  const chooseNotes = (choice: NotesChoice) => {
    setNotesChoice(choice);
    setFormKey((k) => k + 1);
  };

  const switchRoute = async (next: TemplateRoute) => {
    if (next === route) return;
    await flushSave();
    if (slotSaveBlocksPaid(saveState.current)) {
      toast("Save the current edits before switching modes.", "error");
      return;
    }
    if (next === "template") {
      if (!catalog) {
        toast(catalogError ?? "Camera templates are still loading.", "error");
        return;
      }
      if (slot.video_mode === "recast") {
        const ok = await confirm({
          title: "Switch this slot to References?",
          body: "Recast and a camera template can't share one slot. The source clip stays in the slot record; no inputs are discarded.",
          confirm: "Switch to References",
        });
        if (!ok) return;
        try {
          editQueue.update({ video_mode: "ref2va" });
          await flushSave();
          if (editQueue.error) throw new Error(editQueue.error);
        } catch (e) {
          toast((e as Error).message, "error");
          return;
        }
        onChange();
      }
      editQueue.route = "template";
      setRoute("template");
      setNotesChoice(editQueue.templateDraft?.notesChoice ?? null);
      setFormKey((k) => k + 1);
      return;
    }
    if (hasSavedTemplate) {
      const ok = await confirm({
        title: "Stop using the camera template?",
        body: "The slot returns to Custom. Script, citation and notes stay in the slot record; the template fields are cleared.",
        confirm: "Use Custom prompt",
      });
      if (!ok) return;
      try {
        editQueue.update({ motion_preset_id: null }, JSON.stringify({ motion_preset_id: null }));
        await flushSave();
        if (editQueue.error) throw new Error(editQueue.error);
      } catch (e) {
        toast((e as Error).message, "error");
        return;
      }
      onChange();
    }
    editQueue.route = "custom";
    setRoute("custom");
    setNotesChoice(null);
  };

  const runTemplateAction = async (kind: "run" | "voice") => {
    if (busy || !est || estimate.loading) return;
    const reviewed = est;
    setBusy(kind);
    setRunNotice(null);
    const ledgerRef = kind === "run" ? runLedger : voiceLedger;
    try {
      // Clicked snapshot BEFORE the first await: the actual full selected template/look/fields/
      // script/duration/aspect/quality/target as one planned override. The free estimate and
      // the explicit action both carry exactly this object, so edits landing during the awaits
      // cannot retarget the paid intent, and an invalid look/foreground/field cap aborts here
      // instead of producing from the older saved slot configuration.
      const snapshot = formSnapshotRef.current;
      if (!snapshot?.state.presetId) {
        toast("Pick a camera template first.", "error");
        return;
      }
      const planned = snapshot.plannedTemplate;
      if (!planned || snapshot.blockingIssues.length) {
        setRunNotice(snapshot.blockingIssues[0]?.message ?? "Complete the camera template before producing this slot.");
        return;
      }
      const stateAtClick = snapshot.state;
      const template = planned;
      await flushSave();
      if (slotSaveBlocksPaid(saveState.current)) {
        setRunNotice(`The latest configuration could not be saved (${saveState.current.error}); nothing was submitted. Retry the free save first.`);
        return;
      }
      await persistCitation();
      // Race-safe free re-price AFTER the flush, so the issued voice quote matches exactly
      // what is about to be admitted; a stale price is rejected server-side before any TTS.
      let fresh: SlotRunEstimate;
      try {
        fresh = await api<SlotRunEstimate>(`/api/slots/${slot.id}/estimate`, { body: { modelTier: "fast", template } });
      } catch (e) {
        setRunNotice((e as Error).message);
        toast((e as Error).message, "error");
        return;
      }
      if (!fresh.voice?.quote?.quoteId) {
        setRunNotice("The voice could not be priced; nothing was submitted.");
        return;
      }
      if (kind === "run" && !fresh.video) {
        setRunNotice("The video could not be priced; nothing was submitted.");
        setEstimateVersion((v) => v + 1);
        return;
      }
      const priceBasis = (value: SlotRunEstimate) => ({
        voice: value.voice ? { totalUsd: value.voice.estimate.totalUsd, rateBasis: value.voice.estimate.rateBasis ?? null } : null,
        video: kind === "run" && value.video ? {
          totalUsd: value.video.estimate.totalUsd,
          rateBasis: value.video.estimate.rateBasis ?? null,
          provisional: value.video.provisional,
          worstCaseSeconds: value.video.worstCaseSeconds,
          referenceImages: value.video.referenceImages,
        } : null,
      });
      if (JSON.stringify(priceBasis(reviewed)) !== JSON.stringify(priceBasis(fresh))) {
        const describe = (value: SlotRunEstimate) => [
          `Voice ${usd(value.voice?.estimate.totalUsd, 6)}`,
          kind === "run" ? `Video ${usd(value.video?.estimate.totalUsd, 6)} (provisional)` : null,
        ].filter(Boolean).join(" · ");
        setRunNotice(`The price or rate basis changed. Previously: ${describe(reviewed)}. Repriced: ${describe(fresh)}. Review the refreshed estimate before trying again.`);
        setEstimateVersion((v) => v + 1);
        return;
      }
      if (Date.now() >= fresh.voice.quote.expiresAt) {
        setRunNotice("The voice price expired. Review the refreshed estimate before trying again.");
        setEstimateVersion((v) => v + 1);
        return;
      }
      const accepted = await confirm({ title: "Review slot estimate", body: <SlotPriceReview value={fresh} action={kind} />, confirm: "Queue" });
      if (!accepted) return;
      if (Date.now() >= fresh.voice.quote.expiresAt) {
        setRunNotice("The voice price expired. Review the refreshed estimate before trying again.");
        setEstimateVersion((v) => v + 1);
        return;
      }
      const { key, ledger } = operationKeyFor(ledgerRef.current, slotRunSemanticKey(kind, slot, stateAtClick), () => crypto.randomUUID());
      ledgerRef.current = ledger;
      const r = await api<{ voice?: Job; video?: Job; videoError?: { message?: string } }>(`/api/slots/${slot.id}/${kind}`, {
        body: { modelTier: "fast", idempotencyKey: key, voiceQuoteId: fresh.voice.quote.quoteId, template },
      });
      if (kind === "voice") {
        ledgerRef.current = operationAdmitted();
        toast("Voice queued");
      } else if (r.video) {
        ledgerRef.current = operationAdmitted();
        toast("Voice and video queued");
      } else {
        setRunNotice(`Voice queued; video not queued: ${r.videoError?.message ?? "unknown error"}. Press Produce again to retry the same operation safely.`);
        toast("Voice queued; video not queued", "error");
      }
      attachVoiceFrom.current = usableSlotVoice(slot)?.id ?? null;
      setAttachVoice(true);
      setEstimateVersion((v) => v + 1);
      onChange();
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409 && err.code === "QUOTE_STALE") {
        setRunNotice("The price changed; review the refreshed estimate before pressing Produce again.");
        setEstimateVersion((v) => v + 1);
      } else {
        setRunNotice(err.message);
        toast(err.message, "error");
      }
    } finally {
      setBusy(null);
    }
  };

  const submitTemplateVideo = async (op: TemplateGenerateOperation): Promise<TemplateSubmitOutcome> => {
    try {
      await flushSave();
      if (slotSaveBlocksPaid(saveState.current))
        return { ok: false, status: 0, body: { code: "SAVE_FAILED", message: saveState.current.error ?? "The slot configuration could not be saved.", retryable: true } };
      await persistCitation();
      const r = await api<{ video: Job }>(`/api/slots/${slot.id}/video`, {
        body: { template: op.request, quoteId: op.quote.quoteId, idempotencyKey: op.idempotencyKey },
      });
      setEstimateVersion((v) => v + 1);
      onChange();
      return { ok: true, job: r.video };
    } catch (e) {
      if (e instanceof ApiError) return { ok: false, status: e.status, body: (e.body as Record<string, unknown>) ?? { message: e.message } };
      return { ok: false, status: 0, body: { code: "NETWORK", message: (e as Error).message, retryable: true } };
    }
  };

  const save = async (patch: Record<string, unknown>) => {
    editQueue.update(patch);
    await flushSave();
    if (editQueue.error) toast(editQueue.error, "error");
  };
  const editDraft = (key: keyof typeof draft, value: string) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    if (key === "script" && editQueue.templateDraft) editQueue.templateDraft = { ...editQueue.templateDraft, state: { ...editQueue.templateDraft.state, script: value } };
    editQueue.update({ [key]: value });
  };

  const runCustom = async (action: "run" | "voice" | "video") => {
    if (customBusy.current || !est || estimate.loading) return;
    customBusy.current = true;
    const version = customIdentity.current.version;
    const isCurrent = () => customMounted.current && customIdentity.current.version === version;
    const requestChanged = () => {
      if (isCurrent()) return false;
      if (customMounted.current) setRunNotice("The slot changed while pricing. Review the current estimate and try again.");
      return true;
    };
    const reviewed = est;
    const clickedDraft = { ...draft };
    setBusy(action);
    setRunNotice(null);
    const ledgerRef = action === "voice" ? voiceLedger : runLedger;
    try {
      await flushSave();
      if (requestChanged()) return;
      if (slotSaveBlocksPaid(saveState.current)) {
        setRunNotice(`The latest configuration could not be saved (${saveState.current.error}); nothing was submitted. Retry the free save first.`);
        return;
      }
      const fresh = await api<CustomReviewedEstimate>(`/api/slots/${slot.id}/estimate`, { body: { modelTier: "fast", script: clickedDraft.script, notes: clickedDraft.notes, ...(action !== "voice" ? { customAction: action } : {}) } });
      if (requestChanged()) return;
      if ((action !== "video" && !fresh.voice?.quote?.quoteId) || (action !== "voice" && !fresh.customVideo?.quote?.quoteId)) {
        setRunNotice("The requested action could not be priced; nothing was submitted.");
        return;
      }
      const shownVideo = (reviewed as CustomReviewedEstimate).customVideo;
      if (action !== "voice" && (shownVideo?.reviewFingerprint !== fresh.customVideo?.reviewFingerprint || (action === "video" && shownVideo?.voiceReviewFingerprint !== fresh.customVideo?.voiceReviewFingerprint))) {
        setRunNotice("The video inputs changed. Review the current slot and refreshed estimate before trying again.");
        setEstimateVersion((v) => v + 1);
        onChange();
        return;
      }
      const videoRatesChanged = action !== "voice" && JSON.stringify(reviewed.customVideo?.estimate.rateBasis ?? null) !== JSON.stringify(fresh.customVideo?.estimate.rateBasis ?? null);
      if (customPriceChange(action, reviewed, fresh) || videoRatesChanged) {
        const describe = (value: SlotRunEstimate) => [
          action !== "video" && value.voice ? `Voice ${usd(value.voice.estimate.totalUsd, 6)}` : null,
          action !== "voice" && value.customVideo ? `Video ${usd(value.customVideo.estimate.totalUsd, 6)}${value.customVideo.provisional ? " (provisional)" : ""}` : null,
        ].filter(Boolean).join(" · ");
        const accepted = await confirm({ title: "Review the updated price", body: `The price or rate basis changed since it was displayed. Previously: ${describe(reviewed)}. Now: ${describe(fresh)}.`, confirm: "Use updated price" });
        if (requestChanged() || !accepted) {
          if (isCurrent()) setEstimateVersion((v) => v + 1);
          return;
        }
      }
      if (fresh.voice && action !== "video" && Date.now() >= fresh.voice.quote.expiresAt) {
        setRunNotice("The voice price expired during review. Refresh the estimate and try again.");
        setEstimateVersion((v) => v + 1);
        return;
      }
      if (action !== "voice" && Date.now() >= fresh.customVideo!.quote!.expiresAt) {
        setRunNotice("The video price expired during review. Refresh the estimate and try again.");
        setEstimateVersion((v) => v + 1);
        return;
      }
      const accepted = await confirm({ title: "Review slot estimate", body: <SlotPriceReview value={fresh} action={action} />, confirm: "Queue" });
      if (requestChanged() || !accepted) return;
      if ((action !== "video" && Date.now() >= fresh.voice!.quote.expiresAt) || (action !== "voice" && Date.now() >= fresh.customVideo!.quote!.expiresAt)) {
        setRunNotice("The price expired. Review the refreshed estimate before trying again.");
        setEstimateVersion((v) => v + 1);
        return;
      }
      const semantic = JSON.stringify({ action, slotId: slot.id, script: clickedDraft.script, notes: clickedDraft.notes, presetId: slot.preset_id, mode: slot.video_mode, videoProvider: slot.video_provider ?? "minimax", videoModel: slot.video_model ?? "MiniMax-H3", sourceVideo: slot.source_video, resolution: "768P", videoInputs: action === "voice" ? null : fresh.customVideo?.reviewFingerprint, voiceJobId: action === "video" ? slot.voice_job?.id ?? null : null });
      const { key, ledger } = operationKeyFor(ledgerRef.current, semantic, () => crypto.randomUUID());
      ledgerRef.current = ledger;
      const r = await api<{ video?: Job; videoError?: { message?: string; code?: string } }>(`/api/slots/${slot.id}/${action}`, {
        body: { resolution: "768P", modelTier: "fast", idempotencyKey: key, ...(action !== "video" ? { voiceQuoteId: fresh.voice!.quote.quoteId } : {}), ...(action !== "voice" ? { customReviewQuoteId: fresh.customVideo!.quote!.quoteId } : {}) },
      });
      if (!r.videoError) ledgerRef.current = operationAdmitted();
      onChange();
      if (!isCurrent()) return;
      if (r.videoError) {
        setRunNotice(r.videoError.code === "QUOTE_STALE" ? "Voice queued; the video request or price changed. Review the refreshed estimate before retrying." : `Voice queued; video not queued: ${r.videoError.message ?? "unknown error"}. Press Produce again to retry the same operation safely.`);
        toast("Voice queued; video not queued", "error");
      } else {
        toast(action === "run" ? "Voice and video queued for this slot" : action === "voice" ? "Voice queued" : "Video queued");
      }
      setEstimateVersion((v) => v + 1);
    } catch (e) {
      if (!isCurrent()) return;
      const err = e as ApiError;
      if (err.status === 409 && err.code === "QUOTE_STALE") {
        setRunNotice("The price changed. Review the refreshed estimate before trying again.");
        setEstimateVersion((v) => v + 1);
      } else {
        setRunNotice(err.message);
        toast(err.message, "error");
      }
    } finally {
      customBusy.current = false;
      if (customMounted.current) setBusy(null);
    }
  };

  const remove = async () => {
    if (!(await confirm({ title: `Delete slot ${slot.position}?`, body: "Its takes stay in the Library. Caption edits made for them in this slot are deleted.", confirm: "Delete slot", danger: true }))) return;
    await flushSave();
    if (editQueue.error) { toast("Save the current edits before deleting this slot.", "error"); return; }
    await api(`/api/slots/${slot.id}`, { method: "DELETE" });
    onChange();
  };
  const move = async (dir: -1 | 1) => {
    await api(`/api/slots/${slot.id}/move`, { body: { dir } });
    onChange();
  };

  const n = chars(draft.script.trim());
  const blockers = [
    !draft.script.trim() && "script",
    requireCitations && !draft.citation.trim() && "source citation",
    ...slot.blockers.filter((b) => b !== "script" && b !== "citation"),
  ].filter(Boolean) as string[];
  const nowIdx = STATES.indexOf(slot.state);
  const hasVoice = slot.takes.some((t) => t.provider === "elevenlabs" && t.verdict !== "killed" && t.status !== "failed" && t.status !== "canceled");
  const preset = presets.find((p) => p.id === slot.preset_id);

  const slotVideoProvider = (currentSlot.video_provider ?? "minimax") as ProviderId;
  const slotVideoModel = currentSlot.video_model ?? "MiniMax-H3";
  const slotVideoEngines = (status?.capabilities?.models ?? []).filter((m) => m.kind === "video" && !m.supportsLipsync && (!m.supportsActTwo || currentSlot.video_mode === "recast"));
  const slotVideoProviderLabel = status?.capabilities?.providers[slotVideoProvider]?.name ?? slotVideoProvider;
  const slotVideoKeyPresent = !!(status?.cloud || status?.keys[slotVideoProvider]?.present);
  const elKeyPresent = !!(status?.cloud || status?.keys.elevenlabs?.present);

  // Tie the displayed price to slot inputs, including changes received by polling.
  const customInputs = {
    id: slot.id,
    draft,
    preset: currentSlot.preset,
    presetId: currentSlot.preset_id,
    mode: currentSlot.video_mode,
    videoProvider: slotVideoProvider,
    videoModel: slotVideoModel,
    source: currentSlot.source_video,
    voice: currentSlot.voice_job?.id ?? null,
    route,
  };
  const customKey = JSON.stringify(customInputs);
  const customIdentity = useRef({ key: customKey, version: 0 });
  if (customIdentity.current.key !== customKey) customIdentity.current = { key: customKey, version: customIdentity.current.version + 1 };
  const customMounted = useRef(false);
  const customBusy = useRef(false);
  useEffect(() => {
    customMounted.current = true;
    return () => { customMounted.current = false; };
  }, []);
  const estimateBody =
    route === "custom"
      ? { modelTier: "fast", script: draft.script, notes: draft.notes, customAction: "run" }
      : { modelTier: "fast", ...(assumedForEstimate != null ? { template: { expectedKeepRate: assumedForEstimate } } : {}) };
  const estimate = useEstimate<SlotRunEstimate>(`/api/slots/${slot.id}/estimate?v=${estimateVersion}`, estimateBody, true, route === "custom" ? customKey : `${slotVideoProvider}:${slotVideoModel}`);
  const est = estimate.data;
  const needsNotesChoice = route === "template" && !hasSavedTemplate && !!slot.notes.trim() && !notesChoice;
  const seed = editQueue.templateDraft?.state ?? templateSeedFor(currentSlot, catalog, notesChoice, hasSavedTemplate);
  const templateReady = !!slot.template;
  const templateBlockers = est?.blockers ?? slot.blockers;
  const paidBlockedBySave = saveError != null;
  const customSelectionVisible =
    currentSlot.preset_id === slot.preset_id &&
    currentSlot.video_mode === slot.video_mode &&
    (currentSlot.video_provider ?? "minimax") === (slot.video_provider ?? "minimax") &&
    (currentSlot.video_model ?? "MiniMax-H3") === (slot.video_model ?? "MiniMax-H3") &&
    currentSlot.source_video === slot.source_video;
  const canRunTemplate = templateReady && !!est?.ready && !!est.voice && !!est.video && !estimate.loading && ready && slotVideoKeyPresent && elKeyPresent && !busy && !saving && !paidBlockedBySave;
  const canVoiceTemplate = templateReady && !!est?.voice && !estimate.loading && ready && elKeyPresent && !busy && !saving && !paidBlockedBySave;
  const canCustomRun = customSelectionVisible && ready && slotVideoKeyPresent && elKeyPresent && blockers.length === 0 && !busy && !saving && !paidBlockedBySave && !!est?.voice && !!est.customVideo;
  const canCustomVoice = customSelectionVisible && ready && elKeyPresent && blockers.length === 0 && !busy && !saving && !paidBlockedBySave && !!est?.voice;
  const canCustomVideo = canCustomRun && hasVoice;
  const customVideoPrice = est?.customVideo?.estimate.totalUsd ?? null;
  const voicePrice = est?.voice?.estimate.totalUsd ?? null;
  const nextStep = (priced: boolean, needsVoice = false) => episodeProduceNextStep({
    busy: !!busy, saving: saving || !customSelectionVisible, saveError: !!saveError,
    citation: !requireCitations || !!draft.citation.trim(), script: !!draft.script.trim(), character: route === "template" || !!currentSlot.preset_id,
    ready, minimax: slotVideoKeyPresent, elevenlabs: elKeyPresent,
    videoProvider: slotVideoProvider, videoProviderLabel: slotVideoProviderLabel,
    estimateLoading: estimate.loading, estimateError: estimate.error, blockers: route === "template" ? templateBlockers : blockers,
    priced, needsVoice,
  });
  const fixNextStep = (action: string) => {
    if (action === "citation" || action === "script" || action === "character") document.querySelector<HTMLElement>(`[data-slot-field="${action}"]`)?.focus();
    else if (action === "retry-save") void retrySave();
    else if (action === "estimate") setEstimateVersion((v) => v + 1);
    else if (status?.keys && action in status.keys) connect(action as ProviderId);
  };

  return (
    <div className="stack lg">
      <div className="row between">
        <div className="row">
          <h2 className="page-title" style={{ fontSize: 20 }}>Slot {slot.position}</h2>
          <span className={`badge ${STATE_BADGE[slot.state]}`}>{slot.state !== "kept" && <span className="dot" />}{STATE_LABEL[slot.state]}</span>
        </div>
        <Popover align="right" trigger={(_, t) => <Button size="sm" variant="ghost" icon={<Ellipsis />} tip="Slot options" onClick={t} />}>
          {(close) => (
            <>
              <button className="menu-item" onClick={() => (close(), void move(-1))}><ArrowUp /> Move up</button>
              <button className="menu-item" onClick={() => (close(), void move(1))}><ArrowDown /> Move down</button>
              <div className="divider" />
              <button className="menu-item" onClick={() => (close(), void remove())} style={{ color: "var(--danger)" }}><Trash2 /> Delete slot</button>
            </>
          )}
        </Popover>
      </div>
      <div className="stack sm">
        <div className="state-track">
          {STATES.map((s, i) => <span key={s} className={i === nowIdx ? "now" : i < nowIdx ? "on" : ""} />)}
        </div>
        <div className="row between xs faint state-labels">
          {STATES.map((s, i) => <span key={s} style={{ color: i === nowIdx ? "var(--text)" : undefined }}>{STATE_LABEL[s]}</span>)}
        </div>
      </div>

      <div className="stack sm">
        <Seg
          block
          value={route}
          onChange={(v) => void switchRoute(v)}
          options={[
            { value: "custom", label: "Custom prompt", icon: <Type /> },
            { value: "template", label: "Camera template", icon: <Camera /> },
          ]}
        />
        {catalogError && route === "custom" && <div className="xs faint">Camera templates are unavailable right now ({catalogError}).</div>}
      </div>

      {route === "template" ? (
        <div className="stack lg">
          <Field
            label={<span className="row" style={{ gap: 6 }}><Quote size={13} /> Source citation</span>}
            optional={!requireCitations}
            error={requireCitations && !draft.citation.trim() ? "Required — a slot can’t be produced without its source." : undefined}
            hint={requireCitations ? "Link, publisher and date, and the quote that supports the line." : "Optional director's reference or story source note."}
          >
            <input data-slot-field="citation" className={`input ${requireCitations && !draft.citation.trim() ? "invalid" : ""}`} placeholder={requireCitations ? "https://… — Publisher, 2026-10-21: “the quote”" : "Optional story / scene reference"} value={draft.citation} onChange={(e) => editDraft("citation", e.target.value)} />
          </Field>

          <Field
            label="Video engine"
            hint={
              slotVideoProvider === "minimax" && slotVideoModel === "MiniMax-H3"
                ? "MiniMax H3 performs lip-synced character dialogue natively."
                : "ElevenLabs voiceover is locally muxed onto this clip via FFmpeg after render; run a 1-click Lip-Sync Pass anytime on dialogue takes."
            }
          >
            {slotVideoEngines.length > 0 ? (
              <EnginePicker
                dataSlotField="video-engine"
                ariaLabel="Video engine"
                models={slotVideoEngines}
                value={`${slotVideoProvider}:${slotVideoModel}`}
                onChange={(nextKey) => {
                  const [prov, ...rest] = nextKey.split(":");
                  const mod = rest.join(":");
                  void save({ video_provider: prov, video_model: mod }).then(() => {
                    setEstimateVersion((v) => v + 1);
                    void Promise.resolve(onChange());
                  });
                }}
              />
            ) : (
              <div className="badge outline">MiniMax H3 Cinema (768P / 2K)</div>
            )}
          </Field>

          {slot.video_mode === "recast" && (
            <div className="notice">
              <Clapperboard />
              <div className="grow small">
                This slot is a Recast slot. <Button size="sm" onClick={() => void switchRoute("custom")}>Use Recast instead</Button>
              </div>
            </div>
          )}

          {needsNotesChoice ? (
            <NotesChoicePanel notes={slot.notes} onChoose={chooseNotes} />
          ) : !catalog ? (
            <div className="card pad small faint">{catalogError ? `Camera templates are unavailable: ${catalogError}` : "Loading camera templates…"}</div>
          ) : (
            <div className="ep-template">
              <TemplateForm
                key={`${slot.id}:${formKey}:${notesChoice ?? "none"}`}
                catalog={catalog}
                seed={seed}
                context={{ episodeId, slotId: slot.id, label: `#${slot.position} ${slot.preset?.name ?? ""}`.trim() }}
                onChange={onFormChange}
                onSubmit={submitTemplateVideo}
                onSubmitted={() => {
                  toast("Video queued");
                  setEstimateVersion((v) => v + 1);
                  onChange();
                }}
                submitLabel="Generate video"
                disabled={!ready}
                pendingVoice={!usableSlotVoice(slot)}
                pendingVoiceAdvice={est?.video?.resolutionAdvice ?? null}
              />
            </div>
          )}

          <div className="card pad stack">
            <div className="row between">
              <div>
                <div className="strong small">Produce slot · voice → video</div>
                <div className="xs faint">
                  {slot.template ? `${slot.template.name}${slot.look_revision_id ? ` · look ${slot.look_revision_id.slice(0, 10)}…` : ""}` : "Pick a camera template first."}
                </div>
              </div>
              <span className="badge outline">one snapshot</span>
            </div>
            {saving && <div className="xs faint">Saving configuration…</div>}
            {estimate.loading && !est && <div className="xs faint">Pricing the voice and the pending-video ceiling…</div>}
            {estimate.error && <div className="field-error"><CircleAlert size={13} /> {estimate.error}</div>}
            {est && (
              <div className="stack sm">
                {est.voice && (
                  <div className="cost-line">
                    <span>Voice · {est.voice.characters} chars{est.voice.modelId ? ` · ${est.voice.modelId}` : ""}</span>
                    <strong className="num">{usd(est.voice.estimate.totalUsd, 4)}</strong>
                  </div>
                )}
                {est.video && (
                  <div className="cost-line">
                    <span>Video · provisional {est.video.worstCaseSeconds}s worst case · {est.video.referenceImages} reference image{est.video.referenceImages === 1 ? "" : "s"}</span>
                    <strong className="num">{usd(est.video.estimate.totalUsd)}</strong>
                  </div>
                )}
                <div className="cost-line">
                  <span>Run total · provisional</span>
                  <strong className="num">{usd(est.totalUsd)}</strong>
                </div>
                <div className="xs faint">
                  The voice renders first; the exact video duration is resolved from the audio and re-priced before MiniMax submission. The video quote above reserves the 15 s pending-voice ceiling.
                </div>
                {est.warnings.map((w) => <div key={w} className="xs faint">{w}</div>)}
              </div>
            )}
            {!!templateBlockers.length && (
              <div className="xs faint">Not ready: {templateBlockers.join(", ")}.{requireCitations ? " Every story still needs its source citation." : ""}</div>
            )}
            {saveError && (
              <div className="stack sm">
                <div className="field-error">
                  <CircleAlert size={13} /> Save failed: {saveError} The newest edits are not on the slot, so Produce stays blocked until a save succeeds.
                </div>
                <div>
                  <Button size="sm" icon={<RefreshCw />} disabled={saving} onClick={() => void retrySave()}>Retry save (free)</Button>
                </div>
              </div>
            )}
            {runNotice && <div className="field-error"><CircleAlert size={13} /> {runNotice}</div>}
            {est?.video?.provisional && <div className="xs faint">Video is priced at the 15 s maximum the budget guard holds until the voice length is known.</div>}
            <div className="row wrap">
              <Button variant="primary" icon={<Sparkles />} loading={busy === "run"} disabled={!canRunTemplate} aria-describedby={!canRunTemplate ? "template-produce-hint" : undefined} onClick={() => void runTemplateAction("run")}>
                Produce slot · voice → video
                {est?.voice && est.video && <span className="cost num">{est.video?.provisional ? "up to " : ""}{usd(est.totalUsd, 6)} est.</span>}
              </Button>
              <Button icon={<AudioLines />} loading={busy === "voice"} disabled={!canVoiceTemplate} aria-describedby={!canVoiceTemplate ? "template-voice-hint" : undefined} onClick={() => void runTemplateAction("voice")}>
                Voice only {voicePrice != null ? `· ${usd(voicePrice, 4)}` : ""}
              </Button>
            </div>
            <NextStepHint id="template-voice-hint" step={!canVoiceTemplate ? (nextStep(!!est?.voice && templateReady) ?? { reason: "Complete the template and review its current estimate." }) : null} onAction={fixNextStep} />
            <NextStepHint id="template-produce-hint" step={!canRunTemplate ? (nextStep(!!est?.voice && !!est.video && templateReady) ?? { reason: "Complete the template and review its current estimate." }) : null} onAction={fixNextStep} />
            <div className="xs faint">
              “Generate video (voice attached)” submits exactly the reviewed request above with its own quote and operation key. Produce runs the voice first and freezes this slot/look/template snapshot.
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="grid cols-2">
            <Field label="Character">
              <select data-slot-field="character" className="select" value={currentSlot.preset_id ?? ""} onChange={(e) => void save({ preset_id: e.target.value || null })}>
                <option value="">Choose a character…</option>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}{p.role ? ` · ${p.role}` : ""}</option>
                ))}
              </select>
            </Field>
            <Field label="Video">
              <Seg block value={currentSlot.video_mode} onChange={(v) => void save({ video_mode: v })} options={[{ value: "ref2va", label: "References", icon: <Clapperboard /> }, { value: "recast", label: "Recast", icon: <UserRoundPen /> }]} />
            </Field>
          </div>

          <Field
            label="Video engine"
            hint={
              slotVideoProvider === "minimax" && slotVideoModel === "MiniMax-H3"
                ? "MiniMax H3 performs lip-synced character dialogue natively."
                : "ElevenLabs voiceover is locally muxed onto this clip via FFmpeg after render; run a 1-click Lip-Sync Pass anytime on dialogue takes."
            }
          >
            {slotVideoEngines.length > 0 ? (
              <EnginePicker
                dataSlotField="video-engine"
                ariaLabel="Video engine"
                models={slotVideoEngines}
                value={`${slotVideoProvider}:${slotVideoModel}`}
                onChange={(nextKey) => {
                  const [prov, ...rest] = nextKey.split(":");
                  const mod = rest.join(":");
                  void save({ video_provider: prov, video_model: mod }).then(() => {
                    setEstimateVersion((v) => v + 1);
                    void Promise.resolve(onChange());
                  });
                }}
              />
            ) : (
              <div className="badge outline">MiniMax H3 Cinema (768P / 2K)</div>
            )}
          </Field>
          {preset && (
            <div className="row small muted">
              <VoiceAvatar name={preset.name} size={24} />
              <span>{preset.ref_images.length} reference image{preset.ref_images.length === 1 ? "" : "s"} · voice {preset.voice_name?.split(" - ")[0] ?? "not set"}</span>
              {!preset.voice_id || !preset.ref_images.length ? <a className="faint" href="/characters" onClick={(e) => (e.preventDefault(), navigate("/characters"))}>· complete character →</a> : null}
            </div>
          )}

          <Field
            label="Script"
            aside={
              <span className="xs faint num">
                {n} chars
                {est?.voice
                  ? ` · voice ${est.voice.modelId} · list ${usd(est.voice.listCostUsd ?? est.voice.estimate.totalUsd, 4)}${
                      est.voice.effectivePlanEstimateUsd != null ? ` · plan est ${usd(est.voice.effectivePlanEstimateUsd, 4)}` : ""
                    }`
                  : ""}
              </span>
            }
          >
            <textarea data-slot-field="script" className="textarea script-input" value={draft.script} onChange={(e) => editDraft("script", e.target.value)} placeholder="[stern] Good evening." />
          </Field>
          <Field
            label={<span className="row" style={{ gap: 6 }}><Quote size={13} /> Source citation</span>}
            optional={!requireCitations}
            error={requireCitations && !draft.citation.trim() ? "Required — a slot can’t be produced without its source." : undefined}
            hint={requireCitations ? "Link, publisher and date, and the quote that supports the line." : "Optional director's reference or story source note."}
          >
            <input data-slot-field="citation" className={`input ${requireCitations && !draft.citation.trim() ? "invalid" : ""}`} placeholder={requireCitations ? "https://… — Publisher, 2026-10-21: “the quote”" : "Optional story / scene reference"} value={draft.citation} onChange={(e) => editDraft("citation", e.target.value)} />
          </Field>
          <Field label="Camera & prompt notes" optional>
            <input className="input" placeholder="Medium close-up, slow push-in, desk lamp practicals" value={draft.notes} onChange={(e) => editDraft("notes", e.target.value)} />
          </Field>
          {slot.video_mode === "recast" && (
            <Field label="Clip to recast">
              {slot.source_video_url ? (
                <div className="row">
                  <video src={slot.source_video_url} style={{ width: 120, borderRadius: 10, background: "#000" }} muted playsInline />
                  <Button size="sm" variant="ghost" onClick={() => void save({ source_video: null })}>Replace</Button>
                </div>
              ) : (
                <DropTile compact accept="video/mp4,video/quicktime" icon={<Film />} title="Upload the clip" hint="MP4 or MOV" onFiles={(u: Upload[]) => void save({ source_video: u[0].path })} />
              )}
            </Field>
          )}

          <div className="card pad stack">
            {est?.customVideo?.provisional && <div className="xs faint">Video is priced at the 15 s maximum the budget guard holds until the voice length is known.</div>}
            <div className="row wrap">
              <Button variant="primary" icon={<Sparkles />} loading={busy === "run"} disabled={!canCustomRun} aria-describedby={!canCustomRun ? "custom-produce-hint" : undefined} onClick={() => void runCustom("run")}>
                Produce slot · voice → video
                {voicePrice != null && customVideoPrice != null && <span className="cost num">{est!.customVideo?.provisional ? "up to " : ""}{usd(est!.totalUsd, 6)} est.</span>}
              </Button>
              <Button icon={<AudioLines />} loading={busy === "voice"} disabled={!canCustomVoice} aria-describedby={!canCustomVoice ? "custom-voice-hint" : undefined} onClick={() => void runCustom("voice")}>Voice only</Button>
              <Button icon={<Clapperboard />} loading={busy === "video"} disabled={!canCustomVideo} aria-describedby={!canCustomVideo ? "custom-video-hint" : undefined} onClick={() => void runCustom("video")}>Video from voice</Button>
            </div>
            <NextStepHint id="custom-voice-hint" step={!canCustomVoice ? (nextStep(!!est?.voice) ?? { reason: "Review the current voice estimate." }) : null} onAction={fixNextStep} />
            <NextStepHint id="custom-video-hint" step={!canCustomVideo ? (nextStep(!!est?.voice && !!est.customVideo, !hasVoice) ?? { reason: "Review the current video estimate." }) : null} onAction={fixNextStep} />
            <NextStepHint id="custom-produce-hint" step={!canCustomRun ? (nextStep(!!est?.voice && !!est.customVideo) ?? { reason: "Review the current slot estimate." }) : null} onAction={fixNextStep} />
            {estimate.loading && <div className="xs faint">Pricing the current slot…</div>}
            {estimate.error && <div className="field-error"><CircleAlert size={13} /> {estimate.error} <Button size="sm" onClick={() => setEstimateVersion((v) => v + 1)}>Retry estimate</Button></div>}
            {est && (
              <div className="stack sm">
                {voicePrice != null && <div className="cost-line"><span>Voice estimate</span><strong className="num">{usd(voicePrice, 4)}</strong></div>}
                {customVideoPrice != null && (
                  <div className="cost-line">
                    <span>Video estimate{est.customVideo?.provisional ? " · provisional 15 s ceiling" : " · source-driven"}</span>
                    <strong className="num">{usd(customVideoPrice)}</strong>
                  </div>
                )}
                {est.customVideo?.warnings.map((w) => <div key={w} className="xs faint">{w}</div>)}
              </div>
            )}
            {saveError && <div className="field-error"><CircleAlert size={13} /> Save failed: {saveError} <Button size="sm" onClick={() => void retrySave()}>Retry save (free)</Button></div>}
            {runNotice && <div className="field-error"><CircleAlert size={13} /> {runNotice}</div>}
            <div className="xs faint">
              {blockers.length ? `Add ${blockers.join(", ")} to produce this slot.` : "Generates the voice with the character’s voice, then a 768p video performed to it. The take lands here for review."}
            </div>
          </div>
        </>
      )}

      <span className="xs faint num">
        Confirmed spend: {usd(slot.spent_usd)}
        {slot.reserved_usd > 0 ? ` · reserved ${usd(slot.reserved_usd)} (pending, not confirmed)` : ""}
        {slot.legacy_usd > 0 ? ` · legacy ${usd(slot.legacy_usd)} (unverified basis)` : ""}
        {slot.spent_usd === 0 && slot.reserved_usd === 0 && slot.legacy_usd === 0 && slot.takes.length > 0 ? " · no confirmed ledger charges yet" : ""}
      </span>
    </div>
  );
}

function SlotTakes({ slot, onChange, all }: { slot: Slot; onChange: () => void; all: Job[] }) {
  const { confirm, toast } = useStudio();
  const [selection, setSelection] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [undo, setUndo] = useState<{ id: string; expiresAt: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const videos = slot.takes.filter((t) => t.provider !== "elevenlabs" && t.kind !== "img_generate");
  const voices = slot.takes.filter((t) => t.provider === "elevenlabs");
  const selected = pruneSelection(selection, slot.takes.filter((job) => libraryComparable(job).comparable).map((job) => job.id));
  const takes = selected.map((id) => {
    const job = slot.takes.find((item) => item.id === id)!;
    const source = libraryTakeSource(job);
    return { id: job.id, label: job.label ?? job.id, videoUrl: source.url, posterUrl: source.posterUrl,
      durationS: source.durationS, status: job.status, verdict: job.verdict, mediaKind: "video" as const,
      slot: job.slot_id, resolution: typeof job.params?.resolution === "string" ? job.params.resolution : null };
  });
  const loadUndo = () => api<{ undo: { id: string; expiresAt: number } | null }>(`/api/slots/${slot.id}/verdict-undo`).then((result) => setUndo(result.undo));
  useEffect(() => {
    setSelection([]); setOpen(false); setUndo(null); setError(null);
    let active = true;
    api<{ undo: { id: string; expiresAt: number } | null }>(`/api/slots/${slot.id}/verdict-undo`)
      .then((result) => { if (active) setUndo(result.undo); }).catch(() => {});
    return () => { active = false; };
  }, [slot.id]);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), Math.max(0, undo.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [undo]);
  const keep = async (id: string) => {
    setError(null);
    try {
      const { plan } = await api<{ plan: KeepPlan }>(`/api/slots/${slot.id}/keep-preview`, { body: { jobId: id } });
      const names = Object.fromEntries(all.concat(slot.takes).map((job) => [job.id, job.label ?? job.id]));
      if (!await confirm({ title: "Keep this take?", body: explainSlotKeep(plan, id, names), confirm: "Keep take" })) return;
      const result = await api<{ undoId: string | null }>(`/api/jobs/${id}/verdict`, { body: { verdict: "kept", reviewed: { slotId: slot.id, plan } } });
      await onChange();
      if (result.undoId) { await loadUndo(); toast("Take kept. Undo is available below for 10 minutes."); }
    } catch (err) { setError((err as Error).message); }
  };
  const undoKeep = async () => {
    if (!undo) return;
    try {
      await api(`/api/slots/${slot.id}/verdict-undo/${undo.id}`, { body: {} });
      setUndo(null); setError(null); await onChange(); toast("Keep undone.");
    } catch (err) { setError((err as Error).message); }
  };
  const renderSelection = (job: Job) => {
    const selectedJob = selected.includes(job.id);
    const step = selectionNextStep(libraryComparable(job).reason, selectedJob, selected.length);
    return <div className="row wrap" style={{ marginBottom: 5 }}>
      <label className="small"><input type="checkbox" checked={selectedJob} disabled={!!step}
        aria-describedby={step ? `slot-compare-reason-${job.id}` : undefined}
        onChange={() => setSelection(toggleSelection(selected, job.id, libraryComparable(job).comparable))} /> Select {job.label ?? job.id} for Compare</label>
      <NextStepHint id={`slot-compare-reason-${job.id}`} step={step} />
    </div>;
  };
  return <>
    <WaitingVideos slot={slot} />
    <div className="panel-title">Takes</div>
    {undo && <div className="row wrap small">Last keep can be undone for 10 minutes. <Button size="sm" onClick={() => void undoKeep()}>Undo</Button></div>}
    {error && <div className="field-error">{error}</div>}
    <Button size="sm" disabled={!canCompare(selected)} aria-describedby={!canCompare(selected) ? "slot-compare-hint" : undefined} onClick={() => setOpen(true)}>Compare ({selected.length})</Button>
    <NextStepHint id="slot-compare-hint" step={compareNextStep(selected.length)} />
    {open && canCompare(selected) && createPortal(<div className="slot-compare-dialog">
      <Dialog open wide title="Compare slot takes" onClose={() => setOpen(false)}>
        <CompareTakes takes={takes} summary={<details><summary className="small strong">Compare frozen inputs</summary><CompareSummary takes={takes} /></details>} onClose={() => setOpen(false)}
          onKeep={(take) => keep(take.id)} onKill={async (take) => { try { await api(`/api/jobs/${take.id}/verdict`, { body: { verdict: "killed" } }); await onChange(); } catch (err) { setError((err as Error).message); } }} />
        {error && <div className="field-error">{error}</div>}
      </Dialog>
    </div>, document.body)}
    {!slot.takes.length && <div className="small faint">No takes yet. Produce the slot to get a voice and a video here.</div>}
    {videos.map((t) => {
      const voiceForLipsync = usableSlotVoice(slot);
      const canLipsyncPass = t.kind === "mp_video" && t.status === "succeeded" && voiceForLipsync?.status === "succeeded";
      return (
        <div key={t.id}>
          {renderSelection(t)}
          <VideoTake job={t} all={all} onChange={onChange} />
          {canLipsyncPass && (
            <div className="row between wrap" style={{ marginTop: 4, marginBottom: 8, padding: "5px 8px", borderRadius: 8, background: "var(--surface-2)", border: "1px solid var(--border)" }}>
              <span className="xs faint">Run lip-sync pass with slot voiceover</span>
              <Button
                size="sm"
                variant="ghost"
                icon={<AudioLines size={13} />}
                onClick={() => navigate(`/recast?mode=lipsync&videoJob=${encodeURIComponent(t.id)}&voiceJob=${encodeURIComponent(voiceForLipsync.id)}`)}
              >
                Lip-Sync Pass →
              </Button>
            </div>
          )}
        </div>
      );
    })}
    {voices.length > 0 && <div className="panel-title" style={{ marginTop: 6 }}>Voice</div>}
    {voices.map((t) => <div key={t.id}>{renderSelection(t)}<AudioTake job={t} all={all} onChange={onChange} /></div>)}
  </>;
}

function Assemble({ e }: { e: Episode }) {
  const { toast } = useStudio();
  const kept = e.slots.filter((s) => s.kept_job_id);
  const keptTake = (s: Slot) => s.takes.find((t) => t.id === s.kept_job_id);
  const runtime = kept.reduce((a, s) => a + (keptTake(s) ? mainOutput(keptTake(s)!)?.durationS ?? 0 : 0), 0);
  return (
    <div className="ep-editor" style={{ gridColumn: "2 / -1" }}>
      <div className="row between wrap">
        <div>
          <h2 className="page-title" style={{ fontSize: 20 }}>Assembly</h2>
          <p className="page-sub">
            {kept.length} of {e.slots.length} slots kept · {secs(runtime)} runtime · {usd(e.spent_usd)} confirmed
            {e.reserved_usd > 0 ? ` · ${usd(e.reserved_usd)} reserved (pending)` : ""}
            {e.legacy_usd > 0 ? ` · ${usd(e.legacy_usd)} legacy (unverified)` : ""}
            {e.cost_per_kept_usd != null ? ` · ${usd(e.cost_per_kept_usd)} per kept slot` : ""}
          </p>
        </div>
      </div>
      <div className="storyboard">
        {e.slots.map((s) => {
          const poster = keptPoster(s);
          return (
            <div key={s.id} className={`board-cell ${s.state === "kept" ? "kept" : ""}`}>
              <div className="media">{poster ? <img src={poster} alt="" /> : <span className="xs">{STATE_LABEL[s.state]}</span>}</div>
              <div style={{ padding: "8px 10px" }}>
                <div className="row between">
                  <span className="strong small">#{s.position}</span>
                  <span className={`badge ${STATE_BADGE[s.state]}`} style={{ height: 18, fontSize: 10.5 }}>{STATE_LABEL[s.state]}</span>
                </div>
                <div className="xs faint truncate">{s.preset?.name ?? "No character"}</div>
              </div>
            </div>
          );
        })}
      </div>
      <div className="card table-wrap">
        <table className="table">
          <thead>
            <tr><th>#</th><th>Character</th><th>Script</th><th className="hide-m">Source</th><th className="r">Length</th></tr>
          </thead>
          <tbody>
            {e.slots.map((s) => {
              const t = keptTake(s);
              // The frozen values come from the take's own DTO/provenance. The voice fallback is
              // the take's ACTUAL referenced voice (its audioReference), never the slot's
              // current latest voice — a later run's voice is not this take's provenance.
              const referencedVoiceId =
                typeof t?.params?.audioReference?.jobId === "string"
                  ? t.params.audioReference.jobId
                  : typeof t?.params?.voiceJobIdForMux === "string"
                    ? t.params.voiceJobIdForMux
                    : null;
              const boundVoice = t && referencedVoiceId ? s.takes.find((v) => v.id === referencedVoiceId) ?? null : null;
              const frozen = t ? frozenSlotValues(t, boundVoice) : { script: null, citation: null };
              const script = frozen.script ?? s.script;
              const citation = frozen.citation ?? s.citation;
              return (
                <tr key={s.id} style={{ opacity: t ? 1 : 0.5 }}>
                  <td className="num">{s.position}</td>
                  <td>{s.preset?.name ?? "—"}</td>
                  <td style={{ maxWidth: 340 }} className="truncate" title={script}>
                    {script || "—"}
                    <span className="xs faint" title={frozen.script != null ? "Frozen with the kept take; exports record this value." : "Current editable slot draft; not the provenance exported for an older kept take."}>
                      {frozen.script != null ? " · take" : " · draft"}
                    </span>
                  </td>
                  <td className="hide-m truncate muted" style={{ maxWidth: 240 }} title={citation}>
                    {citation || "—"}
                    <span className="xs faint" title={frozen.citation != null ? "Frozen with the kept take; exports record this value." : "Current editable slot draft; not the provenance exported for an older kept take."}>
                      {frozen.citation != null ? " · take" : " · draft"}
                    </span>
                  </td>
                  <td className="r num">{t ? secs(mainOutput(t)?.durationS) : <span className="faint">missing</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <RoughCutPanel episode={e} />
      <EpisodeExportPanel
        episode={e}
        onContactSheet={() => toast("Contact sheet exported")}
        onAssetsExported={() => toast("Kept assets exported")}
      />
    </div>
  );
}

export function EpisodeWorkspace({ id }: { id: string }) {
  const [catalog, setCatalog] = useState<MotionPresetCatalogEntry[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const ep = usePoll(() => api<{ episode: Episode }>(`/api/episodes/${id}`).then((r) => r.episode), 3000, [id]);
  const presets = usePoll(() => api<{ presets: Preset[] }>("/api/presets").then((r) => r.presets), 0);
  const all = usePoll(() => fetchRecentJobs({}, 300), 6000);
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState<"write" | "assemble">(new URLSearchParams(location.search).get("view") === "assembly" ? "assemble" : "write");
  const e = ep.data;

  useEffect(() => {
    let alive = true;
    api<{ presets: MotionPresetCatalogEntry[] }>("/api/motion-presets")
      .then((r) => alive && (setCatalog(r.presets ?? []), setCatalogError(null)))
      .catch((err: Error) => alive && setCatalogError(err.message));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (e && (!sel || !e.slots.some((s) => s.id === sel))) setSel(e.slots[0]?.id ?? null);
  }, [e, sel]);
  if (!e) return <div className="ep-layout"><div style={{ padding: 24 }}><Skeleton h={400} /></div></div>;
  const slot = e.slots.find((s) => s.id === sel) ?? e.slots[0];
  const refresh = () => { const pending = ep.refresh(); void all.refresh(); return pending; };

  return (
    <>
      <div className="row wrap between" style={{ padding: "14px 24px", borderBottom: "1px solid var(--border)", gap: 12 }}>
        <div className="row grow" style={{ minWidth: 240 }}>
          <Button size="sm" variant="ghost" icon={<ArrowLeft />} tip="All episodes" onClick={() => navigate("/episodes")} />
          <div className="grow">
            <div className="row" style={{ gap: 8 }}>
              <div className="strong truncate" style={{ fontSize: 16 }}>{e.title}</div>
              {e.require_citations === false && <span className="badge outline">Cinema mode</span>}
            </div>
            <div className="row xs faint num" style={{ gap: 8 }}>
              <span>{e.air_date ?? "No air date"}</span>·<span>{e.progress.kept}/{e.progress.total} kept</span>·
              <span>
                {usd(e.spent_usd)} confirmed
                {e.reserved_usd > 0 ? ` + ${usd(e.reserved_usd)} reserved` : ""}
                {e.legacy_usd > 0 ? ` + ${usd(e.legacy_usd)} legacy` : ""}
              </span>
            </div>
          </div>
          <div style={{ width: 160 }} className="desktop-only"><Progress value={e.progress.pct} /></div>
        </div>
        <Seg value={view} onChange={setView} options={[{ value: "write", label: "Write & produce", icon: <LayoutPanelLeft /> }, { value: "assemble", label: "Assemble", icon: <ListChecks /> }]} />
      </div>
      <div style={{ padding: "12px 24px 0" }}><KeyGate /></div>
      <div className="ep-layout">
        <aside className="ep-scenes">
          <BatchRun episode={e} selectedSlotId={slot?.id ?? null} onSelectSlot={(id) => (setSel(id), setView("write"))} refresh={refresh} />
          <div style={{ padding: 10, borderTop: "1px solid var(--border)" }}>
            <Button block size="sm" icon={<Plus />} onClick={async () => (await api(`/api/episodes/${e.id}/slots`, { method: "POST" }), refresh())}>Add slot</Button>
          </div>
        </aside>
        {view === "assemble" ? (
          <Assemble e={e} />
        ) : slot ? (
          <>
            <div className="ep-editor">
              <SlotEditor
                key={slot.id}
                slot={slot}
                presets={presets.data ?? []}
                episodeId={e.id}
                requireCitations={e.require_citations !== false}
                onChange={refresh}
                all={all.data ?? []}
                catalog={catalog}
                catalogError={catalogError}
              />
            </div>
            <aside className="ep-side">
              <SlotTakes slot={slot} onChange={refresh} all={all.data ?? []} />
            </aside>
          </>
        ) : (
          <div className="ep-editor"><Empty icon={<BookOpen />} title="No slots" /></div>
        )}
      </div>
    </>
  );
}
