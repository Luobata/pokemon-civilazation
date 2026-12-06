import { clamp01, ease, lerp } from "./easing.ts";
import type { EaseName } from "./easing.ts";

/** Frame gaps longer than this (ms) count as one frame step for paced tracks. */
export const MAX_FRAME_GAP_MS = 100;

export interface TrackCue {
  /** Elapsed time (ms) from track start when `run` fires. */
  at: number;
  run(): void;
}

export interface Track<TContext, TFrame> {
  /** Stable identity; adding a track with an existing key replaces it. */
  key: string;
  /** Duration in milliseconds (`Infinity` for non-blocking ambient loops). */
  duration: number;
  /** When `false`, the track plays alongside input and does not make `busy` true. Default `true`. */
  blocking?: boolean;
  /** When `true`, large clock stalls pause this track instead of skipping over its frames. */
  paced?: boolean;
  /** One-off callbacks sorted by ascending `at` (ms). Due cues fire on finish, never on `clear()`. */
  cues?: readonly TrackCue[];
  /** Writes this track's visual contribution at `elapsed` ms into `frame`. */
  sample(elapsed: number, context: TContext, frame: TFrame): void;
  /** Called once when the track ends naturally (never called on `clear()`). */
  onFinish?(): void;
}

export interface TimelineOptions {
  /** Gaps larger than this (ms) are clamped for paced tracks. Default `100`. */
  maxFrameGapMs?: number;
  /** Effective frame step (ms) applied when a paced track absorbs a stall. Default `1000 / 60`. */
  pacedStepMs?: number;
}

interface RunningTrack<TContext, TFrame> {
  track: Track<TContext, TFrame>;
  started: number;
  cued: number;
}

function runDueCues<TContext, TFrame>(
  item: RunningTrack<TContext, TFrame>,
  elapsed: number,
): void {
  const cues = item.track.cues;
  while (cues && item.cued < cues.length) {
    const next = cues[item.cued];
    if (!next || next.at > elapsed) break;
    item.cued++;
    next.run();
  }
}

/**
 * Deterministic multi-track presentation timeline (no DOM, no wall-clock reads).
 * Callers supply explicit timestamps (`now` in ms) and a frame factory.
 */
export class Timeline<TContext, TFrame> {
  private running: Array<RunningTrack<TContext, TFrame>> = [];
  private lastNow: number | null = null;
  private readonly maxFrameGapMs: number;
  private readonly pacedStepMs: number;

  constructor(options: TimelineOptions = {}) {
    this.maxFrameGapMs = options.maxFrameGapMs ?? MAX_FRAME_GAP_MS;
    this.pacedStepMs = options.pacedStepMs ?? 1000 / 60;
  }

  add(track: Track<TContext, TFrame>, now: number): void {
    this.running = this.running.filter((item) => item.track.key !== track.key);
    this.running.push({ track, started: now, cued: 0 });
  }

  has(key: string): boolean {
    return this.running.some((item) => item.track.key === key);
  }

  keys(): string[] {
    return this.running.map((item) => item.track.key);
  }

  get size(): number {
    return this.running.length;
  }

  /** True while any finite, blocking track is running. */
  get busy(): boolean {
    return this.running.some(
      (item) =>
        Number.isFinite(item.track.duration) && item.track.blocking !== false,
    );
  }

  /** True while any track (including ambient loops) is running. */
  get animating(): boolean {
    return this.running.length > 0;
  }

  /** Ends finished tracks, runs due cues and `onFinish`. Call before queueing follow-ups. */
  advance(now: number): void {
    const gap = this.lastNow === null ? 0 : now - this.lastNow;
    this.lastNow = now;
    if (gap > this.maxFrameGapMs) {
      for (const item of this.running) {
        if (item.track.paced) {
          item.started += gap - this.pacedStepMs;
        }
      }
    }
    const ended = this.running.filter(
      (item) => now - item.started >= item.track.duration,
    );
    if (ended.length > 0) {
      const endedSet = new Set(ended);
      this.running = this.running.filter((item) => !endedSet.has(item));
    }
    for (const item of this.running) {
      runDueCues(item, now - item.started);
    }
    for (const item of ended) {
      runDueCues(item, Infinity);
      item.track.onFinish?.();
    }
  }

  /** Advances the clock, then samples every active track into a fresh frame. */
  sample(now: number, context: TContext, createFrame: () => TFrame): TFrame {
    this.advance(now);
    const frame = createFrame();
    for (const item of this.running) {
      item.track.sample(now - item.started, context, frame);
    }
    return frame;
  }

  /** Drops all tracks without invoking cues or `onFinish`. Returns dropped keys. */
  clear(): string[] {
    const keys = this.running.map((item) => item.track.key);
    this.running = [];
    return keys;
  }
}

export interface Keyframe<T> {
  /** Timestamp (in arbitrary monotonic units, e.g. seconds or ms). */
  at: number;
  value: T;
  /** Easing curve applied on the segment starting from this keyframe to the next. */
  ease?: EaseName;
}

/**
 * Pure piecewise eased keyframe sampler for scalar tracks.
 * Expects `keyframes` sorted by ascending `at`.
 */
export function sampleNumberKeyframes(
  keyframes: readonly Keyframe<number>[],
  time: number,
): number {
  if (keyframes.length === 0) return 0;
  const first = keyframes[0]!;
  if (keyframes.length === 1 || time <= first.at) return first.value;
  const last = keyframes[keyframes.length - 1]!;
  if (time >= last.at) return last.value;

  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    if (time <= b.at) {
      const span = b.at - a.at;
      if (span <= 0) return b.value;
      const k = ease(a.ease ?? "linear", clamp01((time - a.at) / span));
      return lerp(a.value, b.value, k);
    }
  }
  return last.value;
}

export interface Point2DLike {
  x: number;
  y: number;
}

/**
 * Pure piecewise eased keyframe sampler for 2D points.
 * Expects `keyframes` sorted by ascending `at`.
 */
export function samplePointKeyframes(
  keyframes: readonly Keyframe<Point2DLike>[],
  time: number,
): Point2DLike {
  if (keyframes.length === 0) return { x: 0, y: 0 };
  const first = keyframes[0]!;
  if (keyframes.length === 1 || time <= first.at) {
    return { x: first.value.x, y: first.value.y };
  }
  const last = keyframes[keyframes.length - 1]!;
  if (time >= last.at) {
    return { x: last.value.x, y: last.value.y };
  }

  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    if (time <= b.at) {
      const span = b.at - a.at;
      if (span <= 0) return { x: b.value.x, y: b.value.y };
      const k = ease(a.ease ?? "linear", clamp01((time - a.at) / span));
      return {
        x: lerp(a.value.x, b.value.x, k),
        y: lerp(a.value.y, b.value.y, k),
      };
    }
  }
  return { x: last.value.x, y: last.value.y };
}
