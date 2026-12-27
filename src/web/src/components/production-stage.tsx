import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Circle, Pause, Play, Square } from "lucide-react";
import { duration, formats, soundCues, type Format, type Mark, type Media, type Production } from "../../../shared/production";
import { locate, paintFrame, type Visual } from "../../../shared/stage";
import { resolveScene } from "../../../shared/production";
import { MotionPreview, registerTypeface } from "./motion-preview";

export function ScreenRecorder({ complete, error, disabled, recording }: {
  complete: (file: File, moves: Mark[]) => void; error: (reason: string) => void; disabled: boolean;
  recording: (active: boolean) => void;
}) {
  const active = useRef<MediaRecorder | null>(null);
  const [state, setState] = useState<"idle" | "choosing" | "recording">("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.stream.getTracks().forEach(t => t.stop());
      active.current = null;
    };
  }, []);
  const supported = !!navigator.mediaDevices?.getDisplayMedia && typeof MediaRecorder !== "undefined";
  async function start() {
    setState("choosing");
    recording(true);
    let stream: MediaStream | undefined;
    try {
      // Captured Mouse Events are optional. Never try to read clicks or keystrokes
      // from another window. Other browsers retain the pointer in the footage.
      const Controller = (window as unknown as { CaptureController?: new () => EventTarget }).CaptureController;
      const controller = Controller ? new Controller() : null;
      const trackCursor = controller && "oncapturedmousechange" in controller;
      const constraints = { video: { frameRate: 30, ...(trackCursor ? { cursor: "never" } : {}) }, audio: true,
        ...(trackCursor ? { controller } : {}) };
      stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      if (!mounted.current) { stream.getTracks().forEach(t => t.stop()); return; }
      const mimeType = ["video/webm;codecs=vp9,opus", "video/webm", "video/mp4"].find(t => MediaRecorder.isTypeSupported(t));
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 });
      const moves: Mark[] = [];
      const origin = performance.now();
      if (trackCursor) controller.addEventListener("capturedmousechange", event => {
        const { width, height } = recorder.stream.getVideoTracks()[0].getSettings();
        const { surfaceX, surfaceY } = event as Event & { surfaceX: number; surfaceY: number };
        const at = (performance.now() - origin) / 1000;
        if (!width || !height || !(surfaceX >= 0 && surfaceX <= width && surfaceY >= 0 && surfaceY <= height)
          || at - (moves.at(-1)?.at ?? -1) < 0.1) return;
        moves.push({ kind: "move", at, x: surfaceX / width, y: surfaceY / height, label: "" });
      });
      const chunks: Blob[] = [];
      let bytes = 0, failed = false;
      const stop = () => { if (recorder.state !== "inactive") recorder.stop(); };
      const timer = window.setTimeout(stop, 120_000);
      recorder.stream.getVideoTracks()[0].onended = stop;
      recorder.ondataavailable = e => {
        bytes += e.data.size;
        if (bytes > 195 * 1024 * 1024) stop();
        chunks.push(e.data);
      };
      recorder.onerror = () => { failed = true; stop(); };
      recorder.onstop = () => {
        window.clearTimeout(timer);
        recorder.stream.getTracks().forEach(t => t.stop());
        active.current = null;
        if (!mounted.current) return;
        setState("idle");
        recording(false);
        if (failed || !bytes) { error("Recording failed. Choose another window or import a clip."); return; }
        const ext = recorder.mimeType.includes("mp4") ? "mp4" : "webm";
        complete(new File(chunks, "Recording-" + Date.now() + "." + ext, { type: recorder.mimeType }), moves);
      };
      recorder.start(1000);
      active.current = recorder;
      setState("recording");
    } catch (e) {
      stream?.getTracks().forEach(t => t.stop());
      setState("idle");
      recording(false);
      error((e as Error).message);
    }
  }
  if (!supported) return <small>Screen recording needs a supported browser on HTTPS or localhost. You can import a clip here.</small>;
  if (state === "recording") return <button type="button" className="btn danger" onClick={() => {
    if (active.current?.state === "recording") active.current.stop();
  }}><Square />Stop recording</button>;
  return <button type="button" className="btn" disabled={disabled || state === "choosing"} onClick={start}><Circle color="var(--signal-coral)" />Record screen</button>;
}

type Props = {
  project: Production; media: Media[]; format: Format; time: number; seek: (t: number) => void;
  playing: boolean; play: (value: boolean) => void; point: (x: number, y: number) => void;
  cover: (x: number, y: number, w: number, h: number) => void;
};
export function ProductionStage({ project: p, media, format, time, seek, playing, play, point, cover }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [scratch] = useState(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 48;
    return c.getContext("2d")!;
  });
  const [ready, refresh] = useState(0);
  const [problem, setProblem] = useState("");
  const sources = useRef(new Map<string, HTMLImageElement | HTMLVideoElement>());
  const rect = useRef<ReturnType<typeof paintFrame>>(undefined);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [outline, setOutline] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const { width, height } = formats[format], length = duration(p);
  const { index, at } = locate(p, time), scene = resolveScene(p.scenes[index],format);
  const comp=scene.variants[format]?.composition;
  const [mixing,setMixing]=useState(false);
  const mixCache=useRef<{key:string;blob:Blob}|null>(null);
  const timeRef = useRef(time);
  timeRef.current = time;
  const lookup = (id: string | null) => media.find(m => m.id === id);
  function sourcePoint(e: PointerEvent<HTMLCanvasElement>) {
    const r = rect.current;
    if (!r || playing || !e.isPrimary) return null;
    const b = e.currentTarget.getBoundingClientRect();
    return { x: ((e.clientX - b.left) * width / b.width - r.x) / r.w,
      y: ((e.clientY - b.top) * height / b.height - r.y) / r.h };
  }
  function selection(e: PointerEvent<HTMLCanvasElement>) {
    const from = drag.current, to = sourcePoint(e);
    if (!from || !to) return null;
    const x = Math.max(0, Math.min(1, to.x)), y = Math.max(0, Math.min(1, to.y));
    return { x: Math.min(x, from.x), y: Math.min(y, from.y), w: Math.abs(x - from.x), h: Math.abs(y - from.y) };
  }

  useEffect(() => {
    const current = sources.current;
    setProblem("");
    const update = () => refresh(i => i + 1);
    if(comp)return;
    if(p.kit.font.startsWith("rh"))void registerTypeface(p.kit.font).then(update).catch(()=>setProblem("Could not load the selected font."));
    document.fonts.ready.then(update);
    for (const [role, id] of Object.entries({ source: scene.source, logo: p.kit.logo, mascot: scene.mascot && p.kit.mascot })) {
      if (!id) continue;
      const asset = lookup(id);
      if (!asset) { setProblem("Source unavailable. Import a replacement."); continue; }
      const el = asset.kind === "video" ? document.createElement("video") : new Image();
      el.onerror = () => setProblem("This source could not be previewed. Check the file or its browser codec.");
      if (el instanceof HTMLVideoElement) { el.playsInline = true; el.onloadeddata = update; el.onseeked = update; }
      else el.onload = update;
      current.set(role, el);
      el.src = asset.url;
    }
    return () => {
      for (const el of current.values()) {
        el.onerror = null;
        if (el instanceof HTMLVideoElement) { el.pause(); el.onseeked = el.onloadeddata = null; el.removeAttribute("src"); el.load(); }
        else el.onload = null;
      }
      current.clear();
    };
  }, [scene.source, scene.mascot, p.kit.logo, p.kit.mascot, p.kit.font, media,comp]);

  useEffect(() => {
    if(comp){rect.current=undefined;return;}
    const visual = (role: "source" | "mascot" | "logo"): Visual | undefined => {
      const el = sources.current.get(role);
      if (!el) return;
      if (el instanceof HTMLVideoElement) {
        if (el.readyState < 2) return;
        el.loop = role === "mascot";
        el.muted = el.loop || !!p.mix;
        const desired = el.loop ? at % el.duration : Math.min(scene.trim + at, Math.max(0, el.duration - 0.04));
        if (Math.abs(el.currentTime - desired) > (playing ? 0.18 : 0.02) && !el.seeking) el.currentTime = desired;
        el.volume = Math.min(1, p.sourceGain);
        if (playing && el.paused && !el.ended) void el.play().catch(() => {});
        else if (!playing && !el.paused) el.pause();
        return { image: el, width: el.videoWidth, height: el.videoHeight };
      }
      if (el.naturalWidth) return { image: el, width: el.naturalWidth, height: el.naturalHeight };
    };
    rect.current = paintFrame(canvas.current!.getContext("2d")!, p, index, at, format, {
      mosaic: scratch, source: visual("source"), logo: visual("logo"), mascot: visual("mascot"),
    });
    if (outline && rect.current) {
      const r = rect.current, g = canvas.current!.getContext("2d")!;
      g.fillStyle = "#11131ded";
      g.fillRect(r.x + outline.x * r.w, r.y + outline.y * r.h, outline.w * r.w, outline.h * r.h);
    }
  }, [p, format, time, playing, ready, index, scratch, at, scene, media, outline]);

  useEffect(() => {
    if (!playing) {setMixing(false);return;}
    const initial = timeRef.current, start = performance.now();
    if(p.mix){
      const controller=new AbortController();
      const player = new Audio();
      let url="", handle=0;
      const key=JSON.stringify([p.mix,p.voiceGain,p.effectGain,p.bedGain,length]);
      const tick=()=>{
        seek(Math.min(length,player.currentTime));
        if(player.ended || player.currentTime>=length)play(false);
        else handle=requestAnimationFrame(tick);
      };
      const prepare=async()=>{
        setMixing(true);
        if(mixCache.current?.key!==key){
          const r=await fetch("/api/productions/mix-preview",{method:"POST",headers:{"Content-Type":"application/json","X-H3-Studio":"1"},body:JSON.stringify(p),signal:controller.signal});
          if(!r.ok)throw new Error("Cannot preview this mix. Check source media and clip timing.");
          mixCache.current={key,blob:await r.blob()};
        }
        if(controller.signal.aborted)return;
        player.src=url=URL.createObjectURL(mixCache.current.blob);
        player.currentTime=initial;
        await player.play();
        if(!controller.signal.aborted){setMixing(false);handle=requestAnimationFrame(tick);}
      };
      void prepare().catch(e=>{if(!controller.signal.aborted){setProblem(e.message);play(false);}});
      return ()=>{controller.abort();cancelAnimationFrame(handle);player.pause();if(url)URL.revokeObjectURL(url);};
    }
    const sounds: HTMLAudioElement[] = [], timers: number[] = [];
    function sound(id: string | null, when: number, gain: number, loop = false, end = length) {
      const asset = lookup(id);
      if (!gain || !asset || initial >= end || (!loop && initial >= when + (asset.duration ?? 0))) return;
      const audio = new Audio(asset.url);
      sounds.push(audio);
      audio.loop = loop; audio.volume = Math.min(1, gain);
      const begin = () => {
        audio.currentTime = Math.max(0, initial - when) % (asset!.duration || length);
        void audio.play().catch(() => {});
      };
      if (when <= initial) begin();
      else timers.push(window.setTimeout(begin, (when - initial) * 1000));
      timers.push(window.setTimeout(() => audio.pause(), (end - initial) * 1000));
    }
    sound(p.narration, 0, p.voiceGain); sound(p.bed, 0, p.bedGain, true);
    let offset = 0;
    for (const s of p.scenes) {
      for (const fx of soundCues(s, p.kit, p.autoSound)) sound(fx.asset, offset + fx.at, fx.gain * p.effectGain, false, offset + s.duration);
      offset += s.duration;
    }
    let handle = 0;
    const tick = () => {
      const next = initial + (performance.now() - start) / 1000;
      seek(Math.min(next, length));
      if (next >= length) play(false);
      else handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(handle);
      timers.forEach(t => clearTimeout(t));
      sounds.forEach(el => { el.pause(); el.removeAttribute("src"); });
    };
  }, [playing, p, length, media, play, seek]);

  return <div className="ps-stage">
    <div className="ps-matte">
      {comp?<MotionPreview p={p} c={comp} media={media} format={format} time={time} at={at}/>:
      <canvas ref={canvas} width={width} height={height} aria-label={"Preview of " + (scene.title || "scene " + (index + 1))}
        onPointerDown={e => {
          const start = sourcePoint(e);
          if (!start || e.button !== 0 || start.x < 0 || start.y < 0 || start.x > 1 || start.y > 1) return;
          drag.current = start;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => { if (drag.current) setOutline(selection(e)); }}
        onPointerCancel={() => { drag.current = null; setOutline(null); }}
        onPointerUp={e => {
          const box = selection(e), start = drag.current;
          drag.current = null;
          setOutline(null);
          if (!start || !box) return;
          if (box.w >= 0.005 && box.h >= 0.005) cover(box.x, box.y, box.w, box.h);
          else point(start.x, start.y);
        }}>{scene.title} {scene.subtitle}</canvas>}
    </div>
    {mixing && <small role="status">Preparing audio preview…</small>}
    {problem && <p role="alert">{problem}</p>}
    <div className="ps-transport">
      <button type="button" className="btn" aria-label={playing ? "Pause" : "Play cut"} onClick={() => {
        if (time >= length) seek(0);
        play(!playing);
      }}>{playing ? <Pause /> : <Play />}</button>
      <input aria-label="Playhead in seconds" type="range" min={0} max={length} step={1/(p.fps??30)} value={Math.min(length, time)}
        onChange={e => { play(false); seek(Number(e.target.value)); }} />
      <output>{time.toFixed(2)} / {length.toFixed(1)} s</output>
    </div>
  </div>;
}
