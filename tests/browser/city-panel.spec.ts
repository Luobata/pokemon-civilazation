import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { GameState } from '../../src/core/model.ts';

const reports = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots';
const state = (page: Page): Promise<GameState> => page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getState(); });

/** The element is fully inside the drawer's visible box and the viewport, with the drawer not scrolled. */
async function expectInFirstScreen(page: Page, element: Locator): Promise<void> {
  const drawer = await page.locator('#context-drawer').boundingBox(), box = await element.boundingBox(), viewport = page.viewportSize()!;
  expect(drawer).not.toBeNull(); expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(drawer!.y);
  expect(box!.y + box!.height).toBeLessThanOrEqual(Math.min(drawer!.y + drawer!.height, viewport.height));
}

test('P0-1/P0-2: the capital shows its queue and a clickable production list in the drawer\'s first screen', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto('/?seed=12345');
  await page.locator('#animate').uncheck();
  const initial = await state(page), cityId = initial.players[0].headquartersCityId;
  await page.locator('#city-select').selectOption(String(cityId));
  await expect(page.locator('#city-display-name')).not.toBeEmpty();
  await expect(page.locator('#city-summary')).not.toContainText(`城市 ${cityId}`);
  await expect(page.locator('#city-growth-turns')).toBeVisible();
  // Secondary panels moved to 详情; the city network is there but not on the first screen.
  await expect(page.locator('[data-city-section="details"]')).toBeVisible();
  await expect(page.locator('#city-network')).toBeHidden();

  const list = page.locator('#production-list');
  const firstRow = list.locator('[data-production-option]').first();
  await expect(firstRow).toBeVisible();
  await expect(firstRow.locator('img.production-icon')).toHaveAttribute('src', /^\/sprites\//);
  await expect(firstRow).toContainText(/≈\d+ 轮/);
  expect(await page.locator('#context-drawer').evaluate(element => element.scrollTop)).toBe(0);
  await expectInFirstScreen(page, page.locator('.production-current'));
  await expectInFirstScreen(page, page.locator('.production-tabs'));
  await expectInFirstScreen(page, firstRow);

  // Clicking rows queues them (the same SetProductionQueue command as before); each queued item shows its rounds.
  const optionId = await firstRow.getAttribute('data-production-option');
  await firstRow.click();
  await expect.poll(async () => (await state(page)).cities[cityId].queue.map(order => `${order.item.kind}:${order.item.kind === 'district' ? '' : order.item.defId}`)).toEqual([optionId]);
  await page.locator('[data-production-kind="logistics"]').click();
  await page.locator('[data-production-option="logistics:settler"]').click();
  await page.locator('[data-production-kind="pokemon"]').click();
  await page.locator('#production-list [data-production-option^="pokemon:"]').first().click();
  await expect(page.locator('#production-queue li')).toHaveCount(3);
  const etas = await page.locator('#production-queue .queue-eta').allTextContents();
  const rounds = etas.map(text => Number(/≈(\d+) 轮/.exec(text)?.[1]));
  expect(rounds.every(Number.isFinite)).toBe(true);
  expect(rounds).toEqual([...rounds].sort((a, b) => a - b));
  expect(rounds[2]).toBeGreaterThan(rounds[0]);
  await expect(page.locator('#production-queue li').first()).toHaveClass(/is-current/);

  // With three items queued, the list still starts on the first screen.
  await expectInFirstScreen(page, page.locator('.production-current'));
  await expectInFirstScreen(page, page.locator('#production-list [data-production-option]').first());
  await page.screenshot({ path: `${reports}/city-panel.png` });

  // Reorder and cancel still work from the queue rows.
  const [firstKind, firstDef] = optionId!.split(':');
  await page.locator('[data-down="0"]').click();
  await expect.poll(async () => (await state(page)).cities[cityId].queue[1].item).toEqual({ kind: firstKind, defId: firstDef });
  await page.locator('[data-remove="2"]').click();
  await expect(page.locator('#production-queue li')).toHaveCount(2);

  // 详情 holds the buildings, city network and growth details.
  await page.locator('[data-city-section="details"]').click();
  await expect(page.locator('#city-network')).toBeVisible();
  await expect(page.locator('#city-growth')).toBeVisible();
  await expect(page.locator('[data-building="headquarters"]')).toBeVisible();
  await expect(page.locator('#production-list')).toBeHidden();
  expect(errors).toEqual([]);
});

test('P0-2: a full queue disables the rows', async ({ page }) => {
  await page.goto('/?seed=12345');
  await page.locator('#animate').uncheck();
  await page.locator('[data-production-kind="pokemon"]').click();
  const row = page.locator('#production-list [data-production-option^="pokemon:"]').first();
  for (let i = 0; i < 5; i++) await row.click();
  await expect(page.locator('#production-queue li')).toHaveCount(5);
  await expect(row).toBeDisabled();
  await expect(page.locator('.production-section')).toContainText('队列已满');
});

test('v22: with every building still locked, the city opens on a production tab that has items', async ({ page }) => {
  await page.goto('/?seed=12345');
  const cityId = (await state(page)).players[0].headquartersCityId;
  await page.locator('#city-select').selectOption(String(cityId));
  await expect(page.locator('[data-production-kind="building"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#production-list [data-production-option]').first()).toBeVisible();
  // The empty buildings tab still explains itself when the player opens it.
  await page.locator('[data-production-kind="building"]').click();
  await expect(page.locator('#economy')).toContainText('研究新科技可解锁更多建筑');
});

test('painted desktop: all six production categories retain their own visible list under simultaneous city notices', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?theme=painted&seed=12345', { waitUntil: 'networkidle' });
  await page.evaluate(async () => {
    const { renderEconomyPanel } = await import('/src/browser/economy-panel.ts' as string);
    const { session } = await import('/src/browser/main.ts' as string);
    const { contentForView } = await import('/src/content/units.ts' as string);
    const { LEGENDS } = await import('/src/content/faith-legends.ts' as string);
    const { LEGEND_WONDER_IDS } = await import('/src/content/legend-wonders.ts' as string);
    const view = structuredClone(session.getView()), city = view.economy.cities[0], player = view.economy.player;
    const content = contentForView(view);
    city.population = 5; city.queue = [];
    player.registeredSpeciesIds = Object.keys(content.species).slice(0, 17);
    player.research.unlockedIds.push(...Object.values<{ requiredTech?: string }>(content.buildings).map(b => b.requiredTech).filter(Boolean));
    view.recoveringUnits.push({ cityId: city.id, kind: 'pokemon', speciesId: 'bulbasaur', roundsLeft: 2, hp: 20 });
    view.expansion.faith.ownCityForeignPressure = { [city.id]: [{ pressure: 100, founderId: 1, legend: Object.keys(LEGENDS)[0] }] };
    view.expansion.legends.clues = LEGEND_WONDER_IDS.slice(0, 6);
    renderEconomyPanel(view, city.id, () => {});
  });
  await expect(page.locator('.city-alerts')).toContainText('休养');
  await expect(page.locator('#city-faith')).toContainText('100');
  const purify = page.locator('#purify-city');
  await expect(purify).toBeInViewport({ ratio: 1 });
  await purify.click({ trial: true });
  const box = (await purify.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual((await page.locator('.production-tabs').boundingBox())!.y);
  await expect(page.locator('.quick-fill')).toBeVisible();
  for (const kind of ['building', 'pokemon', 'logistics', 'district', 'project', 'legend']) {
    await page.locator('[data-production-kind=' + kind + ']').click();
    const result = await page.locator('.production-viewport').evaluate(host => {
      function visible(el: Element) {
        const rect = el.getBoundingClientRect();
        let top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
        for (let p = el.parentElement; p; p = p.parentElement) {
          if (getComputedStyle(p).overflowY === 'visible') continue;
          const b = p.getBoundingClientRect();
          top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom);
        }
        return Math.max(0, bottom - top);
      }
      const rows = [...host.querySelectorAll('[data-production-option], .district-type-card, .legend-production li')];
      return { height: visible(host), rows: rows.length, full: rows.filter(el => visible(el) >= el.getBoundingClientRect().height - .5).length,
        overflow: host.scrollWidth - host.clientWidth, bottom: document.querySelector('#context-drawer')!.getBoundingClientRect().bottom };
    });
    expect(result.rows, kind).toBeGreaterThan(0);
    expect(result.height, kind).toBeGreaterThanOrEqual(240);
    expect(result.full, kind).toBeGreaterThanOrEqual(Math.min(4, result.rows));
    expect(result.overflow, kind).toBe(0);
    expect(result.bottom).toBeLessThanOrEqual(752);
  }
});

test('desktop first production order leaves all category targets in place', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?theme=painted&seed=12345');
  const tabs = page.locator('.production-tabs');
  const before = await tabs.boundingBox();
  await page.locator('[data-production-option]:enabled').first().click();
  await expect(page.locator('.queue-summary')).toContainText('1/5');
  expect(await tabs.boundingBox()).toEqual(before);
});
