import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

// Defer any incoming call to arms through the same control a player uses.
// The normal end-of-turn rule still settles an unanswered request.
export async function handleTurnDialogs(page: Page) {
  await page.addLocatorHandler(page.locator('#era-review-close'), button => button.click());
  await page.addLocatorHandler(page.locator('#cta-defer'), button => button.click());
}

/** Screens opened from the top-bar launcher (see src/browser/screens.ts). */
export type ScreenId = 'victory' | 'research' | 'policy' | 'era' | 'legends' | 'leader' | 'diplomacy' | 'world' | 'log' | 'menu';

/** Opens a launcher screen like a player would; a different open screen is closed first. */
export async function openScreen(page: Page, id: ScreenId): Promise<void> {
  const target = page.locator(`#screen-${id}`);
  if (await target.isVisible()) return;
  await closeScreen(page);
  if (id !== 'menu') await page.locator('#field-book').click();
  await page.locator(`[data-open-screen="${id}"]`).click();
  await expect(target).toBeVisible();
}

/** Returns to the map. */
export async function closeScreen(page: Page): Promise<void> {
  const open = page.locator('.screen:not([hidden]) .screen-close');
  if (await open.count()) { await open.click(); await expect(page.locator('#screen-host')).toBeHidden(); }
}

/** Opens the game menu's developer drawer (god view, replay, debug output). The page must be opened with `?dev=1`. */
export async function openDevDrawer(page: Page): Promise<void> {
  await openScreen(page, 'menu');
  const drawer = page.locator('#dev-drawer');
  await expect(drawer, 'the developer drawer is only shown with ?dev=1').toBeVisible();
  if (await drawer.getAttribute('open') === null) await drawer.locator('summary').click();
}

/** Starts a new game from the menu with the current setup controls. */
export async function startNewGame(page: Page): Promise<void> {
  await openScreen(page, 'menu');
  await page.locator('#new-game').click();
}

/** Use the real settings and selection entrances after a narrow reflow. */
export async function stopAnimation(page: Page): Promise<void> {
  const moved = await page.locator('#screen-settings #animate').count();
  if (moved) {
    await openScreen(page, 'menu');
    await page.locator('[data-client-open="settings"]').click();
  }
  await page.locator('#animate').uncheck();
  if (moved) await closeScreen(page);
}
export async function showDetails(page: Page): Promise<void> {
  if (await page.locator('#drawer-tab[aria-expanded="false"]').isVisible()) await page.locator('#drawer-tab').click();
  await expect(page.locator('#context-drawer')).toBeInViewport();
}
export async function fitMap(page: Page): Promise<void> {
  if (await page.locator('#fit').isVisible()) await page.locator('#fit').click();
  else {
    if (await page.locator('#drawer-tab[aria-expanded="true"]').isVisible()) await page.locator('#drawer-tab').click();
    await page.locator('[data-phone-map="fit"]').click();
  }
}

/** A full-window map extends underneath floating cards. Drag a covered tile into open space before touching it. */
export async function visibleMapPoint(page: Page, locate: () => Promise<{ x: number; y: number }>) {
  let point = await locate();
  const onMap = ({ x, y }: { x: number; y: number }) => document.elementFromPoint(x, y)?.id === 'map';
  if (!await page.evaluate(onMap, point)) {
    const centre = await page.evaluate(() => ({ x: innerWidth / 2, y: innerHeight / 2 }));
    expect(await page.evaluate(onMap, centre)).toBe(true);
    await page.mouse.move(centre.x, centre.y);
    await page.mouse.down();
    await page.mouse.move(2 * centre.x - point.x, 2 * centre.y - point.y);
    await page.mouse.up();
    point = await locate();
  }
  expect(await page.evaluate(onMap, point)).toBe(true);
  return point;
}
