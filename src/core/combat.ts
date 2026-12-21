import { wallBonus } from './opening.ts';
import { bankruptAttackPermille, cityCounterBreakdown, cityFactors, cityStrengthBreakdown, strengthDamage, strikeFactors, unitStrengthBreakdown } from './strength.ts';
import { affinityPermille, candyGold, classCounterPermille } from './unit-classes.ts';
import { stoneEvolutionsFor } from '../content/roster.ts';
import { isV30 } from '../content/eras.ts';
import { evolutionBlocker, evolutionOptions, playerGeneration, stoneAlternativeMatches, tileBiome } from './roster.ts';
import { eliminateCivilization } from './victory.ts';
import { leaderAttackMultiplier, leaderCaptureBonus, evolutionGold, mistyWaterMultiplier } from './leader-systems.ts';
import { leaderEffects } from '../content/leaders.ts';
import { relationFor } from './diplomacy.ts';
import { contentFor } from '../content/units.ts';
import type { Content } from '../content/units.ts';
import type { TechId } from '../content/economy.ts';
import { hexDistance, hexToIndex, neighbors } from './hex.ts';
import type { Hex } from './hex.ts';
import { fortifyFactors } from './stances.ts';
import { governorDefenseFactors } from './governors.ts';
import { isMapUnit } from './model.ts';
import type { CombatAction, CombatTarget, EventPayload, GameState, MapUnit, StepResult, KnockdownRecord, KnockdownCombatant } from './model.ts';
import { canEnterTile, waterAccess } from './movement.ts';
import { assignNewWorkers, cityCounterAttack, cleanWork } from './city.ts';
import { cityAssaultMultiplier } from './role-tactics.ts';
import { flankBonus } from './tactics.ts';
import { playerPolicyEffects } from './policies.ts';
import { clearGym, homeDefenseMultiplier } from './essences.ts';
import { zealotMultiplier } from './faith-legends.ts';
import { combatContext, consumeZMove, eraAttackMultiplier, eraDefenseMultiplier, teraTypes } from './era-abilities.ts';
import { bestAttackType, captureProbability, speciesAttackTypes } from './combat-math.ts';
import { randomBelow } from './rng.ts';
import { promotionCityMultiplier, promotionStrikeMultiplier } from './promotions.ts';
import { registerSpecies } from './unit.ts';
import { visibleTiles } from './vision-query.ts';
import { researchCaptureBonus } from './research-tasks.ts';
import { cityCounterTerrain, cityStrikeTerrain, isEmbarked, unitStrikeTerrain } from './terrain.ts';
import { isRaidUnit, isRivalUnit, rivalSpirit } from './state-queries.ts';
import { stateProtectedCivilian } from './stacking.ts';
import { maxRaidHit } from './max-raids.ts';
import { encounterCaptureChance, exhaustAfterStrike, firstBallUsed, isExhausted, protectedRecovery, useFirstBall } from './wild-encounters.ts';

type Rejection = Extract<StepResult, { ok: false }>['reason'];
const hasTech = (state: GameState, owner: number | null, tech: TechId) => owner !== null && state.players[owner].research.unlockedIds.includes(tech);
export function atWar(state: GameState, a: number, b: number): boolean {
  return state.diplomacy.some(pair => pair.a === Math.min(a, b) && pair.b === Math.max(a, b) && pair.status === 'war');
}
export function validateCombatAction(state: GameState, actor: number, action: CombatAction, content: Content = contentFor(state.setup)): Rejection | null {
  const unit = state.units[action.unitId];
  if (!unit || unit.ownerId !== actor || !isMapUnit(unit) || unit.kind !== 'pokemon') return 'unit-unavailable';
  if (!unit.actionLeft) return 'no-action';
  const definition = content.species[unit.speciesId], player = state.players[actor];
  if (action.type === 'Evolve') {
    if (stoneEvolutionsFor(content).some(path => path.fromSpeciesId === unit.speciesId && path.intoSpeciesId === action.intoSpeciesId)) return 'evolution-unavailable';
    const evolution = evolutionOptions(content, unit.speciesId).find(option => option.speciesId === action.intoSpeciesId);
    if (!evolution) return 'evolution-unavailable';
    const usesStone = action.stoneId !== undefined;
    if (usesStone) {
      const world = state.expansion?.world;
      if (!world || !stoneAlternativeMatches(evolution, action.stoneId!, state.setup.gameplayVersion)) return 'evolution-unavailable';
      if ((world.players[actor]?.stoneInventory[action.stoneId!] ?? 0) < 1) return 'evolution-unavailable';
    }
    if (evolutionBlocker(content, evolution, { generation: playerGeneration(player, state.setup.eraProgression), round: state.round, biome: tileBiome(state, unit.position) }, { skipConditionWithStone: usesStone })) return 'evolution-unavailable';
    // v19 Rare Candy: a stage-1 Pokémon short of XP may evolve for extra gold from generation 2.
    const candy = unit.xp < evolution.xp ? candyGold(state, player, state.setup.eraProgression, definition.stage, evolutionGold(player, evolution.gold)) : null;
    return (unit.xp >= evolution.xp ? player.gold >= evolutionGold(player, evolution.gold) : candy !== null && player.gold >= candy)
      && (!evolution.requiresTraining || hasTech(state, actor, 'training')) ? null : 'evolution-unavailable';
  }
  const target = action.type === 'Capture' ? state.units[action.targetUnitId]
    : action.target.kind === 'unit' ? state.units[action.target.id] : state.cities[action.target.id];
  const unavailable = action.type === 'Capture' ? 'capture-unavailable' : 'attack-unavailable';
  // v24 A2: a land unit carried on water cannot attack or capture.
  if (isEmbarked(unit, state.map, content)) return unavailable;
  if (!target || ('location' in target && !isMapUnit(target)) || !target.position
    || !visibleTiles(state, actor, content).has(hexToIndex(target.position, state.map)!)) return unavailable;
  const distance = hexDistance(unit.position, target.position, state.map);
  if (action.type === 'Capture') {
    // v24 C: a rival trainer's Pokémon cannot be caught.
    if ('kind' in target && isRivalUnit(state, target.id)) return 'capture-rival';
    // v26 D: a raid boss cannot be caught (the top damage dealer receives it).
    if ('kind' in target && isRaidUnit(state, target.id)) return unavailable;
    return 'kind' in target && target.kind === 'pokemon' && target.ownerId === null && distance === 1
      && hasTech(state, actor, 'domestication') && Object.hasOwn(content.balls, action.ballId)
      && hasTech(state, actor, content.balls[action.ballId].requiredTech) && player.ballInventory[action.ballId] > 0 ? null : unavailable;
  }
  if (target.ownerId === actor || (target.ownerId !== null && !atWar(state, actor, target.ownerId))) return unavailable;
  // v26 C2: a logistics unit sharing its tile with an own Pokémon cannot be targeted (never before v26).
  if ('kind' in target && stateProtectedCivilian(state, target as MapUnit, content)) return unavailable;
  if (distance < 1 || distance > definition.range || ('kind' in target && target.kind === 'logistics' && distance !== 1)) return unavailable;
  return null;
}
function experience(state: GameState, unit: MapUnit, base: number): void {
  // D33: sum this strike's XP, multiply both bonuses, floor once.
  const starter = unit.ownerId !== null && state.players[unit.ownerId].starterId === 'charmander' ? 1150 : 1000;
  const training = hasTech(state, unit.ownerId, 'training') ? 1250 : 1000;
  unit.xp += Math.floor(base * starter * training / 1_000_000);
}
function knockedDown(state: GameState, unit: MapUnit, sourceOwner: number | null, wildPhase: boolean, events: EventPayload[], source: MapUnit | null = null, content?: Content): void {
  if (sourceOwner !== null) state.players[sourceOwner].knockdownCount++;
  if (unit.ownerId === null || unit.kind === 'logistics') { delete state.units[unit.id]; return; }
  const city = Object.values(state.cities).filter(city => city.ownerId === unit.ownerId)
    .sort((a, b) => hexDistance(unit.position, a.position, state.map) - hexDistance(unit.position, b.position, state.map) || a.id - b.id)[0];
  if (!city) throw new Error('Surviving civilization must own a city.');
  // v27 ② newbie protection (pace-v27 §3.1): knocked out by a wild Pokémon up to round 30 — 1 round, back at 50% (null before v27).
  const protection = content ? protectedRecovery(state, source, content) : null;
  const roundsLeft = Math.max(1, (protection ? protection.roundsLeft : wildPhase ? 2 : 3) - leaderEffects(state.players[unit.ownerId].leaderId).recoveryReduction);
  state.units[unit.id] = { ...unit, location: 'recovering', position: null, cityId: city.id, roundsLeft, hp: 1, actionLeft: 0, ...(protection ? { recoverHpPercent: protection.hpPercent } : {}) };
  events.push({ type: 'UnitRecovering', playerId: unit.ownerId, unitId: unit.id, cityId: city.id, roundsLeft });
}
function combatant(unit: MapUnit, content: Content): KnockdownCombatant {
  return { id: unit.id, ownerId: unit.ownerId, kind: unit.kind, typeId: unit.kind === 'pokemon' ? content.species[unit.speciesId].typeId : null };
}
function unitStrike(state: GameState, attacker: MapUnit, defender: MapUnit, counter: boolean,
  wildPhase: boolean, content: Content, events: EventPayload[], knockdowns: KnockdownRecord[]): number {
  if (attacker.kind !== 'pokemon') return 0;
  const d = defender.kind === 'pokemon' ? content.species[defender.speciesId] : null;
  const roll = counter ? 100 : 85 + randomBelow(state.rng, 16);
  const era = combatContext(state);
  const v30 = isV30(state);
  const fromBiome = state.map.tiles[hexToIndex(attacker.position, state.map)!], toBiome = state.map.tiles[hexToIndex(defender.position, state.map)!];
  const rawHit = strengthDamage(unitStrengthBreakdown(attacker, defender, fromBiome, toBiome, hasTech(state, attacker.ownerId, 'typeResearch'), content,
    strikeFactors({ leader: counter ? 1000 : leaderAttackMultiplier(state, attacker.ownerId, leaderEffects(attacker.ownerId === null ? undefined : state.players[attacker.ownerId].leaderId).activeAttackMultiplier),
      enraged: attacker.enraged, flank: counter ? 0 : flankBonus(state.setup, attacker, defender, Object.values(state.units).filter(isMapUnit), state.map),
      misty: mistyWaterMultiplier(state, attacker.ownerId, attacker, content), home: homeDefenseMultiplier(true, defender, toBiome, content),
      eraAttack: eraAttackMultiplier(era, attacker, content, false, counter), eraDefense: eraDefenseMultiplier(era, defender),
      zealot: counter ? 1000 : zealotMultiplier(state, attacker.ownerId, attacker.position),
      assault: promotionStrikeMultiplier(state, attacker.id, -1, counter), bulwark: promotionStrikeMultiplier(state, -1, defender.id, counter),
      classCounter: classCounterPermille(state, attacker, defender, content), affinity: affinityPermille(state, attacker, content),
      bankrupt: counter ? 1000 : bankruptAttackPermille(state, attacker.ownerId === null ? undefined : state.players[attacker.ownerId], content) }),
    teraTypes(era, defender.id), [...unitStrikeTerrain(state.map, attacker, defender, counter, content), ...fortifyFactors(state, defender, counter)],
    { attacker: rivalSpirit(state, attacker.id), defender: rivalSpirit(state, defender.id) }, v30), roll, counter, defender.hp);
  // v27 ⑤ (pace-v27 §6): Max shields on a raid boss.
  const hit = maxRaidHit(state, attacker, defender, rawHit, content);
  if (!counter) consumeZMove(state, attacker.id);
  attacker.enraged = false;
  defender.hp = Math.max(0, defender.hp - hit);
  experience(state, attacker, (hit > 0 ? 10 : 0) + (defender.hp === 0 && d ? 40 * d.stage : 0));
  // v27 ② (pace-v27 §3.1): a wild Pokémon struck down to 40% is exhausted.
  const exhausted = exhaustAfterStrike(state, attacker, defender, content);
  if (exhausted) events.push(exhausted);
  if (defender.hp === 0) {
    knockdowns.push({ source: combatant(attacker, content), target: combatant(defender, content), counter,
      effectiveness: d ? bestAttackType(speciesAttackTypes(content.species[attacker.speciesId], v30), teraTypes(era, defender.id) ?? [d.typeId, ...(d.secondaryTypeId ? [d.secondaryTypeId] : [])], hasTech(state, attacker.ownerId, 'typeResearch')).effectiveness : 100 });
    knockedDown(state, defender, attacker.ownerId, wildPhase, events, attacker, content);
  }
  return hit;
}
/** W3 (v30 §2.4 C6): eject non-owner units left on a newly captured city tile to an adjacent legal empty tile, or knock them down. */
function ejectCityOccupants(state: GameState, cityId: number, attacker: MapUnit, wildPhase: boolean, content: Content,
  events: EventPayload[], knockdowns: KnockdownRecord[]): number[] {
  const city = state.cities[cityId];
  const cityIndex = hexToIndex(city.position, state.map);
  if (cityIndex === null) return [];
  const displaced = Object.values(state.units)
    .filter(isMapUnit)
    .filter(unit => unit.ownerId !== city.ownerId && hexToIndex(unit.position, state.map) === cityIndex)
    .sort((a, b) => a.id - b.id);
  const knockedIds: number[] = [];
  for (const unit of displaced) {
    const occupied = new Set([
      ...Object.values(state.units).filter(isMapUnit).map(other => hexToIndex(other.position, state.map)),
      ...Object.values(state.cities).map(other => hexToIndex(other.position, state.map)),
    ]);
    const access = unit.ownerId !== null ? waterAccess(state.players[unit.ownerId], content) : 0;
    const escape = neighbors(city.position, state.map)
      .map(hex => ({ hex, index: hexToIndex(hex, state.map) }))
      .filter((item): item is { hex: Hex; index: number } =>
        item.index !== null && !occupied.has(item.index) && canEnterTile(unit, state.map, item.index, content, access))
      .sort((a, b) => a.index - b.index)[0]?.hex ?? null;
    if (escape) {
      const from = { ...unit.position };
      unit.position = { ...escape };
      events.push({ type: 'Moved', unitId: unit.id, path: [from, { ...escape }] });
    } else {
      knockdowns.push({ source: combatant(attacker, content), target: combatant(unit, content), counter: false, effectiveness: 100 });
      knockedDown(state, unit, attacker.ownerId, wildPhase, events, attacker, content);
      knockedIds.push(unit.id);
    }
  }
  return knockedIds;
}
// Executes one validated battle, also used by neutral guards at stage 6.
export function resolveAttack(state: GameState, unitId: number, target: CombatTarget, content: Content = contentFor(state.setup), wildPhase = false): EventPayload[] {
  const attacker = state.units[unitId];
  if (!isMapUnit(attacker) || attacker.kind !== 'pokemon') throw new Error('Expected deployed attacker');
  const defender = target.kind === 'unit' ? state.units[target.id] : state.cities[target.id];
  if (!defender.position) throw new Error('Expected deployed target');
  const positions = [{ ...attacker.position }, { ...defender.position }], events: EventPayload[] = [];
  const knockdowns: KnockdownRecord[] = [];
  const displacedKnockedIds: number[] = [];
  attacker.actionLeft = 0;
  let hit: number;
  let counterDamage = 0, capturedCity = false;
  if (target.kind === 'unit') {
    const defendingUnit = state.units[target.id] as MapUnit;
    hit = unitStrike(state, attacker, defendingUnit, false, wildPhase, content, events, knockdowns);
    if (state.units[defendingUnit.id] && isMapUnit(state.units[defendingUnit.id]) && defendingUnit.kind === 'pokemon'
      && hexDistance(attacker.position, defendingUnit.position, state.map) <= content.species[defendingUnit.speciesId].range) {
      counterDamage = unitStrike(state, defendingUnit, attacker, true, wildPhase, content, events, knockdowns);
    }
  } else {
    const city = state.cities[target.id];
    const distance = hexDistance(attacker.position, city.position, state.map);
    const fromBiome = state.map.tiles[hexToIndex(attacker.position, state.map)!], cityBiome = state.map.tiles[hexToIndex(city.position, state.map)!];
    const owner = attacker.ownerId === null ? undefined : state.players[attacker.ownerId];
    hit = strengthDamage(cityStrengthBreakdown(attacker, fromBiome, cityBiome, content, cityFactors({
      assault: cityAssaultMultiplier(owner, state.setup.eraProgression, state.setup.gameplayVersion, attacker, content, distance, hasTech(state, attacker.ownerId, 'siegeCraft'))
        ?? (content.species[attacker.speciesId].role === 'siege' && hasTech(state, attacker.ownerId, 'siegeCraft') ? content.balance.effects.siegeMultiplier : 1000),
      leader: leaderAttackMultiplier(state, attacker.ownerId, leaderEffects(owner?.leaderId).activeAttackMultiplier), eraAttack: eraAttackMultiplier(combatContext(state), attacker, content, true, false),
      enraged: attacker.enraged, breacher: promotionCityMultiplier(state, attacker.id), affinity: affinityPermille(state, attacker, content),
      bankrupt: bankruptAttackPermille(state, owner, content) }), wallBonus(state.round, city.ownerId !== null && state.players[city.ownerId].headquartersCityId === city.id),
      [...cityStrikeTerrain(state.map, attacker, city.position, content), ...governorDefenseFactors(state, city.id)]), 85 + randomBelow(state.rng, 16), false, city.hp);
    attacker.enraged = false;
    consumeZMove(state, attacker.id);
    // W3 (v30 §2.4 C2): only melee-range (distance 1) attacks can reduce a city to 0 HP and capture it.
    const rangedNoCapture = isV30(state) && distance > 1;
    city.hp = Math.max(rangedNoCapture ? 1 : 0, city.hp - hit); experience(state, attacker, hit > 0 ? 10 : 0);
    if (city.hp === 0) {
      capturedCity = true;
      const previousOwner = city.ownerId;
      const headquarters = previousOwner !== null && state.players[previousOwner].headquartersCityId === city.id;
      if (!headquarters) for (const unit of Object.values(state.units)) if (unit.location === 'recovering' && unit.cityId === city.id) delete state.units[unit.id];
      if (state.expansion?.districts) city.queue = city.queue.filter(order => order.item.kind !== 'district' && order.item.kind !== 'legend');
      city.ownerId = attacker.ownerId!; city.hp = content.balance.city.capturedHp; city.capturedAtRound = state.round;
      if (state.expansion) delete state.expansion.civilization.pendingProductionByCity[city.id];
      clearGym(state, city.id);
      city.workedTileIds = []; city.lockedTileIds = [];
      for (const other of Object.values(state.cities)) cleanWork(state, other, content);
      assignNewWorkers(state, city, city.population, content);
      if (previousOwner !== null) {
        const pair = relationFor(state.diplomacy, attacker.ownerId!, previousOwner);
        if (pair?.status === 'war') pair.citiesLostSinceWar[previousOwner] = (pair.citiesLostSinceWar[previousOwner] ?? 0) + 1;
        if (headquarters) events.push(...eliminateCivilization(state, previousOwner, content));
      }
      if (isV30(state)) displacedKnockedIds.push(...ejectCityOccupants(state, city.id, attacker, wildPhase, content, events, knockdowns));
    } else if (city.ownerId !== null && distance <= 2) {
      const attack = cityCounterAttack(state.players[city.ownerId], content);
      counterDamage = strengthDamage(cityCounterBreakdown(attack, attacker, state.map.tiles[hexToIndex(city.position, state.map)!], state.map.tiles[hexToIndex(attacker.position, state.map)!], content,
        cityCounterTerrain(state.map, city.position, attacker, content)), 100, true, attacker.hp);
      attacker.hp = Math.max(0, attacker.hp - counterDamage);
      if (attacker.hp === 0) {
        knockdowns.push({ source: { id: city.id, ownerId: city.ownerId, kind: 'city', typeId: null }, target: combatant(attacker, content), effectiveness: 100, counter: true });
        knockedDown(state, attacker, city.ownerId, wildPhase, events);
      }
    }
  }
  const knockedDownUnitIds = [unitId, ...(target.kind === 'unit' ? [target.id] : []), ...displacedKnockedIds]
    .filter(id => !state.units[id] || !isMapUnit(state.units[id]));
  events.unshift({ type: 'BattleResolved', attackerId: unitId, target: { ...target }, positions, damage: hit, counterDamage, capturedCity, knockedDownUnitIds, knockdowns });
  return events;
}
export function applyCombatAction(state: GameState, actor: number, action: CombatAction, content: Content = contentFor(state.setup)): EventPayload[] {
  if (action.type === 'Attack') return resolveAttack(state, action.unitId, action.target, content);
  const unit = state.units[action.unitId];
  if (!isMapUnit(unit) || unit.kind !== 'pokemon') throw new Error('Expected deployed pokemon');
  unit.actionLeft = 0;
  const player = state.players[actor];
  if (action.type === 'Evolve') {
    const before = content.species[unit.speciesId], after = content.species[action.intoSpeciesId];
    const option = evolutionOptions(content, unit.speciesId).find(item => item.speciesId === action.intoSpeciesId)!;
    player.gold -= unit.xp < option.xp ? candyGold(state, player, state.setup.eraProgression, before.stage, evolutionGold(player, option.gold))! : evolutionGold(player, option.gold);
    if (action.stoneId !== undefined) state.expansion!.world.players[actor].stoneInventory[action.stoneId]--;
    unit.hp = Math.max(1, Math.floor(unit.hp * after.maxHp / before.maxHp));
    unit.speciesId = action.intoSpeciesId; unit.xp = 0; registerSpecies(player, unit);
    return [{ type: 'Evolved', playerId: actor, unitId: unit.id, speciesId: unit.speciesId }];
  }
  const target = state.units[action.targetUnitId];
  if (target.kind !== 'pokemon') throw new Error('Expected wild pokemon');
  const definition = content.species[target.speciesId];
  // v27 ② (pace-v27 §3.1, §13.4): the first ball after domestication is certain and draws nothing; exhausted targets +25 (cap 95).
  const probability = encounterCaptureChance(Math.min(100, captureProbability(definition.maxHp, target.hp, action.ballId === 'greatBall' ? 1500 : 1000,
    hasTech(state, actor, 'fieldObservation'), definition.rare) + playerPolicyEffects(state, actor).captureBonus
    + leaderCaptureBonus(state, actor) + researchCaptureBonus(state, actor, target.speciesId)), isExhausted(target, state.round), firstBallUsed(state, actor), content);
  player.ballInventory[action.ballId]--;
  const success = useFirstBall(state, actor, content) || randomBelow(state.rng, 100) < probability;
  if (success) { target.ownerId = actor; target.actionLeft = 0; target.wildHome = null; delete target.exhaustedUntilRound; registerSpecies(player, target); player.gold += leaderEffects(player.leaderId).captureGold; }
  else target.enraged = true;
  return [{ type: 'Captured', playerId: actor, unitId: unit.id, targetUnitId: target.id, success, probability }];
}
