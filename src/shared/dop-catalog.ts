// Pure DoP (Director of Photography) camera movement metadata, optical rig options,
// and SVG motion-path vector descriptors shared across core compiler, MCP, and Web UI.

export type DopCategory =
  | "Static & Subtle"
  | "Dolly & Track"
  | "Pan, Tilt & Whip"
  | "Arc & Orbit"
  | "Crane, Jib & Aerial"
  | "Handheld & POV";

export const DOP_CATEGORIES: readonly DopCategory[] = [
  "Static & Subtle",
  "Dolly & Track",
  "Pan, Tilt & Whip",
  "Arc & Orbit",
  "Crane, Jib & Aerial",
  "Handheld & POV",
];

export type DopCameraStockId = "modern-digital" | "35mm-film" | "16mm-grain" | "8mm-vintage" | "dv-camcorder";
export type DopLensId = "clean-spherical" | "anamorphic-flare" | "vintage-halation" | "wide-18mm" | "portrait-85mm";
export type DopApertureId = "f1.4-shallow" | "f4-balanced" | "f11-deep";
export type DopLightingStyleId = "studio-key" | "chiaroscuro-noir" | "neon-practicals" | "golden-hour" | "overcast-daylight";
export type DopTempoId = "measured" | "deliberate" | "dynamic";

export type DopOpticsDto = {
  cameraStock?: DopCameraStockId;
  lens?: DopLensId;
  aperture?: DopApertureId;
  lightingStyle?: DopLightingStyleId;
  tempo?: DopTempoId;
  secondaryMoveId?: string;
};

export type DopOptionSpec<T extends string> = {
  id: T;
  label: string;
  directive: string;
};

export const DOP_CAMERA_STOCKS: readonly DopOptionSpec<DopCameraStockId>[] = [
  { id: "modern-digital", label: "Modern Digital", directive: "large-format digital cinema sensor, clean shadow rolloff and crisp detail" },
  { id: "35mm-film", label: "35mm Film", directive: "35mm motion-picture film stock, organic fine grain and warm highlight rolloff" },
  { id: "16mm-grain", label: "16mm Grain", directive: "Super 16mm film texture, pronounced organic grain and tactile halation" },
  { id: "8mm-vintage", label: "8mm Vintage", directive: "vintage Super 8mm home-cinema stock, warm color cast and subtle gate weave" },
  { id: "dv-camcorder", label: "DV Camcorder", directive: "early-2000s mini-DV camcorder aesthetic, crisp electronic contrast and deep focus" },
];

export const DOP_LENSES: readonly DopOptionSpec<DopLensId>[] = [
  { id: "clean-spherical", label: "Clean Spherical", directive: "modern spherical prime glass with neutral geometry and clean bokeh" },
  { id: "anamorphic-flare", label: "Anamorphic 2x", directive: "2x anamorphic cinema prime with oval bokeh and subtle horizontal streak flares" },
  { id: "vintage-halation", label: "Vintage Coated", directive: "vintage uncoated cinema prime with warm blooming highlights and gentle edge falloff" },
  { id: "wide-18mm", label: "18mm Wide Prime", directive: "rectilinear 18mm wide cinema prime emphasizing spatial depth and foreground scale" },
  { id: "portrait-85mm", label: "85mm Tele Prime", directive: "85mm portrait cinema prime compressing background planes cleanly behind the subject" },
];

export const DOP_APERTURES: readonly DopOptionSpec<DopApertureId>[] = [
  { id: "f1.4-shallow", label: "f/1.4 Shallow", directive: "wide-open T1.4 aperture, razor-thin plane of focus with creamy background separation" },
  { id: "f4-balanced", label: "f/4 Balanced", directive: "balanced T4 stop keeping the subject crisp while environmental context stays legible" },
  { id: "f11-deep", label: "f/11 Deep Focus", directive: "stopped-down T11 deep focus holding foreground, subject and distant architecture sharp" },
];

export const DOP_LIGHTING_STYLES: readonly DopOptionSpec<DopLightingStyleId>[] = [
  { id: "studio-key", label: "Soft Studio Key", directive: "shaped softbox key with controlled negative fill and subtle hair separation" },
  { id: "chiaroscuro-noir", label: "Chiaroscuro / Noir", directive: "high-contrast chiaroscuro key light carving dramatic shadow geometry across the frame" },
  { id: "neon-practicals", label: "Neon Practicals", directive: "motivated practical neon and tungsten sources casting saturated cyan-amber rim reflections" },
  { id: "golden-hour", label: "Golden Hour", directive: "low-angle warm golden-hour sunlight with long directional shadows and backlit rim glow" },
  { id: "overcast-daylight", label: "Overcast Daylight", directive: "diffused overcast skylight wrapping faces evenly with natural low-contrast shadow falloff" },
];

export const DOP_TEMPOS: readonly DopOptionSpec<DopTempoId>[] = [
  { id: "measured", label: "Measured (Slow)", directive: "unhurried, contemplative camera pacing with feather-soft acceleration" },
  { id: "deliberate", label: "Deliberate (Cinema)", directive: "confident narrative pacing timed cleanly to the subject's performance beats" },
  { id: "dynamic", label: "Dynamic (Kinetic)", directive: "energetic, purposeful camera momentum that settles crisply on the final mark" },
];

export type DopUiVisual = {
  category: DopCategory;
  code: string;
  /** 32x24 viewBox SVG path commands illustrating camera motion relative to a center subject dot. */
  svgPaths: string[];
};

export const DOP_PRESET_UI_META: Record<string, DopUiVisual> = {
  // 1. Static & Subtle
  "locked-presenter": { category: "Static & Subtle", code: "LOCK", svgPaths: ["M10 18 L22 18", "M16 18 L16 13"] },
  "prop-attention": { category: "Static & Subtle", code: "RACK", svgPaths: ["M10 19 L16 9", "M13 13 L19 13"] },
  "static-wide-tableau": { category: "Static & Subtle", code: "TABL", svgPaths: ["M5 5 H27 V19 H5 Z"] },
  "dutch-tension-hold": { category: "Static & Subtle", code: "DTCH", svgPaths: ["M6 8 L25 4 L27 17 L8 21 Z"] },
  "rack-focus-depth": { category: "Static & Subtle", code: "DPTH", svgPaths: ["M8 18 L24 6", "M20 6 H24 V10"] },

  // 2. Dolly & Track
  "gentle-approach": { category: "Dolly & Track", code: "PUSH", svgPaths: ["M16 21 L16 10", "M12 14 L16 10 L20 14"] },
  "context-reveal": { category: "Dolly & Track", code: "PULL", svgPaths: ["M16 9 L16 21", "M12 17 L16 21 L20 17"] },
  "dolly-push-intense": { category: "Dolly & Track", code: "DOLY+", svgPaths: ["M16 22 L16 7", "M11 12 L16 7 L21 12"] },
  "vertigo-dolly-zoom": { category: "Dolly & Track", code: "ZOLY", svgPaths: ["M16 10 L16 21", "M7 6 L13 12", "M25 6 L19 12"] },
  "lateral-truck-left": { category: "Dolly & Track", code: "TRKL", svgPaths: ["M25 18 L7 18", "M11 14 L7 18 L11 22"] },
  "lead-walk-backward": { category: "Dolly & Track", code: "LEAD", svgPaths: ["M16 6 L16 20", "M12 16 L16 20 L20 16"] },

  // 3. Pan, Tilt & Whip
  "upward-emphasis": { category: "Pan, Tilt & Whip", code: "TLTU", svgPaths: ["M16 20 Q20 12 16 5", "M12 9 L16 5 L20 9"] },
  "slow-pan-reveal": { category: "Pan, Tilt & Whip", code: "PANR", svgPaths: ["M6 16 Q16 10 26 16", "M22 12 L26 16 L22 20"] },
  "whip-pan-snap": { category: "Pan, Tilt & Whip", code: "WHIP", svgPaths: ["M4 12 L28 12", "M22 8 L28 12 L22 16"] },
  "pedestal-rise": { category: "Pan, Tilt & Whip", code: "PEDU", svgPaths: ["M9 20 L9 6", "M6 9 L9 6 L12 9"] },
  "tilt-down-establish": { category: "Pan, Tilt & Whip", code: "TLTD", svgPaths: ["M16 4 Q20 12 16 20", "M12 16 L16 20 L20 16"] },

  // 4. Arc & Orbit
  "quarter-arc": { category: "Arc & Orbit", code: "ARC45", svgPaths: ["M7 18 A11 11 0 0 0 25 18", "M22 15 L25 18 L21 20"] },
  "hero-orbit-180": { category: "Arc & Orbit", code: "ORB180", svgPaths: ["M5 12 A11 9 0 1 0 27 12", "M24 9 L27 12 L23 14"] },
  "tight-parallax-drift": { category: "Arc & Orbit", code: "PRLX", svgPaths: ["M8 19 Q16 22 24 19", "M21 16 L24 19 L20 21"] },
  "over-shoulder-arc": { category: "Arc & Orbit", code: "OTS", svgPaths: ["M8 20 Q8 9 20 8", "M17 5 L20 8 L17 11"] },

  // 5. Crane, Jib & Aerial
  "desk-topview": { category: "Crane, Jib & Aerial", code: "TOPD", svgPaths: ["M16 4 L16 14", "M10 18 H22"] },
  "crane-swoop-down": { category: "Crane, Jib & Aerial", code: "CRND", svgPaths: ["M6 4 Q10 17 23 17", "M19 14 L23 17 L19 20"] },
  "crane-pull-skyward": { category: "Crane, Jib & Aerial", code: "CRNU", svgPaths: ["M16 18 Q22 12 26 4", "M22 5 L26 4 L27 8"] },
  "fpv-glide-through": { category: "Crane, Jib & Aerial", code: "FPV", svgPaths: ["M4 18 C12 18 14 6 27 6", "M23 3 L27 6 L23 9"] },

  // 6. Handheld & POV
  "field-observer": { category: "Handheld & POV", code: "DOCU", svgPaths: ["M6 15 Q11 12 16 15 T26 15"] },
  "cinema-verite-close": { category: "Handheld & POV", code: "VRTE", svgPaths: ["M8 14 Q12 10 16 14 T24 14"] },
  "follow-over-shoulder": { category: "Handheld & POV", code: "FLW", svgPaths: ["M16 21 L16 12", "M11 19 L11 13", "M21 19 L21 13"] },
  "first-person-pov": { category: "Handheld & POV", code: "POV", svgPaths: ["M6 20 L16 8 L26 20", "M13 12 L16 8 L19 12"] },
};

export function hasActiveOptics(optics?: DopOpticsDto | null): boolean {
  if (!optics) return false;
  return Boolean(
    optics.cameraStock ||
      optics.lens ||
      optics.aperture ||
      optics.lightingStyle ||
      optics.tempo ||
      optics.secondaryMoveId,
  );
}
