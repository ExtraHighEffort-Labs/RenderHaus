import { z } from "zod";
import { cameraSettingsSchema } from "./camera-settings.js";
import { compositionSchema } from "./motion.js";
import { formatSchema, frameSchema, markSchema, sceneSchema, type Format, type Scene } from "./production.js";
import type { CameraPlan } from "./camera-director.js";

const scope = {
  formats: z.array(formatSchema).min(1).max(5).refine(a => new Set(a).size === a.length, "Choose each format once."),
  settings: cameraSettingsSchema.optional(),
  analyze: z.boolean().optional().describe("Analyze screen changes even when clicks are available, including retimed recordings."),
};
export const draftCameraSchema = z.strictObject({ ...scope, scene: sceneSchema, captions: z.boolean() });
export const cameraCommandSchema = z.strictObject({
  ...scope,
  id: z.string().min(1).max(100),
  sceneIndex: z.number().int().min(0).max(49),
  action: z.enum(["inspect", "plan", "apply", "edit"]),
  revision: z.number().int().positive().optional().describe("Required for apply and edit."),
  replace: z.boolean().optional().describe("Confirm replacing existing camera keys or static framing on apply."),
  targets: z.array(markSchema).max(2000).optional().describe("Optional replacement interactions for one format. Saved only on apply."),
  frames: z.array(frameSchema).min(1).max(600).optional().describe("Edit one simple camera using normalized keys."),
  camera: compositionSchema.shape.camera.optional().describe("Edit one composition using [time, scale, left, top, easing] keys."),
});
export type CameraCommand = z.infer<typeof cameraCommandSchema>;

export function inspectCamera(scene: Scene, format: Format) {
  const v = scene.variants[format];
  const fixed = v && (v.x != null || v.y != null || v.zoom != null);
  return {
    format, settings: v?.direction, targets: v?.targets,
    ...(v?.composition ? { camera: v.composition.camera }
      : { frames: v?.frames ?? scene.frames, shared: !v?.frames, fixed: fixed ? { x:v.x, y:v.y, zoom:v.zoom } : undefined }),
    needsReplacement: !!(fixed || v?.composition || v?.frames || scene.frames.length || (v?.fit ?? scene.fit)==="cover"),
  };
}

// Only replace the selected camera. Preserve the recording, timing, graphics,
// privacy masks and the shared fallback track used by all other formats.
export function applyCamera(scene: Scene, plans: Pick<CameraPlan,"format"|"settings"|"frames"|"camera">[]): Scene {
  const variants = { ...scene.variants };
  for (const {format, settings, camera, frames} of plans) {
    const v = variants[format] ?? {};
    if (v.composition && camera) {
      variants[format] = { ...v, direction: settings, composition: { ...v.composition, camera } };
    } else if (!v.composition && frames) {
      const next = { ...v, direction: settings, frames, fit: "contain" as const };
      delete next.x;
      delete next.y;
      delete next.zoom;
      variants[format] = next;
    } else throw Error("Choose the correct keyframe type for this format.");
  }
  return { ...scene, variants };
}
