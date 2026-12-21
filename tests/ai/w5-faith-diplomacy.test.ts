import { describe, expect, test } from 'vitest';
import {
  W5_PURIFY_GOLD_RESERVE,
  W5_PURIFY_MIN_FOREIGN_PRESSURE,
  mergeCivilizationAlliancePolicy,
} from '../../src/ai/faith-diplomacy-plan.ts';
import { planFaithAction } from '../../src/ai/faith-plan.ts';
import { planNext, planNextWithTrace } from '../../src/ai/plan.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import type { RuleQueries } from '../../src/ai/query.ts';
import { AI_THRESHOLDS } from '../../src/ai/thresholds.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { EraProgression, GameplayVersion } from '../../src/content/eras.ts';
import type { TenetId } from '../../src/content/faith-legends.ts';
import { OBJECTIVE_IDS } from '../../src/content/opening.ts';
import { FAITH_V30_TUNING } from '../../src/content/pace-v30.ts';
import { contentFor } from '../../src/content/units.ts';
import type { SpeciesId } from '../../src/content/units.ts';
import { createCity } from '../../src/core/city.ts';
import { relationKey } from '../../src/core/civilization-model.ts';
import { relationFor } from '../../src/core/diplomacy.ts';
import {
  cityFaith,
  faithVictory,
  viewSpreadTargetStatus,
} from '../../src/core/faith-legends.ts';
import { createGame } from '../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex } from '../../src/core/hex.ts';
import type { Hex } from '../../src/core/hex.ts';
import type { AiPersonality, Command, GameSetup, GameState, PlayerView } from '../../src/core/model.ts';
import { resolveEconomy } from '../../src/core/economy.ts';
import { step } from '../../src/core/step.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { resolveVictoryWatchRound } from '../../src/core/victory-watch.ts';
import { eliminateCivilization } from '../../src/core/victory.ts';
import { observe, refreshKnowledge, visibleTiles } from '../../src/core/vision.ts';

function makeSetup(
  gameplayVersion: GameplayVersion = 30,
  personalities: AiPersonality[] = ['aggressive', 'expansion', 'conservative'],
  eraProgression: EraProgression = 'simple-v1',
  seed = 2027,
): GameSetup {
  const leaders = ['oak', 'lance', 'brock', 'misty'] as const;
  return {
    seed,
    width: 24,
    height: 16,
    roundLimit: 100,
    expansionVersion: 1,
    eraProgression,
    gameplayVersion,
    players: personalities.map((personality, id) => ({
      id,
      controller: 'ai' as const,
      personality,
      leaderId: leaders[id % leaders.length],
    })),
  };
}

function queryFor(state: GameState, aiOverrides?: Partial<typeof AI_THRESHOLDS>): RuleQueries {
  const content = contentFor(state.setup);
  return {
    ...RULE_QUERIES,
    content,
    ai: aiOverrides ? { ...AI_THRESHOLDS, ...aiOverrides } : AI_THRESHOLDS,
  };
}

function exec(state: GameState, actorId: number, action: Command['action']) {
  return step(state, { actorId, expectedSeq: state.commandSeq, action }, contentFor(state.setup));
}

function ok(state: GameState, actorId: number, action: Command['action']) {
  const res = exec(state, actorId, action);
  if (!res.ok) throw new Error(`Expected ok for ${action.type}, got ${res.reason}`);
  return res;
}

/** Assert main entry `planNext` and read-only `planNextWithTrace` always return identical commands. */
function planVerified(view: PlayerView, query: RuleQueries) {
  const main = planNext(view, query);
  const { command, trace } = planNextWithTrace(view, query);
  expect(command).toEqual(main);
  return { command, trace };
}

function findLandTile(
  state: GameState,
  predicate: (pos: Hex, index: number) => boolean,
): Hex {
  const occupiedCities = new Set(Object.values(state.cities).map(c => hexToIndex(c.position, state.map)));
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean' || occupiedCities.has(i)) continue;
    const pos = indexToHex(i, state.map);
    if (predicate(pos, i)) return pos;
  }
  throw new Error('No matching land tile found');
}

function findTileAtExactDistance(state: GameState, origin: Hex, dist: number, exclude: Hex[] = []): Hex {
  const occupiedCities = new Set(Object.values(state.cities).map(c => hexToIndex(c.position, state.map)));
  const excluded = new Set(exclude.map(pos => hexToIndex(pos, state.map)));
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean' || occupiedCities.has(i) || excluded.has(i)) continue;
    const pos = indexToHex(i, state.map);
    if (hexDistance(origin, pos, state.map) === dist) return pos;
  }
  // Fallback allowing non-ocean even if city-free check tightened
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (state.map.tiles[i] === 'ocean') continue;
    const pos = indexToHex(i, state.map);
    if (hexDistance(origin, pos, state.map) === dist) return pos;
  }
  throw new Error(`No tile at exact distance ${dist}`);
}

/** Silence unrelated early-return systems (policies, leaders, world, relations, seasons, gyms, etc.) so Steps 3–8 are cleanly isolated. */
function quietExpansionForActor(state: GameState, actorId: number, options: { allowRelations?: boolean } = {}) {
  const player = state.players[actorId];
  player.research.techId = 'domestication';
  const exp = state.expansion!;
  if (exp.policies?.[actorId]) {
    exp.policies[actorId].charterId = 'gymCode';
    exp.policies[actorId].adopted = [];
    exp.policies[actorId].slotted = [];
    exp.policies[actorId].freeSwap = false;
    exp.policies[actorId].government = 'gymLeague';
    exp.policies[actorId].governmentFreeSwap = false;
  }
  if (exp.leaders?.players[actorId]) {
    exp.leaders.players[actorId].recruited = 3;
    exp.leaders.players[actorId].readyAtRound = 999;
    exp.leaders.players[actorId].uniqueCityIds = Object.keys(state.cities).map(Number);
  }
  if (exp.opening?.objectives[actorId]) {
    exp.opening.objectives[actorId] = [...OBJECTIVE_IDS];
  }
  // Prevent MakeOffering / SummonPhantom from firing unless specifically enabled by a test.
  const civPlayer = exp.civilization.players[actorId];
  civPlayer.hallOfFame = CIVILIZATION_CONTENT.phantoms.definitions.map(d => d.id);
  civPlayer.summonedPhantomIds = CIVILIZATION_CONTENT.phantoms.definitions.map(d => d.id);
  civPlayer.activePhantoms = [];
  for (const city of Object.values(state.cities)) {
    if (city.ownerId === actorId) {
      civPlayer.offeredThisRoundByCity[city.id] = 'food';
    }
  }
  // Move sanctuaries far or owned by another player so EstablishSanctuary doesn't fire.
  for (const site of exp.civilization.sanctuaries) {
    if (site.ownerId === null) site.ownerId = actorId === 0 ? 1 : 0;
  }
  if (!options.allowRelations) {
    for (const rel of Object.values(exp.civilization.relations)) {
      rel.allianceLastProposalRound = state.round;
      rel.tradeSinceRound = 1;
    }
  }
  // Keep units idle unless the test specifically needs unit actions, and give cities non-empty queues.
  for (const unit of Object.values(state.units)) {
    if (unit.ownerId === actorId) unit.actionLeft = 0;
  }
  for (const city of Object.values(state.cities)) {
    if (city.ownerId === actorId && !city.queue.length) {
      city.queue.push({ id: 9000 + city.id, progress: 0, item: { kind: 'building', defId: 'pasture' } });
    }
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/**
 * Build the §5.1 competition fixture:
 * - v30, simple-v1, round 2, actor 0 (`personality`), opponent 1 (乙), opponent 2 (丙).
 * - Own mature source HQ `S` (faith 0 converted R1) and independent visible own city `T` within 8 of `S`.
 * - Actor 0 founded faith 0 with non-missionaries tenets (`['shrineGold', 'harmony']`) so SpreadFaith(T) costs 20.
 * - Opponent 1 has a known city at distance 5 from actor 0's combat units; N=4 remembered pokemon for opponent 1.
 * - Actor 0 has `ownCombat` pokemon (default 5 for aggressive, 8 for expansion/conservative).
 * - `withT = true` sets offeringPoints = 20 (T legal competition); `withT = false` sets 19 (no competition).
 */
function makeCompetitionFixture(options: {
  personality: AiPersonality;
  withT: boolean;
  ownCombat?: number;
  enemyCombat?: number;
  enemyCityDistance?: number;
  eraProgression?: EraProgression;
  watchPercent?: number;
  watchRoute?: 'pokedex' | 'conquest' | 'origin' | 'championship' | 'contest' | 'faith';
}) {
  const {
    personality,
    withT,
    ownCombat = personality === 'aggressive' ? 5 : 8,
    enemyCombat = 4,
    enemyCityDistance = 5,
    eraProgression = 'simple-v1',
    watchPercent,
    watchRoute = 'pokedex',
  } = options;

  const state = createGame(makeSetup(30, [personality, 'expansion', 'conservative'], eraProgression, 2027));
  const content = contentFor(state.setup);
  state.round = 2;
  state.activePlayerId = 0;

  const hq0Id = state.players[0].headquartersCityId;
  const hq0 = state.cities[hq0Id];
  const hq1Id = state.players[1].headquartersCityId;

  // Move opponent 1's HQ to exact distance `enemyCityDistance` from actor 0's HQ (and register in lastKnownCities).
  const enemyPos = findTileAtExactDistance(state, hq0.position, enemyCityDistance);
  state.cities[hq1Id].position = { ...enemyPos };

  // Add independent own city T at distance 2 from S (within 8, unconverted).
  const posT = findTileAtExactDistance(state, hq0.position, 2, [enemyPos]);
  const cityTId = 500;
  state.cities[cityTId] = createCity(cityTId, 0, posT, false);

  // Set up faith 0 (non-missionaries -> spread cost 20 on own city T) with mature source HQ0.
  const faith = state.expansion!.faith!;
  faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
  faith.cityFaith[hq0Id] = 0;
  faith.pressure[hq0Id] = { 0: 100 };
  faith.convertedAtRound![hq0Id] = 1;
  faith.spreadsThisRound = {};

  // Clear existing units and place exact M own pokemon at hq0 (distance `enemyCityDistance` from enemy HQ)
  // and exact N enemy pokemon for opponent 1 (remembered).
  state.units = {};
  for (let i = 0; i < ownCombat; i++) {
    state.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...hq0.position }, content);
  }
  for (let i = 0; i < enemyCombat; i++) {
    state.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...enemyPos }, content);
  }
  // Give opponent 2 a unit far away so it stays alive cleanly.
  const hq2 = state.cities[state.players[2].headquartersCityId];
  state.units[300] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 300, 2, { ...hq2.position }, content);

  state.players[0].gold = 60; // below purify reserve unless test raises it
  state.expansion!.civilization.players[0].offeringPoints = withT ? 20 : 19;

  quietExpansionForActor(state, 0);
  refreshKnowledge(state, content);

  // Ensure opponent 1's HQ and N enemy pokemon are in actor 0's knowledge (no hidden cheat).
  state.knowledge[0].lastKnownCities[hq1Id] = {
    ownerId: 1,
    position: { ...enemyPos },
    lastSeenRound: state.round,
    headquartersOf: 1,
  };
  for (let i = 0; i < enemyCombat; i++) {
    state.knowledge[0].lastKnownUnits[200 + i] = {
      kind: 'pokemon',
      speciesId: 'pikachu',
      ownerId: 1,
      position: { ...enemyPos },
      lastSeenRound: state.round,
    };
  }

  const view = observe(state, 0, content);
  if (watchPercent !== undefined) {
    view.expansion!.victoryWatch = [{ playerId: 1, route: watchRoute, percent: watchPercent, round: 1 }];
  } else {
    view.expansion!.victoryWatch = [];
  }

  return { state, view, content, query: queryFor(state), hq0Id, hq1Id, cityTId, enemyPos };
}

describe('W5 second batch (v30 A3/A4 Route B): all 32 scenarios (F1–F7, D1–D7, X1, N1–N17)', () => {
  // =========================================================================
  // Part 1: Preserved 15 scenarios (F1–F7, D1–D7, X1)
  // =========================================================================

  test('F1: multi-faith purify aggregation uses single-faith max >= 50 (C3-1); 30+20 and 49+49 skip, 50+1 purifies even when unfounded', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 2;
    const hq0 = state.players[0].headquartersCityId;
    const faith = state.expansion!.faith!;
    // Actor 0 has NOT founded a faith; founders 1 and 2 exist.
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    faith.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    state.players[0].gold = 70;
    quietExpansionForActor(state, 0);

    // Case 1: 30 + 20 (sum 50, max 30) -> does NOT purify.
    faith.pressure[hq0] = { 1: 30, 2: 20 };
    refreshKnowledge(state, content);
    let r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.reason).toBe('below-pressure-threshold');

    // Case 2: 49 + 49 (sum 98, max 49) -> does NOT purify.
    faith.pressure[hq0] = { 1: 49, 2: 49 };
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.maxForeignPressure).toBe(49);
    expect(r.trace.cities[hq0]?.purify?.reason).toBe('below-pressure-threshold');

    // Case 3: 50 + 1 (max 50) -> purifies once; after step gold=30, pressures become 15 and deleted (0).
    faith.pressure[hq0] = { 1: 50, 2: 1 };
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });
    expect(r.trace.selected?.source).toBe('v30-purify-normal');
    const after = ok(state, 0, r.command.action).state;
    expect(after.players[0].gold).toBe(30);
    expect(after.expansion!.faith!.pressure[hq0][1]).toBe(15);
    expect(after.expansion!.faith!.pressure[hq0][2]).toBeUndefined();

    // Case 4: no foreign pressure on own city, high foreign pressure on enemy city -> never purifies enemy city.
    const hq1 = state.players[1].headquartersCityId;
    faith.pressure[hq0] = {};
    faith.pressure[hq1] = { 2: 120 };
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq1]?.purify).toBeUndefined();
  });

  test('F2: purify gold reserve (39/40/69/70), 3-round cooldown (R+2 vs R+3), and detach boundary (84->49 vs 85->50)', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 5;
    const hq0 = state.players[0].headquartersCityId;
    const faith = state.expansion!.faith!;
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    faith.pressure[hq0] = { 1: 50 };
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 39 gold: viewStatus not ok (purify-gold)
    state.players[0].gold = 39;
    let r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.reason).toBe('view-status-not-ok');
    expect(r.trace.cities[hq0]?.purify?.viewStatus).toMatchObject({ ok: false, reason: 'purify-gold' });

    // 40 and 69 gold: viewStatus ok, skipped due to 30g reserve
    for (const gold of [40, 69]) {
      state.players[0].gold = gold;
      r = planVerified(observe(state, 0, content), queryFor(state));
      expect(r.command.action.type).not.toBe('PurifyCity');
      expect(r.trace.cities[hq0]?.purify?.viewStatus).toMatchObject({ ok: true, gold: 40 });
      expect(r.trace.cities[hq0]?.purify?.reason).toBe('below-gold-reserve');
    }

    // 70 gold with cooldown active at R+2 vs ready at R+3
    state.players[0].gold = 70;
    faith.purifiedAtRound![hq0] = 3; // ready at round 6
    state.round = 5; // R+2
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('PurifyCity');
    expect(r.trace.cities[hq0]?.purify?.viewStatus).toMatchObject({ ok: false, reason: 'purify-cooldown' });

    state.round = 6; // R+3
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });

    // Detach boundary: 84 -> 49 detaches; 85 -> 50 does NOT detach.
    for (const [beforePressure, expectedDetached] of [[84, true], [85, false]] as const) {
      const s = structuredClone(state);
      s.expansion!.faith!.pressure[hq0] = { 1: beforePressure };
      s.expansion!.faith!.cityFaith[hq0] = 1;
      s.expansion!.faith!.convertedAtRound![hq0] = 2;
      const plan = planVerified(observe(s, 0, content), queryFor(s));
      expect(plan.command.action).toEqual({ type: 'PurifyCity', cityId: hq0 });
      const res = ok(s, 0, plan.command.action);
      expect(res.state.expansion!.faith!.pressure[hq0][1]).toBe(beforePressure - FAITH_V30_TUNING.purifyPressureReduction);
      expect(res.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
        type: 'CityPurified', cityId: hq0, detached: expectedDetached,
      }));
      expect(cityFaith(res.state, hq0)).toBe(expectedDetached ? null : 1);
    }
  });

  test('F3: faith >=75% city priority, multi-city gold 70/109/110, mixed-founder non-stitching, pokedex-only control, permutation stability', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 3;
    const hq0 = state.players[0].headquartersCityId;
    const posCity2 = findTileAtExactDistance(state, state.cities[hq0].position, 2);
    const posCity9 = findTileAtExactDistance(state, state.cities[hq0].position, 4, [posCity2]);
    // Replace own cities with explicit IDs 2 and 9 for exact spec clarity.
    delete state.cities[hq0];
    state.cities[2] = createCity(2, 0, posCity2, true);
    state.cities[9] = createCity(9, 0, posCity9, false);
    state.players[0].headquartersCityId = 2;

    const faith = state.expansion!.faith!;
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    faith.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    // City 9 has founder 1 pressure 50; city 2 has unwarned founder 2 pressure 90.
    faith.pressure[9] = { 1: 50 };
    faith.pressure[2] = { 2: 90 };
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // Helper view with explicit faithProgress
    const viewWith = (gold: number, faithProg: Record<number, number>, watch: PlayerView['expansion'] extends infer E ? E extends { victoryWatch?: infer W } ? W : never : never = []) => {
      state.players[0].gold = gold;
      const v = observe(state, 0, content);
      v.expansion!.faith!.faithProgress = faithProg;
      v.expansion!.victoryWatch = watch;
      return v;
    };

    // 1. Founder 1 faith 75% -> city 9 beats city 2 despite 50 < 90.
    let r = planVerified(viewWith(70, { 1: 75, 2: 20 }), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 9 });
    expect(r.trace.selected?.source).toBe('v30-purify-faith-priority');

    // 2. Multi-city recompute: 109 gold purifies city 9 -> leaves 69 -> cannot purify city 2.
    state.players[0].gold = 109;
    const after109 = ok(state, 0, { type: 'PurifyCity', cityId: 9 }).state;
    expect(after109.players[0].gold).toBe(69);
    const vAfter109 = observe(after109, 0, content);
    vAfter109.expansion!.faith!.faithProgress = { 1: 75, 2: 20 };
    expect(planVerified(vAfter109, queryFor(after109)).command.action.type).not.toBe('PurifyCity');

    // 3. 110 gold purifies city 9 -> leaves 70 -> next command purifies city 2 -> leaves 30!
    state.players[0].gold = 110;
    const after110 = ok(state, 0, { type: 'PurifyCity', cityId: 9 }).state;
    expect(after110.players[0].gold).toBe(70);
    const vAfter110 = observe(after110, 0, content);
    vAfter110.expansion!.faith!.faithProgress = { 1: 75, 2: 20 };
    const second = planVerified(vAfter110, queryFor(after110));
    expect(second.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
    expect(second.trace.selected?.source).toBe('v30-purify-normal');
    expect(ok(after110, 0, second.command.action).state.players[0].gold).toBe(30);

    // 4. Founder 1 faith drops to 74%, or only pokedex 90% -> city 2 (pressure 90) wins!
    r = planVerified(viewWith(70, { 1: 74, 2: 20 }), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
    r = planVerified(viewWith(70, { 1: 40, 2: 20 }, [{ playerId: 1, route: 'pokedex', percent: 90, round: 2 }]), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });

    // 5. Mixed city: founder 1 faith 80% with pressure 10 + founder 2 faith 20% with pressure 60 -> NOT faith priority!
    faith.pressure[9] = { 1: 10, 2: 60 };
    faith.pressure[2] = { 2: 70 };
    r = planVerified(viewWith(70, { 1: 80, 2: 20 }), queryFor(state));
    expect(r.trace.cities[9]?.purify?.isFaithThreatPriority).toBe(false);
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: 2 });

    // 6. Exact tie breaks by lowest cityId and is permutation-invariant.
    faith.pressure[9] = { 2: 65 };
    faith.pressure[2] = { 2: 65 };
    const vOrig = viewWith(70, { 1: 20, 2: 20 });
    const vShuffled = structuredClone(vOrig);
    vShuffled.economy.cities.reverse();
    expect(planVerified(vOrig, queryFor(state)).command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
    expect(planVerified(vShuffled, queryFor(state)).command.action).toEqual({ type: 'PurifyCity', cityId: 2 });
  });

  test('F4: foreign city spread stops at pressureCap 150 (149 kept), skips to secondary city, and never leaks hidden foreign pressure', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 3;
    const hq0 = state.players[0].headquartersCityId;
    const hq0Pos = state.cities[hq0].position;
    const posA = findTileAtExactDistance(state, hq0Pos, 2);
    const posB = findTileAtExactDistance(state, hq0Pos, 2, [posA]);
    state.cities[601] = createCity(601, 1, posA, false);
    state.cities[602] = createCity(602, 1, posB, false);
    // Keep both visible via nearby own unit
    state.units[801] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 801, 0, { ...posA }, content);
    state.units[802] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 802, 0, { ...posB }, content);

    const faith = state.expansion!.faith!;
    faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
    faith.cityFaith[hq0] = 0;
    faith.pressure[hq0] = { 0: 100 };
    faith.convertedAtRound![hq0] = 1;
    faith.cityFaith[601] = 1;
    faith.cityFaith[602] = 1;
    state.expansion!.civilization.players[0].offeringPoints = 40;
    quietExpansionForActor(state, 0);

    // 149 -> kept and selected (higher ownPressure than 602's 20).
    faith.pressure[601] = { 0: 149, 1: 150 };
    faith.pressure[602] = { 0: 20, 1: 100 };
    refreshKnowledge(state, content);
    let r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'SpreadFaith', cityId: 601 });
    expect(r.trace.cities[601]?.spread?.reason).toBe('not-capped');

    // 150 on 601 -> skips 601 (`foreign-city-capped-unknown`) and selects secondary city 602!
    faith.pressure[601] = { 0: 150, 1: 150 };
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'SpreadFaith', cityId: 602 });
    expect(r.trace.cities[601]?.spread?.reason).toBe('foreign-city-capped-unknown');

    // Paired authoritative states: hidden foreign pressure 150 vs 115 on city 601 (remove 602) -> identical view & identical command (no SpreadFaith)!
    delete state.cities[602];
    const sHidden150 = structuredClone(state);
    const sHidden115 = structuredClone(state);
    sHidden150.expansion!.faith!.pressure[601] = { 0: 150, 1: 150 };
    sHidden115.expansion!.faith!.pressure[601] = { 0: 150, 1: 115 };
    const v150 = observe(sHidden150, 0, content);
    const v115 = observe(sHidden115, 0, content);
    expect(v150).toEqual(v115);
    const res150 = planVerified(v150, queryFor(sHidden150));
    const res115 = planVerified(v115, queryFor(sHidden115));
    expect(res150.command).toEqual(res115.command);
    expect(res150.command.action.type).not.toBe('SpreadFaith');
    expect(res150.trace.cities[601]?.spread?.reason).toBe('foreign-city-capped-unknown');
  });

  test('F5: own city at cap 150 — tie stops, purify->115 enables convert-now, smaller non-current founder blocks, empty row converts, missing key reports insufficient-data', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 3;
    const hq0 = state.players[0].headquartersCityId;
    const posOwn = findTileAtExactDistance(state, state.cities[hq0].position, 2);
    const ownC = 610;
    state.cities[ownC] = createCity(ownC, 0, posOwn, false);

    const faith = state.expansion!.faith!;
    faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
    faith.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'pilgrims'], foundedRound: 1 };
    faith.cityFaith[hq0] = 0;
    faith.pressure[hq0] = { 0: 100 };
    faith.convertedAtRound![hq0] = 1;
    faith.cityFaith[ownC] = 1;
    faith.pressure[ownC] = { 0: 150, 1: 150 };
    state.expansion!.civilization.players[0].offeringPoints = 40;
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 1. Tied at 150 with current foreign faith 1, purify unavailable (gold 69) -> stops (`current-faith-tied`), even though 0 < 1!
    state.players[0].gold = 69;
    let r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action.type).not.toBe('SpreadFaith');
    expect(r.trace.cities[ownC]?.spread?.reason).toBe('current-faith-tied');

    // 2. Purify available (gold 70) -> Step 3 purifies -> foreign drops 150->115 (stays faith 1, NOT detached) -> next command spreads and converts immediately!
    state.players[0].gold = 70;
    r = planVerified(observe(state, 0, content), queryFor(state));
    expect(r.command.action).toEqual({ type: 'PurifyCity', cityId: ownC });
    const afterPurify = ok(state, 0, r.command.action).state;
    expect(afterPurify.expansion!.faith!.pressure[ownC][1]).toBe(115);
    expect(cityFaith(afterPurify, ownC)).toBe(1);
    const nextCmd = planVerified(observe(afterPurify, 0, content), queryFor(afterPurify));
    expect(nextCmd.command.action).toEqual({ type: 'SpreadFaith', cityId: ownC });
    expect(nextCmd.trace.cities[ownC]?.spread?.reason).toBe('can-convert-now');
    const afterSpread = ok(afterPurify, 0, nextCmd.command.action).state;
    expect(cityFaith(afterSpread, ownC)).toBe(0);

    // 3. Another non-current founder with smaller founderId also at 150 (test as actor 2 with founder 0 at 150, current 1 at 115) -> does NOT spread (`other-founder-wins-tie`)!
    const sTie = structuredClone(state);
    sTie.activePlayerId = 2;
    const hq2 = sTie.players[2].headquartersCityId;
    const pos2 = findTileAtExactDistance(sTie, sTie.cities[hq2].position, 2);
    sTie.cities[611] = createCity(611, 2, pos2, false);
    sTie.expansion!.faith!.cityFaith[hq2] = 2;
    sTie.expansion!.faith!.pressure[hq2] = { 2: 100 };
    sTie.expansion!.faith!.convertedAtRound![hq2] = 1;
    sTie.expansion!.faith!.cityFaith[611] = 1;
    sTie.expansion!.faith!.pressure[611] = { 2: 150, 0: 150, 1: 115 };
    sTie.players[2].gold = 50; // no purify
    sTie.expansion!.civilization.players[2].offeringPoints = 40;
    quietExpansionForActor(sTie, 2);
    refreshKnowledge(sTie, content);
    const rTie = planVerified(observe(sTie, 2, content), queryFor(sTie));
    expect(rTie.command.action.type).not.toBe('SpreadFaith');
    expect(rTie.trace.cities[611]?.spread?.reason).toBe('other-founder-wins-tie');

    // 4. Synthetic views on ownC: no current faith + empty array `[]` -> `can-convert-now` & spreads;
    //    missing city key -> `insufficient-data` & skips;
    //    foreign current faith without positive entry -> `insufficient-data` & skips.
    const baseView = observe(state, 0, content);
    baseView.economy.player.gold = 50; // disable purify
    delete baseView.expansion!.faith!.cityFaith[ownC];
    baseView.expansion!.faith!.ownPressure[ownC] = 150;
    baseView.expansion!.faith!.ownCityForeignPressure![ownC] = [];
    const rEmpty = planVerified(baseView, queryFor(state));
    expect(rEmpty.command.action).toEqual({ type: 'SpreadFaith', cityId: ownC });
    expect(rEmpty.trace.cities[ownC]?.spread?.reason).toBe('can-convert-now');

    const vMissingKey = structuredClone(baseView);
    delete vMissingKey.expansion!.faith!.ownCityForeignPressure![ownC];
    const rMissing = planVerified(vMissingKey, queryFor(state));
    expect(rMissing.command.action.type).not.toBe('SpreadFaith');
    expect(rMissing.trace.cities[ownC]?.spread?.reason).toBe('insufficient-data');

    const vMissingCurrentEntry = structuredClone(baseView);
    vMissingCurrentEntry.expansion!.faith!.cityFaith[ownC] = 1;
    vMissingCurrentEntry.expansion!.faith!.ownCityForeignPressure![ownC] = [];
    const rMissingCurrent = planVerified(vMissingCurrentEntry, queryFor(state));
    expect(rMissingCurrent.command.action.type).not.toBe('SpreadFaith');
    expect(rMissingCurrent.trace.cities[ownC]?.spread?.reason).toBe('insufficient-data');
  });

  test('F6: spread legality negatives (unfounded, neutral, own faith, remembered-only, explored-only, dist 8/9, age 0/1, repeat, other target, purify cooldown isolation)', () => {
    const state = createGame(makeSetup(30));
    const content = contentFor(state.setup);
    state.round = 4;
    const hq0 = state.players[0].headquartersCityId;
    const hq0Pos = state.cities[hq0].position;
    state.expansion!.civilization.players[0].offeringPoints = 60;
    quietExpansionForActor(state, 0);

    // Unfounded -> cannot spread
    const pos2 = findTileAtExactDistance(state, hq0Pos, 2);
    state.cities[620] = createCity(620, 1, pos2, false);
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos2 }, content);
    refreshKnowledge(state, content);
    expect(planFaithAction(observe(state, 0, content))).toBeNull();

    // Found faith 0 with HQ converted on round 4 (age 0 -> blocked)
    const faith = state.expansion!.faith!;
    faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 4 };
    faith.cityFaith[hq0] = 0;
    faith.pressure[hq0] = { 0: 100 };
    faith.convertedAtRound![hq0] = 4;
    expect(planFaithAction(observe(state, 0, content))).toBeNull();

    // Make HQ mature (age 1)
    faith.convertedAtRound![hq0] = 3;

    // Neutral city -> blocked
    state.cities[620].ownerId = null;
    expect(planFaithAction(observe(state, 0, content))).toBeNull();

    // Already own faith -> blocked
    state.cities[620].ownerId = 1;
    faith.cityFaith[620] = 0;
    expect(planFaithAction(observe(state, 0, content))).toBeNull();
    delete faith.cityFaith[620];

    // Distance 9 -> blocked; distance 8 -> allowed!
    const pos9 = findTileAtExactDistance(state, hq0Pos, 9);
    const pos8 = findTileAtExactDistance(state, hq0Pos, 8);
    state.cities[620].position = { ...pos9 };
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos9 }, content);
    refreshKnowledge(state, content);
    expect(planFaithAction(observe(state, 0, content))).toBeNull();

    state.cities[620].position = { ...pos8 };
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos8 }, content);
    refreshKnowledge(state, content);
    expect(planFaithAction(observe(state, 0, content))).toEqual({ type: 'SpreadFaith', cityId: 620 });

    // Remembered-only city (in lastKnownCities, NOT currently visible): viewSpreadTargetStatus is ok, yet AI still does NOT spread!
    delete state.units[820];
    refreshKnowledge(state, content);
    const vis = visibleTiles(state, 0, content);
    expect(vis.has(hexToIndex(pos8, state.map)!)).toBe(false);
    const vFog = observe(state, 0, content);
    expect(vFog.cities.some(c => c.id === 620)).toBe(false);
    expect(viewSpreadTargetStatus(vFog, { id: 620, ownerId: 1, position: pos8 }).ok).toBe(true);
    expect(planFaithAction(vFog)).toBeNull();

    // Explored-only city (not in lastKnownCities, not visible) -> also null
    delete state.knowledge[0].lastKnownCities[620];
    expect(planFaithAction(observe(state, 0, content))).toBeNull();

    // Repeat on same city blocked, another target city allowed
    state.units[820] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 820, 0, { ...pos8 }, content);
    const posAlt = findTileAtExactDistance(state, hq0Pos, 3, [pos8]);
    state.cities[621] = createCity(621, 1, posAlt, false);
    state.units[821] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 821, 0, { ...posAlt }, content);
    refreshKnowledge(state, content);
    const afterSpread = ok(state, 0, { type: 'SpreadFaith', cityId: 620 }).state;
    expect(planFaithAction(observe(afterSpread, 0, content))).toEqual({ type: 'SpreadFaith', cityId: 621 });

    // Purify cooldown on city A does not block purifying city B
    const sPur = createGame(makeSetup(30));
    sPur.round = 4;
    const cA = sPur.players[0].headquartersCityId;
    const cB = 625;
    sPur.cities[cB] = createCity(cB, 0, findTileAtExactDistance(sPur, sPur.cities[cA].position, 2), false);
    sPur.expansion!.faith!.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineGold'], foundedRound: 1 };
    sPur.expansion!.faith!.pressure[cA] = { 1: 80 };
    sPur.expansion!.faith!.pressure[cB] = { 1: 60 };
    sPur.expansion!.faith!.purifiedAtRound![cA] = 3; // on cooldown until R6
    sPur.players[0].gold = 70;
    quietExpansionForActor(sPur, 0);
    refreshKnowledge(sPur, contentFor(sPur.setup));
    expect(planVerified(observe(sPur, 0, contentFor(sPur.setup)), queryFor(sPur)).command.action)
      .toEqual({ type: 'PurifyCity', cityId: cB });
  });

  test('F7: spread cost across peace (20/15), war via DeclareWar and CallToArms (29/30 & 22/23), legal peace recalculation, purify constant 40g', () => {
    for (const [tenets, peaceCost, warCost] of [
      [['shrineGold', 'harmony'] as [TenetId, TenetId], 20, 30],
      [['missionaries', 'shrineGold'] as [TenetId, TenetId], 15, 23],
    ] as const) {
      const state = createGame(makeSetup(30));
      const content = contentFor(state.setup);
      state.round = 3;
      const hq0 = state.players[0].headquartersCityId;
      const pos1 = findTileAtExactDistance(state, state.cities[hq0].position, 2);
      const pos2 = findTileAtExactDistance(state, state.cities[hq0].position, 2, [pos1]);
      const pos3 = findTileAtExactDistance(state, state.cities[hq0].position, 3, [pos1, pos2]);
      state.cities[630] = createCity(630, 1, pos1, false);
      state.cities[631] = createCity(631, 1, pos2, false);
      state.cities[632] = createCity(632, 1, pos3, false);
      state.units[830] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 830, 0, { ...pos1 }, content);
      state.units[831] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 831, 0, { ...pos2 }, content);
      state.units[832] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 832, 0, { ...pos3 }, content);

      const faith = state.expansion!.faith!;
      faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets, foundedRound: 1 };
      faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
      faith.cityFaith[hq0] = 0;
      faith.pressure[hq0] = { 0: 100 };
      faith.convertedAtRound![hq0] = 1;
      quietExpansionForActor(state, 0);
      refreshKnowledge(state, content);

      // Peace: costs peaceCost (20 or 15)
      const sPeace = structuredClone(state);
      sPeace.expansion!.civilization.players[0].offeringPoints = peaceCost;
      const pCmd = planFaithAction(observe(sPeace, 0, content));
      expect(pCmd).toEqual({ type: 'SpreadFaith', cityId: 630 });
      expect(ok(sPeace, 0, pCmd!).state.expansion!.civilization.players[0].offeringPoints).toBe(0);

      // Direct war: warCost - 1 does not spread; warCost spreads and deducts warCost
      const sWar = ok(structuredClone(state), 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
      sWar.expansion!.civilization.players[0].offeringPoints = warCost - 1;
      expect(planFaithAction(observe(sWar, 0, content))).toBeNull();
      sWar.expansion!.civilization.players[0].offeringPoints = warCost;
      const wCmd = planFaithAction(observe(sWar, 0, content));
      expect(wCmd).toEqual({ type: 'SpreadFaith', cityId: 630 });
      expect(ok(sWar, 0, wCmd!).state.expansion!.civilization.players[0].offeringPoints).toBe(0);

      // War via CallToArms join also applies war surcharge
      let sCta = structuredClone(state);
      sCta.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound = 1;
      sCta.activePlayerId = 1;
      sCta = ok(sCta, 1, { type: 'DeclareWar', targetPlayerId: 2 }).state;
      sCta.activePlayerId = 0;
      sCta = ok(sCta, 0, { type: 'RespondCallToArms', defenderId: 2, aggressorId: 1, join: true }).state;
      sCta.expansion!.civilization.players[0].offeringPoints = warCost - 1;
      expect(planFaithAction(observe(sCta, 0, content))).toBeNull();
      sCta.expansion!.civilization.players[0].offeringPoints = warCost;
      expect(planFaithAction(observe(sCta, 0, content))).toEqual({ type: 'SpreadFaith', cityId: 630 });

      // Legal peace restores base cost (on fresh unspread target 631)
      let sAfterPeace = structuredClone(sWar);
      sAfterPeace.round = sWar.round + 5;
      sAfterPeace = ok(sAfterPeace, 0, { type: 'MakePeace', targetPlayerId: 1 }).state;
      sAfterPeace.activePlayerId = 1;
      sAfterPeace = ok(sAfterPeace, 1, { type: 'RespondPeace', targetPlayerId: 0, accept: true }).state;
      sAfterPeace.activePlayerId = 0;
      sAfterPeace.expansion!.civilization.players[0].offeringPoints = peaceCost;
      const afterPeaceCmd = planFaithAction(observe(sAfterPeace, 0, content));
      expect(afterPeaceCmd).toEqual({ type: 'SpreadFaith', cityId: 630 });
      expect(ok(sAfterPeace, 0, afterPeaceCmd!).state.expansion!.civilization.players[0].offeringPoints).toBe(0);

      // Purify always stays 40g (70g threshold) even at war
      const sPurWar = structuredClone(sWar);
      sPurWar.expansion!.faith!.pressure[hq0] = { 0: 100, 1: 60 };
      sPurWar.players[0].gold = 70;
      const purRes = ok(sPurWar, 0, planVerified(observe(sPurWar, 0, content), queryFor(sPurWar)).command.action);
      expect(purRes.state.players[0].gold).toBe(30);
    }
  });

  test('D1: threat table excludes self/eliminated, tracks 74->75->84->85->74, never sums 40+40, prefers realtime faithProgress (incl. 0 conflict vs watch 85)', () => {
    const state = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 5;
    quietExpansionForActor(state, 0);
    // Eliminate seat 2
    eliminateCivilization(state, 2, content);
    refreshKnowledge(state, content);

    const makeView = (watch: NonNullable<PlayerView['expansion']>['victoryWatch'], faithProgress: Record<number, number>) => {
      const v = observe(state, 0, content);
      v.expansion!.victoryWatch = watch;
      v.expansion!.faith!.faithProgress = faithProgress;
      return v;
    };

    // Self (0) and eliminated (2) at 99% are excluded from trace.threats
    let r = planVerified(makeView([
      { playerId: 0, route: 'pokedex', percent: 99, round: 3 },
      { playerId: 2, route: 'pokedex', percent: 99, round: 3 },
    ], { 0: 99, 2: 99 }), queryFor(state));
    expect(r.trace.threats[0]).toBeUndefined();
    expect(r.trace.threats[2]).toBeUndefined();
    expect(r.trace.threats[1]).toMatchObject({ maxPercent: null, allianceBlockedByThreat: false, atUrgent85: false });

    // Transitions: 74 -> 75 -> 84 -> 85 -> 74
    for (const [pct, blocked, urgent] of [[74, false, false], [75, true, false], [84, true, false], [85, true, true], [74, false, false]] as const) {
      r = planVerified(makeView([{ playerId: 1, route: 'pokedex', percent: pct, round: 3 }], {}), queryFor(state));
      expect(r.trace.threats[1]).toMatchObject({ maxPercent: pct, allianceBlockedByThreat: blocked, atUrgent85: urgent, faithPriority: false });
    }

    // 40 + 40 across routes does NOT sum to 80
    r = planVerified(makeView([
      { playerId: 1, route: 'conquest', percent: 40, round: 3 },
      { playerId: 1, route: 'pokedex', percent: 40, round: 3 },
    ], {}), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({ maxPercent: 40, allianceBlockedByThreat: false, atUrgent85: false });

    // Realtime faithProgress 75 without watch alarm activates immediately
    r = planVerified(makeView([], { 1: 75 }), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({
      maxPercent: 75,
      faithPriority: true,
      allianceBlockedByThreat: true,
      atUrgent85: false,
      faithConflict: false,
      rawFaithProgress: 75,
      rawFaithWatchPercent: null,
    });
    expect(r.trace.threats[1]!.routes.faith).toEqual({ percent: 75, source: 'faithProgress', watchRound: null });

    // Missing realtime faithProgress falls back to victoryWatch
    r = planVerified(makeView([{ playerId: 1, route: 'faith', percent: 78, round: 4 }], {}), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({
      maxPercent: 78,
      faithPriority: true,
      allianceBlockedByThreat: true,
      faithConflict: false,
      rawFaithProgress: null,
      rawFaithWatchPercent: 78,
    });
    expect(r.trace.threats[1]!.routes.faith).toEqual({ percent: 78, source: 'victoryWatch', watchRound: 4 });

    // Realtime 0 vs watch 85 conflict: uses faithProgress 0, sets faithConflict=true, NO threat ban, NO urgent85!
    r = planVerified(makeView([{ playerId: 1, route: 'faith', percent: 85, round: 4 }], { 1: 0 }), queryFor(state));
    expect(r.trace.threats[1]).toMatchObject({
      maxPercent: 0,
      faithPriority: false,
      allianceBlockedByThreat: false,
      atUrgent85: false,
      faithConflict: true,
      rawFaithProgress: 0,
      rawFaithWatchPercent: 85,
      rawFaithWatchRound: 4,
    });
    expect(r.trace.threats[1]!.routes.faith).toEqual({ percent: 0, source: 'faithProgress', watchRound: 4 });
  });

  test('D2: three-player threat alliance block (A=75%, B=74%) rejects A, allows B, leaves outbound/existing alliance and trade intact', () => {
    const state = createGame(makeSetup(30, ['expansion', 'expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 3;
    // Keep only 1 own combat unit so era strategicAllianceBlock (< 2 combat) does not fire.
    state.units = {
      100: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100, 0, { ...state.cities[state.players[0].headquartersCityId].position }, content),
    };
    quietExpansionForActor(state, 0, { allowRelations: true });
    // Clear trade cooldowns / already trading so we can control proposals cleanly
    for (const rel of Object.values(state.expansion!.civilization.relations)) {
      rel.allianceLastProposalRound = null;
      rel.tradeSinceRound = 1;
    }
    refreshKnowledge(state, content);

    const alarms = [
      { playerId: 1, route: 'pokedex' as const, percent: 75, round: 2 },
      { playerId: 2, route: 'pokedex' as const, percent: 74, round: 2 },
    ];

    // 1. Inbound from A (1, 75%) -> Step 4 rejects A!
    const vInA = observe(state, 0, content);
    vInA.expansion!.victoryWatch = alarms;
    vInA.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceProposal = { proposerId: 1, proposedRound: 3 };
    let r = planVerified(vInA, queryFor(state));
    expect(r.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(r.trace.selected?.source).toBe('v30-alliance-reject-threat');

    // Compare without alarms -> accepts A!
    const vInANoAlarm = structuredClone(vInA);
    vInANoAlarm.expansion!.victoryWatch = [];
    expect(planVerified(vInANoAlarm, queryFor(state)).command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: true });

    // 2. Inbound from B (2, 74%) -> Step 7 accepts B!
    const vInB = observe(state, 0, content);
    vInB.expansion!.victoryWatch = alarms;
    vInB.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.allianceProposal = { proposerId: 2, proposedRound: 3 };
    r = planVerified(vInB, queryFor(state));
    expect(r.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 2, accept: true });
    expect(r.trace.stages.v30AllianceReject).toBe('checked-none');

    // 3. No inbound proposals -> skips A (blocked) and proposes alliance to B (74%)!
    const vProp = observe(state, 0, content);
    vProp.expansion!.victoryWatch = alarms;
    r = planVerified(vProp, queryFor(state));
    expect(r.command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 2 });

    // 4. Outbound proposal to A stays untouched (not cancelled/rejected); existing alliance with A is NOT dissolved; trade with A continues.
    const vExisting = observe(state, 0, content);
    vExisting.expansion!.victoryWatch = alarms;
    const relA = vExisting.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 1)!;
    relA.allianceSinceRound = 1;
    relA.tradeSinceRound = null;
    relA.tradeProposal = { proposerId: 1, proposedRound: 3 };
    r = planVerified(vExisting, queryFor(state));
    expect(r.command.action).toEqual({ type: 'RespondTrade', targetPlayerId: 1, accept: true });

    const vOutbound = observe(state, 0, content);
    vOutbound.expansion!.victoryWatch = alarms;
    vOutbound.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 1)!.allianceProposal = { proposerId: 0, proposedRound: 2 };
    vOutbound.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 2)!.allianceLastProposalRound = 3;
    r = planVerified(vOutbound, queryFor(state));
    expect(r.command.action.type).not.toBe('RespondAlliance');
    expect(r.command.action.type).not.toBe('DissolveAlliance');
  });

  test('D3: aggressive R1 by-handling-round (C4-4) blocks ProposeAlliance & rejects inbound, leaves trade untouched, unlocks R2 (or R12 after R1 reject), spares other personalities', () => {
    const baseState = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content = contentFor(baseState.setup);
    baseState.round = 1;
    // 1 combat unit each to avoid era strategicAllianceBlock.
    baseState.units = {
      100: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100, 0, { ...baseState.cities[baseState.players[0].headquartersCityId].position }, content),
      101: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 101, 1, { ...baseState.cities[baseState.players[1].headquartersCityId].position }, content),
      102: createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 102, 2, { ...baseState.cities[baseState.players[2].headquartersCityId].position }, content),
    };
    quietExpansionForActor(baseState, 0, { allowRelations: true });
    for (const rel of Object.values(baseState.expansion!.civilization.relations)) {
      rel.allianceLastProposalRound = null;
      rel.tradeSinceRound = 1;
    }
    refreshKnowledge(baseState, content);

    // Aggressive R1 with no inbound -> does NOT ProposeAlliance
    let r = planVerified(observe(baseState, 0, content), queryFor(baseState));
    expect(r.command.action.type).not.toBe('ProposeAlliance');
    expect(r.trace.round1Restriction.active).toBe(true);

    // Aggressive R1 with trade proposal only -> accepts trade!
    const sTrade = structuredClone(baseState);
    sTrade.expansion!.civilization.relations[relationKey(0, 1)].tradeSinceRound = null;
    sTrade.expansion!.civilization.relations[relationKey(0, 1)].tradeProposal = { proposerId: 1, proposedRound: 1 };
    r = planVerified(observe(sTrade, 0, content), queryFor(sTrade));
    expect(r.command.action).toEqual({ type: 'RespondTrade', targetPlayerId: 1, accept: true });

    // Aggressive R1 receives alliance proposal -> rejects in Step 4, locks through R11, opens at R12
    const sRej = structuredClone(baseState);
    sRej.expansion!.civilization.relations[relationKey(0, 1)].allianceProposal = { proposerId: 1, proposedRound: 1 };
    r = planVerified(observe(sRej, 0, content), queryFor(sRej));
    expect(r.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(r.trace.selected?.source).toBe('v30-alliance-reject-aggressive-r1');
    const afterRej = ok(sRej, 0, r.command.action).state;
    afterRej.expansion!.civilization.relations[relationKey(0, 2)].allianceLastProposalRound = 100; // isolate pair (0,1)
    afterRej.round = 11;
    expect(planVerified(observe(afterRej, 0, content), queryFor(afterRej)).command.action.type).not.toBe('ProposeAlliance');
    afterRej.round = 12;
    expect(planVerified(observe(afterRej, 0, content), queryFor(afterRej)).command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 1 });

    // Aggressive R2 without prior rejection -> proposes alliance normally
    const sR2 = structuredClone(baseState);
    sR2.round = 2;
    expect(planVerified(observe(sR2, 0, content), queryFor(sR2)).command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 1 });

    // Expansion & conservative in R1 have NO R1 ban -> propose alliance in R1
    for (const p of ['expansion', 'conservative'] as const) {
      const sOther = structuredClone(baseState);
      sOther.players[0].personality = p;
      r = planVerified(observe(sOther, 0, content), queryFor(sOther));
      expect(r.trace.round1Restriction.active).toBe(false);
      expect(r.command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 1 });
    }
  });

  test('D4: all three personalities §5.1 competition (84% vs 85%, with/without T) plus boundary checks (distance 5/6, dedup, no city, cooldown, allied, switch, no-era)', () => {
    for (const personality of ['aggressive', 'expansion', 'conservative'] as const) {
      // 84% with T -> SpreadFaith(T)
      const f84T = makeCompetitionFixture({ personality, withT: true, watchPercent: 84 });
      expect(viewSpreadTargetStatus(f84T.view, f84T.state.cities[f84T.cityTId]).ok).toBe(true);
      const r84T = planVerified(f84T.view, f84T.query);
      expect(r84T.command.action).toEqual({ type: 'SpreadFaith', cityId: f84T.cityTId });
      expect(r84T.trace.wars[1]).toMatchObject({ legacyEligible: true, urgentEligible: false, atUrgent85: false, addedOnlyByRouteA: false });
      expect(r84T.trace.selected?.source).toBe('faith-spread');
      expect(r84T.trace.stages.legacyPool).toBe('not-evaluated');

      // 84% without T -> legacy DeclareWar(1)
      const f84NoT = makeCompetitionFixture({ personality, withT: false, watchPercent: 84 });
      const r84NoT = planVerified(f84NoT.view, f84NoT.query);
      expect(r84NoT.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(r84NoT.trace.selected?.source).toBe('legacy-declare-war');
      expect(r84NoT.trace.stages.v30UrgentWar).toBe('checked-none');
      expect(r84NoT.trace.stages.legacyPool).toBe('selected');

      // 85% with T AND without T -> urgent DeclareWar(1) before Step 7 faith and Step 8 legacyPool
      for (const withT of [true, false]) {
        const f85 = makeCompetitionFixture({ personality, withT, watchPercent: 85 });
        if (withT) expect(viewSpreadTargetStatus(f85.view, f85.state.cities[f85.cityTId]).ok).toBe(true);
        const r85 = planVerified(f85.view, f85.query);
        expect(r85.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
        expect(r85.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
        expect(r85.trace.wars[1]).toMatchObject({ legacyEligible: true, urgentEligible: true, atUrgent85: true, addedOnlyByRouteA: false });
        expect(r85.trace.stages.v30UrgentWar).toBe('selected');
        expect(r85.trace.stages.faith).toBe('not-evaluated');
        expect(r85.trace.stages.legacyPool).toBe('not-evaluated');
      }

      // Distance 6 -> blocked at 85%
      const fDist6 = makeCompetitionFixture({ personality, withT: false, enemyCityDistance: 6, watchPercent: 85 });
      const rDist6 = planVerified(fDist6.view, fDist6.query);
      expect(rDist6.command.action.type).not.toBe('DeclareWar');
      expect(rDist6.trace.wars[1]?.reason).toBe('border-distance-exceeded');
    }

    // Dedup visible + remembered unit ID (counted once, not twice!)
    const fDedup = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, watchPercent: 85 });
    // Put the same 4 unit IDs (200..203) in view.units as well -> still N=4, M=5 passes 5000 >= 5000!
    for (let i = 0; i < 4; i++) {
      fDedup.view.units.push(createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...fDedup.enemyPos }, fDedup.content));
    }
    const rDedup = planVerified(fDedup.view, fDedup.query);
    expect(rDedup.trace.wars[1]?.knownEnemyCombatCount).toBe(4);
    expect(rDedup.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });

    // No known enemy city -> blocked
    const fNoCity = makeCompetitionFixture({ personality: 'aggressive', withT: false, watchPercent: 85 });
    fNoCity.view.cities = fNoCity.view.cities.filter(c => c.ownerId !== 1);
    delete fNoCity.view.knowledge.lastKnownCities[fNoCity.hq1Id];
    const rNoCity = planVerified(fNoCity.view, fNoCity.query);
    expect(rNoCity.command.action.type).not.toBe('DeclareWar');
    expect(rNoCity.trace.wars[1]?.reason).toBe('no-known-enemy-city-or-own-unit');

    // Peace cooldown 1 round short vs ready
    const fCool = makeCompetitionFixture({ personality: 'aggressive', withT: false, watchPercent: 85 });
    relationFor(fCool.view.diplomacy, 0, 1)!.cooldownUntilRound = fCool.view.round + 1;
    expect(planVerified(fCool.view, fCool.query).trace.wars[1]?.reason).toBe('peace-cooldown');
    relationFor(fCool.view.diplomacy, 0, 1)!.cooldownUntilRound = fCool.view.round;
    expect(planVerified(fCool.view, fCool.query).command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });

    // Allied -> never directly declares war
    const fAlly = makeCompetitionFixture({ personality: 'aggressive', withT: false, watchPercent: 85 });
    fAlly.view.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceSinceRound = 1;
    const rAlly = planVerified(fAlly.view, fAlly.query);
    expect(rAlly.command.action.type).not.toBe('DeclareWar');
    expect(rAlly.trace.wars[1]?.reason).toBe('allied');

    // Conservative switch off -> never declares
    const fConsOff = makeCompetitionFixture({ personality: 'conservative', withT: false, watchPercent: 85 });
    const rConsOff = planVerified(fConsOff.view, queryFor(fConsOff.state, { conservativeMayDeclareWar: false }));
    expect(rConsOff.command.action.type).not.toBe('DeclareWar');
    expect(rConsOff.trace.wars[1]?.reason).toBe('personality-prereq-unmet');

    // Expansion without era progression (synthetic no-era view) -> never declares
    const fExpNoEra = makeCompetitionFixture({ personality: 'expansion', withT: false, watchPercent: 85 });
    delete (fExpNoEra.view as PlayerView & { eraProgression?: EraProgression }).eraProgression;
    const rExpNoEra = planVerified(fExpNoEra.view, fExpNoEra.query);
    expect(rExpNoEra.command.action.type).not.toBe('DeclareWar');
    expect(rExpNoEra.trace.wars[1]?.reason).toBe('personality-prereq-unmet');
  });

  test('D5: skips illegal 90% (allied/cooldown) to select 85%, sorts by percent desc then id asc, deduplicates multi-route, permutation-invariant, beats T at 85%', () => {
    const f = makeCompetitionFixture({ personality: 'aggressive', withT: true, ownCombat: 5, enemyCombat: 4, watchPercent: 85 });
    const hq0 = f.state.cities[f.hq0Id];
    const hq2Id = f.state.players[2].headquartersCityId;
    const pos2 = findTileAtExactDistance(f.state, hq0.position, 5, [f.enemyPos]);
    f.state.cities[hq2Id].position = { ...pos2 };
    f.view.knowledge.lastKnownCities[hq2Id] = { ownerId: 2, position: { ...pos2 }, lastSeenRound: f.view.round, headquartersOf: 2 };
    // Make player 2 also have N=4
    for (let i = 0; i < 4; i++) {
      f.view.knowledge.lastKnownUnits[400 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 2, position: { ...pos2 }, lastSeenRound: f.view.round };
    }

    // 1. Player 1 at 90% allied, Player 2 at 85% eligible -> skips 1, declares on 2 (and beats T!).
    const vSkipAllied = structuredClone(f.view);
    vSkipAllied.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceSinceRound = 1;
    vSkipAllied.expansion!.victoryWatch = [
      { playerId: 1, route: 'pokedex', percent: 90, round: 1 },
      { playerId: 2, route: 'origin', percent: 85, round: 1 },
    ];
    let r = planVerified(vSkipAllied, f.query);
    expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
    expect(r.trace.wars[1]?.reason).toBe('allied');
    expect(r.trace.wars[2]?.rank).toBe(1);

    // 2. Player 1 at 90% on cooldown, Player 2 at 85% eligible -> skips 1, declares on 2.
    const vSkipCool = structuredClone(f.view);
    relationFor(vSkipCool.diplomacy, 0, 1)!.cooldownUntilRound = vSkipCool.round + 3;
    vSkipCool.expansion!.victoryWatch = [
      { playerId: 1, route: 'pokedex', percent: 90, round: 1 },
      { playerId: 2, route: 'origin', percent: 85, round: 1 },
    ];
    r = planVerified(vSkipCool, f.query);
    expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
    expect(r.trace.wars[1]?.reason).toBe('peace-cooldown');

    // 3. Both eligible: higher % wins (2 at 92% > 1 at 88% with two routes); tie breaks by lower playerId; shuffled input identical!
    const vBoth = structuredClone(f.view);
    vBoth.expansion!.victoryWatch = [
      { playerId: 1, route: 'pokedex', percent: 88, round: 1 },
      { playerId: 1, route: 'conquest', percent: 85, round: 1 },
      { playerId: 2, route: 'origin', percent: 92, round: 1 },
    ];
    const vBothShuffled = structuredClone(vBoth);
    vBothShuffled.expansion!.victoryWatch!.reverse();
    vBothShuffled.diplomacy.reverse();
    r = planVerified(vBoth, f.query);
    const rShuf = planVerified(vBothShuffled, f.query);
    expect(r.command).toEqual(rShuf.command);
    expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
    expect(r.trace.wars[1]?.maxThreatPercent).toBe(88);
    expect(r.trace.wars[1]?.rank).toBe(2);
    expect(r.trace.wars[2]?.rank).toBe(1);

    // Equal 88% -> lower playerId (1) wins
    const vTie = structuredClone(vBoth);
    vTie.expansion!.victoryWatch![2]!.percent = 88;
    expect(planVerified(vTie, f.query).command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
  });

  test('D6: W6 CallToArms takes precedence over Steps 3–8, triangular alliance join without betrayal gold, exact trust/ratio/league boundaries, skips stale requests', () => {
    let state = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 2;
    // Triangular alliance: actor 2 allied with both 0 (aggressor) and 1 (defender).
    state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    state.expansion!.civilization.relations[relationKey(1, 2)].trust = 20;
    state.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound = 1;
    state.players[2].gold = 10; // < 20 betrayal cost, yet CTA join must succeed with 0 gold penalty!
    state.activePlayerId = 0;
    state = ok(state, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    state.activePlayerId = 2;
    state.units = {};
    // Aggressor 0 has 5 known combat units
    const hq0Pos = state.cities[state.players[0].headquartersCityId].position;
    for (let i = 0; i < 5; i++) {
      state.units[700 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 700 + i, 0, { ...hq0Pos }, content);
    }
    const hq2Pos = state.cities[state.players[2].headquartersCityId].position;
    // Give actor 2 3 combat units
    for (let i = 0; i < 3; i++) {
      state.units[710 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 710 + i, 2, { ...hq2Pos }, content);
    }
    refreshKnowledge(state, content);
    for (let i = 0; i < 5; i++) {
      state.knowledge[2].lastKnownUnits[700 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 0, position: { ...hq0Pos }, lastSeenRound: state.round };
    }

    const baseView = observe(state, 2, content);
    // Even with both 0 and 1 at 90% threat and purify available, Step 2 CTA runs first!
    baseView.expansion!.victoryWatch = [
      { playerId: 0, route: 'pokedex', percent: 90, round: 1 },
      { playerId: 1, route: 'pokedex', percent: 90, round: 1 },
    ];
    baseView.expansion!.civilization.championship.nextRound = baseView.round + 11;

    // Conservative 3/5 (0.6 exact), trust 20, league +11 -> joins!
    const r = planVerified(baseView, queryFor(state));
    expect(r.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    expect(r.trace.stages.callToArms).toBe('selected');
    expect(r.trace.stages.v30Purify).toBe('not-evaluated');
    expect(r.trace.stages.v30UrgentWar).toBe('not-evaluated');
    // Execute join on authoritative state -> triangular alliance dissolved with 0 gold penalty!
    const joined = ok(state, 2, r.command.action).state;
    expect(joined.players[2].gold).toBe(10);
    expect(joined.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound).toBeNull();
    expect(relationFor(joined.diplomacy, 0, 2)?.status).toBe('war');

    // Conservative league window 0 and 10 -> refuses; 11 -> joins
    for (const delta of [0, 10]) {
      const vLeague = structuredClone(baseView);
      vLeague.expansion!.civilization.championship.nextRound = vLeague.round + delta;
      expect(planVerified(vLeague, queryFor(state)).command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });
    }

    // Trust 19 -> refuses
    const vTrust19 = structuredClone(baseView);
    vTrust19.expansion!.civilization.relations.find(rel => rel.targetPlayerId === 1)!.trust = 19;
    expect(planVerified(vTrust19, queryFor(state)).command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });

    // Ratio boundary: conservative/expansion 2/5 refuses, 3/5 joins; aggressive 1/5 refuses, 2/5 joins!
    const v2of5 = structuredClone(baseView);
    v2of5.units = v2of5.units.filter(u => u.id !== 712);
    delete v2of5.knowledge.lastKnownUnits[712];
    expect(planVerified(v2of5, queryFor(state)).command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });
    v2of5.economy.player.personality = 'aggressive';
    expect(planVerified(v2of5, queryFor(state)).command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
    v2of5.units = v2of5.units.filter(u => u.id !== 711); // 1/5
    delete v2of5.knowledge.lastKnownUnits[711];
    expect(planVerified(v2of5, queryFor(state)).command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: false });

    // Stale/wrong-ally request skipped, first active request chosen in original array order
    const vMulti = structuredClone(baseView);
    vMulti.expansion!.civilization.callToArms = [
      { allyId: 1, aggressorId: 0, defenderId: 2, round: 1 }, // wrong ally
      { allyId: 2, aggressorId: 2, defenderId: 1, round: 1 }, // invalid self aggressor
      { allyId: 2, aggressorId: 0, defenderId: 1, round: 2 }, // valid
    ];
    expect(planVerified(vMulti, queryFor(state)).command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 0, join: true });
  });

  test('D7: §5.1 exact 10-city proof — Purify(C) first, then 84->49 (85%->71%) vs 85->50 (stays 85%) with/without T, plus 49/50, 69/70, cooldown controls', () => {
    const buildD7 = (withT: boolean, cPressure: number, cFollowsB = true) => {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5 });
      const { state, content, hq0Id, hq1Id, cityTId, enemyPos } = f;
      const hq0 = state.cities[hq0Id];
      const hq2Id = state.players[2].headquartersCityId;

      // Place own city C at distance >= 9 from BOTH S (hq0) and T so C cannot steal SpreadFaith from T!
      const posC = findLandTile(
        state,
        pos => hexDistance(pos, hq0.position, state.map) >= 9 && hexDistance(pos, state.cities[cityTId].position, state.map) >= 9,
      );
      const cityCId = 550;
      state.cities[cityCId] = createCity(cityCId, 0, posC, false);

      // Add 4 more cities for P1 (total P1 cities = hq1 + 4 = 5) and 1 more city for P2 (total P2 cities = 2).
      // Total counting cities = P0(S, T, C = 3) + P1(5) + P2(2) = 10 -> faithWinCount(10) = ceil(6.5) = 7!
      const extraP1Ids = [560, 561, 562, 563];
      for (const cid of extraP1Ids) {
        const pos = findLandTile(state, p => hexDistance(p, hq0.position, state.map) >= 9 && hexDistance(p, enemyPos, state.map) >= 2);
        state.cities[cid] = createCity(cid, 1, pos, false);
      }
      const extraP2Id = 570;
      const posP2 = findLandTile(state, p => hexDistance(p, hq0.position, state.map) >= 9);
      state.cities[extraP2Id] = createCity(extraP2Id, 2, posP2, false);
      expect(Object.keys(state.cities)).toHaveLength(10);

      // Opponent 1 (乙) founds faith 1 and has 6 cities following faith 1:
      // If cFollowsB=true: hq1 + 4 extra P1 + C = 6 -> floor(600/7) = 85%.
      // If cFollowsB=false (pressure 49 control): hq1 + 4 extra P1 + extraP2 = 6 -> still 85%!
      const faith = state.expansion!.faith!;
      faith.faiths[1] = { founderId: 1, legend: 'groudon', tenets: ['zealots', 'shrineFood'], foundedRound: 1 };
      for (const cid of [hq1Id, ...extraP1Ids]) {
        faith.cityFaith[cid] = 1;
        faith.pressure[cid] = { 1: 100 };
      }
      if (cFollowsB) {
        faith.cityFaith[cityCId] = 1;
      } else {
        faith.cityFaith[extraP2Id] = 1;
        faith.pressure[extraP2Id] = { 1: 100 };
      }
      faith.pressure[cityCId] = { 1: cPressure };
      state.players[0].gold = 70;

      // Ensure 71% drop won't trigger ProposeAlliance(1) or MakeOffering(C).
      quietExpansionForActor(state, 0);
      refreshKnowledge(state, content);
      // Keep enemy HQ + 4 enemy combat units known to actor 0
      state.knowledge[0].lastKnownCities[hq1Id] = { ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round, headquartersOf: 1 };
      for (let i = 0; i < 4; i++) {
        state.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round };
      }
      expect(faithVictory(state, 1, content).target).toBe(7);
      expect(faithVictory(state, 1, content).followers).toBe(6);
      expect(faithVictory(state, 1, content).percent).toBe(85);
      // Verify C is unreachable as a spread target
      const v0 = observe(state, 0, content);
      expect(viewSpreadTargetStatus(v0, state.cities[cityCId]).ok).toBe(false);
      if (withT) expect(viewSpreadTargetStatus(v0, state.cities[cityTId]).ok).toBe(true);

      return { state, content, query: queryFor(state), cityTId, cityCId, hq2Id };
    };

    // §5.1 four-row matrix (84->49 detach to 71% vs 85->50 stay at 85%, each with/without T)
    for (const [cPressure, expectedDetached, expectedPctAfter] of [[84, true, 71], [85, false, 85]] as const) {
      for (const withT of [true, false]) {
        const d7 = buildD7(withT, cPressure);
        const v1 = observe(d7.state, 0, d7.content);
        expect(v1.expansion!.faith!.faithProgress![1]).toBe(85);

        // Command 1: PurifyCity(C)
        const step1Plan = planVerified(v1, d7.query);
        expect(step1Plan.command.action).toEqual({ type: 'PurifyCity', cityId: d7.cityCId });
        expect(step1Plan.trace.selected?.source).toBe('v30-purify-faith-priority');
        const res1 = ok(d7.state, 0, step1Plan.command.action);
        expect(res1.state.players[0].gold).toBe(30);
        expect(res1.state.expansion!.civilization.players[0].offeringPoints).toBe(withT ? 20 : 19);
        expect(res1.events.map(e => e.payload)).toContainEqual(expect.objectContaining({
          type: 'CityPurified', cityId: d7.cityCId, detached: expectedDetached,
        }));

        // Command 2 on fresh view (same round, next commandSeq!)
        const v2 = observe(res1.state, 0, d7.content);
        expect(v2.round).toBe(v1.round);
        expect(v2.commandSeq).toBe(v1.commandSeq + 1);
        expect(v2.expansion!.faith!.faithProgress![1]).toBe(expectedPctAfter);
        expect(v2.expansion!.faith!.purifyReadyAtRound![d7.cityCId]).toBe(v1.round + 3);
        const step2Plan = planVerified(v2, d7.query);

        if (expectedDetached) {
          expect(step2Plan.trace.threats[1]).toMatchObject({ maxPercent: 71, allianceBlockedByThreat: false, atUrgent85: false });
          if (withT) {
            expect(step2Plan.command.action).toEqual({ type: 'SpreadFaith', cityId: d7.cityTId });
            expect(step2Plan.trace.selected?.source).toBe('faith-spread');
            expect(step2Plan.trace.stages.v30UrgentWar).toBe('checked-none');
            expect(step2Plan.trace.stages.legacyPool).toBe('not-evaluated');
          } else {
            expect(step2Plan.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
            expect(step2Plan.trace.selected?.source).toBe('legacy-declare-war');
            expect(step2Plan.trace.stages.v30UrgentWar).toBe('checked-none');
            expect(step2Plan.trace.stages.legacyPool).toBe('selected');
          }
        } else {
          expect(step2Plan.trace.threats[1]).toMatchObject({ maxPercent: 85, allianceBlockedByThreat: true, atUrgent85: true });
          expect(step2Plan.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
          expect(step2Plan.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
          expect(step2Plan.trace.stages.v30UrgentWar).toBe('selected');
          expect(step2Plan.trace.stages.faith).toBe('not-evaluated');
          expect(step2Plan.trace.stages.legacyPool).toBe('not-evaluated');
        }
      }
    }

    // Controls: pressure 49 (with 6 other cities keeping 85%), gold 69, or purify on cooldown -> skips Step 3 and immediately runs Step 5 urgent war!
    const d49 = buildD7(true, 49, false);
    const r49 = planVerified(observe(d49.state, 0, d49.content), d49.query);
    expect(r49.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r49.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');

    const d69 = buildD7(true, 84, true);
    d69.state.players[0].gold = 69;
    const r69 = planVerified(observe(d69.state, 0, d69.content), d69.query);
    expect(r69.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r69.trace.cities[d69.cityCId]?.purify?.reason).toBe('below-gold-reserve');

    const dCool = buildD7(true, 84, true);
    dCool.state.expansion!.faith!.purifiedAtRound![dCool.cityCId] = dCool.state.round - 1;
    const rCool = planVerified(observe(dCool.state, 0, dCool.content), dCool.query);
    expect(rCool.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(rCool.trace.cities[dCool.cityCId]?.purify?.viewStatus).toMatchObject({ ok: false, reason: 'purify-cooldown' });
  });

  test('X1: missing expansion, v27/v28/v29 legacy chain, entry guards (outcome/inactive/eliminated), hidden-state invariance', () => {
    // 1. v27, v28, v29 never evaluate v30 Steps 3–5
    for (const version of [27, 28, 29] as const) {
      const s = createGame(makeSetup(version));
      const v = observe(s, 0, contentFor(s.setup));
      const { trace } = planVerified(v, queryFor(s));
      expect(trace.context.isV30).toBe(false);
      expect(trace.stages.v30Purify).toBe('not-evaluated');
      expect(trace.stages.v30AllianceReject).toBe('not-evaluated');
      expect(trace.stages.v30UrgentWar).toBe('not-evaluated');
    }

    // 2. v30 without expansion skips Steps 3–5 cleanly
    const sNoExp = createGame({
      seed: 2027, width: 24, height: 16, roundLimit: 100, gameplayVersion: 30,
      players: [
        { id: 0, controller: 'ai', personality: 'aggressive' },
        { id: 1, controller: 'ai', personality: 'expansion' },
      ],
    });
    const vNoExp = observe(sNoExp, 0, contentFor(sNoExp.setup));
    vNoExp.expansion = undefined;
    const rNoExp = planVerified(vNoExp, queryFor(sNoExp));
    expect(rNoExp.trace.stages.v30Purify).toBe('not-evaluated');
    expect(rNoExp.trace.stages.v30AllianceReject).toBe('not-evaluated');
    expect(rNoExp.trace.stages.v30UrgentWar).toBe('not-evaluated');

    // 3. Entry guards: outcome, non-active player, eliminated player -> EndTurn at entryGuard, everything after not-evaluated
    const f = makeCompetitionFixture({ personality: 'aggressive', withT: true, watchPercent: 90 });
    for (const mutate of [
      (v: PlayerView) => { v.outcome = { kind: 'score', winners: [0], round: 2, ranking: [] }; },
      (v: PlayerView) => { v.activePlayerId = 1; },
      (v: PlayerView) => { v.economy.player.eliminated = true; },
    ]) {
      const v = structuredClone(f.view);
      mutate(v);
      const r = planVerified(v, f.query);
      expect(r.command.action).toEqual({ type: 'EndTurn' });
      expect(r.trace.stages.entryGuard).toBe('selected');
      expect(r.trace.stages.dedication).toBe('not-evaluated');
      expect(r.trace.stages.v30Purify).toBe('not-evaluated');
      expect(r.trace.stages.v30UrgentWar).toBe('not-evaluated');
    }

    // 4. Hidden state changes (enemy gold, unseen enemy units) produce identical view & identical command
    const sA = structuredClone(f.state);
    const sB = structuredClone(f.state);
    sB.players[1].gold = 9999;
    const farHidden = findLandTile(sB, pos => hexDistance(pos, sB.cities[f.hq0Id].position, sB.map) >= 10);
    sB.units[999] = createMapUnit({ kind: 'pokemon', speciesId: 'dragonite' }, 999, 1, farHidden, f.content);
    const vA = observe(sA, 0, f.content);
    const vB = observe(sB, 0, f.content);
    expect(vA).toEqual(vB);
    expect(planVerified(vA, f.query).command).toEqual(planVerified(vB, f.query).command);
  });

  // =========================================================================
  // Part 2: New 17 scenarios (N1–N17)
  // =========================================================================

  test('N1: existing war with C (<5 rounds, no peace proposal) does not block 84% legacy or 85% urgent war on B', () => {
    for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, watchPercent: pct });
      const pair02 = relationFor(f.view.diplomacy, 0, 2)!;
      pair02.status = 'war';
      pair02.changedAtRound = f.view.round; // < 5 rounds -> no MakePeace(2)
      pair02.proposal = null;
      f.view.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.atPeace = false;
      const r = planVerified(f.view, f.query);
      expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(r.trace.selected?.source).toBe(expectedSource);
    }
  });

  test('N2: N=0 (zero scouted enemy combat) preserves eligibility at both 84% and 85% for M=1, M=0 with near logistics, M=2; no near unit blocks both', () => {
    for (const mode of ['m1', 'm0-logistics', 'm2', 'no-near-unit'] as const) {
      for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
        const ownCombat = mode === 'm1' ? 1 : mode === 'm2' ? 2 : 0;
        const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat, enemyCombat: 0, enemyCityDistance: 5, watchPercent: pct });
        if (mode === 'm0-logistics') {
          const hq0Pos = f.state.cities[f.hq0Id].position;
          const settler = createMapUnit({ kind: 'logistics', role: 'settler' }, 950, 0, { ...hq0Pos }, f.content);
          settler.actionLeft = 0;
          f.view.units.push(settler);
        }
        const r = planVerified(f.view, f.query);
        if (mode === 'no-near-unit') {
          expect(r.command.action.type).not.toBe('DeclareWar');
          expect(r.trace.wars[1]?.legacyEligible).toBe(false);
          expect(r.trace.wars[1]?.urgentEligible).toBe(false);
        } else {
          expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
          expect(r.trace.selected?.source).toBe(expectedSource);
          expect(r.trace.wars[1]?.knownEnemyCombatCount).toBe(0);
          expect(r.trace.wars[1]?.legacyEligible).toBe(true);
        }
      }
    }
  });

  test('N3: logistics unit within border distance 4 (while 5 pokemon are at distance 6) preserves eligibility at 84% and 85%; moving settler to 6 blocks both', () => {
    for (const settlerDist of [4, 6] as const) {
      for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
        const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 6, watchPercent: pct });
        const settlerPos = findTileAtExactDistance(f.state, f.enemyPos, settlerDist);
        const settler = createMapUnit({ kind: 'logistics', role: 'settler' }, 955, 0, { ...settlerPos }, f.content);
        settler.actionLeft = 0;
        f.view.units.push(settler);
        const r = planVerified(f.view, f.query);
        if (settlerDist === 4) {
          expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
          expect(r.trace.selected?.source).toBe(expectedSource);
          expect(r.trace.wars[1]?.nearestKnownCityDistance).toBe(4);
        } else {
          expect(r.command.action.type).not.toBe('DeclareWar');
          expect(r.trace.wars[1]?.nearestKnownCityDistance).toBe(6);
        }
      }
    }
  });

  test('N4: conservative championship window (10 vs 11 rounds) does NOT block direct war at 84% or 85% (window stays CTA-only in D6)', () => {
    for (const leagueDelta of [10, 11] as const) {
      for (const [pct, expectedSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
        const f = makeCompetitionFixture({ personality: 'conservative', withT: false, ownCombat: 8, enemyCombat: 4, enemyCityDistance: 5, watchPercent: pct });
        f.view.expansion!.civilization.championship.victory = null;
        f.view.expansion!.civilization.championship.nextRound = f.view.round + leagueDelta;
        const r = planVerified(f.view, f.query);
        expect(r.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
        expect(r.trace.selected?.source).toBe(expectedSource);
      }
    }
  });

  test('N5: multi-front same-round — A=85% (id 1) + B=84% vs B=85% (id 2): both fronts declared in same round without losing B or re-declaring A', () => {
    for (const [bPct, expectedBSource] of [[84, 'legacy-declare-war'], [85, 'v30-urgent-war-legacy-promoted']] as const) {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5 });
      const { state, content, hq0Id, hq1Id, enemyPos } = f;
      const hq0 = state.cities[hq0Id];
      const hq2Id = state.players[2].headquartersCityId;
      const pos2 = findTileAtExactDistance(state, hq0.position, 5, [enemyPos]);
      state.cities[hq2Id].position = { ...pos2 };
      // Give P2 4 pokemon too, ensure P1 and P2 are not allied
      for (let i = 0; i < 4; i++) {
        state.units[320 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 320 + i, 2, { ...pos2 }, content);
      }
      state.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = null;
      // Set victoryWatch alarms directly on state via pokedex progress isn't needed for seq q+1 if we use faithProgress or watch;
      // Use real state victoryWatch + faithProgress cleanly by setting real faithProgress on B? Easier: set victoryWatch on observed views
      // across real step() so seq q -> seq q+1 is authentic!
      refreshKnowledge(state, content);
      state.knowledge[0].lastKnownCities[hq1Id] = { ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round, headquartersOf: 1 };
      state.knowledge[0].lastKnownCities[hq2Id] = { ownerId: 2, position: { ...pos2 }, lastSeenRound: state.round, headquartersOf: 2 };
      for (let i = 0; i < 4; i++) {
        state.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...enemyPos }, lastSeenRound: state.round };
        state.knowledge[0].lastKnownUnits[320 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 2, position: { ...pos2 }, lastSeenRound: state.round };
      }

      const alarms = [
        { playerId: 1, route: 'pokedex' as const, percent: 85, round: 1 },
        { playerId: 2, route: 'pokedex' as const, percent: bPct, round: 1 },
      ];

      // Seq q: urgent declares A (1)
      const v1 = observe(state, 0, content);
      v1.expansion!.victoryWatch = alarms;
      const r1 = planVerified(v1, queryFor(state));
      expect(r1.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(r1.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');

      // Apply real step and re-observe at seq q+1 (same round!)
      const s2 = ok(state, 0, r1.command.action).state;
      expect(s2.round).toBe(state.round);
      expect(s2.commandSeq).toBe(state.commandSeq + 1);
      const v2 = observe(s2, 0, content);
      v2.expansion!.victoryWatch = alarms;
      const r2 = planVerified(v2, queryFor(s2));
      expect(r2.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 2 });
      expect(r2.trace.selected?.source).toBe(expectedBSource);
      // Confirm A (1) is now at war and never re-declared
      expect(r2.trace.wars[1]?.baseStatus).toBe('war');
      expect(r2.trace.wars[1]?.urgentEligible).toBe(false);
    }
  });

  test('N6: Route B strictly keeps original strength thresholds — ZERO new wars from lowered multiplier (agg 3/4/5, exp 5/6/7/8, cons 6/7/8 at 84% vs 85%)', () => {
    const cases: Array<{ personality: AiPersonality; counts: number[]; legacyMin: number }> = [
      { personality: 'aggressive', counts: [3, 4, 5], legacyMin: 5 },
      { personality: 'expansion', counts: [5, 6, 7, 8], legacyMin: 8 },
      { personality: 'conservative', counts: [6, 7, 8], legacyMin: 8 },
    ];
    let lostLegacyOn85 = 0;
    let addedByLoweredMultiplier = 0;

    for (const { personality, counts, legacyMin } of cases) {
      for (const ownCombat of counts) {
        const f84 = makeCompetitionFixture({ personality, withT: false, ownCombat, enemyCombat: 4, enemyCityDistance: 5, watchPercent: 84 });
        const f85 = makeCompetitionFixture({ personality, withT: false, ownCombat, enemyCombat: 4, enemyCityDistance: 5, watchPercent: 85 });
        const r84 = planVerified(f84.view, f84.query);
        const r85 = planVerified(f85.view, f85.query);

        const declared84 = r84.command.action.type === 'DeclareWar';
        const declared85 = r85.command.action.type === 'DeclareWar';
        expect(declared84).toBe(ownCombat >= legacyMin);
        expect(declared85).toBe(ownCombat >= legacyMin);
        expect(r85.trace.wars[1]?.addedOnlyByRouteA).toBe(false);

        if (declared84 && !declared85) lostLegacyOn85++;
        if (!declared84 && declared85) addedByLoweredMultiplier++;
        if (declared85) {
          expect(r85.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
        } else {
          expect(r85.trace.wars[1]?.reason).toBe('insufficient-strength');
        }
      }
    }
    expect(lostLegacyOn85).toBe(0);
    expect(addedByLoweredMultiplier).toBe(0);
  });

  test('N7: W6 reparations demand recomputes after Step 3 Purify (70->30g -> maxPay 18: accepts 18, rejects 19 & 31; control without purify accepts all three)', () => {
    const buildReparationState = (withPurify: boolean, demandGold: number) => {
      const state = createGame(makeSetup(30, ['expansion', 'aggressive', 'conservative']));
      const content = contentFor(state.setup);
      state.round = 6;
      const hq0 = state.players[0].headquartersCityId;
      const hq0Pos = state.cities[hq0].position;
      const pair01 = relationFor(state.diplomacy, 0, 1)!;
      pair01.status = 'war';
      pair01.changedAtRound = 1;
      pair01.citiesLostSinceWar[0] = 1;
      pair01.proposal = { proposerId: 1, recipientId: 0, reparations: { payerId: 0, gold: demandGold, escrowed: false } };

      // Disadvantaged: M=2 vs N=4 (2/4 < 0.7), lost 1 city
      state.units = {};
      for (let i = 0; i < 2; i++) {
        state.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...hq0Pos }, content);
      }
      const enemyPos = findTileAtExactDistance(state, hq0Pos, 2);
      for (let i = 0; i < 4; i++) {
        state.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...enemyPos }, content);
      }
      state.players[0].gold = 70;
      if (withPurify) {
        state.expansion!.faith!.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
        state.expansion!.faith!.pressure[hq0] = { 2: 60 };
      }
      quietExpansionForActor(state, 0);
      refreshKnowledge(state, content);
      return { state, content, query: queryFor(state), hq0 };
    };

    for (const [demand, expectedWithPurify] of [[18, true], [19, false], [31, false]] as const) {
      // With purify: Step 3 purifies (70->30), next command RespondPeace accepts 18, rejects 19 & 31
      const sPur = buildReparationState(true, demand);
      const r1 = planVerified(observe(sPur.state, 0, sPur.content), sPur.query);
      expect(r1.command.action).toEqual({ type: 'PurifyCity', cityId: sPur.hq0 });
      const afterPur = ok(sPur.state, 0, r1.command.action).state;
      expect(afterPur.players[0].gold).toBe(30);
      const r2 = planVerified(observe(afterPur, 0, sPur.content), queryFor(afterPur));
      expect(r2.command.action).toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: expectedWithPurify });
      expect(r2.trace.selected?.source).toBe('legacy-respond-peace');

      // Control without purify: 70g -> maxPay = floor(70*60/100) = 42 -> accepts 18, 19, and 31!
      const sNoPur = buildReparationState(false, demand);
      const rNoPur = planVerified(observe(sNoPur.state, 0, sNoPur.content), sNoPur.query);
      expect(rNoPur.command.action).toEqual({ type: 'RespondPeace', targetPlayerId: 1, accept: true });
    }
  });

  test('N8: §3.0 full priority order (Dedication -> CallToArms -> Promotion -> Purify -> BlockedReject -> UrgentWar -> Policy) + 90g purify prevents 30g paid swap + urgent war precedes free policy', () => {
    const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, watchPercent: 85 });
    const { state, content, hq0Id } = f;

    // 1. Verify exact step-by-step order with synthetic overlapping triggers:
    const vAll = structuredClone(f.view);
    // Add blocked inbound alliance from player 2 (75%)
    vAll.expansion!.victoryWatch = [
      { playerId: 1, route: 'pokedex', percent: 85, round: 1 },
      { playerId: 2, route: 'origin', percent: 75, round: 1 },
    ];
    vAll.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.allianceProposal = { proposerId: 2, proposedRound: 2 };
    // Add eligible purify on hq0 with 90g
    vAll.economy.player.gold = 90;
    vAll.expansion!.faith!.ownCityForeignPressure![hq0Id] = [{ founderId: 2, legend: 'kyogre', pressure: 60 }];
    // Add promotion on unit 100
    vAll.expansion!.promotions!.units[100] = { merit: 100, traits: [] };
    const vWithAll = structuredClone(vAll);
    // Add dedication pending
    vWithAll.expansion!.eraHonors!.dedication = { pending: 1, heroic: false, chosen: [], progress: {} };
    expect(planVerified(vWithAll, f.query).command.action.type).toBe('ChooseDedication');

    // Clear dedication -> CallToArms beats Promotion!
    vWithAll.expansion!.eraHonors!.dedication!.pending = 0;
    vWithAll.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.allianceSinceRound = 1;
    relationFor(vWithAll.diplomacy, 1, 2)!.status = 'war';
    vWithAll.expansion!.civilization.callToArms = [{ allyId: 0, aggressorId: 1, defenderId: 2, round: 2 }];
    expect(planVerified(vWithAll, f.query).command.action.type).toBe('RespondCallToArms');

    // Clear CTA -> Promotion beats Purify!
    vWithAll.expansion!.civilization.callToArms = [];
    vWithAll.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.allianceSinceRound = null;
    relationFor(vWithAll.diplomacy, 1, 2)!.status = 'peace';
    expect(planVerified(vWithAll, f.query).command.action.type).toBe('PromoteUnit');

    // Clear Promotion -> Purify beats BlockedReject & UrgentWar!
    vWithAll.expansion!.promotions!.units[100] = { merit: 0, traits: [] };
    expect(planVerified(vWithAll, f.query).command.action).toEqual({ type: 'PurifyCity', cityId: hq0Id });

    // Clear Purify -> BlockedReject beats UrgentWar!
    vWithAll.expansion!.faith!.ownCityForeignPressure![hq0Id] = [];
    expect(planVerified(vWithAll, f.query).command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 2, accept: false });

    // Clear BlockedReject -> UrgentWar beats Policy!
    vWithAll.expansion!.civilization.relations.find(r => r.targetPlayerId === 2)!.allianceProposal = null;
    vWithAll.expansion!.policies!.adopted = ['gymCode'];
    vWithAll.expansion!.policies!.unlockedPolicies = ['gymChallenge', 'harvestFestival', 'researchGrant'];
    vWithAll.expansion!.policies!.slotted = [];
    vWithAll.expansion!.policies!.swapCost = 0; // free policy available!
    const rWar = planVerified(vWithAll, f.query);
    expect(rWar.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(rWar.trace.stages.v30UrgentWar).toBe('selected');
    expect(rWar.trace.stages.policy).toBe('not-evaluated');

    // 2. 90g with eligible purify AND paid policy slot gain (swapCost 30, threshold 30+60=90):
    //    Step 3 purifies first (90->50g), next command CANNOT pay 30g for policy swap!
    const s90 = structuredClone(state);
    s90.players[0].gold = 90;
    s90.expansion!.faith!.faiths[2] = { founderId: 2, legend: 'kyogre', tenets: ['harmony', 'shrineFood'], foundedRound: 1 };
    s90.expansion!.faith!.pressure[hq0Id] = { 0: 100, 2: 60 };
    s90.expansion!.policies![0].adopted = ['gymCode'];
    s90.expansion!.policies![0].slotted = [];
    s90.expansion!.policies![0].freeSwap = false; // swapCost = 30 -> needs 90g
    const p1 = planVerified(observe(s90, 0, content), queryFor(s90));
    expect(p1.command.action).toEqual({ type: 'PurifyCity', cityId: hq0Id });
    const s50 = ok(s90, 0, p1.command.action).state;
    expect(s50.players[0].gold).toBe(50);
    const p2 = planVerified(observe(s50, 0, content), queryFor(s50));
    expect(p2.command.action.type).not.toBe('SetPolicies');

    // 3. Free policy + urgent war -> declares war first, then next command recomputes policy with atWar = true!
    const sFreePol = structuredClone(state);
    sFreePol.expansion!.policies![0].adopted = ['gymCode'];
    sFreePol.expansion!.policies![0].slotted = [];
    sFreePol.expansion!.policies![0].freeSwap = true;
    const vFree1 = observe(sFreePol, 0, content);
    vFree1.expansion!.victoryWatch = [{ playerId: 1, route: 'pokedex', percent: 85, round: 1 }];
    const pf1 = planVerified(vFree1, queryFor(sFreePol));
    expect(pf1.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    const sAfterWar = ok(sFreePol, 0, pf1.command.action).state;
    const pf2 = planVerified(observe(sAfterWar, 0, content), queryFor(sAfterWar));
    expect(pf2.command.action.type).toBe('SetPolicies');
    expect(pf2.trace.stages.policy).toBe('selected');
  });

  test('N9: urgent war precedes contest season (dist 3 excluded vs dist 4 allowed after war), plus independent confluence inputs 70->69g and dist 5->6', () => {
    for (const enemyUnitDist of [3, 4] as const) {
      const f = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5 });
      const { state, content, hq0Id } = f;
      const hq0Pos = state.cities[hq0Id].position;
      // Place all 4 visible enemy units at exact distance `enemyUnitDist` from own pokemon at hq0, and make them visible via an own scout!
      const ePos = findTileAtExactDistance(state, hq0Pos, enemyUnitDist);
      for (let i = 0; i < 4; i++) {
        state.units[200 + i].position = { ...ePos };
      }
      // Make ePos visible by setting unit 100 vision or placing a nearby unit? Better: keep own units at hq0 (vision 2)
      // and give unit 100 at hq0, plus put a non-pokemon scout or check visible tiles; actually wait:
      // In `contest-season-plan.ts:47-48`, `front` is ALL visible enemy units (`view.units.filter(...)`),
      // and `entrant` picks ANY own pokemon within 8 of own city whose distance to EVERY unit in `front` is >= 4!
      // If we put a logistics unit near `ePos` to reveal `ePos`, all 5 own pokemon at `hq0Pos` are at distance `enemyUnitDist` from `ePos`!
      const scoutPos = findTileAtExactDistance(state, ePos, 1, [hq0Pos]);
      state.units[190] = createMapUnit({ kind: 'logistics', role: 'settler' }, 190, 0, scoutPos, content);
      state.units[190].actionLeft = 0;

      // Open a contest season (round 45 is the first season window) where own pokemon at hq0 are legally eligible to EnterContest!
      state.round = 45;
      state.expansion!.contests![0].halls = [hq0Id];
      state.expansion!.contests![0].showReadyAtRound = 999; // isolate contestSeason from regular HoldContest
      state.expansion!.contestSeasons!.entries = {};
      for (const rel of Object.values(state.expansion!.civilization.relations)) {
        rel.allianceLastProposalRound = state.round;
      }
      for (let i = 0; i < 5; i++) state.units[100 + i].actionLeft = 1;
      refreshKnowledge(state, content);
      state.knowledge[0].lastKnownCities[f.hq1Id] = { ownerId: 1, position: { ...f.enemyPos }, lastSeenRound: state.round, headquartersOf: 1 };
      for (let i = 0; i < 4; i++) {
        state.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...ePos }, lastSeenRound: state.round };
      }

      const v1 = observe(state, 0, content);
      v1.expansion!.victoryWatch = [{ playerId: 1, route: 'pokedex', percent: 85, round: 1 }];
      expect(v1.units.some(u => u.ownerId === 1 && hexDistance(u.position, hq0Pos, v1.map) === enemyUnitDist)).toBe(true);

      // Command 1: urgent war FIRST (before contest season!)
      const r1 = planVerified(v1, queryFor(state));
      expect(r1.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
      expect(r1.trace.stages.v30UrgentWar).toBe('selected');
      expect(r1.trace.stages.contestSeason).toBe('not-evaluated');

      // Command 2 after war: dist 3 excluded from EnterContest; dist 4 still enters!
      const s2 = ok(state, 0, r1.command.action).state;
      const r2 = planVerified(observe(s2, 0, content), queryFor(s2));
      if (enemyUnitDist === 3) {
        expect(r2.command.action.type).not.toBe('EnterContest');
      } else {
        expect(r2.command.action.type).toBe('EnterContest');
        expect(r2.trace.stages.contestSeason).toBe('selected');
      }
    }

    // Independent confluence inputs: gold 70->69 drops purify; nearest unit dist 5->6 drops urgent war!
    const fConf = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 5, watchPercent: 85 });
    fConf.view.expansion!.faith!.ownCityForeignPressure![fConf.hq0Id] = [{ founderId: 2, legend: 'kyogre', pressure: 60 }];
    fConf.view.economy.player.gold = 70;
    expect(planVerified(fConf.view, fConf.query).command.action).toEqual({ type: 'PurifyCity', cityId: fConf.hq0Id });
    fConf.view.economy.player.gold = 69;
    expect(planVerified(fConf.view, fConf.query).command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });

    const fDist = makeCompetitionFixture({ personality: 'aggressive', withT: false, ownCombat: 5, enemyCombat: 4, enemyCityDistance: 6, watchPercent: 85 });
    expect(planVerified(fDist.view, fDist.query).command.action.type).not.toBe('DeclareWar');
  });

  test('N10: planNextWithTrace purity, deep equality with planNext, repeatability, frozen-input immutability, zero stdout/stderr, early-exit stages not-evaluated', () => {
    const scenarios: Array<{ name: string; view: PlayerView; query: RuleQueries; verify: (r: ReturnType<typeof planNextWithTrace>) => void }> = [];

    // 1. D1 conflict (0 vs 85)
    const sD1 = createGame(makeSetup(30));
    sD1.round = 3;
    quietExpansionForActor(sD1, 0);
    const vD1 = observe(sD1, 0, contentFor(sD1.setup));
    vD1.expansion!.faith!.faithProgress = { 1: 0 };
    vD1.expansion!.victoryWatch = [{ playerId: 1, route: 'faith', percent: 85, round: 2 }];
    scenarios.push({
      name: 'D1 conflict',
      view: vD1,
      query: queryFor(sD1),
      verify: r => {
        expect(r.trace.threats[1]).toMatchObject({ faithConflict: true, maxPercent: 0, allianceBlockedByThreat: false, atUrgent85: false });
      },
    });

    // 2. F5 missing key & empty row
    const sF5 = createGame(makeSetup(30));
    sF5.round = 3;
    const hq0 = sF5.players[0].headquartersCityId;
    const posA = findTileAtExactDistance(sF5, sF5.cities[hq0].position, 2);
    const posB = findTileAtExactDistance(sF5, sF5.cities[hq0].position, 2, [posA]);
    sF5.cities[701] = createCity(701, 0, posA, false);
    sF5.cities[702] = createCity(702, 0, posB, false);
    sF5.expansion!.faith!.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    sF5.expansion!.faith!.cityFaith[hq0] = 0;
    sF5.expansion!.faith!.convertedAtRound![hq0] = 1;
    sF5.expansion!.civilization.players[0].offeringPoints = 40;
    sF5.players[0].gold = 50;
    quietExpansionForActor(sF5, 0);
    refreshKnowledge(sF5, contentFor(sF5.setup));
    const vF5 = observe(sF5, 0, contentFor(sF5.setup));
    vF5.expansion!.faith!.ownPressure[701] = 150;
    vF5.expansion!.faith!.ownPressure[702] = 150;
    delete vF5.expansion!.faith!.ownCityForeignPressure![701];
    vF5.expansion!.faith!.ownCityForeignPressure![702] = [];
    scenarios.push({
      name: 'F5 missing vs empty',
      view: vF5,
      query: queryFor(sF5),
      verify: r => {
        expect(r.trace.cities[701]?.spread?.reason).toBe('insufficient-data');
        expect(r.trace.cities[702]?.spread?.reason).toBe('can-convert-now');
        expect(r.command.action).toEqual({ type: 'SpreadFaith', cityId: 702 });
      },
    });

    // 3. Active CallToArms early exit
    let sCta = createGame(makeSetup(30));
    sCta.expansion!.civilization.relations[relationKey(1, 2)].allianceSinceRound = 1;
    sCta = ok(sCta, 0, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    sCta.activePlayerId = 2;
    const vCta = observe(sCta, 2, contentFor(sCta.setup));
    scenarios.push({
      name: 'CTA early exit',
      view: vCta,
      query: queryFor(sCta),
      verify: r => {
        expect(r.trace.stages.callToArms).toBe('selected');
        expect(r.trace.stages.promotion).toBe('not-evaluated');
        expect(r.trace.stages.v30Purify).toBe('not-evaluated');
        expect(r.trace.stages.v30AllianceReject).toBe('not-evaluated');
        expect(r.trace.stages.v30UrgentWar).toBe('not-evaluated');
        expect(r.trace.stages.faith).toBe('not-evaluated');
        expect(r.trace.stages.legacyPool).toBe('not-evaluated');
        expect(r.trace.threats).toEqual({});
        expect(r.trace.wars).toEqual({});
      },
    });

    for (const sc of scenarios) {
      const frozenView = deepFreeze(structuredClone(sc.view));
      const frozenMemory = deepFreeze([] as const);
      const beforeView = structuredClone(sc.view);

      let stdoutBytes = 0;
      let stderrBytes = 0;
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: string | Uint8Array) => { stdoutBytes += Buffer.byteLength(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => { stderrBytes += Buffer.byteLength(chunk); return true; }) as typeof process.stderr.write;
      try {
        const main1 = planNext(frozenView, sc.query, frozenMemory);
        const trace1 = planNextWithTrace(frozenView, sc.query, frozenMemory);
        const main2 = planNext(frozenView, sc.query, frozenMemory);
        const trace2 = planNextWithTrace(frozenView, sc.query, frozenMemory);

        expect(main1).toEqual(trace1.command);
        expect(main2).toEqual(main1);
        expect(trace2).toEqual(trace1);
        expect(frozenView).toEqual(beforeView);
        sc.verify(trace1);
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
      expect(stdoutBytes).toBe(0);
      expect(stderrBytes).toBe(0);
    }
  });

  test('N11: same-round next-seq urgent war after legacy 2-player dissolve or CTA refusal (with cooldown & still-allied controls)', () => {
    // Part A: 2-player era endgame legacy dissolve -> same-round next commandSeq urgent declares war!
    const s2p = createGame(makeSetup(30, ['aggressive', 'expansion']));
    const content2 = contentFor(s2p.setup);
    s2p.round = 3;
    const hq0 = s2p.players[0].headquartersCityId;
    const hq1 = s2p.players[1].headquartersCityId;
    const pos1 = findTileAtExactDistance(s2p, s2p.cities[hq0].position, 5);
    s2p.cities[hq1].position = { ...pos1 };
    s2p.units = {};
    for (let i = 0; i < 5; i++) s2p.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...s2p.cities[hq0].position }, content2);
    for (let i = 0; i < 4; i++) s2p.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...pos1 }, content2);
    s2p.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    quietExpansionForActor(s2p, 0);
    refreshKnowledge(s2p, content2);
    s2p.knowledge[0].lastKnownCities[hq1] = { ownerId: 1, position: { ...pos1 }, lastSeenRound: s2p.round, headquartersOf: 1 };
    for (let i = 0; i < 4; i++) s2p.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...pos1 }, lastSeenRound: s2p.round };

    const alarms2 = [{ playerId: 1, route: 'pokedex' as const, percent: 85, round: 1 }];
    const v2p1 = observe(s2p, 0, content2);
    v2p1.expansion!.victoryWatch = alarms2;
    const r2p1 = planVerified(v2p1, queryFor(s2p));
    expect(r2p1.command.action).toEqual({ type: 'DissolveAlliance', targetPlayerId: 1 });
    expect(r2p1.trace.selected?.source).toBe('civilization-relation-dissolve');

    const s2pAfter = ok(s2p, 0, r2p1.command.action).state;
    expect(s2pAfter.round).toBe(s2p.round);
    const v2p2 = observe(s2pAfter, 0, content2);
    v2p2.expansion!.victoryWatch = alarms2;
    const r2p2 = planVerified(v2p2, queryFor(s2pAfter));
    expect(r2p2.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r2p2.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');

    // Control: peace cooldown not expired -> does NOT declare
    const v2pCool = structuredClone(v2p2);
    relationFor(v2pCool.diplomacy, 0, 1)!.cooldownUntilRound = v2pCool.round + 2;
    expect(planVerified(v2pCool, queryFor(s2pAfter)).command.action.type).not.toBe('DeclareWar');

    // Part B: 3-player CTA refusal (trust 19) dissolves alliance -> same-round next commandSeq urgent declares war on former ally!
    let s3p = createGame(makeSetup(30, ['aggressive', 'expansion', 'conservative']));
    const content3 = contentFor(s3p.setup);
    s3p.round = 3;
    const p0Hq = s3p.players[0].headquartersCityId;
    const p1Hq = s3p.players[1].headquartersCityId;
    const p1Pos = findTileAtExactDistance(s3p, s3p.cities[p0Hq].position, 5);
    s3p.cities[p1Hq].position = { ...p1Pos };
    s3p.units = {};
    for (let i = 0; i < 5; i++) s3p.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, 0, { ...s3p.cities[p0Hq].position }, content3);
    for (let i = 0; i < 4; i++) s3p.units[200 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 200 + i, 1, { ...p1Pos }, content3);
    s3p.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    s3p.expansion!.civilization.relations[relationKey(0, 1)].trust = 19; // forces CTA refusal
    s3p.activePlayerId = 2;
    s3p = ok(s3p, 2, { type: 'DeclareWar', targetPlayerId: 1 }).state;
    s3p.activePlayerId = 0;
    quietExpansionForActor(s3p, 0);
    refreshKnowledge(s3p, content3);
    s3p.knowledge[0].lastKnownCities[p1Hq] = { ownerId: 1, position: { ...p1Pos }, lastSeenRound: s3p.round, headquartersOf: 1 };
    for (let i = 0; i < 4; i++) s3p.knowledge[0].lastKnownUnits[200 + i] = { kind: 'pokemon', speciesId: 'pikachu', ownerId: 1, position: { ...p1Pos }, lastSeenRound: s3p.round };

    const v3p1 = observe(s3p, 0, content3);
    v3p1.expansion!.victoryWatch = alarms2;
    const r3p1 = planVerified(v3p1, queryFor(s3p));
    expect(r3p1.command.action).toEqual({ type: 'RespondCallToArms', defenderId: 1, aggressorId: 2, join: false });
    const s3pAfter = ok(s3p, 0, r3p1.command.action).state;
    expect(s3pAfter.round).toBe(s3p.round);
    const v3p2 = observe(s3pAfter, 0, content3);
    v3p2.expansion!.victoryWatch = alarms2;
    const r3p2 = planVerified(v3p2, queryFor(s3pAfter));
    expect(r3p2.command.action).toEqual({ type: 'DeclareWar', targetPlayerId: 1 });
    expect(r3p2.trace.selected?.source).toBe('v30-urgent-war-legacy-promoted');
  });

  test('N12: 2-player alliance policy merge — simple-v1 cap 0 allows legacy dissolve; synthetic no-era keeps greatPeople cap 2 or fallback max(1, livingOpponents) >= 1 (incl. 0 opponents)', () => {
    const state = createGame(makeSetup(30, ['expansion', 'conservative']));
    const content = contentFor(state.setup);
    state.round = 3;
    state.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 1. simple-v1 (era mode): cap 0 allows legacy DissolveAlliance
    const vEra = observe(state, 0, content);
    vEra.expansion!.victoryWatch = [{ playerId: 1, route: 'pokedex', percent: 75, round: 2 }];
    const rEra = planVerified(vEra, queryFor(state));
    expect(rEra.command.action).toEqual({ type: 'DissolveAlliance', targetPlayerId: 1 });
    expect(rEra.trace.alliancePolicy?.mergedMaximumAllies).toBe(0);

    // 2. Synthetic no-era WITH greatPeople wrapper -> cap 2, does NOT dissolve existing alliance!
    const vNoEraGp = structuredClone(vEra);
    delete (vNoEraGp as PlayerView & { eraProgression?: EraProgression }).eraProgression;
    vNoEraGp.expansion!.greatPeople = {
      owned: [],
      current: { scientist: null, engineer: null, merchant: null, general: null, artist: null },
      points: { scientist: 0, engineer: 0, merchant: 0, general: 0, artist: 0 },
      passed: {},
      claimed: [],
    } as unknown as NonNullable<PlayerView['expansion']>['greatPeople'];
    const rGp = planVerified(vNoEraGp, queryFor(state));
    expect(rGp.command.action.type).not.toBe('DissolveAlliance');
    expect(rGp.trace.alliancePolicy?.mergedMaximumAllies).toBe(2);
    expect(rGp.trace.alliancePolicy?.mergedBlockedTargetPlayerIds).toEqual([1]);

    // 3. Synthetic no-era WITHOUT greatPeople wrapper -> fallback max(1, 1) = 1, does NOT dissolve existing alliance!
    const vNoEraPlain = structuredClone(vEra);
    delete (vNoEraPlain as PlayerView & { eraProgression?: EraProgression }).eraProgression;
    delete vNoEraPlain.expansion!.greatPeople;
    const rPlain = planVerified(vNoEraPlain, queryFor(state));
    expect(rPlain.command.action.type).not.toBe('DissolveAlliance');
    expect(rPlain.trace.alliancePolicy?.mergedMaximumAllies).toBe(1);
    expect(rPlain.trace.alliancePolicy?.mergedBlockedTargetPlayerIds).toEqual([1]);

    // 4. 0 living opponents: merge helper never yields 0 when constructing fallback, and with no new blocks passes undefined without fabricating actions.
    expect(mergeCivilizationAlliancePolicy(undefined, [], 0, false, false, false).policy).toBeUndefined();
    expect(mergeCivilizationAlliancePolicy(undefined, [1], 0, false, false, false).policy?.maximumAllies).toBe(1);
  });

  test('N13: R1 seat-order asymmetry under C4-4 recommended (first-mover aggressive accepts in R2 vs second-mover rejects in R1 locking until R12) + cap-full & strategic-block controls', () => {
    const buildR1 = (personalities: AiPersonality[]) => {
      const s = createGame(makeSetup(30, personalities));
      const content = contentFor(s.setup);
      s.round = 1;
      s.units = {};
      for (let i = 0; i < 3; i++) {
        const pos = s.cities[s.players[i].headquartersCityId].position;
        s.units[100 + i] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 100 + i, i, { ...pos }, content);
        quietExpansionForActor(s, i, { allowRelations: true });
      }
      for (const rel of Object.values(s.expansion!.civilization.relations)) {
        rel.allianceLastProposalRound = null;
        rel.tradeSinceRound = 1;
      }
      refreshKnowledge(s, content);
      return { state: s, content };
    };

    // Case 1: First-mover aggressive (seat 0) ends R1 -> seat 1 proposes in R1 -> R2 seat 0 accepts!
    const g1 = buildR1(['aggressive', 'expansion', 'conservative']);
    expect(planVerified(observe(g1.state, 0, g1.content), queryFor(g1.state)).command.action.type).not.toBe('ProposeAlliance');
    let s1 = ok(g1.state, 0, { type: 'EndTurn' }).state;
    // Seat 1 (expansion) proposes to seat 0 in R1
    s1 = ok(s1, 1, { type: 'ProposeAlliance', targetPlayerId: 0 }).state;
    s1 = ok(s1, 1, { type: 'EndTurn' }).state;
    s1 = ok(s1, 2, { type: 'EndTurn' }).state;
    expect(s1.round).toBe(2);
    expect(s1.activePlayerId).toBe(0);
    const rFirstMoverR2 = planVerified(observe(s1, 0, g1.content), queryFor(s1));
    expect(rFirstMoverR2.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: true });

    // Case 2: First-mover expansion (seat 0) proposes in R1 -> second-mover aggressive (seat 1) rejects in R1 -> R11 blocked, R12 allowed!
    const g2 = buildR1(['expansion', 'aggressive', 'conservative']);
    let s2 = ok(g2.state, 0, { type: 'ProposeAlliance', targetPlayerId: 1 }).state;
    s2 = ok(s2, 0, { type: 'EndTurn' }).state;
    expect(s2.round).toBe(1);
    expect(s2.activePlayerId).toBe(1);
    const rSecondMoverR1 = planVerified(observe(s2, 1, g2.content), queryFor(s2));
    expect(rSecondMoverR1.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 0, accept: false });
    expect(rSecondMoverR1.trace.selected?.source).toBe('v30-alliance-reject-aggressive-r1');
    s2 = ok(s2, 1, rSecondMoverR1.command.action).state;
    s2.expansion!.civilization.relations[relationKey(1, 2)].allianceLastProposalRound = 100;
    s2.round = 11;
    expect(planVerified(observe(s2, 1, g2.content), queryFor(s2)).command.action.type).not.toBe('ProposeAlliance');
    s2.round = 12;
    expect(planVerified(observe(s2, 1, g2.content), queryFor(s2)).command.action).toEqual({ type: 'ProposeAlliance', targetPlayerId: 0 });

    // Controls: alliance cap full OR strategicAllianceBlock active -> even first-mover R2 rejects via Step 7 (NOT attributed to R1/seat order)!
    const s1CapFull = structuredClone(s1);
    s1CapFull.expansion!.civilization.relations[relationKey(0, 2)].allianceSinceRound = 1;
    const rCapFull = planVerified(observe(s1CapFull, 0, g1.content), queryFor(s1CapFull));
    expect(rCapFull.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(rCapFull.trace.stages.v30AllianceReject).toBe('checked-none');
    expect(rCapFull.trace.selected?.source).toBe('civilization-relation-respond-alliance');

    const s1Strat = structuredClone(s1);
    const hq0Pos = s1Strat.cities[s1Strat.players[0].headquartersCityId].position;
    s1Strat.units[150] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 150, 0, { ...hq0Pos }, g1.content);
    s1Strat.units[151] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 151, 0, { ...hq0Pos }, g1.content);
    s1Strat.knowledge[0].lastKnownCities[s1Strat.players[1].headquartersCityId] = {
      ownerId: 1, position: { ...s1Strat.cities[s1Strat.players[1].headquartersCityId].position }, lastSeenRound: 2, headquartersOf: 1,
    };
    const rStrat = planVerified(observe(s1Strat, 0, g1.content), queryFor(s1Strat));
    expect(rStrat.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(rStrat.trace.stages.v30AllianceReject).toBe('checked-none');
    expect(rStrat.trace.selected?.source).toBe('civilization-relation-respond-alliance');
  });

  test('N14: pokedex jump <75%->100% unregistered skips new alarm (registered refreshes to 100 keeping round) + bidirectional diplomacy/civ peace mismatch blocks RespondAlliance in Step 4 and Step 7 without mutating view', () => {
    // Part A: Pokedex jump from <75% straight to 100% (visitor species, regional dex not won)
    const sDex = createGame(makeSetup(30));
    const content = contentFor(sDex.setup);
    sDex.round = 4;
    const target = sDex.expansion!.world.victory!.targetDocumentedSpecies;
    const dex = sDex.expansion!.world.players[1].pokedex;
    const allSpecies = Object.keys(dex) as SpeciesId[];
    // Mark `target` species as observed+captured directly (100% without ever being warned at 75–99%)
    for (const sp of allSpecies.slice(0, target)) {
      dex[sp].observed = true;
      dex[sp].captured = true;
    }
    const eventsUnreg = resolveVictoryWatchRound(sDex, content);
    expect(eventsUnreg.some(e => e.type === 'VictoryWatchAlarm' && e.playerId === 1 && e.route === 'pokedex')).toBe(false);
    const vUnreg = observe(sDex, 0, content);
    expect(vUnreg.expansion!.victoryWatch!.some(a => a.playerId === 1 && a.route === 'pokedex')).toBe(false);
    expect(planVerified(vUnreg, queryFor(sDex)).trace.threats[1]?.allianceBlockedByThreat).toBe(false);

    // Already registered alarm at round 2 -> refreshes percent to 100 while preserving original round 2!
    sDex.expansion!.victoryWatch![1] = { pokedex: 2 };
    const vReg = observe(sDex, 0, content);
    const alarm = vReg.expansion!.victoryWatch!.find(a => a.playerId === 1 && a.route === 'pokedex');
    expect(alarm).toEqual({ playerId: 1, route: 'pokedex', percent: 100, round: 2 });
    expect(planVerified(vReg, queryFor(sDex)).trace.threats[1]).toMatchObject({ maxPercent: 100, allianceBlockedByThreat: true, atUrgent85: true });

    // Part B: Bidirectional peace mismatch blocks RespondAlliance in BOTH Step 4 and Step 7 without mutating input view!
    const sMis = createGame(makeSetup(30, ['expansion', 'expansion', 'conservative']));
    const cMis = contentFor(sMis.setup);
    sMis.round = 3;
    quietExpansionForActor(sMis, 0, { allowRelations: true });
    for (const rel of Object.values(sMis.expansion!.civilization.relations)) {
      rel.allianceLastProposalRound = 3;
      rel.tradeSinceRound = 1;
    }
    const baseMisView = observe(sMis, 0, cMis);
    baseMisView.expansion!.victoryWatch = [{ playerId: 1, route: 'pokedex', percent: 75, round: 2 }];
    baseMisView.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.allianceProposal = { proposerId: 1, proposedRound: 3 };

    // Mismatch 1: rel.atPeace = true, diplomacy.status = 'war'
    const vMis1 = structuredClone(baseMisView);
    relationFor(vMis1.diplomacy, 0, 1)!.status = 'war';
    vMis1.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.atPeace = true;
    const snap1 = structuredClone(vMis1);
    const rMis1 = planVerified(vMis1, queryFor(sMis));
    expect(rMis1.command.action.type).not.toBe('RespondAlliance');
    expect(rMis1.trace.allianceRejects[1]?.reason).toBe('peace-mismatch-or-war');
    expect(vMis1).toEqual(snap1);

    // Mismatch 2: rel.atPeace = false, diplomacy.status = 'peace'
    const vMis2 = structuredClone(baseMisView);
    relationFor(vMis2.diplomacy, 0, 1)!.status = 'peace';
    vMis2.expansion!.civilization.relations.find(r => r.targetPlayerId === 1)!.atPeace = false;
    const snap2 = structuredClone(vMis2);
    const rMis2 = planVerified(vMis2, queryFor(sMis));
    expect(rMis2.command.action.type).not.toBe('RespondAlliance');
    expect(rMis2.trace.allianceRejects[1]?.reason).toBe('peace-mismatch-or-war');
    expect(vMis2).toEqual(snap2);

    // Normal consistent peace + threat ban -> Step 4 explicitly rejects!
    const rOk = planVerified(baseMisView, queryFor(sMis));
    expect(rOk.command.action).toEqual({ type: 'RespondAlliance', targetPlayerId: 1, accept: false });
    expect(rOk.trace.selected?.source).toBe('v30-alliance-reject-threat');
  });

  test('N15: both offering entry points & caps — shrine city (0 sanctuaries, cap 60, food>=20/gold>=80) vs sanctuary path (1 sanctuary, cap 80, food>=10/gold>=120, 4 phantoms summoned per §5.2)', () => {
    // Group 1: planFaithAction shrine path (0 sanctuaries -> cap 60)
    const s1 = createGame(makeSetup(30));
    const c1 = contentFor(s1.setup);
    s1.round = 3;
    const hq0 = s1.players[0].headquartersCityId;
    quietExpansionForActor(s1, 0);
    delete s1.expansion!.civilization.players[0].offeredThisRoundByCity[hq0];
    s1.expansion!.essences!.gyms[hq0] = 'blaze'; // shrine city
    // Ensure 0 owned sanctuaries -> cap = 60
    for (const site of s1.expansion!.civilization.sanctuaries) site.ownerId = 1;
    // Prevent FoundFaith from firing
    s1.expansion!.faith!.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    s1.expansion!.faith!.cityFaith[hq0] = 0;

    // 57 -> clamps to 60 via food>=20
    s1.cities[hq0].food = 20;
    s1.players[0].gold = 0;
    s1.expansion!.civilization.players[0].offeringPoints = 57;
    let r = planVerified(observe(s1, 0, c1), queryFor(s1));
    expect(r.command.action).toEqual({ type: 'MakeOffering', cityId: hq0, resource: 'food' });
    expect(r.trace.selected?.source).toBe('faith-offering');
    expect(ok(s1, 0, r.command.action).state.expansion!.civilization.players[0].offeringPoints).toBe(60);

    // 60 -> cap reached, does NOT offer
    s1.expansion!.civilization.players[0].offeringPoints = 60;
    expect(planVerified(observe(s1, 0, c1), queryFor(s1)).command.action.type).not.toBe('MakeOffering');

    // Threshold - 1 (food 19, gold 79) at 57 -> does NOT offer; gold 80 -> offers gold
    s1.expansion!.civilization.players[0].offeringPoints = 57;
    s1.cities[hq0].food = 19;
    s1.players[0].gold = 79;
    expect(planVerified(observe(s1, 0, c1), queryFor(s1)).command.action.type).not.toBe('MakeOffering');
    s1.players[0].gold = 80;
    expect(planVerified(observe(s1, 0, c1), queryFor(s1)).command.action).toEqual({ type: 'MakeOffering', cityId: hq0, resource: 'gold' });

    // Group 2: planOfferingOrPhantom sanctuary path (1 sanctuary -> cap 80; 4 of 5 phantoms summoned so next summon costs 90 > 80 and allPhantomsSummoned is false!)
    const s2 = createGame(makeSetup(30));
    const c2 = contentFor(s2.setup);
    s2.round = 3;
    const hq2 = s2.players[0].headquartersCityId;
    quietExpansionForActor(s2, 0);
    delete s2.expansion!.civilization.players[0].offeredThisRoundByCity[hq2];
    for (const site of s2.expansion!.civilization.sanctuaries) site.ownerId = 1;
    s2.expansion!.civilization.sanctuaries[0].ownerId = 0; // 1 sanctuary -> cap = 80!
    // No gym/hall on hq2 so planFaithAction skips; 4 of 5 phantoms summoned per §5.2 item 1
    const firstFour = CIVILIZATION_CONTENT.phantoms.definitions.slice(0, 4).map(d => d.id);
    s2.expansion!.civilization.players[0].summonedPhantomIds = [...firstFour];
    s2.expansion!.civilization.players[0].hallOfFame = [...firstFour];
    s2.expansion!.civilization.players[0].activePhantoms = [];
    s2.expansion!.faith!.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['shrineGold', 'harmony'], foundedRound: 1 };
    s2.expansion!.faith!.cityFaith[hq2] = 0;

    // 77 -> clamps to 80 via food>=10
    s2.cities[hq2].food = 10;
    s2.players[0].gold = 0;
    s2.expansion!.civilization.players[0].offeringPoints = 77;
    r = planVerified(observe(s2, 0, c2), queryFor(s2));
    expect(r.command.action).toEqual({ type: 'MakeOffering', cityId: hq2, resource: 'food' });
    expect(r.trace.selected?.source).toBe('civilization-offering');
    expect(ok(s2, 0, r.command.action).state.expansion!.civilization.players[0].offeringPoints).toBe(80);

    // 80 -> cap reached, does NOT offer
    s2.expansion!.civilization.players[0].offeringPoints = 80;
    expect(planVerified(observe(s2, 0, c2), queryFor(s2)).command.action.type).not.toBe('MakeOffering');

    // Threshold - 1 (food 9, gold 119) at 77 -> does NOT offer; gold 120 -> offers gold
    s2.expansion!.civilization.players[0].offeringPoints = 77;
    s2.cities[hq2].food = 9;
    s2.players[0].gold = 119;
    expect(planVerified(observe(s2, 0, c2), queryFor(s2)).command.action.type).not.toBe('MakeOffering');
    s2.players[0].gold = 120;
    expect(planVerified(observe(s2, 0, c2), queryFor(s2)).command.action).toEqual({ type: 'MakeOffering', cityId: hq2, resource: 'gold' });
  });

  test('N16: 2-player endgame stale callToArms — synthetic view retains stale entry blocking legacy DissolveAlliance, while real observe() filters it and dissolves', () => {
    const state = createGame(makeSetup(30, ['expansion', 'conservative', 'aggressive']));
    const content = contentFor(state.setup);
    state.round = 3;
    state.expansion!.civilization.relations[relationKey(0, 1)].allianceSinceRound = 1;
    // Seat 2 attacked seat 1 then was eliminated -> stale CTA remains if pushed manually
    eliminateCivilization(state, 2, content);
    state.expansion!.civilization.callToArms = [{ allyId: 0, aggressorId: 2, defenderId: 1, round: 2 }];
    quietExpansionForActor(state, 0);
    refreshKnowledge(state, content);

    // 1. Real observeCivilization filters out the stale CTA -> Step 2 skips, Step 7 dissolves!
    const vReal = observe(state, 0, content);
    expect(vReal.expansion!.civilization.callToArms).toEqual([]);
    const rReal = planVerified(vReal, queryFor(state));
    expect(rReal.trace.stages.callToArms).toBe('checked-none');
    expect(rReal.command.action).toEqual({ type: 'DissolveAlliance', targetPlayerId: 1 });

    // 2. Synthetic view keeping the stale CTA -> activeViewCallToArms still ignores it in Step 2,
    //    yet alliances.ts:193 raw array `.some(...)` blocks legacy DissolveAlliance!
    const vStale = structuredClone(vReal);
    vStale.expansion!.civilization.callToArms = [{ allyId: 0, aggressorId: 2, defenderId: 1, round: 2 }];
    const rStale = planVerified(vStale, queryFor(state));
    expect(rStale.trace.stages.callToArms).toBe('checked-none');
    expect(rStale.command.action.type).not.toBe('DissolveAlliance');
  });

  test('N17: step() wraps UnitRemoved(deficitDisbanded) inside event.payload (explaining why baseline-run.mts disband=0 cannot prove zero disbands)', () => {
    const state = createGame(makeSetup(30, ['expansion', 'aggressive']));
    const content = contentFor(state.setup);
    // Put seat 0 on its 2nd consecutive deficit round with negative gold and 2 pokemon -> resolveEconomy disbands 1 unit!
    const hq0Pos = state.cities[state.players[0].headquartersCityId].position;
    state.units[901] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 901, 0, { ...hq0Pos }, content);
    state.units[902] = createMapUnit({ kind: 'pokemon', speciesId: 'pikachu' }, 902, 0, { ...hq0Pos }, content);
    state.players[0].gold = -50;
    state.players[0].deficitRounds = 1;
    state.players[0].bankrupt = true;

    // Raw payload from resolveEconomy
    const rawPayloads = resolveEconomy(structuredClone(state), content);
    expect(rawPayloads.some(p => p.type === 'UnitRemoved' && p.reason === 'deficitDisbanded')).toBe(true);

    // Wrapped events from step() EndTurn at end-of-round (seat 1 ends turn)
    state.activePlayerId = 1;
    const ended = ok(state, 1, { type: 'EndTurn' });
    // Legacy bug in baseline-run.mts: checking outer `e.type` finds 0!
    const outerBugCount = ended.events.filter(e => (e as unknown as { type?: string }).type === 'UnitRemoved').length;
    // Unified runner: unwrapping `e.payload` finds >= 1 (and <= 1 per civ per round)!
    const payloadCount = ended.events.filter(e => e.payload.type === 'UnitRemoved' && e.payload.reason === 'deficitDisbanded').length;
    expect(outerBugCount).toBe(0);
    expect(payloadCount).toBe(1);
    expect(W5_PURIFY_MIN_FOREIGN_PRESSURE).toBe(50);
    expect(W5_PURIFY_GOLD_RESERVE).toBe(30);
  });
});
