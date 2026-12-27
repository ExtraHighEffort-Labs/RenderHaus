import type { CaptionCue, VoiceAlignment } from "../shared/caption-contracts.js";

/** Build word-aligned caption cues from ElevenLabs character timestamps, bounded to [0, duration]. */
export function alignedCaptions(
  alignment: VoiceAlignment,
  duration: number,
  wordTiming = false,
): (CaptionCue & { words?: {start: number; end: number; accent: boolean}[] })[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const { characters, characterStartTimesSeconds, characterEndTimesSeconds } = alignment;
  if (
    !Array.isArray(characters) ||
    characters.length === 0 ||
    characters.length !== characterStartTimesSeconds.length ||
    characters.length !== characterEndTimesSeconds.length
  )
    return [];

  type WordToken = { text: string; start: number; end: number };
  const words: WordToken[] = [];
  let curText = "";
  let curStart = Infinity;
  let curEnd = 0;

  const flushWord = () => {
    if (!curText) return;
    const start = Math.max(0, Math.min(duration, Number.isFinite(curStart) ? curStart : 0));
    const end = Math.max(start + 0.02, Math.min(duration, curEnd > start ? curEnd : start + 0.08));
    for (const part of curText.match(/.{1,42}/gu) ?? [curText]) {
      words.push({ text: part, start, end });
    }
    curText = "";
    curStart = Infinity;
    curEnd = 0;
  };

  // Performance directions are part of the submitted text but are not spoken.
  // Keep the original alignment indexes, including around multi-word tags.
  const tagged = wordTiming ? characters.join("").replace(/\[[^\[\]\r\n]{1,100}\]/gu, tag => " ".repeat(tag.length)) : "";
  let offset = 0;
  for (let i = 0; i < characters.length; i++) {
    const ch = characters[i];
    const s = characterStartTimesSeconds[i];
    const e = characterEndTimesSeconds[i];
    const visible = wordTiming ? tagged.slice(offset, offset + ch.length) : ch;
    offset += ch.length;
    if (/^\s+$/u.test(visible)) {
      flushWord();
      continue;
    }
    curText += visible;
    if (Number.isFinite(s) && s >= 0) curStart = Math.min(curStart, s);
    if (Number.isFinite(e) && e >= 0) curEnd = Math.max(curEnd, e);
  }
  flushWord();
  if (!words.length) return [];

  const fits = (items: string[]) =>
    breakCaptionLines(items.join(" "))
      .split("\n")
      .every((line) => line.length <= 42);

  const groups: WordToken[][] = [];
  let current: WordToken[] = [];
  for (const word of words) {
    if (current.length) {
      const prev = current[current.length - 1];
      const pause = word.start - prev.end;
      const span = word.end - current[0].start;
      const sentenceEnd = /[.!?;:—]["')\]]?$/u.test(prev.text) && prev.end - current[0].start >= 0.9;
      if (
        !fits([...current.map((w) => w.text), word.text]) ||
        span > 6 ||
        (pause >= 0.38 && prev.end - current[0].start >= 0.6) ||
        sentenceEnd
      ) {
        groups.push(current);
        current = [];
      }
    }
    current.push(word);
  }
  if (current.length) groups.push(current);

  const cues: CaptionCue[] = [];
  let floor = 0;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const nextStart = i + 1 < groups.length ? groups[i + 1][0].start : duration;
    const rawStart = Math.max(floor, Math.min(duration - 0.02, g[0].start));
    const minEnd = Math.min(duration, Math.max(rawStart + 0.05, Math.min(Math.max(floor + 0.05, nextStart), rawStart + 0.35)));
    const rawEnd = Math.min(duration, Math.max(minEnd, g[g.length - 1].end));
    const start = Math.round(rawStart * 1000) / 1000;
    const end = Math.round(Math.max(start + 0.02, Math.min(duration, rawEnd)) * 1000) / 1000;
    if (end <= start || start < floor) return [];
    const timings = wordTiming ? { words: g.map(w => ({
      start: Math.max(start, Math.min(end, w.start)), end: Math.max(start, Math.min(end, w.end)), accent: false,
    })) } : {};
    cues.push({ start, end, text: breakCaptionLines(g.map((w) => w.text).join(" ")), ...timings });
    floor = end;
  }
  try {
    validateCues(cues);
    return cues;
  } catch {
    return [];
  }
}

/** Slice and shift caption cues to a trimmed `[inS, outS]` window. */
export function trimCaptionCues(
  cues: CaptionCue[],
  inS: number,
  outS: number,
): CaptionCue[] {
  const span = Math.max(0, outS - inS);
  if (span <= 0) return [];
  const out: CaptionCue[] = [];
  let floor = 0;
  for (const cue of cues) {
    if (cue.end <= inS || cue.start >= outS) continue;
    const start = Math.round(Math.max(floor, cue.start - inS) * 1000) / 1000;
    const end = Math.round(Math.min(span, cue.end - inS) * 1000) / 1000;
    if (end - start >= 0.05) {
      out.push({ start, end, text: cue.text });
      floor = end;
    }
  }
  return out;
}

/** Estimate timing without inventing speech outside the measured audio. */
export function estimateCaptions(
  script: string,
  duration: number,
): CaptionCue[] {
  if (!Number.isFinite(duration) || duration <= 0)
    throw new Error("A measured voice duration is required.");
  const words = script
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .flatMap((word) => word.match(/.{1,42}/gu) ?? []);
  if (!words.length) return [];
  const chunks: string[][] = [];
  let current: string[] = [];
  const fits = (items: string[]) =>
    breakCaptionLines(items.join(" "))
      .split("\n")
      .every((line) => line.length <= 42);
  for (const word of words) {
    if (current.length && !fits([...current, word])) {
      chunks.push(current);
      current = [];
    }
    current.push(word);
  }
  if (current.length) chunks.push(current);
  // Split at a word boundary when a long recording would otherwise exceed six seconds.
  while (chunks.length < Math.ceil(duration / 6)) {
    let index = -1;
    for (let i = 0; i < chunks.length; i++) {
      if (
        chunks[i].length > 1 &&
        (index < 0 ||
          chunks[i].join(" ").length > chunks[index].join(" ").length)
      )
        index = i;
    }
    if (index < 0) break;
    const words = chunks[index];
    const halfway = words.join(" ").length / 2;
    let split = 1;
    while (
      split < words.length - 1 &&
      words.slice(0, split).join(" ").length < halfway
    )
      split++;
    chunks.splice(index, 1, words.slice(0, split), words.slice(split));
  }
  // Merge brief cues where their text still fits. Some speech is too dense to meet
  // all visual and timing bounds; report that rather than silently exceed them.
  while (chunks.length > Math.floor(duration / 0.8)) {
    const index = chunks.findIndex(
      (c, i) => i + 1 < chunks.length && fits([...c, ...chunks[i + 1]]),
    );
    if (index < 0)
      throw new Error(
        "The script is too long for readable captions at this audio duration.",
      );
    chunks.splice(index, 2, [...chunks[index], ...chunks[index + 1]]);
  }
  const cueDuration = Math.min(6, duration / chunks.length);
  if (cueDuration < 0.8)
    throw new Error("The audio is too short for readable captions.");
  // If there are too few words to fill a long recording, leave a gap before the
  // final cue instead of fabricating repetitions or making a cue overlong.
  const gap = Math.max(0, duration - cueDuration * chunks.length);
  return chunks.map((chunk, i) => {
    const start = i * cueDuration + (i === chunks.length - 1 ? gap : 0);
    const end = i === chunks.length - 1 ? duration : (i + 1) * cueDuration;
    return { start, end, text: breakCaptionLines(chunk.join(" ")) };
  });
}

export function breakCaptionLines(text: string): string {
  const words = text.replace(/\s+/gu, " ").trim().split(" ").filter(Boolean);
  if (!words.length) return "";
  const all = words.join(" ");
  if (all.length <= 42) return all;
  let best = 1,
    score = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" ").length,
      b = words.slice(i).join(" ").length;
    const next =
      Math.abs(a - b) + Math.max(0, a - 42) * 4 + Math.max(0, b - 42) * 4;
    if (next < score) {
      score = next;
      best = i;
    }
  }
  return `${words.slice(0, best).join(" ")}\n${words.slice(best).join(" ")}`;
}

export function validateCues(cues: unknown): asserts cues is CaptionCue[] {
  if (!Array.isArray(cues) || cues.length > 1000)
    throw new Error("Invalid caption list.");
  let previous = 0;
  for (const cue of cues) {
    if (
      !cue ||
      typeof cue.start !== "number" ||
      typeof cue.end !== "number" ||
      !Number.isFinite(cue.start) ||
      !Number.isFinite(cue.end) ||
      cue.start < previous ||
      cue.end <= cue.start ||
      cue.end > 86400 ||
      typeof cue.text !== "string" ||
      !cue.text.trim() ||
      cue.text.length > 1000
    )
      throw new Error(
        "Captions need ordered, non-overlapping times and nonempty text.",
      );
    previous = cue.end;
  }
}
function timestamp(seconds: number, vtt: boolean): string {
  const ms = Math.round(seconds * 1000),
    h = Math.floor(ms / 3600000),
    m = Math.floor(ms / 60000) % 60,
    s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${vtt ? "." : ","}${String(ms % 1000).padStart(3, "0")}`;
}
export function formatCaptions(
  cues: CaptionCue[],
  format: "srt" | "vtt",
): string {
  validateCues(cues);
  return (
    (format === "vtt" ? "WEBVTT\n\n" : "") +
    cues
      .map(
        (cue, i) =>
          `${format === "srt" ? `${i + 1}\n` : ""}${timestamp(cue.start, format === "vtt")} --> ${timestamp(cue.end, format === "vtt")}\n${cue.text
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/\r/g, "")
            .replace(/\n{2,}/g, "\n")}\n`,
      )
      .join("\n")
  );
}
