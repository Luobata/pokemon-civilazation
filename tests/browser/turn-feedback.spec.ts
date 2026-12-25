import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { GameSetup, GameState } from '../../src/core/model.ts';
import { createGame } from '../../src/core/game.ts';
import { observe } from '../../src/core/vision.ts';
import { contentFor } from '../../src/content/units.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import { openScreen } from './ui.ts';

const reports = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots';
const state = (page: Page): Promise<GameState> => page.evaluate(async () => { const path = '/src/browser/main.ts'; return (await import(path)).developerAdapter.getState(); });

test('v16: the starting settler stands beside the capital and a reminder leads to it', async ({ page }) => {
  await page.goto('/?seed=12345');
  const game = await state(page), capital = game.cities[game.players[0].headquartersCityId];
  const settler = Object.values(game.units).find(unit => unit.ownerId === 0 && unit.kind === 'logistics')!;
  expect(hexDistance(capital.position, settler.position!, game.map)).toBe(1);
  const reminder = page.locator(`[data-reminder="unit:${settler.id}"]`);
  await expect(reminder).toHaveText('开拓队：去建新城');
  await page.locator('#orders').click();
  await reminder.click();
  await expect(page.locator('.settler-card')).toBeVisible();
  await expect(page.locator('#action-notice')).toContainText('至少 4 格');
});

test('finished research raises a notification that opens the research screen', async ({ page }) => {
  await page.goto('/?seed=12345');
  await page.locator('#animate').uncheck();
  await openScreen(page, 'research');
  await page.locator('#research-panel [data-tech]').first().click();
  await page.keyboard.press('Escape');
  // The notification rail keeps one round icon per notification; hovering opens its card.
  const toast = page.locator('.toast-research', { hasText: '研究完成' });
  for (let turn = 0; turn < 20 && !(await toast.count()); turn++) {
    await page.locator('#end-turn').click({ modifiers: ['Shift'] });
    await expect(page.locator('#end-turn')).toBeEnabled();
  }
  await expect(toast).toContainText('研究完成');
  await expect(toast).toHaveCSS('opacity', '1');
  await toast.hover();
  await page.screenshot({ path: `${reports}/toast-research-1280.png` });
  await toast.locator('.toast-action').click();
  await expect(page.locator('#screen-research')).toBeVisible();
});

test('W5: U3 ClearNest preview, U4 TM overwrite confirm dialog, U5 bond-75 lock, U8 fog sanctuary locate, U9 contest hall note', async ({ page }) => {
  await page.goto('/?seed=11&gameplay=30');
  await page.locator('#animate').uncheck();

  const setup: GameSetup = {
    seed: 11, width: 24, height: 16, roundLimit: 200, expansionVersion: 1,
    eraProgression: 'simple-v1', gameplayVersion: 30,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
      { id: 1, controller: 'ai', personality: 'aggressive' },
    ],
  };
  const content = contentFor(setup);
  const s = createGame(setup, content);
  const hq = s.cities[s.players[0].headquartersCityId];
  const adj = neighbors(hq.position, s.map);
  const starter = Object.values(s.units).find(u => u.ownerId === 0 && u.kind === 'pokemon')!;
  const [nest] = Object.values(s.expansion!.world.nests);
  nest.position = adj[1]; nest.tileIndex = hexToIndex(adj[1], s.map)!;
  const [overlord] = Object.values(s.expansion!.world.overlords);
  overlord.position = adj[2]; overlord.tileIndex = hexToIndex(adj[2], s.map)!;
  overlord.bondByPlayer[0] = 75;
  s.players[0].gold = 300; hq.food = 50;
  s.expansion!.contests![0].building[hq.id] = 20;
  s.expansion!.goldSinks!.moves[starter.id] = 'fire';
  s.expansion!.gymCircuit!.badges[0] = [0, 1];
  const visible = new Set(observe(s, 0, content).visibleTileIds);
  const hiddenTiles = s.map.tiles.map((_, idx) => idx).filter(idx => !visible.has(idx));
  Object.values(s.expansion!.civilization.sanctuaries).forEach((site, i) => {
    const idx = hiddenTiles[(i * 7) % hiddenTiles.length];
    site.position = indexToHex(idx, s.map);
    if (!s.knowledge[0].exploredTileIds.includes(idx)) s.knowledge[0].exploredTileIds.push(idx);
  });
  const view = observe(s, 0, content);

  const checks = await page.evaluate(async ({ viewArg, starterId, hqId }) => {
    const load = (p: string) => import(p);
    const [{ renderExpansionPanel }, { renderEconomyPanel }, { confirmTeachMove }] = await Promise.all([
      load('/src/browser/expansion-panel.ts'),
      load('/src/browser/economy-panel.ts'),
      load('/src/browser/late-game-ui.ts'),
    ]);
    const issued: unknown[] = [];
    renderEconomyPanel(viewArg, hqId, (action: unknown) => issued.push(action), false);
    const contestNote = document.querySelector('#contest-hall-production-note')?.textContent ?? '';

    renderExpansionPanel(viewArg, starterId, hqId, (action: unknown) => issued.push(action), false);
    const nestPreview = document.querySelector('#expansion-panel details[data-system="s18-nests"] .nest-clear-preview')?.textContent ?? '';
    const overlordBtns = [...document.querySelectorAll<HTMLButtonElement>('#expansion-panel details[data-system="s19-overlords"] button[data-expansion-action]')]
      .map(b => ({ text: b.textContent?.trim(), disabled: b.disabled }));
    const overlordMaxNote = document.querySelector('#expansion-panel details[data-system="s19-overlords"] .overlord-max-note')?.textContent ?? '';
    const fogCardStatus = document.querySelector('#expansion-panel .next-card[data-card="sanctuary"] .next-text span')?.textContent ?? '';
    const fogSancPanel = document.querySelector('#expansion-panel details[data-system="s24-sanctuaries"]');
    const fogSancLocate = fogSancPanel?.querySelectorAll('.sanctuary-row.is-fogged button.locate-btn').length ?? 0;
    const fogSancText = fogSancPanel?.textContent ?? '';

    confirmTeachMove(viewArg, { type: 'TeachMove', unitId: starterId, typeId: 'water' }, (action: unknown) => issued.push(action));
    const dialog = document.querySelector<HTMLDialogElement>('#tm-replace-confirm');
    const dialogOpen = Boolean(dialog?.open);
    const dialogText = dialog?.textContent ?? '';
    dialog?.querySelector<HTMLButtonElement>('#tm-replace-cancel')?.click();
    const afterCancelCount = issued.length;

    confirmTeachMove(viewArg, { type: 'TeachMove', unitId: starterId, typeId: 'water' }, (action: unknown) => issued.push(action));
    dialog?.querySelector<HTMLButtonElement>('#tm-replace-ok')?.click();
    const afterConfirmCount = issued.length;

    return {
      contestNote, nestPreview, overlordBtns, overlordMaxNote,
      fogCardStatus, fogSancLocate, fogSancText,
      dialogOpen, dialogText, afterCancelCount, afterConfirmCount,
    };
  }, { viewArg: view, starterId: starter.id, hqId: hq.id });

  expect(checks.contestNote).toContain('华丽大赛馆建造中（进度 20/50），占用 50% 产能');
  expect(checks.nestPreview).toContain('预计造成');
  expect(checks.nestPreview).toContain('受反击');
  expect(checks.overlordBtns.length).toBeGreaterThanOrEqual(2);
  expect(checks.overlordBtns.every(b => b.disabled)).toBe(true);
  expect(checks.overlordMaxNote).toContain('已达最高档（羁绊 75）');
  expect(checks.fogCardStatus).toBe('迷雾中 · 状态未知');
  expect(checks.fogSancLocate).toBeGreaterThan(0);
  expect(checks.fogSancText).toContain('迷雾中，归属未知 · 状态未知');
  expect(checks.dialogOpen).toBe(true);
  expect(checks.dialogText).toContain('覆盖');
  expect(checks.afterCancelCount).toBe(0);
  expect(checks.afterConfirmCount).toBe(1);
});
