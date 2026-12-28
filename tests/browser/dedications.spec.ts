import { expect, test } from '@playwright/test';
import { dedicationFixture } from './fixtures/dedications.ts';
import { DEDICATION_IDS, DEDICATIONS } from '../../src/content/dedications.ts';

const reports = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots';

test('v22: entering an era, the end-turn button asks for a dedication, the era screen shows the cards, and picking confirms', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  const fixture = dedicationFixture(), honor = fixture.state.expansion!.eraHonors!.players[0];
  await page.goto('/?seed=1');
  await page.locator('#import-save').setInputFiles({ name: 'dedication.json', mimeType: 'application/json', buffer: Buffer.from(fixture.save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');

  const endTurn = page.locator('#end-turn');
  await expect(endTurn).toHaveText('选择时代献礼 ›');
  await expect(endTurn).toHaveAttribute('data-state', 'dedication');
  await expect(page.locator('[data-reminder="#era-panel"]')).toHaveText('选择时代献礼');
  await endTurn.click();
  await expect(page.locator('#screen-era')).toBeVisible();

  const section = page.locator('.dedications.pending');
  await expect(section).toBeVisible();
  await expect(section.locator('button.dedication-card')).toHaveCount(DEDICATION_IDS.length);
  await expect(section.locator('.dedication-head')).toContainText(honor.age === 'golden' ? '黄金时代' : '本世代按它的承诺额外得时代分');
  const confirm = section.locator('#confirm-dedication');
  await expect(confirm).toBeDisabled();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  for (const card of await section.locator('button.dedication-card').all()) await expect(card).toBeInViewport({ ratio: 1 });
  const footerTop = (await confirm.boundingBox())!.y;
  await page.locator('#era-panel .era-body').evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect((await confirm.boundingBox())!.y).toBeCloseTo(footerTop, 0);
  await page.locator('#era-panel .era-body').evaluate(el => { el.scrollTop = 0; });
  // One card to pick: a click on another card moves the mark.
  await section.locator('[data-dedication="ballMaster"]').click();
  await expect(section.locator('[data-dedication="ballMaster"]')).toHaveAttribute('aria-pressed', 'true');
  await section.locator('[data-dedication="professorNotes"]').click();
  await expect(section.locator('[data-dedication="ballMaster"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(section.locator('[data-dedication="professorNotes"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(section.locator('.dedication-actions')).toContainText('已选 1 / 1');
  await expect(confirm).toBeEnabled();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: `${reports}/dedications.png` });
  const redraw = await page.evaluateHandle(() => {
    const root = document.querySelector('#era-panel')!;
    const timeline: { ms: number; chosen: boolean; previousDetached: boolean }[] = [];
    let last = root.querySelector('.dedications');
    const observer = new MutationObserver(() => {
      const next = root.querySelector('.dedications');
      if (next === last) return;
      timeline.push({ ms: performance.now(), chosen: !!next?.querySelector('article.chosen'), previousDetached: !!last && !last.isConnected });
      last = next;
    });
    observer.observe(root, { childList: true, subtree: true });
    return { observer, timeline };
  });
  await confirm.click();

  const chosen = page.locator('.dedications:not(.pending)');
  await expect(chosen).toContainText('本世代献礼');
  await expect(chosen.locator('[data-dedication="professorNotes"]')).toContainText(DEDICATIONS.professorNotes.name);
  await expect(chosen).toContainText(honor.age === 'golden' ? '黄金效果生效中' : '承诺进度 +0 时代分');
  await expect(page.locator('[data-reminder="#era-panel"]')).toHaveCount(0);
  await expect(endTurn).not.toHaveText('选择时代献礼 ›');
  // Confirm refreshes controls synchronously, then the presentation frame may
  // replace the era panel again. Scroll the current card in the same DOM task
  // and require a connected, stable selection across the following frames.
  const cardSelector = '#era-panel .dedications:not(.pending) article.chosen[data-dedication="professorNotes"]';
  await expect.poll(() => page.evaluate(async selector => {
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    await frame();
    const card = document.querySelector<HTMLElement>(selector);
    if (!card?.isConnected) return false;
    card.scrollIntoView({ block: 'center', behavior: 'instant' });
    const rect = card.getBoundingClientRect();
    await frame();
    await frame();
    const current = document.querySelector(selector);
    if (current !== card || !card.isConnected) return false;
    const next = card.getBoundingClientRect();
    return next.width > 0 && next.height > 0 && rect.top === next.top && rect.left === next.left;
  }, cardSelector)).toBe(true);
  const selected = page.locator(cardSelector);
  await expect(chosen).toBeVisible();
  await expect(selected).toBeVisible();
  await expect(selected).toBeInViewport();
  await expect(selected).toContainText(DEDICATIONS.professorNotes.name);
  const applied = await page.evaluate(async () => {
    const { session, developerAdapter } = await import('/src/browser/main.ts' as string);
    const view = session.getView();
    return { ledger: view.expansion.eraHonors.dedication, last: developerAdapter.exportLog().commands.at(-1) };
  });
  expect(applied.ledger).toMatchObject({ pending: 0, chosen: ['professorNotes'] });
  expect(applied.last).toMatchObject({ actorId: 0, expectedSeq: fixture.state.commandSeq,
    action: { type: 'ChooseDedication', dedicationIds: ['professorNotes'] } });
  const timeline = await redraw.evaluate(({ observer, timeline }) => {
    observer.disconnect();
    return { timeline, stableAt: performance.now() };
  });
  await test.info().attach('dedication-redraw', { body: JSON.stringify(timeline), contentType: 'application/json' });
  await redraw.dispose();
  await page.screenshot({ path: `${reports}/dedications-chosen.png` });
  expect(errors).toEqual([]);
});
