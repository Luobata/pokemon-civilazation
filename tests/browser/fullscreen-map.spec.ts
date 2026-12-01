import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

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
  // The map takes the panel's width; the world point at the canvas centre does not move.
  expect(collapsed.width).toBeGreaterThan(open.width + 300);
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
