// docs/design/civ-mechanics-v28.md §1-A AI: a Pokémon with nothing better to do this turn digs in where holding ground pays — in an
// own city, or on own hills / forest with a unit of a civilization at war within four tiles. Planned only when the unit has no other
// candidate, so fortifying never outranks exploring, settling or fighting.
import { hexDistance, hexToIndex } from '../core/hex.ts';
import type { MapUnit, PlayerView } from '../core/model.ts';
import { isHill } from '../core/terrain.ts';

export function shouldFortify(view: PlayerView, unit: MapUnit, warEnemies: ReadonlySet<number>): boolean {
  if (unit.kind !== 'pokemon' || !unit.actionLeft || unit.stance === 'fortify') return false;
  if (view.economy.cities.some(city => city.position.q === unit.position.q && city.position.r === unit.position.r)) return true;
  const index = hexToIndex(unit.position, view.map);
  if (index === null || !(view.territoryOwnerIds[index] ?? []).includes(view.playerId)) return false;
  if (view.map.tiles[index] !== 'forest' && !isHill(view.map, index)) return false;
  return view.units.some(other => other.ownerId !== null && warEnemies.has(other.ownerId) && hexDistance(other.position, unit.position, view.map) <= 4);
}
