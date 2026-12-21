import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { watch } from 'node:fs';
import { access, appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { deserializeSave, serializeSave } from '../../src/app/save.ts';
import type { SaveFile } from '../../src/app/save.ts';
import type { CommandLog } from '../../src/app/session.ts';
import { rememberCityRejection } from '../../src/ai/memory.ts';
import type { RejectedCitySite } from '../../src/ai/memory.ts';
import { planNext } from '../../src/ai/plan.ts';
import { knownCities, RULE_QUERIES } from '../../src/ai/query.ts';
import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import { eraState, isEraProgression, isGameplayVersion, LATEST_GAMEPLAY_VERSION } from '../../src/content/eras.ts';
import { stoneEvolutionsFor } from '../../src/content/roster.ts';
import { contentFor } from '../../src/content/units.ts';
import type { Content } from '../../src/content/units.ts';
import { EXPANSION_SUBSYSTEMS } from '../../src/core/expansion.ts';
import { isExpansionAction } from '../../src/core/expansion-commands.ts';
import { createGame } from '../../src/core/game.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { Command, EventPayload, GameEvent, GameSetup, GameState, PlayerView, Score, VisibleEvent } from '../../src/core/model.ts';
import { viewRivalLineup } from '../../src/core/rival-duels.ts';
import { generationAllows } from '../../src/core/roster.ts';
import { step } from '../../src/core/step.ts';
import { isEmbarked } from '../../src/core/terrain.ts';
import { compareScores, scorePlayer } from '../../src/core/victory.ts';
import { victoryProgress } from '../../src/core/victory-watch.ts';
import { observe, projectEvents } from '../../src/core/vision.ts';
import { validateCommandRequest } from '../../src/network/contract.ts';
import { buildAgentStatePacket, renderAsciiMap } from './observe-compact.ts';
import type {
  ActResult,
  AgentStatePacket,
  ArenaMatchMode,
  ArenaSettlement,
  BatchActItemInput,
  BatchActItemResult,
  BatchActResult,
  DecisionLogEntry,
  MatchConfigInput,
  MatchMeta,
  MatchStatusResult,
  MatchSummary,
  MatchSummaryResult,
  MilestoneEntry,
  ProjectedMatchMeta,
  ProjectedMatchSummary,
  PublicSeatInfo,
  SeatSpec,
  SeatSummaryStats,
  SeatTokensFile,
  TimelineEntry,
  TimelineSeatSnapshot,
  WaitResult,
} from './types.ts';

const LOCK_FILE = '.lock';
const META_FILE = 'match.json';
const TOKENS_FILE = 'tokens.json';
const SAVE_FILE = 'save.json';
const SIGNAL_FILE = 'turn.signal';
const TIMELINE_FILE = 'timeline.jsonl';
const MILESTONES_FILE = 'milestones.jsonl';
const SUMMARY_FILE = 'summary.json';
const DECISIONS_DIR = 'decisions';
const EVENTS_DIR = 'events';
const MAX_AI_BURST_STEPS = 4_000;
const MAX_AI_ONLY_BURST_STEPS = 20_000;
export const MAX_AI_STEPS_PER_TURN = 1_000;
const LOCK_STALE_MS = 30_000;
const LOCK_EMPTY_STALE_MS = 5_000;
const LOCK_WAIT_MS = 15_000;

export class ArenaError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ArenaError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isArenaError(error: unknown): error is ArenaError {
  return error instanceof ArenaError;
}

const matchChangeListeners = new Map<string, Set<() => void>>();

function subscribeMatchChange(dir: string, listener: () => void): () => void {
  const key = path.resolve(dir);
  let set = matchChangeListeners.get(key);
  if (!set) {
    set = new Set();
    matchChangeListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = matchChangeListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) matchChangeListeners.delete(key);
  };
}

function emitMatchChange(dir: string): void {
  const set = matchChangeListeners.get(path.resolve(dir));
  if (!set) return;
  for (const listener of [...set]) {
    try {
      listener();
    } catch {
      /* listener errors must not break writer */
    }
  }
}

const MAX_BATCH_ACTIONS = 64;
const EMBARKED_BLOCKED_ACTIONS = new Set(['ImproveTile', 'RepairImprovement', 'PillageImprovement', 'HarvestResource', 'ClearNest']);

const REJECTION_HINTS: Record<string, string> = {
  'invalid-command': '动作 JSON 字段、类型或前置条件不合法，请直接从 state 的 legalActions 挑选合法动作。',
  'not-your-turn': '当前未轮到你的座位行动，请先调用 wait 等待轮到自己。',
  'wrong-seat': '当前未轮到你的座位行动，请先调用 wait 等待轮到自己。',
  'stale-command': 'expectedSeq 已过期，请重新执行 state 获取最新 commandSeq。',
  'future-command': 'expectedSeq 超过当前序号，请重新执行 state 获取最新 commandSeq。',
  'game-ended': '对局已结束，无法继续提交动作。',
  'unit-unavailable': '该单位不存在、不属于你、不在地图上或本回合行动点已用尽。',
  'no-action': '该单位本回合行动点已用尽。',
  unreachable: '目标坐标不在该单位当前移动范围内或被阻挡。',
  'city-unavailable': '该城市不存在、不属于你或本轮刚攻占不可操作。',
  'invalid-production': '该生产项未解锁、已建成、队列超限（最多5项）或无可部署地块。',
  'contested-territory': '设施区目标地块处于争议领地或不可建造。',
  'invalid-work': '工作地块分配超过人口数或包含不可耕作地块。',
  'research-unavailable': '该科技已解锁或前置科技尚未完成。',
  'purchase-unavailable': '金币不足或尚未解锁对应精灵球科技。',
  'invalid-city-site': '此处不可建城（需陆地非山峰非道馆格，且距所有城市至少 4 格）。',
  'attack-unavailable': '目标不可见、超出射程、处于和平状态（需先宣战）或处于乘浪/护送保护状态。',
  'capture-unavailable': '目标不是相邻野生宝可梦，或缺少驯化科技/对应精灵球。',
  'capture-rival': '劲敌的宝可梦不能捕捉，请改为攻击或发起决斗。',
  'evolution-unavailable': '经验、金币、时代、地形或特训法条件未满足，或应改用进化石。',
  'diplomacy-unavailable': '外交冷却未结束、当前状态不支持该外交操作或已结盟（需先解散/背叛同盟）。',
  'invalid-team': '决斗/挑战阵容数量与要求不符（或劲敌部分成员尚在迷雾中），请重新确认可见阵容。',
  'rival-unavailable': '当前劲敌不可挑战（可能已离开或部分劲敌成员仍在迷雾中未发现）。',
  'duel-cooldown': '本回合已与劲敌决斗过一次，请下回合再战。',
  'unit-not-local': '参战宝可梦须在劲敌 2 格内（且至少 1 只相邻），或在劲敌临近的己方城市 2 格内。',
  'embarked-blocked': '陆地单位处于乘浪下海状态，无法执行建造改良、修复、掠夺、采集或清剿巢穴。',
  'harvest-own-territory': '该资源地块已落入己方城市领土，无法直接 HarvestResource；请派工匠建造进化石矿场（stoneQuarry）或改良设施。',
  'harvest-developed': '该资源地块已有改良设施，无法直接采集。',
  'world-city-unavailable': '采集树果要求距离己方城市不超过 3 格。',
  'world-target-unreachable': '单位必须站在目标资源地块上才能采集。',
  'world-target-unavailable': '目标资源/进化条件不可用（可能已耗尽、超出视野或未满足前置条件）。',
  'stone-evolution-unsupported': '当前宝可梦不支持使用该进化石进化为指定物种。',
  'stone-insufficient': '对应进化石库存不足。',
  'xp-insufficient': '该单位经验值尚未达到石进化要求。',
  'era-locked': '当前世代尚未解锁该目标物种进化。',
  'insufficient-gold': '当前金币不足，无法执行该操作。',
  'insufficient-food': '目标城市食物储量不足，无法供奉食物。',
  'insufficient-offering': '供奉点不足，无法执行该操作。',
  'offering-already-made': '每座城市每轮仅限执行 1 次供奉（MakeOffering）。',
  'sanctuary-owned': '该圣所已被其他文明占领。',
  'sanctuary-not-owned': '尚未拥有圣所、城市道馆或华丽大赛馆，无法供奉或挑战守卫。',
  'site-unavailable': '指定圣所不存在或不可用。',
  'unit-not-on-site': '须将单位移动到圣所所在格上才能建立圣所或发起挑战。',
  'peace-required': '参加联盟大会要求处于全局和平状态（若已淘汰文明仍残留 war 状态，为核心规则已知限制，见 PR 说明）。',
  'hall-gold': '建造华丽大赛馆需要 20 金币，当前金币不足。',
  'hall-tech-locked': '尚未研究「华丽大赛（contestArts）」科技，无法建造华丽大赛馆。',
  'hall-unavailable': '该城市已建成或正在建造华丽大赛馆，或本轮刚攻占不可建造。',
  'contest-cooldown': '华丽大赛冷却中或尚无已建成的华丽大赛馆。',
  'contest-gold': '举办华丽大赛需要 30 金币，当前金币不足。',
  'season-closed': '当前不在华丽大赛赛季报名窗口内。',
  'season-entered': '每届华丽大赛赛季每个文明仅限派出 1 只宝可梦，本季已报名。',
  'season-city': '参赛宝可梦须位于己方参赛城市中心或相邻 1 格内。',
  gold: '当前金币不足，无法执行该金币操作。',
  'government-gold': '切换政体所需金币不足。',
  'policies-gold': '调整方针卡槽所需金币不足。',
  'gym-cost': '建造属性道馆所需金币或精华不足。',
  'gym-tech-locked': '尚未解锁建造属性道馆所需科技。',
  'gym-unavailable': '该城市已建有道馆或属性参数不可用。',
  'gym-won': '你已获得该巡回道馆徽章，无需重复挑战。',
  'gym-cooldown': '该巡回道馆处于挑战冷却中。',
  'elite-locked': '需集齐全部巡回道馆徽章后才可挑战四天王。',
  'elite-won': '你已通关四天王。',
  'elite-cooldown': '四天王挑战冷却中。',
  'faith-founded': '你已创立过信仰，无法重复创立。',
  'faith-missing': '尚未创立信仰，无法传播信仰。',
  'faith-offering': '供奉点或累计供奉不足，无法执行该信仰操作。',
  'spread-range': '目标城市超出传教射程（须距离任意己方城市不超过 8 格）。',
  'legend-taken': '该传说宝可梦信仰已被其他文明抢先创立。',
  'tenets-invalid': '信仰教条须选择 2 项不重复的有效教条。',
  'essence-short': '对应属性精华库存不足。',
  'ability-locked': '当前世代尚未解锁该时代机制或该单位无法使用。',
  'ability-cooldown': '该时代机制仍在冷却或本局名额已占用。',
  rushed: '该城市本轮已使用过金币加急生产。',
  'training-cooldown': '该单位的特训冷却尚未结束。',
  'no-training-ground': '特训要求单位位于建有训练场的己方城市 1 格内。',
  'nothing-to-buy': '当前没有可购买或加急的目标项目。',
  'no-room': '目标城市周边没有可供休养单位复出的空地。',
  'not-recovering': '该单位当前不在休养状态。',
  'tm-redundant': '该单位已具备对应属性或已学习该学习器。',
  'tm-badge': '学习该属性学习器需要先赢得对应属性道馆徽章（或持有大赛奖励学习器）。',
  'world-already-offered': '本轮已向该霸主供奉过一次，每霸主每轮限 1 次。',
  'world-payment-unavailable': '向霸主供奉所需的食物或金币不足。',
  'outside-territory': '目标地块不在己方城市领土范围内。',
  'already-improved': '该地块已建有改良设施。',
  'wrong-biome': '该改良类型不适用于目标地块地形。',
  'improvement-tech-locked': '尚未解锁该改良设施所需科技。',
  'resource-needs-match': '资源地块需建造对应类型的专属改良（如进化石矿场/树果园）。',
  'not-a-resource': '该改良仅可建在对应野外资源格上。',
  'not-on-site': '单位须位于目标地块上（或满足海洋改良射程）才可建造。',
  'city-center': '城市中心格不可建造地块改良。',
  'district-tile-occupied': '目标地块已被设施区占用。',
  'route-limit': '已达到国内商路数量上限。',
  'route-exists': '两座城市之间已存在商路。',
  'route-too-long': '目标城市超出商路最大距离。',
  'route-not-arrived': '商队须抵达目标城市 1 格内才能开通商路。',
  'recruitment-unavailable': '招募领袖专属单位需要「特训法」科技、100 金币且招募数未达上限（3 次）。',
  'deployment-blocked': '目标城市周围没有可部署单位的空地。',
  'match-paused': '对局当前已暂停，等待主持人执行 resume 后继续。',
  busy: '对局目录正被其他进程占用，请稍后重试。',
  unauthorized: '认证令牌缺失或无效，请检查 --token 或 Authorization Bearer 头。',
};

const REQUIRED_FIELDS_BY_TYPE: Record<string, readonly string[]> = {
  Move: ['unitId', 'to'],
  Attack: ['unitId', 'target'],
  Capture: ['unitId', 'targetUnitId', 'ballId'],
  Evolve: ['unitId', 'intoSpeciesId'],
  FoundCity: ['unitId'],
  SetProductionQueue: ['cityId', 'orders'],
  AssignWork: ['cityId', 'workedTileIds', 'lockedTileIds'],
  SetResearch: ['techId'],
  BuyBall: ['cityId', 'ballId', 'quantity'],
  DeclareWar: ['targetPlayerId'],
  MakePeace: ['targetPlayerId'],
  RespondPeace: ['targetPlayerId', 'accept'],
  ClearNest: ['unitId', 'nestId'],
  OfferToOverlord: ['overlordId', 'cityId', 'currency'],
  HarvestResource: ['unitId', 'tileIndex'],
  UseEvolutionStone: ['unitId', 'intoSpeciesId', 'stoneId'],
  BuildContestHall: ['cityId'],
  EnterContest: ['unitId'],
  EstablishSanctuary: ['siteId', 'unitId'],
  MakeOffering: ['cityId', 'resource'],
  SetCharter: ['charterId'],
  SetGovernment: ['governmentId'],
  SetPolicies: ['policyIds'],
  ChooseDedication: ['dedicationIds'],
  ImproveTile: ['unitId', 'tileIndex', 'kind'],
  RushProduction: ['cityId'],
  RushRecovery: ['unitId'],
  SpecialTraining: ['unitId'],
  TeachMove: ['unitId', 'typeId'],
  RegisterChampionshipTeam: ['unitIds'],
  ChallengeRival: ['unitIds', 'stake'],
  ChallengeGym: ['gymId', 'unitIds'],
};

function diagnoseSchemaFailure(rawAction: unknown): string {
  if (typeof rawAction !== 'object' || rawAction === null || Array.isArray(rawAction)) {
    return '动作必须是 JSON 对象，例如 {"type":"EndTurn"}。';
  }
  const obj = rawAction as Record<string, unknown>;
  if (typeof obj.type !== 'string' || !obj.type.trim()) {
    return '动作 JSON 缺少字符串字段 type。';
  }
  if (obj.type === 'SelectResearch') {
    return '未知动作类型 "SelectResearch"，应为 "SetResearch"（字段：techId）。';
  }
  const required = REQUIRED_FIELDS_BY_TYPE[obj.type];
  if (required) {
    const missing = required.filter(key => obj[key] === undefined);
    if (missing.length > 0) {
      const extraHint = obj.type === 'SetProductionQueue' && 'queue' in obj
        ? '（检测到多余字段 queue，应使用 orders:[{"item":{"kind":...,"defId":...}}]）'
        : '';
      return `动作 ${obj.type} 缺少必填字段：${missing.join(', ')}${extraHint}。`;
    }
    const allowed = new Set(['type', ...required]);
    const unknown = Object.keys(obj).filter(k => !allowed.has(k));
    if (unknown.length > 0) {
      return `动作 ${obj.type} 包含未定义的多余字段：${unknown.join(', ')}。`;
    }
    return `动作 ${obj.type} 的字段类型或枚举取值不合法，请直接对照 legalActions 模板。`;
  }
  return `未知动作类型 "${obj.type}" 或包含非法字段，请直接从 legalActions 复制合法动作模板。`;
}

/**
 * Strict allowlist of expansion rejection codes safe to expose to the acting seat
 * AFTER verifying target ownership/visibility strictly against `observe(state, actorId)`.
 * Any code outside this set (or any action targeting a non-owned/invisible entity)
 * collapses to generic `invalid-command` so rejection codes can never act as a fog oracle.
 */
const SAFE_EXPANSION_REJECTION_CODES = new Set<string>([
  // Own unit status / AP / embarked / training / promotion / stance
  'embarked-blocked',
  'no-action',
  'not-recovering',
  'no-training-ground',
  'no-stance',
  'not-a-pokemon',
  'same-stance',
  'no-promotion',
  'trait-owned',
  'invalid-trait',
  'tm-redundant',
  'tm-badge',
  // Own currencies / inventory / XP / era / points
  'insufficient-gold',
  'gold',
  'hall-gold',
  'contest-gold',
  'government-gold',
  'policies-gold',
  'gym-cost',
  'insufficient-food',
  'insufficient-offering',
  'faith-offering',
  'essence-short',
  'stone-evolution-unsupported',
  'stone-insufficient',
  'xp-insufficient',
  'era-locked',
  'no-governor-points',
  'insufficient-great-person-points',
  'world-payment-unavailable',
  // Own tech / cooldowns / per-round or per-season caps / own city state
  'hall-tech-locked',
  'hall-unavailable',
  'gym-tech-locked',
  'gym-unavailable',
  'contest-cooldown',
  'season-closed',
  'season-entered',
  'season-city',
  'offering-already-made',
  'sanctuary-not-owned',
  'phantom-already-summoned',
  'phantom-unavailable',
  'leader-cooldown-or-gold',
  'building-unavailable',
  'recruitment-unavailable',
  'deployment-blocked',
  'ability-locked',
  'ability-cooldown',
  'charter-unavailable',
  'charter-unchanged',
  'government-unavailable',
  'government-unchanged',
  'policies-invalid',
  'policies-unchanged',
  'dedication-not-pending',
  'dedication-unknown',
  'dedication-duplicate',
  'dedication-count',
  'rushed',
  'training-cooldown',
  'nothing-to-buy',
  'no-room',
  'route-city-unavailable',
  'route-not-arrived',
  'route-too-long',
  'route-exists',
  'route-limit',
  'same-city',
  'city-has-governor',
  'empty-city-name',
  'city-name-too-long',
  'invalid-city-name',
  'great-person-exhausted',
  'great-person-passed',
  'great-person-already-passed',
  'great-person-last',
  'great-person-not-owned',
  'city-required',
  'faith-founded',
  'faith-missing',
  'legend-taken',
  'tenets-invalid',
  'peace-required',
  'alliance-inactive',
  'proposal-unavailable',
  'denounce-cooldown',
  'gift-needs-trade',
  'gift-cooldown',
  'gift-no-surplus',
  'gym-won',
  'gym-cooldown',
  'elite-locked',
  'elite-won',
  'elite-cooldown',
  'duel-cooldown',
  'challenge-cooldown',
  'raid-dynamax-used',
  'raid-dynamax-range',
  'raid-dynamax-active',
  // Visible-tile / own-territory resource & improvement checks (visibility verified first)
  'harvest-own-territory',
  'harvest-developed',
  'world-city-unavailable',
  'world-target-unreachable',
  'world-already-offered',
  'district-tile-occupied',
  'resource-needs-match',
  'not-a-resource',
  'wrong-biome',
  'improvement-tech-locked',
  'not-on-site',
  'city-center',
  'outside-territory',
  'already-improved',
  // Visible sanctuary checks (sanctuary visibility verified first)
  'sanctuary-owned',
  'unit-not-on-site',
  'guardian-unavailable',
  // Known-city SpreadFaith range check (city knowledge verified first)
  'spread-range',
]);

function hasKnownSpreadFaithTarget(view: PlayerView, cityId: number): boolean {
  if (view.economy.cities.some(c => c.id === cityId)) return true;
  return knownCities(view).some(c => c.id === cityId && c.ownerId !== null);
}

/**
 * Arena-layer fog guard executed BEFORE calling core `step()`.
 * Core validators for `SpreadFaith` and `ReclaimCity` check map range without verifying
 * seat visibility/knowledge, which would allow probing unseen fog city IDs via action success.
 * Blocking unseen targets here enforces fog parity without modifying `src/core/`.
 */
function violatesArenaFogPrecheck(
  state: GameState,
  actorId: number,
  action: Command['action'],
  content: Content,
): boolean {
  if (action.type === 'SpreadFaith') {
    const view = observe(state, actorId, content);
    return !hasKnownSpreadFaithTarget(view, action.cityId);
  }
  if (action.type === 'ReclaimCity') {
    const view = observe(state, actorId, content);
    return !view.cities.some(c => c.id === action.cityId);
  }
  return false;
}

/**
 * Verify that every entity referenced by an expansion action is either owned by `actorId`
 * or currently visible in `actorId`'s fog-filtered `PlayerView`.
 * Returns `false` for any fogged or non-existent target so both collapse identically to `invalid-command`.
 */
function isExpansionTargetVisibleToSeat(view: PlayerView, actorId: number, action: Command['action']): boolean {
  const ownMapUnitIds = new Set(view.units.filter(u => u.ownerId === actorId).map(u => u.id));
  const ownRecoveringIds = new Set(view.recoveringUnits.map(u => u.id));
  const ownCityIds = new Set(view.economy.cities.map(c => c.id));
  const visibleCityIds = new Set(view.cities.map(c => c.id));
  const visibleTileSet = new Set(view.visibleTileIds);

  if ('unitId' in action && typeof action.unitId === 'number') {
    if (action.type === 'RushRecovery') {
      if (!ownRecoveringIds.has(action.unitId) && !ownMapUnitIds.has(action.unitId)) return false;
    } else if (!ownMapUnitIds.has(action.unitId)) {
      return false;
    }
  }
  if ('unitIds' in action && Array.isArray(action.unitIds)) {
    if (!action.unitIds.every(id => typeof id === 'number' && ownMapUnitIds.has(id))) return false;
  }

  switch (action.type) {
    case 'EstablishSanctuary':
    case 'ChallengeGuardian':
      return (view.expansion?.civilization.sanctuaries ?? []).some(s => s.id === action.siteId);
    case 'SpreadFaith':
      return hasKnownSpreadFaithTarget(view, action.cityId);
    case 'ReclaimCity':
      return visibleCityIds.has(action.cityId);
    case 'ChallengeGym':
      return (view.expansion?.gymCircuit?.gyms ?? []).some(g => g.id === action.gymId);
    case 'ClearNest':
      return (view.expansion?.world.nests ?? []).some(n => n.id === action.nestId);
    case 'OfferToOverlord':
      return ownCityIds.has(action.cityId)
        && (view.expansion?.world.overlords ?? []).some(o => o.id === action.overlordId);
    case 'HarvestResource':
      return visibleTileSet.has(action.tileIndex)
        && (view.expansion?.world.resources ?? []).some(r => r.tileIndex === action.tileIndex && r.remaining > 0);
    case 'ImproveTile':
    case 'RepairImprovement':
      return visibleTileSet.has(action.tileIndex);
    case 'ChallengeRival':
      return viewRivalLineup(view).length > 0;
    case 'RaidDynamax':
      return Boolean(view.expansion?.raids?.active?.max);
    case 'EstablishTradeRoute':
      return ownCityIds.has(action.toCityId);
    case 'MakeOffering':
    case 'BuildContestHall':
    case 'BuildGym':
    case 'RushProduction':
    case 'BuildLeaderBuilding':
    case 'RecruitLeaderUnit':
    case 'SummonWeather':
    case 'AppointGovernor':
    case 'RenameCity':
      return ownCityIds.has(action.cityId);
    case 'ActivatePhantom':
    case 'ActivateGreatPerson':
      return action.cityId === undefined || ownCityIds.has(action.cityId);
    case 'ProposeAlliance':
    case 'RespondAlliance':
    case 'DissolveAlliance':
    case 'BetrayAlliance':
    case 'ProposeTrade':
    case 'RespondTrade':
    case 'GiftBerry':
    case 'Denounce':
      return view.civilizations.some(c => c.id === action.targetPlayerId && c.id !== actorId && !c.eliminated);
    default:
      return true;
  }
}

function diagnoseExpansionRejection(
  state: GameState,
  actorId: number,
  action: Command['action'],
  content: Content,
): { code: string; detail: string } | null {
  if (!isExpansionAction(action)) return null;
  if (!state.expansion) return null;

  // Strict fog & ownership boundary: invisible or non-owned targets MUST collapse identically to `invalid-command`.
  const view = observe(state, actorId, content);
  if (!isExpansionTargetVisibleToSeat(view, actorId, action)) return null;

  if (EMBARKED_BLOCKED_ACTIONS.has(action.type) && 'unitId' in action) {
    const unit = state.units[action.unitId];
    if (unit && unit.ownerId === actorId && isMapUnit(unit) && isEmbarked(unit, state.map, content)) {
      return { code: 'embarked-blocked', detail: hintForCode('embarked-blocked') };
    }
  }
  for (const subsystem of EXPANSION_SUBSYSTEMS) {
    if (!subsystem.action?.matches(action)) continue;
    const rawReason = subsystem.action.validate(state, actorId, action, content);
    if (!rawReason) return null;
    if (action.type === 'UseEvolutionStone' && rawReason === 'world-target-unavailable') {
      const unit = state.units[action.unitId];
      if (unit && unit.ownerId === actorId && isMapUnit(unit) && unit.kind === 'pokemon') {
        const rule = stoneEvolutionsFor(content).find(c =>
          c.fromSpeciesId === unit.speciesId && c.intoSpeciesId === action.intoSpeciesId && c.stoneId === action.stoneId);
        if (!rule) {
          return {
            code: 'stone-evolution-unsupported',
            detail: `物种 ${unit.speciesId} 不支持使用 ${action.stoneId} 进化为 ${action.intoSpeciesId}（当前规则未配置该石进化链）。`,
          };
        }
        if (!generationAllows(content, state.players[actorId], state.setup.eraProgression, rule.intoSpeciesId)) {
          return {
            code: 'era-locked',
            detail: `当前世代尚未解锁目标物种 ${action.intoSpeciesId} 的进化。`,
          };
        }
        if (unit.xp < rule.requiredXp) {
          return {
            code: 'xp-insufficient',
            detail: `单位 #${unit.id} 当前经验 ${unit.xp}，未达到石进化所需门槛 ${rule.requiredXp} XP。`,
          };
        }
        const owned = state.expansion.world.players[actorId]?.stoneInventory[action.stoneId] ?? 0;
        if (owned < 1) {
          return {
            code: 'stone-insufficient',
            detail: `缺少进化石 ${action.stoneId}（当前库存 ${owned}）。`,
          };
        }
      }
    }
    if (!SAFE_EXPANSION_REJECTION_CODES.has(rawReason)) return null;
    if (action.type === 'EstablishSanctuary' && rawReason === 'insufficient-gold') {
      return {
        code: 'insufficient-gold',
        detail: `建立圣所需要 ${CIVILIZATION_CONTENT.sanctuaries.establishmentCost} 金币，当前仅 ${state.players[actorId].gold} 金。`,
      };
    }
    return { code: rawReason, detail: hintForCode(rawReason) };
  }
  return null;
}

export function hintForCode(code: string): string {
  return REJECTION_HINTS[code] ?? `命令被规则引擎拒绝（${code}），请重新获取 state 并从 legalActions 中选择合法动作。`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function randomToken(): string {
  return randomBytes(32).toString('hex');
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function sameToken(expected: string, supplied: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(supplied, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function atomicWrite(filePath: string, content: string, mode?: number): Promise<void> {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, content, { encoding: 'utf8', ...(mode === undefined ? {} : { mode }) });
  await rename(tmp, filePath);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function isLockFileStale(filePath: string, host: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(filePath);
    const raw = await readFile(filePath, 'utf8').catch(() => '');
    const ageMs = Date.now() - info.mtimeMs;
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw) as { pid?: number; hostname?: string };
        const sameHost = !parsed.hostname || parsed.hostname === host;
        if (sameHost && typeof parsed.pid === 'number') {
          // On this host, never steal a lock while its holder PID is still alive.
          return !isPidAlive(parsed.pid);
        }
        return ageMs > staleMs;
      } catch {
        return ageMs > staleMs;
      }
    }
    return ageMs > LOCK_EMPTY_STALE_MS;
  } catch {
    return false;
  }
}

async function withMatchLock<T>(dir: string, fn: () => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
  const lockPath = path.join(dir, LOCK_FILE);
  const reclaimPath = `${lockPath}.reclaim`;
  const waitMs = Math.max(0, options.waitMs ?? LOCK_WAIT_MS);
  const deadline = Date.now() + waitMs;
  const host = hostname();
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let attempt = 0;

  while (!handle) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, hostname: host, ts: Date.now() }), 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      if (await isLockFileStale(lockPath, host, LOCK_STALE_MS)) {
        let reclaimHandle: Awaited<ReturnType<typeof open>> | null = null;
        let reclaimed = false;
        try {
          reclaimHandle = await open(reclaimPath, 'wx', 0o600);
          await reclaimHandle.writeFile(JSON.stringify({ pid: process.pid, hostname: host, ts: Date.now() }), 'utf8');
          // Re-verify inside the exclusive reclaim mutex and atomically rename away so concurrent cleaners never delete a newly acquired live lock.
          if (await isLockFileStale(lockPath, host, LOCK_STALE_MS)) {
            const stalePath = `${lockPath}.stale-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            await rename(lockPath, stalePath).catch(() => undefined);
            await rm(stalePath, { force: true }).catch(() => undefined);
            reclaimed = true;
          }
        } catch (reclaimErr) {
          if ((reclaimErr as NodeJS.ErrnoException).code === 'EEXIST') {
            if (await isLockFileStale(reclaimPath, host, LOCK_EMPTY_STALE_MS)) {
              await rm(reclaimPath, { force: true }).catch(() => undefined);
            }
          }
        } finally {
          if (reclaimHandle) {
            await reclaimHandle.close().catch(() => undefined);
            await rm(reclaimPath, { force: true }).catch(() => undefined);
          }
        }
        if (reclaimed) continue;
      }
      if (Date.now() >= deadline) {
        throw new ArenaError(
          'busy',
          `对局目录当前正被其他进程占用，等待锁超时（${waitMs}ms），请稍后重试。`,
          503,
          { cause: error },
        );
      }
      attempt++;
      const delay = Math.min(100, 12 + attempt * 8);
      await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
  }

  try {
    return await fn();
  } finally {
    await handle.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

export function classifyMode(seats: readonly SeatSpec[]): ArenaMatchMode {
  const agents = seats.filter(s => s.controller === 'agent').length;
  const ais = seats.filter(s => s.controller === 'ai').length;
  if (ais === 0) return 'pvp';
  if (agents === 1) return 'pve';
  return 'mixed';
}

export function buildGameSetup(input: MatchConfigInput): { setup: GameSetup; roundCap: number; roundLimit: 100 | 200 | 300; width: number; height: number } {
  if (!Number.isSafeInteger(input.seed) || input.seed < 0) throw new Error('seed must be a non-negative integer.');
  if (input.seats.length < 2 || input.seats.length > 4) throw new Error('Match requires 2–4 seats.');
  if (!input.seats.some(s => s.controller === 'agent')) throw new Error('Match requires at least 1 agent seat.');
  const width = input.width ?? 24;
  const height = input.height ?? 16;
  if (!Number.isSafeInteger(width) || width < 16 || width > 60) throw new Error('width must be an integer in 16..60.');
  if (!Number.isSafeInteger(height) || height < 12 || height > 40) throw new Error('height must be an integer in 12..40.');
  const roundLimit: 100 | 200 | 300 = input.roundLimit ?? 100;
  if (![100, 200, 300].includes(roundLimit)) throw new Error('roundLimit must be 100, 200, or 300.');
  const roundCap = input.roundCap ?? roundLimit;
  if (!Number.isSafeInteger(roundCap) || roundCap < 1 || roundCap > roundLimit) {
    throw new Error(`roundCap must be an integer in 1..${roundLimit}.`);
  }
  const gameplayVersion = input.gameplayVersion ?? LATEST_GAMEPLAY_VERSION;
  if (!isGameplayVersion(gameplayVersion)) throw new Error('gameplayVersion must be 27, 28, or 29.');
  const eraProgression = input.eraProgression ?? 'simple-v1';
  if (!isEraProgression(eraProgression)) throw new Error('eraProgression must be simple-v1 or full-v1.');

  const players: GameSetup['players'] = input.seats.map(seat =>
    seat.controller === 'agent'
      ? { id: seat.seatId, controller: 'human' as const, starterId: seat.starterId, ...(seat.leaderId ? { leaderId: seat.leaderId } : {}) }
      : { id: seat.seatId, controller: 'ai' as const, personality: seat.personality, ...(seat.leaderId ? { leaderId: seat.leaderId } : {}) },
  );

  const setup: GameSetup = {
    seed: input.seed,
    width,
    height,
    roundLimit,
    expansionVersion: 1,
    eraProgression,
    gameplayVersion,
    multiplayer: true,
    ...(input.visionOcclusion ? { visionOcclusion: input.visionOcclusion } : {}),
    ...(input.disasters ? { disasters: input.disasters } : {}),
    players,
  };
  return { setup, roundCap, roundLimit, width, height };
}

function buildTimelineSnapshot(state: GameState, content: Content, phase: TimelineEntry['phase']): TimelineEntry {
  const exp = state.expansion;
  const seats: TimelineSeatSnapshot[] = Object.values(state.players)
    .sort((a, b) => a.id - b.id)
    .map(player => {
      const score = scorePlayer(state, player.id, content);
      const cities = Object.values(state.cities).filter(c => c.ownerId === player.id);
      const units = Object.values(state.units).filter(u => u.ownerId === player.id && isMapUnit(u));
      const pokemonUnits = units.filter(u => u.kind === 'pokemon');
      const era = eraState(player, state.setup.eraProgression ?? 'simple-v1');
      const progress = exp ? victoryProgress(state, player.id, content) : { conquest: 0, pokedex: 0, origin: 0, championship: 0, contest: 0, faith: 0 };
      const faithFollowers = exp?.faith
        ? Object.values(state.cities).filter(c => exp.faith!.cityFaith[c.id] === player.id).length
        : 0;
      const tablets = exp
        ? Object.values(exp.civilization.tabletOwners).filter(o => o === player.id).length
        : 0;
      return {
        seatId: player.id,
        eliminated: player.eliminated,
        score: score.total,
        cities: cities.length,
        population: score.population,
        gold: player.gold,
        units: units.length,
        pokemonUnits: pokemonUnits.length,
        techs: score.techs,
        eraIndex: era.index,
        species: score.species,
        knockdowns: score.knockdowns,
        faithFollowers,
        contestAppeal: exp?.contests?.[player.id]?.appeal ?? 0,
        tablets,
        championshipTitles: exp?.civilization.championship.titlesByPlayer[player.id] ?? 0,
        victoryProgress: progress,
      };
    });
  return {
    round: state.round,
    commandSeq: state.commandSeq,
    timestamp: new Date().toISOString(),
    phase,
    seats,
  };
}

export function formatEventLine(payload: EventPayload | VisibleEvent['payload']): string | null {
  switch (payload.type) {
    case 'CityFounded': return `文明 ${payload.playerId} 在 (${payload.position.q},${payload.position.r}) 建立城市 #${payload.cityId}`;
    case 'TechCompleted': return `文明 ${payload.playerId} 完成科技研究「${payload.techId}」`;
    case 'BuildingCompleted': return `文明 ${payload.playerId} 城市 #${payload.cityId} 建成建筑「${payload.definitionId}」`;
    case 'DistrictCompleted': return `文明 ${payload.playerId} 城市 #${payload.cityId} 建成设施区「${payload.kind}」`;
    case 'UnitTrained': return `文明 ${payload.playerId} 城市 #${payload.cityId} 训练完成单位 #${payload.unit.id}`;
    case 'ProductionWaiting': return `等待部署：文明 ${payload.playerId} 城市 #${payload.cityId} 完工「${payload.definitionId}」，但周边无空位暂缓部署`;
    case 'UnitRemoved': return `赤字解散：文明 ${payload.playerId} 因金币维护费赤字，单位 #${payload.unitId} 被永久解散（${payload.reason}）`;
    case 'GoldSettled': {
      if (payload.refundedUpkeep > 0) {
        return `赤字结算：文明 ${payload.playerId} 金币不足（收入 ${payload.income}/维护 ${payload.upkeep}），解散单位抵扣 ${payload.refundedUpkeep} 金，余额 ${payload.goldAfter}`;
      }
      if (payload.goldAfter <= 5 && payload.upkeep > payload.income) {
        return `低金预警：文明 ${payload.playerId} 余额 ${payload.goldAfter} 金（收入 ${payload.income} < 维护 ${payload.upkeep}），下轮可能触发赤字解散`;
      }
      return null;
    }
    case 'BattleResolved': {
      const targetDesc = payload.target.kind === 'city' ? `城市 #${payload.target.id}` : `单位 #${payload.target.id}`;
      const extra = [
        payload.capturedCity ? '攻占城市' : null,
        payload.knockedDownUnitIds.length ? `击倒[${payload.knockedDownUnitIds.join(',')}]` : null,
      ].filter(Boolean).join('·');
      return `战斗：单位 #${payload.attackerId} 攻击 ${targetDesc}（伤害 ${payload.damage}，反击 ${payload.counterDamage}${extra ? `，${extra}` : ''}）`;
    }
    case 'Captured': return `文明 ${payload.playerId} 捕捉单位 #${payload.targetUnitId} ${payload.success ? '成功' : '失败'}（${payload.probability}%）`;
    case 'Evolved': return `文明 ${payload.playerId} 单位 #${payload.unitId} 进化为 ${payload.speciesId}`;
    case 'WorldStoneEvolution': return `进化石进化：文明 ${payload.playerId} 使用 ${payload.stoneId} 将单位 #${payload.unitId}（${payload.fromSpeciesId} → ${payload.intoSpeciesId}）进化`;
    case 'WorldResourceHarvested': return `采集资源：文明 ${payload.playerId} 单位 #${payload.unitId} 采集 ${payload.definitionId}（+${payload.amount}）`;
    case 'WorldNestStruck': {
      const dmg = Math.max(0, payload.hpBefore - payload.hpAfter);
      return `清剿巢穴：文明 ${payload.playerId} 单位 #${payload.unitId} 攻击暴走巢穴 #${payload.nestId}（造成 ${dmg} 伤，巢穴 HP ${payload.hpBefore}→${payload.hpAfter}，反伤 ${payload.counterDamage}）`;
    }
    case 'WorldNestCleared': return `清剿巢穴：文明 ${payload.playerId} 清除暴走巢穴 #${payload.nestId}（+${payload.goldReward}金，满意度 +${payload.satisfactionReward}）`;
    case 'WorldOverlordOffered': return `霸主供奉：文明 ${payload.playerId} 城市 #${payload.cityId} 以${payload.currency === 'food' ? '食物' : '金币'}供奉霸主 #${payload.overlordId}（羁绊 ${payload.bondBefore}→${payload.bondAfter}）`;
    case 'WorldPokedexUpdated': {
      const stages = [
        payload.observed ? '已观察' : null,
        payload.battled ? '已对战' : null,
        payload.captured ? '已捕捉' : null,
      ].filter(Boolean).join('/');
      return `图鉴更新：文明 ${payload.playerId} 记录物种「${payload.speciesId}」（${stages || '已发现'}）`;
    }
    case 'WorldRampageStruckCity': return `野生攻城：野生单位 #${payload.unitId} 攻击城市 #${payload.cityId}（伤害 ${payload.damage}，城血 ${payload.cityHpBefore}→${payload.cityHpAfter}）`;
    case 'CivilianFled': return `平民避险：文明 ${payload.playerId} 非战斗单位 #${payload.unitId} 躲避野生 ${payload.wildSpeciesId}(#${payload.wildId})，自 (${payload.from.q},${payload.from.r}) 撤至 (${payload.to.q},${payload.to.r})`;
    case 'ImprovementPillaged': return `掠夺改良：文明 ${payload.playerId} 单位 #${payload.unitId} 掠夺文明 ${payload.ownerId} 的「${payload.kind}」（+${payload.reward.amount} ${payload.reward.kind}）`;
    case 'ImprovementRepaired': return `修复改良：文明 ${payload.playerId} 单位 #${payload.unitId} 修复地块 #${payload.tileIndex} 的「${payload.kind}」`;
    case 'LeaderAbilityUsed': return `领袖主动技：文明 ${payload.playerId} 发动领袖「${payload.leaderId}」主动技能`;
    case 'LeaderBuildingBuilt': return `领袖建筑：文明 ${payload.playerId} 在城市 #${payload.cityId ?? '?'} 建成领袖专属建筑（${payload.leaderId}）`;
    case 'LeaderUnitRecruited': return `领袖招募：文明 ${payload.playerId} 在城市 #${payload.cityId ?? '?'} 招募领袖专属单位 #${payload.unitId ?? '?'}`;
    case 'OfferingMade': return `圣所供奉：文明 ${payload.playerId} 城市 #${payload.cityId} 供奉${payload.resource === 'food' ? '食物' : '金币'}（+${payload.points} 供奉点）`;
    case 'PhantomActivated': return `幻影发动：文明 ${payload.playerId} 激活「${payload.name}」（+${payload.amount}${payload.cityId !== undefined ? `，城#${payload.cityId}` : ''}${payload.techId ? `，科技 ${payload.techId}` : ''}）`;
    case 'UnitRecovering': return `单位休养：文明 ${payload.playerId} 单位 #${payload.unitId} 退回城市 #${payload.cityId} 休养（${payload.roundsLeft} 轮）`;
    case 'UnitRecovered': return `单位复出：文明 ${payload.playerId} 单位 #${payload.unitId} 在 (${payload.position.q},${payload.position.r}) 恢复上场`;
    case 'UnitPromoted': return `单位晋升：文明 ${payload.playerId} 单位 #${payload.unitId} 获得特质「${payload.trait}」（第 ${payload.rank} 级）`;
    case 'DiplomacyChanged': {
      const rel = payload.relation;
      if (rel.proposal) return `外交：文明 ${rel.proposal.proposerId} 向文明 ${rel.proposal.recipientId} 提议停战`;
      return `外交：文明 ${rel.a} 与文明 ${rel.b} 进入${rel.status === 'war' ? '战争' : '和平'}状态`;
    }
    case 'FaithFounded': return `信仰创立：文明 ${payload.playerId} 创立「${payload.legend}」信仰（${payload.tenets.join('+')}）`;
    case 'CityConverted': return `城市改宗：城市 #${payload.cityId} 皈依文明 ${payload.playerId} 的「${payload.legend}」信仰`;
    case 'CharterAdopted': return `规章达成：文明 ${payload.playerId} 通过规章「${payload.charterId}」`;
    case 'GovernmentChanged': return `政体切换：文明 ${payload.playerId} 采用「${payload.governmentId}」`;
    case 'AllianceChanged': return `同盟变更：文明 ${payload.playerIds.join('&')} 状态→${payload.status}`;
    case 'TradeChanged': return `贸易变更：文明 ${payload.playerIds.join('&')} 状态→${payload.status}`;
    case 'TradeRouteEstablished': return `国内商路：文明 ${payload.playerId} 开通城市 #${payload.fromCityId} → #${payload.toCityId} 商路`;
    case 'TradeRouteLost': return `商路中断：文明 ${payload.playerId} 城市 #${payload.fromCityId} → #${payload.toCityId} 商路断开`;
    case 'SanctuaryEstablished': return `圣所建立：文明 ${payload.playerId} 控制圣所「${payload.siteId}」`;
    case 'GuardianChallenged': return `圣所守卫战：文明 ${payload.playerId} 挑战「${payload.siteId}」${payload.victory ? '胜利并取得石板' : '败退'}`;
    case 'GymBuilt': return `城市道馆：文明 ${payload.playerId} 城市 #${payload.cityId} 建成 ${payload.essence} 属性道馆`;
    case 'GymChallenged': return `巡回道馆：文明 ${payload.playerId} 挑战道馆 #${payload.gymId} ${payload.victory ? `获胜（${payload.badges} 徽章，我方战力 ${payload.teamPower} vs 馆主 ${payload.leaderPower}）` : `落败（我方战力 ${payload.teamPower} vs 馆主 ${payload.leaderPower}）`}`;
    case 'EliteFourChallenged': return `四天王挑战：文明 ${payload.playerId} ${payload.victory ? '通关四天王' : `止步第 ${payload.reached} 关`}`;
    case 'RivalAnnounced': return `劲敌预告：文明 ${payload.playerId} 第 ${payload.encounter} 次劲敌将于第 ${payload.round} 轮在城市 #${payload.cityId} 附近现身`;
    case 'RivalArrived': return `劲敌来访：文明 ${payload.playerId} 第 ${payload.encounter} 次遭遇劲敌，单位[${payload.unitIds.join(',')}]（气势 ${payload.spirit}）`;
    case 'RivalDeparted': return `劲敌离去：文明 ${payload.playerId} 第 ${payload.encounter} 次来访的劲敌已撤离`;
    case 'RivalDuel': {
      const stakeLabel = payload.stake === 'serious' ? '正式决斗' : '切磋';
      let dealt = 0;
      let taken = 0;
      for (const turn of payload.battle.turns) {
        for (const act of turn.acts) {
          if (act.kind !== 'strike') continue;
          if (act.side === 'home') dealt += act.damage;
          else taken += act.damage;
        }
      }
      const rewards = [
        payload.gold ? `+${payload.gold}金` : null,
        payload.research ? `+${payload.research}科` : null,
        payload.pokeBalls ? `+${payload.pokeBalls}球` : null,
        payload.prize ? `赔付${payload.prize}金` : null,
      ].filter(Boolean).join('/');
      return `劲敌${stakeLabel}（第 ${payload.encounter} 次）：文明 ${payload.playerId} 单位[${payload.unitIds.join(',')}] ${payload.victory ? '获胜' : '落败'}（${payload.battle.turns.length} 回合，输出 ${dealt}/承伤 ${taken}${rewards ? `，${rewards}` : ''}）`;
    }
    case 'RivalDefeated': return `击退劲敌：文明 ${payload.playerId} 第 ${payload.encounter} 次击退劲敌（+${payload.gold}金${payload.research ? `/+${payload.research}科` : ''}${payload.pokeBalls ? `/+${payload.pokeBalls}球` : ''}）`;
    case 'RivalStruckCity': return `劲敌攻城：劲敌单位 #${payload.unitId} 攻击文明 ${payload.playerId} 城市 #${payload.cityId}（伤害 ${payload.damage}，城血 ${payload.cityHpBefore}→${payload.cityHpAfter}）`;
    case 'RivalConferenceBeaten': return `宿命对决：文明 ${payload.playerId} 在大会击败劲敌（+${payload.gold}金，时代分 +${payload.eraScore}）`;
    case 'ContestHallBuilt': return `华丽大赛馆竣工：文明 ${payload.playerId} 城市 #${payload.cityId} 建成华丽大赛馆`;
    case 'ContestHeld': return `华丽大赛：文明 ${payload.playerId} 举办大赛，获得 +${payload.appeal} 人气`;
    case 'ContestSeasonEntered': return `华丽大赛季：文明 ${payload.playerId} 派出单位 #${payload.unitId}（${payload.speciesId}）参赛`;
    case 'ContestSeasonJudged': {
      const board = payload.placings.map(p => `#${p.place} 文明${p.playerId}(${p.speciesId},+${p.appeal}人气)`).join(' / ');
      return `华丽大赛季第 ${payload.season} 届（${payload.category}）结算：${board || '无参赛者'}`;
    }
    case 'ChampionshipTeamRegistered': return `大会报名：文明 ${payload.playerId} 报名第 ${payload.season} 届联盟大会（战力 ${payload.power}，单位[${payload.unitIds.join(',')}]）`;
    case 'ChampionshipResolved': return `联盟大会第 ${payload.season.season} 届结束：冠军 ${payload.season.championPlayerId === null ? 'NPC' : `文明 ${payload.season.championPlayerId}`}`;
    case 'GoldSinkUsed': {
      const target = payload.unitId !== undefined ? `单位#${payload.unitId}` : payload.cityId !== undefined ? `城#${payload.cityId}` : '';
      const extra = payload.typeId ? `(${payload.typeId})` : '';
      return `金币操作：文明 ${payload.playerId} 执行 ${payload.kind}${target ? ` ${target}` : ''}${extra}（${payload.free ? '免费' : `${payload.gold}金`}）`;
    }
    case 'StoneQuarried': return `进化石矿场：文明 ${payload.playerId} 产出 ${payload.stoneId} ×${payload.amount}`;
    case 'CityDefected': return `城市脱离：文明 ${payload.playerId} 城市 #${payload.cityId} 羁绊归零脱离为中立营地`;
    case 'EraAgeBegan': return `跨入新世代：文明 ${payload.playerId} 进入第 ${payload.eraIndex + 1} 世代（${payload.heroic ? '英雄时代' : payload.age}）`;
    case 'DedicationChosen': return `时代献礼：文明 ${payload.playerId} 选择献礼[${payload.dedicationIds.join(',')}]`;
    case 'LegendWonderStarted': return `传说奇观动工：文明 ${payload.builderId} 的奇观「${payload.legendId}」${payload.stage === 'final' ? '进入最后冲刺阶段' : '已动工'}`;
    case 'LegendWonderCompleted': return `传说奇观竣工：文明 ${payload.playerId} 建成「${payload.legendId}」奇观`;
    case 'LegendWonderLost': return `传说奇观失利：文明 ${payload.playerId} 城市 #${payload.cityId} 的「${payload.legendId}」被抢先，返还 ${payload.refund} 产能`;
    case 'CityProjectCompleted': return `城市计划完工：文明 ${payload.playerId} 城市 #${payload.cityId} 完成「${payload.projectId}」`;
    case 'RaidAppeared': return `极巨团体战出现：${payload.speciesId}（HP ${payload.hp}，持续至第 ${payload.endsAtRound} 轮）`;
    case 'RaidDefeated': return `极巨团体战讨伐成功：文明 ${payload.playerId} 领衔击败 ${payload.speciesId}`;
    case 'RaidEnded': return `极巨团体战结束：${payload.speciesId} 撤离`;
    case 'VictoryWatchAlarm': return `胜利预警：文明 ${payload.playerId} 的「${payload.route}」路线已达 ${payload.percent}%`;
    case 'CivilizationEliminated': return `文明淘汰：文明 ${payload.eliminatedPlayerId} 联盟总部失守出局`;
    case 'GameEnded': return `对局结束：${payload.outcome.kind}（胜者：文明 ${payload.outcome.winners.join(',')}）`;
    default: return null;
  }
}

const IMPORTANT_MILESTONE_TYPES = new Set([
  'CityFounded', 'CityDefected', 'UnitRemoved', 'DiplomacyChanged', 'FaithFounded', 'CityConverted',
  'AllianceChanged', 'SanctuaryEstablished', 'GuardianChallenged',
  'GymChallenged', 'EliteFourChallenged', 'RivalDuel', 'RivalDefeated',
  'ContestHallBuilt', 'ContestSeasonJudged', 'LegendWonderCompleted',
  'ChampionshipResolved', 'VictoryWatchAlarm', 'CivilizationEliminated', 'GameEnded',
]);

function isMilestonePayload(p: EventPayload | VisibleEvent['payload']): boolean {
  if (IMPORTANT_MILESTONE_TYPES.has(p.type)) return true;
  return p.type === 'BattleResolved' && (p.capturedCity || p.knockedDownUnitIds.length > 0);
}

function extractMilestones(round: number, events: readonly (GameEvent | VisibleEvent)[]): MilestoneEntry[] {
  const out: MilestoneEntry[] = [];
  for (const ev of events) {
    const p = ev.payload;
    if (!isMilestonePayload(p)) continue;
    const summary = formatEventLine(p);
    if (!summary) continue;
    const actorId = 'playerId' in p && typeof p.playerId === 'number' ? p.playerId : null;
    out.push({ round, seq: ev.seq, type: p.type, actorId, summary });
  }
  return out;
}

function filterActiveMilestones(entries: readonly MilestoneEntry[]): MilestoneEntry[] {
  let lastExtendedIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.type === 'ArenaRoundCapExtended') lastExtendedIdx = i;
  }
  if (lastExtendedIdx < 0) return [...entries];
  return entries.filter((entry, idx) => !(entry.type === 'ArenaRoundCapSettled' && idx < lastExtendedIdx));
}

type StoredSeatEvent = {
  seq: number;
  round: number;
  text: string;
  type?: string;
  actorId?: number | null;
  milestone?: boolean;
};

type PendingLogs = {
  decisions: Map<number, DecisionLogEntry[]>;
  seatEvents: Map<number, StoredSeatEvent[]>;
  milestones: MilestoneEntry[];
  timeline: TimelineEntry[];
};

function createPendingLogs(): PendingLogs {
  return {
    decisions: new Map(),
    seatEvents: new Map(),
    milestones: [],
    timeline: [],
  };
}

function pushDecision(logs: PendingLogs, seatId: number, entry: DecisionLogEntry): void {
  let bucket = logs.decisions.get(seatId);
  if (!bucket) {
    bucket = [];
    logs.decisions.set(seatId, bucket);
  }
  bucket.push(entry);
}

function pushProjectedSeatEvents(
  logs: PendingLogs,
  meta: MatchMeta,
  before: GameState,
  after: GameState,
  events: readonly GameEvent[],
  content: Content,
  precomputed?: { seatId: number; projected: readonly ReturnType<typeof projectEvents>[number][] },
): void {
  if (!events.length) return;
  const formattable = events.filter(ev => formatEventLine(ev.payload) !== null);
  if (!formattable.length) return;
  for (const seat of meta.seats) {
    if (seat.controller !== 'agent') continue;
    const projected = precomputed && precomputed.seatId === seat.seatId
      ? precomputed.projected
      : projectEvents(before, after, formattable, seat.seatId, content);
    if (!projected.length) continue;
    let bucket = logs.seatEvents.get(seat.seatId);
    if (!bucket) {
      bucket = [];
      logs.seatEvents.set(seat.seatId, bucket);
    }
    for (const ev of projected) {
      const text = formatEventLine(ev.payload);
      if (!text) continue;
      const actorId = 'playerId' in ev.payload && typeof ev.payload.playerId === 'number' ? ev.payload.playerId : null;
      bucket.push({
        seq: ev.seq,
        round: before.round,
        text,
        type: ev.payload.type,
        actorId,
        milestone: isMilestonePayload(ev.payload),
      });
    }
  }
}

function pushPublicArenaMilestone(logs: PendingLogs, meta: MatchMeta, entry: MilestoneEntry): void {
  logs.milestones.push(entry);
  for (const seat of meta.seats) {
    if (seat.controller !== 'agent') continue;
    let bucket = logs.seatEvents.get(seat.seatId);
    if (!bucket) {
      bucket = [];
      logs.seatEvents.set(seat.seatId, bucket);
    }
    bucket.push({
      seq: entry.seq,
      round: entry.round,
      text: entry.summary,
      type: entry.type,
      actorId: entry.actorId,
      milestone: true,
    });
  }
}

async function flushPendingLogs(dir: string, logs: PendingLogs): Promise<void> {
  for (const [seatId, entries] of logs.decisions) {
    await appendJsonLines(path.join(dir, DECISIONS_DIR, `seat-${seatId}.jsonl`), entries);
  }
  for (const [seatId, entries] of logs.seatEvents) {
    await appendJsonLines(path.join(dir, EVENTS_DIR, `seat-${seatId}.jsonl`), entries);
  }
  await appendJsonLines(path.join(dir, MILESTONES_FILE), logs.milestones);
  await appendJsonLines(path.join(dir, TIMELINE_FILE), logs.timeline);
}

function summarizeAiAction(personality: string, action: Command['action']): string {
  switch (action.type) {
    case 'Move': return `内置AI(${personality})移动单位 #${action.unitId} 至 (${action.to.q},${action.to.r})`;
    case 'Attack': return `内置AI(${personality})令单位 #${action.unitId} 攻击 ${action.target.kind} #${action.target.id}`;
    case 'Capture': return `内置AI(${personality})尝试用 ${action.ballId} 捕捉 #${action.targetUnitId}`;
    case 'FoundCity': return `内置AI(${personality})令开拓队 #${action.unitId} 建立城市`;
    case 'SetResearch': return `内置AI(${personality})选择研究 ${action.techId}`;
    case 'SetProductionQueue': return `内置AI(${personality})调整城市 #${action.cityId} 生产队列`;
    case 'EndTurn': return `内置AI(${personality})结束回合`;
    default: return `内置AI(${personality})执行 ${action.type}`;
  }
}

async function readJsonLines<T>(filePath: string): Promise<T[]> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

async function appendJsonLines(filePath: string, entries: readonly unknown[]): Promise<void> {
  if (!entries.length) return;
  const text = entries.map(item => JSON.stringify(item)).join('\n') + '\n';
  await appendFile(filePath, text, 'utf8');
}

function makeCommandLog(state: GameState, content: Content, commands: readonly Command[], aiMemory: readonly RejectedCitySite[]): CommandLog {
  return {
    version: 1,
    schemaVersion: state.schemaVersion,
    rulesVersion: state.rulesVersion,
    contentVersion: content.version,
    setup: state.setup,
    commands: [...commands],
    aiRejectedCitySites: [...aiMemory],
  };
}

function computeScoreSettlement(state: GameState, content: Content, endedBy: ArenaSettlement['endedBy'], settledAtRound: number, reason: string): ArenaSettlement {
  const ranking = Object.keys(state.players)
    .map(Number)
    .map(id => scorePlayer(state, id, content))
    .sort((a, b) => compareScores(a, b) || a.playerId - b.playerId);
  const alive = ranking.filter(score => !state.players[score.playerId].eliminated);
  const winners = alive.length
    ? alive.filter(score => compareScores(score, alive[0]!) === 0).map(score => score.playerId)
    : ranking.length ? [ranking[0]!.playerId] : [];
  return {
    endedBy,
    settledAtRound,
    commandSeq: state.commandSeq,
    reason,
    winners,
    ranking,
    settledAt: new Date().toISOString(),
  };
}

async function readStoredSave(dir: string): Promise<SaveFile> {
  const raw = await readFile(path.join(dir, SAVE_FILE), 'utf8');
  return JSON.parse(raw) as SaveFile;
}

async function readMetaUnlocked(dir: string): Promise<MatchMeta> {
  return JSON.parse(await readFile(path.join(dir, META_FILE), 'utf8')) as MatchMeta;
}

export async function readMatchMeta(dir: string): Promise<MatchMeta> {
  return readMetaUnlocked(dir);
}

export async function readTokens(dir: string): Promise<SeatTokensFile> {
  return JSON.parse(await readFile(path.join(dir, TOKENS_FILE), 'utf8')) as SeatTokensFile;
}

async function readTokensIfExists(dir: string): Promise<SeatTokensFile | null> {
  try {
    return await readTokens(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function verifySeatToken(dir: string, seatId: number, suppliedToken: string | undefined): Promise<void> {
  const tokens = await readTokensIfExists(dir);
  if (!tokens) return;
  if (!suppliedToken) {
    throw new ArenaError(
      'unauthorized',
      `缺少座位 ${seatId} 的认证令牌（--token）。本地与 HTTP 模式均须使用主持人分配的座位令牌。`,
      401,
    );
  }
  const expected = tokens.seats[seatId];
  if (!expected || !sameToken(expected, suppliedToken)) {
    throw new ArenaError('unauthorized', `座位 ${seatId} 的令牌无效。`, 401);
  }
}

type AccessScope =
  | { kind: 'admin' }
  | { kind: 'seat'; seatId: number }
  | { kind: 'public_finished' };

async function resolveAccessScope(
  dir: string,
  options: { token?: string; seatId?: number; serverAdminToken?: string; allowPublicIfFinished?: boolean; missingTokenMessage?: string } = {},
): Promise<{ scope: AccessScope; meta: MatchMeta }> {
  const meta = await readMetaUnlocked(dir);
  const tokens = await readTokensIfExists(dir);
  if (!tokens) return { scope: { kind: 'admin' }, meta };

  if (options.token) {
    if (
      (options.serverAdminToken && sameToken(options.serverAdminToken, options.token))
      || sameToken(tokens.adminToken, options.token)
    ) {
      return { scope: { kind: 'admin' }, meta };
    }
    for (const [seatKey, expected] of Object.entries(tokens.seats)) {
      if (sameToken(expected, options.token)) {
        const matchedSeatId = Number(seatKey);
        if (options.seatId !== undefined && options.seatId !== matchedSeatId) {
          throw new ArenaError('unauthorized', `提供的令牌与座位 ${options.seatId} 不匹配。`, 401);
        }
        return { scope: { kind: 'seat', seatId: matchedSeatId }, meta };
      }
    }
    throw new ArenaError('unauthorized', '提供的认证令牌无效。', 401);
  }

  if (options.allowPublicIfFinished && meta.status === 'finished') {
    return { scope: { kind: 'public_finished' }, meta };
  }
  throw new ArenaError(
    'unauthorized',
    options.missingTokenMessage
      ?? '对局进行中查看 status/summary 必须提供有效令牌（管理员令牌查看全量，座位令牌仅看本座位迷雾投影）；对局结束后将公开全量摘要。',
    401,
  );
}

async function requireAdminToken(
  dir: string,
  options: { token?: string; serverAdminToken?: string } = {},
): Promise<void> {
  const { scope } = await resolveAccessScope(dir, {
    token: options.token,
    serverAdminToken: options.serverAdminToken,
    allowPublicIfFinished: false,
    missingTokenMessage: '管理操作（pause/resume/settle）必须提供管理员令牌（--token <adminToken>）。',
  });
  if (scope.kind !== 'admin') {
    throw new ArenaError(
      'unauthorized',
      '管理操作（pause/resume/settle）必须提供管理员令牌（--token <adminToken>），座位令牌无权执行。',
      401,
    );
  }
}

async function emitTurnSignal(dir: string, meta: MatchMeta): Promise<void> {
  await atomicWrite(
    path.join(dir, SIGNAL_FILE),
    JSON.stringify({
      seq: meta.commandSeq,
      round: meta.round,
      activePlayerId: meta.activePlayerId,
      status: meta.status,
      eliminatedSeatIds: meta.eliminatedSeatIds ?? [],
      updatedAt: meta.updatedAt,
    }),
  );
  emitMatchChange(dir);
}

async function persistCoreState(
  dir: string,
  meta: MatchMeta,
  state: GameState,
  content: Content,
  commands: readonly Command[],
  aiMemory: readonly RejectedCitySite[],
): Promise<void> {
  const saveText = serializeSave(state, makeCommandLog(state, content, commands, aiMemory));
  meta.saveSha256 = sha256(saveText);
  meta.commandSeq = state.commandSeq;
  meta.round = state.round;
  meta.activePlayerId = state.activePlayerId;
  meta.eliminatedSeatIds = Object.values(state.players)
    .filter(p => p.eliminated)
    .map(p => p.id)
    .sort((a, b) => a - b);
  meta.updatedAt = new Date().toISOString();
  await atomicWrite(path.join(dir, SAVE_FILE), saveText);
  await atomicWrite(path.join(dir, META_FILE), JSON.stringify(meta, null, 2));
}

function projectMetaForSeat(meta: MatchMeta, fullSummary: MatchSummary, viewerSeatId: number): ProjectedMatchMeta {
  const summaryBySeat = new Map(fullSummary.seats.map(s => [s.seatId, s]));
  const seats: PublicSeatInfo[] = meta.seats.map(seat => {
    const sum = summaryBySeat.get(seat.seatId);
    const eliminated = meta.eliminatedSeatIds
      ? meta.eliminatedSeatIds.includes(seat.seatId)
      : Boolean(sum?.eliminated);
    return {
      seatId: seat.seatId,
      name: seat.name,
      controller: seat.controller,
      leaderId: sum?.leaderId ?? seat.leaderId ?? null,
      eliminated,
      ...(seat.seatId === viewerSeatId && seat.controller === 'agent'
        ? { style: seat.style, starterId: seat.starterId }
        : {}),
    };
  });
  return {
    schemaVersion: meta.schemaVersion,
    matchId: meta.matchId,
    mode: meta.mode,
    status: meta.status,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    seed: meta.seed,
    width: meta.width,
    height: meta.height,
    roundLimit: meta.roundLimit,
    roundCap: meta.roundCap,
    gameplayVersion: meta.gameplayVersion,
    eraProgression: meta.eraProgression,
    ...(meta.visionOcclusion ? { visionOcclusion: meta.visionOcclusion } : {}),
    ...(meta.disasters ? { disasters: meta.disasters } : {}),
    seats,
    commandSeq: meta.commandSeq,
    round: meta.round,
    activePlayerId: meta.activePlayerId,
    settlement: meta.settlement,
    pausedAt: meta.pausedAt,
    pauseReason: meta.pauseReason,
  };
}

async function projectSummaryForSeat(
  dir: string,
  fullSummary: MatchSummary,
  viewerSeatId: number,
  eliminatedSeatIds?: readonly number[],
): Promise<ProjectedMatchSummary> {
  const rawSeatEvents = await readJsonLines<StoredSeatEvent>(path.join(dir, EVENTS_DIR, `seat-${viewerSeatId}.jsonl`));
  const seatMilestones = filterActiveMilestones(
    rawSeatEvents
      .filter(ev => ev.milestone === true)
      .map(ev => ({
        round: ev.round,
        seq: ev.seq,
        type: ev.type ?? 'VisibleEvent',
        actorId: ev.actorId ?? null,
        summary: ev.text,
      })),
  );

  const seats: (SeatSummaryStats | PublicSeatInfo)[] = fullSummary.seats.map(seat => {
    const eliminated = eliminatedSeatIds ? eliminatedSeatIds.includes(seat.seatId) : seat.eliminated;
    if (seat.seatId === viewerSeatId) return { ...seat, eliminated };
    return {
      seatId: seat.seatId,
      name: seat.name,
      controller: seat.controller,
      leaderId: seat.leaderId,
      eliminated,
    };
  });

  const ownCurve = fullSummary.curves.bySeat[viewerSeatId];
  return {
    scope: 'seat',
    viewerSeatId,
    matchId: fullSummary.matchId,
    mode: fullSummary.mode,
    status: fullSummary.status,
    generatedAt: fullSummary.generatedAt,
    setup: fullSummary.setup,
    result: {
      ...fullSummary.result,
      ranking: fullSummary.result.ranking.filter(r => r.playerId === viewerSeatId),
    },
    seats,
    milestones: seatMilestones,
    curves: {
      rounds: fullSummary.curves.rounds,
      bySeat: ownCurve ? { [viewerSeatId]: ownCurve } : {},
    },
  };
}

export async function rebuildSummary(dir: string, state: GameState, meta: MatchMeta, content: Content): Promise<MatchSummary> {
  const timeline = await readJsonLines<TimelineEntry>(path.join(dir, TIMELINE_FILE));
  const rawMilestones = await readJsonLines<MilestoneEntry>(path.join(dir, MILESTONES_FILE));
  const milestones = filterActiveMilestones(rawMilestones);

  const ranking: Score[] = state.outcome?.ranking
    ?? meta.settlement?.ranking
    ?? Object.keys(state.players)
      .map(Number)
      .map(id => scorePlayer(state, id, content))
      .sort((a, b) => compareScores(a, b) || a.playerId - b.playerId);

  const seatStats: SeatSummaryStats[] = [];
  for (const seat of meta.seats) {
    const decisions = await readJsonLines<DecisionLogEntry>(path.join(dir, DECISIONS_DIR, `seat-${seat.seatId}.jsonl`));
    const accepted = decisions.filter(d => d.ok);
    const rejected = decisions.filter(d => !d.ok);
    const counts = new Map<string, number>();
    let turnsEnded = 0;
    for (const entry of accepted) {
      const type = typeof entry.action === 'object' && entry.action !== null && 'type' in entry.action
        ? String((entry.action as { type: unknown }).type)
        : 'Unknown';
      counts.set(type, (counts.get(type) ?? 0) + 1);
      if (type === 'EndTurn') turnsEnded++;
    }
    const topActionTypes = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([type, count]) => ({ type, count }));
    const player = state.players[seat.seatId];
    seatStats.push({
      seatId: seat.seatId,
      name: seat.name,
      controller: seat.controller,
      style: seat.controller === 'agent' ? seat.style : null,
      personality: seat.controller === 'ai' ? seat.personality : null,
      leaderId: player?.leaderId ?? seat.leaderId ?? null,
      starterId: player.starterId,
      totalDecisions: decisions.length,
      acceptedDecisions: accepted.length,
      rejectedDecisions: rejected.length,
      turnsEnded,
      topActionTypes,
      finalScore: ranking.find(r => r.playerId === seat.seatId) ?? null,
      eliminated: Boolean(player?.eliminated),
    });
  }

  // Build deduplicated round curves (keep latest snapshot per round; ignore superseded final snapshots while still running)
  const byRound = new Map<number, TimelineEntry>();
  for (const entry of timeline) {
    if (entry.phase === 'final' && meta.status !== 'finished' && byRound.has(entry.round)) continue;
    byRound.set(entry.round, entry);
  }
  const sortedRounds = [...byRound.keys()].sort((a, b) => a - b);
  const bySeat: MatchSummary['curves']['bySeat'] = {};
  for (const seat of meta.seats) {
    bySeat[seat.seatId] = { score: [], cities: [], population: [], techs: [], gold: [], units: [], knockdowns: [], maxVictoryPercent: [] };
  }
  for (const round of sortedRounds) {
    const snap = byRound.get(round)!;
    for (const s of snap.seats) {
      const bucket = bySeat[s.seatId];
      if (!bucket) continue;
      bucket.score.push(s.score);
      bucket.cities.push(s.cities);
      bucket.population.push(s.population);
      bucket.techs.push(s.techs);
      bucket.gold.push(s.gold);
      bucket.units.push(s.units);
      bucket.knockdowns.push(s.knockdowns);
      bucket.maxVictoryPercent.push(Math.max(...Object.values(s.victoryProgress)));
    }
  }

  let endedBy: MatchSummary['result']['endedBy'] = null;
  let outcomeKind: MatchSummary['result']['outcomeKind'] = null;
  let winners: number[] = [];
  let reason: string | null = null;
  if (state.outcome) {
    endedBy = 'core_outcome';
    outcomeKind = state.outcome.kind;
    winners = [...state.outcome.winners];
    reason = `核心胜利条件达成：${state.outcome.kind}`;
  } else if (meta.settlement) {
    endedBy = meta.settlement.endedBy;
    outcomeKind = meta.settlement.endedBy === 'round_cap' ? 'round_cap_score' : 'manual_score';
    winners = [...meta.settlement.winners];
    reason = meta.settlement.reason;
  }

  const summary: MatchSummary = {
    matchId: meta.matchId,
    mode: meta.mode,
    status: meta.status,
    generatedAt: new Date().toISOString(),
    setup: {
      seed: meta.seed,
      width: meta.width,
      height: meta.height,
      gameplayVersion: meta.gameplayVersion,
      eraProgression: meta.eraProgression,
      roundLimit: meta.roundLimit,
      roundCap: meta.roundCap,
    },
    result: {
      endedBy,
      outcomeKind,
      winners,
      endedRound: meta.settlement?.settledAtRound ?? state.outcome?.round ?? state.round,
      totalCommands: state.commandSeq,
      ranking,
      reason,
    },
    seats: seatStats,
    milestones,
    curves: { rounds: sortedRounds, bySeat },
  };
  await atomicWrite(path.join(dir, SUMMARY_FILE), JSON.stringify(summary, null, 2));
  return summary;
}

function advanceAiTurns(
  meta: MatchMeta,
  state: GameState,
  content: Content,
  commands: Command[],
  aiMemory: RejectedCitySite[],
  logs: PendingLogs,
  maxAiStepsPerTurn = MAX_AI_STEPS_PER_TURN,
): { state: GameState; stepsRun: number } {
  let current = state;
  let stepsRun = 0;
  let turnSteps = 0;
  let lastTurnActor = -1;
  let lastTurnRound = -1;
  const query = { ...RULE_QUERIES, content };
  const onlyAiAlive = Object.values(current.players).every(p => p.eliminated || p.controller === 'ai');
  const burstCap = onlyAiAlive ? MAX_AI_ONLY_BURST_STEPS : MAX_AI_BURST_STEPS;
  const stepCap = Math.max(1, Math.floor(maxAiStepsPerTurn));

  while (
    meta.status === 'running'
    && !current.outcome
    && !meta.settlement
    && current.players[current.activePlayerId]?.controller === 'ai'
    && stepsRun < burstCap
  ) {
    const aiId = current.activePlayerId;
    if (aiId !== lastTurnActor || current.round !== lastTurnRound) {
      lastTurnActor = aiId;
      lastTurnRound = current.round;
      turnSteps = 0;
    }
    const personality = current.players[aiId].personality;
    const view = observe(current, aiId, content);
    const hitTurnStepGuard = turnSteps >= stepCap;
    const planned: Command = hitTurnStepGuard
      ? { actorId: aiId, expectedSeq: current.commandSeq, action: { type: 'EndTurn' } }
      : planNext(view, query, aiMemory);
    const before = current;
    let appliedCmd = planned;
    let res = step(before, planned, content);
    if (!res.ok) {
      pushDecision(logs, aiId, {
        seq: before.commandSeq,
        round: before.round,
        seatId: aiId,
        controller: 'ai',
        style: null,
        timestamp: new Date().toISOString(),
        action: planned.action,
        reason: summarizeAiAction(personality, planned.action),
        ok: false,
        errorCode: res.reason,
        errorMessage: hintForCode(res.reason),
        events: [],
      });
      rememberCityRejection(aiMemory, view, planned, res.reason);
      appliedCmd = { actorId: aiId, expectedSeq: before.commandSeq, action: { type: 'EndTurn' } };
      res = step(before, appliedCmd, content);
      if (!res.ok) break;
    }

    current = res.state;
    commands.push(appliedCmd);
    stepsRun++;
    turnSteps++;

    const eventLines = res.events.map(e => formatEventLine(e.payload)).filter((line): line is string => Boolean(line));
    const decisionReason = hitTurnStepGuard
      ? `内置AI(${personality})触发单回合步数上限保护（${stepCap} 步），强制结束回合`
      : summarizeAiAction(personality, appliedCmd.action);
    pushDecision(logs, aiId, {
      seq: before.commandSeq,
      round: before.round,
      seatId: aiId,
      controller: 'ai',
      style: null,
      timestamp: new Date().toISOString(),
      action: appliedCmd.action,
      reason: decisionReason,
      ok: true,
      errorCode: null,
      errorMessage: null,
      events: eventLines,
    });
    if (hitTurnStepGuard) {
      logs.milestones.push({
        round: before.round,
        seq: before.commandSeq,
        type: 'ArenaAiTurnStepCap',
        actorId: aiId,
        summary: `AI 单回合步数保护触发：文明 ${aiId} 第 ${before.round} 轮达到 ${stepCap} 步上限，已强制结束回合`,
      });
    }

    pushProjectedSeatEvents(logs, meta, before, current, res.events, content);
    logs.milestones.push(...extractMilestones(before.round, res.events));

    const roundEnded = res.events.some(e => e.payload.type === 'RoundEnded');
    if (roundEnded) {
      logs.timeline.push(buildTimelineSnapshot(current, content, current.outcome ? 'final' : 'round_end'));
    }
    if (current.outcome) {
      meta.status = 'finished';
      if (!roundEnded) logs.timeline.push(buildTimelineSnapshot(current, content, 'final'));
      break;
    }
    if (current.round > meta.roundCap) {
      meta.settlement = computeScoreSettlement(current, content, 'round_cap', meta.roundCap, `达到对战台设定回合上限（第 ${meta.roundCap} 轮），按核心计分规则提前结算。`);
      meta.status = 'finished';
      pushPublicArenaMilestone(logs, meta, {
        round: meta.roundCap,
        seq: current.commandSeq,
        type: 'ArenaRoundCapSettled',
        actorId: null,
        summary: `达到回合上限第 ${meta.roundCap} 轮结算，胜者：文明 ${meta.settlement.winners.join(',')}`,
      });
      logs.timeline.push(buildTimelineSnapshot(current, content, 'final'));
      break;
    }
  }

  if (
    meta.status === 'running'
    && !current.outcome
    && !meta.settlement
    && current.players[current.activePlayerId]?.controller === 'ai'
    && stepsRun >= burstCap
  ) {
    meta.status = 'paused';
    meta.pausedAt = new Date().toISOString();
    meta.pauseReason = `内置 AI 连续推进达到单次安全步数上限（${burstCap} 步），已自动暂停，请主持人执行 resume 继续推进或 settle 结算。`;
  }

  return { state: current, stepsRun };
}

export async function createMatch(
  dir: string,
  input: MatchConfigInput,
  options: { force?: boolean; lockWaitMs?: number; maxAiStepsPerTurn?: number } = {},
): Promise<{ meta: MatchMeta; tokens: SeatTokensFile; summary: MatchSummary }> {
  const metaPath = path.join(dir, META_FILE);
  if (!options.force && await fileExists(metaPath)) {
    throw new ArenaError(
      'match-exists',
      `目标目录已存在对局（${metaPath}），拒绝覆盖；CLI 确需重建请显式传入 --force。`,
      409,
    );
  }
  await mkdir(dir, { recursive: true });

  return withMatchLock(dir, async () => {
    if (!options.force && await fileExists(metaPath)) {
      throw new ArenaError(
        'match-exists',
        `目标目录已存在对局（${metaPath}），拒绝覆盖；CLI 确需重建请显式传入 --force。`,
        409,
      );
    }
    const { setup, roundCap, roundLimit, width, height } = buildGameSetup(input);
    const content = contentFor(setup);
    let state = createGame(setup, content);
    const commands: Command[] = [];
    const aiMemory: RejectedCitySite[] = [];
    const now = new Date().toISOString();
    const matchId = input.matchId?.trim() || `match-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

    const meta: MatchMeta = {
      schemaVersion: 1,
      matchId,
      mode: classifyMode(input.seats),
      status: 'running',
      createdAt: now,
      updatedAt: now,
      seed: setup.seed,
      width,
      height,
      roundLimit,
      roundCap,
      gameplayVersion: setup.gameplayVersion ?? LATEST_GAMEPLAY_VERSION,
      eraProgression: setup.eraProgression ?? 'simple-v1',
      ...(setup.visionOcclusion ? { visionOcclusion: setup.visionOcclusion } : {}),
      ...(setup.disasters ? { disasters: setup.disasters } : {}),
      seats: input.seats.map(seat => ({ ...seat })),
      eliminatedSeatIds: [],
      saveSha256: '',
      commandSeq: state.commandSeq,
      round: state.round,
      activePlayerId: state.activePlayerId,
      settlement: null,
      pausedAt: null,
      pauseReason: null,
    };

    const tokens: SeatTokensFile = {
      adminToken: randomToken(),
      seats: Object.fromEntries(input.seats.map(s => [s.seatId, randomToken()])),
    };
    if (options.force) {
      await rm(path.join(dir, DECISIONS_DIR), { recursive: true, force: true });
      await rm(path.join(dir, EVENTS_DIR), { recursive: true, force: true });
      await rm(path.join(dir, SUMMARY_FILE), { force: true });
    }
    await mkdir(path.join(dir, DECISIONS_DIR), { recursive: true });
    await mkdir(path.join(dir, EVENTS_DIR), { recursive: true });
    await atomicWrite(path.join(dir, TOKENS_FILE), JSON.stringify(tokens, null, 2), 0o600);
    await atomicWrite(path.join(dir, TIMELINE_FILE), JSON.stringify(buildTimelineSnapshot(state, content, 'start')) + '\n');
    await atomicWrite(path.join(dir, MILESTONES_FILE), '');
    for (const seat of input.seats) {
      await atomicWrite(path.join(dir, DECISIONS_DIR, `seat-${seat.seatId}.jsonl`), '');
      if (seat.controller === 'agent') await atomicWrite(path.join(dir, EVENTS_DIR, `seat-${seat.seatId}.jsonl`), '');
    }

    const logs = createPendingLogs();
    const aiAdvance = advanceAiTurns(meta, state, content, commands, aiMemory, logs, options.maxAiStepsPerTurn);
    state = aiAdvance.state;
    await persistCoreState(dir, meta, state, content, commands, aiMemory);
    await flushPendingLogs(dir, logs);
    const summary = await rebuildSummary(dir, state, meta, content);
    await emitTurnSignal(dir, meta);
    return { meta, tokens, summary };
  }, { waitMs: options.lockWaitMs });
}

async function readSeatRejectedCitySites(dir: string, seatId: number, maxSeq: number): Promise<Set<string>> {
  const entries = await readJsonLines<DecisionLogEntry>(path.join(dir, DECISIONS_DIR, `seat-${seatId}.jsonl`));
  const rejected = new Set<string>();
  for (const entry of entries) {
    if (entry.rejectedCitySite && entry.seq <= maxSeq) {
      rejected.add(`${entry.rejectedCitySite.q},${entry.rejectedCitySite.r}`);
    }
  }
  return rejected;
}

function findEliminatedRoundFromEvents(rawEvents: readonly StoredSeatEvent[], seatId: number): number | null {
  const marker = `文明 ${seatId} `;
  for (let i = rawEvents.length - 1; i >= 0; i--) {
    const ev = rawEvents[i]!;
    if (ev.type === 'CivilizationEliminated' && ev.text.includes(marker)) return ev.round;
  }
  return null;
}

async function buildSeatPacketForView(
  dir: string,
  view: PlayerView,
  meta: MatchMeta,
  content: Content,
  options: { recentLimit?: number; compact?: boolean } = {},
): Promise<AgentStatePacket> {
  const [rawEvents, rejectedCitySites] = await Promise.all([
    readJsonLines<StoredSeatEvent>(path.join(dir, EVENTS_DIR, `seat-${view.playerId}.jsonl`)),
    readSeatRejectedCitySites(dir, view.playerId, view.commandSeq),
  ]);
  const recent = rawEvents.slice(-(options.recentLimit ?? 15)).map(item => `[R${item.round}] ${item.text}`);
  const eliminatedRound = view.economy.player.eliminated
    ? findEliminatedRoundFromEvents(rawEvents, view.playerId)
    : null;
  return buildAgentStatePacket(view, meta, recent, content, {
    compact: options.compact,
    rejectedCitySites,
    eliminatedRound,
  });
}

function computeEndTurnWarnings(state: GameState, seatId: number, commands: readonly Command[]): string[] {
  const warnings: string[] = [];
  let turnActions = 0;
  for (let i = commands.length - 1; i >= 0; i--) {
    const cmd = commands[i]!;
    if (cmd.actorId !== seatId || cmd.action.type === 'EndTurn') break;
    turnActions++;
  }
  if (turnActions === 0) {
    warnings.push(`本回合（第 ${state.round} 轮）未提交任何非 EndTurn 动作即结束回合；若确认有意空过，可传 --force 跳过提示。`);
  }
  const idleCities = Object.values(state.cities)
    .filter(c => c.ownerId === seatId && c.queue.length === 0)
    .sort((a, b) => a.id - b.id);
  if (idleCities.length > 0) {
    warnings.push(`结束回合时仍有 ${idleCities.length} 座空闲城市未排产：${idleCities.map(c => `#${c.id}`).join('、')}（可传 --force 跳过提示）。`);
  }
  return warnings;
}

export async function getSeatState(
  dir: string,
  seatId: number,
  options: { token?: string; recentLimit?: number; compact?: boolean } = {},
): Promise<{ packet: AgentStatePacket; view: PlayerView; meta: MatchMeta }> {
  await verifySeatToken(dir, seatId, options.token);
  const [meta, save] = await Promise.all([readMetaUnlocked(dir), readStoredSave(dir)]);
  if (!meta.seats.some(s => s.seatId === seatId)) throw new Error(`Unknown seatId ${seatId}.`);
  const content = contentFor(save.state.setup);
  const view = observe(save.state, seatId, content);
  const packet = await buildSeatPacketForView(dir, view, meta, content, options);
  return { packet, view, meta };
}

export async function getSeatAsciiMap(dir: string, seatId: number, token?: string): Promise<string> {
  const { view } = await getSeatState(dir, seatId, { token });
  return renderAsciiMap(view);
}

export async function getMatchStatus(
  dir: string,
  options: { token?: string; seatId?: number; serverAdminToken?: string } = {},
): Promise<MatchStatusResult> {
  const { scope, meta } = await resolveAccessScope(dir, { ...options, allowPublicIfFinished: true });
  const summaryRaw = await readFile(path.join(dir, SUMMARY_FILE), 'utf8');
  const summary = JSON.parse(summaryRaw) as MatchSummary;
  if (scope.kind === 'admin' || scope.kind === 'public_finished' || meta.status === 'finished') {
    return { scope: 'full', meta, summary };
  }
  return {
    scope: 'seat',
    viewerSeatId: scope.seatId,
    meta: projectMetaForSeat(meta, summary, scope.seatId),
    summary: await projectSummaryForSeat(dir, summary, scope.seatId, meta.eliminatedSeatIds),
  };
}

export async function submitSeatAction(
  dir: string,
  seatId: number,
  rawAction: unknown,
  options: { expectedSeq?: number; reason?: string; token?: string; includeState?: boolean; compact?: boolean; force?: boolean; lockWaitMs?: number; maxAiStepsPerTurn?: number } = {},
): Promise<ActResult> {
  await verifySeatToken(dir, seatId, options.token);

  return withMatchLock(dir, async () => {
    const meta = await readMetaUnlocked(dir);
    const save = await readStoredSave(dir);
    const state = save.state;
    const content = contentFor(state.setup);
    const commands = [...save.log.commands];
    const aiMemory = [...(save.log.aiRejectedCitySites ?? [])];
    const seatMeta = meta.seats.find(s => s.seatId === seatId);
    if (!seatMeta) throw new Error(`Unknown seatId ${seatId}.`);
    const reasonText = (options.reason ?? '').trim() || '未填写理由';

    const reject = async (code: string, message?: string, extra?: { rejectedCitySite?: { q: number; r: number } }): Promise<ActResult> => {
      const hint = message ?? hintForCode(code);
      await appendJsonLines(path.join(dir, DECISIONS_DIR, `seat-${seatId}.jsonl`), [{
        seq: state.commandSeq,
        round: state.round,
        seatId,
        controller: seatMeta.controller,
        style: seatMeta.controller === 'agent' ? seatMeta.style : null,
        timestamp: new Date().toISOString(),
        action: rawAction,
        reason: reasonText,
        ok: false,
        errorCode: code,
        errorMessage: hint,
        events: [],
        ...(extra?.rejectedCitySite ? { rejectedCitySite: extra.rejectedCitySite } : {}),
      } satisfies DecisionLogEntry]);
      return {
        ok: false,
        code,
        reason: message ?? code,
        hint,
        expectedSeq: state.commandSeq,
        round: state.round,
        activePlayerId: state.activePlayerId,
        status: meta.status,
      };
    };

    if (seatMeta.controller !== 'agent') return reject('seat-is-ai', `座位 ${seatId} 由内置 AI 控制，外部不可提交动作。`);
    if (meta.status === 'finished' || state.outcome || meta.settlement) return reject('game-ended');
    if (meta.status === 'paused') return reject('match-paused');
    if (state.activePlayerId !== seatId) return reject('wrong-seat', `当前轮到座位 ${state.activePlayerId}，不是座位 ${seatId}。`);

    const suppliedSeq = options.expectedSeq ?? state.commandSeq;
    if (!Number.isSafeInteger(suppliedSeq) || suppliedSeq < 0) return reject('invalid-command', 'expectedSeq 必须是非负整数。');
    if (suppliedSeq < state.commandSeq) return reject('stale-command', `expectedSeq=${suppliedSeq} 过期，当前为 ${state.commandSeq}。`);
    if (suppliedSeq > state.commandSeq) return reject('future-command', `expectedSeq=${suppliedSeq} 超前，当前为 ${state.commandSeq}。`);

    // Reuse the exact network contract validator (parseAuditAction + canonicalSerialize strict-field check)
    const validated = validateCommandRequest({ expectedSeq: suppliedSeq, action: rawAction }, content);
    if (!validated) return reject('invalid-command', diagnoseSchemaFailure(rawAction));

    const command: Command = { actorId: seatId, expectedSeq: validated.expectedSeq, action: validated.action };
    const before = state;
    if (violatesArenaFogPrecheck(before, seatId, command.action, content)) {
      return reject('invalid-command');
    }
    const warnings = command.action.type === 'EndTurn' && !options.force
      ? computeEndTurnWarnings(before, seatId, commands)
      : [];
    const stepResult = step(before, command, content);
    if (!stepResult.ok) {
      if (stepResult.reason === 'invalid-command') {
        const diagnosed = diagnoseExpansionRejection(before, seatId, command.action, content);
        if (diagnosed) return reject(diagnosed.code, diagnosed.detail);
      }
      let rejectedCitySite: { q: number; r: number } | undefined;
      if (stepResult.reason === 'invalid-city-site' && command.action.type === 'FoundCity') {
        const unit = before.units[command.action.unitId];
        if (unit && unit.ownerId === seatId && isMapUnit(unit)) {
          rejectedCitySite = { ...unit.position };
        }
      }
      return reject(stepResult.reason, undefined, rejectedCitySite ? { rejectedCitySite } : undefined);
    }

    let nextState = stepResult.state;
    commands.push(command);
    const formattableEvents = stepResult.events.filter(e => formatEventLine(e.payload) !== null);
    const actorProjected = formattableEvents.length
      ? projectEvents(before, nextState, formattableEvents, seatId, content)
      : [];
    const visibleToActor = actorProjected
      .map(e => formatEventLine(e.payload))
      .filter((line): line is string => Boolean(line));

    const logs = createPendingLogs();
    pushDecision(logs, seatId, {
      seq: before.commandSeq,
      round: before.round,
      seatId,
      controller: 'agent',
      style: seatMeta.style,
      timestamp: new Date().toISOString(),
      action: command.action,
      reason: reasonText,
      ok: true,
      errorCode: null,
      errorMessage: null,
      events: visibleToActor,
    });

    pushProjectedSeatEvents(logs, meta, before, nextState, formattableEvents, content, { seatId, projected: actorProjected });
    logs.milestones.push(...extractMilestones(before.round, stepResult.events));

    const roundEnded = stepResult.events.some(e => e.payload.type === 'RoundEnded');
    if (roundEnded) {
      logs.timeline.push(buildTimelineSnapshot(nextState, content, nextState.outcome ? 'final' : 'round_end'));
    }

    if (nextState.outcome) {
      meta.status = 'finished';
      if (!roundEnded) logs.timeline.push(buildTimelineSnapshot(nextState, content, 'final'));
    } else if (nextState.round > meta.roundCap) {
      meta.settlement = computeScoreSettlement(
        nextState,
        content,
        'round_cap',
        meta.roundCap,
        `达到对战台设定回合上限（第 ${meta.roundCap} 轮），按核心计分规则提前结算。`,
      );
      meta.status = 'finished';
      pushPublicArenaMilestone(logs, meta, {
        round: meta.roundCap,
        seq: nextState.commandSeq,
        type: 'ArenaRoundCapSettled',
        actorId: null,
        summary: `达到回合上限第 ${meta.roundCap} 轮结算，胜者：文明 ${meta.settlement.winners.join(',')}`,
      });
      logs.timeline.push(buildTimelineSnapshot(nextState, content, 'final'));
    }

    let aiStepsRun = 0;
    if (meta.status === 'running' && !nextState.outcome && !meta.settlement) {
      const aiAdvance = advanceAiTurns(meta, nextState, content, commands, aiMemory, logs, options.maxAiStepsPerTurn);
      nextState = aiAdvance.state;
      aiStepsRun = aiAdvance.stepsRun;
    }

    // Persist authoritative save + meta BEFORE flushing logs, then rebuild summary, then signal waiters.
    await persistCoreState(dir, meta, nextState, content, commands, aiMemory);
    await flushPendingLogs(dir, logs);
    if (roundEnded || meta.status === 'finished' || aiStepsRun > 0) {
      await rebuildSummary(dir, nextState, meta, content);
    }
    await emitTurnSignal(dir, meta);

    let statePacket: AgentStatePacket | undefined;
    if (options.includeState) {
      const view = observe(nextState, seatId, content);
      statePacket = await buildSeatPacketForView(dir, view, meta, content, { compact: options.compact });
    }

    return {
      ok: true,
      seq: nextState.commandSeq,
      round: nextState.round,
      activePlayerId: nextState.activePlayerId,
      status: meta.status,
      events: visibleToActor,
      aiStepsRun,
      ...(warnings.length ? { warnings } : {}),
      ...(statePacket ? { state: statePacket } : {}),
    };
  }, { waitMs: options.lockWaitMs });
}

/**
 * Normalize a JSON array of either `{ action, reason?, expectedSeq? }` envelopes
 * or plain action objects `{ type: '...' }` into `BatchActItemInput[]`.
 */
export function normalizeBatchItems(raw: unknown): BatchActItemInput[] {
  if (!Array.isArray(raw)) {
    throw new ArenaError('invalid-batch', '批量动作必须是 JSON 数组，例如 [{"action":{"type":"SetResearch","techId":"domestication"},"reason":"..."}] 或 [{"type":"EndTurn"}]。', 400);
  }
  return raw.map((entry, idx) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ArenaError('invalid-batch', `批量动作第 ${idx} 项必须是 JSON 对象。`, 400);
    }
    const obj = entry as Record<string, unknown>;
    if ('action' in obj) {
      let expectedSeq: number | undefined;
      if (obj.expectedSeq !== undefined) {
        if (typeof obj.expectedSeq !== 'number' || !Number.isSafeInteger(obj.expectedSeq) || obj.expectedSeq < 0) {
          throw new ArenaError('invalid-batch', `批量动作第 ${idx} 项的 expectedSeq 必须是非负整数。`, 400);
        }
        expectedSeq = obj.expectedSeq;
      }
      const reason = typeof obj.reason === 'string' ? obj.reason : undefined;
      return { action: obj.action, ...(reason !== undefined ? { reason } : {}), ...(expectedSeq !== undefined ? { expectedSeq } : {}) };
    }
    return { action: entry };
  });
}

/**
 * Submit an ordered batch of actions under a single match lock, validating `expectedSeq`
 * sequentially for every action. Stops on the first failure (committing already-accepted prefix
 * atomically before flushing logs, mirroring sequential single-action submission).
 */
export async function submitSeatActionBatch(
  dir: string,
  seatId: number,
  items: readonly BatchActItemInput[],
  options: {
    expectedSeq?: number;
    defaultReason?: string;
    token?: string;
    includeState?: boolean;
    compact?: boolean;
    force?: boolean;
    lockWaitMs?: number;
    maxAiStepsPerTurn?: number;
  } = {},
): Promise<BatchActResult> {
  await verifySeatToken(dir, seatId, options.token);
  if (!Array.isArray(items) || items.length === 0) {
    throw new ArenaError('invalid-batch', '批量提交需要至少 1 条动作（JSON 数组）。', 400);
  }
  if (items.length > MAX_BATCH_ACTIONS) {
    throw new ArenaError('invalid-batch', `单次批量提交最多支持 ${MAX_BATCH_ACTIONS} 条动作，实际收到 ${items.length} 条。`, 400);
  }

  return withMatchLock(dir, async () => {
    const meta = await readMetaUnlocked(dir);
    const save = await readStoredSave(dir);
    let currentState = save.state;
    const content = contentFor(currentState.setup);
    const commands = [...save.log.commands];
    const aiMemory = [...(save.log.aiRejectedCitySites ?? [])];
    const seatMeta = meta.seats.find(s => s.seatId === seatId);
    if (!seatMeta) throw new Error(`Unknown seatId ${seatId}.`);

    const logs = createPendingLogs();
    const results: BatchActItemResult[] = [];
    const warnings: string[] = [];
    let accepted = 0;
    let failedIndex: number | null = null;
    let anyRoundEnded = false;

    const recordReject = (
      index: number,
      rawAction: unknown,
      reasonText: string,
      expectedSeq: number,
      code: string,
      message?: string,
      extra?: { rejectedCitySite?: { q: number; r: number } },
    ): void => {
      const hint = message ?? hintForCode(code);
      const actionType = typeof rawAction === 'object' && rawAction !== null && 'type' in rawAction && typeof (rawAction as { type: unknown }).type === 'string'
        ? (rawAction as { type: string }).type
        : null;
      pushDecision(logs, seatId, {
        seq: currentState.commandSeq,
        round: currentState.round,
        seatId,
        controller: seatMeta.controller,
        style: seatMeta.controller === 'agent' ? seatMeta.style : null,
        timestamp: new Date().toISOString(),
        action: rawAction,
        reason: reasonText,
        ok: false,
        errorCode: code,
        errorMessage: hint,
        events: [],
        ...(extra?.rejectedCitySite ? { rejectedCitySite: extra.rejectedCitySite } : {}),
      });
      results.push({
        index,
        ok: false,
        seq: currentState.commandSeq,
        expectedSeq,
        actionType,
        code,
        reason: message ?? code,
        hint,
        events: [],
      });
      failedIndex = index;
    };

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const rawAction = item.action;
      const reasonText = (item.reason ?? options.defaultReason ?? '').trim() || '批量提交未填写理由';
      const suppliedSeq = item.expectedSeq !== undefined
        ? item.expectedSeq
        : options.expectedSeq !== undefined
          ? options.expectedSeq + accepted
          : currentState.commandSeq;

      if (seatMeta.controller !== 'agent') {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'seat-is-ai', `座位 ${seatId} 由内置 AI 控制，外部不可提交动作。`);
        break;
      }
      if (meta.status === 'finished' || currentState.outcome || meta.settlement) {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'game-ended');
        break;
      }
      if (meta.status === 'paused') {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'match-paused');
        break;
      }
      if (currentState.activePlayerId !== seatId) {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'wrong-seat', `当前轮到座位 ${currentState.activePlayerId}，不是座位 ${seatId}。`);
        break;
      }
      if (!Number.isSafeInteger(suppliedSeq) || suppliedSeq < 0) {
        recordReject(i, rawAction, reasonText, -1, 'invalid-command', 'expectedSeq 必须是非负整数。');
        break;
      }
      if (suppliedSeq < currentState.commandSeq) {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'stale-command', `expectedSeq=${suppliedSeq} 过期，当前为 ${currentState.commandSeq}。`);
        break;
      }
      if (suppliedSeq > currentState.commandSeq) {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'future-command', `expectedSeq=${suppliedSeq} 超前，当前为 ${currentState.commandSeq}。`);
        break;
      }

      const validated = validateCommandRequest({ expectedSeq: suppliedSeq, action: rawAction }, content);
      if (!validated) {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'invalid-command', diagnoseSchemaFailure(rawAction));
        break;
      }

      const command: Command = { actorId: seatId, expectedSeq: validated.expectedSeq, action: validated.action };
      const before = currentState;
      if (violatesArenaFogPrecheck(before, seatId, command.action, content)) {
        recordReject(i, rawAction, reasonText, suppliedSeq, 'invalid-command');
        break;
      }
      const itemWarnings = command.action.type === 'EndTurn' && !options.force
        ? computeEndTurnWarnings(before, seatId, commands)
        : [];
      const stepResult = step(before, command, content);
      if (!stepResult.ok) {
        if (stepResult.reason === 'invalid-command') {
          const diagnosed = diagnoseExpansionRejection(before, seatId, command.action, content);
          if (diagnosed) {
            recordReject(i, rawAction, reasonText, suppliedSeq, diagnosed.code, diagnosed.detail);
            break;
          }
        }
        let rejectedCitySite: { q: number; r: number } | undefined;
        if (stepResult.reason === 'invalid-city-site' && command.action.type === 'FoundCity') {
          const unit = before.units[command.action.unitId];
          if (unit && unit.ownerId === seatId && isMapUnit(unit)) {
            rejectedCitySite = { ...unit.position };
          }
        }
        recordReject(i, rawAction, reasonText, suppliedSeq, stepResult.reason, undefined, rejectedCitySite ? { rejectedCitySite } : undefined);
        break;
      }
      if (itemWarnings.length) warnings.push(...itemWarnings);

      currentState = stepResult.state;
      commands.push(command);
      accepted++;

      const formattableEvents = stepResult.events.filter(e => formatEventLine(e.payload) !== null);
      const actorProjected = formattableEvents.length
        ? projectEvents(before, currentState, formattableEvents, seatId, content)
        : [];
      const visibleToActor = actorProjected
        .map(e => formatEventLine(e.payload))
        .filter((line): line is string => Boolean(line));

      pushDecision(logs, seatId, {
        seq: before.commandSeq,
        round: before.round,
        seatId,
        controller: 'agent',
        style: seatMeta.style,
        timestamp: new Date().toISOString(),
        action: command.action,
        reason: reasonText,
        ok: true,
        errorCode: null,
        errorMessage: null,
        events: visibleToActor,
      });

      pushProjectedSeatEvents(logs, meta, before, currentState, formattableEvents, content, { seatId, projected: actorProjected });
      logs.milestones.push(...extractMilestones(before.round, stepResult.events));

      const roundEnded = stepResult.events.some(e => e.payload.type === 'RoundEnded');
      if (roundEnded) {
        anyRoundEnded = true;
        logs.timeline.push(buildTimelineSnapshot(currentState, content, currentState.outcome ? 'final' : 'round_end'));
      }

      if (currentState.outcome) {
        meta.status = 'finished';
        if (!roundEnded) logs.timeline.push(buildTimelineSnapshot(currentState, content, 'final'));
      } else if (currentState.round > meta.roundCap) {
        meta.settlement = computeScoreSettlement(
          currentState,
          content,
          'round_cap',
          meta.roundCap,
          `达到对战台设定回合上限（第 ${meta.roundCap} 轮），按核心计分规则提前结算。`,
        );
        meta.status = 'finished';
        pushPublicArenaMilestone(logs, meta, {
          round: meta.roundCap,
          seq: currentState.commandSeq,
          type: 'ArenaRoundCapSettled',
          actorId: null,
          summary: `达到回合上限第 ${meta.roundCap} 轮结算，胜者：文明 ${meta.settlement.winners.join(',')}`,
        });
        logs.timeline.push(buildTimelineSnapshot(currentState, content, 'final'));
      }

      results.push({
        index: i,
        ok: true,
        seq: currentState.commandSeq,
        expectedSeq: suppliedSeq,
        actionType: command.action.type,
        events: visibleToActor,
      });
    }

    let aiStepsRun = 0;
    if (accepted > 0) {
      if (meta.status === 'running' && !currentState.outcome && !meta.settlement) {
        const aiAdvance = advanceAiTurns(meta, currentState, content, commands, aiMemory, logs, options.maxAiStepsPerTurn);
        currentState = aiAdvance.state;
        aiStepsRun = aiAdvance.stepsRun;
      }
      await persistCoreState(dir, meta, currentState, content, commands, aiMemory);
      await flushPendingLogs(dir, logs);
      if (anyRoundEnded || meta.status === 'finished' || aiStepsRun > 0) {
        await rebuildSummary(dir, currentState, meta, content);
      }
      await emitTurnSignal(dir, meta);
    } else {
      await flushPendingLogs(dir, logs);
    }

    let statePacket: AgentStatePacket | undefined;
    if (options.includeState) {
      const view = observe(currentState, seatId, content);
      statePacket = await buildSeatPacketForView(dir, view, meta, content, { compact: options.compact });
    }

    const skipped = failedIndex === null ? 0 : items.length - failedIndex - 1;
    return {
      ok: failedIndex === null,
      partial: failedIndex !== null && accepted > 0,
      submitted: items.length,
      accepted,
      failedIndex,
      skipped,
      seq: currentState.commandSeq,
      round: currentState.round,
      activePlayerId: currentState.activePlayerId,
      status: meta.status,
      aiStepsRun,
      ...(warnings.length ? { warnings } : {}),
      results,
      ...(statePacket ? { state: statePacket } : {}),
    };
  }, { waitMs: options.lockWaitMs });
}

export async function pauseMatch(
  dir: string,
  reason = '主持人暂停对局',
  options: { token?: string; serverAdminToken?: string; lockWaitMs?: number } = {},
): Promise<MatchMeta> {
  await requireAdminToken(dir, options);
  return withMatchLock(dir, async () => {
    const meta = await readMetaUnlocked(dir);
    if (meta.status === 'finished') return meta;
    meta.status = 'paused';
    meta.pausedAt = new Date().toISOString();
    meta.pauseReason = reason;
    meta.updatedAt = meta.pausedAt;
    await atomicWrite(path.join(dir, META_FILE), JSON.stringify(meta, null, 2));
    await emitTurnSignal(dir, meta);
    return meta;
  }, { waitMs: options.lockWaitMs });
}

/**
 * Resume a paused match (or verify & continue from disk after process restart).
 * Runs full deterministic `deserializeSave()` replay verification before resuming!
 */
export async function resumeMatch(
  dir: string,
  options: { extendRoundCap?: number; token?: string; serverAdminToken?: string; lockWaitMs?: number; maxAiStepsPerTurn?: number } = {},
): Promise<{ meta: MatchMeta; verifiedCommands: number }> {
  await requireAdminToken(dir, options);
  return withMatchLock(dir, async () => {
    const meta = await readMetaUnlocked(dir);
    const rawSave = await readFile(path.join(dir, SAVE_FILE), 'utf8');
    // Authoritative full replay check via core save deserializer
    const verified = deserializeSave(rawSave);
    const content = contentFor(verified.state.setup);
    const commands = [...verified.log.commands];
    const aiMemory = [...(verified.log.aiRejectedCitySites ?? [])];
    const logs = createPendingLogs();

    if (options.extendRoundCap !== undefined) {
      if (!Number.isSafeInteger(options.extendRoundCap) || options.extendRoundCap < verified.state.round || options.extendRoundCap > meta.roundLimit) {
        throw new Error(`extendRoundCap must be an integer in ${verified.state.round}..${meta.roundLimit}.`);
      }
      if (verified.state.outcome) throw new Error('Cannot extend a match that already reached a core game outcome.');
      const previousCap = meta.roundCap;
      const wasRoundCapSettled = meta.settlement?.endedBy === 'round_cap';
      meta.roundCap = options.extendRoundCap;
      if (wasRoundCapSettled) {
        meta.settlement = null;
        pushPublicArenaMilestone(logs, meta, {
          round: verified.state.round,
          seq: verified.state.commandSeq,
          type: 'ArenaRoundCapExtended',
          actorId: null,
          summary: `回合上限从第 ${previousCap} 轮延长至第 ${options.extendRoundCap} 轮，续打对局`,
        });
      }
    }

    if (!verified.state.outcome && !meta.settlement) {
      meta.status = 'running';
      meta.pausedAt = null;
      meta.pauseReason = null;
    }
    let state = verified.state;
    if (meta.status === 'running') {
      const aiAdvance = advanceAiTurns(meta, state, content, commands, aiMemory, logs, options.maxAiStepsPerTurn);
      state = aiAdvance.state;
    }
    await persistCoreState(dir, meta, state, content, commands, aiMemory);
    await flushPendingLogs(dir, logs);
    await rebuildSummary(dir, state, meta, content);
    await emitTurnSignal(dir, meta);
    return { meta, verifiedCommands: commands.length };
  }, { waitMs: options.lockWaitMs });
}

export async function settleMatch(
  dir: string,
  reason = '主持人手动提前结算',
  options: { token?: string; serverAdminToken?: string; lockWaitMs?: number } = {},
): Promise<{ meta: MatchMeta; summary: MatchSummary }> {
  await requireAdminToken(dir, options);
  return withMatchLock(dir, async () => {
    const meta = await readMetaUnlocked(dir);
    const save = await readStoredSave(dir);
    const content = contentFor(save.state.setup);
    if (meta.status === 'finished' && (save.state.outcome || meta.settlement)) {
      const summary = await rebuildSummary(dir, save.state, meta, content);
      return { meta, summary };
    }
    meta.settlement = computeScoreSettlement(save.state, content, 'manual_settle', save.state.round, reason);
    meta.status = 'finished';
    meta.pausedAt = null;
    meta.pauseReason = null;
    const logs = createPendingLogs();
    pushPublicArenaMilestone(logs, meta, {
      round: save.state.round,
      seq: save.state.commandSeq,
      type: 'ArenaManualSettled',
      actorId: null,
      summary: `提前结算（第 ${save.state.round} 轮，${reason}），胜者：文明 ${meta.settlement.winners.join(',')}`,
    });
    logs.timeline.push(buildTimelineSnapshot(save.state, content, 'final'));
    await persistCoreState(dir, meta, save.state, content, save.log.commands, save.log.aiRejectedCitySites ?? []);
    await flushPendingLogs(dir, logs);
    const summary = await rebuildSummary(dir, save.state, meta, content);
    await emitTurnSignal(dir, meta);
    return { meta, summary };
  }, { waitMs: options.lockWaitMs });
}

export async function verifyMatchReplay(dir: string): Promise<{
  ok: true;
  matchId: string;
  commandSeq: number;
  round: number;
  outcome: GameState['outcome'];
  settlement: ArenaSettlement | null;
  saveSha256: string;
}> {
  const [meta, raw] = await Promise.all([readMetaUnlocked(dir), readFile(path.join(dir, SAVE_FILE), 'utf8')]);
  const verified = deserializeSave(raw);
  return {
    ok: true,
    matchId: meta.matchId,
    commandSeq: verified.state.commandSeq,
    round: verified.state.round,
    outcome: verified.state.outcome,
    settlement: meta.settlement,
    saveSha256: sha256(raw),
  };
}

export async function generateMatchSummary(
  dir: string,
  options: { token?: string; seatId?: number; serverAdminToken?: string; lockWaitMs?: number } = {},
): Promise<MatchSummaryResult> {
  const { scope } = await resolveAccessScope(dir, { ...options, allowPublicIfFinished: true });
  const summary = await withMatchLock(dir, async () => {
    const [meta, save] = await Promise.all([readMetaUnlocked(dir), readStoredSave(dir)]);
    const content = contentFor(save.state.setup);
    return rebuildSummary(dir, save.state, meta, content);
  }, { waitMs: options.lockWaitMs });

  if (scope.kind === 'admin' || scope.kind === 'public_finished' || summary.status === 'finished') {
    return { ...summary, scope: 'full' };
  }
  return projectSummaryForSeat(dir, summary, scope.seatId);
}

/**
 * Wait until it is `seatId`'s turn, the seat is eliminated, the match finishes/pauses, or `timeoutMs` elapses.
 * Combines in-process change notifications with OS-level `fs.watch` (zero busy polling) and re-checks before timing out.
 */
export async function waitForTurn(
  dir: string,
  seatId: number,
  options: { timeoutMs?: number; token?: string; includeState?: boolean; compact?: boolean; signal?: AbortSignal } = {},
): Promise<WaitResult> {
  await verifySeatToken(dir, seatId, options.token);
  const timeoutMs = Math.max(0, options.timeoutMs ?? 120_000);
  const started = Date.now();

  const checkNow = async (): Promise<WaitResult | null> => {
    let meta: MatchMeta;
    try {
      meta = await readMetaUnlocked(dir);
    } catch {
      return null;
    }
    if (!meta.seats.some(s => s.seatId === seatId)) throw new Error(`Unknown seatId ${seatId}.`);
    let event: WaitResult['event'] | null = null;
    if (meta.status === 'finished') event = 'finished';
    else if (meta.eliminatedSeatIds?.includes(seatId)) event = 'eliminated';
    else if (meta.status === 'running' && meta.activePlayerId === seatId) event = 'your_turn';
    if (!event) return null;
    const result: WaitResult = {
      ok: true,
      event,
      seatId,
      round: meta.round,
      commandSeq: meta.commandSeq,
      activePlayerId: meta.activePlayerId,
      status: meta.status,
      waitedMs: Date.now() - started,
    };
    if (options.includeState && event !== 'eliminated') {
      const save = await readStoredSave(dir);
      const content = contentFor(save.state.setup);
      const view = observe(save.state, seatId, content);
      result.state = await buildSeatPacketForView(dir, view, meta, content, { compact: options.compact });
    }
    return result;
  };

  const makeTimeoutResult = (meta: MatchMeta): WaitResult => ({
    ok: true,
    event: meta.status === 'paused' ? 'paused' : 'timeout',
    seatId,
    round: meta.round,
    commandSeq: meta.commandSeq,
    activePlayerId: meta.activePlayerId,
    status: meta.status,
    waitedMs: Date.now() - started,
  });

  const immediate = await checkNow();
  if (immediate || timeoutMs === 0 || options.signal?.aborted) {
    if (immediate) return immediate;
    const meta = await readMetaUnlocked(dir);
    return makeTimeoutResult(meta);
  }

  return new Promise<WaitResult>((resolve, reject) => {
    let settled = false;
    let checking = false;
    let recheck = false;

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      clearInterval(fallbackHandle);
      unsubscribe();
      watcher.close();
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finish = (result: WaitResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const probe = () => {
      if (settled) return;
      if (checking) { recheck = true; return; }
      checking = true;
      void checkNow().then(result => {
        checking = false;
        if (result) { finish(result); return; }
        if (recheck && !settled) { recheck = false; probe(); }
      }, fail);
    };

    const onAbort = () => {
      void readMetaUnlocked(dir).then(
        meta => finish(makeTimeoutResult(meta)),
        () => finish({
          ok: true,
          event: 'timeout',
          seatId,
          round: 0,
          commandSeq: 0,
          activePlayerId: -1,
          status: 'paused',
          waitedMs: Date.now() - started,
        }),
      );
    };

    const unsubscribe = subscribeMatchChange(dir, probe);
    const watcher = watch(dir, (_eventType, filename) => {
      if (!filename || filename === SIGNAL_FILE || filename === META_FILE) probe();
    });
    watcher.on('error', () => { /* rely on in-process emitter + coarse fallback timer */ });
    options.signal?.addEventListener('abort', onAbort, { once: true });

    // Coarse safety net (2s) only in case a remote FS drops inotify; zero busy spin.
    const fallbackHandle = setInterval(probe, 2_000);
    const timeoutHandle = setTimeout(() => {
      // Re-check latest state BEFORE declaring timeout/paused so a ready turn is never misreported.
      void checkNow().then(
        ready => {
          if (ready) { finish(ready); return; }
          return readMetaUnlocked(dir).then(meta => finish(makeTimeoutResult(meta)));
        },
        fail,
      );
    }, timeoutMs);

    // Re-check once after attaching listeners to close the check-then-watch race window.
    probe();
  });
}
