import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { GameSession } from '../../src/app/session.ts';
import type { TechId } from '../../src/content/economy.ts';
import { isNight } from '../../src/content/era-abilities.ts';
import { contentFor } from '../../src/content/units.ts';
import { hexDistance, indexToHex } from '../../src/core/hex.ts';
import type { DedicationId } from '../../src/content/dedications.ts';
import { isMapUnit, type Command, type GameSetup } from '../../src/core/model.ts';
import { reachablePaths } from '../../src/core/movement.ts';
import { observe } from '../../src/core/vision.ts';
import { openScreen } from './ui.ts';

type FixturePair = { daySave: string; nightSave: string; unitId: number };
let cachedPair: FixturePair | null = null;

/**
 * Plays a genuine, replay-verified v30 game via GameSession (no state patching):
 * seat 0 (Steven) trades with seat 1, unlocks domestication, catches a nearby wild Eevee with the guaranteed
 * first ball, collects 2 moonStones via Steven's active ability (round % 5 === 4), and finishes 7 techs (Gen 2 + training).
 */
function buildRealV30EeveeSaves(): FixturePair {
  if (cachedPair) return cachedPair;
  const setup: GameSetup = {
    seed: 3,
    width: 24,
    height: 16,
    roundLimit: 200,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion: 30,
    multiplayer: true,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'steven' },
      { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'lance' },
    ],
  };
  const content = contentFor(setup);
  const session = new GameSession(setup);
  const issue = (action: Command['action']) => {
    const s = session.getState();
    const res = session.submit({ actorId: s.activePlayerId, expectedSeq: s.commandSeq, action });
    if (!res.ok) throw new Error(`Fixture failed ${action.type} at R${s.round}: ${res.reason}`);
  };
  const tryIssue = (action: Command['action']) => {
    const s = session.getState();
    return session.submit({ actorId: s.activePlayerId, expectedSeq: s.commandSeq, action }).ok;
  };

  const techs: TechId[] = ['domestication', 'berryCultivation', 'stoneCraft', 'typeResearch', 'fieldObservation', 'medicine', 'training'];
  let techIdx = 0;
  let capturedEeveeId: number | null = null;
  let tradeProposed = false;
  let tradeAccepted = false;
  let daySave: string | null = null;
  let nightSave: string | null = null;
  const starterId = Object.values(session.getState().units).find(u => u.ownerId === 0 && u.kind === 'pokemon')!.id;

  while (session.getState().round < 190 && (!daySave || !nightSave)) {
    const s = session.getState();
    if (s.outcome) throw new Error(`Game ended early at R${s.round}: ${s.outcome.kind}`);

    const pendingDedication = s.expansion?.eraHonors?.players[0]?.dedication?.pending ?? 0;
    if (pendingDedication > 0) {
      const picks: DedicationId[] = (['professorNotes', 'pioneerTrail', 'ballMaster'] as const).slice(0, pendingDedication);
      tryIssue({ type: 'ChooseDedication', dedicationIds: picks });
    }
    if (!tradeProposed && tryIssue({ type: 'ProposeTrade', targetPlayerId: 1 })) tradeProposed = true;

    while (techIdx < techs.length && s.players[0].research.unlockedIds.includes(techs[techIdx])) techIdx++;
    if (s.players[0].research.techId === null && techIdx < techs.length) {
      tryIssue({ type: 'SetResearch', techId: techs[techIdx] });
    }
    const hq = s.cities[s.players[0].headquartersCityId];
    if (hq && hq.queue.length === 0) {
      tryIssue({ type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: { kind: 'project', defId: 'festival' } }] });
    }

    const curS = session.getState();
    const moonStones = curS.expansion!.world.players[0].stoneInventory.moonStone;
    if (moonStones < 2 && curS.round % 5 === 4 && curS.players[0].gold >= 20 && curS.expansion!.leaders.players[0].readyAtRound <= curS.round) {
      tryIssue({ type: 'UseLeaderAbility' });
    }

    if (capturedEeveeId === null && curS.players[0].research.unlockedIds.includes('domestication') && curS.players[0].ballInventory.pokeBall > 0) {
      const ownUnit = curS.units[starterId];
      const wildEevee = Object.values(curS.units).find(u => u.ownerId === null && u.kind === 'pokemon' && u.speciesId === 'eevee' && u.location === 'map');
      if (ownUnit && ownUnit.location === 'map' && ownUnit.actionLeft === 1 && wildEevee && wildEevee.location === 'map') {
        const dist = hexDistance(ownUnit.position, wildEevee.position, curS.map);
        if (dist === 1) {
          if (tryIssue({ type: 'Capture', unitId: ownUnit.id, targetUnitId: wildEevee.id, ballId: 'pokeBall' })) {
            const after = session.getState().units[wildEevee.id];
            if (after?.ownerId === 0) capturedEeveeId = wildEevee.id;
          }
        } else {
          const view = observe(curS, 0, content);
          const paths = reachablePaths(view, ownUnit.id, content);
          const bestTile = Object.keys(paths).map(Number)
            .sort((a, b) => hexDistance(indexToHex(a, curS.map), wildEevee.position, curS.map) - hexDistance(indexToHex(b, curS.map), wildEevee.position, curS.map) || a - b)[0];
          if (bestTile !== undefined && hexDistance(indexToHex(bestTile, curS.map), wildEevee.position, curS.map) < dist) {
            tryIssue({ type: 'Move', unitId: ownUnit.id, to: indexToHex(bestTile, curS.map) });
          }
        }
      }
    }

    const check = session.getState();
    const eevee = capturedEeveeId !== null ? check.units[capturedEeveeId] : undefined;
    if (eevee && eevee.location === 'map' && eevee.actionLeft === 1
      && check.players[0].research.unlockedIds.includes('training')
      && check.players[0].research.unlockedIds.length >= 7
      && check.expansion!.world.players[0].stoneInventory.moonStone >= 2
      && check.players[0].gold >= 120) {
      if (!isNight(check.round) && !daySave) daySave = session.save();
      if (isNight(check.round) && !nightSave) nightSave = session.save();
      if (daySave && nightSave) {
        cachedPair = { daySave, nightSave, unitId: eevee.id };
        return cachedPair;
      }
    }

    // After capturing Eevee, keep starter and Eevee defending around HQ so W3 dual-type wilds never crowd every HQ neighbor.
    if (capturedEeveeId !== null) {
      const hqNow = session.getState().cities[session.getState().players[0].headquartersCityId];
      for (const uid of [starterId, capturedEeveeId]) {
        const cur = session.getState();
        const unit = cur.units[uid];
        if (!unit || unit.location !== 'map' || unit.actionLeft !== 1) continue;
        const wilds = Object.values(cur.units).filter(isMapUnit).filter(u => u.ownerId === null && u.kind === 'pokemon');
        const adj = wilds.find(w => hexDistance(unit.position, w.position, cur.map) === 1);
        if (adj && unit.hp >= 40) {
          tryIssue({ type: 'Attack', unitId: unit.id, target: { kind: 'unit', id: adj.id } });
        } else if (hqNow && hexDistance(unit.position, hqNow.position, cur.map) > 1) {
          const view = observe(cur, 0, content);
          const paths = reachablePaths(view, unit.id, content);
          const best = Object.keys(paths).map(Number)
            .sort((a, b) => hexDistance(indexToHex(a, cur.map), hqNow.position, cur.map) - hexDistance(indexToHex(b, cur.map), hqNow.position, cur.map) || a - b)[0];
          if (best !== undefined && hexDistance(indexToHex(best, cur.map), hqNow.position, cur.map) < hexDistance(unit.position, hqNow.position, cur.map)) {
            tryIssue({ type: 'Move', unitId: unit.id, to: indexToHex(best, cur.map) });
          }
        }
      }
    }

    issue({ type: 'EndTurn' });
    const s1 = session.getState();
    const p1Ded = s1.expansion?.eraHonors?.players[1]?.dedication?.pending ?? 0;
    if (p1Ded > 0) {
      tryIssue({ type: 'ChooseDedication', dedicationIds: (['professorNotes', 'pioneerTrail', 'ballMaster'] as const).slice(0, p1Ded) });
    }
    if (tradeProposed && !tradeAccepted && tryIssue({ type: 'RespondTrade', targetPlayerId: 0, accept: true })) tradeAccepted = true;
    issue({ type: 'EndTurn' });
  }
  throw new Error('Fixture did not reach Eevee stone-alternative state within round limit');
}

async function importSave(page: Page, save: string) {
  await page.goto('/?seed=1&gameplay=30');
  await page.locator('#import-save').setInputFiles({ name: 'w4-eevee.json', mimeType: 'application/json', buffer: Buffer.from(save) });
  await expect(page.locator('#action-notice')).toContainText('读档完成');
  await page.locator('#animate').uncheck();
}

test('W4 v30: daytime Eevee evolves into Umbreon via moonStone from unit evolution panel with stoneId', async ({ page }) => {
  test.setTimeout(120_000);
  const { daySave, unitId } = buildRealV30EeveeSaves();
  await importSave(page, daySave);

  await page.locator('#unit-select').selectOption(String(unitId));
  const umbreonCard = page.locator('#evolution-panel .evo-card[data-species="umbreon"]');
  await expect(umbreonCard).toBeVisible();
  await expect(umbreonCard).toContainText('消耗 1 颗月之石，跳过夜晚条件');

  const evolveBtn = umbreonCard.locator('button[data-evolve="umbreon"]');
  await expect(evolveBtn).toBeEnabled();
  await expect(evolveBtn).toHaveAttribute('data-stone', 'moonStone');

  const beforeStone = await page.evaluate(async () => {
    const mainPath = '/src/browser/main.ts';
    const { session } = await import(mainPath);
    return session.getView().expansion?.world?.player?.stoneInventory?.moonStone;
  });

  await evolveBtn.click();

  const result = await page.evaluate(async (id) => {
    const mainPath = '/src/browser/main.ts';
    const { developerAdapter, session } = await import(mainPath);
    const log = developerAdapter.exportLog();
    const view = session.getView();
    const unit = view.units.find((u: { id: number }) => u.id === id);
    return {
      lastCommand: log.commands.at(-1),
      speciesId: unit?.speciesId,
      moonStone: view.expansion?.world?.player?.stoneInventory?.moonStone,
    };
  }, unitId);

  expect(result.lastCommand?.action).toEqual({
    type: 'Evolve',
    unitId,
    intoSpeciesId: 'umbreon',
    stoneId: 'moonStone',
  });
  expect(result.speciesId).toBe('umbreon');
  expect(result.moonStone).toBe(beforeStone - 1);
});

test('W4 v30: world panel lists daytime stone alternative, nighttime Umbreon omits stoneId, and leagueRules shows ×1.08', async ({ page }) => {
  test.setTimeout(120_000);
  const { daySave, nightSave, unitId } = buildRealV30EeveeSaves();

  // 1. Daytime: World panel stone section also lists the stone-alternative button and evolves with stoneId.
  await importSave(page, daySave);
  await page.locator('#unit-select').selectOption(String(unitId));
  await openScreen(page, 'world');
  const stoneDetails = page.locator('#expansion-panel details[data-system="s20-berries"]');
  await stoneDetails.locator('summary').click();
  const worldStoneBtn = stoneDetails.getByRole('button', { name: '进化成月亮伊布 · 月之石' });
  await expect(worldStoneBtn).toBeEnabled();
  await worldStoneBtn.click();

  const worldResult = await page.evaluate(async (id) => {
    const mainPath = '/src/browser/main.ts';
    const { developerAdapter, session } = await import(mainPath);
    const log = developerAdapter.exportLog();
    const view = session.getView();
    const unit = view.units.find((u: { id: number }) => u.id === id);
    return {
      lastCommand: log.commands.at(-1),
      speciesId: unit?.speciesId,
      moonStone: view.expansion?.world?.player?.stoneInventory?.moonStone,
    };
  }, unitId);
  expect(worldResult.lastCommand?.action).toEqual({
    type: 'Evolve',
    unitId,
    intoSpeciesId: 'umbreon',
    stoneId: 'moonStone',
  });
  expect(worldResult.speciesId).toBe('umbreon');
  expect(worldResult.moonStone).toBe(1);

  // 2. Nighttime: unit panel omits stoneId so moonStone is not wasted.
  await importSave(page, nightSave);
  await page.locator('#unit-select').selectOption(String(unitId));
  const umbreonBtn = page.locator('#evolution-panel .evo-card[data-species="umbreon"] button[data-evolve="umbreon"]');
  await expect(umbreonBtn).toBeEnabled();
  await expect(umbreonBtn).not.toHaveAttribute('data-stone', /.+/);
  await umbreonBtn.click();

  const nightResult = await page.evaluate(async (id) => {
    const mainPath = '/src/browser/main.ts';
    const { developerAdapter, session } = await import(mainPath);
    const log = developerAdapter.exportLog();
    const view = session.getView();
    const unit = view.units.find((u: { id: number }) => u.id === id);
    return {
      lastCommand: log.commands.at(-1),
      speciesId: unit?.speciesId,
      moonStone: view.expansion?.world?.player?.stoneInventory?.moonStone,
    };
  }, unitId);
  expect(nightResult.lastCommand?.action).toEqual({
    type: 'Evolve',
    unitId,
    intoSpeciesId: 'umbreon',
  });
  expect(nightResult.speciesId).toBe('umbreon');
  expect(nightResult.moonStone).toBe(2);

  // 3. Research screen shows v30 leagueRules ×1.08 text
  await openScreen(page, 'research');
  const leagueNode = page.locator('#research-panel [data-tree-node="leagueRules"]');
  await leagueNode.click();
  await expect(page.locator('#research-panel')).toContainText('计分 ×1.08');
});

test('W5: simple-v1 hides unreachable Leafeon stone-alt, 844x390 ?dev=1 lens has zero overlap, and resize preserves world panel focus/checks', async ({ page }) => {
  test.setTimeout(120_000);

  // 1. 844x390 landscape ?dev=1 (non-touch desktop/dev viewport): #map-info & .hud-stats must NOT overlap .lens-picker / .lens-title
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto('/?seed=1&gameplay=30&dev=1');
  await expect(page.locator('#map-info')).toBeVisible();
  await expect(page.locator('.lens-picker')).toBeVisible();
  const overlap = await page.evaluate(() => {
    const rect = (sel: string) => document.querySelector<HTMLElement>(sel)?.getBoundingClientRect() ?? null;
    const hit = (a: DOMRect | null, b: DOMRect | null) =>
      Boolean(a && b && Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top));
    const mapInfo = rect('#map-info');
    const hudStats = rect('.hud-stats');
    const lens = rect('.lens-picker');
    const lensTitle = rect('.lens-picker .lens-title');
    const toolbar = rect('.map-toolbar');
    return {
      mapInfoVsLens: hit(mapInfo, lens),
      mapInfoVsTitle: hit(mapInfo, lensTitle),
      hudStatsVsLens: hit(hudStats, lens),
      toolbarVsLens: hit(toolbar, lens),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(overlap).toEqual({
    mapInfoVsLens: false,
    mapInfoVsTitle: false,
    hudStatsVsLens: false,
    toolbarVsLens: false,
    overflowX: 0,
  });

  // 2. Desktop -> 844x390 resize preserves #expansion-panel DOM identity, focus and checked faith tenet boxes
  await page.setViewportSize({ width: 1280, height: 800 });
  await openScreen(page, 'world');
  const faithDetails = page.locator('#expansion-panel details[data-system="s40-faith"]');
  await faithDetails.locator('summary').click();
  const firstTenet = faithDetails.locator('input[data-tenet]').first();
  await expect(firstTenet).toBeVisible();
  await firstTenet.check();
  await firstTenet.focus();
  await page.evaluate(() => {
    const el = document.querySelector<HTMLInputElement>('#expansion-panel input[data-tenet]');
    (window as unknown as Record<string, unknown>).__w5TenetRef = el;
  });
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(250);
  const continuity = await page.evaluate(() => {
    const oldEl = (window as unknown as Record<string, unknown>).__w5TenetRef as HTMLInputElement | null;
    const curEl = document.querySelector<HTMLInputElement>('#expansion-panel input[data-tenet]');
    return {
      sameNode: oldEl !== null && oldEl === curEl,
      focusPreserved: document.activeElement === curEl,
      checkedPreserved: Boolean(curEl?.checked),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(continuity).toEqual({ sameNode: true, focusPreserved: true, checkedPreserved: true, overflowX: 0 });

  // 3. simple-v1 daytime Eevee: unit panel omits fake leafStone skip on Leafeon; world panel omits unreachable Leafeon stone-alt button
  await page.setViewportSize({ width: 1280, height: 800 });
  const { daySave, unitId } = buildRealV30EeveeSaves();
  await importSave(page, daySave);
  await page.locator('#unit-select').selectOption(String(unitId));
  const leafeonCard = page.locator('#evolution-panel .evo-card[data-species="leafeon"]');
  await expect(leafeonCard).toBeVisible();
  await expect(leafeonCard).not.toContainText('消耗 1 颗叶之石');
  await openScreen(page, 'world');
  const stoneDetails = page.locator('#expansion-panel details[data-system="s20-berries"]');
  await stoneDetails.locator('summary').click();
  await expect(stoneDetails.getByRole('button', { name: /叶伊布/ })).toHaveCount(0);
  await expect(stoneDetails.getByRole('button', { name: '进化成月亮伊布 · 月之石' })).toBeVisible();
});
