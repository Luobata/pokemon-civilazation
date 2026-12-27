import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { closeScreen, openScreen } from './ui.ts';

const reports = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots';
const endTurn = (page: Page) => page.locator('#end-turn');

test('P0-5: the end-turn button leads through pending items and only then reads 下一回合', async ({ page }) => {
  await page.goto('/?seed=12345');
  await page.locator('#animate').uncheck();
  // A new game: research comes first; the click opens the research screen instead of ending the turn.
  await expect(endTurn(page)).toHaveText('选择研究 ›');
  await expect(endTurn(page)).toHaveAttribute('data-state', 'research');
  await expect(page.locator('#turn-hint')).toBeVisible();
  // Reminder chips stay readable (≥ 12px).
  expect(await page.evaluate(() => Math.min(...[...document.querySelectorAll('#turn-reminders button')].map(button => parseFloat(getComputedStyle(button).fontSize))))).toBeGreaterThanOrEqual(12);
  await page.locator('#map').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#screen-research')).toBeVisible();
  await page.locator('#research-panel [data-tech]').first().click();
  await closeScreen(page);

  await expect(endTurn(page)).toHaveText('选择规章 ›');
  await endTurn(page).click();
  await expect(page.locator('#screen-policy')).toBeVisible();
  await page.locator('[data-charter="gymCode"]').click();
  await closeScreen(page);

  await expect(endTurn(page)).toHaveText(/^.+ 需要生产 ›$/);
  await endTurn(page).click();
  await page.locator('[data-production-option]:not([disabled])').first().click();

  // Units: each click selects the next unit still waiting for orders; reviewed units stop counting.
  await expect(endTurn(page)).toHaveText(/^单位需要命令（\d+）›$/);
  const waiting = Number((await endTurn(page).innerText()).match(/（(\d+)）/)![1]);
  for (let index = 0; index < waiting; index++) {
    await endTurn(page).click();
    await expect(page.locator('#selection')).toContainText(/移动 [1-9]\d*\/\d+/);
  }
  await expect(endTurn(page)).toHaveText('第 1 轮 · 下一回合 ›');
  await expect(page.locator('#turn-hint')).toBeHidden();
  // The ‹ › buttons still cycle through every idle unit.
  await page.locator('[data-cycle-unit="next"]').click();
  await expect(page.locator('#selection')).toContainText(/移动 [1-9]\d*\/\d+/);

  await openScreen(page, 'menu');
  await page.locator('#map-size').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await closeScreen(page);
  await page.locator('#map').focus();
  // Exercise the form and native-dialog guards independently of the menu overlay.
  await page.evaluate(() => {
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.remove();
    const dialog = document.querySelector<HTMLDialogElement>('#war-confirm')!;
    dialog.showModal();
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    dialog.close();
  });
  await page.locator('#map').focus();
  await page.locator('#map').dispatchEvent('keydown', { key: 'Enter', repeat: true, bubbles: true });
  await page.locator('#map').dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await expect(page.locator('#round-display')).toHaveText(/^1\b/);
  await page.keyboard.press('Enter');
  await expect(page.locator('#round-display')).toHaveText(/^2\b/);
  // Shift+click forces the end of the turn even with pending items.
  await expect(endTurn(page)).not.toHaveAttribute('data-state', 'ready');
  await endTurn(page).click({ modifiers: ['Shift'] });
  await expect(page.locator('#round-display')).toHaveText(/^3\b/);
});

test('P0-6: actionable notifications stay on the rail past 10 s and leave when dismissed', async ({ page }) => {
  await page.goto('/?seed=12345');
  await page.locator('#animate').uncheck();
  await openScreen(page, 'research');
  await page.locator('#research-panel [data-tech]').first().click();
  await closeScreen(page);
  const research = page.locator('#toast-host .toast', { hasText: '研究完成' });
  for (let turn = 0; turn < 20 && !(await research.count()); turn++) {
    await endTurn(page).click({ modifiers: ['Shift'] });
    await expect(endTurn(page)).toBeEnabled();
  }
  await expect(research).toHaveClass(/is-persistent/);
  const objective = page.locator('#toast-host .toast', { hasText: '目标达成：第一项研究' });
  await expect(objective).toHaveClass(/is-persistent/);

  // The rail sits at the left edge of the right drawer, below the top bar, clear of the opening goals.
  const rail = (await page.locator('#toast-host').boundingBox())!, drawer = (await page.locator('#context-drawer').boundingBox())!;
  const topbar = (await page.locator('.hud-stats').boundingBox())!;
  expect(rail.x + rail.width).toBeLessThanOrEqual(drawer.x);
  expect(rail.x + rail.width).toBeGreaterThan(drawer.x - 30);
  expect(rail.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
  await expect(research.locator('.toast-icon')).toHaveCSS('width', '40px');

  await page.mouse.move(5, 400);
  await page.waitForTimeout(10_500);
  await expect(research).toBeVisible();
  await expect(objective).toBeVisible();
  await research.hover();
  await expect(research.locator('.toast-card')).toBeVisible();
  await expect(research.locator('.toast-action')).toHaveText('选择研究');
  await page.screenshot({ path: `${reports}/turn-and-rail.png` });

  // × dismisses; right-click on an icon dismisses too.
  await research.locator('.toast-close').click();
  await expect(research).toHaveCount(0);
  await objective.locator('.toast-icon').click({ button: 'right' });
  await expect(objective).toHaveCount(0);
});

test('debug info (#map-info, developer drawer) shows only with ?dev=1', async ({ page }) => {
  await page.goto('/?seed=12345');
  await expect(page.locator('#map')).toBeVisible();
  await expect(page.locator('#map-info')).toBeHidden();
  await openScreen(page, 'menu');
  await expect(page.locator('#dev-drawer')).toBeHidden();

  await page.goto('/?seed=12345&dev=1');
  await expect(page.locator('#map-info')).toBeVisible();
  await expect(page.locator('#map-info')).toContainText('种子 12345');
  await openScreen(page, 'menu');
  await expect(page.locator('#dev-drawer')).toBeVisible();
});

test('painted rail groups overflow, preserves warning deduplication and keeps the action centre still', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?theme=painted&seed=12345', { waitUntil: 'networkidle' });
  const report = await page.evaluate(async () => {
    const { createNotificationRail } = await import('/src/browser/notification-rail.ts' as string);
    const { session } = await import('/src/browser/main.ts' as string);
    const { LEGENDS } = await import('/src/content/faith-legends.ts' as string);
    const host = document.querySelector<HTMLElement>('#toast-host')!, view = structuredClone(session.getView());
    const rail = createNotificationRail(host, () => {});
    const capture = () => ({
      count: host.querySelectorAll(':scope > .toast').length, more: host.querySelector('.rail-more')?.textContent ?? '',
      height: host.getBoundingClientRect().height, total: host.querySelectorAll('.toast').length,
    });
    const counts = [capture()];
    for (let i = 1; i <= 13; i++) {
      rail.push({ id: 1000 + i, title: '消息' + i, icon: '⚗', persistent: i === 1, strategic: i === 2, tone: 'info', target: null });
      if ([5, 6, 12, 13].includes(i)) counts.push(capture());
    }
    view.economy.player.bankrupt = true;
    const city = view.economy.cities[0];
    view.expansion.faith.ownCityForeignPressure = { [city.id]: [{ pressure: 100, founderId: 1, legend: Object.keys(LEGENDS)[0] }] };
    const sync = () => rail.sync(view, false, { unitId: null, cityId: null });
    sync();
    const warnings = [...host.querySelectorAll<HTMLElement>('[data-toast]')].filter(el => /预警/.test(el.textContent ?? ""));
    for (const item of warnings) rail.dismiss(Number(item.dataset.toast));
    host.querySelector<HTMLButtonElement>('.rail-more')!.click();
    host.querySelector<HTMLButtonElement>('[data-ignore-routine]')!.click();
    sync();
    const remaining = [...host.querySelectorAll<HTMLElement>('[data-toast]')].map(el => el.dataset.toast).sort();
    const ys = [true, false, true].map(hidden => {
      document.querySelector<HTMLElement>('#turn-hint')!.hidden = hidden;
      const box = document.querySelector('#end-turn')!.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    return { counts, warnings: warnings.length, remaining, ys };
  });
  expect(report.counts.map(r => r.count)).toEqual([0, 4, 4, 4, 4]);
  expect(report.counts.map(r => r.more)).toEqual(['', '+1', '+2', '+8', '+8']);
  expect(report.counts.map(r => r.total)).toEqual([0, 5, 6, 12, 12]);
  expect(Math.max(...report.counts.map(r => r.height))).toBeLessThanOrEqual(280);
  expect(report.warnings).toBe(2);
  expect(report.remaining).toEqual(['1001', '1002']);
  expect(new Set(report.ys).size).toBe(1);
});
