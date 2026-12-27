import { expect, test } from '@playwright/test';
import { citadelTier } from '../../src/browser/render/painted/citadel.ts';

test('painted city tiers use the disclosed population', () => {
  expect([1, 2, 4, 5, 7, 8, 12].map(citadelTier)).toEqual([1, 1, 1, 2, 2, 3, 3]);
});

test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
test('touch comparison changes only the city layer, preserving the camera, save, selection and hits', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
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
  const choose = async (button: typeof mini) => {
    await page.locator('[data-open-screen=menu]').tap();
    if (!await button.isVisible()) await page.locator('#art-options summary').tap();
    await button.tap();
    if (button === original) await page.evaluate(async () => {
      await (await import('/src/browser/render/painted/map-art.ts' as string)).originalTowns();
    });
    await page.locator('#screen-menu .screen-close').tap();
    await page.evaluate(async () => {
      const { loadCitadels } = await import('/src/browser/render/painted/citadel.ts' as string);
      await loadCitadels();
    });
  };
  await choose(mini);
  await sample();
  await choose(mini);
  const first = await sample();
  expect(first.state.hits).toEqual([true, true, true]);
  await choose(original);
  await expect(original).toHaveAttribute('aria-pressed', 'true');
  const old = await sample();
  expect(old.state).toEqual(first.state);
  expect(old.image).not.toEqual(first.image);
  await choose(mini);
  expect(await sample()).toEqual(first);
  const height = await page.evaluate(() => {
    const bottom = (selector: string) => Math.max(...Array.from(document.querySelectorAll(selector), el => {
      const rect = el.getBoundingClientRect();
      return rect.width && rect.height && getComputedStyle(el).visibility !== 'hidden' ? rect.bottom : 0;
    }));
    return document.querySelector('#drawer-tab')!.getBoundingClientRect().top - bottom('.hud-notices, .topbar > *, .hud-stats');
  });
  expect(height).toBeGreaterThanOrEqual(507);
  expect(errors).toEqual([]);
  await page.goto('/?theme=painted&city=original');
  await expect(original).toHaveAttribute('aria-pressed', 'true');
});

test('unscouted ownership, construction and population cannot affect painted pixels, URLs or picks', async ({ browser }) => {
  const compare = async (change: boolean) => {
    const page = await browser.newPage({ viewport: { width: 960, height: 620 }, reducedMotion: 'reduce' });
    const urls = new Set<string>();
    page.on('request', req => { if (req.resourceType() === 'image') urls.add(req.url()); });
    try {
      await page.goto('/?seed=1&theme=painted&size=24x16', { waitUntil: 'networkidle' });
      const sample = await page.evaluate(async altered => {
        const { createGame } = await import('/src/core/game.ts' as string);
        const { observe, refreshKnowledge } = await import('/src/core/vision.ts' as string);
        const { hexToIndex, indexToHex } = await import('/src/core/hex.ts' as string);
        const { buildScene } = await import('/src/browser/render/scene.ts' as string);
        const { createPaintedRenderer } = await import('/src/browser/render/painted/backend.ts' as string);
        const { loadCitadels } = await import('/src/browser/render/painted/citadel.ts' as string);
        const { fitCamera, hexToWorld, toScreen } = await import('/src/browser/camera.ts' as string);
        const state = createGame({ seed: 1, width: 24, height: 16, expansionVersion: 1, gameplayVersion: 30, multiplayer: true,
          eraProgression: 'simple-v1', players: ['bulbasaur', 'charmander'].map((starterId, id) => ({ id, starterId, controller: 'human', leaderId: 'oak' })) });
        const city = state.cities[state.players[1].headquartersCityId], tile = hexToIndex(city.position, state.map);
        const baseline = JSON.stringify(observe(state, 0));
        if (altered) {
          city.ownerId = null; city.population = 12;
          state.expansion.improvements.projects[tile] = { kind: 'mine', playerId: 1, progress: 1 };
        }
        const view = observe(state, 0), scene = buildScene({ view });
        const canvas = document.createElement('canvas');
        canvas.style.cssText = 'width:960px;height:620px'; document.body.append(canvas);
        const renderer = createPaintedRenderer(canvas, { citadels: () => true });
        const camera = fitCamera(view.map, 960, 620);
        renderer.render(scene, camera, undefined, view);
        await loadCitadels();
        renderer.render(scene, camera, undefined, view);
        const hits = view.map.tiles.map((_: unknown, i: number) => hexToIndex(renderer.pick(toScreen(hexToWorld(indexToHex(i, view.map)), camera), camera), view.map));
        const data = canvas.toDataURL();
        const scout = Object.values(state.units).find((u: unknown) => (u as { ownerId: number }).ownerId === 0 && (u as { kind: string }).kind === 'pokemon') as { position: unknown };
        const home = scout.position;
        scout.position = city.position; refreshKnowledge(state);
        const seen = observe(state, 0).cities.find((c: { id: number }) => c.id === city.id);
        scout.position = home; refreshKnowledge(state);
        const remembered = buildScene({ view: observe(state, 0) }).rememberedCities.find((c: { id: number }) => c.id === city.id);
        return { sameView: baseline === JSON.stringify(view), hidden: !view.map.tiles[tile] && !view.knowledge.lastKnownCities[city.id],
          hits, data, owner: seen?.ownerId, private: seen && !('population' in seen), lastSeen: remembered?.round };
      }, change);
      return { ...sample, urls: [...urls].sort() };
    } finally { await page.close(); }
  };
  const before = await compare(false), after = await compare(true);
  expect(before.hidden && after.hidden && after.sameView).toBe(true);
  expect(before.hits).toEqual(Array.from({ length: 384 }, (_, i) => i));
  expect(before.hits).toEqual(after.hits);
  expect(before.data === after.data).toBe(true);
  expect(before.urls).toEqual(after.urls);
  expect(after.urls.some(url => /new[23]\.webp/.test(url))).toBe(false);
  expect([before.owner, after.owner, before.private, after.private]).toEqual([1, null, true, true]);
  expect(before.lastSeen).toBe(1);
  console.log('Privacy', JSON.stringify({ sameView: after.sameView, identicalPng: true, hits: before.hits.length, urls: after.urls.length, lastSeen: before.lastSeen }));
});

test('the final painted menu keeps both fallback styles and all 60 terrain models are reachable', async ({ page }) => {
  await page.goto('/?theme=painted&seed=31&size=24x16', { waitUntil: 'networkidle' });
  await expect(page.locator('#art-options [data-mapart]')).toHaveText(['暖润绘卷', '原版地图', '经典手绘']);
  await expect(page.locator('#art-options button')).toHaveCount(5);
  await expect(page.locator('#variant-toggle,[data-variant]')).toHaveCount(0);
  const result = await page.evaluate(async () => {
    const { mapArt, loadMapArt } = await import('/src/browser/render/painted/map-art.ts' as string);
    const { cells } = await import('/src/browser/render/painted/registry.ts' as string);
    await loadMapArt();
    const art = mapArt();
    const slots = new Set<string>();
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.drawImage;
    try {
      proto.drawImage = new Proxy(original, { apply(target, context, args) {
        const [source, x, y, w, h] = args;
        if (source instanceof HTMLImageElement && /\/(flora|relief)-atlas\.webp/.test(source.src)) {
          const name = new URL(source.src).pathname.split('/').at(-1)!.split('.')[0];
          slots.add([name, x, y, w, h].join('/'));
        }
        return Reflect.apply(target, context, args);
      } });
      for (const biome of ['grassland', 'forest', 'desert', 'snow', 'mountain', 'volcano', 'ocean']) {
        for (let i = 0; i < 64; i++) {
          const tile = { biome, variant: i % 4, alt: i >> 2 & 1, woods: i & 8, hill: Boolean(i & 8),
            peak: biome === 'mountain' && Boolean(i & 16), lake: biome === 'ocean' && Boolean(i & 16),
            coast: Boolean(i & 32), landmark: null };
          if (art.prop(tile, 22, .8) === undefined) throw Error('Unexpected procedural fallback for ' + biome);
        }
      }
    } finally { proto.drawImage = original; }
    const models = cells.filter((cell: { unit: number }) => cell.unit === 8);
    const missing = models.filter((c: Record<string, number | string>) => !slots.has([c.atlas,c.x,c.y,c.w,c.h].join('/')));
    return { name: art.id, cells: new Set(cells.map((c: { id: string }) => c.id)).size, count: slots.size, missing };
  });
  expect(result).toEqual({ name: 'blender', cells: 77, count: 60, missing: [] });
});
