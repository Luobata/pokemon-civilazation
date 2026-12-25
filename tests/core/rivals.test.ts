import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import type { CommandLog } from '../../src/app/session.ts';
import type { EraProgression, GameplayVersion } from '../../src/content/eras.ts';
import { RIVAL_RULES_V24 } from '../../src/content/rivals.ts';
import { TREE_TECH_IDS } from '../../src/content/tech-tree.ts';
import { GAME_CONTENT, contentFor } from '../../src/content/units.ts';
import type { Content, SpeciesId, StarterId } from '../../src/content/units.ts';
import type { TypeId } from '../../src/content/species.ts';
import { createGame } from '../../src/core/game.ts';
import { validateEraAbilityAction } from '../../src/core/era-abilities.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { Command, GameSetup, GameState, MapUnit, VisibleEvent } from '../../src/core/model.ts';
import { previewAttack, previewCapture } from '../../src/core/preview.ts';
import { resolveRivalRound, rivalNeutrals, rivalSpirit, spiritFor } from '../../src/core/rivals.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { step } from '../../src/core/step.ts';
import { canEnter, reachablePaths } from '../../src/core/movement.ts';
import { landRule } from '../../src/core/reach.ts';
import { isLandmarkTile, isPeak } from '../../src/core/terrain.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { observe, projectEvents, refreshKnowledge } from '../../src/core/vision.ts';
import { gameVersions } from '../../src/core/versions.ts';

const content = GAME_CONTENT;
const setup = (gameplayVersion: 27) => ({ seed: 31, width: 24, height: 16, roundLimit: 100 as const, expansionVersion: 1 as const,
  eraProgression: 'simple-v1' as const, gameplayVersion, players: [
    { id: 0, controller: 'human' as const, starterId: 'bulbasaur' as const }, { id: 1, controller: 'ai' as const }, { id: 2, controller: 'ai' as const },
  ] });
/** Ends every player's turn until `round` begins; returns the state and the projected events per player. */
function playTo(state: GameState, round: number) {
  const seen: Record<number, VisibleEvent[]> = { 0: [], 1: [], 2: [] };
  while (state.round < round && !state.outcome) {
    const command: Command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } };
    const result = step(state, command, content);
    if (!result.ok) throw new Error(result.reason);
    for (const id of state.turnOrder) seen[id].push(...projectEvents(state, result.state, result.events, id, content));
    state = result.state;
  }
  return { state, seen };
}
const rivalUnits = (state: GameState, target: number) => state.expansion!.rivals!.byPlayer[target].activeUnitIds.map(id => state.units[id] as MapUnit);

describe('v24 C rival trainers', () => {
  test('warning two rounds ahead, seen only by its target; arrival at round 8 with a neutral matchup to the starter', () => {
    const start = createGame(setup(27));
    const names = Object.values(start.expansion!.rivals!.byPlayer).map(ledger => ledger.name);
    expect(new Set(names).size).toBe(names.length);
    const { state: warned, seen } = playTo(start, RIVAL_RULES_V24.arrivals[0] - RIVAL_RULES_V24.warningRounds);
    for (const id of warned.turnOrder) {
      const view = observe(warned, id, content).expansion!.rivals!;
      expect(view.pending?.round).toBe(RIVAL_RULES_V24.arrivals[0]);
      expect(view.pending?.cityId).toBe(warned.players[id].headquartersCityId);
      const city = warned.cities[view.pending!.cityId];
      const distance = hexDistance(city.position, indexToHex(view.pending!.tileIndex, warned.map), warned.map);
      expect(distance).toBeGreaterThanOrEqual(RIVAL_RULES_V24.spawnDistance[0]);
      expect(distance).toBeLessThanOrEqual(RIVAL_RULES_V24.spawnDistance[1]);
      // Fog: the warning reaches only its target.
      expect(seen[id].filter(event => event.payload.type === 'RivalAnnounced').map(event => 'playerId' in event.payload && event.payload.playerId)).toEqual([id]);
    }
    const { state: arrived } = playTo(warned, RIVAL_RULES_V24.arrivals[0]);
    for (const id of arrived.turnOrder) {
      const units = rivalUnits(arrived, id);
      expect(units).toHaveLength(1);
      const unit = units[0] as Extract<MapUnit, { kind: 'pokemon' }>;
      expect(unit.ownerId).toBeNull();
      expect(rivalNeutrals(content, arrived.players[id].starterId)).toContain(unit.speciesId);
      expect(content.species[unit.speciesId].stage).toBe(1);
      expect(Math.abs(rivalSpirit(arrived, unit.id))).toBeLessThanOrEqual(RIVAL_RULES_V24.strengthCap);
    }
  });

  test('劲敌气势 = clamp(second-strongest attack + offset − species attack, ±12)', () => {
    const state = createGame(setup(27));
    const attacks = Object.values(state.units).filter(isMapUnit).filter(unit => unit.ownerId === 0 && unit.kind === 'pokemon')
      .map(unit => content.species[(unit as Extract<MapUnit, { kind: 'pokemon' }>).speciesId].attack).sort((a, b) => b - a);
    const strength = attacks[1] ?? attacks[0];
    expect(spiritFor(state, 0, 0, 'charmander', content)).toBe(Math.max(-12, Math.min(12, strength + content.world24.rivalStrengthOffsets[0] - content.species.charmander.attack)));
    expect(spiritFor(state, 0, 2, 'caterpie', content)).toBeLessThanOrEqual(12);
  });

  test('rivals strike their target’s Pokémon and cities (never below 1 HP), never logistics units, and leave after six rounds', () => {
    let { state } = playTo(createGame(setup(27)), RIVAL_RULES_V24.arrivals[0]);
    const rival = rivalUnits(state, 0)[0];
    // Only a settler next to the rival, the capital in reach: the rival ignores the settler and strikes the city, never below 1 HP.
    for (const unit of Object.values(state.units)) if (isMapUnit(unit) && unit.ownerId === 0 && unit.kind === 'pokemon') delete state.units[unit.id];
    const capital = state.cities[state.players[0].headquartersCityId];
    const spot = neighbors(capital.position, state.map).find(hex => { const index = hexToIndex(hex, state.map);
      return index !== null && state.map.tiles[index] !== 'ocean' && !Object.values(state.units).some(unit => isMapUnit(unit) && hexDistance(unit.position, hex, state.map) === 0); })!;
    rival.position = { ...spot };
    const settler = Object.values(state.units).find(unit => unit.ownerId === 0 && unit.kind === 'logistics') as MapUnit;
    const next = neighbors(spot, state.map).find(hex => { const index = hexToIndex(hex, state.map);
      return index !== null && state.map.tiles[index] !== 'ocean' && hexDistance(hex, capital.position, state.map) > 0 && !Object.values(state.units).some(unit => isMapUnit(unit) && hexDistance(unit.position, hex, state.map) === 0); })!;
    settler.position = { ...next };
    capital.hp = 3;
    for (let round = 0; round < 3; round++) resolveRivalRound(state, content);
    expect(capital.hp).toBe(1);
    expect(state.units[settler.id]).toBeDefined();
    ({ state } = playTo(state, RIVAL_RULES_V24.arrivals[0] + RIVAL_RULES_V24.staysRounds));
    expect(state.units[rival.id]).toBeUndefined();
    expect(state.expansion!.rivals!.byPlayer[0].outcomes).toEqual(['departed']);
  });

  test('cannot be captured; the attack preview shows 劲敌气势 and matches the authority; knocking out a visit pays the reward', () => {
    let { state } = playTo(createGame(setup(27)), RIVAL_RULES_V24.arrivals[0]);
    const rival = rivalUnits(state, 0)[0];
    state.expansion!.rivals!.spirit[rival.id] = 7;
    const spot = neighbors(rival.position, state.map).find(hex => { const index = hexToIndex(hex, state.map);
      return index !== null && state.map.tiles[index] !== 'ocean' && !Object.values(state.units).some(unit => isMapUnit(unit) && hexDistance(unit.position, hex, state.map) === 0)
        && !Object.values(state.cities).some(city => hexDistance(city.position, hex, state.map) === 0); })!;
    const id = state.nextEntityId++;
    state.units[id] = createMapUnit({ kind: 'pokemon', speciesId: 'machamp' }, id, 0, spot, content, 0, 1);
    state.players[0].research.unlockedIds.push('domestication');
    state.players[0].ballInventory.pokeBall = 3;
    refreshKnowledge(state, content);
    const view = observe(state, 0, content);
    expect(view.expansion!.rivals!.sightings.find(item => item.unitId === rival.id)).toMatchObject({ targetPlayerId: 0, spirit: 7 });
    expect(previewCapture(view, id, rival.id, 'pokeBall', content)).toEqual({ ok: false, reason: 'capture-rival' });
    expect(step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'Capture', unitId: id, targetUnitId: rival.id, ballId: 'pokeBall' } }, content))
      .toEqual({ ok: false, reason: 'capture-rival' });
    const preview = previewAttack(view, id, { kind: 'unit', id: rival.id }, content);
    expect(preview.ok && preview.strength?.factors).toContainEqual({ side: 'defense', label: '劲敌气势', value: 7 });
    // Another civilization sees the same rival Pokémon (it is a physical unit) but no warning of ours.
    rival.hp = 1;
    const gold = state.players[0].gold, balls = state.players[0].ballInventory.pokeBall;
    const result = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'Attack', unitId: id, target: { kind: 'unit', id: rival.id } } }, content);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    state = result.state;
    expect(result.events.map(event => event.payload).find(payload => payload.type === 'RivalDefeated')).toMatchObject({ playerId: 0, encounter: 1, gold: 25, pokeBalls: 2, xpUnitIds: [] });
    // +25 for the rival (other systems may add their own gold in the same command, e.g. an opening objective).
    expect(state.players[0].gold).toBeGreaterThanOrEqual(gold + 25);
    expect(state.players[0].ballInventory.pokeBall).toBe(balls + 2);
    expect(state.expansion!.rivals!.byPlayer[0].outcomes).toEqual(['defeated']);
    expect(state.expansion!.eraHonors!.players[0].byMilestone.rivalDefeated).toBe(1);
  });
  test('v24 terrain: rivals walk by their species terrain and the land passage rules (no embarking, no peaks, no landmarks)', () => {
    const { state } = playTo(createGame(setup(27)), RIVAL_RULES_V24.arrivals[0]);
    const rule = landRule(state.map);
    for (let round = 0; round < RIVAL_RULES_V24.staysRounds; round++) {
      resolveRivalRound(state, content, rule);
      for (const unit of rivalUnits(state, 0).filter(Boolean)) {
        const index = hexToIndex(unit.position, state.map)!;
        expect(canEnter(unit, state.map.tiles[index]!, content, { map: state.map, index })).toBe(true);
        if (!GAME_CONTENT.species[(unit as MapUnit & { speciesId: 'charmander' }).speciesId].terrain.includes('ocean')) expect(state.map.tiles[index]).not.toBe('ocean');
        expect(isPeak(state.map, index) || isLandmarkTile(state.map, index)).toBe(false);
      }
    }
  });
});

// ---------- v30 Plan B Scheme M: rival overworld target selection ----------

type RivalTargetSpec = {
  id: number;
  speciesId: SpeciesId;
  hp: number;
  position?: { q: number; r: number };
  distance?: 1 | 2 | 3;
  tera?: TypeId;
  tile?: 'grassland' | 'ocean' | 'forest';
  ownerId?: number | null;
};

function flatRivalArena(
  gameplayVersion: GameplayVersion,
  options: { eraProgression?: EraProgression; starterId?: StarterId; typeResearch?: boolean } = {},
): { state: GameState; content: Content } {
  const arenaSetup: GameSetup = {
    seed: 31,
    width: 16,
    height: 12,
    roundLimit: 100,
    expansionVersion: 1,
    eraProgression: options.eraProgression ?? 'simple-v1',
    gameplayVersion,
    players: [
      { id: 0, controller: 'human', starterId: options.starterId ?? 'charmander' },
      { id: 1, controller: 'ai' },
    ],
  };
  const arenaContent = contentFor(arenaSetup);
  const state = createGame(arenaSetup, arenaContent);
  state.map = {
    ...state.map,
    tiles: state.map.tiles.map(() => 'grassland'),
    ...(state.map.features ? { features: { hills: [], peaks: [], rivers: [], lakes: [], deep: [], landmarks: [] } } : {}),
  };
  for (const id of Object.keys(state.units).map(Number)) delete state.units[id];
  if (state.expansion?.world) {
    state.expansion.world.nests = {};
    state.expansion.world.rampagingUnitIds = [];
  }
  if (options.typeResearch) state.players[0]!.research.unlockedIds.push('typeResearch');
  return { state, content: arenaContent };
}

function putRivalPokemon(
  state: GameState,
  id: number,
  speciesId: SpeciesId,
  position: { q: number; r: number },
  arenaContent: Content,
  options: { hp?: number; spirit?: number } = {},
): MapUnit & { kind: 'pokemon' } {
  const unit = createMapUnit({ kind: 'pokemon', speciesId }, id, null, position, arenaContent, 0, 1) as MapUnit & { kind: 'pokemon' };
  if (options.hp !== undefined) unit.hp = options.hp;
  unit.wildHome = null;
  state.units[id] = unit;
  state.expansion!.rivals!.unitTargets[id] = 0;
  state.expansion!.rivals!.spirit[id] = options.spirit ?? 0;
  const ledger = state.expansion!.rivals!.byPlayer[0]!;
  ledger.encounter = Math.max(ledger.encounter, 2);
  if (!ledger.activeUnitIds.includes(id)) ledger.activeUnitIds.push(id);
  ledger.arrivedAtRound = state.round;
  return unit;
}

function runRivalStrike(opts: {
  gameplayVersion: GameplayVersion;
  rivalSpecies: SpeciesId;
  rivalHp?: number;
  spirit?: number;
  targets: readonly RivalTargetSpec[];
  eraProgression?: EraProgression;
  starterId?: StarterId;
  typeResearch?: boolean;
}) {
  const { state, content: arenaContent } = flatRivalArena(opts.gameplayVersion, {
    eraProgression: opts.eraProgression,
    starterId: opts.starterId,
    typeResearch: opts.typeResearch,
  });
  const rivalPos = { q: 6, r: 6 };
  putRivalPokemon(state, 900, opts.rivalSpecies, rivalPos, arenaContent, { hp: opts.rivalHp, spirit: opts.spirit });
  const defaultOffsets = [
    { dq: 1, dr: 0 }, { dq: -1, dr: 0 }, { dq: 0, dr: 1 }, { dq: 0, dr: -1 },
    { dq: 2, dr: 0 }, { dq: -2, dr: 0 }, { dq: 3, dr: 0 },
  ];
  opts.targets.forEach((spec, idx) => {
    const pos = spec.position ?? (() => {
      const dist = spec.distance ?? 1;
      const off = dist === 3 ? defaultOffsets[6]! : dist === 2 ? defaultOffsets[4 + (idx % 2)]! : defaultOffsets[idx]!;
      return { q: rivalPos.q + off.dq, r: rivalPos.r + off.dr };
    })();
    if (spec.tile) {
      const tileIndex = hexToIndex(pos, state.map)!;
      state.map.tiles[tileIndex] = spec.tile;
    }
    const unit = createMapUnit({ kind: 'pokemon', speciesId: spec.speciesId }, spec.id, spec.ownerId === undefined ? 0 : spec.ownerId, pos, arenaContent, 0, 1);
    unit.hp = spec.hp;
    state.units[spec.id] = unit;
    if (spec.tera && state.expansion?.eraAbilities) {
      state.expansion.eraAbilities.units[spec.id] = { tera: spec.tera };
    }
  });
  const events = resolveRivalRound(state, arenaContent);
  const battle = events.find(event => event.type === 'BattleResolved');
  return {
    state,
    events,
    battle: battle?.type === 'BattleResolved' ? battle : null,
    targetId: battle?.type === 'BattleResolved' && battle.target.kind === 'unit' ? battle.target.id : null,
  };
}

describe('v30 rival overworld target selection (Plan B Scheme M)', () => {
  test('Board 1 (Graveler): R-S1a dual-type flip, R-S1d single target, and legal Counterexample 1 saving low-HP Squirtle', () => {
    // R-S1a: Graveler (rock/ground) vs 801:Magnemite (electric/steel, 100) + 802:Squirtle (water, 100).
    for (const legacyVersion of [27, 28, 29] as const) {
      const legacy = runRivalStrike({
        gameplayVersion: legacyVersion,
        rivalSpecies: 'graveler',
        targets: [
          { id: 801, speciesId: 'magnemite', hp: 100 },
          { id: 802, speciesId: 'squirtle', hp: 100 },
        ],
      });
      expect(legacy.targetId).toBe(802);
      expect(legacy.battle!.damage).toBeGreaterThanOrEqual(6);
      expect(legacy.battle!.damage).toBeLessThanOrEqual(8);
      expect(legacy.battle!.counterDamage).toBe(5);
    }

    const v30 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'graveler',
      targets: [
        { id: 801, speciesId: 'magnemite', hp: 100 },
        { id: 802, speciesId: 'squirtle', hp: 100 },
      ],
    });
    expect(v30.targetId).toBe(801);
    expect(v30.battle!.damage).toBeGreaterThanOrEqual(12);
    expect(v30.battle!.damage).toBeLessThanOrEqual(14);
    expect(v30.battle!.counterDamage).toBe(2);

    // R-S1d: single-target Magnemite settlement confirms v29 rock vs v30 ground damage & counter.
    const single29 = runRivalStrike({ gameplayVersion: 29, rivalSpecies: 'graveler', targets: [{ id: 801, speciesId: 'magnemite', hp: 100 }] });
    const single30 = runRivalStrike({ gameplayVersion: 30, rivalSpecies: 'graveler', targets: [{ id: 801, speciesId: 'magnemite', hp: 100 }] });
    expect(single29.targetId).toBe(801);
    expect(single29.battle!.damage).toBeLessThanOrEqual(4);
    expect(single29.battle!.counterDamage).toBe(0);
    expect(single30.targetId).toBe(801);
    expect(single30.battle!.damage).toBeGreaterThanOrEqual(12);
    expect(single30.battle!.damage).toBeLessThanOrEqual(14);
    expect(single30.battle!.counterDamage).toBe(2);

    // Counterexample 1 (§3.1(2)): Graveler (+12 spirit) vs full-HP Pikachu + 10-HP Squirtle.
    // v29 ties rock 100/100 and KOs 10-HP Squirtle; v30 flips to Pikachu (ground 200) and leaves Squirtle alive.
    const ce1V29 = runRivalStrike({
      gameplayVersion: 29,
      rivalSpecies: 'graveler',
      spirit: 12,
      targets: [
        { id: 801, speciesId: 'pikachu', hp: 100 },
        { id: 802, speciesId: 'squirtle', hp: 10 },
      ],
    });
    expect(ce1V29.targetId).toBe(802);
    expect(ce1V29.state.units[802]!.location).toBe('recovering');
    expect(ce1V29.battle!.counterDamage).toBe(0);

    const ce1V30 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'graveler',
      spirit: 12,
      targets: [
        { id: 801, speciesId: 'pikachu', hp: 100 },
        { id: 802, speciesId: 'squirtle', hp: 10 },
      ],
    });
    expect(ce1V30.targetId).toBe(801);
    expect(ce1V30.battle!.damage).toBeGreaterThanOrEqual(20);
    expect(ce1V30.battle!.damage).toBeLessThanOrEqual(24);
    expect(ce1V30.battle!.counterDamage).toBe(0);
    expect(isMapUnit(ce1V30.state.units[802]!)).toBe(true);
    expect(ce1V30.state.units[802]!.hp).toBe(10);
  });

  test('Board 2 (Charizard): R-S1b, R-S4 (legal ocean Lapras & researched=false), R-S5 (Tera water), four-target ordering, dist 1/2 counters, and Counterexample 2', () => {
    // R-S1b: Charizard (fire/flying) vs 801:Machamp (100) + 802:Rattata (90).
    const s1b29 = runRivalStrike({
      gameplayVersion: 29,
      rivalSpecies: 'charizard',
      targets: [
        { id: 801, speciesId: 'machamp', hp: 100 },
        { id: 802, speciesId: 'rattata', hp: 90 },
      ],
    });
    expect(s1b29.targetId).toBe(802);
    expect(s1b29.battle!.damage).toBeGreaterThanOrEqual(22);
    expect(s1b29.battle!.damage).toBeLessThanOrEqual(26);
    expect(s1b29.battle!.counterDamage).toBe(3);

    const s1b30 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charizard',
      targets: [
        { id: 801, speciesId: 'machamp', hp: 100 },
        { id: 802, speciesId: 'rattata', hp: 90 },
      ],
    });
    expect(s1b30.targetId).toBe(801);
    expect(s1b30.battle!.damage).toBeGreaterThanOrEqual(20);
    expect(s1b30.battle!.damage).toBeLessThanOrEqual(24);
    expect(s1b30.battle!.counterDamage).toBe(5);

    // Distance 2 Machamp (range 1) cannot counterattack.
    const s1b30Dist2 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charizard',
      targets: [
        { id: 801, speciesId: 'machamp', hp: 100, distance: 2 },
        { id: 802, speciesId: 'rattata', hp: 90, distance: 2 },
      ],
    });
    expect(s1b30Dist2.targetId).toBe(801);
    expect(s1b30Dist2.battle!.counterDamage).toBe(0);

    // R-S4: Ownerless researched=false eliminates 110 > 100 pseudo-advantage against Lapras on a legal ocean tile.
    const s4V29 = runRivalStrike({
      gameplayVersion: 29,
      rivalSpecies: 'charizard',
      eraProgression: 'full-v1',
      targets: [
        { id: 803, speciesId: 'lapras', hp: 100, position: { q: 6, r: 7 }, tile: 'ocean' },
        { id: 802, speciesId: 'rattata', hp: 50, position: { q: 5, r: 6 } },
      ],
    });
    expect(s4V29.targetId).toBe(803);
    expect(s4V29.battle!.damage).toBeGreaterThanOrEqual(11);
    expect(s4V29.battle!.damage).toBeLessThanOrEqual(13);
    expect(s4V29.battle!.counterDamage).toBe(9);

    const s4V30 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charizard',
      eraProgression: 'full-v1',
      targets: [
        { id: 803, speciesId: 'lapras', hp: 100, position: { q: 6, r: 7 }, tile: 'ocean' },
        { id: 802, speciesId: 'rattata', hp: 50, position: { q: 5, r: 6 } },
      ],
    });
    expect(s4V30.targetId).toBe(802);

    // Healing 802:Rattata to 100 HP still loses the ID tie-break (802 < 803) in v30.
    const s4V30IdTie = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charizard',
      eraProgression: 'full-v1',
      targets: [
        { id: 803, speciesId: 'lapras', hp: 100, position: { q: 6, r: 7 }, tile: 'ocean' },
        { id: 802, speciesId: 'rattata', hp: 100, position: { q: 5, r: 6 } },
      ],
    });
    expect(s4V30IdTie.targetId).toBe(802);

    // Single-type rival (Charmander) also drops researched=true 110 pseudo-advantage in v30.
    const singleTypeV29 = runRivalStrike({
      gameplayVersion: 29,
      rivalSpecies: 'charmander',
      eraProgression: 'full-v1',
      targets: [
        { id: 803, speciesId: 'lapras', hp: 100, position: { q: 6, r: 7 }, tile: 'ocean' },
        { id: 802, speciesId: 'rattata', hp: 50, position: { q: 5, r: 6 } },
      ],
    });
    const singleTypeV30 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charmander',
      eraProgression: 'full-v1',
      targets: [
        { id: 803, speciesId: 'lapras', hp: 100, position: { q: 6, r: 7 }, tile: 'ocean' },
        { id: 802, speciesId: 'rattata', hp: 50, position: { q: 5, r: 6 } },
      ],
    });
    expect(singleTypeV29.targetId).toBe(803);
    expect(singleTypeV30.targetId).toBe(802);

    // R-S5: Tera water Bulbasaur (100 HP) + Rattata (90 HP).
    // Before Tera in v30, Charizard targets Bulbasaur (200 > 100).
    const s5NoTera = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charizard',
      eraProgression: 'full-v1',
      targets: [
        { id: 804, speciesId: 'bulbasaur', hp: 100, position: { q: 6, r: 5 } },
        { id: 802, speciesId: 'rattata', hp: 90, position: { q: 5, r: 6 } },
      ],
    });
    expect(s5NoTera.targetId).toBe(804);

    // With Tera water: v29 ignores Tera -> Bulbasaur; v30 reads teraTypes -> ties at 100 (flying) -> low-HP Rattata.
    const s5V29 = runRivalStrike({
      gameplayVersion: 29,
      rivalSpecies: 'charizard',
      eraProgression: 'full-v1',
      targets: [
        { id: 804, speciesId: 'bulbasaur', hp: 100, position: { q: 6, r: 5 }, tera: 'water' },
        { id: 802, speciesId: 'rattata', hp: 90, position: { q: 5, r: 6 } },
      ],
    });
    expect(s5V29.targetId).toBe(804);

    const s5V30 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charizard',
      eraProgression: 'full-v1',
      targets: [
        { id: 804, speciesId: 'bulbasaur', hp: 100, position: { q: 6, r: 5 }, tera: 'water' },
        { id: 802, speciesId: 'rattata', hp: 90, position: { q: 5, r: 6 } },
      ],
    });
    expect(s5V30.targetId).toBe(802);

    // Four-target full board priority sequence: v29 is 804 -> 803 -> 802 -> 801; v30 is 801 -> 802 -> 803 -> 804.
    const fourTargets: RivalTargetSpec[] = [
      { id: 801, speciesId: 'machamp', hp: 100, position: { q: 7, r: 6 } },
      { id: 802, speciesId: 'rattata', hp: 50, position: { q: 5, r: 6 } },
      { id: 803, speciesId: 'lapras', hp: 100, position: { q: 6, r: 7 }, tile: 'ocean' },
      { id: 804, speciesId: 'bulbasaur', hp: 100, position: { q: 6, r: 5 }, tera: 'water' },
    ];
    const peelOrder = (gameplayVersion: 29 | 30): number[] => {
      const remaining = [...fourTargets];
      const order: number[] = [];
      while (remaining.length > 0) {
        const res = runRivalStrike({ gameplayVersion, rivalSpecies: 'charizard', eraProgression: 'full-v1', targets: remaining });
        order.push(res.targetId!);
        const idx = remaining.findIndex(item => item.id === res.targetId);
        remaining.splice(idx, 1);
      }
      return order;
    };
    expect(peelOrder(29)).toEqual([804, 803, 802, 801]);
    expect(peelOrder(30)).toEqual([801, 802, 803, 804]);

    // Counterexample 2 (§3.2(2)): 10-HP Charizard (-9 spirit) vs Machamp(100) + Pikachu(90, player has typeResearch).
    // v29 hits Pikachu and gets counter-KO'd (11 counter dmg); v30 switches to Machamp (8 counter dmg) and survives at 2 HP.
    const ce2V29 = runRivalStrike({
      gameplayVersion: 29,
      rivalSpecies: 'charizard',
      rivalHp: 10,
      spirit: -9,
      starterId: 'bulbasaur',
      typeResearch: true,
      targets: [
        { id: 801, speciesId: 'machamp', hp: 100 },
        { id: 802, speciesId: 'pikachu', hp: 90 },
      ],
    });
    expect(ce2V29.targetId).toBe(802);
    expect(ce2V29.battle!.counterDamage).toBe(11);
    expect(ce2V29.state.units[900]).toBeUndefined();

    const ce2V30 = runRivalStrike({
      gameplayVersion: 30,
      rivalSpecies: 'charizard',
      rivalHp: 10,
      spirit: -9,
      starterId: 'bulbasaur',
      typeResearch: true,
      targets: [
        { id: 801, speciesId: 'machamp', hp: 100 },
        { id: 802, speciesId: 'pikachu', hp: 90 },
      ],
    });
    expect(ce2V30.targetId).toBe(801);
    expect(ce2V30.battle!.counterDamage).toBe(8);
    expect(ce2V30.state.units[900]?.hp).toBe(2);
  });

  test('probe coverage: R-S1b2 (Venusaur), R-S1c (ranged Magneton), R-S2 (primary dominant), and R-S3 (HP tie-break)', () => {
    // R-S1b2: Venusaur (grass/poison) vs Clefairy(100) + Rattata(90).
    expect(runRivalStrike({
      gameplayVersion: 29, rivalSpecies: 'venusaur',
      targets: [{ id: 801, speciesId: 'clefairy', hp: 100 }, { id: 802, speciesId: 'rattata', hp: 90 }],
    }).targetId).toBe(802);
    expect(runRivalStrike({
      gameplayVersion: 30, rivalSpecies: 'venusaur',
      targets: [{ id: 801, speciesId: 'clefairy', hp: 100 }, { id: 802, speciesId: 'rattata', hp: 90 }],
    }).targetId).toBe(801);

    // R-S1c: Magneton (electric/steel, range 2) vs Piloswine(100, dist 2) + Charmander(100, dist 2).
    const s1c29 = runRivalStrike({
      gameplayVersion: 29, rivalSpecies: 'magneton',
      targets: [{ id: 801, speciesId: 'piloswine', hp: 100, distance: 2 }, { id: 802, speciesId: 'charmander', hp: 100, distance: 2 }],
    });
    expect(s1c29.targetId).toBe(802);
    const s1c30 = runRivalStrike({
      gameplayVersion: 30, rivalSpecies: 'magneton',
      targets: [{ id: 801, speciesId: 'piloswine', hp: 100, distance: 2 }, { id: 802, speciesId: 'charmander', hp: 100, distance: 2 }],
    });
    expect(s1c30.targetId).toBe(801);
    expect(s1c30.battle!.damage).toBeGreaterThanOrEqual(13);
    expect(s1c30.battle!.damage).toBeLessThanOrEqual(16);
    expect(s1c30.battle!.counterDamage).toBe(0);

    // R-S2: primary dominant (Graveler vs Charizard + Rattata) stays Charizard in both v29 and v30.
    for (const gv of [29, 30] as const) {
      expect(runRivalStrike({
        gameplayVersion: gv, rivalSpecies: 'graveler',
        targets: [{ id: 801, speciesId: 'charizard', hp: 100 }, { id: 802, speciesId: 'rattata', hp: 100 }],
      }).targetId).toBe(801);
    }

    // R-S3: equal matchup (Graveler vs Eevee 100 + Rattata 90) stays low-HP Rattata in both v29 and v30.
    for (const gv of [29, 30] as const) {
      expect(runRivalStrike({
        gameplayVersion: gv, rivalSpecies: 'graveler',
        targets: [{ id: 801, speciesId: 'eevee', hp: 100 }, { id: 802, speciesId: 'rattata', hp: 90 }],
      }).targetId).toBe(802);
    }
  });

  test('tie-breakers (HP before ID, then lower ID), all-immune still strikes Pokémon, immunity bypass via secondary type, and invalid candidate exclusion/fallback', () => {
    // Equal effectiveness + equal HP -> lower ID wins; lower HP overrides higher ID.
    expect(runRivalStrike({
      gameplayVersion: 30, rivalSpecies: 'graveler',
      targets: [{ id: 805, speciesId: 'rattata', hp: 100 }, { id: 801, speciesId: 'eevee', hp: 100 }],
    }).targetId).toBe(801);
    expect(runRivalStrike({
      gameplayVersion: 30, rivalSpecies: 'graveler',
      targets: [{ id: 805, speciesId: 'rattata', hp: 80 }, { id: 801, speciesId: 'eevee', hp: 100 }],
    }).targetId).toBe(805);

    // All-immune candidates: fighting Machamp vs two Ghost/Poison Gastlys + hunted city in range.
    // Must still strike lower-HP Gastly for 0 damage and NEVER skip to hit the city or move.
    for (const gv of [29, 30] as const) {
      const { state, content: arenaContent } = flatRivalArena(gv);
      const rivalPos = { q: 6, r: 6 };
      putRivalPokemon(state, 900, 'machamp', rivalPos, arenaContent);
      const hq = state.cities[state.players[0]!.headquartersCityId]!;
      hq.position = { q: 6, r: 7 };
      hq.hp = 50;
      const g1 = createMapUnit({ kind: 'pokemon', speciesId: 'gastly' }, 801, 0, { q: 7, r: 6 }, arenaContent, 0, 1);
      g1.hp = 100;
      const g2 = createMapUnit({ kind: 'pokemon', speciesId: 'gastly' }, 802, 0, { q: 5, r: 6 }, arenaContent, 0, 1);
      g2.hp = 80;
      state.units[801] = g1;
      state.units[802] = g2;
      const events = resolveRivalRound(state, arenaContent);
      const battle = events.find(e => e.type === 'BattleResolved');
      expect(battle?.type === 'BattleResolved' && battle.target.kind === 'unit' && battle.target.id).toBe(802);
      expect(battle?.type === 'BattleResolved' && battle.damage).toBe(0);
      expect(events.some(e => e.type === 'RivalStruckCity')).toBe(false);
      expect(hq.hp).toBe(50);
    }

    // Immunity bypass via secondary type: Fearow (normal/flying) vs Gastly(80 HP) + Rattata(90 HP).
    // v29 normal=0 vs Gastly -> Rattata; v30 flying=100 ties Rattata=100 -> lower-HP Gastly.
    expect(runRivalStrike({
      gameplayVersion: 29, rivalSpecies: 'fearow',
      targets: [{ id: 801, speciesId: 'gastly', hp: 80 }, { id: 802, speciesId: 'rattata', hp: 90 }],
    }).targetId).toBe(802);
    expect(runRivalStrike({
      gameplayVersion: 30, rivalSpecies: 'fearow',
      targets: [{ id: 801, speciesId: 'gastly', hp: 80 }, { id: 802, speciesId: 'rattata', hp: 90 }],
    }).targetId).toBe(801);

    // Invalid candidates (out of range, other civ, logistics, recovering) are ignored -> falls back to striking city (never < 1 HP) or moving.
    {
      const { state, content: arenaContent } = flatRivalArena(30);
      const rivalPos = { q: 6, r: 6 };
      putRivalPokemon(state, 900, 'machamp', rivalPos, arenaContent); // range 1
      const hq = state.cities[state.players[0]!.headquartersCityId]!;
      hq.position = { q: 6, r: 7 };
      hq.hp = 2;
      state.units[801] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, 801, 0, { q: 8, r: 6 }, arenaContent, 0, 1); // out of range (dist 2 > 1)
      state.units[802] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, 802, 1, { q: 7, r: 6 }, arenaContent, 0, 1); // other civ
      state.units[803] = createMapUnit({ kind: 'logistics', role: 'settler' }, 803, 0, { q: 5, r: 6 }, arenaContent, 0, 1); // logistics
      state.units[804] = {
        ...createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, 804, 0, { q: 6, r: 5 }, arenaContent, 0, 1),
        location: 'recovering', position: null, cityId: hq.id, roundsLeft: 2, hp: 1, actionLeft: 0,
      };
      const events = resolveRivalRound(state, arenaContent);
      expect(events.some(e => e.type === 'BattleResolved')).toBe(false);
      expect(events.some(e => e.type === 'RivalStruckCity' && e.cityId === hq.id)).toBe(true);
      expect(hq.hp).toBe(1);
    }
    {
      // With city out of range and only invalid units nearby, rival walks toward the city and does not attack after moving.
      const { state, content: arenaContent } = flatRivalArena(30);
      putRivalPokemon(state, 900, 'machamp', { q: 6, r: 6 }, arenaContent);
      const hq = state.cities[state.players[0]!.headquartersCityId]!;
      hq.position = { q: 11, r: 6 };
      hq.hp = 50;
      state.units[801] = createMapUnit({ kind: 'logistics', role: 'settler' }, 801, 0, { q: 6, r: 5 }, arenaContent, 0, 1);
      state.units[802] = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, 802, 0, { q: 10, r: 6 }, arenaContent, 0, 1);
      const events = resolveRivalRound(state, arenaContent);
      expect(events.some(e => e.type === 'Moved' && e.unitId === 900)).toBe(true);
      expect(events.some(e => e.type === 'BattleResolved' || e.type === 'RivalStruckCity')).toBe(false);
    }
  });

  test('serial rival strikes re-evaluate live state after damage and KO', () => {
    // 1. Damage redirect: rival 900 only reaches 802; after wounding 802, rival 901 (reaching both 801 and 802 at equal matchup) switches to wounded 802.
    {
      const { state, content: arenaContent } = flatRivalArena(30);
      putRivalPokemon(state, 900, 'machamp', { q: 4, r: 6 }, arenaContent); // range 1 -> reaches only 802 at (5,6)
      putRivalPokemon(state, 901, 'graveler', { q: 6, r: 6 }, arenaContent); // range 2 -> reaches 801 at (7,6) and 802 at (5,6)
      state.units[801] = createMapUnit({ kind: 'pokemon', speciesId: 'eevee' }, 801, 0, { q: 7, r: 6 }, arenaContent, 0, 1);
      state.units[802] = createMapUnit({ kind: 'pokemon', speciesId: 'eevee' }, 802, 0, { q: 5, r: 6 }, arenaContent, 0, 1);
      const events = resolveRivalRound(state, arenaContent);
      const battles = events.filter(e => e.type === 'BattleResolved');
      expect(battles).toHaveLength(2);
      expect(battles[0]!.attackerId).toBe(900);
      expect(battles[0]!.target).toEqual({ kind: 'unit', id: 802 });
      expect(isMapUnit(state.units[802]!)).toBe(true);
      expect(battles[1]!.attackerId).toBe(901);
      expect(battles[1]!.target).toEqual({ kind: 'unit', id: 802 });
    }

    // 2. KO redirect (Visit 3 team: Blastoise 900 -> Graveler 901 -> Wartortle 902):
    // In v30, Graveler flips to low-HP Magnemite and KOs it, forcing Wartortle to redirect to Squirtle.
    // In v29, Graveler hits Squirtle instead, so Magnemite survives and Wartortle still strikes Magnemite.
    const runVisit3Serial = (gameplayVersion: 29 | 30) => {
      const { state, content: arenaContent } = flatRivalArena(gameplayVersion);
      putRivalPokemon(state, 900, 'blastoise', { q: 6, r: 5 }, arenaContent);
      putRivalPokemon(state, 901, 'graveler', { q: 6, r: 6 }, arenaContent);
      putRivalPokemon(state, 902, 'wartortle', { q: 6, r: 7 }, arenaContent);
      const mag = createMapUnit({ kind: 'pokemon', speciesId: 'magnemite' }, 801, 0, { q: 7, r: 6 }, arenaContent, 0, 1);
      mag.hp = 24; // survives Blastoise (13..15), then KO'd by v30 Graveler (12..14) while v29 Graveler hits Squirtle instead
      const sq = createMapUnit({ kind: 'pokemon', speciesId: 'squirtle' }, 802, 0, { q: 5, r: 6 }, arenaContent, 0, 1);
      sq.hp = 100;
      state.units[801] = mag;
      state.units[802] = sq;
      const events = resolveRivalRound(state, arenaContent);
      return events.filter(e => e.type === 'BattleResolved').map(e => ({ attackerId: e.attackerId, targetId: e.target.id, damage: e.damage }));
    };

    const serial29 = runVisit3Serial(29);
    expect(serial29.map(b => [b.attackerId, b.targetId])).toEqual([[900, 801], [901, 802], [902, 801]]);

    const serial30 = runVisit3Serial(30);
    expect(serial30.map(b => [b.attackerId, b.targetId])).toEqual([[900, 801], [901, 801], [902, 802]]);
  });

  test('Tera timing window via step(): locked before 28th tech completes, takes effect before round-end rival strike once cast during player turn', () => {
    const buildTeraTimingState = (unlockedCount: number) => {
      const { state, content: arenaContent } = flatRivalArena(30, { eraProgression: 'full-v1' });
      state.turnOrder = [0];
      state.activePlayerId = 0;
      state.players[0]!.research.unlockedIds = [...TREE_TECH_IDS.slice(0, unlockedCount)];
      state.expansion!.essences!.stock[0]!.tide = 30;
      putRivalPokemon(state, 900, 'charizard', { q: 6, r: 6 }, arenaContent);
      const bulb = createMapUnit({ kind: 'pokemon', speciesId: 'bulbasaur' }, 804, 0, { q: 6, r: 5 }, arenaContent, 0, 1);
      bulb.hp = 100;
      const rat = createMapUnit({ kind: 'pokemon', speciesId: 'rattata' }, 802, 0, { q: 5, r: 6 }, arenaContent, 0, 1);
      rat.hp = 90;
      state.units[804] = bulb;
      state.units[802] = rat;
      refreshKnowledge(state, arenaContent);
      return { state, content: arenaContent };
    };

    // Case A: only 27 techs unlocked -> Terastallize rejected ('ability-locked'); even if 28th tech completes during EndTurn economy,
    // the player has no window to cast Tera before resolveRivalRound runs, so Charizard strikes Bulbasaur.
    {
      const { state, content: arenaContent } = buildTeraTimingState(27);
      const nextTech = TREE_TECH_IDS[27]!;
      state.players[0]!.research.techId = nextTech;
      state.players[0]!.research.reserve = 1000; // finishes the 28th tech during round-end resolveEconomy
      expect(validateEraAbilityAction(state, 0, { type: 'Terastallize', unitId: 804, typeId: 'water' }, arenaContent)).toBe('ability-locked');
      const rejected = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'Terastallize', unitId: 804, typeId: 'water' } }, arenaContent);
      expect(rejected).toEqual({ ok: false, reason: 'invalid-command' });

      const end = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } }, arenaContent);
      expect(end.ok).toBe(true);
      if (!end.ok) return;
      expect(end.state.players[0]!.research.unlockedIds).toContain(nextTech);
      const rivalBattle = end.events.map(e => e.payload).find(p => p.type === 'BattleResolved' && p.attackerId === 900);
      expect(rivalBattle?.type === 'BattleResolved' && rivalBattle.target).toEqual({ kind: 'unit', id: 804 });
    }

    // Case B: 28 techs already unlocked before player's turn -> Terastallize succeeds and takes effect before round-end Charizard strike -> flips to Rattata.
    {
      const { state, content: arenaContent } = buildTeraTimingState(28);
      const cast = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'Terastallize', unitId: 804, typeId: 'water' } }, arenaContent);
      expect(cast.ok).toBe(true);
      if (!cast.ok) return;
      expect(cast.events.some(e => e.payload.type === 'EraAbilityUsed' && e.payload.ability === 'tera' && e.payload.unitId === 804)).toBe(true);
      expect(cast.state.expansion!.eraAbilities!.units[804]?.tera).toBe('water');
      expect(cast.state.expansion!.essences!.stock[0]!.tide).toBe(10);

      const end = step(cast.state, { actorId: 0, expectedSeq: cast.state.commandSeq, action: { type: 'EndTurn' } }, arenaContent);
      expect(end.ok).toBe(true);
      if (!end.ok) return;
      const rivalBattle = end.events.map(e => e.payload).find(p => p.type === 'BattleResolved' && p.attackerId === 900);
      expect(rivalBattle?.type === 'BattleResolved' && rivalBattle.target).toEqual({ kind: 'unit', id: 802 });
    }
  });

  test('save replay integrity: v27/v28/v29 (including legacy pre-W1 v29) and v30 saves deserialize cleanly', () => {
    // 1. Legacy pre-W1 v29 save fixture (no eliminationCleanup) replays identically via deserializeSave.
    const legacyFixture = readFileSync(new URL('./fixtures/legacy-v29-eliminated-save.json', import.meta.url), 'utf8');
    const legacyLoaded = deserializeSave(legacyFixture);
    expect(legacyLoaded.state.setup.gameplayVersion).toBe(29);
    expect(legacyLoaded.state.setup.eliminationCleanup).toBeUndefined();

    // 2. Real v27, v28, v29, and v30 games played through rival arrival and active rival rounds serialize and replay identically.
    for (const gameplayVersion of [27, 28, 29, 30] as const) {
      const gameSetup: GameSetup = {
        seed: 31,
        width: 24,
        height: 16,
        roundLimit: 100,
        expansionVersion: 1,
        eraProgression: 'simple-v1',
        gameplayVersion,
        players: [
          { id: 0, controller: 'human', starterId: 'bulbasaur' },
          { id: 1, controller: 'ai' },
        ],
      };
      const gameContent = contentFor(gameSetup);
      let state = createGame(gameSetup, gameContent);
      const commands: Command[] = [];
      const targetRound = RIVAL_RULES_V24.arrivals[0] + 2;
      while (state.round < targetRound && !state.outcome) {
        const cmd: Command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } };
        const res = step(state, cmd, gameContent);
        if (!res.ok) throw new Error(res.reason);
        commands.push(cmd);
        state = res.state;
      }
      expect(state.expansion!.rivals!.byPlayer[0]!.encounter).toBeGreaterThanOrEqual(1);
      const versions = gameVersions();
      const log: CommandLog = {
        version: 1,
        schemaVersion: versions.schemaVersion,
        rulesVersion: versions.rulesVersion,
        contentVersion: gameContent.version,
        setup: state.setup,
        commands,
      };
      const raw = serializeSave(state, log);
      const replayed = deserializeSave(raw);
      expect(canonicalSerialize(replayed.state)).toBe(canonicalSerialize(state));
    }

    // 3. Real v30 target-flip save boundary (Squirtle + Oak + trained Pidgey vs Visit 1 Beldum on seed 31):
    // Before R9 rival strike (pre-flip) and after R9 rival strike (post-flip) both deserialize cleanly on v30;
    // v29 keeps striking Pidgey (steel 100 > 50) while v30 flips to Squirtle (psychic 100 === steel 100, lower HP/ID).
    const playBeldumFlip = (gameplayVersion: 29 | 30) => {
      const flipSetup: GameSetup = {
        seed: 31, width: 24, height: 16, roundLimit: 100,
        expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion,
        players: [
          { id: 0, controller: 'human', starterId: 'squirtle', leaderId: 'oak' },
          { id: 1, controller: 'ai' },
        ],
      };
      const flipContent = contentFor(flipSetup);
      let cur = createGame(flipSetup, flipContent);
      const cmds: Command[] = [];
      const apply = (action: Command['action']) => {
        const cmd: Command = { actorId: cur.activePlayerId, expectedSeq: cur.commandSeq, action };
        const res = step(cur, cmd, flipContent);
        if (!res.ok) return null;
        cmds.push(cmd);
        cur = res.state;
        return res;
      };
      const stepCloser = (unitId: number, targetHex: { q: number; r: number }, stopDist: number) => {
        const u = cur.units[unitId];
        if (!u || !isMapUnit(u)) return;
        const curDist = hexDistance(u.position, targetHex, cur.map);
        if (curDist <= stopDist) return;
        const paths = reachablePaths(observe(cur, 0, flipContent), unitId, flipContent);
        let best: { q: number; r: number } | null = null;
        let bestDist = curDist;
        for (const [idxStr, path] of Object.entries(paths)) {
          if (path.length <= 1) continue;
          const dest = indexToHex(Number(idxStr), cur.map);
          const d = hexDistance(dest, targetHex, cur.map);
          if (d >= stopDist && d < bestDist) { bestDist = d; best = dest; }
        }
        if (best) apply({ type: 'Move', unitId, to: best });
      };
      let queued = false;
      let preFlipSave: string | null = null;
      let postFlipSave: string | null = null;
      let firstRivalTargetSpecies: SpeciesId | null = null;
      const versions = gameVersions();
      while (cur.round <= 12 && !cur.outcome && !firstRivalTargetSpecies) {
        if (cur.activePlayerId === 0) {
          const p0 = cur.players[0]!;
          const hq = cur.cities[p0.headquartersCityId]!;
          if (!p0.research.techId && !p0.research.unlockedIds.includes('domestication')) apply({ type: 'SetResearch', techId: 'domestication' });
          if (!queued && p0.research.unlockedIds.includes('domestication') && hq.queue.length === 0) {
            if (apply({ type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: { kind: 'pokemon', defId: 'pidgey' } }] })) queued = true;
          }
          const ledger = cur.expansion!.rivals!.byPlayer[0]!;
          const pokes = Object.values(cur.units).filter(isMapUnit).filter((u): u is Extract<MapUnit, { kind: 'pokemon' }> => u.ownerId === 0 && u.kind === 'pokemon');
          if (ledger.activeUnitIds.length && pokes.length >= 2) {
            const rival = cur.units[ledger.activeUnitIds[0]!]!;
            if (isMapUnit(rival)) {
              const sq = pokes.find(u => u.speciesId === 'squirtle');
              const pg = pokes.find(u => u.speciesId === 'pidgey');
              if (sq && pg) {
                if (sq.actionLeft > 0) stepCloser(sq.id, rival.position, 1);
                const sqNow = cur.units[sq.id] as MapUnit;
                const sqDist = hexDistance(sqNow.position, rival.position, cur.map);
                if (pg.actionLeft > 0) stepCloser(pg.id, rival.position, sqDist <= 1 ? 1 : 2);
              }
            }
          } else if (ledger.pending && pokes.length === 1 && pokes[0]!.actionLeft > 0) {
            stepCloser(pokes[0]!.id, indexToHex(ledger.pending.tileIndex, cur.map), 2);
          }
        }
        const beforeState = cur;
        const beforeCmds = [...cmds];
        const ended = apply({ type: 'EndTurn' });
        if (!ended) throw new Error('EndTurn rejected');
        const rivalHit = ended.events.map(e => e.payload).find(p =>
          p.type === 'BattleResolved' && beforeState.expansion?.rivals?.unitTargets?.[p.attackerId] !== undefined && p.target.kind === 'unit');
        if (rivalHit?.type === 'BattleResolved' && rivalHit.target.kind === 'unit') {
          const hitUnit = beforeState.units[rivalHit.target.id]!;
          if (hitUnit.kind === 'pokemon') firstRivalTargetSpecies = hitUnit.speciesId;
          preFlipSave = serializeSave(beforeState, { version: 1, schemaVersion: versions.schemaVersion, rulesVersion: versions.rulesVersion, contentVersion: flipContent.version, setup: beforeState.setup, commands: beforeCmds });
          postFlipSave = serializeSave(cur, { version: 1, schemaVersion: versions.schemaVersion, rulesVersion: versions.rulesVersion, contentVersion: flipContent.version, setup: cur.setup, commands: [...cmds] });
        }
      }
      return { firstRivalTargetSpecies, preFlipSave, postFlipSave };
    };

    const flip29 = playBeldumFlip(29);
    const flip30 = playBeldumFlip(30);
    expect(flip29.firstRivalTargetSpecies).toBe('pidgey');
    expect(flip30.firstRivalTargetSpecies).toBe('squirtle');
    expect(flip29.preFlipSave && flip29.postFlipSave).toBeTruthy();
    expect(flip30.preFlipSave && flip30.postFlipSave).toBeTruthy();
    expect(deserializeSave(flip29.preFlipSave!).state.setup.gameplayVersion).toBe(29);
    expect(deserializeSave(flip29.postFlipSave!).state.setup.gameplayVersion).toBe(29);
    expect(deserializeSave(flip30.preFlipSave!).state.setup.gameplayVersion).toBe(30);
    expect(deserializeSave(flip30.postFlipSave!).state.setup.gameplayVersion).toBe(30);
  });
});
