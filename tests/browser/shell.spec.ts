import { expect, test } from '@playwright/test';
import type { GameState } from '../../src/core/model.ts';
import type { ScreenId } from './ui.ts';
import { closeScreen, openScreen } from './ui.ts';

const SCREENS: ScreenId[] = ['victory', 'research', 'policy', 'era', 'leader', 'diplomacy', 'world', 'log', 'menu'];
async function state(page: import('@playwright/test').Page): Promise<GameState> {
  return page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getState(); });
}

test('the map fills the window and every launcher entry opens its own screen', async ({ page }) => {
  await page.goto('/?seed=12345');
  const map = (await page.locator('#map').boundingBox())!;
  expect(map.width).toBeGreaterThan(1280 * .6);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  await expect(page.locator('#screen-host')).toBeHidden();
  for (const id of SCREENS) {
    if (id !== 'menu') await page.locator('#field-book').click();
    await page.locator(`[data-open-screen="${id}"]`).click();
    await expect(page.locator(`#screen-${id}`)).toBeVisible();
    await expect(page.locator('.screen:not([hidden])')).toHaveCount(1);
    await expect(page.locator(`[data-open-screen="${id}"]`)).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.locator('#screen-host')).toBeHidden();
  }
  await openScreen(page, 'era');
  await page.locator('#screen-era .screen-close').click();
  await expect(page.locator('#screen-host')).toBeHidden();
  await openScreen(page, 'leader');
  await page.locator('.screen-backdrop').click({ position: { x: 5, y: 5 } });
  await expect(page.locator('#screen-host')).toBeHidden();
});

test('research tree cards start research and show each discovery', async ({ page }) => {
  await page.goto('/?seed=12345');
  await page.keyboard.press('r');
  await expect(page.locator('#screen-research')).toBeVisible();
  await expect(page.locator('#research-topic')).toBeFocused();
  await expect(page.locator('[data-tree-node]')).toHaveCount(30);
  await expect(page.locator('[data-tree-node="ballCraft"]')).toHaveClass(/locked/);
  await page.locator('[data-tree-node="domestication"]').click();
  await expect(page.locator('#research-panel .tech-eureka')).toContainText('初次交手');
  expect((await state(page)).players[0].research.techId).toBe('domestication');
  await expect(page.locator('[data-tree-node="domestication"]')).toHaveClass(/active/);
  await expect(page.locator('#research-status')).toContainText('驯化');
  await closeScreen(page);
  await expect(page.locator('#turn-reminders')).not.toContainText('选择研究');
});

test('the yield layer toggles from the toolbar and the Y key without changing game state, and the choice is remembered', async ({ page }) => {
  await page.goto('/?seed=12345');
  const before = JSON.stringify(await state(page));
  // docs/design/art-gameplay-next.md phase 1: off by default on the 绘卷 map (the default theme).
  await expect(page.locator('#show-yields')).not.toBeChecked();
  await page.locator('#map').focus();
  await page.keyboard.press('y');
  await expect(page.locator('#show-yields')).toBeChecked();
  await page.locator('#show-yields').uncheck();
  expect(JSON.stringify(await state(page))).toBe(before);
  await page.locator('#map').focus();
  await page.keyboard.press('y');
  await expect(page.locator('#show-yields')).toBeChecked();
  // Remembered over a reload, and over a theme switch once chosen.
  await page.reload();
  await expect(page.locator('#show-yields')).toBeChecked();
  await page.goto('/?seed=12345&theme=pixel');
  await expect(page.locator('#show-yields')).toBeChecked();
});

test('the pixel map keeps yields on by default', async ({ page }) => {
  await page.goto('/?seed=12345&theme=pixel');
  await expect(page.locator('#show-yields')).toBeChecked();
});

for (const width of [1440, 1100, 900, 390, 381, 375, 360]) test(`field resources and book never overlap or clip at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/?seed=12345');
  const layout = await page.evaluate(() => {
    const stats = document.querySelector<HTMLElement>('.hud-stats')!, launcher = document.querySelector<HTMLElement>('#field-book')!.getBoundingClientRect();
    const box = stats.getBoundingClientRect();
    return { clipped: stats.scrollWidth - stats.clientWidth, overflowX: document.documentElement.scrollWidth - innerWidth,
      overlap: launcher.top < box.bottom && launcher.left < box.right && launcher.right > box.left };
  });
  expect(layout).toEqual({ clipped: 0, overflowX: 0, overlap: false });
});

for (const width of [360, 390, 1440]) test(`painted panel trim stays clear of text at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 360 ? 800 : width === 390 ? 844 : 900 });
  await page.goto('/?theme=painted&seed=12345');
  // Align the three exposures even if the entrance transition would otherwise finish mid-capture.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // A single pixel of inset brass can intersect the first stroke. Check the entire backing, including both ends.
  const researchLabel = width < 600 ? '#research-panel details > summary' : '.tech-tree-help';
  for (const [screen, selector] of [['research', researchLabel], ['policy', '.policy-status'], ['legends', '.legend-summary']] as const) {
    await openScreen(page, screen);
    const label = page.locator(selector);
    await expect(label).toBeVisible();
    // Measure the panel copy at its own ink colour. Nested chips carry separate text and borders.
    const capture = async (fill: string) => (await label.screenshot({
      animations: 'disabled',
      style: `${selector}, ${selector} * { -webkit-text-fill-color: ${fill} !important; text-shadow: none !important; }`,
    })).toString('base64');
    const sample = await label.evaluate(async (element, captures) => {
      const bounds = element.getBoundingClientRect();
      const lines = [...element.childNodes].flatMap(node => {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) return [];
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()];
      });
      const [paper, light, dark] = await Promise.all(captures.map(async base64 => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + base64;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width; canvas.height = image.height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      }));
      const luminance = (r: number, g: number, b: number) => {
        const linear = (v: number) => v <= 10 ? v / 3294.6 : ((v / 255 + .055) / 1.055) ** 2.4;
        return .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b);
      };
      const [r, g, b] = getComputedStyle(element).color.match(/\d+/g)!.map(Number);
      const ink = luminance(r, g, b);
      let worst = 21, strokes = 0;
      for (let i = 0; i < paper.data.length; i += 4) {
        if (light.data[i] <= dark.data[i]) continue;
        const x = Math.floor(bounds.left) + i / 4 % paper.width + .5;
        const y = Math.floor(bounds.top) + Math.floor(i / 4 / paper.width) + .5;
        if (!lines.some(line => line.left <= x && x < line.right && line.top <= y && y < line.bottom)) continue;
        strokes++;
        const background = luminance(paper.data[i], paper.data[i + 1], paper.data[i + 2]);
        worst = Math.min(worst, (Math.max(ink, background) + .05) / (Math.min(ink, background) + .05));
      }
      return { worst, strokes };
    }, [await capture('transparent'), await capture('white'), await capture('black')]);
    expect(sample.strokes, screen).toBeGreaterThan(100);
    expect(sample.worst, screen).toBeGreaterThanOrEqual(4.5);
  }
  await page.keyboard.press('Escape');
  await page.locator('#field-book').click();
  const launcher = page.locator('#launcher:popover-open');
  await expect(launcher).toBeVisible();
  expect(await launcher.evaluate(el => getComputedStyle(el, '::backdrop').backgroundColor)).toBe('rgba(0, 0, 0, 0)');
});

for (const [width, height] of [[360, 800], [390, 844]]) test(`painted phone details remain readable and tappable at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height });
  await page.goto('/?layout=phone&theme=painted&seed=12345');
  await openScreen(page, 'diplomacy');
  const rows = await page.locator('.diplomacy-list li').evaluateAll(items => items.map(row => {
    const body = row.querySelector('.diplomacy-identity')!.getBoundingClientRect();
    const actions = row.querySelector('.diplomacy-actions')!.getBoundingClientRect();
    return body.width >= 200 && body.bottom <= actions.top && row.scrollWidth <= row.clientWidth;
  }));
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every(Boolean)).toBe(true);
  await openScreen(page, 'policy');
  await expect(page.locator('.policy-card.locked').first()).toHaveCSS('opacity', '1');
  await openScreen(page, 'menu');
  await page.locator('[data-client-open="settings"]').click();
  const version = await page.locator('#client-version').boundingBox();
  expect(version?.width).toBeGreaterThanOrEqual(44);
  expect(version?.height).toBeGreaterThanOrEqual(44);
  await openScreen(page, 'menu');
  await page.locator('[data-client-open="legend"]').click();
  const backs = await page.locator('#faction-legend .faction-swatch').evaluateAll(items => items.map(el => getComputedStyle(el, '::before').backgroundColor));
  expect(backs).toHaveLength(4);
  expect(backs.every(color => color === 'rgb(20, 40, 34)')).toBe(true);
});

test('charters are a tree: requirement lines, locked reasons, and the first charter can be targeted', async ({ page }) => {
  await page.goto('/?seed=12345');
  await openScreen(page, 'policy');
  await expect(page.locator('[data-charter-card]')).toHaveCount(6);
  // One line per requirement in content/policies.ts (7 in total).
  await expect(page.locator('.charter-links path')).toHaveCount(7);
  await expect(page.locator('[data-charter-card="eliteFour"]')).toHaveClass(/locked/);
  await expect(page.locator('[data-charter-card="eliteFour"] .charter-state').first()).toContainText('需要');
  await expect(page.locator('.slot-board')).toHaveCount(0);
  await expect(page.locator('.policy-card.locked').first()).toContainText('解锁');
  await page.locator('[data-charter="gymCode"]').click();
  await expect(page.locator('[data-charter-card="gymCode"]')).toHaveClass(/active/);
  await expect(page.locator('.policy-status')).toContainText('正在制定「道馆守则」');
});
