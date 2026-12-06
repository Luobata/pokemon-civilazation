// docs/design/art-gameplay-next.md phase 4 (G5, v28): AI movement toward growing nests near own cities.
// Strictly v28 only (view.gameplayVersion === 28); uses precomputed legal reachablePaths so 0 invalid moves.
import type { Content } from '../content/units.ts';
import { hexDistance, hexToIndex, indexToHex } from '../core/hex.ts';
import type { Hex } from '../core/hex.ts';
import type { MapUnit, PlayerView } from '../core/model.ts';
import { nestTier } from '../core/nest-growth.ts';
import { isEmbarked } from '../core/terrain.ts';

/**
 * Picks a legal move step for `unit` to close in on a nearby visible nest (especially mature Tier 2/3 nests).
 * Returns null outside v28 or when no nest threatens own territory within 7 hexes.
 */
export function planNestApproach(
  view: PlayerView,
  unit: Extract<MapUnit, { kind: 'pokemon' }>,
  paths: Record<number, Hex[]>,
  visible: ReadonlySet<number>,
  danger: ReadonlySet<number>,
  content: Content,
): { to: Hex; benefit: number; nestId: number } | null {
  if (view.gameplayVersion !== 28) return null;
  if (!unit.actionLeft || isEmbarked(unit, view.map, content)) return null;
  const nests = view.expansion?.world.nests ?? [];
  if (!nests.length || !view.economy.cities.length) return null;
  const range = content.species[unit.speciesId].range;
  const nearby = nests
    .map(nest => ({
      nest,
      tier: nestTier(nest),
      cityDist: Math.min(...view.economy.cities.map(c => hexDistance(c.position, nest.position, view.map))),
      unitDist: hexDistance(unit.position, nest.position, view.map),
    }))
    .filter(item => item.cityDist <= 7 && item.unitDist > range && item.unitDist <= 8)
    .sort((a, b) => b.tier - a.tier || a.cityDist - b.cityDist || a.unitDist - b.unitDist || a.nest.id - b.nest.id);
  const target = nearby[0];
  if (!target) return null;

  let bestTile: number | null = null;
  let bestDist = target.unitDist;
  for (const [rawIdx, path] of Object.entries(paths)) {
    const idx = Number(rawIdx);
    if (danger.has(idx) || view.map.tiles[idx] === 'ocean') continue;
    if (!path.every(pos => visible.has(hexToIndex(pos, view.map)!))) continue;
    const hex = indexToHex(idx, view.map);
    const dist = hexDistance(hex, target.nest.position, view.map);
    if (dist < bestDist || (dist === bestDist && bestTile !== null && idx < bestTile)) {
      bestDist = dist;
      bestTile = idx;
    }
  }
  if (bestTile === null || bestDist >= target.unitDist) return null;
  return {
    to: indexToHex(bestTile, view.map),
    benefit: 42 + target.tier * 14 - bestDist * 3,
    nestId: target.nest.id,
  };
}
