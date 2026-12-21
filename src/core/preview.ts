import { fortifyFactors } from './stances.ts';
import { governorDefenseFactors } from './governors.ts';
import { encounterCaptureChance, isExhausted, viewFirstBallUsed } from './wild-encounters.ts';
import { wallBonus } from './opening.ts';
import { viewResearchCaptureBonus } from './research-tasks.ts';
import { cityCounterTerrain, cityStrikeTerrain, isEmbarked, unitStrikeTerrain } from './terrain.ts';
import { viewIsRivalUnit, viewRivalSpirit } from './rivals.ts';
import { protectedCivilian } from './stacking.ts';
import { viewIsRaidUnit } from './raids.ts';
import { viewMaxRaidDamage } from './max-raids.ts';
import { bankruptAttackPermille, cityCounterBreakdown, cityFactors, cityStrengthBreakdown, strengthDamage, strikeFactors, unitStrengthBreakdown } from './strength.ts';
import type { StrengthBreakdown } from './strength.ts';
import { isV30 } from '../content/eras.ts';
import { affinityPermille, classCounterPermille } from './unit-classes.ts';
import { contentForView } from '../content/units.ts';
import { leaderEffects } from '../content/leaders.ts';
import type { Content, UnitIdentity } from '../content/units.ts';
import type { BallId } from '../content/economy.ts';
import type { CombatTarget, PlayerView } from './model.ts';
import { hexDistance, hexToIndex } from './hex.ts';
import { captureProbability } from './combat-math.ts';
import { cityAssaultMultiplier } from './role-tactics.ts';
import { flankBonus } from './tactics.ts';
import { mistyWaterMultiplier } from './leader-systems.ts';
import { homeDefenseMultiplier } from './essences.ts';
import { viewZealotMultiplier } from './faith-legends.ts';
import { eraAttackMultiplier, eraDefenseMultiplier, teraTypes, viewCombatContext } from './era-abilities.ts';
import { viewPolicyEffects } from './policies.ts';
import { promotionCityMultiplier, promotionStrikeMultiplier } from './promotions.ts';

const isOwnCapital = (city: { ownerId: number | null; headquartersOf?: number | null } | undefined) => city?.headquartersOf != null && city.headquartersOf === city.ownerId;

export type AttackPreview = {
  ok: true;
  damage: { min: number; max: number };
  counter: { trigger: 'always' | 'possible' | 'never'; damage: number };
  strength: StrengthBreakdown;
  knockdown: 'guaranteed' | 'possible' | 'none';
  maxRaid?: { shields: number; phaseTwo: boolean };
} | { ok: false; reason: string };
export type CapturePreview = { ok: true; probability: number } | { ok: false; reason: string };

export function previewAttack(view: PlayerView, unitId: number, target: CombatTarget, content: Content = contentForView(view)): AttackPreview {
  const unit = view.units.find(unit => unit.id === unitId && unit.ownerId === view.playerId);
  const defender = target.kind === 'unit' ? view.units.find(unit => unit.id === target.id) : view.cities.find(city => city.id === target.id);
  if (!unit || unit.kind !== 'pokemon' || !unit.actionLeft || view.outcome || view.activePlayerId !== view.playerId || !defender) return { ok: false, reason: 'attack-unavailable' };
  if (isEmbarked(unit, view.map, content)) return { ok: false, reason: 'embarked' };
  if (defender.ownerId === view.playerId || (defender.ownerId !== null && !view.diplomacy.some(pair => pair.status === 'war'
    && pair.a === Math.min(view.playerId, defender.ownerId!) && pair.b === Math.max(view.playerId, defender.ownerId!)))) return { ok: false, reason: 'at-peace' };
  const distance = hexDistance(unit.position, defender.position, view.map), range = content.species[unit.speciesId].range;
  const from = view.map.tiles[hexToIndex(unit.position, view.map)!], to = view.map.tiles[hexToIndex(defender.position, view.map)!];
  if (!from || !to || distance < 1 || distance > range || ('kind' in defender && defender.kind === 'logistics' && distance !== 1)) return { ok: false, reason: 'out-of-range' };
  if ('kind' in defender && protectedCivilian(view.units, defender, view.map, content)) return { ok: false, reason: 'escorted' };
  const techs = view.economy.player.research.unlockedIds;
  const v30 = isV30(view);
  const bankrupt = bankruptAttackPermille(view, view.economy.player, content);
  const baseMultiplier = leaderEffects(view.economy.player.leaderId).activeAttackMultiplier;
  const attackMultiplier = view.economy.player.leaderId === 'lance' && (view.expansion?.leaders.activeUntilRound ?? 0) >= view.round ? Math.floor(baseMultiplier * 1150 / 1000) : baseMultiplier;
  let min: number, max: number, counter = 0, canCounter: boolean, hp: number, strength: StrengthBreakdown;
  if (target.kind === 'unit') {
    const defendingUnit = view.units.find(unit => unit.id === target.id)!;
    hp = defendingUnit.hp;
    const flank = flankBonus(view, unit, defendingUnit, view.units, view.map);
    const mapView = {
      map: view.map as never,
      expansion: view.expansion ? { leaders: { players: { [view.playerId]: view.expansion.leaders } } } as never : undefined,
      round: view.round,
      players: Object.fromEntries(view.civilizations.map(civ => [civ.id, { leaderId: civ.leaderId }])) as never,
    };
    const home = (identity: UnitIdentity, biome: typeof to) => homeDefenseMultiplier(true, identity, biome, content);
    const era = viewCombatContext(view);
    canCounter = defendingUnit.kind === 'pokemon' && distance <= content.species[defendingUnit.speciesId].range;
    strength = unitStrengthBreakdown(unit, defendingUnit, from, to, techs.includes('typeResearch'), content, strikeFactors({
      leader: attackMultiplier, enraged: unit.enraged, flank,
      misty: mistyWaterMultiplier(mapView, unit.ownerId, unit, content), home: home(defendingUnit, to),
      eraAttack: eraAttackMultiplier(era, unit, content, false, false),
      eraDefense: eraDefenseMultiplier(era, defendingUnit), zealot: viewZealotMultiplier(view, unit.position),
      assault: promotionStrikeMultiplier(view, unit.id, -1, false), bulwark: promotionStrikeMultiplier(view, -1, defendingUnit.id, false),
      classCounter: classCounterPermille(view, unit, defendingUnit, content), affinity: affinityPermille(view, unit, content),
      bankrupt,
    }), teraTypes(era, defendingUnit.id), [...unitStrikeTerrain(view.map, unit, defendingUnit, false, content), ...fortifyFactors(view, defendingUnit, false)], { attacker: 0, defender: viewRivalSpirit(view, defendingUnit.id) }, v30);
    min = strengthDamage(strength, 85, false, hp);
    max = strengthDamage(strength, 100, false, hp);
    if (canCounter) counter = strengthDamage(unitStrengthBreakdown(defendingUnit, unit, to, from, view.combat.units[defendingUnit.id].typeResearch, content, strikeFactors({
      leader: 1000, enraged: defendingUnit.enraged, flank: 0,
      misty: mistyWaterMultiplier(mapView, defendingUnit.ownerId, defendingUnit, content), home: home(unit, from),
      eraAttack: eraAttackMultiplier(era, defendingUnit, content, false, true), eraDefense: eraDefenseMultiplier(era, unit), zealot: 1000,
      assault: promotionStrikeMultiplier(view, defendingUnit.id, -1, true), bulwark: promotionStrikeMultiplier(view, -1, unit.id, true),
      classCounter: classCounterPermille(view, defendingUnit, unit, content), affinity: affinityPermille(view, defendingUnit, content),
    }), teraTypes(era, unit.id), unitStrikeTerrain(view.map, defendingUnit, unit, true, content), { attacker: viewRivalSpirit(view, defendingUnit.id), defender: 0 }, v30), 100, true, unit.hp);
  } else {
    const city = view.combat.cities[defender.id]; hp = city.hp;
    const assault = cityAssaultMultiplier(view.economy.player, view.eraProgression, view.gameplayVersion, unit, content, distance, techs.includes('siegeCraft'));
    canCounter = distance <= 2 && city.counterAttack > 0;
    strength = cityStrengthBreakdown(unit, from, to, content, cityFactors({
      assault: assault ?? (content.species[unit.speciesId].role === 'siege' && techs.includes('siegeCraft') ? content.balance.effects.siegeMultiplier : 1000),
      leader: attackMultiplier, eraAttack: eraAttackMultiplier(viewCombatContext(view), unit, content, true, false), enraged: unit.enraged,
      breacher: promotionCityMultiplier(view, unit.id), affinity: affinityPermille(view, unit, content), bankrupt,
    }), wallBonus(view.round, isOwnCapital(view.cities.find(item => item.id === defender.id))), [...cityStrikeTerrain(view.map, unit, defender.position, content), ...governorDefenseFactors(view, defender.id)]);
    min = strengthDamage(strength, 85, false, hp);
    max = strengthDamage(strength, 100, false, hp);
    if (canCounter) counter = strengthDamage(cityCounterBreakdown(city.counterAttack, unit, to, from, content, cityCounterTerrain(view.map, defender.position, unit, content)), 100, true, unit.hp);
  }
  const shielded = target.kind === 'unit' && 'kind' in defender ? viewMaxRaidDamage(view, unit, defender, { min, max }, content) : null;
  if (shielded) { min = shielded.min; max = shielded.max; }
  const rangedCityNoCapture = target.kind === 'city' && v30 && distance > 1;
  const trigger = !canCounter ? 'never' : rangedCityNoCapture ? 'always' : min >= hp ? 'never' : max >= hp ? 'possible' : 'always';
  return {
    ok: true, damage: { min, max }, counter: { trigger, damage: trigger === 'never' ? 0 : counter }, strength,
    knockdown: rangedCityNoCapture ? 'none' : min >= hp ? 'guaranteed' : max >= hp ? 'possible' : 'none',
    ...(shielded ? { maxRaid: { shields: shielded.shields, phaseTwo: shielded.phaseTwo } } : {}),
  };
}

export function previewCapture(view: PlayerView, unitId: number, targetUnitId: number, ballId: BallId, content: Content = contentForView(view)): CapturePreview {
  const unit = view.units.find(unit => unit.id === unitId && unit.ownerId === view.playerId), target = view.units.find(unit => unit.id === targetUnitId);
  const player = view.economy.player;
  if (!unit || unit.kind !== 'pokemon' || !unit.actionLeft || view.outcome || view.activePlayerId !== view.playerId || !target || target.kind !== 'pokemon'
    || target.ownerId !== null || hexDistance(unit.position, target.position, view.map) !== 1 || !Object.hasOwn(content.balls, ballId)
    || !player.research.unlockedIds.includes('domestication') || !player.research.unlockedIds.includes(content.balls[ballId].requiredTech)
    || player.ballInventory[ballId] < 1 || isEmbarked(unit, view.map, content)) return { ok: false, reason: 'capture-unavailable' };
  if (viewIsRivalUnit(view, target.id)) return { ok: false, reason: 'capture-rival' };
  if (viewIsRaidUnit(view, target.id)) return { ok: false, reason: 'capture-raid' };
  const definition = content.species[target.speciesId];
  return {
    ok: true,
    probability: encounterCaptureChance(Math.min(100, captureProbability(definition.maxHp, target.hp, ballId === 'greatBall' ? 1500 : 1000,
      player.research.unlockedIds.includes('fieldObservation'), definition.rare) + viewPolicyEffects(view).captureBonus + leaderEffects(player.leaderId).captureBonus
      + (player.leaderId === 'giovanni' && (view.expansion?.leaders.activeUntilRound ?? 0) >= view.round ? 15 : 0) + viewResearchCaptureBonus(view, target.speciesId)),
      isExhausted(target, view.round), viewFirstBallUsed(view), content),
  };
}
