import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { download, request, type Backend } from "./backend.js";
import { tool } from "./tool-result.js";

export function registerEpisodeFinishingTools(server: McpServer, b: Backend) {
  const ep = (id: string) => `/api/episodes/${encodeURIComponent(id)}`;
  const save = async (url: string, dest: string) => ({ path: path.resolve(dest), bytes: await download(b, url, path.resolve(dest)) });
  server.registerTool("desk_take_captions", { title: "Edit take captions", description: "Get, save or reset captions for a take. Saving replaces the full cue list.", inputSchema: {
    slot_id: z.string(), job_id: z.string(), action: z.enum(["get", "save", "reset"]), cues: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })).optional(),
  } }, tool(async (a) => {
    const url = `/api/slots/${encodeURIComponent(a.slot_id)}/takes/${encodeURIComponent(a.job_id)}/captions`;
    if (a.action === "save" && !a.cues) throw new Error("cues are required when saving captions.");
    return request(b, a.action === "get" ? "GET" : a.action === "save" ? "PUT" : "POST", url + (a.action === "reset" ? "/reset" : ""), a.action === "save" ? { cues: a.cues } : undefined);
  }));
  server.registerTool("desk_take_trim", { title: "Trim a take in a slot", description: "Get, set or clear non-destructive in/out trim points (seconds) for a slot's take before rendering a rough cut. No provider work.", inputSchema: {
    slot_id: z.string(), job_id: z.string(), action: z.enum(["get", "set", "clear"]),
    in_s: z.number().min(0).optional().describe("Trim start in seconds (>= 0, required when action=set)."),
    out_s: z.number().positive().optional().describe("Trim end in seconds (> in_s + 0.5, required when action=set)."),
  } }, tool(async (a) => {
    const url = `/api/slots/${encodeURIComponent(a.slot_id)}/takes/${encodeURIComponent(a.job_id)}/trim`;
    if (a.action === "get") return request(b, "GET", url);
    if (a.action === "clear") return request(b, "DELETE", url);
    if (a.in_s === undefined || a.out_s === undefined) throw new Error("in_s and out_s are required when setting a trim.");
    return request(b, "PUT", url, { inS: a.in_s, outS: a.out_s });
  }));
  server.registerTool("desk_export_captions", { title: "Download captions", description: "Download SRT or VTT from the latest completed rough cut. Render first; captions reflect that render.", inputSchema: { episode_id: z.string(), slot_id: z.string().optional(), format: z.enum(["srt", "vtt"]), download_to: z.string().optional() } }, tool(async (a) => {
    const history = await request<any>(b, "GET", `${ep(a.episode_id)}/rough-cuts`);
    const latest = history.exports[0];
    if (!latest) throw new Error("No completed rough cut; render one before exporting captions.");
    let name = `episode.${a.format}`;
    if (a.slot_id) {
      const plan = await request<any>(b, "GET", `${ep(a.episode_id)}/rough-cut/plan`);
      const slot = plan.plan.slots.find((s: any) => s.slotId === a.slot_id);
      if (!slot) throw new Error("Slot does not belong to this episode.");
      name = `slot-${slot.position}.${a.format}`;
    }
    const file = latest.captionUrls.find((f: any) => f.name === name);
    if (!file) throw new Error(`Caption file ${name} is unavailable in the latest rough cut.`);
    return { name, url: b.base + file.url, saved: await save(file.url, a.download_to ?? path.join("h3-studio-downloads", a.episode_id, name)) };
  }));
  server.registerTool("desk_rough_cut_plan", { title: "Plan a rough cut", description: "Preview kept takes and missing slots before rendering (silent: true marks a kept take with no audible sound), and which show intro, outro and music are set.", inputSchema: { episode_id: z.string() } }, tool(async (a) => ({
    ...await request(b, "GET", `${ep(a.episode_id)}/rough-cut/plan`),
    show_package: (await request<any>(b, "GET", "/api/show-package")).showPackage,
  })));
  server.registerTool("desk_render_rough_cut", { title: "Render a rough cut", description: "Render locally; poll desk_rough_cut_status for the result. No provider work. Sound is levelled to one loudness unless level_audio is false.", inputSchema: {
    episode_id: z.string(), missing: z.enum(["stop", "skip", "slate"]), shape: z.enum(["fit", "fill"]), aspect: z.enum(["majority", "9:16", "16:9", "1:1"]).optional(), size: z.enum(["source", "720p"]).optional(), slate_seconds: z.number().min(1).max(5).optional(), burn_captions: z.boolean().optional(),
    level_audio: z.boolean().optional().describe("Bring every segment to one loudness (default true)."),
    source_credits: z.boolean().optional().describe("Show each slot's source citation on screen for its first 4 seconds."),
    credit_position: z.enum(["top", "bottom"]).optional().describe("Credit at the top (default, above a presenter) or bottom (lower third)."),
    intro: z.boolean().optional().describe("Start with the show intro (set it with desk_show_package)."),
    outro: z.boolean().optional().describe("End with the show outro."),
    music: z.boolean().optional().describe("Play the show music bed quietly under the slots."),
    duck_music: z.boolean().optional().describe("Automatically duck the music bed under speech (default true)."),
  } }, tool(async (a) => request(b, "POST", `${ep(a.episode_id)}/rough-cut`, {
    missing: a.missing === "stop" ? "block" : a.missing, mode: a.shape, aspect: a.aspect, size: a.size, slateSeconds: a.slate_seconds, burnCaptions: a.burn_captions,
    levelAudio: a.level_audio, sourceCredits: a.source_credits, creditPosition: a.credit_position, intro: a.intro, outro: a.outro, music: a.music, duckMusic: a.duck_music,
  })));
  server.registerTool("desk_show_package", { title: "Show intro, outro and music", description: "Get, set or clear the show's intro, outro or music bed, used by every rough cut. Set one from a file on this machine (uploaded to the studio) or, for an intro or outro, from a finished video take. Intro and outro: video, 0.5–30 s. Music: audio, 1 s–30 min. No provider work.", inputSchema: {
    action: z.enum(["get", "set", "clear"]), part: z.enum(["intro", "outro", "music"]).optional(),
    path: z.string().optional().describe("File on this machine (set)."), job_id: z.string().optional().describe("A finished video take to use as the intro or outro (set)."),
  } }, tool(async (a) => {
    if (a.action === "get") return request(b, "GET", "/api/show-package");
    if (!a.part) throw new Error("part is required to set or clear.");
    const url = `/api/show-package/${a.part}`;
    if (a.action === "clear") return request(b, "DELETE", url);
    if (!a.path === !a.job_id) throw new Error("Give exactly one of path or job_id.");
    return request(b, "PUT", url, a.path ? { path: await b.prepareFile(a.path) } : { jobId: a.job_id });
  }));
  server.registerTool("desk_rough_cut_status", { title: "Rough cut status", description: "Poll a rough cut and download its video and manifest when complete.", inputSchema: { episode_id: z.string(), task_id: z.string(), download_to: z.string().optional().describe("Local directory for the video and manifest.") } }, tool(async (a) => {
    const result = await request<any>(b, "GET", `${ep(a.episode_id)}/rough-cut/${encodeURIComponent(a.task_id)}`);
    if (result.task.state === "complete") {
      const dir = path.resolve(a.download_to ?? path.join("h3-studio-downloads", a.episode_id, a.task_id));
      const manifest = await request<any>(b, "GET", result.task.manifestUrl);
      return { ...result, manifest, saved: { video: await save(result.task.videoUrl, path.join(dir, "rough-cut.mp4")), manifest: await save(result.task.manifestUrl, path.join(dir, "manifest.json")) } };
    }
    return result;
  }));
  server.registerTool("desk_export_episode", { title: "Export kept episode assets", description: "Export and download current kept assets and their provenance manifest locally. No provider work.", inputSchema: { episode_id: z.string(), download_to: z.string().optional().describe("Local directory for the exported files.") } }, tool(async (a) => {
    const result = await request<any>(b, "POST", `${ep(a.episode_id)}/export`);
    const dir = path.resolve(a.download_to ?? path.join("h3-studio-downloads", a.episode_id, result.export.exportId));
    const saved = [];
    for (const item of result.export.items) saved.push({ job_id: item.job_id, sha256: item.sha256, ...await save(item.url, path.join(dir, path.basename(new URL(item.url, "http://local").pathname))) });
    return { ...result, saved, manifest: await save(result.export.manifest_url, path.join(dir, "manifest.json")) };
  }));
}
