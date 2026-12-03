// docs/design/civ-mechanics-v28.md §1-C: the AI side of natural disasters (v28 only). Units leave announced disaster areas and storms,
// and never step into one; settle sites weigh fertile soil and rivers up and volcanoes down (a simple first weighting).
import { viewDangerTiles, viewSoilYield } from '../core/disasters.ts';
import type { PlayerView } from '../core/model.ts';
import { isRiver } from '../core/terrain.ts';

export const DISASTER_AI = { evacuate: 220, soil: 3, river: 1, volcano: -2 } as const;

/** Tiles to leave and not to enter this turn (empty outside v28 or without disasters). */
export function dangerTiles(view: PlayerView): ReadonlySet<number> {
  return view.expansion?.disasters ? viewDangerTiles(view) : new Set();
}
/** The settle-site term over the tiles around the site. */
export function siteDisasterBonus(view: PlayerView, tiles: readonly number[]): number {
  if (!view.expansion?.disasters) return 0;
  return tiles.reduce((sum, index) => sum + (viewSoilYield(view, index) ? DISASTER_AI.soil : 0) + (view.map.features && isRiver(view.map, index) ? DISASTER_AI.river : 0)
    + (view.map.tiles[index] === 'volcano' ? DISASTER_AI.volcano : 0), 0);
}
