import fs from "node:fs";
import { getDb, json } from "./db.js";
import { paths } from "./paths.js";
import { sanitizeCloudConnectionTest } from "./provider-connection.js";
import type { ProviderId } from "./secrets.js";
import { getStudioContext } from "./studio-context.js";

// Non-secret settings (rates, budget caps, last connection test). Keys live in secrets.ts.

export type ConnectionTest = {
  ok: boolean;
  at?: number;
  latencyMs?: number;
  error?: string;
  summary?: string; // human-readable status/balance line, never contains a key
  details?: Record<string, unknown>;
};

export type Settings = {
  /** Local $0 sandbox mode: unlocks all 10 providers without keys and synthesizes sample MP4/PNG/MP3 locally at $0 spend. */
  dryRun: boolean;
  /** Effective ElevenLabs $ per 1,000 characters on the owner's plan (editable in Settings). */
  elRatePer1kChars: number;
  /** Budget guard: submissions that would push spend past a cap are refused. */
  budget: {
    enabled: boolean;
    minimaxUsd: number;
    elevenlabsChars: number;
    providerCapsUsd?: Partial<Record<ProviderId, number>>;
  };
  lastTest: Record<ProviderId, ConnectionTest | null>;
};

export const DEFAULT_PROVIDER_CAPS_USD: Partial<Record<ProviderId, number>> = {
  runway: 15,
  kling: 15,
  google: 15,
  xai: 15,
  luma: 15,
  openai: 15,
  bfl: 15,
  fal: 15,
};

export const DEFAULT_SETTINGS: Settings = {
  dryRun: false,
  elRatePer1kChars: 0.08,
  budget: {
    enabled: true,
    minimaxUsd: 5,
    elevenlabsChars: 10_000,
    providerCapsUsd: { ...DEFAULT_PROVIDER_CAPS_USD },
  },
  lastTest: {
    minimax: null,
    elevenlabs: null,
    runway: null,
    kling: null,
    google: null,
    xai: null,
    luma: null,
    openai: null,
    bfl: null,
    fal: null,
  },
};

export function getSettings(): Settings {
  const rows = getDb().prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  const stored = Object.fromEntries(rows.map((r) => [r.key, json<unknown>(r.value, null)]));
  const rawBudget = (stored.budget as Partial<Settings["budget"]> | null) ?? {};
  // Cloud tenants: no $0 sandbox, no self-chosen ElevenLabs rate (it feeds wallet holds), and the
  // monthly cap guard is an opt-in self-limit (the prepaid wallet already bounds spend).
  const cloudTenant = getStudioContext()?.credentialBroker?.allowUserKeys === false;
  return {
    dryRun: cloudTenant ? false : Boolean(stored.dryRun ?? DEFAULT_SETTINGS.dryRun),
    elRatePer1kChars: cloudTenant
      ? DEFAULT_SETTINGS.elRatePer1kChars
      : ((stored.elRatePer1kChars as number) ?? DEFAULT_SETTINGS.elRatePer1kChars),
    budget: {
      ...DEFAULT_SETTINGS.budget,
      ...(cloudTenant ? { enabled: false } : {}),
      ...rawBudget,
      providerCapsUsd: { ...DEFAULT_PROVIDER_CAPS_USD, ...(rawBudget.providerCapsUsd ?? {}) },
    },
    lastTest: (() => {
      const merged = { ...DEFAULT_SETTINGS.lastTest, ...((stored.lastTest as Record<string, ConnectionTest | null>) ?? {}) };
      if (getStudioContext()?.credentialBroker?.allowUserKeys === false) {
        const scrubbed: Record<ProviderId, ConnectionTest | null> = { ...DEFAULT_SETTINGS.lastTest };
        for (const k of Object.keys(scrubbed) as ProviderId[]) {
          const entry = merged[k];
          scrubbed[k] = entry ? sanitizeCloudConnectionTest(entry) : null;
        }
        return scrubbed;
      }
      return merged;
    })(),
  };
}

export function isDryRunEnabled(): boolean {
  try {
    if (!fs.existsSync(paths.db)) return false;
    return Boolean(getSettings().dryRun);
  } catch {
    return false;
  }
}

function put(key: keyof Settings, value: unknown): void {
  getDb()
    .prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
}

export function updateSettings(patch: Partial<Pick<Settings, "dryRun" | "elRatePer1kChars" | "budget">>): Settings {
  if (getStudioContext()?.credentialBroker?.allowUserKeys === false) {
    if (patch.dryRun !== undefined) throw new Error("The $0 Dry-Run sandbox is only available on self-hosted RenderHaus.");
    if (patch.elRatePer1kChars !== undefined) throw new Error("ElevenLabs pricing is set by RenderHaus Cloud at 1:1 provider cost.");
  }
  if (patch.dryRun !== undefined) {
    put("dryRun", Boolean(patch.dryRun));
  }
  if (patch.elRatePer1kChars !== undefined) {
    const r = Number(patch.elRatePer1kChars);
    if (!Number.isFinite(r) || r < 0 || r > 10) throw new Error("ElevenLabs rate must be between $0 and $10 per 1k characters.");
    put("elRatePer1kChars", r);
  }
  if (patch.budget) {
    const cur = getSettings().budget;
    const b = { ...cur, ...patch.budget };
    if (!(b.minimaxUsd >= 0) || !(b.elevenlabsChars >= 0)) throw new Error("Budget caps must be zero or more.");
    const nextCaps: Partial<Record<ProviderId, number>> = { ...DEFAULT_PROVIDER_CAPS_USD, ...(cur.providerCapsUsd ?? {}) };
    if (patch.budget.providerCapsUsd) {
      for (const [k, v] of Object.entries(patch.budget.providerCapsUsd)) {
        const num = Number(v);
        if (!Number.isFinite(num) || num < 0) throw new Error(`Budget cap for ${k} must be zero or more.`);
        nextCaps[k as ProviderId] = num;
      }
    }
    put("budget", {
      enabled: !!b.enabled,
      minimaxUsd: Number(b.minimaxUsd),
      elevenlabsChars: Math.round(Number(b.elevenlabsChars)),
      providerCapsUsd: nextCaps,
    });
  }
  return getSettings();
}

export function recordTest(provider: ProviderId, test: ConnectionTest | null): void {
  const s = getSettings();
  put("lastTest", { ...s.lastTest, [provider]: test });
}
