/**
 * Pure deterministic easing curves and scalar interpolation helpers.
 * Zero external or DOM dependencies; safe to copy into browser or Node rule layers.
 */

export const EASE_NAMES = [
  "linear",
  "step",
  "easeInQuad",
  "easeOutQuad",
  "easeInOutQuad",
  "easeInCubic",
  "easeOutCubic",
  "easeInOutCubic",
  "easeOutBack",
  "easeInBack",
  "easeOutElastic",
  "easeOutBounce",
  "easeOutExpo",
  "easeInExpo",
] as const;

export type EaseName = (typeof EASE_NAMES)[number];
export type EaseFn = (t: number) => number;

const C1 = 1.70158;
const C3 = C1 + 1;

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function lerpClamped(a: number, b: number, t: number): number {
  return a + (b - a) * clamp01(t);
}

export function inverseLerp(a: number, b: number, value: number): number {
  if (a === b) return 0;
  return (value - a) / (b - a);
}

export function remap(
  inMin: number,
  inMax: number,
  outMin: number,
  outMax: number,
  value: number,
  clamped = false,
): number {
  const k = inverseLerp(inMin, inMax, value);
  return lerp(outMin, outMax, clamped ? clamp01(k) : k);
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01(inverseLerp(edge0, edge1, x));
  return t * t * (3 - 2 * t);
}

/**
 * Holds 1 until the final `tail` fraction of `[0, 1]`, then fades linearly to 0.
 */
export function fadeTail(t: number, tail = 0.3): number {
  if (tail <= 0) return t >= 1 ? 0 : 1;
  return t > 1 - tail ? Math.max(0, (1 - t) / tail) : 1;
}

/**
 * 14 standard easing curves (aligned with `modules/fx/easing.ts` and PokeTactics).
 * Raw functions expect `t` in `[0, 1]`; use `ease(name, t)` or the named helpers for clamped evaluation.
 */
export const EASE: Record<EaseName, EaseFn> = {
  linear: (x) => x,
  step: (x) => (x < 1 ? 0 : 1),
  easeInQuad: (x) => x * x,
  easeOutQuad: (x) => 1 - (1 - x) * (1 - x),
  easeInOutQuad: (x) => (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2),
  easeInCubic: (x) => x * x * x,
  easeOutCubic: (x) => 1 - Math.pow(1 - x, 3),
  easeInOutCubic: (x) =>
    x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2,
  easeOutBack: (x) => 1 + C3 * Math.pow(x - 1, 3) + C1 * Math.pow(x - 1, 2),
  easeInBack: (x) => C3 * x * x * x - C1 * x * x,
  easeOutElastic: (x) =>
    x === 0 || x === 1
      ? x
      : Math.pow(2, -10 * x) *
          Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) +
        1,
  easeOutBounce: (x) => {
    const n1 = 7.5625;
    const d1 = 2.75;
    let t = x;
    if (t < 1 / d1) return n1 * t * t;
    if (t < 2 / d1) return n1 * (t -= 1.5 / d1) * t + 0.75;
    if (t < 2.5 / d1) return n1 * (t -= 2.25 / d1) * t + 0.9375;
    return n1 * (t -= 2.625 / d1) * t + 0.984375;
  },
  easeOutExpo: (x) => (x === 1 ? 1 : 1 - Math.pow(2, -10 * x)),
  easeInExpo: (x) => (x === 0 ? 0 : Math.pow(2, 10 * x - 10)),
};

/** Clamps `x` to `[0, 1]` and evaluates the named easing curve (falling back to `linear`). */
export function ease(name: EaseName | string | undefined, x: number): number {
  const fn =
    name && Object.prototype.hasOwnProperty.call(EASE, name)
      ? EASE[name as EaseName]
      : EASE.linear;
  return fn(clamp01(x));
}

/** Clamped quadratic ease-in (`t^2`). */
export function easeInQuad(t: number): number {
  return EASE.easeInQuad(clamp01(t));
}

/** Clamped quadratic ease-out (`1 - (1 - t)^2`). */
export function easeOutQuad(t: number): number {
  return EASE.easeOutQuad(clamp01(t));
}

/** Clamped quadratic ease-in-out. */
export function easeInOutQuad(t: number): number {
  return EASE.easeInOutQuad(clamp01(t));
}

/** Clamped cubic ease-out (`1 - (1 - t)^3`). */
export function easeOutCubic(t: number): number {
  return EASE.easeOutCubic(clamp01(t));
}

/** Clamped cubic ease-in-out. */
export function easeInOutCubic(t: number): number {
  return EASE.easeInOutCubic(clamp01(t));
}
