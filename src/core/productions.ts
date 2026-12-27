import fs from "node:fs";
import path from "node:path";
import { getDb, tx } from "./db.js";
import { listFonts, readFont } from "./production-fonts.js";
import { projectFonts, resolveScene, type Format } from "../shared/production.js";
import { applyCamera } from "../shared/camera-command.js";
import { directCamera, interactionTargets, type CameraPlan } from "../shared/camera-director.js";
import { shotAt, type Composition } from "../shared/motion.js";
import type { CameraSettings } from "../shared/camera-settings.js";
import { newId } from "./ids.js";
import { PlanError } from "./h3plan.js";
import { getAssetSnapshot, snapshotAsset, verifyAssetSnapshot, type AssetSnapshot } from "./asset-store.js";
import { paths, assertPathInsideWorkspace, getDataDir } from "./paths.js";
import { getJob } from "./jobs.js";
import { ffmpeg, probe } from "./media.js";
import { runMedia } from "./media-process.js";
import { EpisodeExportError, resolveEpisodeDeliverable } from "./episode-deliverable.js";
import { captionsForTake } from "./episode-captions.js";
import { getTakeTrim } from "./episode-trims.js";
import { getVoiceAlignment } from "./voice.js";
import { alignedCaptions, estimateCaptions, trimCaptionCues } from "./caption-format.js";
import {
  assets, compose, kitSchema, productionSchema, sceneSchema, briefSchema, duration,
  type BrandKit, type Scene, type Production, type Catalog, type Mark, type Saved, type Media,
} from "../shared/production.js";

type Revision = { id: string; revision: number; updated: number; name: string; document: string };
type Docs = { production: Production; kit: BrandKit; component: Scene };
export class RevisionConflict extends Error {}

export function readDocument<K extends keyof Docs>(kind: K, id: string, revision?: number): Saved<Docs[K]> {
  const row = getDb().prepare(
    "SELECT * FROM production_revisions WHERE kind=? AND id=? AND (? IS NULL OR revision=?) ORDER BY revision DESC LIMIT 1",
  ).get(kind, id, revision ?? null, revision ?? null) as Revision | undefined;
  if (!row) throw new PlanError("Unknown " + kind + " or revision.");
  const value=JSON.parse(row.document);
  if(kind==="production"){value.fps??=30;value.shutter??=0;}
  return { id, revision: row.revision, updated: row.updated, value };
}

function list<K extends keyof Docs>(kind: K) {
  const rows = getDb().prepare(
    "SELECT r.* FROM production_revisions r JOIN (SELECT id, MAX(revision) revision FROM production_revisions WHERE kind=? GROUP BY id) USING(id,revision) ORDER BY updated DESC",
  ).all(kind) as Revision[];
  return rows.map(({ id, revision, updated, document }) => ({ id, revision, updated, value: JSON.parse(document) as Docs[K] }));
}

export function catalog(): Catalog {
  const media = getDb().prepare("SELECT digest, name FROM production_media ORDER BY added DESC").all() as { digest: string; name: string }[];
  return {
    productions: getDb().prepare(
      "SELECT r.id,r.revision,r.name,r.updated FROM production_revisions r JOIN " +
      "(SELECT id,MAX(revision) revision FROM production_revisions WHERE kind='production' GROUP BY id) USING(id,revision) ORDER BY r.updated DESC",
    ).all() as Catalog["productions"],
    kits: list("kit"), components: list("component"), fonts: listFonts(),
    media: media.map(row => view(requireMedia(row.digest), row.name)),
  };
}

export function requireMedia(id: string, kind?: Media["kind"] | "visual") {
  const snap = getAssetSnapshot(id);
  if (!snap || (kind === "visual" ? snap.mediaKind === "audio" : kind && snap.mediaKind !== kind))
    throw new PlanError("Select a managed " + (kind ?? "media") + " asset in this workspace.");
  return snap;
}

export function mediaFor(p: Production) {
  for (const name of projectFonts(p)) readFont(name);
  const result = new Map<string, AssetSnapshot>();
  for (const [id, kind] of assets(p)) result.set(id, requireMedia(id, kind));
  for (const s of p.scenes) {
    for(const v of Object.values(s.variants)){
      if(!v) continue;
      if(v.source) requireMedia(v.source,"visual");
      const c=v.composition;
      if(!c) continue;
      for(const shot of c.shots) {
        const src = requireMedia(shot.asset, "video");
        if(!src.probe.fps || !src.probe.durationS || shot.frames.some(k=>k[1]>=Math.ceil(src.probe.durationS!*src.probe.fps!)))
          throw new PlanError("Check source frame numbers for " + shot.name);
      }
      for(const l of c.layers) if(l.asset) requireMedia(l.asset,"visual");
    }
    if (!s.source) continue;
    const src = result.get(s.source)!;
    if (src.mediaKind === "audio" || (src.probe.durationS && s.trim >= src.probe.durationS))
      throw new PlanError("Check the footage and trim point for " + (s.title || "this scene") + ".");
  }
  if (p.kit.logo) requireMedia(p.kit.logo, "image");
  if (p.kit.mascot) requireMedia(p.kit.mascot, "visual");
  return result;
}

export function saveDocument<K extends keyof Docs>(kind: K, raw: unknown, id?: string, revision?: number): Saved<Docs[K]> {
  const value = { production: productionSchema, kit: kitSchema, component: sceneSchema }[kind].parse(raw);
  const project = "scenes" in value ? value : productionSchema.parse("layout" in value
    ? { name: "Component", scenes: [value] } : { name: "Kit", scenes: [{}], kit: value });
  mediaFor(project);
  const name = "name" in value ? value.name : value.title || value.layout;
  const document = JSON.stringify(value);
  if (Buffer.byteLength(document) > 1_000_000) throw new PlanError("The timeline exceeds 1 MB. Reduce pointer samples.");
  return tx(() => {
    if (id && readDocument(kind, id).revision !== revision)
      throw new RevisionConflict("Another editor saved changes. Reload the latest revision or save a copy.");
    const saved = { id: id ?? newId(kind), revision: id ? revision! + 1 : 1, updated: Date.now(), value: value as Docs[K] };
    getDb().prepare("INSERT INTO production_revisions(id,revision,kind,name,document,updated) VALUES(?,?,?,?,?,?)")
      .run(saved.id, saved.revision, kind, name, document, saved.updated);
    return saved;
  });
}

export async function startProduction(raw: unknown) {
  const brief = briefSchema.parse(raw);
  const kit = brief.kitId ? readDocument("kit", brief.kitId).value : undefined;
  const project = compose(brief, kit);
  const shot = project.scenes.find(s => s.source);
  if (shot?.source) {
    const input = requireMedia(shot.source, "visual");
    if (input.mediaKind === "video" && !shot.marks.length && (!shot.frames.length || brief.camera !== false))
      shot.marks = await suggestFocus(shot);
    const observed = shot.marks.length > 0;
    // Give short walkthroughs an editable detail pass instead of leaving a
    // motionless freeze for the remainder of a longer launch slot.
    const held = input.probe.durationS ?? 0;
    if (!shot.frames.length && shot.duration - held > 3) {
      const targets = shot.marks.filter(m => m.kind !== "move").sort((a,b) => a.at - b.at).slice(-4);
      const views = targets.length ? targets : [{ x: 0.5, y: 0.5 }];
      if (held) {
        // Focus marks keep automatic following and the original click timing.
        const gap = shot.duration - held;
        const beats = Math.min(Math.floor(gap / 3), views.length * 2, 2000 - shot.marks.length);
        for (let i = 0; i < beats; i++) {
          const { x, y } = views[i % views.length];
          shot.marks.push({ at: held + (i + 0.5) * gap / beats, kind: "focus", label: "", x, y });
        }
      } else if (!targets.length) {
        shot.frames = [
          { at: 0, x: 0.5, y: 0.5, zoom: 1, opacity: 1 },
          { at: shot.duration * 0.88, x: 0.52, y: 0.46, zoom: 1.22, opacity: 1 },
        ];
      }
    }
    if (brief.camera !== false && observed) {
      // Include the editor's detail pass in the plan, but never invent
      // activity on a clip without any measured evidence.
      const plans = await planCameras(shot, ["youtube","tiktok"], false, brief.camera, kit?.camera,
        input.mediaKind === "video" && brief.marks.some(m=>m.kind==="click"));
      shot.variants = applyCamera(shot, plans).variants;
    }
  }
  return saveDocument("production", project);
}

function view(s: AssetSnapshot, name: string): Media {
  const proxy = "previews/" + s.sha256 + ".mp4";
  return { id: s.sha256, name, kind: s.mediaKind, width: s.probe.width, height: s.probe.height,
    hasAudio: s.probe.hasAudio, duration: s.probe.durationS, fps: s.probe.fps,
    url: fs.existsSync(path.join(paths.exports,proxy)) ? "/files/exports/" + proxy : "/files/" + s.relativePath };
}

async function pin(file: string, name: string, original = false) {
  const safe = assertPathInsideWorkspace(file, getDataDir());
  const info = await probe(safe);
  if ((info.width ?? 0) * (info.height ?? 0) > 33_554_432) throw new PlanError("Resize the asset to 32 megapixels or smaller.");
  // Browser MediaRecorder WebM streams commonly have no duration. Normalize these and
  // non-browser containers before registering an immutable, seekable source.
  const convert = info.kind === "video" && (!info.durationS || !original && (info.videoCodec !== "h264" || !/\.mp4$/i.test(safe)));
  const temp = path.join(paths.uploads, newId("recording") + ".mp4");
  try {
    if (convert) await ffmpeg(["-protocol_whitelist", "file,pipe", "-i", safe, "-map", "0:v:0", "-map", "0:a:0?",
      "-c:v", "libx264", "-threads", "3", "-preset", "veryfast", "-crf", "16", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
      "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", temp], "render");
    const snap = await snapshotAsset(convert ? temp : safe);
    if (original && !convert && info.kind === "video") {
      const folder = assertPathInsideWorkspace(path.join(paths.exports,"previews"),getDataDir());
      fs.mkdirSync(folder,{recursive:true});
      const dest = path.join(folder,snap.sha256+".mp4");
      if (!fs.existsSync(dest)) {
        const stage=path.join(folder,newId("proxy")+".mp4");
        try {
          await ffmpeg(["-protocol_whitelist","file,pipe","-i",snap.path,"-map","0:v:0","-map","0:a:0?",
            "-vf","scale=1280:1600:force_original_aspect_ratio=decrease:force_divisible_by=2","-fps_mode","passthrough",
            "-c:v","libx264","-g","8","-threads","3","-preset","veryfast","-crf","16","-pix_fmt","yuv420p",
            "-c:a","aac","-movflags","+faststart",stage],"render");
          fs.renameSync(stage,dest);
        } finally {fs.rmSync(stage,{force:true});}
      }
    }
    getDb().prepare("INSERT OR IGNORE INTO production_media(digest,name,added) VALUES (?,?,?)").run(snap.sha256, name, Date.now());
    return view(snap, name);
  } finally {
    if (convert) fs.rmSync(temp, { force: true });
  }
}

export async function importMedia(input: { uploadId?: string; jobId?: string; original?:boolean }) {
  if (input.uploadId) {
    const upload = getDb().prepare("SELECT path,name FROM uploads WHERE id=?").get(input.uploadId) as { path: string; name: string } | undefined;
    if (!upload) throw new PlanError("Upload not found.");
    return pin(upload.path, upload.name,input.original);
  }
  const job = getJob(input.jobId ?? "");
  if (!job || job.status !== "succeeded") throw new PlanError("Select a completed job.");
  const out = job.outputs.find(o => o.role === "main") ?? job.outputs.find(o => o.kind === "image");
  if (!out) throw new PlanError("Job has no primary output.");
  return pin(out.kind === "video" ? resolveEpisodeDeliverable(job).path : out.path, job.label || out.name);
}

export async function fromEpisode(episodeId: string, kitId?: string) {
  const rows = getDb().prepare(
    "SELECT s.id,s.kept_job_id jobId,e.title FROM slots s JOIN episodes e ON e.id=s.episode_id WHERE s.episode_id=? AND s.kept_job_id IS NOT NULL ORDER BY s.position",
  ).all(episodeId) as { id: string; jobId: string; title: string }[];
  if (!rows.length) throw new PlanError("Keep at least one take in the episode first.");
  const scenes: Scene[] = [];
  const captions: Production["captions"] = [];
  for (const r of rows) {
    const job = getJob(r.jobId);
    if (job?.slotId !== r.id || job.verdict !== "kept") throw new PlanError("Episode selection changed. Refresh and try again.");
    const media = await importMedia({ jobId: r.jobId });
    const trim = getTakeTrim(r.id, r.jobId);
    const scene = sceneSchema.parse({ source: media.id, trim: trim?.inS ?? 0, duration: trim ? trim.outS - trim.inS : media.duration, transition: "cut" });
    const offset = duration({ scenes });
    try {
      const take = await captionsForTake(r.id, r.jobId);
      if (!take.warning || take.source === "edited") {
        for (const cue of trimCaptionCues(take.cues, scene.trim, scene.trim + scene.duration)) {
          captions.push({ start: cue.start + offset, end: Math.min(cue.end, scene.duration) + offset, text: cue.text });
        }
      }
    } catch (e) {
      // Non-speaking cinema takes have no frozen voice track.
      if (!(e instanceof EpisodeExportError && e.code === "MISSING_OUTPUTS")) throw e;
    }
    scenes.push(scene);
  }
  return saveDocument("production", { name: rows[0].title, kit: kitId ? readDocument("kit", kitId).value : undefined, scenes, captions, episodeId });
}

export function syncCaptions(id: string | null, script: string, length: number) {
  const audio = id ? requireMedia(id, "audio") : null;
  const end = Math.min(length, audio?.probe.durationS ?? length);
  const alignment = id ? getVoiceAlignment(id) : null;
  const cues = alignment ? alignedCaptions(alignment, end, true) : [];
  if (cues.length) return { cues, timing: "aligned" };
  if (!script.trim()) throw new PlanError("Add a script for estimated captions or choose aligned ElevenLabs narration.");
  try {
    return { cues: estimateCaptions(script, end), timing: "estimated" };
  } catch (err) {
    throw new PlanError((err as Error).message);
  }
}

// Locate compact, high-change regions in low-resolution luma samples. Ignore cuts,
// full-page scrolling and noise. These are focus suggestions, never invented clicks.
export function detectFocus(bytes: Buffer, width=96, height=54, clicks:number[]=[]): Mark[] {
  const stride = width * height;
  const marks: Mark[] = [];
  for (let i = stride; i + stride <= bytes.length; i += stride) {
    const at = i / stride / 4;
    if (at - (marks.at(-1)?.at ?? -1) < 1) continue;
    // Group nearby changed pixels at thumbnail resolution. A blinking caret
    // or clock at the other end of the screen must not pull focus off a dialog.
    const changed = new Set<number>();
    for (let j = 0; j < stride; j++) {
      if (Math.abs(bytes[i + j] - bytes[i + j - stride]) < 32) continue;
      changed.add(j);
    }
    if (changed.size < 8) continue;
    if (changed.size >= stride*.16) {
      // A large change is normally a cut. Just after a recorded click it
      // can also be a newly opened panel or a navigation. Re-establish
      // context around the mass of changed pixels, ignoring full flashes.
      if (changed.size < stride*.8 && clicks.some(t=>t<=at && at-t<=.55)) {
        let x=0,y=0;
        for (const j of changed) { x+=(j%width)+.5; y+=Math.floor(j/width)+.5; }
        x=Math.min(.72,Math.max(.28,x/(changed.size*width)));
        y=Math.min(.77,Math.max(.23,y/(changed.size*height)));
        marks.push({at,x,y,region:[x-.28,y-.23,.56,.46],kind:"focus",label:""});
      }
      continue;
    }
    const total = changed.size;
    let largest = 7, target: Mark | undefined;
    for (const seed of changed) {
      const queue = [seed];
      changed.delete(seed);
      let l=width, r=0, t=height, b=0;
      for (const pixel of queue) {
        const x=pixel%width, y=Math.floor(pixel/width);
        l=Math.min(l,x); r=Math.max(r,x+1); t=Math.min(t,y); b=Math.max(b,y+1);
        for (let yy=y-2; yy<=y+2; yy++) for (let xx=Math.max(0,x-2); xx<=Math.min(width-1,x+2); xx++)
          if (changed.delete(yy*width+xx)) queue.push(yy*width+xx);
      }
      if (queue.length <= largest || (r-l)*(b-t) > stride*.45) continue;
      largest=queue.length;
      target={ at, x:(l+r)/(2*width), y:(t+b)/(2*height), region:[l/width,t/height,(r-l)/width,(b-t)/height], kind:"focus", label:"" };
    }
    if (target && largest >= total * .2) marks.push(target);
    else if (total > stride*.025) {
      // A page reflow with no dominant region needs context, not a push
      // into an arbitrary text fragment at the old cursor position.
      marks.push({ at, x:.5, y:.5, region:[.18,.23,.64,.54], kind:"focus", label:"" });
    }
  }
  return marks;
}

// Map logical scene time back to held, retimed and discontinuous paint strips.
// Decode each distinct source frame once, never compare across a shot cut.
async function compositionChanges(c: Composition, duration: number, clicks:number[]) {
  const width=192, height=108, stride=width*height;
  const samples = Array.from({ length:Math.ceil(duration*4) }, (_,i)=>shotAt(c,i/4));
  const frames = new Map<string, Set<number>>();
  for (const sample of samples) {
    if (!sample) continue;
    const id=sample.shot.asset;
    if (!frames.has(id)) frames.set(id,new Set());
    frames.get(id)!.add(sample.frame);
  }
  const pixels = new Map<string, Buffer>();
  for (const [id, indices] of frames) {
    const asset=requireMedia(id,"video");
    await verifyAssetSnapshot(asset);
    const list=[...indices].sort((a,b)=>a-b);
    const select=list.map(n=>"eq(n\\,"+n+")").join("+");
    const { stdout } = await runMedia("quick","ffmpeg",[
      "-nostdin","-v","error","-threads","2","-i",asset.path,"-an",
      "-vf","select="+select+",scale="+width+":"+height+",format=gray","-fps_mode","passthrough",
      "-frames:v",String(list.length),"-f","rawvideo","pipe:1",
    ],{ encoding:"buffer", timeout:60000, maxBuffer:12<<20, windowsHide:true });
    if (stdout.length!==stride*list.length) throw new PlanError("Check the recording's source frame map.");
    list.forEach((n,i)=>pixels.set(id+"/"+n,stdout.subarray(i*stride,(i+1)*stride)));
  }
  const marks:Mark[]=[];
  for (let i=0;i<samples.length;) {
    const first=i, shot=samples[i]?.shot;
    while(i<samples.length && samples[i]?.shot===shot)i++;
    if (!shot || i-first<2) continue;
    const bytes=Buffer.concat(samples.slice(first,i).map(s=>pixels.get(shot.asset+"/"+s!.frame)!));
    const times=clicks.filter(t=>t>=shot.at).map(t=>t-first/4);
    for (const m of detectFocus(bytes,width,height,times)) marks.push({...m,at:m.at+first/4});
  }
  return marks;
}

export async function planCameras(scene: Scene, formats: Format[], captions: boolean, settings?: CameraSettings,
  kit?: CameraSettings, analyze?: boolean) {
  const results: CameraPlan[] = [];
  const changes = new Map<string, Mark[]>();
  for (const format of formats) {
    const v = scene.variants[format];
    const shot = resolveScene(scene, format);
    const viewport = v?.composition?.viewport;
    const media = !viewport && shot.source ? requireMedia(shot.source, "visual") : undefined;
    if (!viewport && !media) throw new PlanError("Choose footage for " + format + " first.");
    const recorded = v?.composition?.shots[0];
    const probe = recorded ? requireMedia(recorded.asset,"video").probe : media?.probe;
    const source = { width: probe?.width ?? viewport?.[0] ?? 0, height: probe?.height ?? viewport?.[1] ?? 0 };
    let targets = interactionTargets(scene, format);
    const clicks=targets.filter(m=>m.kind==="click").map(m=>m.at);
    if (v?.composition && (analyze ?? targets.every(t=>t.kind==="move"))) {
      targets = interactionTargets(scene, format, await compositionChanges(v.composition,scene.duration,clicks));
    }
    if (media?.mediaKind === "video" && (analyze ?? targets.every(t=>t.kind==="move"))) {
      const key = shot.source + "/" + shot.trim + "/" + clicks.join(",");
      if (!changes.has(key)) changes.set(key, await suggestFocus(shot,clicks));
      targets = interactionTargets(scene, format, changes.get(key));
    }
    try {
      results.push(directCamera({ scene, format, source, captions, targets,
        settings: settings?.preset ? settings : { ...(v?.direction ?? kit), ...settings } }));
      if(analyze)results.at(-1)!.evidence=targets;
    } catch (e) {
      throw new PlanError((e as Error).message);
    }
  }
  return results;
}

export async function suggestFocus(scene: Scene, clicks:number[]=[]) {
  if (!scene.source) throw new PlanError("Add footage first.");
  const snap = requireMedia(scene.source, "video");
  await verifyAssetSnapshot(snap);
  const { stdout } = await runMedia("quick", "ffmpeg", ["-loglevel", "error", "-ss", String(scene.trim), "-i", snap.path,
    "-t", String(scene.duration), "-vf", "fps=4,scale=96:54,format=gray", "-an", "-f", "rawvideo", "pipe:1"],
    { encoding: "buffer", timeout: 60000, maxBuffer: 4 << 20, windowsHide: true });
  return detectFocus(stdout,96,54,clicks).filter(m => m.at < scene.duration);
}

export async function prepareProduction(id: string, revision: number) {
  const p = readDocument("production", id, revision).value;
  const media = mediaFor(p);
  for (const asset of media.values()) await verifyAssetSnapshot(asset);
  if (p.narration && (media.get(p.narration)!.probe.durationS ?? 0) > duration(p) + 0.1)
    throw new PlanError("Narration extends past the final frame. Lengthen the cut before export.");
  return { p, media };
}
