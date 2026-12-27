import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { download, request, type Backend } from "./backend.js";
import { registerEpisodeAuthoringTools } from "./episode-authoring-tools.js";
import { registerEpisodeFinishingTools } from "./episode-finishing-tools.js";
import { registerProductionTools } from "./production-tools.js";
import { imageTool, tool } from "./tool-result.js";
import { VERSION } from "./version.js";

// The RenderHaus MCP tool set, defined once on top of the studio's HTTP API so the local
// (same machine) and remote (tailnet) clients behave identically. Every submit tool is
// non-blocking: it returns job id + status + estimate; poll with job_status / job_wait.

export { VERSION };
const FINAL = ["succeeded", "failed", "canceled"];

type PublicJob = {
  id: string;
  provider: string;
  kind: string;
  lane: string;
  label: string | null;
  status: string;
  verdict: string | null;
  params: any;
  estimate_usd: number;
  estimate: { lines?: { label: string; qty: number; unit: string; rate: number; usd: number }[] };
  actual_usd: number | null;
  actual: { basis?: string } | null;
  outputs: { role?: string; name: string; path: string; durationS: number | null; url: string }[];
  depends_on: string | null;
  source: string;
  error: string | null;
  created_at: number;
};
type JobEvent = { at: number; status: string; message: string | null };

function jobOut(b: Backend, j: PublicJob, events?: JobEvent[]) {
  const p = j.params ?? {};
  return {
    job_id: j.id,
    provider: j.provider,
    kind: j.kind,
    lane: j.lane,
    status: j.status,
    verdict: j.verdict,
    estimate_usd: j.estimate_usd,
    estimate_lines: j.estimate?.lines?.map((l) => `${l.label}: ${l.qty}${l.unit} × $${l.rate} = $${l.usd}`),
    actual_usd: j.actual_usd,
    actual_basis: j.actual?.basis ?? null,
    depends_on: j.depends_on,
    ...(j.provider === "minimax"
      ? { segments: p.segments?.map((s: any) => ({ index: s.index + 1, range_s: [s.start, s.end], duration: s.durationParam, task_id: s.taskId ?? null, status: s.status, error: s.error ?? null })) }
      : j.provider === "elevenlabs"
        ? { characters: p.characters, voice_id: p.voiceId, model_id: p.modelId }
        : { model: p.model ?? null, duration: p.duration ?? null, aspect: p.aspect ?? null, resolution: p.resolution ?? null }),
    outputs: j.outputs.map((o) => ({
      role: o.role,
      name: o.name,
      duration_s: o.durationS,
      url: b.base + o.url,
      ...(b.mode === "local" ? { path: o.path } : {}),
    })),
    ...(b.mode === "remote" && j.outputs.length ? { hint: "Use job_download to save the files on this machine." } : {}),
    warnings: p.warnings?.length ? p.warnings : undefined,
    error: j.error,
    ...(events ? { events: events.slice(-8).map((e) => `${new Date(e.at).toISOString().slice(11, 19)} ${e.status}${e.message ? " — " + e.message : ""}`) } : {}),
  };
}

const VOICE_JOB = /^el_\d{14}_[0-9a-f]{6}$/;

// Motion presets (camera templates), spec §6: snake_case TemplateRequest equivalent. "preset"
// in the voice tools still means a voice CHARACTER; these tools are camera direction only.
export type MotionTemplateToolArgs = {
  motion_preset: { id: string; version: number };
  look_revision_id?: string;
  fields?: { action?: string; setting?: string; lighting?: string; look?: string; foreground?: string };
  optics?: { cameraStock?: string; lens?: string; aperture?: string; lightingStyle?: string; tempo?: string; secondaryMoveId?: string };
  element_revision_ids?: string[];
  script?: string;
  audio_reference?: string;
  duration: number | "auto";
  aspect: string;
  resolution_policy: string;
  target_resolution?: string;
  delivery_soundtrack: string;
  expected_keep_rate?: number;
  episode_id?: string;
  slot_id?: string;
  label?: string;
};

/**
 * Map snake_case motion-template tool args onto the camelCase TemplateRequest the studio
 * route validates (server-side validation stays authoritative). `audioReference` comes from
 * the shared voice-job-or-local-path adapter — the same one h3_generate uses — so remote
 * clients get their local audio uploaded to the studio first.
 */
export function motionTemplateBody(a: MotionTemplateToolArgs, audioReference: { jobId: string } | { path: string } | null): Record<string, unknown> {
  return {
    motionPreset: a.motion_preset,
    lookRevisionId: a.look_revision_id,
    fields: a.fields ?? {},
    ...(a.optics ? { optics: a.optics } : {}),
    ...(a.element_revision_ids ? { elementRevisionIds: a.element_revision_ids } : {}),
    script: a.script,
    audioReference,
    duration: a.duration,
    aspect: a.aspect,
    resolutionPolicy: a.resolution_policy,
    targetResolution: a.target_resolution,
    deliverySoundtrack: a.delivery_soundtrack,
    expectedKeepRate: a.expected_keep_rate,
    episodeId: a.episode_id,
    slotId: a.slot_id,
    label: a.label,
  };
}

/**
 * snake_case slot-action controls → the HTTP slot body (I04b). Template overrides are optional:
 * the server merges any omitted template field from the slot's saved configuration, so
 * desk_run_slot can run a saved template without restating every field. The returned object is
 * what both the tool and the tests send to POST /api/slots/:id/:action.
 */
export type SlotActionToolArgs = {
  resolution?: "768P" | "2K";
  model_tier?: "fast" | "quality";
  motion_preset?: { id: string; version: number };
  look_revision_id?: string;
  fields?: { action?: string; setting?: string; lighting?: string; look?: string; foreground?: string };
  optics?: { cameraStock?: string; lens?: string; aperture?: string; lightingStyle?: string; tempo?: string; secondaryMoveId?: string };
  element_revision_ids?: string[];
  script?: string;
  duration?: number | "auto";
  aspect?: string;
  resolution_policy?: string;
  target_resolution?: string;
  delivery_soundtrack?: string;
  audio_reference?: string;
  expected_keep_rate?: number;
  quote_id?: string;
  voice_quote_id?: string;
  video_quote_id?: string;
  idempotency_key?: string;
};

export function slotActionBody(
  a: SlotActionToolArgs,
  audioReference: { jobId: string } | { path: string } | null = null,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (a.resolution) body.resolution = a.resolution;
  if (a.model_tier) body.modelTier = a.model_tier;
  if (a.quote_id) body.quoteId = a.quote_id;
  if (a.voice_quote_id) body.voiceQuoteId = a.voice_quote_id;
  if (a.video_quote_id) body.videoQuoteId = a.video_quote_id;
  if (a.idempotency_key) body.idempotencyKey = a.idempotency_key;
  const template: Record<string, unknown> = {};
  if (a.motion_preset) template.motionPreset = a.motion_preset;
  if (a.look_revision_id) template.lookRevisionId = a.look_revision_id;
  if (a.fields) template.fields = a.fields;
  if (a.optics) template.optics = a.optics;
  if (a.element_revision_ids) template.elementRevisionIds = a.element_revision_ids;
  if (a.script !== undefined) template.script = a.script;
  if (audioReference) template.audioReference = audioReference;
  if (a.duration !== undefined) template.duration = a.duration;
  if (a.aspect) template.aspect = a.aspect;
  if (a.resolution_policy) template.resolutionPolicy = a.resolution_policy;
  if (a.target_resolution) template.targetResolution = a.target_resolution;
  if (a.delivery_soundtrack) template.deliverySoundtrack = a.delivery_soundtrack;
  if (a.expected_keep_rate !== undefined) template.expectedKeepRate = a.expected_keep_rate;
  if (Object.keys(template).length) body.template = template;
  return body;
}

export type VoiceToolArgs = {
  text: string;
  voice_id?: string;
  preset?: string;
  /** Locked look revision of that character whose voice id/settings apply (§3.2). */
  look_revision_id?: string;
  model_tier?: "fast" | "quality";
  idempotency_key?: string;
  quote_id?: string;
};

/** snake_case el_estimate/el_generate_voice args → the camelCase VoiceInput the HTTP planner
 * already resolves (including the optional lookRevisionId voice-inheritance path). */
export const voiceToolBody = (a: VoiceToolArgs): Record<string, unknown> => ({
  text: a.text,
  voiceId: a.voice_id,
  preset: a.preset,
  lookRevisionId: a.look_revision_id,
  modelTier: a.model_tier,
});

// Registration only builds schemas and handlers; backend IO belongs inside handlers.
export function getRegisteredToolNames(): string[] {
  const names: string[] = [];
  const recorder = { registerTool: (name: string) => { names.push(name); } };
  registerTools(recorder as unknown as McpServer, new Proxy({} as Backend, {
    get() { throw new Error("Tool registration must not access the backend"); },
  }));
  return names;
}

export function registerTools(server: McpServer, b: Backend) {
  registerProductionTools(server, b);
  registerEpisodeAuthoringTools(server, b);
  registerEpisodeFinishingTools(server, b);
  const file = (p: string) => b.prepareFile(p);
  const files = (ps?: string[]) => (ps ? Promise.all(ps.map(file)) : Promise.resolve(undefined));
  const audio = async (s?: string) => (!s ? null : VOICE_JOB.test(s) ? { jobId: s } : { path: await file(s) });

  const audioRef = z
    .string()
    .optional()
    .describe("Voice to attach as H3 reference audio: an el_generate_voice job id (e.g. el_2026...) or a local MP3/WAV path. The video waits for a running voice job.");
  const resolution = z.enum(["768P", "2K"]).optional().describe("Output resolution. Default 768P (preview); finalize with h3_upscale_2k.");

  const generateShape = {
    prompt: z.string().describe("What happens on screen (max 7000 chars)."),
    mode: z.enum(["t2va", "fl2va", "ref2va"]).describe("t2va = text only; fl2va = first and/or last frame image; ref2va = reference images/videos/audio (locked characters)."),
    reference_images: z.array(z.string()).optional().describe("ref2va: local image paths (≤9), referred to as Image 1..n in the prompt."),
    reference_videos: z.array(z.string()).optional().describe("ref2va: local MP4/MOV paths (≤3, 2–15 s each, 15 s total)."),
    first_frame: z.string().optional().describe("fl2va: local image path for the first frame."),
    last_frame: z.string().optional().describe("fl2va: local image path for the last frame."),
    audio_reference: audioRef,
    duration: z.union([z.number().int().min(4).max(15), z.literal("auto")]).optional().describe("Seconds 4–15, or 'auto' to match the attached voice (default 5 without audio)."),
    resolution,
    aspect: z.enum(["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]).optional().describe("Aspect ratio. t2va needs a concrete one (default 16:9); others default to adaptive."),
    idempotency_key: z.string().optional().describe("Optional client idempotency key: the same key with the same request returns the existing job instead of submitting twice (recommended for retries after a lost response)."),
    quote_id: z.string().optional().describe("Optional quote id from h3_estimate to bind this submit to that fresh price."),
    target_resolution: z.enum(["768P", "2K"]).optional().describe("Advisory finishing target for the resolution advice (defaults to the creation resolution). It never changes the submitted creation resolution."),
    resolution_choice: z.enum(["preview768", "direct2K"]).optional().describe("Advisory explicit strategy for the advice; omitted = studio default. It never submits or upgrades anything."),
    assumed_keep_rate: z.number().gt(0).max(1).optional().describe("Operator keep-rate scenario in (0,1] for this quote only (labelled assumed, never measured or billed)."),
  };
  type GenArgs = { prompt: string; mode: "t2va" | "fl2va" | "ref2va"; reference_images?: string[]; reference_videos?: string[]; first_frame?: string; last_frame?: string; audio_reference?: string; duration?: number | "auto"; resolution?: "768P" | "2K"; aspect?: string; idempotency_key?: string; quote_id?: string; target_resolution?: "768P" | "2K"; resolution_choice?: "preview768" | "direct2K"; assumed_keep_rate?: number };
  const toGenerate = async (a: GenArgs) => ({
    prompt: a.prompt,
    mode: a.mode,
    referenceImages: await files(a.reference_images),
    referenceVideos: await files(a.reference_videos),
    firstFrame: a.first_frame ? await file(a.first_frame) : undefined,
    lastFrame: a.last_frame ? await file(a.last_frame) : undefined,
    audioReference: await audio(a.audio_reference),
    duration: a.duration,
    resolution: a.resolution,
    aspect: a.aspect,
    targetResolution: a.target_resolution,
    resolutionChoice: a.resolution_choice,
    assumedKeepRate: a.assumed_keep_rate,
  });

  const recastShape = {
    source_video: z.string().describe("Local path to the footage to recast (2–30 s; every shot ≤15 s)."),
    cast_photos: z.array(z.string()).min(1).max(4).optional().describe("Legacy ordered local photo paths, one per person."),
    cast: z.array(z.union([
      z.object({ path: z.string(), name: z.string().optional() }).strict(),
      z.object({ character_id: z.string(), look_revision_id: z.string(), image_indices: z.array(z.number().int()) }).strict(),
    ])).min(1).optional().describe("Ordered photo or locked look members. Look indices are 1-based; at most four images total."),
    cast_names: z.array(z.string()).optional().describe("Optional names for the cast photos, same order."),
    mapping_prompt: z.string().describe("Who becomes whom, e.g. 'The man at the desk becomes Image 1 (Chet); the woman becomes Image 2 (Kelly).'"),
    resolution,
    audio_reference: audioRef,
    soundtrack: z.enum(["auto", "source", "h3", "voice"]).optional().describe("Final audio: source clip's soundtrack, H3's own audio, or the voice take. auto = source without a voice, h3 with one."),
    idempotency_key: z.string().optional().describe("Optional client idempotency key: the same key with the same request returns the existing job instead of submitting twice."),
    quote_id: z.string().optional().describe("Optional quote id from h3_estimate to bind this submit to that fresh price."),
  };
  type RecastMember = { path: string; name?: string } | {
    character_id: string; look_revision_id: string; image_indices: number[];
  };
  type RecastArgs = {
    source_video: string;
    cast_photos?: string[];
    cast?: RecastMember[];
    cast_names?: string[];
    mapping_prompt: string;
    resolution?: "768P" | "2K";
    audio_reference?: string;
    soundtrack?: "auto" | "source" | "h3" | "voice";
    idempotency_key?: string;
    quote_id?: string;
  };
  const toRecastMember = async (member: RecastMember) => {
    if ("path" in member) return { path: await file(member.path), name: member.name };
    return {
      characterId: member.character_id,
      lookRevisionId: member.look_revision_id,
      imageIndices: member.image_indices,
    };
  };
  const toRecast = async (a: RecastArgs) => {
    if (a.cast && a.cast_photos) throw new Error("Use either cast or cast_photos, not both.");
    const cast = a.cast
      ? await Promise.all(a.cast.map(toRecastMember))
      : await Promise.all((a.cast_photos ?? []).map(async (p, i) => ({ path: await file(p), name: a.cast_names?.[i] })));
    return {
      sourceVideo: await file(a.source_video),
      cast,
      mappingPrompt: a.mapping_prompt,
      resolution: a.resolution,
      audioReference: await audio(a.audio_reference),
      soundtrack: a.soundtrack,
    };
  };

  const voiceShape = {
    text: z.string().describe("Script text to speak."),
    voice_id: z.string().optional().describe("ElevenLabs voice id (incl. cloned voices)."),
    preset: z.string().optional().describe("Character preset name (e.g. anchor/reporter); uses its default ElevenLabs voice."),
    look_revision_id: z.string().optional().describe("Locked look revision id of that character: use its voice id and per-model voice settings instead of the character default."),
    model_tier: z.enum(["fast", "quality"]).optional().describe("fast = low-latency (default, eleven_v4_turbo); quality = eleven_v4."),
    idempotency_key: z.string().optional().describe("Optional client idempotency key: the same key with the same request returns the existing job instead of submitting twice."),
    quote_id: z.string().optional().describe("Optional quote id from el_estimate to bind this submit to that fresh price."),
  };
  type VoiceArgs = { text: string; voice_id?: string; preset?: string; look_revision_id?: string; model_tier?: "fast" | "quality"; idempotency_key?: string; quote_id?: string };
  const toVoice = voiceToolBody;

  const dopOpticsSchema = z.object({
    cameraStock: z.enum(["modern-digital", "35mm-film", "16mm-grain", "8mm-vintage", "dv-camcorder"]).optional(),
    lens: z.enum(["clean-spherical", "anamorphic-flare", "vintage-halation", "wide-18mm", "portrait-85mm"]).optional(),
    aperture: z.enum(["f1.4-shallow", "f4-balanced", "f11-deep"]).optional(),
    lightingStyle: z.enum(["studio-key", "chiaroscuro-noir", "neon-practicals", "golden-hour", "overcast-daylight"]).optional(),
    tempo: z.enum(["measured", "deliberate", "dynamic"]).optional(),
    secondaryMoveId: z.string().optional().describe("Optional 2nd-beat camera move id from h3_list_presets to stack Move 1 -> Move 2."),
  }).optional().describe("Optional DoP optical & camera rig setup ($0 deterministic local compile).");

  const motionTemplateShape = {
    motion_preset: z.object({ id: z.string().describe("Camera template id from h3_list_presets, e.g. locked-presenter."), version: z.number().int().min(1).describe("Catalog version; 1 today.") }).describe("Which camera template to use."),
    look_revision_id: z.string().optional().describe("Locked character look revision id. Required for character templates; optional on desk-topview, static-wide-tableau, fpv-glide-through, first-person-pov."),
    fields: z.object({
      action: z.string().optional().describe("What the subject does; single line, max 600 chars."),
      setting: z.string().optional().describe("Where it happens; single line, max 600 chars."),
      lighting: z.string().optional().describe("Lighting description; single line, max 400 chars."),
      look: z.string().optional().describe("Explicit visual-style override; never mutates identity or wardrobe notes."),
      foreground: z.string().optional().describe("prop-attention only: the foreground object (required there, rejected elsewhere)."),
    }).describe("Template fields; omit one to use its default."),
    optics: dopOpticsSchema,
    element_revision_ids: z.array(z.string()).optional().describe("Optional locked @Element revision ids (location, prop, style/palette) from studio_elements to attach for continuity."),
    script: z.string().optional().describe("Dialogue line; required exactly when audio_reference is given."),
    audio_reference: audioRef.describe("Voice to attach: an el_generate_voice job id or a local audio file path. A still-running voice job compiles provisionally at the 15 s worst case."),
    duration: z.union([z.number().int(), z.literal("auto")]).describe("Seconds 4-15, or 'auto' to match the attached voice take (pending voice = 15 s worst case)."),
    aspect: z.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]).describe("Concrete aspect ratio (adaptive is not a template option)."),
    resolution_policy: z.enum(["preview_first", "direct_2k"]).describe("preview_first creates at 768P and finishes eligible takes at 2K; direct_2k creates at 2K."),
    target_resolution: z.enum(["768P", "2K"]).optional().describe("Final target. Default 2K; 768P requires preview_first."),
    delivery_soundtrack: z.enum(["h3", "voice"]).describe("Initial delivery audio: H3's native take, or the attached voice track ('voice' needs audio_reference)."),
    expected_keep_rate: z.number().positive().max(1).optional().describe("Operator scenario in (0,1]; affects recommendations only, never the charge."),
    episode_id: z.string().optional(),
    slot_id: z.string().optional().describe("Episode slot this shot belongs to; its citation gate is enforced."),
    label: z.string().optional(),
  };

  const getJob = (id: string) => request<{ job: PublicJob; events: JobEvent[] }>(b, "GET", `/api/jobs/${encodeURIComponent(id)}`);

  server.registerTool(
    "studio_status",
    { title: "RenderHaus status", description: "Which provider keys are connected (masked), budget caps and spend so far. Keys are managed only in the dashboard Settings page.", inputSchema: {} },
    tool(async () => {
      const s = await request<any>(b, "GET", "/api/status");
      const spend = await request<any>(b, "GET", "/api/spend?analytics=0");
      const health = await request<{ version?: string; revision?: string | null }>(b, "GET", "/api/health");
      const bg = spend.budget;
      return {
        dashboard: b.base,
        studio_version: health.version ?? "unknown",
        studio_revision: health.revision ?? null,
        client_version: VERSION,
        connection: b.mode === "remote" ? "remote (tailnet)" : "local",
        keys: s.keys,
        ready: s.ready,
        budget_guard: {
          enabled: bg.enabled,
          period: bg.period,
          resets_at: bg.resetsAt,
          minimax: { cap_usd: bg.minimaxUsd, settled_usd: bg.minimaxSettledUsd, used_usd: bg.minimaxUsedUsd, reserved_in_flight_usd: bg.minimaxInFlightUsd, remaining_usd: +(bg.minimaxUsd - bg.minimaxUsedUsd).toFixed(4) },
          elevenlabs: { cap_chars: bg.elevenlabsChars, settled_chars: bg.elevenlabsSettledChars, used_chars: bg.elevenlabsUsedChars, reserved_in_flight_chars: bg.elevenlabsInFlightChars, remaining_chars: bg.elevenlabsChars - bg.elevenlabsUsedChars },
        },
        spent_usd: Object.fromEntries(
          Object.entries(spend.byProvider ?? {}).map(([k, v]: [string, any]) => [k, v?.spentUsd ?? 0]),
        ),
        cost_per_kept_usd: spend.overall.costPerKeptUsd,
        settings: { el_rate_per_1k_chars: s.settings.elRatePer1kChars },
      };
    }),
  );

  server.registerTool(
    "h3_generate",
    { title: "MiniMax-H3 video generation", description: "Submit a MiniMax-H3 (base model) video job. Non-blocking: returns job id, status and cost estimate. Poll with job_status / job_wait.", inputSchema: generateShape },
    tool(async (a: GenArgs) => {
      const body = await toGenerate(a);
      const r = await request<{ job: PublicJob }>(b, "POST", "/api/jobs/generate", { ...body, label: a.prompt.slice(0, 80), idempotencyKey: a.idempotency_key, quoteId: a.quote_id });
      return jobOut(b, r.job);
    }),
  );

  server.registerTool(
    "h3_recast",
    {
      title: "Recast footage with MiniMax-H3",
      description: "Replace people using ordered photos or selected images from locked character looks (four images total), keeping motion/camera/cuts; soundtrack restored per `soundtrack`. Built on H3 reference-to-video (source split at shot cuts into ≤15 s tasks, stitched back). Non-blocking.",
      inputSchema: recastShape,
    },
    tool(async (a: RecastArgs) => {
      const body = await toRecast(a);
      const r = await request<{ job: PublicJob }>(b, "POST", "/api/jobs/recast", { ...body, label: a.mapping_prompt.slice(0, 80), idempotencyKey: a.idempotency_key, quoteId: a.quote_id });
      return jobOut(b, r.job);
    }),
  );

  server.registerTool(
    "h3_estimate",
    {
      title: "Estimate an H3 job (no submit)",
      description: "Cost only, nothing is submitted. kind=generate takes the h3_generate fields; kind=recast takes the h3_recast fields; kind=upscale takes job_id.",
      inputSchema: {
        kind: z.enum(["generate", "recast", "upscale"]),
        job_id: z.string().optional().describe("upscale: the 768P H3 job to price at 2K."),
        ...Object.fromEntries(Object.entries(generateShape).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])),
        ...Object.fromEntries(Object.entries(recastShape).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])),
      },
    },
    tool(async (a: any) => {
      if (a.kind === "upscale") return request(b, "GET", `/api/estimate/upscale/${encodeURIComponent(a.job_id)}`);
      if (a.kind === "recast") return request(b, "POST", "/api/estimate/recast", await toRecast(a));
      return request(b, "POST", "/api/estimate/generate", await toGenerate(a));
    }),
  );

  server.registerTool(
    "h3_upscale_2k",
    {
      title: "Regenerate a 768P take at 2K",
      description: "MiniMax-H3 768P→2K regeneration of a finished take at the captured regeneration rate: output seconds + eligible original input V (base_video is excluded) + reference images beyond the first five per task. One upgrade per take is admitted; a retried call returns the existing upgrade job. It tries source_task_id first; only a definite whitelist refusal or expired-source refusal may fall back to the exact frozen original inputs plus base_video, and only when every original input and raw 768P segment verifies. Auth, balance, network and ambiguous server errors never trigger fallback. Non-blocking.",
      inputSchema: {
        job_id: z.string(),
        idempotency_key: z.string().optional().describe("Optional client idempotency key for this upgrade."),
        quote_id: z.string().optional().describe("Optional quote id from h3_estimate (kind=upscale) to bind a fresh price."),
      },
    },
    tool(async (a: { job_id: string; idempotency_key?: string; quote_id?: string }) =>
      jobOut(b, (await request<{ job: PublicJob }>(b, "POST", `/api/jobs/${encodeURIComponent(a.job_id)}/upscale`, { idempotencyKey: a.idempotency_key, quoteId: a.quote_id })).job),
    ),
  );

  server.registerTool(
    "h3_list_presets",
    {
      title: "List camera templates (motion presets)",
      description: "The versioned camera-template catalog (28 DoP motion presets across 6 categories) for template-driven shots: ids, versions, names, defaults and field schemas. 'preset' in the voice tools still means a voice character; this list is camera direction only. Free and local: no provider call.",
      inputSchema: {},
    },
    tool(async () => request(b, "GET", "/api/motion-presets")),
  );

  server.registerTool(
    "h3_dop_presets",
    {
      title: "DoP optical options & custom saved setups",
      description: "List DoP categories, optical rig options (camera stock, lens, aperture, lighting, tempo, 2-beat moves) and saved custom DoP presets, or save/delete a custom DoP setup locally ($0).",
      inputSchema: {
        action: z.enum(["list", "save", "delete"]).optional().describe("Default 'list'."),
        id: z.string().optional().describe("Custom DoP preset id (for update or delete)."),
        name: z.string().optional().describe("Custom DoP preset name (required when action=save)."),
        description: z.string().optional(),
        motion_preset_id: z.string().optional().describe("Base camera move id from h3_list_presets (required when action=save)."),
        optics: dopOpticsSchema,
        fields: z.object({
          action: z.string().optional(),
          setting: z.string().optional(),
          lighting: z.string().optional(),
          look: z.string().optional(),
          foreground: z.string().optional(),
        }).optional(),
        aspect: z.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]).optional(),
        duration: z.number().int().min(4).max(15).optional(),
      },
    },
    tool(async (a) => {
      const act = a.action ?? "list";
      if (act === "list") return request(b, "GET", "/api/dop-presets");
      if (act === "delete") {
        if (!a.id) throw new Error("id is required when deleting a custom DoP preset.");
        return request(b, "DELETE", `/api/dop-presets/${encodeURIComponent(a.id)}`);
      }
      return request(b, "POST", "/api/dop-presets", {
        id: a.id,
        name: a.name,
        description: a.description,
        motionPresetId: a.motion_preset_id,
        optics: a.optics,
        fields: a.fields,
        aspect: a.aspect,
        duration: a.duration,
      });
    }),
  );

  server.registerTool(
    "h3_compile_preset",
    {
      title: "Compile a camera-template shot (free)",
      description: "Compile a motion preset + locked character look + fields/script/audio into the exact final prompt, media reference indices, resolved duration and frozen manifest hash. Local only: no upload, no generation, no keys needed. A pending voice job compiles provisionally at the 15 s worst case.",
      inputSchema: motionTemplateShape,
    },
    tool(async (a: MotionTemplateToolArgs) => request(b, "POST", "/api/presets/compile", motionTemplateBody(a, await audio(a.audio_reference)))),
  );

  server.registerTool(
    "h3_estimate_preset",
    {
      title: "Estimate a camera-template shot (no submit)",
      description: "Cost-only quote for a compiled motion-preset request: full MiniMax rate lines, a 5-minute quote id, and the reserved 15 s worst case while a voice take is pending. Nothing is submitted, reserved or uploaded.",
      inputSchema: motionTemplateShape,
    },
    tool(async (a: MotionTemplateToolArgs) => request(b, "POST", "/api/estimate/preset", motionTemplateBody(a, await audio(a.audio_reference)))),
  );

  server.registerTool(
    "h3_generate_preset",
    {
      title: "Generate a camera-template video (paid submit)",
      description: "Submit a motion-preset TemplateRequest as a paid MiniMax-H3 job through the same atomic admission as the dashboard. Needs both provider keys, a fresh quote_id from h3_estimate_preset and an idempotency_key; the same key with the same request returns the existing job. Non-blocking: poll with job_status / job_wait. A still-running voice job makes the video wait on it with the 15 s worst case reserved, then resolves the exact duration before any provider call.",
      inputSchema: {
        ...motionTemplateShape,
        idempotency_key: z.string().optional().describe("Client idempotency key: the same key with the same request returns the existing job instead of submitting twice (recommended for retries after a lost response)."),
        quote_id: z.string().optional().describe("Quote id from h3_estimate_preset to bind this submit to that fresh 5-minute price."),
      },
    },
    tool(async (a: MotionTemplateToolArgs & { idempotency_key?: string; quote_id?: string }) =>
      jobOut(b, (await request<{ job: PublicJob }>(b, "POST", "/api/jobs/preset", { ...motionTemplateBody(a, await audio(a.audio_reference)), label: a.label ?? undefined, idempotencyKey: a.idempotency_key, quoteId: a.quote_id })).job),
    ),
  );

    server.registerTool(
    "el_list_voices",
    { title: "List ElevenLabs voices", description: "Voices in the ElevenLabs account (premade + cloned + generated + professional), cached by the studio, plus character presets.", inputSchema: { refresh: z.boolean().optional(), search: z.string().optional(), category: z.string().optional() } },
    tool(async (a: { refresh?: boolean; search?: string; category?: string }) => {
      const s = await request<any>(b, "GET", "/api/status");
      if (!s.keys.elevenlabs.present) throw new Error(`Missing API key: ElevenLabs — add keys in the RenderHaus dashboard Settings (${b.base}/settings).`);
      const { voices, cachedAt } = await request<{ voices: any[]; cachedAt: number | null }>(b, "GET", `/api/voices${a.refresh ? "?refresh=1" : ""}`);
      const { presets } = await request<{ presets: any[] }>(b, "GET", "/api/presets");
      const q = a.search?.toLowerCase();
      const list = voices.filter((v) => (!q || `${v.name} ${v.description ?? ""} ${Object.values(v.labels ?? {}).join(" ")}`.toLowerCase().includes(q)) && (!a.category || v.category === a.category));
      return {
        cached_at: cachedAt ? new Date(cachedAt).toISOString() : null,
        count: list.length,
        voices: list.map((v) => ({ voice_id: v.voice_id, name: v.name, category: v.category, labels: v.labels })),
        character_presets: presets.filter((p) => p.voice_id).map((p) => ({ preset: p.name, role: p.role, voice_id: p.voice_id })),
      };
    }),
  );

  server.registerTool(
    "h3_list_character_looks",
    {
      title: "List character looks",
      description:
        "Resolve a character by opaque ID or exact name, then return its versioned look revisions: draft/locked/archived state, default marker, ordered reference entries (ordinal, displayName, viewKind, sha256 or an explicit missing flag), safe preview URLs, validation findings and voice inheritance. Read-only, local and free; no provider call or key needed.",
      inputSchema: {
        character: z.string().describe("Character ID (pr_...) or its exact name."),
        include_archived: z.boolean().optional().describe("Also return archived revisions (default false). Historical locked looks stay readable either way."),
      },
    },
    tool(async (a: { character: string; include_archived?: boolean }) => {
      const { presets } = await request<{ presets: any[] }>(b, "GET", "/api/presets?includeArchived=1");
      const needle = a.character.trim().toLowerCase();
      let match = presets.filter((p) => p.id === a.character.trim());
      if (!match.length) match = presets.filter((p) => String(p.name).toLowerCase() === needle);
      if (!match.length) throw new Error(`No character ${a.character}. Use el_list_voices or the dashboard to see character IDs and names.`);
      if (match.length > 1) throw new Error(`Multiple characters are named "${a.character}"; pass the opaque character ID instead.`);
      return request(b, "GET", `/api/presets/${encodeURIComponent(match[0].id)}/looks${a.include_archived ? "?includeArchived=1" : ""}`);
    }),
  );

  server.registerTool(
    "el_generate_voice",
    { title: "Generate a voice take (ElevenLabs)", description: "Text-to-speech into the job system. Non-blocking: returns job id + estimate. Pass the job id as audio_reference to h3_generate / h3_recast.", inputSchema: voiceShape },
    tool(async (a: VoiceArgs) => jobOut(b, (await request<{ job: PublicJob }>(b, "POST", "/api/jobs/voice", { ...toVoice(a), label: a.text.slice(0, 80), idempotencyKey: a.idempotency_key, quoteId: a.quote_id })).job)),
  );

  server.registerTool(
    "el_estimate",
    { title: "Estimate a voice take (no submit)", description: "Free voice quote: raw Unicode input characters × the captured model-specific ElevenLabs list price for the resolved model, plus an optional separate effective-plan estimate. Reported provider credits/from/to remain consumption evidence and are never converted to dollars; nothing is submitted.", inputSchema: voiceShape },
    tool(async (a: VoiceArgs) => request(b, "POST", "/api/estimate/voice", toVoice(a))),
  );

  server.registerTool(
    "job_status",
    { title: "Job status", description: "Status, cost (estimate and actual), output files and recent events for one job.", inputSchema: { job_id: z.string() } },
    tool(async (a: { job_id: string }) => {
      const r = await getJob(a.job_id);
      return jobOut(b, r.job, r.events);
    }),
  );

  server.registerTool(
    "job_wait",
    {
      title: "Wait for a job",
      description: "Long-poll helper: returns as soon as the job reaches a final state (succeeded/failed/canceled) or after timeout_s (default 90, max 240), whichever is first. H3 renders usually take a few minutes; call again if still running.",
      inputSchema: { job_id: z.string(), timeout_s: z.number().int().min(5).max(240).optional() },
    },
    tool(async (a: { job_id: string; timeout_s?: number }) => {
      const deadline = Date.now() + (a.timeout_s ?? 90) * 1000;
      for (;;) {
        const r = await getJob(a.job_id);
        if (FINAL.includes(r.job.status) || Date.now() > deadline) return jobOut(b, r.job, r.events);
        await new Promise((res) => setTimeout(res, 3000));
      }
    }),
  );

  server.registerTool(
    "job_download",
    {
      title: "Download a take",
      description: "Save a finished job's files (video/audio + poster) on this machine, into <dir>/<job_id>/ so takes never overwrite each other. Default dir: ./h3-studio-downloads.",
      inputSchema: { job_id: z.string(), dir: z.string().optional().describe("Folder on this machine to save under (a <job_id> subfolder is created).") },
    },
    tool(async (a: { job_id: string; dir?: string }) => {
      const { job } = await getJob(a.job_id);
      if (!job.outputs.length) throw new Error(`Job ${a.job_id} has no files yet (status: ${job.status}).`);
      const dir = path.resolve(process.cwd(), a.dir ?? "h3-studio-downloads", job.id);
      const saved = [];
      for (const o of job.outputs) {
        const dest = path.join(dir, o.name);
        saved.push({ role: o.role, path: dest, bytes: await download(b, o.url, dest) });
      }
      return { job_id: job.id, saved };
    }),
  );

  server.registerTool(
    "take_frames",
    {
      title: "Look at a take",
      description:
        "See a finished video take without playing it: returns still frames spread evenly from its first frame to its last, as images, with each frame's time. Use it before keeping, killing, rerolling or upgrading a take. Free and local: no provider call and no charge.",
      inputSchema: {
        job_id: z.string(),
        count: z.number().int().min(2).max(12).optional().describe("How many frames (default 6)."),
        size: z.number().int().min(256).max(1024).optional().describe("Longest side of each frame in pixels (default 512)."),
      },
    },
    imageTool(async (a: { job_id: string; count?: number; size?: number }) => {
      const q = new URLSearchParams();
      if (a.count != null) q.set("count", String(a.count));
      if (a.size != null) q.set("size", String(a.size));
      const { frames: f } = await request<{ frames: { jobId: string; label: string | null; status: string; verdict: string | null; durationS: number; width: number | null; height: number | null; frames: { t: number; mime: string; data: string }[] } }>(
        b, "GET", `/api/jobs/${encodeURIComponent(a.job_id)}/frames${q.toString() ? `?${q}` : ""}`,
      );
      return {
        data: { job_id: f.jobId, label: f.label, status: f.status, verdict: f.verdict, duration_s: f.durationS, width: f.width, height: f.height, frame_times_s: f.frames.map((x) => x.t), note: "The images below are in this order, first frame to last." },
        images: f.frames.map((x) => ({ data: x.data, mimeType: x.mime })),
      };
    }),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
      description: "Recent jobs across both providers.",
      inputSchema: {
        lane: z.enum(["recast", "generate", "voice", "desk", "image", "lipsync"]).optional(),
        provider: z.enum(["minimax", "elevenlabs", "runway", "kling", "google", "xai", "luma", "openai", "bfl", "fal"]).optional(),
        status: z.enum(["active", "review", "waiting", "queued", "submitting", "submitted", "processing", "downloading", "succeeded", "failed", "canceled"]).optional(),
        verdict: z.enum(["kept", "killed", "superseded", "none"]).optional(),
        kind: z.enum(["h3_generate", "h3_recast", "h3_upscale", "el_tts", "img_generate", "mp_video", "mp_lipsync"]).optional(),
        motion_preset_id: z.string().optional(),
        motion_preset_version: z.number().int().min(1).optional(),
        character_id: z.string().optional(),
        look_revision_id: z.string().optional(),
        episode_id: z.string().optional(),
        slot_id: z.string().optional(),
        q: z.string().optional().describe("Text search over labels and saved params."),
        cursor: z.string().optional().describe("Opaque cursor from a previous page."),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    tool(async (a: any) => {
      const q = new URLSearchParams({ limit: String(a.limit ?? 20) });
      const map: Record<string, string> = {
        lane: "lane",
        provider: "provider",
        status: "status",
        verdict: "verdict",
        kind: "kind",
        motion_preset_id: "motionPresetId",
        motion_preset_version: "motionPresetVersion",
        character_id: "characterId",
        look_revision_id: "lookRevisionId",
        episode_id: "episodeId",
        slot_id: "slotId",
        q: "q",
        cursor: "cursor",
      };
      for (const [arg, param] of Object.entries(map)) if (a[arg] != null && a[arg] !== "") q.set(param, String(a[arg]));
      const page = await request<{ jobs: any[]; total: number; next_cursor: string | null }>(b, "GET", `/api/jobs?${q}`);
      return {
        jobs: page.jobs.map((j) => ({ job_id: j.id, kind: j.kind, lane: j.lane, status: j.status, verdict: j.verdict, label: j.label, source: j.source, estimate_usd: j.estimate_usd, actual_usd: j.actual_usd, created: new Date(j.created_at).toISOString(), provenance: j.provenance ?? null, is_current_keeper: !!j.is_current_keeper })),
        total: page.total,
        next_cursor: page.next_cursor,
      };
    }),
  );

  server.registerTool(
    "job_lineage",
    {
      title: "Job lineage",
      description: "Ancestors/descendants of one take with operations, frozen template/look versions, cost evidence and the one current keeper. Bounded to 500 family nodes; cycles are a validation error.",
      inputSchema: { job_id: z.string() },
    },
    tool(async (a: { job_id: string }) => request(b, "GET", `/api/jobs/${encodeURIComponent(a.job_id)}/lineage`)),
  );

  server.registerTool(
    "take_verdict",
    { title: "Keep or kill a take", description: "Mark a finished take kept or killed (drives cost-per-kept-asset). 'clear' removes the verdict.", inputSchema: { job_id: z.string(), verdict: z.enum(["kept", "killed", "clear"]) } },
    tool(async (a: { job_id: string; verdict: "kept" | "killed" | "clear" }) =>
      jobOut(b, (await request<{ job: PublicJob }>(b, "POST", `/api/jobs/${encodeURIComponent(a.job_id)}/verdict`, { verdict: a.verdict === "clear" ? null : a.verdict })).job),
    ),
  );

  server.registerTool(
    "job_select_delivery",
    {
      title: "Select a take soundtrack delivery",
      description: "Switch a finished video take between its H3-native soundtrack ('h3') and its verified frozen voiceover ('voice') locally from managed segments. Free ($0), no provider call or reservation.",
      inputSchema: {
        job_id: z.string(),
        soundtrack: z.enum(["h3", "voice"]).describe("'h3' for native model audio, or 'voice' to mux the verified frozen voiceover."),
      },
    },
    tool(async (a: { job_id: string; soundtrack: "h3" | "voice" }) => {
      const r = await request<{ job: PublicJob; delivery: unknown; variant: unknown; reused: boolean }>(
        b,
        "POST",
        `/api/jobs/${encodeURIComponent(a.job_id)}/delivery`,
        { soundtrack: a.soundtrack },
      );
      return { job: jobOut(b, r.job), delivery: r.delivery, variant: r.variant, reused: r.reused };
    }),
  );

  server.registerTool(
    "spend_summary",
    {
      title: "Spend summary",
      description:
        "Read-only full-history spend analytics: confirmed production spend, killed spend, provisional/reserved/unknown exposure, providers/lanes/status/verdict, frozen template/character/look/episode/slot groups, kept seconds and cost per kept second, evidence/completeness, and unresolved submissions. Optional filters are intersected. No mutation tools.",
      inputSchema: {
        provider: z.enum(["minimax", "elevenlabs", "runway", "kling", "google", "xai", "luma", "openai", "bfl", "fal"]).optional(),
        lane: z.enum(["recast", "generate", "voice", "desk", "image", "lipsync"]).optional(),
        status: z.enum(["active", "waiting", "queued", "submitting", "submitted", "processing", "downloading", "succeeded", "failed", "canceled"]).optional(),
        verdict: z.enum(["kept", "killed", "superseded", "unreviewed"]).optional(),
        motion_preset_id: z.string().optional(),
        motion_preset_version: z.number().int().min(1).optional(),
        character_id: z.string().optional(),
        look_revision_id: z.string().optional(),
        episode_id: z.string().optional(),
        slot_id: z.string().optional(),
        from: z.string().optional().describe("UTC ISO-8601 lower bound on job creation (inclusive)."),
        to: z.string().optional().describe("UTC ISO-8601 upper bound on job creation (exclusive)."),
      },
    },
    tool(async (a: Record<string, unknown>) => {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(a)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
      const suffix = q.toString() ? `?${q}` : "";
      const s = await request<any>(b, "GET", `/api/spend${suffix}`);
      return {
        filter: s.filter,
        window: s.window,
        overall: s.overall,
        by_provider: s.byProvider,
        by_lane: s.byLane,
        budget: s.budget,
        analytics: s.analytics,
        groups: s.analytics?.groups,
        completeness: s.analytics?.completeness,
        evidence: s.analytics?.completeness,
        kept: s.analytics?.kept,
        lineages: s.analytics?.lineages,
        filter_options: s.filterOptions,
        unresolved: s.unresolved,
        unresolved_total: s.unresolvedTotal,
        jobs_total: s.jobsTotal,
        jobs_returned: s.jobs?.length ?? 0,
        jobs_truncated: s.jobsTruncated,
      };
    }),
  );

  server.registerTool(
    "desk_export_contact_sheet",
    {
      title: "Export an episode contact sheet",
      description: "Local-only contact sheet for an episode's current kept takes: one frame at min(duration/2,2s) per slot, 240x426 labelled PNG plus a JSON provenance manifest under managed data/exports. Optional selected_job_ids must be the current kept job of their slots. No provider call or caller output path.",
      inputSchema: {
        episode_id: z.string(),
        selected_job_ids: z.array(z.string()).optional().describe("Optional subset of the episode's current kept video job ids; slot order is always preserved."),
      },
    },
    tool(async (a: { episode_id: string; selected_job_ids?: string[] }) => {
      const body = a.selected_job_ids ? { jobIds: a.selected_job_ids } : {};
      return request(b, "POST", `/api/episodes/${encodeURIComponent(a.episode_id)}/contact-sheet`, body);
    }),
  );

  server.registerTool(
    "desk_episode",
    { title: "TokensAt10 episode", description: "List episodes, or get one episode's slots (state, script, citation, takes). Create with desk_create_episode, fill slots with desk_update_slot (use h3_list_character_looks and el_list_voices for ids), then desk_run_slot with step=estimate before running. After keeping takes, edit captions, plan and render a rough cut, then download captions and export kept assets with the desk finishing tools.", inputSchema: { episode_id: z.string().optional() } },
    tool(async (a: { episode_id?: string }) =>
      a.episode_id ? (await request<{ episode: any }>(b, "GET", `/api/episodes/${encodeURIComponent(a.episode_id)}`)).episode : (await request<{ episodes: any[] }>(b, "GET", "/api/episodes")).episodes,
    ),
  );

  server.registerTool(
    "desk_run_slot",
    {
      title: "Run a TokensAt10 slot",
      description:
        "Create with desk_create_episode and fill slots with desk_update_slot (use h3_list_character_looks and el_list_voices for ids); use step=estimate before run. Voice from the slot script → video with that voice attached → take lands in the slot. Requires script, character and source citation. A saved camera template (or optional TemplateRequest overrides) runs through the same frozen-snapshot/admission path as the dashboard; retries reuse idempotency_key. step=estimate is the free Run price first (voice quote + provisional 15 s video/advice, nothing submitted): estimate, then run with the issued voice_quote_id and the same overrides.",
      inputSchema: {
        slot_id: z.string(),
        step: z.enum(["run", "voice", "video", "estimate"]).optional().describe("run = voice + video (default); voice/video run one step; estimate = free price of the run (returns voice.quote.quoteId for voice_quote_id, no job or reservation)."),
        resolution,
        model_tier: z.enum(["fast", "quality"]).optional(),
        motion_preset: z.object({ id: z.string(), version: z.number().int().min(1) }).optional().describe("Camera template override; omitted fields come from the slot's saved configuration."),
        look_revision_id: z.string().optional().describe("Locked look override for this slot's character; its voice settings also drive the generated voice."),
        fields: z.object({
          action: z.string().optional(),
          setting: z.string().optional(),
          lighting: z.string().optional(),
          look: z.string().optional(),
          foreground: z.string().optional(),
        }).optional(),
        optics: dopOpticsSchema,
        element_revision_ids: z.array(z.string()).optional().describe("Optional locked @Element revision ids to attach for continuity."),
        script: z.string().optional().describe("Reviewed line override; defaults to the saved slot script. The generated voice speaks exactly this line."),
        audio_reference: z.string().optional().describe("Existing voice to attach (video step only: an el_generate_voice job id or a local audio path, reused with no new TTS). The run/voice steps generate one new take and reject it."),
        duration: z.union([z.number().int().min(4).max(15), z.literal("auto")]).optional(),
        aspect: z.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]).optional(),
        resolution_policy: z.enum(["preview_first", "direct_2k"]).optional(),
        target_resolution: z.enum(["768P", "2K"]).optional(),
        delivery_soundtrack: z.enum(["h3", "voice"]).optional(),
        expected_keep_rate: z.number().positive().max(1).optional().describe("Operator scenario in (0,1] for this run's resolution advice; quote-only, never persisted on the slot and never a charge override."),
        quote_id: z.string().optional().describe("Quote id from the matching estimate for a voice/video-only step."),
        voice_quote_id: z.string().optional().describe("Voice quote id (run step), e.g. the one issued by step=estimate with the same overrides."),
        video_quote_id: z.string().optional().describe("Video quote id (video step)."),
        idempotency_key: z.string().optional().describe("Client operation key; the same key with the same frozen action replays its admitted jobs."),
      },
    },
    tool(async (a: SlotActionToolArgs & { slot_id: string; step?: "run" | "voice" | "video" | "estimate" }) => {
      const step = a.step ?? "run";
      const body = slotActionBody(a, a.audio_reference ? await audio(a.audio_reference) : null);
      // MCP/HTTP parity: the free estimate rides the same slot door with the same body
      // (POST /api/slots/:id/estimate) — no job, reservation or paid create.
      if (step === "estimate") return request(b, "POST", `/api/slots/${encodeURIComponent(a.slot_id)}/estimate`, body);
      const r = await request<{ episode: any; voice?: PublicJob; video?: PublicJob; videoError?: unknown }>(
        b,
        "POST",
        `/api/slots/${encodeURIComponent(a.slot_id)}/${step}`,
        body,
      );
      const slot = r.episode.slots.find((s: any) => s.id === a.slot_id);
      const voice = r.voice ?? (step === "voice" ? slot.voice_job : null);
      const video = r.video ?? null;
      return {
        slot: {
          id: slot.id,
          position: slot.position,
          state: slot.state,
          template: slot.template ?? null,
          look_revision_id: slot.look_revision_id ?? null,
          waiting_videos: slot.waiting_videos ?? [],
        },
        ...(voice ? { voice: jobOut(b, voice) } : {}),
        ...(video ? { video: jobOut(b, video) } : {}),
        ...(r.videoError ? { video_error: r.videoError } : {}),
      };
    }),
  );

  // ---------------------------------------------------------------- Elements Vault & Keyframe Lab (Phase 3)

  server.registerTool(
    "studio_elements",
    {
      title: "Universal Elements Vault (locations, props, style & HEX palettes)",
      description:
        "List, create, edit drafts, lock, fork or archive reusable continuity @Elements (location, prop, style). Locked element revisions freeze SHA-256 reference images, continuity notes and HEX color palettes so any keyframe or camera-template shot stays consistent across scenes.",
      inputSchema: {
        action: z.enum(["list", "get", "create", "update_draft", "lock", "fork", "archive"]).optional().describe("Default 'list'."),
        kind: z.enum(["location", "prop", "style"]).optional().describe("Filter when listing, or element kind when creating."),
        include_archived: z.boolean().optional(),
        element_id: z.string().optional().describe("Element id (el_...) for get or archive."),
        revision_id: z.string().optional().describe("Element revision id (elr_...) for update_draft, lock, or fork."),
        name: z.string().optional().describe("Element name (required when action=create)."),
        description: z.string().optional(),
        display_name: z.string().optional().describe("Revision display name."),
        continuity_notes: z.string().optional().describe("Continuity instructions injected into prompts."),
        visual_style: z.string().optional().describe("Style or lighting directives."),
        hex_palette: z.array(z.string()).max(6).optional().describe("Up to 6 #RRGGBB swatches for style/palette continuity."),
        image_paths: z.array(z.string()).max(4).optional().describe("Local image file paths to add to the element."),
        remove_sha256: z.string().optional().describe("SHA-256 of an image to remove when action=update_draft."),
        make_default: z.boolean().optional().describe("Set locked revision as default (default true)."),
      },
    },
    tool(async (a) => {
      const act = a.action ?? "list";
      if (act === "list") {
        const qs = new URLSearchParams();
        if (a.kind) qs.set("kind", a.kind);
        if (a.include_archived) qs.set("includeArchived", "1");
        return request(b, "GET", `/api/elements${qs.toString() ? `?${qs.toString()}` : ""}`);
      }
      if (act === "get") {
        if (!a.element_id) throw new Error("element_id is required when action=get.");
        return request(b, "GET", `/api/elements/${encodeURIComponent(a.element_id)}`);
      }
      if (act === "create") {
        if (!a.kind || !a.name) throw new Error("kind and name are required when action=create.");
        const staged = a.image_paths?.length ? await Promise.all(a.image_paths.map((p) => file(p))) : undefined;
        return request(b, "POST", "/api/elements", {
          kind: a.kind,
          name: a.name,
          description: a.description,
          displayName: a.display_name,
          continuityNotes: a.continuity_notes,
          visualStyle: a.visual_style,
          hexPalette: a.hex_palette,
          imagePaths: staged,
        });
      }
      if (act === "update_draft") {
        if (!a.revision_id) throw new Error("revision_id is required when action=update_draft.");
        const staged = a.image_paths?.length ? await Promise.all(a.image_paths.map((p) => file(p))) : undefined;
        return request(b, "PATCH", `/api/element-revisions/${encodeURIComponent(a.revision_id)}`, {
          displayName: a.display_name,
          continuityNotes: a.continuity_notes,
          visualStyle: a.visual_style,
          hexPalette: a.hex_palette,
          addPaths: staged,
          removeSha256: a.remove_sha256,
        });
      }
      if (act === "lock") {
        if (!a.revision_id) throw new Error("revision_id is required when action=lock.");
        return request(b, "POST", `/api/element-revisions/${encodeURIComponent(a.revision_id)}/lock`, {
          makeDefault: a.make_default,
        });
      }
      if (act === "fork") {
        if (!a.revision_id) throw new Error("revision_id is required when action=fork.");
        return request(b, "POST", `/api/element-revisions/${encodeURIComponent(a.revision_id)}/fork`, {
          displayName: a.display_name,
        });
      }
      if (!a.element_id) throw new Error("element_id is required when action=archive.");
      return request(b, "DELETE", `/api/elements/${encodeURIComponent(a.element_id)}`);
    }),
  );

  const keyframeShape = {
    prompt: z.string().describe("Visual description of the storyboard keyframe, character sheet, or in-context edit."),
    aspect: z.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]).optional().describe("Default 16:9."),
    count: z.number().int().min(1).max(4).optional().describe("Number of images to generate (1–4, default 1)."),
    sheet_preset: z.enum(["single", "turnaround_3view", "expressions_4up", "edit"]).optional().describe("single = storyboard frame; turnaround_3view = front/profile/back model sheet; expressions_4up = 4-expression character sheet; edit = in-context restyle/edit of reference_images[0]."),
    quality: z.enum(["low", "medium", "high", "auto"]).optional().describe("Image quality tier (OpenAI gpt-image-1.5 / gpt-image-1)."),
    background: z.enum(["transparent", "opaque", "auto"]).optional().describe("Background mode (OpenAI gpt-image-1.5 / gpt-image-1)."),
    look_revision_id: z.string().optional().describe("Optional locked character look revision id for subject consistency."),
    element_revision_ids: z.array(z.string()).optional().describe("Optional locked @Element revision ids (location, prop, style/palette)."),
    reference_images: z.array(z.string()).max(4).optional().describe("Optional local reference image paths (for sheet_preset='edit', reference_images[0] is the primary source frame)."),
    provider: z.string().optional().describe("Provider id ('minimax', 'openai', 'bfl', 'google', 'fal'; default 'minimax')."),
    model: z.string().optional().describe("Image model id (e.g. 'image-01', 'gpt-image-1.5', 'flux-2-pro', 'flux-kontext-pro', 'imagen-4.0-generate-001', 'gemini-2.5-flash-image')."),
    episode_id: z.string().optional(),
    slot_id: z.string().optional(),
    label: z.string().optional(),
  };

  const toKeyframeBody = async (a: {
    prompt: string;
    aspect?: string;
    count?: number;
    sheet_preset?: string;
    quality?: string;
    background?: string;
    look_revision_id?: string;
    element_revision_ids?: string[];
    reference_images?: string[];
    provider?: string;
    model?: string;
    episode_id?: string;
    slot_id?: string;
    label?: string;
  }) => ({
    prompt: a.prompt,
    aspect: a.aspect,
    count: a.count,
    sheetPreset: a.sheet_preset,
    quality: a.quality,
    background: a.background,
    lookRevisionId: a.look_revision_id,
    elementRevisionIds: a.element_revision_ids,
    referenceImages: a.reference_images?.length ? await Promise.all(a.reference_images.map((p) => file(p))) : undefined,
    provider: a.provider,
    model: a.model,
    episodeId: a.episode_id,
    slotId: a.slot_id,
    label: a.label,
  });

  server.registerTool(
    "img_estimate",
    {
      title: "Estimate storyboard keyframe or character turnaround sheet (no submit)",
      description: "Free quote for generating 1–4 storyboard keyframes or character turnaround/expression sheets, returning exact USD lines, compiled continuity prompt and a 5-minute quote_id.",
      inputSchema: keyframeShape,
    },
    tool(async (a) => request(b, "POST", "/api/estimate/image", await toKeyframeBody(a))),
  );

  server.registerTool(
    "img_generate",
    {
      title: "Generate storyboard keyframe or character turnaround sheet (paid submit)",
      description: "Submit a keyframe or character sheet image job through atomic budget admission. Non-blocking: poll with job_status / job_wait, then pass the resulting image into h3_generate (first_frame / reference_images) or studio_elements.",
      inputSchema: {
        ...keyframeShape,
        quote_id: z.string().optional().describe("Optional quote id from img_estimate to bind this submit to that fresh 5-minute price."),
        idempotency_key: z.string().optional().describe("Optional client idempotency key so retries never double-submit."),
      },
    },
    tool(async (a) =>
      jobOut(
        b,
        (
          await request<{ job: PublicJob }>(b, "POST", "/api/jobs/image", {
            ...(await toKeyframeBody(a)),
            quoteId: a.quote_id,
            idempotencyKey: a.idempotency_key,
          })
        ).job,
      ),
    ),
  );

  // ---------------------------------------------------------------- Multi-Provider BYOK Router & Multi-Project Shows (Phase 4)

  server.registerTool(
    "provider_models",
    {
      title: "List BYOK provider models & capabilities",
      description:
        "Return every supported first-party BYOK provider (MiniMax, OpenAI, Google AI, Black Forest Labs, Runway, Kling Direct, ElevenLabs, plus fal.ai gateway), whether its API key is connected, and the exact model rate cards and capabilities across image, video, Act-Two performance, lipsync and TTS.",
      inputSchema: {
        kind: z.enum(["image", "video", "lipsync", "tts"]).optional().describe("Optional filter by capability kind."),
      },
    },
    tool(async (a: { kind?: "image" | "video" | "lipsync" | "tts" }) => {
      const cap = await request<{ providers: Record<string, unknown>; models: any[] }>(b, "GET", "/api/providers/capabilities");
      return {
        providers: cap.providers,
        models: a.kind ? cap.models.filter((m) => m.kind === a.kind) : cap.models,
      };
    }),
  );

  server.registerTool(
    "video_generate_model",
    {
      title: "Estimate or submit multi-provider video, Act-Two performance & lipsync",
      description:
        "Estimate (action='estimate', free $0) or submit (action='submit') a video, Runway Act-Two character performance, or lipsync job on MiniMax Hailuo 2.3, Runway (Gen-4.5 / Gen-4 Turbo / Aleph / Act-Two), Kling Direct (v3 / v3 Omni / Video O1 / v2.6 / v2.5 Turbo / Lip-Sync), Google AI (Veo 3.1 GA / Fast), xAI (Grok Imagine Video 1.5), Luma Labs (Ray 3.2 / Ray 3), or fal.ai through RenderHaus atomic budget admission and provenance ledger.",
      inputSchema: {
        action: z.enum(["estimate", "submit"]).optional().describe("estimate = free quote + quote_id; submit = paid non-blocking job (default 'submit')."),
        provider: z.enum(["minimax", "runway", "kling", "google", "xai", "luma", "fal"]).describe("Target BYOK provider."),
        model: z.string().describe("Model identifier from provider_models (e.g. 'MiniMax-Hailuo-2.3', 'gen4.5', 'gen4_turbo', 'act_two', 'kling-v3', 'kling-lip-sync', 'veo-3.1-generate-001', 'grok-imagine-video-1.5', 'ray-3-2')."),
        prompt: z.string().optional().describe("Prompt for text-to-video or image-to-video models."),
        duration: z.number().int().min(4).max(15).optional().describe("Duration in seconds (default per model)."),
        aspect: z.enum(["16:9", "9:16", "1:1"]).optional().describe("Aspect ratio (default 16:9)."),
        resolution: z.string().optional().describe("Optional output resolution (e.g. '720p', '1080p', or '4k' on Veo 3.1 / Ray 3.2 / Kling 3.0)."),
        generate_audio: z.boolean().optional().describe("Generate native scene audio when supported (Veo 3.1 / Kling 3.0 / Grok Imagine Video 1.5)."),
        first_frame: z.string().optional().describe("Optional local image path for start-frame image-to-video (or character portrait for Runway act_two)."),
        last_frame: z.string().optional().describe("Optional local image path for end-frame interpolation (Veo 3.1 / Runway Gen-4 / Kling Direct)."),
        reference_images: z.array(z.string()).max(4).optional().describe("Optional local reference image paths (Veo 3.1 / Runway Gen-4)."),
        look_revision_id: z.string().optional().describe("Optional locked character look revision id for subject continuity."),
        element_revision_ids: z.array(z.string()).optional().describe("Optional locked @Element revision ids for world/prop/style continuity."),
        source_video: z.string().optional().describe("Local driving/source video path for Runway act_two or lipsync models."),
        body_control: z.boolean().optional().describe("Transfer upper-body & hand gestures for Runway act_two (default true)."),
        expression_intensity: z.number().int().min(1).max(5).optional().describe("Facial expression intensity 1–5 for Runway act_two (default 3)."),
        audio_path: z.string().optional().describe("Local audio file path for lipsync models or post-render muxing."),
        audio_job_id: z.string().optional().describe("Completed ElevenLabs voice take job_id for lipsync models."),
        depends_on_voice_job_id: z.string().optional().describe("Optional voice job id to wait on and locally mux onto the rendered video via FFmpeg."),
        mux_voice_after_render: z.boolean().optional().describe("Mux audio_path / depends_on_voice_job_id onto the rendered video via FFmpeg."),
        motion_preset: z.object({ id: z.string(), version: z.number().int().min(1) }).optional().describe("Optional DoP motion preset provenance tag."),
        episode_id: z.string().optional(),
        slot_id: z.string().optional(),
        label: z.string().optional(),
        quote_id: z.string().optional().describe("Optional quote_id from action='estimate'."),
        idempotency_key: z.string().optional().describe("Optional client idempotency key."),
      },
    },
    tool(async (a) => {
      const payload = {
        provider: a.provider,
        model: a.model,
        prompt: a.prompt,
        duration: a.duration,
        aspect: a.aspect,
        resolution: a.resolution,
        generateAudio: a.generate_audio,
        firstFrame: a.first_frame ? await file(a.first_frame) : undefined,
        lastFrame: a.last_frame ? await file(a.last_frame) : undefined,
        referenceImages: a.reference_images?.length ? await Promise.all(a.reference_images.map((p) => file(p))) : undefined,
        lookRevisionId: a.look_revision_id,
        elementRevisionIds: a.element_revision_ids,
        sourceVideo: a.source_video ? await file(a.source_video) : undefined,
        bodyControl: a.body_control,
        expressionIntensity: a.expression_intensity,
        audioPath: a.audio_path ? await file(a.audio_path) : undefined,
        audioJobId: a.audio_job_id,
        dependsOnVoiceJobId: a.depends_on_voice_job_id,
        muxVoiceAfterRender: a.mux_voice_after_render,
        motionPreset: a.motion_preset,
        episodeId: a.episode_id,
        slotId: a.slot_id,
        label: a.label,
      };
      if ((a.action ?? "submit") === "estimate") {
        return request(b, "POST", "/api/estimate/provider-video", payload);
      }
      const res = await request<{ job: PublicJob }>(b, "POST", "/api/jobs/provider-video", {
        ...payload,
        quoteId: a.quote_id,
        idempotencyKey: a.idempotency_key,
      });
      return jobOut(b, res.job);
    }),
  );

  server.registerTool(
    "desk_shows",
    {
      title: "Manage multi-project Shows (news, cinema, ad, music_video, general)",
      description:
        "List, create, update or delete studio Shows / Projects. Non-news formats ('cinema', 'ad', 'music_video', 'general') default require_citations=false so narrative films, commercials and music videos never block on newsroom source citations.",
      inputSchema: {
        action: z.enum(["list", "get", "create", "update", "delete"]).optional().describe("Default 'list'."),
        show_id: z.string().optional().describe("Show ID (show_...) for get, update or delete."),
        name: z.string().optional().describe("Show name (required when action=create)."),
        format: z.enum(["news", "cinema", "ad", "music_video", "general"]).optional().describe("Show format (default 'general')."),
        description: z.string().optional(),
        require_citations: z.boolean().optional().describe("Whether episodes in this Show require source citations (defaults to true for 'news', false for all other formats)."),
        default_aspect: z.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]).optional(),
      },
    },
    tool(async (a) => {
      const act = a.action ?? "list";
      if (act === "list") return request(b, "GET", "/api/shows");
      if (act === "get") {
        if (!a.show_id) throw new Error("show_id is required when action=get.");
        return request(b, "GET", `/api/shows/${encodeURIComponent(a.show_id)}`);
      }
      if (act === "create") {
        if (!a.name) throw new Error("name is required when action=create.");
        return request(b, "POST", "/api/shows", {
          name: a.name,
          format: a.format,
          description: a.description,
          require_citations: a.require_citations,
          default_aspect: a.default_aspect,
        });
      }
      if (act === "update") {
        if (!a.show_id) throw new Error("show_id is required when action=update.");
        return request(b, "PATCH", `/api/shows/${encodeURIComponent(a.show_id)}`, {
          name: a.name,
          format: a.format,
          description: a.description,
          require_citations: a.require_citations,
          default_aspect: a.default_aspect,
        });
      }
      if (!a.show_id) throw new Error("show_id is required when action=delete.");
      return request(b, "DELETE", `/api/shows/${encodeURIComponent(a.show_id)}`);
    }),
  );
}


