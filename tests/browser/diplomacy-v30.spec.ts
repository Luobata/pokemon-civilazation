import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { serializeSave } from '../../src/app/save.ts';
import { contentFor } from '../../src/content/units.ts';
import { createGame } from '../../src/core/game.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { closeScreen, openScreen } from './ui.ts';

const reports = process.env.E2E_SCREENSHOT_DIR ?? 'test-results/screenshots';

function buildReplayableSave(setup: GameSetup, script: (run: (actorId: number, action: Command['action']) => GameState) => void): string {
  const content = contentFor(setup);
  let state = createGame(setup, content);
  const commands: Command[] = [];
  const run = (actorId: number, action: Command['action']): GameState => {
    const cmd: Command = { actorId, expectedSeq: state.commandSeq, action };
    const res = step(state, cmd, content);
    if (!res.ok) throw new Error(`Fixture command ${action.type} by ${actorId} failed: ${res.reason}`);
    commands.push(cmd);
    state = res.state;
    return state;
  };
  script(run);
  return serializeSave(state, {
    version: 1,
    schemaVersion: state.schemaVersion,
    rulesVersion: state.rulesVersion,
    contentVersion: state.contentVersion,
    setup: state.setup,
    commands,
    aiRejectedCitySites: [],
  });
}

function v30TwoPlayerSetup(seed = 6601): GameSetup {
  return {
    seed,
    width: 24,
    height: 16,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion: 30,
    roundLimit: 100,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'misty' },
      { id: 1, controller: 'ai', personality: 'conservative', leaderId: 'lance' },
    ],
  };
}

function v30WarSave(): string {
  return buildReplayableSave(v30TwoPlayerSetup(6601), run => {
    run(0, { type: 'DeclareWar', targetPlayerId: 1 });
    for (let r = 0; r < 5; r++) {
      run(0, { type: 'EndTurn' });
      run(1, { type: 'EndTurn' });
    }
  });
}

function v30IncomingReparationsSave(payerId: 0 | 1, gold: number): string {
  return buildReplayableSave(v30TwoPlayerSetup(6602), run => {
    run(0, { type: 'DeclareWar', targetPlayerId: 1 });
    for (let r = 0; r < 5; r++) {
      run(0, { type: 'EndTurn' });
      run(1, { type: 'EndTurn' });
    }
    run(0, { type: 'EndTurn' });
    run(1, { type: 'MakePeace', targetPlayerId: 0, reparations: { payerId, gold } });
    run(1, { type: 'EndTurn' });
  });
}

function v30CallToArmsSave(): string {
  const setup: GameSetup = {
    seed: 6603,
    width: 24,
    height: 16,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion: 30,
    roundLimit: 100,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'misty' },
      { id: 1, controller: 'ai', personality: 'conservative', leaderId: 'lance' },
      { id: 2, controller: 'ai', personality: 'aggressive', leaderId: 'giovanni' },
    ],
  };
  return buildReplayableSave(setup, run => {
    run(0, { type: 'ProposeAlliance', targetPlayerId: 1 });
    run(0, { type: 'EndTurn' });
    run(1, { type: 'RespondAlliance', targetPlayerId: 0, accept: true });
    run(1, { type: 'EndTurn' });
    run(2, { type: 'DeclareWar', targetPlayerId: 1 });
    run(2, { type: 'EndTurn' });
  });
}

async function importFixture(page: Page, text: string) {
  await page.goto('/?seed=12345&dev=1&gameplay=30');
  await page.locator('#import-save').setInputFiles({ name: 'w6-fixture.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await expect(page.locator('#action-notice')).toContainText('读档完成', { timeout: 60_000 });
}

async function state(page: Page): Promise<GameState> {
  return page.evaluate(async () => {
    const mainPath = '/src/browser/main.ts';
    return (await import(mainPath)).developerAdapter.getState();
  });
}

test('v30 reparations peace: propose with escrow preview, disable when over treasury, and settle on AI acceptance', async ({ page }) => {
  await importFixture(page, v30WarSave());
  await page.locator('#animate').uncheck();
  const initialGold = (await state(page)).players[0].gold;
  expect(initialGold).toBeGreaterThanOrEqual(50);

  await openScreen(page, 'diplomacy');
  await page.locator('[data-peace-reparations="1"]').click();
  await expect(page.locator('#peace-reparations-dialog')).toBeVisible();
  await expect(page.locator('#reparations-preview')).toContainText('托管后国库剩');
  await expect(page.locator('#reparations-preview')).toContainText('预计下轮金币');

  // Exceeding treasury disables submit button with clear warning
  await page.locator('#reparations-gold').fill('300');
  if (initialGold < 300) {
    await expect(page.locator('#reparations-error')).toBeVisible();
    await expect(page.locator('#reparations-error')).toContainText('国库金币不足');
    await expect(page.locator('#confirm-peace-reparations')).toBeDisabled();
  }

  // Valid 50 gold offer escrows immediately and AI accepts (50 >= 50 + 25*0)
  await page.locator('[data-reparations-preset="50"]').click();
  await expect(page.locator('#confirm-peace-reparations')).toBeEnabled();
  await page.screenshot({ path: `${reports}/w6-reparations-propose-desktop.png`, fullPage: true });
  // Check 844x390 mobile landscape layout on reparations dialog as well
  await page.setViewportSize({ width: 844, height: 390 });
  const repMetrics = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth,
    confirmHeight: document.querySelector<HTMLElement>('#confirm-peace-reparations')!.getBoundingClientRect().height,
  }));
  expect(repMetrics.overflow).toBe(false);
  expect(repMetrics.confirmHeight).toBeGreaterThanOrEqual(40);
  await page.screenshot({ path: `${reports}/w6-reparations-propose-mobile.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('#confirm-peace-reparations').click();
  await expect(page.locator('#peace-reparations-dialog')).toBeHidden();
  expect((await state(page)).players[0].gold).toBe(initialGold - 50);
  await expect(page.locator('#diplomacy')).toContainText('我方托管 50 金');

  // End turn -> AI accepts 50g offer -> fixed 10-round peace & notification
  await page.locator('#screen-diplomacy .screen-close').click();
  await page.locator('#end-turn').click({ modifiers: ['Shift'] });
  await expect(page.locator('#end-turn')).toBeEnabled();
  const after = await state(page);
  expect(after.diplomacy.find(p => p.a === 0 && p.b === 1)).toMatchObject({ status: 'peace', proposal: null });
  await expect(page.locator('#toast-host')).toContainText('停战赔款 50 金');
});

test('v30 incoming reparations peace: unaffordable demand disables accept; escrowed offer pays on accept', async ({ page }) => {
  // Demand exceeds treasury -> accept disabled with explicit reason
  await importFixture(page, v30IncomingReparationsSave(0, 280));
  await expect(page.locator('#peace-response')).toBeVisible();
  await expect(page.locator('#peace-reparations-detail')).toContainText('需你向');
  await expect(page.locator('#peace-reparations-detail')).toContainText('280 金');
  await expect(page.locator('#accept-peace')).toBeDisabled();
  await expect(page.locator('#peace-reparations-reason')).toContainText('金币不足');
  await page.screenshot({ path: `${reports}/w6-reparations-unaffordable-desktop.png`, fullPage: true });
  await page.locator('#reject-peace').click();
  await expect(page.locator('#peace-response')).toBeHidden();
  expect((await state(page)).diplomacy.find(p => p.a === 0 && p.b === 1)?.status).toBe('war');

  // Escrowed offer from AI -> accept enabled -> player receives full gold
  await importFixture(page, v30IncomingReparationsSave(1, 50));
  const beforeGold = (await state(page)).players[0].gold;
  await expect(page.locator('#peace-response')).toBeVisible();
  await expect(page.locator('#peace-reparations-detail')).toContainText('将向你支付 50 金');
  await expect(page.locator('#accept-peace')).toBeEnabled();
  await page.locator('#accept-peace').click();
  await expect(page.locator('#peace-response')).toBeHidden();
  const after = await state(page);
  expect(after.players[0].gold).toBe(beforeGold + 50);
  expect(after.diplomacy.find(p => p.a === 0 && p.b === 1)).toMatchObject({ status: 'peace', cooldownUntilRound: after.round + 10 });
  await expect(page.locator('#toast-host')).toContainText('收到停战赔款 50 金');
});

test('v30 call-to-arms modal, notification rail, defer/reopen, join, refuse, and mobile landscape layout', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await importFixture(page, v30CallToArmsSave());
  await expect(page.locator('#call-to-arms-dialog')).toBeVisible();
  await expect(page.locator('#call-to-arms-dialog')).toContainText('信任 +15');
  await expect(page.locator('#call-to-arms-dialog')).toContainText('参战后本届大会不能报名');
  await expect(page.locator('#call-to-arms-dialog')).toContainText('解除');
  await expect(page.locator('#call-to-arms-dialog')).toContainText('信任 −25');
  await expect(page.locator('#call-to-arms-dialog')).toContainText('10 轮内不能重新结盟');
  await expect(page.locator('#toast-host')).toContainText('请求协防');

  // Mobile landscape checks: zero horizontal overflow and touch targets >= 40px
  const metrics = await page.evaluate(() => {
    const joinBtn = document.querySelector<HTMLElement>('#cta-join')!.getBoundingClientRect();
    const refuseBtn = document.querySelector<HTMLElement>('#cta-refuse')!.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      joinHeight: joinBtn.height,
      refuseHeight: refuseBtn.height,
    };
  });
  expect(metrics.overflow).toBe(false);
  expect(metrics.joinHeight).toBeGreaterThanOrEqual(40);
  expect(metrics.refuseHeight).toBeGreaterThanOrEqual(40);
  await page.screenshot({ path: `${reports}/w6-call-to-arms-mobile.png`, fullPage: true });

  // Defer modal -> stays in notification rail -> World panel disables DissolveAlliance with clear hint -> click rail reopens modal
  await page.locator('#cta-defer').click();
  await expect(page.locator('#call-to-arms-dialog')).toBeHidden();
  await expect(page.locator('#toast-host')).toContainText('请求协防');

  await page.setViewportSize({ width: 1280, height: 800 });
  await openScreen(page, 'world');
  const diplomacyCard = page.locator('#expansion-panel details[data-system="s28-deep-diplomacy"]');
  await diplomacyCard.locator('summary').click();
  const dissolveBtn = diplomacyCard.getByRole('button', { name: '解散同盟' });
  await expect(dissolveBtn).toBeDisabled();
  await expect(dissolveBtn).toHaveAttribute('title', /协防请求/);
  await expect(diplomacyCard.locator('[data-cta-dissolve-blocked="1"]')).toContainText('请先回应');
  await diplomacyCard.locator('[data-cta-dissolve-blocked="1"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${reports}/w6-call-to-arms-dissolve-blocked-desktop.png`, fullPage: true });
  // Even if the disabled button is bypassed via DOM, the direct DissolveAlliance command is rejected by core
  await dissolveBtn.evaluate(button => { (button as HTMLButtonElement).disabled = false; });
  await dissolveBtn.click();
  await expect(page.locator('#action-notice')).toContainText('协防请求');
  const afterBlockedDissolve = await state(page);
  expect(afterBlockedDissolve.expansion!.civilization.relations['0:1'].allianceSinceRound).not.toBeNull();
  expect(afterBlockedDissolve.expansion!.civilization.callToArms).toHaveLength(1);
  await closeScreen(page);

  await page.locator('#toast-host .toast-icon').first().click();
  await expect(page.locator('#call-to-arms-dialog')).toBeVisible();

  // Join war -> enters war with seat 2, trust +15 with seat 1, call-to-arms cleared
  await page.locator('#cta-join').click();
  await expect(page.locator('#call-to-arms-dialog')).toBeHidden();
  const joinedState = await state(page);
  expect(joinedState.diplomacy.find(p => p.a === 0 && p.b === 2)?.status).toBe('war');
  expect(joinedState.expansion!.civilization.relations['0:1'].trust).toBe(15);
  expect(joinedState.expansion!.civilization.callToArms).toEqual([]);

  // Reload same fixture and refuse -> alliance dissolved, trust -25, gold unchanged
  await page.setViewportSize({ width: 1280, height: 800 });
  await importFixture(page, v30CallToArmsSave());
  const goldBefore = (await state(page)).players[0].gold;
  await expect(page.locator('#call-to-arms-dialog')).toBeVisible();
  await page.screenshot({ path: `${reports}/w6-call-to-arms-desktop.png`, fullPage: true });
  await page.locator('#cta-refuse').click();
  await expect(page.locator('#call-to-arms-dialog')).toBeHidden();
  const refusedState = await state(page);
  expect(refusedState.players[0].gold).toBe(goldBefore);
  expect(refusedState.diplomacy.find(p => p.a === 0 && p.b === 2)?.status).toBe('peace');
  expect(refusedState.expansion!.civilization.relations['0:1']).toMatchObject({ allianceSinceRound: null, trust: -25 });
  expect(refusedState.expansion!.civilization.callToArms).toEqual([]);
});
