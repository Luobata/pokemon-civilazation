// Gameplay v26 C2 (docs/design/depth-v26.md §7.2): AI settler escorts under the tile-sharing rule, view-only. While the civilization has
// fewer than `escortMaxCities` cities, each settler on the map gets the nearest free own Pokémon (within 6 tiles) as its escort: the
// escort walks onto the settler's tile and then follows it (the settler moves first, the escort joins it), so the settler cannot be
// targeted. A settler with an escort near may step beside one striking wild Pokémon (never two).
import { lateTuning } from '../content/depth-v26.ts';
import { isV30 } from '../content/pace-v30.ts';
import type { Content } from '../content/units.ts';
import { hexDistance } from '../core/hex.ts';
import type { Hex } from '../core/hex.ts';
import type { MapUnit, PlayerView } from '../core/model.ts';
import { isEmbarked } from '../core/terrain.ts';

export type StackEscort = { settlerId: number; position: Hex; settlerReady: boolean; joined: boolean };
const ESCORT_REACH = 6;
/**
 * Pokémon id -> the settler it escorts.
 * Before v30: empty from `escortMaxCities` cities.
 * In v30 (W5 A5): applies regardless of city count, excludes embarked/naval Pokémon, and may fall back
 * to `fallbackBusy` (e.g. non-urgent sanctuary marchers) when no completely idle Pokémon is within reach.
 */
export function stackEscorts(
  view: PlayerView,
  content: Content,
  busy: (unit: MapUnit) => boolean,
  fallbackBusy?: (unit: MapUnit) => boolean,
): Map<number, StackEscort> {
  const escorts = new Map<number, StackEscort>();
  const v30 = isV30(view);
  if (!v30 && view.economy.cities.length >= lateTuning(content).escortMaxCities) return escorts;
  const own = view.units.filter(unit => unit.ownerId === view.playerId);
  const settlers = own.filter(unit => unit.kind === 'logistics' && unit.role === 'settler').sort((a, b) => a.id - b.id);
  const ready = (settler: MapUnit) => settler.actionLeft === 1 && !(settler.movesSpent ?? 0);
  const landEscort = (unit: MapUnit) =>
    unit.kind === 'pokemon' && (!v30 || (!isEmbarked(unit, view.map, content) && content.species[unit.speciesId].role !== 'naval'));
  const eligible = (unit: MapUnit, isBusy: (candidate: MapUnit) => boolean) =>
    landEscort(unit) && unit.actionLeft && !escorts.has(unit.id) && !isBusy(unit);
  for (const settler of settlers) {
    const joined = own.find(unit =>
      landEscort(unit)
      && (!v30 || (!escorts.has(unit.id) && !busy(unit)))
      && hexDistance(unit.position, settler.position, view.map) === 0,
    );
    if (joined) { escorts.set(joined.id, { settlerId: settler.id, position: settler.position, settlerReady: ready(settler), joined: true }); continue; }
    const pickWith = (isBusy: (candidate: MapUnit) => boolean) => own
      .filter(unit => eligible(unit, isBusy) && hexDistance(unit.position, settler.position, view.map) <= ESCORT_REACH)
      .sort((a, b) => hexDistance(a.position, settler.position, view.map) - hexDistance(b.position, settler.position, view.map) || a.id - b.id)[0];
    const pick = pickWith(busy) ?? (v30 && fallbackBusy ? pickWith(fallbackBusy) : undefined);
    if (pick) escorts.set(pick.id, { settlerId: settler.id, position: settler.position, settlerReady: ready(settler), joined: false });
  }
  return escorts;
}
/** Whether this settler has an escort within 2 tiles (it may then step beside a single striking wild Pokémon). */
export const escortedSettler = (escorts: ReadonlyMap<number, StackEscort>, view: PlayerView, settlerId: number) =>
  [...escorts].some(([id, escort]) => escort.settlerId === settlerId && hexDistance(view.units.find(unit => unit.id === id)!.position, escort.position, view.map) <= 2);
