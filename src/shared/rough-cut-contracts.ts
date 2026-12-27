export type TakeTrim = { inS: number; outS: number };

export type RoughCutOptions = {
  missing: "block" | "skip" | "slate";
  aspect: "majority" | "9:16" | "16:9" | "1:1";
  mode: "fit" | "fill";
  size: "source" | "720p";
  slateSeconds: number;
  burnCaptions: boolean;
  /** Bring every segment's sound to one loudness target so slots don't jump in volume. */
  levelAudio: boolean;
  /** Show each slot's frozen source citation on screen for its first seconds. */
  sourceCredits: boolean;
  /** Where the credit sits: in the headroom at the top, or as a lower third. */
  creditPosition: "top" | "bottom";
  /** Use the show package's intro, outro and music bed. */
  intro: boolean;
  outro: boolean;
  music: boolean;
  /** Duck the music bed automatically while speech is active (default true). */
  duckMusic?: boolean;
};
/** `silent`: the kept take has no audible sound (null when the slot has no usable take). */
export type RoughCutPlan = {
  slots: Array<{
    slotId: string;
    position: number;
    jobId: string | null;
    url: string | null;
    reason: string | null;
    silent: boolean | null;
    durationS?: number | null;
    trim?: TakeTrim | null;
  }>;
};
export type RoughCutStatus = { id: string; episodeId: string; state: "rendering" | "complete" | "failed"; error: string | null; videoUrl: string | null; manifestUrl: string | null; captionPositions: number[] };

export type ShowPart = "intro" | "outro" | "music";
export type ShowAsset = {
  part: ShowPart;
  sha256: string;
  name: string;
  /** Set when the part was chosen from a finished take. */
  jobId: string | null;
  kind: "video" | "audio";
  durationS: number;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
  setAt: string;
  url: string | null;
};
export type ShowPackage = Record<ShowPart, ShowAsset | null>;
