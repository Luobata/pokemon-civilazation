// docs/design/fullscreen-map.md phase 4: what the viewer remembers in the fog and what its units can see. Pure (no DOM), and it
// reads the PlayerView only: the remembered units and cities are the viewer's own knowledge (`knowledge.lastKnownUnits` /
// `lastKnownCities`, which the authority keeps as last seen and drops a unit from once its tile is seen without it), and the sight
// ring uses the same radius rule as the authority's visibility (core vision-query `unitVisionRadius`) on tiles the viewer knows.
import { contentForView } from '../content/units.ts';
import type { UnitIdentity } from '../content/units.ts';
import { hexToIndex, indexToHex } from '../core/hex.ts';
import type { Hex } from '../core/hex.ts';
import type { PlayerView } from '../core/model.ts';
import { sightFrom, unitIdentity, unitVisionRadius } from '../core/vision-query.ts';

/** Another civilization's unit out of sight, as last seen. */
export type RememberedUnit = { unitId: number; ownerId: number; unit: UnitIdentity; index: number; round: number };
/** A city out of sight, as last seen (owner then, capital then). */
export type RememberedCity = { cityId: number; ownerId: number | null; index: number; round: number; capital: boolean };

/**
 * Other civilizations' units the viewer cannot see now, where it last saw them, newest first. Wild Pokémon are left out (they
 * wander), and so are the own rival's Pokémon (rival-tracker.ts already draws their trail).
 */
export function rememberedUnits(view: PlayerView): RememberedUnit[] {
  const visible = new Set(view.visibleTileIds), seen = new Set(view.units.map(unit => unit.id)), rivals = new Set(view.expansion?.rivals?.activeUnitIds ?? []);
  const out: RememberedUnit[] = [];
  for (const [id, known] of Object.entries(view.knowledge.lastKnownUnits)) {
    const unitId = Number(id);
    if (known.ownerId === null || known.ownerId === view.playerId || seen.has(unitId) || rivals.has(unitId)) continue;
    const index = hexToIndex(known.position, view.map);
    if (index === null || visible.has(index)) continue;
    out.push({ unitId, ownerId: known.ownerId, unit: unitIdentity(known), index, round: known.lastSeenRound });
  }
  return out.sort((a, b) => b.round - a.round || a.unitId - b.unitId);
}

/** Cities the viewer cannot see now, as last seen. */
export function rememberedCities(view: PlayerView): RememberedCity[] {
  const visible = new Set(view.visibleTileIds), seen = new Set(view.cities.map(city => city.id));
  const out: RememberedCity[] = [];
  for (const [id, known] of Object.entries(view.knowledge.lastKnownCities)) {
    const cityId = Number(id), index = hexToIndex(known.position, view.map);
    if (seen.has(cityId) || index === null || visible.has(index)) continue;
    out.push({ cityId, ownerId: known.ownerId, index, round: known.lastSeenRound, capital: known.headquartersOf !== undefined && known.headquartersOf !== null });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Sight radius of `unit` if it stood on `at` (default: where it stands). */
export function sightRadius(view: PlayerView, unit: UnitIdentity & { position: Hex }, at: Hex = unit.position): number {
  const index = hexToIndex(at, view.map);
  return index === null ? 0 : unitVisionRadius(view.map, unit, index, contentForView(view));
}
/**
 * Tile indexes seen from `centre` within `radius` (columns folded on a wrapping map, clipped at the poles), ascending. Under a
 * sight-blocking rule (PlayerView.visionOcclusion, fullscreen-map.md phase 5) the authority's own tracing on the viewer's map:
 * unexplored tiles never block, so the prediction is optimistic and reads nothing hidden.
 */
export function sightTiles(view: PlayerView, centre: Hex, radius: number): number[] {
  return view.visionOcclusion ? [...sightFrom(view.map, centre, radius, view.visionOcclusion)] : discTiles(view, centre, radius);
}
/** Every tile within `radius` of `centre`, ignoring blockers (the plain sight disc), ascending. */
export function discTiles(view: PlayerView, centre: Hex, radius: number): number[] {
  const out = new Set<number>();
  for (let dq = -radius; dq <= radius; dq++) for (let dr = Math.max(-radius, -dq - radius); dr <= Math.min(radius, -dq + radius); dr++) {
    const index = hexToIndex({ q: centre.q + dq, r: centre.r + dr }, view.map);
    if (index !== null) out.add(index);
  }
  return [...out].sort((a, b) => a - b);
}
/** How many unexplored tiles the own unit would see from tile `index` (the move preview's 新揭开 N 格); 0 for other units. */
export function revealCount(view: PlayerView, unitId: number, index: number): number {
  const unit = view.units.find(item => item.id === unitId && item.ownerId === view.playerId);
  if (!unit) return 0;
  const at = indexToHex(index, view.map);
  return sightTiles(view, at, sightRadius(view, unit, at)).filter(tile => !view.map.tiles[tile]).length;
}
