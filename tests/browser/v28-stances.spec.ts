import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openScreen, startNewGame } from './ui.ts';

// docs/design/civ-mechanics-v28.md §1-A: fortify / alert / sleep from the unit bar, the waiting queue, the panel and the map mark.
const ownPokemon = (page: Page) => page.evaluate(async () => {
  const { session } = await import('/src/browser/main.ts' as string);
  const view = session.getView();
  return view.units.filter((unit: { ownerId: number; kind: string }) => unit.ownerId === view.playerId && unit.kind === 'pokemon').map((unit: { id: number }) => unit.id) as number[];
});
const unitState = (page: Page, id: number) => page.evaluate(async id => {
  const { session } = await import('/src/browser/main.ts' as string), { idleUnitIds } = await import('/src/browser/turn-button.ts' as string);
  const { buildScene } = await import('/src/browser/render/scene.ts' as string);
  const view = session.getView(), unit = view.units.find((item: { id: number }) => item.id === id);
  return { stance: unit.stance ?? null, dug: unit.fortifiedRounds ?? 0, idle: (idleUnitIds(view) as number[]).includes(id),
    scene: buildScene({ view }).units.find((item: { unit: { id: number } }) => item.unit.id === id) as { stance?: string; dug?: number } };
}, id);

test('v28 stances: fortify from the bar (H) leaves the waiting queue, shows on the panel and the map, digs in over rounds; the active button wakes it', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?gameplay=28&seed=31&size=24x16');
  await page.locator('#animate').uncheck();
  const [id] = await ownPokemon(page);
  await page.locator('#unit-select').selectOption(String(id));
  await expect(page.locator('#stance-fortify')).toBeEnabled();
  await page.locator('#map').focus();
  await page.keyboard.press('h');
  let state = await unitState(page, id);
  expect(state).toMatchObject({ stance: 'fortify', idle: false, scene: { stance: 'fortify' } });
  // Two rounds later: dug in fully, +30% on the panel.
  for (let k = 0; k < 2; k++) await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect.poll(async () => (await unitState(page, id)).dug).toBe(2);
  await page.locator('#unit-select').selectOption(String(id));
  await expect(page.locator('#unit-panel')).toContainText('驻守中 · 防御 +30%');
  await expect(page.locator('#stance-fortify')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#stance-fortify')).toContainText('唤醒');
  // Pressing the active stance wakes the unit: back in the waiting queue.
  await page.locator('#stance-fortify').click();
  state = await unitState(page, id);
  expect(state).toMatchObject({ stance: null, idle: true });
  // Sleep (Z) on a spent unit is allowed too and keeps it out of the queue.
  await page.locator('#unit-select').selectOption(String(id));
  await page.locator('#map').focus();
  await page.keyboard.press('z');
  expect((await unitState(page, id)).stance).toBe('sleep');
  expect(errors).toEqual([]);
});

test('v28 stances: the buttons only exist in v28; the new-game menu offers v28 (default v30)', async ({ page }) => {
  await page.goto('/?seed=31&size=24x16');
  const [id] = await ownPokemon(page);
  await page.locator('#unit-select').selectOption(String(id));
  await expect(page.locator('#stance-fortify')).toHaveCount(0);
  await openScreen(page, 'menu');
  await expect(page.locator('#gameplay-version')).toHaveValue('30');
  await expect(page.locator('#current-gameplay')).toHaveText('本局 v30');
  expect(await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).developerAdapter.getState().setup.gameplayVersion)).toBe(30);
  await page.locator('#gameplay-version').selectOption('28');
  await startNewGame(page);
  expect(await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).developerAdapter.getState().setup.gameplayVersion)).toBe(28);
  const [unit] = await ownPokemon(page);
  await page.locator('#unit-select').selectOption(String(unit));
  await expect(page.locator('#stance-fortify')).toBeVisible();
});
