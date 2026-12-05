// docs/design/art-gameplay-next.md phase 4 (G5, v28): growing rampaging Pokémon nests.
// Strictly v28 only (usesV28): nests mature across 3 tiers, dispatch scouts toward nearby cities,
// bud new nests on remote open land, spawn stronger/evolved rampagers, and pay tier-scaled clear rewards.
import type { SpeciesId } from '../content/species.ts';
import type { Content } from '../content/units.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from './hex.ts';
import { isMapUnit } from './model.ts';
import type { EventPayload, GameState } from './model.ts';
import { canEnterTile } from './movement.ts';
import { createMapUnit } from './unit.ts';
import { usesV28 } from './v28.ts';
import { WORLD, occupiedIndexes } from './world-model.ts';
import type { NestSite, WorldState } from './world-model.ts';
import { worldSiteAllowed } from './terrain.ts';

export type NestTier = 1 | 2 | 3;

export const NEST_TIER_NAMES: Record<NestTier, string> = {
  1: '初生野巢',
  2: '蔓延棘巢',
  3: '巨型狂暴巢',
};

export const NEST_GROWTH_RULES = {
  tier2Growth: 12,
  tier3Growth: 28,
  tierHp: { 1: 52, 2: 74, 3: 98 } as Record<NestTier, number>,
  spawnHpPercent: { 1: 80, 2: 90, 3: 100 } as Record<NestTier, number>,
  maxActiveByTier: { 1: 3, 2: 3, 3: 4 } as Record<NestTier, number>,
  clearReward: {
    1: { gold: 24, satisfaction: 10, xp: 20 },
    2: { gold: 45, satisfaction: 14, xp: 35 },
    3: { gold: 75, satisfaction: 18, xp: 55 },
  } as Record<NestTier, { gold: number; satisfaction: number; xp: number }>,
  spreadFirstRound: 18,
  spreadInterval: 20,
  maxMapNests: 10,
  spreadMinDist: 4,
  spreadMaxDist: 6,
  cityMinDist: 4,
  nestMinDist: 3,
  scoutInterval: 8,
  scoutCityRadius: 3,
  scoutGrowthBonus: 3,
} as const;

export const nestTier = (nest: Pick<NestSite, 'tier'>): NestTier => (nest.tier ?? 1) as NestTier;

/** Stamps v28 growth fields onto a freshly placed nest. No-op outside v28. */
export function initNestGrowth(state: GameState, nest: NestSite): void {
  if (!usesV28(state)) return;
  nest.tier = 1;
  nest.growth = 0;
  nest.nextSpreadRound = state.round + NEST_GROWTH_RULES.spreadFirstRound;
  nest.scoutUnitId = null;
}

/** Clearing reward: exact v27 baseline outside v28; tier-scaled gold, satisfaction & XP in v28. */
export function nestClearReward(state: GameState, nest: NestSite): { gold: number; satisfaction: number; xp: number } {
  if (!usesV28(state)) {
    const def = WORLD().nests;
    return { gold: def.clearGoldReward, satisfaction: def.clearSatisfactionReward, xp: 0 };
  }
  return NEST_GROWTH_RULES.clearReward[nestTier(nest)];
}

export function nestMaxActive(state: GameState, nest: NestSite): number {
  return usesV28(state) ? NEST_GROWTH_RULES.maxActiveByTier[nestTier(nest)] : WORLD().nests.maxActivePerNest;
}

export function nestSpawnHpPercent(state: GameState, nest: NestSite): number {
  return usesV28(state) ? NEST_GROWTH_RULES.spawnHpPercent[nestTier(nest)] : WORLD().nests.spawnHpPercent;
}

function evolvedSpeciesFor(speciesId: SpeciesId, content: Content): SpeciesId {
  const next = content.species[speciesId]?.evolution?.speciesId;
  return next && content.species[next] ? next : speciesId;
}

function findBudTile(state: GameState, world: WorldState, parent: NestSite): number | null {
  const occupied = occupiedIndexes(state);
  const blocked = new Set<number>([
    ...occupied,
    ...Object.values(world.nests).map(n => n.tileIndex),
    ...Object.values(world.overlords).map(o => o.tileIndex),
    ...Object.values(world.resources).map(r => r.tileIndex),
    ...Object.values(state.expansion?.districts?.tiles ?? {}).map(d => d.tileIndex),
    ...(state.expansion?.civilization.sanctuaries.map(s => hexToIndex(s.position, state.map)).filter((i): i is number => i !== null) ?? []),
    ...(state.expansion?.gymCircuit?.gyms.map(g => g.tileIndex) ?? []),
  ]);
  const cities = Object.values(state.cities);
  const nests = Object.values(world.nests);
  let best: number | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < state.map.tiles.length; i++) {
    if (blocked.has(i)) continue;
    const biome = state.map.tiles[i];
    if (biome === 'ocean' || biome === 'volcano' || !worldSiteAllowed(state.map, i, 'land')) continue;
    const hex = indexToHex(i, state.map);
    const dParent = hexDistance(parent.position, hex, state.map);
    if (dParent < NEST_GROWTH_RULES.spreadMinDist || dParent > NEST_GROWTH_RULES.spreadMaxDist) continue;
    if (cities.some(city => hexDistance(city.position, hex, state.map) < NEST_GROWTH_RULES.cityMinDist)) continue;
    if (nests.some(nest => hexDistance(nest.position, hex, state.map) < NEST_GROWTH_RULES.nestMinDist)) continue;
    if (dParent < bestDist || (dParent === bestDist && (best === null || i < best))) {
      bestDist = dParent;
      best = i;
    }
  }
  return best;
}

/**
 * v28 round-end nest growth pass (called inside resolveNestRound when usesV28):
 * - Updates scout status; scouts spotting a nearby city accelerate parent growth.
 * - Matures nests across Tier 1 → 2 → 3 with stronger HP and evolved species.
 * - Dispatches a periodic wild scout from active nests.
 * - Buds a new Tier-1 nest from Tier 2+ nests when open land is available (capped at maxMapNests).
 */
export function resolveNestGrowthRound(state: GameState, world: WorldState, content: Content): EventPayload[] {
  if (!usesV28(state)) return [];
  const events: EventPayload[] = [];
  const cities = Object.values(state.cities).filter(c => c.ownerId !== null);
  const existingNests = Object.values(world.nests).sort((a, b) => a.id - b.id);

  for (const nest of existingNests) {
    // 1. Track scout progress
    if (nest.scoutUnitId !== null && nest.scoutUnitId !== undefined) {
      const scout = state.units[nest.scoutUnitId];
      if (!scout || !isMapUnit(scout) || scout.ownerId !== null) {
        nest.scoutUnitId = null;
      } else if (cities.some(city => hexDistance(scout.position, city.position, state.map) <= NEST_GROWTH_RULES.scoutCityRadius)) {
        nest.growth = (nest.growth ?? 0) + NEST_GROWTH_RULES.scoutGrowthBonus;
      }
    }

    // 2. Mature growth and upgrade tiers
    const currentTier = nestTier(nest);
    nest.growth = (nest.growth ?? 0) + 1;
    let nextTier: NestTier = currentTier;
    if (currentTier === 1 && nest.growth >= NEST_GROWTH_RULES.tier2Growth) nextTier = 2;
    else if (currentTier === 2 && nest.growth >= NEST_GROWTH_RULES.tier3Growth) nextTier = 3;

    if (nextTier !== currentTier) {
      const prevMax = nest.maxHp;
      const newMax = NEST_GROWTH_RULES.tierHp[nextTier];
      nest.tier = nextTier;
      nest.maxHp = newMax;
      nest.hp = Math.min(newMax, nest.hp + Math.max(0, newMax - prevMax));
      nest.speciesId = evolvedSpeciesFor(nest.speciesId, content);
      events.push({
        type: 'WorldNestGrew',
        nestId: nest.id,
        tileIndex: nest.tileIndex,
        position: { ...nest.position },
        tier: nextTier as 2 | 3,
        speciesId: nest.speciesId,
      });
    }

    // 3. Dispatch a nimble wild scout if none active
    if (
      (nest.scoutUnitId === null || nest.scoutUnitId === undefined)
      && nest.activeUnitIds.length < nestMaxActive(state, nest)
      && state.round > 1
      && (state.round + nest.id) % NEST_GROWTH_RULES.scoutInterval === 0
    ) {
      const occupied = occupiedIndexes(state);
      const identity = { kind: 'pokemon' as const, speciesId: nest.speciesId };
      const spot = [nest.position, ...neighbors(nest.position, state.map)]
        .find(pos => {
          const idx = hexToIndex(pos, state.map);
          return idx !== null && !occupied.has(idx) && canEnterTile(identity, state.map, idx, content);
        });
      if (spot) {
        const id = state.nextEntityId++;
        const scout = createMapUnit(identity, id, null, spot, content);
        scout.hp = Math.max(1, Math.floor(scout.hp * 75 / 100));
        scout.actionLeft = 0;
        state.units[id] = scout;
        nest.activeUnitIds.push(id);
        world.rampagingUnitIds.push(id);
        nest.scoutUnitId = id;
        events.push({ type: 'WorldNestSpawned', nestId: nest.id, unitId: id, position: { ...spot } });
      }
    }

    // 4. Bud a new Tier-1 child nest from mature Tier 2+ nests
    if (
      nestTier(nest) >= 2
      && state.round >= (nest.nextSpreadRound ?? Infinity)
      && Object.keys(world.nests).length < NEST_GROWTH_RULES.maxMapNests
    ) {
      const tileIndex = findBudTile(state, world, nest);
      nest.nextSpreadRound = state.round + NEST_GROWTH_RULES.spreadInterval;
      if (tileIndex !== null) {
        const childId = state.nextEntityId++;
        const childPos = indexToHex(tileIndex, state.map);
        const child: NestSite = {
          id: childId,
          tileIndex,
          position: childPos,
          speciesId: nest.speciesId,
          hp: NEST_GROWTH_RULES.tierHp[1],
          maxHp: NEST_GROWTH_RULES.tierHp[1],
          nextSpawnRound: state.round + WORLD().nests.spawnIntervalRounds,
          activeUnitIds: [],
        };
        initNestGrowth(state, child);
        world.nests[childId] = child;
        events.push({
          type: 'WorldNestSpread',
          parentNestId: nest.id,
          nestId: childId,
          tileIndex,
          position: { ...childPos },
          speciesId: child.speciesId,
        });
      }
    }
  }
  return events;
}
