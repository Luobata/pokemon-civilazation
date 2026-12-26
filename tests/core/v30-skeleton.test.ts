import { describe, expect, test } from 'vitest';
import {
  LATEST_GAMEPLAY_VERSION,
  isGameplayVersion,
} from '../../src/content/eras.ts';
import { validateRoomCreateRequest } from '../../src/network/contract.ts';
import { FAITH_RULES } from '../../src/content/faith-legends.ts';
import {
  DIPLOMACY_V30_TUNING,
  FAITH_V30_TUNING,
  LEAGUE_V30_TUNING,
  PACE30_TUNING,
  WORLD_V30_TUNING,
  pace30Tuning,
} from '../../src/content/pace-v30.ts';
import { contentFor } from '../../src/content/units.ts';
import { createCity } from '../../src/core/city.ts';
import { resolveFaithRound, victoryRoster } from '../../src/core/faith-legends.ts';
import { createGame } from '../../src/core/game.ts';
import type { GameSetup } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { victoryProgress } from '../../src/core/victory-watch.ts';
import { observe } from '../../src/core/vision.ts';
import { victoryPaths } from '../../src/browser/victory-panel.ts';
import { simulateLeaderCase } from '../../tools/leader-balance.ts';

function threePlayerSetup(): GameSetup {
  return {
    seed: 12345,
    width: 24,
    height: 16,
    expansionVersion: 1,
    multiplayer: true,
    eraProgression: 'simple-v1',
    gameplayVersion: 30 as const,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'misty' },
      { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'lance' },
      { id: 2, controller: 'human', starterId: 'squirtle', leaderId: 'brock' },
    ],
  };
}

describe('W2a: v30 skeleton', () => {
  test('registers gameplayVersion 30 as the public default and rejects future versions', () => {
    expect(LATEST_GAMEPLAY_VERSION).toBe(30);
    expect(isGameplayVersion(30)).toBe(true);
    expect(isGameplayVersion(31)).toBe(false);
    expect(validateRoomCreateRequest({ seed: 31, gameplayVersion: 30 })?.gameplayVersion).toBe(30);
    expect(validateRoomCreateRequest({ seed: 31, gameplayVersion: 31 })).toBeNull();
  });

  test('pace-v30 exposes faith/league/world/diplomacy sections with W2 faith, W3 league/world, W4 world, and W6 diplomacy populated', () => {
    expect(Object.keys(PACE30_TUNING).sort()).toEqual(['diplomacy', 'faith', 'league', 'world']);
    expect(PACE30_TUNING).toEqual({
      faith: FAITH_V30_TUNING,
      league: LEAGUE_V30_TUNING,
      world: WORLD_V30_TUNING,
      diplomacy: DIPLOMACY_V30_TUNING,
    });
    expect(PACE30_TUNING.faith.offeringCapBase).toBe(60);
    expect(PACE30_TUNING.league).toEqual({ npcTeamSizePermille: { 4: 850, 5: 920, 6: 1000 }, exhibition: true });
    expect(PACE30_TUNING.world).toEqual({
      bankruptAttackPermille: 850,
      deficitGraceRounds: 1,
      deficitMaxDisbandPerRound: 1,
      leagueScoreMultiplier: 1080,
    });
    expect(PACE30_TUNING.diplomacy.reparationsMinGold).toBe(10);
    expect(PACE30_TUNING.diplomacy.reparationsMaxGold).toBe(300);
    expect(pace30Tuning()).toBe(PACE30_TUNING);
  });

  test('v30 checks faith victory, victoryWatch, and victoryPanel wording', () => {
    const state = createGame(threePlayerSetup());
    const content = contentFor(state.setup);
    const civ = state.expansion!.civilization.players[0];
    civ.lifetimeOfferings = FAITH_RULES.foundLifetime;
    civ.offeringPoints = FAITH_RULES.foundCost + 100;
    const founded = step(state, {
      actorId: 0,
      expectedSeq: state.commandSeq,
      action: { type: 'FoundFaith', legend: 'lugia', tenets: ['missionaries', 'shrineGold'] },
    }, content);
    if (!founded.ok) throw new Error(founded.reason);

    const next = founded.state;
    const hq = next.cities[next.players[0].headquartersCityId];
    const faith = next.expansion!.faith!;
    for (let i = 0; i < 6; i++) {
      next.cities[960 + i] = createCity(960 + i, i < 5 ? 0 : 1, { q: hq.position.q + 2 + i, r: hq.position.r + 4 }, false);
      faith.cityFaith[960 + i] = 0;
    }
    const fallen = next.players[2];
    next.cities[fallen.headquartersCityId].ownerId = 0;
    eliminateCivilization(next, 2, content);
    delete faith.cityFaith[fallen.headquartersCityId];

    expect(victoryRoster(next)).toEqual([0, 1, 2]);
    const view = observe(next, 0, content);
    expect(view.expansion!.faith!.victory).toMatchObject({
      won: false,
      blocked: true,
      percent: 99,
      opponents: [{ id: 1, eliminated: false, converted: true }, { id: 2, eliminated: true, converted: false }],
    });
    expect(victoryProgress(next, 0, content)).toMatchObject({ conquest: 50, faith: 99 });

    const faithPath = victoryPaths(view).find(path => path.id === 'faith')!;
    expect(faithPath.hint).toContain('每个出局对手的旧首都也要皈依（不论归属）');
    expect(faithPath.why).toContain('每个出局对手的旧首都也要皈依（不论归属）');

    resolveFaithRound(next, content);
    expect(next.outcome).toBeNull();
    faith.cityFaith[fallen.headquartersCityId] = 0;
    expect(victoryProgress(next, 0, content).faith).toBe(100);
    resolveFaithRound(next, content);
    expect(next.outcome).toMatchObject({ kind: 'faith', winners: [0] });
  });

  test('v30 completes a full AI match cleanly with zero defects', () => {
    const run = () => simulateLeaderCase({
      id: 'v30-parity',
      seed: 31,
      rotation: 0,
      personality: 'aggressive',
      leaderBySeat: { 0: 'oak', 1: 'giovanni' },
      setup: {
        seed: 31,
        gameplayVersion: 30 as const,
        expansionVersion: 1,
        eraProgression: 'simple-v1',
        width: 24,
        height: 16,
        roundLimit: 100,
        players: [
          { id: 0, controller: 'ai', personality: 'aggressive', leaderId: 'oak' },
          { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'giovanni' },
        ],
      },
    });
    const res30 = run();
    expect(res30.status).toBe('completed');
    expect(res30.exception).toBeNull();
    expect(res30.rejections.defect).toBe(0);
    expect(res30.outcomeKind).not.toBeNull();
  }, 120_000);
});
