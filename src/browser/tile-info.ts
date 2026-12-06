import { exhaustedLine } from './encounter-ui.ts';
import { LANDMARKS, TERRAIN_RULES_V24 } from '../content/terrain.ts';
import { freshWater, isDeep, isHill, isLake, isLandmarkTile, isPeak, isPolarIce, isRiver, landmarkAt } from '../core/terrain.ts';
import { ROLE_POKEMON } from '../content/roles.ts';
import { LEGEND_WONDERS } from '../content/legend-wonders.ts';
import { legendEffectText } from './legend-panel.ts';
import { residentsFor, stoneEvolutionsFor } from '../content/roster.ts';
import { promotionMovement } from '../core/promotions.ts';
// Describes one map tile from the viewing player's knowledge only (PlayerView): terrain, yields,
// ownership and everything standing on it, each with a relation tone and a short "what can I do".
// Pure (no DOM): shared by the hover tooltip and the click inspector, and tested in Node.
import { promotionLine } from './promotion-panel.ts';
import { DISTRICTS } from '../content/districts.ts';
import { ESSENCES, BIOME_ESSENCE } from '../content/essences.ts';
import { CREW_SPECIALTIES, IMPROVEMENTS } from '../content/improvements.ts';
import { RARE_BERRIES, RARE_BERRY_RULES } from '../content/rare-berries.ts';
import type { RareBerryId } from '../content/rare-berries.ts';
import { SPECIES_NAMES } from '../content/species.ts';
import type { TypeId } from '../content/species.ts';
import { TYPE_NAMES } from '../content/type-names.ts';
import { unitDefinition, contentForView } from '../content/units.ts';
import { WORLD_DEFINITIONS } from '../content/world-systems.ts';
import type { BerryId, StoneId } from '../content/world-systems.ts';
import { CIVILIZATION_CONTENT } from '../content/civilization-systems.ts';
import { civAside } from '../content/civ-glossary.ts';
import { hexDistance, hexToIndex, indexToHex } from '../core/hex.ts';
import type { PlayerView } from '../core/model.ts';
import { maxUnitHp } from '../core/unit.ts';
import type { Yield } from '../content/economy.ts';
import { BIOME_DISPLAY } from './canvas.ts';
import { cityName } from './city-names.ts';
import { NEST_GROWTH_RULES, NEST_TIER_NAMES, nestTier } from '../core/nest-growth.ts';
import { tileYieldReader } from './tile-yields.ts';
import { rivalUnitNote, v24TileEntities } from './gym-panel.ts';
import { rivalTrailEntities } from './rival-tracker.ts';
import type { Command } from '../core/model.ts';
import { civName as civLabel } from './civ-names.ts';
import { rememberedCities, rememberedUnits } from './fog-memory.ts';
import { stanceText } from '../core/stances.ts';
import { roadText } from '../core/roads.ts';
import { DISASTER_NAMES, DISASTER_RULES, SOIL_NAMES, disasterEffectText } from '../core/disasters.ts';

/** own = yours; ally/peace/enemy = another civilization by relation; wild = wild Pokémon; neutral = no owner. */
export type Tone = 'own' | 'peace' | 'enemy' | 'neutral' | 'wild' | 'info';
/** `memory`: a city or another civilization's unit out of sight, as the viewer last saw it (never a live hidden position). */
export type TileEntity = { kind: 'city' | 'unit' | 'resource' | 'luxury' | 'nest' | 'overlord' | 'sanctuary' | 'legend' | 'improvement' | 'district' | 'construction' | 'landmark' | 'gym' | 'rival' | 'memory' | 'road' | 'disaster';
  tone: Tone; title: string; subtitle: string; lines: string[]; hint?: string; unitId?: number; cityId?: number;
  /** v24: an order the inspector offers (null command = shown disabled with `reason`). */
  action?: { label: string; command: Command['action'] | null; reason?: string } };
export type TileInfo = {
  index: number;
  /** null: never explored. */
  terrain: { name: string; moveCost: number; defense: string | null; essence: string; access: string } | null;
  visible: boolean;
  yields: Yield | null; workable: boolean;
  territory: { tone: Tone; text: string };
  workedBy: number | null;
  entities: TileEntity[];
};

const civName = (view: PlayerView, id: number) => civLabel(view, id);
export function relationTone(view: PlayerView, ownerId: number | null): Tone {
  if (ownerId === null) return 'neutral';
  if (ownerId === view.playerId) return 'own';
  const pair = view.diplomacy.find(item => item.a === Math.min(ownerId, view.playerId) && item.b === Math.max(ownerId, view.playerId));
  return pair?.status === 'war' ? 'enemy' : 'peace';
}
const RELATION_TEXT: Record<Tone, string> = { own: '你的', peace: '和平', enemy: '交战中', neutral: '中立', wild: '野生', info: '' };
const typeText = (types: readonly (TypeId | undefined)[]) => types.filter((type): type is TypeId => !!type).map(type => TYPE_NAMES[type]).join(' / ');
const ROLE_NAMES = { ranged: '远程', melee: '近战', scout: '侦察', fast: '快速', siege: '攻城', naval: '水面', air: '飞行' } as const;

export function describeTile(view: PlayerView, index: number): TileInfo {
  const content = contentForView(view);
  const biome = view.map.tiles[index] ?? null;
  const visible = view.visibleTileIds.includes(index);
  const hex = indexToHex(index, view.map);
  const at = (position: { q: number; r: number }) => hexToIndex(position, view.map) === index;
  const empty: TileInfo = { index, terrain: null, visible: false, yields: null, workable: false,
    territory: { tone: 'info', text: '尚未探索' }, workedBy: null, entities: [] };
  // v24 C: the own rival's warning is shown even on a tile not explored yet (the red “!” is drawn there).
  if (!biome) return { ...empty, entities: [...v24TileEntities(view, index).filter(entity => entity.kind === 'rival'), ...rivalTrailEntities(view, index)] };

  const essence = ESSENCES[BIOME_ESSENCE[biome]];
  const defense = biome === 'forest' || biome === 'mountain' ? `防守方受伤 ×0.8${biome === 'mountain' ? '；从山地出手 ×1.2' : ''}` : null;
  const access = biome === 'ocean' ? '水面、杰尼龟一系和飞行宝可梦可进入' : biome === 'volcano' ? '火系与飞行宝可梦可进入，开拓队不能' : '陆地单位和开拓队可进入';
  // v24: terrain features of explored tiles (hills, rivers, peaks, deep water, lakes, fresh water).
  const feature = terrainFeatureText(view, index);
  const terrain = { name: [BIOME_DISPLAY[biome].label, ...feature.names].join(' · '), moveCost: content.moveCosts[biome] + feature.moveExtra,
    defense: [defense, ...feature.defense].filter(Boolean).join('；') || null,
    essence: `${essence.name}精华（${essence.types.map(type => TYPE_NAMES[type]).join('、')}系在此防守受伤 ×0.9）`, access: feature.access ?? access };
  const yieldInfo = tileYieldReader(view)(index);

  const owners = view.territoryOwnerIds[index];
  const territory: TileInfo['territory'] = owners === null ? { tone: 'info', text: '领土情况未知' }
    : !owners.length ? { tone: 'neutral', text: '无主之地' }
    : owners.includes(view.playerId) ? { tone: 'own', text: owners.length > 1 ? '你的领土（与他国重叠）' : '你的领土' }
    : { tone: relationTone(view, owners[0]), text: `${owners.map(id => civName(view, id)).join('、')} 的领土` };
  const workedBy = view.economy.cities.find(city => city.workedTileIds.includes(index))?.id ?? null;

  const entities: TileEntity[] = [];
  const landmark = landmarkAt(view.map, index);
  if (landmark) {
    const definition = LANDMARKS[landmark];
    entities.push({ kind: 'landmark', tone: 'info', title: definition.name, subtitle: '自然地标',
      lines: [definition.effect, (() => { const residents = residentsFor(contentForView(view), landmark); return residents.length
        ? `常驻：${residents.map(id => SPECIES_NAMES[id]).join('、')}（附近刷新更常见）` : '常驻：本地区没有它的常驻宝可梦'; })()],
      hint: '地标格不可通行、不可耕作、不能建城；效果给城市耕作的相邻格。' });
  }
  const city = view.cities.find(item => at(item.position));
  if (city) {
    const tone = relationTone(view, city.ownerId), own = view.economy.cities.find(item => item.id === city.id);
    const capital = city.headquartersOf !== undefined && city.headquartersOf !== null;
    const combat = view.combat.cities[city.id];
    if (city.ownerId === null) {
      entities.push({ kind: 'city', tone, cityId: city.id, title: `${cityName(view, city.id, null)} · 中立营地`, subtitle: `脱离了原文明的城市${civAside('neutralCamp')}`,
        lines: [`HP ${combat?.hp ?? '未知'}`, '不属于任何文明，不产出也不能工作。'],
        hint: view.expansion?.bonds ? '在己方城市 6 格内可花 80 金和平收复；也可以攻打占领。' : '可以攻打占领。' });
    } else if (own) {
      entities.push({ kind: 'city', tone, cityId: city.id, title: `${cityName(view, city.id)}${capital ? ' · 首都' : ''}`, subtitle: '你的城市',
        lines: [`人口 ${own.population} · HP ${own.hp}`, `每轮 食物 ${own.yields.food} · 生产 ${own.yields.production} · 金币 ${own.yields.gold} · 科研 ${own.yields.research}`],
        hint: '点击城市打开生产与地块管理。' });
    } else {
      entities.push({ kind: 'city', tone, cityId: city.id, title: `${cityName(view, city.id, city.ownerId)}${capital ? ' · 首都' : ''}`, subtitle: `${civName(view, city.ownerId)} · ${RELATION_TEXT[tone]}`,
        lines: [`HP ${combat?.hp ?? '未知'}${combat ? ` · 反击攻击力 ${combat.counterAttack}` : ''}`, ...(capital ? ['首都被占领，该文明即出局。'] : [])],
        hint: tone === 'enemy' ? '交战中：可以用宝可梦攻击这座城市。' : '和平：需先在外交页面宣战才能攻击。' });
    }
  }
  // Phase 4 (docs/design/fullscreen-map.md): out of sight, the city and the other civilizations' units as last seen.
  if (!visible) {
    const remembered = rememberedCities(view).find(item => item.index === index);
    if (remembered) entities.push({ kind: 'memory', tone: relationTone(view, remembered.ownerId), cityId: remembered.cityId,
      title: `${cityName(view, remembered.cityId, remembered.ownerId)}${remembered.ownerId === null ? ' · 中立营地' : ''}${remembered.capital ? ' · 首都' : ''}`,
      subtitle: `${remembered.ownerId === null ? '中立' : remembered.ownerId === view.playerId ? '你的城市' : civName(view, remembered.ownerId)} · 第 ${remembered.round} 轮所见`,
      lines: ['在迷雾里：显示的是那一轮看到的样子，现在的主人和状态要走近才知道。'] });
    for (const ghost of rememberedUnits(view).filter(item => item.index === index)) {
      const name = ghost.unit.kind === 'pokemon' ? SPECIES_NAMES[ghost.unit.speciesId] : ROLE_POKEMON[ghost.unit.role].unitName;
      entities.push({ kind: 'memory', tone: relationTone(view, ghost.ownerId), title: `${name}（残影）`, subtitle: `${civName(view, ghost.ownerId)} · 第 ${ghost.round} 轮在这里见过`,
        lines: ['它当时在这一格，现在可能已经离开；这一格重新进入视野时残影会更新或消失。'] });
    }
  }
  const rampaging = new Set(view.expansion?.world.rampagingUnitIds ?? []);
  for (const unit of view.units.filter(item => at(item.position))) {
    const definition = unitDefinition(unit, content);
    const tone: Tone = unit.ownerId === null ? 'wild' : relationTone(view, unit.ownerId);
    if (unit.kind === 'logistics') {
      entities.push({ kind: 'unit', tone, unitId: unit.id, title: definition.name, subtitle: (unit.ownerId === null ? '野生' : unit.ownerId === view.playerId ? '你的单位' : `${civName(view, unit.ownerId)} · ${RELATION_TEXT[tone]}`) + civAside(unit.role),
        lines: [...(unit.stance ? [stanceText(unit)] : []), `${ROLE_POKEMON[unit.role].unitName}（${ROLE_POKEMON[unit.role].species}）：${ROLE_POKEMON[unit.role].job}，不能战斗。${unit.role === 'builder' && unit.charges !== undefined && unit.ownerId === view.playerId ? `还能建 ${unit.charges} 处。` : ''}`],
        hint: unit.ownerId === view.playerId ? { settler: '选中后点“建立城市”，或移动到别处。', builder: '选中后站到己方地块上，点改良按钮。', trader: '选中后走到另一座己方城市旁，开通商路。' }[unit.role] : tone === 'enemy' ? '交战中：没有战斗力，可以攻击。' : undefined });
      continue;
    }
    const species = content.species[unit.speciesId];
    const lines = [`${typeText([species.typeId, species.secondaryTypeId])} · ${ROLE_NAMES[species.role]} · 第 ${species.stage} 阶段`,
      `HP ${unit.hp}/${maxUnitHp(unit, content)} · 攻 ${species.attack} · 防 ${species.defense} · 移动 ${species.move + promotionMovement(view, unit.id)} · 射程 ${species.range}`];
    if (unit.enraged) lines.push('被激怒：下一次攻击伤害 ×1.2');
    if (unit.stance) lines.push(stanceText(unit));
    const exhausted = exhaustedLine(view, unit, content);
    if (exhausted) lines.push(exhausted);
    const promotion = promotionLine(view, unit.id);
    if (promotion) lines.push(promotion);
    let subtitle: string, hint: string | undefined;
    const rival = rivalUnitNote(view, unit.id);
    const raid = view.expansion?.raids?.active?.unitId === unit.id ? view.expansion.raids.active : null;
    if (rival) {
      subtitle = rival.subtitle; hint = rival.hint; lines.push(rival.line);
    } else if (raid) {
      // v26 raid boss; v27 ⑤ adds its shields and phase.
      subtitle = raid.max ? '极巨团体战首领' : '极巨巢穴首领';
      if (raid.max?.shields !== null && raid.max?.shields !== undefined) lines.push(`极巨护盾 ${raid.max.shields}/${raid.max.shieldMax} · 第 ${raid.max.phase === 2 ? '二' : '一'}阶段`);
      hint = raid.max ? '不能直接捕捉：贡献第一必得它，其他贡献 ≥ 10% 的文明各有一次捕捉机会。破盾手先打掉护盾，世界页看账本与奖励预览。'
        : '不能捕捉：伤害第一的文明得到它。世界页看伤害账本。';
    } else if (unit.ownerId === null) {
      subtitle = rampaging.has(unit.id) ? `暴走宝可梦 · 来自巢穴${civAside('rampaging')}` : '野生宝可梦';
      hint = rampaging.has(unit.id) ? '会主动攻击任何文明附近的单位和城市。击倒或捕捉它。'
        : `相邻时可用精灵球捕捉，HP 越低越容易${species.rare ? '（稀有，成功率减半）' : ''}；也可以攻击。`;
    } else if (unit.ownerId === view.playerId) {
      subtitle = '你的宝可梦'; hint = unit.actionLeft ? '本回合还能行动：点击选中它。' : '本回合已行动。';
    } else {
      subtitle = `${civName(view, unit.ownerId)} · ${RELATION_TEXT[tone]}`;
      hint = tone === 'enemy' ? '交战中：可以攻击；近战/快速型会阻挡你的移动。' : '和平：不能攻击，需先宣战。';
    }
    entities.push({ kind: 'unit', tone, unitId: unit.id, title: SPECIES_NAMES[unit.speciesId] + (unit.uniqueLeader ? ' · 领袖专属' : ''), subtitle, lines, hint });
  }

  const expansion = view.expansion;
  const luxury = expansion?.rareBerries?.deposits.find(item => item.tileIndex === index);
  if (luxury) {
    const berry = RARE_BERRIES[luxury.berry as RareBerryId], owned = (expansion!.rareBerries!.owned[luxury.berry as RareBerryId] ?? 0) > 0;
    entities.push({ kind: 'luxury', tone: 'info', title: `${berry.name} · 稀有树果`, subtitle: '奢侈品资源',
      lines: [`每拥有一种：满意度 +${RARE_BERRY_RULES.satisfactionPerType}/轮，所有城市羁绊 +${RARE_BERRY_RULES.bondPerType}/轮。`, `拥有 ${RARE_BERRY_RULES.festivalTypes} 种以上：每城食物 +1（庆典）。`, owned ? '你已拥有这种树果。' : '你还没有这种树果。'],
      hint: '让城市耕作这一格就算拥有。设施区不能建在这里。' });
  }
  const resource = expansion?.world.resources.find(item => item.tileIndex === index);
  if (resource?.kind === 'berry') {
    const berry = WORLD_DEFINITIONS.berries[resource.definitionId as BerryId];
    entities.push({ kind: 'resource', tone: 'info', title: berry.name, subtitle: '树果丛',
      lines: [`采集：食物 +${berry.food}（送到最近城市），满意度 +${berry.satisfaction}`, `剩余 ${resource.remaining}/${resource.maximum} 次${resource.regrowsAtRound ? ` · 第 ${resource.regrowsAtRound} 轮再生` : ''}`, `城市耕作这一格：食物 +${Math.max(1, Math.floor(berry.food / 4))}`],
      hint: '单位站在上面、3 格内有你的城市时可以采集。' });
  } else if (resource?.kind === 'stone') {
    const stone = WORLD_DEFINITIONS.stones[resource.definitionId as StoneId];
    const uses = stoneEvolutionsFor(content).filter(path => path.stoneId === resource.definitionId).map(path => `${SPECIES_NAMES[path.fromSpeciesId]} → ${SPECIES_NAMES[path.intoSpeciesId]}`);
    entities.push({ kind: 'resource', tone: 'info', title: stone.name, subtitle: resource.remaining ? '进化石矿脉' : '已采空的矿脉',
      lines: [`用途：${uses.join('、')}`, '城市耕作这一格：生产 +1'], hint: resource.remaining ? '宝可梦站在上面可以采集，只能采一次。' : undefined });
  }
  const nest = expansion?.world.nests.find(item => item.tileIndex === index);
  if (nest) {
    const isV28Nest = nest.tier !== undefined;
    const tier = nestTier(nest);
    const reward = isV28Nest ? NEST_GROWTH_RULES.clearReward[tier] : { gold: WORLD_DEFINITIONS.nests.clearGoldReward, satisfaction: WORLD_DEFINITIONS.nests.clearSatisfactionReward, xp: 0 };
    const nextGrowth = tier === 1 ? NEST_GROWTH_RULES.tier2Growth : tier === 2 ? NEST_GROWTH_RULES.tier3Growth : null;
    entities.push({ kind: 'nest', tone: 'wild', title: `${SPECIES_NAMES[nest.speciesId]}${isV28Nest ? `${NEST_TIER_NAMES[tier]}（${tier} 级）` : '巢穴'}`, subtitle: `威胁${civAside('nest')}`,
      lines: [
        ...(nest.nextSpawnRound <= view.round + 1 ? ['⚠ 下一轮就会派出暴走宝可梦！把开拓队和工匠撤离，或派宝可梦守住。'] : []),
        `HP ${nest.hp}/${nest.maxHp} · 第 ${nest.nextSpawnRound} 轮刷出下一只`,
        ...(isV28Nest ? [nextGrowth !== null ? `成长进度 ${nest.growth ?? 0}/${nextGrowth}（满额后升级并进化刷出的暴走宝可梦；2 级起会向荒野分巢）` : '已成长至最高 3 级：会派出更强的进化体并向周围空地分巢！'] : []),
        `每 ${WORLD_DEFINITIONS.nests.spawnIntervalRounds} 轮刷出暴走宝可梦，它们会攻击所有文明。`,
      ],
      hint: `宝可梦在射程内攻击巢穴可清除，奖励 ${reward.gold} 金 + ${reward.satisfaction} 满意度${reward.xp ? ` + ${reward.xp} 经验` : ''}。` });
  }
  const ball = expansion?.opening?.itemBalls.find(item => item.tileIndex === index);
  if (ball) entities.push({ kind: 'resource', tone: 'info', title: '道具球', subtitle: `探索奖励${civAside('itemBall')}`,
    lines: ['里面装着一件随机道具：金币、科研、精灵球、树果或学习装置。'], hint: '任何己方单位走到这一格就会捡起来，先到先得。' });
  const overlord = expansion?.world.overlords.find(item => item.tileIndex === index);
  if (overlord) {
    const rules = WORLD_DEFINITIONS.overlords;
    const tier = overlord.bond >= rules.tier3Bond ? 3 : overlord.bond >= rules.tier2Bond ? 2 : overlord.bond >= rules.tier1Bond ? 1 : 0;
    const next = [rules.tier1Bond, rules.tier2Bond, rules.tier3Bond][tier];
    entities.push({ kind: 'overlord', tone: 'neutral', title: `霸主 · ${SPECIES_NAMES[overlord.speciesId]}`, subtitle: `中立势力${civAside('overlord')}`,
      lines: [`你的羁绊 ${overlord.bond}${next !== undefined ? ` / 下一级 ${next}` : '（已满级）'} · 当前 ${tier} 级`,
        `1 级：周围 ${rules.tier1VisionRadius} 格视野；2 级：3 格内城市 食物/生产/金币 +1；3 级：再加金币 +1、科研 +1。`],
      hint: `你的城市在 ${rules.reach} 格内时可供奉（${rules.foodCost} 食物或 ${rules.goldCost} 金），每次羁绊 +${rules.bondPerOffering}。` });
  }
  const sanctuary = expansion?.civilization.sanctuaries.find(item => at(item.position));
  if (sanctuary && visible) {
    const owner = sanctuary.ownerId;
    entities.push({ kind: 'sanctuary', tone: owner === null ? 'neutral' : relationTone(view, owner), title: sanctuary.name, subtitle: owner === null ? '无主圣所' : owner === view.playerId ? '你的圣所' : `${civName(view, owner)} 的圣所`,
      lines: [`守卫：${sanctuary.guardianName}（${SPECIES_NAMES[sanctuary.guardianSpeciesId]}）${sanctuary.guardianDefeated ? ' · 已击败' : ''}`, `击败守卫获得${sanctuary.tabletName}；集齐 ${CIVILIZATION_CONTENT.sanctuaries.definitions.length} 块即起源胜利。`],
      hint: owner === null ? `单位站在上面花 ${CIVILIZATION_CONTENT.sanctuaries.establishmentCost} 金即可建立，永久归你。` : owner === view.playerId && !sanctuary.guardianDefeated ? '带 1–3 只宝可梦（2 格内）挑战守卫。' : undefined });
  }
  // v24 B / C: a circuit gym, and the viewer's own rival warning.
  entities.push(...v24TileEntities(view, index), ...rivalTrailEntities(view, index));
  // v15: a legend's trace site (shared by everyone; walking a Pokémon onto it yields that civilization's clue).
  const trace = expansion?.legends?.sites.find(site => site.tileIndex === index);
  if (trace && !expansion!.legends!.wonders.some(wonder => wonder.legendId === trace.legendId)) {
    const legends = expansion!.legends!, legend = LEGEND_WONDERS[trace.legendId], hasClue = legends.clues.includes(trace.legendId);
    const observing = view.economy.player.research.unlockedIds.includes('fieldObservation');
    entities.push({ kind: 'legend', tone: 'info', title: `传说踪迹 · ${legend.name}`, subtitle: `第 ${legend.generation} 世代 · ${legend.wonderName}`,
      lines: [hasClue ? '你已经得到这条线索，可以在合适的城市建造奇观。' : '派一只宝可梦站到这里，就能得到这位传说的线索（剧情第一章）。',
        `奇观效果：${legendEffectText(trace.legendId)}`],
      hint: hasClue ? '打开顶栏「传说」查看剧情与可建造的城市。' : observing ? '任何宝可梦走到这一格，回合内即可记录。' : '需要先研究「野外观察」。' });
  }
  const improvement = expansion?.improvements?.tiles.find(item => item.tileIndex === index);
  if (improvement) {
    const definition = IMPROVEMENTS[improvement.kind];
    const crew = improvement.crew ? CREW_SPECIALTIES[improvement.crew] : undefined;
    entities.push({ kind: 'improvement', tone: 'info', title: `${definition.name}${improvement.damaged ? '（已损坏）' : ''}`, subtitle: `地块改良${civAside('improvement')}`,
      lines: [definition.description, ...(crew ? [`随行特长「${crew.name}」：${crew.label}`] : []),
        ...(improvement.damaged ? [`第 ${improvement.damagedAtRound} 轮被掠夺，修好之前没有产出；己方工匠站上去即可修复（不消耗次数）。`] : [])] });
  }
  // v28 §1-B: a road on the tile (as last seen outside sight).
  const road = expansion?.roads?.tiles.find(item => item.tileIndex === index);
  if (road) entities.push({ kind: 'road', tone: road.ownerId === view.playerId ? 'own' : 'info', title: roadText(road, id => id === view.playerId ? '你' : civName(view, id)), subtitle: '道路',
    lines: [`道路格之间（含城市）移动，地形消耗减半（向下取整，至少 1）。${road.tier >= 2 ? '2 级道路过河不加罚。' : '1 级道路过河仍加罚；主人进入第三世代后升为 2 级。'}`,
      '交战时，敌方宝可梦站在你领地内的道路上可以拆除它。'] });
  // v28 §1-C: an announced disaster, a storm and fertile soil on the tile.
  const disasters = expansion?.disasters;
  for (const item of disasters?.pending.filter(pending => pending.tiles.includes(index)) ?? []) entities.push({ kind: 'disaster', tone: 'enemy', title: `${DISASTER_NAMES[item.kind]}预警`, subtitle: `第 ${item.strikeRound} 轮结束时发生`,
    lines: [disasterEffectText(item.kind)], hint: '把单位撤出红色斜线区域；改良受损后由工匠修复。' });
  for (const storm of disasters?.storms.filter(item => item.tiles.includes(index)) ?? []) entities.push({ kind: 'disaster', tone: 'enemy', title: DISASTER_NAMES[storm.kind], subtitle: `持续到第 ${storm.untilRound} 轮`,
    lines: [`进入这一格的移动消耗 +${DISASTER_RULES.storm.moveCost}；每轮结束时这里的单位受 ${DISASTER_RULES.storm.damage} 点伤害（最低剩 1）。`] });
  const soil = disasters?.soil[index];
  if (soil) entities.push({ kind: 'disaster', tone: 'info', title: `${SOIL_NAMES[soil.source]} · 食物 +${soil.food}`, subtitle: soil.source === 'ash' ? '火山喷发留下的沃土' : '河流泛滥留下的沃土',
    lines: [`耕作这一格永久多 ${soil.food} 点食物（同一格最多 +${DISASTER_RULES.soilCap}）。`] });
  const project = expansion?.improvements?.projects.find(item => item.tileIndex === index);
  if (project) entities.push({ kind: 'construction', tone: 'own', title: `${IMPROVEMENTS[project.kind].name}（施工中）`, subtitle: '你的改良工程', lines: [`进度 ${project.progress}/3`] });
  const district = expansion?.districts?.tiles.find(item => item.tileIndex === index);
  if (district) {
    const tone = relationTone(view, district.ownerId);
    entities.push({ kind: 'district', tone, title: DISTRICTS[district.kind].name, subtitle: (district.ownerId === null ? '停用的设施区（中立）' : district.ownerId === view.playerId ? `${cityName(view, district.cityId)} 的设施区` : `${civName(view, district.ownerId)} 的设施区`) + civAside('district'),
      lines: [`占用整格，不能耕作。${!visible && district.ownerId !== view.playerId ? `（第 ${district.lastSeenRound} 轮所见）` : ''}`] });
  }
  const districtProject = expansion?.districts?.projects.find(item => item.tileIndex === index);
  if (districtProject) entities.push({ kind: 'construction', tone: 'own', title: `${DISTRICTS[districtProject.kind].name}（建造中）`, subtitle: `${cityName(view, districtProject.cityId)} 的生产队列`,
    lines: [`进度 ${districtProject.progress}/${DISTRICTS[districtProject.kind].cost}`] });
  const site = expansion?.districts?.constructionSites?.find(item => item.tileIndex === index);
  if (site) entities.push({ kind: 'construction', tone: relationTone(view, site.ownerId), title: '施工中', subtitle: civName(view, site.ownerId),
    lines: [site.category === 'district' ? '他国正在建造设施区。' : '他国正在修建改良。'], hint: '这一格暂时不能建设施区。' });

  // Nearest own city tells the player whether this tile can join their territory.
  if (!workedBy && territory.tone === 'neutral') {
    const near = view.economy.cities.map(item => hexDistance(item.position, hex, view.map)).sort((a, b) => a - b)[0];
    if (near !== undefined && near <= 3) territory.text += `（离你的城市 ${near} 格，城市长大后可纳入）`;
  }
  return { index, terrain, visible, yields: yieldInfo?.yields ?? null, workable: yieldInfo?.workable ?? false, territory, workedBy, entities };
}

/** v24 feature names, extra move cost, combat terms and passage text of a tile (all empty before v24). */
export function terrainFeatureText(view: PlayerView, index: number): { names: string[]; moveExtra: number; defense: string[]; access: string | null } {
  const map = view.map, out = { names: [] as string[], moveExtra: 0, defense: [] as string[], access: null as string | null };
  if (!map.features) return out;
  const rules = TERRAIN_RULES_V24;
  if (isHill(map, index)) { out.names.push('丘陵'); out.moveExtra += rules.hillMoveCost; out.defense.push(`丘陵：生产 +${rules.hillProduction}，防守 +${rules.hillDefense}（城市 +${rules.hillCityDefense}「高地城池」），视野 +1`); }
  if (isRiver(map, index)) { out.names.push('河流'); out.defense.push(`河流：金币 +${rules.riverGold}；从无河格进入 +${rules.riverCrossingCost} 移动；近战/快速从无河格攻击这里 ${rules.riverCrossingAttack}「渡河」`); }
  if (isPeak(map, index)) { out.names.push('高山'); out.access = '高山：不可通行，只有飞行宝可梦能越过；不可耕作'; }
  if (isLake(map, index)) out.names.push('湖（淡水）');
  else if (isDeep(map, index)) { out.names.push(isPolarIce(map, index) ? '极地冰海' : '深海'); out.access = '深海：陆地单位学会「远洋航行」后才能乘浪；水面、杰尼龟一系、飞行宝可梦照常'; }
  else if (map.tiles[index] === 'ocean') out.access = '浅海：陆地单位学会「近海航行」后可乘浪（下水 / 上岸结束移动，乘浪时防守 −10、不能攻击）';
  if (map.tiles[index] !== 'ocean' && freshWater(map, indexToHex(index, map))) out.names.push('淡水（建城食物 +1）');
  if (isLandmarkTile(map, index)) out.access = '自然地标：不可通行';
  return out;
}
/** One-line hover text: the most important thing on the tile, then the terrain. */
export function tileSummary(info: TileInfo): string {
  if (!info.terrain) return '未探索区域';
  const top = info.entities[0];
  const terrain = `${info.terrain.name}${info.visible ? '' : '（记忆）'}`;
  return top ? `${top.title} · ${top.subtitle} — ${terrain}` : `${terrain} · ${info.territory.text}`;
}
