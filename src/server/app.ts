import fs from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { ZodError } from "zod";
import { productions } from "./productions.js";
import { RevisionConflict } from "../core/productions.js";
import { bodyLimit } from "hono/body-limit";
import { dashboardUploadLimiter } from "../core/workload.js";
import { localhostGuard } from "./guard.js";
import { serveDataFile } from "./files.js";
import { getDb } from "../core/db.js";
import { kindOf } from "../core/media.js";
import { assertPathInsideWorkspace, isMultiTenantStudioContext, paths, WorkspacePathError } from "../core/paths.js";
import { CLIENT_FILE, mcpConfig, PUBLIC_URL, revision } from "./mcp-setup.js";
import { APP_VERSION } from "../core/app-version.js";
import { log, redact } from "../core/log.js";
import { ByokNotAllowedError, deleteKey, setKey, keyStatus, MissingKeyError, PROVIDERS, type ProviderId } from "../core/secrets.js";
import { updateSettings, recordTest } from "../core/settings.js";
import { PlanError } from "../core/h3plan.js";
import { AdmissionError } from "../core/admission.js";
import { latestBatch, queueBatch, reviewBatch } from "../core/batch-run.js";
import { IdempotencyConflictError } from "../core/provenance.js";
import { BudgetError } from "../core/spend.js";
import { ProviderError } from "../core/providers/errors.js";
import { getJob, jobEvents, listJobs, publicJob } from "../core/jobs.js";
import * as svc from "../core/services.js";
import * as gallery from "../core/gallery.js";
import * as desk from "../core/desk.js";
import * as presets from "../core/preset-services.js";
import { deleteCustomDopPreset, dopCatalogOverview, saveCustomDopPreset } from "../core/dop-presets.js";
import { MotionPresetError } from "../core/motion-presets.js";
import { LookResolutionError } from "../core/submission-manifest.js";
import { AssetStoreError } from "../core/asset-store.js";
import * as lookSvc from "../core/character-look-services.js";
import { ReconciliationError, listUnresolvedSubmissions, manualZero, reconcileSubmission } from "../core/reconciliation.js";
import type { MotionTemplateRequestDto } from "../shared/preset-contracts.js";
import { RegenerationUnavailableError } from "../core/h3-regeneration.js";
import { UsageAnalyticsFilterError, exportUsageCsv } from "../core/usage-analytics.js";
import { DeliveryError, deliverJob } from "../core/delivery.js";
import { EpisodeExportError, exportEpisodeContactSheet } from "../core/episode-export.js";
import { listRoughCuts, roughCutPlan, roughCutStatus, startRoughCut } from "../core/episode-rough-cut.js";
import { captionsForTake, resetCaptions, saveCaptions } from "../core/episode-captions.js";
import { clearTakeTrim, getTakeTrim, saveTakeTrim } from "../core/episode-trims.js";
import { pruneStorage, storageSummary } from "../core/storage-cleanup.js";
import { getOpsHealth } from "../core/ops-health.js";
import { takeFrames } from "../core/take-frames.js";
import { clearShowPart, getShowPackage, setShowPart } from "../core/show-package.js";
import {
  archiveElement,
  createElement,
  forkElementRevision,
  getElement,
  listElements,
  lockElementRevision,
  StudioElementError,
  updateElementRevisionDraft,
  type ElementKind,
} from "../core/elements.js";
import { estimateKeyframe, promoteJobImageToUpload, promoteLookAssetToUpload, submitKeyframe } from "../core/images.js";
import { estimateProviderVideo, listProviderCapabilities, submitProviderVideo } from "../core/providers/registry.js";
import { createShow, deleteShow, getShow, listShows, updateShow } from "../core/shows.js";

export const app = new Hono();

app.use("*", localhostGuard());
app.use("*", async (c, next) => {
  await next();
  if (!c.res.headers.has("X-Content-Type-Options")) {
    c.res.headers.set("X-Content-Type-Options", "nosniff");
  }
});

// Uniform error mapping: user-fixable problems -> 4xx with a readable message; never leak keys.
app.onError((err, c) => {
  if (err instanceof RevisionConflict) return c.json({ error: err.message }, 409);
  if (err instanceof ZodError) {
    const issue = err.issues[0];
    return c.json({ error: [issue.path.join("."), issue.message].filter(Boolean).join(" · ") }, 422);
  }
  const msg = redact(err.message);
  if (err instanceof svc.KeysMissingError) return c.json({ error: msg, code: "keys_missing", missing: err.missing }, 412);
  if (err instanceof MissingKeyError) return c.json({ error: msg, code: "keys_missing", missing: [err.provider] }, 412);
  if (err instanceof ByokNotAllowedError) return c.json({ error: msg, code: "byok_not_allowed" }, 403);
  if (err instanceof WorkspacePathError) return c.json({ error: msg, message: msg, code: err.code, retryable: false }, err.status);
  // Structured admission errors (§9): conflicts/stale quotes/caps/upgrade guards are 409 with
  // the current quote attached where relevant; details never contain secrets.
  if (err instanceof AdmissionError) return c.json({ error: msg, message: msg, code: err.code, retryable: false, ...err.details }, 409);
  if (err instanceof IdempotencyConflictError) return c.json({ error: msg, code: "idempotency_conflict" }, 409);
  if (err instanceof BudgetError) return c.json({ error: msg, code: "budget_exceeded" }, 409);
  // Versioned character looks (§9): 403 flag-off, 409 locked/archived/cross-character/default
  // decision, 422 invalid input/media/validation. Validation findings stay attached.
  const lookErr = lookSvc.lookErrorResponse(err);
  if (lookErr) return c.json(lookErr.body, lookErr.status as 403 | 404 | 409 | 422);
  if (err instanceof gallery.LineageError)
    return c.json({ error: msg, message: msg, code: err.code, retryable: false }, err.code === "LINEAGE_NOT_FOUND" ? 404 : 409);
  if (err instanceof gallery.TakeNotesError) return c.json({ error: msg, code: err.code }, 400);
  if (err instanceof gallery.KeeperError) return c.json({ error: msg, message: msg, code: "KEEPER_CONFLICT", retryable: false }, 409);
  if (err instanceof StudioElementError) {
    const status =
      err.code === "ELEMENT_NOT_FOUND" || err.code === "ELEMENT_REVISION_NOT_FOUND"
        ? 404
        : err.code === "ELEMENT_LOCKED" || err.code === "ELEMENT_ARCHIVED"
          ? 409
          : 422;
    return c.json({ error: msg, message: msg, code: err.code, retryable: false }, status);
  }
  if (err instanceof PlanError) return c.json({ error: msg, code: "invalid" }, 400);
  if (err instanceof ProviderError) return c.json({ error: msg, code: err.code, provider: err.provider }, 502);
  // Motion-preset door (§6/§9): structured 4xx DTOs, retryable false — never stacks or keys.
  if (err instanceof presets.AudioDurationConflictError) return c.json({ error: msg, code: "AUDIO_DURATION_CONFLICT", retryable: false }, 422);
  if (err instanceof presets.TemplateRequestError) return c.json({ error: msg, code: err.code, fields: err.fields.length ? err.fields : undefined, retryable: false }, 422);
  if (err instanceof MotionPresetError) return c.json({ error: msg, code: "INVALID_TEMPLATE_INPUT", fields: err.field ? [err.field] : undefined, retryable: false }, 422);
  if (err instanceof LookResolutionError) return c.json({ error: msg, code: err.code, retryable: false }, 422);
  if (err instanceof AssetStoreError) return c.json({ error: msg, code: err.code, retryable: false }, 422);
  if (err instanceof RegenerationUnavailableError)
    return c.json({ error: msg, message: msg, code: err.code, retryable: false, parentJobId: err.details.parentJobId, issues: err.details.issues, sourceTask: err.details.sourceTask, fallback: err.details.fallback }, 422);
  if (err instanceof UsageAnalyticsFilterError) return c.json({ error: msg, code: "invalid_filter", retryable: false }, 400);
  // I09C reconciliation errors (§6 structured DTO): stable code, retryable flag and jobId,
  // never a provider key, signed URL or stack.
  if (err instanceof ReconciliationError) {
    return c.json({ error: msg, message: msg, code: err.code, retryable: false, ...(err.jobId ? { jobId: err.jobId } : {}) }, err.status);
  }
  if (err instanceof DeliveryError)
    return c.json({ error: msg, message: msg, code: err.code, retryable: false, ...err.details }, err.code === "JOB_NOT_FOUND" ? 404 : 422);
  if (err instanceof EpisodeExportError)
    return c.json(
      { error: msg, message: msg, code: err.code, retryable: false, ...err.details },
      err.code === "EPISODE_NOT_FOUND" ? 404 : (err.code === "NOT_CURRENT_KEPT" || err.code === "RENDER_BUSY") ? 409 : 422,
    );
  log("error", "http", `${c.req.method} ${c.req.path}: ${msg}`);
  return c.json({ error: msg }, 500);
});

const isProvider = (p: string): p is ProviderId => (PROVIDERS as string[]).includes(p);
// Jobs submitted by the MCP client over HTTP are tagged as Claude Code jobs.
const source = (c: Context): "dashboard" | "mcp" => (c.req.header("x-h3-source") === "mcp" ? "mcp" : "dashboard");
const body = async <T = any>(c: Context): Promise<T> => ((await c.req.json().catch(() => ({}))) ?? {}) as T;
// Optional admission controls accepted by every existing submit (§6): a client idempotency
// key and/or a quote id from the matching estimate. Legacy callers may omit both.
const submitOpts = (b: { idempotencyKey?: unknown; quoteId?: unknown }) => ({
  idempotencyKey: typeof b.idempotencyKey === "string" && b.idempotencyKey.trim() ? b.idempotencyKey.trim() : null,
  quoteId: typeof b.quoteId === "string" && b.quoteId.trim() ? b.quoteId.trim() : null,
});

// Read-only Usage filters come from query strings. Accept camelCase (dashboard) and snake_case
// (MCP tool args) aliases; all values are validated/bound by the analytics core.
const USAGE_FILTER_QUERY: Record<string, string[]> = {
  provider: ["provider"],
  lane: ["lane"],
  status: ["status"],
  verdict: ["verdict"],
  motionPresetId: ["motionPresetId", "motion_preset_id"],
  motionPresetVersion: ["motionPresetVersion", "motion_preset_version"],
  characterId: ["characterId", "character_id"],
  lookRevisionId: ["lookRevisionId", "look_revision_id"],
  episodeId: ["episodeId", "episode_id"],
  slotId: ["slotId", "slot_id"],
  createdFrom: ["createdFrom", "created_from", "from"],
  createdTo: ["createdTo", "created_to", "to"],
};

function usageFilterFromQuery(c: Context): Record<string, unknown> {
  const q = c.req.query();
  const out: Record<string, unknown> = {};
  for (const [key, aliases] of Object.entries(USAGE_FILTER_QUERY)) {
    const value = aliases.map((a) => q[a]).find((v) => v !== undefined && v !== "" && v !== "all");
    if (value !== undefined) out[key] = value;
  }
  if (out.motionPresetVersion !== undefined) out.motionPresetVersion = Number(out.motionPresetVersion);
  return out;
}

// ---------------------------------------------------------------- status + settings

app.get("/api/status", async (c) => c.json(await svc.studioStatus()));

app.put("/api/settings/keys/:provider", async (c) => {
  const p = c.req.param("provider");
  if (!isProvider(p)) return c.json({ error: "Unknown provider" }, 404);
  const { key } = await body<{ key?: string }>(c);
  if (!key) throw new PlanError("Paste a key first.");
  const status = setKey(p, key);
  recordTest(p, null); // a new key invalidates the last test result
  log("info", "settings", `${p} key saved (${status.hint})`);
  return c.json({ status }); // masked hint only — the key is never echoed back
});

app.delete("/api/settings/keys/:provider", (c) => {
  const p = c.req.param("provider");
  if (!isProvider(p)) return c.json({ error: "Unknown provider" }, 404);
  deleteKey(p);
  recordTest(p, null);
  log("info", "settings", `${p} key deleted`);
  return c.json({ status: keyStatus(p) });
});

function cloudOperatorOnly(c: Context, action: string) {
  const message = `${action} is managed by the RenderHaus Cloud operator.`;
  return c.json({ error: message, message, code: "CLOUD_OPERATOR_ONLY", retryable: false }, 403);
}

app.post("/api/settings/keys/:provider/test", async (c) => {
  // Cloud pools are operator credentials: tenants must not drive live provider calls with them.
  if (isMultiTenantStudioContext()) return cloudOperatorOnly(c, "Provider connection testing");
  const p = c.req.param("provider");
  if (!isProvider(p)) return c.json({ error: "Unknown provider" }, 404);
  return c.json({ test: await svc.testConnection(p) });
});

app.patch("/api/settings", async (c) => {
  const b = await body(c);
  try {
    return c.json({ settings: updateSettings({ dryRun: b.dryRun, elRatePer1kChars: b.elRatePer1kChars, budget: b.budget }) });
  } catch (e) {
    throw new PlanError((e as Error).message);
  }
});

app.get("/api/mcp-config", (c) => {
  // Self-host only: local paths / tailnet setup. Cloud tenants use the token-based setup in Wallet & tokens.
  if (isMultiTenantStudioContext()) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
  const proto = c.req.header("x-forwarded-proto") ?? "http";
  return c.json(mcpConfig(`${proto}://${c.req.header("host")}`));
});

// Liveness + identity for the MCP client's --check and the setup prompt.
app.get("/api/health", (c) => c.json({ ok: true, name: "h3-studio", displayName: "RenderHaus", version: APP_VERSION, revision: revision(), publicUrl: PUBLIC_URL || null }));
app.get("/api/ops/health", (c) => c.json(getOpsHealth()));
app.get("/api/storage/summary", (c) =>
  c.json({ summary: storageSummary(c.req.query("olderThanDays"), c.req.query("keepLatestExports")) }),
);
app.post("/api/storage/prune", async (c) => {
  if (source(c) === "mcp") {
    return c.json(
      { error: "Storage pruning is an operator-only dashboard action.", message: "Storage pruning is an operator-only dashboard action.", code: "MCP_FORBIDDEN", retryable: false },
      403,
    );
  }
  return c.json({ result: pruneStorage(await body(c)) });
});

// Single-file MCP client (stdio) for Claude Code machines on the tailnet.
app.get("/mcp/h3-studio-mcp.mjs", (c) => {
  if (!fs.existsSync(CLIENT_FILE)) return c.text("MCP client not built — run npm run build.", 503);
  return new Response(fs.readFileSync(CLIENT_FILE), {
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Content-Disposition": 'attachment; filename="h3-studio-mcp.mjs"', "Cache-Control": "no-cache" },
  });
});

// ---------------------------------------------------------------- uploads + media
app.route("/api/productions", productions);

// Bound the aggregate multipart request before parsing, including chunked requests. The
// per-file 200 MiB limit still applies; the aggregate limit matches the production proxy.
app.post("/api/uploads", async (c, next) => {
  let release: () => void;
  try {
    release = await dashboardUploadLimiter.acquire();
  } catch {
    c.header("Retry-After", "5");
    return c.json({ error: "Too many concurrent uploads; try again shortly.", code: "upload_busy" }, 429);
  }
  try { await next(); } finally { release(); }
}, bodyLimit({
  maxSize: 250 * 1024 * 1024,
  onError: (c) => c.json({ error: "Upload request is over 250 MB.", code: "payload_too_large" }, 413),
}), async (c) => {
  const form = await c.req.parseBody({ all: true });
  const files = ([] as unknown[]).concat(form.file ?? []).filter((f): f is File => f instanceof File);
  if (!files.length) throw new PlanError("No file in upload.");
  const out = [];
  for (const f of files) {
    if (f.size > 200 << 20) throw new PlanError(`${f.name} is over 200 MB.`);
    out.push(await svc.saveUpload(f.name, Buffer.from(await f.arrayBuffer())));
  }
  return c.json({ uploads: out });
});

app.get("/api/uploads", (c) => c.json({ uploads: svc.listUploads(c.req.query("kind")) }));

app.post("/api/inspect-clip", async (c) => {
  const { path: p } = await body<{ path: string }>(c);
  const resolved = assertPathInsideWorkspace(p);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new PlanError("Clip not found.");
  if (!kindOf(resolved)) {
    throw new PlanError("Unsupported media file.");
  }
  return c.json(await svc.inspectClip(resolved));
});

app.get("/files/*", (c) => serveDataFile(c, c.req.path.replace(/^\/files\//, "")));

// ---------------------------------------------------------------- voices

app.get("/api/voices", async (c) => c.json(await svc.getVoices(c.req.query("refresh") === "1")));
app.get("/api/models", async (c) => c.json({ models: await svc.getModels(c.req.query("refresh") === "1") }));

// ---------------------------------------------------------------- estimates + jobs

app.post("/api/estimate/generate", async (c) => c.json(await svc.estimateGenerate(await body(c))));
app.post("/api/estimate/recast", async (c) => c.json(await svc.estimateRecast(await body(c))));
app.post("/api/estimate/voice", async (c) => c.json(await svc.estimateVoice(await body(c))));
app.get("/api/estimate/upscale/:id", async (c) => c.json(await svc.estimateUpscale(c.req.param("id"))));
app.get("/api/estimate/reroll/:id", async (c) => c.json(await svc.estimateReroll(c.req.param("id"))));

// ---------------------------------------------------------------- motion presets (free: catalog, compile, estimate)

app.get("/api/motion-presets", (c) => c.json({ presets: presets.listMotionPresetCatalog({ includeInactive: c.req.query("includeInactive") === "1" }) }));
app.get("/api/dop-presets", (c) => c.json(dopCatalogOverview()));
app.post("/api/dop-presets", async (c) => c.json({ preset: saveCustomDopPreset(await body(c)) }));
app.delete("/api/dop-presets/:id", (c) => {
  deleteCustomDopPreset(c.req.param("id"));
  return c.json({ ok: true });
});

app.post("/api/presets/compile", async (c) => c.json(await presets.compileMotionTemplateRequest(await body(c))));

app.get("/api/providers/capabilities", (c) => c.json(listProviderCapabilities()));
app.post("/api/estimate/preset", async (c) => c.json(await presets.estimateMotionTemplateRequest(await body(c))));
app.post("/api/estimate/image", async (c) => c.json(await estimateKeyframe(await body(c))));
app.post("/api/estimate/provider-video", async (c) => c.json(await estimateProviderVideo(await body(c))));

// Paid template submit (§6): TemplateRequest + quoteId + idempotencyKey through the same
// atomic admission as every other lane; returns the ordinary publicJob DTO with frozen
// provenance. Errors reuse the structured 4xx/409 mapping above (
// INVALID_TEMPLATE_INPUT/AUDIO_DURATION_CONFLICT/look codes 422, QUOTE_STALE/IDEMPOTENCY_CONFLICT 409).
app.post("/api/jobs/preset", async (c) => {
  const b = await body(c);
  return c.json({ job: publicJob(await svc.submitMotionTemplate(b, { source: source(c), label: b.label }, submitOpts(b))) });
});

app.post("/api/jobs/image", async (c) => {
  const b = await body(c);
  return c.json({
    job: publicJob(
      await submitKeyframe(
        b,
        { source: source(c), episodeId: b.episodeId ?? null, slotId: b.slotId ?? null, label: b.label ?? null },
        submitOpts(b),
      ),
    ),
  });
});

app.post("/api/jobs/provider-video", async (c) => {
  const b = await body(c);
  return c.json({
    job: publicJob(
      await submitProviderVideo(
        b,
        { source: source(c), episodeId: b.episodeId ?? null, slotId: b.slotId ?? null, label: b.label ?? null },
        submitOpts(b),
      ),
    ),
  });
});

app.post("/api/jobs/:id/promote-upload", async (c) => {
  const j = getJob(c.req.param("id"));
  if (!j) return c.json({ error: "Not found" }, 404);
  const b = await body<{ outputIndex?: number; kind?: "image" | "video" }>(c);
  const kind = b.kind === "video" ? "video" : "image";
  const upload = await promoteJobImageToUpload(j, typeof b.outputIndex === "number" ? b.outputIndex : 0, kind);
  return c.json({ upload });
});

app.post("/api/jobs/generate", async (c) => {
  const b = await body(c);
  return c.json({ job: publicJob(await svc.submitGenerate(b, { source: source(c), lane: "generate", label: b.label }, submitOpts(b))) });
});
app.post("/api/jobs/recast", async (c) => {
  const b = await body(c);
  return c.json({ job: publicJob(await svc.submitRecast(b, { source: source(c), lane: "recast", label: b.label }, submitOpts(b))) });
});
app.post("/api/jobs/voice", async (c) => {
  const b = await body(c);
  return c.json({ job: publicJob(await svc.submitVoice(b, { source: source(c), lane: "voice", label: b.label }, submitOpts(b))) });
});
app.post("/api/jobs/:id/upscale", async (c) => {
  const b = await body(c);
  return c.json({ job: publicJob(await svc.submitUpscale(c.req.param("id"), { source: source(c) }, submitOpts(b))) });
});
app.post("/api/jobs/:id/reroll", async (c) => {
  const b = await body(c);
  return c.json({ job: publicJob(await svc.reroll(c.req.param("id"), { source: source(c) }, submitOpts(b))) });
});
// I11 local delivery variant: no provider call, no keys/readiness, no job/ledger change.
app.post("/api/jobs/:id/delivery", async (c) => {
  const b = await body<{ soundtrack?: unknown }>(c);
  const out = await deliverJob(c.req.param("id"), b.soundtrack as "h3" | "voice");
  return c.json({ job: publicJob(out.job), delivery: out.delivery, variant: out.variant, reused: out.reused });
});
app.post("/api/jobs/:id/cancel", async (c) => c.json({ job: publicJob(await svc.cancelJob(c.req.param("id"))) }));
app.get("/api/slots/:slotId/verdict-undo", (c) => c.json({ undo: gallery.latestVerdictUndo(c.req.param("slotId")) }));
app.post("/api/slots/:slotId/keep-preview", async (c) => {
  const { jobId } = await body<{ jobId: string }>(c);
  return c.json({ plan: gallery.previewSlotKeep(c.req.param("slotId"), jobId) });
});
app.post("/api/slots/:slotId/verdict-undo/:undoId", (c) => {
  gallery.undoSlotVerdict(c.req.param("slotId"), c.req.param("undoId"));
  return c.json({ ok: true });
});

app.post("/api/jobs/:id/verdict", async (c) => {
  const { verdict, reviewed } = await body<{ verdict: "kept" | "killed" | null; reviewed?: { slotId: string; plan: ReturnType<typeof gallery.previewSlotKeep> } }>(c);
  if (![null, "kept", "killed"].includes(verdict)) throw new PlanError("verdict must be kept, killed or null (superseded is set automatically by a kept 2K final)");
  if (reviewed && verdict !== "kept") throw new PlanError("A keep review can only be used to keep a take.");
  const result = gallery.applyVerdictWithUndo(c.req.param("id"), verdict, reviewed);
  return c.json({ job: publicJob(result.job), undoId: result.undoId });
});

// ---------------------------------------------------------------- unresolved submissions (I09C, §5.1/§6)
// Operator-only dashboard flow protected by the same Host/Origin/X-H3-Studio guard as every
// other mutation. Reconciliation is read-only provider verification; manual zero is an
// append-only audit record. There is deliberately no MCP equivalent.
app.get("/api/reconciliation/unresolved", (c) => c.json({ jobs: listUnresolvedSubmissions() }));

app.post("/api/jobs/:id/reconcile", async (c) => {
  const b = await body<{ providerTaskId?: unknown }>(c);
  const result = await reconcileSubmission(c.req.param("id"), b.providerTaskId);
  return c.json({ result, job: publicJob(getJob(c.req.param("id"))!) });
});

app.post("/api/jobs/:id/reconcile-zero", async (c) => {
  // A no-charge closure releases the wallet hold; in Cloud only the operator may decide that.
  if (isMultiTenantStudioContext()) return cloudOperatorOnly(c, "Closing an unresolved submission without charge");
  if (source(c) === "mcp") {
    return c.json(
      { error: "Manual no-charge closure is an operator-only dashboard action.", message: "Manual no-charge closure is an operator-only dashboard action.", code: "MCP_FORBIDDEN", retryable: false },
      403,
    );
  }
  const b = await body<{ reason?: unknown; billingReference?: unknown }>(c);
  const result = manualZero(c.req.param("id"), { reason: b.reason, billingReference: b.billingReference }, { source: source(c), actor: "dashboard-operator" });
  return c.json({ result, job: publicJob(getJob(c.req.param("id"))!) });
});

app.get("/api/jobs", (c) => {
    const q = c.req.query();
    return c.json(
      gallery.searchJobs({
        provider: q.provider,
        status: q.status,
        verdict: q.verdict,
        lane: q.lane,
        kind: q.kind,
        motionPresetId: q.motionPresetId,
        motionPresetVersion: q.motionPresetVersion ? Number(q.motionPresetVersion) : undefined,
        characterId: q.characterId,
        lookRevisionId: q.lookRevisionId,
        episodeId: q.episodeId,
        slotId: q.slotId,
        q: q.q,
        cursor: q.cursor,
        limit: q.limit ? Number(q.limit) : undefined,
      }),
    );
  });
app.get("/api/jobs/:id/notes", (c) => {
  const id = c.req.param("id");
  if (!getJob(id)) return c.json({ error: "Not found" }, 404);
  return c.json(gallery.getTakeNotes(id));
});
app.post("/api/jobs/:id/notes", async (c) => c.json(gallery.saveTakeNotes(c.req.param("id"), await body(c))));

app.get("/api/jobs/:id/lineage", (c) => c.json(gallery.jobLineage(c.req.param("id"))));

app.get("/api/jobs/:id/reuse", async (c) => c.json(await gallery.reuseSetup(c.req.param("id"))));

// Free, local still frames for reviewing a take without playing it (no provider call).
app.get("/api/jobs/:id/frames", async (c) => {
  if (!getJob(c.req.param("id"))) return c.json({ error: "Not found" }, 404);
  return c.json({ frames: await takeFrames(c.req.param("id"), c.req.query("count"), c.req.query("size")) });
});

app.get("/api/jobs/:id", (c) => {
  const j = getJob(c.req.param("id"));
  if (!j) return c.json({ error: "Not found" }, 404);
  return c.json({ job: { ...publicJob(j), castLooks: gallery.castLooksForJob(j.id), review_notes: gallery.getTakeNotes(j.id) }, events: jobEvents(j.id) });
});

app.get("/api/spend", async (c) => {
  const filter = usageFilterFromQuery(c);
  // Existing chrome/Home callers only need the legacy summary; Usage and MCP use the full
  // analytics DTO by default. Both modes aggregate the complete history.
  if (c.req.query("analytics") === "0" || c.req.query("view") === "summary") return c.json(svc.spendSummary(filter));
  return c.json(await svc.spendSummaryReport(filter));
});

// Full filtered historical CSV. The filename is server-generated from the UTC date; callers
// cannot supply an output path. Guard/Host behavior is the same as every other GET.
app.get("/api/spend.csv", async (c) => {
  const csv = await exportUsageCsv(usageFilterFromQuery(c));
  const name = `h3-studio-usage-${new Date().toISOString().slice(0, 10)}.csv`;
  return c.body(csv.text, 200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${name}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
});

// ---------------------------------------------------------------- desk

app.get("/api/presets", (c) => {
  const includeArchived = c.req.query("includeArchived") === "1";
  return c.json({ presets: desk.listPresets({ includeArchived }).map(desk.presetView) });
});
app.get("/api/presets/:id", (c) => {
  const p = desk.getPreset(c.req.param("id"));
  return p ? c.json({ preset: desk.presetView(p) }) : c.json({ error: "Not found" }, 404);
});
app.post("/api/presets", async (c) => c.json({ preset: desk.presetView(desk.savePreset(await body(c))) }));
app.patch("/api/presets/:id", async (c) => c.json({ preset: desk.presetView(desk.savePreset({ ...(await body(c)), id: c.req.param("id") })) }));
// Compatibility DELETE archives; it never deletes historical characters, slots or bytes.
app.delete("/api/presets/:id", (c) => {
  const preset = desk.archivePreset(c.req.param("id"));
  return c.json({ ok: true, archived: true, preset: desk.presetView(preset) });
});
app.post("/api/presets/:id/images", async (c) => {
  const { path: p } = await body<{ path: string }>(c);
  return c.json({ preset: desk.presetView(await desk.addPresetImage(c.req.param("id"), p)) });
});
app.delete("/api/presets/:id/images/:index", async (c) => c.json({ preset: desk.presetView(await desk.removePresetImage(c.req.param("id"), Number(c.req.param("index")))) }));

// ---------------------------------------------------------------- versioned character looks (§6)

app.get("/api/presets/:characterId/looks", async (c) =>
  c.json(await lookSvc.listCharacterLooks(c.req.param("characterId"), { includeArchived: c.req.query("includeArchived") === "1" })),
);
app.post("/api/presets/:characterId/looks", async (c) => c.json({ look: await lookSvc.createCharacterLook(c.req.param("characterId"), await body(c)) }));
app.post("/api/presets/:id/default-look", async (c) =>
  c.json(await lookSvc.setDefaultCharacterLook(c.req.param("id"), await body(c))),
);
app.get("/api/character-looks/:id", async (c) => c.json({ look: await lookSvc.getCharacterLookDetail(c.req.param("id")) }));
app.patch("/api/character-looks/:id", async (c) => c.json({ look: await lookSvc.updateCharacterLook(c.req.param("id"), await body(c)) }));
app.post("/api/character-looks/:id/validate", async (c) => c.json({ validation: await lookSvc.validateCharacterLook(c.req.param("id")) }));
app.post("/api/character-looks/:id/lock", async (c) => c.json(await lookSvc.lockCharacterLook(c.req.param("id"))));
app.post("/api/character-looks/:id/archive", async (c) =>
  c.json(await lookSvc.archiveCharacterLook(c.req.param("id"), await body(c))),
);
app.post("/api/character-looks/:id/promote-upload", async (c) => {
  const b = await body<{ ordinal?: number }>(c);
  const upload = await promoteLookAssetToUpload(c.req.param("id"), typeof b.ordinal === "number" ? b.ordinal : 1);
  return c.json({ upload });
});

// ---------------------------------------------------------------- universal elements vault (Phase 3)

app.get("/api/elements", (c) => {
  const rawKind = c.req.query("kind");
  const kind = rawKind ? (rawKind as ElementKind) : undefined;
  const includeArchived = c.req.query("includeArchived") === "1";
  return c.json({ elements: listElements({ kind, includeArchived }) });
});
app.post("/api/elements", async (c) => c.json({ element: await createElement(await body(c)) }));
app.get("/api/elements/:id", (c) => c.json({ element: getElement(c.req.param("id")) }));
app.delete("/api/elements/:id", (c) => c.json({ ok: true, archived: true, element: archiveElement(c.req.param("id")) }));
app.patch("/api/element-revisions/:id", async (c) => c.json({ element: await updateElementRevisionDraft(c.req.param("id"), await body(c)) }));
app.post("/api/element-revisions/:id/lock", async (c) => c.json({ element: await lockElementRevision(c.req.param("id"), await body(c)) }));
app.post("/api/element-revisions/:id/fork", async (c) => c.json({ element: forkElementRevision(c.req.param("id"), await body(c)) }));

app.get("/api/shows", (c) => c.json({ shows: listShows() }));
app.get("/api/shows/:id", (c) => {
  const s = getShow(c.req.param("id"));
  return s ? c.json({ show: s }) : c.json({ error: "Not found" }, 404);
});
app.post("/api/shows", async (c) => c.json({ show: createShow(await body(c)) }));
app.patch("/api/shows/:id", async (c) => c.json({ show: updateShow(c.req.param("id"), await body(c)) }));
app.delete("/api/shows/:id", (c) => (deleteShow(c.req.param("id")), c.json({ ok: true })));

app.get("/api/episodes", (c) => c.json({ episodes: desk.listEpisodes({ show_id: c.req.query("showId") ?? null }) }));
app.post("/api/episodes", async (c) => {
  const b = await body(c);
  return c.json({
    episode: desk.createEpisode(b.title, b.air_date, b.slots ?? 6, {
      show_id: b.show_id,
      require_citations: b.require_citations,
    }),
  });
});
app.get("/api/episodes/:id", (c) => {
  const e = desk.getEpisode(c.req.param("id"));
  return e ? c.json({ episode: e }) : c.json({ error: "Not found" }, 404);
});
app.patch("/api/episodes/:id", async (c) => (desk.updateEpisode(c.req.param("id"), await body(c)), c.json({ episode: desk.getEpisode(c.req.param("id")) })));
app.delete("/api/episodes/:id", (c) => (desk.deleteEpisode(c.req.param("id")), c.json({ ok: true })));
app.post("/api/episodes/:id/slots", (c) => (desk.addSlot(c.req.param("id")), c.json({ episode: desk.getEpisode(c.req.param("id")) })));
app.post("/api/episodes/:id/export", async (c) => c.json({ export: await desk.exportEpisode(c.req.param("id")) }));
app.get("/api/episodes/:id/rough-cuts", (c) => c.json({ exports: listRoughCuts(c.req.param("id")) }));
app.get("/api/episodes/:id/rough-cut/plan", async (c) => c.json({ plan: await roughCutPlan(c.req.param("id")) }));
app.post("/api/episodes/:id/rough-cut", async (c) => c.json({ task: await startRoughCut(c.req.param("id"), await body(c)) }, 202));
app.get("/api/episodes/:id/rough-cut/:taskId", (c) => {
  const task = roughCutStatus(c.req.param("id"), c.req.param("taskId"));
  return task ? c.json({ task }) : c.json({ error: "Render not found; it may have been interrupted by a restart." }, 404);
});
// The show's intro, outro and music bed, shared by every rough cut (local files only).
app.get("/api/show-package", (c) => c.json({ showPackage: getShowPackage() }));
app.put("/api/show-package/:part", async (c) => c.json({ showPackage: await setShowPart(c.req.param("part"), await body(c)) }));
app.delete("/api/show-package/:part", (c) => c.json({ showPackage: clearShowPart(c.req.param("part")) }));
app.get("/api/slots/:slotId/takes/:jobId/captions", async (c) => c.json({ captions: await captionsForTake(c.req.param("slotId"), c.req.param("jobId")) }));
app.put("/api/slots/:slotId/takes/:jobId/captions", async (c) => c.json({ captions: await saveCaptions(c.req.param("slotId"), c.req.param("jobId"), (await body(c)).cues) }));
app.post("/api/slots/:slotId/takes/:jobId/captions/reset", async (c) => c.json({ captions: await resetCaptions(c.req.param("slotId"), c.req.param("jobId")) }));
app.get("/api/slots/:slotId/takes/:jobId/trim", (c) => c.json({ trim: getTakeTrim(c.req.param("slotId"), c.req.param("jobId")) }));
app.put("/api/slots/:slotId/takes/:jobId/trim", async (c) => {
  const b = await body<{ inS?: unknown; outS?: unknown }>(c);
  return c.json(await saveTakeTrim(c.req.param("slotId"), c.req.param("jobId"), b.inS, b.outS));
});
app.delete("/api/slots/:slotId/takes/:jobId/trim", (c) => c.json(clearTakeTrim(c.req.param("slotId"), c.req.param("jobId"))));
app.get("/api/episodes/:id/batches/latest", (c) => c.json({ batch: latestBatch(c.req.param("id")) }));
app.post("/api/episodes/:id/batches/review", async (c) => {
  const b = await body<{ slotIds: string[] }>(c);
  return c.json({ batch: await reviewBatch(c.req.param("id"), b.slotIds) });
});
app.post("/api/episodes/:id/batches/:batchId/queue", async (c) => {
  const b = await body<{ capUsd: number }>(c);
  return c.json({ batch: await queueBatch(c.req.param("id"), c.req.param("batchId"), b.capUsd) });
});
app.post("/api/episodes/:id/contact-sheet", async (c) => {
  const b = await body<{ jobIds?: unknown; selectedJobIds?: unknown }>(c);
  const raw = b.jobIds !== undefined ? b.jobIds : b.selectedJobIds;
  if (raw !== undefined && !Array.isArray(raw)) throw new PlanError("jobIds must be an array of current kept job ids.");
  return c.json({ export: await exportEpisodeContactSheet(c.req.param("id"), (raw as string[] | undefined) ?? null) });
});

const slotEpisode = (slotId: string) => (getDb().prepare("SELECT episode_id FROM slots WHERE id = ?").get(slotId) as { episode_id: string } | undefined)?.episode_id;
app.patch("/api/slots/:id", async (c) => {
  desk.updateSlot(c.req.param("id"), await body(c));
  return c.json({ episode: desk.getEpisode(slotEpisode(c.req.param("id"))!) });
});
app.delete("/api/slots/:id", (c) => {
  const ep = slotEpisode(c.req.param("id"));
  desk.removeSlot(c.req.param("id"));
  return c.json({ episode: ep ? desk.getEpisode(ep) : null });
});
app.post("/api/slots/:id/move", async (c) => {
  const { dir } = await body<{ dir: -1 | 1 }>(c);
  desk.moveSlot(c.req.param("id"), dir === -1 ? -1 : 1);
  return c.json({ episode: desk.getEpisode(slotEpisode(c.req.param("id"))!) });
});
// Free Episode Run estimate (I04b): exact voice quote + the §3.1 pending-voice 15 s video
// ceiling. Local only — no upload, reservation or provider generation.
app.post("/api/slots/:id/estimate", async (c) => {
  const b = await body<{ modelTier?: "fast" | "quality"; template?: MotionTemplateRequestDto; script?: string; notes?: string; resolution?: "768P" | "2K"; customAction?: "run" | "video" }>(c);
  return c.json(
    await desk.estimateSlotRun(c.req.param("id"), {
      modelTier: b.modelTier,
      template: b.template,
      script: typeof b.script === "string" ? b.script : undefined,
      notes: typeof b.notes === "string" ? b.notes : undefined,
      resolution: b.resolution,
      customAction: b.customAction === "run" || b.customAction === "video" ? b.customAction : undefined,
    }),
  );
});
app.post("/api/slots/:id/:action", async (c) => {
  const id = c.req.param("id");
  const b = await body(c);
  const opts = {
    resolution: b.resolution,
    modelTier: b.modelTier,
    source: source(c),
    template: b.template,
    quoteId: typeof b.quoteId === "string" && b.quoteId.trim() ? b.quoteId.trim() : null,
    voiceQuoteId: typeof b.voiceQuoteId === "string" && b.voiceQuoteId.trim() ? b.voiceQuoteId.trim() : null,
    videoQuoteId: typeof b.videoQuoteId === "string" && b.videoQuoteId.trim() ? b.videoQuoteId.trim() : null,
    customReviewQuoteId: typeof b.customReviewQuoteId === "string" && b.customReviewQuoteId.trim() ? b.customReviewQuoteId.trim() : null,
    idempotencyKey: typeof b.idempotencyKey === "string" && b.idempotencyKey.trim() ? b.idempotencyKey.trim() : null,
  };
  const action = c.req.param("action");
  if (action === "voice") {
    const voice = await desk.slotVoice(id, opts);
    return c.json({ episode: desk.getEpisode(slotEpisode(id)!), voice: publicJob(voice) });
  }
  if (action === "video") {
    const video = await desk.slotVideo(id, opts);
    return c.json({ episode: desk.getEpisode(slotEpisode(id)!), video: publicJob(video) });
  }
  if (action === "run") {
    const r = await desk.runSlot(id, opts);
    return c.json({
      episode: desk.getEpisode(slotEpisode(id)!),
      ...(r.voice ? { voice: publicJob(r.voice) } : {}),
      video: r.video ? publicJob(r.video) : null,
      ...(r.videoError ? { videoError: r.videoError } : {}),
    });
  }
  return c.json({ error: "Unknown action" }, 404);
});

// ---------------------------------------------------------------- dashboard (SPA)

app.get("*", (c) => {
  const rel = c.req.path === "/" ? "index.html" : c.req.path.slice(1);
  let file = path.join(paths.web, rel);
  if (!file.startsWith(paths.web) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(paths.web, "index.html");
  if (!fs.existsSync(file)) return c.text("Dashboard not built yet — run `npm run build`.", 503);
  const ext = path.extname(file);
  const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".png": "image/png", ".ico": "image/x-icon" };
  return new Response(fs.readFileSync(file), {
    headers: { "Content-Type": types[ext] ?? "application/octet-stream", "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" },
  });
});

