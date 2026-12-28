// Gameplay v19 unit classes: class counters, type affinity, HM / badge training gates and Rare Candy.
// Every function returns the neutral value (1000 / null / false) before v19, so older games are unchanged.
import { CLASS_COUNTERS, CLASS_NATIVE_TYPES, CLASS_NAMES, CLASS_RULES, classHms } from '../content/unit-classes.ts';
import type { UnitClass } from '../content/unit-classes.ts';
import type { SpeciesDefinition } from '../content/species.ts';
import { strengthFromPermille } from './strength.ts';
import { TREE_GATES } from '../content/tech-tree.ts';
import { treeGateOpen } from './tech-tree.ts';
import { ESSENCES, TYPE_ESSENCE } from '../content/essences.ts';
import type { EssenceId } from '../content/essences.ts';
import type { EraProgression } from '../content/eras.ts';
import type { Content, SpeciesId, UnitIdentity } from '../content/units.ts';
import { techOf } from '../content/units.ts';
import { playerGeneration } from './roster.ts';
import { stateCircuitBadges, viewCircuitBadges } from './gym-circuit.ts';
import type { GymCircuitState, GymCircuitView } from './gym-circuit.ts';


const speciesOf = (identity: UnitIdentity, content: Content) => identity.kind === 'pokemon' ? content.species[identity.speciesId] : null;
/** Whether a Pokémon's primary or secondary type is native to its class. */
export function hasAffinity(identity: UnitIdentity, content: Content): boolean {
  const species = speciesOf(identity, content);
  return species !== null && CLASS_NATIVE_TYPES[species.role].some(type => type === species.typeId || type === species.secondaryTypeId);
}
/** A flying scout or amphibious shooter keeps its primary role for training, movement and attacks.
 * Only ranged strikes also target natural fliers/swimmers. Embarked land units do not qualify. */
export function counterTarget(role: UnitClass, target: SpeciesDefinition, legacy = false): UnitClass | null {
  if (CLASS_COUNTERS[role].beats.includes(target.role)) return target.role;
  if (legacy || role !== 'ranged' || !target.terrain.includes('ocean')) return null;
  if (target.typeId === 'flying' || target.secondaryTypeId === 'flying') return 'air';
  if (target.typeId === 'water' || target.secondaryTypeId === 'water') return 'naval';
  return null;
}

/** Only the historical prefix of a pre-fix save replays the old primary-role-only check. */
export type CombatContent = Content & { legacyClassCounters?: true };
export function classCounterPermille(attacker: UnitIdentity, defender: UnitIdentity, content: CombatContent): number {
  const a = speciesOf(attacker, content), d = speciesOf(defender, content);
  if (!a || !d) return 1000;
  return counterTarget(a.role, d, content.legacyClassCounters) ? CLASS_RULES.counter : a.role === 'siege' ? CLASS_RULES.siegeVsUnits : 1000;
}

export function classStrikeMultiplier(attacker: UnitIdentity, defender: UnitIdentity, content: Content): number {
  if (attacker.kind !== 'pokemon' || defender.kind !== 'pokemon') return 1000;
  return classCounterPermille(attacker, defender, content) * affinityPermille(attacker, content) / 1000;
}

export const affinityPermille = (attacker: UnitIdentity, content: Content) =>
  hasAffinity(attacker, content) ? CLASS_RULES.affinity : 1000;
/** Permille factor on a Pokémon's city attack (affinity only). */
export const classCityMultiplier = (attacker: UnitIdentity, content: Content) =>
  hasAffinity(attacker, content) ? CLASS_RULES.affinity : 1000;
/** Player-facing labels for the class factors of an attack (empty before v19). */
export function classModifierLabels(attacker: UnitIdentity, defender: UnitIdentity | null, content: Content): string[] {
  const a = speciesOf(attacker, content), d = defender ? speciesOf(defender, content) : null, labels: string[] = [];
  const target = a && d && counterTarget(a.role, d);
  if (a && target) labels.push(`兵种克制（${CLASS_NAMES[a.role]}克${CLASS_NAMES[target]}）+${strengthFromPermille(CLASS_RULES.counter)}`);
  else if (a && d && a.role === 'siege') labels.push(`攻城不擅野战 ${strengthFromPermille(CLASS_RULES.siegeVsUnits)}`);
  if (hasAffinity(attacker, content)) labels.push(`属性契合 +${strengthFromPermille(CLASS_RULES.affinity)}`);
  return labels;
}

/** Badges: essences of the type gyms standing in the player's own cities. */
export type BadgeSource = { gyms: readonly { cityId: number; essence: EssenceId }[]; ownCityIds: ReadonlySet<number> };
export const ownBadges = (source: BadgeSource): Set<EssenceId> => new Set(source.gyms.filter(gym => source.ownCityIds.has(gym.cityId)).map(gym => gym.essence));
export type TrainingBlocker = { kind: 'hm' | 'tech' | 'generation' | 'badge'; text: string };
/** Why a city may not train this species (null = it may). */
export function classTrainingBlocker(player: { research: { unlockedIds: readonly string[]; tree?: true } }, mode: EraProgression | undefined,
  badges: ReadonlySet<EssenceId>, speciesId: SpeciesId, content: Content): TrainingBlocker | null {
  const species = content.species[speciesId];
  if (!species) return null;
  const hm = classHms()[species.role];
  if (hm && !player.research.unlockedIds.includes(hm.techId)) return { kind: 'hm', text: `需要秘传「${hm.hm}」（研究${techOf(content, hm.techId).name}）` };
  if (species.stage === 3) {
    if (!treeGateOpen(player, 'finalStage')) return { kind: 'tech', text: `最终形态要先研究「${techOf(content, TREE_GATES.finalStage).name}」` };
    if (playerGeneration(player, mode) < CLASS_RULES.finalStageGeneration) return { kind: 'generation', text: '最终形态要进入金银世代才能训练' };
    const essence = TYPE_ESSENCE[species.typeId];
    if (!badges.has(essence)) return { kind: 'badge', text: `需要「${ESSENCES[essence].name}」徽章（建一座${ESSENCES[essence].name}属性道馆）` };
  }
  return null;
}
/** Rare Candy: a stage-1 Pokémon may evolve without the XP from generation 2, paying this much gold (null = not applicable). */
export function candyGold(player: { research: { unlockedIds: readonly string[] } }, mode: EraProgression | undefined,
  stage: number, evolutionGold: number): number | null {
  if (stage !== 1 || playerGeneration(player, mode) < CLASS_RULES.candyGeneration) return null;
  return evolutionGold * CLASS_RULES.candyGoldMultiplier;
}

// v24 B (world-v24 §3.1): badges also come from the neutral gym circuit (none before v24, so older games are unchanged).
type StateLike = { expansion?: { essences?: { gyms: Record<number, EssenceId> }; gymCircuit?: GymCircuitState }; cities: Record<number, { id: number; ownerId: number | null }> };
export const stateBadges = (state: StateLike, playerId: number): Set<EssenceId> => new Set([...ownBadges({
  gyms: Object.entries(state.expansion?.essences?.gyms ?? {}).map(([cityId, essence]) => ({ cityId: Number(cityId), essence })),
  ownCityIds: new Set(Object.values(state.cities).filter(city => city.ownerId === playerId).map(city => city.id)) }), ...stateCircuitBadges(state, playerId)]);
type ViewLike = { playerId: number; expansion?: { essences?: { gyms: readonly { cityId: number; essence: EssenceId }[] }; gymCircuit?: GymCircuitView }; economy: { cities: readonly { id: number }[] } };
export const viewBadges = (view: ViewLike): Set<EssenceId> => new Set([...ownBadges({ gyms: view.expansion?.essences?.gyms ?? [], ownCityIds: new Set(view.economy.cities.map(city => city.id)) }),
  ...viewCircuitBadges(view)]);
