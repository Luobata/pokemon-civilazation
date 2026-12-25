// Authority checks belong in Vitest. Never feed these states or blockers to a decision.
import assert from 'node:assert/strict';
import { rejectedCitySite } from '../../src/ai/memory.ts';
import { planNext } from '../../src/ai/plan.ts';
import { isCitySite, knownCities, RULE_QUERIES } from '../../src/ai/query.ts';
import { serializeSave } from '../../src/app/save.ts';
import { GameSession, replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { contentFor } from '../../src/content/units.ts';
import { siteBlocksCity, validateEconomyAction } from '../../src/core/economy-commands.ts';
import { gymBlocksCity } from '../../src/core/gym-circuit.ts';
import { hexDistance, hexToIndex } from '../../src/core/hex.ts';
import type { GameState, PlayerView } from '../../src/core/model.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { workableFeature } from '../../src/core/terrain.ts';
import { observe } from '../../src/core/vision.ts';
import { classifyRejection } from '../../tools/rejections.ts';
import { checkTrainingRoute, digest, trainingRefusal } from '../browser/fixtures/magnemite.ts';
import type { Training } from '../browser/fixtures/magnemite.ts';

const { command, reason } = trainingRefusal;
const seq = command.expectedSeq, position = { q: 0, r: 3 };

export function requireFog(classification: string) {
  assert.equal(classification, 'fog');
}

export function checkTrainingSite(state: GameState) {
  const content = contentFor(state.setup);
  // Validation alone omits global vetoes such as game-ended.
  assert.deepEqual(step(state, command, content), { ok: false, reason });
  const view = observe(state, 1, content), unit = state.units[76];
  assert.deepEqual([state.setup.seed, state.setup.gameplayVersion, state.map.width, state.map.height,
    state.map.wrap, state.round, state.commandSeq, state.activePlayerId], [11, 30, 24, 16, true, 26, seq, 1]);
  assert.deepEqual([state.players[1].controller, state.players[1].personality], ['ai', 'conservative']);
  assert(unit.kind === 'logistics' && unit.role === 'settler' && unit.location === 'map');
  assert.deepEqual([unit.ownerId, unit.position, unit.actionLeft], [1, position, 1]);
  requireFog(classifyRejection(state, command, reason, content));
  const tile = hexToIndex(position, state.map)!;
  assert.equal(tile, 73);
  assert.equal(state.map.tiles[tile], 'forest');
  assert(workableFeature(state.map, tile));
  assert(!gymBlocksCity(state, tile));
  assert.equal(siteBlocksCity(state, tile), null);
  assert(isCitySite(view, position, content));
  assert(!knownCities(view).some(c => hexDistance(c.position, position, state.map) < 4));
  const blockers = Object.values(state.cities).filter(c => hexDistance(c.position, position, state.map) < 4);
  assert.deepEqual(blockers.map(c => [c.id, c.ownerId, c.position, hexDistance(c.position, position, state.map)]),
    [[1, 0, { q: 21, r: 3 }, 3]]);
  const hidden = hexToIndex(blockers[0].position, state.map)!;
  assert(!view.visibleTileIds.includes(hidden) && !view.knowledge.exploredTileIds.includes(hidden));
  assert(!view.knowledge.lastKnownCities[1] && !view.cities.some(c => c.id === 1));
  const without = structuredClone(state);
  delete without.cities[1];
  assert.equal(validateEconomyAction(without, 1, command.action, content), null);
  return view;
}

export function checkContinuation(log: CommandLog, view: PlayerView, raw: Training['raw'], resumed: CommandLog) {
  assert.deepEqual(raw, [trainingRefusal]);
  assert.deepEqual(resumed.commands[seq], { actorId: 1, expectedSeq: seq, action: { type: 'EndTurn' } });
  assert.equal(resumed.commands.length, log.commands.findIndex((c, i) => i > seq && c.actorId === 0));
  assert.deepEqual(resumed.commands, log.commands.slice(0, resumed.commands.length));
  const memory = resumed.aiRejectedCitySites!;
  assert.deepEqual(memory, [{ playerId: 1, position, seq }]);
  for (const playerId of [0, 1, 2, 3]) {
    for (const commandSeq of [seq - 1, seq, seq + 1]) {
      assert.equal(rejectedCitySite(memory, { ...view, playerId, commandSeq }, position), playerId === 1 && commandSeq > seq);
    }
  }
}

export function auditTraining(route: Training) {
  checkTrainingRoute(route);
  const { log, state } = route;
  const prefix = { ...log, commands: log.commands.slice(0, seq), aiRejectedCitySites: log.aiRejectedCitySites!.filter(x => x.seq < seq) };
  assert.deepEqual(prefix.aiRejectedCitySites, []);
  const before = replay(prefix), view = checkTrainingSite(before);
  assert.equal(digest(canonicalSerialize(before)), '9b1021af19f5a265c6c24d1ce1b6bfb0131021969fb54ba7a78ed363f72d4d09');
  assert.equal(digest(canonicalSerialize(view)), 'ed65fc4b37344e8bc5570dca5a888224a311646f81b6af43144619771fd4b9d4');
  assert.deepEqual(planNext(view, { ...RULE_QUERIES, content: contentFor(log.setup) }, []), command);
  const session = new GameSession(log.setup);
  session.load(serializeSave(before, prefix));
  assert.deepEqual(session.exportLog().aiRejectedCitySites, []);
  assert.deepEqual(session.aiInvalidCommands, []);
  session.resumeFromReplay();
  const resumed = session.exportLog();
  checkContinuation(log, view, session.aiInvalidCommands, resumed);
  assert.equal(canonicalSerialize(session.getState()), canonicalSerialize(replay(resumed)));
  assert.equal(canonicalSerialize(replay(log)), canonicalSerialize(state));
  return { before, view, resumed };
}
