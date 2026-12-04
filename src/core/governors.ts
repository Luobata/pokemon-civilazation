// docs/design/civ-mechanics-v28.md §1-D: gym leaders as city governors (v28 only). Appointment points come from a start point, adopted
// charters and eras; recruiting (the first posting) and each upgrade cost a point. A governor takes effect once it arrives (2 rounds new,
// 1 + distance/6 when moved), one per city; a lost city sends its governor back to the pool. An arrived governor is public on cities a
// player sees (the combat preview needs its defence term); the points and the pool are private.
import { eraState } from '../content/eras.ts';
import type { Yield } from '../content/economy.ts';
import { GOVERNORS, GOVERNOR_IDS, GOVERNOR_RULES, promoteCost } from '../content/governors.ts';
import type { GovernorEffect, GovernorId } from '../content/governors.ts';
import { hexDistance, hexToIndex } from './hex.ts';
import type { CityState, Command, EventPayload, GameState, PlayerView } from './model.ts';
import { strengthFromPermille } from './strength.ts';
import type { StrengthFactor } from './strength.ts';
import { usesV28 } from './v28.ts';

export type GovernorLevel = 0 | 1 | 2 | 3;
export type Appointment = { level: GovernorLevel; cityId: number | null; arrivalRound: number };
export type GovernorLedger = { earned: number; spent: number; governors: Partial<Record<GovernorId, Appointment>> };
export type GovernorsState = { players: Record<number, GovernorLedger> };
export type SeatedGovernor = { governorId: GovernorId; ownerId: number; level: GovernorLevel };
export type GovernorView = { points: number; earned: number; governors: Partial<Record<GovernorId, Appointment & { arrived: boolean }>>; cities: Record<number, SeatedGovernor> };
export type GovernorAction = { type: 'AppointGovernor'; governorId: GovernorId; cityId: number } | { type: 'PromoteGovernor'; governorId: GovernorId };
export type GovernorEvent =
  | { type: 'GovernorPointsEarned'; playerId: number; points: number }
  | { type: 'GovernorAppointed'; playerId: number; governorId: GovernorId; cityId: number; arrivalRound: number }
  | { type: 'GovernorPromoted'; playerId: number; governorId: GovernorId; level: GovernorLevel }
  | { type: 'GovernorRecalled'; playerId: number; governorId: GovernorId; cityId: number };

export const isGovernorAction = (action: Command['action']): action is GovernorAction => action.type === 'AppointGovernor' || action.type === 'PromoteGovernor';

/** Points earned so far: the start point, adopted charters and eras entered after the first. */
export function earnedPoints(state: GameState, playerId: number): number {
  const player = state.players[playerId];
  return GOVERNOR_RULES.startPoints + (state.expansion?.policies?.[playerId]?.adopted.length ?? 0) + (eraState(player, state.setup.eraProgression)?.index ?? 0);
}
export function initializeGovernors(state: GameState): void {
  if (!usesV28(state) || !state.expansion) return;
  state.expansion.governors = { players: Object.fromEntries(state.turnOrder.map(id => [id, { earned: earnedPoints(state, id), spent: 0, governors: {} }])) };
}
const ledgerOf = (state: GameState, playerId: number) => state.expansion?.governors?.players[playerId];
export const pointsLeft = (ledger: Pick<GovernorLedger, 'earned' | 'spent'>) => ledger.earned - ledger.spent;
/** Rounds a governor needs to reach `cityId` (from its current city, or new). */
export function arrivalDelay(state: Pick<GameState, 'cities' | 'map'>, appointment: Appointment | undefined, cityId: number): number {
  const from = appointment?.cityId === null || appointment?.cityId === undefined ? undefined : state.cities[appointment.cityId], to = state.cities[cityId];
  if (!appointment || !from || !to) return GOVERNOR_RULES.newArrival;
  return GOVERNOR_RULES.moveBase + Math.ceil(hexDistance(from.position, to.position, state.map) / GOVERNOR_RULES.travelTiles);
}

export function validateGovernorAction(state: GameState, actorId: number, action: GovernorAction): string | null {
  const ledger = ledgerOf(state, actorId);
  if (!usesV28(state) || !ledger || !GOVERNOR_IDS.includes(action.governorId)) return 'governor-unavailable';
  const appointment = ledger.governors[action.governorId];
  if (action.type === 'PromoteGovernor') {
    if (!appointment || appointment.level >= GOVERNOR_RULES.maxLevel) return 'governor-unavailable';
    return pointsLeft(ledger) >= promoteCost(appointment.level) ? null : 'no-governor-points';
  }
  const city = state.cities[action.cityId];
  if (!city || city.ownerId !== actorId) return 'city-unavailable';
  if (appointment?.cityId === action.cityId) return 'same-city';
  if (GOVERNOR_IDS.some(id => id !== action.governorId && ledger.governors[id]?.cityId === action.cityId)) return 'city-has-governor';
  if (!appointment && pointsLeft(ledger) < GOVERNOR_RULES.recruitCost) return 'no-governor-points';
  return null;
}
export function applyGovernorAction(state: GameState, actorId: number, action: GovernorAction): EventPayload[] {
  const ledger = ledgerOf(state, actorId)!;
  const appointment = ledger.governors[action.governorId];
  if (action.type === 'PromoteGovernor') {
    ledger.spent += promoteCost(appointment!.level);
    appointment!.level = (appointment!.level + 1) as GovernorLevel;
    return [{ type: 'GovernorPromoted', playerId: actorId, governorId: action.governorId, level: appointment!.level }];
  }
  const arrivalRound = state.round + arrivalDelay(state, appointment, action.cityId);
  if (!appointment) ledger.spent += GOVERNOR_RULES.recruitCost;
  ledger.governors[action.governorId] = { level: appointment?.level ?? 0, cityId: action.cityId, arrivalRound };
  return [{ type: 'GovernorAppointed', playerId: actorId, governorId: action.governorId, cityId: action.cityId, arrivalRound }];
}

/** The governor seated (arrived) in this city, from the authoritative state. */
export function seatedGovernor(state: Pick<GameState, 'expansion' | 'round'>, city: Pick<CityState, 'id' | 'ownerId'>): SeatedGovernor | null {
  if (city.ownerId === null) return null;
  const ledger = state.expansion?.governors?.players[city.ownerId];
  if (!ledger) return null;
  for (const governorId of GOVERNOR_IDS) {
    const appointment = ledger.governors[governorId];
    if (appointment?.cityId === city.id && state.round >= appointment.arrivalRound) return { governorId, ownerId: city.ownerId, level: appointment.level };
  }
  return null;
}
/** Active effects of a seated governor: its base effect plus every upgrade up to its level. */
export const governorEffects = (seated: SeatedGovernor | null): GovernorEffect[] => seated ? GOVERNORS[seated.governorId].levels.slice(0, seated.level + 1) : [];

/** cityYield's last step (v28): flat yields and route gold, then the percent bonuses. Mutates and returns `result`. */
export function applyGovernorYield(state: GameState, city: CityState, result: Yield): Yield {
  const effects = governorEffects(seatedGovernor(state, city));
  if (!effects.length) return result;
  const routes = (state.expansion?.cityNetwork?.routes ?? []).filter(route => route.ownerId === city.ownerId && (route.fromCityId === city.id || route.toCityId === city.id)).length;
  for (const effect of effects) {
    for (const [key, value] of Object.entries(effect.yield ?? {}) as [keyof Yield, number][]) result[key] += value;
    if (effect.routeGold) result.gold += effect.routeGold * routes;
  }
  for (const effect of effects) for (const [key, value] of Object.entries(effect.percent ?? {}) as [keyof Yield, number][]) result[key] += Math.floor(result[key] * value / 100);
  return result;
}
/** Bond pressure from a seated governor (0 without one). */
export function governorBond(state: GameState, city: CityState): number {
  const effects = governorEffects(seatedGovernor(state, city));
  return effects.length ? GOVERNOR_RULES.seatedBond + effects.reduce((sum, effect) => sum + (effect.bond ?? 0), 0) : 0;
}
const defensePermille = (effects: readonly GovernorEffect[]) => Math.min(1000, ...effects.map(effect => effect.defensePermille ?? 1000));
/** The defended city's strength term (authority from the state, preview from the attacker's view of the city). Empty outside v28. */
export function governorDefenseFactors(source: GameState | PlayerView, cityId: number): StrengthFactor[] {
  if (!usesV28(source)) return [];
  const seated = 'turnOrder' in source ? (source.cities[cityId] ? seatedGovernor(source, source.cities[cityId]) : null) : source.expansion?.governors?.cities[cityId] ?? null;
  const permille = defensePermille(governorEffects(seated));
  return permille < 1000 ? [{ side: 'defense', label: '馆主坐镇', value: -strengthFromPermille(permille) }] : [];
}

/** Round end: new points, recall governors of lost cities, the satisfaction effect. */
export function resolveGovernorRound(state: GameState): EventPayload[] {
  const governors = state.expansion?.governors;
  if (!governors) return [];
  const events: EventPayload[] = [];
  for (const playerId of [...state.turnOrder].sort((a, b) => a - b)) {
    const ledger = governors.players[playerId];
    if (!ledger || state.players[playerId].eliminated) continue;
    const earned = Math.max(ledger.earned, earnedPoints(state, playerId));
    if (earned > ledger.earned) { ledger.earned = earned; events.push({ type: 'GovernorPointsEarned', playerId, points: pointsLeft(ledger) }); }
    for (const governorId of GOVERNOR_IDS) {
      const appointment = ledger.governors[governorId];
      if (!appointment || appointment.cityId === null) continue;
      const city = state.cities[appointment.cityId];
      if (!city || city.ownerId !== playerId) {
        events.push({ type: 'GovernorRecalled', playerId, governorId, cityId: appointment.cityId });
        appointment.cityId = null; appointment.arrivalRound = state.round;
        continue;
      }
      const satisfaction = governorEffects(seatedGovernor(state, city)).reduce((sum, effect) => sum + (effect.satisfaction ?? 0), 0);
      const world = state.expansion!.world.players[playerId];
      if (satisfaction && world) world.satisfaction = Math.min(100, world.satisfaction + satisfaction);
    }
  }
  return events;
}

/** The player's own points and governors, and the seated governors of every city it sees (its own included). */
export function observeGovernors(state: GameState, playerId: number, visible: ReadonlySet<number>): GovernorView | undefined {
  const governors = state.expansion?.governors;
  if (!governors) return undefined;
  const ledger = governors.players[playerId] ?? { earned: 0, spent: 0, governors: {} };
  const cities: Record<number, SeatedGovernor> = {};
  for (const city of Object.values(state.cities).sort((a, b) => a.id - b.id)) {
    if (city.ownerId !== playerId && !visible.has(hexToIndex(city.position, state.map)!)) continue;
    const seated = seatedGovernor(state, city);
    if (seated) cities[city.id] = seated;
  }
  return { points: pointsLeft(ledger), earned: ledger.earned, cities,
    governors: Object.fromEntries(Object.entries(ledger.governors).map(([id, appointment]) => [id, { ...appointment!, arrived: appointment!.cityId !== null && state.round >= appointment!.arrivalRound }])) };
}
