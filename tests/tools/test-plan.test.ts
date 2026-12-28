import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import viteConfig from '../../vite.config.ts';
import { ALWAYS_SPECS, MOBILE_LEGACY, BALANCE_KNOBS, COST, FULL_TRIGGERS, PROD_TRIGGERS, SPEC_RULES, VITEST_TEXT_DEPENDENCIES } from '../../tools/test-plan-map.ts';
import { BROWSER_SPECS, buildGraph, closure, globToRegExp, loadContext, orderByWeight, parseCli, planFor, planSteps, REPO_ROOT,
  resolveVitestWorkers, RULE_ENTRIES, smokeChunk, VITEST_INCLUDE } from '../../tools/test-plan.ts';
import type { Plan } from '../../tools/test-plan.ts';
import { leaderBalanceCases } from '../../tools/leader-balance.ts';
import { checkSignature, compareSmoke, parseSmokeArgs, QUICK_CASES, SMOKE_CASES, SMOKE_ROTATIONS, smokeConfig, supportedVersions } from '../../tools/smoke-parallel.ts';

const context = loadContext(REPO_ROOT);
const files = [...context.graph.files];
const plan = (changed: string[], options = {}): Plan => planFor(context, { label: 'test', base: null, files: changed }, options);
const specs = (p: Plan): string[] => p.playwright.specs === 'all' ? ['all'] : p.playwright.specs.map(spec => spec.replace('tests/browser/', ''));
const always = ALWAYS_SPECS;
const scratch = mkdtempSync(join(tmpdir(), 'test-plan-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('tiers', () => {
  test('UI-only change: no smoke, no balance, mapped specs plus the always-run set, related vitest only', () => {
    const p = plan(['src/browser/render/scene.ts']);
    expect(p.tier).toBe('scoped');
    expect(p.smoke.run).toBe(false);
    expect(p.smoke.why).toMatch(/cannot change/);
    expect(p.balance.recommend).toBe(false);
    expect(specs(p)).toEqual(expect.arrayContaining(['map.spec.ts', 'map-25d.spec.ts', 'selection.spec.ts', 'combat-presentation.spec.ts', 'waypoints.spec.ts', 'performance.spec.ts', ...always]));
    expect(specs(p)).not.toContain('audit.spec.ts');
    expect(p.vitest.files).toContain('tests/core/render-scene.test.ts');
    expect(p.vitest.files).not.toContain('tests/core/combat-math.test.ts');
    expect(p.prod.run).toBe(false);
    expect(p.lint).toMatchObject({ tsc: true, eslint: ['src/browser/render/scene.ts'], build: true });
  });

  test('stylesheet change: visual specs and the production e2e, no smoke', () => {
    const p = plan(['src/ui-icons.css']);
    expect(specs(p)).toEqual(expect.arrayContaining(['ui-icons.spec.ts', 'ui-painted.spec.ts', 'map-25d.spec.ts', ...always]));
    expect(p.prod.run).toBe(true);
    expect(p.smoke.run).toBe(false);
    expect(p.lint.eslint).toEqual([]);
  });

  test('guide change maps to the guide specs', () => {
    expect(specs(plan(['src/guide/sections.ts']))).toEqual(expect.arrayContaining(['guide.spec.ts', 'civ-glossary.spec.ts']));
  });

  test('core rule change: smoke for v30, related vitest, balance sweep recommended (never run)', () => {
    const p = plan(['src/core/combat-math.ts']);
    expect(p.smoke).toMatchObject({ run: true, versions: [30], proven: true, ruleFiles: ['src/core/combat-math.ts'] });
    expect(p.smoke).toMatchObject({ tier: 'quick', cases: QUICK_CASES });
    expect(p.smoke.merge.versions).toEqual([30]);
    expect(plan(['src/core/combat-math.ts'], { merge: true }).smoke).toMatchObject({ tier: 'merge', cases: Array.from({ length: SMOKE_CASES }, (_, i) => i) });
    expect(plan(['src/core/combat-math.ts'], { full: true }).smoke.tier).toBe('merge');
    expect(plan(['tools/test-plan.ts']).smoke).toMatchObject({ tier: 'quick', versions: [30] });
    expect(p.vitest.files).toContain('tests/core/combat-math.test.ts');
    expect(p.vitest.files.length).toBeLessThan(p.vitest.total);
    expect(p.vitest.files).not.toContain('tests/core/hex.test.ts');
    expect(p.balance.recommend).toBe(true);
    expect(p.balance.command).toMatch(/balance-sweep\.ts --param balance\.city/);
    expect(planSteps(p).filter(step => step.command === process.execPath).map(step => step.args.join(' ')).join('\n')).not.toMatch(/balance-run|preset gate/);
    expect(specs(p)).toEqual(expect.arrayContaining(['combat.spec.ts', 'strength.spec.ts', ...always]));
  });

  test('AI change: smoke for v30, AI knobs for the sweep', () => {
    const p = plan(['src/ai/war-plan.ts']);
    expect(p.smoke.versions).toEqual([30]);
    expect(p.balance.params.some(param => param.startsWith('ai.'))).toBe(true);
    expect(p.vitest.files).toEqual(expect.arrayContaining(['tests/ai/war-continuity.test.ts']));
  });

  test('docs only: nothing runs', () => {
    const p = plan(['docs/tech/rendering.md', 'README.md', 'tools/README.md']);
    expect(p.tier).toBe('docs');
    expect(planSteps(p)).toEqual([]);
    expect(p.notes.join()).toMatch(/docs only/);
  });

  test('a markdown file the page serves is not docs', () => {
    const p = plan(['public/buildings/README.md']);
    expect(p.tier).toBe('scoped');
    expect(specs(p)).toContain('ui-icons.spec.ts');
  });

  test('config, lockfile or the planner itself: the full gate', () => {
    for (const file of ['package.json', 'package-lock.json', 'tsconfig.core.json', 'eslint.config.js', 'vite.config.ts', 'playwright.prod.config.ts',
      'tools/test-plan.ts', 'tools/test-plan-map.ts', 'tools/smoke-parallel.ts', 'tools/remote-sim.ts', 'tools/remote-shard.ts']) {
      const p = plan([file]);
      expect(p.tier, file).toBe('full');
      expect(p.vitest.files).toBe('all');
      expect(p.playwright.specs).toBe('all');
      expect(p.prod.run).toBe(true);
      expect(p.smoke.versions).toEqual([30]);
      expect(p.lint).toMatchObject({ tsc: true, eslint: 'all', build: true });
    }
    expect(plan(['src/core/hex.ts'], { release: true }).notes.join()).toMatch(/balance-run\.ts --preset gate/);
  });

  test('unknown file: a wider tier, never nothing', () => {
    const p = plan(['scripts/deploy.sh']);
    expect(p.tier).toBe('scoped');
    expect(p.vitest.files).toBe('all');
    expect(p.lint).toMatchObject({ tsc: true, build: true });
    expect(specs(p)).toEqual(expect.arrayContaining(always.map(spec => spec)));
    expect(p.smoke.run).toBe(false);
    expect(p.notes.join()).toMatch(/unknown paths/);
  });

  test('unmapped client file runs every spec and asks for a mapping', () => {
    const p = plan(['src/browser/brand-new-panel.ts']);
    expect(p.playwright.specs).toBe('all');
    expect(p.notes.join()).toMatch(/no mapping/);
  });

  test('tool and test changes: only what imports them', () => {
    const p = plan(['tools/balance-report.ts']);
    expect(p.vitest.files).toEqual(expect.arrayContaining(['tests/tools/balance-report.test.ts']));
    expect(p.vitest.files).not.toContain('tests/core/combat.test.ts');
    expect(p.playwright.specs).toEqual([]);
    expect(p.smoke.run).toBe(false);
    expect(p.lint.build).toBe(false);
    expect(plan(['tools/statistics.ts']).smoke.run).toBe(true);
    expect(plan(['tests/core/hex.test.ts']).vitest.files).toEqual(['tests/core/hex.test.ts']);
    const spec = plan(['tests/browser/ui.ts']);
    expect(specs(spec)).toEqual(expect.arrayContaining(['shell.spec.ts', 'map.spec.ts']));
  });

  test('smoke harness change runs smoke', () => {
    expect(plan(['tools/leader-balance.ts']).smoke).toMatchObject({ run: true, versions: [30] });
  });
});

describe('import graph', () => {
  test('type-only imports carry no edge; mixed imports, dynamic imports, new URL data files, html and css do', () => {
    const root = join(scratch, 'graph');
    const write = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
    write('src/a.ts', "import type { T } from './types.ts';\nimport { type U, v } from './mixed.ts';\nexport type { W } from './w.ts';\nconst lazy = () => import('./lazy.ts');\nconst data = new URL('./data.json', import.meta.url);\nconst dir = new URL(`../public/sprites/${1}.png`, import.meta.url);\n");
    write('src/types.ts', ''); write('src/mixed.ts', ''); write('src/w.ts', ''); write('src/lazy.ts', ''); write('src/data.json', '{}'); write('public/sprites/1.png', '');
    write('index.html', '<link rel="stylesheet" href="./src/s.css"><script type="module" src="/src/a.ts"></script>');
    write('src/s.css', "@import './t.css';"); write('src/t.css', '');
    write('tests/x.spec.ts', "const path = '/src/lazy.ts';");
    const graph = buildGraph(root, ['src/a.ts', 'src/types.ts', 'src/mixed.ts', 'src/w.ts', 'src/lazy.ts', 'src/data.json', 'public/sprites/1.png', 'index.html', 'src/s.css', 'src/t.css', 'tests/x.spec.ts']);
    expect([...graph.edges.get('src/a.ts')!].sort()).toEqual(['src/data.json', 'src/lazy.ts', 'src/mixed.ts']);
    expect([...graph.prefixes.get('src/a.ts')!]).toEqual(['public/sprites/']);
    expect([...closure(graph, ['index.html']).files].sort()).toEqual(['index.html', 'src/a.ts', 'src/data.json', 'src/lazy.ts', 'src/mixed.ts', 'src/s.css', 'src/t.css']);
    expect(closure(graph, ['tests/x.spec.ts']).files.has('src/lazy.ts')).toBe(false);
    expect(closure(graph, ['tests/x.spec.ts'], true).files.has('src/lazy.ts')).toBe(true);
  });

  test('the rule closure holds core, content, AI and the smoke harness, and no client code', () => {
    const rules = closure(context.graph, RULE_ENTRIES).files;
    for (const file of ['tools/leader-balance.ts', 'src/core/step.ts', 'src/ai/plan.ts', 'src/content/units.ts', 'src/content/roster-v26-data.ts']) expect(rules.has(file), file).toBe(true);
    expect([...rules].filter(file => /^(src\/(browser|app|guide|audit|editor|network)|server)\//.test(file) || file.endsWith('.css'))).toEqual([]);
  });

  test('globs: * stays in a segment, ** crosses them', () => {
    expect(globToRegExp('src/*.css').test('src/a.css')).toBe(true);
    expect(globToRegExp('src/*.css').test('src/x/a.css')).toBe(false);
    expect(globToRegExp('src/browser/**').test('src/browser/render/painted/fog.ts')).toBe(true);
    expect(globToRegExp('**/*.md').test('README.md')).toBe(true);
    expect(globToRegExp('map*.spec.ts').test('map-25d.spec.ts')).toBe(true);
  });
});

describe('mapping table stays honest', () => {
  const browserSpecs = files.filter(file => globToRegExp(BROWSER_SPECS).test(file)).map(file => file.replace('tests/browser/', ''));
  const any = (glob: string, pool: string[]) => pool.some(file => globToRegExp(glob).test(file));

  test('every source glob in the tables matches an existing file', () => {
    const globs = [...SPEC_RULES.flatMap(rule => rule.files), ...PROD_TRIGGERS, ...VITEST_TEXT_DEPENDENCIES.flatMap(rule => [...rule.files, ...rule.tests]),
      ...BALANCE_KNOBS.flatMap(rule => rule.files)];
    expect(globs.filter(glob => !any(glob, files))).toEqual([]);
    expect(['package.json', 'package-lock.json', 'tsconfig*.json', 'eslint.config.js', 'vite.config.ts', 'playwright*.config.ts', 'tools/test-plan.ts']
      .filter(glob => !FULL_TRIGGERS.includes(glob) || !any(glob, files))).toEqual([]);
  });

  test('every spec glob matches an existing browser spec', () => {
    expect([...ALWAYS_SPECS, ...SPEC_RULES.flatMap(rule => rule.specs)].filter(glob => !any(glob, browserSpecs))).toEqual([]);
  });

  test('no browser spec is orphaned: each is in the always-run set or reachable from a non-catch-all mapping', () => {
    const mapped = new Set(SPEC_RULES.filter(rule => !rule.specs.includes('*.spec.ts')).flatMap(rule => rule.specs).concat(ALWAYS_SPECS)
      .flatMap(glob => browserSpecs.filter(spec => globToRegExp(glob).test(spec))));
    expect(browserSpecs.length).toBeGreaterThan(60);
    expect(browserSpecs.filter(spec => !mapped.has(spec))).toEqual([]);
  });

  test('vitest include globs match vite.config.ts', () => {
    expect((viteConfig as { test?: { include?: string[] } }).test?.include).toEqual(VITEST_INCLUDE);
  });
});

describe('CLI and smoke runner', () => {
  test('arguments', () => {
    expect(parseCli(['--files', 'a.ts', 'b.css', '--json'])).toMatchObject({ files: ['a.ts', 'b.css'], json: true });
    expect(() => parseCli(['--smoke-versions', '29'])).toThrow(/30/);
    expect(parseCli(['--commit', 'abc', '--run', '--smoke-versions', '30'])).toMatchObject({ commit: 'abc', run: true, smokeVersions: [30] });
    expect(parseCli(['--merge', '--pw-workers=2', '--smoke-workers=4'])).toMatchObject({ merge: true, pwWorkers: 2, smokeWorkers: 4 });
    for (const value of ['27', '28', '29', '27-30', '30,30', '30-29']) {
      expect(() => parseSmokeArgs(['--versions', value])).toThrow(/30/);
      expect(() => parseSmokeArgs(['--allow-diff', value])).toThrow(/30/);
    }
    expect(parseCli(['--vitest-workers', '3'])).toMatchObject({ vitestWorkers: 3 });
    expect(() => parseCli(['--vitest-workers', '0'])).toThrow();
    const previousWorkers = process.env.VITEST_MAX_WORKERS;
    try {
      delete process.env.VITEST_MAX_WORKERS;
      expect(COST.vitestWorkers).toBe(4);
      expect(resolveVitestWorkers(undefined, undefined)).toBe(COST.vitestWorkers);
      process.env.VITEST_MAX_WORKERS = '2';
      expect(resolveVitestWorkers()).toBe(2);
      process.env.VITEST_MAX_WORKERS = '5';
      expect(resolveVitestWorkers()).toBe(5);
      expect(resolveVitestWorkers(3)).toBe(3);
    } finally {
      if (previousWorkers === undefined) delete process.env.VITEST_MAX_WORKERS;
      else process.env.VITEST_MAX_WORKERS = previousWorkers;
    }
    expect(process.env.VITEST_MAX_WORKERS).toBe(previousWorkers);
    expect(resolveVitestWorkers(undefined, '2')).toBe(2);
    expect(resolveVitestWorkers(6, '2')).toBe(6);
    expect(() => resolveVitestWorkers(0, undefined)).toThrow();
    expect(() => parseCli(['--commit', 'a', '--files', 'x'])).toThrow();
    expect(() => parseCli(['--bogus'])).toThrow();
    expect(parseSmokeArgs(['--versions', '30', '--workers', '3', '--allow-diff', '30'], 64)).toMatchObject({ versions: [30], workers: 3, allowDiff: [30], base: 'main' });
    expect(parseSmokeArgs(['--no-base'], 64)).toMatchObject({ base: null, versions: 'all', workers: 16, cases: 'all' });
    expect(() => parseSmokeArgs(['--workers', '0'])).toThrow();
  });

  test('the parallel smoke reproduces tools/district-smoke.ts (configuration, cases, file format)', () => {
    expect(() => checkSignature(REPO_ROOT)).not.toThrow();
    expect(supportedVersions(REPO_ROOT)).toEqual([30]);
    expect(context.supported).toEqual([30]);
    expect(Object.keys(smokeConfig(30))).toEqual(['seeds', 'seedStart', 'expansionVersion', 'eraProgression', 'gameplayVersion', 'roundLimit', 'width', 'height']);
  });

  test('smoke comparison is byte-for-byte, both directions', () => {
    const a = join(scratch, 'a'), b = join(scratch, 'b');
    mkdirSync(a); mkdirSync(b);
    writeFileSync(join(a, 'config.json'), '{}'); writeFileSync(join(b, 'config.json'), '{}');
    writeFileSync(join(a, 'g1.json'), '{"status":"completed"}'); writeFileSync(join(b, 'g1.json'), '{"status":"completed"} ');
    writeFileSync(join(b, 'g2.json'), '{}');
    expect(compareSmoke(a, b)).toEqual({ identical: 1, total: 3, differ: ['g1.json', 'g2.json'] });
    expect(compareSmoke(b, a, true)).toEqual({ identical: 1, total: 2, differ: ['g1.json'] });
  });

  test('steps: changed-file eslint, explicit vitest files, Playwright with few workers, smoke against the base', () => {
    const p = planFor(context, { label: 't', base: 'abc123', files: ['src/content/stone-evolutions.ts'] });
    const steps = planSteps(p, { pwWorkers: 2, vitestWorkers: 3 }).map(step => `${step.name}: ${step.args.join(' ')}`);
    expect(steps.find(step => step.startsWith('eslint'))).toMatch(/eslint --no-warn-ignored src\/content\/stone-evolutions\.ts$/);
    expect(steps.find(step => step.startsWith('vitest'))).toMatch(/vitest run --maxWorkers=3 /);
    expect(steps.find(step => step.startsWith('playwright'))).toMatch(/--workers=2/);
    expect(orderByWeight(['tests/core/hex.test.ts', 'tests/tools/leader-balance.test.ts', 'tests/ai/memory.test.ts'], COST.vitestHeavy))
      .toEqual(['tests/tools/leader-balance.test.ts', 'tests/ai/memory.test.ts', 'tests/core/hex.test.ts']);
    const full = planFor(context, { label: 't', base: 'abc123', files: ['tools/test-plan.ts'] });
    const fullSteps = planSteps(full, {
      vitestWorkers: 4,
      allVitestFiles: ['tests/core/hex.test.ts', 'tests/tools/leader-balance.test.ts'],
    });
    expect(fullSteps.find(step => step.name === 'vitest')?.args).toEqual(['vitest', 'run', '--maxWorkers=4', 'tests/tools/leader-balance.test.ts', 'tests/core/hex.test.ts']);
    expect(fullSteps.find(step => step.name === 'playwright')?.args).toEqual(['playwright', 'test', '--workers=3']);
    const quickChunk = smokeChunk(QUICK_CASES.length * COST.smokeRuns);
    expect(steps.find(step => step.startsWith('smoke'))).toMatch(new RegExp(`^smoke QUICK .*tools/smoke-parallel\\.ts --versions 30 --cases quick --base abc123 --chunk ${quickChunk}$`));
    const merge = planFor(context, { label: 't', base: 'abc123', head: 'def456', files: ['src/content/stone-evolutions.ts'] }, { merge: true });
    const mergeStep = planSteps(merge).find(step => step.name.startsWith('smoke'))!;
    const mergeChunk = smokeChunk(SMOKE_CASES * COST.smokeRuns);
    expect(mergeStep.args.join(' ')).toBe(`tools/smoke-parallel.ts --versions 30 --base abc123 --head def456 --chunk ${mergeChunk}`);
    expect(mergeStep.name).not.toMatch(/QUICK/);
  });

  test('the quick sample covers every rotation (so every smoke leader), seed and personality', () => {
    const cases = leaderBalanceCases(smokeConfig(30) as Parameters<typeof leaderBalanceCases>[0]).filter(match => match.rotation < SMOKE_ROTATIONS);
    expect(cases).toHaveLength(SMOKE_CASES);
    const quick = QUICK_CASES.map(index => cases[index]);
    expect(QUICK_CASES).toHaveLength(8);
    expect(new Set(quick.map(match => match.rotation)).size).toBe(SMOKE_ROTATIONS);
    expect(new Set(quick.map(match => match.seed))).toEqual(new Set(cases.map(match => match.seed)));
    expect(new Set(quick.map(match => match.personality))).toEqual(new Set(cases.map(match => match.personality)));
    const leaders = (list: typeof cases) => new Set(list.flatMap(match => Object.values(match.leaderBySeat)));
    expect(leaders(quick)).toEqual(leaders(cases));
    expect(new Set(cases.map(match => `${match.setup.width}x${match.setup.height}`)).size).toBe(1);
    expect(parseSmokeArgs(['--cases', 'quick'], 64).cases).toEqual(QUICK_CASES);
    expect(parseSmokeArgs(['--cases', '0-47'], 64).cases).toBe('all');
    expect(() => parseSmokeArgs(['--cases', '48'], 64)).toThrow();
  });
});

test('optional simulation advice escalates by impact without scheduling any balance jobs', () => {
  for (const file of ['src/ui-icons.css', 'src/browser/render/scene.ts', 'docs/tech/testing.md']) {
    expect(plan([file]).balance).toMatchObject({ level: 'none', actions: [], command: null });
  }
  const local = plan(['src/core/rivals.ts']);
  expect(local.balance).toMatchObject({ level: 'local', domains: ['rivals'] });
  expect(local.balance.actions.join(' ')).toMatch(/rivals\.test.*--cases.*defects.*signed matrix/);
  for (const p of [plan(['src/core/rivals.ts'], { merge: true }), plan(['src/core/step.ts']),
    plan(['src/core/rivals.ts', 'src/ai/war-plan.ts']), plan(['src/core/rivals.ts'], { release: true })]) {
    expect(p.balance.level).toBe('specialist');
    expect(planSteps(p).flatMap(step => step.args).filter(a => /^tools\/balance-/.test(a))).toEqual([]);
  }
});

test('manual advice keeps the output guard and limits the CPU pool independently', () => {
  for (const file of ['src/core/movement.ts', 'src/core/faith-legends.ts', 'src/core/rivals.ts', 'src/core/combat-math.ts', 'src/ai/war-plan.ts']) {
    const { balance } = plan([file]);
    const sample = balance.actions.find(action => action.includes('tools/balance-batch.ts'))!;
    expect(sample).toMatch(/--workers 2 --batch 2 .*sample-v\$GAMEPLAY/);
    for (const command of [sample, balance.command].filter((value): value is string => value !== null)) {
      expect(command).toMatch(/^node tools\/balance-.* --gameplay "\$\{GAMEPLAY:\?.*\}" .*--workers .*--out/);
      expect(command).not.toMatch(/--gameplay \d|flock|--batch 3/);
    }
    expect(balance.actions.join(' ')).toMatch(/--resume yes.*Limit simulation CPU separately/);
  }
});

test('only explicit full and release include the legacy phone suite', () => {
  for (const [opts, suite] of [[{}, 'desktop'], [{ merge: true }, 'desktop'], [{ full: true }, 'all'], [{ release: true }, 'all']] as const) {
    const steps = planSteps(plan(['package.json'], opts));
    expect(steps.find(s => s.name === 'playwright')?.env).toEqual({ CIV_E2E_SUITE: suite });
  }
  for (const name of ['390px', '360px', '381px', '375px', '390x844', 'painted portrait 390', 'map-citadel.spec.ts touch comparison changes']) {
    expect(MOBILE_LEGACY.test(name)).toBe(true);
  }
  for (const name of ['844x390', 'portrait field finish a turn and rotate', 'map-citadel.spec.ts unscouted ownership', 'selected unit 1280px']) {
    expect(MOBILE_LEGACY.test(name)).toBe(false);
  }
});

test('remote flags only reach an already selected smoke step', () => {
  const opts = parseCli(['--remote-hosts', 'a,b', '--fallback-local', '--smoke-workers', '12']);
  const rule = plan(['src/core/combat-math.ts']);
  expect(planSteps(rule, opts).find(s => s.name.startsWith('smoke'))?.args.slice(-3)).toEqual(['--remote-hosts', 'a,b', '--fallback-local']);
  expect(planSteps(plan(['src/ui-icons.css']), opts).flatMap(s => s.args)).not.toContain('--remote-hosts');
  expect(() => plan(['src/ui-icons.css'], { smokeVersions: [30] })).toThrow(/closure/);
  expect(() => parseCli(['--pw-workers', '0'])).toThrow(/positive/);
  expect(() => parseCli(['--smoke-workers', 'NaN'])).toThrow(/positive/);
  expect(() => parseSmokeArgs(['--chunk', '0'])).toThrow();
  expect(() => parseSmokeArgs(['--cases', '4-1'])).toThrow();
});
