export type CaptionCue = { start: number; end: number; text: string };
export type VoiceAlignment = {
  characters: string[];
  characterStartTimesSeconds: number[];
  characterEndTimesSeconds: number[];
};
export type CaptionSet = {
  slotId: string;
  jobId: string;
  source: "aligned" | "estimated" | "edited";
  cues: CaptionCue[];
  warning: string | null;
};
