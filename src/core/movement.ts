import { isV30 } from '../content/eras.ts';
import type { GameplayVersionSource } from '../content/eras.ts';
import { doctrineEffects } from './leader-doctrines.ts';
import { promotionMovement } from './promotions.ts';
import { inZoc, usesTactics, zocTiles } from './tactics.ts';
import { isMapUnit } from './model.ts';
import { GAME_CONTENT, unitDefinition, contentFor, contentForView } from '../content/units.ts';
import type { Content, UnitIdentity } from '../content/units.ts';
import type { BiomeId } from '../content/rules.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from './hex.ts';
import type { Hex } from './hex.ts';
import type { MapUnit, PlayerView, GameState } from './model.ts';
import { featureMoveExtra, isDeep, isLake, isLandmarkTile, isPeak, riverCrossingExtra } from './terrain.ts';
import { moveTerrain, roadStepTier, terrainStepCost } from './roads.ts';
import type { MoveTerrain } from './roads.ts';
import type { FeatureMap } from './terrain.ts';
import { EMBARK_TECHS } from '../content/terrain.ts';
import { dropUnstoppable, tileShareAllowed } from './stacking.ts';

/** v24 A2 water access of a civilization: 0 none, 1 shallow water and lakes (近海航行), 2 deep water too (远洋航行). */
export type WaterAccess = 0 | 1 | 2;
/**
 * Gameplay v24 A2 (docs/design/world-v24.md §2.3): which water a civilization's land units may enter. Shared by the authority
 * (`state.players[id]`) and views (`view.economy.player`), so a preview always equals the resolution. Always 0 before v24.
 */
export function waterAccess(player: { research: { unlockedIds: readonly string[] } }, _content?: Content): WaterAccess {
  void _content;
  const known = player.research.unlockedIds;
  return known.includes(EMBARK_TECHS.deep) ? 2 : known.includes(EMBARK_TECHS.shallow) ? 1 : 0;
}
/**
 * Gameplay v24 (docs/design/world-v24.md §2.2–2.3): the tile being entered, on a map that may carry terrain features. Without
 * `passage`, or on a map without features (v≤23), `canEnter` is exactly the species / role terrain table.
 * `access`: the mover's civilization's water access (wild, rampaging and rival units pass none). `harbor`: the tile is one of the
 * mover's own cities beside water, where naval units may dock.
 */
export type Passage = { map: FeatureMap; index: number; access?: WaterAccess; harbor?: boolean };
/** Flying species (the 17 whose table covers ocean and volcano): the only units that cross peaks. */
export const isFlying = (unit: UnitIdentity, content: Content) => {
  const terrain = unitDefinition(unit, content).terrain;
  return terrain.includes('ocean') && terrain.includes('volcano');
};
/** A unit that can be carried on water: its own table has land but no water (every land Pokémon, settlers, builders, traders). */
export const canEmbark = (unit: UnitIdentity, content: Content) => {
  const terrain = unitDefinition(unit, content).terrain;
  return !terrain.includes('ocean') && terrain.includes('grassland');
};
/**
 * Whether `unit` may stand on a tile of `biome`. With a v24 `passage`: never on a landmark; on a peak only when flying; a land unit
 * on shallow water / lakes with access ≥ 1 and on deep water with access 2 (content.embark); a naval unit in its own coastal city.
 * Other v24 planners (gyms, rivals) should test tiles through this function with a passage rather than reading the terrain table.
 */
export function canEnter(unit: UnitIdentity, biome: BiomeId, content: Content = GAME_CONTENT, passage?: Passage): boolean {
  const native = unitDefinition(unit, content).terrain.includes(biome);
  if (!passage?.map.features) return native;
  const { map, index } = passage;
  if (isLandmarkTile(map, index)) return false;
  if (isPeak(map, index)) return isFlying(unit, content);
  if (native) return true;
  if (passage.harbor) return true;
  return biome === 'ocean' && canEmbark(unit, content) && (passage.access ?? 0) >= (isDeep(map, index) ? 2 : 1);
}
/** `canEnter` on a tile of the authoritative map (the v24 passage is passed automatically; identical to the biome test before v24). */
export const canEnterTile = (unit: UnitIdentity, map: FeatureMap, index: number, content: Content, access?: WaterAccess, harbor?: boolean) =>
  map.tiles[index] !== null && canEnter(unit, map.tiles[index]!, content, { map, index, ...(access ? { access } : {}), ...(harbor ? { harbor } : {}) });
/** Gameplay v25 rule fixes (docs/design/balance/gate-v24-ai.md, "needs a rule change"). */
export const usesDeploymentRulesV25 = (_source?: { setup?: { gameplayVersion?: number }; gameplayVersion?: number }) => { void _source; return true; };
/** v30 (§2.8): open ocean tile (ocean biome that is not a lake). */
export const isOpenWaterTile = (map: FeatureMap, index: number): boolean =>
  map.tiles[index] === 'ocean' && !isLake(map, index);
/** Whether `identity` may deploy onto `index` beside a city (v30: naval Pokémon require non-lake ocean). */
export function canDeployUnitOnTile(identity: UnitIdentity, map: FeatureMap, index: number, content: Content, v30 = false): boolean {
  if (!canEnterTile(identity, map, index, content)) return false;
  if (v30 && identity.kind === 'pokemon' && content.species[identity.speciesId].role === 'naval') {
    return isOpenWaterTile(map, index);
  }
  return true;
}
/** v25 fix 1 / v30 (§2.8): whether a unit trained in a city at `position` could ever be placed (some neighbouring tile accepts it, occupancy aside). */
export function deploymentTileExists(map: FeatureMap, position: Hex, identity: UnitIdentity, content: Content, source?: GameplayVersionSource): boolean {
  const v30 = isV30(source);
  return neighbors(position, map).some(hex => { const index = hexToIndex(hex, map); return index !== null && canDeployUnitOnTile(identity, map, index, content, v30); });
}
/** Player-facing reason a city at `position` cannot train/deploy `identity` (null when legal). */
export function deploymentBlocker(map: FeatureMap, position: Hex, identity: UnitIdentity, content: Content, source?: GameplayVersionSource): string | null {
  if (deploymentTileExists(map, position, identity, content, source)) return null;
  if (isV30(source) && identity.kind === 'pokemon' && content.species[identity.speciesId].role === 'naval') {
    const hasLake = neighbors(position, map).some(hex => {
      const index = hexToIndex(hex, map);
      return index !== null && map.tiles[index] === 'ocean' && isLake(map, index);
    });
    return hasLake ? '仅邻接湖泊，无法训练海军（需要邻接非湖泊海域）' : '需要邻接海域才能训练海军';
  }
  return '城市周围没有该单位可出场的地块';
}
/** v25 fix 2: an ownerless Pokémon that does not wander strikes every unit next to it at the end of the round. */
export function besideStrikingWild(units: readonly { kind: string; ownerId: number | null; position: Hex | null; speciesId?: string }[], hex: Hex,
  map: FeatureMap, wanderers: readonly string[]): boolean {
  return units.some(unit => unit.ownerId === null && unit.kind === 'pokemon' && unit.position !== null && !wanderers.includes(unit.speciesId!)
    && hexDistance(unit.position, hex, map) === 1);
}
/** Own cities beside water (v24 A2): naval units dock there, and land units board or leave the water there without ending their move. */
export function harborTiles(map: FeatureMap, cities: readonly { ownerId: number | null; position: Hex }[], ownerId: number, _content?: Content): Set<number> {
  void _content;
  const out = new Set<number>();
  if (!map.features) return out;
  for (const city of cities) {
    if (city.ownerId !== ownerId) continue;
    const index = hexToIndex(city.position, map);
    if (index !== null && neighbors(city.position, map).some(hex => map.tiles[hexToIndex(hex, map) ?? -1] === 'ocean')) out.add(index);
  }
  return out;
}
/**
 * §2.3 embarking or landing: a step between land and water by a unit that can only be carried on water, not through its own harbour.
 * Such a step needs at least one movement point left and spends all the rest.
 */
export function embarkStep(unit: UnitIdentity, map: FeatureMap, from: number, to: number, content: Content, harbors: ReadonlySet<number>): boolean {
  if (!map.features || harbors.has(from) || harbors.has(to) || !canEmbark(unit, content)) return false;
  return (map.tiles[from] === 'ocean') !== (map.tiles[to] === 'ocean');
}

// D28 B3: initial placement searches all rings, with tile index breaking ties.
export function initialUnitPosition(state: GameState, city: Hex, unit: UnitIdentity,
  content: Content = contentFor(state.setup)): Hex {
  const occupied = new Set(Object.values(state.units).filter(isMapUnit).map(other => hexToIndex(other.position, state.map)));
  const cities = new Set(Object.values(state.cities).map(other => hexToIndex(other.position, state.map)));
  const candidates = state.map.tiles.flatMap((_, i) => !occupied.has(i) && !cities.has(i) && canEnterTile(unit, state.map, i, content) ? [i] : []);
  candidates.sort((a, b) => hexDistance(city, indexToHex(a, state.map), state.map) - hexDistance(city, indexToHex(b, state.map), state.map) || a - b);
  if (!candidates.length) throw new Error('No enterable empty tile exists on this map.');
  return indexToHex(candidates[0], state.map);
}

/** Movement points for a full round (species move + leader doctrine + 疾行). */
export function movementBudget(view: PlayerView, unit: MapUnit, content: Content): number {
  return unitDefinition(unit, content).move + doctrineEffects(view.economy.player, view.eraProgression, unit, content).movementBonus + promotionMovement(view, unit.id);
}
/** Cost of entering one tile (ghosts pay 1 everywhere). */
export const stepCost = (unit: UnitIdentity, biome: BiomeId, content: Content) =>
  unit.kind === 'pokemon' && content.species[unit.speciesId].typeId === 'ghost' ? 1 : content.moveCosts[biome];
/**
 * Cost of one step from tile `from` into tile `to`: the biome cost plus the v24 hill and river-crossing costs (none before v24).
 * v28 (§1-B): with the mover's known `roads`, a road-to-road step costs half (src/core/roads.ts).
 */
export function tileStepCost(unit: UnitIdentity, map: FeatureMap, from: number, to: number, content: Content, roads?: MoveTerrain): number {
  const base = stepCost(unit, map.tiles[to]!, content) + featureMoveExtra(map, from, to, unit, content);
  if (!roads || (roads.roads[to] | roads.storms[to]) === 0) return base;
  const tier = roadStepTier(roads, from, to);
  return terrainStepCost(base, roads, to, tier, tier ? riverCrossingExtra(map, from, to, unit, content) : 0);
}
/**
 * Movement points a path spends (its first entry is the start tile), starting from `spent` already used this round. An embarking or
 * landing step (v24) spends everything up to `budget`.
 */
export function pathCost(unit: UnitIdentity, map: FeatureMap, path: readonly Hex[], content: Content,
  embark?: { budget: number; spent: number; harbors: ReadonlySet<number> }, roads?: MoveTerrain): number {
  let total = embark?.spent ?? 0;
  for (let k = 1; k < path.length; k++) {
    const from = hexToIndex(path[k - 1], map)!, to = hexToIndex(path[k], map)!;
    total = embark && embarkStep(unit, map, from, to, content, embark.harbors) ? Math.max(total, embark.budget) : total + tileStepCost(unit, map, from, to, content, roads);
  }
  return total - (embark?.spent ?? 0);
}
/** Gameplay v16: movement points let a unit move, then still act. */
export const usesMovementPoints = (_source?: { gameplayVersion?: number; setup?: { gameplayVersion?: number } }) => { void _source; return true; };

// Dijkstra over the player's known terrain only. Hidden occupants never affect
// this query; remembered unit markers are not current occupancy information.
export function reachablePaths(view: PlayerView, unitId: number,
  content: Content = contentForView(view)): Record<number, Hex[]> {
  const unit = view.units.find(candidate => candidate.id === unitId && candidate.ownerId === view.playerId);
  if (!unit || unit.actionLeft === 0 || view.activePlayerId !== view.playerId) return {};
  const origin = hexToIndex(unit.position, view.map)!;
  // v26 C2: a tile shared under the stacking rule does not block (src/core/stacking.ts; never before v26).
  const blocked = new Set(view.units.filter(other => other.id !== unit.id && !tileShareAllowed(unit, other, content)).map(other => hexToIndex(other.position, view.map)));
  for (const city of Object.values(view.knowledge.lastKnownCities)) {
    if (city.ownerId !== view.playerId) blocked.add(hexToIndex(city.position, view.map));
  }
  for (const city of view.cities) if (city.ownerId !== view.playerId) blocked.add(hexToIndex(city.position, view.map));
  const costs = new Map([[origin, 0]]);
  const paths: Record<number, Hex[]> = { [origin]: [{ ...unit.position }] };
  const pending = new Set([origin]);
  const budget = movementBudget(view, unit, content) - (unit.movesSpent ?? 0), fresh = Boolean(view.map.features) && !(unit.movesSpent ?? 0);
  // Gameplay v2: entering a visible hostile zone of control ends movement there.
  const zoc = usesTactics(view) ? zocTiles(unit, view.units, view.diplomacy, content) : [];
  // v24 A2: land units board water with the civilization's access; boarding or landing ends the move.
  const access = waterAccess(view.economy.player, content), harbors = harborTiles(view.map, view.cities, view.playerId, content);
  const roads = moveTerrain(view);
  while (pending.size) {
    const current = [...pending].sort((a, b) => costs.get(a)! - costs.get(b)! || a - b)[0];
    pending.delete(current);
    if (current !== origin && zoc.length && inZoc(indexToHex(current, view.map), zoc, view.map)) continue;
    for (const hex of neighbors(indexToHex(current, view.map), view.map)) {
      const index = hexToIndex(hex, view.map);
      if (index === null || blocked.has(index)) continue;
      const biome = view.map.tiles[index];
      if (biome === null || !canEnter(unit, biome, content, { map: view.map, index, access, harbor: harbors.has(index) })) continue;
      // Boarding / landing costs whatever is left (at least one point): the unit stops there.
      const boarding = embarkStep(unit, view.map, current, index, content, harbors);
      if (boarding && costs.get(current)! >= budget) continue;
      // v24 (features only): a unit that has not moved this round may always enter one adjacent tile, however costly (hill + forest or a
      // river crossing costs 3, more than a 2-move unit's whole budget), ending its move there — the Civilization rule.
      const step = tileStepCost(unit, view.map, current, index, content, roads);
      const cost = boarding ? budget : current === origin && fresh && step > budget ? budget : costs.get(current)! + step;
      if (cost > budget || cost >= (costs.get(index) ?? Infinity)) continue;
      costs.set(index, cost);
      paths[index] = [...paths[current], hex];
      pending.add(index);
    }
  }
  delete paths[origin];
  // v26 C2: own units are passed, but a unit stops only where its layer is free (unchanged before v26).
  return dropUnstoppable(paths, unit, view.units, view.map, content);
}
