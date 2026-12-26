import { expect, test } from '@playwright/test';
import { citadelTier } from '../../src/browser/render/painted/citadel.ts';

test('painted city tiers use the disclosed population', () => {
  expect([1, 2, 4, 5, 7, 8, 12].map(citadelTier)).toEqual([1, 1, 1, 2, 2, 3, 3]);
});

test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
test('touch comparison changes only the city layer, preserving the camera, save, selection and hits', async ({ page }) => {
  await page.goto('/?theme=painted&seed=12345');
  const mini = page.locator('[data-city-art=mini]'), original = page.locator('[data-city-art=original]');
  await expect(mini).toBeEnabled();
  await expect(mini).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(async () => { await (await import('/src/browser/render/painted/map-art.ts' as string)).loadMapArt(); });
  const sample = () => page.evaluate(async () => {
    const { camera, developerAdapter } = await import('/src/browser/main.ts' as string);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const shell = window.PokemonCivShell!, probe = shell.probe!;
    const city = probe.cities()[0], p = probe.tilePoint(city.index);
    const ctx = document.querySelector<HTMLCanvasElement>('#map')!.getContext('2d')!;
    const pixels = ctx.getImageData(Math.round(p.x * 2) - 40, Math.round(p.y * 2) - 32, 80, 64).data;
    const hits = [city, ...probe.units()].map(({ index }) => {
      const pt = probe.tilePoint(index);
      return developerAdapter.pickTile(pt.x, pt.y) === index;
    });
    return { state: { camera: { ...camera }, selected: shell.state().selection, save: developerAdapter.save(), p, hits },
      image: pixels.reduce((acc, value) => (Math.imul(acc, 31) + value) >>> 0, 0) };
  });
  // Settle the first SVG-backed terrain frame before comparing the two cached views.
  await mini.tap();
  await sample();
  await mini.tap();
  const first = await sample();
  expect(first.state.hits).toEqual([true, true, true]);
  await original.tap();
  await expect(original).toHaveAttribute('aria-pressed', 'true');
  const old = await sample();
  expect(old.state).toEqual(first.state);
  expect(old.image).not.toEqual(first.image);
  await mini.tap();
  expect(await sample()).toEqual(first);
  const height = await page.evaluate(() => {
    const bottom = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().bottom;
    return document.querySelector('#drawer-tab')!.getBoundingClientRect().top - Math.max(bottom('.hud-notices'), bottom('#city-art'));
  });
  expect(height).toBeGreaterThanOrEqual(507);
  await page.goto('/?theme=painted&city=original');
  await expect(original).toHaveAttribute('aria-pressed', 'true');
});
