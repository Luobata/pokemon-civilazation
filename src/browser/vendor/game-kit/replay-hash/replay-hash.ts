/**
 * Deterministic canonical JSON serialization, pure-TS SHA-256 / FNV-1a hashing,
 * chained replay stream fingerprinting, and baseline hash comparison.
 * Zero Node `crypto`, WebCrypto, or DOM dependencies; synchronous in every JS runtime.
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

/** Encodes a JS string into UTF-8 bytes without requiring `TextEncoder` or Node `Buffer`. */
export function utf8ToBytes(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(
        0xe0 | (cp >> 12),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Pure FIPS 180-4 SHA-256 returning a 32-byte digest. */
export function sha256Bytes(input: string | Uint8Array): Uint8Array {
  const bytes = typeof input === "string" ? utf8ToBytes(input) : input;
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0: number = SHA256_INIT[0];
  let h1: number = SHA256_INIT[1];
  let h2: number = SHA256_INIT[2];
  let h3: number = SHA256_INIT[3];
  let h4: number = SHA256_INIT[4];
  let h5: number = SHA256_INIT[5];
  let h6: number = SHA256_INIT[6];
  let h7: number = SHA256_INIT[7];

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/** Pure FIPS 180-4 SHA-256 returning a 64-character lowercase hex digest. */
export function sha256Hex(input: string | Uint8Array): string {
  const digest = sha256Bytes(input);
  let hex = "";
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Lightweight 32-bit FNV-1a + fmix32 checksum formatted as 8-character lowercase hex. */
export function fnv1a32Hex(input: string): string {
  const bytes = utf8ToBytes(input);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0).toString(16).padStart(8, "0");
}

function serializeCanonical(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "string") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(
        `canonicalStringify does not accept non-finite number: ${String(value)}`,
      );
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (t === "undefined" || t === "function" || t === "symbol") {
    throw new TypeError(`canonicalStringify cannot serialize top-level ${t}`);
  }
  if (t === "bigint") {
    throw new TypeError("canonicalStringify cannot serialize BigInt");
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new TypeError("canonicalStringify encountered a circular reference");
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const items = obj.map((item) =>
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? "null"
          : serializeCanonical(item, seen),
      );
      return `[${items.join(",")}]`;
    }
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (
        prop === undefined ||
        typeof prop === "function" ||
        typeof prop === "symbol"
      ) {
        continue;
      }
      pairs.push(`${JSON.stringify(key)}:${serializeCanonical(prop, seen)}`);
    }
    return `{${pairs.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Deterministic canonical JSON stringifier:
 * - recursively sorts object keys lexicographically
 * - normalizes `-0` to `0`
 * - omits `undefined` object properties (matching JSON)
 * - throws on `NaN`, `Infinity`, `-Infinity`, or circular references
 */
export function canonicalStringify(value: unknown): string {
  return serializeCanonical(value, new Set<object>());
}

/** Computes the SHA-256 hex digest of a value's canonical JSON representation. */
export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalStringify(value));
}

export interface ReplayHasher {
  /** Feeds the next frame/event/state into the hash chain and returns the running digest. */
  update(entry: unknown): string;
  /** Number of entries hashed so far. */
  readonly count: number;
  /** Current chained SHA-256 hex digest. */
  digest(): string;
}

const EMPTY_STREAM_SEED = "game-kit:replay-hash:v1:init";

/**
 * Incremental chained SHA-256 hasher over a sequence of replay events or tick snapshots.
 * Sensitive to entry content, ordering, additions, and omissions.
 */
export function createReplayHasher(domain = EMPTY_STREAM_SEED): ReplayHasher {
  let acc = sha256Hex(domain);
  let count = 0;
  return {
    get count() {
      return count;
    },
    update(entry: unknown): string {
      const payload = canonicalStringify(entry);
      acc = sha256Hex(`${acc}\n${count}:${payload}`);
      count++;
      return acc;
    },
    digest(): string {
      return acc;
    },
  };
}

/** Convenience helper hashing an entire replay event stream in one call. */
export function hashReplayStream(
  entries: Iterable<unknown>,
  domain = EMPTY_STREAM_SEED,
): { count: number; digest: string } {
  const hasher = createReplayHasher(domain);
  for (const entry of entries) {
    hasher.update(entry);
  }
  return { count: hasher.count, digest: hasher.digest() };
}

export interface ReplayHashComparison {
  identical: boolean;
  total: number;
  matched: number;
  differed: string[];
  missing: string[];
  extra: string[];
}

/**
 * Compares two maps of `caseId -> digest` for deterministic replay / smoke gates.
 */
export function compareReplayHashes(
  baseline: Readonly<Record<string, string>>,
  candidate: Readonly<Record<string, string>>,
): ReplayHashComparison {
  const baseKeys = new Set(Object.keys(baseline));
  const candKeys = new Set(Object.keys(candidate));
  const allKeys = [...new Set([...baseKeys, ...candKeys])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const differed: string[] = [];
  const missing: string[] = [];
  const extra: string[] = [];
  let matched = 0;

  for (const key of allKeys) {
    const inBase = baseKeys.has(key);
    const inCand = candKeys.has(key);
    if (inBase && !inCand) {
      missing.push(key);
    } else if (!inBase && inCand) {
      extra.push(key);
    } else if (baseline[key] === candidate[key]) {
      matched++;
    } else {
      differed.push(key);
    }
  }

  return {
    identical: differed.length === 0 && missing.length === 0 && extra.length === 0,
    total: allKeys.length,
    matched,
    differed,
    missing,
    extra,
  };
}
