import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { download, request, resolveLocal, type Backend } from "./backend.js";
import { tool } from "./tool-result.js";
import { recordShape, recordWebsite } from "./record-website.js";
import { formatCaptions } from "../core/caption-format.js";
import { cameraCommandSchema } from "../shared/camera-command.js";
import { cameraSettingsSchema } from "../shared/camera-settings.js";
import { recordingScene } from "../shared/directed-recording.js";
import { directionCommand } from "../shared/direction.js";
import type { CameraPlan } from "../shared/camera-director.js";
import {
  briefSchema, formatSchema, productionSchema, sceneSchema, kitSchema, digest, duration,
  type ExportResult, type Media, type Production, type Saved,
} from "../shared/production.js";

const root = "/api/productions";
const id = z.string().regex(/^[a-z]+_\d{14}_[a-f0-9]{6}$/);
const revision = z.number().int().positive();

async function upload(b: Backend, filename: string, original = false) {
  const file = resolveLocal(filename);
  if (!/\.(png|jpe?g|webp|mp4|webm|mov|m4v|mkv|mp3|wav|m4a|aac|flac|ogg)$/i.test(file) || fs.statSync(file).size > 200 << 20)
    throw new Error("Select an image, video or audio file up to 200 MiB.");
  const form = new FormData();
  form.append("file", await fs.openAsBlob(file), path.basename(file));
  const res = await b.raw("POST", "/api/uploads", { body: form });
  const data = await res.json() as { uploads?: { id: string }[]; error?: string };
  if (!res.ok || !data.uploads?.[0]) throw new Error(data.error ?? "Upload failed.");
  return request<Media>(b, "POST", root + "/media", { uploadId: data.uploads[0].id, original });
}

export function registerProductionTools(server: McpServer, b: Backend) {
  const get = (suffix: string) => request(b, "GET", root + suffix);
  const post = (suffix: string, payload: unknown) => request(b, "POST", root + suffix, payload);
  const studio = (doc: Saved<Production>) => ({ ...doc, editor: b.base + "/studio/" + doc.id });
  server.registerTool("production_catalog", {
    description: "List editable productions, reusable kit snapshots, scene components and imported asset IDs.",
    inputSchema: {},
  }, tool(async () => get("")));

  server.registerTool("production_import", {
    description: "Pin media, a finished take or a licensed TTF, OTF, WOFF or WOFF2 font. Set original to keep lossless recordings and make a separate browser proxy.",
    inputSchema: { file: z.string().optional(), jobId: id.optional(), original:z.boolean().optional() },
  }, tool(async ({ file, jobId, original }) => {
    if (!!file === !!jobId) throw new Error("Specify one file or jobId.");
    if (file && /\.(woff2?|ttf|otf)$/i.test(file)) {
      const form=new FormData();
      form.append("file",await fs.openAsBlob(resolveLocal(file)),path.basename(file));
      const r=await b.raw("POST",root+"/fonts",{body:form});
      const font=await r.json() as {id?:string;error?:string};
      if(!r.ok) throw new Error(font.error ?? "Font import failed.");
      return font;
    }
    return file ? upload(b, file,original) : post("/media", { jobId });
  }));

  server.registerTool("production_record", {
    description: "Record an authorized web app in a fresh local Chrome/Edge browser. Returns media and timed pointer marks for production_compose. For a desktop app use desktopProductionId and sceneIndex to request user-selected window capture in the studio instead. No native input or stored login.",
    inputSchema: { ...recordShape, url: recordShape.url.optional(), actions: recordShape.actions.default([]),
      direct: z.strictObject({ name: z.string().trim().min(1).max(100), kitId: id.optional(),
        formats: cameraCommandSchema.shape.formats.default(["youtube", "tiktok"]), settings: cameraSettingsSchema.optional(),
      }).optional().describe("Save a new editable production with automatic cameras. Restores elapsed time for lossless paint strips."),
      desktopProductionId: id.optional(), sceneIndex: z.number().int().min(0).default(0) },
  }, tool(async a => {
    if (a.desktopProductionId) {
      if (a.direct) throw new Error("Desktop capture uses the existing production and its camera preferences.");
      const doc = await get("/documents/production/" + a.desktopProductionId);
      if (!doc.value.scenes[a.sceneIndex]) throw new Error("Scene index unavailable.");
      return { editor: studio(doc).editor + "?record=" + a.sceneIndex + "&revision=" + doc.revision,
        instruction: "Open the link, select Record screen and choose the application. Stop and save, then read the updated document.", revision: doc.revision };
    }
    if (!a.url) throw new Error("Set url for a website or desktopProductionId to record an app.");
    const recording = await recordWebsite({ ...a, url: a.url }, file => upload(b, file, a.capture === "lossless"));
    if (!a.direct) return recording;
    const { name, kitId, formats, settings } = a.direct;
    const kit = kitId ? (await get("/documents/kit/" + kitId)).value : undefined;
    const scene = recordingScene(recording.media.id, recording.duration ?? 0, [...recording.timedMarks,...recording.results].sort((a,b)=>a.at-b.at), formats,
      [a.width, a.height], recording.frameMap);
    const {project,reports}=await post("/direct/plan", {
      project:{name, fps:recording.frameMap ? 60 : 30, kit, scenes:[scene]},
      options:{sceneIndex:0,formats,settings,analyze:!recording.results.length,style:!!kit?.style,
        sound:!!kit?.style?.resultSound && !!recording.results.length},
    });
    const plans=reports.map((r:{camera:CameraPlan})=>r.camera);
    const doc = studio(await post("/documents", { kind:"production", value:project }));
    return { ...recording, production: { id:doc.id, revision:doc.revision, editor:doc.editor }, plans };
  }));

  server.registerTool("production_compose", {
    description: "Make a fully editable promo from a brief, or adapt kept episode takes with their trims. Launch reserves 3s each for opening and closing in a 30s cut. Marks and keyframes are scene-relative seconds.",
    inputSchema: { brief: briefSchema.optional(), episodeId: id.optional(), kitId: id.optional().describe("Kit for episode adaptation. Briefs take kitId inside brief.") },
  }, tool(async a => {
    if (!!a.episodeId === !!a.brief) throw new Error("Specify a brief or an episodeId.");
    return studio(a.brief ? await post("/compose", a.brief) : await post("/episode", { episodeId: a.episodeId, kitId: a.kitId }));
  }));

  server.registerTool("production_document", {
    description: "Read any revision by id. Supply exactly one complete production, kit or component to save. Omit id to create. To edit, include the latest id and revision. Frame/mask coordinates 0–1 in source space. Change scene.source to replace footage.",
    inputSchema: { id: id.optional(), revision: revision.optional(), kind: z.enum(["production","kit","component"]).default("production"),
      includeSubtitles: z.boolean().optional().describe("For a production, return the current SRT and WebVTT text without starting a video export."),
      production: productionSchema.optional(), kit: kitSchema.optional(), component: sceneSchema.optional() },
  }, tool(async a => {
    const value = a[a.kind];
    if ([a.production, a.kit, a.component].filter(Boolean).length !== Number(!!value))
      throw new Error("Match the supplied document to its kind.");
    if (!value && !a.id) throw new Error("Supply an id to read or a document to create.");
    const doc = value ? await post("/documents", { kind: a.kind, id: a.id, revision: a.revision, value })
      : await get("/documents/" + a.kind + "/" + a.id + (a.revision ? "?revision=" + a.revision : ""));
    if (a.kind !== "production") return doc;
    if (a.includeSubtitles) {
      const cues = (doc as Saved<Production>).value.captions;
      return { ...studio(doc), subtitles: { srt: formatCaptions(cues, "srt"), vtt: formatCaptions(cues, "vtt") } };
    }
    return studio(doc);
  }));

  server.registerTool("production_focus", {
    description: "Analyze the selected footage for localized visual changes. Review focus marks, then save them on the scene.",
    inputSchema: { scene: sceneSchema },
  }, tool(async a => post("/focus", a.scene)));

  server.registerTool("production_camera", {
    description: "Inspect saved camera tracks or plan automatic moves without saving. Apply generates editable keys for one or more formats. Edit replaces one key list. Supply id, zero-based sceneIndex and formats. Writes require the current revision. Times are scene seconds.",
    inputSchema: cameraCommandSchema.shape,
  }, tool(async a => ({ ...await post("/camera", a), editor: b.base + "/studio/" + a.id })));

  server.registerTool("production_direct", {
    description:"Plan, inspect or apply result-aware camera keys, spoken word cues, emphasis, style, character and sounds. Writes require revision. Use replace to confirm existing tracks. Restore copies an earlier full production revision into a new revision.",
    inputSchema:directionCommand.shape,
  },tool(async a=>({...await post("/direct",a),editor:b.base+"/studio/"+a.id})));

  server.registerTool("production_audio", {
    description: "Estimate the saved brand voice and script, or a fixed-duration ElevenLabs effect. Get explicit spend approval before submit with matching quoteId and idempotencyKey. Wait for job_status then use production_attach.",
    inputSchema: { id, revision, step: z.enum(["estimate","submit"]),
      effect: z.object({ text: z.string(), seconds: z.number().min(0.5).max(30) }).optional(),
      quoteId: z.string().optional(), idempotencyKey: z.string().optional() },
  }, tool(async a => {
    const result = await post("/audio", a);
    return result.job ? { jobId: result.job.id, status: result.job.status } : result;
  }));

  server.registerTool("production_attach", {
    description: "Save a voice, music bed, click or transition sound from a finished job or imported asset. Voice generates editable synchronized captions. Use captions alone to re-sync after edits.",
    inputSchema: { id, revision, target: z.enum(["narration","bed","clickSound","revealSound","captions"]), jobId: id.optional(), asset: digest.optional() },
  }, tool(async a => {
    const { value } = await get("/documents/production/" + a.id + "?revision=" + a.revision) as Saved<Production>;
    if (a.target !== "captions") {
      if (!!a.jobId === !!a.asset) throw new Error("Supply one jobId or asset.");
      const asset = a.jobId ? (await post("/media", { jobId: a.jobId })).id : a.asset;
      if (a.target === "bed" || a.target === "narration") value[a.target] = asset;
      else value.kit[a.target] = asset;
    }
    let timing;
    if (a.target === "narration" || a.target === "captions") {
      const sync = await post("/captions", { narration: value.narration, script: value.script, length: duration(value) });
      value.captions = sync.cues;
      timing = sync.timing;
    }
    return { ...studio(await post("/documents", { kind: "production", id: a.id, revision: a.revision, value })), timing };
  }));

  server.registerTool("production_export", {
    description: "Render a saved revision at its native 30 or 60 fps. Use youtube and tiktok for landscape and vertical. Optional GitHub Pages package uses the first format.",
    inputSchema: { id, revision, formats: z.array(formatSchema).min(1).max(5), pages: z.boolean().default(false),
      reviewFrames:z.array(z.number().int().nonnegative()).min(1).max(60).optional().describe("Proof specific zero-based motion frames as PNGs without exporting the full video.") },
  }, tool(async a => post("/export", a)));

  server.registerTool("production_status", {
    description: "Poll a production export and optionally download completed MP4, captions and Pages ZIP to a new client directory.",
    inputSchema: { exportId: id, directory: z.string().optional() },
  }, tool(async a => {
    const result: ExportResult = await get("/export/" + a.exportId);
    const files = [];
    const folder = a.directory && path.resolve(a.directory, a.exportId);
    if (folder && result.state === "ready") {
      fs.mkdirSync(path.dirname(folder), { recursive: true });
      fs.mkdirSync(folder);
    }
    for (const file of result.files) {
      if (!/^[a-z0-9-]+\.(mp4|vtt|srt|zip|png)$/.test(file.name) || file.url !== "/files/exports/" + a.exportId + "/" + file.name)
        throw new Error("Unexpected export filename.");
      const local = folder && path.join(folder, file.name);
      if (local) await download(b, file.url, local);
      files.push({ ...file, url: b.base + file.url, local });
    }
    return { ...result, files };
  }));
}
