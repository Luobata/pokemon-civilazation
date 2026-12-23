import { victoryTargets } from '../content/opening.ts';
import { FAITH_RULES, LEGENDS, LEGEND_IDS, TENETS } from '../content/faith-legends.ts';
import type { LegendId, TenetId } from '../content/faith-legends.ts';
import { FAITH_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import type { Content } from '../content/units.ts';
import { contentFor } from '../content/units.ts';
import { relationFor } from './diplomacy.ts';
import { faithWinCount, faithWinShareView } from './opening-safety.ts';
import { hexDistance, hexToIndex } from './hex.ts';
import type { Hex, MapShape } from './hex.ts';
import { finishGame } from './victory.ts';
import { visibleTiles } from './vision-query.ts';
import type { EventPayload, GameState, PlayerView } from './model.ts';

/**
 * Gameplay v9: legend faiths. A civilization with enough lifetime offerings founds the faith of one legend,
 * then spreads it with offering points; nearby faithful cities spread passively. A city follows the faith with
 * the highest pressure once it reaches the conversion threshold. Holding the majority of all cities wins.
 */
export type Faith = { founderId: number; legend: LegendId; tenets: TenetId[]; foundedRound: number };
export type FaithState = {
  faiths: Record<number, Faith>;
  pressure: Record<number, Record<number, number>>;
  cityFaith: Record<number, number>;
  /** v30 (F1): round when each city last converted to its current faith. */
  convertedAtRound?: Record<number, number>;
  /** v30 (F2): active spreads this round by founder -> target city -> count. */
  spreadsThisRound?: Record<number, Record<number, number>>;
  /** v30 (F4): round when each city was last purified. */
  purifiedAtRound?: Record<number, number>;
};
export type FaithAction =
  | { type: 'FoundFaith'; legend: LegendId; tenets: TenetId[] }
  | { type: 'SpreadFaith'; cityId: number }
  | { type: 'PurifyCity'; cityId: number };
export type FaithEvent =
  | { type: 'FaithFounded'; playerId: number; legend: LegendId; tenets: TenetId[]; public: true }
  | { type: 'CityConverted'; playerId: number; cityId: number; legend: LegendId; public: true }
  | { type: 'CityPurified'; playerId: number; cityId: number; detached: boolean; previousLegend?: LegendId; public: true };
export type CityForeignPressure = { founderId: number; legend: LegendId; pressure: number };
export type FaithView = {
  faiths: (Faith & { followers: number })[];
  cityFaith: Record<number, number>;
  ownPressure: Record<number, number>;
  totalCities: number;
  winShare: number;
  /** v27: the exact percent (the authority's integer rule; `winShare` = percent / 100). */
  winSharePercent?: number;
  victory: ReturnType<typeof faithVictory>;
  /** v30 (F6): foreign faith pressure entries per owned city (never exposes rival cities). */
  ownCityForeignPressure?: Record<number, CityForeignPressure[]>;
  /** v30 (F1): round each owned city converted to its current faith. */
  ownConvertedAtRound?: Record<number, number>;
  /** v30 (F2): active spreads by the viewer per target city in the current round. */
  spreadsThisRound?: Record<number, number>;
  /** v30 (F3): viewer's offering points cap (`60 + 20 * ownedSanctuaries`). */
  offeringCap?: number;
  /** v30 (F4): round when each owned city can be purified again. */
  purifyReadyAtRound?: Record<number, number>;
  /** v30 (F6): public victory progress percent for every founded faith (founderId -> percent). */
  faithProgress?: Record<number, number>;
};

export const usesFaith = (state: Pick<GameState, 'setup' | 'expansion'>) => state.expansion !== undefined;
export function isFaithAction(action: { type: unknown }): action is FaithAction {
  return action.type === 'FoundFaith' || action.type === 'SpreadFaith' || action.type === 'PurifyCity';
}
export function initializeFaith(state: GameState): void {
  if (!usesFaith(state)) return;
  state.expansion!.faith = isV30(state)
    ? { faiths: {}, pressure: {}, cityFaith: {}, convertedAtRound: {}, spreadsThisRound: {}, purifiedAtRound: {} }
    : { faiths: {}, pressure: {}, cityFaith: {} };
}
const offering = (state: GameState, playerId: number) => state.expansion!.civilization.players[playerId];
export function faithTenets(state: GameState, playerId: number | null): TenetId[] {
  if (playerId === null) return [];
  return state.expansion?.faith?.faiths[playerId]?.tenets ?? [];
}
/** Faith of a city (founder id), or null. */
export function cityFaith(state: GameState, cityId: number): number | null {
  const id = state.expansion?.faith?.cityFaith[cityId];
  return id === undefined ? null : id;
}
/** v30 (F3): maximum offering points `playerId` may hold (`60 + 20 * ownedSanctuaries`), or null before v30. */
export function offeringCap(state: GameState, playerId: number): number | null {
  if (!isV30(state)) return null;
  const sanctuaries = state.expansion?.civilization?.sanctuaries.filter(site => site.ownerId === playerId).length ?? 0;
  return FAITH_V30_TUNING.offeringCapBase + FAITH_V30_TUNING.offeringCapPerSanctuary * sanctuaries;
}
/** True when `offeringPoints` has not reached `cap` (or no cap applies). */
export const isUnderOfferingCap = (offeringPoints: number, cap: number | null | undefined): boolean =>
  cap === null || cap === undefined || offeringPoints < cap;
/**
 * v30 (F5): whether `targetOwnerId` is in an adverse posture toward `actorId` for active faith spreading.
 * Currently checks war status only; kept as a single extension point for a future religious-vigilance switch.
 */
export function isTargetAdverseToSpread(
  source: Pick<GameState, 'diplomacy'> | Pick<PlayerView, 'diplomacy'>,
  actorId: number,
  targetOwnerId: number | null,
): boolean {
  if (targetOwnerId === null || targetOwnerId === actorId) return false;
  return relationFor(source.diplomacy, actorId, targetOwnerId)?.status === 'war';
}
/** Offering cost to actively spread to a city owned by `targetOwnerId` (shared by authority, AI, and browser UI). */
export function spreadCostForTarget(
  source: Pick<GameState, 'diplomacy' | 'setup'> | Pick<PlayerView, 'diplomacy' | 'gameplayVersion'>,
  actorId: number,
  tenets: readonly TenetId[],
  targetOwnerId: number | null,
): number {
  const base = FAITH_RULES.spreadCost - (tenets.includes('missionaries') ? 5 : 0);
  if (!isV30(source) || !isTargetAdverseToSpread(source, actorId, targetOwnerId)) return base;
  return Math.floor((base * FAITH_V30_TUNING.hostileSpreadCostPercent + 99) / 100);
}
function hasForeignFaithPresence(faith: FaithState, cityId: number, ownerId: number): boolean {
  const current = faith.cityFaith[cityId];
  if (current !== undefined && current !== ownerId) return true;
  const row = faith.pressure[cityId];
  if (!row) return false;
  return Object.entries(row).some(([founderText, value]) => Number(founderText) !== ownerId && value > 0);
}
/**
 * v30 (F8, 1-A): target city must be currently visible (own cities are always visible).
 * Never accepts fogged remembered cities (`lastKnownCities`) or explored tiles alone.
 */
function isSpreadTargetVisible(state: GameState, actorId: number, cityId: number, content: Content): boolean {
  const city = state.cities[cityId];
  if (!city) return false;
  const tileIndex = hexToIndex(city.position, state.map);
  return tileIndex !== null && visibleTiles(state, actorId, content).has(tileIndex);
}
/**
 * v30 (4-A2): location-level faith events (`CityConverted`, `CityPurified`) reach only the city's owner at settlement
 * or viewers who see the city tile in `after`. Intentionally has NO founder (`event.playerId === viewer`) exception.
 */
export function faithCityEventReaches(
  after: GameState,
  playerId: number,
  afterVisible: ReadonlySet<number>,
  cityId: number,
): boolean {
  const city = after.cities[cityId];
  if (!city) return false;
  if (city.ownerId === playerId) return true;
  const index = hexToIndex(city.position, after.map);
  return index !== null && afterVisible.has(index);
}
/** Yield additions for an owned city following its owner's faith. */
export function faithCityYield(state: GameState, city: { id: number; ownerId: number | null }): { food: number; production: number; gold: number; research: number } {
  const out = { food: 0, production: 0, gold: 0, research: 0 };
  const founder = city.ownerId === null ? null : cityFaith(state, city.id);
  if (founder === null) return out;
  const faith = state.expansion!.faith!.faiths[founder];
  if (faith.legend === 'lugia') out.research++;
  if (faith.legend === 'groudon') out.production++;
  if (faith.legend === 'kyogre') out.food++;
  if (founder === city.ownerId && faith.tenets.includes('shrineFood')) out.food++;
  if (founder === city.ownerId && faith.tenets.includes('shrineGold')) out.gold++;
  return out;
}
export function faithBond(state: GameState, cityId: number): number {
  const founder = cityFaith(state, cityId);
  return founder !== null && state.expansion!.faith!.faiths[founder].legend === 'rayquaza' ? 1 : 0;
}
export function faithKeepsCity(state: GameState, city: { id: number; ownerId: number | null }): boolean {
  const founder = cityFaith(state, city.id);
  return founder !== null && founder === city.ownerId && state.expansion!.faith!.faiths[founder].tenets.includes('harmony');
}
export function validateFaithAction(
  state: GameState,
  actorId: number,
  action: FaithAction,
  content: Content = contentFor(state.setup),
): string | null {
  const faith = state.expansion?.faith;
  if (!usesFaith(state) || !faith || state.players[actorId].eliminated) return 'faith-unavailable';
  const mine = offering(state, actorId);
  if (action.type === 'FoundFaith') {
    if (faith.faiths[actorId]) return 'faith-founded';
    if (!LEGEND_IDS.includes(action.legend) || Object.values(faith.faiths).some(item => item.legend === action.legend)) return 'legend-taken';
    if (!Array.isArray(action.tenets) || action.tenets.length !== 2 || new Set(action.tenets).size !== 2 || action.tenets.some(id => !Object.hasOwn(TENETS, id))) return 'tenets-invalid';
    return mine.lifetimeOfferings >= FAITH_RULES.foundLifetime && mine.offeringPoints >= FAITH_RULES.foundCost ? null : 'faith-offering';
  }
  if (action.type === 'PurifyCity') {
    if (!isV30(state)) return 'faith-unavailable';
    const city = state.cities[action.cityId];
    if (!city || city.ownerId !== actorId) return 'purify-unavailable';
    const lastPurified = faith.purifiedAtRound?.[city.id];
    if (lastPurified !== undefined && state.round < lastPurified + FAITH_V30_TUNING.purifyCooldownRounds) return 'purify-cooldown';
    if (!hasForeignFaithPresence(faith, city.id, actorId)) return 'purify-unneeded';
    return state.players[actorId].gold >= FAITH_V30_TUNING.purifyGoldCost ? null : 'purify-gold';
  }
  if (!faith.faiths[actorId]) return 'faith-missing';
  const v30 = isV30(state);
  // F8 (1-A) runs before every target-dependent check so nonexistent, unseen, and fogged remembered city IDs share one indistinguishable code.
  if (v30 && !isSpreadTargetVisible(state, actorId, action.cityId, content)) return 'spread-unseen';
  const city = state.cities[action.cityId];
  if (!city || city.ownerId === null || faith.cityFaith[city.id] === actorId) return 'spread-unavailable';
  const ownInRange = Object.values(state.cities).filter(own => own.ownerId === actorId && hexDistance(own.position, city.position, state.map) <= FAITH_RULES.spreadRange);
  if (!ownInRange.length) return 'spread-range';
  if (v30) {
    const hasQualifiedSource = ownInRange.some(own =>
      faith.cityFaith[own.id] === actorId
      && faith.convertedAtRound?.[own.id] !== undefined
      && state.round - faith.convertedAtRound[own.id] >= FAITH_V30_TUNING.spreadSourceMinRounds,
    );
    if (!hasQualifiedSource) return 'spread-source';
    if ((faith.spreadsThisRound?.[actorId]?.[city.id] ?? 0) >= FAITH_V30_TUNING.spreadLimitPerTargetPerRound) return 'spread-repeat';
  }
  return mine.offeringPoints >= spreadCost(state, actorId, city.id) ? null : 'faith-offering';
}
export const spreadCost = (state: GameState, actorId: number, targetCityId?: number): number => {
  const targetOwnerId = targetCityId === undefined ? null : (state.cities[targetCityId]?.ownerId ?? null);
  return spreadCostForTarget(state, actorId, faithTenets(state, actorId), targetOwnerId);
};
function addPressure(state: GameState, cityId: number, founder: number, amount: number): void {
  const faith = state.expansion!.faith!;
  const row = faith.pressure[cityId] ??= {};
  row[founder] = Math.min(FAITH_RULES.pressureCap, (row[founder] ?? 0) + amount);
}
/** The leading faith at or above the threshold takes the city; ties keep the current faith. */
function settleCity(state: GameState, cityId: number, events: EventPayload[]): void {
  const faith = state.expansion!.faith!, row = faith.pressure[cityId] ?? {};
  const current = faith.cityFaith[cityId];
  const best = Object.entries(row).map(([id, value]) => ({ id: Number(id), value })).sort((a, b) => b.value - a.value || a.id - b.id)[0];
  if (!best || best.value < FAITH_RULES.convertAt || best.id === current) return;
  if (current !== undefined && (row[current] ?? 0) >= best.value) return;
  faith.cityFaith[cityId] = best.id;
  if (isV30(state)) (faith.convertedAtRound ??= {})[cityId] = state.round;
  events.push({ type: 'CityConverted', playerId: best.id, cityId, legend: faith.faiths[best.id].legend, public: true });
}
export function applyFaithAction(state: GameState, actorId: number, action: FaithAction): EventPayload[] {
  const faith = state.expansion!.faith!, mine = offering(state, actorId);
  if (action.type === 'FoundFaith') {
    mine.offeringPoints -= FAITH_RULES.foundCost;
    faith.faiths[actorId] = { founderId: actorId, legend: action.legend, tenets: [...action.tenets].sort(), foundedRound: state.round };
    const hq = state.players[actorId].headquartersCityId;
    if (state.cities[hq]?.ownerId === actorId) {
      (faith.pressure[hq] ??= {})[actorId] = FAITH_RULES.convertAt;
      faith.cityFaith[hq] = actorId;
      if (isV30(state)) (faith.convertedAtRound ??= {})[hq] = state.round;
    }
    return [{ type: 'FaithFounded', playerId: actorId, legend: action.legend, tenets: faith.faiths[actorId].tenets, public: true }];
  }
  if (action.type === 'PurifyCity') {
    state.players[actorId].gold -= FAITH_V30_TUNING.purifyGoldCost;
    (faith.purifiedAtRound ??= {})[action.cityId] = state.round;
    const row = faith.pressure[action.cityId];
    if (row) {
      for (const founderText of Object.keys(row)) {
        const founder = Number(founderText);
        if (founder === actorId) continue;
        const next = Math.max(0, (row[founder] ?? 0) - FAITH_V30_TUNING.purifyPressureReduction);
        if (next === 0) delete row[founder];
        else row[founder] = next;
      }
    }
    const current = faith.cityFaith[action.cityId];
    let detached = false;
    let previousLegend: LegendId | undefined;
    if (current !== undefined && current !== actorId && (row?.[current] ?? 0) < FAITH_V30_TUNING.purifyDetachBelow) {
      previousLegend = faith.faiths[current]?.legend;
      delete faith.cityFaith[action.cityId];
      delete faith.convertedAtRound?.[action.cityId];
      detached = true;
    }
    return [{
      type: 'CityPurified',
      playerId: actorId,
      cityId: action.cityId,
      detached,
      ...(previousLegend !== undefined ? { previousLegend } : {}),
      public: true,
    }];
  }
  mine.offeringPoints -= spreadCost(state, actorId, action.cityId);
  if (isV30(state)) {
    const spreads = (faith.spreadsThisRound ??= {});
    const byActor = (spreads[actorId] ??= {});
    byActor[action.cityId] = (byActor[action.cityId] ?? 0) + 1;
  }
  const events: EventPayload[] = [];
  addPressure(state, action.cityId, actorId, FAITH_RULES.spreadPressure + (faithTenets(state, actorId).includes('missionaries') ? 10 : 0));
  settleCity(state, action.cityId, events);
  return events;
}
export function resolveFaithRound(state: GameState, content: Content): EventPayload[] {
  const faith = state.expansion?.faith;
  if (!faith || state.outcome) return [];
  const events: EventPayload[] = [];
  for (const id of Object.keys(faith.cityFaith).map(Number)) if (!state.cities[id]) {
    delete faith.cityFaith[id];
    delete faith.pressure[id];
    delete faith.convertedAtRound?.[id];
    delete faith.purifiedAtRound?.[id];
  }
  const faithful = Object.values(state.cities).filter(city => city.ownerId !== null && faith.cityFaith[city.id] !== undefined).sort((a, b) => a.id - b.id);
  for (const source of faithful) {
    const founder = faith.cityFaith[source.id];
    for (const target of Object.values(state.cities).filter(city => city.ownerId !== null && city.id !== source.id && hexDistance(city.position, source.position, state.map) <= FAITH_RULES.passiveRange)) {
      addPressure(state, target.id, founder, FAITH_RULES.passivePressure);
    }
  }
  for (const city of Object.values(state.cities).filter(city => city.ownerId !== null).sort((a, b) => a.id - b.id)) settleCity(state, city.id, events);
  // Pilgrims tenet and harmony satisfaction.
  for (const [founderText, item] of Object.entries(faith.faiths)) {
    const founder = Number(founderText);
    if (state.players[founder].eliminated) continue;
    if (item.tenets.includes('pilgrims')) {
      const foreign = Object.values(state.cities).filter(city => city.ownerId !== null && city.ownerId !== founder && faith.cityFaith[city.id] === founder).length;
      const cap = offeringCap(state, founder);
      const mine = offering(state, founder);
      mine.offeringPoints = cap === null ? mine.offeringPoints + foreign : Math.min(cap, mine.offeringPoints + foreign);
    }
    if (item.tenets.includes('harmony') && state.expansion!.world.players[founder]) {
      state.expansion!.world.players[founder].satisfaction = Math.min(100, state.expansion!.world.players[founder].satisfaction + 1);
    }
  }
  if (isV30(state)) faith.spreadsThisRound = {};
  const winners = Object.keys(faith.faiths).map(Number).filter(id => faithVictory(state, id, content).won);
  if (winners.length === 1) events.push(...finishGame(state, 'faith', winners, content));
  return events;
}
/**
 * The cities the faith victory counts (minimum and share). v25 fix 3: every standing city, neutral ones included, and a neutral city keeps
 * the faith it followed, so eliminating a civilization (its cities turn neutral) changes neither the bar nor the followers. Before v25:
 * owned cities only (an elimination dropped its cities from the count).
 */
export function faithCities(state: Pick<GameState, 'cities' | 'setup'>): GameState['cities'][number][] {
  return Object.values(state.cities);
}
/** The historical action queue loses eliminated seats. Keep that behaviour for recorded games only. */
export function victoryRoster(state: GameState): number[] {
  return (state.setup.gameplayVersion ?? 0) >= 29 ? Object.keys(state.players).map(Number) : state.turnOrder;
}

/** Only public objectives cross the fog boundary. No city coordinates or hidden ownership are exposed. */
export function faithVictory(state: GameState, founder: number, content: Content = contentFor(state.setup)) {
  const faith = state.expansion!.faith!, cities = faithCities(state);
  const minimum = victoryTargets(state.setup).faithMinimumCities, target = faithWinCount(cities.length, content);
  const follows = (id: number) => faith.cityFaith[id] === founder;
  const followers = faith.faiths[founder] ? cities.filter(city => follows(city.id)).length : 0;
  const opponents = victoryRoster(state).filter(id => id !== founder).map(id => {
    const { eliminated, headquartersCityId } = state.players[id];
    const converted = eliminated ? follows(headquartersCityId) : cities.some(city => city.ownerId === id && follows(city.id));
    return { id, eliminated, converted };
  });
  const blocked = !faith.faiths[founder] || state.players[founder].eliminated || cities.length < minimum
    || opponents.some(opponent => !opponent.converted);
  const won = !blocked && followers >= target;
  const percent = Math.min(blocked ? 99 : 100, Math.floor(followers * 100 / Math.max(1, target)));
  return { minimum, target, followers, opponents, blocked, won, percent };
}

export function observeFaith(
  state: GameState,
  playerId: number,
  content: Content = contentFor(state.setup),
  visible?: ReadonlySet<number>,
): FaithView | undefined {
  const faith = state.expansion?.faith;
  if (!faith) return undefined;
  const owned = faithCities(state);
  const faiths = Object.values(faith.faiths).map(item => ({
    ...item,
    tenets: [...item.tenets],
    followers: owned.filter(city => faith.cityFaith[city.id] === item.founderId).length,
  }));
  if (!isV30(state)) {
    return {
      faiths,
      cityFaith: { ...faith.cityFaith },
      ownPressure: Object.fromEntries(Object.entries(faith.pressure).map(([cityId, row]) => [Number(cityId), row[playerId] ?? 0])),
      totalCities: owned.length,
      ...faithWinShareView(content),
      victory: faithVictory(state, playerId, content),
    };
  }
  const vis = visible ?? visibleTiles(state, playerId, content);
  const visibleOrOwnCities = Object.values(state.cities)
    .filter(city => {
      if (city.ownerId === playerId) return true;
      const index = hexToIndex(city.position, state.map);
      return index !== null && vis.has(index);
    })
    .sort((a, b) => a.id - b.id);
  const filteredCityFaith: Record<number, number> = {};
  const filteredOwnPressure: Record<number, number> = {};
  for (const city of visibleOrOwnCities) {
    const follower = faith.cityFaith[city.id];
    if (follower !== undefined) filteredCityFaith[city.id] = follower;
    filteredOwnPressure[city.id] = faith.pressure[city.id]?.[playerId] ?? 0;
  }
  const ownCities = visibleOrOwnCities.filter(city => city.ownerId === playerId);
  const ownCityForeignPressure: Record<number, CityForeignPressure[]> = {};
  const ownConvertedAtRound: Record<number, number> = {};
  const purifyReadyAtRound: Record<number, number> = {};
  for (const city of ownCities) {
    const row = faith.pressure[city.id] ?? {};
    ownCityForeignPressure[city.id] = Object.entries(row)
      .map(([founderText, value]) => ({ founderId: Number(founderText), pressure: value }))
      .filter(entry => entry.founderId !== playerId && entry.pressure > 0 && faith.faiths[entry.founderId] !== undefined)
      .map(entry => ({ founderId: entry.founderId, legend: faith.faiths[entry.founderId].legend, pressure: entry.pressure }))
      .sort((a, b) => b.pressure - a.pressure || a.founderId - b.founderId);
    const convertedAt = faith.convertedAtRound?.[city.id];
    if (convertedAt !== undefined) ownConvertedAtRound[city.id] = convertedAt;
    const purifiedAt = faith.purifiedAtRound?.[city.id];
    if (purifiedAt !== undefined) purifyReadyAtRound[city.id] = purifiedAt + FAITH_V30_TUNING.purifyCooldownRounds;
  }
  const faithProgress = Object.fromEntries(
    Object.keys(faith.faiths).map(Number).sort((a, b) => a - b)
      .map(id => [id, faithVictory(state, id, content).percent]),
  );
  return {
    faiths,
    cityFaith: filteredCityFaith,
    ownPressure: filteredOwnPressure,
    totalCities: owned.length,
    ...faithWinShareView(content),
    victory: faithVictory(state, playerId, content),
    ownCityForeignPressure,
    ownConvertedAtRound,
    spreadsThisRound: { ...(faith.spreadsThisRound?.[playerId] ?? {}) },
    offeringCap: offeringCap(state, playerId)!,
    purifyReadyAtRound,
    faithProgress,
  };
}

/** Shared view-side offering cap lookup (null before v30). */
export function viewOfferingCap(view: Pick<PlayerView, 'gameplayVersion' | 'expansion'>): number | null {
  if (!isV30(view)) return null;
  return view.expansion?.faith?.offeringCap ?? view.expansion?.civilization?.planning.offeringCap ?? null;
}
/** Shared view-side check for F3 offering cap (used by AI and browser UI). */
export function viewCanOfferUnderCap(view: Pick<PlayerView, 'gameplayVersion' | 'expansion'>): boolean {
  const cap = viewOfferingCap(view);
  const points = view.expansion?.civilization?.player.offeringPoints ?? 0;
  return isUnderOfferingCap(points, cap);
}

export type ViewSpreadTargetStatus = {
  ok: boolean;
  cost: number;
  hostile: boolean;
  reason: string | null;
};

/**
 * Shared view-side mirror of `validateFaithAction` for `SpreadFaith` (used by AI and browser UI).
 * In v30 (1-A), only currently visible cities (`view.cities`) may be targeted; fogged remembered cities
 * return `spread-unseen` without reading stale ownership or applying war surcharges.
 */
export function viewSpreadTargetStatus(
  view: PlayerView,
  target: { id: number; ownerId: number | null; position: Hex },
): ViewSpreadTargetStatus {
  const faith = view.expansion?.faith;
  const civ = view.expansion?.civilization;
  const v30 = isV30(view);
  if (!faith || !civ || (v30 && view.economy.player.eliminated)) {
    return { ok: false, cost: FAITH_RULES.spreadCost, hostile: false, reason: 'faith-unavailable' };
  }
  const mineFaith = faith.faiths.find(item => item.founderId === view.playerId);
  if (!mineFaith) return { ok: false, cost: FAITH_RULES.spreadCost, hostile: false, reason: 'faith-missing' };
  const visibleCity = view.cities.find(city => city.id === target.id);
  if (v30 && !visibleCity) {
    const baseCost = spreadCostForTarget(view, view.playerId, mineFaith.tenets, null);
    return { ok: false, cost: baseCost, hostile: false, reason: 'spread-unseen' };
  }
  const rememberedOwnerEliminated = !visibleCity && target.ownerId !== null
    && Boolean(view.civilizations.find(item => item.id === target.ownerId)?.eliminated);
  const effectiveOwner = v30 ? visibleCity!.ownerId : (rememberedOwnerEliminated ? null : target.ownerId);
  const targetPos = v30 ? visibleCity!.position : target.position;
  const hostile = v30 && isTargetAdverseToSpread(view, view.playerId, effectiveOwner);
  const cost = spreadCostForTarget(view, view.playerId, mineFaith.tenets, effectiveOwner);
  if (effectiveOwner === null || faith.cityFaith[target.id] === view.playerId) {
    return { ok: false, cost, hostile, reason: 'spread-unavailable' };
  }
  const ownInRange = view.economy.cities.filter(own => hexDistance(own.position, targetPos, view.map) <= FAITH_RULES.spreadRange);
  if (!ownInRange.length) return { ok: false, cost, hostile, reason: 'spread-range' };
  if (v30) {
    const hasQualifiedSource = ownInRange.some(own =>
      faith.cityFaith[own.id] === view.playerId
      && faith.ownConvertedAtRound?.[own.id] !== undefined
      && view.round - faith.ownConvertedAtRound[own.id] >= FAITH_V30_TUNING.spreadSourceMinRounds,
    );
    if (!hasQualifiedSource) return { ok: false, cost, hostile, reason: 'spread-source' };
    if ((faith.spreadsThisRound?.[target.id] ?? 0) >= FAITH_V30_TUNING.spreadLimitPerTargetPerRound) {
      return { ok: false, cost, hostile, reason: 'spread-repeat' };
    }
  }
  if (civ.player.offeringPoints < cost) return { ok: false, cost, hostile, reason: 'faith-offering' };
  return { ok: true, cost, hostile, reason: null };
}

export type ViewPurifyStatus =
  | { ok: true; gold: number; readyAtRound?: number }
  | { ok: false; reason: string; wait?: number; readyAtRound?: number };

/** Shared view-side mirror of `validateFaithAction` for `PurifyCity`. */
export function viewPurifyStatus(view: PlayerView, cityId: number): ViewPurifyStatus {
  const faith = view.expansion?.faith;
  if (!isV30(view) || !faith) return { ok: false, reason: 'faith-unavailable' };
  const city = view.economy.cities.find(candidate => candidate.id === cityId);
  if (!city) return { ok: false, reason: 'purify-unavailable' };
  const readyAt = faith.purifyReadyAtRound?.[cityId];
  if (readyAt !== undefined && view.round < readyAt) {
    return { ok: false, reason: 'purify-cooldown', wait: readyAt - view.round, readyAtRound: readyAt };
  }
  const current = faith.cityFaith[cityId];
  const hasForeign = (current !== undefined && current !== view.playerId)
    || (faith.ownCityForeignPressure?.[cityId]?.length ?? 0) > 0;
  if (!hasForeign) return { ok: false, reason: 'purify-unneeded' };
  if (view.economy.player.gold < FAITH_V30_TUNING.purifyGoldCost) return { ok: false, reason: 'purify-gold' };
  return { ok: true, gold: FAITH_V30_TUNING.purifyGoldCost };
}

export const legendTypes = (legend: LegendId) => LEGENDS[legend].types;
/** Ho-Oh: fire/flying Pokémon near a faithful own city heal +3. */
export function faithHealing(state: GameState, unit: { kind: string; speciesId?: string; ownerId: number | null; position: { q: number; r: number } }, content: Content): number {
  const faith = state.expansion?.faith;
  if (!faith || unit.ownerId === null || unit.kind !== 'pokemon') return 0;
  const near = Object.values(state.cities).some(city => city.ownerId === unit.ownerId && faith.cityFaith[city.id] !== undefined
    && faith.faiths[faith.cityFaith[city.id]].legend === 'hooh' && hexDistance(city.position, unit.position, state.map) <= 2);
  if (!near) return 0;
  const species = content.species[unit.speciesId!];
  return LEGENDS.hooh.types.includes(species.typeId) || (species.secondaryTypeId !== undefined && LEGENDS.hooh.types.includes(species.secondaryTypeId)) ? 3 : 0;
}
/** Zealots tenet: +10% active attack within 3 tiles of an own faithful city. */
export function zealotMultiplier(state: Pick<GameState, 'expansion' | 'cities' | 'map'>, ownerId: number | null, position: { q: number; r: number }): number {
  const faith = state.expansion?.faith;
  if (!faith || ownerId === null || !faith.faiths[ownerId]?.tenets.includes('zealots')) return 1000;
  return Object.values(state.cities).some(city => city.ownerId === ownerId && faith.cityFaith[city.id] === ownerId && hexDistance(city.position, position, state.map) <= 3) ? 1100 : 1000;
}
/** Same as zealotMultiplier, from the player's observation (public city faith + own cities). */
export function viewZealotMultiplier(view: { playerId: number; map: MapShape; economy: { cities: { id: number; position: { q: number; r: number } }[] }; expansion?: { faith?: FaithView } }, position: { q: number; r: number }): number {
  const faith = view.expansion?.faith;
  const mine = faith?.faiths.find(item => item.founderId === view.playerId);
  if (!faith || !mine?.tenets.includes('zealots')) return 1000;
  return view.economy.cities.some(city => faith.cityFaith[city.id] === view.playerId && hexDistance(city.position, position, view.map) <= 3) ? 1100 : 1000;
}
