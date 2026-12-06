/**
 * Deterministic seeded PRNG (`xorshift32-v1`) and domain-separated sub-stream derivation.
 * Bit-compatible with `pokemon-civilazation/src/core/rng.ts`, zero DOM / Node / `Math.random` deps.
 */

export const UINT32_MAX = 0xffffffff;
export const DEFAULT_XORSHIFT_SEED = 0x6d2b79f5;

export interface RngState {
  algorithm: "xorshift32-v1";
  value: number;
}

/**
 * Creates a JSON-serializable `xorshift32-v1` RNG state from an unsigned 32-bit seed.
 * Seed `0` maps to `DEFAULT_XORSHIFT_SEED` (`0x6d2b79f5`) because 0 is a fixed point of xorshift32.
 */
export function createRng(seed: number): RngState {
  if (!Number.isInteger(seed) || seed < 0 || seed > UINT32_MAX) {
    throw new RangeError("Seed must be an unsigned 32-bit integer.");
  }
  return { algorithm: "xorshift32-v1", value: seed || DEFAULT_XORSHIFT_SEED };
}

/** Clones an RNG state so speculative branches do not mutate the caller's stream. */
export function cloneRng(rng: Readonly<RngState>): RngState {
  return { algorithm: rng.algorithm, value: rng.value };
}

/** Advances the xorshift32 state and returns a nonzero uint32 in `1..2^32-1`. */
export function nextUint32(rng: RngState): number {
  let value = rng.value;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  rng.value = value >>> 0;
  return rng.value;
}

/** Returns a deterministic float uniformly distributed over `[0, 1)`. */
export function nextFloat(rng: RngState): number {
  return (nextUint32(rng) - 1) / UINT32_MAX;
}

/**
 * Unbiased integer in `[0, upperExclusive)` using rejection sampling over the
 * nonzero xorshift32 domain (`1..2^32-1`, i.e. `2^32 - 1` states).
 */
export function randomBelow(rng: RngState, upperExclusive: number): number {
  if (
    !Number.isInteger(upperExclusive) ||
    upperExclusive < 1 ||
    upperExclusive > UINT32_MAX
  ) {
    throw new RangeError("Random interval must contain 1..2^32-1 integers.");
  }
  const limit = UINT32_MAX - (UINT32_MAX % upperExclusive);
  let value: number;
  do {
    value = nextUint32(rng) - 1;
  } while (value >= limit);
  return value % upperExclusive;
}

/** Unbiased integer in `[minInclusive, maxInclusive]`. */
export function randomInt(
  rng: RngState,
  minInclusive: number,
  maxInclusive: number,
): number {
  if (!Number.isInteger(minInclusive) || !Number.isInteger(maxInclusive)) {
    throw new RangeError("Bounds must be integers.");
  }
  if (maxInclusive < minInclusive) {
    throw new RangeError("maxInclusive must be >= minInclusive.");
  }
  const span = maxInclusive - minInclusive + 1;
  return minInclusive + randomBelow(rng, span);
}

/** Picks one element uniformly from a non-empty readonly array. */
export function pick<T>(values: readonly T[], rng: RngState): T {
  if (values.length === 0) {
    throw new RangeError("Cannot pick from an empty array.");
  }
  return values[randomBelow(rng, values.length)]!;
}

/** Returns a new Fisher–Yates shuffled copy without mutating the input array. */
export function shuffled<T>(values: readonly T[], rng: RngState): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomBelow(rng, i + 1);
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return result;
}

/**
 * Domain-separated 32-bit seed mixer (FNV-1a + MurmurHash3 fmix32).
 * Each part is tagged by type and length so `["ab", "c"]` never collides with `["a", "bc"]`.
 */
export function hashSeed(...parts: ReadonlyArray<string | number>): number {
  let h = 2166136261 >>> 0;
  const mixByte = (b: number): void => {
    h ^= b & 0xff;
    h = Math.imul(h, 16777619) >>> 0;
  };
  const mixUint32 = (n: number): void => {
    const u = n >>> 0;
    mixByte(u & 0xff);
    mixByte((u >>> 8) & 0xff);
    mixByte((u >>> 16) & 0xff);
    mixByte((u >>> 24) & 0xff);
  };

  for (const part of parts) {
    if (typeof part === "string") {
      mixByte(0x53); // 'S'
      mixUint32(part.length);
      for (let i = 0; i < part.length; i++) {
        const code = part.charCodeAt(i);
        mixByte(code & 0xff);
        mixByte((code >>> 8) & 0xff);
      }
    } else {
      if (!Number.isFinite(part)) {
        throw new RangeError("hashSeed numeric arguments must be finite.");
      }
      mixByte(0x4e); // 'N'
      const normalized = Object.is(part, -0) ? 0 : part;
      if (Number.isInteger(normalized) && normalized >= -2147483648 && normalized <= 4294967295) {
        mixByte(0x49); // 'I'
        mixUint32(normalized);
      } else {
        mixByte(0x46); // 'F'
        const scaled = Math.round(normalized * 1000) | 0;
        mixUint32(scaled);
      }
    }
  }

  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Derives an independent `xorshift32-v1` sub-stream from `(masterSeed, ...streamPath)`
 * so extra draws in one subsystem (e.g. shop) never shift another (e.g. battle).
 */
export function deriveRng(
  masterSeed: number,
  ...streamPath: ReadonlyArray<string | number>
): RngState {
  if (!Number.isInteger(masterSeed) || masterSeed < 0 || masterSeed > UINT32_MAX) {
    throw new RangeError("masterSeed must be an unsigned 32-bit integer.");
  }
  const childSeed = hashSeed(masterSeed, ...streamPath);
  return createRng(childSeed);
}
