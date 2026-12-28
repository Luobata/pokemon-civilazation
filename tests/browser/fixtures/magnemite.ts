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
export function trainedRoute(gameplayVersion?: 30) {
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
  command: { actorId: 1, expectedSeq: 531, action: { type: 'FoundCity', unitId: 76 } },
  reason: 'invalid-city-site',
} as const;
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// Fingerprint the entire route, not just the count. The independent Vitest audit
// reconstructs the authority state and proves the cause of the one refusal.
export function checkTrainingRoute({ state, log, raw }: Training) {
  assert.deepEqual(raw, [trainingRefusal]);
  assert.deepEqual(log.aiRejectedCitySites, [{ playerId: 1, seq: 531, position: { q: 0, r: 3 } }]);
  assert.deepEqual([state.setup.gameplayVersion, state.round, state.commandSeq, log.commands.length, state.outcome],
    [30, 28, 586, 586, null]);
  assert.deepEqual(log.setup, state.setup);
  assert.deepEqual(log.commands[531], { actorId: 1, expectedSeq: 531, action: { type: 'EndTurn' } });
  assert.deepEqual(log.commands[569], { actorId: 1, expectedSeq: 569, action: { type: 'Move', unitId: 76, to: { q: 1, r: 2 } } });
  assert.equal(digest(JSON.stringify(log.commands.slice(0, 531))), '167804dbd82faccd1bd4b06410b1a29cad3ab8055f6714a63f8eb56b81f874c3');
  assert.equal(digest(JSON.stringify(log.commands)), '855498aab58065b5343db980362a7cb568e8abc16739a86ca1413dd69400d5d2');
  assert.equal(digest(canonicalSerialize(state)), 'f1157b41f2a4948bf64387373f337d976d50df8faa4cd6957f79e7c6728252f8');
}
