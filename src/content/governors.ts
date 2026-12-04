// docs/design/civ-mechanics-v28.md §1-D: five gym leaders (content/gym-circuit.ts, original characters, not in the leader pool) serve
// as city governors in gameplay v28. Each has a base effect (level 0) and three upgrades; every number lives in this table.
import type { Yield } from './economy.ts';
import { GYM_LEADERS } from './gym-circuit.ts';

export type GovernorId = 'earth' | 'mind' | 'tide' | 'spark' | 'sylvan';
export const GOVERNOR_IDS: readonly GovernorId[] = ['earth', 'mind', 'tide', 'spark', 'sylvan'];
/** One level's effect: flat yields, percent yields (applied after the flat ones, rounded down), gold per trade route of the city, bond per
 * round, city defence (damage the city takes, per mille; the lowest active value applies) and national satisfaction per round. */
export type GovernorEffect = { yield?: Partial<Yield>; percent?: Partial<Yield>; routeGold?: number; bond?: number; defensePermille?: number; satisfaction?: number };
export type GovernorDefinition = { name: string; role: string; levels: readonly [GovernorEffect, GovernorEffect, GovernorEffect, GovernorEffect] };

export const GOVERNORS: Record<GovernorId, GovernorDefinition> = {
  earth: { name: GYM_LEADERS.earth.name, role: '产能', levels: [{ yield: { production: 2 } }, { yield: { production: 2 } }, { defensePermille: 870 }, { percent: { production: 15 } }] },
  mind: { name: GYM_LEADERS.mind.name, role: '科研', levels: [{ yield: { research: 2 } }, { yield: { research: 2 } }, { percent: { research: 15 } }, { bond: 2 }] },
  tide: { name: GYM_LEADERS.tide.name, role: '商业', levels: [{ yield: { gold: 3 } }, { yield: { gold: 3 } }, { routeGold: 2 }, { yield: { food: 2 } }] },
  spark: { name: GYM_LEADERS.spark.name, role: '防御', levels: [{ defensePermille: 870, bond: 1 }, { bond: 2 }, { defensePermille: 769 }, { yield: { production: 2 } }] },
  sylvan: { name: GYM_LEADERS.sylvan.name, role: '培育', levels: [{ yield: { food: 2 } }, { yield: { food: 2 } }, { satisfaction: 1 }, { percent: { food: 15 } }] },
};
export const GOVERNOR_RULES = {
  /** Points: a start point, +1 per adopted charter, +1 per era entered after the first. */
  startPoints: 1, recruitCost: 1, maxLevel: 3,
  /** Points to reach each level (index = the new level): level 1 costs 1, levels 2 and 3 cost 2. */
  promoteCost: [0, 1, 2, 2] as readonly number[],
  /** Rounds to arrive: a new governor; a moved one takes 1 + 1 per `travelTiles` tiles between the cities. */
  newArrival: 2, moveBase: 1, travelTiles: 6,
  /** Bond pressure of a city with an arrived governor (on top of the governor's own bond effects). */
  seatedBond: 2,
} as const;
/** Points to promote a governor from `level` to the next one. */
export const promoteCost = (level: number) => GOVERNOR_RULES.promoteCost[level + 1] ?? Infinity;

const YIELD_NAMES: Record<keyof Yield, string> = { food: '食物', production: '生产', gold: '金币', research: '科研' };
/** One level's effect in words (city panel, handbook). */
export function governorEffectText(effect: GovernorEffect): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(effect.yield ?? {}) as [keyof Yield, number][]) parts.push(`${YIELD_NAMES[key]} +${value}`);
  for (const [key, value] of Object.entries(effect.percent ?? {}) as [keyof Yield, number][]) parts.push(`${YIELD_NAMES[key]} +${value}%`);
  if (effect.routeGold) parts.push(`每条商路金币 +${effect.routeGold}`);
  if (effect.defensePermille) parts.push(`城市受攻击时防御 +${Math.round((1000 / effect.defensePermille - 1) * 100)}%`);
  if (effect.bond) parts.push(`羁绊每轮 +${effect.bond}`);
  if (effect.satisfaction) parts.push(`全国满意度每轮 +${effect.satisfaction}`);
  return parts.join('，');
}
