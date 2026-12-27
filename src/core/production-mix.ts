import path from "node:path";
import { ffmpeg } from "./media.js";
import { renderAudioTimeline } from "./audio-timeline.js";
import type { AssetSnapshot } from "./asset-store.js";
import { duration, soundCues, resolveScene, type Format, type Production } from "../shared/production.js";

type Clip = { file: string; at: number; trim: number; seconds: number; volume: number; loop?: boolean };

// Bound command length and decoder count even on timelines with many repeated clicks.
async function mixGroup(clips: Clip[], file: string, length: number) {
  const args = ["-filter_complex_threads", "2", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=" + length];
  const graph: string[] = [];
  clips.forEach((c, i) => {
    if (c.loop) args.push("-stream_loop", "-1");
    args.push("-ss", String(c.trim), "-t", String(c.seconds), "-threads", "1", "-i", c.file);
    graph.push("[" + (i + 1) + ":a]aresample=48000,asetpts=PTS-STARTPTS,volume=" + c.volume +
      ",adelay=" + Math.round(c.at * 1000) + ":all=1[c" + i + "]");
  });
  graph.push("[0:a]" + clips.map((_, i) => "[c" + i + "]").join("") +
    "amix=inputs=" + (1 + clips.length) + ":duration=first:normalize=0[out]");
  await ffmpeg([...args, "-filter_complex", graph.join(";"), "-map", "[out]", "-ac", "2", "-c:a", "pcm_f32le", file], "render");
}

export async function renderMix(p: Production, media: Map<string, AssetSnapshot>, dir: string, format:Format = "youtube") {
  if (p.mix) return renderAudioTimeline(p,media,dir);
  const length = duration(p);
  const tracks: Clip[] = [];
  if (p.bed && p.bedGain) tracks.push({ file: media.get(p.bed)!.path, at: 0, trim: 0, seconds: length, volume: p.bedGain, loop: true });
  let at = 0;
  for (const base of p.scenes) {
    const scene=resolveScene(base,format);
    const src = scene.source && media.get(scene.source);
    if (src && src.probe.hasAudio && p.sourceGain)
      tracks.push({ file: src.path, at, trim: scene.trim, seconds: scene.duration, volume: p.sourceGain });
    for (const fx of soundCues(scene, p.kit, p.autoSound)) {
      if (fx.gain * p.effectGain) tracks.push({ file: media.get(fx.asset)!.path, at: at + fx.at, trim: 0,
        seconds: scene.duration - fx.at, volume: fx.gain * p.effectGain });
    }
    at += scene.duration;
  }
  if (tracks.length > 256) throw new Error("Reduce the number of active sound cues to 256 or fewer.");
  let mixed = "";
  let group = 0;
  do {
    const clips = tracks.splice(0, 12);
    if (mixed) clips.unshift({ file: mixed, at: 0, trim: 0, seconds: length, volume: 1 });
    const next = path.join(dir, "bus" + (group++ % 2) + ".wav");
    await mixGroup(clips, next, length);
    mixed = next;
  } while (tracks.length);

  const output = path.join(dir, "mix.m4a");
  const hasVoice = p.narration && p.voiceGain > 0;
  const duck = hasVoice
    ? "[1:a]aresample=48000,volume=" + p.voiceGain + ",apad,atrim=duration=" + length + ",asplit=2[side][voice];" +
      "[0:a][side]sidechaincompress=threshold=0.045:ratio=6:attack=15:release=340[duck];" +
      "[duck][voice]amix=inputs=2:duration=first:normalize=0,"
    : "[0:a]";
  await ffmpeg(["-i", mixed, ...(hasVoice ? ["-i", media.get(p.narration!)!.path] : []),
    "-filter_complex", duck + "alimiter=limit=0.94:level=false:latency=true[out]", "-map", "[out]",
    "-t", String(length), "-c:a", "aac", "-b:a", "192k", output], "render");
  return output;
}
