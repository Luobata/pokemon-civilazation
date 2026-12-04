// docs/design/civ-mechanics-v28.md §1-B: roads (v28 only). Traders leave a road on the land tiles they walk; opening a trade route
// paves the shortest land path between the two cities. A step from a road tile (or a city) onto a road tile (or a city) costs half
// the terrain cost, rounded down, at least 1; a level-1 road still pays the river crossing, a level-2 road does not. A civilization's
// roads become level 2 once it reaches its third era. Enemies at war pillage a road in their enemy's territory (+10 gold).
// Roads are map features: you know your own roads, see the others where you have sight and remember them as last seen.
import { eraState } from '../content/eras.ts';
import type { Content } from '../content/units.ts';
import { hexToIndex, indexToHex, neighbors } from './hex.ts';
import type { Hex } from './hex.ts';
import type { GameState, MapUnit, PlayerView } from './model.ts';
import { landRule, routeCosts } from './reach.ts';
import { usesV28 } from './v28.ts';

export type RoadTier = 1 | 2;
export type RoadTile = { ownerId: number; tier: RoadTier };
export type RoadsState = { tiles: Record<number, RoadTile> };
export type RoadView = { tiles: (RoadTile & { tileIndex: number; memory?: true })[] };
/**
 * What the mover knows about the ground beyond the map itself (v28), as flat per-tile arrays (the travel fields read them on every edge):
 * `roads[i]` the road tier the mover knows (city tiles count as level-2 road ends; 0 = none), `storms[i]` 1 under a storm it sees (§1-C).
 */
export type MoveTerrain = { roads: Uint8Array; storms: Uint8Array };
export type RoadEvent = { type: 'RoadPillaged'; playerId: number; ownerId: number; unitId: number; tileIndex: number; position: Hex; gold: number };

export const ROAD_RULES = { pillageGold: 10, upgradeEraIndex: 2, pillageScore: 120 } as const;

export function initializeRoads(state: GameState): void {
  if (usesV28(state) && state.expansion) state.expansion.roads = { tiles: {} };
}

const tierFor = (state: GameState, ownerId: number): RoadTier =>
  (eraState(state.players[ownerId], state.setup.eraProgression)?.index ?? 0) >= ROAD_RULES.upgradeEraIndex ? 2 : 1;

/** Lays `ownerId`'s road on these tiles: land only, never on a city tile (a city is a road end already), an existing road is kept. */
export function layRoad(state: GameState, ownerId: number, tiles: Iterable<number>): void {
  const roads = state.expansion?.roads;
  if (!roads) return;
  const cities = new Set(Object.values(state.cities).map(city => hexToIndex(city.position, state.map)));
  const land = landRule(state.map);
  for (const index of tiles) {
    if (roads.tiles[index] || cities.has(index) || !land(index)) continue;
    roads.tiles[index] = { ownerId, tier: tierFor(state, ownerId) };
  }
}

/** After a successful move: a trader leaves its road on the land tiles it walked (start tile included). */
export function layTraderRoad(state: GameState, unit: MapUnit, path: readonly Hex[]): void {
  if (!state.expansion?.roads || unit.ownerId === null || unit.kind !== 'logistics' || unit.role !== 'trader') return;
  layRoad(state, unit.ownerId, path.map(hex => hexToIndex(hex, state.map)!));
}

/** A new trade route paves the cheapest land path between the two cities (ties broken by tile index). */
export function layRouteRoad(state: GameState, ownerId: number, fromCityId: number, toCityId: number, content: Content): void {
  const from = state.cities[fromCityId], to = state.cities[toCityId];
  if (!state.expansion?.roads || !from || !to) return;
  const start = hexToIndex(from.position, state.map)!, goal = hexToIndex(to.position, state.map)!;
  const land = landRule(state.map), passable = (index: number) => index === goal || land(index);
  const costs = routeCosts(state.map, start, passable, content);
  if (!costs.has(goal)) return;
  // Walk back from the goal along strictly cheaper neighbours (lowest index first): deterministic.
  const path: number[] = [];
  let current = goal;
  while (current !== start) {
    const cost = costs.get(current)!;
    const previous = neighbors(indexToHex(current, state.map), state.map).map(hex => hexToIndex(hex, state.map)!)
      .filter(index => costs.has(index) && costs.get(index)! < cost).sort((a, b) => costs.get(a)! - costs.get(b)! || a - b)[0];
    if (previous === undefined) return;
    path.push(previous);
    current = previous;
  }
  layRoad(state, ownerId, path);
}

/** Round end: a civilization in its third era (or later) has level-2 roads. */
export function resolveRoadsRound(state: GameState): [] {
  const roads = state.expansion?.roads;
  if (!roads) return [];
  for (const road of Object.values(roads.tiles)) if (road.tier === 1 && tierFor(state, road.ownerId) === 2) road.tier = 2;
  return [];
}

/** What the player knows: own roads always, live roads where it has sight, elsewhere the road as it was last seen. */
export function observeRoads(state: GameState, playerId: number, visible: ReadonlySet<number>): RoadView | undefined {
  const roads = state.expansion?.roads;
  if (!roads) return undefined;
  const remembered = state.knowledge[playerId]?.rememberedTiles ?? {};
  const indices = new Set<number>();
  for (const key of Object.keys(roads.tiles)) indices.add(Number(key));
  for (const [key, tile] of Object.entries(remembered)) if (tile.road) indices.add(Number(key));
  const tiles: RoadView['tiles'] = [];
  for (const index of [...indices].sort((a, b) => a - b)) {
    const live = roads.tiles[index];
    if (visible.has(index) || live?.ownerId === playerId) { if (live) tiles.push({ ...live, tileIndex: index }); continue; }
    const memory = remembered[index]?.road;
    if (memory) tiles.push({ ...memory, tileIndex: index, memory: true });
  }
  return { tiles };
}

const lookups = new WeakMap<object, MoveTerrain>();
/** The view's move terrain (built once per view): known roads plus every city it sees or remembers, and the storms it sees. Undefined outside v28. */
export function moveTerrain(view: PlayerView): MoveTerrain | undefined {
  const roads = view.expansion?.roads, disasters = view.expansion?.disasters;
  if (!roads && !disasters) return undefined;
  let lookup = lookups.get(view);
  if (!lookup) {
    const size = view.map.width * view.map.height, tiers = new Uint8Array(size), storms = new Uint8Array(size);
    for (const tile of roads?.tiles ?? []) tiers[tile.tileIndex] = tile.tier;
    for (const city of view.cities) tiers[hexToIndex(city.position, view.map)!] = 2;
    for (const city of Object.values(view.knowledge.lastKnownCities)) tiers[hexToIndex(city.position, view.map)!] = 2;
    for (const storm of disasters?.storms ?? []) for (const index of storm.tiles) storms[index] = 1;
    lookup = { roads: tiers, storms };
    lookups.set(view, lookup);
  }
  return lookup;
}

/** The road tier a step from `from` to `to` runs on: the lower of the two ends, 0 unless both are road (a city counts). */
export const roadStepTier = (terrain: MoveTerrain, from: number, to: number) => Math.min(terrain.roads[from], terrain.roads[to]);
/**
 * The cost of one step whose plain cost is `base` (biome + hill + `river`, the river-crossing part; callers compute `river` only when
 * `tier` > 0) on the mover's known terrain: on a road (`tier` > 0) the terrain part is halved, rounded down, at least 1 — a level-1 road
 * still pays the river crossing on top; entering a storm tile costs 1 more (§1-C), after the road.
 */
export function terrainStepCost(base: number, terrain: MoveTerrain, to: number, tier: number, river: number): number {
  const cost = tier ? Math.max(1, Math.floor((base - river) / 2)) + (tier >= 2 ? 0 : river) : base;
  return terrain.storms[to] ? cost + STORM_MOVE_COST : cost;
}
/** Kept here (not imported from disasters.ts) so the movement module graph stays acyclic; equals DISASTER_RULES.storm.moveCost. */
export const STORM_MOVE_COST = 1;

/** Road on the tile in words for the tile inspector ('' without one). */
export function roadText(road: Pick<RoadTile, 'tier' | 'ownerId'> & { memory?: true }, ownerName: (id: number) => string): string {
  return `道路（${road.tier} 级）· ${ownerName(road.ownerId)}铺设${road.memory ? ' · 记忆' : ''}`;
}
