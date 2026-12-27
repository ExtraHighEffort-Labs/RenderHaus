import { getDb, json } from "./db.js";
import { PlanError } from "./h3plan.js";
import { newId } from "./ids.js";
import {
  ASPECT_RATIOS,
  FIELD_LIMITS,
  getMotionPreset,
  normalizeDopOptics,
  type AspectRatio,
  type MotionPresetFieldKey,
} from "./motion-presets.js";
import {
  DOP_APERTURES,
  DOP_CAMERA_STOCKS,
  DOP_CATEGORIES,
  DOP_LENSES,
  DOP_LIGHTING_STYLES,
  DOP_PRESET_UI_META,
  DOP_TEMPOS,
  type DopOpticsDto,
} from "../shared/dop-catalog.js";

export type CustomDopPreset = {
  id: string;
  name: string;
  description: string;
  motionPresetId: string;
  motionPresetVersion: number;
  optics: DopOpticsDto;
  fields: Partial<Record<MotionPresetFieldKey, string>>;
  aspect: AspectRatio;
  duration: number;
  createdAt: number;
  updatedAt: number;
};

type CustomRow = {
  id: string;
  name: string;
  description: string;
  motion_preset_id: string;
  motion_preset_version: number;
  optics_json: string;
  fields_json: string;
  aspect: AspectRatio;
  duration: number;
  created_at: number;
  updated_at: number;
};

function fromRow(r: CustomRow): CustomDopPreset {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    motionPresetId: r.motion_preset_id,
    motionPresetVersion: r.motion_preset_version,
    optics: json<DopOpticsDto>(r.optics_json, {}),
    fields: json<Partial<Record<MotionPresetFieldKey, string>>>(r.fields_json, {}),
    aspect: r.aspect,
    duration: r.duration,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listCustomDopPresets(): CustomDopPreset[] {
  const rows = getDb()
    .prepare("SELECT * FROM custom_dop_presets ORDER BY updated_at DESC")
    .all() as CustomRow[];
  return rows.map(fromRow);
}

export function saveCustomDopPreset(raw: Record<string, unknown>): CustomDopPreset {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || [...name].length > 80) throw new PlanError("Give a preset name (1–80 characters).");
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  if ([...description].length > 300) throw new PlanError("Description must be 300 characters or fewer.");

  const motionPresetId = typeof raw.motionPresetId === "string" ? raw.motionPresetId.trim() : "";
  const motionPresetVersion = raw.motionPresetVersion === undefined ? 1 : Number(raw.motionPresetVersion);
  const base = getMotionPreset(motionPresetId, motionPresetVersion);

  const optics = normalizeDopOptics(raw.optics ?? {}, base.id) ?? {};

  const fields: Partial<Record<MotionPresetFieldKey, string>> = {};
  if (raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields)) {
    const allowed: MotionPresetFieldKey[] = ["action", "setting", "lighting", "look", "foreground"];
    for (const [k, v] of Object.entries(raw.fields as Record<string, unknown>)) {
      if (!allowed.includes(k as MotionPresetFieldKey)) continue;
      if (!base.fields.includes(k as MotionPresetFieldKey)) continue;
      if (typeof v === "string" && v.trim()) {
        const trimmed = v.trim();
        if ([...trimmed].length > FIELD_LIMITS[k as MotionPresetFieldKey]) {
          throw new PlanError(`Field ${k} exceeds ${FIELD_LIMITS[k as MotionPresetFieldKey]} characters.`);
        }
        fields[k as MotionPresetFieldKey] = trimmed;
      }
    }
  }

  const aspect = (raw.aspect ?? base.defaults.aspect) as AspectRatio;
  if (!ASPECT_RATIOS.includes(aspect)) throw new PlanError(`Aspect must be one of ${ASPECT_RATIOS.join(", ")}.`);
  const duration = raw.duration === undefined ? base.defaults.duration : Number(raw.duration);
  if (!Number.isInteger(duration) || duration < 4 || duration > 15) {
    throw new PlanError("Duration must be an integer from 4 to 15 seconds.");
  }

  const db = getDb();
  const now = Date.now();
  const existingId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
  const conflict = db
    .prepare("SELECT id FROM custom_dop_presets WHERE lower(name) = lower(?) AND id != ?")
    .get(name, existingId ?? "") as { id: string } | undefined;
  if (conflict) throw new PlanError(`A custom DoP preset named "${name}" already exists.`);

  if (existingId) {
    const found = db.prepare("SELECT id FROM custom_dop_presets WHERE id = ?").get(existingId) as { id: string } | undefined;
    if (!found) throw new PlanError(`No custom DoP preset ${existingId}.`);
    db.prepare(
      `UPDATE custom_dop_presets SET name = ?, description = ?, motion_preset_id = ?, motion_preset_version = ?,
        optics_json = ?, fields_json = ?, aspect = ?, duration = ?, updated_at = ? WHERE id = ?`,
    ).run(
      name,
      description,
      base.id,
      base.version,
      JSON.stringify(optics),
      JSON.stringify(fields),
      aspect,
      duration,
      now,
      existingId,
    );
    return fromRow(db.prepare("SELECT * FROM custom_dop_presets WHERE id = ?").get(existingId) as CustomRow);
  }

  const id = newId("dop");
  db.prepare(
    `INSERT INTO custom_dop_presets(id, name, description, motion_preset_id, motion_preset_version, optics_json, fields_json, aspect, duration, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    name,
    description,
    base.id,
    base.version,
    JSON.stringify(optics),
    JSON.stringify(fields),
    aspect,
    duration,
    now,
    now,
  );
  return fromRow(db.prepare("SELECT * FROM custom_dop_presets WHERE id = ?").get(id) as CustomRow);
}

export function deleteCustomDopPreset(id: string): void {
  const res = getDb().prepare("DELETE FROM custom_dop_presets WHERE id = ?").run(id);
  if (!res.changes) throw new PlanError(`No custom DoP preset ${id}.`);
}

export function dopCatalogOverview() {
  return {
    categories: DOP_CATEGORIES,
    uiMeta: DOP_PRESET_UI_META,
    options: {
      cameraStocks: DOP_CAMERA_STOCKS,
      lenses: DOP_LENSES,
      apertures: DOP_APERTURES,
      lightingStyles: DOP_LIGHTING_STYLES,
      tempos: DOP_TEMPOS,
    },
    customPresets: listCustomDopPresets(),
  };
}
