import { getDb, json } from "./db.js";
import { getStudioContext } from "./studio-context.js";
import { ACTIVE_STATUSES, type Job, type Lane } from "./jobs.js";
import { getSettings } from "./settings.js";
import type { CostEstimate } from "./cost.js";
import type { ProviderId } from "./secrets.js";
import { microUsdToUsd, usdToMicroUsd, type LedgerEvidenceState, type MicroUsd } from "./provenance.js";
import {
  filteredCte,
  normalizeUsageFilter,
  queryUsageAnalytics,
  usageFilterOptions,
  usageFilterSql,
  type UsageAnalyticsFilter,
} from "./usage-analytics.js";

// One spend ledger across both providers + the budget guard + spend analytics.
//
// Budget exposure = this month's ledger debits + remaining open
// reservations, plus the estimates of legacy in-flight jobs that predate reservations. A job
// is never counted twice: new jobs hold a reservation instead of their estimate, and a
// settled job's reservation is released when its debit lands in the ledger.
//
// I07B: the row is written from integer micro-USD computed by the pure arithmetic. The legacy
// REAL `amount_usd` column remains the read/compat surface (one exact conversion, never a
// four-decimal truncation); `rate_version`/`evidence_state`/`attribution_json` carry the
// evidence so repeated settlement upserts one row without inventing money.

export type LedgerAccounting = {
  rateVersion?: string | null;
  evidenceState?: LedgerEvidenceState;
  attribution?: Record<string, unknown> | null;
};

function upsertLedger(
  job: Pick<Job, "id" | "provider">,
  amountMicroUsd: MicroUsd,
  units: { kind: "seconds" | "characters" | "images"; value: number } | null,
  basis: string,
  accounting: LedgerAccounting = {},
): void {
  getDb()
    .prepare(
      `INSERT INTO ledger (job_id, provider, amount_usd, units_kind, units, basis, created_at, rate_version, evidence_state, attribution_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET amount_usd = excluded.amount_usd, units_kind = excluded.units_kind,
         units = excluded.units, basis = excluded.basis, rate_version = excluded.rate_version,
         evidence_state = excluded.evidence_state, attribution_json = excluded.attribution_json`,
    )
    .run(
      job.id,
      job.provider,
      microUsdToUsd(amountMicroUsd),
      units?.kind ?? null,
      units?.value ?? null,
      basis,
      Date.now(),
      accounting.rateVersion ?? null,
      accounting.evidenceState ?? null,
      accounting.attribution ? JSON.stringify(accounting.attribution) : null,
    );
  const ctx = getStudioContext();
  if (ctx?.walletAdapter) {
    const usesWallet = ctx.credentialBroker?.usesPlatformWallet
      ? ctx.credentialBroker.usesPlatformWallet(ctx.workspaceId, job.provider)
      : true;
    if (usesWallet) {
      ctx.walletAdapter.settle({
        workspaceId: ctx.workspaceId,
        jobId: job.id,
        provider: job.provider,
        settledMicroUsd: amountMicroUsd,
        basis,
        evidenceState: accounting.evidenceState ?? null,
      });
    }
  }
}

/** One logical job, one ledger row. Repeated settlement upserts the same computed amount. */
export function recordSpend(
  job: Pick<Job, "id" | "provider">,
  amountUsd: number,
  units: { kind: "seconds" | "characters" | "images"; value: number } | null,
  basis: string,
  accounting: LedgerAccounting = {},
): void {
  upsertLedger(job, usdToMicroUsd(amountUsd, "ledger amount"), units, basis, accounting);
}

/** Same ledger row from exact integer micro-USD (settlement never round-trips through 4dp USD). */
export function recordSpendMicro(
  job: Pick<Job, "id" | "provider">,
  amountMicroUsd: MicroUsd,
  units: { kind: "seconds" | "characters" | "images"; value: number } | null,
  basis: string,
  accounting: LedgerAccounting = {},
): void {
  upsertLedger(job, amountMicroUsd, units, basis, accounting);
}

export function budgetPeriod(now = Date.now()) {
  const date = new Date(now);
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return { start, end, period: new Date(start).toISOString().slice(0, 7), resetsAt: new Date(end).toISOString() };
}

export type ProviderExposure = {
  settledUsd: number;
  reservedUsd: number;
  /** Estimates of active legacy jobs with no reservation and no settled ledger row. */
  legacyActiveUsd: number;
  totalUsd: number;
  settledChars: number;
  reservedChars: number;
  legacyActiveChars: number;
  totalChars: number;
  capUsd: number;
  capChars: number;
};

/**
 * Current budget exposure per provider: this month's confirmed ledger debits + remaining open
 * reservations + unreserved legacy in-flight estimates. The ElevenLabs side counts raw
 * submitted input characters (legacy ledger units stay as recorded, conservatively).
 */
export function providerExposure(provider: ProviderId | string, now = Date.now()): ProviderExposure {
  const { start, end } = budgetPeriod(now);
  const d = getDb();
  const budget = getSettings().budget;
  const settledUsd = (d.prepare("SELECT COALESCE(SUM(amount_usd),0) usd FROM ledger WHERE provider = ? AND created_at >= ? AND created_at < ?").get(provider, start, end) as { usd: number }).usd;
  const settledChars = (
    d.prepare("SELECT COALESCE(SUM(units),0) units FROM ledger WHERE provider = ? AND units_kind = 'characters' AND created_at >= ? AND created_at < ?").get(provider, start, end) as { units: number }
  ).units;
  const reserved = d
    .prepare(
      `SELECT COALESCE(SUM(b.remaining_microusd),0) micro, COALESCE(SUM(b.input_characters),0) chars
       FROM budget_reservations b JOIN jobs j ON j.id = b.job_id WHERE b.state = 'open' AND j.provider = ?`,
    )
    .get(provider) as { micro: number; chars: number };
  const legacyActive = d
    .prepare(
      `SELECT COALESCE(SUM(j.estimate_usd),0) usd,
              COALESCE(SUM(CASE WHEN json_extract(j.estimate, '$.units.kind') = 'characters' THEN json_extract(j.estimate, '$.units.value') ELSE 0 END),0) chars
       FROM jobs j
       WHERE j.provider = ? AND j.status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})
         AND NOT EXISTS (SELECT 1 FROM budget_reservations b WHERE b.job_id = j.id AND b.state = 'open')
         AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.job_id = j.id)`,
    )
    .get(provider, ...ACTIVE_STATUSES) as { usd: number; chars: number };
  const reservedUsd = reserved.micro / 1_000_000;
  return {
    settledUsd,
    reservedUsd,
    legacyActiveUsd: legacyActive.usd,
    totalUsd: settledUsd + reservedUsd + legacyActive.usd,
    settledChars,
    reservedChars: reserved.chars,
    legacyActiveChars: legacyActive.chars,
    totalChars: settledChars + reserved.chars + legacyActive.chars,
    capUsd: provider === "minimax" ? budget.minimaxUsd : (budget.providerCapsUsd?.[provider as ProviderId] ?? 15),
    capChars: budget.elevenlabsChars,
  };
}

export type ProviderTotals = { spentUsd: number; units: number; jobs: number; pendingUsd: number; pendingUnits: number };

export function providerTotals(provider: ProviderId | string): ProviderTotals {
  const d = getDb();
  const settled = d
    .prepare("SELECT COALESCE(SUM(amount_usd),0) usd, COALESCE(SUM(CASE WHEN provider='elevenlabs' AND units_kind='seconds' THEN 0 ELSE units END),0) units, COUNT(*) n FROM ledger WHERE provider = ?")
    .get(provider) as { usd: number; units: number; n: number };
  const x = providerExposure(provider);
  return { spentUsd: settled.usd, units: settled.units, jobs: settled.n, pendingUsd: +(x.reservedUsd + x.legacyActiveUsd).toFixed(4), pendingUnits: x.reservedChars + x.legacyActiveChars };
}

export class BudgetError extends Error {}

/** The guard's unrounded remaining capacity; null means the guard is disabled. */
export function budgetHeadroom(now = Date.now()) {
  const period = budgetPeriod(now);
  if (!getSettings().budget.enabled) return { minimaxUsd: null, elevenlabsChars: null, period: period.period, resetsAt: period.resetsAt };
  const minimax = providerExposure("minimax", now);
  const elevenlabs = providerExposure("elevenlabs", now);
  return {
    period: period.period, resetsAt: period.resetsAt,
    minimaxUsd: Math.max(0, minimax.capUsd - minimax.totalUsd),
    elevenlabsChars: Math.max(0, elevenlabs.capChars - elevenlabs.totalChars),
  };
}

/** Refuse a submission that would push settled + reserved + this estimate past the cap. */
export function assertWithinBudget(est: CostEstimate, now = Date.now()): void {
  const { budget } = getSettings();
  if (!budget.enabled) return;
  const x = providerExposure(est.provider, now);
  const period = budgetPeriod(now);
  const month = new Date(period.start).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const reset = new Date(period.end).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  if (est.provider === "elevenlabs" && est.units.kind === "characters") {
    const after = x.totalChars + est.units.value;
    if (after > budget.elevenlabsChars)
      throw new BudgetError(
        `Budget guard: ${est.units.value} characters would bring ElevenLabs usage for ${month} (UTC) to ${after} characters, over the ${budget.elevenlabsChars} monthly cap. The cap resets on ${reset} (UTC). Raise the cap in Settings to continue.`,
      );
  } else {
    const after = x.totalUsd + est.totalUsd;
    const label = est.provider === "minimax" ? "MiniMax" : est.provider;
    if (after > x.capUsd + 1e-9)
      throw new BudgetError(
        `Budget guard: this job ($${est.totalUsd.toFixed(2)}) would bring ${label} spend for ${month} (UTC) to $${after.toFixed(2)} (settled $${x.settledUsd.toFixed(2)} + in flight $${(x.reservedUsd + x.legacyActiveUsd).toFixed(2)}), over the $${x.capUsd.toFixed(2)} monthly cap. The cap resets on ${reset} (UTC). Raise the cap in Settings to continue.`,
      );
  }
}

const DIAGNOSTIC_JOB_LIMIT = 1000;
const UNRESOLVED_LIMIT = 50;

export type SpendBucket = {
  spentUsd: number;
  jobs: number;
  kept: number;
  killed: number;
  unreviewed: number;
  failed: number;
  /** Legacy headline: all recorded actual USD / kept jobs. Kept-second ratios live in analytics. */
  costPerKeptUsd: number | null;
};

export type SpendDiagnosticJob = {
  id: string;
  provider: ProviderId;
  kind: string;
  lane: string;
  label: string | null;
  status: string;
  verdict: string | null;
  estimateUsd: number;
  actualUsd: number | null;
  units: { kind: string; value: number };
  createdAt: number;
};

export type UnresolvedUsageRow = {
  jobId: string;
  provider: ProviderId;
  kind: string;
  label: string | null;
  status: string;
  error: string | null;
  reason: string;
  reservedMicroUsd: number;
  reservedUsd: number;
  unknownAttempts: number;
  evidence: string | null;
  createdAt: number;
};

type AggregateRow = {
  provider: ProviderId;
  lane: string;
  jobs: number;
  settled: number;
  spent_micro: number;
  kept: number;
  killed: number;
  unreviewed: number;
  failed: number;
};

function bucketFromAggregates(rows: AggregateRow[]): SpendBucket {
  const jobs = rows.reduce((a, r) => a + r.jobs, 0);
  const spentMicro = rows.reduce((a, r) => a + r.spent_micro, 0);
  const spent = spentMicro / 1_000_000;
  const kept = rows.reduce((a, r) => a + r.kept, 0);
  return {
    spentUsd: +spent.toFixed(4),
    jobs,
    kept,
    killed: rows.reduce((a, r) => a + r.killed, 0),
    unreviewed: rows.reduce((a, r) => a + r.unreviewed, 0),
    failed: rows.reduce((a, r) => a + r.failed, 0),
    costPerKeptUsd: kept ? +(spent / kept).toFixed(4) : null,
  };
}

// Recorded spend comes from the same authoritative evidence split as the analytics confirmed
// total (§5.1, §8.3): per-task provider usage rows win, else the recorded ledger row (a known
// partial/confirmed portion, or the preserved legacy baseline, never repriced). A job whose
// `actual_usd` is only a request-estimate/unknown display value with no ledger evidence is
// exposure (reservation/provisional), never recorded spend, and task+ledger never double-add.
function aggregateSpend(whereSql: string, args: (string | number)[]): AggregateRow[] {
  return getDb()
    .prepare(
      `${filteredCte(whereSql)}
       SELECT provider, lane,
              COUNT(*) AS jobs,
              COALESCE(SUM(CASE WHEN actual_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS settled,
              COALESCE(SUM(confirmed_micro), 0) AS spent_micro,
              COALESCE(SUM(CASE WHEN verdict = 'kept' THEN 1 ELSE 0 END), 0) AS kept,
              COALESCE(SUM(CASE WHEN verdict = 'killed' THEN 1 ELSE 0 END), 0) AS killed,
              COALESCE(SUM(CASE WHEN status = 'succeeded' AND verdict IS NULL THEN 1 ELSE 0 END), 0) AS unreviewed,
              COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
       FROM filtered
       GROUP BY provider, lane`,
    )
    .all(...args) as AggregateRow[];
}

function diagnosticJobs(whereSql: string, args: (string | number)[], limit = DIAGNOSTIC_JOB_LIMIT): SpendDiagnosticJob[] {
  const rows = getDb()
    .prepare(
      `SELECT j.id, j.provider, j.kind, j.lane, j.label, j.status, j.verdict,
              j.estimate_usd, j.actual_usd, j.actual, j.estimate, j.created_at
       FROM jobs j
       LEFT JOIN job_provenance p ON p.job_id = j.id
       ${whereSql}
       ORDER BY j.created_at DESC, j.id DESC
       LIMIT ?`,
    )
    .all(...args, limit) as Record<string, any>[];
  return rows.map((r) => {
    const actual = json<{ units?: { kind: string; value: number } } | null>(r.actual, null);
    const estimate = json<{ units?: { kind: string; value: number } } | null>(r.estimate, null);
    return {
      id: r.id,
      provider: r.provider,
      kind: r.kind,
      lane: r.lane,
      label: r.label,
      status: r.status,
      verdict: r.verdict,
      estimateUsd: r.estimate_usd,
      actualUsd: r.actual_usd,
      units: actual?.units ?? estimate?.units ?? { kind: "", value: 0 },
      createdAt: r.created_at,
    };
  });
}

function dailySpend(whereSql: string, args: (string | number)[]): { day: string; provider: ProviderId; usd: number }[] {
  return (getDb()
    .prepare(
      `${filteredCte(whereSql)}
       SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day,
              provider,
              COALESCE(SUM(confirmed_micro), 0) AS micro
       FROM filtered
       GROUP BY day, provider
       ORDER BY day`,
    )
    .all(...args) as { day: string; provider: ProviderId; micro: number }[]).map((r) => ({ day: r.day, provider: r.provider, usd: +(r.micro / 1_000_000).toFixed(4) }));
}

function unresolvedUsage(limit = UNRESOLVED_LIMIT): { rows: UnresolvedUsageRow[]; total: number } {
  const where = `((b.state = 'open' AND b.remaining_microusd > 0)
      OR EXISTS (
        SELECT 1 FROM provider_task_costs c
        WHERE c.job_id = j.id
          AND (c.evidence = 'unknown' OR c.state IN ('accepted', 'unknown') OR (c.state = 'terminal' AND c.evidence = 'unknown'))
      )
      OR (j.status = 'failed' AND j.error LIKE 'SUBMISSION_UNKNOWN%'))`;
  const rows = getDb()
    .prepare(
      `SELECT j.id AS job_id, j.provider, j.kind, j.label, j.status, j.error, j.created_at,
              COALESCE(b.remaining_microusd, 0) AS reserved_micro,
              b.state AS reservation_state,
              (SELECT COUNT(*) FROM provider_task_costs c
               WHERE c.job_id = j.id
                 AND (c.evidence = 'unknown' OR c.state IN ('accepted', 'unknown') OR (c.state = 'terminal' AND c.evidence = 'unknown'))) AS unknown_attempts,
              (SELECT GROUP_CONCAT(DISTINCT c.evidence) FROM provider_task_costs c WHERE c.job_id = j.id) AS evidence
       FROM jobs j
       LEFT JOIN budget_reservations b ON b.job_id = j.id
       WHERE ${where}
       ORDER BY j.created_at DESC, j.id DESC
       LIMIT ?`,
    )
    .all(limit) as Record<string, any>[];
  const total = (getDb()
    .prepare(`SELECT COUNT(*) AS n FROM jobs j LEFT JOIN budget_reservations b ON b.job_id = j.id WHERE ${where}`)
    .get() as { n: number }).n;
  return {
    total,
    rows: rows.map((r) => ({
      jobId: r.job_id,
      provider: r.provider,
      kind: r.kind,
      label: r.label,
      status: r.status,
      error: r.error,
      reason:
        r.reservation_state === "open"
          ? "Reservation held — provider outcome unresolved"
          : r.unknown_attempts > 0
            ? "Provider task outcome unknown"
            : "Submission outcome unknown",
      reservedMicroUsd: r.reserved_micro,
      reservedUsd: r.reserved_micro / 1_000_000,
      unknownAttempts: r.unknown_attempts,
      evidence: r.evidence ?? null,
      createdAt: r.created_at,
    })),
  };
}

export type SpendSummary = ReturnType<typeof spendSummary>;

/**
 * Existing Usage summary, preserved for callers, but now aggregated in SQL over the complete
 * matching history (no `listJobs(limit=1000)` truncation). The diagnostic `jobs` array is still
 * bounded and labels `jobsTotal` / `jobsTruncated` explicitly. New kept-second/attribution
 * metrics are additive in `spendSummaryReport().analytics`.
 *
 * `spentUsd` buckets and `daily` are recorded spend derived from the same authoritative
 * evidence split as `analytics.production.confirmed*` (per-task usage rows, else the recorded
 * ledger row including the preserved legacy baseline). A provisional/request-estimated or
 * unknown `actualUsd` display value is never promoted to spent; its reservation stays visible
 * in `pendingUsd` / `unresolved`, so `view=summary`, the default/full response and the MCP
 * spend_summary tool cannot disagree.
 */
export function spendSummary(filterRaw: UsageAnalyticsFilter | unknown = {}, now = Date.now()) {
  const { filter, whereSql, args } = usageFilterSql(filterRaw);
  const aggregates = aggregateSpend(whereSql, args);
  const totalJobs = aggregates.reduce((a, r) => a + r.jobs, 0);
  const settledJobs = aggregates.reduce((a, r) => a + r.settled, 0);
  const lanes: Lane[] = ["recast", "generate", "voice", "desk", "image", "lipsync"];
  const s = getSettings();
  const mm = providerTotals("minimax");
  const el = providerTotals("elevenlabs");
  const fal = providerTotals("fal");
  const openai = providerTotals("openai");
  const bfl = providerTotals("bfl");
  const google = providerTotals("google");
  const runway = providerTotals("runway");
  const kling = providerTotals("kling");
  const xai = providerTotals("xai");
  const luma = providerTotals("luma");
  const mmExposure = providerExposure("minimax", now);
  const elExposure = providerExposure("elevenlabs", now);
  const period = budgetPeriod(now);
  const jobs = diagnosticJobs(whereSql, args);
  const unresolved = unresolvedUsage();
  return {
    overall: bucketFromAggregates(aggregates),
    byProvider: {
      minimax: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "minimax")), pendingUsd: mm.pendingUsd },
      elevenlabs: {
        ...bucketFromAggregates(aggregates.filter((r) => r.provider === "elevenlabs")),
        characters: el.units,
        pendingUsd: el.pendingUsd,
      },
      runway: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "runway")), pendingUsd: runway.pendingUsd },
      kling: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "kling")), pendingUsd: kling.pendingUsd },
      google: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "google")), pendingUsd: google.pendingUsd },
      xai: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "xai")), pendingUsd: xai.pendingUsd },
      luma: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "luma")), pendingUsd: luma.pendingUsd },
      openai: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "openai")), pendingUsd: openai.pendingUsd },
      bfl: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "bfl")), pendingUsd: bfl.pendingUsd },
      fal: { ...bucketFromAggregates(aggregates.filter((r) => r.provider === "fal")), pendingUsd: fal.pendingUsd },
    },
    byLane: Object.fromEntries(
      lanes.map((lane) => [lane, bucketFromAggregates(aggregates.filter((r) => r.lane === lane))]),
    ),
    budget: {
      ...s.budget,
      period: period.period,
      resetsAt: period.resetsAt,
      // "Used" = settled + reserved by in-flight jobs (what the guard compares to the cap).
      minimaxUsedUsd: +mmExposure.totalUsd.toFixed(4),
      minimaxSettledUsd: +mmExposure.settledUsd.toFixed(4),
      minimaxInFlightUsd: +mm.pendingUsd.toFixed(4),
      elevenlabsUsedChars: elExposure.totalChars,
      elevenlabsSettledChars: elExposure.settledChars,
      elevenlabsInFlightChars: el.pendingUnits,
    },
    jobs,
    settledJobs,
    jobsTotal: totalJobs,
    jobsLimit: DIAGNOSTIC_JOB_LIMIT,
    jobsTruncated: totalJobs > jobs.length,
    daily: dailySpend(whereSql, args),
    unresolved: unresolved.rows,
    unresolvedTotal: unresolved.total,
    filter,
    window: { fromIso: filter.createdFrom ?? null, toIso: filter.createdTo ?? null, toExclusive: true as const },
  };
}

export type SpendReport = Awaited<ReturnType<typeof spendSummaryReport>>;

/** Additive read DTO used by GET /api/spend and the MCP spend_summary tool. */
export async function spendSummaryReport(filterRaw: UsageAnalyticsFilter | unknown = {}) {
  const filter = normalizeUsageFilter(filterRaw);
  const [summary, analytics, filterOptions] = await Promise.all([
    Promise.resolve(spendSummary(filter)),
    queryUsageAnalytics(filter),
    Promise.resolve(usageFilterOptions()),
  ]);
  return { ...summary, analytics, filterOptions };
}
