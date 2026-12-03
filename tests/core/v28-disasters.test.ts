import { expect, test } from 'vitest';
import { GAME_CONTENT } from '../../src/content/units.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { createGame } from '../../src/core/game.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { hexToIndex } from '../../src/core/hex.ts';
import { observe, projectEvents, refreshKnowledge } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { tileStepCost } from '../../src/core/movement.ts';
import { workedTileYield } from '../../src/core/city.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { DISASTER_RULES, disasterArea } from '../../src/core/disasters.ts';
import type { DisasterKind } from '../../src/core/disasters.ts';
import { STORM_MOVE_COST, moveTerrain } from '../../src/core/roads.ts';
import { planNext } from '../../src/ai/plan.ts';
import { validateRoomCreateRequest } from '../../src/network/contract.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import type { Command, DisasterFrequency, GameSetup, GameState } from '../../src/core/model.ts';

// docs/design/civ-mechanics-v28.md §1-C: natural disasters (v28 only).
const duel = (gameplayVersion: GameplayVersion, disasters?: DisasterFrequency): GameSetup => ({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion,
  ...(disasters ? { disasters } : {}),
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'oak' }] });
const act = (state: GameState, action: Command['action']) => step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const endRound = (state: GameState) => { let next = state; for (let k = 0; k < next.turnOrder.length; k++) { const result = act(next, { type: 'EndTurn' }); if (!result.ok) throw new Error(result.reason); next = result.state; } return next; };
const at = (state: GameState, q: number, r: number) => hexToIndex({ q, r }, state.map)!;

/** Grassland with a volcano at (10,7) and snow around (16,7); player 0's city at (3,3), player 1's at (20,12); no units. Disasters off. */
function terrain(): GameState {
  const state = createGame(duel(28, 'off'), GAME_CONTENT);
  state.map.tiles.fill('grassland'); state.units = {};
  if (state.map.features) state.map.features = { ...state.map.features, hills: [], rivers: [], peaks: [], deep: [], lakes: [], landmarks: [] };
  state.map.tiles[at(state, 10, 7)] = 'volcano';
  for (const [q, r] of [[16, 7], [17, 7], [16, 8], [15, 8], [17, 6], [16, 6]]) state.map.tiles[at(state, q, r)] = 'snow';
  state.cities[state.players[0].headquartersCityId].position = { q: 3, r: 3 };
  state.cities[state.players[1].headquartersCityId].position = { q: 20, r: 12 };
  refreshKnowledge(state);
  return state;
}
/** Announce a disaster of `kind` at `center` for this round's end. */
function announce(state: GameState, kind: DisasterKind, center: number) {
  const ledger = state.expansion!.disasters!;
  ledger.pending.push({ id: ledger.nextId++, kind, center, tiles: disasterArea(state, kind, center), strikeRound: state.round });
}

test('setup: v27 never carries disasters (and refuses them); v28 defaults to low; the option is validated', () => {
  expect(createGame(duel(27)).setup.disasters).toBeUndefined();
  expect(createGame(duel(27)).expansion?.disasters).toBeUndefined();
  expect(() => createGame(duel(27, 'low'))).toThrow();
  expect(createGame(duel(28)).setup.disasters).toBe('low');
  expect(createGame(duel(28, 'medium')).expansion?.disasters?.frequency).toBe('medium');
  expect(() => createGame({ ...duel(28), disasters: 'often' as never })).toThrow();
  // Rooms: the option passes for v28 only; a v27 room request without it is unchanged.
  expect(validateRoomCreateRequest({ seed: 3, gameplayVersion: 28, disasters: 'medium' })?.disasters).toBe('medium');
  expect(validateRoomCreateRequest({ seed: 3, gameplayVersion: 27, disasters: 'low' })).toBeNull();
  expect(validateRoomCreateRequest({ seed: 3 })).not.toHaveProperty('disasters');
});

test('an eruption damages improvements, hurts units (never below 1 HP) and leaves fertile soil worth +1 food', () => {
  let state = terrain();
  const ring = at(state, 11, 7), bareFood = workedTileYield(state, ring, state.players[0], GAME_CONTENT).food;
  state.expansion!.improvements!.tiles[ring] = { kind: 'berryFarm', builtBy: 0, builtAtRound: 0 };
  state.units[9000] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9000, 0, { q: 11, r: 7 }, GAME_CONTENT, 0, 1);
  state.units[9001] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, 9001, 1, { q: 10, r: 6 }, GAME_CONTENT, 0, 1);
  state.units[9001].hp = 4;
  const hp = state.units[9000].hp;
  announce(state, 'eruption', at(state, 10, 7));
  state = endRound(state);
  expect(state.expansion!.improvements!.tiles[ring]).toMatchObject({ damaged: true });
  expect(state.units[9000].hp).toBe(hp - DISASTER_RULES.eruption.damage);
  expect(state.units[9001].hp).toBe(1);
  expect(state.expansion!.disasters!.soil[ring]).toEqual({ food: 1, source: 'ash' });
  // The damaged farm yields nothing until repaired; the soil adds its food on top of the bare tile.
  expect(workedTileYield(state, ring, state.players[0], GAME_CONTENT).food).toBe(bareFood + 1);
  // Soil stacks to +2 at most.
  announce(state, 'eruption', at(state, 10, 7)); state = endRound(state);
  announce(state, 'eruption', at(state, 10, 7)); state = endRound(state);
  expect(state.expansion!.disasters!.soil[ring].food).toBe(DISASTER_RULES.soilCap);
  expect(state.expansion!.disasters!.struck).toBe(3);
});

test('a blizzard raises the move cost by 1 for 3 rounds and hurts units in it each round end', () => {
  let state = terrain();
  state.units[9000] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9000, 0, { q: 16, r: 7 }, GAME_CONTENT, 0, 1);
  announce(state, 'blizzard', at(state, 16, 7));
  state = endRound(state);
  const storm = state.expansion!.disasters!.storms[0];
  expect(storm).toMatchObject({ kind: 'blizzard', untilRound: state.round - 1 + DISASTER_RULES.storm.rounds });
  expect(STORM_MOVE_COST).toBe(DISASTER_RULES.storm.moveCost);
  const view = observe(state, 0), terrainView = moveTerrain(view)!;
  const unit = { kind: 'pokemon', speciesId: 'bulbasaur' } as const;
  expect(tileStepCost(unit, view.map, at(state, 16, 7), at(state, 17, 7), GAME_CONTENT, terrainView))
    .toBe(tileStepCost(unit, view.map, at(state, 16, 7), at(state, 17, 7), GAME_CONTENT) + 1);
  const hp = state.units[9000].hp;
  state = endRound(state);
  expect(state.units[9000].hp).toBe(hp - DISASTER_RULES.storm.damage);
  state = endRound(endRound(state));
  expect(state.expansion!.disasters!.storms).toEqual([]);
});

test('fog: a far disaster is not in the view nor in the events; a player who sees it gets both', () => {
  let state = terrain();
  // Player 1 has a unit beside the snow; player 0 sees nothing there (its city is at (3,3)).
  state.units[9001] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, 9001, 1, { q: 15, r: 7 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(state);
  announce(state, 'blizzard', at(state, 16, 7));
  state.expansion!.disasters!.pending[0].strikeRound = state.round + 1;
  expect(observe(state, 0).expansion!.disasters!.pending).toEqual([]);
  expect(observe(state, 1).expansion!.disasters!.pending).toHaveLength(1);
  // The strike at the next round end: projected to player 1 only.
  state = endRound(state);
  let before = state, events: { seq: number; index: number; payload: never }[] = [];
  for (let p = 0; p < state.turnOrder.length; p++) {
    const result = act(state, { type: 'EndTurn' });
    if (!result.ok) throw new Error(result.reason);
    if (p === state.turnOrder.length - 1) { before = state; events = result.events as never; }
    state = result.state;
  }
  expect(events.some(event => (event as { payload: { type: string } }).payload.type === 'DisasterStruck')).toBe(true);
  const struck = (playerId: number) => projectEvents(before, state, events, playerId).some(event => event.payload.type === 'DisasterStruck');
  expect(struck(0)).toBe(false);
  expect(struck(1)).toBe(true);
  // The storm is in player 1's view (tiles in sight), not in player 0's.
  expect(observe(state, 0).expansion!.disasters!.storms).toEqual([]);
  expect(observe(state, 1).expansion!.disasters!.storms.length).toBe(1);
});

test('the RNG draws disasters deterministically: medium announces some over a game, off never; replay is identical', () => {
  const run = (frequency: DisasterFrequency) => {
    const setup = duel(28, frequency), start = createGame(setup);
    const commands: Command[] = [];
    let state = start;
    for (let k = 0; k < 120 && !state.outcome; k++) { const command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action: { type: 'EndTurn' as const } }; const result = step(state, command); if (!result.ok) throw new Error(result.reason); commands.push(command); state = result.state; }
    return { setup, start, commands, state };
  };
  const medium = run('medium');
  expect(medium.state.expansion!.disasters!.struck).toBeGreaterThan(0);
  expect(run('off').state.expansion!.disasters!.struck).toBe(0);
  const log: CommandLog = { version: 1, ...gameVersions(medium.setup), contentVersion: medium.start.contentVersion, setup: medium.start.setup, commands: medium.commands };
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(medium.state));
});

test('AI: a unit standing in an announced disaster area moves out of it', () => {
  const state = terrain();
  state.units[9000] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9000, 0, { q: 11, r: 7 }, GAME_CONTENT, 0, 1);
  state.setup.players[0] = { id: 0, controller: 'ai', personality: 'conservative', leaderId: 'oak' };
  announce(state, 'eruption', at(state, 10, 7));
  state.expansion!.disasters!.pending[0].strikeRound = state.round + 1;
  refreshKnowledge(state);
  // The AI first does its paperwork (charters, research…); follow it until it orders the unit or ends the turn.
  let current = state, command: Command | undefined;
  for (let k = 0; k < 30; k++) {
    command = planNext(observe(current, 0), { ...RULE_QUERIES, content: GAME_CONTENT }, []);
    if (command.action.type === 'EndTurn' || ('unitId' in command.action && command.action.unitId === 9000)) break;
    const result = step(current, command);
    if (!result.ok) throw new Error(result.reason);
    current = result.state;
  }
  expect(command?.action.type).toBe('Move');
  if (command?.action.type !== 'Move') return;
  expect(state.expansion!.disasters!.pending[0].tiles).not.toContain(hexToIndex(command.action.to, state.map));
});
