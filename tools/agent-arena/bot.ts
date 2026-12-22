#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Command } from '../../src/core/model.ts';
import { getSeatState, submitSeatAction, waitForTurn } from './match-store.ts';
import { loadStyle } from './styles.ts';
import type { ActResult, AgentStatePacket, ArenaStyleConfig, LegalActionEntry, WaitResult } from './types.ts';

export type BotMode = 'heuristic' | 'random';

function createRng(seed: number): () => number {
  let x = (seed | 0) || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1_000_000) / 1_000_000;
  };
}

/**
 * Choose the next action strictly from `AgentStatePacket` (fog-safe observation + legalActions).
 * Used for scripted fake-agent E2E verification and benchmarking.
 */
export function chooseBotAction(
  packet: AgentStatePacket,
  options: { mode?: BotMode; rng?: () => number; actedUnitIds?: Set<number>; stepIndex?: number } = {},
): { action: Command['action']; reason: string } {
  const legal = packet.legalActions;
  if (!legal) return { action: { type: 'EndTurn' }, reason: '当前无可行动列表，结束回合' };

  const mode = options.mode ?? 'heuristic';
  const rng = options.rng ?? createRng(packet.match.round * 1009 + packet.match.commandSeq * 37 + packet.self.seatId + 7);
  const actedUnits = options.actedUnitIds ?? new Set<number>();

  // 1. Always resolve urgent proposals/dedications first in both modes
  if (legal.urgent.length > 0) {
    const pick = legal.urgent.find(u => u.action.type === 'ChooseDedication')
      ?? legal.urgent.find(u => u.action.type === 'RespondTrade' && 'accept' in u.action && u.action.accept)
      ?? legal.urgent.find(u => u.action.type === 'RespondAlliance' && 'accept' in u.action && u.action.accept && packet.self.style !== 'conquest')
      ?? legal.urgent[0]!;
    return { action: pick.action, reason: `处理紧急待办：${pick.label}` };
  }

  if (mode === 'random') {
    const pool: { action: Command['action']; reason: string }[] = [];
    if (!packet.self.research.currentTechId && legal.research.length) {
      const r = legal.research[Math.floor(rng() * legal.research.length)]!;
      pool.push({ action: r.action, reason: `随机策略：选择科技 ${r.label}` });
    }
    for (const city of legal.cities) {
      if (city.queueLength === 0 && city.productionOptions.length) {
        const p = city.productionOptions[Math.floor(rng() * city.productionOptions.length)]!;
        pool.push({ action: p.sampleAction, reason: `随机策略：城市 #${city.cityId} 生产 ${p.label}` });
      }
    }
    for (const u of legal.units) {
      if (actedUnits.has(u.unitId)) continue;
      if (u.foundCity) pool.push({ action: u.foundCity.action, reason: `随机策略：${u.foundCity.label}` });
      if (u.attacks.length) {
        const a = u.attacks[Math.floor(rng() * u.attacks.length)]!;
        pool.push({ action: a.action, reason: `随机策略：${a.label}` });
      }
      if (u.captures.length) {
        const c = u.captures[Math.floor(rng() * u.captures.length)]!;
        pool.push({ action: c.action, reason: `随机策略：${c.label}` });
      }
      if (u.move && u.move.destinations.length) {
        const d = u.move.destinations[Math.floor(rng() * u.move.destinations.length)]!;
        pool.push({ action: { type: 'Move', unitId: u.unitId, to: d.to }, reason: `随机策略：移动单位 #${u.unitId} 至 (${d.to.q},${d.to.r})` });
      }
    }
    if (pool.length === 0) return { action: { type: 'EndTurn' }, reason: '随机策略：本回合无剩余动作，结束回合' };
    const chosen = pool[Math.floor(rng() * pool.length)]!;
    if ('unitId' in chosen.action && typeof chosen.action.unitId === 'number') actedUnits.add(chosen.action.unitId);
    return chosen;
  }

  // Heuristic style-aware fake agent
  const style: ArenaStyleConfig | null = packet.self.style ? loadStyle(packet.self.style) : null;

  // 2. Research if idle
  if (!packet.self.research.currentTechId && legal.research.length > 0) {
    let picked: LegalActionEntry | undefined;
    if (style) {
      for (const wanted of style.techPath) {
        picked = legal.research.find(r => r.action.type === 'SetResearch' && r.action.techId === wanted);
        if (picked) break;
      }
    }
    picked ??= legal.research[0]!;
    return { action: picked.action, reason: `推进科技路线：${picked.label}` };
  }

  // 3. Governance: pick charter if idle, free government swap, free policy swap
  if (packet.self.policies && !packet.self.policies.currentCharterId && legal.governance.charters.length > 0) {
    let picked: LegalActionEntry | undefined;
    if (style) {
      for (const wanted of style.governance.charterOrder) {
        picked = legal.governance.charters.find(c => c.action.type === 'SetCharter' && c.action.charterId === wanted);
        if (picked) break;
      }
    }
    picked ??= legal.governance.charters[0]!;
    return { action: picked.action, reason: `选择规章：${picked.label}` };
  }
  if (packet.self.policies?.governmentFreeSwap && legal.governance.governments.length > 0) {
    let picked: LegalActionEntry | undefined;
    if (style) {
      for (const wanted of style.governance.preferredGovernments) {
        picked = legal.governance.governments.find(g => g.action.type === 'SetGovernment' && g.action.governmentId === wanted);
        if (picked) break;
      }
    }
    picked ??= legal.governance.governments[0]!;
    return { action: picked.action, reason: `免费切换政体：${picked.label}` };
  }
  if (packet.self.policies?.freeSwap && legal.governance.policyPresets.length > 0) {
    const idx = style?.id === 'conquest' ? 0 : style?.id === 'science' ? Math.min(1, legal.governance.policyPresets.length - 1) : legal.governance.policyPresets.length - 1;
    const picked = legal.governance.policyPresets[idx] ?? legal.governance.policyPresets[0]!;
    return { action: picked.action, reason: `免费装配方针：${picked.label}` };
  }

  // 4. Global high-value actions: FoundFaith, SpreadFaith, RegisterChampionshipTeam, UseLeaderAbility, Summon/ActivatePhantom
  const foundFaith = legal.global.find(g => g.action.type === 'FoundFaith');
  if (foundFaith) return { action: foundFaith.action, reason: `第一时间抢创信仰：${foundFaith.label}` };
  const spreadFaith = legal.global.find(g => g.action.type === 'SpreadFaith');
  if (spreadFaith && (style?.id === 'faith' || packet.self.offeringPoints! >= 30)) {
    return { action: spreadFaith.action, reason: `扩大信仰版图：${spreadFaith.label}` };
  }
  const regChamp = legal.global.find(g => g.action.type === 'RegisterChampionshipTeam');
  if (regChamp) return { action: regChamp.action, reason: `报名联盟大会：${regChamp.label}` };
  const activatePhantom = legal.global.find(g => g.action.type === 'ActivatePhantom');
  if (activatePhantom) return { action: activatePhantom.action, reason: `发动幻影增益：${activatePhantom.label}` };
  const leaderActive = legal.global.find(g => g.action.type === 'UseLeaderAbility');
  if (leaderActive && packet.self.gold >= 60) return { action: leaderActive.action, reason: `启用领袖主动技：${leaderActive.label}` };

  // 5. City queues, offerings, and ball purchases
  const ownCitiesCount = packet.ownCities.length;
  const settlersActive = packet.ownUnits.filter(u => u.kind === 'logistics' && u.role === 'settler').length
    + packet.ownCities.reduce((sum, c) => sum + c.queue.filter(q => q.kind === 'logistics' && q.defId === 'settler').length, 0);
  const buildersActive = packet.ownUnits.filter(u => u.kind === 'logistics' && u.role === 'builder').length
    + packet.ownCities.reduce((sum, c) => sum + c.queue.filter(q => q.kind === 'logistics' && q.defId === 'builder').length, 0);

  for (const city of legal.cities) {
    if (city.queueLength === 0 && city.productionOptions.length > 0) {
      const targetCities = style?.id === 'economy' ? 4 : 3;
      const settlerOpt = city.productionOptions.find(p => p.item.kind === 'logistics' && p.item.defId === 'settler');
      if (settlerOpt && ownCitiesCount < targetCities && settlersActive === 0 && packet.pointsOfInterest.goodCitySites.length > 0) {
        return { action: settlerOpt.sampleAction, reason: `扩张前期城市数(${ownCitiesCount}/${targetCities})：训练开拓队` };
      }
      const builderOpt = city.productionOptions.find(p => p.item.kind === 'logistics' && p.item.defId === 'builder');
      if (builderOpt && buildersActive === 0 && packet.match.round >= 6 && ownCitiesCount >= 2) {
        return { action: builderOpt.sampleAction, reason: '补充工匠改良领地地块' };
      }
      const traderOpt = city.productionOptions.find(p => p.item.kind === 'logistics' && p.item.defId === 'trader');
      if (traderOpt && ownCitiesCount >= 2 && (style?.id === 'economy' || style?.id === 'diplomacy')) {
        return { action: traderOpt.sampleAction, reason: '训练商队开通国内商路' };
      }
      if (style) {
        for (const distId of style.buildingsAndDistricts.districts) {
          const dOpt = city.productionOptions.find(p => p.item.kind === 'district' && p.item.defId === distId);
          if (dOpt) return { action: dOpt.sampleAction, reason: `按${style.name}风格建设施区：${dOpt.label}` };
        }
        for (const bId of style.buildingsAndDistricts.buildings) {
          const bOpt = city.productionOptions.find(p => p.item.kind === 'building' && p.item.defId === bId);
          if (bOpt) return { action: bOpt.sampleAction, reason: `按${style.name}风格建造建筑：${bOpt.label}` };
        }
      }
      const pokemonOpts = city.productionOptions.filter(p => p.item.kind === 'pokemon');
      if (pokemonOpts.length > 0 && packet.ownUnits.filter(u => u.kind === 'pokemon').length < ownCitiesCount * 2 + 2) {
        const chosenPoke = pokemonOpts[pokemonOpts.length - 1]!;
        return { action: chosenPoke.sampleAction, reason: `补充作战部队：${chosenPoke.label}` };
      }
      const firstBuilding = city.productionOptions.find(p => p.item.kind === 'building');
      const fallback = firstBuilding ?? city.productionOptions[0]!;
      return { action: fallback.sampleAction, reason: `安排城市 #${city.cityId} 生产：${fallback.label}` };
    }
    if (city.offerings.length > 0 && (style?.id === 'faith' || packet.self.gold >= 90)) {
      const pick = city.offerings.find(o => o.action.type === 'MakeOffering' && o.action.resource === 'gold') ?? city.offerings[0]!;
      return { action: pick.action, reason: `积累供奉点：${pick.label}` };
    }
    if (city.buildGyms.length > 0 && (style?.id === 'faith' || packet.self.gold >= 140)) {
      return { action: city.buildGyms[0]!.action, reason: `建造属性道馆：${city.buildGyms[0]!.label}` };
    }
    if (city.buyBalls.length > 0 && (packet.self.balls.pokeBall + packet.self.balls.greatBall) < 2 && packet.self.gold >= 60) {
      return { action: city.buyBalls[0]!.action, reason: `备齐精灵球用于图鉴捕捉：${city.buyBalls[0]!.label}` };
    }
  }

  // 6. Diplomacy: trade/alliance for peaceful styles, war declaration for conquest when strong
  const proposeTrade = legal.diplomacy.find(d => d.action.type === 'ProposeTrade');
  if (proposeTrade && style?.id !== 'conquest') {
    return { action: proposeTrade.action, reason: `建立互利贸易：${proposeTrade.label}` };
  }
  const proposeAlliance = legal.diplomacy.find(d => d.action.type === 'ProposeAlliance');
  if (proposeAlliance && style?.id === 'diplomacy') {
    return { action: proposeAlliance.action, reason: `外交联盟路线：${proposeAlliance.label}` };
  }
  if (style?.id === 'conquest' && packet.match.round >= 12 && packet.ownUnits.filter(u => u.kind === 'pokemon').length >= 3 && packet.knownForeignCities.length > 0) {
    const warOpt = legal.diplomacy.find(d => d.action.type === 'DeclareWar');
    if (warOpt) return { action: warOpt.action, reason: `征服路线兵力成型且已探明目标，发起进攻：${warOpt.label}` };
  }

  // 7. Unit actions (promotions -> evolutions -> foundCity -> establishSanctuary -> improvements -> tradeRoutes -> captures -> attacks -> nests/harvests -> moves)
  for (const u of legal.units) {
    if (u.promotions.length > 0) return { action: u.promotions[0]!.action, reason: `晋升强化单位 #${u.unitId}：${u.promotions[0]!.label}` };
    if (u.evolutions.length > 0) return { action: u.evolutions[0]!.action, reason: `进化提升战力：${u.evolutions[0]!.label}` };
    if (u.foundCity) return { action: u.foundCity.action, reason: `落地新城市：${u.foundCity.label}` };
    if (u.sanctuaryEstablish) return { action: u.sanctuaryEstablish.action, reason: `占领圣所：${u.sanctuaryEstablish.label}` };
    if (u.repairs.length > 0) return { action: u.repairs[0]!.action, reason: `修复受损地块：${u.repairs[0]!.label}` };
    if (u.improvements.length > 0) return { action: u.improvements[0]!.action, reason: `改良领地提升产出：${u.improvements[0]!.label}` };
    if (u.tradeRoutes.length > 0) return { action: u.tradeRoutes[0]!.action, reason: `开通国内商路：${u.tradeRoutes[0]!.label}` };
    if (u.captures.length > 0) {
      const bestCap = [...u.captures].sort((a, b) => Number(b.meta?.probability ?? 0) - Number(a.meta?.probability ?? 0))[0]!;
      if (Number(bestCap.meta?.probability ?? 0) >= 45) {
        return { action: bestCap.action, reason: `高概率收服野生宝可梦：${bestCap.label}` };
      }
    }
    if (u.attacks.length > 0) {
      const bestAtk = [...u.attacks].sort((a, b) => {
        const aCity = a.action.type === 'Attack' && a.action.target.kind === 'city' ? 1 : 0;
        const bCity = b.action.type === 'Attack' && b.action.target.kind === 'city' ? 1 : 0;
        const aKill = a.meta?.knockdown === 'guaranteed' ? 2 : a.meta?.knockdown === 'possible' ? 1 : 0;
        const bKill = b.meta?.knockdown === 'guaranteed' ? 2 : b.meta?.knockdown === 'possible' ? 1 : 0;
        return bKill - aKill || bCity - aCity;
      })[0]!;
      return { action: bestAtk.action, reason: `发起战术攻击：${bestAtk.label}` };
    }
    if (u.nests.length > 0) return { action: u.nests[0]!.action, reason: `清剿暴走巢穴：${u.nests[0]!.label}` };
    if (u.harvests.length > 0) return { action: u.harvests[0]!.action, reason: `采集野外资源：${u.harvests[0]!.label}` };
    if (u.pillage) return { action: u.pillage.action, reason: `战时掠夺敌方改良：${u.pillage.label}` };
  }

  // 8. Move units that haven't moved yet this turn
  for (const u of legal.units) {
    if (actedUnits.has(u.unitId) || !u.move || u.move.destinations.length === 0) continue;
    const dests = u.move.destinations;
    let chosen;
    if (u.role === 'settler') {
      chosen = dests.find(d => d.flags?.includes('citySite')) ?? dests.find(d => d.flags?.some(f => f.startsWith('frontier'))) ?? dests[0]!;
    } else if (u.role === 'builder') {
      chosen = dests.find(d => d.flags?.includes('resource')) ?? dests[Math.floor(rng() * Math.min(4, dests.length))]!;
    } else if (style?.id === 'conquest') {
      chosen = dests.find(d => d.flags?.includes('nearForeignCity') || d.flags?.includes('nearEnemy'))
        ?? dests.find(d => d.flags?.some(f => f.startsWith('frontier')))
        ?? dests[0]!;
    } else {
      chosen = dests.find(d => d.flags?.includes('sanctuary') || d.flags?.includes('resource') || d.flags?.some(f => f.startsWith('frontier')))
        ?? dests[0]!;
    }
    actedUnits.add(u.unitId);
    return {
      action: { type: 'Move', unitId: u.unitId, to: chosen.to },
      reason: `调动 ${u.name}(#${u.unitId}) 至 (${chosen.to.q},${chosen.to.r})${chosen.flags?.length ? ` [${chosen.flags.join(',')}]` : ''}`,
    };
  }

  return { action: { type: 'EndTurn' }, reason: `第 ${packet.match.round} 轮常规事务与部队调动完毕，结束回合` };
}

export type BotRunSummary = {
  seatId: number;
  mode: BotMode;
  transport: 'local' | 'http';
  turnsPlayed: number;
  actionsSubmitted: number;
  actionsAccepted: number;
  actionsRejected: number;
  finalRound: number;
  finalStatus: string;
  finalEvent: WaitResult['event'] | 'max_turns';
  wallMs: number;
};

async function httpJson<T>(
  baseUrl: string,
  pathname: string,
  token: string,
  options: { method?: 'GET' | 'POST'; body?: unknown } = {},
): Promise<T> {
  const url = `${baseUrl.replace(/\/+$/, '')}${pathname}`;
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  const parsed = JSON.parse(text) as T & { ok?: boolean; code?: string; reason?: string };
  if (res.status >= 400 && res.status !== 409) {
    throw new Error(`HTTP ${res.status} (${parsed.code ?? 'error'}): ${parsed.reason ?? text}`);
  }
  return parsed;
}

/**
 * Drive one agent seat until the match finishes, pauses, the seat is eliminated, or `maxTurns` is reached.
 * Supports both local match-store transport (`matchDir` + `seatId` + `token`) and HTTP transport (`url` + `matchId` + `token`).
 */
export async function runBotLoop(options: {
  matchDir?: string;
  url?: string;
  matchId?: string;
  seatId?: number;
  mode?: BotMode;
  seed?: number;
  token?: string;
  waitTimeoutMs?: number;
  maxTimeouts?: number;
  maxActionsPerTurn?: number;
  maxTurns?: number;
}): Promise<BotRunSummary> {
  const isHttp = Boolean(options.url);
  if (isHttp && !options.token) throw new Error('HTTP bot mode requires token.');
  if (!isHttp && (!options.matchDir || options.seatId === undefined)) {
    throw new Error('Local bot mode requires matchDir and seatId.');
  }
  const matchId = options.matchId ?? 'default';
  const mode = options.mode ?? 'heuristic';
  let seatId = options.seatId ?? -1;
  const rng = createRng(options.seed ?? ((options.seatId ?? 0) + 1) * 7919);
  const maxActionsPerTurn = options.maxActionsPerTurn ?? 40;
  const maxTurns = options.maxTurns ?? 500;
  const waitTimeoutMs = options.waitTimeoutMs ?? 30_000;
  const maxTimeouts = options.maxTimeouts ?? 5;
  const started = Date.now();

  const waitOnce = async (): Promise<WaitResult> => {
    if (isHttp) {
      return httpJson<WaitResult>(
        options.url!,
        `/api/arena/matches/${encodeURIComponent(matchId)}/wait?timeoutMs=${waitTimeoutMs}&includeState=1`,
        options.token!,
      );
    }
    return waitForTurn(options.matchDir!, options.seatId!, {
      timeoutMs: waitTimeoutMs,
      token: options.token,
      includeState: true,
    });
  };

  const fetchState = async (): Promise<AgentStatePacket> => {
    if (isHttp) {
      const res = await httpJson<{ ok: true; state: AgentStatePacket }>(
        options.url!,
        `/api/arena/matches/${encodeURIComponent(matchId)}/state`,
        options.token!,
      );
      return res.state;
    }
    return (await getSeatState(options.matchDir!, options.seatId!, { token: options.token })).packet;
  };

  const submitAction = async (
    action: Command['action'],
    expectedSeq: number,
    reason: string,
  ): Promise<ActResult> => {
    const includeState = action.type !== 'EndTurn';
    if (isHttp) {
      return httpJson<ActResult>(
        options.url!,
        `/api/arena/matches/${encodeURIComponent(matchId)}/act`,
        options.token!,
        { method: 'POST', body: { action, expectedSeq, reason, includeState } },
      );
    }
    return submitSeatAction(options.matchDir!, options.seatId!, action, {
      expectedSeq,
      reason,
      token: options.token,
      includeState,
    });
  };

  let turnsPlayed = 0;
  let actionsSubmitted = 0;
  let actionsAccepted = 0;
  let actionsRejected = 0;
  let finalRound = 1;
  let finalStatus = 'running';
  let finalEvent: BotRunSummary['finalEvent'] = 'max_turns';
  let consecutiveTimeouts = 0;

  while (turnsPlayed < maxTurns) {
    const waited = await waitOnce();
    if (seatId < 0) seatId = waited.seatId;
    finalRound = waited.round;
    finalStatus = waited.status;
    finalEvent = waited.event;
    if (waited.event === 'finished' || waited.event === 'paused' || waited.event === 'eliminated') break;
    if (waited.event === 'timeout') {
      consecutiveTimeouts++;
      if (consecutiveTimeouts > maxTimeouts) break;
      continue;
    }
    consecutiveTimeouts = 0;

    let packet = waited.state ?? await fetchState();
    seatId = packet.self.seatId;
    const actedUnits = new Set<number>();
    let turnActions = 0;
    let consecutiveFailures = 0;

    while (packet.match.isYourTurn && packet.match.status === 'running') {
      const choice = turnActions >= maxActionsPerTurn || consecutiveFailures >= 3
        ? { action: { type: 'EndTurn' as const }, reason: '达到单回合动作保护上限，安全结束回合' }
        : chooseBotAction(packet, { mode, rng, actedUnitIds: actedUnits, stepIndex: turnActions });

      actionsSubmitted++;
      const res = await submitAction(choice.action, packet.match.commandSeq, choice.reason);

      if (res.ok) {
        actionsAccepted++;
        consecutiveFailures = 0;
        finalRound = res.round;
        finalStatus = res.status;
        if (choice.action.type === 'EndTurn' || res.status !== 'running' || res.activePlayerId !== seatId) {
          turnsPlayed++;
          break;
        }
        packet = res.state ?? await fetchState();
      } else {
        actionsRejected++;
        consecutiveFailures++;
        if ('unitId' in choice.action && typeof choice.action.unitId === 'number') actedUnits.add(choice.action.unitId);
        packet = await fetchState();
        if (!packet.match.isYourTurn || packet.match.status !== 'running') break;
      }
      turnActions++;
    }
  }

  return {
    seatId,
    mode,
    transport: isHttp ? 'http' : 'local',
    turnsPlayed,
    actionsSubmitted,
    actionsAccepted,
    actionsRejected,
    finalRound,
    finalStatus,
    finalEvent,
    wallMs: Date.now() - started,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const url = get('--url');
  const matchDir = get('--match');
  const seatRaw = get('--seat');
  const token = get('--token');
  if (!url && (!matchDir || seatRaw === undefined)) {
    process.stderr.write('Usage: node tools/agent-arena/bot.ts (--match <dir> --seat <id> --token <seatToken> | --url <http://...> --match-id <id> --token <seatToken>) [--mode heuristic|random] [--seed N] [--timeout-sec 30]\n');
    process.exit(1);
  }
  runBotLoop({
    matchDir: matchDir ? path.resolve(matchDir) : undefined,
    url,
    matchId: get('--match-id') ?? 'default',
    seatId: seatRaw !== undefined ? Number(seatRaw) : undefined,
    mode: (get('--mode') as BotMode | undefined) ?? 'heuristic',
    seed: get('--seed') ? Number(get('--seed')) : undefined,
    token,
    waitTimeoutMs: get('--timeout-sec') ? Number(get('--timeout-sec')) * 1000 : 30_000,
  }).then(
    result => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`),
    error => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
