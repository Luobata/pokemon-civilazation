import { expect, test } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { cpus, platform, release } from 'node:os';
import { dirname } from 'node:path';
import { reachableFixture, verifyImportedReplay } from './fixtures/reachable.ts';
import { generateRealGame, realGameSave } from './fixtures/real-game.ts';
import type { RealGameOptions } from './fixtures/real-game.ts';
import { checkJournal } from './fixtures/performance-rejections.ts';
import { openDevDrawer } from './ui.ts';

const scenarios = [
  { name: 'default-384', seed: 7, width: 24 as const, height: 16 as const },
  { name: 'standard-600', seed: 8, width: 30 as const, height: 20 as const },
  { name: 'large-1040', seed: 9, width: 40 as const, height: 26 as const },
  { name: 'dense-105-units', seed: 8, width: 40 as const, height: 26 as const },
];

test.use({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });

test('measure Canvas2D draw time in four reachable late-game scenes including 100 visible units', async ({ page, browser }) => {
  // The full-viewport canvas at DPR 2 now draws ~60% more pixels. Keep all scenes and all 240 samples.
  test.setTimeout(1_200_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const results = [];
  // Standalone alternating comparison replays exactly the dense painted workload below.
  // Repository gates always exercise all four scenarios and every original group.
  const paired = process.env.PAINTED_COMPARE === '1';
  for (const scenario of paired ? scenarios.slice(-1) : scenarios) {
    const dense = scenario.name === 'dense-105-units' ? reachableFixture('dense') : null;
    const options: RealGameOptions = { ...scenario, expansionVersion: 1, leaderIds: ['oak', 'lance', 'jenny', 'joy'], personalities: ['expansion', 'expansion', 'expansion', 'expansion'] };
    const game = dense ? null : generateRealGame(options);
    if (game) {
      expect(game.finalState.outcome).not.toBeNull();
      // D38. The independent authority and official-session audit is in
      // tests/tools/rejections.test.ts, outside every timed draw loop.
      checkJournal(scenario.name, game, options);
      if (scenario.name !== 'standard-600' && scenario.name !== 'large-1040') expect(game.invalid).toBe(0);
      expect(game.maxUnits).toBeGreaterThanOrEqual(40);
    }
    const saved = dense ? dense.save : realGameSave(game!, true);
    const peakState = dense ? dense.state : game!.maxState;
    await page.goto(`/?dev=1&seed=${scenario.seed}`);
    await page.locator('#import-save').setInputFiles({ name: `${scenario.name}.json`, mimeType: 'application/json', buffer: Buffer.from(saved) });
    await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 120_000 });
    await verifyImportedReplay(page, saved);
    if (await page.locator('#gameover-close').isVisible()) await page.locator('#gameover-close').click();
    if (await page.locator('#reject-peace').isVisible()) await page.locator('#reject-peace').click();
    await page.locator('#fit').click();
    await openDevDrawer(page);
    if (await page.locator('#god').isEnabled()) await page.locator('#god').check();
    await expect(page.locator('#frame-metrics')).toContainText('p95');
    const measured = await page.evaluate(async ({ combat, paired }) => {
      const mainPath = '/src/browser/main.ts', renderPath = '/src/browser/render/index.ts', benchmarkPath = '/src/browser/render/benchmark.ts';
      const { camera, developerAdapter } = await import(mainPath);
      const { createMapRenderer, applyRenderMode } = await import(renderPath);
      const cameraPath = '/src/browser/camera.ts', { fitCamera } = await import(cameraPath);
      const { combatBenchmarkFrames, eventBenchmarkFrames } = await import(benchmarkPath);
      const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
      const view = developerAdapter.getDebugView();
      const stats = (durations: number[]) => {
        const sorted = [...durations].sort((a, b) => a - b);
        return { samples: durations.length, mean: durations.reduce((sum, value) => sum + value, 0) / durations.length,
          p50: sorted[Math.ceil(sorted.length * .50) - 1], p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1)! };
      };
      type Frames = ReturnType<typeof combatBenchmarkFrames>;
      /** 20 warm-up + 240 measured frames; `pan` moves the camera one pixel per frame (cache miss every frame); `frames`: combat effects per frame. */
      const measure = (cacheLayers: boolean, pan: boolean, input = view, frames?: Frames, mode: 'flat' | '25d' | 'painted' = 'flat', from = camera, mini = false) => {
        const renderer = createMapRenderer(canvas, { cacheLayers, mode, ...(mini ? { citadels: () => true } : {}) }), durations: number[] = [];
        for (let frame = 0; frame < 260; frame++) {
          const started = performance.now();
          renderer.render({ view: input, camera: pan ? { ...from, x: from.x + frame } : from, animation: frames?.[frame % frames.length] });
          if (frame >= 20) durations.push(performance.now() - started);
        }
        return stats(durations);
      };
      const uncached = paired ? {} : measure(false, false), cachedStill = paired ? undefined : measure(true, false), cachedPan = paired ? undefined : measure(true, true);
      // Combat effects (handoff-combat-presentation §4): four simultaneous battles between visible units, sampled across
      // their whole length, on the scene as loaded and with the map drawn east-west wrapped (render input only; the game is untouched).
      let combatEffects;
      if (combat && !paired) {
        const frames = combatBenchmarkFrames(view.units, view.map, 4, 260);
        const wrapped = { ...view, map: { ...view.map, wrap: true as const } };
        combatEffects = { effectsPerFrame: Math.max(...frames.map((frame: { effects: unknown[] }) => frame.effects.length)),
          direct: measure(false, false, view, frames), cachedStill: measure(true, false, view, frames),
          wrappedDirect: measure(false, false, wrapped, frames), wrappedCachedStill: measure(true, false, wrapped, frames) };
      }
      // Batch 3 (V8–V11): big-event pulses, era forms, a wonder pillar and a night cross-fade, on the wrapped map.
      let eventEffects;
      if (combat && !paired) {
        const frames = eventBenchmarkFrames(view.units, 260);
        const wrapped = { ...view, map: { ...view.map, wrap: true as const } };
        eventEffects = { effectsPerFrame: Math.max(...frames.map((frame: { effects: unknown[] }) => frame.effects.length)),
          wrappedDirect: measure(false, false, wrapped, frames), wrappedCachedStill: measure(true, false, wrapped, frames) };
      }
      // ui-25d prototype: the same scene drawn in 2.5D (world tilt set for the measurement only, then restored).
      let projection25d;
      if (combat && !paired) {
        applyRenderMode('25d');
        const fitted = fitCamera(view.map, canvas.clientWidth, canvas.clientHeight);
        projection25d = { direct: measure(false, false, view, undefined, '25d', fitted), cachedStill: measure(true, false, view, undefined, '25d', fitted),
          cachedPan: measure(true, true, view, undefined, '25d', fitted) };
        applyRenderMode('flat');
      }
      // art-gameplay-next.md phase 2: 绘卷 (painted) theme on the same dense scene (direct, cached still, cached pan and animated ambient layer).
      let painted, paintedMini;
      if (combat) {
        applyRenderMode('painted');
        const { loadMapArt, originalTowns } = await import('/src/browser/render/painted/map-art.ts' as string);
        await loadMapArt();
        const fitted = fitCamera(view.map, canvas.clientWidth, canvas.clientHeight);
        const ambientFrames = Array.from({ length: 260 }, (_, index) => ({ poses: [], effects: [], ambient: index * 34 })) as unknown as Frames;
        const group = (mini: boolean) => ({
          cachedStill: measure(true, false, view, undefined, 'painted', fitted, mini),
          cachedPan: measure(true, true, view, undefined, 'painted', fitted, mini),
          cachedAmbient: measure(true, false, view, ambientFrames, 'painted', fitted, mini),
        });
        const { loadCitadels } = await import('/src/browser/render/painted/citadel.ts' as string);
        const complete = createMapRenderer(canvas, { mode: 'painted', citadels: () => true });
        complete.render({ view, camera: fitted });
        await loadCitadels();
        complete.render({ view, camera: fitted });
        await originalTowns?.();
        painted = { ...group(false), ...(!paired ? { direct: measure(false, false, view, undefined, 'painted', fitted) } : {}) };
        paintedMini = group(true);
        applyRenderMode('flat');
      }
      return {
        mapTiles: view.map.tiles.length,
        visibleUnits: view.units.length,
        // Top-level figures stay comparable with earlier reports: every layer drawn directly.
        ...uncached,
        cachedStill, cachedPan, ...(combatEffects ? { combatEffects } : {}), ...(projection25d ? { projection25d } : {}),
        ...(painted ? { painted, paintedMini } : {}), ...(eventEffects ? { eventEffects } : {}),
        dpr: window.devicePixelRatio,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        userAgent: navigator.userAgent,
      };
    }, { combat: Boolean(dense), paired });
    if (dense) expect(measured.visibleUnits).toBeGreaterThanOrEqual(100);
    if (dense && !paired) expect(measured.combatEffects!.effectsPerFrame).toBeGreaterThan(4);
    if (dense && !paired) expect(measured.eventEffects!.effectsPerFrame).toBeGreaterThanOrEqual(6);
    if (dense) expect(measured.painted!.cachedStill.p95).toBeGreaterThan(0);
    if (dense) expect(measured.painted!.cachedAmbient.p95).toBeGreaterThan(0);
    if (dense) expect(measured.paintedMini!.cachedPan.samples).toBe(240);
    results.push({ scenario: scenario.name, seed: scenario.seed, round: peakState.round,
      commandSeq: peakState.commandSeq, gameplayVersion: peakState.setup.gameplayVersion,
      invalid: game?.invalid ?? null, rejections: game?.rejections ?? null, expansionVersion: peakState.setup.expansionVersion,
      contentVersion: peakState.contentVersion, ...measured });
    expect(errors).toEqual([]);
  }
  const output = {
    measuredAt: new Date().toISOString(),
    environment: { platform: platform(), release: release(), cpu: cpus()[0]?.model, chromium: browser.version(),
      node: process.version, playwrightDeviceScaleFactor: 2 },
    method: 'Accepted commands replayed identically in Node and Chromium; peak map-unit state loaded through the normal save importer; god view with the full map fitted into the viewport; synchronous Canvas2D CPU draw duration, excluding GPU presentation and frame scheduling; 20 warm-up + 240 measured drawMap calls.',
    results,
  };
  const perfOut = process.env.M6_PERF_OUTPUT ?? 'test-results/m6-perf-results.json';
  await mkdir(dirname(perfOut), { recursive: true });
  await writeFile(perfOut, JSON.stringify(output, null, 2));
});
