import { expect, test } from 'vitest';
import { GameSession, replay } from '../../src/app/session.ts';
import { deserializeSave } from '../../src/app/save.ts';
import { cityBannerName, cityName } from '../../src/browser/city-names.ts';
import { toastFor } from '../../src/browser/notifications.ts';
import { applyEconomyAction } from '../../src/core/economy-commands.ts';
import { createGame } from '../../src/core/game.ts';
import type { GameState } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { observe, projectEvents, refreshKnowledge } from '../../src/core/vision.ts';

function settle(game: GameState, actor: number, q: number, r: number) {
  const unitId = game.nextEntityId++;
  game.units[unitId] = createMapUnit({ kind: 'logistics', role: 'settler' }, unitId, actor, { q, r });
  const id = game.nextEntityId;
  applyEconomyAction(game, actor, { type: 'FoundCity', unitId });
  return game.cities[id];
}

test.each([
  { visible: true, hasWonder: false, cost: 110 },
  { visible: false, hasWonder: false, cost: 110 },
  // Owning a completed wonder raises the next one's price by 15% (rounded down).
  { visible: true, hasWonder: true, cost: 126 },
])('PT-01: T41 siege, T42 capture (visible: $visible, existing wonder: $hasWonder)', ({ visible, hasWonder, cost }) => {
  const game = createGame({ seed: 12345, width: 40, height: 26, multiplayer: true, players: [
    { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
    { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'steven' },
  ] });
  game.round = 41;
  game.map.tiles.fill('grassland');
  delete game.map.features;
  game.units = {};
  game.cities[game.players[0].headquartersCityId].position = { q: 22, r: 6 };
  game.cities[game.players[1].headquartersCityId].position = { q: 31, r: 1 };
  const west = settle(game, 0, 16, 6), rival = settle(game, 1, 29, 11);
  const east = settle(game, 0, 31, 6), southwest = settle(game, 0, 12, 13);
  east.population = 5;
  east.hp = 6;
  east.queue = [{ id: game.nextEntityId++, item: { kind: 'legend', defId: 'zapdos' }, progress: 74 },
    { id: game.nextEntityId++, item: { kind: 'building', defId: 'pasture' }, progress: 0 }];
  if (hasWonder) game.expansion!.legends!.wonders.mew = { cityId: east.id, builderId: 0, round: 38 };
  game.diplomacy[0].status = 'war';
  const unitId = game.nextEntityId++;
  game.units[unitId] = createMapUnit({ kind: 'pokemon', speciesId: 'golem' }, unitId, 1, { q: 32, r: 6 }, undefined, 0, 1);
  if (visible) {
    const guard = game.nextEntityId++;
    game.units[guard] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, guard, 0, east.position);
  }
  refreshKnowledge(game);
  const before = observe(game, 0);
  expect([west, east, southwest].map(city => cityName(before, city.id))).toEqual(['青禾里', '白桦驿', '晨露坡']);
  expect(before.expansion!.legends!.building).toContainEqual({ legendId: 'zapdos', cityId: east.id, progress: 74, cost });
  game.activePlayerId = 1;
  game.round = 42;
  const result = step(game, { actorId: 1, expectedSeq: game.commandSeq, action: { type: 'Attack', unitId, target: { kind: 'city', id: east.id } } });
  if (!result.ok) throw new Error(result.reason);
  const after = observe(result.state, 0), victor = observe(result.state, 1);
  const battle = projectEvents(game, result.state, result.events, 0).find(event => event.payload.type === 'BattleResolved')!;
  expect(battle.payload).toMatchObject({ capturedCity: true, capturedBy: 1 });
  expect(after.cities.some(city => city.id === east.id)).toBe(visible);
  expect(toastFor(battle.payload, after, { ownCityIds: new Set(before.economy.cities.map(city => city.id)) }))
    .toMatchObject({ title: '白桦驿被攻占！', detail: '大吾的丰缘联盟夺走了这座城市。' });
  expect(cityBannerName(after, southwest.id, 0)).toBe('晨露坡');
  expect(cityName(after, west.id)).toBe('青禾里');
  expect(cityName(victor, rival.id)).toBe('星砾镇');
  expect(cityName(victor, east.id)).toBe('白桦驿');
  expect(result.state.cities[east.id]).toMatchObject({ ownerId: 1, name: '白桦驿', capturedAtRound: 42, queue: [east.queue[1]] });
  for (const view of [after, victor]) {
    expect(view.expansion!.legends!.building).toEqual([]);
    expect(view.expansion!.legends!.wonders).toEqual(hasWonder ? [
      { legendId: 'mew', ownerId: 1, round: 38, ...(view === victor ? { cityId: east.id } : {}) },
    ] : []);
  }
  expect(settle(result.state, 0, 7, 15).name).toBe('野望台');
  expect(settle(result.state, 1, 5, 5).name).toBe('秘石谷');
  expect(cityName(observe(result.state, 0), southwest.id)).toBe('晨露坡');
});

test('old v30 save keeps historical damage, verifies names, and uses the fix after a replay fork', () => {
  const session = new GameSession({ seed: 19, width: 24, height: 16, multiplayer: true, players: [
    { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
    { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'misty' },
  ] });
  const attack = { type: 'Attack', unitId: 5, target: { kind: 'unit', id: 11 } } as const;
  expect(session.issue(attack).ok).toBe(true);
  expect(session.getState().units[11].hp).toBe(83);
  // eadfb1b, same seed and command: the wild Squirtle took 14 and cities had no names.
  const old = JSON.parse(session.save());
  for (const city of Object.values(old.state.cities) as { name?: string }[]) delete city.name;
  old.state.units[11].hp = 86;
  session.load(JSON.stringify(old));
  expect(session.getState().cities[1].name).toBe('初叶镇');
  expect(replay(session.exportLog())).toEqual(session.getState());
  expect(deserializeSave(session.save()).state.units[11].hp).toBe(86);
  const altered = JSON.parse(session.save());
  altered.state.cities[1].name = '秘石谷';
  expect(() => deserializeSave(JSON.stringify(altered))).toThrow('权威重放不匹配');
  session.replayTo(0);
  session.resumeFromReplay();
  expect(session.issue(attack).ok).toBe(true);
  expect(deserializeSave(session.save()).state.units[11].hp).toBe(83);
});
