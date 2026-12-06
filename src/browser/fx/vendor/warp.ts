import { clamp } from "./easing.ts";
import type { ScreenRuleMap } from "./types.ts";

/** Segment tuple: [playbackStart, simStart, simRate]. */
export type WarpSegment = [number, number, number];

export interface WarpActionInput {
  id: number | string;
  actor: number | string;
  impact: number;
  secondary?: boolean;
  ko?: boolean;
  ult?: boolean;
  crit?: boolean;
}

export interface HitstopEntry {
  at: number;
  dwell: number;
  slow: number;
  rate?: number;
  prio: number;
  kind: "ko" | "ult" | "crit";
  action: number | string;
  p0: number;
  p1: number;
}

export interface TimelineWarp {
  duration: number;
  segments: WarpSegment[];
  hitstops: HitstopEntry[];
}

export interface BuildWarpOptions {
  maxSlope?: number;
  minGap?: number;
  leadGuard?: number;
  tailGuard?: number;
}

/**
 * Global time warp: playback -> simulation time.
 * Hitstop dwells and slow-mo windows are paid for by a bounded speed-up elsewhere
 * so total playback length equals timeline duration exactly.
 */
export function buildWarp(
  duration: number,
  actions: readonly WarpActionInput[],
  screen: ScreenRuleMap = {},
  options: BuildWarpOptions = {},
): TimelineWarp {
  const D = Math.max(0, Number(duration) || 0);
  const candidates: Array<Omit<HitstopEntry, "p0" | "p1">> = [];
  const seenUlt = new Set<number | string>();

  for (const a of actions) {
    if (a.secondary) continue;
    if (a.ko) {
      candidates.push({
        at: a.impact,
        dwell: screen.ko?.hitstop ?? 0.1,
        slow: 0,
        prio: 3,
        kind: "ko",
        action: a.id,
      });
    } else if (a.ult && !seenUlt.has(a.actor)) {
      seenUlt.add(a.actor);
      candidates.push({
        at: a.impact,
        dwell: screen.ult?.hitstop ?? 0.1,
        slow: screen.ult?.slowmo_s ?? 0.3,
        rate: screen.ult?.slowmo ?? 0.45,
        prio: 2,
        kind: "ult",
        action: a.id,
      });
    } else if (a.crit || a.ult) {
      candidates.push({
        at: a.impact,
        dwell: screen.crit?.hitstop ?? 0.066,
        slow: 0,
        prio: 1,
        kind: "crit",
        action: a.id,
      });
    }
  }

  const maxSlope = options.maxSlope ?? 1.08;
  const minGap = options.minGap ?? 0.35;
  const leadGuard = options.leadGuard ?? 0.5;
  const tailGuard = options.tailGuard ?? 0.3;
  const budget = D > 0 ? D * (1 - 1 / maxSlope) : 0;

  candidates.sort((x, y) => y.prio - x.prio || x.at - y.at);
  const chosen: HitstopEntry[] = [];
  let used = 0;

  for (const c of candidates) {
    if (c.at < leadGuard || c.at > D - tailGuard) continue;
    if (chosen.some((o) => Math.abs(o.at - c.at) < minGap)) continue;
    const cost = c.dwell + (c.slow && c.rate ? c.slow / c.rate - c.slow : 0);
    if (used + cost > budget) continue;
    used += cost;
    chosen.push({ ...c, p0: 0, p1: 0 });
  }

  chosen.sort((x, y) => x.at - y.at);

  const slowSim = chosen.reduce((sum, c) => sum + (c.slow || 0), 0);
  const slowPlay = chosen.reduce(
    (sum, c) => sum + (c.slow && c.rate ? c.slow / c.rate : 0) + c.dwell,
    0,
  );
  const slope = chosen.length
    ? (D - slowSim) / Math.max(1e-6, D - slowPlay)
    : 1;

  const segments: WarpSegment[] = [];
  let p = 0;
  let s = 0;
  const run = (until: number, rate: number): void => {
    if (until <= s + 1e-9) return;
    segments.push([p, s, rate]);
    p += (until - s) / rate;
    s = until;
  };

  for (const c of chosen) {
    if (c.slow && c.rate) {
      run(c.at - c.slow, slope);
      run(c.at, c.rate);
    } else {
      run(c.at, slope);
    }
    segments.push([p, s, 0]);
    c.p0 = p;
    c.p1 = p + c.dwell;
    p += c.dwell;
  }
  segments.push([p, s, slope]);

  return { duration: D, segments, hitstops: chosen };
}

/** Map playback time p -> simulation time s. */
export function toSim(warp: TimelineWarp, p: number): number {
  const segs = warp.segments;
  if (!segs || segs.length < 2) return clamp(p, 0, warp.duration);
  let lo = 0;
  let hi = segs.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    const seg = segs[m];
    if (seg && seg[0] <= p) {
      idx = m;
      lo = m + 1;
    } else {
      hi = m - 1;
    }
  }
  const seg = segs[idx];
  if (!seg) return clamp(p, 0, warp.duration);
  const [p0, s0, rate] = seg;
  return clamp(s0 + (p - p0) * rate, 0, warp.duration);
}

/** Map simulation time s -> playback time p. */
export function toPlayback(warp: TimelineWarp, s: number): number {
  const segs = warp.segments;
  if (!segs || segs.length < 2) return s;
  let ans = segs[0]!;
  for (const seg of segs) {
    if (seg[1] <= s + 1e-9 && seg[2] > 0) ans = seg;
    else if (seg[1] > s) break;
  }
  return ans[0] + (s - ans[1]) / (ans[2] || 1);
}
