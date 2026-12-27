import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { CIV_GLOSSARY_IDS } from '../../src/content/civ-glossary.ts';
import { glossaryFixture } from './fixtures/civ-glossary.ts';
import { closeScreen, openScreen } from './ui.ts';

const reports = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots';

test('the handbook has a 给《文明》玩家 glossary separate from the systems overview', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  test.setTimeout(120_000);
  await page.goto('/guide.html');
  await page.locator('#guide-nav a[data-nav="civ6"]').click();
  const section = page.locator('#civ6');
  await expect(section.locator('h2')).toContainText('给《文明》玩家');
  await expect(section.locator('tbody tr')).toHaveCount(CIV_GLOSSARY_IDS.length);
  await expect(section.locator('tbody tr', { hasText: '联盟规章' }).first()).toContainText('市政');
  await expect(section.locator('tbody tr', { hasText: '幻影' }).first()).toContainText('伟人');
  await expect(section.locator('tbody tr', { hasText: '霸主' }).first()).toContainText('城邦');
  await expect(page.locator('#systems .civ-term')).toHaveCount(0);
  // The 详见 links go to the chapter that explains the system.
  await section.locator('tbody tr', { hasText: '道具球' }).locator('a').click();
  await expect(page).toHaveURL(/#opening$/);
  await page.locator('#guide-nav a[data-nav="civ6"]').click();
  await section.screenshot({ path: `${reports}/civ-glossary-guide.png` });
  // Searching the Civ VI name finds the chapter.
  await page.locator('#guide-search').fill('城邦');
  await expect(section).toBeVisible();
  expect(errors).toEqual([]);
});

async function tilePoint(page: Page, index: number) {
  return page.evaluate(async index => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts', hexPath = '/src/core/hex.ts';
    const { session, camera } = await import(mainPath), { hexToWorld, toScreen } = await import(cameraPath), { indexToHex } = await import(hexPath);
    const screen = toScreen(hexToWorld(indexToHex(index, session.getView().map)), camera), rect = document.querySelector('#map')!.getBoundingClientRect();
    const x = rect.x + screen.x, y = rect.y + screen.y;
    return { x, y, open: document.elementFromPoint(x, y)?.id === 'map' };
  }, index);
}

test('PT-10: map, menus and research present game terms without developer glosses', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  const fixture = glossaryFixture();
  await page.goto('/?seed=1');
  await page.locator('#import-save').setInputFiles({ name: 'civ6.json', mimeType: 'application/json', buffer: Buffer.from(fixture.save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await page.locator('#animate').uncheck();

  // Map hover: the nest tooltip describes the local threat.
  await page.locator('#fit').click();
  let point = await tilePoint(page, fixture.nestTiles[0]);
  if (!point.open) {
    // Drag the map (real input) until the nest is in the open middle of the map.
    const box = (await page.locator('#map').boundingBox())!, centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(centre.x, centre.y);
    await page.mouse.down();
    await page.mouse.move(centre.x + (centre.x - point.x) / 2, centre.y + (centre.y - point.y) / 2, { steps: 8 });
    await page.mouse.move(centre.x + centre.x - point.x, centre.y + centre.y - point.y, { steps: 8 });
    await page.mouse.up();
    point = await tilePoint(page, fixture.nestTiles[0]);
  }
  expect(point.open, 'the nest is on an uncovered part of the map').toBe(true);
  await page.mouse.move(point.x, point.y);
  await expect(page.locator('#map-tooltip')).toBeVisible();
  await expect(page.locator('#map-tooltip')).toContainText('巢穴 · 威胁');
  await expect(page.locator('#map-tooltip')).not.toContainText('文明 6');
  await page.mouse.move(5, 5);
  for (const id of ['policy', 'research', 'world', 'era', 'menu'] as const) {
    await openScreen(page, id);
    await expect(page.locator(`#screen-${id}`)).not.toContainText(/文明\s*6|本局 v\d+|v28 外交/);
    await expect(page.locator('[data-civ-hint]')).toHaveCount(0);
    await page.screenshot({ path: `${reports}/game-terms-${id}.png` });
  }
  await expect(page.locator('#import-save')).toBeHidden();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '导入存档', exact: true }).click();
  expect((await chooser).isMultiple()).toBe(false);
  await closeScreen(page);
  expect(errors).toEqual([]);
});
