import type { CaptionCue } from "../../../shared/caption-contracts";

const round = (n: number) => Math.round(n * 100) / 100;

export function validateCaptionCues(cues: CaptionCue[], duration: number | null): string | null {
  if (cues.length > 1000) return "There can be at most 1,000 cues.";
  let previous = 0;
  for (const [i, cue] of cues.entries()) {
    const prefix = `Cue ${i + 1}:`;
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end)) return `${prefix} enter valid times.`;
    if (cue.start < previous) return `${prefix} start must follow the previous cue without overlap.`;
    if (cue.end <= cue.start) return `${prefix} end must be after start.`;
    if (cue.end > 86400 || (duration != null && cue.end > duration + 0.000001)) return `${prefix} end must be within the take duration.`;
    if (!cue.text.trim()) return `${prefix} enter caption text.`;
    if (cue.text.length > 1000) return `${prefix} text must be at most 1,000 characters.`;
    previous = cue.end;
  }
  return null;
}

export function splitCue(cues: CaptionCue[], index: number, cursor?: number): CaptionCue[] {
  const cue = cues[index];
  if (!cue) return cues;
  const midpoint = Math.round(cue.text.length / 2);
  const split = cursor != null && cursor > 0 && cursor < cue.text.length ? cursor : midpoint;
  const left = cue.text.slice(0, split).trim();
  const right = cue.text.slice(split).trim();
  const time = round((cue.start + cue.end) / 2);
  if (!left || !right || time <= cue.start || time >= cue.end) return cues;
  return [...cues.slice(0, index), { ...cue, end: time, text: left }, { ...cue, start: time, text: right }, ...cues.slice(index + 1)];
}
export function mergeCue(cues: CaptionCue[], index: number): CaptionCue[] {
  const a = cues[index], b = cues[index + 1];
  return a && b ? [...cues.slice(0, index), { start: a.start, end: b.end, text: `${a.text.trim()} ${b.text.trim()}` }, ...cues.slice(index + 2)] : cues;
}
export function nudgeCue(cues: CaptionCue[], index: number, edge: "start" | "end", delta: number): CaptionCue[] {
  return cues.map((cue, i) => i === index ? { ...cue, [edge]: round(cue[edge] + delta) } : cue);
}
export function addCue(cues: CaptionCue[], index: number, duration: number | null): CaptionCue[] {
  const start = index < 0 ? 0 : cues[index].end;
  const limit = cues[index + 1]?.start ?? duration ?? start + 1;
  const end = Math.min(start + 1, limit);
  return [...cues.slice(0, index + 1), { start, end: round(end), text: "" }, ...cues.slice(index + 1)];
}
export function deleteCue(cues: CaptionCue[], index: number): CaptionCue[] {
  return cues.filter((_, i) => i !== index);
}
