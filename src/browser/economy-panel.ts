import { GOVERNOR_IDS, GOVERNOR_RULES, GOVERNORS, governorEffectText, promoteCost } from '../content/governors.ts';
import type { GovernorId } from '../content/governors.ts';
import { classTrainingBlocker, usesUnitClasses, viewBadges } from '../core/unit-classes.ts';
import { bindGoldSinkButtons, cityGoldSinkMarkup, citySupplyMarkup } from './late-game-ui.ts';
import { CLASS_IDS, CLASS_NAMES } from '../content/unit-classes.ts';
import { usesBuilders, usesImprovementsV23 } from '../core/improvements.ts';
import { BUILDER_RULES, ROLE_POKEMON } from '../content/roles.ts';
import type { Content, SpeciesId } from '../content/units.ts';
import { CITY_NETWORK_RULES, ESCORT_BONUSES, escortBonusKind } from '../content/city-network.ts';
import { buildableLegends, legendEffectText, legendProductionMarkup, legendSprite, legendTitle } from './legend-panel.ts';
import { openScreen } from './screens.ts';
import { DISTRICTS } from '../content/districts.ts';
import { ERA_ABILITIES, ERA_ABILITY_RULES, WEATHERS, WEATHER_IDS } from '../content/era-abilities.ts';
import type { WeatherId } from '../content/era-abilities.ts';
import { ESSENCE_IDS, ESSENCES, ESSENCE_RULES } from '../content/essences.ts';
import type { EssenceId } from '../content/essences.ts';
import { TYPE_NAMES } from '../content/type-names.ts';
import { leaderEffects } from '../content/leaders.ts';
import { ballPrice, viewPolicyEffects } from '../core/policies.ts';
import { tileYieldReader } from './tile-yields.ts';
import { CREW_SPECIALTIES, IMPROVEMENTS, crewSpecialtyFor } from '../content/improvements.ts';
import { trainableSpeciesIds } from '../core/role-tactics.ts';
import { GAME_CONTENT as BASE_CONTENT, contentForView, techOf } from '../content/units.ts';
import { TREE_GATES } from '../content/tech-tree.ts';
import { treeGateOpen } from '../core/tech-tree.ts';
import type { BallId, BuildingId } from '../content/economy.ts';
import { growthThreshold, maxCityHp, productionCost } from '../core/city.ts';
import { deploymentBlocker, deploymentTileExists } from '../core/movement.ts';
import { cityDistrictDetails } from '../core/districts.ts';
import type { Command, PlayerView, ProductionItem, ProductionOrder } from '../core/model.ts';
import { BIOME_DISPLAY } from './canvas.ts';
import { buildingArtPath } from './building-art.ts';
import { pokemonSpritePath } from './sprites.ts';
import { cityDistrictMarkup, districtTypeCards } from './district-panel.ts';
import type { DistrictId } from '../content/districts.ts';
import { civHint } from './civ-hint.ts';
import { tileCoords } from './tile-coords.ts';
import { statChip, uiIcon } from './ui-icons.ts';
import { PROJECT_HELP, PROJECT_ICONS, projectCardsMarkup, projectEffectText } from './city-projects-ui.ts';
import { CITY_PROJECT_IDS, CITY_PROJECT_INFO } from '../content/pace-v27.ts';
import { cityProjectBlocker, viewCityProjectInput, viewProjectsDone } from '../core/city-projects.ts';
import { cityProjectCandidates } from '../ai/project-plan.ts';
import { installDataTips } from './ui-tip.ts';
import { viewLegendCost } from '../core/legend-favor.ts';
import type { UiIconName } from './ui-icons.ts';
import { CITY_NAME_MAX_LENGTH } from '../content/city-names.ts';
import { FAITH_RULES, LEGENDS } from '../content/faith-legends.ts';
import { FAITH_V30_TUNING, isV30 } from '../content/pace-v30.ts';
import { CONTEST_RULES } from '../core/contests.ts';
import { viewPurifyStatus } from '../core/faith-legends.ts';
import { canRenameCities, cityName, cityNameHtml, escapeHtml, formatCityIdsInText } from './city-names.ts';
import { civLeaderName } from './civ-names.ts';

let rendered = '';
let renamingCityId: number | null = null;
type LegacyProductionItem = Exclude<ProductionItem, { kind: 'district' }>;
let productionKind: ProductionItem['kind'] = 'building';
/** False until the player picks a production tab for this city: until then an empty tab falls through to one with items. */
let kindChosen = false;
let previousCity: number | null = null;
let selectedBuilding: BuildingId | null = null;
type CitySection = 'production' | 'citizens' | 'supplies' | 'research' | 'details';
let citySection: CitySection = 'production';
/** City tabs; 详情 holds the secondary panels (network, essences and gym, bond, buildings) so production fits the first screen. */
const CITY_SECTIONS = [['production', '生产'], ['citizens', '人口与地块'], ['supplies', '物资采购'], ['research', '研究'], ['details', '详情']] as const;
const productionLabels = { building: '建造建筑', pokemon: '训练宝可梦', logistics: '训练开拓队', district: '设施区', legend: '传说奇观', project: '城市计划' } as const;
const buildingActions: Record<BuildingId, { label: string; section: CitySection; kind?: LegacyProductionItem['kind'] }> = {
  headquarters: { label: '训练开拓队', section: 'production', kind: 'logistics' },
  trainingGround: { label: '训练宝可梦', section: 'production', kind: 'pokemon' },
  workshop: { label: '建造建筑', section: 'production', kind: 'building' },
  pasture: { label: '分配工作地块', section: 'citizens' },
  meetingHall: { label: '采购精灵球', section: 'supplies' },
  observatory: { label: '选择研究课题', section: 'research' },
};
function buildingEffect(id: BuildingId): string {
  if (id === 'headquarters') return '文明的联盟总部。失守后文明会被淘汰。';
  const definition = BASE_CONTENT.buildings[id];
  const labels = { food: '食物', production: '生产', gold: '金币', research: '科研' } as const;
  const yields = Object.entries(definition.yields).filter(([, amount]) => amount > 0)
    .map(([key, amount]) => `每轮${labels[key as keyof typeof labels]} +${amount}`);
  if (definition.trainedXp) yields.push(`新训练宝可梦经验 +${definition.trainedXp}`);
  return [...yields, `城市最大 HP +${BASE_CONTENT.balance.city.buildingHp}`].join('；');
}
const YIELD_LABEL = { food: '食物', production: '生产', gold: '金币', research: '科研' } as const;
/** Pixel icon for a production item: building art, the Pokémon / role / legend sprite, or the district's mark. */
function productionIcon(item: ProductionItem): string {
  if (item.kind === 'district') return uiIcon(item.defId as UiIconName, { size: 36, className: 'production-icon district-icon' });
  if (item.kind === 'project') return uiIcon(PROJECT_ICONS[item.defId], { size: 36, className: 'production-icon project-icon' });
  const src = item.kind === 'building' ? buildingArtPath(item.defId) : item.kind === 'pokemon' ? pokemonSpritePath(item.defId)
    : item.kind === 'legend' ? legendSprite(item.defId) : ROLE_POKEMON[item.defId].sprite;
  return `<img class="production-icon${item.kind === 'building' ? ' is-building' : ''}" src="${src}" width="40" height="40" alt="" aria-hidden="true">`;
}
/** Icon chips for a building's per-round yields and training XP (each named by its text). */
function buildingEffectChips(id: BuildingId): string {
  const definition = BASE_CONTENT.buildings[id];
  const chips = Object.entries(definition.yields).filter(([, amount]) => amount > 0)
    .map(([key, amount]) => statChip(key as keyof typeof YIELD_LABEL, `+${amount}`, `${YIELD_LABEL[key as keyof typeof YIELD_LABEL]}/轮`));
  if (definition.trainedXp) chips.push(statChip('star', `+${definition.trainedXp}`, '新训练宝可梦经验'));
  return chips.join('') || buildingEffect(id);
}
/** Rounds to produce `needed` at `rate` per round; null when the city makes no production. */
const roundsFor = (needed: number, rate: number): number | null => rate > 0 ? Math.max(1, Math.ceil(needed / rate)) : null;
const roundsText = (rounds: number | null): string => rounds === null ? '停滞' : `≈${rounds} 轮`;
/** Cumulative rounds until each queued order completes. Mirrors economy.ts: only the head order advances, at most one
 *  order completes per round and its overflow carries to the next. Essence and gym boosts are ignored, hence "≈". */
function queueRounds(progress: readonly number[], costs: readonly number[], rate: number): (number | null)[] {
  if (rate <= 0) return costs.map(() => null);
  let total = 0, carry = 0;
  return costs.map((cost, i) => {
    const start = progress[i] + carry, rounds = Math.max(1, Math.ceil((cost - start) / rate));
    total += rounds; carry = start + rounds * rate - cost;
    return total;
  });
}
/** v17: the city's network bonuses (regional districts, type alliances, trade routes). */
function networkMarkup(view: PlayerView, cityId: number): string {
  const network = view.expansion?.cityNetwork;
  if (!network) return '';
  const bonuses = network.bonuses[cityId] ?? [];
  const gym = view.expansion?.essences?.gyms.find(item => item.cityId === cityId)?.essence;
  return `<section id="city-network" class="city-network"><p class="section-label">城市网络${gym ? ` · ${ESSENCES[gym].name}系城市` : ''}</p>${bonuses.length
    ? `<ul>${bonuses.map(bonus => `<li>${escapeHtml(formatCityIdsInText(view, bonus.label))}<b>${Object.entries(bonus.yield).map(([key, value]) => `${YIELD_LABEL[key as keyof typeof YIELD_LABEL]} +${value}`).join('、')}</b></li>`).join('')}</ul>`
    : `<p class="unit-note">还没有来自其他城市的加成。${CITY_NETWORK_RULES.regionRadius} 格内的己方发电厂、花园会辐射过来；建属性道馆成为属性城市，同属性或互补属性的城市互相加成；用商队开通商路。</p>`}</section>`;
}
/** v19 / v30: registered species the city may not train yet, grouped by class, with what each still needs. */
function lockedSpeciesMarkup(view: PlayerView, content: Content, city: PlayerView['economy']['cities'][number]): string {
  if (!usesUnitClasses(view)) return '';
  const player = view.economy.player, badges = viewBadges(view);
  const locked = trainableSpeciesIds(player, view.gameplayVersion, content, view.eraProgression)
    .flatMap(id => {
      const blocker = classTrainingBlocker(view, player, view.eraProgression, badges, id, content);
      if (blocker) return [{ id, text: blocker.text }];
      if (isV30(view)) {
        const deployReason = deploymentBlocker(view.map, city.position, { kind: 'pokemon', speciesId: id }, content, view);
        if (deployReason) return [{ id, text: deployReason }];
      }
      return [];
    });
  if (!locked.length) return '';
  return `<details class="locked-species" id="locked-species"><summary>暂不能训练 ${locked.length} 种</summary><ul>${CLASS_IDS.flatMap(role => locked.filter(item => content.species[item.id].role === role)
    .map(item => `<li><b>【${CLASS_NAMES[role]}】${content.species[item.id].name}</b><small>${item.text}</small></li>`)).join('')}</ul></details>`;
}
/** v17: escort / carrier choice for settlers and traders (registered species; the type decides the new city's head start). */
function escortSelectMarkup(view: PlayerView, content: Content): string {
  const ids = [...view.economy.player.registeredSpeciesIds].filter(id => content.species[id]).sort();
  // v23: the same escort gives a 工匠 its crew specialty.
  const crew = (id: SpeciesId) => { const item = CREW_SPECIALTIES[crewSpecialtyFor(content.species[id].typeId)]; return usesImprovementsV23(view) ? `／工匠：${item.name}（${item.label}）` : ''; };
  return `<label class="escort-select">随行宝可梦<select id="escort-species">${ids.map(id => `<option value="${id}">${content.species[id].name} · ${usesImprovementsV23(view) ? '开拓队：' : ''}${ESCORT_BONUSES[escortBonusKind(content.species[id].typeId)].label}${crew(id as SpeciesId)}</option>`).join('')}</select></label>`;
}
function withEscort(item: LegacyProductionItem, root: HTMLElement, view: PlayerView): LegacyProductionItem {
  const escort = root.querySelector<HTMLSelectElement>('#escort-species')?.value;
  // v18: only settlers take an escort (traders are always 变隐龙, builders 搬运小匠).
  const takes = item.kind === 'logistics' && (item.defId === 'settler' || (item.defId === 'trader' && !usesBuilders(view)) || (item.defId === 'builder' && usesImprovementsV23(view)));
  return takes && escort ? { ...item, escortId: escort as SpeciesId } : item;
}
/** Playtest 2026-11b: up to two quick-fill suggestions for an idle city, from the options the list offers (so the authority accepts them). */
type QuickFill = { item: LegacyProductionItem; name: string; rounds: number | null; why: string };
export function suggestProduction(view: PlayerView, city: PlayerView['economy']['cities'][number], options: readonly LegacyProductionItem[], rounds: (item: LegacyProductionItem) => number | null): QuickFill[] {
  const content = contentForView(view), picks: QuickFill[] = [];
  const name = (item: LegacyProductionItem) => item.kind === 'building' ? content.buildings[item.defId].name : item.kind === 'legend' ? legendTitle(item.defId) : item.kind === 'project' ? CITY_PROJECT_INFO[item.defId].name : content.units[item.defId].name;
  const fastest = (list: LegacyProductionItem[]) => [...list].sort((a, b) => (rounds(a) ?? 99) - (rounds(b) ?? 99) || (a.defId < b.defId ? -1 : 1))[0];
  const settlers = view.units.filter(unit => unit.ownerId === view.playerId && unit.kind === 'logistics' && unit.role !== 'builder' && unit.role !== 'trader').length
    + view.economy.cities.reduce((sum, other) => sum + other.queue.filter(order => order.item.kind === 'logistics' && order.item.defId === 'settler').length, 0);
  const settler = options.find(item => item.kind === 'logistics' && item.defId === 'settler');
  if (settler && view.economy.cities.length < 4 && !settlers && city.population >= 2) picks.push({ item: settler, name: name(settler), rounds: rounds(settler), why: '城市还少：开拓队去推荐城址建新城。' });
  const building = fastest(options.filter(item => item.kind === 'building'));
  if (building) picks.push({ item: building, name: name(building), rounds: rounds(building), why: '最快建成的建筑，长期产出。' });
  // v27 ③: the project the AI would queue here (the same need order), offered before a Pokémon (an idle city's production has somewhere to go).
  const project = cityProjectCandidates(view, city.id, content)[0]?.item;
  if (project?.kind === 'project' && picks.length < 2 && options.some(item => item.kind === 'project' && item.defId === project.defId))
    picks.push({ item: project, name: name(project), rounds: rounds(project), why: `城市计划：${projectEffectText(view, project.defId, content)}。` });
  const bankruptBlocked = isV30(view) && Boolean(view.economy.player.bankrupt);
  const strength = (item: LegacyProductionItem) => item.kind === 'pokemon' ? content.species[item.defId].attack + content.species[item.defId].defense : -1;
  const pokemon = bankruptBlocked ? undefined
    : [...options.filter(item => item.kind === 'pokemon')].sort((a, b) => strength(b) - strength(a) || (a.defId < b.defId ? -1 : 1))[0];
  if (pokemon?.kind === 'pokemon' && picks.length < 2) picks.push({ item: pokemon, name: name(pokemon), rounds: rounds(pokemon), why: `可训练的最强宝可梦（攻 ${content.species[pokemon.defId].attack} · 防 ${content.species[pokemon.defId].defense}）。` });
  const fallback = bankruptBlocked ? options.find(item => item.kind !== 'pokemon') : options[0];
  if (!picks.length && fallback) picks.push({ item: fallback, name: name(fallback), rounds: rounds(fallback), why: '现在能生产的项目。' });
  return picks.slice(0, 2);
}
function quickFillMarkup(picks: readonly QuickFill[], disabled: boolean): string {
  return picks.length ? `<div class="quick-fill" role="group" aria-label="一键建议">${uiIcon('clipboard', { size: 16, label: '建议' })}${picks.map(pick =>
    `<button type="button" class="quick-fill-btn" data-quick-fill="${pick.item.kind}:${pick.item.defId}" title="${pick.why} 加入队列 · ${roundsText(pick.rounds)}" aria-label="建议：${pick.name}，${roundsText(pick.rounds)}。${pick.why}"${disabled ? ' disabled' : ''}>${productionIcon(pick.item)}<span>${pick.name}</span><small>${roundsText(pick.rounds)}</small></button>`).join('')}</div>` : '';
}
/** v28 §1-D: the city's governor, the governors that can be posted here and upgrades (empty outside v28). */
function governorSection(view: PlayerView, cityId: number, disabled: boolean): string {
  const ledger = view.expansion?.governors;
  if (!ledger) return '';
  const here = GOVERNOR_IDS.find(id => ledger.governors[id]?.cityId === cityId);
  const button = (label: string, action: Command['action'], enabled: boolean, title: string) =>
    `<button type="button" data-governor-action='${JSON.stringify(action)}' title="${title}" ${disabled || !enabled ? 'disabled' : ''}>${label}</button>`;
  const levels = (id: GovernorId, level: number) => GOVERNORS[id].levels.map((effect, k) => `<li class="${k <= level ? 'active' : ''}">${k === 0 ? '基础' : `${k} 级`}：${governorEffectText(effect)}</li>`).join('');
  let body = '';
  if (here) {
    const item = ledger.governors[here]!, definition = GOVERNORS[here];
    body = `<p class="governor-seat"><strong>${definition.name}</strong> · ${definition.role} · ${item.level} 级${item.arrived ? '' : ` · 第 ${item.arrivalRound} 轮到任`}</p><ul class="governor-levels">${levels(here, item.level)}</ul>
      ${item.level < GOVERNOR_RULES.maxLevel ? button(`升到 ${item.level + 1} 级（${promoteCost(item.level)} 点）`, { type: 'PromoteGovernor', governorId: here }, ledger.points >= promoteCost(item.level), governorEffectText(definition.levels[item.level + 1])) : ''}`;
  }
  const options = GOVERNOR_IDS.filter(id => id !== here).map(id => {
    const item = ledger.governors[id], definition = GOVERNORS[id];
    const cost = item ? (item.cityId === null ? '派驻' : '改派') : '招募（1 点）';
    return button(`${cost}${definition.name} · ${definition.role}`, { type: 'AppointGovernor', governorId: id, cityId }, !here && (item !== undefined || ledger.points >= GOVERNOR_RULES.recruitCost), governorEffectText(definition.levels[0]));
  }).join('');
  return `<section id="city-governor" class="improvement-box"><p class="section-label">馆主 · 任命点 ${ledger.points}（已获得 ${ledger.earned}）</p>${body}
    ${here ? '' : `<p class="unit-note">一城一位；新任 2 轮到任，改派按距离。到任后生效，并让羁绊每轮 +${GOVERNOR_RULES.seatedBond}。</p>`}<div class="governor-options">${here ? '' : options}</div></section>`;
}
/** v30 (F4/F6): foreign faith pressure bars and PurifyCity button for an owned city. */
function cityFaithSection(view: PlayerView, cityId: number, disabled: boolean): { banner: string; headerAlert: string; detailsNote: string } {
  const faith = view.expansion?.faith;
  if (!isV30(view) || !faith) return { banner: '', headerAlert: '', detailsNote: '' };
  const foreign = faith.ownCityForeignPressure?.[cityId] ?? [];
  const followerId = faith.cityFaith[cityId];
  const followerFaith = followerId !== undefined ? faith.faiths.find(item => item.founderId === followerId) : undefined;
  const purify = viewPurifyStatus(view, cityId);
  const topForeign = foreign[0];
  const hasHighPressure = Boolean(topForeign && topForeign.pressure >= FAITH_V30_TUNING.pressureWarnThreshold);
  const followsForeign = followerId !== undefined && followerId !== view.playerId;
  const onCooldown = !purify.ok && purify.reason === 'purify-cooldown';
  const showBanner = foreign.length > 0 || followsForeign || onCooldown;
  const followerLabel = followerFaith
    ? `${followerId === view.playerId ? '己方' : '外来'}${LEGENDS[followerFaith.legend].name}信仰`
    : '未改宗';
  if (!showBanner) {
    return {
      banner: '',
      headerAlert: '',
      detailsNote: `<section id="city-faith-empty" class="city-faith"><p class="section-label">城市信仰 · ${escapeHtml(followerLabel)}</p><p class="unit-note">当前无外来信仰压力。</p></section>`,
    };
  }
  const purifyLabel = purify.ok
    ? `净化 · ${purify.gold} 金（外来压力 −${FAITH_V30_TUNING.purifyPressureReduction}）`
    : purify.reason === 'purify-cooldown'
      ? `净化 · 冷却 ${purify.wait} 轮`
      : purify.reason === 'purify-gold'
        ? `净化 · ${FAITH_V30_TUNING.purifyGoldCost} 金（金币不足）`
        : '净化 · 无外来压力';
  const purifyTitle = purify.ok
    ? `花 ${purify.gold} 金使本城每种外来信仰压力 −${FAITH_V30_TUNING.purifyPressureReduction}（冷却 ${FAITH_V30_TUNING.purifyCooldownRounds} 轮）`
    : purify.reason === 'purify-cooldown'
      ? `净化冷却中：第 ${purify.readyAtRound} 轮可再次净化（同一城冷却 ${FAITH_V30_TUNING.purifyCooldownRounds} 轮）`
      : purify.reason === 'purify-gold'
        ? `金币不足：净化需要 ${FAITH_V30_TUNING.purifyGoldCost} 金`
        : '本城没有外来信仰压力';
  const rows = foreign.map(entry => {
    const legend = LEGENDS[entry.legend];
    const high = entry.pressure >= FAITH_V30_TUNING.pressureWarnThreshold;
    return `<div class="faith-pressure-row${high ? ' is-high' : ''}" data-foreign-faith="${entry.founderId}">
      <span class="faith-pressure-label" style="--legend:${legend.color}"><b>${legend.mark}</b>${escapeHtml(legend.name)} · ${escapeHtml(civLeaderName(view, entry.founderId))}</span>
      <span class="faith-pressure-bar" role="progressbar" aria-label="${escapeHtml(`${legend.name}压力 ${entry.pressure}/${FAITH_RULES.convertAt}`)}" aria-valuemin="0" aria-valuemax="${FAITH_RULES.convertAt}" aria-valuenow="${Math.min(entry.pressure, FAITH_RULES.convertAt)}" aria-valuetext="${entry.pressure}/${FAITH_RULES.convertAt}">
        <span style="width:${Math.min(100, entry.pressure)}%;background:${legend.color}"></span>
        <i class="threshold" style="left:${FAITH_V30_TUNING.purifyDetachBelow}%" aria-hidden="true"></i>
      </span>
      <b class="num faith-pressure-val">${entry.pressure}/${FAITH_RULES.convertAt}</b>
    </div>`;
  }).join('');
  const banner = `<section id="city-faith" class="city-faith${hasHighPressure ? ' danger' : ''}" aria-label="外来信仰压力">
    <div class="city-faith-head">
      <p class="section-label">外来信仰压力 · ${escapeHtml(followerLabel)}</p>
      ${hasHighPressure ? `<span class="faith-warn-badge">压力 ≥ ${FAITH_V30_TUNING.pressureWarnThreshold} 预警</span>` : ''}
    </div>
    ${rows ? `<div class="faith-pressure-list">${rows}</div>` : '<p class="unit-note">当前无外来信仰压力。</p>'}
    <div class="city-faith-actions">
      <button type="button" id="purify-city" class="purify-btn" data-purify-city="${cityId}" title="${escapeHtml(purifyTitle)}"${disabled || !purify.ok ? ' disabled' : ''}>${escapeHtml(purifyLabel)}</button>
    </div>
    <p class="unit-note">净化花 ${FAITH_V30_TUNING.purifyGoldCost} 金，每种外来压力 −${FAITH_V30_TUNING.purifyPressureReduction}；若当前外来信仰降到 ${FAITH_V30_TUNING.purifyDetachBelow} 以下则脱离（冷却 ${FAITH_V30_TUNING.purifyCooldownRounds} 轮）。</p>
  </section>`;
  const headerAlert = hasHighPressure && topForeign
    ? ` · <span class="city-alert danger" data-city-faith-alert title="外来信仰压力达到预警阈值，可在下方净化">信仰压力 <b class="num">${topForeign.pressure}</b></span>`
    : '';
  return { banner, headerAlert, detailsNote: '' };
}
export function renderEconomyPanel(view: PlayerView, selectedCity: number | null,
  issue: (action: Command['action']) => void, disabled = false,
  onDistrictPlacement?: (cityId: number, kind: DistrictId) => void): void {
  const CONTENT = contentForView(view);
  if (selectedCity !== previousCity) { productionKind = 'building'; kindChosen = false; citySection = 'production'; selectedBuilding = null; renamingCityId = null; previousCity = selectedCity; }
  const currentCityName = selectedCity !== null ? cityName(view, selectedCity) : '';
  const signature = JSON.stringify([view.economy, view.map.tiles, view.commandSeq, selectedCity, currentCityName, renamingCityId, disabled, productionKind, selectedBuilding, citySection, view.expansion?.governors, view.expansion?.cityNames, view.expansion?.faith, view.expansion?.contests?.own.building]);
  if (signature === rendered) return;
  rendered = signature;
  const root = document.querySelector<HTMLElement>('#economy')!;
  installDataTips();
  const { player, cities } = view.economy;
  const policy = viewPolicyEffects(view);
  const city = cities.find(city => city.id === selectedCity);
  root.hidden = !city;
  if (!city) { root.innerHTML = ''; return; }
  const itemName = (item: ProductionItem): string => item.kind === 'project' ? `${CITY_PROJECT_INFO[item.defId].name}（城市计划）` : item.kind === 'logistics' && item.escortId ? `${CONTENT.units[item.defId].name}（随行 ${CONTENT.species[item.escortId].name}）` : item.kind === 'legend' ? `${legendTitle(item.defId)}（传说奇观）` : item.kind === 'district' ? `${DISTRICTS[item.defId].name}（设施区）` : item.kind === 'building' ? CONTENT.buildings[item.defId].name : CONTENT.units[item.defId].name;
  const readYield = tileYieldReader(view);
  // v27: projects at the civilization's current count, legends at the favoured cost (both the stock cost before v27).
  const costOf = (item: ProductionItem) => item.kind === 'legend' ? viewLegendCost(view, item.defId, CONTENT)
    : productionCost(item, CONTENT, policy.trainingDiscountPercent, leaderEffects(player.leaderId).settlerDiscountPercent, viewProjectsDone(view));
  const hallProgress = view.expansion?.contests?.own.building[city.id];
  const hallShare = hallProgress !== undefined ? Math.max(1, Math.floor(city.yields.production / 2)) : 0;
  const rate = city.yields.production - hallShare;
  const allOptions: LegacyProductionItem[] = [
    ...(Object.keys(CONTENT.buildings) as BuildingId[]).filter(id => {
      const def = CONTENT.buildings[id];
      return def.cost !== null && !city.buildingIds.includes(id) && !city.queue.some(order => order.item.kind === 'building' && order.item.defId === id)
        && (!def.requiredTech || player.research.unlockedIds.includes(def.requiredTech));
    }).map(defId => ({ kind: 'building' as const, defId })),
    ...trainableSpeciesIds(player, view.gameplayVersion, contentForView(view), view.eraProgression)
      .filter(defId => !classTrainingBlocker(view, player, view.eraProgression, viewBadges(view), defId, contentForView(view))
        && (!isV30(view) || deploymentTileExists(view.map, city.position, { kind: 'pokemon', speciesId: defId }, CONTENT, view)))
      .sort((a, b) => CLASS_IDS.indexOf(CONTENT.species[a].role) - CLASS_IDS.indexOf(CONTENT.species[b].role) || (a < b ? -1 : 1))
      .map(defId => ({ kind: 'pokemon' as const, defId })),
    { kind: 'logistics', defId: 'settler' },
    ...(view.expansion?.cityNetwork && city.buildingIds.includes(CITY_NETWORK_RULES.trader.building) ? [{ kind: 'logistics' as const, defId: 'trader' as const }] : []),
    ...(usesBuilders(view) ? [{ kind: 'logistics' as const, defId: 'builder' as const }] : []),
    ...buildableLegends(view, city).map(defId => ({ kind: 'legend' as const, defId })),
    // v27 ③: the projects this city may queue now (absent before v27).
    ...CITY_PROJECT_IDS.filter(defId => cityProjectBlocker(viewCityProjectInput(view, city, CONTENT), defId) === null).map(defId => ({ kind: 'project' as const, defId })),
  ];
  // v22 starts with every building locked behind a tech: open the first tab that has something to produce.
  if (!kindChosen && !allOptions.some(item => item.kind === productionKind)) productionKind = (['building', 'pokemon', 'logistics'] as const).find(kind => allOptions.some(item => item.kind === kind)) ?? productionKind;
  const options = allOptions.filter(item => item.kind === productionKind);
  // Playtest 2026-11b: an idle city's quick fill (UI only: the same SetProductionQueue the list issues).
  const quickFill = city.queue.length ? [] : suggestProduction(view, city, allOptions, item => roundsFor(costOf(item), rate));
  const remaining = Math.max(0, growthThreshold(city) - city.food), net = city.yields.food - 2 * city.population;
  const growthText = net > 0 ? `${Math.max(1, Math.ceil(remaining / net))} 轮后人口 +1` : net < 0 ? '食物不足，人口会减少' : '暂无增长';
  const tileIds = [...new Set([...city.availableTileIds, ...city.workedTileIds])].sort((a, b) => a - b);
  const recovering = view.recoveringUnits.filter(unit => unit.cityId === city.id);
  const essences = view.expansion?.essences;
  const cityEssence = essences?.byCity[city.id];
  const gym = essences?.gyms.find(item => item.cityId === city.id)?.essence;
  const bondInfo = view.expansion?.bonds?.[city.id];
  const isHq = city.id === player.headquartersCityId;
  const bondMarkup = bondInfo && isHq ? `<section id="city-bond" class="city-bond"><p class="section-label">城市羁绊 · 联盟总部始终稳定 ${civHint('bond')}</p></section>` : bondInfo ? `<section id="city-bond" class="city-bond ${bondInfo.bond < 30 ? 'danger' : bondInfo.pressure.total < 0 ? 'warn' : ''}"><p class="section-label">城市羁绊 ${bondInfo.bond}/100 · 每轮 ${bondInfo.pressure.total >= 0 ? '+' : ''}${bondInfo.pressure.total} ${civHint('bond')}</p><div class="bond-bar" aria-hidden="true"><span style="width:${bondInfo.bond}%"></span></div><p class="unit-note">${bondInfo.pressure.parts.map(part => `${part.label} ${part.value >= 0 ? '+' : ''}${part.value}`).join(' · ')}${bondInfo.pressure.total < 0 ? '。降到 0 时城市会脱离成为中立营地；驻军、宝可梦中心和属性道馆可稳住羁绊。' : ''}</p></section>` : '';
  const governorMarkup = governorSection(view, city.id, disabled);
  const faithSection = cityFaithSection(view, city.id, disabled);
  // The bond lives in 详情, so a falling bond is flagged in the header where it cannot be missed.
  const bondAlert = bondInfo && !isHq && (bondInfo.bond < 30 || bondInfo.pressure.total < 0)
    ? ` · <button type="button" class="city-alert ${bondInfo.bond < 30 ? 'danger' : ''}" data-city-section="details" title="城市羁绊正在下降，详见「详情」">羁绊 ${bondInfo.bond} ↓</button>` : '';
  const era = view.expansion?.eraAbilities;
  const weatherMarkup = era?.unlocked.includes('weather') && essences ? `<div class="gym-build"><label>召唤天气（城市周围 ${ERA_ABILITY_RULES.weatherRadius} 格，${ERA_ABILITY_RULES.weatherRounds} 轮）<select id="weather-kind">${WEATHER_IDS.some(id => essences.stock[WEATHERS[id].essence] >= ERA_ABILITY_RULES.weatherCost) ? '' : `<option value="" selected disabled>精华不足（需 ${ERA_ABILITY_RULES.weatherCost}）</option>`}${WEATHER_IDS.map(id => `<option value="${id}" ${essences.stock[WEATHERS[id].essence] < ERA_ABILITY_RULES.weatherCost ? 'disabled' : ''}>${WEATHERS[id].name} · ${ERA_ABILITY_RULES.weatherCost} ${ESSENCES[WEATHERS[id].essence].name}</option>`).join('')}</select></label><button id="summon-weather" ${disabled || view.round < era.own.weatherReadyAtRound || !WEATHER_IDS.some(id => essences.stock[WEATHERS[id].essence] >= ERA_ABILITY_RULES.weatherCost) ? 'disabled' : ''}>${view.round < era.own.weatherReadyAtRound ? `冷却至第 ${era.own.weatherReadyAtRound} 轮` : '召唤'}</button></div><p class="unit-note">${ERA_ABILITIES.weather.description}</p>` : '';
  const essenceMarkup = essences && cityEssence ? `<section id="city-essences" class="city-essences" aria-label="属性精华"><p class="section-label">属性精华 · 每轮</p><div class="essence-row">${ESSENCE_IDS.filter(id => cityEssence[id]).map(id => `<span class="essence-chip" style="--essence:${ESSENCES[id].color}"><b>${ESSENCES[id].mark}</b>+${cityEssence[id]}</span>`).join('') || '<span class="unit-note">暂无</span>'}</div>
      ${gym ? `<p class="gym-status">${ESSENCES[gym].name}道馆：${ESSENCES[gym].types.map(type => TYPE_NAMES[type]).join('、')}系训练消耗精华时进度 +${ESSENCE_RULES.gymTrainingBoost}，出场经验 +${ESSENCE_RULES.gymTrainedXp}，每轮 +${ESSENCE_RULES.gymEssenceYield} ${ESSENCES[gym].name}。</p>`
        : !treeGateOpen(player, 'gym') ? `<p class="unit-note" id="gym-locked">建造属性道馆需要先研究「${techOf(CONTENT, TREE_GATES.gym).name}」。</p>`
        : `<div class="gym-build"><label>建造属性道馆<select id="gym-essence">${ESSENCE_IDS.some(id => essences.stock[id] >= ESSENCE_RULES.gymEssenceCost) ? '' : `<option value="" selected disabled>精华不足（需任一属性 ${ESSENCE_RULES.gymEssenceCost}）</option>`}${ESSENCE_IDS.map(id => `<option value="${id}" ${essences.stock[id] < ESSENCE_RULES.gymEssenceCost ? 'disabled' : ''}>${ESSENCES[id].name}道馆（${ESSENCES[id].types.map(type => TYPE_NAMES[type]).join('/')}）· 库存 ${essences.stock[id]}</option>`).join('')}</select></label><button id="build-gym" ${disabled || player.gold < ESSENCE_RULES.gymGoldCost || !ESSENCE_IDS.some(id => essences.stock[id] >= ESSENCE_RULES.gymEssenceCost) ? 'disabled' : ''}>建造 · ${ESSENCE_RULES.gymEssenceCost} 精华 + ${ESSENCE_RULES.gymGoldCost} 金</button></div>`}
      <p class="unit-note">训练宝可梦时，若有对应精华，每轮自动消耗 ${ESSENCE_RULES.trainingSpend} 点加速 +${ESSENCE_RULES.trainingBoost}。</p>${weatherMarkup}</section>` : '';
  const districtXp = cityDistrictDetails(view, city.id).reduce((sum, district) => sum + district.effects.total.trainedXp, 0);
  const optionEffect = (item: LegacyProductionItem): string => {
    if (item.kind === 'building') return buildingEffectChips(item.defId);
    if (item.kind === 'legend') return `${legendEffectText(item.defId)} · 全世界唯一`;
    if (item.kind === 'project') return projectEffectText(view, item.defId, CONTENT);
    if (item.kind === 'logistics') return item.defId === 'builder' ? `${ROLE_POKEMON.builder.job} ${BUILDER_RULES.charges} 处` : item.defId === 'trader' ? ROLE_POKEMON.trader.job : `${ROLE_POKEMON.settler.job} · 移动 ${CONTENT.units.settler.move} · 无维护费`;
    const species = CONTENT.species[item.defId];
    return `${statChip('attack', species.attack, '战斗力 攻击')}${statChip('defense', species.defense, '防御')}${statChip('gold', `−${species.upkeep}`, '维护 金/轮')}${districtXp ? statChip('star', `+${districtXp}`, '设施区出场经验') : ''}`;
  };
  const queueFull = city.queue.length >= 5;
  const bankruptLocked = isV30(view) && Boolean(player.bankrupt);
  const optionRows = options.map(item => {
    const cost = costOf(item), name = itemName(item), rounds = roundsText(roundsFor(cost, rate));
    const role = item.kind === 'pokemon' && usesUnitClasses(view) ? CONTENT.species[item.defId].role : null;
    const picture = `<span class="production-pic">${productionIcon(item)}${role ? uiIcon(`class:${role}`, { size: 18, label: CLASS_NAMES[role], className: 'production-class-badge' }) : ''}</span>`;
    const pokemonBlocked = item.kind === 'pokemon' && bankruptLocked;
    return `<li><button type="button" class="production-option" data-production-option="${item.kind}:${item.defId}" title="${pokemonBlocked ? '破产期间不能新训宝可梦' : `加入队列 · 单独生产${rounds}`}" ${disabled || queueFull || pokemonBlocked ? 'disabled' : ''}>${picture}<span class="production-option-main"><b>${name}</b><small class="production-effect">${optionEffect(item)}</small></span><span class="production-option-cost">${uiIcon('production', { size: 14, label: '生产' })}<b>${cost}</b><small>${uiIcon('turns', { size: 12 })}${rounds}</small></span></button></li>`;
  }).join('');
  const queueEtas = queueRounds(city.queue.map(order => order.progress), city.queue.map(order => costOf(order.item)), rate);
  const queueMarkup = city.queue.map((order, i) => {
    const cost = costOf(order.item);
    return `<li class="${i === 0 ? 'is-current' : ''}">${productionIcon(order.item)}<div class="queue-body"><div class="queue-name"><span title="${itemName(order.item)}">${itemName(order.item)}</span><span>${order.progress}/${cost}</span></div><div class="queue-progress"><span style="width:${Math.min(100, order.progress * 100 / cost)}%"></span></div></div><span class="queue-eta" title="${i === 0 ? '当前生产' : '排队中'} · 预计完成">${roundsText(queueEtas[i])}</span><div class="queue-actions"><button data-up="${i}" aria-label="上移" title="上移" ${i ? '' : 'disabled'}>▲</button><button data-down="${i}" aria-label="下移" title="下移" ${i < city.queue.length - 1 ? '' : 'disabled'}>▼</button><button data-remove="${i}" aria-label="取消" title="取消">✕</button></div></li>`;
  }).join('');
  const productionHelp = productionKind === 'project' ? PROJECT_HELP : productionKind === 'legend' ? '传说奇观全世界只有一座：先建成的文明得到它，别人在建的同名奇观作废并按一半退还金币。奇观跟着城市走。' : productionKind === 'district' ? '选择设施区类型，再在地图上选格预览；确认后才会加入队列。' : productionKind === 'logistics' ? (view.expansion?.cityNetwork ? `${usesBuilders(view) ? `工匠（${ROLE_POKEMON.builder.species}）修建地块改良，每个能建 ${BUILDER_RULES.charges} 处。` : ''}开拓队（${ROLE_POKEMON.settler.species}）建新城；随行宝可梦的属性决定新城的开局特长（只对开拓队有效）。商队需要本城有友好商店，走到另一座己方城市旁边即可开通商路（目的城 食物 +2、生产 +1，出发城 金币 +3）。${city.buildingIds.includes(CITY_NETWORK_RULES.trader.building) ? '' : '本城还没有友好商店，不能训练商队。'}` : '训练完成后，开拓队出现在城市周围。选中它，前往新的土地建城。') : productionKind === 'pokemon' ? '训练已经登记的宝可梦。完成后在城市周围出场。' : '建筑留在这座城市内，建成后自动提供产出或训练效果。';
  const yieldCell = (key: keyof typeof YIELD_LABEL) => `<div class="yield-item ${key}">${uiIcon(key, { size: 18, label: YIELD_LABEL[key] })}<small aria-hidden="true">${YIELD_LABEL[key]}</small><strong>${city.yields[key]}</strong></div>`;
  const renameAllowed = canRenameCities(view);
  const renameEditing = renameAllowed && renamingCityId === city.id;
  const titleMarkup = renameEditing
    ? `<form id="rename-city-form" class="rename-city-form"><input id="rename-city-input" type="text" maxlength="${CITY_NAME_MAX_LENGTH}" value="${cityNameHtml(view, city.id)}" aria-label="城市新名字" autocomplete="off"><button type="submit" id="rename-city-save" class="primary" ${disabled ? 'disabled' : ''}>保存</button><button type="button" id="rename-city-cancel">取消</button></form>`
    : `<h2 class="economy-title"><span id="city-display-name">${cityNameHtml(view, city.id)}</span>${renameAllowed ? `<button type="button" id="rename-city-btn" class="quiet-button rename-city-btn" title="给这座城市改名（最多 ${CITY_NAME_MAX_LENGTH} 字）" ${disabled ? 'disabled' : ''}>改名</button>` : ''}<span class="civ-badge">文明 ${view.playerId + 1}</span>${isHq ? '<span class="civ-badge hq-badge">联盟总部</span>' : ''}</h2>`;
  root.innerHTML = `<div class="economy-head"><div id="city-summary" class="city-summary">${titleMarkup}
    <p class="city-meta">人口 <b>${city.population}</b> · HP ${city.hp}/${maxCityHp(city, CONTENT)} · 观测者 ${city.population - city.workedTileIds.length} · <span id="city-growth-turns" class="${net > 0 ? '' : 'stalled'}">${growthText}</span>${bondAlert}${faithSection.headerAlert}</p></div>
    <div class="yield-grid" aria-label="城市产出">${yieldCell('food')}${yieldCell('production')}${yieldCell('gold')}${yieldCell('research')}</div>
    <p id="city-yields">产出：食物 ${city.yields.food} / 生产 ${city.yields.production} / 金币 ${city.yields.gold} / 科研 ${city.yields.research}</p></div>
    <div id="city-panel"><div class="city-content">
    <div class="city-navigation" role="group" aria-label="城市管理">${CITY_SECTIONS.map(([section, label]) => `<button data-city-section="${section}" aria-pressed="${citySection === section}">${label}</button>`).join('')}</div>
    ${faithSection.banner}
    ${selectedBuilding ? `<div class="building-context"><div class="building-detail-head"><img class="building-art" src="${buildingArtPath(selectedBuilding)}" width="48" height="40" alt="${CONTENT.buildings[selectedBuilding].name}像素插画"><strong>${CONTENT.buildings[selectedBuilding].name}</strong><button id="building-action">${buildingActions[selectedBuilding].label}</button></div><p id="building-detail">${buildingEffect(selectedBuilding)}</p></div>` : ''}
    ${citySection === 'research' ? '<p class="production-help">这座城市的科研汇入文明研究。在「研究」页面选择课题，所有城市共同推进。</p>' : ''}
    <div class="city-columns"><section class="work-management" ${citySection !== 'citizens' ? 'hidden' : ''}><p class="section-label">工作地块 ${city.workedTileIds.length}/${city.population} · 取消工作可改为观测者，提供科研。</p>
      <div class="work-list"><table><thead><tr><th>地块</th><th>食/产/金/研</th><th>工作</th><th>锁定</th></tr></thead><tbody>${tileIds.map(id => {
        const biome = view.map.tiles[id], worked = city.workedTileIds.includes(id), locked = city.lockedTileIds.includes(id);
        const improvement = view.expansion?.improvements?.tiles.find(tile => tile.tileIndex === id);
        const tile = readYield(id);
        const yieldText = tile ? [tile.yields.food, tile.yields.production, tile.yields.gold, tile.yields.research].join('/') : '—';
        return `<tr><td>${tileCoords(id, view.map)} ${biome ? BIOME_DISPLAY[biome].label : '未知地形'}${improvement ? ` · ${IMPROVEMENTS[improvement.kind].name}` : ''}</td><td>${yieldText}</td><td><input aria-label="工作地块 ${tileCoords(id, view.map)}" type="checkbox" data-work="${id}" ${worked ? 'checked' : ''} ${!worked && city.workedTileIds.length >= city.population ? 'disabled' : ''}></td><td><input aria-label="锁定地块 ${tileCoords(id, view.map)}" type="checkbox" data-lock="${id}" ${locked ? 'checked' : ''} ${worked ? '' : 'disabled'}></td></tr>`;
      }).join('')}</tbody></table></div></section>
      <section class="production-section" ${citySection !== 'production' ? 'hidden' : ''}>
      <div class="production-current" aria-label="当前生产与队列"><p class="section-label queue-heading"><span>生产队列 ${city.queue.length}/5</span><span>每轮 ${rate} 生产${hallShare ? `（另 ${hallShare} 投入华丽大赛馆）` : ''}</span></p>
      ${hallProgress !== undefined ? `<p class="unit-note contest-hall-note" id="contest-hall-production-note">${uiIcon('ribbon', { size: 14 })}华丽大赛馆建造中（进度 ${hallProgress}/${CONTEST_RULES.hallCost}），占用 50% 产能（每轮 ${hallShare} 生产投入大赛馆，生产队列每轮获得 ${rate} 生产）。</p>` : ''}
      <ol id="production-queue">${queueMarkup}</ol>${cityGoldSinkMarkup(view, city.id, disabled)}
      ${city.queue.length ? '' : `<p class="empty-note">队列为空。点击下方项目开始生产${quickFill.length ? '，或一键用建议填上' : ''}。</p>${quickFillMarkup(quickFill, disabled || queueFull)}`}
      ${city.pendingDeployments.length ? `<p id="pending-deployments">待出场 ${city.pendingDeployments.length}：${city.pendingDeployments.map(p => itemName(p.item)).join('、')}</p>` : ''}</div>
      <div class="production-tabs" role="group" aria-label="生产类别">${(Object.keys(productionLabels) as ProductionItem['kind'][]).filter(kind => (kind !== 'district' || view.expansion?.districts) && (kind !== 'legend' || view.expansion?.legends)).map(kind => `<button data-production-kind="${kind}" aria-pressed="${kind === productionKind}" ${disabled ? 'disabled' : ''}>${productionLabels[kind]}</button>`).join('')}</div>
      ${productionKind === 'district' ? districtTypeCards(view, city.id, disabled) : productionKind === 'project' ? projectCardsMarkup(view, city, CONTENT, rate, disabled) : `${productionKind === 'logistics' && view.expansion?.cityNetwork ? escortSelectMarkup(view, CONTENT) : ''}
      ${options.length ? `<ul id="production-list" class="production-list" aria-label="可生产项目 · 点击加入队列">${optionRows}</ul>${queueFull ? '<p class="empty-note">队列已满（5/5）。完成或取消一项后才能继续加入。</p>' : ''}` : productionKind === 'legend' ? '' : '<p class="empty-note">当前没有可建项目。研究新科技可解锁更多建筑。</p>'}
      ${productionKind === 'pokemon' ? lockedSpeciesMarkup(view, CONTENT, city) : ''}`}
      <p class="production-help">${productionHelp}</p>
      ${productionKind === 'legend' ? legendProductionMarkup(view, city) : ''}
      ${cityDistrictMarkup(view, city.id)}</section></div>
    <section ${citySection !== 'supplies' ? 'hidden' : ''}><div class="ball-shop"><label>球种<select id="ball-kind"><option value="pokeBall">精灵球 ${ballPrice(CONTENT.balls.pokeBall.goldCost, policy.ballDiscount)}金</option><option value="greatBall">超级球 ${ballPrice(CONTENT.balls.greatBall.goldCost, policy.ballDiscount)}金</option></select></label>
    <label>数量<input id="ball-quantity" type="number" min="1" value="1"></label><button id="buy-ball">购买球</button></div><p id="shop-requirement" class="production-help"></p>${citySupplyMarkup(view, city.id, disabled)}</section>
    <section class="city-details" ${citySection !== 'details' ? 'hidden' : ''}>
    <p id="resources"><span>金币 <strong>${player.gold}</strong></span><span>精灵球 <strong>${player.ballInventory.pokeBall}</strong></span><span>超级球 <strong>${player.ballInventory.greatBall}</strong></span><span>储备科研 <strong>${player.research.reserve}</strong></span></p>
    <p id="city-growth"><strong>食物消耗 ${city.population * 2} → 盈余 ${net >= 0 ? '+' : ''}${net}</strong><br>库存 ${city.food}/${growthThreshold(city)} · ${growthText}</p>
    ${governorMarkup}
    ${bondMarkup}
    ${faithSection.detailsNote}
    <div class="city-buildings"><p class="section-label">城市建筑 · 点击进入</p><div class="building-list"><button id="city-overview" aria-pressed="${selectedBuilding === null}">城市中心</button>${city.buildingIds.map(id => `<button class="building-entry" data-building="${id}" aria-pressed="${id === selectedBuilding}"><img class="building-art building-entry-art" src="${buildingArtPath(id)}" width="48" height="40" alt="" aria-hidden="true"><span>${CONTENT.buildings[id].name}</span></button>`).join('')}</div></div>
    ${networkMarkup(view, city.id)}
    ${essenceMarkup}
    ${recovering.length ? `<section id="recovering-units" aria-label="休养单位"><p class="section-label">休养单位 ${recovering.length}</p><ul>${recovering.map(unit => `<li>${CONTENT.units[unit.kind === 'pokemon' ? unit.speciesId : unit.role].name} · HP ${unit.hp} · 剩余 ${unit.roundsLeft} 轮</li>`).join('')}</ul></section>` : ''}
    </section></div></div>`;
  const rerender = () => renderEconomyPanel(view, selectedCity, issue, disabled, onDistrictPlacement);
  root.querySelector('#rename-city-btn')?.addEventListener('click', () => {
    renamingCityId = city.id;
    rerender();
    const input = root.querySelector<HTMLInputElement>('#rename-city-input');
    input?.focus();
    input?.select();
  });
  root.querySelector('#rename-city-cancel')?.addEventListener('click', () => { renamingCityId = null; rerender(); });
  root.querySelector('#rename-city-form')?.addEventListener('submit', event => {
    event.preventDefault();
    const value = root.querySelector<HTMLInputElement>('#rename-city-input')?.value.trim() ?? '';
    renamingCityId = null;
    if (value && value !== cityName(view, city.id)) issue({ type: 'RenameCity', cityId: city.id, name: value });
    else rerender();
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-production-kind]')) button.addEventListener('click', () => {
    productionKind = button.dataset.productionKind as ProductionItem['kind']; kindChosen = true; selectedBuilding = null; rerender();
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-district-kind]')) button.addEventListener('click', () => {
    if (onDistrictPlacement) onDistrictPlacement(city.id, button.dataset.districtKind as DistrictId);
  });
  root.querySelector('#city-overview')!.addEventListener('click', () => { selectedBuilding = null; citySection = 'production'; rerender(); });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-city-section]')) button.addEventListener('click', () => {
    citySection = button.dataset.citySection as CitySection; selectedBuilding = null; rerender();
    if (citySection === 'research') openScreen('research', '#research-topic');
  });
  const enterBuilding = (id: BuildingId) => {
    selectedBuilding = id;
    const action = buildingActions[id];
    citySection = action.section;
    if (action.kind) { productionKind = action.kind; kindChosen = true; }
    rerender();
    if (id === 'observatory') openScreen('research', '#research-topic');
  };
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-building]')) button.addEventListener('click', () => {
    enterBuilding(button.dataset.building as BuildingId);
  });
  root.querySelector('#building-action')?.addEventListener('click', () => { if (selectedBuilding) enterBuilding(selectedBuilding); });
  const gymSelect = root.querySelector<HTMLSelectElement>('#gym-essence');
  if (gymSelect && essences) { const first = ESSENCE_IDS.find(id => essences.stock[id] >= ESSENCE_RULES.gymEssenceCost); if (first) gymSelect.value = first; }
  const weatherSelect = root.querySelector<HTMLSelectElement>('#weather-kind');
  if (weatherSelect && essences) { const first = WEATHER_IDS.find(id => essences.stock[WEATHERS[id].essence] >= ERA_ABILITY_RULES.weatherCost); if (first) weatherSelect.value = first; }
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-governor-action]')) button.addEventListener('click', () => issue(JSON.parse(button.dataset.governorAction!) as Command['action']));
  root.querySelector<HTMLButtonElement>('#purify-city')?.addEventListener('click', () => issue({ type: 'PurifyCity', cityId: city.id }));
  root.querySelector('#summon-weather')?.addEventListener('click', () => { if (weatherSelect) issue({ type: 'SummonWeather', cityId: city.id, weather: weatherSelect.value as WeatherId }); });
  root.querySelector('#build-gym')?.addEventListener('click', () => { if (gymSelect) issue({ type: 'BuildGym', cityId: city.id, essence: gymSelect.value as EssenceId }); });
  const updateShop = () => {
    const ballId = root.querySelector<HTMLSelectElement>('#ball-kind')!.value as BallId;
    const quantity = Number(root.querySelector<HTMLInputElement>('#ball-quantity')!.value);
    const ball = CONTENT.balls[ballId];
    const reason = !player.research.unlockedIds.includes(ball.requiredTech) ? `需要先研究「${CONTENT.techs[ball.requiredTech].name}」。`
      : !Number.isSafeInteger(quantity) || quantity < 1 ? '请输入正整数数量。'
      : player.gold < ballPrice(ball.goldCost, policy.ballDiscount) * quantity ? `金币不足，需要 ${ballPrice(ball.goldCost, policy.ballDiscount) * quantity} 金币。` : `采购费用 ${ballPrice(ball.goldCost, policy.ballDiscount) * quantity} 金币。`;
    root.querySelector('#shop-requirement')!.textContent = reason;
    root.querySelector<HTMLButtonElement>('#buy-ball')!.disabled = disabled || !player.research.unlockedIds.includes(ball.requiredTech)
      || !Number.isSafeInteger(quantity) || quantity < 1 || player.gold < ballPrice(ball.goldCost, policy.ballDiscount) * quantity;
  };
  root.querySelector('#ball-kind')!.addEventListener('change', updateShop);
  root.querySelector('#ball-quantity')!.addEventListener('input', updateShop);
  updateShop();
  const setQueue = (orders: ProductionOrder[]) => issue({ type: 'SetProductionQueue', cityId: city.id,
    orders: orders.map(order => ({ orderId: order.id, item: order.item })) });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-production-option]')) button.addEventListener('click', () => {
    const item = options.find(option => `${option.kind}:${option.defId}` === button.dataset.productionOption);
    if (item) issue({ type: 'SetProductionQueue', cityId: city.id,
      orders: [...city.queue.map(order => ({ orderId: order.id, item: order.item })), { item: withEscort(item, root, view) }] });
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-quick-fill]')) button.addEventListener('click', () => {
    const item = quickFill.find(entry => `${entry.item.kind}:${entry.item.defId}` === button.dataset.quickFill)?.item;
    if (item) issue({ type: 'SetProductionQueue', cityId: city.id, orders: [{ item }] });
  });
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-up], [data-down], [data-remove]')) button.addEventListener('click', () => {
    const orders = [...city.queue];
    if (button.dataset.remove !== undefined) orders.splice(Number(button.dataset.remove), 1);
    else { const i = Number(button.dataset.up ?? button.dataset.down), j = i + (button.dataset.up === undefined ? 1 : -1); [orders[i], orders[j]] = [orders[j], orders[i]]; }
    setQueue(orders);
  });
  for (const input of root.querySelectorAll<HTMLInputElement>('[data-work], [data-lock]')) input.addEventListener('change', () => {
    const id = Number(input.dataset.work ?? input.dataset.lock);
    let workedTileIds = [...city.workedTileIds], lockedTileIds = [...city.lockedTileIds];
    if (input.dataset.work !== undefined) {
      workedTileIds = input.checked ? [...workedTileIds, id] : workedTileIds.filter(tile => tile !== id);
      lockedTileIds = lockedTileIds.filter(tile => workedTileIds.includes(tile));
    } else lockedTileIds = input.checked ? [...lockedTileIds, id] : lockedTileIds.filter(tile => tile !== id);
    issue({ type: 'AssignWork', cityId: city.id, workedTileIds, lockedTileIds });
  });
  bindGoldSinkButtons(root, issue, view);
  root.querySelector('#buy-ball')!.addEventListener('click', () => issue({ type: 'BuyBall', cityId: city.id,
    ballId: root.querySelector<HTMLSelectElement>('#ball-kind')!.value as BallId,
    quantity: Number(root.querySelector<HTMLInputElement>('#ball-quantity')!.value) }));
}
