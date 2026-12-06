/**
 * Deterministic stateless hash & PRNG matching PokeTactics battle_renderer.js
 * bit-for-bit (FNV-1a 32-bit + MurmurHash3 fmix32 finalizer).
 */
export function hash(...args: Array<string | number>): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (typeof raw === "string") {
      for (let j = 0; j < raw.length; j++) {
        h ^= raw.charCodeAt(j);
        h = Math.imul(h, 16777619) >>> 0;
      }
      continue;
    }
    const v = Math.round(Number(raw) * 1000) | 0;
    for (let k = 0; k < 4; k++) {
      h ^= (v >>> (k * 8)) & 255;
      h = Math.imul(h, 16777619) >>> 0;
    }
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Deterministic float in [0, 1) derived solely from arguments. */
export function rand(...args: Array<string | number>): number {
  return hash(...args) / 4294967296;
}
