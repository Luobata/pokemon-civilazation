// docs/design/art-gameplay-next.md phase 1: tile yields are off by default on the 绘卷 map and come back where the selection needs
// them — a city's work area (scene.ts), the land around a settler's suggested sites, and the tiles a builder could improve.
// Presentation only, read from the player's own view. Pure (no DOM), so it is unit-tested in Node.
import { IMPROVEMENT_IDS, IMPROVEMENT_IDS_V23 } from '../content/improvements.ts';
import type { ImprovementId } from '../content/improvements.ts';
import { contentForView } from '../content/units.ts';
import { hexDistance, indexToHex } from '../core/hex.ts';
import type { Hex } from '../core/hex.ts';
import { improvementBlocker, viewImprovementRules } from '../core/improvements.ts';
import type { PlayerView } from '../core/model.ts';

/** The ring scored around a suggested city site (city-sites.ts reads yields within 2). */
export const SITE_FOCUS_RADIUS = 2;

const KINDS: readonly ImprovementId[] = [...new Set<ImprovementId>([...IMPROVEMENT_IDS, ...IMPROVEMENT_IDS_V23])];

/** Known tiles within `radius` of any of the given sites (each once, ascending). */
export function tilesNearSites(view: PlayerView, sites: readonly Hex[], radius = SITE_FOCUS_RADIUS): number[] {
  if (!sites.length) return [];
  const out: number[] = [];
  for (let index = 0; index < view.map.tiles.length; index++) {
    if (view.map.tiles[index] === null) continue;
    const hex = indexToHex(index, view.map);
    if (sites.some(site => hexDistance(site, hex, view.map) <= radius)) out.push(index);
  }
  return out;
}

const improvableCache = new WeakMap<PlayerView, Map<number, number[]>>();
/**
 * Own-territory tiles where the builder could start some improvement now if it stood there: the authority's own placement rule
 * (improvementBlocker) with the builder moved onto each tile, so the biome, resource, technology, city centre and already-improved
 * checks are the real ones. District tiles and district sites count as improved, as in improvementOptions.
 */
export function improvableTiles(view: PlayerView, builderId: number): number[] {
  let byUnit = improvableCache.get(view);
  const cached = byUnit?.get(builderId);
  if (cached) return cached;
  const unit = view.units.find(item => item.id === builderId && item.ownerId === view.playerId);
  const improvements = view.expansion?.improvements;
  let out: number[] = [];
  if (unit && unit.kind === 'logistics' && unit.role === 'builder' && improvements) {
    const content = contentForView(view), v23 = viewImprovementRules(view, unit, content);
    const improved = new Set([...improvements.tiles.map(tile => tile.tileIndex),
      ...(view.expansion?.districts?.tiles.map(tile => tile.tileIndex) ?? []), ...(view.expansion?.districts?.projects.map(tile => tile.tileIndex) ?? []),
      ...(view.expansion?.districts?.constructionSites?.filter(site => site.category === 'district').map(site => site.tileIndex) ?? [])]);
    const cities = [...view.economy.cities.map(city => ({ ownerId: city.ownerId, position: city.position, population: city.population })),
      ...view.cities.filter(city => city.ownerId !== view.playerId).map(city => ({ ownerId: city.ownerId, position: city.position, population: 1 }))];
    out = view.map.tiles.flatMap((biome, tileIndex) => {
      if (biome === null || improved.has(tileIndex) || !view.territoryOwnerIds[tileIndex]?.includes(view.playerId)) return [];
      const unitPosition = indexToHex(tileIndex, view.map);
      return KINDS.some(kind => improvementBlocker({ tiles: view.map.tiles, width: view.map.width, height: view.map.height, wrap: view.map.wrap, cities,
        improved: index => improved.has(index), unitPosition, playerId: view.playerId, tileIndex, kind, ...(v23 ? { v23 } : {}) }) === null) ? [tileIndex] : [];
    });
  }
  if (!byUnit) { byUnit = new Map(); improvableCache.set(view, byUnit); }
  byUnit.set(builderId, out);
  return out;
}

/**
 * Tiles whose yields the selection asks for (beyond a selected city's work area, which the scene adds itself): around a settler's
 * suggested sites, or the tiles a builder could improve. Empty for anything else.
 */
export function yieldFocusTiles(view: PlayerView, selectedUnitId: number | null, settlerSites: readonly Hex[]): number[] {
  if (selectedUnitId === null) return [];
  const unit = view.units.find(item => item.id === selectedUnitId && item.ownerId === view.playerId);
  if (!unit || unit.kind !== 'logistics') return [];
  if (unit.role === 'builder') return improvableTiles(view, unit.id);
  if (unit.role === 'trader') return [];
  return tilesNearSites(view, settlerSites);
}
