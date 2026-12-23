import { describe, expect, test } from 'vitest';
import { parseAuditAction } from '../../src/audit/commands.ts';
import { planFaithAction } from '../../src/ai/faith-plan.ts';
import { faithWarningToasts, toastFor, toastResolved } from '../../src/browser/notifications.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { FAITH_RULES } from '../../src/content/faith-legends.ts';
import type { TenetId } from '../../src/content/faith-legends.ts';
import { FAITH_V30_TUNING } from '../../src/content/pace-v30.ts';
import { contentFor } from '../../src/content/units.ts';
import { createCity } from '../../src/core/city.ts';
import { planCivilizationAction, validateCivilizationAction } from '../../src/core/civilization-systems.ts';
import { relationFor } from '../../src/core/diplomacy.ts';
import {
  cityFaith,
  isTargetAdverseToSpread,
  offeringCap,
  resolveFaithRound,
  spreadCost,
  validateFaithAction,
} from '../../src/core/faith-legends.ts';
import { createGame } from '../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import type { Command, GameSetup, GameState } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe, projectEvents, refreshKnowledge, visibleTiles } from '../../src/core/vision.ts';

function makeSetup(gameplayVersion: GameplayVersion, players = 3): GameSetup {
  const starters = ['bulbasaur', 'charmander', 'squirtle'] as const;
  const leaders = ['oak', 'lance', 'brock'] as const;
  return {
    seed: 2027,
    width: 24,
    height: 16,
    expansionVersion: 1,
    multiplayer: true,
    eraProgression: 'simple-v1',
    gameplayVersion,
    players: Array.from({ length: players }, (_, id) => ({
      id,
      controller: 'human' as const,
      starterId: starters[id % starters.length],
      leaderId: leaders[id % leaders.length],
    })),
  };
}

function submit(state: GameState, actorId: number, action: Command['action']) {
  const content = contentFor(state.setup);
  return step(state, { actorId, expectedSeq: state.commandSeq, action }, content);
}

function advanceRound(state: GameState): GameState {
  let current = state;
  const startRound = current.round;
  while (current.round === startRound && !current.outcome) {
    const res = submit(current, current.activePlayerId, { type: 'EndTurn' });
    if (!res.ok) throw new Error(`EndTurn failed: ${res.reason}`);
    current = res.state;
  }
  return current;
}

function foundFaithState(
  gameplayVersion: GameplayVersion,
  tenets: [TenetId, TenetId] = ['missionaries', 'shrineGold'],
  players = 3,
): GameState {
  const state = createGame(makeSetup(gameplayVersion, players));
  const civ = state.expansion!.civilization.players[0];
  civ.lifetimeOfferings = FAITH_RULES.foundLifetime;
  civ.offeringPoints = FAITH_RULES.foundCost + 35;
  const res = submit(state, 0, { type: 'FoundFaith', legend: 'lugia', tenets });
  if (!res.ok) throw new Error(`FoundFaith failed: ${res.reason}`);
  return res.state;
}

function findTileAtDistance(state: GameState, origin: { q: number; r: number }, minDist: number, maxDist: number) {
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean') continue;
    const pos = indexToHex(i, state.map);
    const d = hexDistance(origin, pos, state.map);
    if (d >= minDist && d <= maxDist) return pos;
  }
  throw new Error(`No tile found in [${minDist}, ${maxDist}]`);
}

function placeScoutNear(state: GameState, ownerId: number, position: { q: number; r: number }, unitId: number) {
  const spot = neighbors(position, state.map).find(pos => {
    const idx = hexToIndex(pos, state.map);
    return idx !== null && state.map.tiles[idx] !== 'ocean';
  }) ?? position;
  state.units[unitId] = {
    id: unitId,
    kind: 'pokemon',
    speciesId: 'pikachu',
    ownerId,
    location: 'map',
    position: { ...spot },
    hp: 20,
    xp: 0,
    actionLeft: 1,
    enraged: false,
    wildHome: null,
  };
}

function placeKnownEnemyCity(
  state: GameState,
  cityId: number,
  ownerId: number,
  position: { q: number; r: number },
  markKnownFor?: number,
  scoutUnitId?: number,
) {
  state.cities[cityId] = createCity(cityId, ownerId, position, false);
  if (markKnownFor !== undefined) {
    state.knowledge[markKnownFor].lastKnownCities[cityId] = {
      ownerId,
      position: { ...position },
      lastSeenRound: state.round,
      headquartersOf: null,
    };
    if (scoutUnitId !== undefined) placeScoutNear(state, markKnownFor, position, scoutUnitId);
  }
}

describe('W2: v30 faith anti-rush rules (F1–F8, AI legality, view/notifications)', () => {
  test('F1: newly founded unconverted city cannot serve as spread source; newly converted city must wait 1 round', () => {
    let state = foundFaithState(30);
    const content = contentFor(state.setup);
    const hq = state.cities[state.players[0].headquartersCityId];
    // On the founding round itself, even HQ just converted this round -> spread-source.
    const nearHq = findTileAtDistance(state, hq.position, 2, 4);
    placeKnownEnemyCity(state, 901, 1, nearHq, 0, 9901);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 901 }, content)).toBe('spread-source');

    // Next round: HQ has been converted for 1 round -> allowed.
    state = advanceRound(state);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 901 }, content)).toBeNull();

    // Far away (> 8 tiles from HQ): found a brand new unconverted city #902 near enemy city #903.
    const farOwn = findTileAtDistance(state, hq.position, 10, 12);
    state.cities[902] = createCity(902, 0, farOwn, false);
    const nearFar = findTileAtDistance(state, farOwn, 2, 4);
    expect(hexDistance(hq.position, nearFar, state.map)).toBeGreaterThan(FAITH_RULES.spreadRange);
    placeKnownEnemyCity(state, 903, 1, nearFar, 0, 9903);
    // #902 is within 8 tiles of #903, but #902 is unconverted -> spread-source.
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 903 }, content)).toBe('spread-source');

    // Convert #902 on this round via SpreadFaith / threshold: still cannot spread on the same round!
    state.expansion!.faith!.pressure[902] = { 0: FAITH_RULES.convertAt };
    state.expansion!.faith!.cityFaith[902] = 0;
    state.expansion!.faith!.convertedAtRound![902] = state.round;
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 903 }, content)).toBe('spread-source');

    // Advance 1 round -> #902 has now been converted for 1 round -> allowed!
    state = advanceRound(state);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 903 }, content)).toBeNull();
    const res = submit(state, 0, { type: 'SpreadFaith', cityId: 903 });
    expect(res.ok).toBe(true);
  });

  test('F2: at most 1 active spread per target city per round; 0-pressure city cannot convert in 1 round', () => {
    let state = foundFaithState(30, ['missionaries', 'shrineGold']);
    state = advanceRound(state);
    const content = contentFor(state.setup);
    const hq = state.cities[state.players[0].headquartersCityId];
    const targetPos = findTileAtDistance(state, hq.position, 3, 6);
    placeKnownEnemyCity(state, 910, 1, targetPos, 0, 9910);
    state.expansion!.civilization.players[0].offeringPoints = 60;

    // First spread succeeds: +50 pressure (< 100 -> not converted in 1 round).
    const first = submit(state, 0, { type: 'SpreadFaith', cityId: 910 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    state = first.state;
    expect(state.expansion!.faith!.pressure[910][0]).toBe(50);
    expect(cityFaith(state, 910)).toBeNull();

    // Second spread on the same city in the same round is rejected with spread-repeat.
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 910 }, content)).toBe('spread-repeat');
    expect(submit(state, 0, { type: 'SpreadFaith', cityId: 910 }).ok).toBe(false);

    // Another target city in the same round is still allowed.
    const otherPos = findTileAtDistance(state, hq.position, 2, 7);
    placeKnownEnemyCity(state, 911, 1, otherPos, 0, 9911);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 911 }, content)).toBeNull();

    // Next round resets per-round spread count: second spread converts city #910 (50 -> 100).
    state = advanceRound(state);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 910 }, content)).toBeNull();
    const second = submit(state, 0, { type: 'SpreadFaith', cityId: 910 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(cityFaith(second.state, 910)).toBe(0);
    expect(second.events.map(e => e.payload)).toContainEqual(expect.objectContaining({ type: 'CityConverted', cityId: 910, playerId: 0 }));

    // Without missionaries tenet (+40/round), takes 3 rounds from 0 pressure (outside passive range 4).
    let slow = foundFaithState(30, ['shrineGold', 'harmony']);
    slow = advanceRound(slow);
    const slowHq = slow.cities[slow.players[0].headquartersCityId];
    const farTarget = findTileAtDistance(slow, slowHq.position, 5, 7);
    placeKnownEnemyCity(slow, 912, 1, farTarget, 0, 9912);
    slow.expansion!.civilization.players[0].offeringPoints = 60;
    const r1 = submit(slow, 0, { type: 'SpreadFaith', cityId: 912 });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(cityFaith(r1.state, 912)).toBeNull();
    slow = advanceRound(r1.state);
    const r2 = submit(slow, 0, { type: 'SpreadFaith', cityId: 912 });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.state.expansion!.faith!.pressure[912][0]).toBe(80);
    expect(cityFaith(r2.state, 912)).toBeNull();
    slow = advanceRound(r2.state);
    const r3 = submit(slow, 0, { type: 'SpreadFaith', cityId: 912 });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(cityFaith(r3.state, 912)).toBe(0);
  });

  test('F3: offering cap 60 + 20 * sanctuaries clamps MakeOffering at 57->60, rejects at 60, and clamps pilgrims', () => {
    const state = foundFaithState(30, ['pilgrims', 'shrineGold']);
    const content = contentFor(state.setup);
    const civContent = { ...CIVILIZATION_CONTENT, world: content };
    const hqId = state.players[0].headquartersCityId;
    // Give city a gym so MakeOffering is permitted without owning a sanctuary yet (cap = 60).
    state.expansion!.essences!.gyms[hqId] = 'blaze';
    state.cities[hqId].food = 50;
    expect(offeringCap(state, 0)).toBe(60);

    // At 57 points: allowed, result clamped to 60 (not stuck at 57).
    state.expansion!.civilization.players[0].offeringPoints = 57;
    expect(validateCivilizationAction(state, 0, { type: 'MakeOffering', cityId: hqId, resource: 'food' }, civContent)).toBeNull();
    const res = submit(state, 0, { type: 'MakeOffering', cityId: hqId, resource: 'food' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state.expansion!.civilization.players[0].offeringPoints).toBe(60);

    // At 60 points: rejected with offering-cap on another city (or next round).
    const next = advanceRound(res.state);
    next.cities[hqId].food = 50;
    expect(validateCivilizationAction(next, 0, { type: 'MakeOffering', cityId: hqId, resource: 'food' }, civContent)).toBe('offering-cap');
    expect(submit(next, 0, { type: 'MakeOffering', cityId: hqId, resource: 'food' }).ok).toBe(false);

    // Pilgrims tenet round income is also clamped to cap (60).
    const foreignHq = next.players[1].headquartersCityId;
    next.expansion!.faith!.cityFaith[foreignHq] = 0;
    next.expansion!.civilization.players[0].offeringPoints = 59;
    resolveFaithRound(next, content);
    expect(next.expansion!.civilization.players[0].offeringPoints).toBe(60);
    resolveFaithRound(next, content);
    expect(next.expansion!.civilization.players[0].offeringPoints).toBe(60);

    // Owning 1 sanctuary raises cap from 60 to 80.
    next.expansion!.civilization.sanctuaries[0].ownerId = 0;
    expect(offeringCap(next, 0)).toBe(80);
    expect(validateCivilizationAction(next, 0, { type: 'MakeOffering', cityId: hqId, resource: 'food' }, civContent)).toBeNull();
  });

  test('F4: PurifyCity costs 40 gold, reduces foreign pressure by 35, enforces 3-round cooldown, detaches below 50 and emits CityPurified', () => {
    expect(parseAuditAction({ type: 'PurifyCity', cityId: 1 })).toEqual({ type: 'PurifyCity', cityId: 1 });
    let state = foundFaithState(30);
    const content = contentFor(state.setup);
    const targetHq = state.players[1].headquartersCityId;

    // Seed foreign pressure from player 0 (converted at 100) + another foreign faith 2 (20) + player 1 own pressure (40).
    state.expansion!.faith!.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    state.expansion!.faith!.pressure[targetHq] = { 0: 100, 2: 20, 1: 40 };
    state.expansion!.faith!.cityFaith[targetHq] = 0;
    state.expansion!.faith!.convertedAtRound![targetHq] = 1;
    state.players[1].gold = 100;
    state.activePlayerId = 1;

    // First purify: gold 100 -> 60; pressure[0] 100 -> 65 (>= 50 -> stays converted); pressure[2] 20 -> 0; own pressure[1] stays 40.
    const first = submit(state, 1, { type: 'PurifyCity', cityId: targetHq });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    state = first.state;
    expect(state.players[1].gold).toBe(60);
    expect(state.expansion!.faith!.pressure[targetHq][0]).toBe(65);
    expect(state.expansion!.faith!.pressure[targetHq][2]).toBeUndefined();
    expect(state.expansion!.faith!.pressure[targetHq][1]).toBe(40);
    expect(cityFaith(state, targetHq)).toBe(0);
    expect(first.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
      type: 'CityPurified', playerId: 1, cityId: targetHq, detached: false, public: true,
    }));

    // Same round and next 2 rounds: blocked by 3-round cooldown.
    expect(validateFaithAction(state, 1, { type: 'PurifyCity', cityId: targetHq }, content)).toBe('purify-cooldown');
    state = advanceRound(state); // round 2 (< 1 + 3)
    expect(validateFaithAction(state, 1, { type: 'PurifyCity', cityId: targetHq }, content)).toBe('purify-cooldown');
    state = advanceRound(state); // round 3 (< 1 + 3)
    expect(validateFaithAction(state, 1, { type: 'PurifyCity', cityId: targetHq }, content)).toBe('purify-cooldown');
    state = advanceRound(state); // round 4 (=== 1 + 3) -> ready!
    expect(validateFaithAction(state, 1, { type: 'PurifyCity', cityId: targetHq }, content)).toBeNull();

    // Second purify: pressure[0] 65 -> 30 (< 50 -> detaches from faith 0 and emits public CityPurified with detached: true).
    state.activePlayerId = 1;
    const second = submit(state, 1, { type: 'PurifyCity', cityId: targetHq });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.state.players[1].gold).toBe(20);
    expect(second.state.expansion!.faith!.pressure[targetHq][0]).toBe(30);
    expect(cityFaith(second.state, targetHq)).toBeNull();
    expect(second.state.expansion!.faith!.convertedAtRound![targetHq]).toBeUndefined();
    expect(second.events.map(e => e.payload)).toContainEqual({
      type: 'CityPurified', playerId: 1, cityId: targetHq, detached: true, previousLegend: 'lugia', public: true,
    });

    // Insufficient gold rejected.
    const broke = advanceRound(advanceRound(advanceRound(second.state)));
    broke.players[1].gold = FAITH_V30_TUNING.purifyGoldCost - 1;
    expect(validateFaithAction(broke, 1, { type: 'PurifyCity', cityId: targetHq }, content)).toBe('purify-gold');
  });

  test('F5: war target increases SpreadFaith cost by +50% rounded up (20->30, 15->23) via adverse-state hook', () => {
    for (const [tenets, peaceCost, warCost] of [
      [['shrineGold', 'harmony'] as [TenetId, TenetId], 20, 30],
      [['missionaries', 'shrineGold'] as [TenetId, TenetId], 15, 23],
    ] as const) {
      let state = foundFaithState(30, tenets);
      state = advanceRound(state);
      const content = contentFor(state.setup);
      const hq = state.cities[state.players[0].headquartersCityId];
      const enemyPos = findTileAtDistance(state, hq.position, 2, 5);
      placeKnownEnemyCity(state, 920, 1, enemyPos, 0, 9920);

      // Peace: base cost.
      expect(isTargetAdverseToSpread(state, 0, 1)).toBe(false);
      expect(spreadCost(state, 0, 920)).toBe(peaceCost);

      // War: +50% rounded up (20->30, 15->23).
      relationFor(state.diplomacy, 0, 1)!.status = 'war';
      expect(isTargetAdverseToSpread(state, 0, 1)).toBe(true);
      expect(spreadCost(state, 0, 920)).toBe(warCost);

      state.expansion!.civilization.players[0].offeringPoints = warCost - 1;
      expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 920 }, content)).toBe('faith-offering');

      state.expansion!.civilization.players[0].offeringPoints = warCost;
      expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 920 }, content)).toBeNull();
      const res = submit(state, 0, { type: 'SpreadFaith', cityId: 920 });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.state.expansion!.civilization.players[0].offeringPoints).toBe(0);
    }
  });

  test('F8 (1-A): SpreadFaith requires target to be currently visible, rejects fogged lastKnownCities, runs before range/neutral, hides nonexistent IDs', () => {
    let state = foundFaithState(30);
    state = advanceRound(state);
    const content = contentFor(state.setup);
    const hq = state.cities[state.players[0].headquartersCityId];
    const visible = visibleTiles(state, 0, content);

    // Find a tile within 8 tiles of HQ that is NOT currently visible.
    let fogIn8Pos: { q: number; r: number } | null = null;
    let fogOut8Pos: { q: number; r: number } | null = null;
    for (let i = 0; i < state.map.tiles.length; i++) {
      if (state.map.tiles[i] === 'ocean' || visible.has(i)) continue;
      const pos = indexToHex(i, state.map);
      const d = hexDistance(hq.position, pos, state.map);
      if (d >= 4 && d <= 8 && !fogIn8Pos) fogIn8Pos = pos;
      if (d >= 10 && !fogOut8Pos) fogOut8Pos = pos;
    }
    expect(fogIn8Pos).not.toBeNull();
    expect(fogOut8Pos).not.toBeNull();

    // 1. Unseen city within 8 tiles (even if tile was explored earlier!) -> spread-unseen.
    const fogIn8Idx = hexToIndex(fogIn8Pos!, state.map)!;
    state.knowledge[0].exploredTileIds = [...new Set([...state.knowledge[0].exploredTileIds, fogIn8Idx])].sort((a, b) => a - b);
    placeKnownEnemyCity(state, 930, 1, fogIn8Pos!); // intentionally NOT in lastKnownCities
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 930 }, content)).toBe('spread-unseen');

    // 2. Nonexistent city ID -> same spread-unseen (no existence oracle).
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 99999 }, content)).toBe('spread-unseen');

    // 3. Unseen AND out of 8-tile range -> spread-unseen (proves F8 runs before spread-range!).
    placeKnownEnemyCity(state, 931, 1, fogOut8Pos!);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 931 }, content)).toBe('spread-unseen');

    // 4. Previously seen (in lastKnownCities) while currently in fog -> rejected with spread-unseen (1-A: scout before spreading).
    state.knowledge[0].lastKnownCities[930] = { ownerId: 1, position: { ...fogIn8Pos! }, lastSeenRound: state.round - 1, headquartersOf: null };
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 930 }, content)).toBe('spread-unseen');

    // 4b. Regaining vision over #930 with a scout -> immediately allowed!
    placeScoutNear(state, 0, fogIn8Pos!, 9930);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 930 }, content)).toBeNull();

    // 5. Currently visible city -> allowed!
    const visPos = findTileAtDistance(state, hq.position, 2, 2);
    expect(visible.has(hexToIndex(visPos, state.map)!)).toBe(true);
    placeKnownEnemyCity(state, 932, 1, visPos);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 932 }, content)).toBeNull();

    // 6. Visible neutral city -> spread-unavailable (passes F8, rejected as neutral before war check).
    const neutralPos = findTileAtDistance(state, hq.position, 1, 2);
    state.cities[933] = { ...createCity(933, 1, neutralPos, false), ownerId: null };
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 933 }, content)).toBe('spread-unavailable');
  });

  test('v30 preserves v29 rule: eliminated rival former capital must convert for faith victory', () => {
    const state = foundFaithState(30);
    const content = contentFor(state.setup);
    const hq = state.cities[state.players[0].headquartersCityId];
    const faith = state.expansion!.faith!;
    for (let i = 0; i < 6; i++) {
      state.cities[940 + i] = createCity(940 + i, i < 5 ? 0 : 1, { q: hq.position.q + 2 + i, r: hq.position.r + 3 }, false);
      faith.cityFaith[940 + i] = 0;
    }
    const fallen = state.players[2];
    state.cities[fallen.headquartersCityId].ownerId = 0;
    eliminateCivilization(state, 2, content);
    delete faith.cityFaith[fallen.headquartersCityId];

    resolveFaithRound(state, content);
    expect(state.outcome).toBeNull();
    expect(observe(state, 0, content).expansion!.faith!.victory).toMatchObject({ won: false, blocked: true });

    faith.cityFaith[fallen.headquartersCityId] = 0;
    resolveFaithRound(state, content);
    expect(state.outcome).toMatchObject({ kind: 'faith', winners: [0] });
  });

  test('v29 preserves legacy behavior for the exact same commands', () => {
    const state = foundFaithState(29, ['missionaries', 'shrineGold']);
    const content = contentFor(state.setup);
    const civContent = { ...CIVILIZATION_CONTENT, world: content };
    const hq = state.cities[state.players[0].headquartersCityId];
    const visible = visibleTiles(state, 0, content);

    // Unseen enemy city within 8 tiles on the founding round itself + war active:
    let fogIn8Pos: { q: number; r: number } | null = null;
    for (let i = 0; i < state.map.tiles.length; i++) {
      if (state.map.tiles[i] === 'ocean' || visible.has(i)) continue;
      const pos = indexToHex(i, state.map);
      const d = hexDistance(hq.position, pos, state.map);
      if (d >= 4 && d <= 8) { fogIn8Pos = pos; break; }
    }
    expect(fogIn8Pos).not.toBeNull();
    placeKnownEnemyCity(state, 950, 1, fogIn8Pos!);
    relationFor(state.diplomacy, 0, 1)!.status = 'war';
    state.expansion!.civilization.players[0].offeringPoints = 70;

    // v29: no offering cap, no F8 unseen check, no F1 source wait, no F2 repeat limit, no F5 war surcharge, no PurifyCity.
    state.expansion!.essences!.gyms[hq.id] = 'blaze';
    state.cities[hq.id].food = 50;
    expect(offeringCap(state, 0)).toBeNull();
    expect(validateCivilizationAction(state, 0, { type: 'MakeOffering', cityId: hq.id, resource: 'food' }, civContent)).toBeNull();
    expect(spreadCost(state, 0, 950)).toBe(15);
    expect(validateFaithAction(state, 0, { type: 'SpreadFaith', cityId: 950 }, content)).toBeNull();

    const s1 = submit(state, 0, { type: 'SpreadFaith', cityId: 950 });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    // Same-round second spread immediately converts in v29!
    const s2 = submit(s1.state, 0, { type: 'SpreadFaith', cityId: 950 });
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    expect(cityFaith(s2.state, 950)).toBe(0);
    expect(s2.state.expansion!.civilization.players[0].offeringPoints).toBe(40);

    // PurifyCity is rejected in v29.
    expect(validateFaithAction(s2.state, 1, { type: 'PurifyCity', cityId: 950 }, content)).toBe('faith-unavailable');
  });

  test('repro pvp-a R38 pattern under v30: settling 2 fresh forward cities and submitting 7 spreads cannot steal faith victory', () => {
    let state = foundFaithState(30, ['missionaries', 'pilgrims'], 3);
    state = advanceRound(state);
    const content = contentFor(state.setup);
    const hq = state.cities[state.players[0].headquartersCityId];
    state.expansion!.civilization.players[0].offeringPoints = 60;

    // Place 1 known rival city within 8 of HQ (#960) and 2 known rival cities far from HQ (#961, #962).
    const nearPos = findTileAtDistance(state, hq.position, 4, 7);
    const farBase = findTileAtDistance(state, hq.position, 11, 13);
    const farRival1 = findTileAtDistance(state, farBase, 2, 4);
    const farRival2 = findTileAtDistance(state, farBase, 3, 5);
    expect(hexDistance(hq.position, farRival1, state.map)).toBeGreaterThan(FAITH_RULES.spreadRange);
    expect(hexDistance(hq.position, farRival2, state.map)).toBeGreaterThan(FAITH_RULES.spreadRange);
    placeKnownEnemyCity(state, 960, 1, nearPos, 0, 9960);
    placeKnownEnemyCity(state, 961, 1, farRival1, 0, 9961);
    placeKnownEnemyCity(state, 962, 2, farRival2, 0, 9962);

    // Same round: founder establishes 2 fresh forward cities right beside the far rival cities (like pvp-a R38 #202/#203).
    state.cities[963] = createCity(963, 0, farBase, false);
    state.cities[964] = createCity(964, 0, findTileAtDistance(state, farRival2, 1, 3), false);
    refreshKnowledge(state, content);

    // Submit 7 spread commands in this single round:
    // 3x on #960 (within 8 of converted HQ), 2x on #961 (only near fresh #963), 2x on #962 (only near fresh #964).
    const targets = [960, 960, 960, 961, 961, 962, 962];
    const accepted: number[] = [];
    const reasons: (string | null)[] = [];
    for (const cityId of targets) {
      const reason = validateFaithAction(state, 0, { type: 'SpreadFaith', cityId }, content);
      reasons.push(reason);
      const res = submit(state, 0, { type: 'SpreadFaith', cityId });
      if (res.ok) {
        accepted.push(cityId);
        state = res.state;
      }
    }
    expect(accepted).toEqual([960]);
    expect(reasons).toEqual([null, 'spread-repeat', 'spread-repeat', 'spread-source', 'spread-source', 'spread-source', 'spread-source']);
    // End round: no faith victory!
    state = advanceRound(state);
    expect(state.outcome).toBeNull();
  });

  test('F6 view fog safety, warning notifications, and v30 AI legality', () => {
    let state = foundFaithState(30, ['missionaries', 'shrineGold'], 3);
    const content = contentFor(state.setup);
    const hq0 = state.players[0].headquartersCityId;
    const hq1 = state.players[1].headquartersCityId;

    // On founding round: HQ0 converted this round -> AI must NOT emit SpreadFaith even with a visible enemy city in range.
    const nearPos = findTileAtDistance(state, state.cities[hq0].position, 2, 2);
    placeKnownEnemyCity(state, 970, 1, nearPos, 0);
    state.expansion!.civilization.players[0].offeringPoints = 60;
    state.expansion!.essences!.gyms[hq0] = 'blaze';
    state.cities[hq0].food = 50;
    state.expansion!.civilization.sanctuaries[0].ownerId = 0;
    // Set offering points equal to cap (80 with 1 sanctuary) so both AI planners must refuse MakeOffering.
    state.expansion!.civilization.players[0].offeringPoints = 80;
    const viewRound1 = observe(state, 0, content);
    expect(viewRound1.expansion!.faith!.offeringCap).toBe(80);
    expect(viewRound1.expansion!.civilization.planning.canOffer).toBe(false);
    expect(planFaithAction(viewRound1)).toBeNull();
    expect(planCivilizationAction(viewRound1.expansion!.civilization, { ...CIVILIZATION_CONTENT, world: content })).not.toEqual(
      expect.objectContaining({ type: 'MakeOffering' }),
    );

    // Next round: HQ0 is eligible, war is declared, AI with 22 offering points (< 23 war cost) must NOT emit SpreadFaith.
    state = advanceRound(state);
    relationFor(state.diplomacy, 0, 1)!.status = 'war';
    state.expansion!.civilization.players[0].offeringPoints = 22;
    expect(planFaithAction(observe(state, 0, content))).toBeNull();

    // With 23 offering points: AI emits SpreadFaith on #970, then on the same round after spreading must NOT repeat.
    state.expansion!.civilization.players[0].offeringPoints = 46;
    const planned = planFaithAction(observe(state, 0, content));
    expect(planned).toEqual({ type: 'SpreadFaith', cityId: 970 });
    const spreadRes = submit(state, 0, planned!);
    expect(spreadRes.ok).toBe(true);
    if (!spreadRes.ok) return;
    state = spreadRes.state;
    expect(planFaithAction(observe(state, 0, content))).toBeNull();

    // Fog safety on ownCityForeignPressure: seat 1 sees foreign pressure on its own city #970, seat 0 does NOT see seat 1's city in ownCityForeignPressure.
    const view0 = observe(state, 0, content);
    const view1 = observe(state, 1, content);
    expect(view0.expansion!.faith!.ownCityForeignPressure![970]).toBeUndefined();
    expect(view0.expansion!.faith!.ownCityForeignPressure![hq1]).toBeUndefined();
    // 3 passive pressure from HQ0 (distance 2) during advanceRound + 50 active spread with missionaries = 53.
    expect(view1.expansion!.faith!.ownCityForeignPressure![970]).toEqual([{ founderId: 0, legend: 'lugia', pressure: 53 }]);

    // F6 notifications: foreign pressure >= 50 warns seat 1; purifying resolves it.
    const warnings = faithWarningToasts(view1);
    const pressureToast = warnings.find(item => item.key === 'faith-pressure:970');
    expect(pressureToast).toBeDefined();
    expect(toastResolved(pressureToast!, view1)).toBe(false);

    state.activePlayerId = 1;
    state.players[1].gold = 60;
    const purified = submit(state, 1, { type: 'PurifyCity', cityId: 970 });
    expect(purified.ok).toBe(true);
    if (!purified.ok) return;
    const afterPurifyView1 = observe(purified.state, 1, content);
    expect(toastResolved(pressureToast!, afterPurifyView1)).toBe(true);
    const projected = projectEvents(state, purified.state, purified.events, 1, content);
    expect(toastFor(projected[0]!.payload, afterPurifyView1)?.title).toContain('净化完成');

    // F6 notification: faith progress >= 75% generates a warning toast for rivals.
    const progressState = purified.state;
    const faith = progressState.expansion!.faith!;
    for (let i = 0; i < 4; i++) {
      progressState.cities[980 + i] = createCity(980 + i, 0, { q: state.cities[hq0].position.q + 1 + i, r: state.cities[hq0].position.r + 3 }, false);
      faith.cityFaith[980 + i] = 0;
    }
    const view1High = observe(progressState, 1, content);
    expect(view1High.expansion!.faith!.faithProgress![0]).toBeGreaterThanOrEqual(75);
    expect(faithWarningToasts(view1High).some(item => item.key === 'alarm:0:faith')).toBe(true);
  });
});
