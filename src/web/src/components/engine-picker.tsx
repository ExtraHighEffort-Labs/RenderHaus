import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, KeyRound, Search } from "lucide-react";
import type { ProviderId, ProviderModelInfoDto } from "../lib/api";
import { usd } from "../lib/format";
import { useStudio } from "./ui";

const PROVIDER_MONO: Record<ProviderId, string> = {
  minimax: "MM",
  runway: "RW",
  kling: "KL",
  google: "GG",
  xai: "XA",
  luma: "LM",
  openai: "OA",
  bfl: "BF",
  elevenlabs: "EL",
  fal: "FL",
};

function formatModelRate(m: ProviderModelInfoDto): string {
  if (m.unit === "image") return `${usd(m.rateUsd, m.rateUsd < 0.05 ? 3 : 2)}/img`;
  if (m.unit === "1k_chars") return `${usd(m.rateUsd, 2)}/1k`;
  return `${usd(m.rateUsd, m.rateUsd < 0.1 ? 3 : 2)}/s`;
}

function capabilityTags(m: ProviderModelInfoDto): string[] {
  const tags: string[] = [];
  if (m.supportsNativeAudio) tags.push("Audio");
  if (m.supportsStartFrame && m.supportsEndFrame) tags.push("Start+End");
  else if (m.supportsStartFrame) tags.push("I2V");
  if (m.supportsReferenceImages && (m.maxReferenceImages ?? 0) > 1) {
    tags.push(`${m.maxReferenceImages} Refs`);
  }
  if (m.supportsImageEdit) tags.push("Edit");
  if (m.resolutions?.includes("4k") || m.resolutions?.includes("4K")) tags.push("4K");
  else if (m.resolutions?.includes("2K")) tags.push("2K");
  return tags.slice(0, 3);
}

export function EnginePicker({
  models,
  value,
  onChange,
  dataSlotField,
  disabled,
  ariaLabel,
}: {
  models: ProviderModelInfoDto[];
  value: string;
  onChange: (next: string) => void;
  dataSlotField?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const studio = useStudio();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const isCloud = studio.status?.cloud?.allowUserKeys === false || !!studio.status?.wallet;
  const isDryRun = !!studio.status?.settings?.dryRun;

  const active = useMemo(
    () => models.find((m) => `${m.provider}:${m.model}` === value) ?? models[0] ?? null,
    [models, value],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const timer = window.setTimeout(() => searchRef.current?.focus(), 15);
    const onDocDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? models.filter((m) =>
          `${m.providerName} ${m.provider} ${m.label} ${m.model} ${m.capabilities.join(" ")}`
            .toLowerCase()
            .includes(q),
        )
      : models;
    const map = new Map<
      ProviderId,
      { provider: ProviderId; providerName: string; gateway: "direct" | "fal"; keyPresent: boolean; items: ProviderModelInfoDto[] }
    >();
    for (const m of filtered) {
      let entry = map.get(m.provider);
      if (!entry) {
        const liveKey = studio.status?.keys?.[m.provider]?.present;
        entry = {
          provider: m.provider,
          providerName: m.providerName,
          gateway: m.gateway,
          keyPresent: isDryRun || (liveKey ?? m.keyPresent),
          items: [],
        };
        map.set(m.provider, entry);
      }
      entry.items.push(m);
    }
    return [...map.values()];
  }, [models, query, isCloud, isDryRun, studio.status?.keys]);

  if (!active) return null;
  const activeReady = isDryRun || (studio.status?.keys?.[active.provider]?.present ?? active.keyPresent);

  return (
    <div className="epk" ref={wrapRef} data-slot-field={dataSlotField}>
      <button
        type="button"
        className={`epk-trigger ${open ? "open" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`epk-mono pl-${active.provider}`}>{PROVIDER_MONO[active.provider] ?? "AI"}</span>
        <span className="epk-main">
          <span className="epk-title">{active.label}</span>
        </span>
        <span className="epk-meta">
          <span className="epk-rate">{isDryRun ? `$0 · ${formatModelRate(active)}` : formatModelRate(active)}</span>
          <span
            className={`epk-dot ${activeReady ? "ready" : "missing"}`}
            title={
              isDryRun
                ? `Dry-Run ($0) active — ${active.providerName} simulated locally`
                : activeReady
                  ? isCloud ? `${active.providerName} available` : `${active.providerName} connected`
                  : isCloud ? `${active.providerName} unavailable on RenderHaus Cloud right now` : `${active.providerName} API key needed`
            }
          />
          <ChevronDown className="epk-chev" size={14} />
        </span>
      </button>

      {open && (
        <div className="epk-pop" role="listbox">
          {models.length > 6 && (
            <div className="epk-search">
              <Search size={13} />
              <input
                ref={searchRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter engines, providers, or capabilities…"
              />
            </div>
          )}

          <div className="epk-list">
            {grouped.length === 0 ? (
              <div className="epk-empty">No models match “{query}”.</div>
            ) : (
              grouped.map((g) => (
                <div key={g.provider} className="epk-group">
                  <div className="epk-group-head">
                    <span className="row" style={{ gap: 6 }}>
                      <span className={`epk-mono sm pl-${g.provider}`}>{PROVIDER_MONO[g.provider] ?? "AI"}</span>
                      <span>{g.providerName}</span>
                      <span className="epk-gw">{g.gateway === "direct" ? "Direct 1:1" : "Gateway"}</span>
                    </span>
                    {g.keyPresent ? (
                      <span className="epk-ready-lbl">
                        {isDryRun && studio.status?.keys?.[g.provider]?.dryRun ? "⚡ Dry-Run $0" : "● Ready"}
                      </span>
                    ) : isCloud ? (
                      <span className="epk-ready-lbl" style={{ opacity: 0.6 }}>Unavailable</span>
                    ) : (
                      <button
                        type="button"
                        className="epk-connect-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpen(false);
                          studio.connect(g.provider);
                        }}
                      >
                        <KeyRound size={10} /> Connect
                      </button>
                    )}
                  </div>
                  {g.items.map((m) => {
                    const itemKey = `${m.provider}:${m.model}`;
                    const selected = itemKey === `${active.provider}:${active.model}`;
                    const tags = capabilityTags(m);
                    return (
                      <button
                        key={itemKey}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`epk-item ${selected ? "selected" : ""}`}
                        onClick={() => {
                          onChange(itemKey);
                          setOpen(false);
                        }}
                      >
                        <div className="epk-item-top">
                          <span className="epk-item-label">{m.label}</span>
                          <span className="row" style={{ gap: 6, flexShrink: 0 }}>
                            <span className="epk-item-rate">{formatModelRate(m)}</span>
                            {selected && <Check size={13} style={{ color: "var(--accent)" }} />}
                          </span>
                        </div>
                        <div className="epk-item-sub">
                          <span className="mono faint" style={{ fontSize: 10.5 }}>
                            {m.model}
                          </span>
                          {tags.length > 0 && (
                            <span className="epk-tags">
                              {tags.map((t) => (
                                <span key={t} className="epk-tag">
                                  {t}
                                </span>
                              ))}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
