// Node-only. No authority state, target city or counterfactual goes into a planner or a draw loop.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rejectedCitySite } from '../../src/ai/memory.ts';
import { planNext } from '../../src/ai/plan.ts';
import { isCitySite, knownCities, RULE_QUERIES } from '../../src/ai/query.ts';
import { serializeSave } from '../../src/app/save.ts';
import { GameSession, replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { openingTuning } from '../../src/content/pace-v27.ts';
import { contentFor } from '../../src/content/units.ts';
import { siteBlocksCity, validateEconomyAction } from '../../src/core/economy-commands.ts';
import { gymBlocksCity } from '../../src/core/gym-circuit.ts';
import { hexDistance, hexToIndex, indexToHex } from '../../src/core/hex.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { GameState, PlayerView } from '../../src/core/model.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { isLandmarkTile, isPeak, isPolarIce, workableFeature } from '../../src/core/terrain.ts';
import { observe } from '../../src/core/vision.ts';
import { classifyRejection } from '../../tools/rejections.ts';
import { checkJournal, largeFallback, largeRefusal } from '../browser/fixtures/performance-rejections.ts';
import { realGameLog } from '../browser/fixtures/real-game.ts';
import type { RealGame, RealGameOptions } from '../browser/fixtures/real-game.ts';

const { command, reason } = largeRefusal;
const position = { q: -4, r: 8 };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export function checkLargeSoleBlocker(state: GameState) {
  const content = contentFor(state.setup);
  const unit = state.units[82];
  assert.equal(state.outcome, null, 'site:ended');
  assert.deepEqual([state.round, state.commandSeq, state.activePlayerId], [10, 232, 1], 'site:turn');
  assert.deepEqual([state.players[1].controller, state.players[1].personality], ['ai', 'expansion'], 'site:actor');
  assert(unit && isMapUnit(unit) && unit.ownerId === 1 && unit.kind === 'logistics' && unit.role === 'settler', 'site:settler');
  assert.equal(unit.actionLeft, 1, 'site:action');
  const map = state.map;
  assert.deepEqual([map.width, map.height, map.wrap], [40, 26, true], 'site:wrap');
  const tile = hexToIndex(unit.position, map);
  assert(tile !== null, 'site:bounds');
  assert(!isPolarIce(map, tile), 'site:polar');
  assert.deepEqual([unit.position, tile], [position, 320], 'site:location');
  assert.equal(map.tiles[tile], 'forest', 'site:terrain');
  assert(!isPeak(map, tile), 'site:peak');
  assert(!isLandmarkTile(map, tile), 'site:landmark');
  assert(workableFeature(map, tile), 'site:workable');
  assert(!gymBlocksCity(state, tile), 'site:gym');
  const facility = siteBlocksCity(state, tile);
  assert.notEqual(facility, 'nest', 'site:nest');
  assert.notEqual(facility, 'sanctuary', 'site:sanctuary');
  assert.equal(facility, null, 'site:facility');
  const view = observe(state, 1, content);
  assert(!view.cities.some(c => c.id === 100), 'site:visible');
  assert(!Object.hasOwn(view.knowledge.lastKnownCities, 100), 'site:known');
  assert(!view.visibleTileIds.includes(479), 'site:visibleTile');
  assert(!view.knowledge.exploredTileIds.includes(479), 'site:explored');
  assert.equal(view.map.tiles[479], null, 'site:disclosed');
  const distance = (point: typeof position) => hexDistance(position, point, map);
  const blockers = Object.values(state.cities).filter(c => distance(c.position) < 4);
  assert.equal(blockers.length, 1, 'site:multiplicity');
  const [city] = blockers;
  assert.deepEqual([city.id, city.ownerId, city.position, hexToIndex(city.position, map), distance(city.position),
    hexDistance(position, city.position, { width: 40, wrap: false })], [100, 3, { q: 34, r: 11 }, 479, 3, 41], 'site:seam');
  assert.deepEqual(knownCities(view).map(c => [c.id, c.ownerId, distance(c.position)]), [[3, 1, 4], [78, 1, 4]], 'site:publicCities');
  assert.equal(openingTuning(content).aiSiteRadius, 2, 'site:radius');
  const inner = view.map.tiles.flatMap((_, i) => distance(indexToHex(i, view.map)) <= 2 ? [i] : []);
  assert.equal(inner.length, 19, 'site:area');
  assert(inner.every(i => view.visibleTileIds.includes(i) && view.knowledge.exploredTileIds.includes(i)
    && view.map.tiles[i] !== null), 'site:coverage');
  assert(isCitySite(view, position, content), 'site:public');
  assert.deepEqual(step(state, command, content), { ok: false, reason }, 'site:rejected');
  assert.equal(classifyRejection(state, command, reason, content), 'fog', 'site:classification');
  const without = structuredClone(state);
  delete without.cities[100];
  assert.equal(validateEconomyAction(without, 1, command.action, content), null, 'site:validator');
  assert.equal(step(without, command, content).ok, true, 'site:counterfactual');
  // Keep digests last. Mutants must fail a named semantic check above.
  assert.equal(sha(canonicalSerialize(state)), 'dd84f560a236d646cf4565e16333c9e5571f2f9d2a7976aac26195ea8ca831cc', 'site:prestate');
  assert.equal(sha(canonicalSerialize(view)), 'db4e9095dea0bc784d6a37d487dc145bdc1ee4b70461a3a2276687138344c7e5', 'site:view');
  assert.deepEqual(planNext(view, { ...RULE_QUERIES, content }, []), command, 'site:publicPlan');
  return view;
}

type Batch = { resumed: CommandLog; invalid: GameSession['aiInvalidCommands']; last: GameSession['lastRejected'] };
export function checkLargeBatch(game: RealGame, view: PlayerView, after: GameState, batch: Batch) {
  const { resumed, invalid, last } = batch;
  assert.deepEqual(invalid, [{ command, reason }], 'formal:refusal');
  assert.deepEqual(last, { command, reason }, 'formal:last');
  assert.deepEqual(resumed.commands[232], largeFallback, 'formal:fallback');
  assert.deepEqual([after.round, after.commandSeq, after.activePlayerId, resumed.commands.length], [11, 241, 0, 241], 'formal:boundary');
  assert.deepEqual(resumed.commands, game.commands.slice(0, 241), 'formal:batch');
  const memory = resumed.aiRejectedCitySites;
  assert(memory, 'formal:memory');
  for (const commandSeq of [231, 232]) {
    assert(!rejectedCitySite(memory, { ...view, commandSeq }, position), 'formal:backflow');
  }
  assert(rejectedCitySite(memory, { ...view, commandSeq: 233 }, position), 'formal:next');
  for (const id of [0, 1, 2, 3]) {
    const actual = observe(after, id, contentFor(after.setup));
    assert.equal(rejectedCitySite(memory, actual, position), id === 1, 'formal:seat');
  }
  assert.deepEqual(memory, [{ playerId: 1, position, seq: 232 }], 'formal:memory');
}

export function auditLargeGame(game: RealGame, options: RealGameOptions) {
  checkJournal('large-1040', game, options);
  const prefix = realGameLog(game, game.commands.slice(0, 232));
  const before = replay(prefix), view = checkLargeSoleBlocker(before);
  const session = new GameSession(prefix.setup);
  session.load(serializeSave(before, prefix));
  assert.equal(canonicalSerialize(session.getState()), canonicalSerialize(before));
  assert.deepEqual(session.exportLog().commands, prefix.commands);
  assert.deepEqual(session.exportLog().aiRejectedCitySites, []);
  assert.deepEqual(session.aiInvalidCommands, []);
  assert.equal(session.lastRejected, null);
  session.resumeFromReplay();
  const after = session.getState();
  const batch = { resumed: session.exportLog(), invalid: session.aiInvalidCommands, last: session.lastRejected };
  checkLargeBatch(game, view, after, batch);
  assert.equal(canonicalSerialize(replay(batch.resumed)), canonicalSerialize(after));
  const log = realGameLog(game);
  assert.equal(sha(canonicalSerialize(log)), 'ca66d61e8916393bce40e487b56a241d454aa20ac0eab96ee469b08134dd8c2f');
  assert.equal(canonicalSerialize(replay(log)), canonicalSerialize(game.finalState));
  return { before, view, after, batch };
}
