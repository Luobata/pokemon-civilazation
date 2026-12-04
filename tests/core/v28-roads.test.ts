import { expect, test } from 'vitest';
import { GAME_CONTENT } from '../../src/content/units.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { createGame } from '../../src/core/game.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { hexToIndex } from '../../src/core/hex.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { reachablePaths, tileStepCost } from '../../src/core/movement.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { layRoad, layRouteRoad, moveTerrain } from '../../src/core/roads.ts';
import { TECHS } from '../../src/content/economy.ts';
import { eraDefinitions } from '../../src/content/eras.ts';
import { viewPillage } from '../../src/core/pillage.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';

// docs/design/civ-mechanics-v28.md §1-B: roads (v28 only).
const duel = (gameplayVersion: GameplayVersion): GameSetup => ({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion,
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'oak' }] });
const act = (state: GameState, action: Command['action']) => step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const endRound = (state: GameState) => { let next = state; for (let k = 0; k < next.turnOrder.length; k++) { const result = act(next, { type: 'EndTurn' }); if (!result.ok) throw new Error(result.reason); next = result.state; } return next; };
const at = (state: GameState, q: number, r: number) => hexToIndex({ q, r }, state.map)!;

/** Forest everywhere; player 0's city at (3,3), player 1's at (20,12); a trader of player 0 at (6,6). */
function forest(version: GameplayVersion): GameState {
  const state = createGame(duel(version), GAME_CONTENT);
  state.map.tiles.fill('forest'); state.units = {};
  if (state.map.features) state.map.features = { ...state.map.features, hills: [], rivers: [], peaks: [], deep: [], landmarks: [] } as never;
  state.cities[state.players[0].headquartersCityId].position = { q: 3, r: 3 };
  state.cities[state.players[1].headquartersCityId].position = { q: 20, r: 12 };
  state.units[9000] = createMapUnit({ kind: 'logistics', role: 'trader', homeCityId: state.players[0].headquartersCityId }, 9000, 0, { q: 6, r: 6 }, GAME_CONTENT, 0, 1);
  // An own lookout further east, so the tiles along the road line are explored.
  state.units[9003] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9003, 0, { q: 10, r: 7 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(state);
  return state;
}

test('v27 never lays a road; a v28 trader leaves one on the tiles it walks', () => {
  const v27 = forest(27);
  expect(v27.expansion?.roads).toBeUndefined();
  const moved27 = act(v27, { type: 'Move', unitId: 9000, to: { q: 7, r: 6 } });
  expect(moved27.ok && moved27.state.expansion?.roads).toBeUndefined();
  const v28 = forest(28);
  const moved = act(v28, { type: 'Move', unitId: 9000, to: { q: 7, r: 6 } });
  if (!moved.ok) throw new Error(moved.reason);
  expect(moved.state.expansion?.roads?.tiles[at(v28, 6, 6)]).toEqual({ ownerId: 0, tier: 1 });
  expect(moved.state.expansion?.roads?.tiles[at(v28, 7, 6)]).toEqual({ ownerId: 0, tier: 1 });
  // The before-state is untouched (copy on write).
  expect(v28.expansion?.roads?.tiles[at(v28, 6, 6)]).toBeUndefined();
});

test('road to road halves the forest cost (at least 1); a Pokémon on a road line goes further', () => {
  const state = forest(28);
  layRoad(state, 0, [at(state, 6, 6), at(state, 7, 6), at(state, 8, 6), at(state, 9, 6)]);
  refreshKnowledge(state);
  const view = observe(state, 0), roads = moveTerrain(view)!;
  const trader = { kind: 'logistics', role: 'trader' } as const;
  expect(tileStepCost(trader, view.map, at(state, 6, 6), at(state, 7, 6), GAME_CONTENT)).toBe(2);
  expect(tileStepCost(trader, view.map, at(state, 6, 6), at(state, 7, 6), GAME_CONTENT, roads)).toBe(1);
  // Off the road it is the plain cost.
  expect(tileStepCost(trader, view.map, at(state, 6, 6), at(state, 6, 7), GAME_CONTENT, roads)).toBe(2);
  // The trader (4 moves) reaches 3 road tiles further east, against 2 forest tiles without a road.
  expect(reachablePaths(view, 9000)[at(state, 9, 6)]).toBeDefined();
  const bare = forest(28);
  expect(reachablePaths(observe(bare, 0), 9000)[at(bare, 9, 6)]).toBeUndefined();
  // The authority agrees: the move succeeds and costs 3 points.
  const moved = act(state, { type: 'Move', unitId: 9000, to: { q: 9, r: 6 } });
  if (!moved.ok) throw new Error(moved.reason);
  expect(moved.state.units[9000].movesSpent).toBe(3);
});

test('roads upgrade to level 2 in the third era, not the second (river crossing waived); a trade route paves the path between the cities', () => {
  const state = forest(28);
  layRoad(state, 0, [at(state, 6, 6)]);
  expect(state.expansion!.roads!.tiles[at(state, 6, 6)].tier).toBe(1);
  state.players[0].research.unlockedIds = Object.keys(TECHS).slice(0, eraDefinitions('simple-v1')[1].threshold) as never;
  const inSecond = endRound(state);
  expect(inSecond.expansion!.roads!.tiles[at(state, 6, 6)].tier).toBe(1);
  inSecond.players[0].research.unlockedIds = Object.keys(TECHS).slice(0, eraDefinitions('simple-v1')[2].threshold) as never;
  const next = endRound(inSecond);
  expect(next.expansion!.roads!.tiles[at(state, 6, 6)].tier).toBe(2);
  // New roads of a third-era civilization start at level 2.
  layRoad(next, 0, [at(next, 6, 7)]);
  expect(next.expansion!.roads!.tiles[at(next, 6, 7)].tier).toBe(2);
  // The route between (3,3) and a second city at (9,3) paves the land in between, never the city tiles.
  const route = forest(28), second = Object.values(route.cities).find(city => city.ownerId === 1)!;
  second.ownerId = 0; second.position = { q: 9, r: 3 };
  layRouteRoad(route, 0, route.players[0].headquartersCityId, second.id, GAME_CONTENT);
  const paved = Object.keys(route.expansion!.roads!.tiles).map(Number);
  expect(paved.length).toBeGreaterThanOrEqual(5);
  expect(paved).not.toContain(at(route, 3, 3));
  expect(paved).not.toContain(at(route, 9, 3));
  expect(paved.every(index => route.expansion!.roads!.tiles[index].ownerId === 0)).toBe(true);
});

test('fog: another civilization\'s road is seen only in sight and remembered as last seen, never leaked', () => {
  const state = forest(28);
  // Player 1 lays a road far from player 0's sight.
  layRoad(state, 1, [at(state, 18, 12), at(state, 17, 12)]);
  refreshKnowledge(state);
  expect(observe(state, 0).expansion?.roads?.tiles.some(tile => tile.ownerId === 1)).toBe(false);
  expect(observe(state, 1).expansion?.roads?.tiles.filter(tile => tile.ownerId === 1)).toHaveLength(2);
  // A player 0 scout sees it, then leaves: the road stays as remembered, even after player 1's road is torn up.
  state.units[9002] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9002, 0, { q: 17, r: 11 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(state);
  expect(observe(state, 0).expansion?.roads?.tiles.find(tile => tile.tileIndex === at(state, 17, 12))).toMatchObject({ ownerId: 1, tier: 1 });
  state.units[9002].position = { q: 6, r: 8 } as never;
  delete state.expansion!.roads!.tiles[at(state, 17, 12)];
  refreshKnowledge(state);
  expect(observe(state, 0).expansion?.roads?.tiles.find(tile => tile.tileIndex === at(state, 17, 12))).toMatchObject({ ownerId: 1, memory: true });
  // v27 knowledge never carries a road field.
  const v27 = forest(27);
  expect(Object.values(v27.knowledge[0].rememberedTiles).some(tile => 'road' in tile)).toBe(false);
});

test('pillage: a Pokémon at war on an enemy road in enemy territory removes it for gold', () => {
  const state = forest(28);
  state.diplomacy[0].status = 'war';
  const enemyCity = state.cities[state.players[1].headquartersCityId];
  const tile = at(state, 19, 12);
  layRoad(state, 1, [tile]);
  state.units[9001] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9001, 0, { q: 19, r: 12 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(state);
  expect(enemyCity.ownerId).toBe(1);
  const view = observe(state, 0);
  const option = viewPillage(view, 9001);
  expect(option).toMatchObject({ kind: 'road', tileIndex: tile });
  const gold = state.players[0].gold;
  const result = act(state, { type: 'PillageImprovement', unitId: 9001 });
  if (!result.ok) throw new Error(result.reason);
  expect(result.state.expansion!.roads!.tiles[tile]).toBeUndefined();
  expect(result.state.players[0].gold).toBe(gold + 10);
  expect(result.events.some(event => event.payload.type === 'RoadPillaged')).toBe(true);
  // At peace it is refused.
  const peace = forest(28);
  layRoad(peace, 1, [tile]);
  peace.units[9001] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9001, 0, { q: 19, r: 12 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(peace);
  expect(act(peace, { type: 'PillageImprovement', unitId: 9001 }).ok).toBe(false);
});

test('roads replay identically from the command log', () => {
  const setup = duel(28), start = createGame(setup);
  const commands: Command[] = [];
  let state = start;
  const push = (action: Command['action']) => { const command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action }; const result = step(state, command); if (!result.ok) throw new Error(result.reason); commands.push(command); state = result.state; };
  for (let k = 0; k < 6; k++) push({ type: 'EndTurn' });
  const log: CommandLog = { version: 1, ...gameVersions(setup), contentVersion: start.contentVersion, setup: start.setup, commands };
  expect(state.expansion?.roads).toBeDefined();
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(state));
});
