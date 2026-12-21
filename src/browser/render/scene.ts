// Scene building: decides WHAT the map shows, from the PlayerView and UI state only.
// Pure (no DOM, no canvas), so fog and selection rules can be unit-tested in Node.
// Positions are tile indices plus world coordinates; the camera is applied by the renderer.
import { eraState, isV30 } from '../../content/eras.ts';
import type { DoctrinePhase } from '../../content/eras.ts';
import { GOVERNOR_IDS, GOVERNORS } from '../../content/governors.ts';
import type { DisasterKind, StormKind } from '../../core/disasters.ts';
import { moveTerrain } from '../../core/roads.ts';
import { isExhausted } from '../../core/wild-encounters.ts';
import { legendSprite } from '../legend-panel.ts';
import { pendingPromotions } from '../../core/promotions.ts';
import { LEGENDS } from '../../content/faith-legends.ts';
import type { LegendId } from '../../content/faith-legends.ts';
import { ERA_ABILITY_RULES, WEATHERS } from '../../content/era-abilities.ts';
import { IMPROVEMENTS } from '../../content/improvements.ts';
import type { ImprovementId } from '../../content/improvements.ts';
import { DISTRICTS } from '../../content/districts.ts';
import type { DistrictId } from '../../content/districts.ts';
import type { BuildingId, Yield } from '../../content/economy.ts';
import type { BiomeId } from '../../content/rules.ts';
import type { SpeciesId } from '../../content/species.ts';
import type { UnitIdentity } from '../../content/units.ts';
import { contentForView } from '../../content/units.ts';
import type { DistrictSite } from '../../core/districts.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../core/hex.ts';
import type { Hex } from '../../core/hex.ts';
import type { PlayerView, UnitStance } from '../../core/model.ts';
import { maxCityHp, workRadius } from '../../core/city.ts';
import { maxUnitHp } from '../../core/unit.ts';
import { hexToWorld, mapTilt } from '../camera.ts';
import type { Point } from '../camera.ts';
import { cityBannerName } from '../city-names.ts';
import { tileYieldReader } from '../tile-yields.ts';
import type { SceneTerrain } from './terrain-features.ts';
import { ESSENCES } from '../../content/essences.ts';
import { RIVAL_COUNTERS } from '../../content/rivals.ts';
import { viewRivalSighting } from '../../core/rivals.ts';
import { rivalTrail } from '../rival-tracker.ts';
import { discTiles, rememberedCities, rememberedUnits, sightRadius, sightTiles } from '../fog-memory.ts';
import { buildLens } from './lens.ts';
import type { LensId, SceneLens } from './lens.ts';

export type DebugOverlay = 'none' | 'tiles' | 'vision' | 'wild' | 'ai';
/**
 * Optional presentation layers; they never add information beyond the PlayerView. `yields` is the 地块产出 toggle (Y), off by
 * default on the 绘卷 map since docs/design/art-gameplay-next.md phase 1; `lens` an information lens (render/lens.ts).
 */
export type MapLayers = { yields: boolean; lens?: LensId | null };
export const DEFAULT_MAP_LAYERS: MapLayers = { yields: true };
export type ActionMode = 'move' | 'attack' | 'capture' | null;

/** Everything the map needs to know about the current game and UI state (camera excluded). */
export type MapRenderInput = {
  view: PlayerView;
  selected?: number | null;
  selectedCity?: number | null;
  reachable?: readonly number[];
  cursorIndex?: number | null;
  actionMode?: ActionMode;
  actionTargets?: readonly number[];
  pendingTargetIndex?: number | null;
  /** Tile opened in the inspector (click on terrain, a foreign unit or city, a resource...). */
  inspectedTile?: number | null;
  districtPlacement?: { sites: readonly DistrictSite[]; selectedTileIndex: number | null };
  /** v26 §7.1 go-to route of the selected unit (planned on the viewer's known terrain): tile indices from the unit, ①②③ stops. */
  goTo?: SceneGoTo | null;
  debugOverlay?: DebugOverlay;
  layers?: MapLayers;
  /** Phase 1: extra tiles whose yields the selection asks for (a settler's suggested sites, a builder's improvable tiles; yield-focus.ts). */
  yieldFocus?: readonly number[];
  /** Phase 1: the tile under the mouse (a remembered unit's 「第 N 轮」 shows there). */
  hoverIndex?: number | null;
  /** Phase 2 (A3): flood or eruption strikes that just occurred this round, kept visible during the player's turn. */
  recentDisasters?: readonly { kind: 'eruption' | 'flood'; center: number; tiles: readonly number[] }[];
};

export type UnitMarkIdentity = UnitIdentity & { id: number; ownerId: number | null };
export type SceneTile = { index: number; biome: BiomeId | null; world: Point; visible: boolean };
export type SceneEdge = { index: number; direction: number; ownerId?: number };
export type SceneBadge = { index: number; ring: string; luxury: boolean; dim: boolean }
  & ({ kind: 'icon'; icon: string } | { kind: 'sprite'; speciesId: SpeciesId; fallback: string; crown: boolean; warning?: true; nestTier?: 1 | 2 | 3 } | { kind: 'legend'; path: string } | { kind: 'itemBall' });
export type SceneDistrict = { index: number; kind: DistrictId; ownerId: number | null; memory: boolean; progress?: number };
export type SceneCity = { id: number; index: number; ownerId: number | null; selected: boolean; buildings: BuildingId[];
  name: string; population?: number; capital: boolean; hp?: { current: number; max: number };
  /** Phase 2 (A7): visual era phase (early / middle / late) for evolving town architecture. */
  era?: DoctrinePhase;
  /** Phase 2 (A7): missing-HP ratio 0..1 when the city is visibly damaged (public combat HP for foreign cities too). */
  damage?: number;
  /** v15: legendary wonders in this own city. */
  wonders?: number;
  /** v28 §1-D: the governor's seal (first character of the name); `arrived` false while it travels (own cities only). */
  governor?: { mark: string; arrived: boolean } };
/** `key` is stable across frames ("unit:12") so animation can target it. */
export type SceneUnit = { key: string; unit: UnitMarkIdentity; index: number; world: Point; actionLeft: number; enraged: boolean; status?: string;
  /** At war with the viewer: drawn with a red ring so enemies read at a glance. */
  hostile: boolean;
  /** v13: number of promotion traits (public), and whether an own unit can be promoted now. */
  rank?: number; promotable?: boolean;
  /** Only while the unit is damaged (current < max); units in the scene are the visible ones. Always on a Max raid boss. */
  hp?: { current: number; max: number };
  /** v27 ②: an exhausted wild Pokémon (public unit state): drawn grey with the `exhausted` mark. */
  exhausted?: true;
  /** v27 ⑤: a Max raid boss (red-pink aura, 1.5× size, shield pips; `phase` 2 turns its HP bar purple). Absent before v27. */
  max?: { shields: number; shieldMax: number; phase: 1 | 2 };
  /** v28 §1-A: the unit's standing order (public, like a fortification on the map) and, fortified, how deep it is dug in (1–2). */
  stance?: UnitStance; dug?: number };
export type SceneGoTo = { path: readonly number[]; stops: readonly { index: number; turn: number }[]; preview: boolean };
export type SceneYield = { index: number; yields: Yield; workable: boolean; inFocus: boolean };
export type SceneWeather = { key: string; color: string; mark: string; tiles: number[]; center: number | null };

export type MapScene = {
  width: number; height: number;
  /** The game's seed: the 绘卷 blank paper's ornaments are placed from it and the map size only (painted/chart-decor.ts). */
  seed: number;
  /** v22: the map wraps east-west; the renderer draws side-by-side copies. */
  wrap?: true;
  tiles: SceneTile[];
  /** v24: hills, peaks, rivers, deep water, lakes and landmarks of explored tiles (absent before v24). */
  terrain?: SceneTerrain;
  coastEdges: SceneEdge[];
  territoryEdges: SceneEdge[];
  /** `damaged`: v23, the improvement was pillaged (as the viewer last saw it). */
  improvements: { index: number; kind: ImprovementId; dim: boolean; damaged?: true }[];
  /** v28 §1-B: known roads; `links` are the directions to a neighbouring road or city, `memory` as last seen. */
  roads?: { index: number; tier: 1 | 2; memory: boolean; links: number[] }[];
  /** v28 §1-C: announced disaster areas (`center` carries the alarm), storms in sight, active flood/eruption strikes this round, and fertile soil. */
  disasters?: { warnings: { index: number; kind: DisasterKind; strikeRound: number; center: boolean }[]; storms: { index: number; kind: StormKind; center: boolean }[];
    strikes?: { index: number; kind: 'eruption' | 'flood'; center: boolean }[];
    soil: { index: number; source: 'ash' | 'silt'; food: number }[] };
  faith: { index: number; color: string; mark: string }[];
  badges: SceneBadge[];
  districts: SceneDistrict[];
  constructionSites: { index: number; ownerId: number; category: 'district' | 'improvement' }[];
  cities: SceneCity[];
  yields: SceneYield[];
  workedTiles: number[];
  /** v17: the viewer's trade routes as city tile indices. */
  tradeRoutes: { from: number; to: number }[];
  weather: SceneWeather[];
  night: boolean;
  units: SceneUnit[];
  reachable: number[];
  /** Outer edges of the selected unit's movement range (its own tile included) and of its attack reach. */
  moveEdges: SceneEdge[]; attackEdges: SceneEdge[]; attackArea: number[];
  targets: { index: number; pending: boolean; mode: 'attack' | 'capture' }[];
  placement: { index: number; legal: boolean; selected: boolean }[];
  goTo: SceneGoTo | null;
  fog: number[];
  /**
   * docs/design/fullscreen-map.md phase 4, the viewer's memory in the fog (fog-memory.ts): other civilizations' units out of sight
   * where last seen (one per tile, the newest) and cities out of sight as last seen, each with the round it was seen.
   */
  ghosts: { index: number; unit: UnitMarkIdentity; round: number }[];
  rememberedCities: (SceneCity & { round: number })[];
  /** Outline of what the selected own unit sees (its sight radius, the same rule as the authority's visibility). */
  sightEdges: SceneEdge[];
  /** Phase 5 (a sight-blocking rule on): tiles within that unit's sight radius it cannot see, blocked by peaks, volcanoes or forests. */
  sightShadow: number[];
  selectedUnit: number | null;
  inspected: number | null;
  cursor: number | null;
  debug: { overlay: DebugOverlay; labels: { index: number; text: string; offset: boolean }[]; vision: { index: number; visible: boolean }[] };
  layers: MapLayers;
  /** Phase 1: the active information lens, or null. */
  lens: SceneLens | null;
  hover: number | null;
};

const worldCache = new Map<string, Point[]>();
function worldCenters(map: PlayerView['map']): Point[] {
  const key = `${map.width}:${map.height}:${mapTilt()}`;
  let centers = worldCache.get(key);
  if (!centers) {
    if (worldCache.size >= 3) worldCache.delete(worldCache.keys().next().value!);
    centers = map.tiles.map((_, index) => hexToWorld(indexToHex(index, map)));
    worldCache.set(key, centers);
  }
  return centers;
}

/** v28 §1-D: a seated governor (any city in sight) or an own governor on its way. */
function governorSeal(view: PlayerView, cityId: number): { governor?: { mark: string; arrived: boolean } } {
  const ledger = view.expansion?.governors;
  if (!ledger) return {};
  const seated = ledger.cities[cityId];
  if (seated) return { governor: { mark: GOVERNORS[seated.governorId].name.slice(0, 1), arrived: true } };
  const travelling = GOVERNOR_IDS.find(id => ledger.governors[id]?.cityId === cityId);
  return travelling ? { governor: { mark: GOVERNORS[travelling].name.slice(0, 1), arrived: false } } : {};
}
export function buildScene(input: MapRenderInput): MapScene {
  const { view } = input;
  const layers = input.layers ?? DEFAULT_MAP_LAYERS;
  const world = worldCenters(view.map);
  const visible = new Set(view.visibleTileIds);
  const indexOf = (hex: Hex) => hexToIndex(hex, view.map);
  const ownCities = new Map(view.economy.cities.map(city => [city.id, city]));

  const tiles = view.map.tiles.map((biome, index) => ({ index, biome, world: world[index], visible: visible.has(index) }));
  const coastEdges: SceneEdge[] = [];
  for (const [index, biome] of view.map.tiles.entries()) {
    if (biome !== 'ocean') continue;
    for (const [direction, neighbor] of neighbors(indexToHex(index, view.map), view.map).map(indexOf).entries()) {
      const other = neighbor === null ? null : view.map.tiles[neighbor];
      if (other && other !== 'ocean') coastEdges.push({ index, direction });
    }
  }
  const territoryEdges: SceneEdge[] = [];
  for (const [index, owners] of view.territoryOwnerIds.entries()) {
    if (!owners?.length) continue;
    const adjacent = neighbors(indexToHex(index, view.map), view.map).map(indexOf);
    for (const ownerId of owners) for (let direction = 0; direction < 6; direction++) {
      const neighbor = adjacent[direction];
      if (neighbor !== null && view.territoryOwnerIds[neighbor]?.includes(ownerId)) continue;
      territoryEdges.push({ index, direction, ownerId });
    }
  }

  const improvements: MapScene['improvements'] = [], faith: MapScene['faith'] = [], badges: SceneBadge[] = [];
  const expansion = view.expansion;
  if (expansion) {
    for (const tile of expansion.improvements?.tiles ?? []) {
      const index = indexOf(tile.position);
      if (index !== null && IMPROVEMENTS[tile.kind]) improvements.push({ index, kind: tile.kind, dim: !visible.has(index), ...(tile.damaged ? { damaged: true as const } : {}) });
    }
    if (expansion.faith) for (const city of view.cities) {
      const founder = expansion.faith.cityFaith[city.id];
      const legend: LegendId | undefined = founder === undefined ? undefined : expansion.faith.faiths.find(item => item.founderId === founder)?.legend;
      const index = indexOf(city.position);
      if (legend && index !== null && visible.has(index)) faith.push({ index, color: LEGENDS[legend].color, mark: LEGENDS[legend].mark });
    }
    for (const deposit of expansion.rareBerries?.deposits ?? []) {
      badges.push({ kind: 'icon', index: deposit.tileIndex, icon: deposit.berry, ring: '#F2C14E', luxury: true, dim: !visible.has(deposit.tileIndex) });
    }
    for (const site of expansion.world.resources) {
      badges.push({ kind: 'icon', index: site.tileIndex, icon: site.kind === 'stone' && !site.remaining ? 'depleted' : site.definitionId,
        ring: site.kind === 'berry' ? '#8FD07A' : '#D4DED5', luxury: false, dim: site.remaining === 0 });
    }
    // Threat warning (all versions); v28 adds 3-tier nest growth art (`nestTier`).
    for (const site of expansion.world.nests) badges.push({ kind: 'sprite', index: site.tileIndex, speciesId: site.speciesId, fallback: '巢', crown: false, ring: '#D3655C', luxury: false, dim: false,
      ...(site.tier !== undefined ? { nestTier: site.tier } : {}),
      ...(site.nextSpawnRound <= view.round + 1 ? { warning: true as const } : {}) });
    for (const ball of expansion.opening?.itemBalls ?? []) badges.push({ kind: 'itemBall', index: ball.tileIndex, ring: '#E5554A', luxury: false, dim: !visible.has(ball.tileIndex) });
    for (const site of expansion.world.overlords) badges.push({ kind: 'sprite', index: site.tileIndex, speciesId: site.speciesId, fallback: '霸', crown: true, ring: '#E6B85C', luxury: false, dim: false });
    // v15 trace sites: a gold-ringed badge with the legend's sprite, where the viewer sees or remembers the tile.
    for (const site of expansion.legends?.sites ?? []) if (!expansion.legends!.wonders.some(wonder => wonder.legendId === site.legendId))
      badges.push({ kind: 'legend', index: site.tileIndex, path: legendSprite(site.legendId), ring: '#F2C14E', luxury: false, dim: !visible.has(site.tileIndex) });
    // v24 B / C: circuit gyms (explored; ticked once won) and the own rival's warning, drawn like a nest's alarm.
    for (const gym of expansion.gymCircuit?.gyms ?? []) badges.push({ kind: 'icon', index: gym.tileIndex, icon: expansion.gymCircuit!.badges[view.playerId]?.includes(gym.id) ? 'gymWon' : 'gym',
      ring: ESSENCES[gym.essence].color, luxury: false, dim: !visible.has(gym.tileIndex) });
    const rivalWarning = expansion.rivals?.pending;
    if (rivalWarning) badges.push({ kind: 'sprite', index: rivalWarning.tileIndex, speciesId: RIVAL_COUNTERS[view.economy.player.starterId].primary[0], fallback: '劲',
      crown: false, ring: '#D3655C', luxury: false, dim: false, warning: true });
    // Playtest 2026-11b N2: after a foggy arrival the warned tile keeps its alarm (the player was shown it), then the rival Pokémon
    // out of sight are drawn dim where they were last seen (the view's lastKnownUnits; never a live hidden position).
    const trail = rivalTrail(view);
    if (trail?.arrival) badges.push({ kind: 'sprite', index: trail.arrival.tileIndex, speciesId: RIVAL_COUNTERS[view.economy.player.starterId].primary[0], fallback: '劲',
      crown: false, ring: '#D3655C', luxury: false, dim: false, warning: true });
    for (const spot of trail?.remembered ?? []) badges.push({ kind: 'sprite', index: spot.tileIndex, speciesId: spot.speciesId ?? RIVAL_COUNTERS[view.economy.player.starterId].primary[0],
      fallback: '劲', crown: false, ring: '#D3655C', luxury: false, dim: true });
    for (const site of expansion.civilization.sanctuaries) {
      const index = indexOf(site.position);
      if (index !== null && (isV30(view) || visible.has(index))) badges.push({ kind: 'icon', index, icon: site.guardianDefeated ? 'tablet' : 'sanctuary', ring: '#B58AD6', luxury: false, dim: !visible.has(index) });
    }
  }

  const districts: SceneDistrict[] = [];
  for (const tile of expansion?.districts?.tiles ?? []) {
    districts.push({ index: tile.tileIndex, kind: tile.kind, ownerId: tile.ownerId, memory: tile.ownerId !== view.playerId && !visible.has(tile.tileIndex) });
  }
  for (const project of expansion?.districts?.projects ?? []) {
    districts.push({ index: project.tileIndex, kind: project.kind, ownerId: view.playerId, memory: false,
      progress: Math.min(100, Math.round(project.progress * 100 / DISTRICTS[project.kind].cost)) });
  }
  const constructionSites = (expansion?.districts?.constructionSites ?? []).map(site => ({ index: site.tileIndex, ownerId: site.ownerId, category: site.category }));

  const content = contentForView(view);
  const roadTiles = moveTerrain(view);
  const ownEra = eraState(view.economy.player, view.eraProgression ?? 'simple-v1').phase;
  const roundEra = (round: number): DoctrinePhase => round >= 65 ? 'late' : round >= 30 ? 'middle' : 'early';
  const cityEra = (cityIndex: number, isOwn: boolean): DoctrinePhase => {
    if (isOwn) return ownEra;
    if (roadTiles) {
      for (const next of neighbors(indexToHex(cityIndex, view.map), view.map).map(indexOf)) {
        if (next !== null && roadTiles.roads[next] >= 2) return 'late';
      }
    }
    return roundEra(view.round);
  };
  const cities: SceneCity[] = view.cities.map(city => {
    const own = ownCities.get(city.id), index = indexOf(city.position)!;
    const ownMax = own ? maxCityHp(own, content) : content.balance.city.baseHp;
    const liveHp = own ? own.hp : view.combat.cities[city.id]?.hp;
    const damage = liveHp !== undefined && liveHp < ownMax ? Math.min(1, Math.max(0, (ownMax - liveHp) / Math.max(1, ownMax))) : 0;
    return { id: city.id, index, ownerId: city.ownerId, selected: city.id === input.selectedCity,
      buildings: (own?.buildingIds ?? []).filter(id => id !== 'headquarters'),
      name: cityBannerName(view, city.id, city.ownerId),
      capital: city.headquartersOf !== undefined && city.headquartersOf !== null,
      era: cityEra(index, Boolean(own)),
      ...(damage > 0 ? { damage } : {}),
      ...(own ? { population: own.population, hp: { current: own.hp, max: ownMax } } : {}),
      ...(expansion?.legends?.wonders.some(wonder => wonder.cityId === city.id) ? { wonders: expansion.legends.wonders.filter(wonder => wonder.cityId === city.id).length } : {}),
      ...governorSeal(view, city.id) };
  });

  // Yield rows: every known tile when the layer (or the 产出 lens) is on, otherwise only what the selection asks for — the selected
  // city's work area, or the input's focus tiles. Whether a row is drawn at the current zoom is the renderer's call (YIELD_MIN_RADIUS).
  const lens = layers.lens ? buildLens(view, layers.lens) : null;
  const allYields = layers.yields || layers.lens === 'yields';
  const focusCity = input.selectedCity === null || input.selectedCity === undefined ? undefined : ownCities.get(input.selectedCity);
  const focusTiles = new Set(input.yieldFocus ?? []);
  const yields: SceneYield[] = [];
  if (allYields || focusCity || focusTiles.size) {
    const readYield = tileYieldReader(view);
    for (let index = 0; index < view.map.tiles.length; index++) {
      const inFocus = focusTiles.has(index) || (focusCity !== undefined && hexDistance(indexToHex(index, view.map), focusCity.position, view.map) <= workRadius(focusCity));
      if (!allYields && !inFocus) continue;
      const info = readYield(index);
      if (info) yields.push({ index, yields: info.yields, workable: info.workable, inFocus });
    }
  }

  const era = expansion?.eraAbilities;
  const weather = sceneWeather(view);

  // Only the authorized PlayerView supplies entities; hidden live units never reach the scene.
  const atWar = new Set(view.diplomacy.filter(pair => pair.status === 'war' && (pair.a === view.playerId || pair.b === view.playerId))
    .map(pair => pair.a === view.playerId ? pair.b : pair.a));
  const raid = view.expansion?.raids?.active, maxRaid = raid?.max && raid.max.shields !== null && raid.max.shieldMax !== null && raid.max.phase !== null ? raid.max : null;
  const units: SceneUnit[] = view.units.map(unit => {
    const boss = maxRaid && raid!.unitId === unit.id ? { shields: maxRaid.shields!, shieldMax: maxRaid.shieldMax!, phase: maxRaid.phase! } : null;
    const index = indexOf(unit.position)!, status = era?.units[unit.id], maxHp = maxUnitHp(unit, content);
    const label = !status ? undefined : status.mega ? 'M' : (status.dynamaxUntilRound ?? 0) >= view.round ? '极' : status.tera ? '晶' : status.zPrimed ? 'Z' : undefined;
    const promotion = view.expansion?.promotions?.units[unit.id];
    return { key: `unit:${unit.id}`, unit, index, world: world[index], actionLeft: unit.actionLeft, enraged: unit.enraged ?? false,
      // v24 C: the viewer's own rival is hostile and marked 劲.
      hostile: (unit.ownerId !== null && atWar.has(unit.ownerId)) || viewRivalSighting(view, unit.id)?.targetPlayerId === view.playerId,
      ...(label ?? (viewRivalSighting(view, unit.id) ? '劲' : undefined) ? { status: label ?? '劲' } : {}),
      ...(promotion?.traits.length ? { rank: promotion.traits.length } : {}),
      ...(unit.ownerId === view.playerId && pendingPromotions(promotion) ? { promotable: true } : {}),
      ...(unit.hp < maxHp ? { hp: { current: Math.max(0, unit.hp), max: maxHp } } : {}),
      ...(unit.ownerId === null && isExhausted(unit, view.round) ? { exhausted: true as const } : {}),
      ...(boss ? { max: boss, hp: { current: Math.max(0, unit.hp), max: raid!.maxHp } } : {}),
      ...(unit.stance ? { stance: unit.stance, ...(unit.fortifiedRounds ? { dug: unit.fortifiedRounds } : {}) } : {}) };
  });

  const mode = input.actionMode ?? null;
  const targets = (input.actionTargets ?? []).filter(index => visible.has(index))
    .map(index => ({ index, pending: index === input.pendingTargetIndex, mode: mode === 'capture' ? 'capture' as const : 'attack' as const }));
  const placement = (input.districtPlacement?.sites ?? []).filter(site => site.reason === null || visible.has(site.tileIndex))
    .map(site => ({ index: site.tileIndex, legal: site.reason === null, selected: input.districtPlacement!.selectedTileIndex === site.tileIndex }));
  const selectedUnit = view.units.find(unit => unit.id === input.selected);
  // Region outlines (Civilization-style): one contour around everything the unit can reach, one around what it can hit.
  const contour = (region: ReadonlySet<number>): SceneEdge[] => [...region].sort((a, b) => a - b).flatMap(index =>
    neighbors(indexToHex(index, view.map), view.map).map(indexOf).flatMap((neighbor, direction) => neighbor !== null && region.has(neighbor) ? [] : [{ index, direction }]));
  const reachable = (input.reachable ?? []).filter(index => visible.has(index));
  const ownTile = selectedUnit ? indexOf(selectedUnit.position) : null;
  const moveEdges = reachable.length && ownTile !== null ? contour(new Set([...reachable, ownTile])) : [];
  const range = selectedUnit?.kind === 'pokemon' && selectedUnit.actionLeft ? contentForView(view).species[selectedUnit.speciesId].range : 0;
  const attackArea = range && selectedUnit ? view.map.tiles.flatMap((biome, index) => biome && index !== ownTile
    && hexDistance(indexToHex(index, view.map), selectedUnit.position, view.map) <= range ? [index] : []) : [];
  const attackEdges = attackArea.length ? contour(new Set([...attackArea, ownTile!])) : [];
  const sightOwn = selectedUnit && selectedUnit.ownerId === view.playerId ? selectedUnit : null;
  const sightSet = sightOwn ? new Set(sightTiles(view, sightOwn.position, sightRadius(view, sightOwn))) : null;
  const sightEdges = sightSet ? contour(sightSet) : [];
  const sightShadow = sightOwn && sightSet && view.visionOcclusion ? discTiles(view, sightOwn.position, sightRadius(view, sightOwn)).filter(index => !sightSet.has(index)) : [];
  const ghosts: MapScene['ghosts'] = [], ghostTiles = new Set<number>();
  for (const item of rememberedUnits(view)) {
    if (ghostTiles.has(item.index)) continue;
    ghostTiles.add(item.index);
    ghosts.push({ index: item.index, unit: { ...item.unit, id: item.unitId, ownerId: item.ownerId }, round: item.round });
  }
  const remembered = rememberedCities(view).map(city => ({ id: city.cityId, index: city.index, ownerId: city.ownerId, selected: false, buildings: [],
    name: cityBannerName(view, city.cityId, city.ownerId), capital: city.capital, era: roundEra(city.round), round: city.round }));

  const overlay = input.debugOverlay ?? 'none';
  const debug: MapScene['debug'] = { overlay, labels: [], vision: [] };
  if (overlay === 'tiles') for (const [index, biome] of view.map.tiles.entries()) {
    if (!biome) continue;
    const hex = indexToHex(index, view.map);
    debug.labels.push({ index, text: `${index} (${hex.q},${hex.r})`, offset: false });
  }
  if (overlay === 'vision') for (const [index, biome] of view.map.tiles.entries()) if (biome) debug.vision.push({ index, visible: visible.has(index) });
  if (overlay === 'wild' || overlay === 'ai') for (const unit of view.units) {
    if ((overlay === 'wild' && unit.ownerId !== null) || (overlay === 'ai' && unit.ownerId === null)) continue;
    debug.labels.push({ index: indexOf(unit.position)!, text: `#${unit.id} A${unit.actionLeft}${unit.enraged ? ' 暴走' : ''}`, offset: true });
  }

  const roads: MapScene['roads'] = roadTiles && view.expansion?.roads ? (view.expansion?.roads?.tiles ?? []).map(tile => ({ index: tile.tileIndex, tier: tile.tier, memory: Boolean(tile.memory),
    links: neighbors(indexToHex(tile.tileIndex, view.map), view.map).map(indexOf).flatMap((next, direction) => next !== null && roadTiles.roads[next] > 0 ? [direction] : []) })) : undefined;
  const ledger = view.expansion?.disasters;
  const strikes = (input.recentDisasters ?? []).flatMap(item => item.tiles.filter(index => view.map.tiles[index] !== null)
    .map(index => ({ index, kind: item.kind, center: index === item.center })));
  const disasters: MapScene['disasters'] = ledger || strikes.length ? {
    warnings: (ledger?.pending ?? []).flatMap(item => item.tiles.filter(index => view.map.tiles[index] !== null).map(index => ({ index, kind: item.kind, strikeRound: item.strikeRound, center: index === item.center }))),
    storms: (ledger?.storms ?? []).flatMap(storm => storm.tiles.map(index => ({ index, kind: storm.kind, center: index === storm.center }))),
    ...(strikes.length ? { strikes } : {}),
    soil: Object.entries(ledger?.soil ?? {}).map(([index, soil]) => ({ index: Number(index), source: soil.source, food: soil.food })),
  } : undefined;
  const features = view.map.features, riverTiles = new Set(features?.rivers ?? []);
  const terrain: SceneTerrain | undefined = features ? {
    hills: [...features.hills], peaks: [...features.peaks], deep: [...features.deep], lakes: [...features.lakes],
    landmarks: features.landmarks.map(site => ({ index: site.tileIndex, id: site.id })),
    rivers: features.rivers.map(index => ({ index, links: neighbors(indexToHex(index, view.map), view.map).map(indexOf)
      .flatMap((next, direction) => next !== null && (riverTiles.has(next) || view.map.tiles[next] === 'ocean') ? [direction] : []) })),
  } : undefined;
  return {
    width: view.map.width, height: view.map.height, seed: view.seed, ...(view.map.wrap ? { wrap: true as const } : {}), tiles, ...(terrain ? { terrain } : {}), coastEdges, territoryEdges, improvements, ...(roads ? { roads } : {}), ...(disasters ? { disasters } : {}), faith, badges, districts, constructionSites,
    cities, yields, workedTiles: focusCity ? [...focusCity.workedTileIds] : [],
    tradeRoutes: (expansion?.cityNetwork?.routes ?? []).flatMap(route => {
      const from = view.cities.find(city => city.id === route.fromCityId), to = view.cities.find(city => city.id === route.toCityId);
      return from && to ? [{ from: indexOf(from.position)!, to: indexOf(to.position)! }] : [];
    }), weather, night: era?.night ?? false, units,
    reachable, moveEdges, attackEdges, attackArea, targets, placement, goTo: input.goTo ?? null,
    fog: tiles.filter(tile => tile.biome && !tile.visible).map(tile => tile.index),
    ghosts, rememberedCities: remembered, sightEdges, sightShadow,
    selectedUnit: selectedUnit ? indexOf(selectedUnit.position) : null,
    inspected: input.inspectedTile ?? null,
    // The keyboard cursor duplicates the inspected tile after a click; draw only one of them.
    cursor: input.cursorIndex !== undefined && input.cursorIndex !== input.inspectedTile ? input.cursorIndex : null, debug,
    layers: allYields === layers.yields ? layers : { ...layers, yields: allYields }, lens, hover: input.hoverIndex ?? null,
  };
}

/** Active weather fields as the viewer sees them (tinted tiles: visible ones only). `key` identifies a field across frames (V11 fades). */
export function sceneWeather(view: PlayerView): SceneWeather[] {
  const visible = new Set(view.visibleTileIds), weather: SceneWeather[] = [];
  for (const field of view.expansion?.eraAbilities?.fields ?? []) {
    if (field.untilRound < view.round) continue;
    const definition = WEATHERS[field.weather], center = hexToIndex(field.center, view.map);
    weather.push({ key: `${field.weather}@${field.center.q},${field.center.r}`, color: definition.color, mark: definition.mark,
      tiles: view.visibleTileIds.filter(index => hexDistance(indexToHex(index, view.map), field.center, view.map) <= ERA_ABILITY_RULES.weatherRadius),
      center: center !== null && visible.has(center) ? center : null });
  }
  return weather;
}

/** Every tile index the scene would put a mark on, for fog invariants. */
export function sceneMarkedTiles(scene: MapScene): { layer: string; index: number }[] {
  return [
    ...scene.units.map(item => ({ layer: 'unit', index: item.index })),
    ...scene.cities.map(item => ({ layer: 'city', index: item.index })),
    ...scene.badges.map(item => ({ layer: `badge:${item.kind === 'icon' ? item.icon : item.kind === 'legend' ? item.path : item.kind === 'itemBall' ? 'itemBall' : item.speciesId}`, index: item.index })),
    ...scene.districts.map(item => ({ layer: 'district', index: item.index })),
    ...scene.constructionSites.map(item => ({ layer: 'construction', index: item.index })),
    ...scene.improvements.map(item => ({ layer: 'improvement', index: item.index })),
    ...scene.faith.map(item => ({ layer: 'faith', index: item.index })),
  ];
}
