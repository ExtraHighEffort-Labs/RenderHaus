import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getDb, tx } from "./db.js";
import { getDataDir, paths, assertPathInsideWorkspace } from "./paths.js";
import { newId } from "./ids.js";
import { getStudioContext } from "./studio-context.js";
import { PlanError } from "./h3plan.js";
import { formatCaptions } from "./caption-format.js";
import { mimeOf, probe } from "./media.js";
import { redact } from "./log.js";
import { prepareProduction, readDocument, RevisionConflict } from "./productions.js";
import { renderMix } from "./production-mix.js";
import { renderVideo } from "./production-video.js";
import { motionRenderer } from "./motion-render.js";
import { createCanvas } from "@napi-rs/canvas";
import { withMediaProcess } from "./media-process.js";
import { locate } from "../shared/stage.js";
import { pagesArchive } from "./production-pages.js";
import { formatSchema, formats, duration, type ExportResult } from "../shared/production.js";

export const exportOptions = z.strictObject({
  id: z.string().min(1), revision: z.number().int().positive(),
  formats: z.array(formatSchema).min(1).max(5), pages: z.boolean().default(false),
  reviewFrames:z.array(z.number().int().nonnegative()).min(1).max(60).optional(),
});

function persist(task: ExportResult) {
  getDb().prepare("UPDATE production_exports SET result=?,updated=? WHERE id=?")
    .run(JSON.stringify(task), Date.now(), task.id);
}

export function exportStatus(id: string) {
  const row = getDb().prepare("SELECT result,updated FROM production_exports WHERE id=?").get(id) as { result: string; updated: number } | undefined;
  if (!row) throw new PlanError("Unknown production export.");
  const task = JSON.parse(row.result) as ExportResult;
  if (task.state === "rendering" && row.updated < Date.now() - 900_000)
    return { ...task, state: "failed" as const, error: "Render interrupted. Export this revision again." };
  return task;
}

export function recentExports(id: string) {
  const rows = getDb().prepare("SELECT id FROM production_exports WHERE production_id=? ORDER BY updated DESC LIMIT 10").all(id) as { id: string }[];
  return rows.map(row => exportStatus(row.id));
}

async function render(task: ExportResult, options: z.output<typeof exportOptions>) {
  const root = getDataDir();
  const staging = assertPathInsideWorkspace(path.join(root, ".render-" + task.id), root);
  const dest = assertPathInsideWorkspace(path.join(paths.exports, task.id), root);
  fs.mkdirSync(staging);
  try {
    const { p, media } = await prepareProduction(options.id, options.revision);
    const dir = path.join(staging, "output");
    fs.mkdirSync(dir);
    let mix:string|undefined;
    const variants = Array.from(new Set(options.formats));
    for (const [i, format] of variants.entries()) {
      if(options.reviewFrames){
        const indices=[...new Set(options.reviewFrames)].sort((a,b)=>a-b);
        const {width,height}=formats[format];
        await withMediaProcess("render",async()=>{
          const canvas=createCanvas(width,height),g=canvas.getContext("2d"),pixels=g.createImageData(width,height);
          let previous=-1,draw: ReturnType<typeof motionRenderer> | undefined;
          for(const [j,number] of indices.entries()){
            const t=number/(p.fps??30);
            if(t>=duration(p))throw new PlanError("Frame exceeds the duration of the cut.");
            const {index,at,start}=locate(p,t);
            const spec=p.scenes[index].variants[format]?.composition;
            if(!spec)throw new PlanError("Frame proofs require a motion composition for the chosen format.");
            if(index!==previous || !draw)draw=motionRenderer(p,spec,format,media,path.join(staging,format+"-frames-"+index));
            previous=index;
            pixels.data.set(await draw(at,start));g.putImageData(pixels,0,0);
            fs.writeFileSync(path.join(dir,format+"-"+number+".png"),await canvas.encode("png"));
            task.progress=Math.floor(99*(i+(j+1)/indices.length)/variants.length);persist(task);
          }
        });
        continue;
      }
      if (!mix || (!p.mix && p.scenes.some(s=>Object.values(s.variants).some(v=>v?.source || v?.trim!==undefined))))
        mix=await renderMix(p,media,staging,format);
      const output = path.join(dir, format + ".mp4");
      const reused = await renderVideo(options.id, p, media, format, mix, output, fraction => {
        task.progress = Math.min(99, Math.floor((i + fraction) / variants.length * 100));
        persist(task);
      });
      task.reusedScenes = (task.reusedScenes ?? 0) + reused;
      const info = await probe(output);
      if (info.width !== formats[format].width || info.height !== formats[format].height || Math.abs((info.fps ?? 0)-(p.fps ?? 30))>.1 ||
        !info.hasAudio || !info.durationS || Math.abs(info.durationS - duration(p)) > 0.12)
        throw new Error("Could not verify video, audio and duration of " + format + " export.");
    }
    if (p.captions.length) for (const ext of ["srt", "vtt"] as const)
      fs.writeFileSync(path.join(dir, "captions." + ext), formatCaptions(p.captions, ext));
    if (options.pages && !options.reviewFrames) await pagesArchive(dir, p, variants[0]);
    fs.renameSync(dir, dest);
    const files = fs.readdirSync(dest).map(name => {
      const absPath = path.join(dest, name), relativePath = "exports/" + task.id + "/" + name;
      const ctx = getStudioContext();
      ctx?.blobStore?.onFileCommitted?.({ workspaceId: ctx.workspaceId, relativePath, absPath,
        bytes: fs.statSync(absPath).size, mime: mimeOf(absPath) });
      return { name, url: "/files/" + relativePath };
    });
    task.files = files;
    task.progress = 100;
    task.state = "ready";
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function startExport(raw: unknown) {
  const options = exportOptions.parse(raw);
  const doc=readDocument("production", options.id, options.revision);
  for(const scene of doc.value.scenes)if(Object.values(scene.variants).some(v=>v?.composition)){
    for (const f of options.formats)if(!scene.variants[f]?.composition)
      throw new PlanError("Set up motion tracks for "+formats[f].label+" before exporting this scene.");
  }
  const task: ExportResult = { id: newId("video"), productionId: options.id, revision: options.revision, state: "rendering", progress: 0, files: [] };
  tx(() => {
    if (getDb().prepare("SELECT 1 FROM production_exports WHERE updated>? AND json_extract(result,'$.state')='rendering'").get(Date.now() - 900_000))
      throw new RevisionConflict("Another production is rendering. Wait for it to finish.");
    getDb().prepare("INSERT INTO production_exports(id,production_id,revision,result,updated) VALUES (?,?,?,?,?)")
      .run(task.id, options.id, options.revision, JSON.stringify(task), Date.now());
  });
  const heartbeat = setInterval(() => persist(task), 30_000);
  void render(task, options).catch(e => {
    task.state = "failed";
    task.error = redact(e.message).replaceAll(getDataDir(), "workspace").slice(0, 500);
  }).finally(() => { clearInterval(heartbeat); persist(task); });
  return { ...task };
}
