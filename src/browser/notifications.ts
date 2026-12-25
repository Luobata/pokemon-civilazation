import { lateTuning } from '../content/depth-v26.ts';
import { CITY_PROJECT_INFO } from '../content/pace-v27.ts';
import { cityProjectResultText } from './city-projects-ui.ts';
import { IMPROVEMENTS } from '../content/improvements.ts';
import { pillageRewardLabel } from '../core/pillage.ts';
import { hexDistance, hexToIndex } from '../core/hex.ts';
import { rivalMemory } from './rival-tracker.ts';
import { tileCoords } from './tile-coords.ts';
// Civilization-style notifications for the viewer's own milestones and threats (research, production, growth,
// wonders, war, knocked-out units, attacked cities). Pure description from the PlayerView; the notification rail
// (notification-rail.ts) shows them and main.ts decides what a click does.
// `persistent` notifications ask for a decision or report a threat: they stay until handled, resolved or dismissed.
// The rest are informational and fade on their own once the player has control again.
import { ITEM_BALLS, OBJECTIVES } from '../content/opening.ts';
import { discoveryText } from '../content/discoveries.ts';
import { ROLE_POKEMON } from '../content/roles.ts';
import { ESCORT_BONUSES } from '../content/city-network.ts';
import type { PlayerView, VisibleEvent } from '../core/model.ts';
import { contentForView, techOf } from '../content/units.ts';
import { DISTRICTS } from '../content/districts.ts';
import { ERA_AGES } from '../content/era-honors.ts';
import { DEDICATION_RULES } from '../content/dedications.ts';
import { PROMOTION_TRAITS } from '../content/promotions.ts';
import { LEGEND_WONDERS } from '../content/legend-wonders.ts';
import { researchTaskToast } from './research-card.ts';
import { ESSENCES } from '../content/essences.ts';
import { GYM_LEADERS } from '../content/gym-circuit.ts';
import { traceTurns } from '../core/team-battle.ts';
import type { BattleTraceV26 } from '../core/team-battle.ts';
import type { BattleTrace } from '../core/civilization-systems.ts';
import { rivalSays } from './gym-panel.ts';
import { leagueCountdown, leagueSummary } from './league-card.ts';
import { latestReplayKey, replayKey, storedReplay } from './battle-replay.ts';
import { depthToast } from './late-game-ui.ts';
import { encounterToast } from './encounter-ui.ts';
import { civName } from './civ-names.ts';
import { cityName } from './city-names.ts';
import { DISASTER_NAMES, disasterEffectText } from '../core/disasters.ts';
import { GOVERNORS } from '../content/governors.ts';
import { GREAT_PEOPLE_BY_ID } from '../content/great-people.ts';
import { NEST_TIER_NAMES } from '../core/nest-growth.ts';
import { CASUS_BELLI_NAMES, GRIEVANCE_RULES, WEARINESS_RULES } from '../core/grievances.ts';
import { FAITH_RULES, LEGENDS } from '../content/faith-legends.ts';
import { WORLD_DEFINITIONS } from '../content/world-systems.ts';
import { activeViewCallToArms } from '../core/alliances.ts';
import { viewProjectedNextGold } from '../core/economy.ts';
import { FAITH_V30_TUNING, isV30, pace30Tuning } from '../content/pace-v30.ts';

/** `battle` (depth-v26 §2.5): opens the replay of an own gym / guardian / Elite Four result (battle-replay.ts key). */
export type ToastTarget = { kind: 'screen'; screen: 'research' | 'legends' | 'era' | 'diplomacy' | 'world' | 'log' } | { kind: 'city'; cityId: number } | { kind: 'unit'; unitId: number }
  | { kind: 'battle'; key: string } | { kind: 'tile'; tileIndex: number } | null;
export type ToastTone = 'research' | 'production' | 'growth' | 'wonder' | 'war' | 'info';
/** When a persistent notification has been handled without clicking it (the player made the choice elsewhere). */
export type ToastResolve = { kind: 'research' } | { kind: 'city-queued'; cityId: number } | { kind: 'peace-answered'; otherId: number }
  | { kind: 'unit-recovered'; unitId: number } | { kind: 'dedication' } | { kind: 'faith-pressure'; cityId: number }
  | { kind: 'call-to-arms-answered'; defenderId: number; aggressorId: number } | { kind: 'gold-deficit' };
export type Toast = { id: number; tone: ToastTone; icon: string; title: string; detail: string; action?: string; target: ToastTarget;
  persistent: boolean; resolve?: ToastResolve; /** A newer notification with the same key replaces the older one. */ key?: string;
  /** Playtest 2026-11 U8: a strategic event (war, a city lost or taken, a legend clue, the rival, the league, a wonder lost) is drawn apart from routine pings. */
  strategic?: true };
type ToastOptions = { persistent?: boolean; resolve?: ToastResolve; key?: string };
/** Marks a toast as a strategic event (null stays null). */
const strategic = (item: Toast | null): Toast | null => item && { ...item, strategic: true };
/** What the client remembers from before the events (cities the viewer owned, names of units that are gone). */
export type ToastMemory = { ownCityIds?: ReadonlySet<number>; unitName?: (unitId: number) => string | undefined };

let serial = 0;
const toast = (tone: ToastTone, icon: string, title: string, detail: string, target: ToastTarget, action?: string, options: ToastOptions = {}): Toast =>
  ({ id: ++serial, tone, icon, title, detail, target, ...(action ? { action } : {}), persistent: options.persistent ?? false,
    ...(options.resolve ? { resolve: options.resolve } : {}), ...(options.key ? { key: options.key } : {}) });
/** Options for a notification that waits for the player. */
const decision = (resolve?: ToastResolve, key?: string): ToastOptions => ({ persistent: true, ...(resolve ? { resolve } : {}), ...(key ? { key } : {}) });

/**
 * Playtest 2026-11b N4: a v26 relay result in words — who won, how many Pokémon each side has left, the turns, and the estimate the
 * lineup picker showed (from the stored replay). Null for a v24/v25 auto-battle (those keep the power comparison).
 */
export function relayResultText(battle: BattleTrace | BattleTraceV26, victory: boolean, foe: string, key: string): string | null {
  if (!('format' in battle) || battle.format !== 'relay') return null;
  const trace = battle, fainted = new Set(trace.turns.flatMap(turn => turn.acts.flatMap(act => act.kind === 'faint' ? [act.id] : [])));
  const left = (side: 'home' | 'away') => `${trace.lineups[side].filter(id => !fainted.has(id)).length}/${trace.lineups[side].length}`;
  const estimate = storedReplay(key)?.estimate;
  return `${victory ? '你的队伍获胜' : `${foe}获胜`}（你剩 ${left('home')} 只，${foe}剩 ${left('away')} 只，${traceTurns(trace)} 回合）。${estimate === undefined ? '' : `赛前估计胜率 ${estimate}%。`}`;
}

/** Returns the highest overlord bond tier newly crossed (1/2/3 at 15/40/75), or null when no tier was crossed. */
export function overlordTierReached(bondBefore: number, bondAfter: number): 1 | 2 | 3 | null {
  const { tier1Bond, tier2Bond, tier3Bond } = WORLD_DEFINITIONS.overlords;
  if (bondBefore < tier3Bond && bondAfter >= tier3Bond) return 3;
  if (bondBefore < tier2Bond && bondAfter >= tier2Bond) return 2;
  if (bondBefore < tier1Bond && bondAfter >= tier1Bond) return 1;
  return null;
}

function yieldSummary(yields: Partial<{ food: number; production: number; gold: number; research: number }>): string {
  const labels: [keyof typeof yields, string][] = [['food', '食物'], ['production', '生产'], ['gold', '金币'], ['research', '科研']];
  return labels.filter(([key]) => yields[key]).map(([key, label]) => `${label} +${yields[key]}`).join('、');
}

/** The toast for one presented event, or null when it is not a personal milestone. */
export function toastFor(payload: VisibleEvent['payload'], view: PlayerView, memory: ToastMemory = {}): Toast | null {
  const me = view.playerId, content = contentForView(view);
  const ownCity = (cityId: number) => view.economy.cities.some(city => city.id === cityId);
  const idle = (cityId: number) => view.economy.cities.find(city => city.id === cityId)?.queue.length === 0;
  const produced = (cityId: number) => idle(cityId) ? decision({ kind: 'city-queued', cityId }) : {};
  switch (payload.type) {
    case 'TechCompleted': {
      if (payload.playerId !== me) return null;
      const choose = view.economy.player.research.techId === null;
      return toast('research', '⚗', `研究完成：${techOf(content, payload.techId).name}`, choose ? '选择下一项研究。' : '已自动继续下一项研究。',
        { kind: 'screen', screen: 'research' }, choose ? '选择研究' : '查看', choose ? decision({ kind: 'research' }, 'choose-research') : {});
    }
    case 'BuildingCompleted':
      if (payload.playerId !== me) return null;
      return toast('production', '🏛', `${cityName(view, payload.cityId)}建成：${content.buildings[payload.definitionId].name}`, idle(payload.cityId) ? '生产队列空了，选择下一项。' : '队列继续生产下一项。',
        { kind: 'city', cityId: payload.cityId }, idle(payload.cityId) ? '选择生产' : '查看城市', produced(payload.cityId));
    case 'CityProjectCompleted':
      if (payload.playerId !== me) return null;
      return toast('production', '★', `${cityName(view, payload.cityId)}完成计划：${CITY_PROJECT_INFO[payload.projectId].name}（第 ${payload.nth} 次）`, `${cityProjectResultText(payload, content)}${idle(payload.cityId) ? ' 生产队列空了，选择下一项。' : ''}`,
        { kind: 'city', cityId: payload.cityId }, idle(payload.cityId) ? '选择生产' : '查看城市', produced(payload.cityId));
    case 'DistrictCompleted':
      if (payload.playerId !== me) return null;
      return toast('production', '▣', `${cityName(view, payload.cityId)}建成设施区：${DISTRICTS[payload.kind].name}`, idle(payload.cityId) ? '生产队列空了，选择下一项。' : '队列继续生产下一项。',
        { kind: 'city', cityId: payload.cityId }, idle(payload.cityId) ? '选择生产' : '查看城市', produced(payload.cityId));
    case 'UnitTrained': {
      if (payload.playerId !== me) return null;
      const unit = payload.unit, name = unit.kind === 'pokemon' ? content.species[unit.speciesId].name : `${ROLE_POKEMON[unit.role].unitName}（${ROLE_POKEMON[unit.role].species}）`;
      const hint = unit.kind === 'pokemon' ? '新单位已在城市旁出场。' : { settler: '选中它，去建立新城市。', builder: '选中它，到己方地块上修建改良。', trader: '选中它，走到另一座己方城市旁开通商路。' }[unit.role];
      return toast('production', '★', `${cityName(view, payload.cityId)}训练完成：${name}`, hint,
        { kind: 'unit', unitId: unit.id }, '选中', decision());
    }
    case 'ProductionWaiting':
      if (payload.playerId !== me) return null;
      return toast('production', '⏸', `${cityName(view, payload.cityId)}的单位等待出场`, '城市周围没有空位，腾出相邻格子即可出场。', { kind: 'city', cityId: payload.cityId }, '查看城市',
        decision(undefined, `waiting:${payload.cityId}`));
    case 'CityFounded':
      if (payload.playerId !== me) return null;
      return toast('growth', '⚑', `建立了新城市「${cityName(view, payload.cityId, payload.playerId)}」`, '为新城市选择第一项生产。', { kind: 'city', cityId: payload.cityId }, '选择生产',
        decision({ kind: 'city-queued', cityId: payload.cityId }));
    case 'CityRenamed':
      if (payload.playerId !== me) return null;
      return toast('info', '✎', `城市已改名为「${payload.name}」`, '新名字已更新到地图、通知与商路中。', { kind: 'city', cityId: payload.cityId }, '查看城市');
    case 'CityFoodSettled':
      if (payload.playerId !== me || payload.populationAfter === payload.populationBefore || !ownCity(payload.cityId)) return null;
      return payload.populationAfter > payload.populationBefore
        ? toast('growth', '↑', `${cityName(view, payload.cityId)}人口增长到 ${payload.populationAfter}`, '新居民会自动耕作最好的地块。', { kind: 'city', cityId: payload.cityId }, '查看城市')
        : toast('war', '↓', `${cityName(view, payload.cityId)}饥荒，人口降到 ${payload.populationAfter}`, '食物不足：调整耕作地块或减少维护。', { kind: 'city', cityId: payload.cityId }, '查看城市',
          decision(undefined, `famine:${payload.cityId}`));
    case 'DiscoveryMade':
      if (payload.playerId !== me) return null;
      return toast('research', '✦', `图鉴发现「${discoveryText(payload.techId).name}」`, `${techOf(content, payload.techId).name} 研究进度 +${payload.bonus}。`, { kind: 'screen', screen: 'research' }, '查看');
    case 'EraAgeBegan':
      if (payload.playerId !== me) return null;
      // v22: the new era asks for dedication cards; the notification stays until they are chosen.
      if (payload.dedicationPicks) return toast(payload.age === 'dark' ? 'war' : 'wonder', '◷', `进入${payload.heroic ? '英雄时代' : ERA_AGES[payload.age].name}`,
        `选择 ${payload.dedicationPicks} 张时代献礼。${payload.age === 'golden' ? DEDICATION_RULES.goldenDescription : ERA_AGES[payload.age].description}`, { kind: 'screen', screen: 'era' }, '选择献礼',
        decision({ kind: 'dedication' }, 'choose-dedication'));
      return toast(payload.age === 'dark' ? 'war' : 'wonder', '◷', `进入${ERA_AGES[payload.age].name}`, ERA_AGES[payload.age].description, { kind: 'screen', screen: 'era' }, '查看', decision());
    case 'UnitPromoted':
      if (payload.playerId !== me) return null;
      return toast('info', '⌃', `晋升：获得特性「${PROMOTION_TRAITS[payload.trait].name}」`, PROMOTION_TRAITS[payload.trait].summary, { kind: 'unit', unitId: payload.unitId }, '选中');
    case 'LegendClueFound':
      if (payload.playerId !== me) return null;
      return strategic(toast('wonder', '✧', `传说线索：${LEGEND_WONDERS[payload.legendId].name}`, `剧情第一章已解锁。可以在合适的城市建造「${LEGEND_WONDERS[payload.legendId].wonderName}」。`, { kind: 'screen', screen: 'legends' }, '查看传说', decision()));
    case 'LegendWonderCompleted':
      return payload.playerId === me ? null // the full-screen story card covers it
        : toast('wonder', '♛', `${civName(view, payload.playerId)}建成了「${LEGEND_WONDERS[payload.legendId].wonderName}」`, `${LEGEND_WONDERS[payload.legendId].name} 的奇观已被他人建成。`, { kind: 'screen', screen: 'legends' }, '查看传说');
    case 'LegendWonderLost':
      if (payload.playerId !== me) return null;
      return strategic(toast('war', '✕', `「${LEGEND_WONDERS[payload.legendId].wonderName}」被别人抢先建成`, `${cityName(view, payload.cityId)}的工程作废，退还 ${payload.refund} 金。${payload.trail ? `传说踪迹：这座城的下一座传说自带 ${payload.trail} 生产。` : ''}`, { kind: 'city', cityId: payload.cityId }, '选择生产',
        idle(payload.cityId) ? produced(payload.cityId) : decision()));
    case 'DiplomacyChanged': {
      const relation = payload.relation;
      if (relation.a !== me && relation.b !== me) return null;
      const other = relation.a === me ? relation.b : relation.a;
      if (relation.proposal && relation.proposal.recipientId === me) {
        const rep = relation.proposal.reparations;
        const detail = rep
          ? rep.payerId === me
            ? `对方要求你支付 ${rep.gold} 金停战赔款；在外交页面接受或拒绝。`
            : `对方愿支付 ${rep.gold} 金停战赔款（已托管）；在外交页面接受或拒绝。`
          : '在外交页面接受或拒绝。';
        return toast('info', '✉', `${civName(view, other)}提议${rep ? '赔款' : ''}停战`, detail, { kind: 'screen', screen: 'diplomacy' }, '外交',
          decision({ kind: 'peace-answered', otherId: other }, `peace:${other}`));
      }
      if (relation.status === 'war' && relation.changedAtRound >= view.round - 1 && relation.declaredBy !== me) return strategic(toast('war', '⚔', `${civName(view, other)}向你宣战！`, '保护城市和开拓队。', { kind: 'screen', screen: 'diplomacy' }, '外交',
        decision(undefined, `war:${other}`)));
      return null;
    }
    case 'ReparationsPaid': {
      if (payload.payeeId === me) {
        return toast('growth', '✉', `收到停战赔款 ${payload.gold} 金`, `${civName(view, payload.payerId)} 支付了 ${payload.gold} 金停战赔款；双方进入 10 轮固定停战冷却。`, { kind: 'screen', screen: 'diplomacy' }, '外交');
      }
      if (payload.payerId === me) {
        return toast('info', '✉', `已支付停战赔款 ${payload.gold} 金`, `向 ${civName(view, payload.payeeId)} 支付了 ${payload.gold} 金停战赔款；双方进入 10 轮固定停战冷却。`, { kind: 'screen', screen: 'diplomacy' }, '外交');
      }
      return toast('info', '✉', `${civName(view, payload.payerId)} 向 ${civName(view, payload.payeeId)} 赔款 ${payload.gold} 金停战`, '双方已缔结赔款停战协定（固定冷却 10 轮）。', { kind: 'screen', screen: 'diplomacy' }, '外交');
    }
    case 'ReparationsRefunded':
      if (payload.playerId !== me) return null;
      return toast('info', '✉', `退还停战托管金 ${payload.gold} 金`, '停战提案被拒、过期或对方出局，已托管的赔款已全额退回国库。', { kind: 'screen', screen: 'diplomacy' }, '外交');
    case 'CallToArmsIssued':
      if (payload.playerId !== me) return null;
      return strategic(toast('war', '⚔', `${civName(view, payload.defenderId)} 请求协防`,
        `${civName(view, payload.aggressorId)} 向盟友宣战：参战信任 +15 但本届大会不能报名；拒绝解除同盟、信任 −25、10 轮冷却。`,
        { kind: 'screen', screen: 'diplomacy' }, '处理协防',
        decision({ kind: 'call-to-arms-answered', defenderId: payload.defenderId, aggressorId: payload.aggressorId }, `cta:${payload.defenderId}:${payload.aggressorId}`)));
    case 'CallToArmsResponded':
      return payload.join
        ? toast('war', '⚔', `${payload.playerId === me ? '你' : civName(view, payload.playerId)}响应协防，向${civName(view, payload.aggressorId)}宣战`,
          `响应了${civName(view, payload.defenderId)}的协防请求（信任 +15）。`, { kind: 'screen', screen: 'diplomacy' }, '外交')
        : toast('info', '✕', `${payload.playerId === me ? '你' : civName(view, payload.playerId)}拒绝了${civName(view, payload.defenderId)}的协防请求`,
          '同盟已解除，信任 −25，10 轮内不能重新结盟。', { kind: 'screen', screen: 'diplomacy' }, '外交');
    case 'AllianceChanged': {
      if (!payload.playerIds.includes(me)) return null;
      const other = payload.playerIds[0] === me ? payload.playerIds[1] : payload.playerIds[0];
      if (payload.status === 'rejected' && (payload.proposerId === undefined || payload.proposerId === me)) {
        return toast('info', '✕', `${civName(view, other)}拒绝了你的结盟提议`, '10 轮后可以再次提议结盟。', { kind: 'screen', screen: 'world' }, '查看');
      }
      if (payload.status === 'expired') {
        return toast('info', '…', `与${civName(view, other)}的结盟提议已过期`, '结盟提案在 5 轮内未获回应，已自动取消。', { kind: 'screen', screen: 'world' }, '查看');
      }
      return null;
    }
    case 'ImprovementPillaged': {
      if (payload.ownerId !== me && payload.playerId !== me) return null;
      const name = IMPROVEMENTS[payload.kind].name;
      if (payload.playerId === me) return toast('war', '⚔', `掠夺了${name}`, pillageRewardLabel(payload.reward), payload.reward.cityId !== undefined ? { kind: 'city', cityId: payload.reward.cityId } : null);
      const city = [...view.economy.cities].sort((a, b) => hexDistance(a.position, payload.position, view.map) - hexDistance(b.position, payload.position, view.map) || a.id - b.id)[0];
      return toast('war', '⚔', `你的${name}被${civName(view, payload.playerId)}掠夺`, '改良已损坏，不再产出；派工匠站上去修复（不消耗次数）。', city ? { kind: 'city', cityId: city.id } : null, city ? '查看城市' : undefined);
    }
    // v28 §1-E: denouncements, the cause of a declaration, war weariness.
    case 'Denounced':
      if (payload.targetPlayerId !== me) return null;
      return toast('war', '✋', `${civName(view, payload.playerId)}谴责了你`, `${GRIEVANCE_RULES.denounceWait} 轮后它对你宣战算正式宣战。你对它的不满 +${GRIEVANCE_RULES.denounce}。`, { kind: 'screen', screen: 'diplomacy' }, '外交');
    case 'WarDeclaredWithCause':
      if (payload.targetPlayerId === me || payload.playerId === me) return null; // the war toast covers the two sides
      return toast('info', '⚔', `${civName(view, payload.playerId)}以「${CASUS_BELLI_NAMES[payload.cause]}」向${civName(view, payload.targetPlayerId)}宣战`, `各文明对它的不满增加（受害方 +${payload.grievance}，旁观者减半）。`, { kind: 'screen', screen: 'diplomacy' }, '外交');
    case 'WearyTruce':
      if (!payload.playerIds.includes(me)) return null;
      return toast('info', '☁', `厌战停战：第 ${payload.untilRound} 轮前不能再宣战`, `双方因厌战停战，休战期内这一对文明不能互相宣战。`, { kind: 'screen', screen: 'diplomacy' }, '外交');
    case 'WarWearinessChanged':
      if (payload.playerId !== me) return null;
      return toast(payload.penalty ? 'war' : 'growth', '☁', payload.penalty ? `厌战：满意度每轮 −${payload.penalty}` : '厌战消退，满意度不再额外下降', `厌战值 ${payload.weariness}。停战后每轮 −${WEARINESS_RULES.peaceRecovery}。`, { kind: 'screen', screen: 'diplomacy' }, '外交');
    // v28 §1-D: governors.
    case 'GovernorPointsEarned':
      if (payload.playerId !== me) return null;
      return toast('info', '印', `获得馆主任命点（现有 ${payload.points} 点）`, '在城市面板「详情」里招募或升级馆主。', null);
    case 'GovernorRecalled':
      if (payload.playerId !== me) return null;
      return toast('war', '印', `${GOVERNORS[payload.governorId].name}失去了驻地`, '城市易主，馆主回到待命，可以改派到别的城市。', null);
    // v28 phase 4: named Great People & growing nests.
    case 'GreatPersonRecruited': {
      const person = GREAT_PEOPLE_BY_ID[payload.personId];
      if (!person) return null;
      return payload.playerId === me
        ? strategic(toast('wonder', '★', `招募了伟人「${person.name}」`, `${person.title}：${person.effectText} 打开「世界」页即可发动。`, { kind: 'screen', screen: 'world' }, '查看伟人', decision()))
        : toast('info', '★', `${civName(view, payload.playerId)}招募了伟人「${person.name}」`, `${person.title}已被该文明抢先招走，下一位候选已入池。`, { kind: 'screen', screen: 'world' }, '查看');
    }
    case 'GreatPersonActivated': {
      if (payload.playerId !== me) return null;
      const person = GREAT_PEOPLE_BY_ID[payload.personId];
      return toast('wonder', '✦', `${person?.name ?? payload.personId}发动了伟人能力`, payload.summary, { kind: 'screen', screen: 'world' }, '查看');
    }
    case 'WorldNestGrew':
      return toast('war', '!', `暴走巢穴成长为 ${payload.tier} 级「${NEST_TIER_NAMES[payload.tier]}」`, '刷出的暴走宝可梦更强，2 级起还会向荒野分巢；尽早派宝可梦清剿。', { kind: 'tile', tileIndex: payload.tileIndex }, '定位');
    case 'WorldNestSpread':
      return toast('war', '!', '暴走巢穴向荒野分出了新巢', '发现了一座新生成的初生野巢，清剿可获金币、满意度与经验。', { kind: 'tile', tileIndex: payload.tileIndex }, '定位');
    case 'WorldNestCleared':
      if (payload.playerId !== me) return null;
      return toast('growth', '✔', `清剿了${payload.tier ? `${payload.tier} 级${NEST_TIER_NAMES[payload.tier]}` : '暴走巢穴'}`,
        `获得金币 +${payload.goldReward}、满意度 +${payload.satisfactionReward}${payload.xpReward ? `、参战宝可梦经验 +${payload.xpReward}` : ''}。`, null);
    case 'WorldOverlordOffered': {
      if (payload.playerId !== me) return null;
      const tier = overlordTierReached(payload.bondBefore, payload.bondAfter);
      if (!tier) return null;
      const site = view.expansion?.world.overlords.find(item => item.id === payload.overlordId);
      const name = site ? (content.species[site.speciesId]?.name ?? `霸主 #${payload.overlordId}`) : `霸主 #${payload.overlordId}`;
      const defs = WORLD_DEFINITIONS.overlords;
      const effect = tier === 1
        ? `解锁霸主周围 ${defs.tier1VisionRadius} 格永久视野`
        : tier === 2
          ? `3 格内己方城市获得产出加成（${yieldSummary(defs.tier2Yield)}）`
          : `羁绊已达最高档，3 格内己方城市获得最高加成（${yieldSummary(defs.tier3Yield)}）`;
      return toast('growth', '★', `霸主羁绊升至第 ${tier} 档：${name}`, `羁绊达到 ${payload.bondAfter}，${effect}。`, { kind: 'screen', screen: 'world' }, '查看霸主');
    }
    case 'GoldDeficit': {
      if (payload.playerId !== me) return null;
      const grace = pace30Tuning(content).world.deficitGraceRounds;
      const hq = view.economy.cities.find(city => city.id === view.economy.player.headquartersCityId) ?? view.economy.cities[0];
      return strategic(toast(
        'war', '⚠',
        `国库赤字（第 ${payload.deficitRounds} 轮 · ${payload.gold} 金）`,
        payload.deficitRounds <= grace
          ? '已进入破产状态，无法新训宝可梦；下轮若仍为负将按低阶优先遣散维护费单位。'
          : '国库持续赤字破产，无法新训宝可梦，将继续按低阶优先遣散维护费单位。',
        hq ? { kind: 'city', cityId: hq.id } : null,
        hq ? '查看城市' : undefined,
        decision({ kind: 'gold-deficit' }, 'gold-deficit'),
      ));
    }
    case 'UnitRemoved': {
      if (payload.playerId !== me || payload.reason !== 'deficitDisbanded') return null;
      const name = memory.unitName?.(payload.unitId) ?? `单位 #${payload.unitId}`;
      return strategic(toast(
        'war', '✕',
        `赤字遣散：${name}`,
        '因国库持续赤字无法支付维护费，该单位已被遣散并退回本轮维护费。',
        null,
        undefined,
        decision(undefined, `deficit-disband:${payload.unitId}`),
      ));
    }
    // v28 §1-C: disasters that reach the viewer (projectEvents filters by sight and own land).
    case 'DisasterWarned':
      return strategic(toast('war', '⚠', `${DISASTER_NAMES[payload.kind]}预警：第 ${payload.strikeRound} 轮结束时发生`, disasterEffectText(payload.kind), { kind: 'tile', tileIndex: payload.tiles.includes(hexToIndex(payload.center, view.map) ?? -1) ? hexToIndex(payload.center, view.map)! : payload.tiles[0] }, '定位',
        decision(undefined, `disaster:${payload.id}`)));
    case 'DisasterStruck': {
      const mine = payload.hurtUnitIds.filter(id => view.units.some(unit => unit.id === id && unit.ownerId === me)).length;
      return toast('war', '⚠', `${DISASTER_NAMES[payload.kind]}${payload.kind === 'blizzard' || payload.kind === 'sandstorm' ? '来了' : '发生了'}`,
        [payload.damagedImprovements ? `改良受损 ${payload.damagedImprovements} 处` : '', mine ? `你的单位受伤 ${mine} 只` : '', payload.kind === 'eruption' || payload.kind === 'flood' ? '受灾格留下沃土（食物 +1）' : '风暴持续 3 轮，移动消耗 +1'].filter(Boolean).join('；'),
        { kind: 'tile', tileIndex: hexToIndex(payload.center, view.map) ?? payload.tiles[0] }, '定位');
    }
    case 'RoadPillaged':
      if (payload.ownerId !== me) return null; // the pillager's gold shows in its own panel
      return toast('war', '⚔', `你的道路被${civName(view, payload.playerId)}拆毁`, '这一格不再有道路，商队再走过时会重新铺上。', null);
    case 'EscortBonus':
      if (payload.playerId !== me) return null;
      return toast('growth', '✚', `随行的${content.species[payload.escortId].name}帮了新城一把`, ESCORT_BONUSES[payload.kind].label, { kind: 'city', cityId: payload.cityId }, '查看城市');
    case 'TradeRouteEstablished':
      if (payload.playerId !== me) return null;
      return toast('production', '⇄', `商路开通：${cityName(view, payload.fromCityId)} → ${cityName(view, payload.toCityId)}`, '目的城 食物 +2、生产 +1，出发城 金币 +3。', { kind: 'city', cityId: payload.toCityId }, '查看城市');
    case 'TradeRouteLost': {
      if (payload.playerId !== me) return null;
      const kept = ownCity(payload.fromCityId) ? payload.fromCityId : ownCity(payload.toCityId) ? payload.toCityId : null;
      return toast('war', '✕', `商路中断：${cityName(view, payload.fromCityId)} ↔ ${cityName(view, payload.toCityId)}`, '其中一座城市已经易主。', kept === null ? null : { kind: 'city', cityId: kept }, '查看城市',
        decision(undefined, `route:${payload.fromCityId}:${payload.toCityId}`));
    }
    case 'ObjectiveCompleted': {
      if (payload.playerId !== me) return null;
      const objective = OBJECTIVES[payload.objectiveId], reward = objective.reward;
      return toast('growth', '✔', `目标达成：${objective.name}`, [reward.gold ? `金币 +${reward.gold}` : '', reward.research ? `科研 +${reward.research}` : '', reward.pokeBalls ? `精灵球 +${reward.pokeBalls}` : ''].filter(Boolean).join('，'), null,
        undefined, decision());
    }
    case 'ResearchTaskCompleted': {
      if (payload.playerId !== me) return null;
      const note = researchTaskToast(payload, view, content);
      // One rail item for all research progress: each completion replaces the previous one (no pile-up next to objectives).
      return toast('research', '◎', note.title, note.detail, null, undefined, { key: 'research-task' });
    }
    case 'ItemBallClaimed':
      if (payload.playerId !== me) return null;
      return toast('growth', '◓', `捡到道具球：${ITEM_BALLS[payload.kind].name}`, ITEM_BALLS[payload.kind].text, null);
    case 'UnitRecovering': {
      if (payload.playerId !== me) return null;
      const unit = view.recoveringUnits.find(item => item.id === payload.unitId);
      const name = unit?.kind === 'pokemon' ? content.species[unit.speciesId].name : memory.unitName?.(payload.unitId) ?? '己方宝可梦';
      return toast('war', '✖', `${name}被击倒`, `回到${cityName(view, payload.cityId)}休养，${payload.roundsLeft} 轮后归队。`, { kind: 'city', cityId: payload.cityId }, '查看城市',
        decision({ kind: 'unit-recovered', unitId: payload.unitId }));
    }
    // v24 B: gym circuit and Elite Four (public events: only the viewer's own are notified).
    case 'GymChallenged': {
      if (payload.playerId !== me) return null;
      const gym = view.expansion?.gymCircuit?.gyms.find(item => item.id === payload.gymId);
      const name = gym ? `${ESSENCES[gym.essence].name}徽章` : '徽章';
      // depth-v26 §2.5: the result offers its replay.
      const replay: ToastTarget = { kind: 'battle', key: replayKey(payload) };
      const relay = relayResultText(payload.battle, payload.victory, '馆主', replay.key);
      return payload.victory
        ? toast('growth', '◆', `你赢得了${name}（第 ${payload.badges} 枚）`, `${gym ? `${GYM_LEADERS[gym.leader].name}：` : ''}${relay ?? `队伍战力 ${payload.teamPower} 对馆主 ${payload.leaderPower}，${traceTurns(payload.battle)} 回合获胜。`}`, replay, '观看对战', decision())
        : toast('war', '◇', `道馆挑战失败${gym ? `：${GYM_LEADERS[gym.leader].name}` : ''}`, `${relay ?? `队伍战力 ${payload.teamPower} 对馆主 ${payload.leaderPower}。`}宝可梦恢复后 3 轮可再挑战。`, replay, '观看对战');
    }
    case 'EliteFourChallenged': {
      if (payload.playerId !== me) return null;
      const replay: ToastTarget = { kind: 'battle', key: replayKey(payload) };
      return payload.victory ? toast('wonder', '♛', '你战胜了四天王与冠军！', '冠军赛头衔 +1、金币 +100。', replay, '观看对战', decision())
        : toast('war', '♚', `四天王挑战止步第 ${payload.reached + 1} 场`, '10 轮后可以再挑战。', replay, '观看对战');
    }
    case 'GuardianChallenged': {
      if (payload.playerId !== me) return null;
      const site = view.expansion?.civilization?.sanctuaries.find(item => item.id === payload.siteId);
      const replay: ToastTarget = { kind: 'battle', key: replayKey(payload) };
      const relay = relayResultText(payload.battle, payload.victory, '守卫', replay.key);
      return payload.victory ? toast('wonder', '◈', `击败了圣所守卫${site ? `${site.guardianName}` : ''}！`, `${site ? `获得石板「${site.tabletName}」。` : ''}${relay ?? `${traceTurns(payload.battle)} 回合获胜。`}`, replay, '观看对战', decision())
        : toast('war', '◇', `圣所守卫挑战失败${site ? `：${site.guardianName}` : ''}`, relay ?? `队伍战力 ${payload.teamPower} 对守卫 ${payload.challengePower}。`, replay, '观看对战');
    }
    // v24 C: the own rival (these events reach only their target).
    case 'RivalAnnounced':
      return toast('war', '!', `劲敌${view.expansion?.rivals?.name ?? ''}将在第 ${payload.round} 轮出现`, `目标：${view.economy.player.headquartersCityId === payload.cityId ? `首都 ${cityName(view, payload.cityId)}` : cityName(view, payload.cityId)}。地图上的红色“!”是它的登场地点。`,
        { kind: 'city', cityId: payload.cityId }, '查看城市', decision(undefined, 'rival-warning'));
    case 'RivalArrived':
    {
      // Playtest 2026-11b N2: an arrival in fog still reads "已到达" and points at the warned tile (rival-tracker.ts), never at a hidden unit.
      const seen = view.units.find(unit => payload.unitIds.includes(unit.id)), warned = rivalMemory.current(view);
      const tile = seen ? hexToIndex(seen.position, view.map) : warned?.tileIndex ?? null;
      return strategic(toast('war', '!', `劲敌${view.expansion?.rivals?.name ?? ''}已到达！`, `“${rivalSays(payload.encounter, 'arrive')}” 劲敌气势 ${payload.spirit >= 0 ? '+' : ''}${payload.spirit}。${seen ? '' : warned ? `登场点 ${tileCoords(warned.tileIndex, view.map)} 在迷雾里：地图上的“!”标记保留，派宝可梦去看清它们才能对决。` : '它在你的视野外：世界页「劲敌」卡片可定位。'}`,
        tile !== null ? { kind: 'tile', tileIndex: tile } : { kind: 'screen', screen: 'world' }, seen ? '查看' : '定位', decision(undefined, 'rival-warning')));
    }
    case 'RivalStruckCity':
      return toast('war', '⚔', `劲敌攻击${cityName(view, payload.cityId)}`, `造成 ${payload.damage} 伤害，城防剩余 ${payload.cityHpAfter}（劲敌不会把城市打到 1 HP 以下）。`, { kind: 'city', cityId: payload.cityId }, '查看城市',
        decision(undefined, `city-attacked:${payload.cityId}`));
    case 'RivalDefeated': {
      // v26: a serious duel's win offers the duel's replay (recorded just before, from the RivalDuel event).
      const duel = payload.proof ? latestReplayKey('rival') : null;
      return toast('growth', '★', `${payload.proof ? '真剑对决胜利，' : ''}击退了劲敌${view.expansion?.rivals?.name ?? ''}！`, `“${rivalSays(payload.encounter, 'beaten')}”${payload.proof ? ' 劲敌之证：时代分 +1。' : ''} 金币 +${payload.gold}${payload.pokeBalls ? `、精灵球 +${payload.pokeBalls}` : ''}${payload.research ? `、科研 +${payload.research}` : ''}${payload.xpUnitIds.length ? `、${payload.xpUnitIds.length} 只参战宝可梦经验 +50` : ''}。`,
        duel ? { kind: 'battle', key: duel } : null, duel ? '观看对战' : undefined, decision());
    }
    // v26 P3: duels and the rival at the conference (own events only).
    case 'RivalDuel': {
      const name = view.expansion?.rivals?.name ?? '';
      // A won serious duel is announced by RivalDefeated (which offers this replay).
      if (payload.victory && payload.stake === 'serious') return null;
      const replay: ToastTarget = { kind: 'battle', key: replayKey(payload) };
      return payload.victory
        ? toast('growth', '★', `切磋赢了劲敌${name}！`, payload.gold ? `金币 +${payload.gold}${payload.pokeBalls ? `、精灵球 +${payload.pokeBalls}` : ''}${payload.research ? `、科研 +${payload.research}` : ''}。劲敌还在场，可以再真剑对决。` : '这次登场的切磋奖励已经领过。', replay, '观看对战', decision())
        : toast('war', '✖', `${payload.stake === 'serious' ? '真剑' : '切磋'}输给了劲敌${name}`, payload.prize ? `劲敌拿走奖金 ${payload.prize} 金，本次剩余轮里气势 +3。` : '宝可梦带着战损回到地图。', replay, '观看对战');
    }
    case 'RivalConferenceBeaten':
      return strategic(toast('wonder', '★', `宿命的对决：在联盟大会上击败了劲敌${view.expansion?.rivals?.name ?? ''}！`, `金币 +${payload.gold}，时代分 +${payload.eraScore}。`, null, undefined, decision()));
    // v27 ⑥: the own league nemesis beaten at the conference.
    case 'LeagueNemesisBeaten':
      return payload.playerId === view.playerId ? strategic(toast('wonder', '★', `击败了宿敌${payload.name}！`, `“你配得上这场胜利。”时代分 +${payload.eraScore}。`, null, undefined, decision())) : null;
    case 'RivalDeparted':
      return toast('info', '…', `劲敌${view.expansion?.rivals?.name ?? ''}离开了`, `“${rivalSays(payload.encounter, 'leave')}”`, null);
    case 'BattleResolved': return battleToast(payload, view, memory);
    // Playtest 2026-11 B1: the league conference result (public; the card is on the 动态 screen).
    case 'ChampionshipResolved': {
      const note = leagueSummary(view, payload.season);
      return strategic(toast(note.own === 'champion' ? 'wonder' : 'info', '♚', note.title, note.detail, { kind: 'screen', screen: 'log' }, '查看对阵',
        decision(undefined, `league:${payload.season.season}`)));
    }
    case 'CivilizationEliminated':
      return strategic(toast('war', '☠', `${civName(view, payload.eliminatedPlayerId)}出局`, '', null));
    case 'CityPurified':
      if (payload.playerId === me) {
        return toast('growth', '☀', `${cityName(view, payload.cityId)}净化完成`,
          payload.detached && payload.previousLegend
            ? `外来信仰压力 −${FAITH_V30_TUNING.purifyPressureReduction}，已脱离${LEGENDS[payload.previousLegend].name}信仰（冷却 ${FAITH_V30_TUNING.purifyCooldownRounds} 轮）。`
            : `外来信仰压力 −${FAITH_V30_TUNING.purifyPressureReduction}（冷却 ${FAITH_V30_TUNING.purifyCooldownRounds} 轮）。`,
          { kind: 'city', cityId: payload.cityId }, '查看城市');
      }
      return payload.detached && payload.previousLegend
        ? toast('info', '☀', `${cityName(view, payload.cityId)}脱离了${LEGENDS[payload.previousLegend].name}信仰`,
          `${civName(view, payload.playerId)}净化了该城的外来信仰。`, { kind: 'screen', screen: 'world' }, '查看')
        : null;
    default: {
      // v26 late game: contest seasons, raids, the near-victory warning, the legend race, the opening gift (late-game-ui.ts).
      // v27 ① ②: the startled civilian and the first exhaustion of a species (encounter-ui.ts).
      const note = depthToast(payload, view) ?? encounterToast(payload, view);
      if (!note) return null;
      const item = toast(note.tone, note.icon, note.title, note.detail, note.target, note.action, note.persistent ? decision(undefined, note.key) : { ...(note.key ? { key: note.key } : {}) });
      return note.strategic ? strategic(item) : item;
    }
  }
}

/** Pending W6 call-to-arms requests as rail notifications (useful when loading a save with an open request). */
export function callToArmsToasts(view: PlayerView): Toast[] {
  if (!isV30(view)) return [];
  const me = view.playerId;
  return activeViewCallToArms(view)
    .map(req => toastFor({ type: 'CallToArmsIssued', playerId: me, defenderId: req.defenderId, aggressorId: req.aggressorId }, view))
    .filter((item): item is Toast => item !== null);
}

/** Playtest 2026-11 B1: the notice 5 rounds and 1 round before a league season (null on other rounds). */
export function leagueCountdownToast(view: PlayerView): Toast | null {
  const note = leagueCountdown(view);
  return note && toast('info', '♚', note.title, note.detail, { kind: 'screen', screen: 'world' }, note.registered ? '查看' : '去报名', { key: 'league-countdown' });
}

/** W5 (U1): persistent warning when the viewer is projected to enter gold deficit or is currently bankrupt. */
export function deficitWarningToast(view: PlayerView): Toast | null {
  const projected = viewProjectedNextGold(view);
  const bankrupt = Boolean(view.economy.player.bankrupt);
  if (projected >= 0 && !bankrupt) return null;
  const hq = view.economy.cities.find(city => city.id === view.economy.player.headquartersCityId) ?? view.economy.cities[0];
  const net = projected - view.economy.player.gold;
  if (bankrupt) {
    return strategic(toast(
      'war', '⚠',
      `国库破产预警（预计轮末 ${projected} 金）`,
      `当前 ${view.economy.player.gold} 金（每轮 ${net >= 0 ? '+' : ''}${net} 金），已连续赤字 ${view.economy.player.deficitRounds ?? 1} 轮：破产期间无法新训宝可梦，持续赤字会遣散维护费单位。`,
      hq ? { kind: 'city', cityId: hq.id } : null,
      hq ? '查看城市' : undefined,
      decision({ kind: 'gold-deficit' }, 'gold-deficit'),
    ));
  }
  return strategic(toast(
    'war', '⚠',
    `赤字预警：预计轮末 ${projected} 金`,
    `当前 ${view.economy.player.gold} 金（每轮净变化 ${net} 金）。请调整工作地块、增加金币收入或缩减维护费，避免破产遣散单位。`,
    hq ? { kind: 'city', cityId: hq.id } : null,
    hq ? '查看城市' : undefined,
    decision({ kind: 'gold-deficit' }, 'gold-deficit'),
  ));
}

/** v30 (F6): notifications when an own city has foreign faith pressure >= 50 or any faith reaches >= 75% victory progress. */
export function faithWarningToasts(view: PlayerView): Toast[] {
  if (!isV30(view)) return [];
  const faith = view.expansion?.faith;
  if (!faith) return [];
  const out: Toast[] = [];
  const threshold = FAITH_V30_TUNING.pressureWarnThreshold;
  for (const city of view.economy.cities) {
    const foreign = (faith.ownCityForeignPressure?.[city.id] ?? []).filter(entry => entry.pressure >= threshold);
    if (!foreign.length) continue;
    const top = foreign[0]!;
    const legend = LEGENDS[top.legend];
    const converted = faith.cityFaith[city.id] === top.founderId;
    out.push(strategic(toast(
      'war', '☀',
      `${cityName(view, city.id)}外来信仰压力预警（${top.pressure}/${FAITH_RULES.convertAt}）`,
      `${civName(view, top.founderId)}的${legend.name}信仰${converted ? '已使本城改宗' : '正在渗透本城'}，可在城市面板花 ${FAITH_V30_TUNING.purifyGoldCost} 金净化。`,
      { kind: 'city', cityId: city.id },
      '查看城市',
      decision({ kind: 'faith-pressure', cityId: city.id }, `faith-pressure:${city.id}`),
    ))!);
  }
  const { watchPercent } = lateTuning(contentForView(view));
  for (const item of faith.faiths) {
    const percent = faith.faithProgress?.[item.founderId] ?? 0;
    if (percent < watchPercent) continue;
    if (item.founderId === view.playerId) {
      out.push(toast(
        'growth', '☀',
        `你的信仰胜利已达 ${percent}%`,
        `${LEGENDS[item.legend].name}信仰已覆盖 ${item.followers}/${faith.totalCities} 座城市。`,
        { kind: 'screen', screen: 'world' },
        '查看信仰',
        { key: `alarm:${item.founderId}:faith` },
      ));
    } else {
      out.push(strategic(toast(
        'war', '☀',
        `接近胜利：${civName(view, item.founderId)}的信仰已达 ${percent}%`,
        `${LEGENDS[item.legend].name}信仰已覆盖 ${item.followers}/${faith.totalCities} 座城市，可净化己方城市或宣战提高其传教费用。`,
        { kind: 'screen', screen: 'world' },
        '查看信仰',
        decision(undefined, `alarm:${item.founderId}:faith`),
      ))!);
    }
  }
  return out;
}

/** Battles that hurt the viewer: an own city attacked or taken, an own settler/builder/trader defeated. Knocked-out Pokémon are `UnitRecovering`. */
function battleToast(payload: Extract<VisibleEvent['payload'], { type: 'BattleResolved' }>, view: PlayerView, memory: ToastMemory): Toast | null {
  const me = view.playerId;
  const attacker = view.units.find(unit => unit.id === payload.attackerId) ?? view.recoveringUnits.find(unit => unit.id === payload.attackerId);
  // U8: a city the viewer takes is a strategic event too.
  if (attacker?.ownerId === me) return payload.target.kind === 'city' && payload.capturedCity && view.economy.cities.some(city => city.id === payload.target.id)
    ? strategic(toast('growth', '⚑', `攻占了${cityName(view, payload.target.id)}！`, '它现在是你的城市：为它选择生产。', { kind: 'city', cityId: payload.target.id }, '查看城市', decision({ kind: 'city-queued', cityId: payload.target.id })))
    : null;
  const by = attacker === undefined ? '敌方单位' : attacker.ownerId === null ? '野生宝可梦' : civName(view, attacker.ownerId);
  if (payload.target.kind === 'city') {
    const cityId = payload.target.id, ownsNow = view.economy.cities.some(city => city.id === cityId);
    if (!ownsNow && !memory.ownCityIds?.has(cityId)) return null;
    if (payload.capturedCity && !ownsNow) return strategic(toast('war', '⚑', `${cityName(view, cityId)}被攻占！`, `${by}夺走了这座城市。`, null, undefined, decision(undefined, `city-lost:${cityId}`)));
    const hp = view.combat.cities[cityId]?.hp;
    return toast('war', '⚔', `${cityName(view, cityId)}遭到攻击`, `${by}造成 ${payload.damage} 伤害${hp === undefined ? '' : `，城防剩余 ${hp}`}。`, { kind: 'city', cityId }, '查看城市',
      decision(undefined, `city-attacked:${cityId}`));
  }
  const lost = (payload.knockdowns ?? []).find(record => record.target.ownerId === me && record.target.kind === 'logistics');
  if (!lost) return null;
  return toast('war', '✖', `${memory.unitName?.(lost.target.id) ?? '己方职能单位'}被击败`, `${by}击败了它；职能单位被击败后不会回城休养。`, null, undefined, decision());
}

/** True once a persistent notification no longer needs the player (the choice was made elsewhere, the unit is gone). */
export function toastResolved(item: Toast, view: PlayerView): boolean {
  const resolve = item.resolve;
  if (resolve?.kind === 'research') return view.economy.player.research.techId !== null;
  if (resolve?.kind === 'city-queued') { const city = view.economy.cities.find(candidate => candidate.id === resolve.cityId); return !city || city.queue.length > 0; }
  if (resolve?.kind === 'peace-answered') return !view.diplomacy.some(pair => pair.proposal?.recipientId === view.playerId && pair.proposal.proposerId === resolve.otherId);
  if (resolve?.kind === 'call-to-arms-answered') {
    return !activeViewCallToArms(view).some(
      req => req.defenderId === resolve.defenderId && req.aggressorId === resolve.aggressorId,
    );
  }
  if (resolve?.kind === 'dedication') return !view.expansion?.eraHonors?.dedication?.pending;
  if (resolve?.kind === 'unit-recovered') return !view.recoveringUnits.some(unit => unit.id === resolve.unitId);
  if (resolve?.kind === 'faith-pressure') {
    const city = view.economy.cities.find(candidate => candidate.id === resolve.cityId);
    if (!city) return true;
    const foreign = view.expansion?.faith?.ownCityForeignPressure?.[resolve.cityId] ?? [];
    return !foreign.some(entry => entry.pressure >= FAITH_V30_TUNING.pressureWarnThreshold);
  }
  if (resolve?.kind === 'gold-deficit') {
    return viewProjectedNextGold(view) >= 0 && !view.economy.player.bankrupt;
  }
  const target = item.target;
  return target?.kind === 'unit' && !view.units.some(unit => unit.id === target.unitId);
}
