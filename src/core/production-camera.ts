import { applyCamera, cameraCommandSchema, inspectCamera } from "../shared/camera-command.js";
import { cameraSettings } from "../shared/camera-settings.js";
import { interactionTargets } from "../shared/camera-director.js";
import { PlanError } from "./h3plan.js";
import { planCameras, readDocument, saveDocument } from "./productions.js";

export async function productionCamera(raw: unknown) {
  const a = cameraCommandSchema.parse(raw);
  const { id, revision, action, sceneIndex, formats, settings, targets, camera, frames } = a;
  const writing = action === "edit" || action === "apply";
  if (writing && revision === undefined) throw new PlanError("Supply the current revision before saving.");
  const doc = readDocument("production", id, revision);
  const p = doc.value;
  let s = p.scenes[sceneIndex];
  if (!s) throw new PlanError("Scene index unavailable.");
  const current = formats.map(f => inspectCamera(s, f));
  const format = formats[0];
  if (action === "inspect") return { id, revision: doc.revision, sceneIndex, tracks: current.map(track => ({
    ...track, settings: track.settings ?? p.kit.camera, targets: interactionTargets(s, track.format),
  })) };
  if ((action === "edit" || targets) && formats.length !== 1)
    throw new PlanError("Target overrides and keyframe edits require one format.");
  if (action === "apply" && !a.replace && current.some(t => t.needsReplacement))
    throw new PlanError("Preview with plan, then set replace to confirm replacing existing framing.");
  if (action !== "edit" && (frames || camera)) throw new PlanError("Use edit to supply camera keys.");
  if (targets) {
    if (targets.some(t => t.at >= s.duration)) throw new PlanError("Target outside this scene.");
    s = { ...s, variants: { ...s.variants, [format]: { ...s.variants[format], targets } } };
  }
  const plans = [];
  if (action === "edit") {
    const c = s.variants[format]?.composition;
    if (targets || !!camera !== !!c || !!frames === !!c)
      throw new PlanError("Edit exactly one track. Use camera for motion compositions or frames for simple scenes.");
    if (c?.shots.some(shot => shot.guard)) throw new PlanError("Keep the manual camera for a protected shot.");
    if (camera?.some(([at], i) => at < 0 || at >= s.duration || (i && camera[i-1][0] >= at)))
      throw new PlanError("Keep keys in order and inside the scene.");
    plans.push({ format, camera, frames, settings: cameraSettings(settings?.preset ? settings :
      { ...(current[0].settings ?? p.kit.camera), ...settings }) });
  } else {
    plans.push(...await planCameras(s, formats, p.burnCaptions && !!p.captions.length, settings, p.kit.camera, a.analyze));
  }
  if (action === "plan") return { id, revision: doc.revision, sceneIndex, plans,
    requiresReplace: current.filter(t => t.needsReplacement).map(t => t.format) };
  p.scenes[sceneIndex] = applyCamera(s, plans);
  const saved = saveDocument("production", p, id, revision);
  return { id, revision: saved.revision, sceneIndex, plans };
}
