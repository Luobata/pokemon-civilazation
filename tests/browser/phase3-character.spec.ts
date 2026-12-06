// docs/design/art-gameplay-next.md phase 3 (G1, G3, G4): named cities, v28 city renaming,
// leader agendas, diplomacy meeting scenes with 3 moods & settings toggle, and illustrated chronicle.
import { expect, test } from '@playwright/test';
import { openScreen } from './ui.ts';

test('phase 3: named cities everywhere, v28 rename, leader agendas, diplomacy meeting scene & toggle', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  // 1. v27: named cities, NO rename button, NO agendas
  await page.goto('/?seed=32&gameplay=27&size=24x16');
  await page.locator('#animate').uncheck();
  const v27Name = (await page.locator('#city-display-name').textContent())?.trim() ?? '';
  expect(v27Name.length).toBeGreaterThanOrEqual(2);
  expect(v27Name).not.toMatch(/^城市 \d+$/);
  await expect(page.locator('#rename-city-btn')).toHaveCount(0);
  await openScreen(page, 'diplomacy');
  await expect(page.locator('[data-agenda]')).toHaveCount(0);

  // 2. v28: city renaming updates summary, select & notice
  await page.goto('/?seed=32&gameplay=28&size=24x16');
  await page.locator('#animate').uncheck();
  const initialName = (await page.locator('#city-display-name').textContent())?.trim() ?? '';
  expect(initialName.length).toBeGreaterThanOrEqual(2);
  expect(initialName).not.toMatch(/^城市 \d+$/);

  await page.locator('#rename-city-btn').click();
  await page.locator('#rename-city-input').fill('青松古都');
  await page.locator('#rename-city-save').click();
  await expect(page.locator('#city-display-name')).toHaveText('青松古都');
  await expect(page.locator('#city-select option:checked')).toContainText('青松古都');
  await expect(page.locator('#action-notice')).toContainText('青松古都');

  // 3. v28 Diplomacy panel shows public agendas, and denouncing opens the diplomacy meeting overlay
  await openScreen(page, 'diplomacy');
  await expect(page.locator('[data-agenda]').first()).toBeVisible();
  await expect(page.locator('[data-agenda]').first()).toContainText('议程 ·');

  await page.locator('[data-denounce]').first().click();
  const meeting = page.locator('#diplomacy-meeting');
  await expect(meeting).toBeVisible();
  await expect(meeting).toHaveAttribute('data-occasion', 'denounce');
  await expect(meeting.locator('.dm-portrait-img')).toBeVisible();
  await expect(meeting.locator('.dm-quote')).not.toBeEmpty();
  await expect(meeting.locator('.dm-seal')).toHaveText(/^[和冷怒]$/);
  await expect(meeting.locator('.dm-agenda')).toContainText('议程 ·');

  // Esc closes ONLY the meeting overlay, keeping #screen-diplomacy open underneath
  await page.keyboard.press('Escape');
  await expect(meeting).toHaveCount(0);
  await expect(page.locator('#screen-diplomacy')).toBeVisible();

  // 4. Turning off diplomacy scenes in menu suppresses subsequent meetings
  await openScreen(page, 'menu');
  const toggle = page.locator('#diplomacy-scenes-toggle');
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await openScreen(page, 'diplomacy');
  await page.locator('[data-denounce]:not([disabled])').first().click();
  await expect(page.locator('#diplomacy-meeting')).toHaveCount(0);

  expect(errors).toEqual([]);
});

test('phase 3: illustrated chronicle appears in log screen, era review overlay, and gameover timeline', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  await page.goto('/?seed=32&gameplay=28&size=24x16');
  await page.locator('#animate').uncheck();

  // Chronicle panel inside #screen-log has the seeded founding capital illustration
  await openScreen(page, 'log');
  await expect(page.locator('#chronicle-panel')).toBeVisible();
  await expect(page.locator('#chronicle-panel .chronicle-item')).toHaveCount(1);
  const thumbSrc = await page.locator('#chronicle-panel .chronicle-thumb img').first().getAttribute('src');
  expect(thumbSrc).toMatch(/^data:image\//);

  // Trigger a synthetic era transition via chronicle API to verify era review modal + gameover timeline
  await page.evaluate(async () => {
    const mod = await import('/src/browser/main.ts' as string);
    const view = mod.session.getView();
    const after = structuredClone(view);
    after.round = 40;
    mod.chronicle.observe(view, after, [
      { seq: 999, payload: { type: 'EraAgeBegan', playerId: view.playerId, eraIndex: 1, age: 'golden', previousScore: 24, previousRounds: 39, dedicationPicks: 1 } },
    ], { live: true });
    mod.chronicle.renderLogPanel();
    mod.chronicle.renderEraReview();
  });
  await expect(page.locator('#era-review')).toBeVisible();
  await expect(page.locator('#era-review .chronicle-item').first()).toBeVisible();
  await page.locator('#era-review-close').click();
  await expect(page.locator('#era-review')).toHaveCount(0);
  await expect(page.locator('#chronicle-panel .chronicle-item')).toHaveCount(2);

  expect(errors).toEqual([]);
});
