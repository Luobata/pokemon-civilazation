import { CIVILIZATION_CONTENT } from '../../src/content/civilization-systems.ts';
import { eraState } from '../../src/content/eras.ts';
import { ESSENCE_RULES, TYPE_ESSENCE } from '../../src/content/essences.ts';
import type { EssenceId } from '../../src/content/essences.ts';
import { LEADERS } from '../../src/content/leaders.ts';
import { victoryTargets } from '../../src/content/opening.ts';
import { CHARTERS } from '../../src/content/policies.ts';
import type { TechId } from '../../src/content/economy.ts';
import { TREE_RULES } from '../../src/content/tech-tree.ts';
import { contentForView, techOf, unitDefinition } from '../../src/content/units.ts';
import type { Content } from '../../src/content/units.ts';
import { growthThreshold, maxCityHp, productionCost } from '../../src/core/city.ts';
import { CONTEST_RULES } from '../../src/core/contests.ts';
import { canResearch } from '../../src/core/economy-commands.ts';
import { leaderTeamFor } from '../../src/core/gym-circuit.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors, offsetToHex } from '../../src/core/hex.ts';
import { leaderEffects } from '../../src/content/leaders.ts';
import { viewLegendCost } from '../../src/core/legend-favor.ts';
import type { PlayerView, ProductionItem } from '../../src/core/model.ts';
import { movementBudget, usesMovementPoints } from '../../src/core/movement.ts';
import { viewPolicyEffects } from '../../src/core/policies.ts';
import { viewProjectsDone } from '../../src/core/city-projects.ts';
import { viewIsRaidUnit } from '../../src/core/raids.ts';
import { viewIsRivalUnit } from '../../src/core/rivals.ts';
import { onTechTree, treeGateOpen } from '../../src/core/tech-tree.ts';
import { isEmbarked } from '../../src/core/terrain.ts';
import { maxUnitHp } from '../../src/core/unit.ts';
import { isExhausted } from '../../src/core/wild-encounters.ts';
import { knownCities } from '../../src/ai/query.ts';
import { buildLegalActions, isVisibleValidCitySite, summarizeTechEffect } from './legal-actions.ts';
import type { AgentStatePacket, LegalCityActions, MatchMeta } from './types.ts';

function estimateSelfScore(view: PlayerView, content: Content): number {
  const player = view.economy.player;
  if (player.frozenScore) return player.frozenScore.total;
  const cities = view.economy.cities.length;
  const population = view.economy.cities.reduce((sum, c) => sum + c.population, 0);
  const species = player.registeredSpeciesIds.length;
  const techs = player.research.unlockedIds.length;
  const knockdowns = player.knockdownCount;
  const w = content.balance.score;
  const base = cities * w.cities + population * w.population + species * w.species + techs * w.techs + knockdowns * w.knockdowns;
  let total = Math.floor(base * (player.research.unlockedIds.includes('leagueRules') ? content.balance.effects.leagueScoreMultiplier : 1000) / 1000);
  if (onTechTree(player) && treeGateOpen(player, 'championScore')) {
    total = Math.floor(total * TREE_RULES.championScorePermille / 1000);
  }
  return total;
}

export function buildAgentStatePacket(
  view: PlayerView,
  meta: MatchMeta,
  recentEvents: readonly string[] = [],
  content: Content = contentForView(view),
  options: { compact?: boolean; rejectedCitySites?: ReadonlySet<string>; eliminatedRound?: number | null } = {},
): AgentStatePacket {
  const player = view.economy.player;
  const seatMeta = meta.seats.find(s => s.seatId === view.playerId);
  const exp = view.expansion;
  const policy = viewPolicyEffects(view);
  const projectsDone = viewProjectsDone(view);
  const era = eraState(player, view.eraProgression ?? 'simple-v1');
  const ownCities = [...view.economy.cities].sort((a, b) => a.id - b.id);
  const ownUnits = view.units.filter(u => u.ownerId === view.playerId).sort((a, b) => a.id - b.id);
  const totalResearchPerRound = ownCities.reduce((sum, c) => sum + c.yields.research, 0);
  const activeOwnCities = ownCities.filter(c => c.capturedAtRound !== view.round);
  const goldIncome = activeOwnCities.reduce((sum, c) => sum + c.yields.gold, 0);

  const costOf = (item: ProductionItem) => item.kind === 'legend'
    ? viewLegendCost(view, item.defId, content)
    : productionCost(item, content, policy.trainingDiscountPercent, leaderEffects(player.leaderId).settlerDiscountPercent, projectsDone);

  // S9: Core resolveEconomy deploys finishing units in Stage 2 BEFORE charging gold upkeep in Stage 3.
  // Mirror city-id order + hall production diversion + essence training boost so upkeep prediction matches GoldSettled.
  let completingUnitsUpkeep = 0;
  const simEssenceStock: Record<EssenceId, number> | null = exp?.essences ? { ...exp.essences.stock } : null;
  for (const city of activeOwnCities) {
    const head = city.queue[0];
    if (!head) continue;
    const hallShare = exp?.contests?.own.building[city.id] !== undefined
      ? Math.max(1, Math.floor(city.yields.production / 2))
      : 0;
    const baseProd = Math.max(0, city.yields.production - hallShare);
    let essenceBonus = 0;
    if (simEssenceStock && head.item.kind === 'pokemon') {
      const species = content.species[head.item.defId];
      const ess = TYPE_ESSENCE[species.typeId];
      if ((simEssenceStock[ess] ?? 0) >= ESSENCE_RULES.trainingSpend) {
        simEssenceStock[ess] -= ESSENCE_RULES.trainingSpend;
        const hasMatchingGym = exp?.essences?.gyms.some(g => g.cityId === city.id && g.essence === ess);
        essenceBonus = hasMatchingGym ? ESSENCE_RULES.gymTrainingBoost : ESSENCE_RULES.trainingBoost;
      }
    }
    const cost = costOf(head.item);
    if (head.progress + baseProd + essenceBonus >= cost) {
      if (head.item.kind === 'pokemon') {
        completingUnitsUpkeep += unitDefinition({ kind: 'pokemon', speciesId: head.item.defId }, content).upkeep;
      } else if (head.item.kind === 'logistics') {
        completingUnitsUpkeep += unitDefinition({ kind: 'logistics', role: head.item.defId }, content).upkeep;
      }
    }
  }

  const existingUnitsUpkeep = [...ownUnits, ...view.recoveringUnits].reduce((sum, u) => sum + unitDefinition(u, content).upkeep, 0);
  const grossUpkeep = existingUnitsUpkeep + completingUnitsUpkeep;
  const unitUpkeep = Math.max(0, grossUpkeep - policy.upkeepReduction * activeOwnCities.length);
  const netGoldPerRound = goldIncome - unitUpkeep;

  const currentTechDef = player.research.techId ? techOf(content, player.research.techId) : null;
  const availableTechs = (Object.keys(content.techs) as TechId[])
    .filter(id => canResearch(player, id, content))
    .map(id => {
      const def = techOf(content, id);
      const progress = player.research.progressByTech[id] ?? 0;
      const rem = Math.max(0, def.cost - progress - player.research.reserve);
      return {
        id,
        name: def.name,
        tier: def.tier,
        line: def.line,
        cost: def.cost,
        progress,
        turnsEst: totalResearchPerRound > 0 ? Math.max(1, Math.ceil(rem / totalResearchPerRound)) : null,
        effect: summarizeTechEffect(id, content),
      };
    });

  const ownCitiesCompact = ownCities.map(city => {
    const buildingHallProgress = exp?.contests?.own.building[city.id];
    const hallShare = buildingHallProgress !== undefined ? Math.max(1, Math.floor(city.yields.production / 2)) : 0;
    const rate = Math.max(0, city.yields.production - hallShare);
    const bondInfo = exp?.bonds?.[city.id];
    const gym = exp?.essences?.gyms.find(g => g.cityId === city.id)?.essence ?? null;
    const contestHall = exp?.contests?.own.halls.includes(city.id)
      ? ({ status: 'built' as const })
      : buildingHallProgress !== undefined
        ? ({
            status: 'building' as const,
            progress: buildingHallProgress,
            cost: CONTEST_RULES.hallCost,
            prodDivertedPerRound: hallShare,
            turnsLeft: Math.max(1, Math.ceil(Math.max(0, CONTEST_RULES.hallCost - buildingHallProgress) / hallShare)),
          })
        : null;
    const districts = (exp?.districts?.tiles ?? [])
      .filter(d => d.cityId === city.id)
      .map(d => ({ defId: d.kind, tileIndex: d.tileIndex, pos: indexToHex(d.tileIndex, view.map) }));
    return {
      id: city.id,
      isHq: city.id === player.headquartersCityId,
      pos: city.position,
      hp: city.hp,
      maxHp: maxCityHp(city, content),
      pop: city.population,
      food: city.food,
      growthNeed: growthThreshold(city),
      yields: city.yields,
      buildings: [...city.buildingIds],
      queue: city.queue.map(order => {
        const cost = costOf(order.item);
        const rem = Math.max(0, cost - order.progress);
        return {
          orderId: order.id,
          kind: order.item.kind,
          defId: order.item.defId,
          progress: order.progress,
          cost,
          turnsEst: rate > 0 ? Math.max(1, Math.ceil(rem / rate)) : null,
        };
      }),
      bond: bondInfo?.bond ?? null,
      bondTrend: bondInfo?.pressure.total ?? null,
      faith: exp?.faith?.cityFaith[city.id] ?? null,
      gymEssence: gym,
      contestHall,
      districts,
    };
  });

  const ownUnitsCompact = ownUnits.map(unit => {
    const def = unitDefinition(unit, content);
    const budget = movementBudget(view, unit, content);
    const movesLeft = unit.actionLeft ? (usesMovementPoints(view) ? Math.max(0, budget - (unit.movesSpent ?? 0)) : 1) : 0;
    const tileIndex = hexToIndex(unit.position, view.map);
    const biome = tileIndex === null ? null : view.map.tiles[tileIndex] ?? null;
    const species = unit.kind === 'pokemon' ? content.species[unit.speciesId] : null;
    return {
      id: unit.id,
      kind: unit.kind,
      ...(unit.kind === 'pokemon' ? { speciesId: unit.speciesId } : {}),
      name: def.name,
      role: unit.kind === 'pokemon' ? content.species[unit.speciesId].role : unit.role,
      pos: unit.position,
      biome,
      hp: unit.hp,
      maxHp: maxUnitHp(unit, content),
      xp: unit.xp,
      ...(species ? { attack: species.attack, defense: species.defense, range: species.range } : {}),
      movesLeft,
      moveBudget: budget,
      actionLeft: unit.actionLeft,
      ...(unit.charges !== undefined ? { charges: unit.charges } : {}),
      ...(isEmbarked(unit, view.map, content) ? { embarked: true } : {}),
      ...(unit.enraged ? { enraged: true } : {}),
      ...(unit.stance ? { stance: unit.stance } : {}),
    };
  });

  const nearestOwnUnitDist = (pos: { q: number; r: number }): number | null => {
    if (!ownUnits.length) return null;
    let best = Infinity;
    for (const u of ownUnits) {
      const d = hexDistance(u.position, pos, view.map);
      if (d < best) best = d;
    }
    return Number.isFinite(best) ? best : null;
  };

  const visibleEnemiesAndWild = view.units
    .filter(u => u.ownerId !== view.playerId)
    .map(unit => {
      const def = unitDefinition(unit, content);
      let tag: 'enemy' | 'neutral_civ' | 'wild' | 'rival' | 'raid_boss' = 'wild';
      if (unit.ownerId !== null) {
        const atWar = view.diplomacy.some(p => p.status === 'war' && ((p.a === view.playerId && p.b === unit.ownerId) || (p.b === view.playerId && p.a === unit.ownerId)));
        tag = atWar ? 'enemy' : 'neutral_civ';
      } else if (viewIsRaidUnit(view, unit.id)) {
        tag = 'raid_boss';
      } else if (viewIsRivalUnit(view, unit.id)) {
        tag = 'rival';
      }
      return {
        id: unit.id,
        ownerId: unit.ownerId,
        tag,
        kind: unit.kind,
        ...(unit.kind === 'pokemon' ? { speciesId: unit.speciesId } : {}),
        name: def.name,
        pos: unit.position,
        hp: unit.hp,
        maxHp: maxUnitHp(unit, content),
        ...(isExhausted(unit, view.round) ? { exhausted: true } : {}),
        distToNearestOwnUnit: nearestOwnUnitDist(unit.position),
      };
    })
    .sort((a, b) => (a.distToNearestOwnUnit ?? 999) - (b.distToNearestOwnUnit ?? 999) || a.id - b.id);

  const visibleCityIds = new Set(view.cities.map(c => c.id));
  const knownForeignCities = knownCities(view)
    .filter(c => c.ownerId !== view.playerId)
    .map(c => ({
      id: c.id,
      ownerId: c.ownerId,
      isHqOf: c.headquartersOf ?? null,
      pos: c.position,
      visibleNow: visibleCityIds.has(c.id),
      hp: visibleCityIds.has(c.id) ? (view.combat.cities[c.id]?.hp ?? null) : null,
      lastSeenRound: c.lastSeenRound,
      faith: exp?.faith?.cityFaith[c.id] ?? null,
      ownFaithPressure: exp?.faith?.ownPressure[c.id] ?? null,
      distToNearestOwnUnit: nearestOwnUnitDist(c.position),
    }))
    .sort((a, b) => (a.distToNearestOwnUnit ?? 999) - (b.distToNearestOwnUnit ?? 999) || a.id - b.id);

  // Frontier hints (explored tiles adjacent to unexplored tiles) & good visible city sites
  const frontiers: { pos: { q: number; r: number }; tileIndex: number; biome: NonNullable<PlayerView['map']['tiles'][number]>; unexploredNeighbors: number }[] = [];
  const goodSites: { pos: { q: number; r: number }; tileIndex: number; biome: NonNullable<PlayerView['map']['tiles'][number]>; distToNearestSettler: number | null }[] = [];
  const ownSettlers = ownUnits.filter(u => u.kind === 'logistics' && u.role === 'settler');
  const hqPos = ownCities.find(c => c.id === player.headquartersCityId)?.position ?? ownCities[0]?.position ?? { q: 0, r: 0 };

  for (const tileIndex of view.knowledge.exploredTileIds) {
    const biome = view.map.tiles[tileIndex];
    if (!biome) continue;
    const pos = indexToHex(tileIndex, view.map);
    const unexploredNeighbors = neighbors(pos, view.map).filter(n => {
      const ni = hexToIndex(n, view.map);
      return ni !== null && view.map.tiles[ni] === null;
    }).length;
    if (unexploredNeighbors > 0 && biome !== 'ocean') {
      frontiers.push({ pos, tileIndex, biome, unexploredNeighbors });
    }
    if (biome !== 'ocean' && isVisibleValidCitySite(view, pos, options.rejectedCitySites)) {
      const distSettler = ownSettlers.length
        ? Math.min(...ownSettlers.map(s => hexDistance(s.position, pos, view.map)))
        : null;
      goodSites.push({ pos, tileIndex, biome, distToNearestSettler: distSettler });
    }
  }
  frontiers.sort((a, b) => b.unexploredNeighbors - a.unexploredNeighbors
    || hexDistance(hqPos, a.pos, view.map) - hexDistance(hqPos, b.pos, view.map) || a.tileIndex - b.tileIndex);
  goodSites.sort((a, b) => (a.distToNearestSettler ?? hexDistance(hqPos, a.pos, view.map))
    - (b.distToNearestSettler ?? hexDistance(hqPos, b.pos, view.map)) || a.tileIndex - b.tileIndex);

  const diplomacy = view.civilizations
    .filter(civ => civ.id !== view.playerId)
    .map(civ => {
      const pair = view.diplomacy.find(p => (p.a === view.playerId && p.b === civ.id) || (p.b === view.playerId && p.a === civ.id));
      const rel = exp?.civilization.relations.find(r => r.targetPlayerId === civ.id);
      return {
        targetPlayerId: civ.id,
        leaderId: civ.leaderId ?? null,
        leaderName: civ.leaderId ? LEADERS[civ.leaderId].name : null,
        eliminated: civ.eliminated,
        status: pair?.status ?? 'peace',
        cooldownLeft: pair ? Math.max(0, pair.cooldownUntilRound - view.round) : 0,
        pendingPeaceFromThem: pair?.proposal?.proposerId === civ.id && pair.proposal.recipientId === view.playerId,
        pendingPeaceFromYou: pair?.proposal?.proposerId === view.playerId,
        alliance: rel?.allianceSinceRound !== null && rel?.allianceSinceRound !== undefined,
        trade: rel?.tradeSinceRound !== null && rel?.tradeSinceRound !== undefined,
        trust: rel?.trust ?? null,
        pendingAllianceFromThem: rel?.allianceProposal?.proposerId === civ.id,
        pendingTradeFromThem: rel?.tradeProposal?.proposerId === civ.id,
      };
    });

  // Pokedex & victory routes
  const dexRecords = Object.values(exp?.world.player?.pokedex ?? {});
  const documented = dexRecords.filter(r => r.observed && (r.battled || r.captured)).length;
  const dexTarget = exp?.world.victory?.targetDocumentedSpecies ?? 18;
  const rivalsAlive = view.civilizations.filter(c => c.id !== view.playerId && !c.eliminated).length;
  const totalRivals = view.civilizations.filter(c => c.id !== view.playerId).length;
  const ownTablets = Object.values(exp?.civilization.tabletOwners ?? {}).filter(owner => owner === view.playerId).length;
  const champ = exp?.civilization.championship;
  const champTarget = victoryTargets(view).championshipTitles;
  const mineFaith = exp?.faith?.faiths.find(f => f.founderId === view.playerId);

  const activeRaidRaw = exp?.raids?.active;
  const activeRaidUnit = activeRaidRaw?.unitId != null ? view.units.find(u => u.id === activeRaidRaw.unitId) : undefined;
  const activeRaidPos = activeRaidUnit?.position ?? (activeRaidRaw?.tileIndex != null ? indexToHex(activeRaidRaw.tileIndex, view.map) : null);
  const activeRaid = activeRaidRaw && activeRaidPos
    ? {
        speciesId: activeRaidRaw.speciesId,
        pos: activeRaidPos,
        hp: activeRaidUnit?.hp ?? activeRaidRaw.maxHp,
        maxHp: activeRaidRaw.maxHp,
        ...(activeRaidRaw.max ? { max: true } : {}),
      }
    : null;
  const ownGymBadges = exp?.gymCircuit?.badges[view.playerId] ?? [];
  const gymTeamInfo = leaderTeamFor(ownGymBadges.length, content);
  const eliminatedIds = new Set(view.civilizations.filter(c => c.eliminated).map(c => c.id));
  const atPeaceAlive = !view.diplomacy.some(p =>
    p.status === 'war' && (p.a === view.playerId || p.b === view.playerId) && !eliminatedIds.has(p.a === view.playerId ? p.b : p.a),
  );
  const blockedByEliminatedWar = Boolean(exp?.civilization && atPeaceAlive && !exp.civilization.planning.atPeaceWithAll);
  const pol = exp?.policies;

  const isYourTurn = meta.status === 'running' && !view.outcome && !meta.settlement && !player.eliminated && view.activePlayerId === view.playerId;
  const legalActions = isYourTurn ? buildLegalActions(view, content, { rejectedCitySites: options.rejectedCitySites }) : null;

  // Build concise Chinese briefing
  const briefing: string[] = [];
  if (player.eliminated) {
    const elimRoundNote = options.eliminatedRound != null ? `（第 ${options.eliminatedRound} 轮）` : '';
    briefing.push(
      meta.status === 'finished'
        ? `你已出局${elimRoundNote}，对局已结束（终局第 ${view.round}/${meta.roundCap} 轮，序列 ${view.commandSeq}）`
        : `你已出局${elimRoundNote}（观战/等待终局，无需继续行动），当前第 ${view.round}/${meta.roundCap} 轮，序列 ${view.commandSeq}`,
    );
    briefing.push(`出局定格：估分 ${estimateSelfScore(view, content)} · 已解锁科技 ${player.research.unlockedIds.length}/30（${era.current.name}）· 历史登记物种 ${player.registeredSpeciesIds.length}`);
  } else {
    briefing.push(`第 ${view.round}/${meta.roundCap} 轮（核心上限 ${meta.roundLimit} 轮，v${meta.gameplayVersion}），序列 ${view.commandSeq}，${isYourTurn ? '轮到你行动' : meta.status === 'finished' ? '对局已结束' : meta.status === 'paused' ? '对局已暂停' : `等待座位 ${view.activePlayerId}`}`);
    const completingNote = completingUnitsUpkeep > 0 ? `，含本轮完工新兵+${completingUnitsUpkeep}` : '';
    briefing.push(`概览：金币 ${player.gold}（净 ${netGoldPerRound >= 0 ? '+' : ''}${netGoldPerRound}/轮，收 ${goldIncome}/维 ${unitUpkeep}${completingNote}）· 城市 ${ownCities.length}（总人口 ${ownCities.reduce((s, c) => s + c.population, 0)}）· 单位 ${ownUnits.length}（可行动 ${ownUnits.filter(u => u.actionLeft).length}）· 科技 ${player.research.unlockedIds.length}/30（${era.current.name}）· 估分 ${estimateSelfScore(view, content)}`);
    if (player.gold + netGoldPerRound < 0) {
      briefing.push(`赤字预警：当前金币 ${player.gold} 加上本轮净收入 ${netGoldPerRound} 将跌破 0，换轮结算会自动解散高维护费单位！`);
    }
    if (legalActions?.urgent.length) {
      briefing.push(`紧急待办（${legalActions.urgent.length} 项）：${legalActions.urgent.slice(0, 3).map(u => u.label).join('；')}`);
    }
    if (!player.research.techId && availableTechs.length) {
      briefing.push(`待选研究：当前无研究项目，可选 ${availableTechs.slice(0, 4).map(t => `${t.name}(${t.id})`).join('、')}`);
    }
    if (pol && !pol.charterId && legalActions?.governance.charters.length) {
      briefing.push(`待选规章：当前无推进规章，可选 ${legalActions.governance.charters.slice(0, 3).map(c => c.label).join('；')}`);
    }
    if (pol && pol.freeSwap && pol.slotted.length < (pol.slots.military + pol.slots.economic + pol.slots.wild)
      && pol.unlockedPolicies.length > pol.slotted.length) {
      briefing.push(`空闲政策槽：当前已装 ${pol.slotted.length}/${pol.slots.military + pol.slots.economic + pol.slots.wild} 槽且可免费调整方针`);
    }
    const idleCities = ownCities.filter(c => c.queue.length === 0);
    if (idleCities.length) {
      briefing.push(`空闲城市（需排产）：${idleCities.map(c => `#${c.id}`).join('、')}`);
    }
    const buildingHalls = ownCitiesCompact.filter(c => c.contestHall?.status === 'building');
    if (buildingHalls.length) {
      briefing.push(`华丽大赛馆建设中（分流 50% 产能）：${buildingHalls.map(c => {
        const h = c.contestHall as { status: 'building'; progress: number; cost: number; prodDivertedPerRound: number; turnsLeft: number };
        return `城#${c.id} ${h.progress}/${h.cost}(-${h.prodDivertedPerRound}产/轮, 约${h.turnsLeft}轮)`;
      }).join('；')}`);
    }
    const lowBondCities = ownCitiesCompact.filter(c => !c.isHq && c.bond !== null && (c.bond < 50 || (c.bondTrend !== null && c.bondTrend < 0)));
    if (lowBondCities.length) {
      briefing.push(`羁绊预警：${lowBondCities.map(c => `城#${c.id} 羁绊 ${c.bond}(${c.bondTrend! >= 0 ? '+' : ''}${c.bondTrend}/轮)`).join('；')}`);
    }
    const wars = diplomacy.filter(d => !d.eliminated && d.status === 'war');
    if (wars.length) {
      briefing.push(`交战中：${wars.map(w => `文明 ${w.targetPlayerId}(${w.leaderName ?? '无领袖'})`).join('、')}`);
    }
    if (blockedByEliminatedWar) {
      briefing.push('联盟大会提示：已与全部存活文明和平，但已淘汰文明仍残留 war 状态（核心规则已知限制），暂不可报名大会');
    }
    if (legalActions) {
      const attackCount = legalActions.units.reduce((s, u) => s + u.attacks.length, 0);
      const captureCount = legalActions.units.reduce((s, u) => s + u.captures.length, 0);
      const foundCount = legalActions.units.filter(u => u.foundCity).length;
      const ops: string[] = [];
      if (attackCount) ops.push(`可攻击目标 ${attackCount} 个`);
      if (captureCount) ops.push(`可捕捉野生 ${captureCount} 次`);
      if (foundCount) ops.push(`开拓队可立即建城 ${foundCount} 处`);
      if (ops.length) briefing.push(`本回合战术机会：${ops.join('，')}`);
    }
  }
  const alarms = exp?.victoryWatch ?? [];
  if (alarms.length) {
    briefing.push(`胜利预警：${alarms.map(a => `文明 ${a.playerId} ${a.route} ${a.percent}%`).join('；')}`);
  }

  const packet: AgentStatePacket = {
    match: {
      matchId: meta.matchId,
      status: meta.status,
      mode: meta.mode,
      round: view.round,
      roundCap: meta.roundCap,
      roundLimit: meta.roundLimit,
      gameplayVersion: meta.gameplayVersion,
      eraProgression: meta.eraProgression,
      commandSeq: view.commandSeq,
      activePlayerId: view.activePlayerId,
      yourSeatId: view.playerId,
      isYourTurn,
      outcome: view.outcome,
      settlement: meta.settlement,
    },
    briefing,
    self: {
      seatId: view.playerId,
      name: seatMeta?.name ?? `Seat-${view.playerId}`,
      eliminated: player.eliminated,
      style: seatMeta?.controller === 'agent' ? seatMeta.style : null,
      leaderId: player.leaderId ?? null,
      leaderName: player.leaderId ? LEADERS[player.leaderId].name : null,
      leaderAbility: player.leaderId ? `${LEADERS[player.leaderId].ability}：${LEADERS[player.leaderId].description}` : null,
      starterId: player.starterId,
      gold: player.gold,
      goldBreakdown: {
        income: goldIncome,
        upkeep: unitUpkeep,
        netPerRound: netGoldPerRound,
        ...(completingUnitsUpkeep > 0 ? { completingUpkeep: completingUnitsUpkeep } : {}),
      },
      satisfaction: exp?.world.player?.satisfaction ?? null,
      offeringPoints: exp?.civilization.player.offeringPoints ?? null,
      lifetimeOfferings: exp?.civilization.player.lifetimeOfferings ?? null,
      era: {
        index: era.index,
        name: era.current.name,
        phase: era.phase,
        completedTechs: era.completedTechs,
        nextEraTechsLeft: era.techsToNextEra,
      },
      research: {
        currentTechId: player.research.techId,
        currentTechName: currentTechDef?.name ?? null,
        progress: player.research.techId ? (player.research.progressByTech[player.research.techId] ?? 0) : 0,
        cost: currentTechDef?.cost ?? null,
        reserve: player.research.reserve,
        unlockedCount: player.research.unlockedIds.length,
        unlockedIds: [...player.research.unlockedIds],
        availableTechs,
      },
      policies: pol
        ? {
            currentCharterId: pol.charterId,
            charterProgress: pol.charterId ? (pol.progressByCharter[pol.charterId] ?? 0) : 0,
            charterCost: pol.charterId ? CHARTERS[pol.charterId].cost : null,
            perRound: pol.perRound,
            adopted: [...pol.adopted],
            government: pol.government ?? null,
            slotted: [...pol.slotted],
            slots: pol.slots,
            freeSwap: pol.freeSwap,
            swapCost: pol.swapCost,
            governmentFreeSwap: pol.governmentFreeSwap ?? false,
            governmentSwapCost: pol.governmentSwapCost ?? 0,
          }
        : null,
      balls: { ...player.ballInventory },
      stones: exp?.world.player ? { ...exp.world.player.stoneInventory } : null,
      essences: exp?.essences ? { ...exp.essences.stock } : null,
      pokedex: {
        documented,
        target: dexTarget,
        observed: dexRecords.filter(r => r.observed).length,
        captured: dexRecords.filter(r => r.captured).length,
        registeredCount: player.registeredSpeciesIds.length,
      },
      victory: {
        selfScoreEstimate: estimateSelfScore(view, content),
        routes: {
          conquest: { aliveRivals: rivalsAlive, totalRivals },
          pokedex: { documented, target: dexTarget },
          origin: { ownTablets, totalTablets: CIVILIZATION_CONTENT.sanctuaries.definitions.length },
          championship: {
            ownTitles: champ?.titlesByPlayer[view.playerId] ?? 0,
            target: champTarget,
            nextRound: champ?.nextRound ?? 40,
            registered: Boolean(champ?.registration),
            ...(blockedByEliminatedWar ? { blockedByEliminatedWar: true } : {}),
          },
          contest: exp?.contests
            ? {
                appeal: exp.contests.own.appeal,
                target: exp.contests.target,
                halls: exp.contests.own.halls.length,
                perRound: exp.contests.own.perRound,
                building: Object.entries(exp.contests.own.building).map(([cid, progress]) => {
                  const c = ownCities.find(x => x.id === Number(cid));
                  const perRound = c ? Math.max(1, Math.floor(c.yields.production / 2)) : 1;
                  return {
                    cityId: Number(cid),
                    progress,
                    cost: CONTEST_RULES.hallCost,
                    turnsLeft: Math.max(1, Math.ceil(Math.max(0, CONTEST_RULES.hallCost - progress) / perRound)),
                  };
                }),
              }
            : null,
          faith: exp?.faith
            ? {
                founded: Boolean(mineFaith),
                legend: mineFaith?.legend ?? null,
                followers: exp.faith.victory.followers,
                target: exp.faith.victory.target,
                minimumCities: exp.faith.victory.minimum,
                totalCities: exp.faith.totalCities,
                blocked: exp.faith.victory.blocked,
                percent: exp.faith.victory.percent,
              }
            : null,
        },
        alarms,
      },
      pendingDedication: exp?.eraHonors?.dedication && exp.eraHonors.dedication.pending > 0
        ? { pending: exp.eraHonors.dedication.pending, heroic: exp.eraHonors.dedication.heroic, age: exp.eraHonors.age }
        : null,
      leaderActive: exp?.leaders && player.leaderId
        ? {
            ready: view.round >= exp.leaders.readyAtRound && player.gold >= 20,
            readyAtRound: exp.leaders.readyAtRound,
            activeUntilRound: exp.leaders.activeUntilRound,
            goldCost: 20,
          }
        : null,
    },
    diplomacy,
    ownCities: ownCitiesCompact,
    ownUnits: ownUnitsCompact,
    recoveringUnits: view.recoveringUnits
      .filter((u): u is Extract<typeof u, { kind: 'pokemon' }> => u.kind === 'pokemon')
      .map(u => ({
        id: u.id,
        speciesId: u.speciesId,
        name: content.species[u.speciesId].name,
        cityId: u.cityId,
        roundsLeft: u.roundsLeft,
      })),
    visibleEnemiesAndWild,
    knownForeignCities,
    pointsOfInterest: {
      nests: (exp?.world.nests ?? []).map(n => ({ id: n.id, pos: n.position, hp: n.hp, maxHp: n.maxHp, ...(n.tier !== undefined ? { tier: n.tier } : {}) })),
      overlords: (exp?.world.overlords ?? []).map(o => ({ id: o.id, speciesId: o.speciesId, pos: o.position, bond: o.bond, offeredThisRound: o.lastOfferRound === view.round })),
      resources: (exp?.world.resources ?? []).filter(r => r.remaining > 0).map(r => ({ tileIndex: r.tileIndex, kind: r.kind, defId: r.definitionId, pos: r.position, remaining: r.remaining })),
      sanctuaries: (exp?.civilization.sanctuaries ?? []).map(s => ({ id: s.id, name: s.name, pos: s.position, ownerId: s.ownerId, guardianDefeated: s.guardianDefeated, challengePower: s.challengePower })),
      gyms: (exp?.gymCircuit?.gyms ?? []).map(g => ({
        id: g.id,
        leader: g.leader,
        typeId: g.typeId,
        pos: g.position,
        cleared: ownGymBadges.includes(g.id),
        requiredTeamSize: gymTeamInfo.members,
        leaderPower: gymTeamInfo.power,
        readyAtRound: exp?.gymCircuit?.readyAt[g.id] ?? 1,
      })),
      activeRaid,
      exploredTilesCount: view.knowledge.exploredTileIds.length,
      visibleTilesCount: view.visibleTileIds.length,
      totalTiles: view.map.width * view.map.height,
      mapSize: { width: view.map.width, height: view.map.height, wrap: Boolean(view.map.wrap) },
      frontierHints: frontiers.slice(0, 8),
      goodCitySites: goodSites.slice(0, 6),
    },
    legalActions,
    recentEvents: [...recentEvents],
  };

  return options.compact ? compactStatePacket(packet) : packet;
}

function compactCityActions(city: LegalCityActions): LegalCityActions {
  const total = city.productionOptions.length;
  if (city.queueLength > 0) {
    return {
      ...city,
      productionOptions: [],
      ...(total > 0 ? { productionOptionsOmitted: total } : {}),
    };
  }
  const seenDistrict = new Set<string>();
  const kept: LegalCityActions['productionOptions'] = [];
  const pokemonOpts: LegalCityActions['productionOptions'] = [];
  for (const opt of city.productionOptions) {
    if (opt.item.kind === 'district') {
      if (seenDistrict.has(opt.item.defId)) continue;
      seenDistrict.add(opt.item.defId);
      kept.push(opt);
    } else if (opt.item.kind === 'pokemon') {
      pokemonOpts.push(opt);
    } else {
      kept.push(opt);
    }
  }
  // Keep top 4 highest-cost (typically strongest/newest) Pokémon options in compact idle-city view
  const topPokemon = [...pokemonOpts].sort((a, b) => b.cost - a.cost).slice(0, 4);
  const compactOpts = [...kept, ...topPokemon].slice(0, 14);
  const omitted = Math.max(0, total - compactOpts.length);
  return {
    ...city,
    productionOptions: compactOpts,
    ...(omitted > 0 ? { productionOptionsOmitted: omitted } : {}),
  };
}

/**
 * Produce a semantically slimmed view of `AgentStatePacket` for `--compact` / `?compact=1`.
 * Collapses repeated `productionOptions` on already-queued cities and caps per-unit `move.destinations`
 * so mid/late-game packets stay well under terminal truncation limits while preserving all critical actions.
 */
export function compactStatePacket(packet: AgentStatePacket): AgentStatePacket {
  const legalActions = packet.legalActions
    ? {
        ...packet.legalActions,
        research: packet.legalActions.research.map(r => ({ label: r.label, action: r.action })),
        units: packet.legalActions.units.map(u => {
          let tmSeen = 0;
          const goldSinks = u.goldSinks.filter(g => {
            if (g.action.type !== 'TeachMove') return true;
            tmSeen++;
            return tmSeen <= 1;
          });
          return {
            ...u,
            goldSinks,
            move: u.move ? { ...u.move, destinations: u.move.destinations.slice(0, 4) } : null,
          };
        }),
        cities: packet.legalActions.cities.map(compactCityActions),
      }
    : null;

  return {
    ...packet,
    match: { ...packet.match, compact: true },
    self: {
      ...packet.self,
      research: {
        ...packet.self.research,
        availableTechs: legalActions?.research.length ? [] : packet.self.research.availableTechs.slice(0, 6),
      },
    },
    visibleEnemiesAndWild: packet.visibleEnemiesAndWild.slice(0, 12),
    pointsOfInterest: {
      ...packet.pointsOfInterest,
      nests: packet.pointsOfInterest.nests.slice(0, 6),
      resources: packet.pointsOfInterest.resources.slice(0, 8),
      frontierHints: packet.pointsOfInterest.frontierHints.slice(0, 4),
      goodCitySites: packet.pointsOfInterest.goodCitySites.slice(0, 3),
    },
    legalActions,
  };
}

const BIOME_CHAR: Record<string, string> = {
  grassland: '.',
  forest: 'f',
  mountain: '^',
  ocean: '~',
  desert: 'd',
  snow: 's',
  volcano: 'V',
};

/** Fog-safe ASCII map built strictly from `PlayerView`. */
export function renderAsciiMap(view: PlayerView): string {
  const { width, height } = view.map;
  const ownCityIdx = new Set(view.economy.cities.map(c => hexToIndex(c.position, view.map)!));
  const foreignCityIdx = new Set(knownCities(view).filter(c => c.ownerId !== view.playerId).map(c => hexToIndex(c.position, view.map)!));
  const ownUnitIdx = new Set(view.units.filter(u => u.ownerId === view.playerId).map(u => hexToIndex(u.position, view.map)!));
  const enemyUnitIdx = new Set(view.units.filter(u => u.ownerId !== view.playerId && u.ownerId !== null).map(u => hexToIndex(u.position, view.map)!));
  const wildUnitIdx = new Set(view.units.filter(u => u.ownerId === null).map(u => hexToIndex(u.position, view.map)!));
  const sanctuaryIdx = new Set((view.expansion?.civilization.sanctuaries ?? []).map(s => hexToIndex(s.position, view.map)!));
  const nestIdx = new Set((view.expansion?.world.nests ?? []).map(n => n.tileIndex));

  const lines: string[] = [];
  lines.push(`地图 ${width}x${height} · 座位 ${view.playerId} · 第 ${view.round} 轮 (C=己城 X=外城 U=己军 E=敌军 W=野生 S=圣所 N=巢穴 .=草 f=林 ^=山 ~=海 d=漠 s=雪 V=火 ?=迷雾)`);
  for (let row = 0; row < height; row++) {
    const indent = row % 2 === 1 ? ' ' : '';
    let line = `${String(row).padStart(2, ' ')} ${indent}`;
    for (let col = 0; col < width; col++) {
      const hex = offsetToHex({ col, row });
      const idx = hexToIndex(hex, view.map)!;
      const biome = view.map.tiles[idx];
      let ch = biome ? (BIOME_CHAR[biome] ?? '.') : '?';
      if (biome) {
        if (nestIdx.has(idx)) ch = 'N';
        if (sanctuaryIdx.has(idx)) ch = 'S';
        if (wildUnitIdx.has(idx)) ch = 'W';
        if (enemyUnitIdx.has(idx)) ch = 'E';
        if (ownUnitIdx.has(idx)) ch = 'U';
        if (foreignCityIdx.has(idx)) ch = 'X';
        if (ownCityIdx.has(idx)) ch = 'C';
      }
      line += `${ch} `;
    }
    lines.push(line.trimEnd());
  }
  return lines.join('\n');
}
