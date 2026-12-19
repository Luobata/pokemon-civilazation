import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { watch } from 'node:fs';
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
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
  MatchSummary,
  MilestoneEntry,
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
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 15_000;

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
  'match-paused': '对局当前已暂停，等待主持人执行 resume 后继续。',
};

export function hintForCode(code: string): string {
  return REJECTION_HINTS[code] ?? `命令被规则引擎拒绝（${code}），请重新获取 state 并从 legalActions 中选择合法动作。`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function randomToken(): string {
  return randomBytes(32).toString('hex');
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

async function withMatchLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = path.join(dir, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let attempt = 0;

  while (!handle) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        const raw = await readFile(lockPath, 'utf8').catch(() => '');
        let stale = Date.now() - info.mtimeMs > LOCK_STALE_MS;
        if (!stale && raw) {
          try {
            const parsed = JSON.parse(raw) as { pid?: number };
            if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) stale = true;
          } catch {
            /* ignore malformed lock while another process writes it */
          }
        }
        if (stale) {
          await rm(lockPath, { force: true });
          continue;
        }
      } catch {
        /* lock vanished concurrently */
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for match lock at ${lockPath}.`, { cause: error });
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

function extractMilestones(round: number, events: readonly GameEvent[]): MilestoneEntry[] {
  const IMPORTANT = new Set([
    'CityFounded', 'DiplomacyChanged', 'FaithFounded', 'CityConverted',
    'AllianceChanged', 'SanctuaryEstablished', 'GuardianChallenged',
    'GymChallenged', 'EliteFourChallenged', 'ChampionshipResolved',
    'VictoryWatchAlarm', 'CivilizationEliminated', 'GameEnded',
  ]);
  const out: MilestoneEntry[] = [];
  for (const ev of events) {
    const p = ev.payload;
    const isImportantBattle = p.type === 'BattleResolved' && (p.capturedCity || p.knockedDownUnitIds.length > 0);
    if (!IMPORTANT.has(p.type) && !isImportantBattle) continue;
    const summary = formatEventLine(p);
    if (!summary) continue;
    const actorId = 'playerId' in p && typeof p.playerId === 'number' ? p.playerId : null;
    out.push({ round, seq: ev.seq, type: p.type, actorId, summary });
  }
  return out;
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

export async function readTokens(dir: string): Promise<SeatTokensFile> {
  return JSON.parse(await readFile(path.join(dir, TOKENS_FILE), 'utf8')) as SeatTokensFile;
}

export async function verifySeatToken(dir: string, seatId: number, suppliedToken: string | undefined): Promise<void> {
  if (!suppliedToken) return;
  const tokens = await readTokens(dir);
  const expected = tokens.seats[seatId];
  if (!expected || !sameToken(expected, suppliedToken)) {
    throw new Error(`Invalid seat token for seat ${seatId}.`);
  }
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
  meta.updatedAt = new Date().toISOString();
  await atomicWrite(path.join(dir, SAVE_FILE), saveText);
  await atomicWrite(path.join(dir, META_FILE), JSON.stringify(meta, null, 2));
  await atomicWrite(
    path.join(dir, SIGNAL_FILE),
    JSON.stringify({
      seq: meta.commandSeq,
      round: meta.round,
      activePlayerId: meta.activePlayerId,
      status: meta.status,
      updatedAt: meta.updatedAt,
    }),
  );
}

async function appendProjectedSeatEvents(
  dir: string,
  meta: MatchMeta,
  before: GameState,
  after: GameState,
  events: readonly GameEvent[],
  content: Content,
): Promise<void> {
  if (!events.length) return;
  for (const seat of meta.seats) {
    if (seat.controller !== 'agent') continue;
    const projected = projectEvents(before, after, events, seat.seatId, content);
    const lines = projected.map(ev => formatEventLine(ev.payload)).filter((line): line is string => Boolean(line));
    if (!lines.length) continue;
    await appendJsonLines(
      path.join(dir, EVENTS_DIR, `seat-${seat.seatId}.jsonl`),
      lines.map(text => ({ seq: after.commandSeq, round: after.round, text })),
    );
  }
}

export async function rebuildSummary(dir: string, state: GameState, meta: MatchMeta, content: Content): Promise<MatchSummary> {
  const timeline = await readJsonLines<TimelineEntry>(path.join(dir, TIMELINE_FILE));
  const milestones = await readJsonLines<MilestoneEntry>(path.join(dir, MILESTONES_FILE));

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

  // Build deduplicated round curves (keep latest snapshot per round)
  const byRound = new Map<number, TimelineEntry>();
  for (const entry of timeline) byRound.set(entry.round, entry);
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

async function advanceAiTurns(
  dir: string,
  meta: MatchMeta,
  state: GameState,
  content: Content,
  commands: Command[],
  aiMemory: RejectedCitySite[],
): Promise<{ state: GameState; stepsRun: number }> {
  let current = state;
  let stepsRun = 0;
  const query = { ...RULE_QUERIES, content };

  while (
    meta.status === 'running'
    && !current.outcome
    && !meta.settlement
    && current.players[current.activePlayerId]?.controller === 'ai'
    && stepsRun < MAX_AI_BURST_STEPS
  ) {
    const aiId = current.activePlayerId;
    const personality = current.players[aiId].personality;
    const view = observe(current, aiId, content);
    const planned = planNext(view, query, aiMemory);
    const before = current;
    let appliedCmd = planned;
    let res = step(before, planned, content);
    if (!res.ok) {
      await appendJsonLines(path.join(dir, DECISIONS_DIR, `seat-${aiId}.jsonl`), [{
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
      } satisfies DecisionLogEntry]);
      rememberCityRejection(aiMemory, view, planned, res.reason);
      appliedCmd = { actorId: aiId, expectedSeq: before.commandSeq, action: { type: 'EndTurn' } };
      res = step(before, appliedCmd, content);
      if (!res.ok) break;
    }

    current = res.state;
    commands.push(appliedCmd);
    stepsRun++;

    const eventLines = res.events.map(e => formatEventLine(e.payload)).filter((line): line is string => Boolean(line));
    await appendJsonLines(path.join(dir, DECISIONS_DIR, `seat-${aiId}.jsonl`), [{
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
    } satisfies DecisionLogEntry]);

    await appendProjectedSeatEvents(dir, meta, before, current, res.events, content);
    const milestones = extractMilestones(before.round, res.events);
    await appendJsonLines(path.join(dir, MILESTONES_FILE), milestones);

    const roundEnded = res.events.some(e => e.payload.type === 'RoundEnded');
    if (roundEnded) {
      await appendJsonLines(path.join(dir, TIMELINE_FILE), [buildTimelineSnapshot(current, content, current.outcome ? 'final' : 'round_end')]);
    }
    if (current.outcome) {
      meta.status = 'finished';
      if (!roundEnded) await appendJsonLines(path.join(dir, TIMELINE_FILE), [buildTimelineSnapshot(current, content, 'final')]);
      break;
    }
    if (current.round > meta.roundCap) {
      meta.settlement = computeScoreSettlement(current, content, 'round_cap', meta.roundCap, `达到对战台设定回合上限（第 ${meta.roundCap} 轮），按核心计分规则提前结算。`);
      meta.status = 'finished';
      await appendJsonLines(path.join(dir, MILESTONES_FILE), [{
        round: meta.roundCap,
        seq: current.commandSeq,
        type: 'ArenaRoundCapSettled',
        actorId: null,
        summary: `达到回合上限第 ${meta.roundCap} 轮结算，胜者：文明 ${meta.settlement.winners.join(',')}`,
      } satisfies MilestoneEntry]);
      await appendJsonLines(path.join(dir, TIMELINE_FILE), [buildTimelineSnapshot(current, content, 'final')]);
      break;
    }
  }

  return { state: current, stepsRun };
}

export async function createMatch(dir: string, input: MatchConfigInput): Promise<{ meta: MatchMeta; tokens: SeatTokensFile; summary: MatchSummary }> {
  await mkdir(dir, { recursive: true });
  await mkdir(path.join(dir, DECISIONS_DIR), { recursive: true });
  await mkdir(path.join(dir, EVENTS_DIR), { recursive: true });

  return withMatchLock(dir, async () => {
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
    await atomicWrite(path.join(dir, TOKENS_FILE), JSON.stringify(tokens, null, 2), 0o600);
    await atomicWrite(path.join(dir, TIMELINE_FILE), JSON.stringify(buildTimelineSnapshot(state, content, 'start')) + '\n');
    await atomicWrite(path.join(dir, MILESTONES_FILE), '');
    for (const seat of input.seats) {
      await atomicWrite(path.join(dir, DECISIONS_DIR, `seat-${seat.seatId}.jsonl`), '');
      if (seat.controller === 'agent') await atomicWrite(path.join(dir, EVENTS_DIR, `seat-${seat.seatId}.jsonl`), '');
    }

    const aiAdvance = await advanceAiTurns(dir, meta, state, content, commands, aiMemory);
    state = aiAdvance.state;
    await persistCoreState(dir, meta, state, content, commands, aiMemory);
    const summary = await rebuildSummary(dir, state, meta, content);
    return { meta, tokens, summary };
  });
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
  const rawEvents = await readJsonLines<{ seq: number; round: number; text: string }>(path.join(dir, EVENTS_DIR, `seat-${seatId}.jsonl`));
  const recent = rawEvents.slice(-(options.recentLimit ?? 15)).map(item => `[R${item.round}] ${item.text}`);
  const packet = buildAgentStatePacket(view, meta, recent, content);
  return { packet, view, meta };
}

export async function getSeatAsciiMap(dir: string, seatId: number, token?: string): Promise<string> {
  const { view } = await getSeatState(dir, seatId, { token });
  return renderAsciiMap(view);
}

export async function getMatchStatus(dir: string): Promise<{ meta: MatchMeta; summary: MatchSummary }> {
  const [meta, summaryRaw] = await Promise.all([
    readMetaUnlocked(dir),
    readFile(path.join(dir, SUMMARY_FILE), 'utf8'),
  ]);
  return { meta, summary: JSON.parse(summaryRaw) as MatchSummary };
}

export async function submitSeatAction(
  dir: string,
  seatId: number,
  rawAction: unknown,
  options: { expectedSeq?: number; reason?: string; token?: string; includeState?: boolean } = {},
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

    await appendJsonLines(path.join(dir, DECISIONS_DIR, `seat-${seatId}.jsonl`), [{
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
    } satisfies DecisionLogEntry]);

    await appendProjectedSeatEvents(dir, meta, before, nextState, stepResult.events, content);
    await appendJsonLines(path.join(dir, MILESTONES_FILE), extractMilestones(before.round, stepResult.events));

    const roundEnded = stepResult.events.some(e => e.payload.type === 'RoundEnded');
    if (roundEnded) {
      await appendJsonLines(path.join(dir, TIMELINE_FILE), [buildTimelineSnapshot(nextState, content, nextState.outcome ? 'final' : 'round_end')]);
    }

    if (nextState.outcome) {
      meta.status = 'finished';
      if (!roundEnded) await appendJsonLines(path.join(dir, TIMELINE_FILE), [buildTimelineSnapshot(nextState, content, 'final')]);
    } else if (nextState.round > meta.roundCap) {
      meta.settlement = computeScoreSettlement(
        nextState,
        content,
        'round_cap',
        meta.roundCap,
        `达到对战台设定回合上限（第 ${meta.roundCap} 轮），按核心计分规则提前结算。`,
      );
      meta.status = 'finished';
      await appendJsonLines(path.join(dir, MILESTONES_FILE), [{
        round: meta.roundCap,
        seq: nextState.commandSeq,
        type: 'ArenaRoundCapSettled',
        actorId: null,
        summary: `达到回合上限第 ${meta.roundCap} 轮结算，胜者：文明 ${meta.settlement.winners.join(',')}`,
      } satisfies MilestoneEntry]);
      await appendJsonLines(path.join(dir, TIMELINE_FILE), [buildTimelineSnapshot(nextState, content, 'final')]);
    }

    let aiStepsRun = 0;
    if (meta.status === 'running' && !nextState.outcome && !meta.settlement) {
      const aiAdvance = await advanceAiTurns(dir, meta, nextState, content, commands, aiMemory);
      nextState = aiAdvance.state;
      aiStepsRun = aiAdvance.stepsRun;
    }

    await persistCoreState(dir, meta, nextState, content, commands, aiMemory);
    if (roundEnded || meta.status === 'finished' || aiStepsRun > 0) {
      await rebuildSummary(dir, nextState, meta, content);
    }

    let statePacket: AgentStatePacket | undefined;
    if (options.includeState) {
      const view = observe(nextState, seatId, content);
      const rawEvents = await readJsonLines<{ seq: number; round: number; text: string }>(path.join(dir, EVENTS_DIR, `seat-${seatId}.jsonl`));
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
  });
}

export async function pauseMatch(dir: string, reason = '主持人暂停对局'): Promise<MatchMeta> {
  return withMatchLock(dir, async () => {
    const meta = await readMetaUnlocked(dir);
    if (meta.status === 'finished') return meta;
    meta.status = 'paused';
    meta.pausedAt = new Date().toISOString();
    meta.pauseReason = reason;
    meta.updatedAt = meta.pausedAt;
    await atomicWrite(path.join(dir, META_FILE), JSON.stringify(meta, null, 2));
    await atomicWrite(
      path.join(dir, SIGNAL_FILE),
      JSON.stringify({ seq: meta.commandSeq, round: meta.round, activePlayerId: meta.activePlayerId, status: meta.status, updatedAt: meta.updatedAt }),
    );
    return meta;
  });
}

/**
 * Resume a paused match (or verify & continue from disk after process restart).
 * Runs full deterministic `deserializeSave()` replay verification before resuming!
 */
export async function resumeMatch(dir: string, options: { extendRoundCap?: number } = {}): Promise<{ meta: MatchMeta; verifiedCommands: number }> {
  return withMatchLock(dir, async () => {
    const meta = await readMetaUnlocked(dir);
    const rawSave = await readFile(path.join(dir, SAVE_FILE), 'utf8');
    // Authoritative full replay check via core save deserializer
    const verified = deserializeSave(rawSave);
    const content = contentFor(verified.state.setup);
    const commands = [...verified.log.commands];
    const aiMemory = [...(verified.log.aiRejectedCitySites ?? [])];

    if (options.extendRoundCap !== undefined) {
      if (!Number.isSafeInteger(options.extendRoundCap) || options.extendRoundCap < verified.state.round || options.extendRoundCap > meta.roundLimit) {
        throw new Error(`extendRoundCap must be an integer in ${verified.state.round}..${meta.roundLimit}.`);
      }
      if (verified.state.outcome) throw new Error('Cannot extend a match that already reached a core game outcome.');
      meta.roundCap = options.extendRoundCap;
      if (meta.settlement?.endedBy === 'round_cap') meta.settlement = null;
    }

    if (!verified.state.outcome && !meta.settlement) {
      meta.status = 'running';
      meta.pausedAt = null;
      meta.pauseReason = null;
    }
    let state = verified.state;
    if (meta.status === 'running') {
      const aiAdvance = await advanceAiTurns(dir, meta, state, content, commands, aiMemory);
      state = aiAdvance.state;
    }
    await persistCoreState(dir, meta, state, content, commands, aiMemory);
    await rebuildSummary(dir, state, meta, content);
    return { meta, verifiedCommands: commands.length };
  });
}

export async function settleMatch(dir: string, reason = '主持人手动提前结算'): Promise<{ meta: MatchMeta; summary: MatchSummary }> {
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
    await appendJsonLines(path.join(dir, MILESTONES_FILE), [{
      round: save.state.round,
      seq: save.state.commandSeq,
      type: 'ArenaManualSettled',
      actorId: null,
      summary: `提前结算（第 ${save.state.round} 轮，${reason}），胜者：文明 ${meta.settlement.winners.join(',')}`,
    } satisfies MilestoneEntry]);
    await appendJsonLines(path.join(dir, TIMELINE_FILE), [buildTimelineSnapshot(save.state, content, 'final')]);
    await persistCoreState(dir, meta, save.state, content, save.log.commands, save.log.aiRejectedCitySites ?? []);
    const summary = await rebuildSummary(dir, save.state, meta, content);
    return { meta, summary };
  });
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

export async function generateMatchSummary(dir: string): Promise<MatchSummary> {
  return withMatchLock(dir, async () => {
    const [meta, save] = await Promise.all([readMetaUnlocked(dir), readStoredSave(dir)]);
    const content = contentFor(save.state.setup);
    return rebuildSummary(dir, save.state, meta, content);
  });
}

/**
 * Wait until it is `seatId`'s turn, the match finishes, pauses, or `timeoutMs` elapses.
 * Uses OS-level `fs.watch` on the match directory (event-driven, zero busy polling).
 */
export async function waitForTurn(
  dir: string,
  seatId: number,
  options: { timeoutMs?: number; token?: string; includeState?: boolean } = {},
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
    if (options.includeState) {
      const { packet } = await getSeatState(dir, seatId, { token: options.token });
      result.state = packet;
    }
    return result;
  };

  const immediate = await checkNow();
  if (immediate || timeoutMs === 0) {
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

    const finish = (result: WaitResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearInterval(fallbackHandle);
      watcher.close();
      resolve(result);
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearInterval(fallbackHandle);
      watcher.close();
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

    const watcher = watch(dir, (_eventType, filename) => {
      if (!filename || filename === SIGNAL_FILE || filename === META_FILE) probe();
    });
    watcher.on('error', () => { /* rely on coarse fallback timer */ });

    // Coarse safety net (2s) only in case a remote FS drops inotify; zero busy spin.
    const fallbackHandle = setInterval(probe, 2_000);
    const timeoutHandle = setTimeout(() => {
      void readMetaUnlocked(dir).then(meta => {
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
      }, fail);
    }, timeoutMs);

    // Re-check once after attaching watcher to close the check-then-watch race window.
    probe();
  });
}
