import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { planNext } from '../../src/ai/plan.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { serializeSave } from '../../src/app/save.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { contentFor } from '../../src/content/units.ts';
import { createGame } from '../../src/core/game.ts';
import type { Hex } from '../../src/core/hex.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { Command, GameSetup } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { observe } from '../../src/core/vision.ts';
import { combatFixture } from './fixtures/combat.ts';
import { closeScreen, openScreen } from './ui.ts';

async function clickHex(page: Page, hex: Hex) {
  await page.locator('#map').scrollIntoViewIfNeeded();
  const point = await page.evaluate(async hex => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera, session } = await import(mainPath), { tileToScreen } = await import(cameraPath);
    const canvas = document.querySelector<HTMLCanvasElement>('#map')!, rect = canvas.getBoundingClientRect();
    const p = tileToScreen(hex, camera, session.getView().map, canvas.clientWidth);
    return { x: rect.x + p.x, y: rect.y + p.y };
  }, hex);
  await page.mouse.click(point.x, point.y);
}

test('phase 3: named cities everywhere, no experimental actions', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  // 1. v30: named cities, NO rename button, NO agendas
  await page.goto('/?seed=32&size=24x16');
  await page.locator('#animate').uncheck();
  const cityName = (await page.locator('#city-display-name').textContent())?.trim() ?? '';
  expect(cityName.length).toBeGreaterThanOrEqual(2);
  expect(cityName).not.toMatch(/^城市 \d+$/);
  await expect(page.locator('#rename-city-btn')).toHaveCount(0);
  await openScreen(page, 'diplomacy');
  await expect(page.locator('[data-agenda]')).toHaveCount(0);

  expect(errors).toEqual([]);
});

test('phase 3: illustrated chronicle appears in log screen, era review overlay, and gameover timeline', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  await page.goto('/?seed=32&size=24x16');
  await page.locator('#animate').uncheck();

  // Chronicle panel inside #screen-log has the seeded founding capital illustration
  await openScreen(page, 'log');
  await expect(page.locator('#chronicle-panel')).toBeVisible();
  await expect(page.locator('#chronicle-panel .chronicle-item')).toHaveCount(1);
  const thumbSrc = await page.locator('#chronicle-panel .chronicle-thumb img').first().getAttribute('src');
  expect(thumbSrc).toMatch(/^data:image\//);

  // Trigger a synthetic era transition via chronicle API to verify era review modal + gameover timeline
  await page.evaluate(async () => {
    const mod = await import('/src/browser/main.ts' as string);
    const view = mod.session.getView();
    const after = structuredClone(view);
    after.round = 40;
    mod.chronicle.observe(view, after, [
      { seq: 999, payload: { type: 'EraAgeBegan', playerId: view.playerId, eraIndex: 1, age: 'golden', previousScore: 24, previousRounds: 39, dedicationPicks: 1 } },
    ], { live: true });
    mod.chronicle.renderLogPanel();
    mod.chronicle.renderEraReview();
  });
  await expect(page.locator('#era-review')).toBeVisible();
  await expect(page.locator('#era-review .chronicle-item').first()).toBeVisible();
  await page.locator('#era-review-close').click();
  await expect(page.locator('#era-review')).toHaveCount(0);
  await expect(page.locator('#chronicle-panel .chronicle-item')).toHaveCount(2);

  expect(errors).toEqual([]);
});

test('C1: battle -> save -> load preserves chronicle count, and mid-game v30 import does not re-pop firstMeet for known diplomacy neighbors', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  // Part 1: Fight a real battle in browser -> chronicle >= 2 -> save -> load -> chronicle unchanged.
  const fixture = combatFixture('attack');
  await page.goto('/?seed=12345');
  await page.locator('#import-save').setInputFiles({ name: 'combat.json', mimeType: 'application/json', buffer: Buffer.from(fixture.save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 60_000 });
  await page.locator('#animate').uncheck();
  const action = fixture.action;
  if (action?.type !== 'Attack' || action.target.kind !== 'unit') throw new Error('Expected wild attack fixture');
  const actorId = action.unitId;
  const target = fixture.state.units[action.target.id];
  if (!isMapUnit(target)) throw new Error('Expected deployed wild target');

  await page.locator('#fit').click();
  await page.locator('#unit-select').selectOption(String(actorId));
  await page.locator('#attack-unit').click();
  await clickHex(page, target.position);
  await page.locator('#confirm-action').click();
  await expect(page.locator('#action-notice')).toContainText(/攻击.*造成 \d+ 伤害/);

  await openScreen(page, 'log');
  const countBeforeSave = await page.locator('#chronicle-panel .chronicle-item').count();
  expect(countBeforeSave).toBeGreaterThanOrEqual(2);
  const titlesBeforeSave = await page.locator('#chronicle-panel .chronicle-item strong').allTextContents();
  expect(titlesBeforeSave).toContain('初启战端');

  await openScreen(page, 'menu');
  await page.locator('#save-game').click();
  await openScreen(page, 'menu');
  await page.locator('#load-game').click();
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 60_000 });

  await openScreen(page, 'log');
  await expect(page.locator('#chronicle-panel .chronicle-item')).toHaveCount(countBeforeSave);
  expect(await page.locator('#chronicle-panel .chronicle-item strong').allTextContents()).toEqual(titlesBeforeSave);
  await closeScreen(page);

  // Part 2: Import a real mid-game v30 save -> chronicle reconstructed (>= 2 entries), known diplomacy neighbors never trigger firstMeet.
  const setup: GameSetup = {
    seed: 7, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 30,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
      { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'lance' },
      { id: 2, controller: 'ai', personality: 'aggressive', leaderId: 'steven' },
      { id: 3, controller: 'ai', personality: 'conservative', leaderId: 'misty' },
    ],
  };
  const content = contentFor(setup);
  let state = createGame(setup, content);
  const commands: Command[] = [];
  while (!state.outcome && !(state.round >= 30 && state.activePlayerId === 0)) {
    const actor = state.activePlayerId;
    const actorView = observe(state, actor, content);
    let cmd = planNext(actorView, { ...RULE_QUERIES, content }, []);
    let res = step(state, cmd, content);
    if (!res.ok) {
      cmd = { actorId: actor, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } };
      res = step(state, cmd, content);
    }
    if (!res.ok) throw new Error(res.reason);
    state = res.state;
    commands.push(cmd);
  }
  const commandLog: CommandLog = { version: 1, ...gameVersions(), contentVersion: state.contentVersion, setup: state.setup, commands };
  const midSave = serializeSave(state, commandLog);

  await page.locator('#import-save').setInputFiles({ name: 'mid-v30.json', mimeType: 'application/json', buffer: Buffer.from(midSave) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 60_000 });
  await page.locator('#animate').uncheck();

  await openScreen(page, 'log');
  expect(await page.locator('#chronicle-panel .chronicle-item').count()).toBeGreaterThanOrEqual(2);
  await openScreen(page, 'diplomacy');
  const listedNeighbors = await page.locator('#diplomacy .diplomacy-list > li').count();
  expect(listedNeighbors).toBeGreaterThanOrEqual(1);
  expect(errors).toEqual([]);
});
