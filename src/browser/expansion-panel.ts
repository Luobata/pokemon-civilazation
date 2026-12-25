import type { StoneId } from '../content/world-systems.ts';
import { ERA_DEFINITIONS } from '../content/eras.ts';
import { leaderUnitFor, speciesGeneration, stoneEvolutionsFor } from '../content/roster.ts';
import { FAITH_RULES, LEGENDS, LEGEND_IDS, TENETS, TENET_IDS } from '../content/faith-legends.ts';
import type { LegendId, TenetId } from '../content/faith-legends.ts';
import { FAITH_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import { TYPE_NAMES } from '../content/type-names.ts';
import { knownCities } from '../ai/query.ts';
import { viewCanOfferUnderCap, viewOfferingCap, viewSpreadTargetStatus } from '../core/faith-legends.ts';
import { CONTEST_RULES, contestMinimum } from '../core/contests.ts';
import { victoryTargets } from '../content/opening.ts';
import { RARE_BERRIES, RARE_BERRY_IDS, RARE_BERRY_RULES } from '../content/rare-berries.ts';
import type { Command, MapUnit, PlayerView } from '../core/model.ts';
import { LEADER_KITS } from '../core/leader-systems.ts';
import { activeViewCallToArms } from '../core/alliances.ts';
import { viewAtPeaceWithAll } from '../core/civilization-model.ts';
import { hexDistance, hexToIndex } from '../core/hex.ts';
import { generationAllows, maxGeneration } from '../core/roster.ts';
import { unitDefinition, contentForView, techOf } from '../content/units.ts';
import { TREE_GATES } from '../content/tech-tree.ts';
import { treeGateOpen } from '../core/tech-tree.ts';
import { CIVILIZATION_CONTENT } from '../content/civilization-systems.ts';
import { WORLD_DEFINITIONS } from '../content/world-systems.ts';

/** Display name of a berry or evolution stone id (falls back to the id). */
/** Kit icon for a berry or stone id (the ids are the map icon names), or the generic resource icon. */
const resourceIcon = (id: string, size: number, label?: string) => (MAP_ICON_NAMES as readonly string[]).includes(id)
  ? uiIcon(id as UiIconName, { size, label }) : uiIcon('essence', { size, label });
const resourceName = (id: string): string => (WORLD_DEFINITIONS.berries as Record<string, { name: string }>)[id]?.name ?? (WORLD_DEFINITIONS.stones as Record<string, { name: string }>)[id]?.name ?? id;
import { parseAuditAction } from '../audit/commands.ts';
import { civHint } from './civ-hint.ts';
import { researchBookMarkup } from './research-card.ts';
import { artImage, statChip, uiIcon } from './ui-icons.ts';
import type { UiIconName } from './ui-icons.ts';
import { MAP_ICON_NAMES } from './map-icons.ts';
import { pokemonSpritePath } from './sprites.ts';
import { v24PanelCards } from './gym-panel.ts';
import { confirmTeachMove, depthPanelCards } from './late-game-ui.ts';
import { maxRaidPanelMarkup } from './max-raid-ui.ts';
import { dexCaptureCounts, isStarterRecord } from './dex-owned.ts';
import { regionalDexMarkup } from './regional-dex-panel.ts';
import { bracketMarkup, locateButton, worldCards, worldCardsMarkup } from './world-cards.ts';
import { installDataTips } from './ui-tip.ts';
import { cityName } from './city-names.ts';
import { greatPeopleCardMarkup } from './great-people-panel.ts';
import { NEST_TIER_NAMES, nestTier } from '../core/nest-growth.ts';
import { openLineupPicker } from './lineup-picker.ts';
import { leagueRosterMarkup, trainerChip, trainerDisplayName, viewLeagueRoster, viewLeagueTrainer, viewNemesis } from './trainer-card.ts';
import type { PickerKind } from './lineup-picker.ts';
import { civFlag, civName } from './civ-names.ts';
import { stoneAlternativeEvaluations } from './evolution-panel.ts';

const escape = (value: unknown) => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
function spreadReasonLabel(reason: string | null, cost: number, hostile: boolean): string | undefined {
  switch (reason) {
    case 'spread-unseen': return '需重新取得视野后传教';
    case 'spread-unavailable': return '已皈依或为中立城市';
    case 'spread-range': return `超出己方城市 ${FAITH_RULES.spreadRange} 格射程`;
    case 'spread-source': return `${FAITH_RULES.spreadRange} 格内尚无改宗满 ${FAITH_V30_TUNING.spreadSourceMinRounds} 轮的己方信仰城市`;
    case 'spread-repeat': return `本回合已对该城传教（每城每回合限 ${FAITH_V30_TUNING.spreadLimitPerTargetPerRound} 次）`;
    case 'faith-offering': return `供奉点不足（需 ${cost} 点${hostile ? '，交战 +50%' : ''}）`;
    default: return reason ?? undefined;
  }
}
type ExpansionContext = {
  view: PlayerView;
  issue: (action: Command['action']) => void;
  actions: Command['action'][];
};

let lastRoot: HTMLElement | null = null;
let lastHtml = '';
let lastDisabled: boolean | null = null;
let currentCtx: ExpansionContext | null = null;

/** W5 (U3 / C4): deterministic ClearNest damage and counter-damage preview matching `src/core/nests.ts`. */
export function nestClearPreview(
  unit: Extract<MapUnit, { kind: 'pokemon' }>,
  nest: { hp: number; maxHp: number },
  content: ReturnType<typeof contentForView>,
): { damage: number; nestHpAfter: number; counter: number; unitHpAfter: number; clears: boolean } {
  const damage = Math.max(3, Math.floor(content.species[unit.speciesId].attack / 3));
  const nestHpAfter = Math.max(0, nest.hp - damage);
  const counter = unit.hp > WORLD_DEFINITIONS.nests.damage ? WORLD_DEFINITIONS.nests.damage : unit.hp - 1;
  const unitHpAfter = Math.max(1, unit.hp - counter);
  return { damage, nestHpAfter, counter, unitHpAfter, clears: nestHpAfter === 0 };
}

const eraLabel = (view: PlayerView, generation: number) =>
  ERA_DEFINITIONS[view.eraProgression ?? 'simple-v1']?.[generation - 1]?.name ?? `第 ${generation} 世代`;

export function renderExpansionPanel(view: PlayerView, selectedUnitId: number | null, selectedCityId: number | null,
  issue: (action: Command['action']) => void, disabled: boolean): void {
  const CONTENT = contentForView(view);
  const root = document.querySelector<HTMLElement>('#expansion-panel')!;
  installDataTips();
  if (!view.expansion) {
    const emptyHtml = '<p>此存档使用经典规则。新建对局可启用扩展系统。</p>';
    if (root === lastRoot && lastHtml === emptyHtml && root.childElementCount > 0) return;
    lastRoot = root; lastHtml = emptyHtml; lastDisabled = disabled; currentCtx = null;
    root.innerHTML = emptyHtml;
    return;
  }
  const exp = view.expansion, player = view.economy.player;
  const own = view.units.filter((unit): unit is Extract<MapUnit, { kind: 'pokemon' }> => unit.ownerId === player.id && unit.kind === 'pokemon');
  const unit = own.find(unit => unit.id === selectedUnitId) ?? own.find(unit => unit.actionLeft);
  const city = view.economy.cities.find(city => city.id === selectedCityId) ?? view.economy.cities[0];
  const actions: Command['action'][] = [];
  const button = (label: string, action: Command['action'], available = true, reason?: string) => {
    const id = actions.push(action) - 1;
    return `<button type="button" data-expansion-action="${id}"${disabled || !available ? ' disabled' : ''}${reason ? ` title="${escape(reason)}"` : ''}>${escape(label)}</button>`;
  };
  const v30 = isV30(view);
  const card = (id: string, title: string, body: string) => `<details data-system="${id}"><summary>${title}</summary>${body}<p><a href="/audit.html?system=${id}" target="_blank" rel="noopener">规则与独立调试 ↗</a></p></details>`;
  // depth-v26 §6: the page opens on the next-action cards and the conference bracket; the system sections follow as 规则与详情.
  const championship = exp.civilization.championship;
  // Playtest 2026-11 B4: the titles needed come from the victory targets (v21+: by round limit), as the victory page shows.
  const titlesNeeded = (view.gameplayVersion ?? 0) >= 21 ? victoryTargets(view).championshipTitles : CIVILIZATION_CONTENT.championship.titlesNeededForVictory;
  let html = worldCardsMarkup(worldCards(view, CONTENT), button)
    // v27 ⑤: the open Max raid ('' before v27).
    + maxRaidPanelMarkup(view, button, CONTENT)
    + bracketMarkup(view, championship.history.at(-1), { own: championship.titlesByPlayer[player.id] ?? 0, need: titlesNeeded })
    + '<h2 class="rules-head">规则与详情</h2><p>地图标记：巢 · 暴走巢穴，霸 · 霸主，果 · 树果，石 · 矿脉，圣 / 碑 · 圣所与已取得石板。</p>';
  const leader = player.leaderId && LEADER_KITS[player.leaderId];
  if (leader) html += card('leaders-active', '领袖能力与专属内容', `<p>${escape(leader.description)}${exp.leaders.readyAtRound > view.round ? ` 下次可用：第 ${exp.leaders.readyAtRound} 轮。` : ''}</p>`
    + button(leader.active, { type: 'UseLeaderAbility' }, player.gold >= 20 && exp.leaders.readyAtRound <= view.round)
    + (city ? `<p>当前城市 ${escape(cityName(view, city.id))}：${escape(leader.building)}提供本城领袖专长产出 +2；专属部队拥有 +8 攻防和 +1 视野。</p>`
      + button(`建造${leader.building} · 90 金`, { type: 'BuildLeaderBuilding', cityId: city.id }, player.gold >= 90 && !exp.leaders.uniqueCityIds.includes(city.id))
      + button(`招募${unitDefinition({ kind: 'pokemon', speciesId: leaderUnitFor(CONTENT, player.leaderId!, leader.unit) }, CONTENT).name} · 100 金`, { type: 'RecruitLeaderUnit', cityId: city.id }, player.gold >= 100 && exp.leaders.recruited < 3 && player.research.unlockedIds.includes('training')) : ''));
  const world = exp.world, records = Object.values(world.player?.pokedex ?? {});
  if (CONTENT.regionalDex) html += card('s22-pokedex', '地区图鉴与探索胜利', `${regionalDexMarkup(view, CONTENT)}${researchBookMarkup(view, CONTENT)}`);
  else html += card('s22-pokedex', '图鉴与探索胜利', `<p class="world-stats">${statChip('pokedex', `${records.filter(record => record.observed && (record.battled || record.captured)).length}/${world.victory?.targetDocumentedSpecies ?? 18}`, '完整记录')}${statChip('class:scout', records.filter(record => record.observed).length, '观察')}${statChip('swords', records.filter(record => record.battled).length, '对战')}${statChip('pokeBall', dexCaptureCounts(view, records).caught, '捕捉')}${dexCaptureCounts(view, records).owned ? statChip('star', dexCaptureCounts(view, records).owned, '拥有（初始伙伴，非捕捉）') : ''}</p><p class="unit-note">已观察且战斗或捕捉的物种计入完整记录。</p><div class="dex-strip">${records.filter(record => record.observed).map(record => `<span class="dex-entry${record.battled || record.captured ? ' documented' : ''}">${artImage(pokemonSpritePath(record.speciesId), { size: 40, label: `${CONTENT.species[record.speciesId].name}${isStarterRecord(view, record) ? ' · 拥有（初始伙伴）' : record.captured ? ' · 已捕捉' : record.battled ? ' · 已对战' : ' · 已观察'}` })}${isStarterRecord(view, record) ? uiIcon('star', { size: 12, className: 'dex-mark' }) : record.captured ? uiIcon('pokeBall', { size: 12, className: 'dex-mark' }) : record.battled ? uiIcon('swords', { size: 12, className: 'dex-mark' }) : ''}</span>`).join('') || '<p>尚未观察</p>'}</div>${researchBookMarkup(view, CONTENT)}`);
  html += card('s18-nests', `暴走巢穴 ${civHint('nest')}`, '<p>靠近巢穴后派宝可梦清剿，消耗行动点；巢穴会周期性派出敌对野生单位。v28 巢穴会随回合升级（1→3 级）、派出侦察并分巢，清剿高阶巢穴奖励更高。</p>'
    + world.nests.map(nest => {
      const row = `<p class="world-row">${uiIcon('nest', { size: 28 })}<span class="world-row-name">${nest.tier !== undefined ? `${NEST_TIER_NAMES[nestTier(nest)]}（${nest.tier} 级）` : `巢穴 #${nest.id}`} <small>(${nest.position.q},${nest.position.r})</small></span><span class="hp-bar" role="img" aria-label="HP ${nest.hp}/${nest.maxHp}" title="HP ${nest.hp}/${nest.maxHp}"><span style="width:${Math.round(nest.hp * 100 / Math.max(1, nest.maxHp))}%"></span></span>${statChip('heart', `${nest.hp}/${nest.maxHp}`, 'HP')}${statChip('turns', nest.nextSpawnRound, '下次刷新（轮）')}</p>`;
      if (!unit) return row;
      const preview = nestClearPreview(unit, nest, CONTENT);
      const species = CONTENT.species[unit.speciesId];
      const inRange = hexDistance(unit.position, nest.position, view.map) <= species.range;
      const canClear = Boolean(unit.actionLeft) && inRange;
      const blocker = !unit.actionLeft ? '本回合已行动' : !inRange ? `需进入射程 ${species.range} 格内` : undefined;
      const previewText = `预计造成 ${preview.damage} 伤害（${preview.clears ? '本次可清除' : `巢穴余 ${preview.nestHpAfter}/${nest.maxHp}`}），受反击 ${preview.counter}（#${unit.id} 余 ${preview.unitHpAfter}/${species.maxHp} HP）`;
      return row + `<div class="nest-action-row">${button(`以 #${unit.id} 清剿`, { type: 'ClearNest', unitId: unit.id, nestId: nest.id }, canClear, blocker ? `${blocker} · ${previewText}` : previewText)}<small class="nest-clear-preview">${escape(previewText)}${blocker ? ` · ${escape(blocker)}` : ''}</small></div>`;
    }).join(''));
  html += card('s19-overlords', `霸主与羁绊 ${civHint('overlord')}`, '<p>附近城市可用 10 食物或 20 金币供奉，每轮一次。羁绊 15/40/75 解锁视野与本地产出。</p>'
    + world.overlords.map(site => {
      const maxed = v30 && site.bond >= WORLD_DEFINITIONS.overlords.tier3Bond;
      const inReach = city ? hexDistance(city.position, site.position, view.map) <= WORLD_DEFINITIONS.overlords.reach : false;
      const offered = site.lastOfferRound === view.round;
      const baseReason = maxed
        ? `羁绊已达最高档（${WORLD_DEFINITIONS.overlords.tier3Bond}），无需继续供奉`
        : offered
          ? '本轮已供奉过该霸主'
          : !inReach
            ? `需在霸主 ${WORLD_DEFINITIONS.overlords.reach} 格内有己方城市`
            : undefined;
      const foodReason = baseReason ?? (city && city.food < WORLD_DEFINITIONS.overlords.foodCost ? `城市食物不足（需 ${WORLD_DEFINITIONS.overlords.foodCost}）` : undefined);
      const goldReason = baseReason ?? (player.gold < WORLD_DEFINITIONS.overlords.goldCost ? `金币不足（需 ${WORLD_DEFINITIONS.overlords.goldCost}）` : undefined);
      return `<p class="world-row">${artImage(pokemonSpritePath(site.speciesId), { size: 40 })}<span class="world-row-name">${escape(CONTENT.species[site.speciesId].name)} <small>#${site.id}</small></span><span class="bond-track" role="img" aria-label="羁绊 ${site.bond}（15/40/75 解锁）" title="羁绊 ${site.bond}（15/40/75 解锁）"><span style="width:${Math.min(100, site.bond)}%"></span>${[15, 40, 75].map(mark => `<i class="${site.bond >= mark ? 'met' : ''}" style="left:${mark}%"></i>`).join('')}</span>${statChip('heart', site.bond, '羁绊')}</p>`
        + (city ? `<div class="overlord-actions">${button('供奉食物', { type: 'OfferToOverlord', overlordId: site.id, cityId: city.id, currency: 'food' }, !foodReason, foodReason)}`
          + `${button('供奉金币', { type: 'OfferToOverlord', overlordId: site.id, cityId: city.id, currency: 'gold' }, !goldReason, goldReason)}`
          + `${maxed ? `<small class="overlord-max-note">已达最高档（羁绊 ${WORLD_DEFINITIONS.overlords.tier3Bond}）</small>` : ''}</div>` : '');
    }).join(''));
  html += card('s20-berries', `树果、进化石与满意度 ${civHint('satisfaction')}`, `<p class="world-stats">${statChip('satisfaction', `${world.player?.satisfaction ?? 0}/100`, '满意度')}</p><p class="unit-note">移动到资源地块后采集；树果提供食物与满意度，石头存入库存。</p>`
    + world.resources.map(site => `<p class="world-row">${resourceIcon(site.definitionId, 24)}<span class="world-row-name">${escape(resourceName(site.definitionId))} <small>(${site.position.q},${site.position.r})</small></span>${statChip('check', site.remaining, '剩余')}</p>`
      + (unit ? button('采集', { type: 'HarvestResource', unitId: unit.id, tileIndex: site.tileIndex }, Boolean(unit.actionLeft) && site.remaining > 0 && hexDistance(unit.position, site.position, view.map) === 0) : '')).join('')
    + `<p class="world-stats">进化石：${Object.entries(world.player?.stoneInventory ?? {}).map(([id, count]) => `<span class="icon-stat" role="img" aria-label="${escape(resourceName(id))} ${count}" title="${escape(resourceName(id))} ${count}">${resourceIcon(id, 18)}<b aria-hidden="true">${count}</b></span>`).join('') || '无'}</p>`
    + (unit ? [
      ...stoneEvolutionsFor(CONTENT)
        .filter(path => path.fromSpeciesId === unit.speciesId && (!CONTENT.roster || speciesGeneration(CONTENT, path.intoSpeciesId) <= maxGeneration(view.eraProgression)))
        .map(path => {
          const have = world.player?.stoneInventory[path.stoneId] ?? 0;
          const allowed = generationAllows(CONTENT, player, view.eraProgression, path.intoSpeciesId);
          const missing: string[] = [];
          if (have < 1) missing.push(`${resourceName(path.stoneId)}库存不足（需 1 颗）`);
          if (!allowed) missing.push(`需要进入${eraLabel(view, speciesGeneration(CONTENT, path.intoSpeciesId))}`);
          if (unit.xp < path.requiredXp) missing.push(`经验 ${unit.xp}/${path.requiredXp}`);
          if (!unit.actionLeft) missing.push('本回合已行动');
          const ready = missing.length === 0;
          const note = ready ? `消耗 1 颗${resourceName(path.stoneId)}进化` : `还差：${missing.join('；')}`;
          return `<div class="stone-evo-item">${button(`进化成${CONTENT.species[path.intoSpeciesId].name} · ${resourceName(path.stoneId)}`, { type: 'UseEvolutionStone', unitId: unit.id, intoSpeciesId: path.intoSpeciesId, stoneId: path.stoneId }, ready, note)}<small class="stone-evo-reason">${escape(note)}</small></div>`;
        }),
      ...stoneAlternativeEvaluations(view, unit, CONTENT).filter(alt => !alt.naturalConditionMet).map(alt => {
        const note = alt.ready ? alt.note : `还差：${alt.missing.join('；')}`;
        return `<div class="stone-evo-item">${button(`进化成${CONTENT.species[alt.speciesId].name} · ${alt.stoneName}`, { type: 'Evolve', unitId: unit.id, intoSpeciesId: alt.speciesId, stoneId: alt.stoneId as StoneId }, alt.ready, note)}<small class="stone-evo-reason">${escape(note)}</small></div>`;
      }),
    ].join('') : ''));
  const rare = exp.rareBerries;
  if (rare) {
    const partners = exp.civilization.relations.filter(relation => relation.tradeSinceRound !== null && !relation.targetEliminated);
    html += card('s38-rare-berries', `稀有树果 ${rare.distinct}/${RARE_BERRY_IDS.length}${rare.festival ? ' · 丰收节' : ''} ${civHint('rareBerry')}`, `<p>城市耕作稀有树果地块即拥有该种类。每拥有一种：满意度每轮 +${RARE_BERRY_RULES.satisfactionPerType}、各城羁绊每轮 +${RARE_BERRY_RULES.bondPerType}；拥有 ${RARE_BERRY_RULES.festivalTypes} 种时进入丰收节，每城食物 +1。</p>`
      + `<ul class="rare-berry-list">${RARE_BERRY_IDS.map(id => `<li class="${rare.owned[id] ? 'owned' : ''}"><b>${RARE_BERRIES[id].mark}</b>${RARE_BERRIES[id].name} · ${({ forest: '森林', mountain: '山地', desert: '荒漠', grassland: '草原', snow: '雪原', ocean: '海洋' } as Record<string, string>)[RARE_BERRIES[id].biome]} · 拥有 ${rare.owned[id]}</li>`).join('')}</ul>`
      + (partners.length ? `<p>多余的一份可以赠送给贸易伙伴：信任 +${RARE_BERRY_RULES.giftTrust}，自己获得 ${RARE_BERRY_RULES.giftGold} 金币，同一伙伴每 ${RARE_BERRY_RULES.giftCooldown} 轮一次。</p>`
        + partners.map(relation => RARE_BERRY_IDS.filter(id => rare.owned[id] >= 2).map(id => button(`赠送${RARE_BERRIES[id].name}给${civName(view, relation.targetPlayerId)}`, { type: 'GiftBerry', targetPlayerId: relation.targetPlayerId, berry: id })).join('')).join('')
        : '<p>与其他文明缔结贸易后，可以赠送多余的稀有树果。</p>'));
  }
  const contest = exp.contests;
  if (contest) {
    const leader = [...contest.rivals].sort((a, b) => b.appeal - a.appeal)[0];
    html += card('s39-contests', `华丽大赛 · 人气 ${contest.own.appeal}/${contest.target} ${civHint('contest')}`, `<p>华丽大赛馆每轮产出人气：每座馆 +${CONTEST_RULES.perHall}，再按已登记物种、稀有物种、稀有树果种类和属性道馆加成（每座馆最多 +${CONTEST_RULES.hallCap}）。人气达到 ${contestMinimum(view, CONTENT)} 且为每个对手的 ${CONTEST_RULES.winRatio} 倍时获得华丽大赛胜利。</p>`
      + `<p>当前每轮 +${contest.own.perRound} · 大赛馆 ${contest.own.halls.length} 座${Object.keys(contest.own.building).length ? ` · 建造中 ${Object.entries(contest.own.building).map(([id, progress]) => `${escape(cityName(view, Number(id)))} ${progress}/${CONTEST_RULES.hallCost}`).join('、')}` : ''}${leader ? ` · 最高对手：文明 ${leader.playerId + 1} ${leader.appeal}` : ''}</p>`
      + (!treeGateOpen(player, 'contestHall') ? `<p id="contest-hall-locked">建造大赛馆需要先研究「${techOf(contentForView(view), TREE_GATES.contestHall).name}」。</p>`
        : city ? button(`在${cityName(view, city.id)}建造大赛馆 · ${CONTEST_RULES.hallGold} 金`, { type: 'BuildContestHall', cityId: city.id }, player.gold >= CONTEST_RULES.hallGold && !contest.own.halls.includes(city.id) && contest.own.building[city.id] === undefined) : '')
      // Playtest 2026-11 U7: the button says how long the cooldown still runs (and any other reason it is off).
      + (() => {
        const wait = contest.own.showReadyAtRound - view.round;
        const reason = wait > 0 ? `冷却中：还剩 ${wait} 轮，第 ${contest.own.showReadyAtRound} 轮可再举办。` : !contest.own.halls.length ? '还没有建成的大赛馆。'
          : player.gold < CONTEST_RULES.showGold ? `金币不足：需要 ${CONTEST_RULES.showGold}，现有 ${player.gold}。` : undefined;
        return `<span class="contest-show" id="contest-show">${button(wait > 0 ? `举办华丽大赛 · 冷却 ${wait} 轮` : `举办华丽大赛 · ${CONTEST_RULES.showGold} 金（+${contest.own.halls.length * CONTEST_RULES.showPerHall} 人气）`, { type: 'HoldContest' }, !reason, reason)}${reason ? `<small class="contest-reason">${escape(reason)}</small>` : ''}</span>`;
      })()
      + `<p>建造期间该城每轮一半生产投入大赛馆，共需 ${CONTEST_RULES.hallCost}；举办大赛冷却 ${CONTEST_RULES.showCooldown} 轮。</p>`);
  }
  const legendFaith = exp.faith;
  const offeringCap = viewOfferingCap(view);
  const underCap = viewCanOfferUnderCap(view);
  const ownSanctuaries = exp.civilization.sanctuaries.filter(site => site.ownerId === player.id).length;
  if (legendFaith) {
    const mineFaith = legendFaith.faiths.find(item => item.founderId === player.id);
    const offeringNow = exp.civilization.player;
    const free = LEGEND_IDS.filter(id => !legendFaith.faiths.some(item => item.legend === id));
    const { minimum, target } = legendFaith.victory;
    const visibleCityIds = new Set(view.cities.map(item => item.id));
    const scouting = v30 && mineFaith
      ? knownCities(view).filter(candidate => !visibleCityIds.has(candidate.id))
      : [];
    const v30Targets = v30 && mineFaith
      ? view.cities
        .filter(candidate => candidate.ownerId !== null && legendFaith.cityFaith[candidate.id] !== player.id)
        .map(candidate => ({ city: candidate, status: viewSpreadTargetStatus(view, candidate) }))
        .sort((a, b) => Number(b.status.ok) - Number(a.status.ok)
          || Number(b.status.reason !== 'spread-range') - Number(a.status.reason !== 'spread-range')
          || (legendFaith.ownPressure[b.city.id] ?? 0) - (legendFaith.ownPressure[a.city.id] ?? 0)
          || a.city.id - b.city.id)
      : [];
    const readyTargets = v30Targets.filter(item => item.status.ok).length;
    let body = `<p>累计供奉 ${FAITH_RULES.foundLifetime} 点后可花 ${FAITH_RULES.foundCost} 供奉点创立一个传说信仰（每个传说只能被一个文明选择），并选择 2 条教义。拥有圣所，或在有属性道馆或华丽大赛馆的城市里，都可以供奉。</p>`
      + (v30 && offeringCap !== null
        ? `<p class="faith-stats">供奉点 <b class="num">${offeringNow.offeringPoints}/${offeringCap}</b>（上限 ${FAITH_V30_TUNING.offeringCapBase} + ${FAITH_V30_TUNING.offeringCapPerSanctuary} × ${ownSanctuaries} 圣所）· 累计 <b class="num">${offeringNow.lifetimeOfferings}</b>${mineFaith ? ` · 当前可选 <b class="num">${readyTargets}</b> 城` : ''}</p>`
        : `<p>供奉点 ${offeringNow.offeringPoints} · 累计 ${offeringNow.lifetimeOfferings}</p>`);
    if (!mineFaith) {
      if (v30) {
        const legendCards = `<div class="faith-legend-cards" aria-label="神兽效果对比">${LEGEND_IDS.map(id => {
          const info = LEGENDS[id], taker = legendFaith.faiths.find(item => item.legend === id);
          const types = info.types.map(typeId => TYPE_NAMES[typeId]).join('/');
          return `<button type="button" class="faith-legend-card${taker ? ' is-taken' : ''}${id === free[0] ? ' is-selected' : ''}" data-pick-legend="${id}" style="--legend:${info.color}"${disabled || taker ? ' disabled' : ''}>
            <span class="faith-card-head"><b>${info.mark}</b><strong>${escape(info.name)}</strong><small>${escape(types)}</small></span>
            <span class="faith-card-desc">${escape(info.blessing)}</span>
            <em class="faith-card-state">${taker ? `已被${escape(civName(view, taker.founderId))}创立` : '可选'}</em>
          </button>`;
        }).join('')}</div>`;
        body += free.length ? `<div class="faith-found">${legendCards}<label>已选传说<select id="faith-legend">${free.map(id => `<option value="${id}">${LEGENDS[id].name} · ${LEGENDS[id].blessing}</option>`).join('')}</select></label>`
          + `<fieldset class="faith-tenets"><legend>教义效果对比（选 2 条）</legend><div class="faith-tenet-cards">${TENET_IDS.map(id => `<label class="faith-tenet-card"><input type="checkbox" data-tenet="${id}"><span><b>${TENETS[id].name}</b><small>${TENETS[id].description}</small></span></label>`).join('')}</div></fieldset>`
          + `<button type="button" id="found-faith" ${disabled || offeringNow.lifetimeOfferings < FAITH_RULES.foundLifetime || offeringNow.offeringPoints < FAITH_RULES.foundCost ? 'disabled' : ''}>创立信仰 · ${FAITH_RULES.foundCost} 供奉点</button></div>`
          : `${legendCards}<p>五位传说都已被其他文明选择。</p>`;
      } else {
        body += free.length ? `<div class="faith-found"><label>传说<select id="faith-legend">${free.map(id => `<option value="${id}">${LEGENDS[id].name} · ${LEGENDS[id].blessing}</option>`).join('')}</select></label>`
          + `<fieldset class="faith-tenets"><legend>教义（选 2 条）</legend>${TENET_IDS.map(id => `<label><input type="checkbox" data-tenet="${id}">${TENETS[id].name}：${TENETS[id].description}</label>`).join('')}</fieldset>`
          + `<button type="button" id="found-faith" ${disabled || offeringNow.lifetimeOfferings < FAITH_RULES.foundLifetime || offeringNow.offeringPoints < FAITH_RULES.foundCost ? 'disabled' : ''}>创立信仰 · ${FAITH_RULES.foundCost} 供奉点</button></div>`
          : '<p>五位传说都已被其他文明选择。</p>';
      }
    } else {
      const spreadPrice = FAITH_RULES.spreadCost - (mineFaith.tenets.includes('missionaries') ? 5 : 0);
      body += `<p class="faith-own" style="--legend:${LEGENDS[mineFaith.legend].color}"><b>${LEGENDS[mineFaith.legend].mark}</b>${LEGENDS[mineFaith.legend].name}信仰 · ${mineFaith.followers}/${legendFaith.totalCities} 座城市（全图至少 ${minimum} 座，需 ${target} 座皈依，每个在场对手至少 1 座${(view.gameplayVersion ?? 0) >= 29 ? "，出局对手须旧首都皈依" : ""}）· 教义：${mineFaith.tenets.map(id => TENETS[id].name).join('、')}</p>`
        + (v30
          ? `<p>${LEGENDS[mineFaith.legend].blessing}。传播：基础 ${spreadPrice} 供奉点（对交战方 +50%），目标须当前可见，且在改宗满 ${FAITH_V30_TUNING.spreadSourceMinRounds} 轮的己方信仰城 ${FAITH_RULES.spreadRange} 格内；每城每回合限传 ${FAITH_V30_TUNING.spreadLimitPerTargetPerRound} 次。信仰城市每轮向 ${FAITH_RULES.passiveRange} 格内自然传播 ${FAITH_RULES.passivePressure} 压力，压力达 ${FAITH_RULES.convertAt} 时改宗。</p>`
            + `<div class="faith-targets" id="faith-spread-targets"><p class="section-label">当前可见的传教目标</p>${v30Targets.length
              ? `<ul class="faith-target-list">${v30Targets.map(({ city: targetCity, status }) => {
                const reason = spreadReasonLabel(status.reason, status.cost, status.hostile);
                const ownerLabel = targetCity.ownerId === player.id ? '己方' : civName(view, targetCity.ownerId!);
                const pressure = legendFaith.ownPressure[targetCity.id] ?? 0;
                const currentFounder = legendFaith.cityFaith[targetCity.id];
                const currentFaith = currentFounder === undefined ? undefined : legendFaith.faiths.find(item => item.founderId === currentFounder);
                return `<li class="faith-target-row${status.ok ? '' : ' is-disabled'}" data-spread-target="${targetCity.id}" data-owner="${targetCity.ownerId}">
                  <div class="faith-target-info">
                    <strong>${escape(cityName(view, targetCity.id, targetCity.ownerId))}</strong>
                    <span class="faith-target-meta">${escape(ownerLabel)} · 当前可见${status.hostile ? ' · <em class="faith-hostile">交战 +50%</em>' : ''} · 压力 <b class="num">${pressure}/${FAITH_RULES.convertAt}</b>${currentFaith ? ` · 当前：${escape(LEGENDS[currentFaith.legend].name)}` : ''}</span>
                    ${reason ? `<small class="faith-target-reason">${escape(reason)}</small>` : ''}
                  </div>
                  ${button(`传教 · ${status.cost} 点`, { type: 'SpreadFaith', cityId: targetCity.id }, status.ok, reason)}
                </li>`;
              }).join('')}</ul>`
              : '<p class="unit-note">当前视野内没有未皈依的目标城市。</p>'}
              ${scouting.length ? `<details class="faith-scouting" data-system="faith-scouting">
                <summary>待侦察（${scouting.length} 座 · 迷雾中）</summary>
                <p>需重新取得视野后传教。</p>
                <ul class="faith-target-list">${scouting.map(memory =>
                  `<li data-scout-city="${memory.id}">${escape(cityName(view, memory.id))} · 上次位置 (${memory.position.q}, ${memory.position.r})</li>`).join('')}</ul>
              </details>` : ''}</div>`
          : `<p>${LEGENDS[mineFaith.legend].blessing}。传播：每次 ${spreadPrice} 供奉点，目标须在己方城市 ${FAITH_RULES.spreadRange} 格内；信仰城市每轮也会向 ${FAITH_RULES.passiveRange} 格内的城市自然传播。压力达到 ${FAITH_RULES.convertAt} 时改宗。</p>`
            + (city && legendFaith.cityFaith[city.id] !== player.id ? button(`向${cityName(view, city.id)}传播（压力 ${legendFaith.ownPressure[city.id] ?? 0}/${FAITH_RULES.convertAt}）`, { type: 'SpreadFaith', cityId: city.id }, offeringNow.offeringPoints >= spreadPrice) : ''));
    }
    body += `<ul class="faith-list">${legendFaith.faiths.map(item => `<li style="--legend:${LEGENDS[item.legend].color}"><b>${LEGENDS[item.legend].mark}</b>${civName(view, item.founderId)} · ${LEGENDS[item.legend].name} · ${item.followers} 城</li>`).join('') || '<li>尚无信仰</li>'}</ul>`;
    html += card('s40-faith', `传说信仰${mineFaith ? ` · ${LEGENDS[mineFaith.legend].name}` : ''} ${civHint('faith')}`, body);
  }
  const civ = exp.civilization, faith = civ.player;
  if (exp.greatPeople) {
    html += greatPeopleCardMarkup(view, selectedCityId, button, card);
  } else {
    const { offering, phantoms } = CIVILIZATION_CONTENT;
    const remaining = phantoms.definitions.filter(definition => !faith.summonedPhantomIds.includes(definition.id));
    const capped = v30 && offeringCap !== null;
    const eligible = ownSanctuaries > 0 || (v30 && city && (exp.essences?.gyms.some(gym => gym.cityId === city.id)
      || contest?.own.halls.includes(city.id)));
    const reason = !eligible ? '需持有圣所，或在本城建成属性道馆或华丽大赛馆。'
      : city && faith.offeredThisRoundByCity[city.id] ? '本城本轮已供奉。'
        : !underCap ? `已达供奉上限（${offeringCap} 点）` : undefined;
    const gained = capped ? Math.min(offering.points, offeringCap - faith.offeringPoints) : offering.points;
    const preview = reason ?? `本次实得 +${gained} 点${capped && faith.offeringPoints + gained === offeringCap ? `，将达上限 ${offeringCap}` : ''}。${gained < offering.points ? '仍扣全价，可先传教或召唤腾出容量。' : ''}`;
    const { offeringCapBase, offeringCapPerSanctuary } = FAITH_V30_TUNING;
    const needed = Math.ceil((faith.nextPhantomCost - offeringCapBase) / offeringCapPerSanctuary);
    const summonNote = !remaining.length ? '五类幻影均已召唤。'
      : `第 ${faith.summonedPhantomIds.length + 1} 次召唤需 ${faith.nextPhantomCost} 点${capped && faith.nextPhantomCost > offeringCap
        ? `，高于当前上限 ${offeringCap}。需持有 ${needed} 座圣所将上限升至 ${offeringCapBase + needed * offeringCapPerSanctuary}（当前 ${ownSanctuaries} 座）`
        : ''}。剩余可选 ${remaining.length} 类。`;
    const intro = capped
      ? `<p>供奉点 <b class="num">${faith.offeringPoints}/${offeringCap}</b> · 己方圣所 ${ownSanctuaries} 座</p>`
        + (city ? `<p>${escape(cityName(view, city.id))} · 每轮一次，消耗 ${offering.foodCost} 食物或 ${offering.goldCost} 金币。<strong>${preview}</strong></p>` : '')
      : `<p>供奉点 <b class="num">${faith.offeringPoints}</b> · 下次召唤 ${faith.nextPhantomCost}。控制圣所后，每城每轮可用 10 食物或 20 金币换 5 点。</p>`;
    html += card('s23-faith', `供奉与幻影（传奇训练家） ${civHint('phantom')}`, intro
      + (city ? button('供奉食物', { type: 'MakeOffering', cityId: city.id, resource: 'food' }, !reason && city.food >= offering.foodCost, capped ? reason : undefined)
        + button('供奉金币', { type: 'MakeOffering', cityId: city.id, resource: 'gold' }, !reason && player.gold >= offering.goldCost, capped ? reason : undefined) : '')
      + (capped ? `<p>${summonNote}幻影仅能使用一次。</p>` : '<p>幻影仅能使用一次，召唤费用每次 +15；效果与名人堂可在审计台逐项查看。</p>')
      + remaining.map(definition =>
        button(`召唤${definition.name}`, { type: 'SummonPhantom', category: definition.id }, faith.offeringPoints >= faith.nextPhantomCost)).join('')
      + faith.activePhantoms.map(phantomId => {
        const action: Command['action'] = { type: 'ActivatePhantom', phantomId,
          ...((phantomId === 'engineer' || phantomId === 'artist') && city ? { cityId: city.id } : {}),
          ...(phantomId === 'general' ? { unitIds: own.slice(0, 6).map(unit => unit.id) } : {}) };
        return button(`发动${CIVILIZATION_CONTENT.phantoms.definitions.find(definition => definition.id === phantomId)?.name ?? phantomId}`, action,
          phantomId !== 'scientist' || player.research.techId !== null);
      }).join('') + `<p>名人堂：${escape(faith.hallOfFame.join('、') || '暂无')}</p>`);
  }
  html += card('s24-sanctuaries', v30 ? '圣所挑战与起源胜利 · 80 金建立' : '圣所挑战与起源胜利', '<p>派单位抵达圣所，支付 80 金币建立。部署最多三只宝可梦在两格内挑战守卫，队伍消耗行动并承受战损；集齐四块石板获得起源胜利。</p>'
    + civ.sanctuaries.map(site => {
      const onSite = own.find(unit => hexDistance(unit.position, site.position, view.map) === 0);
      const tileIdx = hexToIndex(site.position, view.map);
      const locate = tileIdx !== null ? locateButton(tileIdx, site.name) : '';
      if (v30 && (tileIdx === null || !view.visibleTileIds.includes(tileIdx))) {
        return `<div class="world-row sanctuary-row is-fogged"><span class="world-row-name">${escape(site.name)} · (${site.position.q},${site.position.r}) · 迷雾中，归属未知 · 状态未知</span>${locate}</div>`;
      }
      return `<div class="world-row sanctuary-row"><span class="world-row-name">${escape(site.name)} · (${site.position.q},${site.position.r}) · ${site.ownerId === null ? '未控制' : civName(view, site.ownerId)} · ${site.guardianDefeated ? '石板已获得' : escape(site.guardianName)}</span>${locate}</div>`
        + (site.ownerId === null && onSite ? button('建立圣所 · 80 金', { type: 'EstablishSanctuary', siteId: site.id, unitId: onSite.id }, player.gold >= 80 && Boolean(onSite.actionLeft)) : '')
        + (site.ownerId === player.id && !site.guardianDefeated ? `<button type="button" data-lineup="guardian:${escape(site.id)}"${disabled || !onSite?.actionLeft ? ' disabled' : ''}>挑战守卫 · 选择阵容</button>` : '');
    }).join('') + `<p>已知石板：${Object.entries(civ.tabletOwners).map(([tablet, owner]) => `${escape(tablet)} → ${civName(view, owner)}`).join('、') || '无'}</p>`);
  // v24 B / C: badge box, circuit gyms, the Elite Four, the own rival.
  html += v24PanelCards(view, button, card);
  // v26 D: TMs, special training, contest-season entries (none before v26).
  html += depthPanelCards(view, button, card);
  const peaceful = viewAtPeaceWithAll(view);
  html += card('s27-championship', '六只队伍与联盟大会', `<p>下一届：第 ${civ.championship.nextRound} 轮。六只宝可梦报名，六队锦标赛、前两名轮空，获得 ${titlesNeeded} 届冠军即胜利${exp.gymCircuit ? '（战胜四天王也计 1 个头衔，四天王最多算 1 个）' : ''}。${isV30(view) ? '大会为表演赛，赛后不改变大地图参赛单位的 HP 与行动。' : '大会战损会写回参赛单位，HP 至少保留 1，并消耗行动。'}</p><p>当前冠军数 ${civ.championship.titlesByPlayer[player.id] ?? 0}/${titlesNeeded} · ${civ.championship.registration ? '已报名' : '未报名'}</p>`
    + `<button type="button" data-lineup="championship:"${disabled || !peaceful || own.length < 6 ? ' disabled' : ''}>${civ.championship.registration ? '调整报名与出场顺序' : '报名 · 选择六只与出场顺序'}</button>`
      + leagueLineupMarkup(view)
      + (civ.championship.lineup?.length && !viewLeagueRoster(view).length ? `<p>本届公布的联盟训练家：${civ.championship.lineup.map(npc => `${escape(npc.name)}（${npc.roster.map(member => CONTENT.species[member.speciesId]?.name ?? member.speciesId).join('、')}）`).join('；')}</p>` : '')
    + `<p>阵容：${own.slice(0, 6).map(unit => `#${unit.id} ${unit.kind === 'pokemon' ? CONTENT.species[unit.speciesId].name : ''}`).join('、')}</p><p>最近冠军：${civ.championship.history.map(season => `第${season.season}届 ${season.championPlayerId === null ? (viewLeagueTrainer(view, season.championEntrantId) ? escape(trainerDisplayName(viewLeagueTrainer(view, season.championEntrantId)!)) : 'NPC') : `文明${season.championPlayerId + 1}`}`).join('；') || '尚未举办'}</p>`);
  const pendingCallDefenders = v30 ? new Set(activeViewCallToArms(view).map(req => req.defenderId)) : new Set<number>();
  html += card('s28-deep-diplomacy', '联盟、贸易与信任', '<p>和平时期可提议结盟与贸易。贸易每五轮给双方 4 金币并增进信任；背叛需 20 金币，信任降至 -50 并进入冷却。</p>'
    + civ.relations.filter(relation => !view.civilizations.find(civ => civ.id === relation.targetPlayerId)?.eliminated).map(relation => {
      const targetPlayerId = relation.targetPlayerId;
      const canPropose = (last: number | null, rejected: number | null) => relation.atPeace
        && view.round > (last ?? -Infinity) + CIVILIZATION_CONTENT.diplomacy.rejectionCooldownRounds
        && view.round > (rejected ?? -Infinity) + CIVILIZATION_CONTENT.diplomacy.rejectionCooldownRounds;
      let controls = `<p>${civFlag(view, targetPlayerId)}${civName(view, targetPlayerId)} · 信任 ${relation.trust} · ${relation.allianceSinceRound !== null ? '同盟' : '无同盟'} · ${relation.tradeSinceRound !== null ? '贸易生效' : '无贸易'}</p>`;
      if (relation.allianceProposal?.proposerId === targetPlayerId) controls += button('接受同盟', { type: 'RespondAlliance', targetPlayerId, accept: true }, relation.atPeace) + button('拒绝同盟', { type: 'RespondAlliance', targetPlayerId, accept: false }, relation.atPeace);
      else if (relation.allianceSinceRound === null) controls += button('提议同盟', { type: 'ProposeAlliance', targetPlayerId }, relation.allianceProposal === null && view.round >= relation.betrayalCooldownUntilRound && canPropose(relation.allianceLastProposalRound, relation.allianceLastRejectedRound));
      else {
        const callPending = pendingCallDefenders.has(targetPlayerId);
        const dissolveReason = callPending ? '有待处理的协防请求，请先在外交面板或协防弹窗中回应' : undefined;
        controls += button('解散同盟', { type: 'DissolveAlliance', targetPlayerId }, !callPending, dissolveReason)
          + button('背叛 · 20 金', { type: 'BetrayAlliance', targetPlayerId }, player.gold >= 20)
          + (callPending ? `<small class="cta-dissolve-reason" data-cta-dissolve-blocked="${targetPlayerId}">请先回应来自 ${escape(civName(view, targetPlayerId))} 的协防请求，不能通过普通解盟跳过。</small>` : '');
      }
      if (relation.tradeProposal?.proposerId === targetPlayerId) controls += button('接受贸易', { type: 'RespondTrade', targetPlayerId, accept: true }, relation.atPeace) + button('拒绝贸易', { type: 'RespondTrade', targetPlayerId, accept: false }, relation.atPeace);
      else if (relation.tradeSinceRound === null) controls += button('提议贸易', { type: 'ProposeTrade', targetPlayerId }, relation.tradeProposal === null && canPropose(relation.tradeLastProposalRound, relation.tradeLastRejectedRound));
      return controls;
    }).join(''));
  currentCtx = { view, issue, actions };
  // W5: skip DOM rebuild when markup & disabled state are unchanged (preserves focus, scroll and checked controls across resize).
  if (root === lastRoot && html === lastHtml && disabled === lastDisabled && root.childElementCount > 0) return;
  const opened = new Set([...root.querySelectorAll<HTMLDetailsElement>('details[open]')].map(element => element.dataset.system));
  const prevLegend = root.querySelector<HTMLSelectElement>('#faith-legend')?.value ?? null;
  const prevTenets = new Set([...root.querySelectorAll<HTMLInputElement>('[data-tenet]:checked')].map(box => box.dataset.tenet));
  lastRoot = root; lastHtml = html; lastDisabled = disabled;
  root.innerHTML = html;
  root.querySelectorAll<HTMLDetailsElement>('details').forEach(element => { element.open = opened.has(element.dataset.system); });
  root.querySelectorAll<HTMLButtonElement>('[data-expansion-action]').forEach(element => element.addEventListener('click', () => {
    const ctx = currentCtx;
    if (!ctx) return;
    const action = ctx.actions[Number(element.dataset.expansionAction)];
    if (!action) return;
    confirmTeachMove(ctx.view, parseAuditAction(action), ctx.issue);
  }));
  // v26: relay battles open the lineup picker (src/browser/lineup-picker.ts).
  root.querySelectorAll<HTMLButtonElement>('[data-lineup]').forEach(element => element.addEventListener('click', () => {
    const ctx = currentCtx;
    if (!ctx) return;
    const [kind, key] = element.dataset.lineup!.split(':') as [PickerKind, string];
    openLineupPicker(ctx.view, { kind, key }, action => ctx.issue(parseAuditAction(action)));
  }));
  const found = root.querySelector<HTMLButtonElement>('#found-faith');
  if (found) {
    const legendSelect = root.querySelector<HTMLSelectElement>('#faith-legend');
    if (legendSelect && prevLegend && [...legendSelect.options].some(option => option.value === prevLegend)) legendSelect.value = prevLegend;
    const legendCards = [...root.querySelectorAll<HTMLButtonElement>('[data-pick-legend]')];
    const syncLegendCards = () => {
      if (!legendSelect) return;
      for (const cardBtn of legendCards) cardBtn.classList.toggle('is-selected', cardBtn.dataset.pickLegend === legendSelect.value);
    };
    legendSelect?.addEventListener('change', syncLegendCards);
    for (const cardBtn of legendCards) cardBtn.addEventListener('click', () => {
      if (!legendSelect || cardBtn.disabled) return;
      legendSelect.value = cardBtn.dataset.pickLegend!;
      syncLegendCards();
    });
    syncLegendCards();
    const boxes = [...root.querySelectorAll<HTMLInputElement>('[data-tenet]')];
    for (const box of boxes) if (prevTenets.has(box.dataset.tenet)) box.checked = true;
    const affordable = !found.disabled;
    const sync = () => {
      const checked = boxes.filter(box => box.checked);
      for (const box of boxes) box.disabled = disabled || (!box.checked && checked.length >= 2);
      found.dataset.ready = String(checked.length === 2);
      found.disabled = !affordable || checked.length !== 2;
      found.title = checked.length === 2 ? '' : `还需选择 ${2 - checked.length} 条教义`;
    };
    boxes.forEach(box => box.addEventListener('change', sync)); sync();
    found.addEventListener('click', () => {
      const ctx = currentCtx;
      if (!ctx) return;
      const tenets = boxes.filter(box => box.checked).map(box => box.dataset.tenet as TenetId);
      if (tenets.length !== 2) return;
      ctx.issue({ type: 'FoundFaith', legend: root.querySelector<HTMLSelectElement>('#faith-legend')!.value as LegendId, tenets });
    });
  }
}

/** v27 ⑥ (pace-v27 §7.4): the world page's league roster — all trainers (met ones in colour, the nemesis marked) and this season's
 *  announced trainers, the viewer's nemesis listed first. Empty before v27. */
function leagueLineupMarkup(view: PlayerView): string {
  if (!viewLeagueRoster(view).length) return '';
  const nemesis = viewNemesis(view), species = contentForView(view).species;
  const lineup = [...(view.expansion?.civilization?.championship.lineup ?? [])]
    .sort((a, b) => Number(b.entrantId === nemesis?.entrantId) - Number(a.entrantId === nemesis?.entrantId));
  const announced = lineup.map(npc => {
    const trainer = viewLeagueTrainer(view, npc.entrantId);
    const team = npc.roster.map(member => species[member.speciesId]?.name ?? member.speciesId).join('、');
    return trainer ? `<li>${trainerChip(view, trainer, 24, `<b>${escape(trainerDisplayName(trainer))}</b>`)}${trainer.id === nemesis?.id ? '<em class="tc-nemesis">宿敌</em>' : ''}<small>${escape(team)}</small></li>`
      : `<li><b>${escape(npc.name)}</b><small>${escape(team)}</small></li>`;
  }).join('');
  return `<div class="league-world" id="league-world"><p>联盟名册${nemesis ? ` · 宿敌：${escape(trainerDisplayName(nemesis))}（击败宿敌：时代分 +1）` : ''}</p>${leagueRosterMarkup(view)}`
    + (announced ? `<p>本届公布的联盟训练家${nemesis && lineup[0]?.entrantId === nemesis.entrantId ? '（宿敌排在第一位）' : ''}：</p><ul class="league-announced">${announced}</ul>` : '') + '</div>';
}
