import { useEffect, useState } from "react";
import type { VoiceSettingsByModel } from "../lib/api";
import { Button, Seg } from "./ui";
import { VoicePicker } from "./pickers";
import {
  LOOK_VOICE_MODEL_IDS,
  LOOK_VOICE_MODEL_LABELS,
  VOICE_SETTING_FIELDS,
  applyCharacterVoiceSetting,
  applyVoiceSetting,
  readCharacterVoiceSetting,
  readVoiceSetting,
  resolvedVoiceSetting,
  voiceSettingsProblem,
  type CharacterSettingState,
  type LookVoiceModelId,
  type VoiceSettingField,
  type VoiceSettingState,
} from "../lib/looks";

// §3.2 voice settings, one shared control design for both levels:
// - look level: an optional voice picker (null inherits the character default) and, per resolved
//   REST model, stability / similarity_boost with three states — Inherit (field absent) /
//   Provider default (explicit null) / Override (number in [0,1]).
// - character level (I06b2, PATCH /api/presets/:id voice_settings_by_model): the same rows with
//   two states — Provider default (field omitted) / Override — because there is nothing above a
//   character to inherit.
// No invented default values: Override requires an explicitly entered number. v4_turbo is a
// websocket model and is never offered. Nothing in this section submits voice or video.

const FIELD_LABELS: Record<VoiceSettingField, string> = { stability: "Stability", similarity_boost: "Similarity boost" };

export function LookVoiceSection({
  level = "look",
  voiceId,
  onVoiceId,
  settingsByModel,
  onSettings,
  disabled,
  characterVoiceId,
  characterVoiceName,
  characterSettings,
  onProblem,
}: {
  level?: "look" | "character";
  voiceId?: string | null;
  onVoiceId?: (id: string | null) => void;
  settingsByModel: VoiceSettingsByModel;
  onSettings: (next: VoiceSettingsByModel) => void;
  disabled?: boolean;
  characterVoiceId?: string | null;
  characterVoiceName?: string | null;
  /** Character-level defaults used as the inheritance basis for look-level effective values. */
  characterSettings?: VoiceSettingsByModel | null;
  /** Latest blocking problem (invalid override entry), reported so the parent can block Save. */
  onProblem?: (msg: string | null) => void;
}) {
  const isLook = level === "look";
  const [model, setModel] = useState<LookVoiceModelId>("eleven_v4");
  /** Raw Override inputs per `${model}.${field}` — an Override with no number yet is not stored. */
  const [raw, setRaw] = useState<Record<string, string>>({});

  const draftConfig = { voiceId: voiceId ?? null, settingsByModel };

  let problem = voiceSettingsProblem(settingsByModel);
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value === undefined) continue;
    const parsed = Number(value);
    if (value.trim() === "" || !Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      problem = problem ?? `${key.replace(".", " · ")}: enter a number between 0 and 1.`;
    }
  }
  useEffect(() => onProblem?.(problem), [problem]); // eslint-disable-line react-hooks/exhaustive-deps

  const readField = (field: VoiceSettingField) =>
    isLook ? readVoiceSetting(draftConfig, model, field) : readCharacterVoiceSetting(settingsByModel, model, field);

  const setState = (field: VoiceSettingField, requested: VoiceSettingState) => {
    const key = `${model}.${field}`;
    const tri = readField(field);
    if (requested === "override") {
      setRaw((r) => ({ ...r, [key]: tri.state === "override" && tri.value != null ? String(tri.value) : "" }));
      return;
    }
    setRaw((r) => {
      const out = { ...r };
      delete out[key];
      return out;
    });
    if (isLook) onSettings(applyVoiceSetting(settingsByModel, model, field, requested, null));
    else onSettings(applyCharacterVoiceSetting(settingsByModel, model, field, requested === "inherit" ? "default" : (requested as CharacterSettingState), null));
  };

  const setRawValue = (field: VoiceSettingField, value: string) => {
    const key = `${model}.${field}`;
    setRaw((r) => ({ ...r, [key]: value }));
    const parsed = Number(value);
    if (value.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      if (isLook) onSettings(applyVoiceSetting(settingsByModel, model, field, "override", parsed));
      else onSettings(applyCharacterVoiceSetting(settingsByModel, model, field, "override", parsed));
    }
  };

  const characterBasis = characterVoiceName ?? characterVoiceId ?? "none chosen";
  const modelSummary = (s: { stability?: number | null; similarity_boost?: number | null } | undefined) =>
    VOICE_SETTING_FIELDS.map((f) => `${f}: ${s?.[f] === null || s?.[f] === undefined ? "provider default" : s?.[f]}`).join(" · ");

  if (disabled) {
    return (
      <div className="stack sm">
        {isLook && (
          <>
            <div className="panel-title">
              <span>Look voice · optional</span>
              <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>ElevenLabs</span>
            </div>
            <div className="basis-note">
              {voiceId ? `Look voice: ${voiceId}` : `Inherits the character default voice (${characterBasis}).`}
            </div>
          </>
        )}
        {Object.keys(settingsByModel ?? {}).length ? (
          <div className="look-findings">
            {Object.entries(settingsByModel).map(([m, s]) => (
              <div key={m} className="row between small" style={{ padding: "6px 10px", background: "var(--surface-2)", borderRadius: "var(--r-sm)" }}>
                <span className="strong">{LOOK_VOICE_MODEL_LABELS[m as LookVoiceModelId] ?? m}</span>
                <span className="num xs">
                  {isLook
                    ? VOICE_SETTING_FIELDS.map((f) => `${f}: ${s?.[f] === null ? "provider default" : s?.[f] === undefined ? "inherit" : s?.[f]}`).join(" · ")
                    : modelSummary(s)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <span className="xs faint">{isLook ? "No model-setting overrides on this look." : "No model-setting defaults set — every field uses the provider default."}</span>
        )}
      </div>
    );
  }

  return (
    <div className="stack">
      {isLook ? (
        <>
          <div className="panel-title">
            <span>Look voice · optional</span>
            <span className="xs faint" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 500 }}>ElevenLabs</span>
          </div>
          <VoicePicker value={voiceId ?? ""} label="Choose a look voice" onChange={(id) => onVoiceId?.(id)} />
          <div className="row wrap">
            <span className="xs faint">
              {voiceId ? "This look uses its own voice." : `Inherits the character default voice (${characterBasis}).`}
            </span>
            {voiceId && (
              <Button size="sm" variant="ghost" onClick={() => onVoiceId?.(null)}>
                Inherit character voice
              </Button>
            )}
          </div>
          <div className="panel-title" style={{ marginTop: 4 }}>
            <span>Model settings · stability &amp; similarity only</span>
          </div>
        </>
      ) : (
        <div className="panel-title">
          <span>Model defaults · stability &amp; similarity only</span>
        </div>
      )}
      <div className="voice-model-chips" role="tablist" aria-label="Voice model">
        {LOOK_VOICE_MODEL_IDS.map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={m === model}
            className={`chip ${m === model ? "on" : ""}`}
            onClick={() => setModel(m)}
          >
            {LOOK_VOICE_MODEL_LABELS[m]}
            {Object.keys(settingsByModel[m] ?? {}).length > 0 && (
              <span className="badge accent" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>{Object.keys(settingsByModel[m] ?? {}).length}</span>
            )}
          </button>
        ))}
      </div>

      <div className="stack sm">
        {VOICE_SETTING_FIELDS.map((field) => {
          const tri = readField(field);
          const key = `${model}.${field}`;
          const rawValue = raw[key];
          const pendingOverride = rawValue !== undefined;
          const shownState: VoiceSettingState = pendingOverride ? "override" : tri.state;
          const parsed: number | null = pendingOverride ? Number(rawValue) : tri.value;
          const invalid = pendingOverride && (rawValue.trim() === "" || parsed === null || !Number.isFinite(parsed) || parsed < 0 || parsed > 1);
          const eff = resolvedVoiceSetting(draftConfig, characterSettings, model, field);
          const effective = isLook
            ? eff.value !== undefined
              ? eff.value.toFixed(2)
              : "provider default"
            : tri.state === "override" && tri.value != null
              ? tri.value.toFixed(2)
              : "provider default";
          const basis = isLook
            ? eff.basis === "look"
              ? eff.value !== undefined
                ? "this look"
                : "this look · explicit provider default"
              : eff.basis === "character"
                ? eff.value !== undefined
                  ? "character default"
                  : "character default · explicit provider default"
                : "nothing set"
            : "character default · looks without their own override inherit it";
          return (
            <div className="setting-row" key={field}>
              <span className="label" id={`setting-${level}-${model}-${field}-label`}>{FIELD_LABELS[field]}</span>
              <div className="setting-controls">
                <Seg
                  value={shownState}
                  onChange={(v) => setState(field, v)}
                  options={[
                    ...(isLook ? [{ value: "inherit" as VoiceSettingState, label: "Inherit" }] : []),
                    { value: "default" as VoiceSettingState, label: "Provider default" },
                    { value: "override" as VoiceSettingState, label: "Override" },
                  ]}
                />
                {shownState === "override" && (
                  <input
                    className={`setting-value input num ${invalid ? "invalid" : ""}`}
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    inputMode="decimal"
                    aria-labelledby={`setting-${level}-${model}-${field}-label`}
                    aria-label={`${LOOK_VOICE_MODEL_LABELS[model]} ${FIELD_LABELS[field]} override, 0 to 1`}
                    placeholder="0–1"
                    value={rawValue ?? (tri.value != null ? String(tri.value) : "")}
                    disabled={disabled}
                    onChange={(e) => setRawValue(field, e.target.value)}
                  />
                )}
                <span className="setting-effective">
                  {invalid ? "Enter a number between 0 and 1." : `Effective: ${effective} · ${basis}`}
                </span>
              </div>
            </div>
          );
        })}
      </div>
      <span className="xs faint">
        {isLook
          ? "Settings are stored per resolved model on the look; missing fields inherit the character default, and an explicit provider default removes the override. Saving here never submits a voice or video job."
          : "Provider default omits the field entirely; overrides are numbers in [0,1]. These defaults feed future voice jobs and looks that don't override them — locked look bytes, history and queued voices never change. Saving here generates nothing."}
      </span>
    </div>
  );
}
