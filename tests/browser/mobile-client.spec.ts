import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// Phone / Android client layer (src/browser/shell/client.ts, src/mobile.css, docs/tech/android-client.md).

type ShellState = { phone: boolean; shell: boolean; screen: string | null; drawer: boolean; selection: string; action: string; round: number;
  camera: { x: number; y: number; zoom: number } };
const shellState = (page: Page) => page.evaluate(() => (window as unknown as { PokemonCivShell: { state(): unknown } }).PokemonCivShell.state()) as Promise<ShellState>;
const back = (page: Page) => page.evaluate(() => (window as unknown as { PokemonCivShell: { onBack(): boolean } }).PokemonCivShell.onBack());

test.describe('desktop', () => {
  test('desktop pages keep the desktop layout: no phone class, no extra screens or hub', async ({ page }) => {
    await page.goto('/?seed=12345');
    await expect(page.locator('#end-turn')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.classList.contains('layout-phone'))).toBe(false);
    await expect(page.locator('[data-open-screen]')).toHaveCount(10);
    await expect(page.locator('#screen-guide, #screen-settings, #drawer-tab, .client-hub')).toHaveCount(0);
    await expect(page.locator('.map-toolbar')).toBeVisible();
    await expect(page.locator('#context-drawer')).toBeVisible();
    await expect(page.locator('#screen-menu .menu-links a[href="/guide.html"]')).toHaveAttribute('target', '_blank');
  });
});

test.describe('phone landscape', () => {
  test.use({ viewport: { width: 915, height: 412 }, hasTouch: true, isMobile: true });

  test('floating field book, full-bleed map and a slide-over drawer that follows the selection', async ({ page }) => {
    await page.goto('/?seed=12345&layout=phone');
    await expect(page.locator('html')).toHaveClass(/layout-phone/);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.locator('#field-book')).toBeVisible();
    const map = (await page.locator('#map').boundingBox())!;
    expect(map.width).toBeGreaterThanOrEqual(900);
    expect(map.height).toBe(412);
    await expect(page.locator('.map-toolbar')).toBeHidden();
    await expect(page.locator('.phone-map-tools button')).toHaveCount(4);
    // Every launcher entry and the end-turn button are tap-sized.
    for (const box of await page.locator('.launcher button:visible, #end-turn, #drawer-tab, .phone-map-tools button').evaluateAll(items =>
      items.map(item => item.getBoundingClientRect()).filter(rect => rect.width > 0).map(rect => ({ w: rect.width, h: rect.height })))) {
      expect(Math.min(box.w, box.h)).toBeGreaterThanOrEqual(44);
    }

    await page.locator('#drawer-tab').tap();
    await expect(page.locator('#context-drawer')).toBeInViewport();
    expect((await shellState(page)).drawer).toBe(true);
    await page.locator('#drawer-tab').tap();
    expect((await shellState(page)).drawer).toBe(false);

    // A unit chosen from the turn reminders slides the drawer in with its panel.
    await page.locator('#orders').tap();
    await page.locator('#turn-reminders [data-reminder^="unit:"]').first().tap();
    await expect.poll(async () => (await shellState(page)).drawer).toBe(true);
    await expect(page.locator('#unit-panel')).toBeInViewport();
    await expect(page.locator('#unit-action-bar')).toBeVisible();
    const bar = (await page.locator('#unit-action-bar').boundingBox())!, turn = (await page.locator('.turn-block').boundingBox())!;
    expect(bar.y + bar.height).toBeLessThanOrEqual(turn.y + 1);
  });

  test('pages that lived outside the game open as in-game screens from the menu hub', async ({ page }) => {
    await page.goto('/?seed=12345&layout=phone');
    await page.locator('[data-open-screen="menu"]').tap();
    await expect(page.locator('.client-hub button')).toHaveCount(5);
    await expect(page.locator('#screen-menu .menu-links')).toBeHidden();

    await page.locator('[data-client-open="guide"]').tap();
    await expect(page.locator('#screen-guide')).toBeVisible();
    const guide = page.frameLocator('#client-guide-frame');
    await expect(guide.locator('#guide-nav a').first()).toBeVisible();
    await expect(guide.locator('html')).toHaveClass(/guide-embed/);
    await expect(guide.locator('.guide-back')).toBeHidden();
    expect(await back(page)).toBe(true);
    await expect(page.locator('#screen-host')).toBeHidden();

    // The leader link in 菜单 (guide.html#leaders, a new tab on desktop) opens the in-game guide at that section.
    await page.locator('[data-open-screen="menu"]').tap();
    await page.locator('#leader-setup-note a').tap();
    await expect(page.locator('#screen-guide')).toBeVisible();
    await expect.poll(() => page.locator('#client-guide-frame').evaluate(frame => (frame as HTMLIFrameElement).contentWindow?.location.hash)).toBe('#leaders');
    await back(page);

    await page.locator('[data-open-screen="menu"]').tap();
    await page.locator('[data-client-open="settings"]').tap();
    await expect(page.locator('#screen-settings #show-yields')).toBeVisible();
    await expect(page.locator('#screen-settings #animate')).toBeVisible();
    await expect(page.locator('#screen-settings #theme-settings')).toBeVisible();
    await expect(page.locator('#screen-settings #audio-settings-root')).toBeVisible();
    // The moved toggle still drives the game.
    const yieldsBefore = await page.locator('#show-yields').isChecked();
    await page.locator('#screen-settings #show-yields').tap();
    await expect(page.locator('#show-yields')).toBeChecked({ checked: !yieldsBefore });
    await back(page);

    await page.locator('[data-open-screen="menu"]').tap();
    await page.locator('[data-client-open="legend"]').tap();
    await expect(page.locator('#screen-legend #legend li').first()).toBeVisible();
    await back(page);

    await page.locator('[data-open-screen="menu"]').tap();
    await page.locator('[data-client-open="multiplayer"]').tap();
    await expect(page.locator('#client-mp-open')).toBeVisible();
    await page.locator('#client-mp-link').fill('https://evil.example/x');
    await page.locator('#client-mp-join').tap();
    await expect(page.locator('#client-mp-status')).toContainText('邀请链接');
    await page.locator('#client-mp-open').tap();
    await expect(page).toHaveURL(/\/multiplayer\.html/);
    await expect(page.locator('.client-page-back')).toBeVisible();
    expect(await back(page)).toBe(false);
    await page.locator('.client-page-back').tap();
    await expect(page.locator('#end-turn')).toBeVisible();
  });

  test('the back key closes the topmost layer, then reports there is nothing left', async ({ page }) => {
    await page.goto('/?seed=12345&layout=phone');
    await page.locator('#orders').tap();
    await page.locator('#turn-reminders [data-reminder^="unit:"]').first().tap();
    await expect.poll(async () => (await shellState(page)).selection).not.toBe('');
    await page.locator('#field-book').tap();
    await page.locator('[data-open-screen="research"]').tap();
    await expect(page.locator('#screen-research')).toBeVisible();
    expect(await back(page)).toBe(true);
    await expect(page.locator('#screen-host')).toBeHidden();
    expect(await back(page)).toBe(true);
    expect((await shellState(page)).selection).toBe('');
    let closes = 0;
    while (await back(page)) { closes += 1; expect(closes).toBeLessThan(5); }
    expect(await back(page)).toBe(false);
    await expect(page.locator('#end-turn')).toBeVisible();
  });

  test('pinch and the zoom buttons zoom the map; the turn ends and the game is autosaved and offered back', async ({ page }) => {
    await page.goto('/?seed=12345&layout=phone');
    const before = (await shellState(page)).camera.zoom;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Array<[number, number]>) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
    await touch('touchStart', [[400, 220], [500, 220]]);
    for (const step of [1, 2, 3, 4, 5]) await touch('touchMove', [[400 - step * 20, 220], [500 + step * 20, 220]]);
    await touch('touchEnd', []);
    const pinched = (await shellState(page)).camera.zoom;
    expect(pinched).toBeGreaterThan(before * 1.4);
    await page.locator('[data-phone-map="out"]').tap();
    expect((await shellState(page)).camera.zoom).toBeLessThan(pinched);

    // Long press on 下一回合 (touch has no Shift+click) ends the turn without walking through the to-do guide.
    await expect(page.locator('#turn-hint')).toHaveAttribute('data-phone-text', /长按/);
    const end = (await page.locator('#end-turn').boundingBox())!;
    await touch('touchStart', [[end.x + end.width / 2, end.y + end.height / 2]]);
    await page.waitForTimeout(900);
    await touch('touchEnd', []);
    await expect(page.locator('#screen-host')).toBeHidden();
    await expect.poll(async () => (await shellState(page)).round, { timeout: 20_000 }).toBe(2);
    expect(await page.evaluate(() => localStorage.getItem('pokemon-civilization-autosave')?.length ?? 0)).toBeGreaterThan(1000);
    await page.reload();
    await expect(page.locator('.resume-bar')).toContainText('第 2 轮');
    await page.locator('[data-resume="yes"]').tap();
    await expect.poll(async () => (await shellState(page)).round).toBe(2);
  });

  test('the Android shell user agent / ?client=android marks the shell and shows its settings entry', async ({ page }) => {
    await page.goto('/?seed=12345&client=android');
    await expect(page.locator('html')).toHaveClass(/client-shell/);
    await page.locator('[data-open-screen="menu"]').tap();
    await page.locator('[data-client-open="settings"]').tap();
    await expect(page.locator('#client-shell-settings')).toBeVisible();
    await expect(page.locator('#client-version')).toContainText('安卓客户端');
    // Hidden developer options: tap the version 7 times.
    await expect(page.locator('#dev-drawer')).toBeHidden();
    for (let i = 0; i < 7; i++) await page.locator('#client-version').tap();
    await expect(page.locator('#client-dev-hint')).toBeVisible();
  });
});

test.describe('phone landscape 844x390 (C3: drawer action bar clearance & info lenses)', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  test('drawer open at 844x390 keeps move/goto/attack fully visible, unoccluded and tappable, and supports info lenses', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));

    await page.goto('/?seed=12345&gameplay=28&size=24x16&layout=phone');
    await expect(page.locator('html')).toHaveClass(/layout-phone/);

    // Select a Pokémon unit (not a settler) so the context drawer opens and the full v28 action bar (move/goto/attack/capture/...) appears.
    const pokemonUnitId = await page.evaluate(() => {
      const units = (window as unknown as { PokemonCivShell: { probe: { units(): Array<{ id: number; kind: string }> } } }).PokemonCivShell.probe.units();
      return units.find(u => u.kind === 'pokemon')?.id ?? null;
    });
    expect(pokemonUnitId).not.toBeNull();
    await page.locator('#orders').tap();
    const pokemonReminder = page.locator(`#turn-reminders [data-reminder="unit:${pokemonUnitId}"]`);
    if (await pokemonReminder.count()) {
      await pokemonReminder.tap();
    } else {
      await page.locator('#turn-reminders [data-reminder^="unit:"]').first().tap();
      if (!(await page.locator('#unit-action-bar [data-action="attack"]').count())) {
        await page.locator('[data-cycle-unit="next"]').tap();
      }
    }
    await expect.poll(async () => (await shellState(page)).drawer).toBe(true);
    await expect(page.locator('#context-drawer')).toBeInViewport();
    await expect(page.locator('#unit-action-bar')).toBeVisible();

    const toolsBox = (await page.locator('.phone-map-tools').boundingBox())!;
    const tabBox = (await page.locator('#drawer-tab').boundingBox())!;
    const turnBox = (await page.locator('.turn-block').boundingBox())!;

    for (const action of ['move', 'goto', 'attack'] as const) {
      const btn = page.locator(`#unit-action-bar [data-action="${action}"]`);
      await expect(btn, `button ${action} visible`).toBeVisible();
      const box = (await btn.boundingBox())!;
      expect(box.x, `${action} left >= 0`).toBeGreaterThanOrEqual(0);
      expect(box.y, `${action} top >= 0`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${action} right <= 844`).toBeLessThanOrEqual(844);
      expect(box.y + box.height, `${action} bottom <= 390`).toBeLessThanOrEqual(390);
      expect(overlaps(box, toolsBox), `${action} must not overlap left .phone-map-tools`).toBe(false);
      expect(overlaps(box, tabBox), `${action} must not overlap #drawer-tab`).toBe(false);
      expect(overlaps(box, turnBox), `${action} must not overlap .turn-block`).toBe(false);

      // Verify hit-testing at the center of the button hits the button itself (not occluded by any overlay).
      const hitAction = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-action]');
        return el?.dataset.action ?? null;
      }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      expect(hitAction, `${action} center hit-test`).toBe(action);
    }

    // Actually tap Move and verify it enters move mode while the drawer stays open.
    await page.locator('#unit-action-bar [data-action="move"]').tap();
    await expect(page.locator('#unit-action-bar [data-action="move"]')).toHaveClass(/selected/);
    await page.locator('#unit-action-bar [data-action="move"]').tap();

    // Information lens entry in the phone map toolbar toggles picker + legend.
    const lensToggle = page.locator('#phone-lens-toggle');
    await expect(lensToggle).toBeVisible();
    await expect(page.locator('.lens-picker')).toBeHidden();
    await lensToggle.tap();
    await expect(page.locator('.lens-picker')).toBeVisible();
    await expect(page.locator('.lens-picker [data-lens="settle"]')).toBeVisible();
    await expect(page.locator('.lens-picker [data-lens="disaster"]')).toBeVisible();

    await page.locator('.lens-picker [data-lens="settle"]').tap();
    await expect(page.locator('.lens-legend')).toBeVisible();
    await expect(page.locator('.lens-legend')).toContainText('建城');

    await page.locator('.lens-picker [data-lens="disaster"]').tap();
    await expect(page.locator('.lens-legend')).toContainText('火山喷发');

    // Turning lens off hides the legend; tapping toggle closes the lens picker.
    await page.locator('.lens-picker [data-lens=""]').tap();
    await expect(page.locator('.lens-legend')).toBeHidden();
    await lensToggle.tap();
    await expect(page.locator('.lens-picker')).toBeHidden();

    expect(errors).toEqual([]);
  });
});

test.describe('portrait field', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('finish a turn by touch and rotate with the same selection, research screen and map centre', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto('/?seed=31&size=30x20');
    await expect(page.locator('.rotate-hint')).toHaveCount(0);
    await page.locator('#orders').tap();
    await page.locator('[data-reminder^="unit:"]').first().tap();
    await expect(page.locator('#unit-panel')).toBeInViewport();
    await page.locator('#field-book').tap();
    await page.locator('[data-open-screen="research"]').tap();
    const original = await shellState(page);
    expect(original.selection).not.toBe('');
    for (const [width, height] of [[844, 390], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => page.locator('#map').boundingBox()).toEqual({ x: 0, y: 0, width, height });
      await expect.poll(async () => {
        const { camera, screen, selection, round } = await shellState(page);
        return { screen, selection, round, dx: Math.round(camera.x - original.camera.x), dy: Math.round(camera.y - original.camera.y) };
      }).toEqual({ screen: 'research', selection: original.selection, round: original.round, dx: (width - 390) / 2, dy: (height - 844) / 2 });
    }
    await page.locator('#research-panel [data-tech]').first().tap();
    await page.locator('#screen-research .screen-close').tap();
    for (const [width, height] of [[844, 390], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => page.evaluate(() => {
        const shell = window.PokemonCivShell!, probe = shell.probe!;
        const unit = probe.units().find(u => u.id === Number(String(shell.state().selection).split('|')[0]))!;
        const point = probe.tilePoint(unit.index);
        return document.elementFromPoint(point.x, point.y)?.id;
      })).toBe('map');
      expect((await shellState(page)).selection).toBe(original.selection);
    }
    await page.locator('#end-turn').tap();
    await page.locator('[data-charter="gymCode"]').tap();
    await page.locator('#screen-policy .screen-close').tap();
    await page.locator('#end-turn').tap();
    await page.locator('[data-production-option]:enabled').first().tap();
    for (let i = 0; i < 6 && (await shellState(page)).round === 1; i++) await page.locator('#end-turn').tap();
    await expect.poll(async () => (await shellState(page)).round).toBe(2);
    expect(errors).toEqual([]);
  });
});
