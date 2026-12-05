// Client-side city display names (docs/design/art-gameplay-next.md phase 3, G1).
// Pure function of (PlayerView, cityId): in v28 custom names take precedence; in all versions default names
// come deterministically from the owner's leader table so v27 state and smoke tests remain byte-identical.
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

type KnownCityMeta = { id: number; ownerId: number | null; capital: boolean };

function collectKnownCities(view: PlayerView): Map<number, KnownCityMeta> {
  const known = new Map<number, KnownCityMeta>();
  for (const [rawId, entry] of Object.entries(view.knowledge.lastKnownCities)) {
    const id = Number(rawId);
    known.set(id, { id, ownerId: entry.ownerId, capital: entry.headquartersOf !== null && entry.headquartersOf !== undefined && entry.headquartersOf === entry.ownerId });
  }
  for (const city of view.cities) {
    known.set(city.id, { id: city.id, ownerId: city.ownerId, capital: city.headquartersOf !== null && city.headquartersOf !== undefined && city.headquartersOf === city.ownerId });
  }
  const ownHq = view.economy.player.headquartersCityId;
  for (const city of view.economy.cities) {
    known.set(city.id, { id: city.id, ownerId: view.playerId, capital: city.id === ownHq });
  }
  return known;
}

/** Deterministic name for a city in `view` (custom v28 name first, else leader city list, else neutral camp name). */
export function cityName(view: PlayerView, cityId: number, fallbackOwnerId?: number | null): string {
  const custom = view.expansion?.cityNames?.[cityId];
  if (custom) return custom;
  const known = collectKnownCities(view);
  const meta = known.get(cityId);
  const ownerId = meta !== undefined ? meta.ownerId : fallbackOwnerId;
  if (ownerId === undefined) {
    ensureMemory(view);
    return rememberedNames.get(cityId) ?? `城邦 ${cityId}`;
  }
  if (ownerId === null) return neutralCityName(cityId);
  const leaderId = view.civilizations.find(civ => civ.id === ownerId)?.leaderId;
  const isCapital = meta ? meta.capital : (ownerId === view.playerId && cityId === view.economy.player.headquartersCityId);
  if (isCapital) return defaultCityName(leaderId, 0);
  const peers = [...known.values()]
    .filter(item => item.ownerId === ownerId && !item.capital)
    .map(item => item.id);
  if (!peers.includes(cityId)) peers.push(cityId);
  peers.sort((a, b) => a - b);
  const ordinal = peers.indexOf(cityId) + 1;
  return defaultCityName(leaderId, ordinal);
}

/** Map banner text: owned cities show their name cleanly; neutral camps keep the 中立 tag. */
export function cityBannerName(view: PlayerView, cityId: number, ownerId: number | null): string {
  const name = cityName(view, cityId, ownerId);
  return ownerId === null ? `中立 · ${name}` : name;
}

/** Snapshots current known city names for this (seed, playerId) so lost-city toasts keep their name. */
export function rememberCityNames(view: PlayerView): void {
  ensureMemory(view);
  const known = collectKnownCities(view);
  for (const id of known.keys()) rememberedNames.set(id, cityName(view, id));
}

/** Replaces core-emitted `城市 N` references (e.g. v17 city-network bonus labels) with display names without altering v27 core strings. */
export function formatCityIdsInText(view: PlayerView, text: string): string {
  return text.replace(/城市\s+(\d+)/g, (_match, rawId: string) => cityName(view, Number(rawId)));
}

/** Whether v28 city renaming is enabled in this view. */
export const canRenameCities = (view: PlayerView): boolean => view.expansion?.cityNames !== undefined;

/** Escapes HTML special characters for safe interpolation of user-entered names. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** HTML-escaped city display name for safe `innerHTML` interpolation. */
export const cityNameHtml = (view: PlayerView, cityId: number, fallbackOwnerId?: number | null): string =>
  escapeHtml(cityName(view, cityId, fallbackOwnerId));

