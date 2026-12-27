// Gameplay v30 faith UI (module-plan.md §2.1 F6, §2.10 U2/U8):
// - Founding screen legend & tenet comparison cards, offering cap display, sanctuary "80 金建立" callout
// - Owned city foreign faith pressure bar, >= 50 warning notification, PurifyCity action and 3-round cooldown
// - Faith panel spread-targets list including a visible enemy city, active spread from browser UI, and per-round repeat lock
// - Zero horizontal overflow and >= 40px touch buttons on desktop, landscape and portrait.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { PlayerView } from '../../src/core/model.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { observe } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { faithPanelState, faithV30Fixture } from './fixtures/faith-v30.ts';
import { openScreen, showDetails, stopAnimation } from './ui.ts';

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
  await page.goto('/?dev=1&seed=4&size=24x16');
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
  await expect(victoryToast).toHaveCount(1);
  await expect(victoryToast).toBeVisible();
  await expect(victoryToast).toContainText(`${fixture.initialRivalFaithProgress}%`);

  await pressureToast.locator('.toast-icon').click();
  await expect(page.locator('#purify-city')).toHaveAttribute('data-purify-city', String(fixture.ownHqId));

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
    await faithCard.locator(':scope > summary').click();
  }
  await expect(faithCard.locator('.faith-stats')).toContainText(`${fixture.initialOfferingPoints}/${fixture.offeringCap}`);
  const readyCount = () => faithCard.locator('[data-spread-target] button:enabled').count();
  await expect(faithCard.locator('.faith-stats')).toContainText(`当前可选 ${await readyCount()} 城`);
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
  await expect(faithCard.locator('.faith-stats')).toContainText(`当前可选 ${await readyCount()} 城`);

  // ResizeObserver schedules a controls render that replaces the panel. Wait for the
  // resized canvas and the same connected row across frames before scrolling it.
  const postSpread = await view(page);
  const selectable = await readyCount();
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
                  firstRect!.top === secondRect!.top &&
                  firstRect!.left === secondRect!.left &&
                  firstRect!.width === secondRect!.width &&
                  firstRect!.height === secondRect!.height,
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
  await mobileEnemyRow.scrollIntoViewIfNeeded();
  await expect(mobileEnemyRow).toBeInViewport({ ratio: 1 });
  const mobileRowBox = await mobileEnemyRow.boundingBox();
  const screenBodyBox = await page.locator('#screen-world .screen-body').boundingBox();
  expect(mobileRowBox).not.toBeNull();
  expect(screenBodyBox).not.toBeNull();
  expect(mobileRowBox!.x).toBeGreaterThanOrEqual(0);
  expect(mobileRowBox!.x + mobileRowBox!.width).toBeLessThanOrEqual(844 + 1);
  expect(mobileRowBox!.y).toBeGreaterThanOrEqual(Math.max(0, screenBodyBox!.y - 1));
  expect(mobileRowBox!.y + mobileRowBox!.height).toBeLessThanOrEqual(Math.min(390, screenBodyBox!.y + screenBodyBox!.height + 1));
  expect((await view(page)).commandSeq).toBe(postSpread.commandSeq);
  await expect(mobileEnemyRow).toContainText('压力 50/100');
  await expect(mobileEnemyRow).toContainText('本回合已对该城传教');
  await expect(mobileEnemyRow.locator('button')).toBeDisabled();
  expect(await readyCount()).toBe(selectable);
  await expect(mobileFaithCard.locator('.faith-stats')).toContainText(`当前可选 ${selectable} 城`);
  expect(await mobileFaithCard.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await checkLayout(page, '#faith-spread-targets', '844x390-after-spread');
  await page.screenshot({ path: `${dir}/v30-faith-targets-mobile.png` });

  expect(errors).toEqual([]);
});

async function renderWorld(page: Page, input: PlayerView) {
  await page.evaluate(async snapshot => {
    const path = '/src/browser/expansion-panel.ts';
    (await import(path)).renderExpansionPanel(snapshot, null, snapshot.economy.player.headquartersCityId, () => {}, false);
  }, input);
}

async function checkLayout(page: Page, selector: string, label: string) {
  const measurements = await page.locator(selector).evaluate(root => {
    const boxes = [document.documentElement, root, ...root.querySelectorAll<HTMLElement>('*')].filter(el => el.clientWidth);
    const text = boxes.filter(el => [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()));
    const buttons = boxes.filter(el => el.matches('button, summary'));
    return {
      clipped: boxes.filter(el => el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === 'ellipsis')
        .map(el => [el.className, el.scrollWidth, el.clientWidth]),
      minFont: Math.min(...text.map(el => parseFloat(getComputedStyle(el).fontSize))),
      minButton: Math.min(...buttons.map(el => el.getBoundingClientRect().height)),
    };
  });
  console.log(label, measurements);
  expect(measurements.clipped).toEqual([]);
  expect(measurements.minFont).toBeGreaterThanOrEqual(12);
  const painted = await page.locator('html').evaluate(el => el.classList.contains('theme-painted'));
  expect(measurements.minButton).toBeGreaterThanOrEqual(painted ? 44 : 40);
  expect(Number.isFinite(measurements.minButton)).toBe(true);
}

for (const [width, height] of [[1280, 900], [844, 390], [390, 844]]) {
  const size = `${width}x${height}`;
  test.describe(size, () => {
    test.use({ viewport: { width, height }, hasTouch: width < 1000 });
    test('real save purification, pressure boundaries and remembered targets', async ({ page }) => {
      test.setTimeout(240_000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      const fixture = faithV30Fixture();
      await page.goto('/?dev=1&seed=4&size=24x16');
      await stopAnimation(page);
      await page.locator('#import-save').setInputFiles({
        name: 'faith-v30.json', mimeType: 'application/json', buffer: Buffer.from(fixture.save),
      });
      await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 120_000 });
      await showDetails(page);
      const panel = page.locator('#city-faith'), purify = panel.locator('#purify-city');
      await expect(purify).toBeEnabled();
      await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await checkLayout(page, '#city-faith', size);
      await expect(purify).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: `${dir}/${size}-before.png` });
      const before = await view(page);
      if (width < 1000) await purify.tap();
      else await purify.click();
      await expect(purify).toBeDisabled();
      await expect(purify).toContainText('冷却 3 轮');
      const after = await view(page);
      const ready = after.expansion!.faith!.purifyReadyAtRound![fixture.ownHqId];
      console.log(size, { gold: [before.economy.player.gold, after.economy.player.gold], round: after.round, ready });
      expect(after.economy.player.gold).toBe(before.economy.player.gold - 40);
      expect(ready).toBe(before.round + 3);
      await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: `${dir}/${size}-after.png` });

      // Separate synthetic stress cases use the production renderer, never the save or live session.
      const { state, hqId, shrine } = faithPanelState();
      for (const pressure of [84, 85]) {
        state.expansion!.faith!.pressure[hqId] = { 1: 150, 2: pressure };
        const snapshot = observe(state, 0);
        await page.evaluate(async input => {
          const path = '/src/browser/economy-panel.ts';
          (await import(path)).renderEconomyPanel(input, input.economy.player.headquartersCityId, () => {}, false);
        }, snapshot);
        await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
        await expect(panel.locator('.faith-pressure-label')).toHaveText(['凤凤王 · 乔伊小姐', '烈烈空坐 · 君莎小姐']);
        await expect(panel.locator('.faith-pressure-val')).toHaveText(['150/100', `${pressure}/100`]);
        const fills = await panel.locator('.faith-pressure-bar').evaluateAll(bars => bars.map(bar => {
          const width = bar.getBoundingClientRect().width;
          return [bar.clientHeight, Math.round(100 * bar.firstElementChild!.getBoundingClientRect().width / width),
            Math.round(100 * (bar.lastElementChild!.getBoundingClientRect().left - bar.getBoundingClientRect().left) / width)];
        }));
        expect(fills).toEqual([[7, 100, 50], [7, pressure, 50]]);
        await checkLayout(page, '#city-faith', `${size}-${pressure}`);
        await expect(purify).toBeInViewport({ ratio: 1 });
        await page.screenshot({ path: `${dir}/${size}-pressure-${pressure}.png` });
      }

      await openScreen(page, 'world');
      const card = page.locator('[data-system="s40-faith"]');
      const scouting = card.locator('.faith-scouting');
      const targets = card.locator('#faith-spread-targets');
      const other = structuredClone(state);
      state.cities[930].ownerId = 2;
      state.expansion!.faith!.pressure[930] = { 0: 135 };
      shrine.ownerId = 3;
      for (const points of [25, 40]) {
        other.expansion!.civilization.players[0].offeringPoints = points;
        state.expansion!.civilization.players[0].offeringPoints = points;
        const first = observe(other, 0), second = observe(state, 0);
        expect(canonicalSerialize(second)).toBe(canonicalSerialize(first));
        expect(first.expansion!.faith!.ownPressure[930]).toBeUndefined();
        expect(first.expansion!.faith!.ownPressure[920]).toBe(0);
        const results = [];
        for (const snapshot of [first, second]) {
          await renderWorld(page, snapshot);
          if (!(await card.evaluate(el => (el as HTMLDetailsElement).open))) await card.locator(':scope > summary').click();
          await expect(card.locator('.faith-stats')).toContainText('当前可选 2 城');
          await expect(card).not.toContainText(/未曾见过|可见或曾见过|本轮可传/);
          await expect(scouting).not.toHaveAttribute('open', '');
          await expect(scouting.locator('summary')).toHaveText('待侦察（2 座 · 迷雾中）');
          await scouting.locator('summary').click();
          await expect(scouting).toContainText('需重新取得视野后传教');
          await expect(scouting).not.toContainText(/压力|交战|\d+ 点|\/100/);
          await expect(scouting.locator('button')).toHaveCount(0);
          await expect(targets.locator('button:enabled')).toHaveCount(2);
          const rows = await targets.locator('li').evaluateAll(items => items.map(item => ({
            id: item.dataset.spreadTarget ?? item.dataset.scoutCity, text: item.textContent,
            buttons: [...item.querySelectorAll('button')].map(b => [b.innerText, b.disabled, b.title]),
          })));
          expect(rows.map(row => row.id)).toEqual(['921', '920', '930', '931']);
          results.push(rows);
          await expect(card.locator('[data-spread-target="920"]')).toContainText('压力 0/100');
          await expect(page.locator('[data-system="s24-sanctuaries"]')).toContainText('迷雾中，归属未知');
          await targets.evaluate(el => el.scrollIntoView({ block: 'center' }));
          await checkLayout(page, '#faith-spread-targets', `${size}-targets`);
          await scouting.scrollIntoViewIfNeeded();
          await page.screenshot({ path: `${dir}/${size}-scouting-${points}-${results.length}.png` });
          await scouting.locator('summary').click();
        }
        expect(results[1]).toEqual(results[0]);
        console.log(size, points, 'same-view rows', JSON.stringify(results[0]));
        const spread = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'SpreadFaith', cityId: 921 } });
        if (!spread.ok) throw new Error(spread.reason);
        await renderWorld(page, observe(spread.state, 0));
        const left = points === 25 ? 0 : 1;
        await expect(card.locator('.faith-stats')).toContainText(`当前可选 ${left} 城`);
        await expect(targets.locator('button:enabled')).toHaveCount(left);
      }
      expect(errors).toEqual([]);
    });
  });
}

test('offering previews match settlement, eligibility and remaining summon thresholds', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto('/?dev=1&seed=4&size=24x16');
  await openScreen(page, 'world');
  const { state, hqId } = faithPanelState();
  const exp = state.expansion!, player = exp.civilization.players[0];
  const card = page.locator('[data-system="s23-faith"]');
  const food = card.getByRole('button', { name: '供奉食物' });
  const gold = card.getByRole('button', { name: '供奉金币' });
  player.summonedPhantomIds = ['scientist', 'engineer', 'merchant'];
  player.nextPhantomCost = 75;
  const render = () => renderWorld(page, observe(state, 0));
  await render();
  await card.locator('summary').click();
  await expect(food).toBeDisabled();
  await expect(gold).toBeDisabled();
  await expect(card).toContainText('需持有 1 座圣所将上限升至 80（当前 0 座）');
  await expect(card).toContainText('剩余可选 2 类');
  await expect(card).not.toContainText(/可抢|空位/);
  for (const building of ['gym', 'hall']) {
    if (building === 'gym') exp.essences!.gyms[hqId] = 'life';
    else {
      delete exp.essences!.gyms[hqId];
      exp.contests![0].halls.push(hqId);
    }
    for (const points of [57, 59, 60]) {
      player.offeringPoints = points;
      await render();
      for (const resource of ['food', 'gold'] as const) {
        const result = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'MakeOffering', cityId: hqId, resource } });
        expect(result.ok).toBe(points < 60);
        await expect(resource === 'food' ? food : gold).toBeEnabled({ enabled: result.ok });
        if (result.ok) {
          const gain = result.state.expansion!.civilization.players[0].offeringPoints - points;
          expect(gain).toBe(60 - points);
          await expect(card).toContainText(`实得 +${gain} 点，将达上限 60`);
          await expect(card).toContainText('仍扣全价');
        } else await expect(card).toContainText('已达供奉上限');
      }
      await card.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await checkLayout(page, '[data-system="s23-faith"]', `${building}-${points}`);
      await page.screenshot({ path: `${dir}/offering-${building}-${points}.png` });
    }
  }
  player.offeredThisRoundByCity[hqId] = 'food';
  await render();
  await expect(card).toContainText('本城本轮已供奉');
  delete player.offeredThisRoundByCity[hqId];
  exp.contests![0].halls = [];
  player.summonedPhantomIds.push('general');
  player.nextPhantomCost = 90;
  exp.civilization.sanctuaries[0].ownerId = 0;
  player.offeringPoints = 80;
  await render();
  await expect(card).toContainText('需持有 2 座圣所将上限升至 100（当前 1 座）');
  await expect(card).toContainText('剩余可选 1 类');
  exp.civilization.sanctuaries[1].ownerId = 0;
  player.offeringPoints = 90;
  await render();
  await expect(card).toContainText('己方圣所 2 座');
  await expect(card).not.toContainText('高于当前上限');
  await expect(card.getByRole('button', { name: '召唤大艺术家幻影' })).toBeEnabled();
  await expect(gold).toBeEnabled();
  player.summonedPhantomIds.push('artist');
  await render();
  await expect(card).toContainText('五类幻影均已召唤');
  await expect(card).not.toContainText('第 6 次');
  expect(errors).toEqual([]);
});

test('city pressure and faith victory keep separate warning thresholds and keys', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto('/?dev=1&seed=4&size=24x16');
  const { state, hqId } = faithPanelState();
  const snapshot = observe(state, 0);
  const faith = snapshot.expansion!.faith!;
  for (const pressure of [49, 50]) for (const progress of [74, 75]) {
    faith.ownCityForeignPressure![hqId] = [{ founderId: 1, legend: 'hooh', pressure }];
    faith.faithProgress![1] = progress;
    const warnings = await page.evaluate(async input => {
      const path = '/src/browser/notifications.ts';
      return (await import(path) as typeof import('../../src/browser/notifications.ts')).faithWarningToasts(input);
    }, snapshot);
    const city = warnings.find(item => item.key === `faith-pressure:${hqId}`);
    expect(city?.target).toEqual(pressure === 50 ? { kind: 'city', cityId: hqId } : undefined);
    expect(warnings.filter(item => item.key === 'alarm:1:faith')).toHaveLength(progress === 75 ? 1 : 0);
  }
  expect(errors).toEqual([]);
});
