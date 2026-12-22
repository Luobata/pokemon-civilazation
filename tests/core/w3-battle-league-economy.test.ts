import { describe, expect, test } from 'vitest';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import { AUDIT_SYSTEMS } from '../../src/audit/catalog.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import type { GameplayVersion } from '../../src/content/eras.ts';
import { ESSENCE_RULES } from '../../src/content/essences.ts';
import { GAME_CONTENT, contentFor } from '../../src/content/units.ts';
import type { Content, SpeciesId, UnitIdentity } from '../../src/content/units.ts';
import { planNext } from '../../src/ai/plan.ts';
import { rememberCityRejection } from '../../src/ai/memory.ts';
import type { RejectedCitySite } from '../../src/ai/memory.ts';
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { suggestProduction } from '../../src/browser/economy-panel.ts';
import { leagueSummary } from '../../src/browser/league-card.ts';
import { stakeMarkup } from '../../src/browser/lineup-picker.ts';
import { createCity } from '../../src/core/city.ts';
import { championshipNpcEntrants, resolveCivilizationRound, seasonNpcEntrants } from '../../src/core/civilization-systems.ts';
import { bestAttackType, speciesAttackTypes } from '../../src/core/combat-math.ts';
import { resolveAttack } from '../../src/core/combat.ts';
import { compareDeficitDisband, resolveEconomy, viewProjectedNextGold } from '../../src/core/economy.ts';
import { validateEconomyAction } from '../../src/core/economy-commands.ts';
import { faithVictory } from '../../src/core/faith-legends.ts';
import { createGame } from '../../src/core/game.ts';
import { GOLD_SINK_REASONS, goldSinkQuote, viewGoldSinkQuote } from '../../src/core/gold-sinks.ts';
import { hexDistance, hexToIndex, neighbors } from '../../src/core/hex.ts';
import type { Hex } from '../../src/core/hex.ts';
import { leagueRosterEntrants, leagueTeamPower } from '../../src/core/league-roster.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { Command, GameOutcome, GameSetup, GameState, MapUnit } from '../../src/core/model.ts';
import { resolveNestRound } from '../../src/core/nests.ts';
import { fleeTile } from '../../src/core/opening-safety.ts';
import { validatePolicyAction } from '../../src/core/policies.ts';
import { previewAttack } from '../../src/core/preview.ts';
import { resolveRecovery } from '../../src/core/recovery.ts';
import { canonicalSerialize } from '../../src/core/snapshot.ts';
import { stateProtectedCivilian } from '../../src/core/stacking.ts';
import { step } from '../../src/core/step.ts';
import { unitStrengthBreakdown } from '../../src/core/strength.ts';
import { createMapUnit } from '../../src/core/unit.ts';
import { gameVersions } from '../../src/core/versions.ts';
import { observe, projectEvents, refreshKnowledge } from '../../src/core/vision.ts';

function duelSetup(gameplayVersion: GameplayVersion, seed = 42): GameSetup {
  return {
    seed,
    width: 24,
    height: 16,
    expansionVersion: 1,
    multiplayer: true,
    eraProgression: 'simple-v1',
    gameplayVersion,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
      { id: 1, controller: 'human', starterId: 'charmander', leaderId: 'brock' },
    ],
  };
}

function flatGrassGame(gameplayVersion: GameplayVersion): { state: GameState; content: Content } {
  const state = createGame(duelSetup(gameplayVersion), GAME_CONTENT);
  state.map.tiles = state.map.tiles.map(() => 'grassland');
  delete state.map.features;
  for (const id of Object.keys(state.units).map(Number)) delete state.units[id];
  if (state.expansion?.world) {
    state.expansion.world.nests = {};
    state.expansion.world.rampagingUnitIds = [];
  }
  return { state, content: GAME_CONTENT };
}

function putUnit(state: GameState, id: number, ownerId: number | null, identity: UnitIdentity, position: Hex, content: Content, hp?: number): MapUnit {
  const unit = createMapUnit(identity, id, ownerId, position, content, 0, 1);
  if (hp !== undefined) unit.hp = hp;
  state.units[id] = unit;
  return unit;
}

describe('W3 (§2.3): League NPC scaling, exhibition rules, and wording', () => {
  test('v30 scales NPC team power by team size (0.85 / 0.92 / 1.00) while v29 and default calls stay unchanged', () => {
    const content = contentFor(duelSetup(30, 31));
    for (const [season, expectedFactor] of [[1, 0.85], [2, 0.85], [3, 0.92], [4, 0.92], [5, 1], [6, 1]] as const) {
      for (let slot = 1; slot <= 6; slot++) {
        const v29Power = leagueTeamPower(season, slot, content);
        const v30Power = leagueTeamPower(season, slot, content, true);
        expect(leagueTeamPower(season, slot, content, false)).toBe(v29Power);
        expect(v30Power).toBe(Math.floor(v29Power * Math.round(expectedFactor * 1000) / 1000));
      }
    }

    const v29Season1 = championshipNpcEntrants(31, 1, content, [], false);
    const v30Season1 = championshipNpcEntrants(31, 1, content, [], true);
    expect(championshipNpcEntrants(31, 1, content, [])).toEqual(v29Season1);
    expect(leagueRosterEntrants(31, 1, content, [], true)).toEqual(v30Season1);

    for (let i = 0; i < v29Season1.length; i++) {
      expect(v30Season1[i]!.entrantId).toBe(v29Season1[i]!.entrantId);
      expect(v30Season1[i]!.roster).toHaveLength(4);
      for (let m = 0; m < v29Season1[i]!.roster.length; m++) {
        const a = v29Season1[i]!.roster[m]!;
        const b = v30Season1[i]!.roster[m]!;
        const sum29 = a.maxHp + a.attack + a.defense;
        const sum30 = b.maxHp + b.attack + b.defense;
        expect(Math.abs(sum30 - sum29 * 0.85)).toBeLessThanOrEqual(2);
      }
    }
  });

  test('v30 pre-season lineup announcement and view lineup match actual resolved NPC entrants', () => {
    const state = createGame(duelSetup(30, 31));
    const content = contentFor(state.setup);
    const civContent = { ...CIVILIZATION_CONTENT, world: content };
    const champ = state.expansion!.civilization.championship;

    // 6 rounds before nextRound -> ChampionshipLineupAnnounced fires (public notice 5 rounds ahead).
    state.round = champ.nextRound - 6;
    const announceEvents = resolveCivilizationRound(state, civContent);
    const announced = announceEvents.find(event => event.type === 'ChampionshipLineupAnnounced');
    expect(announced?.type).toBe('ChampionshipLineupAnnounced');
    if (announced?.type !== 'ChampionshipLineupAnnounced') return;

    // 5 rounds before nextRound -> view exposes full NPC lineup with v30-scaled stats.
    state.round = champ.nextRound - 5;
    const viewLineup = observe(state, 0, content).expansion!.civilization.championship.lineup!;
    expect(viewLineup.map(npc => ({ entrantId: npc.entrantId, name: npc.name, speciesIds: npc.roster.map(m => m.speciesId) })))
      .toEqual(announced.entrants);
    expect(viewLineup).toEqual(seasonNpcEntrants(state, civContent, []).npcs);

    // Resolve championship with 0 player entrants: all 6 NPC slots must match the announced lineup Pokémon-for-Pokémon.
    state.round = champ.nextRound;
    const resolvedEvents = resolveCivilizationRound(state, civContent);
    const resolved = resolvedEvents.find(event => event.type === 'ChampionshipResolved');
    expect(resolved?.type).toBe('ChampionshipResolved');
    if (resolved?.type !== 'ChampionshipResolved') return;
    expect(resolved.season.entrants.map(e => ({ entrantId: e.entrantId, speciesIds: e.roster.map(m => m.speciesId) })))
      .toEqual(announced.entrants.map(e => ({ entrantId: e.entrantId, speciesIds: e.speciesIds })));
    for (let i = 0; i < viewLineup.length; i++) {
      const actual = resolved.season.entrants.find(e => e.entrantId === viewLineup[i]!.entrantId)!;
      expect(actual.roster.map(m => ({ speciesId: m.speciesId, maxHp: m.maxHp, attack: m.attack, defense: m.defense })))
        .toEqual(viewLineup[i]!.roster.map(m => ({ speciesId: m.speciesId, maxHp: m.maxHp, attack: m.attack, defense: m.defense })));
    }
  });

  test('v30 conference is an exhibition (keeps map HP and actionLeft) and updates wording; v29 writes back damage', () => {
    const runConference = (gameplayVersion: 29 | 30) => {
      const { state, content } = flatGrassGame(gameplayVersion);
      const teamIds: number[] = [];
      for (let i = 0; i < 6; i++) {
        const id = 500 + i;
        putUnit(state, id, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 2 + i, r: 2 }, content, 65 + i);
        teamIds.push(id);
      }
      refreshKnowledge(state, content);
      const reg = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'RegisterChampionshipTeam', unitIds: teamIds } }, content);
      expect(reg.ok).toBe(true);
      if (!reg.ok) throw new Error(reg.reason);
      const next = reg.state;
      const before = teamIds.map(id => ({ id, hp: next.units[id]!.hp, actionLeft: next.units[id]!.actionLeft }));
      next.round = next.expansion!.civilization.championship.nextRound;
      const events = resolveCivilizationRound(next, { ...CIVILIZATION_CONTENT, world: content });
      const resolved = events.find(event => event.type === 'ChampionshipResolved');
      if (resolved?.type !== 'ChampionshipResolved') throw new Error('Expected ChampionshipResolved');
      const after = teamIds.map(id => ({ id, hp: next.units[id]!.hp, actionLeft: next.units[id]!.actionLeft }));
      const view = observe(next, 0, content);
      return { before, after, summary: leagueSummary(view, resolved.season) };
    };

    const v30 = runConference(30);
    expect(v30.after).toEqual(v30.before);
    expect(v30.summary.detail).toContain('表演赛');
    expect(v30.summary.detail).not.toContain('带着战损');

    const v29 = runConference(29);
    expect(v29.after.every(u => u.actionLeft === 0)).toBe(true);
    expect(v29.after.some((u, i) => u.hp !== v29.before[i]!.hp)).toBe(true);
    expect(v29.summary.detail).toContain('带着战损');
  });
});

describe('W3 (§2.4): Combat fixes C1, C2, C3, and C6', () => {
  test('C1: v30 rampagers skip escorted civilians, startle unescorted civilians, do not snipe logistics from range 2, and still hit cornered civilians', () => {
    // 1. Escorted civilian is protected; rampager strikes the escort Pokémon instead.
    {
      const { state, content } = flatGrassGame(30);
      const rampager = putUnit(state, 900, null, { kind: 'pokemon', speciesId: 'sandshrew' }, { q: 6, r: 6 }, content);
      const civilian = putUnit(state, 901, 0, { kind: 'logistics', role: 'settler' }, { q: 7, r: 6 }, content);
      const escort = putUnit(state, 902, 0, { kind: 'pokemon', speciesId: 'bulbasaur' }, { q: 7, r: 6 }, content);
      state.expansion!.world.rampagingUnitIds = [rampager.id];
      const events = resolveNestRound(state, state.expansion!.world, content);
      expect(state.units[civilian.id]).toBeDefined();
      expect(state.units[civilian.id]!.hp).toBe(30);
      expect(events.some(e => e.type === 'BattleResolved' && e.target.kind === 'unit' && e.target.id === escort.id)).toBe(true);
    }

    // 2. Adjacent unescorted civilian is startled away instead of killed.
    {
      const { state, content } = flatGrassGame(30);
      const rampager = putUnit(state, 910, null, { kind: 'pokemon', speciesId: 'sandshrew' }, { q: 6, r: 6 }, content);
      const civilian = putUnit(state, 911, 0, { kind: 'logistics', role: 'settler' }, { q: 7, r: 6 }, content);
      state.expansion!.world.rampagingUnitIds = [rampager.id];
      const events = resolveNestRound(state, state.expansion!.world, content);
      expect(state.units[civilian.id]).toBeDefined();
      expect(isMapUnit(state.units[civilian.id]!)).toBe(true);
      expect(hexDistance(rampager.position, (state.units[civilian.id]! as MapUnit).position, state.map)).toBe(2);
      expect(events.some(e => e.type === 'CivilianFled' && e.unitId === civilian.id)).toBe(true);
      expect(events.some(e => e.type === 'BattleResolved')).toBe(false);
    }

    // 3. Ranged rampager (magnemite, range 2) at distance 2 from unescorted civilian moves closer instead of sniping.
    {
      const { state, content } = flatGrassGame(30);
      const rampager = putUnit(state, 920, null, { kind: 'pokemon', speciesId: 'magnemite' }, { q: 6, r: 6 }, content);
      const civilian = putUnit(state, 921, 0, { kind: 'logistics', role: 'settler' }, { q: 8, r: 6 }, content);
      state.expansion!.world.rampagingUnitIds = [rampager.id];
      const events = resolveNestRound(state, state.expansion!.world, content);
      expect(state.units[civilian.id]).toBeDefined();
      expect(events.some(e => e.type === 'BattleResolved')).toBe(false);
      expect(hexDistance((state.units[rampager.id]! as MapUnit).position, civilian.position, state.map)).toBe(1);
    }

    // 4. Cornered unescorted civilian (no valid escape tile) is still struck.
    {
      const { state, content } = flatGrassGame(30);
      const rampager = putUnit(state, 930, null, { kind: 'pokemon', speciesId: 'sandshrew' }, { q: 1, r: 0 }, content);
      const civilian = putUnit(state, 931, 0, { kind: 'logistics', role: 'settler' }, { q: 0, r: 0 }, content);
      // Block every neighbor of (0,0) with ocean tiles so the land settler has nowhere to flee.
      for (const hex of neighbors(civilian.position, state.map)) {
        if (hex.q === rampager.position.q && hex.r === rampager.position.r) continue;
        state.map.tiles[hexToIndex(hex, state.map)!] = 'ocean';
      }
      state.expansion!.world.rampagingUnitIds = [rampager.id];
      const events = resolveNestRound(state, state.expansion!.world, content);
      expect(state.units[civilian.id]).toBeUndefined();
      expect(events.some(e => e.type === 'BattleResolved' && e.target.kind === 'unit' && e.target.id === civilian.id)).toBe(true);
    }

    // 5. v29 preserves legacy rampager behavior (strikes unescorted civilian directly).
    {
      const { state, content } = flatGrassGame(29);
      const rampager = putUnit(state, 940, null, { kind: 'pokemon', speciesId: 'sandshrew' }, { q: 6, r: 6 }, content);
      const civilian = putUnit(state, 941, 0, { kind: 'logistics', role: 'settler' }, { q: 7, r: 6 }, content);
      state.expansion!.world.rampagingUnitIds = [rampager.id];
      const events = resolveNestRound(state, state.expansion!.world, content);
      expect(state.units[civilian.id]).toBeUndefined();
      expect(events.some(e => e.type === 'CivilianFled')).toBe(false);
    }
  });

  test('C2: v30 distance-2 attack leaves city at 1 HP without capturing while distance-1 captures; v29 still captures at distance 2', () => {
    const setupCityAttack = (gameplayVersion: 29 | 30, distance: 1 | 2) => {
      const { state, content } = flatGrassGame(gameplayVersion);
      state.diplomacy[0]!.status = 'war';
      const targetCity = createCity(800, 1, { q: 10, r: 6 }, false, content);
      targetCity.hp = 5;
      state.cities[targetCity.id] = targetCity;
      const attacker = putUnit(state, 801, 0, { kind: 'pokemon', speciesId: 'magneton' }, { q: 10 - distance, r: 6 }, content);
      refreshKnowledge(state, content);
      const preview = previewAttack(observe(state, 0, content), attacker.id, { kind: 'city', id: targetCity.id }, content);
      const events = resolveAttack(state, attacker.id, { kind: 'city', id: targetCity.id }, content);
      return { state, targetCity, preview, battle: events[0] };
    };

    const v30Ranged = setupCityAttack(30, 2);
    expect(v30Ranged.preview).toMatchObject({ ok: true, knockdown: 'none', counter: { trigger: 'always' } });
    expect(v30Ranged.battle).toMatchObject({ type: 'BattleResolved', capturedCity: false });
    expect(v30Ranged.targetCity.hp).toBe(1);
    expect(v30Ranged.targetCity.ownerId).toBe(1);

    const v30Melee = setupCityAttack(30, 1);
    expect(v30Melee.preview).toMatchObject({ ok: true, knockdown: 'guaranteed', counter: { trigger: 'never' } });
    expect(v30Melee.battle).toMatchObject({ type: 'BattleResolved', capturedCity: true });
    expect(v30Melee.targetCity.ownerId).toBe(0);

    const v29Ranged = setupCityAttack(29, 2);
    expect(v29Ranged.battle).toMatchObject({ type: 'BattleResolved', capturedCity: true });
    expect(v29Ranged.targetCity.ownerId).toBe(0);
  });

  test('C3: v30 dual-type attacker picks the more favourable type (piloswine vs magneton: -10 -> +20 / +24); single-type unchanged', () => {
    const runMatchup = (gameplayVersion: 29 | 30, attackerSpecies: SpeciesId, defenderSpecies: SpeciesId, researched: boolean) => {
      const { state, content } = flatGrassGame(gameplayVersion);
      state.diplomacy[0]!.status = 'war';
      if (researched) state.players[0]!.research.unlockedIds.push('typeResearch');
      const attacker = putUnit(state, 700, 0, { kind: 'pokemon', speciesId: attackerSpecies }, { q: 6, r: 6 }, content);
      const defender = putUnit(state, 701, 1, { kind: 'pokemon', speciesId: defenderSpecies }, { q: 7, r: 6 }, content, 1);
      refreshKnowledge(state, content);
      const view = observe(state, 0, content);
      const preview = previewAttack(view, attacker.id, { kind: 'unit', id: defender.id }, content);
      const queryPreview = RULE_QUERIES.attack(view, attacker.id, { kind: 'unit', id: defender.id }, content);
      expect(queryPreview).toEqual(preview);
      const breakdown = unitStrengthBreakdown(attacker, defender, 'grassland', 'grassland', researched, content, [], null, [], { attacker: 0, defender: 0 }, gameplayVersion >= 30);
      const events = resolveAttack(state, attacker.id, { kind: 'unit', id: defender.id }, content);
      const battle = events[0];
      if (battle?.type !== 'BattleResolved' || !preview.ok) throw new Error('Expected BattleResolved');
      return { breakdown, preview, battle };
    };

    const v29Base = runMatchup(29, 'piloswine', 'magneton', false);
    const v30Base = runMatchup(30, 'piloswine', 'magneton', false);
    const v30Researched = runMatchup(30, 'piloswine', 'magneton', true);

    expect(v29Base.breakdown.factors.find(f => f.label.startsWith('效果不好'))?.value).toBe(-10);
    expect(v30Base.breakdown.factors.find(f => f.label.startsWith('属性克制'))?.value).toBe(20);
    expect(v30Researched.breakdown.factors.find(f => f.label.startsWith('属性克制'))?.value).toBe(24);

    // Preview, authority damage, and knockdown record all share the same dual-type evaluation.
    expect(v30Base.preview.strength.factors.find(f => f.label.startsWith('属性克制'))?.value).toBe(20);
    expect(v30Researched.preview.strength.factors.find(f => f.label.startsWith('属性克制'))?.value).toBe(24);
    expect(v30Base.battle.damage).toBeGreaterThan(v29Base.battle.damage);
    expect(v30Base.preview.damage.min).toBeGreaterThan(v29Base.preview.damage.max);
    expect(v29Base.battle.knockdowns?.[0]?.effectiveness).toBe(50);
    expect(v30Base.battle.knockdowns?.[0]?.effectiveness).toBe(400);
    expect(v30Researched.battle.knockdowns?.[0]?.effectiveness).toBe(484);

    // Helper checks: avoids immunity when secondary type hits.
    expect(bestAttackType(speciesAttackTypes({ typeId: 'normal', secondaryTypeId: 'flying' }, true), ['ghost'], false))
      .toEqual({ attackType: 'flying', effectiveness: 100 });
    expect(bestAttackType(speciesAttackTypes({ typeId: 'normal', secondaryTypeId: 'flying' }, false), ['ghost'], false))
      .toEqual({ attackType: 'normal', effectiveness: 0 });

    // Single-type unit (charmander vs squirtle) produces identical strength and damage across v29 and v30.
    const single29 = runMatchup(29, 'charmander', 'squirtle', false);
    const single30 = runMatchup(30, 'charmander', 'squirtle', false);
    expect(single30.breakdown).toEqual(single29.breakdown);
    expect(single30.preview.damage).toEqual(single29.preview.damage);
  });

  test('C6: v30 ejects enemy units from a newly captured city tile to an adjacent empty legal tile, or knocks them down when boxed in; v29 unchanged', () => {
    // 1. Ejected to lowest-index legal empty adjacent tile.
    {
      const { state, content } = flatGrassGame(30);
      state.diplomacy[0]!.status = 'war';
      const city = createCity(850, 1, { q: 10, r: 6 }, false, content);
      city.hp = 1;
      state.cities[city.id] = city;
      const attacker = putUnit(state, 851, 0, { kind: 'pokemon', speciesId: 'machamp' }, { q: 9, r: 6 }, content);
      const garrison = putUnit(state, 852, 1, { kind: 'pokemon', speciesId: 'squirtle' }, { q: 10, r: 6 }, content);
      const events = resolveAttack(state, attacker.id, { kind: 'city', id: city.id }, content);
      expect(city.ownerId).toBe(0);
      const after = state.units[garrison.id]!;
      expect(isMapUnit(after)).toBe(true);
      if (isMapUnit(after)) {
        expect(hexDistance(after.position, city.position, state.map)).toBe(1);
        expect(hexToIndex(after.position, state.map)).not.toBe(hexToIndex(attacker.position, state.map));
      }
      expect(events.some(e => e.type === 'Moved' && e.unitId === garrison.id)).toBe(true);
    }

    // 2. Boxed in with no legal adjacent tile -> knocked down to recovering at owner's HQ.
    {
      const { state, content } = flatGrassGame(30);
      state.diplomacy[0]!.status = 'war';
      const city = createCity(860, 1, { q: 10, r: 6 }, false, content);
      city.hp = 1;
      state.cities[city.id] = city;
      const attacker = putUnit(state, 861, 0, { kind: 'pokemon', speciesId: 'machamp' }, { q: 9, r: 6 }, content);
      const garrison = putUnit(state, 862, 1, { kind: 'pokemon', speciesId: 'charmander' }, { q: 10, r: 6 }, content);
      for (const hex of neighbors(city.position, state.map)) {
        if (hex.q === attacker.position.q && hex.r === attacker.position.r) continue;
        state.map.tiles[hexToIndex(hex, state.map)!] = 'ocean';
      }
      const events = resolveAttack(state, attacker.id, { kind: 'city', id: city.id }, content);
      expect(city.ownerId).toBe(0);
      expect(state.units[garrison.id]!.location).toBe('recovering');
      expect(events.some(e => e.type === 'UnitRecovering' && e.unitId === garrison.id)).toBe(true);
      expect(events[0]?.type === 'BattleResolved' && events[0].knockedDownUnitIds.includes(garrison.id)).toBe(true);
    }

    // 3. v29 leaves enemy garrison on the captured city tile (unchanged).
    {
      const { state, content } = flatGrassGame(29);
      state.diplomacy[0]!.status = 'war';
      const city = createCity(870, 1, { q: 10, r: 6 }, false, content);
      city.hp = 1;
      state.cities[city.id] = city;
      const attacker = putUnit(state, 871, 0, { kind: 'pokemon', speciesId: 'machamp' }, { q: 9, r: 6 }, content);
      const garrison = putUnit(state, 872, 1, { kind: 'pokemon', speciesId: 'squirtle' }, { q: 10, r: 6 }, content);
      resolveAttack(state, attacker.id, { kind: 'city', id: city.id }, content);
      expect(city.ownerId).toBe(0);
      expect(isMapUnit(state.units[garrison.id]!)).toBe(true);
      expect((state.units[garrison.id]! as MapUnit).position).toEqual(city.position);
    }
  });
});

describe('W3 (§2.5 & §2.9): Economy deficit buffer (E1), projected gold (E2), rush-unneeded (E3), and bankrupt AI', () => {
  test('E1 + E2: v30 round-1 deficit buffers without disbanding, applies -15% attack / no map heal / no new Pokemon / AI skip, round-2 disbands 1 lowest-stage unit, solvency clears status', () => {
    const { state, content } = flatGrassGame(30);
    state.diplomacy[0]!.status = 'war';
    const hq = state.cities[state.players[0]!.headquartersCityId]!;
    state.players[0]!.gold = 0;

    // Create a roster matching diverse stages & logistics to test exact E1 disband priority:
    // settler (upkeep 0), builder (upkeep 1), trader (upkeep 1),
    // stage-1 rattata (#601, #605), stage-2 charmeleon (#602), stage-3 charizard (#603).
    const uSettler = putUnit(state, 600, 0, { kind: 'logistics', role: 'settler' }, { q: 2, r: 2 }, content);
    const uLowA = putUnit(state, 601, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 3, r: 2 }, content, 60);
    const uStage2 = putUnit(state, 602, 0, { kind: 'pokemon', speciesId: 'charmeleon' }, { q: 4, r: 2 }, content);
    const uStage3 = putUnit(state, 603, 0, { kind: 'pokemon', speciesId: 'charizard' }, { q: 5, r: 2 }, content);
    const uBuilder = putUnit(state, 604, 0, { kind: 'logistics', role: 'builder' }, { q: 6, r: 2 }, content);
    const uLowB = putUnit(state, 605, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 7, r: 2 }, content);
    const uTrader = putUnit(state, 606, 0, { kind: 'logistics', role: 'trader', homeCityId: hq.id }, { q: 8, r: 2 }, content);
    // Also a recovering stage-2 Pokemon to verify recovery countdown still runs while bankrupt (and stage-1 #605 disbands before it).
    state.units[607] = {
      ...createMapUnit({ kind: 'pokemon', speciesId: 'ivysaur' }, 607, 0, { q: 2, r: 3 }, content),
      location: 'recovering', position: null, cityId: hq.id, roundsLeft: 2, hp: 1, actionLeft: 0,
    };
    const enemy = putUnit(state, 699, 1, { kind: 'pokemon', speciesId: 'squirtle' }, { q: 6, r: 3 }, content);
    // Keep uStage3 adjacent to enemy for attack comparison.
    uStage3.position = { q: 5, r: 3 };
    refreshKnowledge(state, content);

    // E2: projectedNextGold before deficit round is negative and matches income - upkeep.
    const viewBefore = observe(state, 0, content);
    expect(viewBefore.economy.projectedNextGold).toBeDefined();
    expect(viewBefore.economy.projectedNextGold!).toBeLessThan(0);
    expect(viewProjectedNextGold(viewBefore, content)).toBe(viewBefore.economy.projectedNextGold);

    const solventPreview = previewAttack(viewBefore, uStage3.id, { kind: 'unit', id: enemy.id }, content);
    if (!solventPreview.ok) throw new Error('Expected solvent attack preview');

    // Round 1 deficit settlement: 0 disbanded, bankrupt set, GoldDeficit emitted.
    const r1Events = resolveEconomy(state, content);
    expect(r1Events.filter(e => e.type === 'UnitRemoved')).toHaveLength(0);
    expect(r1Events.some(e => e.type === 'GoldDeficit' && e.playerId === 0 && e.deficitRounds === 1)).toBe(true);
    expect(state.players[0]!.gold).toBe(viewBefore.economy.projectedNextGold);
    expect(state.players[0]!.gold).toBeLessThan(0);
    expect(state.players[0]!.bankrupt).toBe(true);
    expect(state.players[0]!.deficitRounds).toBe(1);

    // Penalty 1: overworld attack −15% (preview and authority agree and deal strictly less damage than solvent).
    refreshKnowledge(state, content);
    const bankruptView = observe(state, 0, content);
    const bankruptPreview = previewAttack(bankruptView, uStage3.id, { kind: 'unit', id: enemy.id }, content);
    if (!bankruptPreview.ok) throw new Error('Expected bankrupt attack preview');
    expect(bankruptPreview.strength.factors.some(f => f.label === '破产' && f.value < 0)).toBe(true);
    expect(bankruptPreview.damage.max).toBeLessThan(solventPreview.damage.max);
    const attackState = structuredClone(state);
    const battle = resolveAttack(attackState, uStage3.id, { kind: 'unit', id: enemy.id }, content)[0];
    if (battle?.type !== 'BattleResolved') throw new Error('Expected BattleResolved');
    expect(battle.damage).toBeGreaterThanOrEqual(bankruptPreview.damage.min);
    expect(battle.damage).toBeLessThanOrEqual(bankruptPreview.damage.max);

    // Penalty 2: map units do NOT heal naturally, while recovering unit countdown STILL advances.
    const hpBeforeRec = uLowA.hp;
    resolveRecovery(state, content);
    expect(uLowA.hp).toBe(hpBeforeRec);
    expect(state.units[607]!.location === 'recovering' && state.units[607]!.roundsLeft).toBe(1);

    // Penalty 3: cannot queue a NEW Pokémon while bankrupt, but CAN queue a building/settler and keep an existing Pokémon order.
    state.players[0]!.research.unlockedIds.push('commerce');
    expect(validateEconomyAction(state, 0, {
      type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: { kind: 'pokemon', defId: 'bulbasaur' } }],
    }, content)).toBe('invalid-production');
    expect(validateEconomyAction(state, 0, {
      type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: { kind: 'building', defId: 'meetingHall' } }],
    }, content)).toBeNull();
    expect(validateEconomyAction(state, 0, {
      type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: { kind: 'logistics', defId: 'settler' } }],
    }, content)).toBeNull();
    hq.queue = [{ id: 999, progress: 5, item: { kind: 'pokemon', defId: 'bulbasaur' } }];
    expect(validateEconomyAction(state, 0, {
      type: 'SetProductionQueue', cityId: hq.id, orders: [{ orderId: 999, item: { kind: 'pokemon', defId: 'bulbasaur' } }],
    }, content)).toBeNull();
    hq.queue = [];

    // Free (0-gold) government and policy swaps remain allowed while treasury is negative in v30, while paid swaps stay rejected.
    const polState = structuredClone(state);
    const polLedger = polState.expansion!.policies![0]!;
    polLedger.adopted = ['gymCode'];
    polLedger.governmentFreeSwap = true;
    polLedger.freeSwap = true;
    expect(validatePolicyAction(polState, 0, { type: 'SetGovernment', governmentId: 'gymLeague' })).toBeNull();
    expect(validatePolicyAction(polState, 0, { type: 'SetPolicies', policyIds: ['gymChallenge'] })).toBeNull();
    polLedger.governmentFreeSwap = false;
    polLedger.freeSwap = false;
    expect(validatePolicyAction(polState, 0, { type: 'SetGovernment', governmentId: 'gymLeague' })).toBe('government-gold');
    expect(validatePolicyAction(polState, 0, { type: 'SetPolicies', policyIds: ['gymChallenge'] })).toBe('policies-gold');

    // Bankrupt AI adaptation: even with income > upkeep, bankrupt AI must NOT queue a Pokémon.
    const aiState = structuredClone(state);
    aiState.players[0]!.controller = 'ai';
    aiState.players[0]!.personality = 'aggressive';
    aiState.cities[hq.id]!.buildingIds.push('meetingHall');
    for (const id of [601, 602, 603, 604, 605, 606, 607]) delete aiState.units[id];
    aiState.players[0]!.bankrupt = true;
    aiState.players[0]!.gold = -1;
    refreshKnowledge(aiState, content);
    const aiCmd = planNext(observe(aiState, 0, content), { ...RULE_QUERIES, content });
    if (aiCmd.action.type === 'SetProductionQueue') {
      expect(aiCmd.action.orders.some(o => o.item.kind === 'pokemon')).toBe(false);
    }

    // Round 2 consecutive deficit: disbands EXACTLY 1 unit — lowest-stage, lowest-upkeep, highest-id Pokemon (#605 rattata).
    const r2Events = resolveEconomy(state, content);
    const removed2 = r2Events.filter(e => e.type === 'UnitRemoved');
    expect(removed2).toHaveLength(1);
    expect(removed2[0]!.unitId).toBe(uLowB.id);
    expect(state.units[uLowB.id]).toBeUndefined();
    expect(state.units[uLowA.id]).toBeDefined();
    expect(state.units[uSettler.id]).toBeDefined();

    // Verify full disband comparator order: Pokemon (stage asc, upkeep asc, id desc) -> logistics (trader/builder id desc).
    const ordered = [uSettler, uBuilder, uTrader, uStage3, uStage2, uLowA]
      .filter(u => content.units[u.kind === 'pokemon' ? u.speciesId : u.role]!.upkeep > 0)
      .sort((a, b) => compareDeficitDisband(a, b, content))
      .map(u => u.id);
    expect(ordered).toEqual([uLowA.id, uStage2.id, uStage3.id, uTrader.id, uBuilder.id]);

    // Solvency lifts bankruptcy status (gold >= 0 in resolveEconomy).
    state.players[0]!.gold = 200;
    resolveEconomy(state, content);
    expect(state.players[0]!.bankrupt).toBeUndefined();
    expect(state.players[0]!.deficitRounds).toBeUndefined();
    expect(validateEconomyAction(state, 0, {
      type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: { kind: 'pokemon', defId: 'bulbasaur' } }],
    }, content)).toBeNull();

    // Mid-turn solvency via step() (e.g., clearing a nest) immediately clears bankrupt status.
    const nestState = structuredClone(state);
    nestState.players[0]!.gold = -5;
    nestState.players[0]!.bankrupt = true;
    nestState.players[0]!.deficitRounds = 1;
    const clearUnit = putUnit(nestState, 650, 0, { kind: 'pokemon', speciesId: 'charizard' }, { q: 12, r: 6 }, content);
    const nestPos = { q: 13, r: 6 };
    const nestIdx = hexToIndex(nestPos, nestState.map)!;
    nestState.expansion!.world.nests[99] = {
      id: 99, tileIndex: nestIdx, position: nestPos, speciesId: 'rattata', hp: 1, maxHp: 20, nextSpawnRound: 99, activeUnitIds: [],
    };
    refreshKnowledge(nestState, content);
    const cleared = step(nestState, { actorId: 0, expectedSeq: nestState.commandSeq, action: { type: 'ClearNest', unitId: clearUnit.id, nestId: 99 } }, content);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.state.players[0]!.gold).toBeGreaterThanOrEqual(0);
      expect(cleared.state.players[0]!.bankrupt).toBeUndefined();
    }
  });

  test('E1 pvp-a seat 1 R21 reproduction: 0 gold + 8 units retains all 8 units on first v30 deficit round while v29 disbands immediately', () => {
    const runScenario = (gameplayVersion: 29 | 30) => {
      const { state, content } = flatGrassGame(gameplayVersion);
      state.players[0]!.gold = 0;
      for (let i = 0; i < 8; i++) {
        putUnit(state, 510 + i, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 2 + i, r: 4 }, content);
      }
      const events = resolveEconomy(state, content);
      const remaining = Object.values(state.units).filter(u => u.ownerId === 0).length;
      return { events, remaining, player: state.players[0]! };
    };

    const v30 = runScenario(30);
    expect(v30.remaining).toBe(8);
    expect(v30.player.bankrupt).toBe(true);
    expect(v30.events.some(e => e.type === 'GoldDeficit' && e.playerId === 0)).toBe(true);
    expect(v30.events.filter(e => e.type === 'UnitRemoved')).toHaveLength(0);

    const v29 = runScenario(29);
    expect(v29.remaining).toBeLessThan(8);
    expect(v29.events.some(e => e.type === 'UnitRemoved')).toBe(true);
    expect(v29.events.some(e => e.type === 'GoldDeficit')).toBe(false);
    expect(v29.player.bankrupt).toBeUndefined();
    expect(observe(createGame(duelSetup(29)), 0).economy.projectedNextGold).toBeUndefined();
  });

  test('E3: v30 rejects RushProduction (rush-unneeded) on single-item naturally-completing queue, factoring Contest Hall 50% share and essence/gym boost identically on authority and view', () => {
    const { state, content } = flatGrassGame(30);
    const city = state.cities[state.players[0]!.headquartersCityId]!;
    state.players[0]!.gold = 500;
    const action = { type: 'RushProduction' as const, cityId: city.id };
    const assertQuotesEqual = () => {
      refreshKnowledge(state, content);
      const auth = goldSinkQuote(state, 0, action, content);
      const view = viewGoldSinkQuote(observe(state, 0, content), action, content);
      expect(view).toEqual(auth);
      return auth;
    };

    // Baseline HQ production on flat grass (let's read its exact yield from view).
    refreshKnowledge(state, content);
    const prod = observe(state, 0, content).economy.cities.find(c => c.id === city.id)!.yields.production;
    const settlerCost = content.units.settler.trainCost; // 24

    // 1. Single-item queue that finishes naturally this round -> rush-unneeded.
    city.queue = [{ id: 1, progress: settlerCost - prod, item: { kind: 'logistics', defId: 'settler' } }];
    expect(assertQuotesEqual()).toEqual({ ok: false, reason: 'rush-unneeded' });
    expect(GOLD_SINK_REASONS['rush-unneeded']).toContain('自然完工');

    // 2. Adding a second item to the queue allows rushing (overflow carries to queue[1]).
    city.queue = [
      { id: 1, progress: settlerCost - prod, item: { kind: 'logistics', defId: 'settler' } },
      { id: 2, progress: 0, item: { kind: 'logistics', defId: 'settler' } },
    ];
    expect(assertQuotesEqual().ok).toBe(true);

    // 3. Contest Hall under construction takes 50% production -> single-item queue no longer finishes naturally -> allowed!
    city.queue = [{ id: 1, progress: settlerCost - prod, item: { kind: 'logistics', defId: 'settler' } }];
    state.expansion!.contests![0]!.building[city.id] = 0;
    expect(assertQuotesEqual().ok).toBe(true);
    delete state.expansion!.contests![0]!.building[city.id];

    // 4. Essence + Gym training boost pushes a Pokemon order over completion -> rush-unneeded!
    const bulbaCost = content.species.bulbasaur.trainCost;
    // Set progress so base prod + normal essence boost (+2) falls 1 short, while matching gym boost (+4) finishes it.
    city.queue = [{ id: 3, progress: bulbaCost - prod - ESSENCE_RULES.trainingBoost - 1, item: { kind: 'pokemon', defId: 'bulbasaur' } }];
    state.expansion!.essences!.stock[0]!.sylvan = ESSENCE_RULES.trainingSpend;
    expect(assertQuotesEqual().ok).toBe(true); // +2 boost -> 1 short -> rush allowed
    state.expansion!.essences!.gyms[city.id] = 'sylvan';
    expect(assertQuotesEqual()).toEqual({ ok: false, reason: 'rush-unneeded' }); // +4 gym boost -> finishes naturally

    // 4b. When an earlier-id city consumes the only matching essence stock, the second city does NOT get the boost -> both authority & view allow rush!
    const city2 = createCity(city.id + 50, 0, { q: 15, r: 6 }, false, content);
    state.cities[city2.id] = city2;
    refreshKnowledge(state, content);
    const prod2 = observe(state, 0, content).economy.cities.find(c => c.id === city2.id)!.yields.production;
    city2.queue = [{ id: 4, progress: bulbaCost - prod2 - ESSENCE_RULES.trainingBoost, item: { kind: 'pokemon', defId: 'bulbasaur' } }];
    // Stock is only 2: consumed by city (lower id), leaving 0 for city2 -> city2 falls short of bulbaCost without rush!
    const action2 = { type: 'RushProduction' as const, cityId: city2.id };
    refreshKnowledge(state, content);
    const auth2 = goldSinkQuote(state, 0, action2, content);
    const view2 = viewGoldSinkQuote(observe(state, 0, content), action2, content);
    expect(view2).toEqual(auth2);
    expect(auth2.ok).toBe(true);

    // 5. v29 still allows rushing a single-item queue that would finish this round.
    const { state: state29 } = flatGrassGame(29);
    const city29 = state29.cities[state29.players[0]!.headquartersCityId]!;
    state29.players[0]!.gold = 500;
    city29.queue = [{ id: 1, progress: settlerCost - 1, item: { kind: 'logistics', defId: 'settler' } }];
    expect(goldSinkQuote(state29, 0, { type: 'RushProduction', cityId: city29.id }, content).ok).toBe(true);
    expect(viewGoldSinkQuote(observe(state29, 0, content), { type: 'RushProduction', cityId: city29.id }, content).ok).toBe(true);
  });

  test('C1 pve-science map (seed 2027, 24x16) v30 AI: original rotation has 0 improper kills and positive rampager startles through R60 or verified legal faith win; independent same-map control completes R40 and R60', () => {
    const runRampagerTrajectory = (personalities: readonly ['expansion' | 'aggressive' | 'conservative', 'expansion' | 'aggressive' | 'conservative', 'expansion' | 'aggressive' | 'conservative']) => {
      const setup: GameSetup = {
        seed: 2027,
        width: 24,
        height: 16,
        roundLimit: 100,
        expansionVersion: 1,
        eraProgression: 'simple-v1',
        gameplayVersion: 30,
        players: personalities.map((personality, id) => ({ id, controller: 'ai' as const, personality })),
      };
      const content = contentFor(setup);
      const query = { ...RULE_QUERIES, content };
      const memory: RejectedCitySite[] = [];
      let state = createGame(setup, content);
      let completedRound40 = false;
      let rampagerBattlesThrough40 = 0;
      let improperKillsThrough40 = 0;
      let totalStartledThrough60 = 0;
      let rampagerStartledThrough60 = 0;
      let wildStartledThrough60 = 0;
      let improperKillsThrough60 = 0;
      const endedOutcomes: GameOutcome[] = [];

      const recordStep = (before: GameState, after: GameState, events: ReturnType<typeof step> extends infer R ? R extends { ok: true; events: infer E } ? E : never : never) => {
        const rampagers = new Set([
          ...(before.expansion?.world.rampagingUnitIds ?? []),
          ...(after.expansion?.world.rampagingUnitIds ?? []),
        ]);
        const inFirst40 = before.round <= 40;
        for (const ev of events) {
          if (ev.payload.type === 'GameEnded') endedOutcomes.push(ev.payload.outcome);
          if (ev.payload.type === 'CivilianFled') {
            totalStartledThrough60++;
            if (rampagers.has(ev.payload.wildId)) rampagerStartledThrough60++;
            else wildStartledThrough60++;
          }
          if (ev.payload.type === 'BattleResolved' && rampagers.has(ev.payload.attackerId)) {
            if (inFirst40) rampagerBattlesThrough40++;
            for (const kd of ev.payload.knockdowns ?? []) {
              if (kd.target.kind === 'logistics') {
                const attacker = before.units[ev.payload.attackerId] ?? after.units[ev.payload.attackerId];
                const victim = before.units[kd.target.id];
                const escorted = victim && isMapUnit(victim) ? stateProtectedCivilian(before, victim, content) : false;
                const escape = attacker && victim && isMapUnit(attacker) && isMapUnit(victim) ? fleeTile(before, attacker, victim, content) : null;
                if (escorted || escape !== null) {
                  improperKillsThrough60++;
                  if (inFirst40) improperKillsThrough40++;
                }
              }
            }
          }
        }
        if (after.round > 40) completedRound40 = true;
      };

      while (!state.outcome && state.round <= 60 && state.commandSeq < 50_000) {
        const before = state;
        const view = observe(before, before.activePlayerId, content);
        const command = planNext(view, query, memory);
        const res = step(before, command, content);
        if (res.ok) {
          recordStep(before, res.state, res.events);
          state = res.state;
        } else {
          rememberCityRejection(memory, view, command, res.reason);
          const ended = step(before, { actorId: view.playerId, expectedSeq: view.commandSeq, action: { type: 'EndTurn' } }, content);
          if (!ended.ok) break;
          recordStep(before, ended.state, ended.events);
          state = ended.state;
        }
      }
      return {
        state,
        content,
        completedRound40,
        rampagerBattlesThrough40,
        improperKillsThrough40,
        totalStartledThrough60,
        rampagerStartledThrough60,
        wildStartledThrough60,
        improperKillsThrough60,
        endedOutcomes,
      };
    };

    const assertNaturalTermination = (st: GameState, ended: readonly GameOutcome[], content: Content) => {
      expect(st.commandSeq).toBeLessThan(50_000);
      if (st.round > 60) {
        expect(st.outcome).toBeNull();
        return;
      }
      expect(st.round).toBeGreaterThanOrEqual(1);
      expect(st.round).toBeLessThanOrEqual(60);
      expect(st.outcome).not.toBeNull();
      const outcome = st.outcome!;
      expect(outcome.kind).toBe('faith');
      expect(outcome.round).toBe(st.round);
      expect(outcome.winners).toHaveLength(1);
      const winner = outcome.winners[0]!;
      expect(st.players[winner]).toBeDefined();
      expect(ended).toHaveLength(1);
      const evOutcome = ended[0]!;
      expect(evOutcome.kind).toBe('faith');
      expect(evOutcome.round).toBe(st.round);
      expect(evOutcome.winners).toEqual(outcome.winners);
      expect(faithVictory(st, winner, content).won).toBe(true);
    };

    // 1. Original natural trajectory (seed 2027, 24x16, expansion/aggressive/conservative):
    //    Allows either completing past round 60 or a verified legal early faith victory (without locking a fixed round/winner),
    //    while keeping active rampager combat, non-vacuous rampager startles, and 0 improper civilian kills.
    const natural = runRampagerTrajectory(['expansion', 'aggressive', 'conservative']);
    assertNaturalTermination(natural.state, natural.endedOutcomes, natural.content);
    if (natural.state.round > 40) expect(natural.completedRound40).toBe(true);
    expect(natural.rampagerBattlesThrough40).toBeGreaterThan(0);
    expect(natural.improperKillsThrough40).toBe(0);
    expect(natural.rampagerStartledThrough60 + natural.wildStartledThrough60).toBe(natural.totalStartledThrough60);
    expect(natural.rampagerStartledThrough60).toBeGreaterThan(0);
    expect(natural.improperKillsThrough60).toBe(0);

    // 2. Independent same-map, same-version pure-AI control (seed 2027, 24x16, conservative/conservative/expansion):
    //    Actually completes round 40 (module-plan.md §2.4 C1 checkpoint) AND runs past round 60 with active rampager
    //    combat, non-vacuous rampager-sourced CivilianFled > 0, 0 improper civilian kills, and bounded commandSeq.
    const control = runRampagerTrajectory(['conservative', 'conservative', 'expansion']);
    expect(control.state.commandSeq).toBeLessThan(50_000);
    expect(control.completedRound40).toBe(true);
    expect(control.rampagerBattlesThrough40).toBeGreaterThan(0);
    expect(control.improperKillsThrough40).toBe(0);
    expect(control.state.round).toBeGreaterThan(60);
    expect(control.state.outcome).toBeNull();
    expect(control.rampagerStartledThrough60 + control.wildStartledThrough60).toBe(control.totalStartledThrough60);
    expect(control.rampagerStartledThrough60).toBeGreaterThan(0);
    expect(control.improperKillsThrough60).toBe(0);

    // 3. Negative & positive controls for natural termination: early no-outcome stop, command exhaustion, non-faith outcome,
    //    missing/mismatched GameEnded event, and non-winning faithVictory state must all fail; post-R60 continuation passes.
    const baseEarly = structuredClone(natural.state);
    baseEarly.round = 35;
    baseEarly.commandSeq = 1234;
    expect(() => assertNaturalTermination({ ...baseEarly, outcome: null }, [], natural.content)).toThrow();
    expect(() => assertNaturalTermination({ ...baseEarly, round: 61, outcome: null, commandSeq: 50_000 }, [], natural.content)).toThrow();
    const nonFaithOutcome: GameOutcome = { kind: 'conquest', winners: [0], ranking: [], round: 35 };
    expect(() => assertNaturalTermination({ ...baseEarly, outcome: nonFaithOutcome }, [nonFaithOutcome], natural.content)).toThrow();
    if (natural.state.outcome && natural.state.outcome.kind === 'faith') {
      expect(() => assertNaturalTermination(natural.state, [], natural.content)).toThrow();
      expect(() => assertNaturalTermination(natural.state, [{ ...natural.state.outcome!, round: natural.state.round - 1 }], natural.content)).toThrow();
      const notWon = structuredClone(natural.state);
      notWon.expansion!.faith!.cityFaith = {};
      expect(() => assertNaturalTermination(notWon, natural.endedOutcomes, natural.content)).toThrow();
    }
    expect(() => assertNaturalTermination({ ...baseEarly, round: 61, outcome: null }, [], natural.content)).not.toThrow();
  }, 90_000);

  test('E1 round-end boundary (legal EndTurn + save/replay): trade gold recovering to 0 or > 0 clears deficitRounds so next deficit keeps grace buffer and sustained deficit disbands max 1', () => {
    for (const mode of ['zero', 'positive'] as const) {
      const setup = duelSetup(30, 42);
      const content = contentFor(setup);
      let state = createGame(setup, content);
      const savedSetup = structuredClone(state.setup);
      const commands: Command[] = [];
      const act = (actorId: number, action: Command['action']) => {
        const command: Command = { actorId, expectedSeq: state.commandSeq, action };
        const res = step(state, command, content);
        expect(res.ok, `${mode} R${state.round} P${actorId} ${action.type}`).toBe(true);
        if (!res.ok) throw new Error(res.reason);
        commands.push(command);
        const before = state;
        state = res.state;
        return { before, state, events: res.events };
      };
      const endRound = () => {
        act(0, { type: 'EndTurn' });
        return act(1, { type: 'EndTurn' });
      };

      const hqId = state.players[0]!.headquartersCityId;
      act(0, { type: 'SetResearch', techId: 'domestication' });
      act(0, { type: 'SetProductionQueue', cityId: hqId, orders: Array.from({ length: 3 }, () => ({ item: { kind: 'pokemon', defId: 'bulbasaur' } })) });
      while (state.round < 10) endRound();

      // R10: Establish a Trade Pact via legal commands (pays +4 gold at end of R15, R20, ...).
      act(0, { type: 'ProposeTrade', targetPlayerId: 1 });
      act(0, { type: 'EndTurn' });
      act(1, { type: 'RespondTrade', targetPlayerId: 0, accept: true });
      act(1, { type: 'EndTurn' });

      // R11: Drain treasury with 2 Poké Balls (-40 gold -> 13 gold).
      act(0, { type: 'BuyBall', cityId: hqId, ballId: 'pokeBall', quantity: 1 });
      act(0, { type: 'BuyBall', cityId: hqId, ballId: 'pokeBall', quantity: 1 });
      if (mode === 'zero') {
        // Queue a 5th Pokémon at R12 (finishes at R14 end: 4 - 4 = 0) so R15 starts at gold 0 with net -4.
        endRound();
        act(0, { type: 'SetProductionQueue', cityId: hqId, orders: [{ item: { kind: 'pokemon', defId: 'bulbasaur' } }] });
      }
      while (state.round < 15) endRound();

      // R15 round-end: resolveEconomy goes negative (-4 or -2), then TradeSettled (+4) restores treasury to 0 or +2.
      const unitsBeforeR15 = Object.values(state.units).filter(u => u.ownerId === 0).length;
      const r15 = endRound();
      const expectedGoldAfterR15 = mode === 'zero' ? 0 : 2;
      expect(state.players[0]!.gold).toBe(expectedGoldAfterR15);
      expect(state.players[0]!.bankrupt).toBeUndefined();
      expect(state.players[0]!.deficitRounds).toBeUndefined();
      expect(r15.events.filter(e => e.payload.type === 'UnitRemoved')).toHaveLength(0);
      expect(r15.events.some(e => e.payload.type === 'GoldDeficit' && e.payload.playerId === 0 && e.payload.deficitRounds === 1)).toBe(true);
      expect(r15.events.some(e => e.payload.type === 'TradeSettled' && e.payload.playerId === 0 && e.payload.gold === 4)).toBe(true);
      // Owner view, rival event projection, and rival view isolation all agree.
      const v0AfterR15 = observe(state, 0, content);
      const v1AfterR15 = observe(state, 1, content);
      expect(v0AfterR15.economy.player.gold).toBe(expectedGoldAfterR15);
      expect(v0AfterR15.economy.player.bankrupt).toBeUndefined();
      expect(v0AfterR15.economy.player.deficitRounds).toBeUndefined();
      expect(projectEvents(r15.before, r15.state, r15.events, 0, content).some(e => e.payload.type === 'GoldDeficit')).toBe(true);
      expect(projectEvents(r15.before, r15.state, r15.events, 1, content).some(e => e.payload.type === 'GoldDeficit')).toBe(false);
      expect(JSON.stringify(v1AfterR15)).not.toContain('"deficitRounds"');
      expect(Object.values(state.units).filter(u => u.ownerId === 0)).toHaveLength(unitsBeforeR15);

      // R16 round-end: first true round-end deficit -> grace buffer applies (0 disbanded, bankrupt=true, deficitRounds=1).
      const r16 = endRound();
      expect(state.players[0]!.gold).toBe(mode === 'zero' ? -4 : -1);
      expect(state.players[0]!.bankrupt).toBe(true);
      expect(state.players[0]!.deficitRounds).toBe(1);
      expect(r16.events.filter(e => e.payload.type === 'UnitRemoved')).toHaveLength(0);
      expect(r16.events.some(e => e.payload.type === 'GoldDeficit' && e.payload.playerId === 0 && e.payload.deficitRounds === 1)).toBe(true);
      expect(Object.values(state.units).filter(u => u.ownerId === 0)).toHaveLength(unitsBeforeR15);
      const v0AfterR16 = observe(state, 0, content);
      expect(v0AfterR16.economy.player.bankrupt).toBe(true);
      expect(v0AfterR16.economy.player.deficitRounds).toBe(1);

      // R17 round-end: sustained deficit (consecutive round 2) -> disbands at most 1 unit.
      const r17 = endRound();
      const removed17 = r17.events.filter(e => e.payload.type === 'UnitRemoved');
      expect(removed17).toHaveLength(1);
      expect(state.players[0]!.bankrupt).toBe(true);
      expect(state.players[0]!.deficitRounds).toBe(2);
      expect(Object.values(state.units).filter(u => u.ownerId === 0)).toHaveLength(unitsBeforeR15 - 1);

      // Save/replay round-trip from command 0 matches authoritative state and view byte-for-byte.
      const versions = gameVersions();
      const saveText = serializeSave(state, { version: 1, ...versions, contentVersion: content.version, setup: savedSetup, commands });
      const replayed = deserializeSave(saveText, content);
      expect(canonicalSerialize(replayed.state)).toBe(canonicalSerialize(state));
      expect(observe(replayed.state, 0, content)).toEqual(observe(state, 0, content));
    }
  });

  test('E1 round-end boundary: prosperity gold clears deficitRounds (to 0 and > 0), insufficient expansion income keeps deficit, mid-turn solvency does not reset grace buffer, and v29 is unchanged', () => {
    // 1. Prosperity gold (+2 from WorldSatisfactionSettled) recovering -2 -> 0 and -1 -> +1 clears both bankrupt and deficitRounds.
    for (const [pokemonCount, expectedGold] of [[3, 0], [2, 1]] as const) {
      const { state, content } = flatGrassGame(30);
      state.players[0]!.gold = 0;
      for (let i = 0; i < pokemonCount; i++) {
        putUnit(state, 710 + i, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 2 + i, r: 2 }, content);
      }
      state.expansion!.world.players[0]!.satisfaction = 60; // decays by 4 to 56 >= 50 -> +2 prosperityGold
      state.activePlayerId = 1;
      refreshKnowledge(state, content);

      const r1 = step(state, { actorId: 1, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) throw new Error(r1.reason);
      expect(r1.state.players[0]!.gold).toBe(expectedGold);
      expect(r1.state.players[0]!.bankrupt).toBeUndefined();
      expect(r1.state.players[0]!.deficitRounds).toBeUndefined();
      expect(r1.events.some(e => e.payload.type === 'WorldSatisfactionSettled' && e.payload.playerId === 0 && e.payload.prosperityGold === 2)).toBe(true);
      expect(r1.events.filter(e => e.payload.type === 'UnitRemoved')).toHaveLength(0);

      // Disable prosperity on next round: next deficit gets its full first-round grace buffer.
      const s2 = structuredClone(r1.state);
      s2.expansion!.world.players[0]!.satisfaction = 0;
      s2.players[0]!.gold = 0;
      s2.activePlayerId = 1;
      refreshKnowledge(s2, content);
      const r2 = step(s2, { actorId: 1, expectedSeq: s2.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) throw new Error(r2.reason);
      expect(r2.state.players[0]!.bankrupt).toBe(true);
      expect(r2.state.players[0]!.deficitRounds).toBe(1);
      expect(r2.events.filter(e => e.payload.type === 'UnitRemoved')).toHaveLength(0);

      // Next consecutive deficit round disbands exactly 1 unit.
      const s3 = structuredClone(r2.state);
      s3.activePlayerId = 1;
      refreshKnowledge(s3, content);
      const r3 = step(s3, { actorId: 1, expectedSeq: s3.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(r3.ok).toBe(true);
      if (!r3.ok) throw new Error(r3.reason);
      expect(r3.events.filter(e => e.payload.type === 'UnitRemoved')).toHaveLength(1);
    }

    // 2. Expansion income that leaves treasury still negative (-5 + 2 = -3) keeps deficitRounds = 1 -> next deficit disbands 1 unit.
    {
      const { state, content } = flatGrassGame(30);
      state.players[0]!.gold = 0;
      for (let i = 0; i < 6; i++) {
        putUnit(state, 720 + i, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 2 + i, r: 2 }, content);
      }
      state.expansion!.world.players[0]!.satisfaction = 60; // +2 prosperityGold -> -5 + 2 = -3 < 0
      state.activePlayerId = 1;
      refreshKnowledge(state, content);
      const r1 = step(state, { actorId: 1, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) throw new Error(r1.reason);
      expect(r1.state.players[0]!.gold).toBe(-3);
      expect(r1.state.players[0]!.bankrupt).toBe(true);
      expect(r1.state.players[0]!.deficitRounds).toBe(1);

      const s2 = structuredClone(r1.state);
      s2.expansion!.world.players[0]!.satisfaction = 0;
      s2.activePlayerId = 1;
      refreshKnowledge(s2, content);
      const r2 = step(s2, { actorId: 1, expectedSeq: s2.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(r2.ok).toBe(true);
      if (!r2.ok) throw new Error(r2.reason);
      expect(r2.events.filter(e => e.payload.type === 'UnitRemoved')).toHaveLength(1);
      expect(r2.state.players[0]!.deficitRounds).toBe(2);
    }

    // 3. Anti-abuse: temporary mid-turn recovery (ClearNest -> gold >= 0) lifts bankrupt immediately but keeps deficitRounds = 1;
    // spending back down before round-end still triggers round-2 disband (cannot farm grace rounds mid-turn).
    {
      const { state, content } = flatGrassGame(30);
      const hqId = state.players[0]!.headquartersCityId;
      state.players[0]!.research.unlockedIds.push('domestication');
      state.players[0]!.gold = -19;
      state.players[0]!.bankrupt = true;
      state.players[0]!.deficitRounds = 1;
      for (let i = 0; i < 4; i++) {
        putUnit(state, 730 + i, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 2 + i, r: 2 }, content);
      }
      const clearer = putUnit(state, 739, 0, { kind: 'pokemon', speciesId: 'charizard' }, { q: 12, r: 6 }, content);
      const nestPos = { q: 13, r: 6 };
      state.expansion!.world.nests[88] = {
        id: 88, tileIndex: hexToIndex(nestPos, state.map)!, position: nestPos, speciesId: 'rattata', hp: 1, maxHp: 20, nextSpawnRound: 99, activeUnitIds: [],
      };
      refreshKnowledge(state, content);

      // ClearNest (+24 nest + +15 opening objective) recovers gold to +20 -> lifts bankrupt mid-turn,
      // while deficitRounds stays 1 until round-end.
      const cleared = step(state, { actorId: 0, expectedSeq: state.commandSeq, action: { type: 'ClearNest', unitId: clearer.id, nestId: 88 } }, content);
      expect(cleared.ok).toBe(true);
      if (!cleared.ok) throw new Error(cleared.reason);
      expect(cleared.state.players[0]!.gold).toBe(20);
      expect(cleared.state.players[0]!.bankrupt).toBeUndefined();
      expect(cleared.state.players[0]!.deficitRounds).toBe(1);

      // Spend gold back down to 0 (BuyBall) so round-end falls negative again (no expansion rescue).
      const bought = step(cleared.state, { actorId: 0, expectedSeq: cleared.state.commandSeq, action: { type: 'BuyBall', cityId: hqId, ballId: 'pokeBall', quantity: 1 } }, content);
      expect(bought.ok).toBe(true);
      if (!bought.ok) throw new Error(bought.reason);
      expect(bought.state.players[0]!.gold).toBe(0);
      expect(bought.state.players[0]!.bankrupt).toBeUndefined();
      expect(bought.state.players[0]!.deficitRounds).toBe(1);
      const end0 = step(bought.state, { actorId: 0, expectedSeq: bought.state.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(end0.ok).toBe(true);
      if (!end0.ok) throw new Error(end0.reason);
      const end1 = step(end0.state, { actorId: 1, expectedSeq: end0.state.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(end1.ok).toBe(true);
      if (!end1.ok) throw new Error(end1.reason);
      expect(end1.events.filter(e => e.payload.type === 'UnitRemoved')).toHaveLength(1);
      expect(end1.state.players[0]!.bankrupt).toBe(true);
      expect(end1.state.players[0]!.deficitRounds).toBe(2);
    }

    // 4. v29 unchanged: round-end deficit disbands immediately inside resolveEconomy regardless of prosperity gold.
    {
      const { state, content } = flatGrassGame(29);
      state.players[0]!.gold = 0;
      for (let i = 0; i < 3; i++) {
        putUnit(state, 740 + i, 0, { kind: 'pokemon', speciesId: 'rattata' }, { q: 2 + i, r: 2 }, content);
      }
      state.expansion!.world.players[0]!.satisfaction = 60;
      state.activePlayerId = 1;
      refreshKnowledge(state, content);
      const r1 = step(state, { actorId: 1, expectedSeq: state.commandSeq, action: { type: 'EndTurn' } }, content);
      expect(r1.ok).toBe(true);
      if (!r1.ok) throw new Error(r1.reason);
      expect(r1.events.filter(e => e.payload.type === 'UnitRemoved').length).toBeGreaterThan(0);
      expect(r1.state.players[0]!.bankrupt).toBeUndefined();
      expect(r1.state.players[0]!.deficitRounds).toBeUndefined();
    }
  });

  test('W3 review polish (suggestions 2, 3, 5): bankrupt quick-fill fallback skips Pokemon, negative-gold rival stake clamps prize to 0, and audit catalog documents v30 exhibition', () => {
    // Suggestion 2: suggestProduction fallback skips Pokemon when bankrupt in v30.
    {
      const { state, content } = flatGrassGame(30);
      const hq = state.cities[state.players[0]!.headquartersCityId]!;
      hq.population = 1; // avoids the pop >= 2 settler rule so fallback branch is exercised
      state.players[0]!.gold = -5;
      state.players[0]!.bankrupt = true;
      refreshKnowledge(state, content);
      const view = observe(state, 0, content);
      const viewHq = view.economy.cities.find(c => c.id === hq.id)!;

      const withFallback = suggestProduction(view, viewHq, [
        { kind: 'pokemon', defId: 'bulbasaur' },
        { kind: 'logistics', defId: 'settler' },
      ], () => 3);
      expect(withFallback).toHaveLength(1);
      expect(withFallback[0]!.item).toEqual({ kind: 'logistics', defId: 'settler' });
      expect(validateEconomyAction(state, 0, {
        type: 'SetProductionQueue', cityId: hq.id, orders: [{ item: withFallback[0]!.item }],
      }, content)).toBeNull();

      const onlyPokemon = suggestProduction(view, viewHq, [{ kind: 'pokemon', defId: 'bulbasaur' }], () => 3);
      expect(onlyPokemon).toEqual([]);

      // Solvent v30 and v29 still suggest the Pokemon.
      delete state.players[0]!.bankrupt;
      state.players[0]!.gold = 20;
      const solventView = observe(state, 0, content);
      const solventPicks = suggestProduction(solventView, solventView.economy.cities.find(c => c.id === hq.id)!, [
        { kind: 'pokemon', defId: 'bulbasaur' },
        { kind: 'logistics', defId: 'settler' },
      ], () => 3);
      expect(solventPicks[0]?.item).toEqual({ kind: 'pokemon', defId: 'bulbasaur' });
    }

    // Suggestion 3: lineup-picker stakeMarkup clamps negative-gold rival duel prize to 0 (matching rival-duels.ts).
    {
      const { state, content } = flatGrassGame(30);
      state.players[0]!.gold = -10;
      refreshKnowledge(state, content);
      const negHtml = stakeMarkup(observe(state, 0, content), 'serious', 10);
      expect(negHtml).toContain('奖金 0 金');
      expect(negHtml).toContain('拿走 0 金');
      expect(negHtml).not.toMatch(/-\d+\s*金/);

      state.players[0]!.gold = 100;
      const posHtml = stakeMarkup(observe(state, 0, content), 'serious', 10);
      expect(posHtml).toContain('奖金 20 金');
    }

    // Suggestion 5: audit catalog s27-championship documents v30 exhibition alongside v29 writeback.
    {
      const champEntry = AUDIT_SYSTEMS.find(system => system.id === 's27-championship');
      expect(champEntry).toBeDefined();
      const rulesText = champEntry!.rules.join(' ');
      expect(rulesText).toContain('v30 起改为表演赛');
      expect(rulesText).toContain('不改变大地图参赛单位的 HP 与行动');
      expect(rulesText).toContain('v29 及以前大会战损写回参赛单位');
    }
  });
});
