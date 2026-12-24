import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { contentFor, GAME_CONTENT } from '../../src/content/units.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { AI_THRESHOLDS } from '../../src/ai/thresholds.ts';
import { planNext } from '../../src/ai/plan.ts';
import { rememberCityRejection } from '../../src/ai/memory.ts';
import type { RejectedCitySite } from '../../src/ai/memory.ts';
import { createGame } from '../../src/core/game.ts';
import { observe } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { reachablePaths } from '../../src/core/movement.ts';
import { indexToHex } from '../../src/core/hex.ts';
import { productionCost } from '../../src/core/city.ts';
import { replay } from '../../src/app/session.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { verifyImportedReplay } from './fixtures/reachable.ts';
import { serializeSave } from '../../src/app/save.ts';
import type { Command, GameState } from '../../src/core/model.ts';
import type { Hex } from '../../src/core/hex.ts';
import { checkTrainingRoute, magnemiteSetup, player0MagnemiteReady, trainedRoute } from './fixtures/magnemite.ts';
import { openDevDrawer } from './ui.ts';

type MagnemiteFixture = { state: GameState; commands: Command[]; save: string; unitId: number; destination: Hex };

// Preserve the old automated route as a paired control. Never step past the
// end of a match just because the unit requested by the test has not appeared.
function automatedRoute(gameplayVersion?: 29) {
  const setup = { ...magnemiteSetup(), ...(gameplayVersion ? { gameplayVersion } : {}) };
  const content = contentFor(setup);
  let state = createGame(setup, content);
  const commands: Command[] = [];
  const rejectedCities: RejectedCitySite[] = [];
  const rejections: { command: Command; reason: string }[] = [];

  for (let attempt = 0; attempt < 20_000 && !state.outcome && !player0MagnemiteReady(state); attempt++) {
    const view = observe(state, state.activePlayerId, content);
    let command = planNext(view, { ...RULE_QUERIES, content, ai: AI_THRESHOLDS }, rejectedCities);
    let result = step(state, command, content);
    if (!result.ok) {
      rejections.push({ command, reason: result.reason });
      rememberCityRejection(rejectedCities, view, command, result.reason);
      command = { actorId: view.playerId, expectedSeq: view.commandSeq, action: { type: 'EndTurn' } };
      result = step(state, command, content);
    }
    if (!result.ok) throw new Error(`Unable to advance magnemite fixture: ${result.reason}`);
    state = result.state;
    commands.push(command);
  }

  expect(rejections).toEqual([]);
  return { state, commands, rejectedCities };
}

function trainedFixture() {
  const route = trainedRoute();
  checkTrainingRoute(route);
  return { state: route.state, commands: route.log.commands, rejectedCities: route.log.aiRejectedCitySites! };
}

function legalMagnemiteFixture(version: 29 | 30): MagnemiteFixture {
  const { state, commands, rejectedCities } = version === 29 ? automatedRoute(29) : trainedFixture();
  const content = contentFor(state.setup);
  const unit = Object.values(state.units).find(unit =>
    unit.ownerId === 0 && unit.location === 'map' && unit.kind === 'pokemon'
    && unit.speciesId === 'magnemite' && unit.actionLeft === 1);
  if (!unit || state.activePlayerId !== 0) throw new Error('Seed-11 conservative game did not produce a ready player-0 magnemite.');
  const view = observe(state, 0, content);
  const destinationIndex = Number(Object.keys(reachablePaths(view, unit.id, content))[0]);
  if (!Number.isSafeInteger(destinationIndex)) throw new Error('Magnemite has no legal destination.');
  return {
    state, commands, unitId: unit.id, destination: indexToHex(destinationIndex, state.map),
    save: serializeSave(state, {
      version: 1, schemaVersion: state.schemaVersion, rulesVersion: state.rulesVersion, contentVersion: state.contentVersion,
      setup: state.setup, commands: structuredClone(commands), aiRejectedCitySites: structuredClone(rejectedCities),
    }),
  };
}

async function state(page: Page): Promise<GameState> {
  return page.evaluate(async () => {
    const path = '/src/browser/main.ts';
    return (await import(path)).developerAdapter.getState() as GameState;
  });
}

async function clickHex(page: Page, position: Hex) {
  await page.locator('#map').scrollIntoViewIfNeeded();
  const point = await page.evaluate(async hex => {
    const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
    const { camera } = await import(mainPath);
    const { hexToWorld, toScreen } = await import(cameraPath);
    const rect = document.querySelector('#map')!.getBoundingClientRect();
    const point = toScreen(hexToWorld(hex), camera);
    return { x: rect.x + point.x, y: rect.y + point.y };
  }, position);
  await page.mouse.click(point.x, point.y);
}

test('seed 11 default automated route ends without a ready Magnemite and replays exactly', () => {
  test.setTimeout(120_000);
  const { state, commands } = automatedRoute();
  expect(state.setup.gameplayVersion).toBe(30);
  expect(state.outcome?.kind).toBe('playerDefeat');
  expect(state.round).toBe(59);
  expect(state.commandSeq).toBe(2177);
  expect(state.players[0].registeredSpeciesIds).not.toContain('magnemite');
  expect(step(state, { actorId: 1, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } }))
    .toEqual({ ok: false, reason: 'game-ended' });
  expect(player0MagnemiteReady(state)).toBe(false);
  const restored = replay({ version: 1, schemaVersion: state.schemaVersion, rulesVersion: state.rulesVersion,
    contentVersion: state.contentVersion, setup: state.setup, commands });
  expect(canonicalSerialize(restored)).toBe(canonicalSerialize(state));
});

for (const version of [29, 30] as const) test(`v${version}: expansion-only content works through selection, movement, production and audit UI`, async ({ page, context }) => {
  test.setTimeout(120_000);
  const fixture = legalMagnemiteFixture(version);
  if (version === 30) {
    expect(fixture.unitId).toBe(116);
    expect(fixture.destination).toEqual({ q: 20, r: 2 });
  }
  const definition = GAME_CONTENT.units.magnemite;
  const item = { kind: 'pokemon' as const, defId: 'magnemite' as const };
  const cost = productionCost(item, GAME_CONTENT);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.goto('/?dev=1');
  await page.locator('#animate').uncheck();
  await page.locator('#import-save').setInputFiles({ name: 'expansion-magnemite.json', mimeType: 'application/json', buffer: Buffer.from(fixture.save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await verifyImportedReplay(page, fixture.save);
  const imported = await state(page);
  expect(imported.setup.gameplayVersion).toBe(version);
  expect(imported.contentVersion).toBe(GAME_CONTENT.version);
  expect(imported.players[0].registeredSpeciesIds).toContain('magnemite');

  await page.locator('#unit-select').selectOption(String(fixture.unitId));
  await expect(page.locator('#unit-panel')).toContainText(definition.name);
  await page.locator('#move-unit').click();
  await expect(page.locator('#action-notice')).toContainText('移动模式');
  await clickHex(page, fixture.destination);
  await expect.poll(async () => {
    const current = await state(page);
    return current.units[fixture.unitId]?.location === 'map' ? current.units[fixture.unitId].position : null;
  }).toEqual(fixture.destination);

  await page.locator('#city-select').selectOption(String(imported.players[0].headquartersCityId));
  await page.locator('[data-production-kind="pokemon"]').click();
  const row = page.locator(`[data-production-option="pokemon:${item.defId}"]`);
  await expect(row).toContainText(definition.name);
  const shownCost = Number(await row.locator('.production-option-cost b').textContent());
  expect(shownCost).toBeGreaterThan(0);
  expect(shownCost).toBeLessThanOrEqual(cost);
  await expect(row).toContainText(/≈\d+ 轮/);
  const rowText = await row.innerText();
  expect(rowText).not.toMatch(/undefined|NaN/);
  await row.click();
  await expect(page.locator('#production-queue').filter({ hasText: definition.name }).last()).toContainText(`0/${shownCost}`);

  await openDevDrawer(page);
  const popup = context.waitForEvent('page');
  await openDevDrawer(page);
  await page.locator('#open-audit').click();
  const audit = await popup;
  audit.on('pageerror', error => errors.push(error.message));
  await audit.waitForLoadState();
  await audit.locator('#system-nav a[href="?system=s12-movement"]').click();
  await expect(audit.locator('#system-title')).toHaveText('单位与移动');
  await expect(audit.locator('#system-data')).toContainText(`"unitId": ${fixture.unitId}`);
  await audit.locator('#ai-step').click();
  await expect(audit.locator('#debug-result')).toContainText('已在副本执行');
  const auditText = await audit.locator('#system-data').innerText();
  expect(auditText).not.toMatch(/undefined|NaN/);
  expect(errors).toEqual([]);
});
