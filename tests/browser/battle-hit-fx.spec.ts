// Route B step 5 browser verification: game-kit unmodified core.json battle-hit recipes played
// via the thin Canvas 2D adapter in both the battle replay viewer (#bv-canvas) and map combat hits (#map).
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { BattleReplay } from '../../src/browser/battle-replay.ts';
import type { Hex } from '../../src/core/hex.ts';
import { attackFixture } from './fixtures/combat-presentation.ts';
import { verifyImportedReplay } from './fixtures/reachable.ts';

const shots = `${process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots'}/battle-hit-fx`;
mkdirSync(shots, { recursive: true });
test.use({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });

interface FxCanvasStats {
  radialGradients: number;
  ellipses: number;
  strokes: number;
  fills: number;
  lighterDraws: number;
}

async function spyCanvasFx(page: Page, canvasId: string) {
  await page.addInitScript(targetId => {
    const win = window as unknown as {
      __fxStats: FxCanvasStats;
      __resetFxStats: () => void;
    };
    const blank = (): FxCanvasStats => ({ radialGradients: 0, ellipses: 0, strokes: 0, fills: 0, lighterDraws: 0 });
    win.__fxStats = blank();
    win.__resetFxStats = () => { win.__fxStats = blank(); };
    const proto = CanvasRenderingContext2D.prototype;

    const origGrad = proto.createRadialGradient;
    proto.createRadialGradient = function (this: CanvasRenderingContext2D, x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) {
      if (this.canvas?.id === targetId) win.__fxStats.radialGradients++;
      return origGrad.call(this, x0, y0, r0, x1, y1, r1);
    };
    const origEllipse = proto.ellipse;
    proto.ellipse = function (this: CanvasRenderingContext2D, ...args: Parameters<CanvasRenderingContext2D['ellipse']>) {
      if (this.canvas?.id === targetId) win.__fxStats.ellipses++;
      return origEllipse.apply(this, args);
    };
    const origStroke = proto.stroke as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
    proto.stroke = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      if (this.canvas?.id === targetId) {
        win.__fxStats.strokes++;
        if (this.globalCompositeOperation === 'lighter') win.__fxStats.lighterDraws++;
      }
      return origStroke.apply(this, args);
    } as CanvasRenderingContext2D['stroke'];
    const origFill = proto.fill as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
    proto.fill = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      if (this.canvas?.id === targetId) {
        win.__fxStats.fills++;
        if (this.globalCompositeOperation === 'lighter') win.__fxStats.lighterDraws++;
      }
      return origFill.apply(this, args);
    } as CanvasRenderingContext2D['fill'];
    const origFillRect = proto.fillRect;
    proto.fillRect = function (this: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
      if (this.canvas?.id === targetId && this.globalCompositeOperation === 'lighter') {
        win.__fxStats.lighterDraws++;
      }
      return origFillRect.call(this, x, y, w, h);
    };
  }, canvasId);
}

const PILOT_REPLAY: BattleReplay = {
  key: 'pilot:game-kit-fx',
  kind: 'gym',
  title: 'game-kit 战斗命中特效试点',
  victory: true,
  outcome: '跨项目配方验证完成',
  battles: [{
    title: '配方验证对战',
    arena: 'league',
    homeName: '你的队伍',
    awayName: '馆主队伍',
    rounds: 3,
    winner: 'home',
    format: 'relay',
    lead: { home: 'h1', away: 'a1' },
    home: [
      { id: 'h1', speciesId: 'charizard', typeIds: ['fire', 'flying'], side: 'home', hp: 120, maxHp: 120, ranged: false },
      { id: 'h2', speciesId: 'pikachu', typeIds: ['electric'], side: 'home', hp: 90, maxHp: 90, ranged: true },
      { id: 'h3', speciesId: 'blastoise', typeIds: ['water'], side: 'home', hp: 130, maxHp: 130, ranged: true },
    ],
    away: [
      { id: 'a1', speciesId: 'venusaur', typeIds: ['grass', 'poison'], side: 'away', hp: 140, maxHp: 140, ranged: false },
    ],
    strikes: [
      // Strike 0: melee normal -> melee_slash (FIRE)
      { round: 1, attackerId: 'h1', defenderId: 'a1', damage: 35, effectiveness: 100, hpBefore: 140, hpAfter: 105, typeId: 'fire', fainted: false },
      // Strike 1: ranged normal -> ranged_shot (ELECTRIC)
      { round: 2, attackerId: 'h2', defenderId: 'a1', damage: 30, effectiveness: 100, hpBefore: 105, hpAfter: 75, typeId: 'electric', fainted: false },
      // Strike 2: super-effective KO -> cast_burst (WATER)
      { round: 3, attackerId: 'h3', defenderId: 'a1', damage: 75, effectiveness: 200, hpBefore: 75, hpAfter: 0, typeId: 'water', fainted: true },
    ],
  }],
};

test('battle viewer plays unmodified game-kit melee_slash, ranged_shot, and cast_burst recipes on battle hits with visible pixel diff', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(String(err)));
  await spyCanvasFx(page, 'bv-canvas');
  await page.goto('/?seed=1');
  await expect(page.locator('#map')).toBeVisible();

  const starts = await page.evaluate(async replay => {
    const path = '/src/browser/battle-viewer.ts';
    const mod = await import(path);
    const plan = mod.planReplay(replay);
    mod.openBattleViewer(replay);
    return plan.starts as number[];
  }, PILOT_REPLAY);

  const viewer = page.locator('#battle-viewer');
  await expect(viewer).toBeVisible();

  const cases = [
    { strikeBeat: 1, impactOffset: 340, expectedRecipe: 'melee_slash', shot: 'viewer-melee-slash.png' },
    { strikeBeat: 2, impactOffset: 420, expectedRecipe: 'ranged_shot', shot: 'viewer-ranged-shot.png' },
    { strikeBeat: 3, impactOffset: 420, expectedRecipe: 'cast_burst', shot: 'viewer-cast-burst.png' },
  ];

  for (const item of cases) {
    const beatStart = starts[item.strikeBeat]!;
    const hitResult = await page.evaluate(async ({ preMs, hitMs }) => {
      const win = window as unknown as { __fxStats: FxCanvasStats; __resetFxStats: () => void };
      const path = '/src/browser/battle-viewer.ts';
      const mod = await import(path);
      const canvas = document.querySelector<HTMLCanvasElement>('#bv-canvas')!;
      const ctx = canvas.getContext('2d')!;
      const viewerEl = document.querySelector<HTMLElement>('#battle-viewer')!;
      const x = Math.round(canvas.width * 0.5);
      const y = Math.round(canvas.height * 0.05);
      const w = Math.round(canvas.width * 0.45);
      const h = Math.round(canvas.height * 0.6);

      mod.seekBattleViewer(preMs, true);
      const preRecipe = viewerEl.dataset.fxRecipe ?? '';
      const before = new Uint8ClampedArray(ctx.getImageData(x, y, w, h).data);

      win.__resetFxStats();
      mod.seekBattleViewer(hitMs, true);
      const hitRecipe = viewerEl.dataset.fxRecipe ?? '';
      const after = ctx.getImageData(x, y, w, h).data;

      let changedPixels = 0;
      for (let i = 0; i < before.length; i += 4) {
        const delta = Math.abs(before[i]! - after[i]!)
          + Math.abs(before[i + 1]! - after[i + 1]!)
          + Math.abs(before[i + 2]! - after[i + 2]!);
        if (delta > 30) changedPixels++;
      }
      return {
        preRecipe,
        hitRecipe,
        changedPixels,
        stats: { ...win.__fxStats },
      };
    }, { preMs: beatStart + item.impactOffset - 30, hitMs: beatStart + item.impactOffset + 75 });

    expect(hitResult.preRecipe, `${item.expectedRecipe} pre-impact`).toBe('');
    expect(hitResult.hitRecipe, item.expectedRecipe).toBe(item.expectedRecipe);
    await expect(viewer).toHaveAttribute('data-fx-recipe', item.expectedRecipe);
    expect(hitResult.stats.lighterDraws, item.expectedRecipe).toBeGreaterThan(0);
    expect(hitResult.stats.radialGradients + hitResult.stats.ellipses, item.expectedRecipe).toBeGreaterThan(0);
    expect(hitResult.changedPixels, `${item.expectedRecipe} visible pixel diff`).toBeGreaterThan(100);
    await viewer.screenshot({ path: `${shots}/${item.shot}` });
  }

  // Close cleanly and verify reduced-motion mode renders without errors.
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(async replay => {
    const path = '/src/browser/battle-viewer.ts';
    const mod = await import(path);
    mod.openBattleViewer(replay, { reducedMotion: true });
  }, PILOT_REPLAY);
  await expect(viewer).toHaveAttribute('data-mode', 'still');
  await expect(viewer).not.toHaveAttribute('data-fx-recipe', /.+/);
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('map battle hit renders game-kit FX draw calls via overlays drawImpact without page errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(String(err)));
  await spyCanvasFx(page, 'map');

  const fixture = attackFixture('ranged');
  await page.goto('/?seed=1');
  await page.locator('#import-save').setInputFiles({ name: 'battle-hit-fx.json', mimeType: 'application/json', buffer: Buffer.from(fixture.save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await verifyImportedReplay(page, fixture.save);

  const screenOf = async (hex: Hex) => page.evaluate(async targetHex => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera, session } = await import(mainPath), { HEX_RADIUS, tileToScreen } = await import(cameraPath);
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
    return { ...tileToScreen(targetHex, camera, session.getView().map, canvas.clientWidth), radius: HEX_RADIUS * camera.zoom, width: canvas.clientWidth, height: canvas.clientHeight };
  }, hex);

  await page.locator('#map').focus();
  for (let i = 0; i < 8; i++) await page.keyboard.press('+');
  const p0 = await screenOf(fixture.targetPosition);
  const box = (await page.locator('#map').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + (box.width / 2 - p0.x), box.y + box.height / 2 + (box.height / 2 - p0.y), { steps: 8 });
  await page.mouse.up();

  await page.locator('#unit-select').selectOption(String(fixture.unitId));
  await page.locator('#attack-unit').click();
  const aimPoint = await screenOf(fixture.targetPosition);
  await page.mouse.click(box.x + aimPoint.x, box.y + aimPoint.y);
  await expect(page.locator('#combat-card')).toBeVisible();

  await page.evaluate(async () => {
    const path = '/src/browser/main.ts';
    (window as unknown as { __main: unknown }).__main = await import(path);
    (window as unknown as { __resetFxStats: () => void }).__resetFxStats();
  });

  const clipPoint = await screenOf(fixture.targetPosition);
  const clip = {
    x: Math.max(0, Math.min(clipPoint.width - 520, clipPoint.x - 260)),
    y: Math.max(0, Math.min(clipPoint.height - 360, clipPoint.y - 200)),
    width: 520,
    height: 360,
  };

  await page.mouse.click(box.x + aimPoint.x, box.y + aimPoint.y);
  await page.waitForFunction(({ clipBox }) => {
    const frame = (window as unknown as { __main: { developerAdapter: { getPresentation(): { frame: { effects: { kind: string; progress: number }[] } } } } })
      .__main.developerAdapter.getPresentation().frame;
    if (!frame.effects.some(effect => effect.kind === 'impact' && effect.progress >= 0.15)) return false;
    const map = document.querySelector<HTMLCanvasElement>('#map')!;
    const ratio = map.width / map.clientWidth;
    const crop = document.createElement('canvas');
    crop.width = Math.round(clipBox.width * ratio);
    crop.height = Math.round(clipBox.height * ratio);
    crop.getContext('2d')!.drawImage(map, clipBox.x * ratio, clipBox.y * ratio, clipBox.width * ratio, clipBox.height * ratio, 0, 0, crop.width, crop.height);
    (window as unknown as { __shot: string }).__shot = crop.toDataURL('image/png');
    return true;
  }, { clipBox: clip }, { polling: 'raf', timeout: 30_000 });

  const shotData = await page.evaluate(() => (window as unknown as { __shot: string }).__shot);
  writeFileSync(`${shots}/map-battle-hit-impact.png`, Buffer.from(shotData.slice(shotData.indexOf(',') + 1), 'base64'));
  await expect(page.locator('#skip')).toBeDisabled();

  const stats = await page.evaluate(() => ({ ...(window as unknown as { __fxStats: FxCanvasStats }).__fxStats }));
  expect(stats.radialGradients).toBeGreaterThan(0);
  expect(stats.lighterDraws).toBeGreaterThan(0);
  expect(stats.ellipses).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
