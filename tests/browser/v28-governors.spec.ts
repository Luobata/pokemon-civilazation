import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// docs/design/civ-mechanics-v28.md §1-D: recruit a governor from the city panel; the seal on the map; arrival; the handbook.
const governors = (page: Page) => page.evaluate(async () => {
  const { session } = await import('/src/browser/main.ts' as string), { buildScene } = await import('/src/browser/render/scene.ts' as string);
  const view = session.getView(), capital = view.economy.player.headquartersCityId;
  return { ledger: view.expansion?.governors ?? null, capital, seal: buildScene({ view }).cities.find((city: { id: number }) => city.id === capital)?.governor ?? null };
});

test('v28 governors: the city panel recruits 灵雪 for a point; the seal travels, then sits; the panel lists the levels', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?gameplay=28&seed=31&size=24x16');
  await page.locator('#animate').uncheck();
  const { capital } = await governors(page);
  await page.locator('#city-select').selectOption(String(capital));
  await page.locator('[data-city-section="details"]').click();
  const section = page.locator('#city-governor');
  await expect(section).toContainText('任命点 1');
  await section.getByRole('button', { name: /招募（1 点）灵雪/ }).click();
  let state = await governors(page);
  expect(state.ledger.points).toBe(0);
  expect(state.ledger.governors.mind).toMatchObject({ cityId: capital, arrived: false });
  expect(state.seal).toEqual({ mark: '灵', arrived: false });
  await expect(section).toContainText('到任');
  for (let k = 0; k < 2; k++) await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect.poll(async () => (await governors(page)).seal).toEqual({ mark: '灵', arrived: true });
  state = await governors(page);
  expect(state.ledger.cities[capital]).toMatchObject({ governorId: 'mind', level: 0 });
  await page.locator('#city-select').selectOption(String(capital));
  await page.locator('[data-city-section="details"]').click();
  await expect(section).toContainText('灵雪 · 科研 · 0 级');
  await expect(section.locator('.governor-levels li.active')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('v28 governors: v27 cities have no governor section; the handbook has the chapter', async ({ page }) => {
  await page.goto('/?seed=31&size=24x16');
  const { capital } = await governors(page);
  await page.locator('#city-select').selectOption(String(capital));
  await page.locator('[data-city-section="details"]').click();
  await expect(page.locator('#city-governor')).toHaveCount(0);
  await page.goto('/guide.html');
  await expect(page.locator('#v28-governors')).toContainText('任命点');
});
