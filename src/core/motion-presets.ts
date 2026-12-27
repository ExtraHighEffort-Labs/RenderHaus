// Version-1 camera-template & DoP (Director of Photography) catalog and pure prompt compiler.
// This module has no I/O: no database, uploads, TTS, generation, provider calls or hashing.
// Adapters (HTTP/MCP) resolve a locked look into LookSnapshot, resolve "auto" duration,
// and add the request hash through the shared submission manifest.

import type { H3Mode } from "./h3plan.js";
import type { Resolution } from "./cost.js";
import {
  DOP_APERTURES,
  DOP_CAMERA_STOCKS,
  DOP_LENSES,
  DOP_LIGHTING_STYLES,
  DOP_TEMPOS,
  hasActiveOptics,
  type DopOpticsDto,
} from "../shared/dop-catalog.js";

export const TEMPLATE_COMPILER_VERSION = "h3studio-template-v1";

export type MotionPresetId =
  // Original v1 presenter & desk templates
  | "locked-presenter"
  | "gentle-approach"
  | "context-reveal"
  | "field-observer"
  | "upward-emphasis"
  | "desk-topview"
  | "prop-attention"
  | "quarter-arc"
  // Static & Subtle
  | "static-wide-tableau"
  | "dutch-tension-hold"
  | "rack-focus-depth"
  // Dolly & Track
  | "dolly-push-intense"
  | "vertigo-dolly-zoom"
  | "lateral-truck-left"
  | "lead-walk-backward"
  // Pan, Tilt & Whip
  | "slow-pan-reveal"
  | "whip-pan-snap"
  | "pedestal-rise"
  | "tilt-down-establish"
  // Arc & Orbit
  | "hero-orbit-180"
  | "tight-parallax-drift"
  | "over-shoulder-arc"
  // Crane, Jib & Aerial
  | "crane-swoop-down"
  | "crane-pull-skyward"
  | "fpv-glide-through"
  // Handheld & POV
  | "cinema-verite-close"
  | "follow-over-shoulder"
  | "first-person-pov";

export const V1_PRESENTER_PRESET_IDS: readonly MotionPresetId[] = [
  "locked-presenter",
  "gentle-approach",
  "context-reveal",
  "field-observer",
  "upward-emphasis",
  "desk-topview",
  "prop-attention",
  "quarter-arc",
];

export const MOTION_PRESET_IDS: MotionPresetId[] = [
  "locked-presenter",
  "gentle-approach",
  "context-reveal",
  "field-observer",
  "upward-emphasis",
  "desk-topview",
  "prop-attention",
  "quarter-arc",
  "static-wide-tableau",
  "dutch-tension-hold",
  "rack-focus-depth",
  "dolly-push-intense",
  "vertigo-dolly-zoom",
  "lateral-truck-left",
  "lead-walk-backward",
  "slow-pan-reveal",
  "whip-pan-snap",
  "pedestal-rise",
  "tilt-down-establish",
  "hero-orbit-180",
  "tight-parallax-drift",
  "over-shoulder-arc",
  "crane-swoop-down",
  "crane-pull-skyward",
  "fpv-glide-through",
  "cinema-verite-close",
  "follow-over-shoulder",
  "first-person-pov",
];

export type AspectRatio = "21:9" | "16:9" | "4:3" | "1:1" | "3:4" | "9:16";
export const ASPECT_RATIOS: AspectRatio[] = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];

export type MotionPresetFieldKey = "action" | "setting" | "lighting" | "look" | "foreground";

const BASE_FIELDS: MotionPresetFieldKey[] = ["action", "setting", "lighting", "look"];

export type MotionPreset = {
  id: MotionPresetId;
  version: number;
  name: string;
  description: string;
  requiresCharacter: boolean;
  fields: MotionPresetFieldKey[];
  defaults: { duration: number; resolution: Resolution; aspect: AspectRatio };
  body: string;
};

export const MOTION_PRESETS: MotionPreset[] = [
  // ---- Original 8 v1 released templates (byte-identical forever) ----
  {
    id: "locked-presenter",
    version: 1,
    name: "Held presenter",
    description: "Hold a steady medium close-up on one presenter for the whole shot.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Medium close-up at eye level of {character} {action} at {setting}.",
      "Camera: fixed tripod. Hold the framing for the entire shot, with no camera movement or zoom.",
      "Lens intent: 50mm portrait framing, shallow depth of field, eyes sharp and background softly blurred.",
      "Lighting: {lighting}. Keep exposure and facial illumination steady.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "gentle-approach",
    version: 1,
    name: "Gentle approach",
    description: "Ease slowly and steadily toward the presenter into a slightly tighter close-up.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Medium close-up of {character} {action} at {setting}.",
      "Camera: move slowly and steadily toward the subject throughout the shot, finishing in a slightly tighter close-up. Keep the face centered and avoid zooming or handheld shake.",
      "Lens intent: 50mm perspective, shallow depth of field, focus held on the eyes.",
      "Lighting: {lighting}. Keep the same soft key on the face as the camera approaches.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "context-reveal",
    version: 1,
    name: "Context reveal",
    description: "Begin close on the presenter, then withdraw to reveal the surrounding setting.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Begin in a close-up of {character} {action} at {setting}.",
      "Camera: withdraw slowly and steadily to a medium-wide view that reveals the surrounding setting. Settle into a held final composition. Avoid zooming or handheld shake.",
      "Lens intent: 35mm perspective with enough depth of field to read the setting as it is revealed.",
      "Lighting: {lighting}. Maintain facial exposure and allow the practical lights in the setting to become visible.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "field-observer",
    version: 1,
    name: "Field observer",
    description: "Follow the subject with a restrained documentary handheld drift and no deliberate moves.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Medium shot of {character} {action} at {setting}.",
      "Camera: restrained documentary handheld drift with small natural adjustments. Keep the face within the composition; do not make a deliberate push, pan or zoom.",
      "Lens intent: 35mm perspective, natural depth of field and gentle motion blur.",
      "Lighting: {lighting}. Use soft contrast and an available-light appearance.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "upward-emphasis",
    version: 1,
    name: "Upward emphasis",
    description: "Tilt gently upward from below eye level to give the subject low-angle emphasis.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Medium shot looking slightly upward at {character} {action} at {setting}.",
      "Camera: begin below eye level and tilt gently upward while keeping the subject centered. Avoid lateral travel, zoom and handheld shake.",
      "Lens intent: 35mm perspective with mild foreground depth and a readable background.",
      "Lighting: {lighting}. Keep soft fill on the face and a restrained rim behind the subject.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "desk-topview",
    version: 1,
    name: "Desk overview",
    description: "Hold a fixed top-down view of the desk while hands work in the frame.",
    requiresCharacter: false,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Top-down view of {setting}; {performer} enter the composition and {action}.",
      "Camera: fixed directly above the desk, looking straight down. Hold the layout with no travel, tilt or zoom.",
      "Lens intent: moderate wide framing, even focus across the work surface and minimal edge distortion.",
      "Lighting: {lighting}. Spread soft light across the surface and avoid strong hand shadows.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "prop-attention",
    version: 1,
    name: "Prop to presenter",
    description: "Start on a close foreground object, then shift focus to the presenter's eyes.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS, "foreground"],
    defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Medium close-up of {character} {action} at {setting}, with {foreground} close to the camera.",
      "Camera: fixed tripod with unchanged framing. Begin focused on the foreground object, then shift focus gently to the character's eyes and hold. The foreground becomes blurred after the shift.",
      "Lens intent: 85mm portrait framing and very shallow depth of field.",
      "Lighting: {lighting}. Give the foreground object a small highlight while keeping the face evenly exposed.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "quarter-arc",
    version: 1,
    name: "Partial circle",
    description: "Make a small slow arc around the subject while the background shifts in parallax.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Medium shot of {character} {action} at {setting}.",
      "Camera: make a small, slow arc around the subject at chest height. Keep the subject centered as the background shifts gently in parallax. Avoid zooming or handheld shake.",
      "Lens intent: 50mm perspective and shallow depth of field, with focus held on the face.",
      "Lighting: {lighting}. Maintain the facial key while the rim and background shift with the viewpoint.",
      "Look: {look}.",
    ].join("\n"),
  },

  // ---- Static & Subtle (DoP Cinema Extensions) ----
  {
    id: "static-wide-tableau",
    version: 1,
    name: "Locked wide tableau",
    description: "Symmetrical architectural master shot holding deep composition across the setting.",
    requiresCharacter: false,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Symmetrical wide master shot at {setting}; {sceneSubject} {action}.",
      "Camera: locked cinema tripod on level horizon. Hold the full architectural composition without panning, tilting or zooming.",
      "Lens intent: 28mm wide cinema prime with deep focus and clean rectilinear lines.",
      "Lighting: {lighting}. Balance practical depth and spatial separation across foreground and background.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "dutch-tension-hold",
    version: 1,
    name: "Dutch angle tension",
    description: "Canted 15-degree static composition creating psychological unease and graphic tension.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Canted medium close-up of {character} {action} at {setting}.",
      "Camera: locked tripod rolled to a deliberate 15-degree Dutch tilt. Hold the canted horizon steady with zero drift.",
      "Lens intent: 35mm cinema prime with crisp eye focus and angled architectural lines behind the subject.",
      "Lighting: {lighting}. Sculpt strong key-to-shadow contrast across the face.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "rack-focus-depth",
    version: 1,
    name: "Depth rack focus",
    description: "Locked frame pulling focus smoothly from blurred spatial foreground onto the subject.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Layered medium composition of {character} {action} at {setting}.",
      "Camera: locked cinema head. Begin with soft out-of-focus foreground elements in the frame, then pull focus smoothly onto {character}'s eyes and hold.",
      "Lens intent: 75mm cinema prime with shallow depth of field and smooth optical focus breathing.",
      "Lighting: {lighting}. Keep the subject cleanly separated from the foreground plane.",
      "Look: {look}.",
    ].join("\n"),
  },

  // ---- Dolly & Track ----
  {
    id: "dolly-push-intense",
    version: 1,
    name: "Dramatic dolly push-in",
    description: "Deliberate dolly track from medium shot into an intimate tight close-up.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Medium shot of {character} {action} at {setting}.",
      "Camera: smooth cinema dolly pushing forward along the lens axis from medium framing into a tight emotional close-up on {character}'s eyes.",
      "Lens intent: 50mm prime, focus tracking continuously on the eyes as background blur deepens.",
      "Lighting: {lighting}. Preserve catchlights and facial contrast throughout the push.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "vertigo-dolly-zoom",
    version: 1,
    name: "Dolly zoom (Zolly)",
    description: "Pull the camera back while zooming in so the subject stays framed as space warps.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 6, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Medium close-up of {character} {action} at {setting}.",
      "Camera: synchronized dolly-out with optical zoom-in (contrazoom). Keep {character} the same size in the center of the frame while the background perspective compresses dramatically.",
      "Lens intent: cinema zoom transitioning smoothly from 28mm wide perspective to 85mm compression.",
      "Lighting: {lighting}. Hold steady exposure on the face as the background compresses.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "lateral-truck-left",
    version: 1,
    name: "Lateral tracking dolly",
    description: "Smooth parallel dolly glide sideways across the scene with rich foreground parallax.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Medium-wide shot of {character} {action} at {setting}.",
      "Camera: smooth lateral dolly trucking steadily from right to left parallel to {character}, letting foreground and background planes glide in clean parallax.",
      "Lens intent: 40mm cinema prime with balanced depth of field.",
      "Lighting: {lighting}. Maintain natural cross-key modeling as the camera glides laterally.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "lead-walk-backward",
    version: 1,
    name: "Steadicam lead backward",
    description: "Glide backward at chest height directly ahead of the subject advancing toward camera.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Medium shot of {character} {action} at {setting}.",
      "Camera: stabilized Steadicam retreating smoothly backward at pace ahead of {character}, maintaining consistent framing distance as the environment passes on both sides.",
      "Lens intent: 35mm cinema prime with crisp subject tracking and gentle peripheral motion.",
      "Lighting: {lighting}. Let overhead and environmental practicals pass naturally across the subject.",
      "Look: {look}.",
    ].join("\n"),
  },

  // ---- Pan, Tilt & Whip ----
  {
    id: "slow-pan-reveal",
    version: 1,
    name: "Slow pan reveal",
    description: "Pan smoothly across the environment before landing on and holding the subject.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Begin framed on the atmospheric details of {setting}, then reveal {character} {action}.",
      "Camera: fluid head tripod panning smoothly from left to right across the space and feathering to a clean stop centered on {character}.",
      "Lens intent: 40mm cinema prime with smooth horizontal motion cadence.",
      "Lighting: {lighting}. Shape motivating light from the environment onto the subject.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "whip-pan-snap",
    version: 1,
    name: "Whip pan arrival",
    description: "Fast kinetic horizontal whip blur snapping sharply onto the subject.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 6, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Dynamic medium close-up of {character} {action} at {setting}.",
      "Camera: open with a rapid horizontal whip-pan motion blur that snaps crisply to a locked, steady composition on {character} within the first beat, then hold.",
      "Lens intent: 35mm prime with natural shutter motion blur during the whip and tack-sharp settle.",
      "Lighting: {lighting}. Keep crisp contrast on the subject upon arrival.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "pedestal-rise",
    version: 1,
    name: "Vertical pedestal rise",
    description: "Pure vertical camera lift rising from waist height to eye-level framing.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Medium shot of {character} {action} at {setting}.",
      "Camera: vertical cinema column rising straight upward from waist level to eye level without tilting, keeping verticals straight.",
      "Lens intent: 50mm cinema prime with shallow depth of field.",
      "Lighting: {lighting}. Even vertical falloff from face to torso.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "tilt-down-establish",
    version: 1,
    name: "Tilt-down establisher",
    description: "Begin tilted up into the architecture or sky of the setting, then tilt down to the subject.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Begin angled upward into the upper architecture of {setting}, tilting down to reveal {character} {action}.",
      "Camera: fluid tripod head tilting smoothly downward from overhead structure to settle at eye level on {character}.",
      "Lens intent: 32mm wide-normal cinema prime holding architectural geometry clean.",
      "Lighting: {lighting}. Transition smoothly from overhead skylight/practicals to balanced facial key.",
      "Look: {look}.",
    ].join("\n"),
  },

  // ---- Arc & Orbit ----
  {
    id: "hero-orbit-180",
    version: 1,
    name: "180° hero orbit",
    description: "Sweeping semicircular dolly orbit wrapping around the subject with dramatic parallax.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Hero medium shot of {character} {action} at {setting}.",
      "Camera: circular dolly track sweeping smoothly around {character} through a wide parallax orbit while keeping the subject locked in the center of the frame.",
      "Lens intent: 40mm cinema prime, shallow depth of field sweeping the background around the subject.",
      "Lighting: {lighting}. Motivated backlight and rim highlights shifting naturally as the camera orbits.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "tight-parallax-drift",
    version: 1,
    name: "Foreground parallax drift",
    description: "Subtle curved lateral drift sliding past soft foreground framing onto the subject.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Intimate medium close-up of {character} {action} at {setting}.",
      "Camera: gentle curved slider drift clearing soft out-of-focus foreground edges to hold a clean composition on {character}.",
      "Lens intent: 65mm portrait prime with creamy foreground and background bokeh.",
      "Lighting: {lighting}. Soft, dimensional key light with subtle edge separation.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "over-shoulder-arc",
    version: 1,
    name: "Over-shoulder reveal arc",
    description: "Arc from behind the subject's shoulder around into a three-quarter front profile.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Begin behind the shoulder of {character} looking into {setting}, as {character} continues {action}.",
      "Camera: smooth Steadicam arc curving around from behind the shoulder into a three-quarter frontal medium close-up.",
      "Lens intent: 50mm cinema prime holding sharp focus as the profile comes into view.",
      "Lighting: {lighting}. Transition from strong rim silhouette into sculpted key light on the face.",
      "Look: {look}.",
    ].join("\n"),
  },

  // ---- Crane, Jib & Aerial ----
  {
    id: "crane-swoop-down",
    version: 1,
    name: "Crane swoop in",
    description: "Descend on a cinema jib from high establishing angle down into an eye-level medium shot.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. High-angle establishing view of {setting} descending to {character} {action}.",
      "Camera: cinema crane jib sweeping smoothly downward and forward from a high overview to settle into a steady eye-level medium shot of {character}.",
      "Lens intent: 35mm cinema prime transitioning from spatial scale to intimate portrait framing.",
      "Lighting: {lighting}. Maintain consistent atmospheric contrast from wide overview to close settle.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "crane-pull-skyward",
    version: 1,
    name: "Crane pull-back finale",
    description: "Begin close on the subject, then rise and pull wide into an expansive closing vista.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 10, resolution: "768P", aspect: "21:9" },
    body: [
      "{duration}s, {aspect}. Begin in a medium close-up of {character} {action} at {setting}.",
      "Camera: cinema crane rising upward and pulling smoothly backward simultaneously, expanding into a grand high-angle wide vista of {setting}.",
      "Lens intent: 32mm cinema prime with deep spatial clarity across the expanding frame.",
      "Lighting: {lighting}. Broad environmental lighting framing the subject within the wider world.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "fpv-glide-through",
    version: 1,
    name: "FPV cinema glide",
    description: "Continuous stabilized aerial glide threading smoothly forward through the space.",
    requiresCharacter: false,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Forward aerial glide through {setting}; {sceneSubject} {action}.",
      "Camera: stabilized cine-FPV rig gliding smoothly forward at eye-to-canopy height with gentle banking, zero prop jitter and continuous forward momentum.",
      "Lens intent: 20mm wide rectilinear cinema lens enhancing forward depth and speed.",
      "Lighting: {lighting}. Volumetric depth cues along the flight path.",
      "Look: {look}.",
    ].join("\n"),
  },

  // ---- Handheld & POV ----
  {
    id: "cinema-verite-close",
    version: 1,
    name: "Intimate cinema verite",
    description: "Close, breathing shoulder-rig handheld portrait with organic human presence.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "9:16" },
    body: [
      "{duration}s, {aspect}. Intimate close-up of {character} {action} at {setting}.",
      "Camera: organic shoulder-mounted cinema handheld with subtle breathing micro-movement, staying locked emotionally on {character}'s expression without erratic shake.",
      "Lens intent: 50mm fast prime, very shallow depth of field holding focus on the eyes.",
      "Lighting: {lighting}. Naturalistic motivated light with soft skin rolloff.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "follow-over-shoulder",
    version: 1,
    name: "Tracking follow behind",
    description: "Follow closely behind the subject moving forward into the setting.",
    requiresCharacter: true,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. Over-the-shoulder medium follow shot of {character} {action} into {setting}.",
      "Camera: damped handheld gimbal following at a steady pace two steps behind {character}, revealing the environment ahead as they move.",
      "Lens intent: 35mm cinema prime balancing subject presence with spatial depth ahead.",
      "Lighting: {lighting}. Strong forward environmental depth and subtle rim on shoulders and hair.",
      "Look: {look}.",
    ].join("\n"),
  },
  {
    id: "first-person-pov",
    version: 1,
    name: "Subjective POV walk",
    description: "First-person camera perspective stepping smoothly forward into the scene.",
    requiresCharacter: false,
    fields: [...BASE_FIELDS],
    defaults: { duration: 8, resolution: "768P", aspect: "16:9" },
    body: [
      "{duration}s, {aspect}. First-person subjective viewpoint moving through {setting} as {sceneSubject} {action}.",
      "Camera: natural eye-level POV walking forward with gentle human cadence and subtle head-turn curiosity.",
      "Lens intent: 24mm human-field cinema lens with natural focus across mid-ground details.",
      "Lighting: {lighting}. Authentic practical and ambient light across the environment.",
      "Look: {look}.",
    ].join("\n"),
  },
];

// ---------------------------------------------------------------- frozen look-snapshot boundary

export type LookReferenceEntry = { id: string };

export type LookSnapshot = {
  characterId: string;
  characterName: string;
  lookRevisionId: string;
  lookName: string;
  locked: true;
  references: LookReferenceEntry[];
  continuityNotes: string;
  visualStyle: string;
};

export type ElementCompileSnapshot = {
  elementId: string;
  elementName: string;
  kind: "location" | "prop" | "style";
  revisionId: string;
  references: LookReferenceEntry[];
  hexPalette: string[];
  continuityNotes: string;
  visualStyle: string | null;
};

// ---------------------------------------------------------------- compile input/output contracts

export type TemplateFieldsInput = {
  action?: string;
  setting?: string;
  lighting?: string;
  look?: string;
  foreground?: string;
};

export type MotionAudioReference = { jobId: string } | { path: string };

export type MotionCompileInput = {
  motionPreset: { id: MotionPresetId; version: number };
  duration: number;
  aspect: AspectRatio;
  resolution: Resolution;
  lookSnapshot: LookSnapshot | null;
  elementSnapshots?: ElementCompileSnapshot[];
  fields: TemplateFieldsInput;
  optics?: DopOpticsDto | null;
  script?: string | null;
  audioReference?: MotionAudioReference | null;
};

export type MotionParams = {
  mode: H3Mode;
  duration: number;
  ratio: AspectRatio;
  resolution: Resolution;
};

export type OrderedMediaEntry = {
  order: number;
  role: "reference_image" | "reference_audio";
  id: string;
};

export type TemplateSnapshot = {
  id: MotionPresetId;
  version: number;
  compilerVersion: string;
};

export type CompiledMotionPrompt = {
  finalPrompt: string;
  mode: H3Mode;
  params: MotionParams;
  orderedMedia: OrderedMediaEntry[];
  templateSnapshot: TemplateSnapshot;
  lookSnapshot: LookSnapshot | null;
  optics?: DopOpticsDto;
  script: string | null;
  warnings: string[];
};

export class MotionPresetError extends Error {
  readonly field?: string;
  constructor(message: string, field?: string) {
    super(message);
    this.field = field;
  }
}

const fail = (msg: string, field?: string): never => {
  throw new MotionPresetError(msg, field);
};

// §6 code-point caps; overlength is rejected, never truncated.
export const FIELD_LIMITS = {
  action: 600,
  setting: 600,
  lighting: 400,
  look: 600,
  foreground: 300,
  characterName: 120,
  continuityNotes: 1000,
  script: 5000,
  finalPrompt: 7000,
} as const;

const FIELD_DEFAULTS = {
  action: "speaking directly to camera",
  setting: "a modern news desk",
  lighting: "soft studio illumination",
} as const;

const LOOK_DEFAULT_WITH_CHARACTER = "preserve the medium, texture and color style of the selected references";
const LOOK_DEFAULT_NO_CHARACTER = "restrained contrast, neutral color";

const RECOMMENDED_REFERENCES = { min: 3, max: 5 };
const MAX_REFERENCE_IMAGES = 9;

// The one canonical dialogue instruction (§7.1). Keep bytes identical to historical h3plan constant.
export const AUDIO_LINE =
  "Dialogue: the on-screen speaker performs the line in reference audio 1 — lip sync, timing and voice timbre follow reference audio 1.";

export function getMotionPreset(id: string, version?: number): MotionPreset {
  const entry = MOTION_PRESETS.find((p) => p.id === id);
  if (!entry) return fail(`Unknown motion preset "${id}".`);
  if (version !== undefined && version !== entry.version)
    return fail(`Motion preset "${id}" version ${version} is not available; the catalog has version ${entry.version}.`);
  return entry;
}

export function normalizeDopOptics(raw: unknown, primaryId?: string): DopOpticsDto | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("optics must be an object.", "optics");
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(["cameraStock", "lens", "aperture", "lightingStyle", "tempo", "secondaryMoveId"]);
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) fail(`Unknown optics field "${k}".`, `optics.${k}`);
  }
  const out: DopOpticsDto = {};
  if (obj.cameraStock !== undefined && obj.cameraStock !== null && obj.cameraStock !== "") {
    const found = DOP_CAMERA_STOCKS.find((x) => x.id === obj.cameraStock);
    if (!found) return fail(`Unknown optics.cameraStock "${String(obj.cameraStock)}".`, "optics.cameraStock");
    out.cameraStock = found.id;
  }
  if (obj.lens !== undefined && obj.lens !== null && obj.lens !== "") {
    const found = DOP_LENSES.find((x) => x.id === obj.lens);
    if (!found) return fail(`Unknown optics.lens "${String(obj.lens)}".`, "optics.lens");
    out.lens = found.id;
  }
  if (obj.aperture !== undefined && obj.aperture !== null && obj.aperture !== "") {
    const found = DOP_APERTURES.find((x) => x.id === obj.aperture);
    if (!found) return fail(`Unknown optics.aperture "${String(obj.aperture)}".`, "optics.aperture");
    out.aperture = found.id;
  }
  if (obj.lightingStyle !== undefined && obj.lightingStyle !== null && obj.lightingStyle !== "") {
    const found = DOP_LIGHTING_STYLES.find((x) => x.id === obj.lightingStyle);
    if (!found) return fail(`Unknown optics.lightingStyle "${String(obj.lightingStyle)}".`, "optics.lightingStyle");
    out.lightingStyle = found.id;
  }
  if (obj.tempo !== undefined && obj.tempo !== null && obj.tempo !== "") {
    const found = DOP_TEMPOS.find((x) => x.id === obj.tempo);
    if (!found) return fail(`Unknown optics.tempo "${String(obj.tempo)}".`, "optics.tempo");
    out.tempo = found.id;
  }
  if (obj.secondaryMoveId !== undefined && obj.secondaryMoveId !== null && obj.secondaryMoveId !== "") {
    if (typeof obj.secondaryMoveId !== "string") return fail("optics.secondaryMoveId must be a string.", "optics.secondaryMoveId");
    const sec = MOTION_PRESETS.find((p) => p.id === obj.secondaryMoveId);
    if (!sec) return fail(`Unknown optics.secondaryMoveId "${obj.secondaryMoveId}".`, "optics.secondaryMoveId");
    if (primaryId && sec.id === primaryId) return fail("optics.secondaryMoveId must differ from the primary motion preset.", "optics.secondaryMoveId");
    out.secondaryMoveId = sec.id;
  }
  return hasActiveOptics(out) ? out : undefined;
}

function compileOpticsBlock(optics: DopOpticsDto): string {
  const directives: string[] = [];
  if (optics.cameraStock) {
    const item = DOP_CAMERA_STOCKS.find((x) => x.id === optics.cameraStock)!;
    directives.push(`Stock: ${item.directive}.`);
  }
  if (optics.lens) {
    const item = DOP_LENSES.find((x) => x.id === optics.lens)!;
    directives.push(`Optics: ${item.directive}.`);
  }
  if (optics.aperture) {
    const item = DOP_APERTURES.find((x) => x.id === optics.aperture)!;
    directives.push(`Aperture: ${item.directive}.`);
  }
  if (optics.lightingStyle) {
    const item = DOP_LIGHTING_STYLES.find((x) => x.id === optics.lightingStyle)!;
    directives.push(`Rig lighting: ${item.directive}.`);
  }
  if (optics.tempo) {
    const item = DOP_TEMPOS.find((x) => x.id === optics.tempo)!;
    directives.push(`Pacing: ${item.directive}.`);
  }
  if (optics.secondaryMoveId) {
    const sec = getMotionPreset(optics.secondaryMoveId);
    directives.push(`Second beat: midway through the shot, transition smoothly into "${sec.name}" (${sec.description.replace(/\.$/, "").toLowerCase()}).`);
  }
  return `Cinematography: ${directives.join(" ")}`;
}

// ---------------------------------------------------------------- normalization

function normalizeNfcLf(value: unknown): string {
  return typeof value === "string" ? value.normalize("NFC").replace(/\r\n?/g, "\n") : "";
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/u;
const CONTROL_CHARS_KEEP_LF = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/u;

const codePoints = (s: string): number => [...s].length;

function normalizeSingleLine(name: string, value: unknown, cap: number): string {
  const n = normalizeNfcLf(value).trim();
  if (CONTROL_CHARS.test(n)) fail(`${name} must be a single line without control characters.`, name);
  if (codePoints(n) > cap) fail(`${name} is over the ${cap} code-point limit.`, name);
  return n;
}

function normalizeMultiline(name: string, value: unknown, cap: number): string {
  const n = normalizeNfcLf(value).trim();
  if (CONTROL_CHARS_KEEP_LF.test(n)) fail(`${name} must not contain control characters.`, name);
  if (codePoints(n) > cap) fail(`${name} is over the ${cap} code-point limit.`, name);
  return n;
}

// ---------------------------------------------------------------- compiler

export function compileMotionPreset(input: MotionCompileInput): CompiledMotionPrompt {
  if (!input || typeof input !== "object") fail("Compile input is required.");
  const version = input.motionPreset?.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
    fail("motion preset version must be a positive integer.", "motionPreset.version");
  const preset = getMotionPreset(String(input.motionPreset?.id ?? ""), version);

  const duration = input.duration;
  if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 4 || duration > 15)
    fail("duration must be a resolved whole number of seconds from 4 to 15.", "duration");

  const aspect = input.aspect;
  if (!ASPECT_RATIOS.includes(aspect)) fail(`aspect must be one of ${ASPECT_RATIOS.join(", ")}.`, "aspect");

  const resolution = input.resolution;
  if (resolution !== "768P" && resolution !== "2K") fail("resolution must be 768P or 2K.", "resolution");

  const normalizedOptics = normalizeDopOptics(input.optics, preset.id);

  // ---- look / character requirements

  const snapshot = input.lookSnapshot ?? null;
  if (preset.requiresCharacter && !snapshot) fail(`${preset.id} requires a locked character look.`, "lookRevisionId");
  if (snapshot) {
    if ((snapshot as { locked?: boolean }).locked !== true) fail("The selected look revision is not locked.", "lookRevisionId");
    const refs = Array.isArray(snapshot.references) ? snapshot.references : [];
    for (const [i, r] of refs.entries()) {
      if (!r || typeof r.id !== "string" || !r.id.trim()) fail(`Look reference entry ${i + 1} has no identity.`, "lookRevisionId");
    }
    if (refs.length < 1) fail("The selected look has no reference images; a locked look needs 1–9.", "lookRevisionId");
    if (refs.length > MAX_REFERENCE_IMAGES) fail(`The selected look has ${refs.length} reference images; at most ${MAX_REFERENCE_IMAGES} are allowed.`, "lookRevisionId");
  }

  const elements = Array.isArray(input.elementSnapshots) ? input.elementSnapshots : [];
  const totalRefImages =
    (snapshot ? snapshot.references.length : 0) + elements.reduce((acc, el) => acc + el.references.length, 0);
  if (totalRefImages > MAX_REFERENCE_IMAGES) {
    fail(
      `Selected character look and @Elements total ${totalRefImages} reference images; at most ${MAX_REFERENCE_IMAGES} are allowed.`,
      "elementRevisionIds",
    );
  }

  const characterName = snapshot ? normalizeSingleLine("characterName", snapshot.characterName, FIELD_LIMITS.characterName) : "";
  if (snapshot && !characterName) fail("characterName is required in a locked look snapshot.", "characterName");
  const continuityNotes = snapshot ? normalizeMultiline("continuityNotes", snapshot.continuityNotes, FIELD_LIMITS.continuityNotes) : "";
  const snapshotStyle = snapshot ? normalizeSingleLine("visualStyle", snapshot.visualStyle, FIELD_LIMITS.look) : "";

  // ---- fields

  const raw = input.fields ?? {};
  const action = normalizeSingleLine("action", raw.action, FIELD_LIMITS.action) || (snapshot ? FIELD_DEFAULTS.action : "unfolds naturally across the frame");
  const setting = normalizeSingleLine("setting", raw.setting, FIELD_LIMITS.setting) || FIELD_DEFAULTS.setting;
  const lighting = normalizeSingleLine("lighting", raw.lighting, FIELD_LIMITS.lighting) || FIELD_DEFAULTS.lighting;

  const wantsForeground = preset.fields.includes("foreground");
  const foreground = normalizeSingleLine("foreground", raw.foreground, FIELD_LIMITS.foreground);
  if (wantsForeground && !foreground) fail("foreground is required for prop-attention.", "foreground");
  if (!wantsForeground && foreground) fail("foreground is only a field of prop-attention.", "foreground");

  const lookField = normalizeSingleLine("look", raw.look, FIELD_LIMITS.look);
  const look = lookField || snapshotStyle || (snapshot ? LOOK_DEFAULT_WITH_CHARACTER : LOOK_DEFAULT_NO_CHARACTER);

  // ---- script / audio pairing

  const audioRef = input.audioReference ?? null;
  if (audioRef) {
    const jobOk = typeof (audioRef as { jobId?: unknown }).jobId === "string" && (audioRef as { jobId: string }).jobId.trim();
    const pathOk = typeof (audioRef as { path?: unknown }).path === "string" && (audioRef as { path: string }).path.trim();
    if (!jobOk && !pathOk) fail("audioReference needs a jobId or a path.", "audioReference");
  }
  const hasAudio = !!audioRef;

  const script = normalizeMultiline("script", input.script, FIELD_LIMITS.script);
  if (hasAudio && !script) fail("script is required when an audio reference is selected.", "script");
  if (!hasAudio && script) fail("script is set without an audio reference; select a voice take or clear the script.", "script");
  if (!snapshot && hasAudio) fail(`A no-character ${preset.id} is text-only; it cannot carry a voice script or audio reference.`, "audioReference");

  // ---- assemble (substitute once; user braces are literal and never re-expanded)

  const performer = snapshot ? `${characterName}'s hands` : "a pair of hands in plain sleeves";
  const sceneSubject = snapshot ? characterName : "the environment";
  const values: Record<string, string> = {
    duration: String(duration),
    aspect,
    character: characterName,
    performer,
    sceneSubject,
    action,
    setting,
    lighting,
    look,
    foreground,
  };
  const body = preset.body.replace(/\{(\w+)\}/g, (whole, token: string) => (Object.hasOwn(values, token) ? values[token] : whole));

  const blocks: string[] = [body];
  if (normalizedOptics) {
    blocks.push(compileOpticsBlock(normalizedOptics));
  }
  if (snapshot) {
    const n = snapshot.references.length;
    const first = n === 1 ? `Image 1 is the reference for ${characterName}.` : `Images 1-${n} are the reference set for ${characterName}.`;
    const lines = [`Continuity: ${first} Preserve the referenced face, hair, wardrobe and body proportions throughout this shot.`];
    if (continuityNotes) lines.push(`Character notes: ${continuityNotes}`);
    blocks.push(lines.join("\n"));
  } else if (preset.id === "desk-topview") {
    blocks.push("Continuity: Keep the desk layout and objects consistent throughout this shot.");
  } else {
    blocks.push("Continuity: Keep the environment geometry, lighting and spatial layout consistent throughout this shot.");
  }
  if (elements.length > 0) {
    let imgCursor = (snapshot ? snapshot.references.length : 0) + 1;
    const elLines: string[] = [];
    for (const el of elements) {
      const start = imgCursor;
      imgCursor += el.references.length;
      const end = imgCursor - 1;
      const kindLabel = el.kind === "location" ? "Location" : el.kind === "prop" ? "Prop" : "Style";
      const parts: string[] = [];
      if (el.references.length === 1) {
        parts.push(`Image ${start} is the reference for ${kindLabel} "${el.elementName}". Preserve its exact geometry, materials and visual identity.`);
      } else if (el.references.length > 1) {
        parts.push(`Images ${start}-${end} are the references for ${kindLabel} "${el.elementName}". Preserve its exact geometry, materials and visual identity.`);
      } else {
        parts.push(`${kindLabel} "${el.elementName}":`);
      }
      if (el.visualStyle) parts.push(`Style directive: ${normalizeSingleLine("elementStyle", el.visualStyle, FIELD_LIMITS.look)}.`);
      if (el.hexPalette.length > 0) parts.push(`Enforce color palette HEX ${el.hexPalette.join(", ")}.`);
      if (el.continuityNotes) parts.push(`Notes: ${normalizeSingleLine("elementNotes", el.continuityNotes.replace(/\s+/g, " "), FIELD_LIMITS.continuityNotes)}`);
      elLines.push(parts.join(" "));
    }
    blocks.push(`World & Elements:\n${elLines.join("\n")}`);
  }
  if (hasAudio) blocks.push([`Line: ${JSON.stringify(script)}`, AUDIO_LINE].join("\n"));

  const finalPrompt = blocks.join("\n\n");
  const total = codePoints(finalPrompt);
  if (total > FIELD_LIMITS.finalPrompt) fail(`Compiled prompt is ${total} code points; H3 allows at most ${FIELD_LIMITS.finalPrompt}.`, "prompt");

  // ---- media roles and guidance

  const orderedMedia: OrderedMediaEntry[] = snapshot ? snapshot.references.map((r, i) => ({ order: i + 1, role: "reference_image", id: r.id })) : [];
  for (const el of elements) {
    for (const ref of el.references) {
      orderedMedia.push({ order: orderedMedia.length + 1, role: "reference_image", id: ref.id });
    }
  }
  if (audioRef) orderedMedia.push({ order: orderedMedia.length + 1, role: "reference_audio", id: "jobId" in audioRef ? audioRef.jobId : audioRef.path });

  const warnings: string[] = [];
  if (snapshot && (snapshot.references.length < RECOMMENDED_REFERENCES.min || snapshot.references.length > RECOMMENDED_REFERENCES.max))
    warnings.push(`Studio guidance: ${snapshot.references.length} reference image${snapshot.references.length === 1 ? "" : "s"}; 3–5 recommended for the selected look.`);

  const hasAnyImageRef = Boolean(snapshot) || elements.some((el) => el.references.length > 0);
  const mode: H3Mode = hasAnyImageRef ? "ref2va" : "t2va";
  return {
    finalPrompt,
    mode,
    params: { mode, duration, ratio: aspect, resolution },
    orderedMedia,
    templateSnapshot: { id: preset.id, version: preset.version, compilerVersion: TEMPLATE_COMPILER_VERSION },
    lookSnapshot: snapshot,
    ...(normalizedOptics ? { optics: normalizedOptics } : {}),
    script: script || null,
    warnings,
  };
}
