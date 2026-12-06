// docs/design/art-gameplay-next.md phase 3 (G1): v28 custom city naming.
// Only initialized and accepted in v28 (usesV28); v27 state, events and smoke remain completely untouched.
import { CITY_NAME_MAX_LENGTH, normalizeCityName } from '../content/city-names.ts';
import { hexToIndex } from './hex.ts';
import type { Command, EventPayload, GameState } from './model.ts';
import { usesV28 } from './v28.ts';

export type CityNamesState = Record<number, string>;
export type CityNameAction = { type: 'RenameCity'; cityId: number; name: string };
export type CityNameEvent = { type: 'CityRenamed'; playerId: number; cityId: number; name: string };

export const isCityNameAction = (action: Command['action']): action is CityNameAction => action.type === 'RenameCity';

export function initializeCityNames(state: GameState): void {
  if (usesV28(state) && state.expansion) state.expansion.cityNames = {};
}

export function validateCityNameAction(state: GameState, actorId: number, action: CityNameAction): string | null {
  if (!usesV28(state) || !state.expansion?.cityNames) return 'rename-unavailable';
  const city = state.cities[action.cityId];
  if (!city || city.ownerId !== actorId) return 'city-unavailable';
  if (typeof action.name !== 'string') return 'invalid-city-name';
  const trimmed = action.name.trim();
  if (!trimmed) return 'empty-city-name';
  if ([...trimmed].length > CITY_NAME_MAX_LENGTH) return 'city-name-too-long';
  return null;
}

export function applyCityNameAction(state: GameState, actorId: number, action: CityNameAction): EventPayload[] {
  const ledger = state.expansion!.cityNames!;
  const clean = normalizeCityName(action.name)!;
  ledger[action.cityId] = clean;
  return [{ type: 'CityRenamed', playerId: actorId, cityId: action.cityId, name: clean }];
}

/** Whether `CityRenamed` for `cityId` may be projected to `playerId` without leaking unexplored cities. */
export function cityRenamedReaches(state: GameState, playerId: number, visible: ReadonlySet<number>, cityId: number): boolean {
  const city = state.cities[cityId];
  if (!city) return false;
  if (city.ownerId === playerId) return true;
  const index = hexToIndex(city.position, state.map);
  if (index !== null && visible.has(index)) return true;
  return Object.hasOwn(state.knowledge[playerId]?.lastKnownCities ?? {}, cityId);
}

/** Exposes custom city names only for cities the player owns, sees, or remembers (never leaks unexplored cities). */
export function observeCityNames(state: GameState, playerId: number, visible: ReadonlySet<number>): CityNamesState | undefined {
  const ledger = state.expansion?.cityNames;
  if (!ledger) return undefined;
  const out: CityNamesState = {};
  for (const [rawId, name] of Object.entries(ledger)) {
    const cityId = Number(rawId);
    if (cityRenamedReaches(state, playerId, visible, cityId)) out[cityId] = name;
  }
  return out;
}
