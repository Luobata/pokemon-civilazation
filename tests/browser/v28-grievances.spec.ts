import { expect, test } from '@playwright/test';
import { openScreen } from './ui.ts';

// docs/design/civ-mechanics-v28.md §1-E: the diplomacy page shows grievances, the war button's cause, denouncing and war weariness.
test('v28 grievances: denounce from the diplomacy page; the war button names the cause and its grievance; weariness is shown', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?gameplay=28&seed=31&size=24x16');
  await openScreen(page, 'diplomacy');
  const root = page.locator('#diplomacy');
  await expect(root.locator('#war-weariness')).toContainText('厌战 0');
  const target = await root.locator('[data-denounce]').first().getAttribute('data-denounce');
  await expect(root.locator(`[data-grievance="${target}"]`)).toContainText('对你的不满 0 · 你的不满 0');
  await expect(root.locator(`[data-war="${target}"]`)).toContainText('突袭宣战（不满 +40）');
  await root.locator(`[data-denounce="${target}"]`).click();
  await expect(root.locator(`[data-grievance="${target}"]`)).toContainText('你在第 1 轮谴责了对方');
  await expect(root.locator(`[data-denounce="${target}"]`)).toBeDisabled();
  const ledger = await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).session.getView().expansion.grievances);
  expect(ledger.denounced).toEqual([expect.objectContaining({ actorId: 0, targetId: Number(target), round: 1 })]);
  expect(errors).toEqual([]);
});

test('v28 grievances: v27 diplomacy has no grievances or denounce button; the handbook has the chapter', async ({ page }) => {
  await page.goto('/?seed=31&size=24x16');
  await openScreen(page, 'diplomacy');
  await expect(page.locator('#diplomacy [data-denounce]')).toHaveCount(0);
  await expect(page.locator('#diplomacy [data-war]').first()).toHaveText('宣战');
  await page.goto('/guide.html');
  await expect(page.locator('#v28-grievances')).toContainText('厌战');
});
