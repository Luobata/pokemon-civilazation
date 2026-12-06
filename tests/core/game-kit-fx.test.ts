import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { TYPE_COLORS } from '../../src/content/type-colors.ts';
import type { TypeId } from '../../src/content/species.ts';
import {
  BATTLE_HIT_FX_DURATION_MS,
  BATTLE_HIT_RECIPES,
  GAME_KIT_FX_VERSION,
  drawBattleHitFx,
  evaluateBattleHitFx,
  getCoreVfxBundle,
  getCoreVfxPack,
  pickBattleHitRecipe,
  toElementType,
} from '../../src/browser/fx/battle-hit.ts';
import { renderFxDrawList } from '../../src/browser/fx/canvas2d-backend.ts';
import type { FxCanvas2DContext } from '../../src/browser/fx/canvas2d-backend.ts';
import { evaluateFxFrame } from '../../src/browser/fx/vendor/evaluate.ts';
import { validateVfxPack, validateVfxPacks } from '../../src/browser/fx/vendor/validate.ts';
import type { FxDrawItem, FxDrawList, FxEvalContext } from '../../src/browser/fx/vendor/types.ts';

const REPO_ROOT = process.cwd();
const FX_DIR = path.resolve(REPO_ROOT, 'src/browser/fx');
const VENDOR_DIR = path.join(FX_DIR, 'vendor');

const sha256File = (filePath: string) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

interface RecordedCall {
  op: string;
  composite: GlobalCompositeOperation;
  alpha: number;
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  args: unknown[];
}

function createStubCanvas2D() {
  const calls: RecordedCall[] = [];
  const gradients: Array<{ stops: Array<[number, string]> }> = [];
  let saveDepth = 0;
  const stack: Array<{
    globalAlpha: number;
    globalCompositeOperation: GlobalCompositeOperation;
    fillStyle: string | CanvasGradient | CanvasPattern;
    strokeStyle: string | CanvasGradient | CanvasPattern;
    lineWidth: number;
    lineCap: CanvasLineCap;
    lineJoin: CanvasLineJoin;
  }> = [];

  const ctx: FxCanvas2DContext = {
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    save() {
      saveDepth++;
      stack.push({
        globalAlpha: ctx.globalAlpha,
        globalCompositeOperation: ctx.globalCompositeOperation,
        fillStyle: ctx.fillStyle,
        strokeStyle: ctx.strokeStyle,
        lineWidth: ctx.lineWidth,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
      });
    },
    restore() {
      saveDepth--;
      const prev = stack.pop();
      if (prev) Object.assign(ctx, prev);
    },
    translate(x: number, y: number) { record('translate', [x, y]); },
    scale(x: number, y: number) { record('scale', [x, y]); },
    beginPath() { record('beginPath', []); },
    closePath() { record('closePath', []); },
    moveTo(x: number, y: number) { record('moveTo', [x, y]); },
    lineTo(x: number, y: number) { record('lineTo', [x, y]); },
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number) { record('quadraticCurveTo', [cpx, cpy, x, y]); },
    arc(x: number, y: number, r: number, start: number, end: number) { record('arc', [x, y, r, start, end]); },
    ellipse(x: number, y: number, rx: number, ry: number, rot: number, start: number, end: number, ccw?: boolean) {
      record('ellipse', [x, y, rx, ry, rot, start, end, Boolean(ccw)]);
    },
    fill() { record('fill', []); },
    stroke() { record('stroke', []); },
    fillRect(x: number, y: number, w: number, h: number) { record('fillRect', [x, y, w, h]); },
    strokeRect(x: number, y: number, w: number, h: number) { record('strokeRect', [x, y, w, h]); },
    createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) {
      const entry = { stops: [] as Array<[number, string]> };
      gradients.push(entry);
      record('createRadialGradient', [x0, y0, r0, x1, y1, r1]);
      return {
        addColorStop(offset: number, color: string) {
          entry.stops.push([offset, color]);
        },
      } as CanvasGradient;
    },
  };

  function record(op: string, args: unknown[]) {
    calls.push({
      op,
      composite: ctx.globalCompositeOperation,
      alpha: ctx.globalAlpha,
      fillStyle: ctx.fillStyle,
      strokeStyle: ctx.strokeStyle,
      lineWidth: ctx.lineWidth,
      lineCap: ctx.lineCap,
      lineJoin: ctx.lineJoin,
      args,
    });
  }

  return { ctx, calls, gradients, getSaveDepth: () => saveDepth };
}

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

describe('game-kit vendored FX provenance & unmodified core.json', () => {
  test('VERSION, MANIFEST.json checksums, and upstream commit f621cd6 match disk files', () => {
    const version = readFileSync(path.join(VENDOR_DIR, 'VERSION'), 'utf8').trim();
    expect(version).toBe(GAME_KIT_FX_VERSION);
    expect(version).toBe('0.1.0');

    const manifest = JSON.parse(readFileSync(path.join(VENDOR_DIR, 'MANIFEST.json'), 'utf8')) as {
      upstream: { repo: string; commit: string; shortCommit: string; version: string };
      omitted: string[];
      files: Array<{ path: string; sha256: string; upstreamSha256: string; modified: boolean }>;
    };
    expect(manifest.upstream.repo).toBe('game-kit');
    expect(manifest.upstream.shortCommit).toBe('f621cd6');
    expect(manifest.upstream.commit).toBe('f621cd6ce4a328e95e63da47e3a802eaa468ed75');
    expect(manifest.upstream.version).toBe(version);
    expect(manifest.omitted).toContain('modules/fx/pixi-backend.ts');

    for (const entry of manifest.files) {
      const actual = sha256File(path.join(VENDOR_DIR, entry.path));
      expect(actual, entry.path).toBe(entry.sha256);
    }
    const coreEntry = manifest.files.find(entry => entry.path === 'core.json')!;
    expect(coreEntry.modified).toBe(false);
    expect(coreEntry.sha256).toBe(coreEntry.upstreamSha256);
  });

  test('unmodified core.json passes game-kit structural & cross-reference validation', () => {
    const pack = getCoreVfxPack();
    expect(pack.schema_version).toBe(1);
    expect(pack.kind).toBe('vfx_pack');
    expect(pack.name).toBe('core');
    expect(validateVfxPack(pack)).toEqual({ valid: true, errors: [] });
    expect(validateVfxPacks([pack])).toEqual({ valid: true, errors: [] });
    expect(Object.keys(pack.recipes ?? {}).length).toBe(42);
    for (const id of Object.values(BATTLE_HIT_RECIPES)) {
      expect(pack.recipes?.[id], id).toBeDefined();
    }
  });
});

describe('deterministic battle-hit FX evaluation', () => {
  const baseHit = {
    actor: { x: 66, y: 90, footY: 116, scale: 0.6 },
    target: { x: 174, y: 44, footY: 62, scale: 0.55 },
    elapsedMs: 80,
    seed: 'battle:0:strike:2',
    team: 0 as const,
  };

  test('selects melee_slash, ranged_shot, and cast_burst cleanly and evaluates deterministically', () => {
    expect(pickBattleHitRecipe({ ranged: false, effectiveness: 100, ko: false })).toBe('melee_slash');
    expect(pickBattleHitRecipe({ ranged: true, effectiveness: 100, ko: false })).toBe('ranged_shot');
    expect(pickBattleHitRecipe({ ranged: false, effectiveness: 200, ko: false })).toBe('cast_burst');
    expect(pickBattleHitRecipe({ ranged: true, effectiveness: 100, ko: true })).toBe('cast_burst');

    for (const input of [
      { ...baseHit, typeId: 'fire' as TypeId, ranged: false, effectiveness: 100 },
      { ...baseHit, typeId: 'electric' as TypeId, ranged: true, effectiveness: 100 },
      { ...baseHit, typeId: 'water' as TypeId, ranged: true, effectiveness: 200, ko: true },
    ]) {
      const a = evaluateBattleHitFx(input);
      const b = evaluateBattleHitFx(input);
      expect(a).toEqual(b);
      expect(a.items.length).toBeGreaterThan(0);
      for (const item of a.items) {
        expect(['glow', 'ellipse', 'arc', 'polygon', 'polyline', 'quadCurve', 'rect', 'flash']).toContain(item.kind);
        expect(['normal', 'add']).toContain(item.blend);
      }
    }

    expect(evaluateBattleHitFx({ ...baseHit, elapsedMs: -1 }).items).toEqual([]);
    expect(evaluateBattleHitFx({ ...baseHit, elapsedMs: BATTLE_HIT_FX_DURATION_MS + 1 }).items).toEqual([]);
  });

  test('maps every pokemon-civilazation TypeId and TYPE_COLORS hex fallback to valid ElementType', () => {
    for (const [typeId, hex] of Object.entries(TYPE_COLORS) as [TypeId, string][]) {
      expect(toElementType(typeId)).toBe(typeId.toUpperCase());
      expect(toElementType(undefined, hex)).toBe(typeId.toUpperCase());
    }
    expect(toElementType(null, '#123456')).toBe('NORMAL');
  });
});

describe('thin Canvas 2D playback adapter', () => {
  test('renders all 8 closed draw primitives, honours normal/add blend modes, and preserves host context state', () => {
    const items: FxDrawItem[] = [
      { kind: 'glow', x: 40, y: 50, radius: 24, color: '#ff7a2e', alpha: 0.8, falloff: 'soft', blend: 'add', layer: 1 },
      { kind: 'glow', x: 40, y: 80, radius: 30, radiusY: 12, color: '#b8321a', alpha: 0.5, falloff: 'linear', blend: 'normal', layer: 1 },
      {
        kind: 'ellipse', x: 60, y: 60, rx: 18, ry: 10, rotation: 0.4,
        fill: { color: '#3fa7f0', alpha: 0.55 }, stroke: { color: '#9fe3ff', alpha: 0.7, width: 2 },
        blend: 'normal', layer: 2,
      },
      {
        kind: 'arc', x: 80, y: 60, rx: 22, ry: 16, startAngle: 0.2, endAngle: 2.1,
        stroke: { color: '#ffc35a', alpha: 0.9, width: 5, cap: 'round' },
        blend: 'add', layer: 3,
      },
      {
        kind: 'polygon', points: [[10, 10], [20, 5], [25, 20]],
        fill: { color: '#58c24a', alpha: 0.75 }, stroke: { color: '#f4ffd8', alpha: 0.9, width: 1.5, join: 'round' },
        blend: 'normal', layer: 4,
      },
      {
        kind: 'polyline', points: [[0, 0], [15, 10], [30, 5]],
        stroke: { color: '#ffd21f', alpha: 1, width: 3, cap: 'round', join: 'round' },
        blend: 'add', layer: 5,
      },
      {
        kind: 'quadCurve', x0: 10, y0: 40, cx: 30, cy: 10, x1: 50, y1: 40,
        stroke: { color: '#58c24a', alpha: 0.85, width: 3 },
        blend: 'normal', layer: 6,
      },
      {
        kind: 'rect', x: 90, y: 20, width: 6, height: 6,
        fill: { color: '#fff6c4', alpha: 0.9 }, stroke: { color: '#ff7a2e', alpha: 0.5, width: 1 },
        blend: 'add', layer: 7,
      },
      { kind: 'flash', color: '#ffc35a', alpha: 0.35, blend: 'normal', layer: 8 },
    ];
    const drawList: FxDrawList = {
      schema_version: 1,
      recipe: 'synthetic_all_8',
      time: 0.1,
      cameraShake: { x: 0, y: 0, amplitude: 0 },
      items,
    };

    const stub = createStubCanvas2D();
    stub.ctx.globalAlpha = 0.77;
    stub.ctx.globalCompositeOperation = 'source-over';
    stub.ctx.strokeStyle = '#123456';

    const drawn = renderFxDrawList(stub.ctx, drawList, { width: 240, height: 135 });
    expect(drawn).toBe(items.length);
    expect(stub.getSaveDepth()).toBe(0);
    // Host state restored after renderFxDrawList.
    expect(stub.ctx.globalAlpha).toBe(0.77);
    expect(stub.ctx.globalCompositeOperation).toBe('source-over');
    expect(stub.ctx.strokeStyle).toBe('#123456');

    expect(stub.gradients).toHaveLength(2);
    expect(stub.gradients[0]!.stops).toHaveLength(3); // soft falloff
    expect(stub.gradients[1]!.stops).toHaveLength(2); // linear falloff
    expect(stub.calls.some(call => call.op === 'scale')).toBe(true); // elliptical glow radiusY
    expect(stub.calls.some(call => call.op === 'ellipse' && call.composite === 'lighter')).toBe(true); // arc with blend='add'
    expect(stub.calls.some(call => call.op === 'ellipse' && call.composite === 'source-over')).toBe(true); // ellipse with blend='normal'
    expect(stub.calls.some(call => call.op === 'quadraticCurveTo')).toBe(true);
    expect(stub.calls.some(call => call.op === 'fillRect' && call.args[2] === 240 && call.args[3] === 135)).toBe(true);
    expect(stub.calls.some(call => call.op === 'strokeRect')).toBe(true);

    // Distinct fill/stroke alpha on ellipse.
    const ellipseFill = stub.calls.find(call => call.op === 'fill' && call.fillStyle === '#3fa7f0');
    const ellipseStroke = stub.calls.find(call => call.op === 'stroke' && call.strokeStyle === '#9fe3ff');
    expect(ellipseFill?.alpha).toBeCloseTo(0.55, 5);
    expect(ellipseStroke?.alpha).toBeCloseTo(0.7, 5);

    // renderFlash: false skips screen flash cleanly.
    const noFlash = createStubCanvas2D();
    expect(renderFxDrawList(noFlash.ctx, drawList, { width: 240, height: 135 }, { renderFlash: false })).toBe(items.length - 1);
    expect(noFlash.calls.some(call => call.op === 'fillRect' && call.args[2] === 240 && call.args[3] === 135)).toBe(false);
  });

  test('consumes real unmodified core.json recipes end-to-end across all 8 primitive kinds without errors', () => {
    const bundle = getCoreVfxBundle();
    const seenKinds = new Set<FxDrawItem['kind']>();
    const samples: Array<{ recipe: string; type: string; time: number }> = [
      { recipe: 'melee_slash', type: 'FIRE', time: 0.45 },
      { recipe: 'ranged_shot', type: 'ELECTRIC', time: 0.48 },
      { recipe: 'cast_burst', type: 'FIRE', time: 0.44 },
      { recipe: 'tank_stomp', type: 'ROCK', time: 0.48 },
      { recipe: 'root_vines', type: 'GRASS', time: 0.5 },
      { recipe: 'chain_lightning', type: 'ELECTRIC', time: 0.45 },
    ];

    for (const sample of samples) {
      const ctx: FxEvalContext = {
        actor: { x: 60, y: 90, footY: 112, scale: 0.65 },
        target: { x: 180, y: 50, footY: 68, scale: 0.65 },
        anchors: { start: 0, release: 0.15, impact: 0.4, end: 1.0 },
        type: sample.type,
        actionSeed: `sample:${sample.recipe}`,
        crit: sample.recipe === 'cast_burst',
      };
      const drawList = evaluateFxFrame(bundle, sample.recipe, ctx, sample.time);
      expect(drawList.items.length, sample.recipe).toBeGreaterThan(0);
      for (const item of drawList.items) seenKinds.add(item.kind);

      const stub = createStubCanvas2D();
      const count = renderFxDrawList(stub.ctx, drawList, { width: 240, height: 135 });
      expect(count, sample.recipe).toBeGreaterThan(0);
      expect(stub.calls.length, sample.recipe).toBeGreaterThan(0);
      expect(stub.getSaveDepth(), sample.recipe).toBe(0);
    }

    expect([...seenKinds].sort()).toEqual(['arc', 'ellipse', 'flash', 'glow', 'polygon', 'polyline', 'quadCurve', 'rect']);

    // Battle-hit convenience entry renders cleanly with valid Canvas 2D operations.
    const hitStub = createStubCanvas2D();
    const hitList = drawBattleHitFx(
      hitStub.ctx,
      {
        actor: { x: 66, y: 90, footY: 116, scale: 0.55 },
        target: { x: 174, y: 44, footY: 62, scale: 0.55 },
        elapsedMs: 70,
        typeId: 'fire',
        ranged: false,
        effectiveness: 200,
        ko: true,
        seed: 'hit-test',
      },
      { width: 240, height: 135 },
      { maxFlashAlpha: 0.24 },
    );
    expect(hitList.recipe).toBe('cast_burst');
    expect(hitList.items.length).toBeGreaterThan(0);
    expect(hitStub.calls.length).toBeGreaterThan(0);
    expect(hitStub.getSaveDepth()).toBe(0);
  });
});

describe('FX architecture & zero-dependency invariants', () => {
  test('src/browser/fx has zero runtime circular dependencies, zero pixi/third-party deps, and is not imported by rules', () => {
    const fxFiles = collectTsFiles(FX_DIR);
    expect(fxFiles.length).toBeGreaterThanOrEqual(9);
    const { selfLoops, sccs } = findRuntimeCycles(FX_DIR, fxFiles);
    expect(selfLoops).toEqual([]);
    expect(sccs).toEqual([]);

    for (const file of fxFiles) {
      const text = readFileSync(path.join(FX_DIR, file), 'utf8');
      expect(text, file).not.toMatch(/['"]pixi\.js['"]|@pixi\//);
    }

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies?.['pixi.js']).toBeUndefined();

    // Ensure rule/content/AI layers never depend on src/browser/fx.
    for (const dir of ['src/core', 'src/content', 'src/ai']) {
      for (const file of collectTsFiles(path.join(REPO_ROOT, dir))) {
        const text = readFileSync(path.join(REPO_ROOT, dir, file), 'utf8');
        expect(text, `${dir}/${file}`).not.toMatch(/browser\/fx/);
      }
    }
  });
});
