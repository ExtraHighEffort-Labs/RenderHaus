export const usd = (n: number | null | undefined, digits?: number) => {
  if (n == null) return "—";
  const d = digits ?? (n !== 0 && Math.abs(n) < 0.01 ? 4 : n !== 0 && Math.abs(n) < 0.1 ? 3 : 2);
  return `$${n.toFixed(d)}`;
};

export const secs = (s: number | null | undefined) => (s == null ? "—" : s < 60 ? `${s < 10 ? s.toFixed(1) : Math.round(s)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`);
export const num = (n: number) => n.toLocaleString("en-US");
export const chars = (s: string) => [...s].length;
export const bytes = (b: number) => (b < 1024 ? `${b} B` : b < 1 << 20 ? `${(b / 1024).toFixed(0)} KB` : `${(b / (1 << 20)).toFixed(1)} MB`);

export function ago(ts: number | null | undefined): string {
  if (!ts) return "";
  const d = (Date.now() - ts) / 1000;
  if (d < 45) return "just now";
  if (d < 3600) return `${Math.round(d / 60)}m ago`;
  if (d < 86400) return `${Math.round(d / 3600)}h ago`;
  if (d < 7 * 86400) return `${Math.round(d / 86400)}d ago`;
  return new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const yest = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yest.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
}

export function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? "Working late" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

/** Plain-language job status. */
export const STATUS: Record<string, { label: string; tone: "live" | "success" | "danger" | "neutral" }> = {
  waiting: { label: "Waiting for voice", tone: "live" },
  queued: { label: "Queued", tone: "live" },
  submitting: { label: "Starting", tone: "live" },
  submitted: { label: "Rendering", tone: "live" },
  processing: { label: "Rendering", tone: "live" },
  downloading: { label: "Finishing", tone: "live" },
  succeeded: { label: "Ready", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  canceled: { label: "Canceled", tone: "neutral" },
};

export const KIND_LABEL: Record<string, string> = {
  h3_generate: "Video",
  h3_recast: "Recast",
  h3_upscale: "2K final",
  el_tts: "Voiceover",
  el_sfx: "Sound effect",
  img_generate: "Keyframe",
  mp_video: "Video",
  mp_lipsync: "Lipsync",
};

export const MODE_LABEL: Record<string, string> = {
  t2va: "Text to video",
  fl2va: "Start & end frame",
  ref2va: "References",
  recast: "Recast",
  upscale: "2K final",
  lipsync: "Lipsync",
};

/** Stable colour for a name (voice avatars, character initials). */
export function hue(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 46%)`;
}
export const initials = (name: string) =>
  name
    .split(/[\s\-–]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("");
