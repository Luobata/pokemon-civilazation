// Gameplay v30 faith UI (module-plan.md §2.1 F6, §2.10 U2/U8):
// - Founding screen legend & tenet comparison cards, offering cap display, sanctuary "80 金建立" callout
// - Owned city foreign faith pressure bar, >= 50 warning notification, PurifyCity action and 3-round cooldown
// - Faith panel spread-targets list including a visible enemy city, active spread from browser UI, and per-round repeat lock
// - Zero horizontal overflow and >= 40px touch buttons on desktop and 844x390 mobile landscape.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { PlayerView } from '../../src/core/model.ts';
import { faithV30Fixture } from './fixtures/faith-v30.ts';
import { openScreen } from './ui.ts';

const dir = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots/faith-v30';
test.use({ viewport: { width: 1280, height: 900 } });

const view = (page: Page): Promise<PlayerView> =>
  page.evaluate(async () => {
    const path = '/src/browser/main.ts';
    return (await import(path)).session.getView();
  });

test('v30 faith UI: comparison cards, >=50 pressure alert, city pressure bar + purify cooldown, and spreading to a visible enemy city', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  // 1. Fresh v30 game: verify founding legend/tenet comparison cards, offering cap, and sanctuary 80-gold callout.
  await page.goto('/?dev=1&gameplay=30&seed=4&size=24x16');
  await page.locator('#animate').uncheck();
  await openScreen(page, 'world');

  const faithSection = page.locator('#expansion-panel details[data-system="s40-faith"]');
  await faithSection.locator('summary').click();
  await expect(faithSection).toContainText('供奉点 0/60');
  await expect(faithSection.locator('.faith-legend-card')).toHaveCount(5);
  await expect(faithSection.locator('.faith-tenet-card')).toHaveCount(6);
  await faithSection.locator('[data-pick-legend="kyogre"]').click();
  await expect(faithSection.locator('#faith-legend')).toHaveValue('kyogre');
  await expect(faithSection.locator('[data-pick-legend="kyogre"]')).toHaveClass(/is-selected/);
  await expect(page.locator('#expansion-panel details[data-system="s24-sanctuaries"] summary')).toContainText('80 金建立');
  expect(await faithSection.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: `${dir}/v30-faith-founding-desktop.png` });

  // 2. Import genuine replayable v30 save with >= 50 foreign pressure on own HQ and a visible enemy city in range.
  const fixture = faithV30Fixture();
  await page.locator('#import-save').setInputFiles({
    name: 'faith-v30.json',
    mimeType: 'application/json',
    buffer: Buffer.from(fixture.save),
  });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 120_000 });
  await page.locator('#animate').uncheck();

  // 3. >= 50 pressure warning notification AND >= 75% faith victory progress warning appear on the notification rail.
  expect(fixture.initialRivalFaithProgress).toBeGreaterThanOrEqual(75);
  const rail = page.locator('#toast-host');
  const pressureToast = rail.locator('.toast', { hasText: '外来信仰压力预警' });
  await expect(pressureToast).toBeVisible();
  await expect(pressureToast).toContainText(`${fixture.initialForeignPressure}/100`);
  const victoryToast = rail.locator('.toast', { hasText: '接近胜利' });
  await expect(victoryToast).toBeVisible();
  await expect(victoryToast).toContainText(`${fixture.initialRivalFaithProgress}%`);

  // 4. City panel shows the foreign pressure bar, >= 50 warning badge, and enabled PurifyCity button.
  await expect(page.locator('#economy')).toBeVisible();
  const cityFaith = page.locator('#city-faith');
  await expect(cityFaith).toBeVisible();
  await expect(cityFaith).toContainText('压力 ≥ 50 预警');
  const pressureBar = cityFaith.locator('.faith-pressure-bar[role="progressbar"]').first();
  await expect(pressureBar).toHaveAttribute('aria-valuenow', String(fixture.initialForeignPressure));
  const purifyBtn = cityFaith.locator('#purify-city');
  await expect(purifyBtn).toBeEnabled();
  await expect(purifyBtn).toContainText('净化 · 40 金');
  const purifyBox = await purifyBtn.boundingBox();
  expect(purifyBox!.height).toBeGreaterThanOrEqual(40);
  await page.screenshot({ path: `${dir}/v30-city-pressure-desktop.png` });

  // 5. Click PurifyCity: deducts 40 gold, reduces pressure by 35, enters 3-round cooldown, and resolves the >= 50 warning.
  await purifyBtn.click();
  await expect.poll(async () => (await view(page)).economy.player.gold).toBe(fixture.initialGold - 40);
  const expectedAfterPressure = Math.max(0, fixture.initialForeignPressure - 35);
  await expect(cityFaith.locator('.faith-pressure-bar[role="progressbar"]').first()).toHaveAttribute('aria-valuenow', String(expectedAfterPressure));
  await expect(purifyBtn).toBeDisabled();
  await expect(purifyBtn).toContainText('冷却 3 轮');
  await expect(rail.locator('.toast', { hasText: '外来信仰压力预警' })).toHaveCount(0);
  await page.screenshot({ path: `${dir}/v30-city-purified-desktop.png` });

  // 6. Faith panel spread-targets list: spread to the visible enemy city, then verify F2 same-round repeat lock.
  await openScreen(page, 'world');
  const faithCard = page.locator('#expansion-panel details[data-system="s40-faith"]');
  if (!(await faithCard.evaluate(el => (el as HTMLDetailsElement).open))) {
    await faithCard.locator('summary').click();
  }
  await expect(faithCard.locator('.faith-stats')).toContainText(`${fixture.initialOfferingPoints}/${fixture.offeringCap}`);
  await expect(faithCard.locator('.faith-stats')).toContainText('本轮可传');
  const enemyRow = faithCard.locator(`#faith-spread-targets [data-spread-target="${fixture.enemyCityId}"][data-owner="1"]`);
  await expect(enemyRow).toBeVisible();
  await expect(enemyRow).toContainText('当前可见');
  const spreadBtn = enemyRow.locator('button');
  await enemyRow.scrollIntoViewIfNeeded();
  await expect(spreadBtn).toBeEnabled();
  await expect.poll(async () => (await spreadBtn.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(40);
  await page.screenshot({ path: `${dir}/v30-faith-targets-desktop.png` });

  await spreadBtn.click();
  await expect.poll(async () => (await view(page)).expansion!.civilization.player.offeringPoints).toBeLessThan(fixture.initialOfferingPoints);
  await expect(enemyRow).toContainText('压力 50/100');
  await expect(enemyRow.locator('button')).toBeDisabled();
  await expect(enemyRow).toContainText('本回合已对该城传教');

  // 7. Mobile landscape (844x390) overflow & layout sanity check.
  await page.setViewportSize({ width: 844, height: 390 });
  const faithCardSelector = '#expansion-panel details[data-system="s40-faith"]';
  const enemyRowSelector = `${faithCardSelector} #faith-spread-targets [data-spread-target="${fixture.enemyCityId}"][data-owner="1"]`;
  await page.waitForFunction(
    (selector: string) => {
      const map = document.querySelector<HTMLCanvasElement>('#map');
      if (!map || window.innerWidth !== 844 || window.innerHeight !== 390) return false;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (map.clientWidth !== 844 || map.clientHeight !== 390) return false;
      if (map.width !== Math.round(844 * dpr) || map.height !== Math.round(390 * dpr)) return false;
      const row = document.querySelector<HTMLElement>(selector);
      if (!row || !row.isConnected) return false;
      const rect = row.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    },
    enemyRowSelector,
  );
  await expect.poll(() =>
    page.evaluate(
      (selector: string) =>
        new Promise<boolean>(resolve => {
          requestAnimationFrame(() => {
            const first = document.querySelector<HTMLElement>(selector);
            const firstRect = first?.getBoundingClientRect();
            requestAnimationFrame(() => {
              const second = document.querySelector<HTMLElement>(selector);
              const secondRect = second?.getBoundingClientRect();
              resolve(
                Boolean(first && second && first === second && second.isConnected && firstRect && secondRect) &&
                  Math.abs(firstRect!.top - secondRect!.top) < 0.5 &&
                  Math.abs(firstRect!.left - secondRect!.left) < 0.5 &&
                  Math.abs(firstRect!.width - secondRect!.width) < 0.5 &&
                  Math.abs(firstRect!.height - secondRect!.height) < 0.5,
              );
            });
          });
        }),
      enemyRowSelector,
    ),
  ).toBe(true);
  const mobileFaithCard = page.locator(faithCardSelector);
  const mobileEnemyRow = page.locator(enemyRowSelector);
  await expect(mobileEnemyRow).toBeVisible();
  await expect(mobileEnemyRow).toContainText('压力 50/100');
  await expect(mobileEnemyRow.locator('button')).toBeDisabled();
  await expect(mobileEnemyRow).toContainText('本回合已对该城传教');
  await mobileEnemyRow.scrollIntoViewIfNeeded();
  await expect(mobileEnemyRow).toBeInViewport();
  const mobileRowBox = await mobileEnemyRow.boundingBox();
  const screenBodyBox = await page.locator('#screen-world .screen-body').boundingBox();
  expect(mobileRowBox).not.toBeNull();
  expect(screenBodyBox).not.toBeNull();
  expect(mobileRowBox!.x).toBeGreaterThanOrEqual(0);
  expect(mobileRowBox!.x + mobileRowBox!.width).toBeLessThanOrEqual(844 + 1);
  expect(mobileRowBox!.y).toBeGreaterThanOrEqual(Math.max(0, screenBodyBox!.y - 1));
  expect(mobileRowBox!.y + mobileRowBox!.height).toBeLessThanOrEqual(Math.min(390, screenBodyBox!.y + screenBodyBox!.height + 1));
  expect(await mobileFaithCard.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: `${dir}/v30-faith-targets-mobile.png` });

  expect(errors).toEqual([]);
});
