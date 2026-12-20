import { FULL_TYPE_CHART, TYPE_CHART } from '../content/combat.ts';
import type { TypeId } from '../content/species.ts';
import type { BiomeId } from '../content/rules.ts';

export function effectiveness(attackType: TypeId, defenseType: TypeId, immunities: readonly TypeId[] = [], researched = false): number {
  if (immunities.includes(attackType)) return 0;
  const multiplier = TYPE_CHART[attackType]?.[defenseType] ?? 1000;
  return multiplier === 2000 && researched ? 220 : multiplier / 10;
}
/** Multiply both defensive types exactly, then floor once. Research boosts each weakness. */
export function dualEffectiveness(attackType: TypeId, defenseTypes: readonly TypeId[], researched = false): number {
  let product = 100;
  for (const type of [...new Set(defenseTypes)]) {
    const multiplier = FULL_TYPE_CHART[attackType][type] ?? 1000;
    product = product * (multiplier === 2000 && researched ? 2200 : multiplier) / 1000;
  }
  return Math.floor(product);
}
/** Attacking types of a species: primary only before v30; both types (when distinct) in v30 (§2.4 C3). */
export function speciesAttackTypes(species: { typeId: TypeId; secondaryTypeId?: TypeId }, dualAttack: boolean): TypeId[] {
  return dualAttack && species.secondaryTypeId && species.secondaryTypeId !== species.typeId
    ? [species.typeId, species.secondaryTypeId]
    : [species.typeId];
}
/**
 * W3 (v30 §2.4 C3): chooses the attacking type from `attackTypes` that yields the best matchup against `defenseTypes`
 * (ties keep the primary / earlier type). Shared by damage resolution, previews, AI queries, and knockdown records.
 */
export function bestAttackType(attackTypes: readonly TypeId[], defenseTypes: readonly TypeId[], researched = false): { attackType: TypeId; effectiveness: number } {
  let bestType = attackTypes[0]!;
  let bestEff = dualEffectiveness(bestType, defenseTypes, researched);
  for (let i = 1; i < attackTypes.length; i++) {
    const candidate = attackTypes[i]!;
    if (candidate === bestType) continue;
    const eff = dualEffectiveness(candidate, defenseTypes, researched);
    if (eff > bestEff) { bestType = candidate; bestEff = eff; }
  }
  return { attackType: bestType, effectiveness: bestEff };
}
export function terrainMultiplier(attacker: BiomeId, defender: BiomeId): number {
  return defender === 'forest' || defender === 'mountain' ? 80 : attacker === 'mountain' ? 120 : 100;
}
export function damage(attack: number, defense: number, power: number, effectiveness: number, terrain: number, random: number, bonusPermille = 1000): number {
  return effectiveness === 0 ? 0 : Math.max(1, Math.floor(attack * power * effectiveness * terrain * random * bonusPermille / (defense * 1_000_000_000)));
}
export function captureProbability(maxHp: number, hp: number, ballMultiplier: number, observed: boolean, rare: boolean): number {
  const base = Math.floor((maxHp - hp) * 60 * ballMultiplier / (maxHp * 1000));
  return Math.floor((base + (observed ? 10 : 0)) * (rare ? 500 : 1000) / 1000);
}
