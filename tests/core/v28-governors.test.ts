import { expect, test } from 'vitest';
import { GAME_CONTENT } from '../../src/content/units.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { createGame } from '../../src/core/game.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { createCity } from '../../src/core/city-query.ts';
import { hexDistance } from '../../src/core/hex.ts';
import { cityYield } from '../../src/core/city.ts';
import { bondPressure } from '../../src/core/bonds.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { previewAttack } from '../../src/core/preview.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { GOVERNOR_RULES } from '../../src/content/governors.ts';
import { planGovernorAction } from '../../src/ai/governor-plan.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';

// docs/design/civ-mechanics-v28.md §1-D: gym leaders as city governors (v28 only).
const duel = (gameplayVersion: GameplayVersion): GameSetup => ({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion,
  ...(gameplayVersion === 28 ? { disasters: 'off' as const } : {}),
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'oak' }] });
const act = (state: GameState, action: Command['action']) => step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const ok = (state: GameState, action: Command['action']) => { const result = act(state, action); if (!result.ok) throw new Error(result.reason); return result; };
const endRound = (state: GameState) => { let next = state; for (let k = 0; k < next.turnOrder.length; k++) next = ok(next, { type: 'EndTurn' }).state; return next; };

/** Player 0: capital at (3,3) and a second city 9000 at (9,4); player 1's capital at (20,12). */
function realm(version: GameplayVersion): GameState {
  const state = createGame(duel(version), GAME_CONTENT);
  state.map.tiles.fill('grassland'); state.units = {};
  state.cities[state.players[0].headquartersCityId].position = { q: 3, r: 3 };
  state.cities[state.players[1].headquartersCityId].position = { q: 20, r: 12 };
  state.cities[9000] = createCity(9000, 0, { q: 9, r: 4 }, false, GAME_CONTENT);
  refreshKnowledge(state);
  return state;
}

test('v27 refuses governors and has no ledger; v28 starts every civilization with one point', () => {
  const v27 = realm(27);
  expect(v27.expansion?.governors).toBeUndefined();
  expect(act(v27, { type: 'AppointGovernor', governorId: 'earth', cityId: 9000 })).toEqual({ ok: false, reason: 'invalid-command' });
  const v28 = realm(28);
  expect(observe(v28, 0).expansion?.governors).toMatchObject({ points: GOVERNOR_RULES.startPoints, earned: GOVERNOR_RULES.startPoints });
});

test('a recruited governor costs a point, takes effect on arrival, adds its yields and bond; upgrades stack', () => {
  let state = realm(28);
  const city = () => state.cities[9000];
  const before = cityYield(state, city(), GAME_CONTENT).production, bondBefore = bondPressure(state, city()).total;
  state = ok(state, { type: 'AppointGovernor', governorId: 'earth', cityId: 9000 }).state;
  expect(state.expansion!.governors!.players[0]).toMatchObject({ spent: 1, governors: { earth: { level: 0, cityId: 9000, arrivalRound: state.round + GOVERNOR_RULES.newArrival } } });
  // Not arrived yet: no effect.
  expect(cityYield(state, city(), GAME_CONTENT).production).toBe(before);
  state = endRound(endRound(state));
  expect(cityYield(state, city(), GAME_CONTENT).production).toBe(before + 2);
  expect(bondPressure(state, city()).parts).toContainEqual({ label: '馆主坐镇', value: GOVERNOR_RULES.seatedBond });
  expect(bondPressure(state, city()).total).toBe(bondBefore + GOVERNOR_RULES.seatedBond);
  // Out of points: no second recruit, no upgrade.
  expect(act(state, { type: 'AppointGovernor', governorId: 'mind', cityId: state.players[0].headquartersCityId }).ok).toBe(false);
  expect(act(state, { type: 'PromoteGovernor', governorId: 'earth' }).ok).toBe(false);
  // With points: level 1 costs 1, levels 2 and 3 cost 2 each; up to level 3 (+2 more production, then +15%), never further.
  state.expansion!.governors!.players[0].earned += 2;
  state = ok(state, { type: 'PromoteGovernor', governorId: 'earth' }).state;
  expect(state.expansion!.governors!.players[0].spent).toBe(2);
  expect(act(state, { type: 'PromoteGovernor', governorId: 'earth' }).ok).toBe(false);
  state.expansion!.governors!.players[0].earned += 3;
  for (let k = 0; k < 2; k++) state = ok(state, { type: 'PromoteGovernor', governorId: 'earth' }).state;
  expect(state.expansion!.governors!.players[0].spent).toBe(6);
  expect(act(state, { type: 'PromoteGovernor', governorId: 'earth' }).ok).toBe(false);
  const flat = before + 4;
  expect(cityYield(state, city(), GAME_CONTENT).production).toBe(flat + Math.floor(flat * 15 / 100));
});

test('one governor per city; moving takes 1 + distance / 6 rounds; a lost city recalls its governor', () => {
  let state = realm(28);
  state.expansion!.governors!.players[0].earned = 3;
  const capital = state.players[0].headquartersCityId;
  state = ok(state, { type: 'AppointGovernor', governorId: 'spark', cityId: 9000 }).state;
  expect(act(state, { type: 'AppointGovernor', governorId: 'tide', cityId: 9000 })).toMatchObject({ ok: false });
  expect(act(state, { type: 'AppointGovernor', governorId: 'spark', cityId: 9000 })).toMatchObject({ ok: false });
  const moved = ok(state, { type: 'AppointGovernor', governorId: 'spark', cityId: capital }).state;
  expect(moved.expansion!.governors!.players[0].spent).toBe(1);
  expect(moved.expansion!.governors!.players[0].governors.spark!.arrivalRound).toBe(state.round + 1 + Math.ceil(hexDistance(state.cities[9000].position, state.cities[capital].position, state.map) / 6));
  // City 9000 changes hands: the governor goes back to the pool at round end.
  state.cities[9000].ownerId = 1;
  const after = endRound(state);
  expect(after.expansion!.governors!.players[0].governors.spark!.cityId).toBeNull();
});

test('a seated 铁闪 is public on a city in sight: the attacker\'s preview names 馆主坐镇 and deals less', () => {
  let state = realm(28);
  state.diplomacy[0].status = 'war';
  state = ok(state, { type: 'AppointGovernor', governorId: 'spark', cityId: 9000 }).state;
  state = endRound(endRound(state));
  state.units[9100] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, 9100, 1, { q: 10, r: 4 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(state);
  const view1 = observe({ ...state, activePlayerId: 1 }, 1);
  expect(view1.expansion!.governors!.cities[9000]).toEqual({ governorId: 'spark', ownerId: 0, level: 0 });
  // Player 1's own ledger stays its own: no points of player 0 leak.
  expect(view1.expansion!.governors!.governors).toEqual({});
  const preview = previewAttack(view1, 9100, { kind: 'city', id: 9000 });
  if (!preview.ok) throw new Error('preview unavailable');
  expect(preview.strength.factors.some(factor => factor.label === '馆主坐镇' && factor.side === 'defense')).toBe(true);
  // Out of sight: player 1 does not learn of the governor.
  delete state.units[9100];
  refreshKnowledge(state);
  expect(observe(state, 1).expansion!.governors!.cities[9000]).toBeUndefined();
});

test('points: a charter adopted gives one more point at round end', () => {
  let state = realm(28);
  state.expansion!.policies![0].adopted.push('gymCode' as never);
  state = endRound(state);
  expect(state.expansion!.governors!.players[0].earned).toBe(GOVERNOR_RULES.startPoints + 1);
});

test('AI: with a point it posts a governor (the capital gets 灵雪 when nothing is at the front); then upgrades', () => {
  const state = realm(28);
  expect(planGovernorAction(observe(state, 0))).toEqual({ type: 'AppointGovernor', governorId: 'mind', cityId: state.players[0].headquartersCityId });
  expect(planGovernorAction(observe(realm(27), 0))).toBeNull();
});

test('governors replay identically from the command log', () => {
  const setup = duel(28), start = createGame(setup);
  const commands: Command[] = [];
  let state = start;
  const push = (action: Command['action']) => { const command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action }; const result = step(state, command); if (!result.ok) throw new Error(result.reason); commands.push(command); state = result.state; };
  push({ type: 'AppointGovernor', governorId: 'earth', cityId: start.players[0].headquartersCityId });
  for (let k = 0; k < 6; k++) push({ type: 'EndTurn' });
  const log: CommandLog = { version: 1, ...gameVersions(setup), contentVersion: start.contentVersion, setup: start.setup, commands };
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(state));
});
