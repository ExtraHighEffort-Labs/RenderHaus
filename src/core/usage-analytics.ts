import fs from "node:fs";
import { getDb } from "./db.js";
import { ACTIVE_STATUSES, type JobKind, type JobStatus, type Lane, type Verdict } from "./jobs.js";
import { jobKindToOperation, type JobOperation, type MicroUsd } from "./provenance.js";
import { insideDataDir } from "./paths.js";
import { probe } from "./media.js";
import type { ProviderId } from "./secrets.js";

// Read-only full-history Usage analytics (higgsfield build spec §3.3, §5, §8.3, §13 I09).
//
// This module is deliberately an accounting *reader*. It never writes jobs, ledger,
// reservations, provenance or verdicts, and it makes no provider calls. I09 wires the HTTP /
// MCP read routes and the Usage screen to these exports; this slice owns the aggregation DTO,
// lineage/kept-second resolution and the safe filtered CSV.
//
// Accounting rules encoded here:
// - `provider_task_costs.calculated_microusd` with evidence='usage' is the authoritative
//   confirmed per-attempt amount when present. The legacy `ledger.amount_usd` row is the same
//   confirmed total for those jobs; it is never added a second time.
// - A legacy ledger row with no per-task records is readable as a `legacy_unverified` baseline.
//   Its amount is not repriced and its units are never inferred to be raw input characters.
// - A request-estimate / unknown attempt is exposure, never confirmed spend. Open
//   `budget_reservations.remaining_microusd` is added once as reserved exposure.
// - An operator-recorded no-charge closure (`reconciliation_events` kind `manual_zero`) is the
//   authoritative monetary closure of that residual: once recorded, the estimate fallbacks must
//   not resurrect the amount as unreserved unknown/provisional exposure. Execution evidence
//   stays unknown, retained ledger charges stay confirmed, and held raw ElevenLabs characters
//   are never released by the money decision.
// - `verdict` is live: killed spend is derived from the current verdict. Removing a verdict
//   changes the view without deleting any charge.
// - Attribution comes only from frozen `job_provenance` / manifest / frozen slot records.
//   Current preset names, default looks and name joins are never used.

export const USAGE_ANALYTICS_SCHEMA_VERSION = 1;

/** The source of truth for each money/quantity field in this DTO. */
export const USAGE_ANALYTICS_SOURCE_COLUMNS = {
  confirmed: "provider_task_costs.calculated_microusd WHERE evidence='usage' (integer micro-USD)",
  confirmedFallback: "ledger.amount_usd WHERE no per-task usage row exists, including a labeled legacy_unverified baseline and a partial known portion",
  legacy: "ledger.evidence_state='legacy_unverified'",
  provisional: "provider_task_costs.evidence='request_estimate' calculated_microusd, else an active unreserved job estimate (never after an operator manual_zero monetary closure)",
  reserved: "budget_reservations.remaining_microusd WHERE state='open'",
  unknown: "accepted/terminal/unknown provider_task_costs attempts with no confirmed amount and no open reservation; the job.estimate_usd fallback is suppressed once an operator manual_zero closure recorded the residual as never-chargeable",
  killed: "SUM(confirmed) WHERE jobs.verdict='killed' (derived live; no stored wasted amount)",
  rawInputCharacters: "jobs.params.$.characters for ElevenLabs jobs, else ledger.units when evidence_state is a known new state; ledger.units is never raw for legacy rows",
  reportedConsumption: "provider_task_costs.reported_usage_json.$.credits for evidence='usage' attempts; ledger.attribution_json reportedConsumption/historyCredits is the I07B fallback, never raw characters",
  legacyConsumption: "ledger.units WHERE units_kind='characters' AND the row is legacy_unverified",
  keptSeconds: "jobs.outputs[].durationS for the current kept final video; ffprobe only when stored duration is missing and the local output exists",
  rates: "ledger.rate_version, else job_provenance.rate_snapshot_json.$.version/$.checkedAtIsoDate",
  attribution: "job_provenance.character_id/look_revision_id + frozen manifest display names + frozen_slot_json",
} as const;

export type UsageVerdictFilter = Verdict | "unreviewed";

export type UsageAnalyticsFilter = {
  provider?: ProviderId;
  lane?: Lane;
  status?: JobStatus | "active";
  verdict?: UsageVerdictFilter;
  motionPresetId?: string;
  motionPresetVersion?: number;
  characterId?: string;
  lookRevisionId?: string;
  episodeId?: string;
  slotId?: string;
  /** UTC ISO-8601 timestamp, inclusive lower bound on jobs.created_at. */
  createdFrom?: string;
  /** UTC ISO-8601 timestamp, exclusive upper bound on jobs.created_at. */
  createdTo?: string;
  /** Input alias for createdFrom (normalized to createdFrom in the returned DTO). */
  from?: string;
  /** Input alias for createdTo (normalized to createdTo in the returned DTO). */
  to?: string;
};

export type UsageFilterOption = { id: string; label: string; version?: number | null; count: number };

export type UsageFilterOptions = {
  templates: UsageFilterOption[];
  characters: UsageFilterOption[];
  looks: UsageFilterOption[];
  episodes: UsageFilterOption[];
  slots: UsageFilterOption[];
};

export type UsageDurationProbe = (absolutePath: string) => Promise<number | null>;

export type UsageAnalyticsOptions = {
  /** Test/integration seam for the local read-only ffprobe. Defaults to the media probe. */
  durationProbe?: UsageDurationProbe;
};

export class UsageAnalyticsFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageAnalyticsFilterError";
  }
}

const PROVIDERS: ProviderId[] = ["minimax", "elevenlabs", "runway", "kling", "google", "xai", "luma", "openai", "bfl", "fal"];
const LANES: Lane[] = ["recast", "generate", "voice", "desk", "image", "lipsync"];
const JOB_STATUSES: JobStatus[] = ["waiting", "queued", "submitting", "submitted", "processing", "downloading", "succeeded", "failed", "canceled"];
const VERDICTS: UsageVerdictFilter[] = ["kept", "killed", "superseded", "unreviewed", null];
const VIDEO_KINDS: JobKind[] = ["h3_generate", "h3_recast", "h3_upscale", "mp_video", "mp_lipsync"];

function parseIso(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new UsageAnalyticsFilterError(`${field} must be a UTC ISO-8601 timestamp.`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new UsageAnalyticsFilterError(`${field} is not a valid ISO-8601 timestamp.`);
  return new Date(ms).toISOString();
}

function optionalEnum<T extends string | null>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined) return undefined;
  if (!allowed.includes(value as T)) throw new UsageAnalyticsFilterError(`${field} must be one of ${allowed.filter((v) => v !== null).join(", ")}${allowed.includes(null as T) ? ", null" : ""}.`);
  return value as T;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new UsageAnalyticsFilterError(`${field} must be a non-empty string.`);
  return value.trim();
}

/** Validate untrusted HTTP/MCP query input into a typed filter. All values are later bound. */
export function normalizeUsageFilter(raw: unknown = {}): UsageAnalyticsFilter {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new UsageAnalyticsFilterError("Usage filters must be an object.");
  const r = raw as Record<string, unknown>;
  const filter: UsageAnalyticsFilter = {};
  const provider = optionalEnum(r.provider, PROVIDERS, "provider");
  if (provider) filter.provider = provider;
  const lane = optionalEnum(r.lane, LANES, "lane");
  if (lane) filter.lane = lane;
  const status = optionalEnum(r.status, [...JOB_STATUSES, "active"] as const, "status");
  if (status) filter.status = status;
  const verdict = optionalEnum(r.verdict, VERDICTS, "verdict");
  if (verdict !== undefined) filter.verdict = verdict;

  const motionPresetId = optionalString(r.motionPresetId, "motionPresetId");
  if (motionPresetId) filter.motionPresetId = motionPresetId;
  if (r.motionPresetVersion !== undefined) {
    if (!motionPresetId) throw new UsageAnalyticsFilterError("motionPresetVersion requires motionPresetId.");
    if (!Number.isInteger(r.motionPresetVersion) || (r.motionPresetVersion as number) < 1) throw new UsageAnalyticsFilterError("motionPresetVersion must be a positive integer.");
    filter.motionPresetVersion = r.motionPresetVersion as number;
  }
  const characterId = optionalString(r.characterId, "characterId");
  if (characterId) filter.characterId = characterId;
  const lookRevisionId = optionalString(r.lookRevisionId, "lookRevisionId");
  if (lookRevisionId) filter.lookRevisionId = lookRevisionId;
  const episodeId = optionalString(r.episodeId, "episodeId");
  if (episodeId) filter.episodeId = episodeId;
  const slotId = optionalString(r.slotId, "slotId");
  if (slotId) filter.slotId = slotId;

  if (r.createdFrom !== undefined || r.from !== undefined) filter.createdFrom = parseIso(r.createdFrom ?? r.from, "createdFrom");
  if (r.createdTo !== undefined || r.to !== undefined) filter.createdTo = parseIso(r.createdTo ?? r.to, "createdTo");
  if (filter.createdFrom && filter.createdTo && Date.parse(filter.createdFrom) >= Date.parse(filter.createdTo)) {
    throw new UsageAnalyticsFilterError("createdFrom must be before createdTo.");
  }
  return filter;
}

// ---------------------------------------------------------------- SQL predicates

type SqlArgs = (string | number)[];

function filterWhere(filter: UsageAnalyticsFilter): { sql: string; args: SqlArgs } {
  const where: string[] = [];
  const args: SqlArgs = [];
  if (filter.provider) (where.push("j.provider = ?"), args.push(filter.provider));
  if (filter.lane) (where.push("j.lane = ?"), args.push(filter.lane));
  if (filter.status === "active") {
    where.push(`j.status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})`);
    args.push(...ACTIVE_STATUSES);
  } else if (filter.status) {
    where.push("j.status = ?");
    args.push(filter.status);
  }
  if (filter.verdict === "unreviewed" || filter.verdict === null) where.push("j.verdict IS NULL");
  else if (filter.verdict !== undefined) (where.push("j.verdict = ?"), args.push(filter.verdict));
  if (filter.motionPresetId) (where.push("p.motion_preset_id = ?"), args.push(filter.motionPresetId));
  if (filter.motionPresetVersion !== undefined) (where.push("p.motion_preset_version = ?"), args.push(filter.motionPresetVersion));
  if (filter.characterId) (where.push(`${P_ATTRIBUTED_CHARACTER_ID} = ?`), args.push(filter.characterId));
  if (filter.lookRevisionId) (where.push(`${P_ATTRIBUTED_LOOK_ID} = ?`), args.push(filter.lookRevisionId));
  if (filter.episodeId) (where.push("j.episode_id = ?"), args.push(filter.episodeId));
  if (filter.slotId) (where.push("j.slot_id = ?"), args.push(filter.slotId));
  if (filter.createdFrom) (where.push("j.created_at >= ?"), args.push(Date.parse(filter.createdFrom)));
  if (filter.createdTo) (where.push("j.created_at < ?"), args.push(Date.parse(filter.createdTo)));
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", args };
}

/**
 * Shared read-only filter SQL for the spend service. User values are always returned as bound
 * args; only the fixed predicate templates are interpolated.
 */
export function usageFilterSql(rawFilter: unknown = {}): { filter: UsageAnalyticsFilter; whereSql: string; args: (string | number)[] } {
  const filter = normalizeUsageFilter(rawFilter);
  const where = filterWhere(filter);
  return { filter, whereSql: where.sql, args: where.args };
}

/**
 * Named frozen-attribution choices for the Usage selectors. Labels come from frozen manifests
 * or frozen IDs only; no current preset/default-look titles are joined in.
 */
export function usageFilterOptions(): UsageFilterOptions {
  const d = getDb();
  const templates = (d
    .prepare(
      `SELECT p.motion_preset_id AS id, p.motion_preset_version AS version, COUNT(*) AS count
       FROM job_provenance p WHERE p.motion_preset_id IS NOT NULL AND p.motion_preset_version IS NOT NULL
       GROUP BY p.motion_preset_id, p.motion_preset_version`,
    )
    .all() as { id: string; version: number | null; count: number }[])
    .map((r) => ({ id: r.id, version: r.version, label: `${r.id} v${r.version ?? "?"}`, count: r.count }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const characters = (d
    .prepare(
      `SELECT id, MIN(label) AS label, SUM(count) AS count FROM (
         SELECT ${P_ATTRIBUTED_CHARACTER_ID} AS id,
                COALESCE(${P_MANIFEST_CHARACTER_NAME}, ${P_ATTRIBUTED_CHARACTER_ID}) AS label,
                COUNT(*) AS count
         FROM job_provenance p
         WHERE ${P_ATTRIBUTED_CHARACTER_ID} IS NOT NULL
         GROUP BY id, label
       ) GROUP BY id`,
    )
    .all() as { id: string; label: string; count: number }[])
    .map((r) => ({ id: r.id, label: r.label, count: r.count }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const looks = (d
    .prepare(
      `SELECT id, MIN(label) AS label, SUM(count) AS count FROM (
         SELECT ${P_ATTRIBUTED_LOOK_ID} AS id,
                COALESCE(${P_MANIFEST_LOOK_NAME}, ${P_ATTRIBUTED_LOOK_ID}) AS label,
                COUNT(*) AS count
         FROM job_provenance p
         WHERE ${P_ATTRIBUTED_LOOK_ID} IS NOT NULL
         GROUP BY id, label
       ) GROUP BY id`,
    )
    .all() as { id: string; label: string; count: number }[])
    .map((r) => ({ id: r.id, label: r.label, count: r.count }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const episodes = (d
    .prepare("SELECT episode_id AS id, COUNT(*) AS count FROM jobs WHERE episode_id IS NOT NULL GROUP BY episode_id")
    .all() as { id: string; count: number }[])
    .map((r) => ({ id: r.id, label: r.id, count: r.count }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const slots = (d
    .prepare(
      `SELECT id, MIN(label) AS label, SUM(count) AS count FROM (
         SELECT j.slot_id AS id,
                CASE WHEN json_valid(p.frozen_slot_json) AND json_extract(p.frozen_slot_json, '$.position') IS NOT NULL
                     THEN 'Slot ' || CAST(json_extract(p.frozen_slot_json, '$.position') AS TEXT)
                     ELSE j.slot_id END AS label,
                COUNT(*) AS count
         FROM jobs j LEFT JOIN job_provenance p ON p.job_id = j.id
         WHERE j.slot_id IS NOT NULL
         GROUP BY id, label
       ) GROUP BY id`,
    )
    .all() as { id: string; label: string; count: number }[])
    .map((r) => ({ id: r.id, label: r.label, count: r.count }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return { templates, characters, looks, episodes, slots };
}

// Per-task rollup joined once. All amounts stay integer micro-USD (legacy ledger conversion is
// the only REAL fallback, and it happens in SQL for the aggregate expression).
const TASK_ROLLUP = `
  LEFT JOIN (
    SELECT job_id,
      COUNT(*) AS task_count,
      SUM(CASE WHEN evidence = 'usage' AND calculated_microusd IS NOT NULL THEN 1 ELSE 0 END) AS usage_attempt_count,
      SUM(CASE WHEN evidence = 'usage' AND calculated_microusd IS NOT NULL THEN calculated_microusd ELSE 0 END) AS usage_confirmed_micro,
      SUM(CASE WHEN evidence = 'confirmed_zero' THEN 1 ELSE 0 END) AS confirmed_zero_attempt_count,
      SUM(CASE WHEN evidence = 'request_estimate' THEN 1 ELSE 0 END) AS provisional_attempt_count,
      SUM(CASE WHEN evidence = 'request_estimate' AND calculated_microusd IS NOT NULL THEN calculated_microusd ELSE 0 END) AS provisional_micro,
      SUM(CASE WHEN evidence = 'unknown' OR state IN ('accepted', 'unknown') OR (state = 'terminal' AND evidence = 'unknown') THEN 1 ELSE 0 END) AS unresolved_attempt_count,
      SUM(CASE WHEN evidence = 'usage' AND json_valid(reported_usage_json) THEN COALESCE(CAST(json_extract(reported_usage_json, '$.credits') AS REAL), 0) ELSE 0 END) AS reported_credits,
      SUM(CASE WHEN evidence = 'usage' AND json_valid(reported_usage_json) AND json_extract(reported_usage_json, '$.credits') IS NOT NULL THEN 1 ELSE 0 END) AS reported_credits_count,
      SUM(CASE WHEN evidence = 'usage' AND json_valid(reported_usage_json) THEN COALESCE(CAST(json_extract(reported_usage_json, '$.output_seconds') AS REAL), 0) ELSE 0 END) AS reported_output_seconds,
      SUM(CASE WHEN evidence = 'usage' AND json_valid(reported_usage_json) THEN COALESCE(CAST(json_extract(reported_usage_json, '$.input_seconds') AS REAL), 0) ELSE 0 END) AS reported_input_seconds,
      SUM(CASE WHEN evidence = 'usage' AND json_valid(reported_usage_json) THEN COALESCE(CAST(json_extract(reported_usage_json, '$.input_image_count') AS REAL), 0) ELSE 0 END) AS reported_input_images
    FROM provider_task_costs
    GROUP BY job_id
  ) tc ON tc.job_id = j.id`;

const TASK_COUNT = "COALESCE(tc.task_count, 0)";
const USAGE_COUNT = "COALESCE(tc.usage_attempt_count, 0)";
const USAGE_SUM = "COALESCE(tc.usage_confirmed_micro, 0)";
const ZERO_COUNT = "COALESCE(tc.confirmed_zero_attempt_count, 0)";
const PROVISIONAL_COUNT = "COALESCE(tc.provisional_attempt_count, 0)";
const PROVISIONAL_TASK_SUM = "COALESCE(tc.provisional_micro, 0)";
const UNRESOLVED_COUNT = "COALESCE(tc.unresolved_attempt_count, 0)";

const LEDGER_MICRO = "CAST(ROUND(l.amount_usd * 1000000) AS INTEGER)";
const LEDGER_EVIDENCE = "COALESCE(l.evidence_state, 'legacy_unverified')";
const LEDGER_KNOWN_EVIDENCE = "l.evidence_state IN ('usage_calculated', 'partial', 'confirmed_zero')";
const ATTRIBUTION_JSON = "json_valid(l.attribution_json)";
const ATTRIBUTION_CREDITS = `(CASE WHEN ${ATTRIBUTION_JSON} THEN COALESCE(
  CAST(json_extract(l.attribution_json, '$.reportedConsumption.creditsCharged') AS REAL),
  CAST(json_extract(l.attribution_json, '$.reportedConsumption.credits') AS REAL),
  CASE WHEN json_type(l.attribution_json, '$.reportedConsumption') IN ('integer', 'real')
    THEN CAST(json_extract(l.attribution_json, '$.reportedConsumption') AS REAL) END,
  CAST(json_extract(l.attribution_json, '$.historyCredits') AS REAL),
  CAST(json_extract(l.attribution_json, '$.creditsCharged') AS REAL)
) END)`;
const ACTUAL_CREDITS = `(CASE WHEN json_valid(j.actual) THEN COALESCE(
  CAST(json_extract(j.actual, '$.reportedConsumption.creditsCharged') AS REAL),
  CAST(json_extract(j.actual, '$.reportedConsumption.credits') AS REAL),
  CAST(json_extract(j.actual, '$.historyCredits') AS REAL),
  CAST(json_extract(j.actual, '$.creditsCharged') AS REAL)
) END)`;
const ATTRIBUTION_FROM = `(CASE WHEN ${ATTRIBUTION_JSON} THEN COALESCE(
  CAST(json_extract(l.attribution_json, '$.reportedConsumption.changeFrom') AS INTEGER),
  CAST(json_extract(l.attribution_json, '$.reportedConsumption.from') AS INTEGER)
) END)`;
const ATTRIBUTION_TO = `(CASE WHEN ${ATTRIBUTION_JSON} THEN COALESCE(
  CAST(json_extract(l.attribution_json, '$.reportedConsumption.changeTo') AS INTEGER),
  CAST(json_extract(l.attribution_json, '$.reportedConsumption.to') AS INTEGER)
) END)`;
const ACTUAL_FROM = `(CASE WHEN json_valid(j.actual) THEN COALESCE(
  CAST(json_extract(j.actual, '$.reportedConsumption.changeFrom') AS INTEGER),
  CAST(json_extract(j.actual, '$.reportedConsumption.from') AS INTEGER)
) END)`;
const ACTUAL_TO = `(CASE WHEN json_valid(j.actual) THEN COALESCE(
  CAST(json_extract(j.actual, '$.reportedConsumption.changeTo') AS INTEGER),
  CAST(json_extract(j.actual, '$.reportedConsumption.to') AS INTEGER)
) END)`;
const EFFECTIVE_CREDITS = `COALESCE(
  CASE WHEN COALESCE(tc.reported_credits_count, 0) > 0 THEN COALESCE(tc.reported_credits, 0) END,
  ${ATTRIBUTION_CREDITS},
  ${ACTUAL_CREDITS}
)`;
const EFFECTIVE_CREDITS_COUNT = `(CASE
  WHEN COALESCE(tc.reported_credits_count, 0) > 0 THEN COALESCE(tc.reported_credits_count, 0)
  WHEN ${ATTRIBUTION_CREDITS} IS NOT NULL OR ${ACTUAL_CREDITS} IS NOT NULL THEN 1
  ELSE 0
END)`;
const EFFECTIVE_FROM = `COALESCE(${ATTRIBUTION_FROM}, ${ACTUAL_FROM})`;
const EFFECTIVE_TO = `COALESCE(${ATTRIBUTION_TO}, ${ACTUAL_TO})`;

const LEDGER_IS_KNOWN = `(${LEDGER_EVIDENCE} IN ('usage_calculated', 'partial'))`;

// An operator-recorded no-charge closure (reconciliation_events kind='manual_zero') is the
// authoritative monetary decision that the unresolved remainder will never be charged. It
// suppresses only the residual estimate fallbacks below; execution evidence stays unknown, known
// ledger charges stay confirmed, and held raw characters are untouched.
const OPERATOR_ZERO_CLOSED = `EXISTS(SELECT 1 FROM reconciliation_events mz WHERE mz.job_id = j.id AND mz.kind = 'manual_zero')`;

// Confirmed amount. Usage rows are authoritative. A partial ledger row is the known confirmed
// portion when per-task usage rows are absent (e.g. a migrated/partially wired job). A job that
// only has provisional/unknown attempts is never promoted to confirmed just because a ledger
// estimate was also written.
const CONFIRMED_MICRO = `(CASE
  WHEN ${USAGE_COUNT} > 0 THEN ${USAGE_SUM}
  WHEN l.job_id IS NOT NULL AND ${LEDGER_IS_KNOWN} THEN ${LEDGER_MICRO}
  WHEN ${TASK_COUNT} > 0 AND (${UNRESOLVED_COUNT} > 0 OR ${PROVISIONAL_COUNT} > 0) THEN 0
  WHEN l.job_id IS NOT NULL THEN ${LEDGER_MICRO}
  ELSE 0
END)`;

const PROVISIONAL_MICRO = `(CASE
  WHEN ${PROVISIONAL_COUNT} > 0 AND ${PROVISIONAL_TASK_SUM} > 0 THEN ${PROVISIONAL_TASK_SUM}
  WHEN ${USAGE_COUNT} = 0 AND l.job_id IS NOT NULL AND ${LEDGER_IS_KNOWN} = 0 AND ${LEDGER_EVIDENCE} <> 'confirmed_zero'
       AND (${PROVISIONAL_COUNT} > 0 OR ${UNRESOLVED_COUNT} > 0)
    THEN ${LEDGER_MICRO}
  WHEN ${PROVISIONAL_COUNT} > 0 AND ${PROVISIONAL_TASK_SUM} = 0 AND b.state IS NULL AND NOT ${OPERATOR_ZERO_CLOSED}
    THEN MAX(0, CAST(ROUND(j.estimate_usd * 1000000) AS INTEGER) - ${CONFIRMED_MICRO})
  WHEN ${TASK_COUNT} = 0 AND l.job_id IS NULL AND b.state IS NULL
       AND j.status IN (${ACTIVE_STATUSES.map((s) => `'${s}'`).join(",")})
    THEN CAST(ROUND(j.estimate_usd * 1000000) AS INTEGER)
  ELSE 0
END)`;

const RESERVED_MICRO = "(CASE WHEN b.state = 'open' THEN b.remaining_microusd ELSE 0 END)";

const UNKNOWN_MICRO = `(CASE
  WHEN ${RESERVED_MICRO} > 0 THEN 0
  WHEN ${TASK_COUNT} > 0 AND ${UNRESOLVED_COUNT} > 0 AND ${PROVISIONAL_MICRO} = 0 AND NOT ${OPERATOR_ZERO_CLOSED}
    THEN MAX(0, CAST(ROUND(j.estimate_usd * 1000000) AS INTEGER) - ${CONFIRMED_MICRO})
  ELSE 0
END)`;

const LEGACY_FLAG = `(CASE
  WHEN ${USAGE_COUNT} = 0 AND ${TASK_COUNT} = 0 AND l.job_id IS NOT NULL AND ${LEDGER_EVIDENCE} = 'legacy_unverified' THEN 1
  ELSE 0
END)`;

const KNOWN_ZERO_FLAG = `(CASE
  WHEN ${USAGE_COUNT} > 0 AND ${CONFIRMED_MICRO} = 0 AND ${PROVISIONAL_COUNT} = 0 AND ${UNRESOLVED_COUNT} = 0 THEN 1
  WHEN ${ZERO_COUNT} > 0 AND ${CONFIRMED_MICRO} = 0 AND ${PROVISIONAL_COUNT} = 0 AND ${UNRESOLVED_COUNT} = 0 THEN 1
  WHEN l.job_id IS NOT NULL AND l.amount_usd = 0 AND ${LEDGER_EVIDENCE} = 'confirmed_zero' THEN 1
  ELSE 0
END)`;

const PARTIAL_FLAG = `(CASE
  WHEN l.evidence_state = 'partial'
    OR (${RESERVED_MICRO} > 0 AND ${CONFIRMED_MICRO} > 0)
    OR (${USAGE_COUNT} > 0 AND ${UNRESOLVED_COUNT} > 0) THEN 1
  ELSE 0
END)`;

const MISSING_USAGE_FLAG = `(CASE
  WHEN ${TASK_COUNT} > 0 AND ${USAGE_COUNT} = 0 AND ${ZERO_COUNT} = 0 AND l.job_id IS NULL AND ${UNRESOLVED_COUNT} = 0 THEN 1
  ELSE 0
END)`;

const UNACCOUNTED_FLAG = `(CASE
  WHEN ${TASK_COUNT} = 0 AND l.job_id IS NULL AND b.state IS NULL
       AND j.status NOT IN (${ACTIVE_STATUSES.map((s) => `'${s}'`).join(",")}) THEN 1
  ELSE 0
END)`;

const EVIDENCE_STATE = `(CASE
  WHEN ${USAGE_COUNT} > 0 THEN 'usage_calculated'
  WHEN ${KNOWN_ZERO_FLAG} = 1 THEN 'confirmed_zero'
  WHEN ${PARTIAL_FLAG} = 1 THEN 'partial'
  WHEN ${LEGACY_FLAG} = 1 THEN 'legacy_unverified'
  WHEN ${PROVISIONAL_MICRO} > 0 THEN 'request_estimate'
  WHEN l.job_id IS NOT NULL THEN ${LEDGER_EVIDENCE}
  ELSE 'unknown'
END)`;

const CONFIRMED_SOURCE = `(CASE
  WHEN ${USAGE_COUNT} > 0 THEN 'provider_task_costs'
  WHEN ${TASK_COUNT} > 0 AND (${UNRESOLVED_COUNT} > 0 OR ${PROVISIONAL_COUNT} > 0) THEN 'none'
  WHEN l.job_id IS NOT NULL THEN 'ledger'
  WHEN ${ZERO_COUNT} > 0 THEN 'confirmed_zero'
  ELSE 'none'
END)`;

// Group expressions run over the `filtered` CTE aliases, not the underlying j/p tables.
const MANIFEST_CHARACTER_NAME = "(CASE WHEN json_valid(request_manifest_json) THEN json_extract(request_manifest_json, '$.manifest.character.displayName') END)";
const MANIFEST_LOOK_NAME = "(CASE WHEN json_valid(request_manifest_json) THEN json_extract(request_manifest_json, '$.manifest.look.displayName') END)";
const P_MANIFEST_CHARACTER_NAME = "(CASE WHEN json_valid(p.request_manifest_json) THEN json_extract(p.request_manifest_json, '$.manifest.character.displayName') END)";
const P_MANIFEST_LOOK_NAME = "(CASE WHEN json_valid(p.request_manifest_json) THEN json_extract(p.request_manifest_json, '$.manifest.look.displayName') END)";

// A voice job may carry its own frozen production scope (frozen_slot_json) without a manifest
// character. That frozen slot is the only fallback we allow; mutable preset/slot names are not.
const P_FROZEN_CHARACTER_ID = `(CASE
  WHEN json_valid(p.frozen_slot_json) THEN COALESCE(
    json_extract(p.frozen_slot_json, '$.characterId'),
    json_extract(p.frozen_slot_json, '$.presetId')
  )
END)`;
const P_FROZEN_LOOK_ID = `(CASE
  WHEN json_valid(p.frozen_slot_json) THEN json_extract(p.frozen_slot_json, '$.lookRevisionId')
END)`;
const P_ATTRIBUTED_CHARACTER_ID = `COALESCE(p.character_id, CASE WHEN p.job_id IS NOT NULL THEN ${P_FROZEN_CHARACTER_ID} END)`;
const P_ATTRIBUTED_LOOK_ID = `COALESCE(p.look_revision_id, CASE WHEN p.job_id IS NOT NULL THEN ${P_FROZEN_LOOK_ID} END)`;

const CHARACTER_GROUP_KEY = `(CASE
  WHEN attributed_character_id IS NOT NULL THEN attributed_character_id
  WHEN provenance_job_id IS NOT NULL AND provenance_operation = 'voice' THEN '__unassigned_voice'
  ELSE '__unknown_legacy'
END)`;
const CHARACTER_GROUP_LABEL = `(CASE
  WHEN attributed_character_id IS NOT NULL THEN COALESCE(${MANIFEST_CHARACTER_NAME}, attributed_character_id)
  WHEN provenance_job_id IS NOT NULL AND provenance_operation = 'voice' THEN 'Unassigned'
  ELSE 'Unknown/Legacy'
END)`;
const LOOK_GROUP_KEY = `(CASE
  WHEN attributed_look_revision_id IS NOT NULL THEN attributed_look_revision_id
  WHEN provenance_job_id IS NOT NULL AND provenance_operation = 'voice' THEN '__unassigned_voice'
  ELSE '__unknown_legacy'
END)`;
const LOOK_GROUP_LABEL = `(CASE
  WHEN attributed_look_revision_id IS NOT NULL THEN COALESCE(${MANIFEST_LOOK_NAME}, attributed_look_revision_id)
  WHEN provenance_job_id IS NOT NULL AND provenance_operation = 'voice' THEN 'Unassigned'
  ELSE 'Unknown/Legacy'
END)`;
const TEMPLATE_GROUP_KEY = "COALESCE(motion_preset_id, '__unknown_legacy')";
const TEMPLATE_GROUP_LABEL = `(CASE
  WHEN motion_preset_id IS NULL THEN 'Unknown/Legacy'
  ELSE motion_preset_id || ' v' || COALESCE(CAST(motion_preset_version AS TEXT), '?')
END)`;

const FILTERED_CTE = `
WITH filtered AS (
  SELECT
    j.id AS job_id, j.provider, j.kind, j.lane, j.label, j.status, j.verdict,
    j.estimate_usd, j.actual_usd, j.params, j.outputs, j.parent_id, j.episode_id, j.slot_id,
    j.created_at, j.submitted_at, j.completed_at,
    p.job_id AS provenance_job_id, p.operation AS provenance_operation, p.root_job_id, p.retry_of,
    p.motion_preset_id, p.motion_preset_version, p.character_id, p.look_revision_id,
    ${P_ATTRIBUTED_CHARACTER_ID} AS attributed_character_id,
    ${P_ATTRIBUTED_LOOK_ID} AS attributed_look_revision_id,
    p.frozen_slot_json, p.request_manifest_json, p.rate_snapshot_json, p.compiler_version, p.manifest_sha256,
    l.job_id AS ledger_job_id, l.amount_usd AS ledger_amount_usd, l.units_kind AS ledger_units_kind,
    l.units AS ledger_units, l.basis AS ledger_basis, l.evidence_state AS ledger_evidence_state,
    l.rate_version AS ledger_rate_version,
    b.state AS reservation_state, b.remaining_microusd AS reservation_remaining_micro,
    (SELECT s.kept_job_id FROM slots s WHERE s.id = j.slot_id) AS slot_kept_job_id,
    ${TASK_COUNT} AS task_count,
    ${USAGE_COUNT} AS usage_attempt_count,
    ${USAGE_SUM} AS usage_confirmed_micro,
    ${ZERO_COUNT} AS confirmed_zero_attempt_count,
    ${PROVISIONAL_COUNT} AS provisional_attempt_count,
    ${PROVISIONAL_TASK_SUM} AS provisional_task_micro,
    ${UNRESOLVED_COUNT} AS unresolved_attempt_count,
    COALESCE(tc.reported_credits, 0) AS reported_credits,
    COALESCE(tc.reported_credits_count, 0) AS reported_credits_count,
    ${EFFECTIVE_CREDITS} AS effective_reported_credits,
    ${EFFECTIVE_CREDITS_COUNT} AS effective_reported_credits_count,
    ${EFFECTIVE_FROM} AS reported_consumption_from,
    ${EFFECTIVE_TO} AS reported_consumption_to,
    COALESCE(tc.reported_output_seconds, 0) AS reported_output_seconds,
    COALESCE(tc.reported_input_seconds, 0) AS reported_input_seconds,
    COALESCE(tc.reported_input_images, 0) AS reported_input_images,
    ${CONFIRMED_MICRO} AS confirmed_micro,
    ${PROVISIONAL_MICRO} AS provisional_micro,
    ${RESERVED_MICRO} AS reserved_micro,
    ${UNKNOWN_MICRO} AS unknown_micro,
    ${LEGACY_FLAG} AS legacy_flag,
    ${KNOWN_ZERO_FLAG} AS known_zero_flag,
    ${PARTIAL_FLAG} AS partial_flag,
    ${MISSING_USAGE_FLAG} AS missing_usage_flag,
    ${UNACCOUNTED_FLAG} AS unaccounted_flag,
    ${EVIDENCE_STATE} AS evidence_state,
    ${CONFIRMED_SOURCE} AS confirmed_source,
    (CASE
       WHEN j.provider = 'elevenlabs'
         AND (${TASK_COUNT} > 0 OR (l.job_id IS NOT NULL AND ${LEDGER_KNOWN_EVIDENCE} AND l.units_kind = 'characters'))
         AND NOT (${ZERO_COUNT} > 0 AND ${USAGE_COUNT} = 0 AND ${PROVISIONAL_COUNT} = 0)
       THEN CAST(COALESCE(
         CASE WHEN json_valid(j.params) THEN json_extract(j.params, '$.characters') END,
         CASE WHEN l.units_kind = 'characters' AND ${LEDGER_KNOWN_EVIDENCE} THEN l.units END,
         0
       ) AS INTEGER)
       ELSE 0
     END) AS raw_input_characters,
    (CASE WHEN l.units_kind = 'characters' AND ${LEDGER_EVIDENCE} = 'legacy_unverified' THEN CAST(COALESCE(l.units, 0) AS INTEGER) ELSE 0 END) AS legacy_consumption_characters,
    COALESCE(
      l.rate_version,
      CASE WHEN ${ATTRIBUTION_JSON} THEN json_extract(l.attribution_json, '$.rateVersion') END,
      CASE WHEN ${ATTRIBUTION_JSON} THEN json_extract(l.attribution_json, '$.capturedRateSnapshot.version') END,
      CASE WHEN json_valid(p.rate_snapshot_json) THEN json_extract(p.rate_snapshot_json, '$.version') END
    ) AS rate_version,
    COALESCE(
      CASE WHEN ${ATTRIBUTION_JSON} THEN json_extract(l.attribution_json, '$.capturedRateSnapshot.checkedAtIsoDate') END,
      CASE WHEN json_valid(p.rate_snapshot_json) THEN json_extract(p.rate_snapshot_json, '$.checkedAtIsoDate') END
    ) AS rate_checked_at,
    COALESCE(
      CASE WHEN json_valid(p.rate_snapshot_json) THEN json_extract(p.rate_snapshot_json, '$.rates') END,
      CASE WHEN json_valid(p.rate_snapshot_json) THEN json_extract(p.rate_snapshot_json, '$.per1kCharsMicroUsdByModel') END,
      CASE WHEN ${ATTRIBUTION_JSON} THEN json_extract(l.attribution_json, '$.capturedRateSnapshot.rates') END,
      CASE WHEN ${ATTRIBUTION_JSON} THEN json_extract(l.attribution_json, '$.capturedRateSnapshot.per1kCharsMicroUsdByModel') END
    ) AS rate_snapshot_rates_json
  FROM jobs j
  LEFT JOIN job_provenance p ON p.job_id = j.id
  LEFT JOIN ledger l ON l.job_id = j.id
  LEFT JOIN budget_reservations b ON b.job_id = j.id
  ${TASK_ROLLUP}
  WHERE 1 = 1
)`;

// The CTE above intentionally contains no user values; callers add a second WHERE layer with
// only bound placeholders. We cannot append a WHERE after the CTE's own WHERE, so build the
// predicate into the CTE body instead. Exported so the lightweight spend summary derives its
// recorded-spend buckets from the identical per-job evidence split and can never disagree.
export function filteredCte(whereSql: string): string {
  if (!whereSql) return FILTERED_CTE;
  return FILTERED_CTE.replace("WHERE 1 = 1", `${whereSql}`);
}

// ---------------------------------------------------------------- per-job money evidence

export type JobMoneyEvidence = {
  /** Confirmed money from the authoritative read model (task usage or ledger), integer micro-USD. */
  confirmedMicroUsd: MicroUsd;
  /** Confirmed money as USD; null when nothing is recorded (an unrecorded charge is never an invented zero). */
  confirmedUsd: number | null;
  evidenceState: "usage_calculated" | "confirmed_zero" | "partial" | "legacy_unverified" | "request_estimate" | "unknown";
  legacy: boolean;
  knownZero: boolean;
  partial: boolean;
  provisionalMicroUsd: MicroUsd;
  /** Open held reservation exposure; deliberately separate from confirmed money. */
  reservedMicroUsd: MicroUsd;
  unknownMicroUsd: MicroUsd;
  rateVersion: string | null;
  basis: string | null;
};

/**
 * The authoritative money/evidence split for one job, read through the same filtered CTE as
 * every other accounting view (so export surfaces can never disagree with Usage). Read-only:
 * source ledger/jobs/attempts/reservations rows are never modified. A displayed
 * `jobs.actual_usd` alone is not evidence — provisional or partial totals stay unconfirmed
 * here, a recorded zero stays a real zero, and a legacy ledger row keeps its labeled baseline.
 */
export function jobMoneyEvidence(jobId: string): JobMoneyEvidence | null {
  const row = getDb()
    .prepare(
      `${filteredCte("WHERE j.id = ?")}
    SELECT confirmed_micro, provisional_micro, reserved_micro, unknown_micro, evidence_state,
           legacy_flag, known_zero_flag, partial_flag, rate_version, ledger_basis
    FROM filtered`,
    )
    .get(jobId) as Record<string, any> | undefined;
  if (!row) return null;
  const evidenceState = row.evidence_state as JobMoneyEvidence["evidenceState"];
  const recorded = evidenceState === "usage_calculated" || evidenceState === "confirmed_zero" || evidenceState === "partial" || evidenceState === "legacy_unverified";
  return {
    confirmedMicroUsd: row.confirmed_micro ?? 0,
    confirmedUsd: recorded ? (row.confirmed_micro ?? 0) / 1_000_000 : null,
    evidenceState,
    legacy: !!row.legacy_flag,
    knownZero: !!row.known_zero_flag,
    partial: !!row.partial_flag,
    provisionalMicroUsd: row.provisional_micro ?? 0,
    reservedMicroUsd: row.reserved_micro ?? 0,
    unknownMicroUsd: row.unknown_micro ?? 0,
    rateVersion: row.rate_version ?? null,
    basis: safeBasisText(row.ledger_basis),
  };
}

// ---------------------------------------------------------------- DTO types

export type UsageCostBreakdown = {
  /** Confirmed computed production spend for this job, integer micro-USD. */
  confirmedMicroUsd: MicroUsd;
  confirmedUsd: number;
  confirmedSource: "provider_task_costs" | "ledger" | "confirmed_zero" | "none";
  evidenceState: "usage_calculated" | "confirmed_zero" | "partial" | "legacy_unverified" | "request_estimate" | "unknown";
  legacy: boolean;
  knownZero: boolean;
  partial: boolean;
  missingUsage: boolean;
  /** Explicitly not confirmed; never added to confirmedMicroUsd. */
  provisionalMicroUsd: MicroUsd;
  reservedMicroUsd: MicroUsd;
  unknownMicroUsd: MicroUsd;
  rateVersion: string | null;
  rateCheckedAtIsoDate: string | null;
  /** Frozen rate values only (no source URL / credentials). */
  rateSnapshotRates: Record<string, unknown> | null;
  basis: string | null;
};

export type UsageAttribution = {
  state: "frozen" | "unassigned_voice" | "unknown_legacy";
  characterId: string | null;
  characterLabel: string;
  lookRevisionId: string | null;
  lookRevisionNumber: number | null;
  lookLabel: string;
};

export type UsageJobRow = {
  jobId: string;
  provider: ProviderId;
  kind: JobKind;
  operation: JobOperation;
  lane: Lane;
  status: JobStatus;
  verdict: Verdict;
  label: string | null;
  createdAt: number;
  createdAtIso: string;
  completedAt: number | null;
  completedAtIso: string | null;
  episodeId: string | null;
  episodeLabel: string;
  slotId: string | null;
  slotLabel: string;
  rootJobId: string;
  retryOf: string | null;
  template: { id: string; version: number | null; label: string } | null;
  compilerVersion: string | null;
  manifestSha256: string | null;
  attribution: UsageAttribution;
  cost: UsageCostBreakdown;
  lineage: {
    /** All charged attempts in this row's selected lineage family. */
    chainConfirmedMicroUsd: MicroUsd;
    /** This job's own charge; deliberately separate from the chain total. */
    jobConfirmedMicroUsd: MicroUsd;
  };
  quantities: {
    rawInputCharacters: number | null;
    reportedConsumptionCredits: number | null;
    reportedConsumptionUnit: "credits" | null;
    reportedConsumptionEvidence: "usage" | "partial" | "request_estimate" | "unavailable" | null;
    reportedConsumptionAttempts: number | null;
    reportedConsumptionFrom: number | null;
    reportedConsumptionTo: number | null;
    reportedOutputSeconds: number | null;
    reportedInputSeconds: number | null;
    reportedInputImages: number | null;
    legacyLedgerCharacters: number | null;
  };
  durations: {
    requestedSeconds: number | null;
    deliveredSeconds: number | null;
    deliveredSecondsSource: "stored_output" | "probed_output" | "unknown";
    keptSeconds: number | null;
    keptSecondsSource: "stored_output" | "probed_output" | "not_kept" | "unknown";
  };
};

export type UsageGroup = {
  key: string;
  label: string;
  version: number | null;
  jobs: number;
  confirmedMicroUsd: MicroUsd;
  confirmedUsd: number;
  killedMicroUsd: MicroUsd;
  provisionalMicroUsd: MicroUsd;
  reservedMicroUsd: MicroUsd;
  unknownMicroUsd: MicroUsd;
};

export type UsageKeptFinal = {
  jobId: string;
  slotId: string | null;
  episodeId: string | null;
  rootJobId: string;
  durationSeconds: number | null;
  durationSource: "stored_output" | "probed_output" | "unknown";
  completedAt: number | null;
};

export type UsageLineage = {
  rootJobId: string;
  jobs: number;
  chainConfirmedMicroUsd: MicroUsd;
  chainConfirmedUsd: number;
  killedMicroUsd: MicroUsd;
  keptFinalVideoId: string | null;
};

export type UsageCompleteness = {
  /** True only when no provisional, unknown, legacy, partial, missing-usage or unaccounted row exists. */
  exact: boolean;
  confirmedComplete: boolean;
  keptDurationsComplete: boolean;
  /** True only when the ratio also has a real kept-second denominator. */
  ratioExact: boolean;
  issues: string[];
  counts: {
    jobs: number;
    confirmedUsageJobs: number;
    confirmedZeroJobs: number;
    provisionalJobs: number;
    reservedJobs: number;
    unknownJobs: number;
    legacyJobs: number;
    partialJobs: number;
    missingUsageJobs: number;
    unaccountedJobs: number;
    keptFinalVideos: number;
    keptFinalVideosWithKnownDuration: number;
  };
};

export type UsageAnalyticsReport = {
  schemaVersion: typeof USAGE_ANALYTICS_SCHEMA_VERSION;
  filter: UsageAnalyticsFilter;
  window: { fromIso: string | null; toIso: string | null; toExclusive: true };
  production: {
    confirmedMicroUsd: MicroUsd;
    confirmedUsd: number;
    killedMicroUsd: MicroUsd;
    killedUsd: number;
    provisionalMicroUsd: MicroUsd;
    reservedMicroUsd: MicroUsd;
    unknownMicroUsd: MicroUsd;
    legacyBaselineMicroUsd: MicroUsd;
    legacyBaselineUsd: number;
  };
  /** Overall provider totals count one shared voice charge once. */
  voice: {
    jobs: number;
    confirmedMicroUsd: MicroUsd;
    confirmedUsd: number;
  };
  inputQuantities: {
    rawInputCharacters: number;
    reportedConsumptionCredits: number | null;
    reportedConsumptionUnit: "credits";
    reportedConsumptionEvidence: "usage" | "partial" | "unavailable";
    reportedConsumptionAttempts: number;
    legacyLedgerCharacters: number;
    legacyCharactersAreRaw: false;
    videoReported: { outputSeconds: number; inputSeconds: number; inputImages: number };
  };
  kept: {
    finalVideos: number;
    knownDurations: number;
    unknownDurations: number;
    totalSeconds: number;
    costPerKeptVideoSecondUsd: number | null;
    costPerKeptVideoSecondMicroUsd: number | null;
    ratioExact: boolean;
    finals: UsageKeptFinal[];
  };
  groups: {
    byProvider: UsageGroup[];
    byLane: UsageGroup[];
    byStatus: UsageGroup[];
    byVerdict: UsageGroup[];
    byTemplateVersion: UsageGroup[];
    byCharacter: UsageGroup[];
    byLook: UsageGroup[];
    byEpisode: UsageGroup[];
    bySlot: UsageGroup[];
  };
  lineages: UsageLineage[];
  completeness: UsageCompleteness;
};

export type UsageCsvExport = {
  schemaVersion: typeof USAGE_ANALYTICS_SCHEMA_VERSION;
  columns: string[];
  data: UsageJobRow[];
  text: string;
  /** Re-iterate the same filtered full-history rows without any paging/limit argument. */
  iterator: () => IterableIterator<string>;
};

// ---------------------------------------------------------------- root / lineage helpers

type ParentMap = Map<string, string | null>;

function loadParentMap(): ParentMap {
  const out: ParentMap = new Map();
  for (const row of getDb().prepare("SELECT id, parent_id FROM jobs").iterate() as Iterable<{ id: string; parent_id: string | null }>) {
    out.set(row.id, row.parent_id);
  }
  return out;
}

type RootResolution = { rootJobId: string; state: "frozen" | "derived" | "missing_ancestor" | "cycle" };

/**
 * Resolve a lineage root without ever traversing forever. Frozen provenance wins; legacy jobs
 * fall back to parent_id. A cycle or missing ancestor is isolated and labeled, not guessed.
 */
function makeRootResolver() {
  let parents: ParentMap | null = null;
  const cache = new Map<string, RootResolution>();
  return {
    resolve(jobId: string, frozenRoot: string | null): RootResolution {
      if (frozenRoot) return { rootJobId: frozenRoot, state: "frozen" };
      const cached = cache.get(jobId);
      if (cached) return cached;
      parents ??= loadParentMap();
      const seen = new Set<string>();
      let current = jobId;
      for (;;) {
        if (seen.has(current)) {
          const res: RootResolution = { rootJobId: `cycle:${current}`, state: "cycle" };
          cache.set(jobId, res);
          return res;
        }
        seen.add(current);
        if (!parents.has(current)) {
          const res: RootResolution = { rootJobId: `missing:${jobId}`, state: "missing_ancestor" };
          cache.set(jobId, res);
          return res;
        }
        const parent = parents.get(current) ?? null;
        if (!parent) {
          const res: RootResolution = { rootJobId: current, state: "derived" };
          cache.set(jobId, res);
          return res;
        }
        current = parent;
      }
    },
  };
}

// ---------------------------------------------------------------- local duration helpers

type StoredOutput = {
  path?: unknown;
  name?: unknown;
  kind?: unknown;
  mime?: unknown;
  bytes?: unknown;
  durationS?: unknown;
  role?: unknown;
};

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finiteNonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function selectedDeliveryId(params: unknown): string | null {
  const p = asRecord(params);
  const id = p?.selectedDeliveryId;
  return typeof id === "string" && id ? id : null;
}

function videoOutput(outputs: unknown, params?: unknown): StoredOutput | null {
  if (!Array.isArray(outputs)) return null;
  const videos = outputs.map(asRecord).filter((o): o is Record<string, unknown> => !!o && o.kind === "video");
  const selectedId = selectedDeliveryId(params);
  if (selectedId) {
    // The exact selected delivery variant is the delivered take. A selection whose output is
    // missing means an unknown duration — never a silent fallback to the historical main.
    return (videos.find((o) => o.variantId === selectedId) ?? null) as StoredOutput | null;
  }
  return (videos.find((o) => o.role === "main") ?? videos[0] ?? null) as StoredOutput | null;
}

function storedVideoDuration(outputs: unknown, params?: unknown): number | null {
  const output = videoOutput(outputs, params);
  return output ? finiteNonnegative(output.durationS) : null;
}

async function deliveredVideoDuration(
  outputs: unknown,
  options: UsageAnalyticsOptions,
  params?: unknown,
): Promise<{ seconds: number | null; source: "stored_output" | "probed_output" | "unknown" }> {
  const output = videoOutput(outputs, params);
  if (!output) return { seconds: null, source: "unknown" };
  const stored = finiteNonnegative(output.durationS);
  if (stored != null) return { seconds: stored, source: "stored_output" };
  const outputPath = typeof output.path === "string" ? output.path : null;
  if (!outputPath || !insideDataDir(outputPath) || !fs.existsSync(outputPath)) return { seconds: null, source: "unknown" };
  try {
    const duration = await (options.durationProbe ?? defaultDurationProbe)(outputPath);
    return Number.isFinite(duration) && (duration as number) >= 0
      ? { seconds: duration as number, source: "probed_output" }
      : { seconds: null, source: "unknown" };
  } catch {
    return { seconds: null, source: "unknown" };
  }
}

const defaultDurationProbe: UsageDurationProbe = async (absolutePath) => {
  const info = await probe(absolutePath);
  return info.durationS;
};

// ---------------------------------------------------------------- kept final selection

type KeptCandidateRow = {
  job_id: string;
  slot_id: string | null;
  episode_id: string | null;
  root_job_id: string | null;
  parent_id: string | null;
  params: string;
  outputs: string;
  completed_at: number | null;
  created_at: number;
  slot_kept_job_id: string | null;
};

type KeptResolution = {
  selected: Map<string, UsageKeptFinal>;
  families: number;
};

/**
 * Resolve exactly one current kept final per slot (or per no-slot lineage family). Superseded
 * previews and audio jobs never contribute seconds. Stored output duration wins; the local
 * probe is only attempted for the selected final when its stored duration is missing.
 */
async function resolveKeptFinals(filter: UsageAnalyticsFilter, options: UsageAnalyticsOptions): Promise<KeptResolution> {
  const where = filterWhere(filter);
  const cte = filteredCte(where.sql);
  const sql = `${cte}
    SELECT job_id, slot_id, episode_id, root_job_id, parent_id, params, outputs, completed_at, created_at, slot_kept_job_id
    FROM filtered
    WHERE verdict = 'kept' AND provider = 'minimax'
      AND kind IN (${VIDEO_KINDS.map(() => "?").join(",")})
    ORDER BY created_at DESC, job_id DESC`;
  const rows = getDb().prepare(sql).all(...where.args, ...VIDEO_KINDS) as KeptCandidateRow[];
  if (!rows.length) return { selected: new Map(), families: 0 };

  const resolver = makeRootResolver();
  const allParents = loadParentMap();
  const familyOf = (r: KeptCandidateRow): string => {
    if (r.slot_id) return `slot:${r.slot_id}`;
    return `root:${resolver.resolve(r.job_id, r.root_job_id).rootJobId}`;
  };

  const families = new Map<string, KeptCandidateRow[]>();
  for (const row of rows) {
    const family = familyOf(row);
    const list = families.get(family) ?? [];
    list.push(row);
    families.set(family, list);
  }

  const isAncestor = (ancestorId: string, descendant: KeptCandidateRow): boolean => {
    let current: string | null = descendant.parent_id;
    const seen = new Set<string>();
    while (current) {
      if (current === ancestorId) return true;
      if (seen.has(current) || !allParents.has(current)) return false;
      seen.add(current);
      current = allParents.get(current) ?? null;
    }
    return false;
  };

  const selected = new Map<string, UsageKeptFinal>();
  for (const list of families.values()) {
    const remaining = list.filter((candidate) => !list.some((other) => other.job_id !== candidate.job_id && isAncestor(candidate.job_id, other)));
    const pool = remaining.length ? remaining : list;
    const slotKeeper = pool.find((r) => r.slot_id && r.slot_kept_job_id === r.job_id);
    const chosen = slotKeeper ?? pool.slice().sort((a, b) => (b.completed_at ?? b.created_at) - (a.completed_at ?? a.created_at) || b.created_at - a.created_at || a.job_id.localeCompare(b.job_id))[0];
    if (!chosen) continue;
    const duration = await deliveredVideoDuration(parseJson(chosen.outputs, []), options, parseJson(chosen.params, {}));
    selected.set(chosen.job_id, {
      jobId: chosen.job_id,
      slotId: chosen.slot_id,
      episodeId: chosen.episode_id,
      rootJobId: resolver.resolve(chosen.job_id, chosen.root_job_id).rootJobId,
      durationSeconds: duration.seconds,
      durationSource: duration.source === "probed_output" ? "probed_output" : duration.source === "stored_output" ? "stored_output" : "unknown",
      completedAt: chosen.completed_at,
    });
  }
  return { selected, families: families.size };
}

// ---------------------------------------------------------------- row mapping

function nestedValue(value: unknown, path: string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    const record = asRecord(current);
    if (!record) return null;
    current = record[key];
  }
  return current;
}

function nestedString(value: unknown, path: string[]): string | null {
  const current = nestedValue(value, path);
  return typeof current === "string" && current.trim() ? current : null;
}

function nestedNumber(value: unknown, path: string[]): number | null {
  const current = nestedValue(value, path);
  return typeof current === "number" && Number.isFinite(current) ? current : null;
}

function requestedSeconds(params: unknown): number | null {
  const p = asRecord(params);
  return p ? finiteNonnegative(p.duration) : null;
}

/** Cost-basis display text: keep the recorded basis but never leak an embedded provider URL. */
export function safeBasisText(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.replace(/https?:\/\/[^\s]+/gi, "[provider-url-redacted]").slice(0, 1000);
}

function rowToUsageJob(row: Record<string, any>, chainMicro: MicroUsd, kept: UsageKeptFinal | undefined, resolvedRootJobId: string): UsageJobRow {
  const jobId = row.job_id as string;
  const operation = (row.provenance_operation as JobOperation | null) ?? jobKindToOperation(row.kind as JobKind);
  const manifest = parseJson<{ manifest?: Record<string, unknown> } | null>(row.request_manifest_json, null);
  const frozenSlot = parseJson<Record<string, unknown> | null>(row.frozen_slot_json, null);
  const characterId = (row.attributed_character_id as string | null) ?? null;
  const lookRevisionId = (row.attributed_look_revision_id as string | null) ?? null;
  const attributionState = characterId ? "frozen" : row.provenance_job_id && operation === "voice" ? "unassigned_voice" : "unknown_legacy";
  const characterLabel = characterId
    ? nestedString(manifest?.manifest, ["character", "displayName"]) ?? characterId
    : attributionState === "unassigned_voice" ? "Unassigned" : "Unknown/Legacy";
  const lookLabel = lookRevisionId
    ? nestedString(manifest?.manifest, ["look", "displayName"]) ?? lookRevisionId
    : attributionState === "unassigned_voice" ? "Unassigned" : "Unknown/Legacy";
  const templateId = (row.motion_preset_id as string | null) ?? null;
  const templateVersion = (row.motion_preset_version as number | null) ?? null;
  const lookRevisionNumber = finiteNonnegative(nestedNumber(manifest?.manifest, ["look", "revision"]));
  const slotPosition = finiteNonnegative(frozenSlot?.position);
  const keptSeconds = kept?.jobId === jobId ? kept.durationSeconds : null;
  const storedDuration = storedVideoDuration(parseJson(row.outputs, []), parseJson(row.params, {}));
  const delivered = kept?.jobId === jobId ? kept.durationSeconds : storedDuration;
  const deliveredSource: UsageJobRow["durations"]["deliveredSecondsSource"] =
    kept?.jobId === jobId ? (kept.durationSource === "unknown" ? "unknown" : kept.durationSource) : storedDuration != null ? "stored_output" : "unknown";
  const basis = safeBasisText(row.ledger_basis);

  return {
    jobId,
    provider: row.provider,
    kind: row.kind,
    operation,
    lane: row.lane,
    status: row.status,
    verdict: row.verdict,
    label: row.label ?? null,
    createdAt: row.created_at,
    createdAtIso: new Date(row.created_at).toISOString(),
    completedAt: row.completed_at ?? null,
    completedAtIso: row.completed_at == null ? null : new Date(row.completed_at).toISOString(),
    episodeId: row.episode_id ?? null,
    episodeLabel: row.episode_id ?? "Unknown/Legacy",
    slotId: row.slot_id ?? null,
    slotLabel: row.slot_id ? (slotPosition != null ? `Slot ${slotPosition}` : row.slot_id) : "Unknown/Legacy",
    rootJobId: resolvedRootJobId,
    retryOf: row.retry_of ?? null,
    template: templateId ? { id: templateId, version: templateVersion, label: `${templateId} v${templateVersion ?? "?"}` } : null,
    compilerVersion: row.compiler_version ?? null,
    manifestSha256: row.manifest_sha256 ?? null,
    attribution: {
      state: attributionState as UsageAttribution["state"],
      characterId,
      characterLabel,
      lookRevisionId,
      lookRevisionNumber,
      lookLabel,
    },
    cost: {
      confirmedMicroUsd: row.confirmed_micro ?? 0,
      confirmedUsd: (row.confirmed_micro ?? 0) / 1_000_000,
      confirmedSource: row.confirmed_source,
      evidenceState: row.evidence_state,
      legacy: !!row.legacy_flag,
      knownZero: !!row.known_zero_flag,
      partial: !!row.partial_flag,
      missingUsage: !!row.missing_usage_flag,
      provisionalMicroUsd: row.provisional_micro ?? 0,
      reservedMicroUsd: row.reserved_micro ?? 0,
      unknownMicroUsd: row.unknown_micro ?? 0,
      rateVersion: row.rate_version ?? null,
      rateCheckedAtIsoDate: row.rate_checked_at ?? null,
      rateSnapshotRates: parseJson<Record<string, unknown> | null>(row.rate_snapshot_rates_json, null),
      basis,
    },
    lineage: {
      chainConfirmedMicroUsd: chainMicro,
      jobConfirmedMicroUsd: row.confirmed_micro ?? 0,
    },
    quantities: {
      rawInputCharacters: row.provider === "elevenlabs" ? (row.raw_input_characters ?? 0) : null,
      reportedConsumptionCredits:
        row.provider === "elevenlabs" && (row.effective_reported_credits_count ?? 0) > 0 ? (row.effective_reported_credits ?? 0) : null,
      reportedConsumptionUnit: row.provider === "elevenlabs" ? "credits" : null,
      reportedConsumptionEvidence:
        row.provider !== "elevenlabs"
          ? null
          : (row.effective_reported_credits_count ?? 0) > 0
            ? row.usage_attempt_count > 0 && (row.effective_reported_credits_count ?? 0) < row.usage_attempt_count
              ? "partial"
              : "usage"
            : row.provisional_attempt_count > 0
              ? "request_estimate"
              : "unavailable",
      reportedConsumptionAttempts: row.provider === "elevenlabs" ? (row.effective_reported_credits_count ?? 0) : null,
      reportedConsumptionFrom: row.provider === "elevenlabs" ? (row.reported_consumption_from ?? null) : null,
      reportedConsumptionTo: row.provider === "elevenlabs" ? (row.reported_consumption_to ?? null) : null,
      reportedOutputSeconds: row.reported_output_seconds || null,
      reportedInputSeconds: row.reported_input_seconds || null,
      reportedInputImages: row.reported_input_images || null,
      legacyLedgerCharacters: row.legacy_consumption_characters || null,
    },
    durations: {
      requestedSeconds: requestedSeconds(parseJson(row.params, {})),
      deliveredSeconds: delivered,
      deliveredSecondsSource: deliveredSource,
      keptSeconds,
      keptSecondsSource: kept?.jobId === jobId ? (kept.durationSource === "unknown" ? "unknown" : kept.durationSource) : "not_kept",
    },
  };
}

type FamilyStat = { jobs: number; confirmed: number; killed: number; keptFinalVideoId: string | null; rootJobId: string };
type LoadedRows = { rows: UsageJobRow[]; kept: KeptResolution; lineages: Map<string, FamilyStat> };

/**
 * One lightweight full-history pass for lineage-chain totals. Report callers never load job
 * params, outputs or provider payloads for this metric; the CSV pass separately streams the
 * complete rows it serializes.
 */
function loadLineageStats(filter: UsageAnalyticsFilter): Map<string, FamilyStat> {
  const where = filterWhere(filter);
  const cte = filteredCte(where.sql);
  const sql = `${cte}
    SELECT job_id, parent_id, root_job_id, confirmed_micro, verdict
    FROM filtered`;
  const resolver = makeRootResolver();
  const family = new Map<string, FamilyStat>();
  for (const raw of getDb().prepare(sql).iterate(...where.args) as Iterable<Record<string, any>>) {
    const root = resolver.resolve(raw.job_id, raw.root_job_id ?? null).rootJobId;
    const stat = family.get(root) ?? { jobs: 0, confirmed: 0, killed: 0, keptFinalVideoId: null, rootJobId: root };
    stat.jobs += 1;
    stat.confirmed += raw.confirmed_micro ?? 0;
    if (raw.verdict === "killed") stat.killed += raw.confirmed_micro ?? 0;
    family.set(root, stat);
  }
  return family;
}

async function loadRows(filter: UsageAnalyticsFilter, options: UsageAnalyticsOptions): Promise<LoadedRows> {
  const where = filterWhere(filter);
  const cte = filteredCte(where.sql);
  const kept = await resolveKeptFinals(filter, options);
  const family = loadLineageStats(filter);
  const sql = `${cte}
    SELECT * FROM filtered
    ORDER BY created_at DESC, job_id DESC`;
  const resolver = makeRootResolver();
  const rows: UsageJobRow[] = [];
  for (const raw of getDb().prepare(sql).iterate(...where.args) as Iterable<Record<string, any>>) {
    const root = resolver.resolve(raw.job_id, raw.root_job_id ?? null).rootJobId;
    const chainMicro = family.get(root)?.confirmed ?? (raw.confirmed_micro ?? 0);
    rows.push(rowToUsageJob(raw, chainMicro, kept.selected.get(raw.job_id), root));
  }
  return { rows, kept, lineages: family };
}

// ---------------------------------------------------------------- SQL aggregates

function usageGroups(cte: string, args: SqlArgs, keyExpr: string, labelExpr: string, versionExpr: string): UsageGroup[] {
  const sql = `${cte}
    SELECT
      ${keyExpr} AS group_key,
      ${labelExpr} AS group_label,
      ${versionExpr} AS group_version,
      COUNT(*) AS jobs,
      COALESCE(SUM(confirmed_micro), 0) AS confirmed_micro,
      COALESCE(SUM(CASE WHEN verdict = 'killed' THEN confirmed_micro ELSE 0 END), 0) AS killed_micro,
      COALESCE(SUM(provisional_micro), 0) AS provisional_micro,
      COALESCE(SUM(reserved_micro), 0) AS reserved_micro,
      COALESCE(SUM(unknown_micro), 0) AS unknown_micro
    FROM filtered
    GROUP BY group_key, group_label, group_version
    ORDER BY confirmed_micro DESC, group_label ASC`;
  return (getDb().prepare(sql).all(...args) as Record<string, any>[]).map((r) => ({
    key: r.group_key,
    label: r.group_label,
    version: r.group_version ?? null,
    jobs: r.jobs,
    confirmedMicroUsd: r.confirmed_micro,
    confirmedUsd: r.confirmed_micro / 1_000_000,
    killedMicroUsd: r.killed_micro,
    provisionalMicroUsd: r.provisional_micro,
    reservedMicroUsd: r.reserved_micro,
    unknownMicroUsd: r.unknown_micro,
  }));
}

type TotalsRow = {
  jobs: number;
  confirmed_micro: number;
  killed_micro: number;
  provisional_micro: number;
  reserved_micro: number;
  unknown_micro: number;
  legacy_micro: number;
  legacy_jobs: number;
  confirmed_usage_jobs: number;
  confirmed_zero_jobs: number;
  provisional_jobs: number;
  reserved_jobs: number;
  unknown_jobs: number;
  partial_jobs: number;
  missing_usage_jobs: number;
  unaccounted_jobs: number;
  raw_input_characters: number;
  reported_credits: number;
  legacy_consumption_characters: number;
  reported_output_seconds: number;
  reported_input_seconds: number;
  reported_input_images: number;
  voice_jobs: number;
  voice_confirmed_micro: number;
  voice_usage_attempts: number;
  voice_reported_credits: number;
  voice_reported_credit_attempts: number;
};

function totalsFor(cte: string, args: SqlArgs): TotalsRow {
  const sql = `${cte}
    SELECT
      COUNT(*) AS jobs,
      COALESCE(SUM(confirmed_micro), 0) AS confirmed_micro,
      COALESCE(SUM(CASE WHEN verdict = 'killed' THEN confirmed_micro ELSE 0 END), 0) AS killed_micro,
      COALESCE(SUM(provisional_micro), 0) AS provisional_micro,
      COALESCE(SUM(reserved_micro), 0) AS reserved_micro,
      COALESCE(SUM(unknown_micro), 0) AS unknown_micro,
      COALESCE(SUM(CASE WHEN legacy_flag = 1 THEN confirmed_micro ELSE 0 END), 0) AS legacy_micro,
      COALESCE(SUM(legacy_flag), 0) AS legacy_jobs,
      COALESCE(SUM(CASE WHEN usage_attempt_count > 0 THEN 1 ELSE 0 END), 0) AS confirmed_usage_jobs,
      COALESCE(SUM(known_zero_flag), 0) AS confirmed_zero_jobs,
      COALESCE(SUM(CASE WHEN provisional_micro > 0 THEN 1 ELSE 0 END), 0) AS provisional_jobs,
      COALESCE(SUM(CASE WHEN reserved_micro > 0 THEN 1 ELSE 0 END), 0) AS reserved_jobs,
      COALESCE(SUM(CASE WHEN unknown_micro > 0 OR unresolved_attempt_count > 0 THEN 1 ELSE 0 END), 0) AS unknown_jobs,
      COALESCE(SUM(partial_flag), 0) AS partial_jobs,
      COALESCE(SUM(missing_usage_flag), 0) AS missing_usage_jobs,
      COALESCE(SUM(unaccounted_flag), 0) AS unaccounted_jobs,
      COALESCE(SUM(raw_input_characters), 0) AS raw_input_characters,
      COALESCE(SUM(reported_credits), 0) AS reported_credits,
      COALESCE(SUM(legacy_consumption_characters), 0) AS legacy_consumption_characters,
      COALESCE(SUM(reported_output_seconds), 0) AS reported_output_seconds,
      COALESCE(SUM(reported_input_seconds), 0) AS reported_input_seconds,
      COALESCE(SUM(reported_input_images), 0) AS reported_input_images,
      COUNT(DISTINCT CASE WHEN provider = 'elevenlabs' AND kind = 'el_tts' THEN job_id END) AS voice_jobs,
      COALESCE(SUM(CASE WHEN provider = 'elevenlabs' AND kind = 'el_tts' THEN confirmed_micro ELSE 0 END), 0) AS voice_confirmed_micro,
      COALESCE(SUM(CASE WHEN provider = 'elevenlabs' AND kind = 'el_tts' THEN usage_attempt_count ELSE 0 END), 0) AS voice_usage_attempts,
      COALESCE(SUM(CASE WHEN provider = 'elevenlabs' AND kind = 'el_tts' THEN effective_reported_credits ELSE 0 END), 0) AS voice_reported_credits,
      COALESCE(SUM(CASE WHEN provider = 'elevenlabs' AND kind = 'el_tts' THEN effective_reported_credits_count ELSE 0 END), 0) AS voice_reported_credit_attempts
    FROM filtered`;
  return getDb().prepare(sql).get(...args) as TotalsRow;
}

// ---------------------------------------------------------------- public report

export async function queryUsageAnalytics(rawFilter: UsageAnalyticsFilter | unknown = {}, options: UsageAnalyticsOptions = {}): Promise<UsageAnalyticsReport> {
  const filter = normalizeUsageFilter(rawFilter);
  const where = filterWhere(filter);
  const cte = filteredCte(where.sql);
  const totals = totalsFor(cte, where.args);
  const kept = await resolveKeptFinals(filter, options);
  const familyStats = loadLineageStats(filter);
  const keptFinals = [...kept.selected.values()];
  for (const final of keptFinals) {
    const stat = familyStats.get(final.rootJobId);
    if (stat) stat.keptFinalVideoId = final.jobId;
  }
  const knownKept = keptFinals.filter((f) => f.durationSeconds != null);
  const unknownKept = keptFinals.filter((f) => f.durationSeconds == null);
  const keptSeconds = knownKept.reduce((a, f) => a + (f.durationSeconds ?? 0), 0);
  const keptDurationsComplete = unknownKept.length === 0;
  const chargeComplete =
    totals.legacy_jobs === 0 &&
    totals.provisional_jobs === 0 &&
    totals.unknown_jobs === 0 &&
    totals.partial_jobs === 0 &&
    totals.missing_usage_jobs === 0 &&
    totals.unaccounted_jobs === 0 &&
    totals.reserved_jobs === 0;
  const exact = chargeComplete && keptDurationsComplete;
  const ratioExact = exact && keptFinals.length > 0 && keptSeconds > 0;
  // Architecture rule: if ANY selected kept final has an unknown actual duration, the primary
  // ratio is Unknown/null. Spend divided by only-known seconds would be a misleading exactness.
  const ratioUsd = keptDurationsComplete && keptFinals.length > 0 && keptSeconds > 0 ? totals.confirmed_micro / 1_000_000 / keptSeconds : null;
  const issues: string[] = [];
  if (totals.legacy_jobs) issues.push(`${totals.legacy_jobs} legacy job(s) use a labeled legacy ledger baseline; usage and rates are not reconstructed.`);
  if (totals.provisional_jobs) issues.push(`${totals.provisional_jobs} job(s) are provisional/request-estimated and are not confirmed spend.`);
  if (totals.unknown_jobs) issues.push(`${totals.unknown_jobs} job(s) have an unknown/unresolved outcome.`);
  if (totals.partial_jobs) issues.push(`${totals.partial_jobs} job(s) are partially settled; the remainder is reserved.`);
  if (totals.reserved_jobs) issues.push(`${totals.reserved_jobs} job(s) still hold unresolved reservation exposure.`);
  if (totals.missing_usage_jobs) issues.push(`${totals.missing_usage_jobs} job(s) are missing accepted usage.`);
  if (totals.unaccounted_jobs) issues.push(`${totals.unaccounted_jobs} finished job(s) have no charge evidence; zero is not assumed.`);
  if (unknownKept.length) issues.push(`${unknownKept.length} kept final video(s) have no actual delivered duration.`);
  if (!keptFinals.length) issues.push("No kept final video in this scope; cost per kept video second is null.");
  else if (keptSeconds === 0 && unknownKept.length === 0) issues.push("Kept final video(s) report zero actual seconds; cost per kept video second is null.");

  const lineages: UsageLineage[] = [...familyStats.values()]
    .map((l) => ({ rootJobId: l.rootJobId, jobs: l.jobs, chainConfirmedMicroUsd: l.confirmed, chainConfirmedUsd: l.confirmed / 1_000_000, killedMicroUsd: l.killed, keptFinalVideoId: l.keptFinalVideoId }))
    .sort((a, b) => b.chainConfirmedMicroUsd - a.chainConfirmedMicroUsd || a.rootJobId.localeCompare(b.rootJobId));

  return {
    schemaVersion: USAGE_ANALYTICS_SCHEMA_VERSION,
    filter,
    window: { fromIso: filter.createdFrom ?? null, toIso: filter.createdTo ?? null, toExclusive: true },
    production: {
      confirmedMicroUsd: totals.confirmed_micro,
      confirmedUsd: totals.confirmed_micro / 1_000_000,
      killedMicroUsd: totals.killed_micro,
      killedUsd: totals.killed_micro / 1_000_000,
      provisionalMicroUsd: totals.provisional_micro,
      reservedMicroUsd: totals.reserved_micro,
      unknownMicroUsd: totals.unknown_micro,
      legacyBaselineMicroUsd: totals.legacy_micro,
      legacyBaselineUsd: totals.legacy_micro / 1_000_000,
    },
    voice: { jobs: totals.voice_jobs, confirmedMicroUsd: totals.voice_confirmed_micro, confirmedUsd: totals.voice_confirmed_micro / 1_000_000 },
    inputQuantities: {
      rawInputCharacters: totals.raw_input_characters,
      reportedConsumptionCredits: totals.voice_reported_credit_attempts > 0 ? totals.voice_reported_credits : null,
      reportedConsumptionUnit: "credits",
      reportedConsumptionEvidence:
        totals.voice_reported_credit_attempts === 0
          ? "unavailable"
          : totals.voice_reported_credit_attempts >= totals.voice_jobs
            ? "usage"
            : "partial",
      reportedConsumptionAttempts: totals.voice_reported_credit_attempts,
      legacyLedgerCharacters: totals.legacy_consumption_characters,
      legacyCharactersAreRaw: false,
      videoReported: { outputSeconds: totals.reported_output_seconds, inputSeconds: totals.reported_input_seconds, inputImages: totals.reported_input_images },
    },
    kept: {
      finalVideos: keptFinals.length,
      knownDurations: knownKept.length,
      unknownDurations: unknownKept.length,
      totalSeconds: keptSeconds,
      costPerKeptVideoSecondUsd: ratioUsd,
      costPerKeptVideoSecondMicroUsd: ratioUsd == null ? null : ratioUsd * 1_000_000,
      ratioExact,
      finals: keptFinals.slice().sort((a, b) => a.jobId.localeCompare(b.jobId)),
    },
    groups: {
      byProvider: usageGroups(cte, where.args, "provider", "provider", "NULL"),
      byLane: usageGroups(cte, where.args, "lane", "lane", "NULL"),
      byStatus: usageGroups(cte, where.args, "status", "status", "NULL"),
      byVerdict: usageGroups(cte, where.args, "COALESCE(verdict, 'unreviewed')", "COALESCE(verdict, 'unreviewed')", "NULL"),
      byTemplateVersion: usageGroups(cte, where.args, TEMPLATE_GROUP_KEY, TEMPLATE_GROUP_LABEL, "motion_preset_version"),
      byCharacter: usageGroups(cte, where.args, CHARACTER_GROUP_KEY, CHARACTER_GROUP_LABEL, "NULL"),
      byLook: usageGroups(cte, where.args, LOOK_GROUP_KEY, LOOK_GROUP_LABEL, "NULL"),
      byEpisode: usageGroups(cte, where.args, "COALESCE(episode_id, 'Unknown/Legacy')", "COALESCE(episode_id, 'Unknown/Legacy')", "NULL"),
      bySlot: usageGroups(
        cte,
        where.args,
        "COALESCE(slot_id, 'Unknown/Legacy')",
        `(CASE WHEN slot_id IS NULL THEN 'Unknown/Legacy'
               WHEN NOT json_valid(frozen_slot_json) OR json_extract(frozen_slot_json, '$.position') IS NULL THEN slot_id
               ELSE 'Slot ' || CAST(json_extract(frozen_slot_json, '$.position') AS TEXT) END)`,
        "NULL",
      ),
    },
    lineages,
    completeness: {
      exact,
      confirmedComplete: chargeComplete,
      keptDurationsComplete,
      ratioExact,
      issues,
      counts: {
        jobs: totals.jobs,
        confirmedUsageJobs: totals.confirmed_usage_jobs,
        confirmedZeroJobs: totals.confirmed_zero_jobs,
        provisionalJobs: totals.provisional_jobs,
        reservedJobs: totals.reserved_jobs,
        unknownJobs: totals.unknown_jobs,
        legacyJobs: totals.legacy_jobs,
        partialJobs: totals.partial_jobs,
        missingUsageJobs: totals.missing_usage_jobs,
        unaccountedJobs: totals.unaccounted_jobs,
        keptFinalVideos: keptFinals.length,
        keptFinalVideosWithKnownDuration: knownKept.length,
      },
    },
  };
}

// ---------------------------------------------------------------- CSV

export const USAGE_CSV_COLUMNS = [
  "job_id",
  "provider",
  "kind",
  "operation",
  "lane",
  "status",
  "verdict",
  "created_at_utc",
  "completed_at_utc",
  "label",
  "template_id",
  "template_version",
  "template_label",
  "compiler_version",
  "character_id",
  "character_label",
  "look_revision_id",
  "look_revision_number",
  "look_label",
  "episode_id",
  "episode_label",
  "slot_id",
  "slot_label",
  "root_job_id",
  "retry_of",
  "manifest_sha256",
  "job_confirmed_micro_usd",
  "job_confirmed_usd",
  "confirmed_source",
  "evidence_state",
  "legacy",
  "known_zero",
  "partial",
  "provisional_micro_usd",
  "reserved_micro_usd",
  "unknown_micro_usd",
  "lineage_chain_confirmed_micro_usd",
  "lineage_chain_confirmed_usd",
  "input_raw_characters",
  "reported_consumption_credits",
  "reported_consumption_unit",
  "reported_consumption_evidence",
  "reported_consumption_attempts",
  "reported_consumption_from",
  "reported_consumption_to",
  "legacy_consumption_characters",
  "reported_output_seconds",
  "reported_input_seconds",
  "reported_input_images",
  "rate_version",
  "rate_checked_at",
  "rate_snapshot_rates",
  "cost_basis",
  "requested_seconds",
  "delivered_seconds",
  "delivered_seconds_source",
  "kept_seconds",
  "kept_seconds_source",
  "attribution_state",
] as const;

/**
 * Neutralize spreadsheet formula injection, including a leading-whitespace bypass, then quote
 * every field so commas/quotes/newlines cannot break the row. No caller path or secret is ever
 * an input to this function.
 */
export function usageCsvCell(value: unknown): string {
  if (value == null) return '""';
  let text = String(value);
  if (/^[\s]*[=+\-@]/.test(text) || /^[\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function csvLine(values: unknown[]): string {
  return values.map(usageCsvCell).join(",");
}

export function usageCsvHeaderLine(): string {
  return csvLine([...USAGE_CSV_COLUMNS]);
}

export function usageCsvRowLine(row: UsageJobRow): string {
  return csvLine([
    row.jobId,
    row.provider,
    row.kind,
    row.operation,
    row.lane,
    row.status,
    row.verdict ?? "",
    row.createdAtIso,
    row.completedAtIso ?? "",
    row.label ?? "",
    row.template?.id ?? "",
    row.template?.version ?? "",
    row.template?.label ?? "",
    row.compilerVersion ?? "",
    row.attribution.characterId ?? "",
    row.attribution.characterLabel,
    row.attribution.lookRevisionId ?? "",
    row.attribution.lookRevisionNumber ?? "",
    row.attribution.lookLabel,
    row.episodeId ?? "",
    row.episodeLabel,
    row.slotId ?? "",
    row.slotLabel,
    row.rootJobId,
    row.retryOf ?? "",
    row.manifestSha256 ?? "",
    row.cost.confirmedMicroUsd,
    row.cost.confirmedUsd,
    row.cost.confirmedSource,
    row.cost.evidenceState,
    row.cost.legacy ? "true" : "false",
    row.cost.knownZero ? "true" : "false",
    row.cost.partial ? "true" : "false",
    row.cost.provisionalMicroUsd,
    row.cost.reservedMicroUsd,
    row.cost.unknownMicroUsd,
    row.lineage.chainConfirmedMicroUsd,
    row.lineage.chainConfirmedMicroUsd / 1_000_000,
    row.quantities.rawInputCharacters ?? "",
    row.quantities.reportedConsumptionCredits ?? "",
    row.quantities.reportedConsumptionUnit ?? "",
    row.quantities.reportedConsumptionEvidence ?? "",
    row.quantities.reportedConsumptionAttempts ?? "",
    row.quantities.reportedConsumptionFrom ?? "",
    row.quantities.reportedConsumptionTo ?? "",
    row.quantities.legacyLedgerCharacters ?? "",
    row.quantities.reportedOutputSeconds ?? "",
    row.quantities.reportedInputSeconds ?? "",
    row.quantities.reportedInputImages ?? "",
    row.cost.rateVersion ?? "",
    row.cost.rateCheckedAtIsoDate ?? "",
    row.cost.rateSnapshotRates ? JSON.stringify(row.cost.rateSnapshotRates) : "",
    row.cost.basis ?? "",
    row.durations.requestedSeconds ?? "",
    row.durations.deliveredSeconds ?? "",
    row.durations.deliveredSecondsSource,
    row.durations.keptSeconds ?? "",
    row.durations.keptSecondsSource,
    row.attribution.state,
  ]);
}

/** Iterate the complete typed rows for the selected scope; there is no page/limit parameter. */
export async function* iterateUsageRows(rawFilter: UsageAnalyticsFilter | unknown = {}, options: UsageAnalyticsOptions = {}): AsyncGenerator<UsageJobRow, void, unknown> {
  const filter = normalizeUsageFilter(rawFilter);
  const loaded = await loadRows(filter, options);
  for (const row of loaded.rows) yield row;
}

/** Iterate header + every filtered full-history row; there is no page/limit parameter. */
export async function* iterateUsageCsv(rawFilter: UsageAnalyticsFilter | unknown = {}, options: UsageAnalyticsOptions = {}): AsyncGenerator<string, void, unknown> {
  const filter = normalizeUsageFilter(rawFilter);
  const loaded = await loadRows(filter, options);
  yield usageCsvHeaderLine();
  for (const row of loaded.rows) yield usageCsvRowLine(row);
}

/** Full filtered CSV plus the same rows and a zero-argument iterator. No output-path argument. */
export async function exportUsageCsv(rawFilter: UsageAnalyticsFilter | unknown = {}, options: UsageAnalyticsOptions = {}): Promise<UsageCsvExport> {
  const filter = normalizeUsageFilter(rawFilter);
  const loaded = await loadRows(filter, options);
  const lines = [usageCsvHeaderLine(), ...loaded.rows.map(usageCsvRowLine)];
  return {
    schemaVersion: USAGE_ANALYTICS_SCHEMA_VERSION,
    columns: [...USAGE_CSV_COLUMNS],
    data: loaded.rows,
    text: lines.join("\n") + "\n",
    iterator: () => lines[Symbol.iterator](),
  };
}

/** Convenience for the I09 HTTP route: same filtered full-history text as exportUsageCsv. */
export async function usageCsvText(rawFilter: UsageAnalyticsFilter | unknown = {}, options: UsageAnalyticsOptions = {}): Promise<string> {
  return (await exportUsageCsv(rawFilter, options)).text;
}

export const usageAnalytics = {
  query: queryUsageAnalytics,
  exportCsv: exportUsageCsv,
  csvText: usageCsvText,
  iterateCsv: iterateUsageCsv,
  iterateRows: iterateUsageRows,
};

/** Stable service handle for the I09 HTTP/MCP/UI integration. */
export const usageAnalyticsService = usageAnalytics;
