import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { request, type Backend } from "./backend.js";
import { tool } from "./tool-result.js";

export function registerEpisodeAuthoringTools(server: McpServer, b: Backend) {
  const epPath = (id: string) => `/api/episodes/${encodeURIComponent(id)}`;
  const slotPath = (id: string) => `/api/slots/${encodeURIComponent(id)}`;
  const episode = async (id: string) => {
    try { return (await request(b, "GET", epPath(id))).episode; }
    catch (e) { if ((e as any).status === 404) throw new Error(`No episode ${id}. Use desk_episode to list episodes.`); throw e; }
  };
  const findSlot = async (id: string) => {
    const { episodes } = await request(b, "GET", "/api/episodes");
    for (const item of episodes) {
      const e = await episode(item.id);
      const slot = e.slots.find((s: any) => s.id === id);
      if (slot) return { episode: e, slot };
    }
    throw new Error(`No slot ${id}. Use desk_episode to find slot ids.`);
  };
  server.registerTool("desk_create_episode", { title: "Create a studio episode", description: "Create an episode and its ordered slots, optionally linked to a Show/Project.", inputSchema: { title: z.string(), air_date: z.string().nullable().optional(), slots: z.number().int().optional().describe("Number of empty slots to start with, 1 to 24 (default 6)."), show_id: z.string().nullable().optional().describe("Optional Show ID (show_...) from desk_shows."), require_citations: z.boolean().optional().describe("Override whether slots require newsroom source citations (default inherits from Show, or true).") } }, tool(async (a) => (await request(b, "POST", "/api/episodes", a)).episode));
  server.registerTool("desk_update_episode", { title: "Update a studio episode", description: "Update the episode title, air date, Show assignment or citation policy.", inputSchema: { episode_id: z.string(), title: z.string().optional(), air_date: z.string().nullable().optional(), show_id: z.string().nullable().optional(), require_citations: z.boolean().optional() } }, tool(async ({ episode_id, ...patch }) => { await episode(episode_id); return (await request(b, "PATCH", epPath(episode_id), patch)).episode; }));
  server.registerTool("desk_add_slot", { title: "Add a slot", description: "Add a slot to an episode.", inputSchema: { episode_id: z.string() } }, tool(async ({ episode_id }) => { await episode(episode_id); return (await request(b, "POST", `${epPath(episode_id)}/slots`, {})).episode; }));
  server.registerTool("desk_update_slot", { title: "Update a slot", description: "Save slot fields and return the slot and its remaining blockers. The character or locked look supplies the voice; use h3_list_character_looks and el_list_voices to discover ids.", inputSchema: {
    slot_id: z.string(), preset_id: z.string().nullable().optional(), script: z.string().optional(), citation: z.string().optional(), notes: z.string().optional(), video_mode: z.enum(["ref2va", "recast"]).optional(), video_provider: z.enum(["minimax", "openai", "google", "runway", "kling", "fal"]).nullable().optional(), video_model: z.string().nullable().optional(), source_video: z.string().nullable().optional(),
    motion_preset_id: z.string().nullable().optional(), motion_preset_version: z.number().int().nullable().optional(), look_revision_id: z.string().nullable().optional(), shot_fields: z.object({ action: z.string().optional(), setting: z.string().optional(), lighting: z.string().optional(), look: z.string().optional(), foreground: z.string().optional() }).strict().nullable().optional(), dop_optics: z.object({ cameraStock: z.string().optional(), lens: z.string().optional(), aperture: z.string().optional(), lightingStyle: z.string().optional(), tempo: z.string().optional(), secondaryMoveId: z.string().optional() }).strict().nullable().optional(), element_revision_ids: z.array(z.string()).nullable().optional(), duration_mode: z.enum(["auto", "explicit"]).optional(), requested_duration: z.number().nullable().optional(), requested_aspect: z.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]).optional(), resolution_policy: z.enum(["preview_first", "direct_2k"]).optional(), target_resolution: z.enum(["768P", "2K"]).optional(), notes_choice: z.enum(["use_action", "keep_record"]).optional(),
  } }, tool(async ({ slot_id, ...patch }) => { await findSlot(slot_id); if (patch.preset_id) { try { await request(b, "GET", `/api/presets/${encodeURIComponent(patch.preset_id)}`); } catch (e) { if ((e as any).status === 404) throw new Error(`No character ${patch.preset_id}. Use h3_list_character_looks to find character ids.`); throw e; } } const result = await request(b, "PATCH", slotPath(slot_id), patch); const slot = result.episode.slots.find((s: any) => s.id === slot_id); return { slot, blockers: slot.blockers }; }));
  server.registerTool("desk_remove_slot", { title: "Remove a slot", description: "Remove a slot. Its takes stay in the Library, but caption edits made for them in this slot are deleted; confirm is required when it has takes.", inputSchema: { slot_id: z.string(), confirm: z.boolean().optional() } }, tool(async ({ slot_id, confirm }) => { const { slot } = await findSlot(slot_id); if (slot.takes.length && !confirm) throw new Error(`Slot ${slot_id} has ${slot.takes.length} take(s). Removing it drops the slot, its link to those takes and any caption edits made for them here; the takes themselves stay in the Library. Set confirm=true to remove it.`); return (await request(b, "DELETE", slotPath(slot_id))).episode; }));
  server.registerTool("desk_move_slot", { title: "Move a slot", description: "Move a slot up or down in its episode.", inputSchema: { slot_id: z.string(), direction: z.enum(["up", "down"]) } }, tool(async ({ slot_id, direction }) => { await findSlot(slot_id); return (await request(b, "POST", `${slotPath(slot_id)}/move`, { dir: direction === "up" ? -1 : 1 })).episode; }));
}
