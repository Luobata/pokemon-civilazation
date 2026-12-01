// Visibility, territory ownership, and unit identity queries (decoupled from the full `observe()` aggregator).
import { leaderEffects } from '../content/leaders.ts';
import { contentFor, unitDefinition } from '../content/units.ts';
import type { Content, UnitIdentity } from '../content/units.ts';
import { workRadius } from './city-query.ts';
import { hexDistance, hexToIndex } from './hex.ts';
import type { Hex } from './hex.ts';
import { isMapUnit } from './model.ts';
import type { GameState, KnowledgeState } from './model.ts';
import { playerPolicyEffects } from './policies.ts';
import { leaderVisionBonus } from './state-queries.ts';
import { featureVision, isHill, isPeak } from './terrain.ts';
import type { FeatureMap } from './terrain.ts';
import { worldVisionSources } from './world-model.ts';

export function unitIdentity(unit: UnitIdentity): UnitIdentity {
  return unit.kind === 'pokemon' ? { kind: 'pokemon', speciesId: unit.speciesId, ...(unit.uniqueLeader ? { uniqueLeader: unit.uniqueLeader } : {}) }
    : { kind: 'logistics', role: unit.role };
}

export function emptyKnowledge(): KnowledgeState {
  return { exploredTileIds: [], rememberedTiles: {}, lastKnownUnits: {}, lastKnownCities: {} };
}

/**
 * Sight radius of a unit standing on tile `index`: its species / role vision, +1 on a mountain, + the tile's feature bonus (hills).
 * Reads only the unit and that tile, so the client computes the same ring from a PlayerView (an own unit's tile is always seen; a
 * destination it may move to is explored) without any hidden information.
 */
export function unitVisionRadius(map: FeatureMap, unit: UnitIdentity, index: number, content: Content): number {
  return unitDefinition(unit, content).vision + (map.tiles[index] === 'mountain' ? 1 : 0) + featureVision(map, index);
}

/** Sight blockers under a rule: `wall` blocks every line through it (peaks, volcanoes); `forest` blocks unless the viewer is high. */
type Blocker = 'none' | 'forest' | 'wall';
function blockerAt(map: FeatureMap, index: number, rule: 'peaks' | 'forest'): Blocker {
  const biome = map.tiles[index];
  if (biome === 'volcano' || isPeak(map, index)) return 'wall';
  return rule === 'forest' && biome === 'forest' ? 'forest' : 'none';
}
/** A viewer standing high (a mountain tile or a hill) sees over forests (fullscreen-map.md phase 5); peaks and volcanoes still block. */
export function standsHigh(map: FeatureMap, index: number): boolean {
  return map.tiles[index] === 'mountain' || isHill(map, index);
}
const sightCache = new WeakMap<readonly unknown[], { features: unknown; lines: Map<string, readonly number[]> }>();
const EPSILON: readonly (readonly [number, number, number])[] = [[1e-6, 2e-6, -3e-6], [-1e-6, -2e-6, 3e-6]];
/**
 * Tiles seen from `centre` within `radius` under a blocking rule (docs/design/fullscreen-map.md phase 5). A tile is seen when a hex
 * line from the centre to it crosses no blocking tile in between (the target itself is always seen: a peak or a forest edge is
 * visible, what lies behind it is not); lines are traced twice with opposite tiny nudges and either clear line counts, so equal
 * viewers see each other symmetrically and a line along a tile edge is not blocked by the tile it grazes. Adjacent tiles are always
 * seen. Blockers are read from `map` itself, so on a PlayerView's map an unexplored tile never blocks (an optimistic prediction that
 * reads nothing hidden). Results are cached per map (biomes and features do not change during a game). Ascending indexes.
 */
export function sightFrom(map: FeatureMap, centre: Hex, radius: number, rule: 'peaks' | 'forest'): readonly number[] {
  const origin = hexToIndex(centre, map);
  if (origin === null) return [];
  let cache = sightCache.get(map.tiles);
  if (!cache || cache.features !== map.features) sightCache.set(map.tiles, cache = { features: map.features, lines: new Map() });
  const high = rule === 'forest' && standsHigh(map, origin), key = `${rule}|${origin}|${radius}|${high ? 1 : 0}`;
  const cached = cache.lines.get(key);
  if (cached) return cached;
  const blocked = (index: number | null) => {
    if (index === null) return false;
    const kind = blockerAt(map, index, rule);
    return kind === 'wall' || (kind === 'forest' && !high);
  };
  const seen = new Set<number>();
  for (let dq = -radius; dq <= radius; dq++) for (let dr = Math.max(-radius, -dq - radius); dr <= Math.min(radius, -dq + radius); dr++) {
    const target = hexToIndex({ q: centre.q + dq, r: centre.r + dr }, map);
    if (target === null) continue;
    const distance = Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr));
    if (distance <= 1) { seen.add(target); continue; }
    const clear = EPSILON.some(([eq, er, es]) => {
      for (let step = 1; step < distance; step++) {
        const t = step / distance, q = (dq + eq) * t + eq * (1 - t), r = (dr + er) * t + er * (1 - t), s = (-dq - dr + es) * t + es * (1 - t);
        let rq = Math.round(q), rr = Math.round(r);
        const rs = Math.round(s), xq = Math.abs(rq - q), xr = Math.abs(rr - r), xs = Math.abs(rs - s);
        if (xq > xr && xq > xs) rq = -rr - rs; else if (xr > xs) rr = -rq - rs;
        if (blocked(hexToIndex({ q: centre.q + rq, r: centre.r + rr }, map))) return false;
      }
      return true;
    });
    if (clear) seen.add(target);
  }
  const result = [...seen].sort((a, b) => a - b);
  cache.lines.set(key, result);
  return result;
}

export function visibleTiles(state: GameState, playerId: number, content: Content = contentFor(state.setup)): Set<number> {
  const map = state.map, width = map.width, height = map.height, wrap = Boolean(map.wrap);
  const sources: { position: { q: number; r: number }; radius: number }[] = [];
  const cityBonus = 2 + leaderEffects(state.players[playerId].leaderId).cityVision + playerPolicyEffects(state, playerId).visionBonus;
  for (const city of Object.values(state.cities)) {
    if (city.ownerId === playerId) sources.push({ position: city.position, radius: cityBonus + leaderVisionBonus(state, playerId, city.id) });
  }
  const worldSources = worldVisionSources(state, playerId);
  for (let i = 0; i < worldSources.length; i++) sources.push(worldSources[i]);
  const sanctuaries = state.expansion?.civilization?.sanctuaries;
  if (sanctuaries) {
    for (let i = 0; i < sanctuaries.length; i++) if (sanctuaries[i].ownerId === playerId) sources.push({ position: sanctuaries[i].position, radius: 2 });
  }
  for (const unit of Object.values(state.units)) {
    if (!isMapUnit(unit) || unit.ownerId !== playerId) continue;
    const index = hexToIndex(unit.position, map)!;
    sources.push({ position: unit.position, radius: unitVisionRadius(map, unit, index, content) });
  }
  const visible = new Set<number>();
  const rule = state.setup.visionOcclusion;
  if (rule === 'peaks' || rule === 'forest') {
    // Phase 5 per-game rule: every source (cities, world sources, sanctuaries, units) sees along unblocked lines only.
    for (let s = 0; s < sources.length; s++) for (const index of sightFrom(map, sources[s].position, sources[s].radius, rule)) visible.add(index);
    return new Set([...visible].sort((a, b) => a - b));
  }
  for (let s = 0; s < sources.length; s++) {
    const { position, radius } = sources[s];
    if (width > radius * 2) {
      const rMin = Math.max(0, position.r - radius), rMax = Math.min(height - 1, position.r + radius);
      for (let r = rMin; r <= rMax; r++) {
        const dr = r - position.r;
        const dqMin = Math.max(-radius, -dr - radius), dqMax = Math.min(radius, -dr + radius);
        const halfRow = Math.floor(r / 2), rowBase = r * width;
        for (let dq = dqMin; dq <= dqMax; dq++) {
          let col = position.q + dq + halfRow;
          if (wrap) col = ((col % width) + width) % width;
          else if (col < 0 || col >= width) continue;
          visible.add(rowBase + col);
        }
      }
    } else {
      for (let r = position.r - radius; r <= position.r + radius; r++) {
        for (let q = position.q - radius; q <= position.q + radius; q++) {
          if (hexDistance(position, { q, r }, map) > radius) continue;
          const index = hexToIndex({ q, r }, map);
          if (index !== null) visible.add(index);
        }
      }
    }
  }
  return new Set([...visible].sort((a, b) => a - b));
}

// D39: territory is the union of civilization city radii, not exclusive worked-tile ownership.
export function territoryOwners(state: GameState): number[][] {
  const map = state.map, width = map.width, height = map.height, wrap = Boolean(map.wrap);
  const len = map.tiles.length;
  const owners: number[][] = new Array(len);
  for (let i = 0; i < len; i++) owners[i] = [];
  for (const city of Object.values(state.cities)) {
    if (city.ownerId === null) continue;
    const ownerId = city.ownerId, radius = workRadius(city), pos = city.position;
    if (width > radius * 2) {
      const rMin = Math.max(0, pos.r - radius), rMax = Math.min(height - 1, pos.r + radius);
      for (let r = rMin; r <= rMax; r++) {
        const dr = r - pos.r;
        const dqMin = Math.max(-radius, -dr - radius), dqMax = Math.min(radius, -dr + radius);
        const halfRow = Math.floor(r / 2), rowBase = r * width;
        for (let dq = dqMin; dq <= dqMax; dq++) {
          let col = pos.q + dq + halfRow;
          if (wrap) col = ((col % width) + width) % width;
          else if (col < 0 || col >= width) continue;
          const list = owners[rowBase + col];
          if (!list.includes(ownerId)) list.push(ownerId);
        }
      }
    } else {
      for (let q = pos.q - radius; q <= pos.q + radius; q++) for (let r = pos.r - radius; r <= pos.r + radius; r++) {
        if (hexDistance(pos, { q, r }, map) > radius) continue;
        const index = hexToIndex({ q, r }, map);
        if (index !== null && !owners[index].includes(ownerId)) owners[index].push(ownerId);
      }
    }
  }
  for (let i = 0; i < len; i++) if (owners[i].length > 1) owners[i].sort((a, b) => a - b);
  return owners;
}
