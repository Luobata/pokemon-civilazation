// Suggested city sites for a selected settler (docs/design/depth-v26.md §7.3). Presentation only: read from the player's own
// view and never used by the AI or the authority. Pure (no DOM), so it is unit-tested in Node.
//
// Legal on what the player knows: explored land (no peak, landmark or circuit gym), at least 4 tiles from every known city, and
// the site with its first ring (the territory a new city claims) explored, so a suggestion never contains an unexplored tile.
// Each unexplored tile within 3 costs 1 point (§7.3's radius-2 penalty, widened to the 4-tile spacing rule: an unseen city could be
// there, and founding is then refused by the authority as usual). The AI's `isCitySite` needs all of ring 3 explored, which with
// the opening's short sight hides nearly every site, so it is not used here.
import { ESSENCES } from '../content/essences.ts';
import type { EssenceId } from '../content/essences.ts';
import { contentForView } from '../content/units.ts';
import type { Content } from '../content/units.ts';
import { knownCities } from '../ai/query.ts';
import { viewSiteBlocksCity } from '../core/economy-commands.ts';
import { viewGymBlocksCity } from '../core/gym-circuit.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../core/hex.ts';
import type { Hex } from '../core/hex.ts';
import type { PlayerView } from '../core/model.ts';
import { freshWater, isLandmarkTile, isPeak } from '../core/terrain.ts';
import { tileYieldReader } from './tile-yields.ts';
import { fieldTurns, goToField, hostilesNear, isSettler } from './waypoints.ts';

/** Why a site scored what it did: yields within 2 tiles, resources, fresh water, coast, essence sources, turns away, danger. */
export type SiteReasons = { food: number; production: number; gold: number; research: number; resources: number; freshWater: boolean;
  coast: boolean; essences: number; turns: number; danger: boolean; unexplored: number;
  /** v27 (pace-v27 §2.4): unexplored tiles within 3 may hide a city that makes founding fail (the AI takes the same risk). */
  hiddenCityRisk?: true };
export type CitySite = { index: number; position: Hex; score: number; rank: number; reasons: SiteReasons };

/** §7.3 weights. */
export const SITE_WEIGHTS = { food: 3, production: 3, gold: 2, research: 2, freshWater: 4, coast: 2, resource: 4, essence: 2, turn: 3, danger: 10, unexplored: 1 } as const;
/** Suggested sites keep this distance from each other, so the three pins are three different choices. */
const SPREAD = 3;

const within = (view: PlayerView, center: Hex, radius: number) => {
  const out: number[] = [];
  for (let q = center.q - radius; q <= center.q + radius; q++) for (let r = center.r - radius; r <= center.r + radius; r++) {
    if (hexDistance(center, { q, r }, view.map) > radius) continue;
    const index = hexToIndex({ q, r }, view.map);
    if (index !== null && !out.includes(index)) out.push(index);
  }
  return out;
};

type SiteContext = { yieldOf: ReturnType<typeof tileYieldReader>; resources: Set<number>; nests: Hex[]; cities: Hex[]; essenceBiomes: Map<string, EssenceId> };
function siteContext(view: PlayerView): SiteContext {
  return { yieldOf: tileYieldReader(view), resources: new Set((view.expansion?.world.resources ?? []).map(site => site.tileIndex)),
    nests: (view.expansion?.world.nests ?? []).map(nest => indexToHex(nest.tileIndex, view.map)), cities: knownCities(view).map(city => city.position),
    essenceBiomes: new Map((Object.keys(ESSENCES) as EssenceId[]).map(id => [ESSENCES[id].biome, id])) };
}
/** Why a known land tile cannot take a city on what the player knows (null: it can). Water and unknown tiles are not asked. */
type SiteBlock = 'peak' | 'landmark' | 'gym' | 'site' | 'near-city' | 'unexplored-ring';
function siteBlock(view: PlayerView, context: SiteContext, index: number, position: Hex): SiteBlock | null {
  if (isPeak(view.map, index)) return 'peak';
  if (isLandmarkTile(view.map, index)) return 'landmark';
  if (viewGymBlocksCity(view, index)) return 'gym';
  if (viewSiteBlocksCity(view, index) !== null) return 'site';
  if (context.cities.some(city => hexDistance(city, position, view.map) < 4)) return 'near-city';
  if (within(view, position, 1).some(tile => view.map.tiles[tile] === null)) return 'unexplored-ring';
  return null;
}
function siteScore(view: PlayerView, context: SiteContext, position: Hex, turns: number): { score: number; reasons: SiteReasons } {
  const area = within(view, position, 2);
  const unexplored = within(view, position, 3).filter(tile => view.map.tiles[tile] === null).length;
  const reasons: SiteReasons = { food: 0, production: 0, gold: 0, research: 0, resources: 0, freshWater: freshWater(view.map, position),
    coast: neighbors(position, view.map).some(hex => view.map.tiles[hexToIndex(hex, view.map) ?? -1] === 'ocean'), essences: 0, turns,
    danger: hostilesNear(view, position, 1).some(id => view.units.find(unit => unit.id === id)?.kind === 'pokemon')
      || context.nests.some(nest => hexDistance(nest, position, view.map) <= 3), unexplored, ...(unexplored ? { hiddenCityRisk: true as const } : {}) };
  const essences = new Set<EssenceId>();
  for (const tile of area) {
    const info = context.yieldOf(tile);
    if (info?.workable) for (const key of ['food', 'production', 'gold', 'research'] as const) reasons[key] += info.yields[key];
    if (context.resources.has(tile) && view.map.tiles[tile] !== null) reasons.resources++;
    const essence = view.map.tiles[tile] && context.essenceBiomes.get(view.map.tiles[tile]!);
    if (essence) essences.add(essence);
  }
  reasons.essences = essences.size;
  const w = SITE_WEIGHTS;
  const score = reasons.food * w.food + reasons.production * w.production + reasons.gold * w.gold + reasons.research * w.research
    + (reasons.freshWater ? w.freshWater : 0) + (reasons.coast ? w.coast : 0) + reasons.resources * w.resource + reasons.essences * w.essence
    - turns * w.turn - (reasons.danger ? w.danger : 0) - unexplored * w.unexplored;
  return { score, reasons };
}
function pickSpread<T extends { position: Hex }>(view: PlayerView, sorted: readonly T[], count: number): (T & { rank: number })[] {
  const chosen: (T & { rank: number })[] = [];
  for (const site of sorted) {
    if (chosen.length >= count) break;
    if (chosen.some(other => hexDistance(other.position, site.position, view.map) < SPREAD)) continue;
    chosen.push({ ...site, rank: chosen.length + 1 });
  }
  return chosen;
}

/** Up to `count` best legal sites for the settler, ranked by score (ties: fewer turns, lower tile index). Empty for other units. */
export function suggestCitySites(view: PlayerView, settlerId: number, count = 3, content: Content = contentForView(view)): CitySite[] {
  const settler = view.units.find(unit => unit.id === settlerId && unit.ownerId === view.playerId);
  if (!settler || !isSettler(settler) || view.outcome) return [];
  const field = goToField(view, settlerId, { content });
  if (!field) return [];
  const here = hexToIndex(settler.position, view.map)!;
  const occupied = new Set(view.units.filter(unit => unit.id !== settlerId).map(unit => hexToIndex(unit.position, view.map)));
  const context = siteContext(view);
  const scored: Omit<CitySite, 'rank'>[] = [];
  for (const [index, biome] of view.map.tiles.entries()) {
    if (biome === null || biome === 'ocean' || occupied.has(index)) continue;
    const position = indexToHex(index, view.map);
    const turns = index === here ? 0 : fieldTurns(field, index);
    if (turns === null || siteBlock(view, context, index, position)) continue;
    scored.push({ index, position, ...siteScore(view, context, position, turns) });
  }
  scored.sort((a, b) => b.score - a.score || a.reasons.turns - b.reasons.turns || a.index - b.index);
  return pickSpread(view, scored, count);
}

/**
 * docs/design/art-gameplay-next.md phase 1, the 建城 lens: every known land tile as the player knows it — a legal site with its
 * score (the settler weights with no travel time), too close to a known city, or blocked (peak, landmark, circuit gym, first ring
 * unexplored) — and the three best spread-out sites. Read from the view only; cached per view.
 */
export type SiteSurvey = { tiles: { index: number; status: 'site'; score: number }[]; near: number[]; blocked: number[]; best: { index: number; rank: number }[] };
const surveyCache = new WeakMap<PlayerView, SiteSurvey>();
export function citySiteSurvey(view: PlayerView): SiteSurvey {
  const cached = surveyCache.get(view);
  if (cached) return cached;
  const context = siteContext(view);
  const survey: SiteSurvey = { tiles: [], near: [], blocked: [], best: [] };
  const scored: { index: number; position: Hex; score: number }[] = [];
  for (const [index, biome] of view.map.tiles.entries()) {
    if (biome === null || biome === 'ocean') continue;
    const position = indexToHex(index, view.map), block = siteBlock(view, context, index, position);
    if (block === 'near-city') { survey.near.push(index); continue; }
    if (block === 'unexplored-ring') continue;
    if (block) { survey.blocked.push(index); continue; }
    const { score } = siteScore(view, context, position, 0);
    survey.tiles.push({ index, status: 'site', score });
    scored.push({ index, position, score });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  survey.best = pickSpread(view, scored, 3).map(site => ({ index: site.index, rank: site.rank }));
  surveyCache.set(view, survey);
  return survey;
}
