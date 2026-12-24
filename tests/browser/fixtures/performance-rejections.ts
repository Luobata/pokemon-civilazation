// D38: after a completed match, audit the raw rejection journal independently.
// Authority data never goes into the planner or the timed renderer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { classifyRejection } from '../../../tools/rejections.ts';
import { rejectedCitySite } from '../../../src/ai/memory.ts';
import { isCitySite, knownCities } from '../../../src/ai/query.ts';
import { serializeSave } from '../../../src/app/save.ts';
import { GameSession, replay } from '../../../src/app/session.ts';
import { contentFor } from '../../../src/content/units.ts';
import { siteBlocksCity, validateEconomyAction } from '../../../src/core/economy-commands.ts';
import { gymBlocksCity } from '../../../src/core/gym-circuit.ts';
import { hexDistance, hexToIndex } from '../../../src/core/hex.ts';
import type { GameState } from '../../../src/core/model.ts';
import { canonicalSerialize } from '../../../src/core/snapshot.ts';
import { step } from '../../../src/core/step.ts';
import { workableFeature } from '../../../src/core/terrain.ts';
import { observe } from '../../../src/core/vision.ts';
import { realGameLog } from './real-game.ts';
import type { RealGame, RealGameOptions } from './real-game.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const seq = 495, actorId = 2, position = { q: 7, r: 6 };
const command = { actorId, expectedSeq: seq, action: { type: 'FoundCity', unitId: 6 } } as const;
const reason = 'invalid-city-site';

const largeRaw = {
  seed: 9, width: 40, height: 26, roundLimit: 100, expansionVersion: 1,
  players: [
    { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
    ...['lance', 'jenny', 'joy'].map((leaderId, i) => ({ id: i + 1, controller: 'ai', personality: 'expansion', leaderId })),
  ],
};
export const largeRefusal = {
  round: 10, command: { actorId: 1, expectedSeq: 232, action: { type: 'FoundCity', unitId: 82 } }, reason: 'invalid-city-site',
} as const;
export const largeFallback = { actorId: 1, expectedSeq: 232, action: { type: 'EndTurn' } } as const;

function checkLargeJournal(game: RealGame, options?: RealGameOptions) {
  assert.deepEqual(game.setup, largeRaw, 'large:raw');
  assert.deepEqual(options, { name: 'large-1040', seed: 9, width: 40, height: 26, expansionVersion: 1,
    leaderIds: ['oak', 'lance', 'jenny', 'joy'], personalities: ['expansion', 'expansion', 'expansion', 'expansion'] }, 'large:options');
  assert.deepEqual(game.finalState.setup, { ...largeRaw, gameplayVersion: 30, eraProgression: 'simple-v1', eliminationCleanup: true }, 'large:effective');
  assert.equal(game.invalid, 1, 'large:count');
  assert.deepEqual(game.rejections, [largeRefusal], 'large:entry');
  assert.deepEqual(game.commands[232], largeFallback, 'large:fallback');
  assert.equal(game.commands.length, 7007, 'large:length');
  assert.equal(sha(JSON.stringify(game.commands.slice(0, 232))), 'd558b060f559b5c4b338bbe067700327e620838bdd91ac888aa6beb83ece2ebb', 'large:prefix');
  assert.equal(sha(JSON.stringify(game.commands)), '54460821066a0466a3e6f5f46be429093f8998af9f19dc4abb691a996d0bf9d4', 'large:commands');
  assert.equal(sha(canonicalSerialize(game.finalState)), '67d7f6cf2453215b4a4717156bab8d321db4edb415b69c7a8f61c550eb4582cd', 'large:terminal');
}

export function checkJournal(name: string, game: RealGame, options?: RealGameOptions) {
  assert.equal(game.invalid, game.rejections.length, 'journal:raw');
  if (name === 'large-1040') return checkLargeJournal(game, options);
  assert.equal(game.finalState.setup.gameplayVersion, 30);
  if (name !== 'standard-600') {
    assert.equal(game.invalid, 0, JSON.stringify(game.rejections));
    return;
  }
  const { seed, width, height } = game.finalState.setup;
  assert.deepEqual([seed, width, height], [8, 30, 20]);
  assert.equal(game.invalid, 1);
  assert.deepEqual(game.rejections, [{ round: 21, command, reason }]);
  assert.equal(sha(JSON.stringify(game.commands.slice(0, seq))), 'b3d554d6866611d381f01c77ffa896e25f04d5b4b3455e1e31d0e39ec8899a38');
  assert.equal(sha(JSON.stringify(game.commands)), '27f1510981b1ca600373b0ea9e76408c0e897781af23252bf3465860681504f4');
  assert.equal(sha(canonicalSerialize(game.finalState)), 'acbf19f16f152bd65e1826cbb8208d75b0a955ef313a804000a83e623d24266d');
}

export function checkSoleBlocker(state: GameState) {
  const content = contentFor(state.setup), view = observe(state, actorId, content);
  assert.deepEqual([state.round, state.commandSeq, state.activePlayerId], [21, seq, actorId]);
  assert.equal(state.players[actorId].controller, 'ai');
  assert.equal(state.players[actorId].personality, 'expansion');
  assert.deepEqual(state.units[6].position, position);
  assert.deepEqual(step(state, command, content), { ok: false, reason });
  assert.equal(classifyRejection(state, command, reason, content), 'fog');
  const tile = hexToIndex(position, state.map)!;
  assert.notEqual(state.map.tiles[tile], 'ocean');
  assert(workableFeature(state.map, tile));
  assert(!gymBlocksCity(state, tile));
  assert.equal(siteBlocksCity(state, tile), null);
  assert(isCitySite(view, position, content));
  assert(!knownCities(view).some(city => hexDistance(city.position, position, state.map) < 4));
  const blockers = Object.values(state.cities).filter(city => hexDistance(city.position, position, state.map) < 4);
  assert.deepEqual(blockers.map(c => [c.id, c.ownerId, c.position, hexDistance(c.position, position, state.map)]),
    [[95, 3, { q: 5, r: 9 }, 3]]);
  assert(!view.visibleTileIds.includes(hexToIndex(blockers[0].position, state.map)!));
  // Counterfactual on a private copy, never played or saved. Removing this one
  // city must clear every authority-side veto, including undisclosed facilities.
  const without = structuredClone(state);
  delete without.cities[95];
  assert.equal(validateEconomyAction(without, actorId, command.action, content), null);
}

export function auditStandardGame(game: RealGame) {
  checkJournal('standard-600', game);
  const log = realGameLog(game, game.commands.slice(0, seq)), state = replay(log);
  checkSoleBlocker(state);
  const session = new GameSession(log.setup);
  session.load(serializeSave(state, log));
  assert.deepEqual(session.exportLog().aiRejectedCitySites, []);
  session.resumeFromReplay();
  assert.deepEqual(session.aiInvalidCommands, [{ command, reason }]);
  const resumed = session.exportLog(), memory = resumed.aiRejectedCitySites!;
  assert.deepEqual(resumed.commands[seq], { actorId, expectedSeq: seq, action: { type: 'EndTurn' } });
  assert.deepEqual(resumed.commands, game.commands.slice(0, resumed.commands.length));
  assert.deepEqual(memory, [{ playerId: actorId, position, seq }]);
  const view = observe(state, actorId, contentFor(state.setup));
  assert(!rejectedCitySite(memory, view, position));
  assert(rejectedCitySite(memory, { ...view, commandSeq: seq + 1 }, position));
  assert(!rejectedCitySite(memory, { ...view, commandSeq: seq + 1, playerId: 3 }, position));
  assert.equal(canonicalSerialize(replay(realGameLog(game))), canonicalSerialize(game.finalState));
  return state;
}
