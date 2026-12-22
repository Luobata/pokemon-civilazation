import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import { CITY_PROJECT_IDS, CITY_PROJECT_INFO } from '../../src/content/pace-v27.ts';
import { DEDICATION_IDS, DEDICATIONS } from '../../src/content/dedications.ts';
import { DISTRICT_IDS, DISTRICTS, districtTech } from '../../src/content/districts.ts';
import { BALLS } from '../../src/content/economy.ts';
import type { BallId, BuildingId, TechId } from '../../src/content/economy.ts';
import { TREE_BUILDING_TECH, TREE_CLASS_HMS, TREE_DISTRICT_TECH, TREE_EFFECTS, TREE_RECRUITS } from '../../src/content/tech-tree.ts';
import { ERA_ABILITIES, ERA_ABILITY_RULES, WEATHER_IDS, WEATHERS } from '../../src/content/era-abilities.ts';
import { ESSENCE_IDS, ESSENCE_RULES, ESSENCES, TYPE_ESSENCE } from '../../src/content/essences.ts';
import { FAITH_RULES, LEGEND_IDS, LEGENDS, TENET_IDS } from '../../src/content/faith-legends.ts';
import type { LegendId, TenetId } from '../../src/content/faith-legends.ts';
import { GOVERNOR_IDS, GOVERNOR_RULES, GOVERNORS, promoteCost } from '../../src/content/governors.ts';
import { GYM_RULES_V24 } from '../../src/content/gym-circuit.ts';
import { IMPROVEMENTS } from '../../src/content/improvements.ts';
import { LEGEND_WONDER_IDS, LEGEND_WONDERS } from '../../src/content/legend-wonders.ts';
import { leaderEffects } from '../../src/content/leaders.ts';
import { CHARTER_IDS, CHARTERS, GOVERNMENTS, POLICIES } from '../../src/content/policies.ts';
import type { PolicyId } from '../../src/content/policies.ts';
import { PROMOTION_TRAIT_IDS, PROMOTION_TRAITS } from '../../src/content/promotions.ts';
import { RARE_BERRIES, RARE_BERRY_IDS, RARE_BERRY_RULES } from '../../src/content/rare-berries.ts';
import { leaderUnitFor, stoneEvolutionsFor } from '../../src/content/roster.ts';
import type { TypeId } from '../../src/content/species.ts';
import { contentForView, techOf, unitDefinition } from '../../src/content/units.ts';
import type { Content } from '../../src/content/units.ts';
import { WORLD_DEFINITIONS } from '../../src/content/world-systems.ts';
import { CITY_NETWORK_RULES } from '../../src/content/city-network.ts';
import { BOND_RECLAIM } from '../../src/core/bonds.ts';
import { productionCost, workRadius } from '../../src/core/city.ts';
import { tradeDestinations } from '../../src/core/city-network.ts';
import { cityProjectBlocker, viewCityProjectInput, viewProjectsDone } from '../../src/core/city-projects.ts';
import { CONTEST_RULES } from '../../src/core/contests.ts';
import { viewContestEntryBlocker } from '../../src/core/contest-seasons.ts';
import { districtBlocker, districtViewInput } from '../../src/core/districts.ts';
import { canResearch } from '../../src/core/economy-commands.ts';
import { canMega, primaryEssence } from '../../src/core/era-abilities.ts';
import { viewGoldSinkQuote, viewTmTypes } from '../../src/core/gold-sinks.ts';
import { GRIEVANCE_RULES } from '../../src/core/grievances.ts';
import { leaderTeamFor, viewGymBlocksCity } from '../../src/core/gym-circuit.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../src/core/hex.ts';
import type { Hex } from '../../src/core/hex.ts';
import { improvementOptions, usesBuilders } from '../../src/core/improvements.ts';
import { evolutionGold, LEADER_KITS } from '../../src/core/leader-systems.ts';
import { viewLegendCost } from '../../src/core/legend-favor.ts';
import { legendSiteBiome } from '../../src/core/legends.ts';
import { viewRaidDynamaxBlocker } from '../../src/core/max-raids.ts';
import type { MapUnit, PlayerView, ProductionItem } from '../../src/core/model.ts';
import { deploymentTileExists, harborTiles, movementBudget, pathCost, reachablePaths, usesMovementPoints } from '../../src/core/movement.ts';
import { viewPillage, viewRepairs } from '../../src/core/pillage.ts';
import { ballPrice, charterAvailable, fitsSlots, viewPolicyEffects } from '../../src/core/policies.ts';
import { previewAttack, previewCapture } from '../../src/core/preview.ts';
import { pendingPromotions, traitsOf } from '../../src/core/promotions.ts';
import { viewRivalDuelBlocker, viewRivalLineup } from '../../src/core/rival-duels.ts';
import { moveTerrain } from '../../src/core/roads.ts';
import { trainableSpeciesIds } from '../../src/core/role-tactics.ts';
import { evolutionBlocker, evolutionOptions, generationAllows, playerGeneration } from '../../src/core/roster.ts';
import { treeGateOpen } from '../../src/core/tech-tree.ts';
import { isEmbarked, workableFeature } from '../../src/core/terrain.ts';
import { candyGold, classTrainingBlocker, viewBadges } from '../../src/core/unit-classes.ts';
import { usesV28 } from '../../src/core/v28.ts';
import { knownCities } from '../../src/ai/query.ts';
import type {
  LegalActionCatalog,
  LegalActionEntry,
  LegalCityActions,
  LegalMoveDestination,
  LegalUnitActions,
} from './types.ts';

const MAX_MOVE_DESTINATIONS = 18;
const MAX_DISTRICT_SITES_PER_KIND = 3;
const CITY_SITE_EXCLUSION_RADIUS = 3;

/**
 * Fog-safe city-site check built strictly from `PlayerView` (+ the seat's own previously observed
 * `invalid-city-site` rejections). Matches authoritative `FoundCity` validation (`!ocean`,
 * `workableFeature` including polar ice, `!gymBlocksCity`, distance ≥ 4 from all known cities)
 * AND requires all in-bounds tiles within the full 3-hex exclusion radius to be explored so
 * unexplored ring-3 fog never triggers false recommendations or fog enemy-city probes.
 */
export function isVisibleValidCitySite(
  view: PlayerView,
  position: Hex,
  rejectedCitySites?: ReadonlySet<string>,
): boolean {
  if (rejectedCitySites?.has(`${position.q},${position.r}`)) return false;
  const index = hexToIndex(position, view.map);
  if (
    index === null
    || view.map.tiles[index] === null
    || view.map.tiles[index] === 'ocean'
    || !workableFeature(view.map, index)
    || viewGymBlocksCity(view, index)
  ) {
    return false;
  }
  if (knownCities(view).some(city => hexDistance(city.position, position, view.map) <= CITY_SITE_EXCLUSION_RADIUS)) {
    return false;
  }
  for (let dr = -CITY_SITE_EXCLUSION_RADIUS; dr <= CITY_SITE_EXCLUSION_RADIUS; dr++) {
    const dqMin = Math.max(-CITY_SITE_EXCLUSION_RADIUS, -dr - CITY_SITE_EXCLUSION_RADIUS);
    const dqMax = Math.min(CITY_SITE_EXCLUSION_RADIUS, -dr + CITY_SITE_EXCLUSION_RADIUS);
    for (let dq = dqMin; dq <= dqMax; dq++) {
      const nearby = hexToIndex({ q: position.q + dq, r: position.r + dr }, view.map);
      if (nearby !== null && view.map.tiles[nearby] === null) return false;
    }
  }
  return true;
}

const TECH_SPECIAL_NOTES: Partial<Record<TechId, string>> = {
  domestication: '解锁精灵球购买与捕捉',
  ballCraft: '解锁超级球',
  typeResearch: '解锁属性克制研究加成',
  fieldObservation: '解锁研究所区',
  medicine: '解锁宝可梦中心与回复强化',
  contestArts: '解锁华丽大赛馆与华丽大赛',
  training: '解锁高阶进化特训与领袖单位招募',
  oceanography: '解锁远洋跨海航行',
  leagueRules: '总计分 ×1.2',
  championLeague: '解锁终局冠军计分倍率',
  urbanPlanning: '解锁更高阶城建与工匠次数',
};

function formatYieldEffect(y: { food?: number; production?: number; gold?: number; research?: number; trainedXp?: number; bondPressure?: number }): string {
  const parts: string[] = [];
  if (y.food) parts.push(`食物+${y.food}`);
  if (y.production) parts.push(`生产+${y.production}`);
  if (y.gold) parts.push(`金币+${y.gold}`);
  if (y.research) parts.push(`科研+${y.research}`);
  if (y.trainedXp) parts.push(`新训XP+${y.trainedXp}`);
  if (y.bondPressure) parts.push(`羁绊+${y.bondPressure}`);
  return parts.join(' ');
}

export function summarizeTechEffect(techId: TechId, content: Content): string {
  const parts: string[] = [];
  const note = TECH_SPECIAL_NOTES[techId];
  if (note) parts.push(note);
  for (const [bId, req] of Object.entries(TREE_BUILDING_TECH)) {
    if (req === techId) {
      const def = content.buildings[bId as BuildingId];
      if (def) parts.push(`建筑「${def.name}」`);
    }
  }
  for (const [bId, def] of Object.entries(content.buildings)) {
    if (def.requiredTech === techId && TREE_BUILDING_TECH[bId as BuildingId] === undefined) {
      parts.push(`建筑「${def.name}」`);
    }
  }
  for (const [dId, req] of Object.entries(TREE_DISTRICT_TECH)) {
    if (req === techId) parts.push(`设施区「${DISTRICTS[dId as keyof typeof DISTRICTS].name}」`);
  }
  for (const hm of Object.values(TREE_CLASS_HMS)) {
    if (hm?.techId === techId) parts.push(`秘传「${hm.hm}」`);
  }
  const recruit = TREE_RECRUITS[techId];
  if (recruit && content.species[recruit]) parts.push(`训练「${content.species[recruit].name}」`);
  const eff = TREE_EFFECTS[techId];
  if (eff) {
    if (eff.captureBonus) parts.push(`捕捉+${eff.captureBonus}%`);
    if (eff.ballDiscount) parts.push(`球价-${eff.ballDiscount}金`);
    if (eff.trainedXp) parts.push(`新训XP+${eff.trainedXp}`);
    if (eff.visionBonus) parts.push(`视野+${eff.visionBonus}`);
    if (eff.cityResearch) parts.push(`每城科研+${eff.cityResearch}`);
    if (eff.cityProduction) parts.push(`每城生产+${eff.cityProduction}`);
  }
  return [...new Set(parts)].join('；') || '推进时代与后续科技前置';
}

function summarizeSlots(grants: { military?: number; economic?: number; wild?: number }): string {
  const parts: string[] = [];
  if (grants.military) parts.push(`+${grants.military}军`);
  if (grants.economic) parts.push(`+${grants.economic}经`);
  if (grants.wild) parts.push(`+${grants.wild}通配`);
  return parts.join('/');
}

function unitPowerEstimate(unit: MapUnit, content: Content): number {
  if (unit.kind !== 'pokemon') return 0;
  const s = content.species[unit.speciesId];
  return s.maxHp + s.attack + s.defense + Math.floor(unit.xp / 10);
}

function buildableLegendsInView(view: PlayerView, cityId: number): (typeof LEGEND_WONDER_IDS)[number][] {
  const legends = view.expansion?.legends;
  if (!legends) return [];
  const city = view.economy.cities.find(c => c.id === cityId);
  if (!city) return [];
  const player = view.economy.player;
  const gen = playerGeneration(player, view.eraProgression);
  return LEGEND_WONDER_IDS.filter(id => {
    if (legends.wonders.some(w => w.legendId === id)) return false;
    if (!legends.clues.includes(id)) return false;
    if (gen < LEGEND_WONDERS[id].generation) return false;
    if (view.economy.cities.some(other => other.queue.some(order => order.item.kind === 'legend' && order.item.defId === id))) return false;
    const biome = legendSiteBiome(legends, id);
    if (biome && !view.map.tiles.some((tile, index) => tile === biome && hexDistance(city.position, indexToHex(index, view.map), view.map) <= workRadius(city))) {
      return false;
    }
    return true;
  });
}

function buildPolicyPresets(view: PlayerView): LegalActionEntry[] {
  const pol = view.expansion?.policies;
  if (!pol || view.economy.player.gold < pol.swapCost) return [];
  const unlocked = pol.unlockedPolicies;
  if (!unlocked.length) return [];
  const currentKey = [...pol.slotted].sort().join(',');
  const presets: { label: string; order: PolicyId[] }[] = [
    { label: '军事强化方针组合', order: ['fieldDrill', 'gymChallenge', 'conscription', 'nurseCorps', 'rangerPatrol', 'professorNetwork', 'marketDay', 'harvestFestival'] },
    { label: '科研与图鉴方针组合', order: ['researchGrant', 'professorNetwork', 'safariZone', 'pokeMart', 'marketDay', 'harvestFestival', 'nurseCorps'] },
    { label: '经济基建方针组合', order: ['harvestFestival', 'marketDay', 'masterBuilders', 'professorNetwork', 'pokeMart', 'conscription', 'nurseCorps'] },
  ];
  const results: LegalActionEntry[] = [];
  const seen = new Set<string>([currentKey]);
  for (const preset of presets) {
    const picked: PolicyId[] = [];
    for (const id of preset.order) {
      if (!unlocked.includes(id)) continue;
      const next = [...picked, id];
      if (fitsSlots(pol.adopted, next, pol.government ?? null)) picked.push(id);
    }
    for (const id of unlocked) {
      if (picked.includes(id)) continue;
      const next = [...picked, id];
      if (fitsSlots(pol.adopted, next, pol.government ?? null)) picked.push(id);
    }
    const key = [...picked].sort().join(',');
    if (picked.length && !seen.has(key)) {
      seen.add(key);
      results.push({
        label: `${preset.label}（${picked.map(id => POLICIES[id].name).join('、')}${pol.swapCost ? ` · ${pol.swapCost}金` : ' · 免费'}）`,
        action: { type: 'SetPolicies', policyIds: picked },
      });
    }
  }
  return results;
}

type MoveContext = {
  roads: ReturnType<typeof moveTerrain>;
  harbors: ReturnType<typeof harborTiles>;
  knownForeign: ReturnType<typeof knownCities>;
  visibleEnemies: PlayerView['units'];
  resourceIndices: Set<number>;
  sanctuaryIndices: Set<number>;
  gymIndices: Set<number>;
  nestIndices: Set<number>;
};

function createMoveContext(view: PlayerView, content: Content): MoveContext {
  return {
    roads: moveTerrain(view),
    harbors: harborTiles(view.map, view.cities, view.playerId, content),
    knownForeign: knownCities(view).filter(c => c.ownerId !== view.playerId),
    visibleEnemies: view.units.filter(u => u.ownerId !== view.playerId),
    resourceIndices: new Set((view.expansion?.world.resources ?? []).filter(r => r.remaining > 0).map(r => r.tileIndex)),
    sanctuaryIndices: new Set((view.expansion?.civilization.sanctuaries ?? []).filter(s => s.ownerId === null || (s.ownerId === view.playerId && !s.guardianDefeated))
      .map(s => hexToIndex(s.position, view.map)).filter((i): i is number => i !== null)),
    gymIndices: new Set((view.expansion?.gymCircuit?.gyms ?? []).filter(g => !(view.expansion?.gymCircuit?.badges[view.playerId] ?? []).includes(g.id)).map(g => g.tileIndex)),
    nestIndices: new Set((view.expansion?.world.nests ?? []).map(n => n.tileIndex)),
  };
}

function summarizeMoveDestinations(
  view: PlayerView,
  unit: MapUnit,
  content: Content,
  moveCtx: MoveContext,
  rejectedCitySites?: ReadonlySet<string>,
): LegalUnitActions['move'] {
  if (!unit.actionLeft) return null;
  const paths = reachablePaths(view, unit.id, content);
  const indices = Object.keys(paths).map(Number);
  if (!indices.length) return null;

  const { roads, harbors, knownForeign, visibleEnemies, resourceIndices, sanctuaryIndices, gymIndices, nestIndices } = moveCtx;
  const budget = movementBudget(view, unit, content);
  const spent = unit.movesSpent ?? 0;
  const isSettler = unit.kind === 'logistics' && unit.role === 'settler';

  const scored = indices.map(index => {
    const path = paths[index]!;
    const to = indexToHex(index, view.map);
    const biome = view.map.tiles[index]!;
    const cost = usesMovementPoints(view)
      ? pathCost(unit, view.map, path, content, { budget, spent, harbors }, roads)
      : 1;
    const flags: string[] = [];
    let score = 0;

    // Frontier check (adjacent to unexplored tiles)
    const unexploredAdj = neighbors(to, view.map).filter(n => {
      const ni = hexToIndex(n, view.map);
      return ni !== null && view.map.tiles[ni] === null;
    }).length;
    if (unexploredAdj > 0) { flags.push(`frontier:${unexploredAdj}`); score += 15 + unexploredAdj * 4; }
    if (isSettler && isVisibleValidCitySite(view, to, rejectedCitySites)) { flags.push('citySite'); score += 50; }
    if (resourceIndices.has(index)) { flags.push('resource'); score += 25; }
    if (sanctuaryIndices.has(index)) { flags.push('sanctuary'); score += 30; }
    if (gymIndices.has(index)) { flags.push('gym'); score += 20; }
    if (nestIndices.has(index) || neighbors(to, view.map).some(n => { const ni = hexToIndex(n, view.map); return ni !== null && nestIndices.has(ni); })) {
      flags.push('nearNest'); score += 12;
    }
    if (visibleEnemies.some(e => hexDistance(to, e.position, view.map) <= 2)) { flags.push('nearEnemy'); score += 14; }
    if (knownForeign.some(c => hexDistance(to, c.position, view.map) <= 3)) { flags.push('nearForeignCity'); score += 14; }
    // Prefer further tiles slightly for good directional spread
    score += hexDistance(unit.position, to, view.map) * 2;
    return { dest: { to, biome, cost, ...(flags.length ? { flags } : {}) } satisfies LegalMoveDestination, score, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = scored.slice(0, MAX_MOVE_DESTINATIONS).map(item => item.dest);
  return {
    totalReachable: indices.length,
    template: { type: 'Move', unitId: unit.id, to: selected[0]!.to },
    destinations: selected,
  };
}

/**
 * Compute legal actions strictly from the player's own fog-filtered `PlayerView`.
 * Never reads authoritative `GameState`.
 */
export function buildLegalActions(
  view: PlayerView,
  content: Content = contentForView(view),
  options: { rejectedCitySites?: ReadonlySet<string> } = {},
): LegalActionCatalog | null {
  if (view.outcome || view.activePlayerId !== view.playerId || view.economy.player.eliminated) return null;

  const player = view.economy.player;
  const exp = view.expansion;
  const policy = viewPolicyEffects(view);
  const ownCities = [...view.economy.cities].sort((a, b) => a.id - b.id);
  const ownUnits = view.units.filter(u => u.ownerId === view.playerId).sort((a, b) => a.id - b.id);
  const ownPokemon = ownUnits.filter(u => u.kind === 'pokemon');

  const urgent: LegalActionEntry[] = [];
  const research: LegalActionEntry[] = [];
  const charters: LegalActionEntry[] = [];
  const governments: LegalActionEntry[] = [];
  const diplomacy: LegalActionEntry[] = [];
  const global: LegalActionEntry[] = [];

  // 1. Urgent: pending dedication
  const ded = exp?.eraHonors?.dedication;
  if (ded && ded.pending > 0) {
    const picks = DEDICATION_IDS.slice(0, ded.pending);
    const isGolden = ded.heroic || exp?.eraHonors?.age === 'golden';
    const optionDetails = DEDICATION_IDS.map(id => ({
      id,
      name: DEDICATIONS[id].name,
      style: DEDICATIONS[id].style,
      promiseText: DEDICATIONS[id].promiseText,
      goldenText: DEDICATIONS[id].goldenText,
    }));
    urgent.push({
      label: `必须先选择 ${ded.pending} 项时代献礼（${isGolden ? '黄金/英雄时代：黄金加成生效' : '普通/黑暗时代：誓言加时代分'}；可选：${optionDetails.map(o => `${o.id}=${o.name}[${isGolden ? o.goldenText : o.promiseText}]`).join('；')}）`,
      action: { type: 'ChooseDedication', dedicationIds: picks },
      meta: { requiredCount: ded.pending, age: exp?.eraHonors?.age ?? 'normal', heroic: ded.heroic, allIds: DEDICATION_IDS, options: optionDetails },
    });
  }

  // 2. Urgent: pending peace / alliance / trade proposals
  for (const pair of view.diplomacy) {
    if (pair.proposal?.recipientId === view.playerId) {
      const target = pair.proposal.proposerId;
      urgent.push({ label: `接受文明 ${target} 的停战提议`, action: { type: 'RespondPeace', targetPlayerId: target, accept: true } });
      urgent.push({ label: `拒绝文明 ${target} 的停战提议`, action: { type: 'RespondPeace', targetPlayerId: target, accept: false } });
    }
  }
  for (const rel of exp?.civilization.relations ?? []) {
    if (rel.targetEliminated || !rel.atPeace) continue;
    if (rel.allianceProposal?.proposerId === rel.targetPlayerId) {
      urgent.push({ label: `接受文明 ${rel.targetPlayerId} 的同盟提议`, action: { type: 'RespondAlliance', targetPlayerId: rel.targetPlayerId, accept: true } });
      urgent.push({ label: `拒绝文明 ${rel.targetPlayerId} 的同盟提议`, action: { type: 'RespondAlliance', targetPlayerId: rel.targetPlayerId, accept: false } });
    }
    if (rel.tradeProposal?.proposerId === rel.targetPlayerId) {
      urgent.push({ label: `接受文明 ${rel.targetPlayerId} 的贸易提议`, action: { type: 'RespondTrade', targetPlayerId: rel.targetPlayerId, accept: true } });
      urgent.push({ label: `拒绝文明 ${rel.targetPlayerId} 的贸易提议`, action: { type: 'RespondTrade', targetPlayerId: rel.targetPlayerId, accept: false } });
    }
  }

  // 3. Research
  const totalResearchPerRound = ownCities.reduce((sum, c) => sum + c.yields.research, 0);
  for (const techId of Object.keys(content.techs) as TechId[]) {
    if (!canResearch(player, techId, content)) continue;
    if (player.research.techId === techId) continue;
    const def = techOf(content, techId);
    const prog = player.research.progressByTech[techId] ?? 0;
    const rem = Math.max(0, def.cost - prog - player.research.reserve);
    const turns = totalResearchPerRound > 0 ? Math.max(1, Math.ceil(rem / totalResearchPerRound)) : null;
    const effect = summarizeTechEffect(techId, content);
    research.push({
      label: `研究「${def.name}」(${techId}, T${def.tier}, ${prog}/${def.cost}${turns ? `, ≈${turns}轮` : ''} · ${effect})`,
      action: { type: 'SetResearch', techId },
      meta: { tier: def.tier, cost: def.cost, progress: prog, turnsEst: turns, effect },
    });
  }

  // 4. Governance (charters, governments, policies)
  const pol = exp?.policies;
  if (pol) {
    for (const charterId of CHARTER_IDS) {
      if (charterAvailable(pol.adopted, charterId) && pol.charterId !== charterId) {
        const cDef = CHARTERS[charterId];
        charters.push({
          label: `选择规章「${cDef.name}」(${pol.progressByCharter[charterId] ?? 0}/${cDef.cost} · ${cDef.description})`,
          action: { type: 'SetCharter', charterId },
        });
      }
    }
    for (const govId of pol.availableGovernments ?? []) {
      if (pol.government === govId) continue;
      const cost = pol.governmentSwapCost ?? 0;
      if (player.gold < cost) continue;
      const gDef = GOVERNMENTS[govId];
      const slotNote = summarizeSlots(gDef.grantsSlots);
      governments.push({
        label: `切换政体「${gDef.name}」(${cost ? `${cost}金` : '免费'}${slotNote ? `, 槽位${slotNote}` : ''} · ${gDef.description})`,
        action: { type: 'SetGovernment', governmentId: govId },
      });
    }
  }
  const policyPresets = buildPolicyPresets(view);

  // 5. Units
  const unitsCatalog: LegalUnitActions[] = [];
  const moveCtx = createMoveContext(view, content);
  const stonePaths = stoneEvolutionsFor(content);
  const gen = playerGeneration(player, view.eraProgression);
  const tmTypes = viewTmTypes(view);
  const canTryCapture = player.research.unlockedIds.includes('domestication')
    && (player.ballInventory.pokeBall > 0 || player.ballInventory.greatBall > 0);
  const foreignUnits = view.units.filter(u => u.ownerId !== view.playerId);
  const wildPokemon = foreignUnits.filter((u): u is Extract<MapUnit, { kind: 'pokemon' }> => u.ownerId === null && u.kind === 'pokemon');
  const foreignCities = view.cities.filter(c => c.ownerId !== view.playerId);
  for (const unit of ownUnits) {
    const def = unitDefinition(unit, content);
    const budget = movementBudget(view, unit, content);
    const movesLeft = unit.actionLeft ? (usesMovementPoints(view) ? Math.max(0, budget - (unit.movesSpent ?? 0)) : 1) : 0;
    const embarked = isEmbarked(unit, view.map, content);

    const attacks: LegalActionEntry[] = [];
    const captures: LegalActionEntry[] = [];
    let foundCity: LegalActionEntry | null = null;
    const evolutions: LegalActionEntry[] = [];
    const improvements: LegalActionEntry[] = [];
    const repairs: LegalActionEntry[] = [];
    let pillage: LegalActionEntry | null = null;
    const tradeRoutes: LegalActionEntry[] = [];
    const nests: LegalActionEntry[] = [];
    const harvests: LegalActionEntry[] = [];
    let sanctuaryEstablish: LegalActionEntry | null = null;
    const promotions: LegalActionEntry[] = [];
    const eraAbilities: LegalActionEntry[] = [];
    const goldSinks: LegalActionEntry[] = [];
    const stances: LegalActionEntry[] = [];

    if (unit.actionLeft) {
      if (unit.kind === 'pokemon') {
        const range = content.species[unit.speciesId].range;
        if (!embarked) {
          // Attacks against visible enemy/wild units
          for (const other of foreignUnits) {
            if (hexDistance(unit.position, other.position, view.map) > range) continue;
            const prev = previewAttack(view, unit.id, { kind: 'unit', id: other.id }, content);
            if (prev.ok) {
              const targetDef = unitDefinition(other, content);
              attacks.push({
                label: `攻击单位 #${other.id} ${targetDef.name}(HP ${other.hp}, 伤 ${prev.damage.min}-${prev.damage.max}, 反 ${prev.counter.damage}, 击坠:${prev.knockdown})`,
                action: { type: 'Attack', unitId: unit.id, target: { kind: 'unit', id: other.id } },
                meta: { damage: prev.damage, counter: prev.counter, knockdown: prev.knockdown, targetOwnerId: other.ownerId },
              });
            }
          }
          // Attacks against visible foreign cities
          for (const city of foreignCities) {
            if (hexDistance(unit.position, city.position, view.map) > range) continue;
            const prev = previewAttack(view, unit.id, { kind: 'city', id: city.id }, content);
            if (prev.ok) {
              const hp = view.combat.cities[city.id]?.hp ?? 0;
              attacks.push({
                label: `攻城 #${city.id}(文明${city.ownerId ?? '中立'}, HP ${hp}, 伤 ${prev.damage.min}-${prev.damage.max}, 反 ${prev.counter.damage})`,
                action: { type: 'Attack', unitId: unit.id, target: { kind: 'city', id: city.id } },
                meta: { damage: prev.damage, counter: prev.counter, knockdown: prev.knockdown, cityOwnerId: city.ownerId, isHq: city.headquartersOf === city.ownerId },
              });
            }
          }
          // Captures
          if (canTryCapture) {
            for (const other of wildPokemon) {
              if (hexDistance(unit.position, other.position, view.map) !== 1) continue;
              for (const ballId of ['pokeBall', 'greatBall'] as BallId[]) {
                if (player.ballInventory[ballId] < 1) continue;
                const prev = previewCapture(view, unit.id, other.id, ballId, content);
                if (prev.ok) {
                  captures.push({
                    label: `用${BALLS[ballId].name}捕捉 #${other.id} ${content.species[other.speciesId].name}(成功率 ${prev.probability}%)`,
                    action: { type: 'Capture', unitId: unit.id, targetUnitId: other.id, ballId },
                    meta: { probability: prev.probability, speciesId: other.speciesId },
                  });
                }
              }
            }
          }
        }
        // Regular evolutions (including rare candy)
        const tileIndex = hexToIndex(unit.position, view.map);
        const biome = tileIndex === null ? null : (view.map.tiles[tileIndex] ?? null);
        for (const evo of evolutionOptions(content, unit.speciesId)) {
          if (stonePaths.some(p => p.fromSpeciesId === unit.speciesId && p.intoSpeciesId === evo.speciesId)) continue;
          if (evolutionBlocker(content, evo, { generation: gen, round: view.round, biome })) continue;
          if (evo.requiresTraining && !player.research.unlockedIds.includes('training')) continue;
          const baseGold = evolutionGold(player, evo.gold);
          const candy = unit.xp < evo.xp ? candyGold(view, player, view.eraProgression, content.species[unit.speciesId].stage, baseGold) : null;
          const costGold = unit.xp >= evo.xp ? baseGold : candy;
          if (costGold !== null && player.gold >= costGold) {
            evolutions.push({
              label: `进化为 ${content.species[evo.speciesId].name}(${costGold}金${unit.xp < evo.xp ? '·神奇糖果' : ''})`,
              action: { type: 'Evolve', unitId: unit.id, intoSpeciesId: evo.speciesId },
            });
          }
        }
        // Stone evolutions
        for (const path of stonePaths) {
          if (path.fromSpeciesId !== unit.speciesId) continue;
          if (unit.xp < path.requiredXp) continue;
          if (!generationAllows(content, player, view.eraProgression, path.intoSpeciesId)) continue;
          if ((exp?.world.player?.stoneInventory[path.stoneId] ?? 0) <= 0) continue;
          evolutions.push({
            label: `使用${WORLD_DEFINITIONS.stones[path.stoneId].name}进化为 ${content.species[path.intoSpeciesId].name}`,
            action: { type: 'UseEvolutionStone', unitId: unit.id, intoSpeciesId: path.intoSpeciesId, stoneId: path.stoneId },
          });
        }
        // Clear nests
        if (!embarked) {
          for (const nest of exp?.world.nests ?? []) {
            if (hexDistance(unit.position, nest.position, view.map) <= range) {
              nests.push({
                label: `清剿暴走巢穴 #${nest.id}(HP ${nest.hp}/${nest.maxHp})`,
                action: { type: 'ClearNest', unitId: unit.id, nestId: nest.id },
              });
            }
          }
          // Harvest resources
          const hereIndex = hexToIndex(unit.position, view.map);
          for (const res of exp?.world.resources ?? []) {
            if (res.remaining <= 0 || res.tileIndex !== hereIndex) continue;
            const improved = (exp?.improvements?.tiles ?? []).some(t => t.tileIndex === res.tileIndex);
            const inOwn = ownCities.some(c => hexDistance(c.position, res.position, view.map) <= workRadius(c));
            if (improved || (res.kind === 'berry' && !ownCities.some(c => hexDistance(c.position, res.position, view.map) <= 3))) continue;
            if (inOwn) continue;
            harvests.push({
              label: `采集 ${res.definitionId} (${res.kind})`,
              action: { type: 'HarvestResource', unitId: unit.id, tileIndex: res.tileIndex },
            });
          }
          // Pillage
          const pil = viewPillage(view, unit.id);
          if (pil) {
            pillage = {
              label: `掠夺 ${pil.kind}(+${pil.reward.amount} ${pil.reward.kind})`,
              action: { type: 'PillageImprovement', unitId: unit.id },
            };
          }
        }
        // Gold sinks: SpecialTraining
        const stQuote = viewGoldSinkQuote(view, { type: 'SpecialTraining', unitId: unit.id }, content);
        if (stQuote.ok) {
          goldSinks.push({ label: `特训 +XP (${stQuote.gold}金)`, action: { type: 'SpecialTraining', unitId: unit.id } });
        }
        // Contest season entry
        if (viewContestEntryBlocker(view, unit.id, content) === null) {
          const catNote = exp?.contestSeasons?.category ? `，主题:${exp.contestSeasons.category}` : '';
          goldSinks.push({
            label: `报名华丽大赛赛季巡演（免费·每季限1只·消耗本单位行动点${catNote}）`,
            action: { type: 'EnterContest', unitId: unit.id },
            meta: { costGold: 0, limitPerSeason: 1, consumesAction: true },
          });
        }
      } else if (unit.role === 'settler') {
        if (isVisibleValidCitySite(view, unit.position, options.rejectedCitySites)) {
          foundCity = { label: `在 (${unit.position.q},${unit.position.r}) 建立城市`, action: { type: 'FoundCity', unitId: unit.id } };
        }
      } else if (unit.role === 'builder' && !embarked) {
        for (const opt of improvementOptions(view, unit.id, content)) {
          improvements.push({
            label: `建造「${IMPROVEMENTS[opt.kind].name}」于地块 #${opt.tileIndex}`,
            action: { type: 'ImproveTile', unitId: unit.id, tileIndex: opt.tileIndex, kind: opt.kind },
          });
        }
        for (const tileIndex of viewRepairs(view, unit.id, content)) {
          repairs.push({
            label: `修复改良地块 #${tileIndex}`,
            action: { type: 'RepairImprovement', unitId: unit.id, tileIndex },
          });
        }
      } else if (unit.role === 'trader') {
        for (const dest of tradeDestinations(view, unit.id)) {
          if (!dest.reason) {
            tradeRoutes.push({
              label: `开通商路至己方城市 #${dest.cityId}`,
              action: { type: 'EstablishTradeRoute', unitId: unit.id, toCityId: dest.cityId },
            });
          }
        }
      }
    }

    // Sanctuary establish (can be any map unit standing on unowned sanctuary with >= 80 gold)
    if (player.gold >= CIVILIZATION_CONTENT.sanctuaries.establishmentCost) {
      for (const site of exp?.civilization.sanctuaries ?? []) {
        if (site.ownerId === null && hexDistance(unit.position, site.position, view.map) === 0) {
          sanctuaryEstablish = {
            label: `建立圣所「${site.name}」(${CIVILIZATION_CONTENT.sanctuaries.establishmentCost}金)`,
            action: { type: 'EstablishSanctuary', siteId: site.id, unitId: unit.id },
          };
        }
      }
    }

    // Non-AP unit actions for Pokémon: promotions, era abilities, TMs, stances
    if (unit.kind === 'pokemon') {
      const promoRec = exp?.promotions?.units[unit.id];
      if (pendingPromotions(promoRec) >= 1) {
        const owned = traitsOf(view, unit.id);
        for (const trait of PROMOTION_TRAIT_IDS) {
          if (owned.includes(trait)) continue;
          promotions.push({
            label: `晋升特质「${PROMOTION_TRAITS[trait].name}」(${PROMOTION_TRAITS[trait].summary})`,
            action: { type: 'PromoteUnit', unitId: unit.id, trait },
          });
        }
      }
      // Era abilities
      const era = exp?.eraAbilities;
      const stock = exp?.essences?.stock;
      if (era && stock) {
        const ess = primaryEssence(unit, content);
        const st = era.units[unit.id] ?? {};
        if (ess) {
          if (era.unlocked.includes('mega') && canMega(unit, content) && !st.mega && era.own.megaUnitId === null && stock[ess] >= ERA_ABILITY_RULES.megaCost) {
            eraAbilities.push({ label: `${ERA_ABILITIES.mega.name}(${ERA_ABILITY_RULES.megaCost}${ESSENCES[ess].name})`, action: { type: 'MegaEvolve', unitId: unit.id } });
          }
          if (era.unlocked.includes('zMove') && !st.zPrimed && view.round >= era.own.zReadyAtRound && stock[ess] >= ERA_ABILITY_RULES.zCost) {
            eraAbilities.push({ label: `${ERA_ABILITIES.zMove.name}(${ERA_ABILITY_RULES.zCost}${ESSENCES[ess].name})`, action: { type: 'PrimeZMove', unitId: unit.id } });
          }
          if (era.unlocked.includes('dynamax') && (st.dynamaxUntilRound ?? 0) < view.round && view.round >= era.own.dynamaxReadyAtRound && stock[ess] >= ERA_ABILITY_RULES.dynamaxCost) {
            eraAbilities.push({ label: `${ERA_ABILITIES.dynamax.name}(${ERA_ABILITY_RULES.dynamaxCost}${ESSENCES[ess].name})`, action: { type: 'Dynamax', unitId: unit.id } });
          }
        }
        if (era.unlocked.includes('tera') && !st.tera && era.own.teraUnitId === null) {
          for (const typeId of Object.keys(TYPE_ESSENCE) as TypeId[]) {
            if (stock[TYPE_ESSENCE[typeId]] >= ERA_ABILITY_RULES.teraCost) {
              eraAbilities.push({ label: `太晶化(${typeId})`, action: { type: 'Terastallize', unitId: unit.id, typeId } });
              break; // list one sample to keep output compact
            }
          }
        }
      }
      if (exp?.raids?.active?.max && viewRaidDynamaxBlocker(view, unit.id, content) === null) {
        eraAbilities.push({ label: '团体战极巨化（免费）', action: { type: 'RaidDynamax', unitId: unit.id } });
      }
      // TeachMove (free or affordable TMs, up to 3 samples to keep compact)
      let tmAdded = 0;
      for (const typeId of tmTypes) {
        const tmQuote = viewGoldSinkQuote(view, { type: 'TeachMove', unitId: unit.id, typeId }, content);
        if (tmQuote.ok && tmAdded < 3) {
          goldSinks.push({
            label: `教授学习器 ${typeId}(${tmQuote.free ? '免费' : `${tmQuote.gold}金`})`,
            action: { type: 'TeachMove', unitId: unit.id, typeId },
          });
          tmAdded++;
        }
      }
      // Stances (v28 only)
      if (usesV28(view)) {
        if (unit.actionLeft && unit.stance !== 'fortify') stances.push({ label: '驻守防御(fortify)', action: { type: 'SetStance', unitId: unit.id, stance: 'fortify' } });
        if (unit.stance) stances.push({ label: '解除姿态(none)', action: { type: 'SetStance', unitId: unit.id, stance: 'none' } });
      }
    }

    const move = summarizeMoveDestinations(view, unit, content, moveCtx, options.rejectedCitySites);
    const hasAny = attacks.length || captures.length || foundCity || evolutions.length || improvements.length || repairs.length
      || pillage || tradeRoutes.length || nests.length || harvests.length || sanctuaryEstablish || promotions.length
      || eraAbilities.length || goldSinks.length || stances.length || move;

    if (hasAny) {
      unitsCatalog.push({
        unitId: unit.id,
        name: def.name,
        kind: unit.kind,
        role: unit.kind === 'pokemon' ? content.species[unit.speciesId].role : unit.role,
        pos: unit.position,
        actionLeft: unit.actionLeft,
        movesLeft,
        attacks,
        captures,
        foundCity,
        evolutions,
        improvements,
        repairs,
        pillage,
        tradeRoutes,
        nests,
        harvests,
        sanctuaryEstablish,
        promotions,
        eraAbilities,
        goldSinks,
        stances,
        move,
      });
    }
  }

  // 6. Cities
  const citiesCatalog: LegalCityActions[] = [];
  const badges = viewBadges(view);
  const projectsDone = viewProjectsDone(view);
  const leaderKit = player.leaderId ? LEADER_KITS[player.leaderId] : null;
  const ownsAnySanctuary = (exp?.civilization.sanctuaries ?? []).some(s => s.ownerId === view.playerId);
  const unlockedDistrictIds = exp?.districts
    ? DISTRICT_IDS.filter(distId => player.research.unlockedIds.includes(districtTech(distId)))
    : [];
  const distInput = unlockedDistrictIds.length > 0 ? districtViewInput(view) : null;

  for (const city of ownCities) {
    const hallShare = exp?.contests?.own.building[city.id] !== undefined ? Math.max(1, Math.floor(city.yields.production / 2)) : 0;
    const prodRate = Math.max(0, city.yields.production - hallShare);
    const costOf = (item: ProductionItem) => item.kind === 'legend'
      ? viewLegendCost(view, item.defId, content)
      : productionCost(item, content, policy.trainingDiscountPercent, leaderEffects(player.leaderId).settlerDiscountPercent, projectsDone);
    const turnsOf = (cost: number) => prodRate > 0 ? Math.max(1, Math.ceil(cost / prodRate)) : null;

    const productionOptions: LegalCityActions['productionOptions'] = [];
    const pushProd = (label: string, item: ProductionItem, effect?: string) => {
      const cost = costOf(item);
      productionOptions.push({
        label,
        item,
        cost,
        turnsEst: turnsOf(cost),
        ...(effect ? { effect } : {}),
        sampleAction: { type: 'SetProductionQueue', cityId: city.id, orders: [{ item }] },
      });
    };

    // Buildings
    for (const id of Object.keys(content.buildings) as BuildingId[]) {
      const def = content.buildings[id];
      if (def.cost === null || city.buildingIds.includes(id)) continue;
      if (def.requiredTech && !player.research.unlockedIds.includes(def.requiredTech)) continue;
      const eff = formatYieldEffect({ ...def.yields, trainedXp: def.trainedXp });
      pushProd(`建筑:${def.name}`, { kind: 'building', defId: id }, eff || undefined);
    }
    // Logistics
    pushProd('职能:开拓队(settler)', { kind: 'logistics', defId: 'settler' }, '建立新城市（需距已有城≥4格）');
    if (usesBuilders(view)) pushProd('职能:工匠(builder)', { kind: 'logistics', defId: 'builder' }, '改良地块与建造矿场');
    if (exp?.cityNetwork && city.buildingIds.includes(CITY_NETWORK_RULES.trader.building)) {
      pushProd('职能:商队(trader)', { kind: 'logistics', defId: 'trader' }, '开通国内商路增加粮食与金币');
    }
    // Trainable Pokémon (check deployment tile existence too; cache by terrain/role capability per city)
    const deployCache = new Map<string, boolean>();
    for (const speciesId of trainableSpeciesIds(player, view.gameplayVersion, content, view.eraProgression)) {
      const s = content.species[speciesId];
      if (s.role === 'fast' && !player.research.unlockedIds.includes('riding')) continue;
      if (classTrainingBlocker(view, player, view.eraProgression, badges, speciesId, content)) continue;
      const deployKey = `${s.terrain.join(',')}|${s.role === 'naval' ? 'N' : s.typeId === 'flying' ? 'F' : 'G'}`;
      let canDeploy = deployCache.get(deployKey);
      if (canDeploy === undefined) {
        canDeploy = deploymentTileExists(view.map as Parameters<typeof deploymentTileExists>[0], city.position, { kind: 'pokemon', speciesId }, content);
        deployCache.set(deployKey, canDeploy);
      }
      if (!canDeploy) continue;
      pushProd(`宝可梦:${s.name}(${s.role}, 攻${s.attack}/防${s.defense})`, { kind: 'pokemon', defId: speciesId });
    }
    // Districts (top valid tiles per district kind; only scan tiles within workRadius in ascending tileIndex order)
    if (distInput) {
      const ownedDistrictKinds = new Set<string>();
      let ownedDistrictCount = 0;
      for (const item of distInput.completed) {
        if (item.cityId === city.id) { ownedDistrictCount++; ownedDistrictKinds.add(item.kind); }
      }
      for (const item of distInput.projects) {
        if (item.cityId === city.id) { ownedDistrictCount++; ownedDistrictKinds.add(item.kind); }
      }
      if (ownedDistrictCount < 2) {
        const radius = workRadius(city);
        const candidateSet = new Set<number>();
        for (let dr = -radius; dr <= radius; dr++) {
          const dqMin = Math.max(-radius, -dr - radius);
          const dqMax = Math.min(radius, -dr + radius);
          for (let dq = dqMin; dq <= dqMax; dq++) {
            if (dq === 0 && dr === 0) continue;
            const idx = hexToIndex({ q: city.position.q + dq, r: city.position.r + dr }, view.map);
            if (idx !== null) candidateSet.add(idx);
          }
        }
        const candidateTiles = [...candidateSet].sort((a, b) => a - b);
        for (const distId of unlockedDistrictIds) {
          if (ownedDistrictKinds.has(distId)) continue;
          const dDef = DISTRICTS[distId];
          const dEff = `${formatYieldEffect(dDef.base)}（邻接加成）`;
          let found = 0;
          for (const tileIndex of candidateTiles) {
            if (districtBlocker(distInput, city.id, distId, tileIndex) !== null) continue;
            const pos = indexToHex(tileIndex, view.map);
            pushProd(`设施区:${dDef.name}@(${pos.q},${pos.r})`, { kind: 'district', defId: distId, tileIndex }, dEff);
            found++;
            if (found >= MAX_DISTRICT_SITES_PER_KIND) break;
          }
        }
      }
    }
    // Legend wonders
    for (const legendId of buildableLegendsInView(view, city.id)) {
      const lw = LEGEND_WONDERS[legendId];
      const lwEff = `${lw.wonderName}${formatYieldEffect(lw.cityYield) ? ` · ${formatYieldEffect(lw.cityYield)}` : ''}`;
      pushProd(`传说奇观:${lw.name}`, { kind: 'legend', defId: legendId }, lwEff);
    }
    // City projects
    for (const projId of CITY_PROJECT_IDS) {
      if (cityProjectBlocker(viewCityProjectInput(view, city, content), projId) === null) {
        pushProd(`城市计划:${CITY_PROJECT_INFO[projId].name}`, { kind: 'project', defId: projId }, `需${CITY_PROJECT_INFO[projId].needs}`);
      }
    }

    // BuyBall
    const buyBalls: LegalActionEntry[] = [];
    if (player.research.unlockedIds.includes('domestication')) {
      for (const ballId of ['pokeBall', 'greatBall'] as BallId[]) {
        const ball = content.balls[ballId];
        if (!player.research.unlockedIds.includes(ball.requiredTech)) continue;
        const price = ballPrice(ball.goldCost, policy.ballDiscount);
        if (player.gold >= price) {
          buyBalls.push({ label: `购买 ${BALLS[ballId].name} x1 (${price}金)`, action: { type: 'BuyBall', cityId: city.id, ballId, quantity: 1 } });
        }
      }
    }

    // BuildGym
    const buildGyms: LegalActionEntry[] = [];
    if (exp?.essences && city.capturedAtRound !== view.round && treeGateOpen(player, 'gym')
      && !exp.essences.gyms.some(g => g.cityId === city.id) && player.gold >= ESSENCE_RULES.gymGoldCost) {
      for (const ess of ESSENCE_IDS) {
        if (exp.essences.stock[ess] >= ESSENCE_RULES.gymEssenceCost) {
          buildGyms.push({
            label: `建造${ESSENCES[ess].name}道馆(${ESSENCE_RULES.gymGoldCost}金 + ${ESSENCE_RULES.gymEssenceCost}精华)`,
            action: { type: 'BuildGym', cityId: city.id, essence: ess },
          });
        }
      }
    }

    // BuildContestHall
    let buildContestHall: LegalActionEntry | null = null;
    if (exp?.contests && treeGateOpen(player, 'contestHall') && player.gold >= CONTEST_RULES.hallGold
      && !exp.contests.own.halls.includes(city.id) && exp.contests.own.building[city.id] === undefined) {
      const hallPerRound = Math.max(1, Math.floor(city.yields.production / 2));
      const hallTurns = Math.max(1, Math.ceil(CONTEST_RULES.hallCost / hallPerRound));
      buildContestHall = {
        label: `建造华丽大赛馆(${CONTEST_RULES.hallGold}金 · 建设期间分流50%产能共需${CONTEST_RULES.hallCost}产，约${hallTurns}轮)`,
        action: { type: 'BuildContestHall', cityId: city.id },
        meta: { goldCost: CONTEST_RULES.hallGold, prodCost: CONTEST_RULES.hallCost, prodDivertedPerRound: hallPerRound, turnsEst: hallTurns },
      };
    }

    // MakeOffering
    const offerings: LegalActionEntry[] = [];
    const hasShrine = ownsAnySanctuary
      || Boolean(exp?.essences?.gyms.some(g => g.cityId === city.id))
      || Boolean(exp?.contests?.own.halls.includes(city.id));
    if (exp?.civilization && hasShrine && !exp.civilization.player.offeredThisRoundByCity[city.id]) {
      if (city.food >= CIVILIZATION_CONTENT.offering.foodCost) {
        offerings.push({ label: `供奉食物(${CIVILIZATION_CONTENT.offering.foodCost}食物 → +${CIVILIZATION_CONTENT.offering.points}供奉点，每城每轮限1次)`, action: { type: 'MakeOffering', cityId: city.id, resource: 'food' } });
      }
      if (player.gold >= CIVILIZATION_CONTENT.offering.goldCost) {
        offerings.push({ label: `供奉金币(${CIVILIZATION_CONTENT.offering.goldCost}金币 → +${CIVILIZATION_CONTENT.offering.points}供奉点，每城每轮限1次)`, action: { type: 'MakeOffering', cityId: city.id, resource: 'gold' } });
      }
    }

    // OfferToOverlord
    const overlordOfferings: LegalActionEntry[] = [];
    for (const ov of exp?.world.overlords ?? []) {
      if (ov.lastOfferRound === view.round) continue;
      if (hexDistance(city.position, ov.position, view.map) > WORLD_DEFINITIONS.overlords.reach) continue;
      if (city.food >= WORLD_DEFINITIONS.overlords.foodCost) {
        overlordOfferings.push({ label: `向霸主 #${ov.id} 供奉食物(${WORLD_DEFINITIONS.overlords.foodCost}食物，每霸主每轮限1次)`, action: { type: 'OfferToOverlord', overlordId: ov.id, cityId: city.id, currency: 'food' } });
      }
      if (player.gold >= WORLD_DEFINITIONS.overlords.goldCost) {
        overlordOfferings.push({ label: `向霸主 #${ov.id} 供奉金币(${WORLD_DEFINITIONS.overlords.goldCost}金，每霸主每轮限1次)`, action: { type: 'OfferToOverlord', overlordId: ov.id, cityId: city.id, currency: 'gold' } });
      }
    }

    // RushProduction
    let rushProduction: LegalActionEntry | null = null;
    const rushQuote = viewGoldSinkQuote(view, { type: 'RushProduction', cityId: city.id }, content);
    if (rushQuote.ok) {
      const headOrder = city.queue[0];
      const remProd = headOrder ? Math.max(0, costOf(headOrder.item) - headOrder.progress) : 0;
      const alreadyFinishesThisRound = headOrder !== undefined && prodRate > 0 && remProd <= prodRate;
      rushProduction = {
        label: `金币加急当前生产(${rushQuote.gold}金${alreadyFinishesThisRound ? ' · 注意：本轮末已可自然完工，加急仅转溢出产能' : ''})`,
        action: { type: 'RushProduction', cityId: city.id },
        ...(alreadyFinishesThisRound ? { meta: { finishesNaturallyThisRound: true } } : {}),
      };
    }

    // SummonWeather
    const weather: LegalActionEntry[] = [];
    if (exp?.eraAbilities?.unlocked.includes('weather') && exp.essences && view.round >= exp.eraAbilities.own.weatherReadyAtRound) {
      for (const wId of WEATHER_IDS) {
        const ess = WEATHERS[wId].essence;
        if (exp.essences.stock[ess] >= ERA_ABILITY_RULES.weatherCost) {
          weather.push({ label: `召唤天气「${WEATHERS[wId].name}」`, action: { type: 'SummonWeather', cityId: city.id, weather: wId } });
        }
      }
    }

    // Governors (v28 only)
    const governors: LegalActionEntry[] = [];
    const govLedger = exp?.governors;
    if (govLedger) {
      const seated = GOVERNOR_IDS.find(id => govLedger.governors[id]?.cityId === city.id);
      if (seated) {
        const item = govLedger.governors[seated]!;
        if (item.level < GOVERNOR_RULES.maxLevel && govLedger.points >= promoteCost(item.level)) {
          governors.push({ label: `晋升馆主「${GOVERNORS[seated].name}」`, action: { type: 'PromoteGovernor', governorId: seated } });
        }
      } else {
        for (const id of GOVERNOR_IDS) {
          const existing = govLedger.governors[id];
          if (existing !== undefined || govLedger.points >= GOVERNOR_RULES.recruitCost) {
            governors.push({ label: `${existing ? '派驻' : '招募'}馆主「${GOVERNORS[id].name}」`, action: { type: 'AppointGovernor', governorId: id, cityId: city.id } });
          }
        }
      }
    }

    // Leader city actions
    const leaderCityActions: LegalActionEntry[] = [];
    if (leaderKit && exp?.leaders && city.capturedAtRound !== view.round) {
      if (player.gold >= 90 && !exp.leaders.uniqueCityIds.includes(city.id)) {
        leaderCityActions.push({ label: `建造领袖建筑「${leaderKit.building}」(90金)`, action: { type: 'BuildLeaderBuilding', cityId: city.id } });
      }
      if (player.gold >= 100 && exp.leaders.recruited < 3 && player.research.unlockedIds.includes('training')) {
        const uSpec = leaderUnitFor(content, player.leaderId!, leaderKit.unit);
        if (deploymentTileExists(view.map as Parameters<typeof deploymentTileExists>[0], city.position, { kind: 'pokemon', speciesId: uSpec }, content)) {
          leaderCityActions.push({ label: `招募领袖专属单位「${content.species[uSpec].name}」(100金)`, action: { type: 'RecruitLeaderUnit', cityId: city.id } });
        }
      }
    }

    citiesCatalog.push({
      cityId: city.id,
      name: `城市 #${city.id}`,
      queueLength: city.queue.length,
      productionOptions,
      buyBalls,
      buildGyms,
      buildContestHall,
      offerings,
      overlordOfferings,
      rushProduction,
      weather,
      reclaim: null,
      governors,
      leaderCityActions,
    });
  }

  // Reclaim neutral cities (global)
  if (exp?.bonds && player.gold >= BOND_RECLAIM.gold) {
    for (const city of view.cities) {
      if (city.ownerId !== null) continue;
      if (ownCities.some(own => hexDistance(own.position, city.position, view.map) <= Math.max(BOND_RECLAIM.range, workRadius(own)))) {
        global.push({ label: `和平收复中立营地 #${city.id}(${BOND_RECLAIM.gold}金)`, action: { type: 'ReclaimCity', cityId: city.id } });
      }
    }
  }

  // 7. Diplomacy
  for (const civ of view.civilizations) {
    if (civ.id === view.playerId || civ.eliminated) continue;
    const pair = view.diplomacy.find(p => (p.a === view.playerId && p.b === civ.id) || (p.b === view.playerId && p.a === civ.id));
    const rel = exp?.civilization.relations.find(r => r.targetPlayerId === civ.id);
    if (pair) {
      const allied = rel?.allianceSinceRound !== null && rel?.allianceSinceRound !== undefined;
      if (pair.status === 'peace' && !allied && view.round >= pair.cooldownUntilRound) {
        diplomacy.push({ label: `向文明 ${civ.id} 宣战`, action: { type: 'DeclareWar', targetPlayerId: civ.id } });
      }
      if (pair.status === 'war' && !pair.proposal && view.round - pair.changedAtRound >= 5
        && (pair.rejectedAtRound[view.playerId] === undefined || view.round - pair.rejectedAtRound[view.playerId] >= 5)) {
        diplomacy.push({ label: `向文明 ${civ.id} 提议停战`, action: { type: 'MakePeace', targetPlayerId: civ.id } });
      }
      // v28 Denounce
      if (exp?.grievances && pair.status === 'peace') {
        const last = exp.grievances.denounced.find(d => d.actorId === view.playerId && d.targetId === civ.id);
        if (!last || view.round - last.round >= GRIEVANCE_RULES.denounceCooldown) {
          diplomacy.push({ label: `谴责文明 ${civ.id}`, action: { type: 'Denounce', targetPlayerId: civ.id } });
        }
      }
    }
    if (rel && rel.atPeace && !rel.targetEliminated) {
      const canPropose = (last: number | null, rejected: number | null) =>
        view.round > (last ?? -Infinity) + CIVILIZATION_CONTENT.diplomacy.rejectionCooldownRounds
        && view.round > (rejected ?? -Infinity) + CIVILIZATION_CONTENT.diplomacy.rejectionCooldownRounds;
      if (rel.allianceSinceRound === null && rel.allianceProposal === null && view.round >= rel.betrayalCooldownUntilRound
        && canPropose(rel.allianceLastProposalRound, rel.allianceLastRejectedRound)) {
        diplomacy.push({ label: `向文明 ${civ.id} 提议同盟`, action: { type: 'ProposeAlliance', targetPlayerId: civ.id } });
      }
      if (rel.allianceSinceRound !== null) {
        diplomacy.push({ label: `解散与文明 ${civ.id} 的同盟`, action: { type: 'DissolveAlliance', targetPlayerId: civ.id } });
        if (player.gold >= CIVILIZATION_CONTENT.diplomacy.betrayalGoldCost) {
          diplomacy.push({ label: `背叛同盟文明 ${civ.id}(${CIVILIZATION_CONTENT.diplomacy.betrayalGoldCost}金)`, action: { type: 'BetrayAlliance', targetPlayerId: civ.id } });
        }
      }
      if (rel.tradeSinceRound === null && rel.tradeProposal === null && canPropose(rel.tradeLastProposalRound, rel.tradeLastRejectedRound)) {
        diplomacy.push({ label: `向文明 ${civ.id} 提议贸易`, action: { type: 'ProposeTrade', targetPlayerId: civ.id } });
      }
      // GiftBerry
      if (rel.tradeSinceRound !== null && exp?.rareBerries) {
        const ready = (exp.rareBerries.lastGiftRoundByTarget?.[civ.id] ?? -Infinity) + RARE_BERRY_RULES.giftCooldown <= view.round;
        if (ready) {
          for (const berry of RARE_BERRY_IDS) {
            if ((exp.rareBerries.owned[berry] ?? 0) >= 2) {
              diplomacy.push({ label: `赠送稀有树果「${RARE_BERRIES[berry].name}」给文明 ${civ.id}`, action: { type: 'GiftBerry', targetPlayerId: civ.id, berry } });
            }
          }
        }
      }
    }
  }

  // 8. Global actions: Leader active, Faith, Contests, Phantoms, Challenges, Championship, RushRecovery
  if (leaderKit && exp?.leaders && view.round >= exp.leaders.readyAtRound && player.gold >= 20) {
    global.push({ label: `发动领袖主动技「${leaderKit.active}」(20金 · ${leaderKit.description})`, action: { type: 'UseLeaderAbility' } });
  }
  if (exp?.faith && exp.civilization) {
    const mineFaith = exp.faith.faiths.find(f => f.founderId === view.playerId);
    const offering = exp.civilization.player;
    if (!mineFaith && offering.lifetimeOfferings >= FAITH_RULES.foundLifetime && offering.offeringPoints >= FAITH_RULES.foundCost) {
      const freeLegends = LEGEND_IDS.filter(id => !exp.faith!.faiths.some(f => f.legend === id));
      for (const legend of freeLegends) {
        const tenets: TenetId[] = ['missionaries', 'pilgrims'];
        global.push({
          label: `创立传说信仰「${LEGENDS[legend].name}」(可选2条教义：${TENET_IDS.join('/')})`,
          action: { type: 'FoundFaith', legend: legend as LegendId, tenets },
          meta: { availableTenets: TENET_IDS },
        });
      }
    } else if (mineFaith) {
      const spreadCost = FAITH_RULES.spreadCost - (mineFaith.tenets.includes('missionaries') ? 5 : 0);
      if (offering.offeringPoints >= spreadCost) {
        const candidateCities = [...ownCities.map(c => ({ id: c.id, ownerId: c.ownerId, position: c.position })),
          ...knownCities(view).filter(c => c.ownerId !== null && c.ownerId !== view.playerId)];
        const seenCity = new Set<number>();
        for (const city of candidateCities) {
          if (seenCity.has(city.id) || city.ownerId === null) continue;
          seenCity.add(city.id);
          if (exp.faith.cityFaith[city.id] === view.playerId) continue;
          if (!ownCities.some(own => hexDistance(own.position, city.position, view.map) <= FAITH_RULES.spreadRange)) continue;
          const pressure = exp.faith.ownPressure[city.id] ?? 0;
          global.push({
            label: `向城市 #${city.id}(文明${city.ownerId}, 压力 ${pressure}/${FAITH_RULES.convertAt}) 传播信仰(${spreadCost}供奉点)`,
            action: { type: 'SpreadFaith', cityId: city.id },
          });
        }
      }
    }
  }
  if (exp?.contests && exp.contests.own.halls.length > 0 && view.round >= exp.contests.own.showReadyAtRound && player.gold >= CONTEST_RULES.showGold) {
    global.push({ label: `举办华丽大赛(${CONTEST_RULES.showGold}金)`, action: { type: 'HoldContest' } });
  }
  if (exp?.civilization && !usesV28(view)) {
    const civP = exp.civilization.player;
    if (civP.offeringPoints >= civP.nextPhantomCost) {
      for (const def of CIVILIZATION_CONTENT.phantoms.definitions) {
        if (!civP.summonedPhantomIds.includes(def.id) && !civP.hallOfFame.includes(def.id)) {
          global.push({ label: `召唤${def.name}(${civP.nextPhantomCost}供奉点 · ${def.description})`, action: { type: 'SummonPhantom', category: def.id } });
        }
      }
    }
    for (const phantomId of civP.activePhantoms) {
      const def = CIVILIZATION_CONTENT.phantoms.definitions.find(d => d.id === phantomId);
      if (phantomId === 'scientist') {
        if (player.research.techId !== null) global.push({ label: `发动${def?.name ?? phantomId}`, action: { type: 'ActivatePhantom', phantomId } });
      } else if (phantomId === 'merchant') {
        global.push({ label: `发动${def?.name ?? phantomId}`, action: { type: 'ActivatePhantom', phantomId } });
      } else if (phantomId === 'engineer' || phantomId === 'artist') {
        if (ownCities[0]) global.push({ label: `发动${def?.name ?? phantomId}(城市#${ownCities[0].id})`, action: { type: 'ActivatePhantom', phantomId, cityId: ownCities[0].id } });
      } else if (phantomId === 'general') {
        const ids = ownPokemon.slice(0, CIVILIZATION_CONTENT.phantoms.maximumGeneralUnits).map(u => u.id);
        if (ids.length) global.push({ label: `发动${def?.name ?? phantomId}`, action: { type: 'ActivatePhantom', phantomId, unitIds: ids } });
      }
    }
  }
  // Guardian challenges
  for (const site of exp?.civilization.sanctuaries ?? []) {
    if (site.ownerId !== view.playerId || site.guardianDefeated || (site.lastChallengeRound ?? -1) >= view.round) continue;
    const readyLocal = ownPokemon.filter(u => u.actionLeft === 1 && hexDistance(u.position, site.position, view.map) <= 2)
      .sort((a, b) => unitPowerEstimate(b, content) - unitPowerEstimate(a, content) || a.id - b.id);
    const onSite = readyLocal.find(u => hexDistance(u.position, site.position, view.map) === 0);
    if (onSite) {
      const team = [onSite, ...readyLocal.filter(u => u.id !== onSite.id)].slice(0, CIVILIZATION_CONTENT.sanctuaries.maximumChallengeUnits).map(u => u.id);
      global.push({ label: `挑战圣所守卫「${site.guardianName}」(战力 ${site.challengePower})`, action: { type: 'ChallengeGuardian', siteId: site.id, unitIds: team } });
    }
  }
  // Gym challenges & Elite Four
  const circuit = exp?.gymCircuit;
  if (circuit) {
    const myBadges = circuit.badges[view.playerId] ?? [];
    const reqSize = leaderTeamFor(myBadges.length, content).members;
    for (const gym of circuit.gyms) {
      if (myBadges.includes(gym.id)) continue;
      if ((circuit.readyAt[gym.id] ?? 0) > view.round) continue;
      const readyLocal = ownPokemon.filter(u => u.actionLeft === 1 && hexDistance(u.position, gym.position, view.map) <= GYM_RULES_V24.siteRange)
        .sort((a, b) => unitPowerEstimate(b, content) - unitPowerEstimate(a, content) || a.id - b.id);
      const onSite = readyLocal.find(u => hexDistance(u.position, gym.position, view.map) === 0);
      if (onSite && readyLocal.length >= reqSize) {
        const team = [onSite, ...readyLocal.filter(u => u.id !== onSite.id)].slice(0, reqSize).map(u => u.id);
        global.push({ label: `挑战巡回道馆 #${gym.id}(${gym.leader}, ${reqSize}v${reqSize})`, action: { type: 'ChallengeGym', gymId: gym.id, unitIds: team } });
      }
    }
    const readyAll = ownPokemon.filter(u => u.actionLeft === 1)
      .sort((a, b) => unitPowerEstimate(b, content) - unitPowerEstimate(a, content) || a.id - b.id);
    if (myBadges.length >= GYM_RULES_V24.gymCount && !circuit.eliteFour[view.playerId]?.won
      && view.round >= circuit.eliteFourReadyAt && readyAll.length >= GYM_RULES_V24.eliteFour.team) {
      global.push({
        label: '挑战四天王',
        action: { type: 'ChallengeEliteFour', unitIds: readyAll.slice(0, GYM_RULES_V24.eliteFour.team).map(u => u.id) },
      });
    }
  }
  // Rival duel: require full rival lineup visible so fog never causes invalid-team mismatches
  if (exp?.rivals) {
    const rivalTeam = viewRivalLineup(view);
    if (rivalTeam.length > 0 && rivalTeam.length === exp.rivals.activeUnitIds.length) {
      const candidates = ownPokemon.filter(u => u.actionLeft === 1)
        .sort((a, b) => unitPowerEstimate(b, content) - unitPowerEstimate(a, content) || a.id - b.id);
      const eligible = candidates.filter(u =>
        rivalTeam.some(r => hexDistance(u.position, r.position, view.map) <= 2)
        || ownCities.some(c => rivalTeam.some(r => hexDistance(c.position, r.position, view.map) <= 1) && hexDistance(u.position, c.position, view.map) <= 2));
      if (eligible.length >= rivalTeam.length) {
        const picked = eligible.slice(0, rivalTeam.length).map(u => u.id);
        if (viewRivalDuelBlocker(view, picked) === null) {
          global.push({ label: '与劲敌切磋(spar)', action: { type: 'ChallengeRival', unitIds: picked, stake: 'spar' } });
          global.push({ label: '与劲敌正式决斗(serious)', action: { type: 'ChallengeRival', unitIds: picked, stake: 'serious' } });
        }
      }
    }
  }
  // Championship registration: filter eliminated civs on the arena side AND respect core's atPeaceWithAll gate
  // (Core bug in src/core/civilization-model.ts:355 does not filter eliminated civs yet; once fixed in core,
  //  exp.civilization.championship.atPeaceWithAll flips to true and arena immediately emits RegisterChampionshipTeam.)
  const eliminatedIds = new Set(view.civilizations.filter(c => c.eliminated).map(c => c.id));
  const atPeaceAlive = !view.diplomacy.some(p => {
    if (p.status !== 'war') return false;
    if (p.a !== view.playerId && p.b !== view.playerId) return false;
    const otherId = p.a === view.playerId ? p.b : p.a;
    return !eliminatedIds.has(otherId);
  });
  const atPeaceCore = exp?.civilization.planning.atPeaceWithAll ?? atPeaceAlive;
  if (exp?.civilization && atPeaceAlive && atPeaceCore && ownPokemon.length >= CIVILIZATION_CONTENT.championship.teamSize) {
    const bestSix = [...ownPokemon].sort((a, b) => unitPowerEstimate(b, content) - unitPowerEstimate(a, content) || a.id - b.id)
      .slice(0, CIVILIZATION_CONTENT.championship.teamSize).map(u => u.id);
    const currentReg = exp.civilization.championship.registration?.unitIds ?? [];
    if (bestSix.join(',') !== currentReg.join(',')) {
      global.push({
        label: `报名/更新联盟大会 6 只阵容(下届第 ${exp.civilization.championship.nextRound} 轮)`,
        action: { type: 'RegisterChampionshipTeam', unitIds: bestSix },
      });
    }
  }
  // RushRecovery
  for (const rec of view.recoveringUnits) {
    if (rec.kind !== 'pokemon') continue;
    const q = viewGoldSinkQuote(view, { type: 'RushRecovery', unitId: rec.id }, content);
    if (q.ok) {
      global.push({ label: `加急恢复休养单位 #${rec.id} ${content.species[rec.speciesId].name}(${q.gold}金)`, action: { type: 'RushRecovery', unitId: rec.id } });
    }
  }

  return {
    urgent,
    research,
    governance: {
      charters,
      governments,
      policyPresets,
      policySlots: pol
        ? { military: pol.slots.military, economic: pol.slots.economic, wild: pol.slots.wild, unlocked: pol.unlockedPolicies, swapCost: pol.swapCost }
        : null,
    },
    units: unitsCatalog,
    cities: citiesCatalog,
    diplomacy,
    global,
    endTurn: { type: 'EndTurn' },
  };
}
