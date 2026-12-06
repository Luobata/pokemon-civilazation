/**
 * Route B Step 6 — Provenance, integrity, parity, and easing deduplication verification
 * for vendored `game-kit` core modules (`timeline`, `camera`, `rng`, `replay-hash`).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import {
  Timeline,
  clamp01,
  ease,
  easeInOutQuad,
  easeOutQuad,
  fadeTail,
  lerpClamped,
  sampleNumberKeyframes,
} from '../../src/browser/vendor/game-kit/timeline/index.ts';
import {
  decayShake,
  edgePanDirection,
  evaluateFocusCamera,
  fitBounds,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
} from '../../src/browser/vendor/game-kit/camera/index.ts';
import {
  createRng as createVendorRng,
  deriveRng,
  nextUint32 as nextVendorUint32,
  randomBelow as vendorRandomBelow,
} from '../../src/browser/vendor/game-kit/rng/index.ts';
import {
  canonicalStringify,
  compareReplayHashes,
  hashCanonical,
  hashReplayStream,
  sha256Hex,
} from '../../src/browser/vendor/game-kit/replay-hash/index.ts';
import { createRng, nextUint32, randomBelow } from '../../src/core/rng.ts';

const REPO_ROOT = process.cwd();
const VENDOR_DIR = path.resolve(REPO_ROOT, 'src/browser/vendor/game-kit');

const sha256File = (filePath: string) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

function collectTsFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...collectTsFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(rel);
  }
  return out.sort();
}

function findRuntimeCycles(baseDir: string, files: readonly string[]): { selfLoops: string[]; sccs: string[][] } {
  const known = new Set(files);
  const edges = new Map<string, string[]>();
  const selfLoops: string[] = [];

  for (const file of files) {
    const source = readFileSync(path.join(baseDir, file), 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
    const dir = path.posix.dirname(file);
    const targets = new Set<string>();
    const add = (spec: string) => {
      if (!spec.startsWith('.')) return;
      const clean = spec.split(/[?#]/)[0]!;
      const joined = path.posix.normalize(dir === '.' ? clean : `${dir}/${clean}`).replace(/\.js$/, '.ts');
      if (known.has(joined)) targets.add(joined);
    };
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const clause = stmt.importClause;
        if (clause?.isTypeOnly) continue;
        if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every(el => el.isTypeOnly)) continue;
        add(stmt.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (stmt.isTypeOnly) continue;
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause) && stmt.exportClause.elements.every(el => el.isTypeOnly)) continue;
        add(stmt.moduleSpecifier.text);
      }
    }
    const deps = [...targets].sort();
    if (deps.includes(file)) selfLoops.push(file);
    edges.set(file, deps);
  }

  let nextIndex = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const sccs: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1) sccs.push(scc.sort());
    }
  };

  for (const file of files) if (!indices.has(file)) strongConnect(file);
  return { selfLoops, sccs };
}

describe('game-kit vendored core modules provenance & integrity', () => {
  test('MANIFEST.json, ORIGIN.md, VERSION files, and SHA-256 checksums match disk files', () => {
    const manifest = JSON.parse(readFileSync(path.join(VENDOR_DIR, 'MANIFEST.json'), 'utf8')) as {
      schema_version: number;
      upstream: { repo: string; branch: string; commit: string; shortCommit: string; modules: Record<string, string> };
      files: Array<{ path: string; upstreamPath: string; upstreamSha256: string; sha256: string; modified: boolean }>;
    };
    expect(manifest.schema_version).toBe(1);
    expect(manifest.upstream.repo).toBe('Luobata/game-kit');
    expect(manifest.upstream.shortCommit).toBe('f295312');
    expect(manifest.upstream.commit).toBe('f29531295254a3c6ce4ddc38dfae3a1944c644be');
    expect(manifest.upstream.modules).toEqual({
      timeline: '0.1.0',
      camera: '0.1.0',
      rng: '0.1.0',
      'replay-hash': '0.1.0',
    });

    for (const [mod, ver] of Object.entries(manifest.upstream.modules)) {
      const diskVersion = readFileSync(path.join(VENDOR_DIR, mod, 'VERSION'), 'utf8').trim();
      expect(diskVersion, `${mod}/VERSION`).toBe(ver);
    }

    expect(manifest.files.length).toBe(13);
    for (const entry of manifest.files) {
      const actual = sha256File(path.join(VENDOR_DIR, entry.path));
      expect(actual, entry.path).toBe(entry.sha256);
    }

    const origin = readFileSync(path.join(VENDOR_DIR, 'ORIGIN.md'), 'utf8');
    expect(origin).toContain('Luobata/game-kit');
    expect(origin).toContain('f29531295254a3c6ce4ddc38dfae3a1944c644be');
  });

  test('vendored modules have zero cycles, zero third-party deps, and are not imported by rule layers', () => {
    const files = collectTsFiles(VENDOR_DIR);
    expect(files.length).toBe(9);
    const { selfLoops, sccs } = findRuntimeCycles(VENDOR_DIR, files);
    expect(selfLoops).toEqual([]);
    expect(sccs).toEqual([]);

    for (const file of files) {
      const text = readFileSync(path.join(VENDOR_DIR, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      expect(text, file).not.toMatch(/['"]pixi\.js['"]|@pixi\/|Math\.random|Date\.now/);
    }

    for (const dir of ['src/core', 'src/content', 'src/ai']) {
      for (const file of collectTsFiles(path.join(REPO_ROOT, dir))) {
        const text = readFileSync(path.join(REPO_ROOT, dir, file), 'utf8');
        expect(text, `${dir}/${file}`).not.toMatch(/browser\/vendor\/game-kit/);
      }
    }
  });
});

describe('vendored game-kit modules behavior & easing deduplication', () => {
  test('timeline/easing, camera, rng, and replay-hash operate deterministically', () => {
    expect(clamp01(-0.2)).toBe(0);
    expect(easeOutQuad(0.5)).toBeCloseTo(0.75, 12);
    expect(easeInOutQuad(0.25)).toBeCloseTo(0.125, 12);
    expect(ease('easeOutCubic', 0.5)).toBeCloseTo(0.875, 12);
    expect(lerpClamped(10, 20, 2)).toBe(20);
    expect(fadeTail(0.85, 0.3)).toBeCloseTo(0.5, 12);
    expect(sampleNumberKeyframes([{ at: 0, value: 0 }, { at: 1, value: 10 }], 0.5)).toBe(5);

    const tl = new Timeline<null, number[]>();
    tl.add({ key: 't', duration: 100, sample: (elapsed, _c, f) => f.push(elapsed) }, 0);
    expect(tl.sample(40, null, () => [])).toEqual([40]);

    const cam = zoomAtPoint({ x: 10, y: 20, zoom: 1 }, { x: 100, y: 80 }, 2);
    expect(worldToScreen(screenToWorld({ x: 100, y: 80 }, cam), cam)).toEqual({ x: 100, y: 80 });
    expect(fitBounds({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, { width: 200, height: 200 }).zoom).toBeGreaterThan(1);
    expect(edgePanDirection({ x: 0, y: 100 }, { width: 200, height: 200 })).toEqual({ x: 1, y: 0 });
    expect(decayShake(40, 200, 6)).not.toBeNull();
    expect(evaluateFocusCamera([], 0, { width: 320, height: 180 }).zoom).toBe(1);

    // Bit-exact RNG parity with pokemon-civilazation src/core/rng.ts
    for (const seed of [0, 1, 12345, 0xffffffff]) {
      const a = createRng(seed);
      const b = createVendorRng(seed);
      for (let i = 0; i < 8; i++) {
        expect(nextVendorUint32(b)).toBe(nextUint32(a));
      }
      expect(vendorRandomBelow(b, 97)).toBe(randomBelow(a, 97));
    }
    expect(nextVendorUint32(deriveRng(42, 'battle', 1))).not.toBe(nextVendorUint32(deriveRng(42, 'shop', 1)));

    expect(canonicalStringify({ b: 1, a: -0 })).toBe('{"a":0,"b":1}');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const h = hashReplayStream([{ round: 1, damage: 12 }]);
    expect(h.count).toBe(1);
    expect(compareReplayHashes({ a: hashCanonical({ x: 1 }) }, { a: hashCanonical({ x: 1 }) }).identical).toBe(true);
  });

  test('animation.ts, overlays.ts, and battle-viewer.ts share game-kit easing without duplicate local definitions', () => {
    const targets = [
      'src/browser/render/animation.ts',
      'src/browser/render/overlays.ts',
      'src/browser/battle-viewer.ts',
    ];
    for (const file of targets) {
      const text = readFileSync(path.join(REPO_ROOT, file), 'utf8');
      expect(text, `${file} should import from vendor/game-kit/timeline`).toMatch(/vendor\/game-kit\/timeline\/index\.ts/);
      expect(text, `${file} should not redefine local easeOut`).not.toMatch(/const easeOut\s*=/);
    }
  });
});
