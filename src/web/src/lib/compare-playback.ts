/**
 * Pure comparison-playback contract for the Library Compare view (build spec §3.4 / I10).
 *
 * This module deliberately has no React, DOM-global, network or module-level state. The
 * component owns refs, event listeners and its 100 ms sampling timer; this controller owns
 * the shared timeline, per-video clamping, ended-master promotion, drift correction and the
 * single-audible-track rule. Tests drive video-like fakes through the same API.
 */

export const COMPARE_MIN_TAKES = 2;
export const COMPARE_MAX_TAKES = 4;
export const COMPARE_DRIFT_THRESHOLD_MS = 100;

const EPSILON_S = 0.001;

export type CompareTakeMediaKind = "video" | "audio" | "image";
export type CompareTakeVerdict = "kept" | "killed" | "superseded" | null;

/**
 * The explicit integration DTO. `videoUrl` must be a safe same-app media URL (usually
 * `/files/...` from the existing API) or an http(s) URL. `durationS` is the published
 * duration used until the media element reports metadata; the actual media duration wins
 * after `loadedmetadata`.
 */
export type CompareTake = {
  id: string;
  label: string;
  videoUrl: string | null;
  posterUrl?: string | null;
  durationS?: number | null;
  status: string;
  verdict?: CompareTakeVerdict;
  /** Optional; defaults to "video". Audio-only and image takes are never playable here. */
  mediaKind?: CompareTakeMediaKind;
  // Optional display metadata. None of these affect playback.
  preset?: string | null;
  look?: string | null;
  slot?: string | null;
  resolution?: string | null;
  /** Optional display label such as "preset v2 / look r3" (spec §3.4 versions). */
  version?: string | null;
  costLabel?: string | null;
  costUsd?: number | null;
  costBasis?: string | null;
};

export type CompareTakeIssue =
  | "missing-id"
  | "duplicate-id"
  | "missing-label"
  | "too-many-takes"
  | "audio-only"
  | "not-video"
  | "not-succeeded"
  | "missing-video-url"
  | "unsafe-video-url"
  | "invalid-duration";

export type CompareTakeValidation = {
  take: CompareTake;
  index: number;
  playable: boolean;
  code: CompareTakeIssue | null;
  reason: string | null;
};

/** Root-relative same-app paths and http(s) URLs only; rejects empty, `//host`, `javascript:`, etc. */
export function isSafeMediaUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const url = value.trim();
  if (!url) return false;
  // Backslashes/control characters can be normalized into a protocol-relative URL by a browser.
  if (/[\\\u0000-\u001f\u007f]/.test(url)) return false;
  if (url.startsWith("/")) return !url.startsWith("//");
  return /^https?:\/\/[^\s]+$/i.test(url);
}

function positiveDuration(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Actual media duration overrides the provided duration; returns 0 when neither is known. */
export function effectiveDurationS(provided: number | null | undefined, actual: number | null | undefined): number {
  return positiveDuration(actual) ?? positiveDuration(provided) ?? 0;
}

/** `0:04.2`-style timecode used by the shared transport and accessible value text. */
export function formatTimecode(seconds: number): string {
  const safe = typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const tenths = Math.floor(safe * 10 + 1e-6);
  const minutes = Math.floor(tenths / 600);
  const remainder = tenths % 600;
  return `${minutes}:${String(Math.floor(remainder / 10)).padStart(2, "0")}.${remainder % 10}`;
}

function invalid(index: number, take: CompareTake, code: CompareTakeIssue, reason: string): CompareTakeValidation {
  return { take, index, playable: false, code, reason };
}

/**
 * Validates a selection in display order. Duplicate ids, takes past the fourth slot, audio-only
 * or image takes, non-succeeded jobs, missing/unsafe URLs and bad published durations are
 * disabled with a reason. The UI never mounts a decoder for an invalid entry.
 */
export function validateCompareTakes(takes: readonly CompareTake[]): CompareTakeValidation[] {
  const seen = new Set<string>();
  return takes.map((take, index) => {
    if (index >= COMPARE_MAX_TAKES) {
      return invalid(index, take, "too-many-takes", "Only four takes can be compared at once.");
    }
    const id = typeof take.id === "string" ? take.id.trim() : "";
    if (!id) return invalid(index, take, "missing-id", "This take has no id.");
    if (seen.has(id)) return invalid(index, take, "duplicate-id", "Each comparison slot needs a different take.");
    seen.add(id);

    const label = typeof take.label === "string" ? take.label.trim() : "";
    if (!label) return invalid(index, take, "missing-label", "This take has no label.");

    const kind = take.mediaKind ?? "video";
    if (kind === "audio") {
      return invalid(index, take, "audio-only", "Audio-only take — open it in its audio player instead.");
    }
    if (kind !== "video") {
      return invalid(index, take, "not-video", "Only video takes can be compared.");
    }

    const status = typeof take.status === "string" && take.status.trim() ? take.status.trim().slice(0, 32) : "unknown";
    if (status !== "succeeded") {
      return invalid(index, take, "not-succeeded", `Only succeeded video takes can be compared (status: ${status}).`);
    }

    const videoUrl = typeof take.videoUrl === "string" ? take.videoUrl.trim() : "";
    if (!videoUrl) return invalid(index, take, "missing-video-url", "This take has no video output.");
    if (!isSafeMediaUrl(videoUrl)) {
      return invalid(index, take, "unsafe-video-url", "This take's video URL is not a safe media URL.");
    }

    if (take.durationS != null && positiveDuration(take.durationS) == null) {
      return invalid(index, take, "invalid-duration", "This take has an invalid published duration.");
    }

    return { take, index, playable: true, code: null, reason: null };
  });
}

/** Selection-level message shown above the tiles; individual problems stay on their tile. */
export function compareSelectionError(validations: readonly CompareTakeValidation[]): string | null {
  if (validations.length < COMPARE_MIN_TAKES) {
    return `Select at least ${COMPARE_MIN_TAKES} succeeded video takes to compare.`;
  }
  const playable = validations.filter((v) => v.playable).length;
  if (playable < COMPARE_MIN_TAKES) {
    return `Select at least ${COMPARE_MIN_TAKES} playable video takes to compare (${playable} ready).`;
  }
  return null;
}

// ---------------------------------------------------------------- controller

/** The subset of HTMLVideoElement the controller needs; tests use plain fakes. */
export type CompareMediaLike = {
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  readonly ended: boolean;
  muted: boolean;
  play(): Promise<void> | void;
  pause(): void;
};

export type CompareMediaInput = {
  id: string;
  media: CompareMediaLike;
  /** Published duration, used only until the element exposes a finite duration. */
  providedDurationS?: number | null;
};

export type ComparePlaybackIssue = {
  id: string;
  message: string;
  kind: "play" | "seek" | "media";
};

export type ComparePlayResult = {
  ok: boolean;
  errors: ComparePlaybackIssue[];
};

export type CompareResync = {
  id: string;
  driftMs: number;
  fromS: number;
  toS: number;
};

export type ComparePlaybackSnapshot = {
  playing: boolean;
  masterId: string | null;
  /** Shared display time, driven by the current master. */
  timeS: number;
  /** Longest effective duration in the selection. */
  durationS: number;
  audibleId: string | null;
  errors: Record<string, string>;
  endedIds: string[];
};

type Entry = {
  id: string;
  media: CompareMediaLike;
  providedDurationS: number | null;
  ended: boolean;
};

const EMPTY_RESULT: ComparePlayResult = { ok: false, errors: [] };

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function safePause(media: CompareMediaLike): void {
  try {
    media.pause();
  } catch {
    // A detached/closed media element may throw; that must never break the other tiles.
  }
}

function safeMute(media: CompareMediaLike, muted: boolean): void {
  try {
    media.muted = muted;
  } catch {
    // Ignore hostile/closed fakes; the selector state remains authoritative.
  }
}

function playErrorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.name === "NotAllowedError") {
    return "Playback was blocked by the browser. Press play again.";
  }
  return "This video could not start playing.";
}

/**
 * Shared comparison timeline for 1–4 media elements.
 *
 * - never autoplays; `play()` explicitly starts all non-ended tracks;
 * - default all muted; `setAudible(id)` unmutes exactly one known track;
 * - seek clamps per element (a shorter clip stops on its last frame and stays there);
 * - when the master/shortest ends it is promoted out of the master role; remaining tracks
 *   keep playing and all-ended is the only condition that stops shared playback;
 * - `sample()` corrects >100 ms drift against the master and never rejects.
 */
export class ComparePlaybackController {
  private entries: Entry[] = [];
  private byId = new Map<string, Entry>();
  private readonly driftThresholdS: number;
  private playing = false;
  private masterId: string | null = null;
  private displayTimeS = 0;
  private audibleId: string | null = null;
  private errors = new Map<string, ComparePlaybackIssue>();
  private disposed = false;

  constructor(inputs: readonly CompareMediaInput[] = [], options: { driftThresholdMs?: number } = {}) {
    const threshold = options.driftThresholdMs;
    this.driftThresholdS =
      (typeof threshold === "number" && Number.isFinite(threshold) && threshold > 0 ? threshold : COMPARE_DRIFT_THRESHOLD_MS) / 1000;
    this.install(inputs);
  }

  private install(inputs: readonly CompareMediaInput[]): void {
    for (const input of inputs) {
      if (!input || typeof input.id !== "string") continue;
      const id = input.id.trim();
      if (!id || !input.media || this.byId.has(id)) continue;
      const entry: Entry = {
        id,
        media: input.media,
        providedDurationS: positiveDuration(input.providedDurationS),
        ended: false,
      };
      this.entries.push(entry);
      this.byId.set(id, entry);
      safeMute(entry.media, true);
    }
    this.masterId = this.entries[0]?.id ?? null;
  }

  /** Replace the media set and release the old one. Always returns to all-muted, paused, t=0. */
  setEntries(inputs: readonly CompareMediaInput[]): void {
    if (this.disposed) return;
    for (const entry of this.entries) safePause(entry.media);
    this.entries = [];
    this.byId.clear();
    this.errors.clear();
    this.playing = false;
    this.masterId = null;
    this.displayTimeS = 0;
    this.audibleId = null;
    this.install(inputs);
  }

  durationS(): number {
    let longest = 0;
    for (const entry of this.entries) longest = Math.max(longest, this.durationOf(entry));
    return longest;
  }

  snapshot(): ComparePlaybackSnapshot {
    const liveMaster = this.masterId ? this.byId.get(this.masterId) : undefined;
    if (this.playing && liveMaster && !liveMaster.ended) {
      this.displayTimeS = this.durationOf(liveMaster) > 0 ? this.clampFor(liveMaster, liveMaster.media.currentTime) : 0;
    }
    const errors: Record<string, string> = {};
    for (const issue of this.errors.values()) errors[issue.id] = issue.message;
    return {
      playing: this.playing,
      masterId: this.masterId,
      timeS: clamp(this.displayTimeS, 0, this.durationS()),
      durationS: this.durationS(),
      audibleId: this.audibleId,
      errors,
      endedIds: this.entries.filter((entry) => entry.ended).map((entry) => entry.id),
    };
  }

  /**
   * Play every non-ended track from the shared time. If every track has ended, this is a
   * replay: all tracks rewind to 0 first. Playback promise rejections are captured per tile.
   */
  async play(): Promise<ComparePlayResult> {
    if (this.disposed || this.entries.length === 0) return EMPTY_RESULT;
    for (const [id, issue] of [...this.errors]) if (issue.kind === "play") this.errors.delete(id);
    this.applyAudible();

    let active = this.entries.filter((entry) => !entry.ended);
    if (active.length === 0) {
      this.rewindAll();
      active = [...this.entries];
    }

    let master = active.find((entry) => entry.id === this.masterId) ?? active[0];
    if (!master) {
      this.playing = false;
      return this.result();
    }
    if (this.isAtEnd(master)) {
      master.ended = true;
      safePause(master.media);
      active = active.filter((entry) => !entry.ended);
      master = active[0];
      if (!master) {
        this.playing = false;
        this.displayTimeS = this.durationS();
        return this.result();
      }
    }

    this.masterId = master.id;
    const target = this.clampFor(master, master.media.currentTime);
    this.displayTimeS = target;

    // Align every resumable tile to the master's current position. A shorter tile whose
    // duration is already behind that position holds its last frame instead of rewinding.
    for (const entry of active) {
      if (entry.id === master.id) {
        this.setMediaTime(entry, target);
        continue;
      }
      const aligned = this.clampFor(entry, target);
      this.setMediaTime(entry, aligned);
      if (this.durationOf(entry) > 0 && target >= this.durationOf(entry) - EPSILON_S) {
        entry.ended = true;
        safePause(entry.media);
      }
    }

    const toPlay = active.filter((entry) => !entry.ended);
    if (toPlay.length === 0) {
      this.playing = false;
      this.displayTimeS = this.durationS();
      return this.result();
    }

    this.playing = true;
    await Promise.all(toPlay.map((entry) => this.attemptPlay(entry)));

    const healthy = toPlay.filter((entry) => !this.errors.has(entry.id));
    if (healthy.length === 0) {
      this.playing = false;
      return this.result();
    }
    if (!this.masterId || this.errors.has(this.masterId)) {
      this.masterId = healthy[0].id;
      this.displayTimeS = this.clampFor(healthy[0], healthy[0].media.currentTime);
    }
    return this.result();
  }

  pause(): void {
    if (this.disposed) return;
    const master = this.masterId ? this.byId.get(this.masterId) : undefined;
    if (master && !master.ended) {
      this.displayTimeS = this.clampFor(master, master.media.currentTime);
    }
    this.playing = false;
    for (const entry of this.entries) safePause(entry.media);
  }

  /** Seek all tracks; each clamps to its own duration. Resumes shared playback if it was playing. */
  async seek(timeS: number): Promise<void> {
    if (this.disposed || this.entries.length === 0) return;
    const wasPlaying = this.playing;
    const target = clamp(timeS, 0, this.durationS());
    this.displayTimeS = target;

    for (const entry of this.entries) {
      const duration = this.durationOf(entry);
      const clamped = duration > 0 ? clamp(target, 0, duration) : 0;
      this.setMediaTime(entry, clamped);
      if (duration > 0 && target >= duration - EPSILON_S) {
        entry.ended = true;
        safePause(entry.media);
      } else {
        entry.ended = false;
      }
    }

    const previous = this.masterId ? this.byId.get(this.masterId) : undefined;
    const next = (previous && !previous.ended ? previous : undefined) ?? this.entries.find((entry) => !entry.ended) ?? this.entries[0];
    this.masterId = next?.id ?? null;
    this.playing = false;

    if (this.entries.every((entry) => entry.ended)) {
      this.displayTimeS = this.durationS();
      return;
    }
    if (wasPlaying) {
      await this.play();
    } else if (next && !next.ended) {
      this.displayTimeS = target;
    }
  }

  /** Mute every track except one known id. `null` (or an unknown id) returns to all muted. */
  setAudible(id: string | null): void {
    if (this.disposed) return;
    this.audibleId = id && this.byId.has(id) ? id : null;
    this.applyAudible();
  }

  /**
   * Called by the component's interval. Absorbs `ended`, promotes an ended/failed master,
   * clamps shorter tracks and resyncs any non-master track that drifted >100 ms.
   */
  sample(): CompareResync[] {
    const resyncs: CompareResync[] = [];
    if (this.disposed || !this.playing || this.entries.length === 0) return resyncs;

    for (const entry of this.entries) {
      if (!entry.ended && entry.media.ended) {
        this.markEnded(entry);
      }
    }
    this.advanceMaster();
    if (!this.playing) return resyncs;

    let master = this.masterId ? this.byId.get(this.masterId) : undefined;
    if (!master) {
      this.playing = false;
      return resyncs;
    }
    if (this.isAtEnd(master)) {
      this.markEnded(master);
      this.advanceMaster();
      if (!this.playing) return resyncs;
      master = this.masterId ? this.byId.get(this.masterId) : undefined;
      if (!master) {
        this.playing = false;
        return resyncs;
      }
    }

    const target = this.clampFor(master, master.media.currentTime);
    for (const entry of this.entries) {
      if (entry.ended || entry.id === this.masterId || this.errors.has(entry.id)) continue;
      const duration = this.durationOf(entry);
      const expected = duration > 0 ? clamp(target, 0, duration) : 0;
      if (duration > 0 && expected >= duration - EPSILON_S) {
        this.markEnded(entry);
        continue;
      }
      const from = entry.media.currentTime;
      const drift = Math.abs(from - expected);
      if (drift > this.driftThresholdS) {
        this.setMediaTime(entry, expected);
        resyncs.push({ id: entry.id, driftMs: Math.round(drift * 1000), fromS: from, toS: expected });
      }
    }

    this.advanceMaster();
    const liveMaster = this.masterId ? this.byId.get(this.masterId) : undefined;
    if (liveMaster && !liveMaster.ended) this.displayTimeS = this.clampFor(liveMaster, liveMaster.media.currentTime);
    if (this.entries.every((entry) => entry.ended)) {
      this.playing = false;
      this.displayTimeS = this.durationS();
    }
    return resyncs;
  }

  /** Component `ended` listener. Never stops the other tiles; promotes the master if needed. */
  handleEnded(id: string): void {
    if (this.disposed) return;
    const entry = this.byId.get(id);
    if (!entry) return;
    this.markEnded(entry);
    this.advanceMaster();
    const master = this.masterId ? this.byId.get(this.masterId) : undefined;
    if (master && !master.ended) {
      this.displayTimeS = this.clampFor(master, master.media.currentTime);
    }
  }

  /** Component video `error` listener. Pauses only that tile and keeps the rest usable. */
  reportMediaError(id: string, message = "This video could not load."): void {
    if (this.disposed) return;
    const entry = this.byId.get(id);
    if (!entry) return;
    this.errors.set(id, { id, message: message.slice(0, 240), kind: "media" });
    safePause(entry.media);
    this.advanceMaster();
  }

  /** Stops every media element, drops references and makes the controller inert. */
  dispose(): void {
    if (this.disposed) return;
    const entries = this.entries;
    this.disposed = true;
    this.playing = false;
    this.entries = [];
    this.byId.clear();
    this.errors.clear();
    this.masterId = null;
    this.audibleId = null;
    this.displayTimeS = 0;
    for (const entry of entries) safePause(entry.media);
  }

  // ---------------------------------------------------------------- internals

  private durationOf(entry: Entry): number {
    const actual = typeof entry.media.duration === "number" ? entry.media.duration : null;
    return effectiveDurationS(entry.providedDurationS, actual);
  }

  private clampFor(entry: Entry, value: number): number {
    const duration = this.durationOf(entry);
    return duration > 0 ? clamp(value, 0, duration) : 0;
  }

  private isAtEnd(entry: Entry): boolean {
    const duration = this.durationOf(entry);
    return duration > 0 && entry.media.currentTime >= duration - EPSILON_S;
  }

  private setMediaTime(entry: Entry, value: number): void {
    try {
      entry.media.currentTime = Math.max(0, value);
    } catch {
      this.errors.set(entry.id, { id: entry.id, message: "This video could not seek.", kind: "seek" });
    }
  }

  private markEnded(entry: Entry): void {
    entry.ended = true;
    this.setMediaTime(entry, this.durationOf(entry));
    safePause(entry.media);
  }

  private rewindAll(): void {
    for (const entry of this.entries) {
      entry.ended = false;
      this.setMediaTime(entry, 0);
      safePause(entry.media);
    }
    this.masterId = this.entries[0]?.id ?? null;
    this.displayTimeS = 0;
  }

  private attemptPlay(entry: Entry): Promise<void> {
    let result: Promise<void> | void;
    try {
      result = entry.media.play();
    } catch (error) {
      this.errors.set(entry.id, { id: entry.id, message: playErrorMessage(error), kind: "play" });
      return Promise.resolve();
    }
    return Promise.resolve(result).then(
      () => undefined,
      (error: unknown) => {
        this.errors.set(entry.id, { id: entry.id, message: playErrorMessage(error), kind: "play" });
      },
    );
  }

  /** Choose a healthy non-ended master; if none remains, shared playback stops. */
  private advanceMaster(): void {
    const current = this.masterId ? this.byId.get(this.masterId) : undefined;
    if (current && !current.ended && !this.errors.has(current.id)) return;
    const next = this.entries.find((entry) => !entry.ended && !this.errors.has(entry.id));
    if (next) {
      this.masterId = next.id;
      this.displayTimeS = this.clampFor(next, next.media.currentTime);
      return;
    }
    this.playing = false;
    this.displayTimeS = this.durationS();
  }

  private applyAudible(): void {
    for (const entry of this.entries) safeMute(entry.media, this.audibleId === null || entry.id !== this.audibleId);
  }

  private result(): ComparePlayResult {
    return { ok: this.errors.size === 0, errors: [...this.errors.values()].map((issue) => ({ ...issue })) };
  }
}
