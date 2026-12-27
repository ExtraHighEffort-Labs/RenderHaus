// I08 server adapter: history mapping, quote-bundle mapping and flag gating for the pure
// resolution policy (resolution-policy.ts). No pricing arithmetic lives here — the three
// amounts come verbatim from I07B's costAlternatives and must share one rate version and one
// context signature. This module never submits, upgrades, Keeps, changes caps or spends.

import { getDb } from "./db.js";
import type { H3CostAlternatives } from "./h3plan.js";
import { PlanError } from "./h3plan.js";
import { semanticSha256 } from "./submission-manifest.js";
import {
  recommendResolution,
  measureKeepRate,
  ResolutionPolicyError,
  type BaseVideoMode,
  type FinishingAvailability,
  type KeepRateEvidence,
  type KeepRateScope,
  type ResolutionChoice,
  type ResolutionQuoteBundle,
  type ResolutionRecommendation,
  type ResolutionTarget,
  type ReviewedAttemptOperation,
  type ReviewedVideoAttempt,
} from "./resolution-policy.js";

// ---------------------------------------------------------------- identities and DTOs

/** The template/character/model identity measured keep rates are scoped to. */
export type KeepRateIdentity = {
  mode: BaseVideoMode | null;
  motionPresetId: string | null;
  motionPresetVersion: number | null;
  characterId: string | null;
};

export type KeepRateIdentityState = KeepRateIdentity & {
  known: boolean;
  reason: string | null;
};

export type ResolutionOperatorInput = {
  target: ResolutionTarget;
  explicitSelection: ResolutionChoice | null;
  assumedKeepRate: number | null;
};

/**
 * Advice plus the exact evidence behind it. All money fields are I07B micro-USD amounts; the
 * recommendation is advisory and `explicitSelection` is never overwritten.
 */
export type ResolutionAdvice = ResolutionRecommendation & {
  enabled: true;
  amounts: {
    rateVersion: string;
    contextSignature: string;
    preview768MicroUsd: number;
    direct2KMicroUsd: number;
    regenerationMicroUsd: number;
  };
  identity: KeepRateIdentityState;
  evidence: KeepRateEvidence | null;
  operator: ResolutionOperatorInput;
  finishing: FinishingAvailability;
};

/** A planned (not yet created) 768P take can only offer conditional finishing (I07C owns the route). */
export const PLANNED_FINISHING: FinishingAvailability = {
  availability: "conditional",
  reason:
    "Finishing is quoted for an eligible succeeded 768P take; route availability is confirmed only after the take exists.",
};

const MODES: readonly BaseVideoMode[] = ["t2va", "fl2va", "ref2va", "recast"];

function fail(message: string): never {
  throw new PlanError(message);
}

/** Map I07B's three amounts onto the pure policy bundle, proving one rate/context identity. */
export function quoteBundleFromAlternatives(
  alternatives: H3CostAlternatives,
  finishing: FinishingAvailability = PLANNED_FINISHING,
): ResolutionQuoteBundle {
  const common = { rateVersion: alternatives.rateVersion, contextSignature: alternatives.contextSignature };
  return {
    preview768: { microUsd: alternatives.preview768.totalMicroUsd, ...common },
    direct2K: { microUsd: alternatives.direct2K.totalMicroUsd, ...common },
    regeneration: { microUsd: alternatives.conditionalRegeneration.totalMicroUsd, ...common },
    finishing,
  };
}

// ---------------------------------------------------------------- raw input validation

export type RawResolutionRequest = {
  /** Creation resolution chosen by the operator (existing raw meaning; never recomputed). */
  resolution: ResolutionTarget;
  targetResolution?: unknown;
  resolutionChoice?: unknown;
  assumedKeepRate?: unknown;
};

export type RawResolutionContext = ResolutionOperatorInput & { creationResolution: ResolutionTarget };

/**
 * Validate the additive raw fields (all optional). Explicit creation 2K is an explicit Direct 2K
 * choice; a 768P creation is the studio default and leaves the recommendation free to advise a
 * different strategy without changing what will be created.
 */
export function validateRawResolution(input: RawResolutionRequest): RawResolutionContext {
  if (input.resolution !== "768P" && input.resolution !== "2K") fail("resolution must be 768P or 2K.");
  const target = input.targetResolution ?? input.resolution;
  if (target !== "768P" && target !== "2K") fail("targetResolution must be 768P or 2K.");
  if (target === "768P" && input.resolution === "2K") {
    fail("A 768P-only target requires a 768P creation; submit at 768P or finish at 2K.");
  }
  let explicitSelection: ResolutionChoice | null = null;
  const rawChoice = input.resolutionChoice;
  if (rawChoice !== undefined && rawChoice !== null) {
    if (rawChoice !== "preview768" && rawChoice !== "direct2K") fail("resolutionChoice must be preview768 or direct2K.");
    explicitSelection = rawChoice;
  }
  if (explicitSelection === "preview768" && input.resolution === "2K") {
    fail("Preview 768P was chosen but the request creates at 2K; pick one creation resolution.");
  }
  if (explicitSelection === "direct2K" && input.resolution !== "2K") {
    fail("Direct 2K was chosen but the request creates at 768P; pick one creation resolution.");
  }
  if (target === "768P" && explicitSelection === "direct2K") {
    fail("A 768P target cannot explicitly select Direct 2K.");
  }
  // A creation at 2K is an explicit paid choice by the operator, not the studio default.
  if (explicitSelection === null && input.resolution === "2K") explicitSelection = "direct2K";
  return { creationResolution: input.resolution, target, explicitSelection, assumedKeepRate: parseAssumedKeepRate(input.assumedKeepRate) };
}

function parseAssumedKeepRate(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    fail("assumedKeepRate must be a number in (0, 1].");
  }
  return value;
}

/** A stable, additive digest of advisory operator choices (does not change when they are absent). */
export function resolutionContextDigest(baseHash: string, ctx: { target: ResolutionTarget; explicitSelection: ResolutionChoice | null; assumedKeepRate: number | null }): string {
  if (ctx.explicitSelection === null && ctx.assumedKeepRate === null) return baseHash;
  return semanticSha256({ baseHash, target: ctx.target, explicitSelection: ctx.explicitSelection, assumedKeepRate: ctx.assumedKeepRate });
}

// ---------------------------------------------------------------- history (§8.2)

type HistoryRow = {
  id: string;
  kind: ReviewedVideoAttempt["kind"];
  created_at: number;
  status: string;
  verdict: "kept" | "killed" | "superseded" | null;
  operation: ReviewedAttemptOperation;
  motion_preset_id: string | null;
  motion_preset_version: number | null;
  character_id: string | null;
  model: string | null;
  mode: string | null;
};

/** Bounded, cycle-safe lineage walk: does the final descendant of a superseded preview stay kept? */
export function finalDescendantKept(jobId: string): boolean | undefined {
  const db = getDb();
  const verdictOf = (id: string): "kept" | "killed" | "superseded" | null =>
    ((db.prepare("SELECT verdict FROM jobs WHERE id = ?").get(id) as { verdict: "kept" | "killed" | "superseded" | null } | undefined)?.verdict ?? null);
  const visited = new Set<string>([jobId]);
  let frontier = [jobId];
  const leaves: ("kept" | "killed" | "superseded" | null)[] = [];
  for (let depth = 0; depth < 40 && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      const children = db.prepare("SELECT id, verdict FROM jobs WHERE parent_id = ? AND provider = 'minimax' ORDER BY created_at, id").all(id) as {
        id: string;
        verdict: "kept" | "killed" | "superseded" | null;
      }[];
      if (!children.length) {
        if (id !== jobId) leaves.push(verdictOf(id));
        continue;
      }
      for (const child of children) {
        if (visited.has(child.id)) continue; // cycle guard: never traverse twice
        visited.add(child.id);
        next.push(child.id);
      }
      if (visited.size > 500) return undefined;
    }
    frontier = next;
  }
  if (!leaves.length) return undefined;
  if (leaves.some((v) => v === "kept")) return true;
  if (leaves.every((v) => v === "killed")) return false;
  return undefined;
}

/** The recent original base-H3 attempts used as keep-rate evidence (bounded, deterministic order). */
export function reviewedVideoAttempts(limit = 1000): ReviewedVideoAttempt[] {
  const rows = getDb()
    .prepare(
      `SELECT j.id, j.kind, j.created_at, j.status, j.verdict,
              p.operation, p.motion_preset_id, p.motion_preset_version, p.character_id,
              json_extract(p.request_manifest_json, '$.manifest.model') AS model,
              json_extract(p.request_manifest_json, '$.manifest.mode') AS mode
       FROM jobs j LEFT JOIN job_provenance p ON p.job_id = j.id
       WHERE j.provider = 'minimax' AND j.kind IN ('h3_generate', 'h3_recast', 'h3_upscale')
       ORDER BY j.created_at DESC, j.id DESC LIMIT ?`,
    )
    .all(limit) as HistoryRow[];
  return rows.map((r) => {
    const attempt: ReviewedVideoAttempt = {
      jobId: r.id,
      createdAt: r.created_at,
      provider: "minimax",
      kind: r.kind,
      model: r.model,
      mode: r.mode ?? "",
      operation: r.operation ?? null,
      parentJobId: null,
      motionPreset: r.motion_preset_id != null && r.motion_preset_version != null ? { id: r.motion_preset_id, version: r.motion_preset_version } : null,
      characterId: r.character_id,
      status: r.status as ReviewedVideoAttempt["status"],
      verdict: r.verdict,
    };
    if (r.verdict === "superseded") attempt.finalDescendantKept = finalDescendantKept(r.id);
    return attempt;
  });
}

/** Measure the keep rate for a known identity; unknown identities never pool other scopes. */
export function keepRateEvidenceFor(identity: KeepRateIdentity): { evidence: KeepRateEvidence | null; state: KeepRateIdentityState } {
  if (
    identity.mode == null ||
    !MODES.includes(identity.mode) ||
    identity.motionPresetId == null ||
    identity.motionPresetVersion == null ||
    identity.characterId == null
  ) {
    return {
      evidence: null,
      state: {
        ...identity,
        known: false,
        reason:
          "This request has no camera-template + character identity, so no measured keep rate is pooled from other shots or characters.",
      },
    };
  }
  const scope: KeepRateScope = {
    mode: identity.mode,
    motionPresetId: identity.motionPresetId,
    motionPresetVersion: identity.motionPresetVersion,
    characterId: identity.characterId,
  };
  return { evidence: measureKeepRate(reviewedVideoAttempts(), scope), state: { ...identity, known: true, reason: null } };
}

// ---------------------------------------------------------------- advice

export type BuildAdviceInput = {
  alternatives: H3CostAlternatives;
  identity: KeepRateIdentity;
  operator: ResolutionOperatorInput;
  finishing?: FinishingAvailability;
};

/** Build server-authoritative advice for one quote. */
export function buildResolutionAdvice(input: BuildAdviceInput): ResolutionAdvice {
  const finishing = input.finishing ?? PLANNED_FINISHING;
  const { evidence, state } = keepRateEvidenceFor(input.identity);
  try {
    const recommendation = recommendResolution({
      quotes: quoteBundleFromAlternatives(input.alternatives, finishing),
      target: input.operator.target,
      explicitSelection: input.operator.explicitSelection,
      assumedKeepRate: input.operator.assumedKeepRate,
      // A measured rate is only ever supplied for a known identity; otherwise the policy shows
      // the 25/50/100 scenarios and its studio default.
      observedKeepRate: evidence,
    });
    return {
      ...recommendation,
      enabled: true,
      amounts: {
        rateVersion: input.alternatives.rateVersion,
        contextSignature: input.alternatives.contextSignature,
        preview768MicroUsd: input.alternatives.preview768.totalMicroUsd,
        direct2KMicroUsd: input.alternatives.direct2K.totalMicroUsd,
        regenerationMicroUsd: input.alternatives.conditionalRegeneration.totalMicroUsd,
      },
      identity: state,
      evidence,
      operator: input.operator,
      finishing,
    };
  } catch (e) {
    if (e instanceof ResolutionPolicyError) throw new PlanError(`Resolution advice unavailable: ${e.message}`);
    throw e;
  }
}

/**
 * The frozen provenance record (job_provenance.route_decision_json.resolutionAdvice). No quote
 * id or provider task id is stored here; it is the evidence and choice behind the advice.
 */
export function frozenAdvice(advice: ResolutionAdvice): Record<string, unknown> {
  return {
    policy: advice.policy,
    recommendationOnly: advice.recommendationOnly,
    target: advice.target,
    recommendation: advice.recommendation,
    explicitSelection: advice.explicitSelection,
    selection: advice.selection,
    explicit: advice.explicit,
    keepRate: advice.keepRate,
    breakEven: advice.breakEven,
    expectation: advice.expectation,
    scenarios: advice.scenarios,
    regeneration: advice.regeneration,
    rationale: advice.rationale,
    assumptions: advice.assumptions,
    identity: advice.identity,
    operator: advice.operator,
    amounts: advice.amounts,
    finishing: advice.finishing,
    provenance: advice.provenance,
  };
}
