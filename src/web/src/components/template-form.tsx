// Reusable motion-template form (I04a): camera-template picker, typed §3.1 fields,
// character + locked-look revision selection, voice/script wiring through the existing
// VoiceTakePicker, duration/aspect/resolution controls, the exact-request inspector,
// the reviewed-quote flow and the idempotency-key lifecycle. All paid side effects live
// in the parent's onSubmit — this component only issues free local compile/estimate calls.
// Generate (I04a) and the Episode slot editor (I04b) share it; the exported prop contract
// below is the reuse surface.

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { BookmarkPlus, Camera, ChevronDown, ChevronRight, CircleAlert, Lock, MicOff, RefreshCw, SlidersHorizontal, Sparkles, Trash2, TriangleAlert } from "lucide-react";
import {
  api,
  type CompilePresetResponse,
  type CustomDopPresetDto,
  type DopOpticsDto,
  type EstimatePresetResponse,
  type Job,
  type LookDto,
  type MotionPresetCatalogEntry,
  type MotionTemplateRequest,
  type Preset,
  type ResolutionAdviceDto,
} from "../lib/api";
import {
  DOP_APERTURES,
  DOP_CAMERA_STOCKS,
  DOP_CATEGORIES,
  DOP_LENSES,
  DOP_LIGHTING_STYLES,
  DOP_PRESET_UI_META,
  DOP_TEMPOS,
  type DopCategory,
} from "../../../shared/dop-catalog";
import { chars, usd } from "../lib/format";
import { Button, Chips, Field, Seg, Switch } from "./ui";
import { VoiceTakePicker, type AudioChoice } from "./pickers";
import { TemplateInspect } from "./template-inspect";
import { ResolutionAdvicePanel } from "./resolution-advice";
import { ElementSelectorChipList } from "./elements-vault";
import {
  applyPreset,
  buildTemplateRequest,
  cleanDopOptics,
  codePoints,
  DEFAULT_ACTION,
  DEFAULT_LIGHTING,
  DEFAULT_SETTING,
  DURATION_MAX,
  DURATION_MIN,
  estimateFailed,
  estimateSettled,
  estimateStarted,
  FIELD_LIMITS,
  formStateIdentity,
  freshQuoteFromStaleError,
  initialTemplateFormState,
  LOOK_DEFAULT_NO_CHARACTER,
  LOOK_DEFAULT_WITH_CHARACTER,
  markQuoteStale,
  operationAdmitted,
  operationKeyFor,
  pinnedLookBlockIssues,
  presetMeta,
  renewReview,
  requestChanged,
  reviewedQuoteFrom,
  semanticRequestKey,
  submitReadyQuote,
  quoteExpired,
  type BuiltTemplateRequest,
  type IdempotencyLedger,
  type LookEligibility,
  type PresetSubmitFailure,
  type QuoteFlow,
  type ReviewedQuote,
  type TemplateFormSeed,
  type TemplateFormState,
  type TemplateIssue,
} from "../lib/template-form-state";
import { adaptCharacterLooks, defaultLookChoice, lookEligibilityOf, lookShaPreview, looksUnavailableReason, pendingPinnedLook, pinnedUnavailableLook, type PinnedUnavailableLook, type LooksDoor, type SelectableLook } from "../lib/look-adapter";
import { NextStepHint } from "./next-step-hint";
import { templateNextStep } from "../lib/template-next-step";
import { navigate } from "../lib/router";
import { useStudio } from "./ui";
import "./template.css";

// ---------------------------------------------------------------- exported reuse contract (Episode I04b)

/** Everything a paid submit needs: the exact request, its reviewed quote and the operation key. */
export type TemplateGenerateOperation = { request: MotionTemplateRequest; quote: ReviewedQuote; idempotencyKey: string };

export type TemplateSubmitOutcome = { ok: true; job: Job } | ({ ok: false } & PresetSubmitFailure);

export type TemplateFormSnapshot = {
  state: TemplateFormState;
  /** Current semantic request identity; null while the form cannot build a request. */
  requestKey: string | null;
  /** The exact request the form would submit (metadata pinned to the parent's context). */
  request: MotionTemplateRequest | null;
  /** Reviewed (or stale fresh) quote on screen; null while estimating/unpriced. */
  quote: ReviewedQuote | null;
  /** True when the form holds a reviewed, unexpired quote for exactly this request. */
  ready: boolean;
  /**
   * Click-time planned override for the parent's Voice/Produce flow: the full selected
   * template/look/fields/script/duration/aspect/quality/target with no audioReference (Run
   * generates one voice). Null while the planned action would be invalid.
   */
  plannedTemplate: MotionTemplateRequest | null;
  /** Blocking issues the form is showing (pending-voice audio/duration blockers excluded). */
  blockingIssues: TemplateIssue[];
};

export type TemplateFormProps = {
  catalog: MotionPresetCatalogEntry[];
  seed?: TemplateFormSeed | null;
  context?: { episodeId?: string; slotId?: string; label?: string };
  onChange?: (snapshot: TemplateFormSnapshot) => void;
  onSubmit: (op: TemplateGenerateOperation) => Promise<TemplateSubmitOutcome>;
  onSubmitted?: (job: Job) => void;
  submitLabel?: string;
  /** Parent-level gate (e.g. provider keys); the free inspector stays usable while disabled. */
  disabled?: boolean;
  /**
   * Episode Run mode before a voice exists: the parent will generate the voice first. Suppress
   * the audio/duration blockers that only apply to a standalone video submit; the exact prompt
   * and price are inspected once the queued voice is attached.
   */
  pendingVoice?: boolean;
  /**
   * Planned advice fallback while `pendingVoice` holds: the slot-level free estimate's
   * provisional advice (same 15 s ceiling, rates, context and identity), shown only until the
   * real attached-voice estimate takes over. Null/absent hides it.
   */
  pendingVoiceAdvice?: ResolutionAdviceDto | null;
  engineLabel?: string;
};

function DopMoveIcon({ id }: { id: string }) {
  const meta = DOP_PRESET_UI_META[id];
  return (
    <span className="dop-vec" title={meta ? `${meta.category} (${meta.code})` : id}>
      <svg width="34" height="26" viewBox="0 0 32 24" fill="none" aria-hidden>
        <rect x="1" y="1" width="30" height="22" rx="3" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1" />
        <circle cx="16" cy="12" r="2" fill="currentColor" fillOpacity="0.45" />
        {(meta?.svgPaths ?? ["M8 12 H24"]).map((d, idx) => (
          <path key={idx} d={d} stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
        ))}
      </svg>
      {meta?.code && <span className="dop-code mono">{meta.code}</span>}
    </span>
  );
}

function RatioIcon({ r }: { r: string }) {
  const [w, h] = r.split(":").map(Number);
  const s = 14 / Math.max(w, h);
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
      <rect x={(14 - w * s) / 2 + 0.75} y={(14 - h * s) / 2 + 0.75} width={w * s - 1.5} height={h * s - 1.5} rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

const ASPECTS: MotionTemplateRequest["aspect"][] = ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"];

const FIELD_META: { key: keyof TemplateFormState["fields"]; label: string; placeholder: string; hint: string; cap: number }[] = [
  { key: "action", label: "Action", placeholder: DEFAULT_ACTION, hint: "What the subject is doing.", cap: FIELD_LIMITS.action },
  { key: "setting", label: "Setting", placeholder: DEFAULT_SETTING, hint: "Where the shot happens.", cap: FIELD_LIMITS.setting },
  { key: "lighting", label: "Lighting", placeholder: DEFAULT_LIGHTING, hint: "Light mood and steadiness.", cap: FIELD_LIMITS.lighting },
];

function form0Assumed(seed?: TemplateFormSeed | null): number | null {
  const v = seed?.assumedKeepRate;
  return typeof v === "number" && v > 0 && v <= 1 ? v : null;
}

const audioChoiceOf = (state: TemplateFormState, label: string): AudioChoice =>
  state.audio ? { ...state.audio, label } : null;

export function TemplateForm({ catalog, seed, context, onChange, onSubmit, onSubmitted, submitLabel = "Generate", disabled, pendingVoice, pendingVoiceAdvice = null, engineLabel }: TemplateFormProps) {
  const studio = useStudio();
  const hintId = useId();
  const formRef = useRef<HTMLDivElement>(null);
  const metas = useMemo(() => catalog.map(presetMeta), [catalog]);
  const [form, setForm] = useState<TemplateFormState>(() => initialTemplateFormState(seed));
  const [showPicker, setShowPicker] = useState(!seed?.presetId);
  const [dopCategory, setDopCategory] = useState<"All" | DopCategory>("All");
  const [showOptics, setShowOptics] = useState(() => Boolean(cleanDopOptics(seed?.optics, seed?.presetId)));
  const [customSetups, setCustomSetups] = useState<CustomDopPresetDto[]>([]);
  const [customName, setCustomName] = useState("");
  const [savingCustom, setSavingCustom] = useState(false);
  const [audioLabel, setAudioLabel] = useState<string>("Voice take");

  const [characters, setCharacters] = useState<Preset[] | null>(null);
  const [looksDoor, setLooksDoor] = useState<LooksDoor | null>(null);
  const [looksLoading, setLooksLoading] = useState(false);
  const [looksReason, setLooksReason] = useState<string | null>(null);
  const [pinned, setPinned] = useState<{ id: string; view: PinnedUnavailableLook | null } | null>(null);

  const [compiled, setCompiled] = useState<CompilePresetResponse | null>(null);
  const [estimateView, setEstimateView] = useState<EstimatePresetResponse | null>(null);
  const [assumedText, setAssumedText] = useState(() => (form0Assumed(seed) ? String(+(form0Assumed(seed)! * 100).toFixed(2)) : ""));
  const [assumedError, setAssumedError] = useState<string | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [flow, setFlow] = useState<QuoteFlow>({ phase: "idle", notice: null });
  const [estimateNonce, setEstimateNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const ledgerRef = useRef<IdempotencyLedger>(null);
  const estimateSeq = useRef(0);

  const preset = form.presetId ? metas.find((m) => m.id === form.presetId) ?? null : null;
  const selectedLook: SelectableLook | null = useMemo(
    () => (looksDoor?.status === "ok" ? looksDoor.looks.find((l) => l.id === form.lookRevisionId) ?? null : null),
    [looksDoor, form.lookRevisionId],
  );
  // A nonempty look id that the selectable door does not offer is pinned reuse history
  // (§3.4): pendingPinnedLook blocks until the by-id fetch resolves, so no quote and no
  // submit can form against an unverified identity in the meantime.
  const pinnedView: PinnedUnavailableLook | null =
    form.lookRevisionId && !selectedLook
      ? pinned && pinned.id === form.lookRevisionId && pinned.view
        ? pinned.view
        : pendingPinnedLook(form.lookRevisionId)
      : null;
  const lookEligibility: LookEligibility | null = selectedLook
    ? lookEligibilityOf(selectedLook)
    : pinnedView?.look
      ? lookEligibilityOf(pinnedView.look)
      : null;

  // A pinned id with no resolved record (read pending or revision deleted) blocks the build
  // gate for EVERY template — including the character-optional desk overview — so no request,
  // and therefore no compile, estimate or paid submit, can form against an unverified
  // identity. The R17 planned Run override gates on the SAME condition: the parent's
  // Voice/Produce snapshot can never carry a template a plain submit would refuse.
  const pinnedIssues = pinnedLookBlockIssues(pinnedView);
  const built: BuiltTemplateRequest | null = !preset
    ? null
    : pinnedIssues
      ? { ok: false, issues: pinnedIssues }
      : buildTemplateRequest(form, preset, lookEligibility);
  const request: MotionTemplateRequest | null =
    built?.ok && preset
      ? { ...built.request, ...(context?.episodeId ? { episodeId: context.episodeId } : {}), ...(context?.slotId ? { slotId: context.slotId } : {}), ...(context?.label ? { label: context.label } : {}) }
      : null;
  const requestKey = request ? semanticRequestKey(request) : null;
  const plannedBuilt: BuiltTemplateRequest | null = !preset
    ? null
    : pinnedIssues
      ? { ok: false, issues: pinnedIssues }
      : buildTemplateRequest(form, preset, lookEligibility, { forRunVoice: true });
  const plannedTemplate: MotionTemplateRequest | null =
    plannedBuilt?.ok && preset
      ? { ...plannedBuilt.request, ...(context?.episodeId ? { episodeId: context.episodeId } : {}), ...(context?.slotId ? { slotId: context.slotId } : {}), ...(context?.label ? { label: context.label } : {}) }
      : null;
  const awaitingRunVoice = !!pendingVoice && !form.audio;
  const blockingIssues = built && !built.ok ? built.issues.filter((issue) => !(awaitingRunVoice && (issue.field === "audioReference" || issue.field === "duration"))) : [];

  // ---- lifted state for the parent (Episode persistence), emitted on state change only.
  // The identity is the ACTUAL form state, not the buildable-request key: while a pending
  // voice (or an invalid field) leaves requestKey null, script/action/quality/assumption edits
  // still change the identity and still reach the parent — they would otherwise be suppressed
  // and never persist to the slot.
  const emitRef = useRef<string>("");
  useEffect(() => {
    const ready = requestKey != null && submitReadyQuote(flow, requestKey, now) != null;
    const quote = requestKey && (flow.phase === "reviewed" || flow.phase === "stale") ? flow.quote : null;
    const key = `${formStateIdentity(form)}|${requestKey ?? ""}|${plannedTemplate ? semanticRequestKey(plannedTemplate) : ""}|${quote?.quoteId ?? ""}|${flow.phase}|${ready ? "1" : "0"}`;
    if (emitRef.current === key) return;
    emitRef.current = key;
    onChange?.({ state: form, requestKey, request, quote, ready, plannedTemplate, blockingIssues });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, requestKey, flow, now]);

  // ---- quote-expiry clock while a quote is on screen.
  useEffect(() => {
    if (flow.phase !== "reviewed" && flow.phase !== "stale") return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [flow.phase]);

  // An expired reviewed quote is unusable: kick a fresh estimate (never a submit).
  useEffect(() => {
    if (flow.phase === "reviewed" && quoteExpired(flow.quote, Date.now())) setEstimateNonce((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flow, now]);

  // ---- legacy character list (GET /api/presets) + custom DoP setups — read-only, once.
  useEffect(() => {
    let alive = true;
    api<{ presets: Preset[] }>("/api/presets")
      .then((r) => alive && setCharacters(r.presets))
      .catch(() => alive && setCharacters([]));
    api<{ customPresets?: CustomDopPresetDto[] }>("/api/dop-presets")
      .then((r) => alive && setCustomSetups(r.customPresets ?? []))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // ---- looks for the selected character (I06a door); degraded when unavailable.
  useEffect(() => {
    if (!form.characterId) {
      setLooksDoor(null);
      setLooksReason(null);
      return;
    }
    let alive = true;
    setLooksLoading(true);
    setLooksReason(null);
    api(`/api/presets/${encodeURIComponent(form.characterId)}/looks`)
      .then((r) => {
        if (!alive) return;
        const door = adaptCharacterLooks(r);
        setLooksDoor(door);
        setLooksLoading(false);
      })
      .catch((e: { status?: number; code?: string }) => {
        if (!alive) return;
        setLooksDoor(null);
        setLooksLoading(false);
        setLooksReason(looksUnavailableReason((e as { status?: number }).status, (e as { code?: string }).code));
      });
    return () => {
      alive = false;
    };
  }, [form.characterId]);

  // §3.4 reuse pinning: a saved look id the selectable door no longer offers (archived or
  // deleted history) is resolved by id through the existing read-only GET so the exact
  // original name/revision stays on screen. Free call; the id itself is never swapped out.
  useEffect(() => {
    const id = form.lookRevisionId;
    if (!id || (looksDoor?.status === "ok" && looksDoor.looks.some((l) => l.id === id))) {
      setPinned(null);
      return;
    }
    let alive = true;
    setPinned({ id, view: null });
    api<{ look: LookDto }>(`/api/character-looks/${encodeURIComponent(id)}`)
      .then((r) => {
        if (alive) setPinned({ id, view: pinnedUnavailableLook(id, r.look) });
      })
      .catch((e: { status?: number }) => {
        if (!alive) return;
        const gone = pinnedUnavailableLook(id, null);
        setPinned({
          id,
          view:
            (e as { status?: number }).status === 404
              ? gone
              : { ...gone, reason: `Saved look revision ${id} could not be loaded — check that the studio is running, then reopen this reuse. Choose an available locked look below.` },
        });
      });
    return () => {
      alive = false;
    };
  }, [form.lookRevisionId, looksDoor]);

  // Default to the character's default look when it can back a shot — but a nonempty
  // saved/selected look id is pinned (§3.1/§3.4): it is never replaced automatically, so
  // reuse of archived or deleted history stays explicit instead of silently becoming the
  // current default. An explicit character change clears the id first, so the new
  // character's default then applies.
  useEffect(() => {
    if (looksDoor?.status !== "ok") return;
    setForm((f) => {
      const chosen = defaultLookChoice(looksDoor.looks, f.lookRevisionId);
      return chosen === (f.lookRevisionId ?? null) ? f : { ...f, lookRevisionId: chosen };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [looksDoor]);

  // ---- free compile + estimate, debounced, race-guarded by requestKey + sequence.
  useEffect(() => {
    const seq = ++estimateSeq.current; // every run supersedes any in-flight response, including invalidation runs
    if (!requestKey) {
      setCompiled(null);
      setEstimateView(null);
      setInspectError(null);
      setFlow((f) => requestChanged(f));
      return;
    }
    setFlow((f) => requestChanged(f));
    const key = requestKey;
    const t = setTimeout(async () => {
      setFlow((f) => estimateStarted(f, key));
      try {
        const body = { ...request } as unknown as Record<string, unknown>;
        const [compileRes, estimateRes] = await Promise.all([
          api<CompilePresetResponse>("/api/presets/compile", { body }),
          api<EstimatePresetResponse>("/api/estimate/preset", { body }),
        ]);
        if (estimateSeq.current !== seq) return; // a newer request superseded this response
        setCompiled(compileRes);
        setEstimateView(estimateRes);
        setInspectError(null);
        setFlow((f) => estimateSettled(f, key, reviewedQuoteFrom(estimateRes)));
      } catch (e) {
        if (estimateSeq.current !== seq) return;
        setCompiled(null);
        setEstimateView(null);
        const message = (e as Error).message || "The request could not be compiled.";
        setInspectError(message);
        setFlow((f) => estimateFailed(f, key, message));
      }
    }, 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, estimateNonce]);

  // ---------------------------------------------------------------- handlers

  const patch = useCallback((p: Partial<TemplateFormState>) => setForm((f) => ({ ...f, ...p })), []);
  const patchField = useCallback(
    (key: keyof TemplateFormState["fields"], value: string) => setForm((f) => ({ ...f, fields: { ...f.fields, [key]: value } })),
    [],
  );
  const patchOptics = useCallback(
    (p: Partial<DopOpticsDto>) =>
      setForm((f) => ({
        ...f,
        optics: { ...(f.optics ?? {}), ...p },
      })),
    [],
  );

  const activeOptics = cleanDopOptics(form.optics, form.presetId);
  const activeOpticsCount = activeOptics ? Object.keys(activeOptics).length : 0;
  const filteredMetas = useMemo(
    () => (dopCategory === "All" ? metas : metas.filter((m) => DOP_PRESET_UI_META[m.id]?.category === dopCategory)),
    [metas, dopCategory],
  );

  const loadCustomSetup = (setup: CustomDopPresetDto) => {
    const meta = metas.find((m) => m.id === setup.motionPresetId);
    setForm((f) => ({
      ...f,
      presetId: setup.motionPresetId,
      optics: { ...setup.optics },
      aspect: setup.aspect ?? meta?.defaultAspect ?? f.aspect,
      durationMode: "explicit",
      durationSeconds: setup.duration ?? meta?.defaultDuration ?? f.durationSeconds,
      fields: {
        action: setup.fields.action ?? f.fields.action,
        setting: setup.fields.setting ?? f.fields.setting,
        lighting: setup.fields.lighting ?? f.fields.lighting,
        look: setup.fields.look ?? f.fields.look,
        foreground: meta?.hasForeground ? setup.fields.foreground ?? f.fields.foreground : "",
      },
    }));
    setShowPicker(false);
    if (Object.keys(setup.optics ?? {}).length > 0) setShowOptics(true);
  };

  const saveCurrentSetup = async () => {
    if (!preset || !customName.trim() || savingCustom) return;
    setSavingCustom(true);
    try {
      const res = await api<{ preset: CustomDopPresetDto }>("/api/dop-presets", {
        method: "POST",
        body: {
          name: customName.trim(),
          motionPresetId: preset.id,
          motionPresetVersion: preset.version,
          optics: activeOptics ?? {},
          fields: form.fields,
          aspect: form.aspect,
          duration: form.durationMode === "explicit" ? form.durationSeconds : preset.defaultDuration,
        },
      });
      setCustomSetups((prev) => [res.preset, ...prev.filter((p) => p.id !== res.preset.id)]);
      setCustomName("");
      studio.toast(`Saved DoP setup “${res.preset.name}”`, "success");
    } catch (e) {
      studio.toast((e as Error).message || "Could not save DoP setup", "error");
    } finally {
      setSavingCustom(false);
    }
  };

  const removeCustomSetup = async (id: string) => {
    try {
      await api(`/api/dop-presets/${encodeURIComponent(id)}`, { method: "DELETE" });
      setCustomSetups((prev) => prev.filter((p) => p.id !== id));
    } catch (e) {
      studio.toast((e as Error).message || "Could not delete DoP setup", "error");
    }
  };

  const changeAssumed = (value: string) => {
    setAssumedText(value);
    const trimmed = value.trim();
    if (!trimmed) {
      setAssumedError(null);
      patch({ assumedKeepRate: null });
      return;
    }
    const percent = Number(trimmed);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
      setAssumedError("Enter a share between 0 and 100%.");
      return;
    }
    setAssumedError(null);
    patch({ assumedKeepRate: percent / 100 });
  };

  const choosePreset = (id: string) => {
    const meta = metas.find((m) => m.id === id);
    if (!meta) return;
    setForm((f) => applyPreset(f, meta));
    setShowPicker(false);
    setSubmitNotice(null);
  };

  const onAudioChange = (choice: AudioChoice) => {
    setForm((f) => ({
      ...f,
      audio: choice ? ("jobId" in choice && choice.jobId ? { jobId: choice.jobId } : choice.path ? { path: choice.path } : null) : null,
      // "Match voice" is only meaningful with a take; removing one falls back to explicit.
      durationMode: !choice && f.durationMode === "auto" ? "explicit" : f.durationMode,
      // First take attached: deliver the voice take by default; without audio H3 audio is the only option.
      deliverySoundtrack: choice ? (f.audio ? f.deliverySoundtrack : "voice") : "h3",
    }));
    setAudioLabel(choice?.label ?? "Voice take");
  };

  const submit = async () => {
    if (!request || !requestKey || busy) return;
    const quote = submitReadyQuote(flow, requestKey, Date.now());
    if (!quote) return;
    const { key, ledger } = operationKeyFor(ledgerRef.current, requestKey, () => crypto.randomUUID());
    ledgerRef.current = ledger;
    setBusy(true);
    setSubmitNotice(null);
    let outcome: TemplateSubmitOutcome;
    try {
      outcome = await onSubmit({ request, quote, idempotencyKey: key });
    } catch (e) {
      outcome = { ok: false, status: 0, body: { code: "NETWORK", message: (e as Error).message, retryable: true } };
    }
    setBusy(false);
    if (outcome.ok) {
      ledgerRef.current = operationAdmitted();
      setFlow({ phase: "idle", notice: "Queued. Re-review the fresh quote for another take." });
      setEstimateNonce((n) => n + 1);
      onSubmitted?.(outcome.job);
      return;
    }
    const fresh = freshQuoteFromStaleError(outcome);
    if (fresh) {
      setFlow((f) => markQuoteStale(f, fresh.quote, fresh.reason));
      return;
    }
    if (outcome.body?.code === "SAVE_FAILED") {
      setSubmitNotice(`${outcome.body.message ?? "The slot configuration could not be saved."} Nothing was submitted; retry the free save, then Generate again.`);
      return;
    }
    if (outcome.status === 0 || outcome.status >= 500 || outcome.body?.retryable) {
      setSubmitNotice(
        "Submission outcome unknown — the operation key is kept, so pressing Generate again cannot pay twice.",
      );
      return;
    }
    setSubmitNotice(outcome.body?.message ? `${outcome.body.message}${outcome.body.fields?.length ? ` (${outcome.body.fields.join(", ")})` : ""}` : "The request was rejected.");
  };

  // ---------------------------------------------------------------- derived UI bits

  const quote = submitReadyQuote(flow, requestKey ?? "", now);
  // Planned advice fallback: only while a pending voice blocks the real request/estimate, and
  // only from the slot-level provisional estimate (same 15 s ceiling/rates/context/identity).
  const plannedAdvice = awaitingRunVoice ? pendingVoiceAdvice ?? null : null;
  const adviceInView = estimateView?.resolutionAdvice ?? plannedAdvice;
  const fieldIssueFor = (field: string) => blockingIssues.find((i) => i.field === field)?.message;
  const hasLook = !!selectedLook;
  const lookPlaceholder = hasLook ? LOOK_DEFAULT_WITH_CHARACTER : LOOK_DEFAULT_NO_CHARACTER;
  const canSubmit = !!quote && !disabled && !busy && !blockingIssues.length;
  const nextStep = canSubmit ? null : templateNextStep({
    hasTemplate: !!preset, issues: blockingIssues,
    onlyDraftLooks: !!form.characterId && looksDoor?.status === "ok" &&
      looksDoor.looks.length > 0 && looksDoor.looks.every((look) => look.state === "draft"),
    statusLoaded: !!studio.status, minimaxConnected: !!studio.status?.keys.minimax.present,
    elevenlabsConnected: !!studio.status?.keys.elevenlabs.present,
    busy, stale: flow.phase === "stale", estimateError: inspectError, reviewed: !!quote,
  });
  const actOnNextStep = (id: string) => {
    if (id === "template") {
      setShowPicker(true);
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLButtonElement>(".tpl-card")?.focus());
    }
    else if (id === "characters") navigate("/characters");
    else if (id === "connect-minimax") studio.connect("minimax");
    else if (id === "connect-elevenlabs") studio.connect("elevenlabs");
    else if (id === "review-price") formRef.current?.querySelector<HTMLButtonElement>("[data-review-price]")?.focus();
    else if (id === "retry-price") setEstimateNonce((n) => n + 1);
    else if (id.startsWith("field:")) formRef.current?.querySelector<HTMLElement>(`[data-template-field="${id.slice(6)}"]`)?.focus();
  };

  return (
    <div className="tpl-form" ref={formRef}>
      <div className="tool-scroll">
        <div className="row between">
          <span className="row">
            <Camera size={18} />
            <span className="strong" style={{ fontSize: 15 }}>Camera template</span>
          </span>
          <span className="badge accent">{engineLabel ?? "MiniMax-H3"}</span>
        </div>

        {showPicker || !preset ? (
          <div className="panel-section">
            <div className="panel-title">
              <span>Pick one camera move</span>
              <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>
                {filteredMetas.length} of {metas.length} moves
              </span>
            </div>
            <div className="dop-cats">
              {(["All", ...DOP_CATEGORIES] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`dop-cat ${dopCategory === cat ? "on" : ""}`}
                  onClick={() => setDopCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
            {customSetups.length > 0 && (
              <div className="dop-saved-bar">
                <span className="xs faint">Saved DoP rigs:</span>
                <div className="row wrap" style={{ gap: 5 }}>
                  {customSetups.map((cs) => (
                    <span key={cs.id} className="dop-saved-chip">
                      <button type="button" className="dop-saved-load" onClick={() => loadCustomSetup(cs)}>
                        {cs.name}
                      </button>
                      <button type="button" className="dop-saved-del" aria-label={`Delete ${cs.name}`} onClick={() => removeCustomSetup(cs.id)}>
                        <Trash2 size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}
            <div className="tpl-cards">
              {filteredMetas.map((m) => (
                <button key={m.id} type="button" className={`tpl-card ${form.presetId === m.id ? "on" : ""}`} onClick={() => choosePreset(m.id)}>
                  <span className="tpl-card-head">
                    <span className="tpl-card-main">
                      <DopMoveIcon id={m.id} />
                      <span className="tpl-card-titles">
                        <span className="tpl-card-name">{m.name}</span>
                        <span className="tpl-card-cat">{DOP_PRESET_UI_META[m.id]?.category ?? "Cinema"}</span>
                      </span>
                    </span>
                    <span className="badge outline num" style={{ flexShrink: 0 }}>
                      {m.defaultDuration}s · {m.defaultAspect}
                    </span>
                  </span>
                  <span className="xs muted" style={{ lineHeight: 1.45 }}>{m.description}</span>
                  <span className="tpl-card-foot">
                    <span className="xs faint">
                      {m.requiresCharacter ? "Needs a locked look" : "Works without a character"}
                    </span>
                    <span className="xs mono" style={{ color: "var(--accent-text)" }}>Select rig →</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="panel-section">
            <div className="tpl-selected">
              <span className="row" style={{ gap: 10, minWidth: 0 }}>
                <DopMoveIcon id={preset.id} />
                <span className="stack" style={{ gap: 2, minWidth: 0 }}>
                  <span className="strong" style={{ fontSize: 13.5 }}>{preset.name}</span>
                  <span className="xs faint">{preset.description}</span>
                </span>
              </span>
              <Button variant="ghost" size="sm" onClick={() => setShowPicker(true)}>Change</Button>
            </div>
            <div className="xs faint">Camera direction is a request; review the take.</div>
          </div>
        )}

        {preset && (
          <>
            <div className="panel-section">
              <div className="panel-title"><span>Character & locked look</span></div>
              <select
                data-template-field="lookRevisionId"
                aria-label="Character"
                className="select"
                value={form.characterId ?? ""}
                onChange={(e) => patch({ characterId: e.target.value || null, lookRevisionId: null })}
              >
                <option value="">
                  {preset.requiresCharacter ? "Choose a character…" : "No character (hands only)"}
                </option>
                {(characters ?? []).map((c) => (
                  <option key={c.id} value={c.id}>{c.name}{c.role ? ` · ${c.role}` : ""}</option>
                ))}
              </select>

              {preset.requiresCharacter && !form.characterId && (
                <div className="field-hint">{preset.name} needs a locked character look — pick a character to continue.</div>
              )}

              {form.characterId && (
                <div className="stack sm">
                  {looksLoading && <div className="xs faint">Loading locked looks…</div>}
                  {looksReason && <div className="field-error"><CircleAlert size={13} /> {looksReason}</div>}
                  {pinnedView && (
                    <div className="stack" style={{ gap: 4 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <TriangleAlert size={13} style={{ color: "var(--warning)", flex: "none" }} />
                        <span className="xs" style={{ color: "var(--warning)" }}>
                          Reuse keeps the saved look selected:{" "}
                          {pinnedView.look ? `“${pinnedView.look.displayName}” · rev ${pinnedView.look.revision}` : `revision ${pinnedView.revisionId}`}.
                        </span>
                      </div>
                      <div className="xs faint">{pinnedView.reason}</div>
                    </div>
                  )}
                  {looksDoor?.status === "ok" && (
                    looksDoor.looks.length ? (
                      <div className="stack sm">
                        {looksDoor.looks.map((l) => (
                          <button
                            key={l.id}
                            type="button"
                            className={`tpl-look ${form.lookRevisionId === l.id ? "on" : ""}`}
                            disabled={!l.selectable}
                            onClick={() => patch({ lookRevisionId: l.id })}
                          >
                            <span className="row between" style={{ width: "100%" }}>
                              <span className="row" style={{ gap: 7 }}>
                                {l.locked ? <Lock size={12} className="faint" /> : <CircleAlert size={12} className="faint" />}
                                <span className="strong" style={{ fontSize: 12.5 }}>{l.displayName}</span>
                                <span className="badge outline num">rev {l.revision}</span>
                                {l.isDefault && <span className="badge info">Default</span>}
                              </span>
                              <span className="xs faint num">{l.images.length}/9</span>
                            </span>
                            <span className="tpl-thumbs">
                              {l.images.map((img) =>
                                img.url ? (
                                  <span key={img.ordinal} className="tpl-thumb" title={`${img.ordinal}. ${img.displayName} · ${img.sha256 ?? ""}`}>
                                    <img src={img.url} alt={img.displayName} loading="lazy" />
                                    <i className="num">{img.ordinal}</i>
                                  </span>
                                ) : (
                                  <span key={img.ordinal} className="tpl-thumb missing" title={img.issue ?? `${img.displayName} — missing`}>
                                    <TriangleAlert size={12} />
                                    <i className="num">{img.ordinal}</i>
                                  </span>
                                ),
                              )}
                            </span>
                            {l.blockers.map((b) => (
                              <span key={b} className="xs" style={{ color: "var(--warning)" }}>{b}</span>
                            ))}
                            {l.warnings.map((w) => (
                              <span key={w} className="xs faint">Studio guidance: {w}</span>
                            ))}
                            {form.lookRevisionId === l.id && (l.continuityNotes || l.visualLook) && (
                              <span className="xs faint" style={{ whiteSpace: "pre-wrap" }}>
                                {l.continuityNotes ? `Notes: ${l.continuityNotes}` : ""}{l.continuityNotes && l.visualLook ? "\n" : ""}{l.visualLook ? `Visual style: ${l.visualLook}` : ""}
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="xs faint">No looks yet — create and lock one in Characters.</div>
                    )
                  )}
                  {selectedLook && (
                    <div className="xs faint">
                      Order is fixed as locked: {selectedLook.images.map((i, idx) => `${i.ordinal}:${lookShaPreview(i.sha256)}${idx < selectedLook.images.length - 1 ? " · " : ""}`)}
                    </div>
                  )}
                </div>
              )}
              <ElementSelectorChipList
                selectedIds={form.elementRevisionIds ?? []}
                onChange={(ids) => patch({ elementRevisionIds: ids })}
              />
            </div>

            <div className="panel-section">
              <div className="panel-title"><span>Shot fields</span><span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>single line · exact text goes to the prompt</span></div>
              {FIELD_META.map((f) => (
                <Field key={f.key} label={f.label} hint={f.hint} error={fieldIssueFor(`fields.${f.key}`)} aside={<span className="xs faint num">{codePoints(form.fields[f.key])}/{f.cap}</span>}>
                  <input data-template-field={`fields.${f.key}`} className="input" value={form.fields[f.key]} placeholder={f.placeholder} onChange={(e) => patchField(f.key, e.target.value)} />
                </Field>
              ))}
              {preset.hasForeground && (
                <Field label="Foreground object" hint="The prop the shot starts on." error={fieldIssueFor("fields.foreground")} aside={<span className="xs faint num">{codePoints(form.fields.foreground)}/{FIELD_LIMITS.foreground}</span>}>
                  <input data-template-field="fields.foreground" className="input" value={form.fields.foreground} placeholder="e.g. a weathered leather notebook" onChange={(e) => patchField("foreground", e.target.value)} />
                </Field>
              )}
              <Field
                label="Look"
                hint={`Optional override of the visual style. Default: “${lookPlaceholder}”. Identity and wardrobe always come from the locked look.`}
                error={fieldIssueFor("fields.look")}
                aside={<span className="xs faint num">{codePoints(form.fields.look)}/{FIELD_LIMITS.look}</span>}
              >
                <input data-template-field="fields.look" className="input" value={form.fields.look} placeholder={lookPlaceholder} onChange={(e) => patchField("look", e.target.value)} />
              </Field>
            </div>

            <div className="panel-section">
              <div className="dop-optics-box">
                <button type="button" className="dop-optics-head" onClick={() => setShowOptics((v) => !v)}>
                  <span className="row" style={{ gap: 7 }}>
                    {showOptics ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <SlidersHorizontal size={13} />
                    <span className="strong" style={{ fontSize: 12.5 }}>DoP Optical & Rig Setup</span>
                  </span>
                  <span className={`badge ${activeOpticsCount > 0 ? "info" : "outline"} num`}>
                    {activeOpticsCount > 0 ? `${activeOpticsCount} active` : "Default rig"}
                  </span>
                </button>
                {showOptics && (
                  <div className="dop-optics-body">
                    <div className="dop-grid">
                      <label className="stack" style={{ gap: 4 }}>
                        <span className="xs muted">Camera Stock</span>
                        <select
                          aria-label="Camera Stock"
                          className="select"
                          value={form.optics?.cameraStock ?? ""}
                          onChange={(e) => patchOptics({ cameraStock: (e.target.value || undefined) as DopOpticsDto["cameraStock"] })}
                        >
                          <option value="">Template default</option>
                          {DOP_CAMERA_STOCKS.map((o) => (
                            <option key={o.id} value={o.id}>{o.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="stack" style={{ gap: 4 }}>
                        <span className="xs muted">Lens Glass</span>
                        <select
                          aria-label="Lens Glass"
                          className="select"
                          value={form.optics?.lens ?? ""}
                          onChange={(e) => patchOptics({ lens: (e.target.value || undefined) as DopOpticsDto["lens"] })}
                        >
                          <option value="">Template default</option>
                          {DOP_LENSES.map((o) => (
                            <option key={o.id} value={o.id}>{o.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="stack" style={{ gap: 4 }}>
                        <span className="xs muted">Aperture / DoF</span>
                        <select
                          aria-label="Aperture"
                          className="select"
                          value={form.optics?.aperture ?? ""}
                          onChange={(e) => patchOptics({ aperture: (e.target.value || undefined) as DopOpticsDto["aperture"] })}
                        >
                          <option value="">Template default</option>
                          {DOP_APERTURES.map((o) => (
                            <option key={o.id} value={o.id}>{o.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="stack" style={{ gap: 4 }}>
                        <span className="xs muted">Lighting Style</span>
                        <select
                          aria-label="Lighting Style"
                          className="select"
                          value={form.optics?.lightingStyle ?? ""}
                          onChange={(e) => patchOptics({ lightingStyle: (e.target.value || undefined) as DopOpticsDto["lightingStyle"] })}
                        >
                          <option value="">Template default</option>
                          {DOP_LIGHTING_STYLES.map((o) => (
                            <option key={o.id} value={o.id}>{o.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="stack" style={{ gap: 4 }}>
                        <span className="xs muted">Camera Pacing</span>
                        <select
                          aria-label="Camera Pacing"
                          className="select"
                          value={form.optics?.tempo ?? ""}
                          onChange={(e) => patchOptics({ tempo: (e.target.value || undefined) as DopOpticsDto["tempo"] })}
                        >
                          <option value="">Template default</option>
                          {DOP_TEMPOS.map((o) => (
                            <option key={o.id} value={o.id}>{o.label}</option>
                          ))}
                        </select>
                      </label>
                      <label className="stack" style={{ gap: 4 }}>
                        <span className="xs muted">2nd-Beat Move (Stacked)</span>
                        <select
                          aria-label="2nd-Beat Move"
                          className="select"
                          value={form.optics?.secondaryMoveId ?? ""}
                          onChange={(e) => patchOptics({ secondaryMoveId: e.target.value || undefined })}
                        >
                          <option value="">Single move only</option>
                          {metas
                            .filter((m) => m.id !== preset.id)
                            .map((m) => (
                              <option key={m.id} value={m.id}>{m.name}</option>
                            ))}
                        </select>
                      </label>
                    </div>
                    <div className="row between wrap" style={{ gap: 8 }}>
                      <div className="row" style={{ gap: 6, flex: 1, minWidth: 180 }}>
                        <input
                          className="input"
                          style={{ height: 30, fontSize: 12 }}
                          placeholder="Save rig preset as (e.g. Noir Anamorphic Push)…"
                          value={customName}
                          onChange={(e) => setCustomName(e.target.value)}
                        />
                        <Button size="sm" variant="ghost" icon={<BookmarkPlus size={13} />} disabled={!customName.trim() || savingCustom} onClick={saveCurrentSetup}>
                          Save rig
                        </Button>
                      </div>
                      {activeOpticsCount > 0 && (
                        <Button size="sm" variant="ghost" onClick={() => patch({ optics: {} })}>
                          Reset optics
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="panel-section">
              <div className="panel-title"><span>Speaking</span></div>
              <div className="row between">
                <span className="row" style={{ gap: 8 }}>
                  <Switch on={form.speaking} onChange={(v) => patch({ speaking: v })} label="Speaking" />
                  <span className="small muted">{form.speaking ? "Voice-driven shot" : "Non-speaking shot"}</span>
                </span>
                {!form.speaking && <span className="xs faint row" style={{ gap: 5 }}><MicOff size={12} />No reference dialogue</span>}
              </div>
              {form.speaking ? (
                <>
                  <div data-template-field="audioReference" tabIndex={-1}><VoiceTakePicker value={audioChoiceOf(form, audioLabel)} onChange={onAudioChange} /></div>
                  {awaitingRunVoice && (
                    <div className="xs faint">
                      Produce runs the voice first; the exact dialogue prompt and duration are inspected once the queued take is attached.
                    </div>
                  )}
                  {!hasLook && (
                    <div className="xs" style={{ color: "var(--warning)" }}>
                      A no-character desk overview is text-only — pick a character look to speak.
                    </div>
                  )}
                  <Field
                    label="Line (script)"
                    hint="Reference dialogue for the voice take; the voice is generated from it, not automated here."
                    error={fieldIssueFor("script") ?? fieldIssueFor("audioReference")}
                    aside={<span className="xs faint num">{chars(form.script)}/{FIELD_LIMITS.script}</span>}
                  >
                    <textarea data-template-field="script" className="textarea" rows={3} value={form.script} placeholder="What the speaker says…" onChange={(e) => patch({ script: e.target.value })} />
                  </Field>
                  {form.audio && (
                    <div className="row between">
                      <span className="xs faint">Delivery soundtrack</span>
                      <Seg
                        value={form.deliverySoundtrack}
                        onChange={(v) => patch({ deliverySoundtrack: v })}
                        options={[
                          { value: "voice", label: "Voice take" },
                          { value: "h3", label: "H3 audio" },
                        ]}
                      />
                    </div>
                  )}
                </>
              ) : (
                (form.script || form.audio) && (
                  <div className="stack sm">
                    <div className="xs" style={{ color: "var(--warning)" }}>Clear the saved dialogue to continue without a reference voice. H3’s own generated audio remains the soundtrack.</div>
                    <Button size="sm" variant="ghost" onClick={() => patch({ script: "", audio: null, deliverySoundtrack: "h3" })}>Clear saved dialogue</Button>
                  </div>
                )
              )}
            </div>

            <div className="panel-section">
              <div data-template-field="duration" tabIndex={-1} className="panel-title"><span>Duration</span>{form.audio ? <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>auto matches the voice</span> : null}</div>
              <Chips
                value={form.durationMode === "auto" ? "auto" : String(form.durationSeconds)}
                onChange={(v) => (v === "auto" ? patch({ durationMode: "auto" }) : patch({ durationMode: "explicit", durationSeconds: Number(v) }))}
                options={[
                  ...(form.audio ? [{ value: "auto", label: "Match voice" }] : []),
                  ...Array.from({ length: DURATION_MAX - DURATION_MIN + 1 }, (_, i) => i + DURATION_MIN).map((d) => ({ value: String(d), label: `${d}s` })),
                ]}
              />
              {fieldIssueFor("duration") && <div className="field-error"><CircleAlert size={13} /> {fieldIssueFor("duration")}</div>}
            </div>

            <div className="panel-section">
              <div className="panel-title"><span>Aspect ratio</span></div>
              <Chips
                value={form.aspect}
                onChange={(v) => patch({ aspect: v })}
                options={ASPECTS.map((r) => ({ value: r, label: r, icon: <RatioIcon r={r} /> }))}
              />
            </div>

            <div className="panel-section">
              <div data-template-field="targetResolution" tabIndex={-1} className="panel-title"><span>Quality</span></div>
              <Seg
                block
                value={form.resolutionPolicy}
                onChange={(v) => patch({ resolutionPolicy: v, targetResolution: v === "direct_2k" ? "2K" : form.targetResolution })}
                options={[
                  { value: "preview_first", label: "Preview 768P" },
                  { value: "direct_2k", label: "Direct 2K" },
                ]}
              />
              <Chips
                value={form.targetResolution}
                onChange={(v) => patch({ targetResolution: v, resolutionPolicy: v === "768P" ? "preview_first" : form.resolutionPolicy })}
                options={[
                  { value: "2K", label: "Finish at 2K" },
                  { value: "768P", label: "768P only", disabled: form.resolutionPolicy === "direct_2k" },
                ]}
              />
              <div className="xs faint">Preview creates at 768P; request an Upgrade explicitly for an eligible take. Direct creates at 2K.</div>
            </div>

            <ResolutionAdvicePanel
              advice={adviceInView}
              basisNote={
                plannedAdvice
                  ? "Priced on the provisional 15 s pending-voice worst case; the exact amounts resolve once the queued voice take lands."
                  : undefined
              }
              currentChoice={form.resolutionPolicy === "direct_2k" ? "direct2K" : "preview768"}
              assumed={assumedText}
              onAssumedChange={changeAssumed}
              assumedError={assumedError}
              disabled={disabled}
              onUseRecommendation={(choice) =>
                patch({
                  resolutionPolicy: choice === "direct2K" ? "direct_2k" : "preview_first",
                  ...(choice === "direct2K" ? { targetResolution: "2K" } : {}),
                })
              }
            />

            <TemplateInspect compiled={compiled} flow={flow} now={now} error={inspectError} />
          </>
        )}
      </div>

      <div className="tool-foot">
        {flow.phase === "stale" && (
          <div className="tpl-stale">
            <div className="row" style={{ gap: 7 }}>
              <TriangleAlert size={14} style={{ color: "var(--warning)", flex: "none" }} />
              <span className="small">
                Quote updated{flow.previousUsd != null ? `: ${usd(flow.previousUsd)} → ${usd(flow.quote.totalUsd)}` : `: ${usd(flow.quote.totalUsd)}`}. Review the new price before submitting.
              </span>
            </div>
            <Button data-review-price variant="default" size="sm" icon={<RefreshCw />} onClick={() => setFlow((f) => renewReview(f))}>
              Accept updated price
            </Button>
          </div>
        )}

        {quote ? (
          <div className="cost-line">
            <span>
              Estimated cost
              {quote.expiresAt - now > 0 ? <span className="xs faint"> · quote valid {Math.max(0, Math.floor((quote.expiresAt - now) / 1000))}s</span> : <span className="xs" style={{ color: "var(--warning)" }}> · quote expired, refreshing…</span>}
            </span>
            <strong className="num">{usd(quote.totalUsd)}</strong>
          </div>
        ) : flow.phase === "estimating" ? (
          <div className="cost-line"><span>Compiling exact request…</span></div>
        ) : (
          <div className="cost-line"><span>{preset ? (awaitingRunVoice ? "Produce runs the voice first, then prices the exact video." : "Complete the form to price the shot") : "Pick a camera template"}</span></div>
        )}

        {blockingIssues.length > 0 && preset && (
          <div className="stack" style={{ gap: 4 }}>
            {blockingIssues.slice(0, 3).map((i) => (
              <div key={`${i.field}-${i.message}`} className="field-error"><CircleAlert size={13} /> {i.message}</div>
            ))}
          </div>
        )}

        {flow.phase === "idle" && flow.notice && <div className="xs faint">{flow.notice}</div>}
        {submitNotice && (
          <div className="field-error"><CircleAlert size={13} /> {submitNotice}</div>
        )}

        {flow.phase === "reviewed" && quote && quote.expiresAt - now <= 0 && (
          <div className="xs" style={{ color: "var(--warning)" }}>The quote expired — a fresh one is being requested.</div>
        )}

        <NextStepHint id={hintId} step={nextStep} onAction={actOnNextStep} />
        <Button aria-describedby={nextStep ? hintId : undefined} variant="primary" size="lg" block loading={busy} disabled={!canSubmit} icon={<Sparkles />} onClick={submit}>
          {submitLabel}
          {quote && <span className="cost num">Est. {usd(quote.totalUsd)}</span>}
        </Button>
      </div>
    </div>
  );
}
