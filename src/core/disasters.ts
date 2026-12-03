// docs/design/civ-mechanics-v28.md §1-C: natural disasters (v28 only, frequency is a new-game option). Each round end the game's own
// RNG may announce one disaster for the next round end: a volcano eruption (the volcano and its ring), a river flood (river tiles
// within 2) or a blizzard / sandstorm (snow / desert within 2, for 3 rounds). Eruptions and floods damage improvements and hurt units
// (never below 1 HP), then leave fertile soil (+1 food, at most +2 per tile); storms raise the move cost and hurt units each round.
import type { Yield } from '../content/economy.ts';
import { hexDistance, hexToIndex, indexToHex } from './hex.ts';
import type { Hex } from './hex.ts';
import { workRadius } from './city-query.ts';
import { isMapUnit } from './model.ts';
import type { DisasterFrequency, EventPayload, GameState, PlayerView } from './model.ts';
import { randomBelow } from './rng.ts';
import { isLandmarkTile, isPeak, isPolarIce, isRiver } from './terrain.ts';
import { usesV28 } from './v28.ts';

export type DisasterKind = 'eruption' | 'flood' | 'blizzard' | 'sandstorm';
export type StormKind = 'blizzard' | 'sandstorm';
export type PendingDisaster = { id: number; kind: DisasterKind; center: number; tiles: number[]; strikeRound: number };
export type Storm = { id: number; kind: StormKind; center: number; tiles: number[]; untilRound: number };
export type FertileSoil = { food: number; source: 'ash' | 'silt' };
export type DisastersState = { frequency: DisasterFrequency; nextId: number; pending: PendingDisaster[]; storms: Storm[]; soil: Record<number, FertileSoil>; struck: number };
export type DisasterView = { frequency: DisasterFrequency; pending: PendingDisaster[]; storms: Storm[]; soil: Record<number, FertileSoil> };
export type DisasterEvent =
  | { type: 'DisasterWarned'; id: number; kind: DisasterKind; center: Hex; tiles: number[]; strikeRound: number }
  | { type: 'DisasterStruck'; id: number; kind: DisasterKind; center: Hex; tiles: number[]; damagedImprovements: number; hurtUnitIds: number[] };

export const DISASTER_RULES = {
  /** One draw per round: a disaster is announced with probability 1 / n. */
  chance: { low: 12, medium: 6 } as Record<Exclude<DisasterFrequency, 'off'>, number>,
  eruption: { radius: 1, damage: 10 }, flood: { radius: 2, damage: 6 }, storm: { radius: 2, damage: 5, rounds: 3, minTiles: 3, moveCost: 1 },
  soilFood: 1, soilCap: 2,
} as const;
export const DISASTER_NAMES: Record<DisasterKind, string> = { eruption: '火山喷发', flood: '河流泛滥', blizzard: '暴风雪', sandstorm: '沙暴' };
export const SOIL_NAMES: Record<FertileSoil['source'], string> = { ash: '火山灰沃土', silt: '河泥沃土' };

/** What the disaster does, in words (tile inspector, handbook). */
export function disasterEffectText(kind: DisasterKind): string {
  if (kind === 'eruption') return `火山和周围 ${DISASTER_RULES.eruption.radius} 格：改良损坏，单位受 ${DISASTER_RULES.eruption.damage} 点伤害（最低剩 1），之后留下火山灰沃土（食物 +${DISASTER_RULES.soilFood}）。`;
  if (kind === 'flood') return `${DISASTER_RULES.flood.radius} 格内的河流格：改良损坏，单位受 ${DISASTER_RULES.flood.damage} 点伤害（最低剩 1），之后留下河泥沃土（食物 +${DISASTER_RULES.soilFood}）。`;
  return `${DISASTER_RULES.storm.radius} 格内的${kind === 'blizzard' ? '雪地' : '沙漠'}起${DISASTER_NAMES[kind]}，持续 ${DISASTER_RULES.storm.rounds} 轮：移动消耗 +${DISASTER_RULES.storm.moveCost}，每轮结束单位受 ${DISASTER_RULES.storm.damage} 点伤害（最低剩 1）。`;
}
export const disasterFrequency = (setup: GameState['setup']): DisasterFrequency => setup.gameplayVersion === 28 ? setup.disasters ?? 'low' : 'off';

export function initializeDisasters(state: GameState): void {
  if (usesV28(state) && state.expansion) state.expansion.disasters = { frequency: disasterFrequency(state.setup), nextId: 1, pending: [], storms: [], soil: {}, struck: 0 };
}

const land = (state: GameState, index: number) => {
  const biome = state.map.tiles[index];
  return biome !== null && biome !== undefined && biome !== 'ocean' && !isLandmarkTile(state.map, index) && !isPolarIce(state.map, index);
};
const within = (state: GameState, center: number, radius: number, keep: (index: number) => boolean) => {
  const origin = indexToHex(center, state.map);
  return state.map.tiles.flatMap((_, index) => hexDistance(origin, indexToHex(index, state.map), state.map) <= radius && keep(index) ? [index] : []);
};
/** The area a disaster of `kind` centred on `center` covers (empty when it cannot happen there). */
export function disasterArea(state: GameState, kind: DisasterKind, center: number): number[] {
  const biome = state.map.tiles[center];
  if (kind === 'eruption') return biome === 'volcano' ? within(state, center, DISASTER_RULES.eruption.radius, index => land(state, index)) : [];
  if (kind === 'flood') return state.map.features && isRiver(state.map, center) && land(state, center)
    ? within(state, center, DISASTER_RULES.flood.radius, index => isRiver(state.map, index) && land(state, index)) : [];
  const wanted = kind === 'blizzard' ? 'snow' : 'desert';
  if (biome !== wanted || !land(state, center)) return [];
  const tiles = within(state, center, DISASTER_RULES.storm.radius, index => state.map.tiles[index] === wanted && land(state, index) && !isPeak(state.map, index));
  return tiles.length >= DISASTER_RULES.storm.minTiles ? tiles : [];
}
const KINDS: readonly DisasterKind[] = ['eruption', 'flood', 'blizzard', 'sandstorm'];
function candidates(state: GameState, kind: DisasterKind): number[] {
  return state.map.tiles.flatMap((_, index) => disasterArea(state, kind, index).length ? [index] : []);
}
const candidateCache = new WeakMap<object, Record<DisasterKind, number[]>>();
/** Candidate centres per kind depend only on the (immutable) map: computed once per map. */
function candidatesFor(state: GameState): Record<DisasterKind, number[]> {
  let cached = candidateCache.get(state.map);
  if (!cached) { cached = Object.fromEntries(KINDS.map(kind => [kind, candidates(state, kind)])) as Record<DisasterKind, number[]>; candidateCache.set(state.map, cached); }
  return cached;
}

function hurt(state: GameState, tiles: ReadonlySet<number>, damage: number): number[] {
  const hurtIds: number[] = [];
  for (const unit of Object.values(state.units).filter(isMapUnit).sort((a, b) => a.id - b.id)) {
    const index = hexToIndex(unit.position, state.map);
    if (index === null || !tiles.has(index) || unit.hp <= 1) continue;
    unit.hp = Math.max(1, unit.hp - damage);
    hurtIds.push(unit.id);
  }
  return hurtIds;
}

/** Round end: storms hurt and expire, announced disasters strike, then maybe a new one is announced for the next round end. */
export function resolveDisasterRound(state: GameState): EventPayload[] {
  const ledger = state.expansion?.disasters;
  if (!ledger) return [];
  const events: EventPayload[] = [];
  for (const storm of ledger.storms) hurt(state, new Set(storm.tiles), DISASTER_RULES.storm.damage);
  ledger.storms = ledger.storms.filter(storm => storm.untilRound > state.round);
  for (const disaster of ledger.pending.filter(item => item.strikeRound <= state.round)) {
    const tiles = new Set(disaster.tiles);
    let damagedImprovements = 0, hurtUnitIds: number[] = [];
    if (disaster.kind === 'eruption' || disaster.kind === 'flood') {
      const improvements = state.expansion!.improvements?.tiles ?? {};
      for (const index of disaster.tiles) {
        const improvement = improvements[index];
        if (improvement && !improvement.damaged) { improvement.damaged = true; improvement.damagedAtRound = state.round; damagedImprovements++; }
        const source = disaster.kind === 'eruption' ? 'ash' : 'silt', soil = ledger.soil[index];
        ledger.soil[index] = { food: Math.min(DISASTER_RULES.soilCap, (soil?.food ?? 0) + DISASTER_RULES.soilFood), source: soil?.source ?? source };
      }
      hurtUnitIds = hurt(state, tiles, disaster.kind === 'eruption' ? DISASTER_RULES.eruption.damage : DISASTER_RULES.flood.damage);
    } else ledger.storms.push({ id: disaster.id, kind: disaster.kind, center: disaster.center, tiles: [...disaster.tiles], untilRound: state.round + DISASTER_RULES.storm.rounds });
    ledger.struck++;
    events.push({ type: 'DisasterStruck', id: disaster.id, kind: disaster.kind, center: indexToHex(disaster.center, state.map), tiles: [...disaster.tiles], damagedImprovements, hurtUnitIds });
  }
  ledger.pending = ledger.pending.filter(item => item.strikeRound > state.round);
  if (ledger.frequency === 'off' || ledger.pending.length) return events;
  const pool = candidatesFor(state), kinds = KINDS.filter(kind => pool[kind].length);
  if (!kinds.length || randomBelow(state.rng, DISASTER_RULES.chance[ledger.frequency]) !== 0) return events;
  const kind = kinds[randomBelow(state.rng, kinds.length)], centers = pool[kind], center = centers[randomBelow(state.rng, centers.length)];
  const disaster: PendingDisaster = { id: ledger.nextId++, kind, center, tiles: disasterArea(state, kind, center), strikeRound: state.round + 1 };
  ledger.pending.push(disaster);
  events.push({ type: 'DisasterWarned', id: disaster.id, kind, center: indexToHex(center, state.map), tiles: [...disaster.tiles], strikeRound: disaster.strikeRound });
  return events;
}

/** Tiles the player has a claim on: inside the work radius of one of its cities. */
function ownLand(state: GameState, playerId: number): (index: number) => boolean {
  const own = Object.values(state.cities).filter(city => city.ownerId === playerId);
  return index => own.some(city => hexDistance(city.position, indexToHex(index, state.map), state.map) <= workRadius(city));
}
/** A disaster or storm reaches the player when it sees one of its tiles or it touches its land. */
export function disasterReaches(state: GameState, playerId: number, visible: ReadonlySet<number>, tiles: readonly number[]): boolean {
  const owns = ownLand(state, playerId);
  return tiles.some(index => visible.has(index) || owns(index));
}
/** What the player knows: announced disasters and storms it sees or that touch its land (storm tiles in sight only), soil of explored tiles. */
export function observeDisasters(state: GameState, playerId: number, visible: ReadonlySet<number>): DisasterView | undefined {
  const ledger = state.expansion?.disasters;
  if (!ledger) return undefined;
  const explored = new Set(state.knowledge[playerId]?.exploredTileIds ?? []);
  return {
    frequency: ledger.frequency,
    pending: ledger.pending.filter(item => disasterReaches(state, playerId, visible, item.tiles)).map(item => ({ ...item, tiles: [...item.tiles] })),
    storms: ledger.storms.map(storm => ({ ...storm, tiles: storm.tiles.filter(index => visible.has(index)) })).filter(storm => storm.tiles.length),
    soil: Object.fromEntries(Object.entries(ledger.soil).filter(([index]) => explored.has(Number(index))).map(([index, soil]) => [index, { ...soil }])),
  };
}
/** The visible-event rule: disaster events reach the players they reach in the view. */
export function disasterEventReaches(state: GameState, playerId: number, visible: ReadonlySet<number>, payload: DisasterEvent): boolean {
  return disasterReaches(state, playerId, visible, payload.tiles);
}

/** v28: fertile soil's food on a tile (authority). */
export function soilYield(state: Pick<GameState, 'expansion'>, index: number): number { return state.expansion?.disasters?.soil[index]?.food ?? 0; }
/** v28: the same from a player's view (the client's tile yields). */
export function viewSoilYield(view: PlayerView, index: number): number { return view.expansion?.disasters?.soil[index]?.food ?? 0; }
export const addSoil = (result: Yield, food: number): Yield => { if (food) result.food += food; return result; };

/** Tiles in the view under a storm (the move cost +1 there). */
export function viewStormTiles(view: PlayerView): number[] { return (view.expansion?.disasters?.storms ?? []).flatMap(storm => storm.tiles); }
/** Tiles in the view under an announced disaster (AI evacuates them). */
export function viewDangerTiles(view: PlayerView): Set<number> {
  const ledger = view.expansion?.disasters;
  return new Set([...(ledger?.pending ?? []).flatMap(item => item.tiles), ...(ledger?.storms ?? []).flatMap(storm => storm.tiles)]);
}
