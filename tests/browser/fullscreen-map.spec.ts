import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { aiGameAt } from './fixtures/ui-25d.ts';
import { isNight } from '../../src/content/era-abilities.ts';
import { openScreen, startNewGame } from './ui.ts';

// docs/design/fullscreen-map.md phase 2: the desktop map's camera and navigation — the opening frames the explored land, Home
// returns there and F shows the whole map, Shift + arrows and (full screen only) the screen edge pan, the wheel stops before a
// wrapping map repeats, the side panel collapses when nothing is selected, the minimap and the painted map's far view.
type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const camera = (page: Page) => page.evaluate(async () => {
  const { camera } = await import('/src/browser/main.ts' as string), canvas = document.querySelector<HTMLCanvasElement>('#map')!;
  return { x: camera.x, y: camera.y, zoom: camera.zoom, width: canvas.clientWidth, height: canvas.clientHeight,
    centre: { x: (canvas.clientWidth / 2 - camera.x) / camera.zoom, y: (canvas.clientHeight / 2 - camera.y) / camera.zoom } };
});
/** Whole-map fit, the wheel floor and the own capital's screen point for the current camera. */
const reference = (page: Page) => page.evaluate(async () => {
  const { camera, session } = await import('/src/browser/main.ts' as string), { fitCamera, minZoom, tileToScreen } = await import('/src/browser/camera.ts' as string);
  const view = session.getView(), canvas = document.querySelector<HTMLCanvasElement>('#map')!;
  const capital = view.economy.cities.find((city: { id: number }) => city.id === view.economy.player.headquartersCityId);
  return { wrap: view.map.wrap === true, fit: fitCamera(view.map, canvas.clientWidth, canvas.clientHeight).zoom as number, floor: minZoom(view.map, canvas.clientWidth) as number,
    capital: tileToScreen(capital.position, camera, view.map, canvas.clientWidth) as { x: number; y: number } };
});
const holdKeys = async (page: Page, keys: string[], ms: number) => {
  for (const key of keys) await page.keyboard.down(key);
  await page.waitForTimeout(ms);
  for (const key of [...keys].reverse()) await page.keyboard.up(key);
};

test('fullscreen map: the opening frames the explored land, Home returns to it, F shows the whole map, the wheel stops at one turn of a wrapping map', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&seed=31&size=40x26');
  await page.locator('#animate').uncheck();
  const opening = await camera(page), start = await reference(page);
  expect(start.wrap).toBe(true);
  // Much closer than the whole map, with the capital near the middle of the canvas.
  expect(opening.zoom).toBeGreaterThan(start.fit * 1.8);
  expect(Math.abs(start.capital.x - opening.width / 2)).toBeLessThan(opening.width * .15);
  expect(Math.abs(start.capital.y - opening.height / 2)).toBeLessThan(opening.height * .2);
  // Pan away with Shift + →, then Home frames the explored land again (same zoom).
  await page.locator('#map').focus();
  await holdKeys(page, ['Shift', 'ArrowRight'], 400);
  const panned = await camera(page);
  expect(panned.x).toBeLessThan(opening.x - 100);
  expect(panned.zoom).toBe(opening.zoom);
  await page.keyboard.press('Home');
  const home = await camera(page);
  expect(home.zoom).toBeCloseTo(opening.zoom);
  expect(Math.abs(home.centre.x - opening.centre.x)).toBeLessThan(40);
  // The toolbar button does the same.
  await holdKeys(page, ['Shift', 'ArrowDown'], 300);
  await page.locator('#fit-known').click();
  expect((await camera(page)).zoom).toBeCloseTo(opening.zoom);
  // The wheel cannot zoom out past one turn of the wrapping map (no land seen twice)...
  const box = (await page.locator('#map').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let k = 0; k < 25; k++) await page.mouse.wheel(0, 600);
  const out = await camera(page), floor = (await reference(page)).floor;
  expect(out.zoom).toBeCloseTo(floor);
  expect(out.width / out.zoom).toBeLessThanOrEqual(await page.evaluate(async () => {
    const { mapSpan } = await import('/src/browser/camera.ts' as string), { session } = await import('/src/browser/main.ts' as string);
    return mapSpan(session.getView().map) as number;
  }) + .5);
  // ...the keyboard neither; F is the explicit overview and may go below it.
  await page.locator('#map').focus();
  for (let k = 0; k < 10; k++) await page.keyboard.press('-');
  expect((await camera(page)).zoom).toBeCloseTo(floor);
  await page.keyboard.press('f');
  expect((await camera(page)).zoom).toBeLessThan(floor);
  expect(errors).toEqual([]);
});

test('fullscreen map: Shift + arrows pan while held and plain arrows move the cursor; screens block panning; edge panning only in full screen', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&seed=31&size=40x26');
  await page.locator('#animate').uncheck();
  await page.locator('#map').focus();
  // Plain → moves the tile cursor, not the camera.
  const before = await camera(page);
  await page.keyboard.press('ArrowRight');
  expect((await camera(page)).x).toBe(before.x);
  // Shift + ↑ pans continuously: longer holds go further.
  await holdKeys(page, ['Shift', 'ArrowUp'], 150);
  const short = (await camera(page)).y - before.y;
  await holdKeys(page, ['Shift', 'ArrowUp'], 450);
  const long = (await camera(page)).y - before.y - short;
  expect(short).toBeGreaterThan(0);
  expect(long).toBeGreaterThan(short * 1.5);
  // An open screen blocks panning.
  await page.locator('#field-book').click();
  await page.locator('[data-open-screen="research"]').click();
  const blocked = await camera(page);
  await holdKeys(page, ['Shift', 'ArrowLeft'], 300);
  expect((await camera(page)).x).toBe(blocked.x);
  await page.keyboard.press('Escape');
  await expect(page.locator('#screen-host')).toBeHidden();
  // In a window the screen edge does nothing.
  const viewport = page.viewportSize()!;
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  const windowed = await camera(page);
  await page.mouse.move(1, viewport.height / 2);
  await page.waitForTimeout(300);
  expect((await camera(page)).x).toBe(windowed.x);
  // Full screen (the toolbar button): the left edge pans the map to the west (camera origin moves right); leaving the edge stops.
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await page.locator('#fullscreen-toggle').click();
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
  await expect(page.locator('#fullscreen-toggle')).toHaveText('退出全屏');
  await expect(page.locator('#fullscreen-toggle')).toHaveAttribute('aria-pressed', 'true');
  const full = await camera(page);
  await page.mouse.move(1, viewport.height / 2);
  await page.waitForTimeout(300);
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  const moved = await camera(page);
  expect(moved.x).toBeGreaterThan(full.x + 50);
  await page.waitForTimeout(200);
  expect((await camera(page)).x).toBe(moved.x);
  // Not over the open side panel (its scrollbar is on the right edge).
  await expect(page.locator('#context-drawer')).toHaveClass(/has-selection/);
  await page.mouse.move(viewport.width - 1, viewport.height / 2);
  await page.waitForTimeout(300);
  expect((await camera(page)).x).toBe(moved.x);
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await page.locator('#fullscreen-toggle').click();
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
  // The help text and the canvas label name the new keys.
  await expect(page.locator('#map')).toHaveAttribute('aria-label', /Shift 加方向键平移.*Home/);
  await expect(page.locator('#keyboard-help')).toContainText('Shift + 方向键');
  await expect(page.locator('#keyboard-help')).toContainText('Home');
  expect(errors).toEqual([]);
});

test('fullscreen map: the side panel collapses when nothing is selected without moving the map; the minimap stays clear of the HUD', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&seed=31&size=30x20');
  await page.locator('#animate').uncheck();
  // The opening selects the capital: panel open.
  await expect(page.locator('#context-drawer')).toHaveClass(/has-selection/);
  await expect(page.locator('.stage')).not.toHaveClass(/drawer-collapsed/);
  const open = await camera(page);
  await page.locator('#map').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('.stage')).toHaveClass(/drawer-collapsed/);
  const collapsed = await camera(page);
  // Opening and closing the card never changes map width; the world point at the canvas centre does not move.
  expect(collapsed.width).toBe(open.width);
  expect(open.width).toBe(page.viewportSize()!.width);
  expect(collapsed.centre.x).toBeCloseTo(open.centre.x, 3);
  expect(collapsed.centre.y).toBeCloseTo(open.centre.y, 3);
  // Only the pickers float in the corner; they still select (and the panel opens again, the centre still fixed).
  await expect(page.locator('#selection-empty')).toBeHidden();
  await expect(page.locator('#city-select')).toBeVisible();
  const drawer = (await page.locator('#context-drawer').boundingBox())!;
  expect(drawer.height).toBeLessThan(120);
  await page.locator('#city-select').selectOption({ index: 1 });
  await expect(page.locator('.stage')).not.toHaveClass(/drawer-collapsed/);
  await expect(page.locator('#economy')).toBeVisible();
  expect((await camera(page)).width).toBe(open.width);
  // Minimap: shown on the painted map with the HUD frame, clear of the HUD in both states.
  const minimap = page.locator('.minimap');
  for (const state of ['open', 'collapsed'] as const) {
    if (state === 'collapsed') { await page.locator('#map').focus(); await page.keyboard.press('Escape'); await expect(page.locator('.stage')).toHaveClass(/drawer-collapsed/); }
    await expect(minimap).toBeVisible();
    const mini = (await minimap.boundingBox())!;
    for (const selector of ['#unit-action-bar', '#toast-host', '#opening-goals', '.hud-notices', '#map-legend', '.map-toolbar', '.turn-block', '#context-drawer']) {
      const other = page.locator(selector).first();
      if (await other.count() && await other.isVisible()) expect(overlaps(mini, (await other.boundingBox())!), `minimap overlaps ${selector} (${state})`).toBe(false);
    }
  }
  expect(await minimap.evaluate(element => getComputedStyle(element).borderRadius)).toBe('6px');
  // The opened legend takes the corner: the minimap steps aside.
  await page.locator('#map-legend summary').click();
  await expect(minimap).toBeHidden();
  await page.locator('#map-legend summary').click();
  await expect(minimap).toBeVisible();
  expect(errors).toEqual([]);
});

test('fullscreen map: the painted map drops yields and badges below the far-view zoom', async ({ page }) => {
  // The largest map: one turn of it is wider than the canvas, so the wheel floor is below the far-view zoom.
  await page.goto('/?theme=painted&seed=31&size=56x36');
  await page.locator('#animate').uncheck();
  const render = async (zoom: number) => page.evaluate(async zoom => {
    const { camera, developerAdapter } = await import('/src/browser/main.ts' as string);
    camera.zoom = zoom;
    const yields = document.querySelector<HTMLInputElement>('#show-yields')!;
    yields.dispatchEvent(new Event('change'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return developerAdapter.getPresentation().render as { far: boolean };
  }, zoom);
  expect((await reference(page)).floor).toBeLessThan(.6);
  expect((await render(1.2)).far).toBe(false);
  expect((await render(.6)).far).toBe(true);
  expect((await render(.75)).far).toBe(false);
});

/** Selects an own Pokémon by clicking it, then clicks the reachable tile that reveals the most unexplored tiles; returns how many. */
async function exploreStep(page: Page) {
  // Screen points are read after each click: selecting opens the side panel, which narrows the canvas and shifts the camera.
  const locate = () => page.evaluate(async () => {
    const { session, camera } = await import('/src/browser/main.ts' as string), { tileToScreen } = await import('/src/browser/camera.ts' as string);
    const { reachablePaths } = await import('/src/core/movement.ts' as string), { hexDistance, indexToHex } = await import('/src/core/hex.ts' as string);
    const view = session.getView(), canvas = document.querySelector<HTMLCanvasElement>('#map')!;
    const unit = view.units.find((item: { ownerId: number; kind: string; actionLeft: number }) => item.ownerId === view.playerId && item.kind === 'pokemon' && item.actionLeft > 0);
    const unknownNear = (index: number) => view.map.tiles.filter((biome: string | null, other: number) => !biome && hexDistance(indexToHex(index, view.map), indexToHex(other, view.map), view.map) <= 2).length;
    const targets = Object.keys(reachablePaths(view, unit.id)).map(Number).sort((a, b) => unknownNear(b) - unknownNear(a));
    const at = (hex: { q: number; r: number }) => tileToScreen(hex, camera, view.map, canvas.clientWidth) as { x: number; y: number };
    return { from: at(unit.position), to: at(indexToHex(targets[0], view.map)), unknown: unknownNear(targets[0]) };
  });
  const box = async () => (await page.locator('#map').boundingBox())!;
  const first = await locate(), a = await box();
  await page.mouse.click(a.x + first.from.x, a.y + first.from.y);
  await expect(page.locator('.stage')).not.toHaveClass(/drawer-collapsed/);
  const second = await locate(), b = await box();
  await page.mouse.click(b.x + second.to.x, b.y + second.to.y);
  return second.unknown;
}
/** The presentation's reveal fades over the next `ms` milliseconds, one sample per frame. */
const revealSamples = (page: Page, ms: number) => page.evaluate(async ms => {
  const { developerAdapter } = await import('/src/browser/main.ts' as string), out: { explored: number; visible: number; alpha: number }[][] = [];
  const end = performance.now() + ms;
  while (performance.now() < end) {
    await new Promise(resolve => requestAnimationFrame(resolve));
    const reveal = developerAdapter.getPresentation().frame.reveal;
    if (reveal) out.push(reveal);
  }
  return out;
}, ms);

test('fullscreen map: on the painted map newly explored tiles fade in over about a quarter second; reduced motion switches at once', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&seed=31&size=30x20');
  await page.locator('#map').focus();
  await page.keyboard.press('Escape');
  const sampling = revealSamples(page, 1500);
  expect(await exploreStep(page)).toBeGreaterThan(0);
  const samples = await sampling;
  expect(samples.length).toBeGreaterThan(2);
  const alphas = samples.map(fades => fades[0].alpha);
  expect(samples[0][0].explored).toBeGreaterThan(0);
  // The old look (cloud) fades out monotonically and is gone within ~300 ms of frames.
  expect(alphas).toEqual([...alphas].sort((a, b) => b - a));
  expect(Math.max(...alphas)).toBeGreaterThan(.5);
  expect(errors).toEqual([]);
  // Reduced motion: no fade.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/?theme=painted&seed=32&size=30x20');
  await page.locator('#map').focus();
  await page.keyboard.press('Escape');
  const still = revealSamples(page, 900);
  expect(await exploreStep(page)).toBeGreaterThan(0);
  expect(await still).toEqual([]);
  expect(errors).toEqual([]);
});

test('fullscreen map: at night the painted land in sight reads brighter than the remembered chart, and the chart than the blank paper', async ({ page }) => {
  test.setTimeout(300_000);
  // Before phase 3 the parchment chart came out brighter than the land in sight at night (≈108 against ≈92).
  const round = [45, 46, 47, 48].find(item => isNight(item))!;
  await page.goto('/?theme=painted&seed=1');
  await page.locator('#import-save').setInputFiles({ name: 'night.json', mimeType: 'application/json', buffer: Buffer.from(aiGameAt(5, round).save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 240_000 });
  const lum = await page.evaluate(async () => {
    const { session } = await import('/src/browser/main.ts' as string), { createMapRenderer } = await import('/src/browser/render/index.ts' as string);
    const { hexToWorld, toScreen } = await import('/src/browser/camera.ts' as string), { indexToHex } = await import('/src/core/hex.ts' as string);
    const view = session.getView(), canvas = document.createElement('canvas');
    canvas.style.width = '1200px'; canvas.style.height = '800px'; document.body.append(canvas);
    const centre = hexToWorld(view.economy.cities[0].position), camera = { zoom: 1.6, x: 600 - centre.x * 1.6, y: 400 - centre.y * 1.6 };
    const renderer = createMapRenderer(canvas, { mode: 'painted' });
    renderer.render({ view, camera }); renderer.render({ view, camera });
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data, k = canvas.width / 1200, visible = new Set(view.visibleTileIds);
    const seen: number[] = [], memory: number[] = [];
    for (let index = 0; index < view.map.tiles.length; index++) {
      if (!view.map.tiles[index]) continue;
      const p = toScreen(hexToWorld(indexToHex(index, view.map)), camera);
      if (p.x < 30 || p.y < 30 || p.x > 1170 || p.y > 770) continue;
      let sum = 0;
      for (let dx = -6; dx <= 6; dx += 3) for (let dy = -6; dy <= 6; dy += 3) {
        const o = (Math.round((p.y + dy) * k) * canvas.width + Math.round((p.x + dx) * k)) * 4;
        sum += .2126 * data[o] + .7152 * data[o + 1] + .0722 * data[o + 2];
      }
      (visible.has(index) ? seen : memory).push(sum / 25);
    }
    // Unexplored tiles too (the blank paper).
    const blank: number[] = [];
    for (let index = 0; index < view.map.tiles.length; index++) {
      if (view.map.tiles[index]) continue;
      const p = toScreen(hexToWorld(indexToHex(index, view.map)), camera);
      if (p.x < 30 || p.y < 30 || p.x > 1170 || p.y > 770) continue;
      let sum = 0;
      for (let dx = -6; dx <= 6; dx += 3) for (let dy = -6; dy <= 6; dy += 3) {
        const o = (Math.round((p.y + dy) * k) * canvas.width + Math.round((p.x + dx) * k)) * 4;
        sum += .2126 * data[o] + .7152 * data[o + 1] + .0722 * data[o + 2];
      }
      blank.push(sum / 25);
    }
    canvas.remove();
    const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
    return { night: view.expansion?.eraAbilities?.night, seen: mean(seen), memory: mean(memory), blank: mean(blank), counts: [seen.length, memory.length, blank.length] };
  });
  console.log('Night luminance', JSON.stringify(lum));
  expect(lum.night).toBe(true);
  expect(Math.min(...lum.counts)).toBeGreaterThan(20);
  // Phase 6: in sight > remembered > blank paper, each a clear step (the night is never one black block either).
  expect(lum.seen - lum.memory).toBeGreaterThan(12);
  expect(lum.memory - lum.blank).toBeGreaterThan(4);
  expect(lum.blank).toBeGreaterThan(60);
});

test('fullscreen map: the fog remembers other civilizations\' units and cities with the round they were seen; hovering a reachable tile tells what moving there reveals', async ({ page }) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const texts: string[] = [];
    Object.assign(window, { __texts: texts });
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text: string, x: number, y: number, maxWidth?: number) { texts.push(String(text)); return original.call(this, text, x, y, maxWidth); };
  });
  await page.goto('/?theme=painted&seed=1');
  await page.locator('#animate').uncheck();
  await page.locator('#import-save').setInputFiles({ name: 'memory.json', mimeType: 'application/json', buffer: Buffer.from(aiGameAt(5, 18).save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 240_000 });
  // Defer the round-18 alliance request before interacting with the map.
  await page.locator('#cta-defer').click();
  const memory = await page.evaluate(async () => {
    const { session } = await import('/src/browser/main.ts' as string), { rememberedUnits, rememberedCities } = await import('/src/browser/fog-memory.ts' as string);
    const view = session.getView();
    return { units: rememberedUnits(view) as { index: number; round: number; ownerId: number }[], cities: rememberedCities(view) as { index: number; round: number }[],
      visible: view.visibleTileIds as number[], known: Object.keys(view.knowledge.lastKnownUnits).length };
  });
  expect(memory.units.length).toBeGreaterThan(0);
  expect(memory.cities.length).toBeGreaterThan(0);
  // Only out of sight, only other civilizations, all from the view's own memory.
  expect(memory.units.every(unit => !memory.visible.includes(unit.index) && unit.ownerId !== 0)).toBe(true);
  // Looking at a remembered unit up close: its round label is drawn, and the inspector names it as a ghost seen in that round.
  // Since docs/design/art-gameplay-next.md phase 1 the label only shows in the close view or under the mouse.
  const ghost = memory.units[0];
  const lookAt = (index: number, zoom: number) => page.evaluate(async ({ index, zoom }) => {
    const { camera, session } = await import('/src/browser/main.ts' as string), { hexToWorld, toScreen } = await import('/src/browser/camera.ts' as string), { indexToHex } = await import('/src/core/hex.ts' as string);
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!, world = hexToWorld(indexToHex(index, session.getView().map));
    camera.zoom = zoom; camera.x = canvas.clientWidth / 2 - world.x * zoom; camera.y = canvas.clientHeight / 2 - world.y * zoom;
    (window as unknown as { __texts: string[] }).__texts.length = 0;
    document.querySelector('#show-yields')!.dispatchEvent(new Event('change'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return toScreen(world, camera) as { x: number; y: number };
  }, { index, zoom });
  const drawn = () => page.evaluate(() => (window as unknown as { __texts: string[] }).__texts);
  const box = (await page.locator('#map').boundingBox())!;
  // Middle distance: no round label until the mouse is over the ghost.
  await page.mouse.move(box.x + 4, box.y + 4);
  const far = await lookAt(ghost.index, 1.2);
  expect(await drawn()).not.toContain(`第${ghost.round}轮`);
  await page.evaluate(() => { (window as unknown as { __texts: string[] }).__texts.length = 0; });
  await page.mouse.move(box.x + far.x, box.y + far.y + 4);
  await expect.poll(drawn).toContain(`第${ghost.round}轮`);
  await expect(page.locator('#map-tooltip')).toContainText(`第 ${ghost.round} 轮在这里见过`);
  const point = await lookAt(ghost.index, 1.6);
  expect(await drawn()).toContain(`第${ghost.round}轮`);
  await page.mouse.click(box.x + point.x, box.y + point.y);
  await expect(page.locator('#tile-info')).toContainText('残影');
  await expect(page.locator('#tile-info')).toContainText(`第 ${ghost.round} 轮在这里见过`);
  await expect(page.locator('#tile-info .tile-note')).toContainText('第 N 轮');
  // A remembered city's banner is its name only (phase 1); the round it was seen is in the tooltip.
  const city = memory.cities[0];
  const cityPoint = await lookAt(city.index, 1.6);
  const banners = await drawn();
  expect(banners.some(text => text.endsWith('轮所见'))).toBe(false);
  expect(banners.some(text => text.length >= 2 && !/城市 \d+$/.test(text))).toBe(true);
  const cityBox = (await page.locator('#map').boundingBox())!;
  await page.mouse.move(cityBox.x + cityPoint.x, cityBox.y + cityPoint.y + 4);
  await expect(page.locator('#map-tooltip')).toContainText(`第 ${city.round} 轮所见`);
  // Move preview: hovering a reachable tile names how many unexplored tiles the unit would see from there.
  await page.goto('/?theme=painted&seed=31&size=30x20');
  await page.locator('#map').focus();
  await page.keyboard.press('Escape');
  const plan = await page.evaluate(async () => {
    const { session } = await import('/src/browser/main.ts' as string), { reachablePaths } = await import('/src/core/movement.ts' as string), { revealCount } = await import('/src/browser/fog-memory.ts' as string);
    const view = session.getView(), unit = view.units.find((item: { ownerId: number; kind: string }) => item.ownerId === view.playerId && item.kind === 'pokemon');
    const best = Object.keys(reachablePaths(view, unit.id)).map(Number).sort((a, b) => revealCount(view, unit.id, b) - revealCount(view, unit.id, a))[0];
    return { unitId: unit.id as number, best, count: revealCount(view, unit.id, best) as number };
  });
  expect(plan.count).toBeGreaterThan(0);
  await page.locator('#unit-select').selectOption(String(plan.unitId));
  const target = await page.evaluate(async index => {
    const { camera, session } = await import('/src/browser/main.ts' as string), { tileToScreen } = await import('/src/browser/camera.ts' as string), { indexToHex } = await import('/src/core/hex.ts' as string);
    const view = session.getView();
    return tileToScreen(indexToHex(index, view.map), camera, view.map, document.querySelector<HTMLCanvasElement>('#map')!.clientWidth) as { x: number; y: number };
  }, plan.best);
  const mapBox = (await page.locator('#map').boundingBox())!;
  await page.mouse.move(mapBox.x + target.x, mapBox.y + target.y);
  await expect(page.locator('#map-tooltip')).toContainText(`走到这里可新揭开 ${plan.count} 格`);
  expect(errors).toEqual([]);
});

test('fullscreen map: the 视线遮挡 new-game option (off by default) reaches the game, and the sight ring follows the blocking rule', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&seed=31&size=30x20');
  await openScreen(page, 'menu');
  await expect(page.locator('#vision-occlusion')).toHaveValue('off');
  const rule = () => page.evaluate(async () => (await import('/src/browser/main.ts' as string)).session.getView().visionOcclusion ?? null);
  const setupRule = () => page.evaluate(async () => (await import('/src/browser/main.ts' as string)).developerAdapter.getState().setup.visionOcclusion ?? null);
  expect(await rule()).toBeNull();
  expect(await setupRule()).toBeNull();
  for (const value of ['peaks', 'forest'] as const) {
    await openScreen(page, 'menu');
    await page.locator('#vision-occlusion').selectOption(value);
    await startNewGame(page);
    expect(await rule()).toBe(value);
    expect(await setupRule()).toBe(value);
    // Every own unit's ring is the authority's tracing on the viewer's map, inside what the viewer sees; the scene outlines it.
    const check = await page.evaluate(async () => {
      const { session } = await import('/src/browser/main.ts' as string), { sightTiles, sightRadius } = await import('/src/browser/fog-memory.ts' as string);
      const { sightFrom } = await import('/src/core/vision-query.ts' as string), { buildScene } = await import('/src/browser/render/scene.ts' as string);
      const view = session.getView(), visible = new Set(view.visibleTileIds);
      return view.units.filter((unit: { ownerId: number }) => unit.ownerId === view.playerId).map((unit: { id: number; position: { q: number; r: number } }) => {
        const ring = sightTiles(view, unit.position, sightRadius(view, unit)) as number[], traced = sightFrom(view.map, unit.position, sightRadius(view, unit), view.visionOcclusion) as number[];
        const edges = buildScene({ view, selected: unit.id }).sightEdges as { index: number }[];
        return { same: JSON.stringify(ring) === JSON.stringify(traced), inside: ring.every(index => visible.has(index)), outlined: edges.length > 0 && edges.every(edge => ring.includes(edge.index)) };
      });
    });
    expect(check.length).toBeGreaterThan(0);
    expect(check.every((item: { same: boolean; inside: boolean; outlined: boolean }) => item.same && item.inside && item.outlined)).toBe(true);
  }
  // Back to off: the classic setup has no rule at all.
  await openScreen(page, 'menu');
  await page.locator('#vision-occlusion').selectOption('off');
  await startNewGame(page);
  expect(await setupRule()).toBeNull();
  expect(errors).toEqual([]);
});

test('fullscreen map: the unexplored paper does not depend on the terrain; the sheet ends in a margin over the dark desk; the minimap shows paper', async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto('/?seed=31&size=30x20');
  await page.locator('#animate').uncheck();
  const result = await page.evaluate(async () => {
    const { session } = await import('/src/browser/main.ts' as string), { createMapRenderer } = await import('/src/browser/render/index.ts' as string);
    const { hexToWorld, toScreen } = await import('/src/browser/camera.ts' as string), { indexToHex, hexDistance } = await import('/src/core/hex.ts' as string);
    const view = session.getView();
    // A second view of the same seed and size whose known land is entirely different terrain.
    const other = { ...view, map: { ...view.map, tiles: view.map.tiles.map((biome: string | null) => biome && (biome === 'ocean' ? 'desert' : 'ocean')) } };
    const draw = (input: unknown, camera: { x: number; y: number; zoom: number }) => {
      const canvas = document.createElement('canvas'); canvas.style.width = '1000px'; canvas.style.height = '700px'; document.body.append(canvas);
      const renderer = createMapRenderer(canvas, { mode: 'painted', cacheLayers: false }); renderer.render({ view: input, camera });
      const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data, ratio = canvas.width / 1000; canvas.remove();
      return { data, ratio, width: Math.round(1000 * ratio) };
    };
    const home = hexToWorld(view.units.find((unit: { ownerId: number }) => unit.ownerId === view.playerId).position), camera = { zoom: 1.2, x: 500 - home.x * 1.2, y: 350 - home.y * 1.2 };
    const a = draw(view, camera), b = draw(other, camera);
    // Compare every pixel of the unexplored tiles at least three tiles from anything known.
    const known = view.map.tiles.flatMap((biome: string | null, index: number) => biome ? [indexToHex(index, view.map)] : []);
    let compared = 0, differing = 0;
    for (let index = 0; index < view.map.tiles.length; index++) {
      if (view.map.tiles[index]) continue;
      const hex = indexToHex(index, view.map);
      if (known.some((item: { q: number; r: number }) => hexDistance(item, hex, view.map) < 3)) continue;
      const p = toScreen(hexToWorld(hex), camera);
      if (p.x < 20 || p.y < 20 || p.x > 980 || p.y > 680) continue;
      for (let dx = -10; dx <= 10; dx += 2) for (let dy = -8; dy <= 8; dy += 2) {
        const o = (Math.round((p.y + dy) * a.ratio) * a.width + Math.round((p.x + dx) * a.ratio)) * 4;
        compared++;
        if (Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2]) > 3) differing++;
      }
    }
    // The north edge: the margin just beyond the first row is paper, further out the dark desk.
    const top = { zoom: 1.2, x: camera.x, y: 160 }, edge = draw(view, top), lum = (x: number, y: number) => {
      const o = (Math.round(y * edge.ratio) * edge.width + Math.round(x * edge.ratio)) * 4;
      return .2126 * edge.data[o] + .7152 * edge.data[o + 1] + .0722 * edge.data[o + 2];
    };
    const r = 22 * 1.2, sq = .8, row0 = top.y, margin = [200, 400, 600, 800].map(x => lum(x, row0 - r * sq * 1.1)), desk = [200, 400, 600, 800].map(x => lum(x, row0 - r * 3.2));
    return { compared, differing, margin, desk };
  });
  expect(result.compared).toBeGreaterThan(2000);
  expect(result.differing).toBe(0);
  for (const value of result.margin) expect(value).toBeGreaterThan(80);
  for (const value of result.desk) expect(value).toBeLessThan(50);
  // The minimap follows the active paper, including the classic fallback.
  const pixel = () => page.locator('.minimap canvas').evaluate(element => {
    const canvas = element as HTMLCanvasElement, data = canvas.getContext('2d')!.getImageData(1, 1, 1, 1).data;
    return [data[0], data[1], data[2]];
  });
  expect(await pixel()).toEqual([0xa4, 0x8c, 0x62]);
  await page.goto('/?seed=31&size=30x20&mapart=proc');
  expect(await pixel()).toEqual([0x96, 0x80, 0x59]);
});

test('fullscreen map: after a load, wheeling out, collapsing and reopening the panel, a wrapping map is never shown twice', async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto('/?seed=1');
  await page.locator('#animate').uncheck();
  await page.locator('#import-save').setInputFiles({ name: 'turns.json', mimeType: 'application/json', buffer: Buffer.from(aiGameAt(5, 47).save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 240_000 });
  const turns = () => page.evaluate(async () => {
    const { camera, session } = await import('/src/browser/main.ts' as string), { mapSpan } = await import('/src/browser/camera.ts' as string);
    return document.querySelector<HTMLCanvasElement>('#map')!.clientWidth / camera.zoom / mapSpan(session.getView().map) as number;
  });
  expect(await turns()).toBeLessThanOrEqual(1.0001);
  const box = (await page.locator('#map').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let k = 0; k < 20; k++) await page.mouse.wheel(0, 600);
  expect(await turns()).toBeLessThanOrEqual(1.0001);
  await page.locator('#map').focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('.stage')).toHaveClass(/drawer-collapsed/);
  expect(await turns()).toBeLessThanOrEqual(1.0001);
  await page.locator('#city-select').selectOption({ index: 1 });
  await expect(page.locator('.stage')).not.toHaveClass(/drawer-collapsed/);
  expect(await turns()).toBeLessThanOrEqual(1.0001);
  await page.keyboard.press('Home');
  expect(await turns()).toBeLessThanOrEqual(1.0001);
});
