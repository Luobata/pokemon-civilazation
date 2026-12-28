// All clients read the same founding name, including for towns remembered under fog.
import { defaultCityName, neutralCityName } from '../content/city-names.ts';
import type { PlayerView } from '../core/model.ts';

let memoryKey = '';
const rememberedNames = new Map<number, string>();

function ensureMemory(view: PlayerView): void {
  const key = `${view.seed}:${view.playerId}`;
  if (key !== memoryKey) {
    memoryKey = key;
    rememberedNames.clear();
  }
}

export function cityName(view: PlayerView, cityId: number, fallbackOwnerId?: number | null): string {
  const city = view.economy.cities.find(item => item.id === cityId)
    ?? view.cities.find(item => item.id === cityId) ?? view.knowledge.lastKnownCities[cityId];
  if (city?.name) return city.name;
  // Older projections and event-only references may lack a named city.
  ensureMemory(view);
  const remembered = rememberedNames.get(cityId);
  if (remembered) return remembered;
  const ownerId = city ? city.ownerId : fallbackOwnerId;
  if (ownerId === null) return neutralCityName(cityId);
  if (ownerId === undefined) return `城邦 ${cityId}`;
  const leader = view.civilizations.find(civ => civ.id === ownerId)?.leaderId;
  const capital = city?.headquartersOf === ownerId || (ownerId === view.playerId && cityId === view.economy.player.headquartersCityId);
  return defaultCityName(leader, capital ? 0 : cityId);
}

/** Map banner text: owned cities show their name cleanly; neutral camps keep the 中立 tag. */
export function cityBannerName(view: PlayerView, cityId: number, ownerId: number | null): string {
  const name = cityName(view, cityId, ownerId);
  return ownerId === null ? `中立 · ${name}` : name;
}

/** Snapshots current known city names for this (seed, playerId) so lost-city toasts keep their name. */
export function rememberCityNames(view: PlayerView): void {
  ensureMemory(view);
  for (const city of [...view.cities, ...view.economy.cities]) {
    if (city.name) rememberedNames.set(city.id, city.name);
  }
}

/** Replaces core-emitted `城市 N` references (e.g. v17 city-network bonus labels) with display names without altering v27 core strings. */
export function formatCityIdsInText(view: PlayerView, text: string): string {
  return text.replace(/城市\s+(\d+)/g, (_match, rawId: string) => cityName(view, Number(rawId)));
}


/** Escapes HTML special characters for safe interpolation of user-entered names. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** HTML-escaped city display name for safe `innerHTML` interpolation. */
export const cityNameHtml = (view: PlayerView, cityId: number, fallbackOwnerId?: number | null): string =>
  escapeHtml(cityName(view, cityId, fallbackOwnerId));

