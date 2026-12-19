import { expect, test } from 'vitest';
import { leaderBalanceCases, simulateLeaderCase } from '../../tools/leader-balance.ts';
import { stateDigest } from '../../src/core/snapshot.ts';
import { observe } from '../../src/core/vision.ts';
import { victoryProgress } from '../../src/core/victory-watch.ts';
import type { GameState } from '../../src/core/model.ts';

// Audit s31-aggressive-r0-side0. A full AI game (683 accepted commands), no state edits.
test.each([27, 29] as const)('v%i seed 31, four of six is a win in round 38', gameplayVersion => {
  let last!: GameState;
  const result = simulateLeaderCase({
    id: 's31-aggressive-r0-side0', seed: 31, rotation: 0, personality: 'aggressive',
    leaderBySeat: { 0: 'oak', 1: 'giovanni' },
    setup: { seed: 31, gameplayVersion, expansionVersion: 1, eraProgression: 'simple-v1',
      width: 24, height: 16, roundLimit: 100, players: [
        { id: 0, controller: 'ai', personality: 'aggressive', leaderId: 'oak' },
        { id: 1, controller: 'ai', personality: 'aggressive', leaderId: 'giovanni' },
      ] },
  }, state => { last = state; });
  expect(result).toMatchObject({ outcomeKind: 'faith', winners: [0], round: 38, commandCount: 683 });
  expect(observe(last, 0).expansion!.faith!.victory).toMatchObject({ minimum: 6, target: 4, followers: 4, won: true });
  expect(victoryProgress(last, 0).faith).toBe(gameplayVersion === 29 ? 100 : 66);
  if (gameplayVersion === 27) expect(stateDigest(last)).toBe('816375b3');
}, 120_000);

// The audit observed a real elimination here, including removal from turnOrder.
test.each([27, 28, 29] as const)('v%i seed 33, aggressive rotation 3, original capitals and replay digest', gameplayVersion => {
  const match = leaderBalanceCases({ seeds: 4, seedStart: 31, expansionVersion: 1, eraProgression: 'simple-v1',
    gameplayVersion, roundLimit: 100, width: 24, height: 16 }).find(item => item.id === 'leaders-s33-aggressive-r3')!;
  let last!: GameState;
  let blocked = false;
  const result = simulateLeaderCase(match, state => {
    last = state;
    if (gameplayVersion !== 29 || state.commandSeq !== 1108) return;
    const view = observe(state, 3);
    const faith = view.expansion!.faith!.victory;
    expect(state.outcome).toBeNull();
    expect(view.civilizations.find(c => c.id === 1)?.eliminated).toBe(true);
    expect(faith).toMatchObject({ followers: 6, target: 6, percent: 99, won: false });
    expect(faith.opponents.filter(c => !c.converted)).toEqual([{ id: 1, eliminated: true, converted: false }]);
    expect(victoryProgress(state, 3).faith).toBe(faith.percent);
    blocked = true;
  });
  expect(blocked).toBe(gameplayVersion === 29);
  expect(result).toMatchObject({ outcomeKind: 'faith', round: { 27: 41, 28: 43, 29: 50 }[gameplayVersion], winners: [3] });
  // v29 new games carry setup.eliminationCleanup=true and run W1 cleanup on seat 1's R38 elimination; v27/v28 digests are frozen.
  expect(stateDigest(last)).toBe({ 27: '4d3adac0', 28: '5fe682ee', 29: 'd66eb212' }[gameplayVersion]);
  if (gameplayVersion === 29) {
    expect(observe(last, 3).expansion!.faith!.victory).toMatchObject({ percent: 100, won: true });
    expect(last.expansion!.faith!.cityFaith[last.players[1].headquartersCityId]).toBe(3);
  }
}, 180_000);
