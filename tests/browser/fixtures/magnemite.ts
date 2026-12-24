import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GameSession } from '../../../src/app/session.ts';
import type { Command, GameSetup, GameState } from '../../../src/core/model.ts';
import { canonicalSerialize } from '../../../src/core/snapshot.ts';

export function player0MagnemiteReady(state: GameState): boolean {
  return state.activePlayerId === 0 && !state.outcome && Object.values(state.units).some(unit =>
    unit.ownerId === 0 && unit.location === 'map' && unit.kind === 'pokemon'
    && unit.speciesId === 'magnemite' && unit.actionLeft === 1);
}

export function magnemiteSetup(): GameSetup {
  return {
    seed: 11, width: 24, height: 16, roundLimit: 100, expansionVersion: 1,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
      { id: 1, controller: 'ai', personality: 'conservative', leaderId: 'lance' },
      { id: 2, controller: 'ai', personality: 'conservative', leaderId: 'jenny' },
      { id: 3, controller: 'ai', personality: 'conservative', leaderId: 'joy' },
    ],
  };
}

// On the same map, explicitly research the regional recruit and train it in
// the capital. The other three seats are driven by the normal game session.
export function trainedRoute(gameplayVersion?: 29) {
  const session = new GameSession({ ...magnemiteSetup(), ...(gameplayVersion ? { gameplayVersion } : {}) });
  const issue = (action: Command['action']) => {
    const result = session.issue(action);
    if (!result.ok) throw new Error(`Seed 11: rejected ${action.type} at ${session.getView().commandSeq}: ${result.reason}`);
    session.skipAnimations();
  };
  for (const techId of ['domestication', 'stoneCraft', 'typeResearch'] as const) {
    issue({ type: 'SetResearch', techId });
    for (let turn = 0; turn < 40 && !session.getState().players[0].research.unlockedIds.includes(techId); turn++) issue({ type: 'EndTurn' });
    assert(session.getState().players[0].research.unlockedIds.includes(techId));
  }
  const cityId = session.getState().players[0].headquartersCityId;
  issue({ type: 'SetProductionQueue', cityId, orders: [{ item: { kind: 'pokemon', defId: 'magnemite' } }] });
  for (let turn = 0; turn < 40 && !player0MagnemiteReady(session.getState()); turn++) issue({ type: 'EndTurn' });
  const state = session.getState(), log = session.exportLog();
  assert.equal(state.setup.gameplayVersion, gameplayVersion ?? 30);
  assert(player0MagnemiteReady(state));
  return { state, log, raw: session.aiInvalidCommands };
}

export type Training = ReturnType<typeof trainedRoute>;
export const trainingRefusal = {
  command: { actorId: 1, expectedSeq: 526, action: { type: 'FoundCity', unitId: 76 } },
  reason: 'invalid-city-site',
} as const;
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// Fingerprint the entire route, not just the count. The independent Vitest audit
// reconstructs the authority state and proves the cause of the one refusal.
export function checkTrainingRoute({ state, log, raw }: Training) {
  assert.deepEqual(raw, [trainingRefusal]);
  assert.deepEqual(log.aiRejectedCitySites, [{ playerId: 1, seq: 526, position: { q: 0, r: 3 } }]);
  assert.deepEqual([state.setup.gameplayVersion, state.round, state.commandSeq, log.commands.length, state.outcome],
    [30, 28, 578, 578, null]);
  assert.deepEqual(log.setup, state.setup);
  assert.deepEqual(log.commands[526], { actorId: 1, expectedSeq: 526, action: { type: 'EndTurn' } });
  assert.deepEqual(log.commands[559], { actorId: 1, expectedSeq: 559, action: { type: 'Move', unitId: 76, to: { q: 1, r: 2 } } });
  assert.equal(digest(JSON.stringify(log.commands.slice(0, 526))), 'e359668b536098f02bfdf04a4188e826032fd9e96db1c68dc295238bcafb09ad');
  assert.equal(digest(JSON.stringify(log.commands)), 'f85ef6c9a346d3a30e1bca43048b961e0adae024f54e9ef8bed6b01dc6d2d9fa');
  assert.equal(digest(canonicalSerialize(state)), '203a58b915c402211246b862d1b16e5930b4c994ce02e7c0bd58279cc3345d26');
}
