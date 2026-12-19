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
import { RULE_QUERIES } from '../../src/ai/query.ts';
import { eraState, isEraProgression, isGameplayVersion, LATEST_GAMEPLAY_VERSION } from '../../src/content/eras.ts';
import { contentFor } from '../../src/content/units.ts';
import type { Content } from '../../src/content/units.ts';
import { createGame } from '../../src/core/game.ts';
import { isMapUnit } from '../../src/core/model.ts';
import type { Command, EventPayload, GameEvent, GameSetup, GameState, PlayerView, Score, VisibleEvent } from '../../src/core/model.ts';
import { step } from '../../src/core/step.ts';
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
const MAX_AI_STEPS_PER_TURN = 200;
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

const REJECTION_HINTS: Record<string, string> = {
  'invalid-command': '动作 JSON 字段、类型或前置条件不合法，请直接从 state 的 legalActions 挑选合法动作。',
  'not-your-turn': '当前未轮到你的座位行动，请先调用 wait 等待轮到自己。',
  'wrong-seat': '当前未轮到你的座位行动，请先调用 wait 等待轮到自己。',
  'stale-command': 'expectedSeq 已过期，请重新执行 state 获取最新 commandSeq。',
  'future-command': 'expectedSeq 超过当前序号，请重新执行 state 获取最新 commandSeq。',
  'game-ended': '对局已结束，无法继续提交动作。',
  'unit-unavailable': '该单位不存在、不属于你或正在休养。',
  'no-action': '该单位本回合行动点已用尽。',
  unreachable: '目标坐标不在该单位当前移动范围内或被阻挡。',
  'city-unavailable': '该城市不存在或不属于你。',
  'invalid-production': '该生产项未解锁、已建成、队列超限（最多5项）或无可部署地块。',
  'contested-territory': '设施区目标地块处于争议领地或不可建造。',
  'invalid-work': '工作地块分配超过人口数或包含不可耕作地块。',
  'research-unavailable': '该科技已解锁或前置科技尚未完成。',
  'purchase-unavailable': '金币不足或尚未解锁对应精灵球科技。',
  'invalid-city-site': '此处不可建城（可能是海洋/山峰/道馆格，或迷雾中距离某座城市不足 4 格）。',
  'attack-unavailable': '目标不可见、超出射程、处于和平状态（需先宣战）或处于乘浪/护送保护状态。',
  'capture-unavailable': '目标不是相邻野生宝可梦，或缺少驯化科技/对应精灵球。',
  'capture-rival': '劲敌的宝可梦不能捕捉，请改为攻击或发起决斗。',
  'evolution-unavailable': '经验、金币、时代、地形或特训法条件未满足，或应改用进化石。',
  'diplomacy-unavailable': '外交冷却未结束、当前状态不支持该外交操作或已结盟（需先解散/背叛同盟）。',
  'invalid-team': '决斗/挑战阵容数量与要求不符（或劲敌部分成员尚在迷雾中），请重新确认可见阵容。',
  'rival-unavailable': '当前劲敌不可挑战（可能已离开或部分劲敌成员仍在迷雾中未发现）。',
  'duel-cooldown': '本回合已与劲敌决斗过一次，请下回合再战。',
  'unit-not-local': '参战宝可梦须在劲敌 2 格内（且至少 1 只相邻），或在劲敌临近的己方城市 2 格内。',
  'match-paused': '对局当前已暂停，等待主持人执行 resume 后继续。',
  busy: '对局目录正被其他进程占用，请稍后重试。',
  unauthorized: '认证令牌缺失或无效，请检查 --token 或 Authorization Bearer 头。',
};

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

async function withMatchLock<T>(dir: string, fn: () => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
  const lockPath = path.join(dir, LOCK_FILE);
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
      try {
        const info = await stat(lockPath);
        const raw = await readFile(lockPath, 'utf8').catch(() => '');
        const ageMs = Date.now() - info.mtimeMs;
        let stale = false;
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw) as { pid?: number; hostname?: string };
            const sameHost = !parsed.hostname || parsed.hostname === host;
            if (sameHost && typeof parsed.pid === 'number') {
              // On this host, never steal a lock while its holder PID is still alive.
              stale = !isPidAlive(parsed.pid);
            } else {
              stale = ageMs > LOCK_STALE_MS;
            }
          } catch {
            stale = ageMs > LOCK_STALE_MS;
          }
        } else {
          stale = ageMs > LOCK_EMPTY_STALE_MS;
        }
        if (stale) {
          await rm(lockPath, { force: true });
          continue;
        }
      } catch {
        /* lock vanished concurrently */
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
    case 'SanctuaryEstablished': return `圣所建立：文明 ${payload.playerId} 控制圣所「${payload.siteId}」`;
    case 'GuardianChallenged': return `圣所守卫战：文明 ${payload.playerId} 挑战「${payload.siteId}」${payload.victory ? '胜利并取得石板' : '败退'}`;
    case 'GymChallenged': return `巡回道馆：文明 ${payload.playerId} 挑战道馆 #${payload.gymId} ${payload.victory ? `获胜（${payload.badges} 徽章）` : '落败'}`;
    case 'EliteFourChallenged': return `四天王挑战：文明 ${payload.playerId} ${payload.victory ? '通关四天王' : `止步第 ${payload.reached} 关`}`;
    case 'ChampionshipResolved': return `联盟大会第 ${payload.season.season} 届结束：冠军 ${payload.season.championPlayerId === null ? 'NPC' : `文明 ${payload.season.championPlayerId}`}`;
    case 'VictoryWatchAlarm': return `胜利预警：文明 ${payload.playerId} 的「${payload.route}」路线已达 ${payload.percent}%`;
    case 'CivilizationEliminated': return `文明淘汰：文明 ${payload.eliminatedPlayerId} 联盟总部失守出局`;
    case 'GameEnded': return `对局结束：${payload.outcome.kind}（胜者：文明 ${payload.outcome.winners.join(',')}）`;
    default: return null;
  }
}

const IMPORTANT_MILESTONE_TYPES = new Set([
  'CityFounded', 'DiplomacyChanged', 'FaithFounded', 'CityConverted',
  'AllianceChanged', 'SanctuaryEstablished', 'GuardianChallenged',
  'GymChallenged', 'EliteFourChallenged', 'ChampionshipResolved',
  'VictoryWatchAlarm', 'CivilizationEliminated', 'GameEnded',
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
): void {
  if (!events.length) return;
  for (const seat of meta.seats) {
    if (seat.controller !== 'agent') continue;
    const projected = projectEvents(before, after, events, seat.seatId, content);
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
    setup: JSON.parse(JSON.stringify(state.setup)) as GameSetup,
    commands: JSON.parse(JSON.stringify(commands)) as Command[],
    aiRejectedCitySites: JSON.parse(JSON.stringify(aiMemory)) as RejectedCitySite[],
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
  options: { token?: string; seatId?: number; serverAdminToken?: string; allowPublicIfFinished?: boolean } = {},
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
    '对局进行中查看 status/summary 必须提供有效令牌（管理员令牌查看全量，座位令牌仅看本座位迷雾投影）；对局结束后将公开全量摘要。',
    401,
  );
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
): { state: GameState; stepsRun: number } {
  let current = state;
  let stepsRun = 0;
  let turnSteps = 0;
  let lastTurnActor = -1;
  const query = { ...RULE_QUERIES, content };
  const onlyAiAlive = Object.values(current.players).every(p => p.eliminated || p.controller === 'ai');
  const burstCap = onlyAiAlive ? MAX_AI_ONLY_BURST_STEPS : MAX_AI_BURST_STEPS;

  while (
    meta.status === 'running'
    && !current.outcome
    && !meta.settlement
    && current.players[current.activePlayerId]?.controller === 'ai'
    && stepsRun < burstCap
  ) {
    const aiId = current.activePlayerId;
    if (aiId !== lastTurnActor) {
      lastTurnActor = aiId;
      turnSteps = 0;
    }
    const personality = current.players[aiId].personality;
    const view = observe(current, aiId, content);
    const planned: Command = turnSteps >= MAX_AI_STEPS_PER_TURN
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
    pushDecision(logs, aiId, {
      seq: before.commandSeq,
      round: before.round,
      seatId: aiId,
      controller: 'ai',
      style: null,
      timestamp: new Date().toISOString(),
      action: appliedCmd.action,
      reason: summarizeAiAction(personality, appliedCmd.action),
      ok: true,
      errorCode: null,
      errorMessage: null,
      events: eventLines,
    });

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
  options: { force?: boolean; lockWaitMs?: number } = {},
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
    const aiAdvance = advanceAiTurns(meta, state, content, commands, aiMemory, logs);
    state = aiAdvance.state;
    await persistCoreState(dir, meta, state, content, commands, aiMemory);
    await flushPendingLogs(dir, logs);
    const summary = await rebuildSummary(dir, state, meta, content);
    await emitTurnSignal(dir, meta);
    return { meta, tokens, summary };
  }, { waitMs: options.lockWaitMs });
}

export async function getSeatState(
  dir: string,
  seatId: number,
  options: { token?: string; recentLimit?: number } = {},
): Promise<{ packet: AgentStatePacket; view: PlayerView; meta: MatchMeta }> {
  await verifySeatToken(dir, seatId, options.token);
  const [meta, save] = await Promise.all([readMetaUnlocked(dir), readStoredSave(dir)]);
  if (!meta.seats.some(s => s.seatId === seatId)) throw new Error(`Unknown seatId ${seatId}.`);
  const content = contentFor(save.state.setup);
  const view = observe(save.state, seatId, content);
  const rawEvents = await readJsonLines<StoredSeatEvent>(path.join(dir, EVENTS_DIR, `seat-${seatId}.jsonl`));
  const recent = rawEvents.slice(-(options.recentLimit ?? 15)).map(item => `[R${item.round}] ${item.text}`);
  const packet = buildAgentStatePacket(view, meta, recent, content);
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
  options: { expectedSeq?: number; reason?: string; token?: string; includeState?: boolean; lockWaitMs?: number } = {},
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

    const reject = async (code: string, message?: string): Promise<ActResult> => {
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
    if (!validated) return reject('invalid-command', '动作 JSON 格式非法或包含多余字段，请核对 legalActions 模板。');

    const command: Command = { actorId: seatId, expectedSeq: validated.expectedSeq, action: validated.action };
    const before = state;
    const stepResult = step(before, command, content);
    if (!stepResult.ok) return reject(stepResult.reason);

    let nextState = stepResult.state;
    commands.push(command);
    const visibleToActor = projectEvents(before, nextState, stepResult.events, seatId, content)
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

    pushProjectedSeatEvents(logs, meta, before, nextState, stepResult.events, content);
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
      const aiAdvance = advanceAiTurns(meta, nextState, content, commands, aiMemory, logs);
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
      const rawEvents = await readJsonLines<StoredSeatEvent>(path.join(dir, EVENTS_DIR, `seat-${seatId}.jsonl`));
      statePacket = buildAgentStatePacket(view, meta, rawEvents.slice(-15).map(item => `[R${item.round}] ${item.text}`), content);
    }

    return {
      ok: true,
      seq: nextState.commandSeq,
      round: nextState.round,
      activePlayerId: nextState.activePlayerId,
      status: meta.status,
      events: visibleToActor,
      aiStepsRun,
      ...(statePacket ? { state: statePacket } : {}),
    };
  }, { waitMs: options.lockWaitMs });
}

export async function pauseMatch(dir: string, reason = '主持人暂停对局', options: { lockWaitMs?: number } = {}): Promise<MatchMeta> {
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
  options: { extendRoundCap?: number; lockWaitMs?: number } = {},
): Promise<{ meta: MatchMeta; verifiedCommands: number }> {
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
      const aiAdvance = advanceAiTurns(meta, state, content, commands, aiMemory, logs);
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
  options: { lockWaitMs?: number } = {},
): Promise<{ meta: MatchMeta; summary: MatchSummary }> {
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
  options: { timeoutMs?: number; token?: string; includeState?: boolean; signal?: AbortSignal } = {},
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
    else if (meta.status === 'paused') event = 'paused';
    else if (meta.eliminatedSeatIds?.includes(seatId)) event = 'eliminated';
    else if (meta.activePlayerId === seatId) event = 'your_turn';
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
      const { packet } = await getSeatState(dir, seatId, { token: options.token });
      result.state = packet;
    }
    return result;
  };

  const immediate = await checkNow();
  if (immediate || timeoutMs === 0 || options.signal?.aborted) {
    if (immediate) return immediate;
    const meta = await readMetaUnlocked(dir);
    return {
      ok: true,
      event: 'timeout',
      seatId,
      round: meta.round,
      commandSeq: meta.commandSeq,
      activePlayerId: meta.activePlayerId,
      status: meta.status,
      waitedMs: Date.now() - started,
    };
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
        meta => finish({
          ok: true,
          event: 'timeout',
          seatId,
          round: meta.round,
          commandSeq: meta.commandSeq,
          activePlayerId: meta.activePlayerId,
          status: meta.status,
          waitedMs: Date.now() - started,
        }),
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
      // Re-check latest state BEFORE declaring timeout so a ready turn is never misreported as timeout.
      void checkNow().then(
        ready => {
          if (ready) { finish(ready); return; }
          return readMetaUnlocked(dir).then(meta => {
            finish({
              ok: true,
              event: 'timeout',
              seatId,
              round: meta.round,
              commandSeq: meta.commandSeq,
              activePlayerId: meta.activePlayerId,
              status: meta.status,
              waitedMs: Date.now() - started,
            });
          });
        },
        fail,
      );
    }, timeoutMs);

    // Re-check once after attaching listeners to close the check-then-watch race window.
    probe();
  });
}
