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
    expect(await page.evaluate(() => localStorage.getItem('pokemon-civilization-autosave-v30')?.length ?? 0)).toBeGreaterThan(1000);
    await page.reload();
    await expect(page.locator('.resume-bar')).toContainText('第 2 轮');
    await page.locator('[data-resume="yes"]').tap();
    await expect.poll(async () => (await shellState(page)).round).toBe(2);
  });

  test('a legacy key is ignored and preserved when the current game autosaves', async ({ page }) => {
    const key = 'pokemon-civilization-autosave';
    const original = JSON.stringify({ state: { round: 9 }, formatVersion: 0 });
    await page.addInitScript(({ key, original }) => localStorage.setItem(key, original), { key, original });
    await page.goto('/?layout=phone');
    await expect(page.locator('.resume-bar')).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(original);
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key + '-v30')!).state.setup.gameplayVersion, key)).toBe(30);
  });

  for (const scenario of ['pending', 'rejected'] as const) {
    test(`menu new game re-enables autosave after ${scenario} resume without replacing the old slot`, async ({ page }) => {
      const current = 'pokemon-civilization-autosave-v30';
      const key = current;
      const original = JSON.stringify({ state: { round: 9 }, formatVersion: 0 });
      await page.addInitScript(({ key, original }) => {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, original);
      }, { key, original });
      await page.goto('/?layout=phone&seed=31&size=24x16');
      const bar = page.locator('.resume-bar');
      await expect(bar).toContainText('第 9 轮');
      if (scenario !== 'pending') {
        await page.locator('[data-resume="yes"]').tap();
        await expect(bar).toContainText('原档已保留');
      }
      const background = () => page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      const read = (name: string) => page.evaluate(name => localStorage.getItem(name), name);
      await background();
      expect(await read(key)).toBe(original);
      await page.locator('[data-open-screen="menu"]').tap();
      await page.locator('#new-game').tap();
      await expect(bar).toHaveCount(0);
      const active = await read(current + '-slot') ?? current;
      expect(active).not.toBe(key);
      const saved = async () => JSON.parse((await read(active))!).state;
      expect(await saved()).toMatchObject({ round: 1, setup: { gameplayVersion: 30 } });
      await page.locator('#end-turn').click({ modifiers: ['Shift'] });
      await expect.poll(async () => (await saved()).round, { timeout: 20_000 }).toBe(2);
      const roundTwo = await read(active);
      await page.evaluate(name => localStorage.removeItem(name), active);
      await background();
      expect(await read(active)).toBe(roundTwo);
      expect(await read(key)).toBe(original);
      await page.reload();
      await expect(bar).toContainText('第 2 轮');
      await page.locator('[data-resume="yes"]').tap();
      await expect(bar).toHaveCount(0);
      expect((await shellState(page)).round).toBe(2);
      expect(await read(key)).toBe(original);
    });
  }

  test('legal v30 autosave reuses one slot through repeated prompt, menu and manual switches', async ({ page }) => {
    test.setTimeout(120_000);
    const key = 'pokemon-civilization-autosave-v30';
    const manualKey = 'pokemon-civilization-save-v30';
    const background = () => page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    const open = (seed: number) => page.goto('/?layout=phone&size=24x16&seed=' + seed);
    await open(42);
    await page.locator('[data-open-screen="menu"]').tap();
    await page.locator('[data-client-action="save"]').tap();
    const read = (name: string) => page.evaluate(k => localStorage.getItem(k), name);
    const manual = await read(manualKey);
    expect(JSON.parse(manual!).state.setup.seed).toBe(42);
    await background();
    for (const [i, action] of ['prompt', 'menu', 'load', 'prompt'].entries()) {
      const prior = await read(key);
      await open(60 + i);
      const bar = page.locator('.resume-bar');
      await expect(bar).toBeVisible();
      await background();
      expect(await read(key)).toBe(prior);
      if (action === 'prompt') await page.locator('[data-resume="no"]').tap();
      else {
        await page.locator('[data-open-screen="menu"]').tap();
        await page.locator(action === 'menu' ? '#new-game' : '#load-game').tap();
      }
      await expect(bar).toHaveCount(0);
      await background();
      const seed = action === 'load' ? 42 : 60 + i;
      expect(JSON.parse((await read(key))!).state.setup).toMatchObject({ seed, gameplayVersion: 30 });
      expect(await page.evaluate(k => Object.keys(localStorage).filter(name => name.startsWith(k)), key)).toEqual([key]);
      expect(await read(manualKey)).toBe(manual);
      await page.reload();
      await page.locator('[data-resume="yes"]').tap();
      await expect(bar).toHaveCount(0);
      const loaded = await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).developerAdapter.save());
      expect(JSON.parse(loaded).state.setup.seed).toBe(seed);
    }
  });

  for (const failure of ['quota', 'pointer'] as const) {
    test('autosave ' + failure + ' failure preserves bytes, reports failure and retries without orphan slots', async ({ page }) => {
      const key = 'pokemon-civilization-autosave-v30';
      const raw = 'unreadable protected bytes';
      await page.goto('/?layout=phone&size=24x16&seed=2');
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      if (failure === 'pointer') {
        await page.addInitScript(({ key, raw }) => {
          if (!sessionStorage.getItem('seeded')) {
            localStorage.setItem(key, raw);
            sessionStorage.setItem('seeded', 'yes');
          }
        }, { key, raw });
      }
      await page.goto('/?layout=phone&size=24x16&seed=3');
      await expect(page.locator('.resume-bar')).toBeVisible();
      const read = (name: string) => page.evaluate(k => localStorage.getItem(k), name);
      const old = await read(key);
      if (failure === 'pointer') expect(old).toBe(raw);
      else expect(JSON.parse(old!).state.setup.seed).toBe(2);
      await page.evaluate(({ key, failure }) => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === (failure === 'pointer' ? key + '-slot' : key)) throw new DOMException('full', 'QuotaExceededError');
          original.call(this, name, value);
        };
        window.addEventListener('restore-storage', () => { Storage.prototype.setItem = original; }, { once: true });
      }, { key, failure });
      await page.locator('[data-resume="no"]').tap();
      const error = page.locator('#autosave-error');
      await expect(error).toContainText('自动保存失败');
      const background = () => page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      await background();
      expect(await read(key)).toBe(old);
      const names = () => page.evaluate(k => Object.keys(localStorage).filter(name => name.startsWith(k)), key);
      expect(await names()).toEqual([key]);
      await page.evaluate(() => window.dispatchEvent(new Event('restore-storage')));
      await background();
      await expect(error).toHaveCount(0);
      const active = await read(key + '-slot') ?? key;
      expect(JSON.parse((await read(active))!).state.setup.seed).toBe(3);
      if (failure === 'pointer') expect(await read(key)).toBe(raw);
      const before = (await names()).sort();
      expect(before).toHaveLength(failure === 'pointer' ? 3 : 1);
      await page.reload();
      await page.locator('[data-resume="no"]').tap();
      await expect(page.locator('.resume-bar')).toHaveCount(0);
      expect((await names()).sort()).toEqual(before);
      if (failure === 'pointer') expect(await read(key)).toBe(raw);
    });
  }

  test('two pages rejecting the same autosave cannot steal the published pointer or keep writing an orphan', async ({ page, context }) => {
    const key = 'pokemon-civilization-autosave-v30', pointer = key + '-slot';
    const manual = 'pokemon-civilization-save-v30';
    const other = await context.newPage();
    await page.goto('/guide.html');
    await page.evaluate(({ key, manual }) => {
      localStorage.setItem(key, 'rejected bytes');
      localStorage.setItem(manual, 'manual bytes');
    }, { key, manual });
    for (const [i, tab] of [page, other].entries()) {
      await tab.goto('/?layout=phone&size=24x16&seed=' + (41 + i));
      await tab.locator('[data-resume="yes"]').tap();
      await expect(tab.locator('.resume-bar')).toContainText('原档已保留');
    }
    const read = (name: string) => page.evaluate(name => localStorage.getItem(name), name);
    await page.locator('[data-resume="no"]').tap();
    const first = (await read(pointer))!;
    expect(first).toMatch(/^pokemon-civilization-autosave-v30-\d/);
    const saved = await read(first);
    expect(JSON.parse(saved!).state.setup.seed).toBe(41);
    await other.locator('[data-resume="no"]').tap();
    await expect(other.locator('#autosave-error')).toContainText('自动保存失败');
    await other.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    expect(await read(pointer)).toBe(first);
    expect(await read(first)).toBe(saved);
    expect(await page.evaluate(k => Object.keys(localStorage).filter(x => x.startsWith(k)).sort(), key)).toEqual([key, pointer, first].sort());
    const replacement = key + '-999';
    await other.evaluate(({ pointer, replacement }) => {
      localStorage.setItem(replacement, 'other page');
      localStorage.setItem(pointer, replacement);
    }, { pointer, replacement });
    await page.locator('#end-turn').click({ modifiers: ['Shift'] });
    await expect.poll(async () => (await shellState(page)).round, { timeout: 20_000 }).toBe(2);
    await expect(page.locator('#autosave-error')).toContainText('自动保存失败');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    expect(await read(pointer)).toBe(replacement);
    expect(await read(first)).toBe(saved);
    expect(await read(replacement)).toBe('other page');
    expect(await read(key)).toBe('rejected bytes');
    expect(await read(manual)).toBe('manual bytes');
  });

  for (const action of ['replace', 'remove'] as const) {
    test('autosave refuses a foreign same-slot ' + action + ' even after pagehide', async ({ page, context }) => {
      const key = 'pokemon-civilization-autosave-v30';
      const other = await context.newPage();
      await other.goto('/guide.html');
      await page.goto('/?layout=phone&size=24x16&seed=45');
      const hide = () => page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      await hide();
      expect(await page.evaluate(key => localStorage.getItem(key)?.length, key)).toBeGreaterThan(1000);
      await page.evaluate(key => window.addEventListener('storage', event => {
        if (event.key === key) document.body.dataset.externalChange = 'yes';
      }), key);
      await other.evaluate(({ key, action }) => {
        if (action === 'replace') localStorage.setItem(key, 'foreign bytes');
        else localStorage.removeItem(key);
      }, { key, action });
      await expect(page.locator('body')).toHaveAttribute('data-external-change', 'yes');
      await hide();
      await expect(page.locator('#autosave-error')).toContainText('自动保存失败');
      expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(action === 'replace' ? 'foreign bytes' : null);
      expect(await page.evaluate(key => localStorage.getItem(key + '-slot'), key)).toBeNull();
    });
  }

  test('autosave rechecks the pointer during publication and cleans up only its unpublished data', async ({ page }) => {
    const key = 'pokemon-civilization-autosave-v30';
    await page.addInitScript(key => localStorage.setItem(key, 'rejected'), key);
    await page.goto('/?layout=phone&size=24x16&seed=40');
    await page.evaluate(key => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        original.call(this, name, value);
        if (name.startsWith(key + '-') && name !== key + '-slot') {
          Storage.prototype.setItem = original;
          original.call(this, key + '-999', 'foreign');
          original.call(this, key + '-slot', key + '-999');
        }
      };
    }, key);
    await page.locator('[data-resume="no"]').tap();
    await expect(page.locator('#autosave-error')).toContainText('自动保存失败');
    const values = await page.evaluate(key => Object.fromEntries(Object.keys(localStorage).filter(k => k.startsWith(key)).map(k => [k, localStorage.getItem(k)])), key);
    expect(values).toEqual({ [key]: 'rejected', [key + '-999']: 'foreign', [key + '-slot']: key + '-999' });
  });

  {
    const version = 30;
    test('verified v' + version + ' resume keeps one autosave through repeated reloads and preserves the legacy bytes', async ({ page }) => {
      test.setTimeout(120_000);
      const legacy = 'pokemon-civilization-autosave', key = legacy + '-v30';
      await page.goto('/?layout=phone&size=24x16&seed=52');
      const original = await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).developerAdapter.save());
      expect(JSON.parse(original).state.setup.gameplayVersion).toBe(version);
      await page.goto('/guide.html');
      await page.evaluate(({ legacy, key, original }) => {
        localStorage.setItem(key, original);
        localStorage.setItem(legacy, 'untouched');
      }, { legacy, key, original });
      await page.goto('/?layout=phone&size=24x16&seed=81');
      for (let i = 0; i < 3; i++) {
        if (i) await page.reload();
        await page.locator('[data-resume="yes"]').tap();
        await expect(page.locator('.resume-bar')).toHaveCount(0);
        expect(await page.evaluate(async () => (await import('/src/browser/main.ts' as string)).session.getView().gameplayVersion)).toBe(version);
        await expect(page.locator('#screen-menu')).not.toContainText(/本局 v\d+/);
        if (i === 0) await page.locator('#end-turn').click({ modifiers: ['Shift'] });
        await expect.poll(async () => (await shellState(page)).round, { timeout: 20_000 }).toBe(2);
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        await expect(page.locator('#autosave-error')).toHaveCount(0);
        expect(await page.evaluate(k => Object.keys(localStorage).filter(x => x.startsWith(k)), key)).toEqual([key]);
        expect(await page.evaluate(k => localStorage.getItem(k), legacy)).toBe('untouched');
        expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)!).state.setup, key)).toMatchObject({ seed: 52, gameplayVersion: version });
      }
    });
  }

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

    await page.goto('/?seed=12345&size=24x16&layout=phone');
    await expect(page.locator('html')).toHaveClass(/layout-phone/);

    // Select a Pokémon unit (not a settler) so the context drawer opens and the full action bar (move/goto/attack/capture/...) appears.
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
    await expect(page.locator('.lens-picker [data-lens="disaster"]')).toHaveCount(0);

    await page.locator('.lens-picker [data-lens="settle"]').tap();
    await expect(page.locator('.lens-legend')).toBeVisible();
    await expect(page.locator('.lens-legend')).toContainText('建城');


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
    expect((await shellState(page)).drawer).toBe(false);
    await expect(page.locator('#unit-action-bar')).toBeInViewport();
    await page.locator('#drawer-tab').tap();
    await expect(page.locator('#unit-panel')).toBeInViewport();
    await page.locator('#drawer-tab').tap();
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
    expect((await shellState(page)).drawer).toBe(false);
    await page.locator('#drawer-tab').tap();
    await page.locator('[data-production-option]:enabled').first().tap();
    for (let i = 0; i < 6 && (await shellState(page)).round === 1; i++) await page.locator('#end-turn').tap();
    await expect.poll(async () => (await shellState(page)).round).toBe(2);
    expect(errors).toEqual([]);
  });
});

for (const [width, height] of [[360, 800], [390, 844]]) test.describe('painted portrait ' + width, () => {
  test.use({ viewport: { width, height }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  test('first research visit on turn one shows folded touch instructions', async ({ page }) => {
    await page.goto('/?theme=painted&seed=31&size=24x16');
    await page.locator('#field-book').tap();
    await page.locator('[data-open-screen="research"]').tap();
    await expect(page.locator('#screen-research')).toBeVisible();
    expect((await shellState(page)).round).toBe(1);
    const panel = page.locator('#research-panel');
    await expect(panel.locator('.tech-tree-help')).toHaveCount(0);
    const summary = panel.locator('details:not([open]) > summary');
    await expect(summary).toHaveText('研究说明');
    await expect(summary).toBeVisible();
    expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(panel).not.toContainText(/Shift\+点击|滚轮/);
  });

  test('painted lobby controls stay tap-sized through the expanded console and page bottom', async ({ page }) => {
    await page.goto('/multiplayer.html?theme=painted');
    await expect(page.locator('html')).toHaveClass(/layout-phone/);
    const turn = page.locator('#end-turn');
    await turn.scrollIntoViewIfNeeded();
    await expect(turn).toBeInViewport();
    const controls = page.locator(':is(button, input, select, textarea, summary, a[href], [role="button"]):visible');
    // Include every rendered control, even those above or below the viewport after scrolling.
    const undersized = () => controls.evaluateAll(items => items.flatMap(el => {
      const { width, height } = el.getBoundingClientRect();
      return width < 44 || height < 44 ? [{ control: el.id || el.tagName, width, height }] : [];
    }));
    expect.soft(await undersized()).toEqual([]);
    await page.locator('.multiplayer-developer > summary').tap();
    await expect(page.locator('#action-json')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, (document.documentElement.scrollHeight - innerHeight) / 2));
    expect.soft(await undersized()).toEqual([]);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 1)).toBe(true);
    expect(await undersized()).toEqual([]);
  });

  test('keeps orders and tools reachable, reveals the portrait once and respects subsequent panning', async ({ page }) => {
    await page.goto('/?theme=painted&seed=12345');
    const measure = () => page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const low = Math.max(rect('.hud-notices').bottom, rect('.expedition').bottom);
      const stop = Math.min(rect('#drawer-tab').top, rect('#unit-action-bar').top || innerHeight);
      return { net: stop - low, left: rect('.phone-map-tools').left, right: rect('.turn-row').right,
        bar: rect('#unit-action-bar').width, vertical: rect('[data-phone-map=in]').bottom <= rect('[data-phone-map=out]').top };
    });
    await expect(page.locator('#drawer-tab')).toBeVisible();
    expect((await measure()).net).toBeGreaterThanOrEqual(Math.max(507, height * .6));
    await page.locator('[data-cycle-unit=next]').tap();
    await expect(page.locator('#unit-action-bar')).toBeVisible();
    expect((await shellState(page)).drawer).toBe(false);
    const m = await measure();
    expect(m.net).toBeGreaterThanOrEqual(Math.max(507, height * .6));
    expect(m.bar).toBeLessThanOrEqual(width - 12);
    expect(m.left).toBeGreaterThanOrEqual(6);
    expect(m.right).toBeLessThanOrEqual(width - 6);
    expect(m.vertical).toBe(true);
    const centers = await page.evaluate(() => {
      const hint = document.querySelector<HTMLElement>('#turn-hint')!, original = hint.hidden;
      return [true, false, original].map(hidden => {
        hint.hidden = hidden;
        const box = document.querySelector('#end-turn')!.getBoundingClientRect();
        return box.top + box.height / 2;
      });
    });
    expect(new Set(centers).size).toBe(1);
    await page.locator('#drawer-tab').tap();
    await expect(page.locator('#unit-panel')).toBeInViewport();
    await expect.poll(() => page.evaluate(() => {
      const shell = window.PokemonCivShell!, probe = shell.probe!;
      const unit = probe.units().find(u => u.id === Number(String(shell.state().selection).split('|')[0]))!;
      const point = probe.tilePoint(unit.index);
      return [-28, 0, 18].every(dy => document.elementFromPoint(point.x, point.y + dy)?.id === 'map');
    })).toBe(true);
    const before = (await shellState(page)).camera;
    await page.mouse.move(140, 207); await page.mouse.down(); await page.mouse.move(202, 274, { steps: 6 }); await page.mouse.up();
    const after = (await shellState(page)).camera;
    expect(Math.abs(after.x - before.x)).toBeGreaterThan(35);
    await page.waitForTimeout(280);
    expect((await shellState(page)).camera).toEqual(after);
    await page.locator('#drawer-tab').tap();
    await page.locator('[data-cycle-unit=next]').tap();
    await page.locator('.bar-more').tap();
    const buttons = page.locator('#unit-action-bar .unit-action');
    expect(await buttons.count()).toBeGreaterThan(4);
    for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 1 });
    await page.locator('.bar-more').tap();
    await page.locator('#phone-lens-toggle').tap();
    const lenses = await page.locator('.lens-picker button:visible').evaluateAll(items => items.map(el => {
      const r = el.getBoundingClientRect();
      return r.width >= 44 && r.height >= 44 && r.top > innerHeight / 2 && r.bottom <= document.querySelector('#unit-action-bar')!.getBoundingClientRect().top;
    }));
    expect(lenses.length).toBeGreaterThan(1);
    expect(lenses.every(Boolean)).toBe(true);
  });
});
