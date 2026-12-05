import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// docs/design/art-gameplay-next.md phase 1: the information lenses beside the minimap (绘卷 only) and their legend.
type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Mean brightness of the map canvas after the next two frames (a lens lays a paper veil, so the map gets lighter). */
const mapBrightness = (page: Page) => page.evaluate(async () => {
  document.querySelector('#show-yields')!.dispatchEvent(new Event('change'));
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const canvas = document.querySelector<HTMLCanvasElement>('#map')!, data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  let sum = 0, n = 0;
  for (let o = 0; o < data.length; o += 4 * 97) { sum += .2126 * data[o] + .7152 * data[o + 1] + .0722 * data[o + 2]; n++; }
  return sum / n;
});

test('map lenses: the picker sits beside the minimap, a lens tints the map and shows its legend, a second click turns it off', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?theme=painted&seed=31&size=30x20');
  await page.locator('#animate').uncheck();
  const picker = page.locator('.lens-picker'), legend = page.locator('.lens-legend');
  await expect(picker).toBeVisible();
  await expect(legend).toBeHidden();
  // Beside the minimap (same bottom edge, to its right), clear of the HUD.
  const mini = (await page.locator('.minimap').boundingBox())!, box = (await picker.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(mini.x + mini.width);
  expect(Math.abs(box.y + box.height - (mini.y + mini.height))).toBeLessThan(2);
  for (const selector of ['.map-toolbar', '.opening-goals', '#map-legend', '.hud-notices', '#end-turn', '.unit-action-bar']) {
    const other = page.locator(selector).first();
    if (await other.count() && await other.isVisible()) expect(overlaps(box, (await other.boundingBox())!), `lens picker overlaps ${selector}`).toBe(false);
  }
  // A v27 game has no 灾害 lens.
  await expect(picker.locator('[data-lens="disaster"]')).toBeHidden();
  await expect(picker.locator('[data-lens=""]')).toHaveAttribute('aria-pressed', 'true');
  const plain = await mapBrightness(page);
  await picker.locator('[data-lens="settle"]').click();
  await expect(picker.locator('[data-lens="settle"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.locator('[data-lens=""]')).toHaveAttribute('aria-pressed', 'false');
  await expect(legend).toBeVisible();
  await expect(legend).toContainText('建城');
  await expect(legend).toContainText('上佳城址');
  expect(await mapBrightness(page)).toBeGreaterThan(plain + 3);
  // Switching lenses swaps the legend; clicking the pressed lens again turns it off.
  await picker.locator('[data-lens="territory"]').click();
  await expect(legend).toContainText('领土与羁绊');
  await picker.locator('[data-lens="territory"]').click();
  await expect(legend).toBeHidden();
  await expect(picker.locator('[data-lens=""]')).toHaveAttribute('aria-pressed', 'true');
  expect(Math.abs(await mapBrightness(page) - plain)).toBeLessThan(1.5);
  // The opened map legend takes the corner, lens picker included.
  await page.locator('#map-legend summary').click();
  await expect(picker).toBeHidden();
  await page.locator('#map-legend summary').click();
  await expect(picker).toBeVisible();
  expect(errors).toEqual([]);
});

test('map lenses: v28 games add the 灾害 lens; the pixel map has no lenses', async ({ page }) => {
  await page.goto('/?theme=painted&gameplay=28&seed=31&size=24x16');
  const picker = page.locator('.lens-picker');
  await expect(picker.locator('[data-lens="disaster"]')).toBeVisible();
  await picker.locator('[data-lens="disaster"]').click();
  await expect(page.locator('.lens-legend')).toContainText('火山喷发');
  await page.goto('/?theme=pixel&seed=31&size=24x16');
  await expect(page.locator('#map')).toBeVisible();
  await expect(picker).toBeHidden();
});
