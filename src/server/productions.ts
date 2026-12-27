import { Hono, type Context } from "hono";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../core/paths.js";
import { renderAudioTimeline } from "../core/audio-timeline.js";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { digest, sceneSchema, productionSchema } from "../shared/production.js";
import { catalog, fromEpisode, importMedia, mediaFor, planCameras, readDocument, saveDocument, startProduction, suggestFocus, syncCaptions } from "../core/productions.js";
import { exportStatus, recentExports, startExport } from "../core/production-export.js";
import { productionAudio } from "../core/production-audio.js";
import { draftCameraSchema } from "../shared/camera-command.js";
import { productionCamera } from "../core/production-camera.js";
import { directionOptions } from "../shared/direction.js";
import { directProduction, planDirection } from "../core/production-direction.js";
import { readFont, saveFont } from "../core/production-fonts.js";

export const productions = new Hono();
const json = (c: Context) => c.req.json().catch(() => ({}));
const kind = z.enum(["production", "kit", "component"]);
const id = z.string().min(1).max(100);
const revision = z.number().int().positive();
productions.use("*", bodyLimit({ maxSize: 6 << 20 }));
productions.post("/fonts", async c => {
  const form=await c.req.parseBody();
  if(!(form.file instanceof File)) return c.json({error:"Select a font file."},400);
  return c.json(saveFont(form.file.name,Buffer.from(await form.file.arrayBuffer())));
});
productions.get("/fonts/:id", c => {
  const font=readFont(c.req.param("id"));
  return new Response(Buffer.from(font.data),{headers:{"Content-Type":font.mime,"Cache-Control":"private, max-age=3600"}});
});
productions.get("/", c => c.json(catalog()));
productions.post("/mix-preview", async c=>{
  const p=productionSchema.parse(await json(c));
  if(!p.mix)return c.json({error:"A mix timeline is required."},400);
  const media=mediaFor(p);
  const dir=fs.mkdtempSync(path.join(getDataDir(),".mix-"));
  try{
    const file=await renderAudioTimeline(p,media,dir);
    return new Response(await fs.promises.readFile(file),{headers:{"Content-Type":"audio/mp4","Cache-Control":"no-store"}});
  }finally{await fs.promises.rm(dir,{recursive:true,force:true});}
});
productions.get("/documents/:kind/:id", c => {
  const v = c.req.query("revision");
  return c.json(readDocument(kind.parse(c.req.param("kind")), c.req.param("id"), v ? revision.parse(Number(v)) : undefined));
});
productions.post("/documents", async c => {
  const b = z.strictObject({ kind, value: z.unknown(), id: id.optional(), revision: revision.optional() }).parse(await json(c));
  return c.json(saveDocument(b.kind, b.value, b.id, b.revision));
});
productions.post("/compose", async c => c.json(await startProduction(await json(c))));
productions.post("/episode", async c => {
  const b = z.strictObject({ episodeId: id, kitId: id.optional() }).parse(await json(c));
  return c.json(await fromEpisode(b.episodeId, b.kitId));
});
productions.post("/media", async c => {
  const b = z.union([z.strictObject({ uploadId: id, original:z.boolean().optional() }), z.strictObject({ jobId: id })]).parse(await json(c));
  return c.json(await importMedia(b));
});
productions.post("/focus", async c => c.json({ marks: await suggestFocus(sceneSchema.parse(await json(c))) }));
productions.post("/camera", async c => c.json(await productionCamera(await json(c))));
productions.post("/direct",async c=>c.json(await directProduction(await json(c))));
productions.post("/direct/plan",async c=>{
  const {project,options}=z.strictObject({project:productionSchema,options:directionOptions}).parse(await json(c));
  return c.json(await planDirection(project,options));
});
productions.post("/camera/plan", async c => {
  const a = draftCameraSchema.parse(await json(c));
  return c.json(await planCameras(a.scene, a.formats, a.captions, a.settings, undefined, a.analyze));
});
productions.post("/captions", async c => {
  const b = z.strictObject({ narration: digest.nullable(), script: z.string().max(10000), length: z.number().positive().max(600) }).parse(await json(c));
  return c.json(syncCaptions(b.narration, b.script, b.length));
});
productions.post("/audio", async c => c.json(await productionAudio(await json(c), c.req.header("x-h3-source") === "mcp" ? "mcp" : "dashboard")));
productions.post("/export", async c => c.json(startExport(await json(c)), 202));
productions.get("/export/:id", c => c.json(exportStatus(c.req.param("id"))));
productions.get("/exports/:id", c => c.json(recentExports(c.req.param("id"))));
