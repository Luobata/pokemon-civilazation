import type { EaseName } from "./types.ts";

const C1 = 1.70158;
const C3 = C1 + 1;

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function lerp(a: number, b: number, k: number): number {
  return a + (b - a) * k;
}

export function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** 14 easing curves extracted directly from PokeTactics battle_renderer.js. */
export const EASE: Record<EaseName, (x: number) => number> = {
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

export function ease(name: EaseName | string | undefined, x: number): number {
  const fn =
    name && Object.prototype.hasOwnProperty.call(EASE, name)
      ? EASE[name as EaseName]
      : EASE.linear;
  return fn(clamp01(x));
}
