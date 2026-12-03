import { expect, test } from 'vitest';
import { GAME_CONTENT } from '../../src/content/units.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { replay } from '../../src/app/session.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { createGame } from '../../src/core/game.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { observe, refreshKnowledge } from '../../src/core/vision.ts';
import { step } from '../../src/core/step.ts';
import { previewAttack } from '../../src/core/preview.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { fortifyPercent } from '../../src/core/stances.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';

// docs/design/civ-mechanics-v28.md §1-A: fortify / alert / sleep (v28 only).
const duel = (gameplayVersion: GameplayVersion): GameSetup => ({ seed: 12345, width: 24, height: 16, expansionVersion: 1, multiplayer: true, eraProgression: 'simple-v1', gameplayVersion,
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'oak' }] });
const act = (state: GameState, action: Command['action']) => step(state, { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action });
const endRound = (state: GameState) => { let next = state; for (let k = 0; k < next.turnOrder.length; k++) { const result = act(next, { type: 'EndTurn' }); if (!result.ok) throw new Error(result.reason); next = result.state; } return next; };
/** Player 0's Pokémon 9000 and player 1's Pokémon 9001 two tiles apart on open grassland, at peace unless `war`. */
function arena(version: GameplayVersion, war = true): GameState {
  const state = createGame(duel(version), GAME_CONTENT);
  state.map.tiles.fill('grassland'); state.units = {};
  if (war) state.diplomacy[0].status = 'war';
  state.cities[state.players[0].headquartersCityId].position = { q: 3, r: 3 };
  state.cities[state.players[1].headquartersCityId].position = { q: 20, r: 12 };
  state.units[9000] = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 9000, 0, { q: 9, r: 6 }, GAME_CONTENT, 0, 1);
  state.units[9001] = createMapUnit({ kind: 'pokemon', speciesId: 'charmander' }, 9001, 1, { q: 11, r: 6 }, GAME_CONTENT, 0, 1);
  refreshKnowledge(state);
  return state;
}

test('v27 refuses SetStance and its games never carry a stance; v28 accepts it and the stance ends the unit\'s turn', () => {
  const v27 = arena(27);
  expect(act(v27, { type: 'SetStance', unitId: 9000, stance: 'fortify' })).toEqual({ ok: false, reason: 'invalid-command' });
  const v28 = arena(28), result = act(v28, { type: 'SetStance', unitId: 9000, stance: 'fortify' });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.state.units[9000]).toMatchObject({ stance: 'fortify', actionLeft: 0 });
  // Not another player's unit, not twice, logistics cannot dig in.
  expect(act(v28, { type: 'SetStance', unitId: 9001, stance: 'fortify' }).ok).toBe(false);
  expect(act(result.state, { type: 'SetStance', unitId: 9000, stance: 'fortify' }).ok).toBe(false);
  expect(createGame(duel(28)).setup.gameplayVersion).toBe(28);
  expect(createGame(duel(27)).setup.gameplayVersion).toBe(27);
});

test('fortify: +15% after one round, +30% from the second, in the attacker\'s preview too; moving clears it', () => {
  let state = arena(28);
  const fortified = act(state, { type: 'SetStance', unitId: 9000, stance: 'fortify' });
  if (!fortified.ok) throw new Error(fortified.reason);
  state = fortified.state;
  // The same round: not dug in yet.
  expect(fortifyPercent(state.units[9000] as never)).toBe(0);
  state = endRound(state);
  expect(state.units[9000]).toMatchObject({ stance: 'fortify', fortifiedRounds: 1 });
  expect(fortifyPercent(state.units[9000] as never)).toBe(15);
  state = endRound(state);
  expect(fortifyPercent(state.units[9000] as never)).toBe(30);
  // Player 1's preview of an attack on the fortified unit names the term; the unfortified baseline does not.
  const attackerView = (s: GameState) => observe({ ...s, activePlayerId: 1 }, 1);
  // In range: the attacker steps next to it first (the fortified unit's stance is untouched by the enemy's move).
  const near = (s: GameState) => { const copy = structuredClone(s); (copy.units[9001] as { position: { q: number; r: number } }).position = { q: 10, r: 6 }; refreshKnowledge(copy); return copy; };
  const preview = previewAttack(attackerView(near(state)), 9001, { kind: 'unit', id: 9000 });
  const base = previewAttack(attackerView(near(arena(28))), 9001, { kind: 'unit', id: 9000 });
  if (!preview.ok || !base.ok) throw new Error('preview unavailable');
  expect(preview.strength.factors.some(factor => factor.label === '驻守' && factor.side === 'defense' && factor.value > 0)).toBe(true);
  expect(base.strength.factors.some(factor => factor.label === '驻守')).toBe(false);
  expect(preview.damage.max).toBeLessThan(base.damage.max);
  // Any order clears the stance.
  const moved = act(state, { type: 'Move', unitId: 9000, to: { q: 8, r: 6 } });
  if (!moved.ok) throw new Error(moved.reason);
  expect(moved.state.units[9000].stance).toBeUndefined();
  expect(moved.state.units[9000].fortifiedRounds).toBeUndefined();
});

test('alert wakes when a unit of a civilization at war comes into sight; sleep stays until woken', () => {
  let state = arena(28, true);
  // Move the enemy out of sight first.
  (state.units[9001] as { position: { q: number; r: number } }).position = { q: 20, r: 6 };
  refreshKnowledge(state);
  const alert = act(state, { type: 'SetStance', unitId: 9000, stance: 'alert' });
  if (!alert.ok) throw new Error(alert.reason);
  state = endRound(alert.state);
  expect(state.units[9000].stance).toBe('alert');
  (state.units[9001] as { position: { q: number; r: number } }).position = { q: 11, r: 6 };
  state = endRound(state);
  expect(state.units[9000].stance).toBeUndefined();
  // At peace, a neighbour's unit next door does not wake an alert unit.
  let peace = arena(28, false);
  const peaceAlert = act(peace, { type: 'SetStance', unitId: 9000, stance: 'alert' });
  if (!peaceAlert.ok) throw new Error(peaceAlert.reason);
  peace = endRound(peaceAlert.state);
  expect(peace.units[9000].stance).toBe('alert');
  // Sleep stays through rounds with an enemy next to it; "none" wakes it.
  let sleep = arena(28, true);
  const slept = act(sleep, { type: 'SetStance', unitId: 9000, stance: 'sleep' });
  if (!slept.ok) throw new Error(slept.reason);
  sleep = endRound(endRound(slept.state));
  expect(sleep.units[9000].stance).toBe('sleep');
  const woken = act(sleep, { type: 'SetStance', unitId: 9000, stance: 'none' });
  expect(woken.ok && woken.state.units[9000].stance).toBeUndefined();
});

test('stances replay identically from the command log', () => {
  const setup = duel(28), start = createGame(setup);
  const unitId = Object.values(start.units).find(unit => unit.ownerId === 0 && unit.kind === 'pokemon')!.id;
  const commands: Command[] = [];
  let state = start;
  const push = (action: Command['action']) => { const command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action }; const result = step(state, command); if (!result.ok) throw new Error(result.reason); commands.push(command); state = result.state; };
  push({ type: 'SetStance', unitId, stance: 'fortify' });
  push({ type: 'EndTurn' }); push({ type: 'EndTurn' }); push({ type: 'EndTurn' }); push({ type: 'EndTurn' });
  expect(state.units[unitId]).toMatchObject({ stance: 'fortify', fortifiedRounds: 2 });
  const log: CommandLog = { version: 1, ...gameVersions(setup), contentVersion: start.contentVersion, setup: start.setup, commands };
  expect(canonicalSerialize(replay(log))).toBe(canonicalSerialize(state));
});
