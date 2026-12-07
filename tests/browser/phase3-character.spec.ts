// docs/design/art-gameplay-next.md phase 3 (G1, G3, G4): named cities, v28 city renaming,
// leader agendas, diplomacy meeting scenes with 3 moods & settings toggle, and illustrated chronicle.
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

test('phase 3: named cities everywhere, v28 rename, leader agendas, diplomacy meeting scene & toggle', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  // 1. v27: named cities, NO rename button, NO agendas
  await page.goto('/?seed=32&gameplay=27&size=24x16');
  await page.locator('#animate').uncheck();
  const v27Name = (await page.locator('#city-display-name').textContent())?.trim() ?? '';
  expect(v27Name.length).toBeGreaterThanOrEqual(2);
  expect(v27Name).not.toMatch(/^城市 \d+$/);
  await expect(page.locator('#rename-city-btn')).toHaveCount(0);
  await openScreen(page, 'diplomacy');
  await expect(page.locator('[data-agenda]')).toHaveCount(0);

  // 2. v28: city renaming updates summary, select & notice
  await page.goto('/?seed=32&gameplay=28&size=24x16');
  await page.locator('#animate').uncheck();
  const initialName = (await page.locator('#city-display-name').textContent())?.trim() ?? '';
  expect(initialName.length).toBeGreaterThanOrEqual(2);
  expect(initialName).not.toMatch(/^城市 \d+$/);

  await page.locator('#rename-city-btn').click();
  await page.locator('#rename-city-input').fill('青松古都');
  await page.locator('#rename-city-save').click();
  await expect(page.locator('#city-display-name')).toHaveText('青松古都');
  await expect(page.locator('#city-select option:checked')).toContainText('青松古都');
  await expect(page.locator('#action-notice')).toContainText('青松古都');

  // 3. v28 Diplomacy panel shows public agendas, and denouncing opens the diplomacy meeting overlay
  await openScreen(page, 'diplomacy');
  await expect(page.locator('[data-agenda]').first()).toBeVisible();
  await expect(page.locator('[data-agenda]').first()).toContainText('议程 ·');

  await page.locator('[data-denounce]').first().click();
  const meeting = page.locator('#diplomacy-meeting');
  await expect(meeting).toBeVisible();
  await expect(meeting).toHaveAttribute('data-occasion', 'denounce');
  await expect(meeting.locator('.dm-portrait-img')).toBeVisible();
  await expect(meeting.locator('.dm-quote')).not.toBeEmpty();
  await expect(meeting.locator('.dm-seal')).toHaveText(/^[和冷怒]$/);
  await expect(meeting.locator('.dm-agenda')).toContainText('议程 ·');

  // Esc closes ONLY the meeting overlay, keeping #screen-diplomacy open underneath
  await page.keyboard.press('Escape');
  await expect(meeting).toHaveCount(0);
  await expect(page.locator('#screen-diplomacy')).toBeVisible();

  // 4. Turning off diplomacy scenes in menu suppresses subsequent meetings
  await openScreen(page, 'menu');
  const toggle = page.locator('#diplomacy-scenes-toggle');
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await openScreen(page, 'diplomacy');
  await page.locator('[data-denounce]:not([disabled])').first().click();
  await expect(page.locator('#diplomacy-meeting')).toHaveCount(0);

  expect(errors).toEqual([]);
});

test('phase 3: illustrated chronicle appears in log screen, era review overlay, and gameover timeline', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));

  await page.goto('/?seed=32&gameplay=28&size=24x16');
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

test('C1: battle -> save -> load preserves chronicle count, and mid-game v28 import does not re-pop firstMeet for known diplomacy neighbors', async ({ page }) => {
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

  // Part 2: Import a real mid-game v28 save -> chronicle reconstructed (>= 2 entries), known diplomacy neighbors never trigger firstMeet.
  const setup: GameSetup = {
    seed: 7, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 28, disasters: 'low',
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
  const commandLog: CommandLog = { version: 1, ...gameVersions(setup), contentVersion: state.contentVersion, setup, commands };
  const midSave = serializeSave(state, commandLog);

  await page.locator('#import-save').setInputFiles({ name: 'mid-v28.json', mimeType: 'application/json', buffer: Buffer.from(midSave) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 60_000 });
  await page.locator('#animate').uncheck();

  await openScreen(page, 'log');
  expect(await page.locator('#chronicle-panel .chronicle-item').count()).toBeGreaterThanOrEqual(2);
  await openScreen(page, 'diplomacy');
  const listedNeighbors = await page.locator('#diplomacy .diplomacy-list > li').count();
  expect(listedNeighbors).toBeGreaterThanOrEqual(1);
  await closeScreen(page);

  // Even when every living foreign civ listed in diplomacy enters sight right after load, no firstMeet popup fires.
  const firstMeetTriggered = await page.evaluate(async () => {
    const mod = await import('/src/browser/main.ts' as string);
    const before = mod.session.getView();
    const after = structuredClone(before);
    after.round += 1;
    for (const civ of after.civilizations) {
      if (civ.id !== after.playerId && !civ.eliminated) {
        after.cities.push({ id: 9000 + civ.id, ownerId: civ.id, position: { q: 1, r: 1 }, headquartersOf: civ.id });
      }
    }
    mod.diplomacyScene.observe(before, after, []);
    const modal = document.querySelector<HTMLElement>('#diplomacy-meeting');
    return modal?.dataset.occasion ?? null;
  });
  expect(firstMeetTriggered).toBeNull();

  // Also advance a real turn and verify no firstMeet modal pops.
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect(page.locator('#diplomacy-meeting[data-occasion="firstMeet"]')).toHaveCount(0);

  expect(errors).toEqual([]);
});
