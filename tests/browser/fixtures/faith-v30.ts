import { createCity } from '../../../src/core/city.ts';
import { planNext } from '../../../src/ai/plan.ts';
import { rememberCityRejection } from '../../../src/ai/memory.ts';
import type { RejectedCitySite } from '../../../src/ai/memory.ts';
import { RULE_QUERIES } from '../../../src/ai/query.ts';
import { deserializeSave, serializeSave } from '../../../src/app/save.ts';
import type { CommandLog } from '../../../src/app/session.ts';
import { FAITH_RULES } from '../../../src/content/faith-legends.ts';
import { FAITH_V30_TUNING } from '../../../src/content/pace-v30.ts';
import { contentFor } from '../../../src/content/units.ts';
import { faithVictory, viewPurifyStatus, viewSpreadTargetStatus } from '../../../src/core/faith-legends.ts';
import { createGame } from '../../../src/core/game.ts';
import { hexDistance, hexToIndex, indexToHex, neighbors } from '../../../src/core/hex.ts';
import { isMapUnit } from '../../../src/core/model.ts';
import type { Command, GameSetup, GameState, MapUnit } from '../../../src/core/model.ts';
import { reachablePaths } from '../../../src/core/movement.ts';
import { step } from '../../../src/core/step.ts';
import { observe, visibleTiles } from '../../../src/core/vision.ts';

export type FaithV30Fixture = {
  save: string;
  ownHqId: number;
  enemyCityId: number;
  round: number;
  initialForeignPressure: number;
  initialRivalFaithProgress: number;
  initialGold: number;
  initialOfferingPoints: number;
  offeringCap: number;
};

let cached: FaithV30Fixture | null = null;

function buildFixture(): FaithV30Fixture {
  const setup: GameSetup = {
    seed: 4,
    width: 24,
    height: 16,
    roundLimit: 100,
    expansionVersion: 1,
    eraProgression: 'simple-v1',
    gameplayVersion: 30,
    players: [
      { id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' },
      { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'joy' },
    ],
  };
  const content = contentFor(setup);
  let state: GameState = createGame(setup, content);
  const commands: Command[] = [];
  const memory: RejectedCitySite[] = [];
  const exec = (action: Command['action']): boolean => {
    const command: Command = { actorId: state.activePlayerId, expectedSeq: state.commandSeq, action };
    const res = step(state, command, content);
    if (!res.ok) return false;
    commands.push(command);
    state = res.state;
    return true;
  };

  const landDist = (from: { q: number; r: number }, to: { q: number; r: number }) => {
    const start = hexToIndex(from, state.map), goal = hexToIndex(to, state.map);
    if (start === null || goal === null) return Infinity;
    const queue: [number, number][] = [[start, 0]];
    const seen = new Set<number>([start]);
    while (queue.length) {
      const [cur, dist] = queue.shift()!;
      if (cur === goal) return dist;
      for (const n of neighbors(indexToHex(cur, state.map), state.map)) {
        const idx = hexToIndex(n, state.map);
        if (idx !== null && !seen.has(idx) && state.map.tiles[idx] !== 'ocean' && !(state.map.features?.peaks?.includes(idx))) {
          seen.add(idx);
          queue.push([idx, dist + 1]);
        }
      }
    }
    return Infinity;
  };

  const hq0 = state.players[0].headquartersCityId;
  const hq1 = state.players[1].headquartersCityId;
  const sanctuaries = state.expansion!.civilization.sanctuaries;
  const pickSanctuary = (origin: { q: number; r: number }, excludeId?: string) =>
    [...sanctuaries]
      .filter(site => site.id !== excludeId)
      .sort((a, b) => landDist(origin, a.position) - landDist(origin, b.position) || a.id.localeCompare(b.id))[0]!;
  const targetSanctuary = {
    0: pickSanctuary(state.cities[hq0].position),
    1: pickSanctuary(state.cities[hq1].position, pickSanctuary(state.cities[hq0].position).id),
  };

  const stepOneToward = (actorId: number, goal: { q: number; r: number }): boolean => {
    const view = observe(state, actorId, content);
    const units = Object.values(state.units)
      .filter((u): u is MapUnit => isMapUnit(u) && u.ownerId === actorId && u.kind === 'pokemon' && u.actionLeft > 0)
      .sort((a, b) => landDist(a.position, goal) - landDist(b.position, goal) || a.id - b.id);
    for (const unit of units) {
      const currentDist = landDist(unit.position, goal);
      if (currentDist === 0) return false;
      const paths = reachablePaths(view, unit.id, content);
      let bestTile: { q: number; r: number } | null = null;
      let bestDist = currentDist;
      for (const [idxText, path] of Object.entries(paths)) {
        if (path.length <= 1) continue;
        const pos = indexToHex(Number(idxText), state.map);
        const d = landDist(pos, goal);
        if (d < bestDist) { bestDist = d; bestTile = pos; }
      }
      if (bestTile && exec({ type: 'Move', unitId: unit.id, to: bestTile })) return true;
    }
    return false;
  };

  let rivalSpreadDone = false;
  let enemyCityId = hq1;
  for (let steps = 0; steps < 8000 && !state.outcome && state.round <= 80; steps++) {
    const actorId = state.activePlayerId as 0 | 1;
    const civ = state.expansion!.civilization;
    const faith = state.expansion!.faith!;
    const player = state.players[actorId];
    const myHq = player.headquartersCityId;
    const otherHq = actorId === 0 ? hq1 : hq0;

    // Stop cleanly at the start of seat 0's turn once every browser spec precondition holds
    // (including rival public faithProgress >= 75 so the "接近胜利" toast is guaranteed by real state,
    // and only hq0 has >= 50 foreign pressure so purifying hq0 clears the sole pressure-warning toast).
    if (actorId === 0 && rivalSpreadDone && faith.faiths[0] && faith.faiths[1]) {
      const ownHqConvertedAgo = state.round - (faith.convertedAtRound?.[hq0] ?? state.round);
      const foreignPressure = faith.pressure[hq0]?.[1] ?? 0;
      const otherOwnCityWarned = Object.values(state.cities).some(c =>
        c.ownerId === 0 && c.id !== hq0
        && Object.entries(faith.pressure[c.id] ?? {}).some(([fId, val]) => Number(fId) !== 0 && val >= FAITH_V30_TUNING.pressureWarnThreshold));
      const rivalFaithProgress = faithVictory(state, 1, content).percent;
      const visible = visibleTiles(state, 0, content);
      const visibleEnemyInRange = Object.values(state.cities).find(c =>
        c.ownerId === 1
        && faith.cityFaith[c.id] !== 0
        && visible.has(hexToIndex(c.position, state.map)!)
        && hexDistance(state.cities[hq0].position, c.position, state.map) <= FAITH_RULES.spreadRange);
      if (
        visibleEnemyInRange
        && ownHqConvertedAgo >= FAITH_V30_TUNING.spreadSourceMinRounds
        && foreignPressure >= FAITH_V30_TUNING.pressureWarnThreshold
        && !otherOwnCityWarned
        && rivalFaithProgress >= 75
        && player.gold >= FAITH_V30_TUNING.purifyGoldCost
        && civ.players[0].offeringPoints >= 15
      ) {
        enemyCityId = visibleEnemyInRange.id;
        break;
      }
    }

    // Scripted faith milestones take priority when legal; regular AI handles economy, cities & exploration.
    const mySanctuary = civ.sanctuaries.find(site => site.ownerId === actorId);
    const goalSite = targetSanctuary[actorId];
    if (!mySanctuary) {
      const onSite = Object.values(state.units).find(u =>
        u.ownerId === actorId && isMapUnit(u) && hexDistance(u.position, goalSite.position, state.map) === 0);
      if (onSite && player.gold >= 80 && exec({ type: 'EstablishSanctuary', siteId: goalSite.id, unitId: onSite.id })) continue;
      if (stepOneToward(actorId, goalSite.position)) continue;
    } else {
      const otherIdx = hexToIndex(state.cities[otherHq].position, state.map)!;
      if (!visibleTiles(state, actorId, content).has(otherIdx)) {
        const vantage = neighbors(state.cities[otherHq].position, state.map)
          .flatMap(n => neighbors(n, state.map))
          .filter(pos => {
            const idx = hexToIndex(pos, state.map);
            return idx !== null && state.map.tiles[idx] !== 'ocean' && !(state.map.features?.peaks?.includes(idx))
              && hexDistance(pos, state.cities[otherHq].position, state.map) === 2;
          })
          .sort((a, b) => landDist(state.cities[myHq].position, a) - landDist(state.cities[myHq].position, b))[0] ?? state.cities[otherHq].position;
        if (stepOneToward(actorId, vantage)) continue;
      }
      if (exec({ type: 'MakeOffering', cityId: myHq, resource: 'food' })) continue;
      if ((!faith.faiths[actorId] || civ.players[actorId].offeringPoints < 20)
        && player.gold >= FAITH_V30_TUNING.purifyGoldCost + 25
        && exec({ type: 'MakeOffering', cityId: myHq, resource: 'gold' })) continue;
    }

    if (!faith.faiths[actorId]
      && civ.players[actorId].lifetimeOfferings >= FAITH_RULES.foundLifetime
      && civ.players[actorId].offeringPoints >= FAITH_RULES.foundCost) {
      if (exec({
        type: 'FoundFaith',
        legend: actorId === 0 ? 'lugia' : 'hooh',
        tenets: actorId === 0 ? ['missionaries', 'shrineGold'] : ['missionaries', 'harmony'],
      })) continue;
    }

    if (actorId === 1 && !rivalSpreadDone && faith.faiths[1] && exec({ type: 'SpreadFaith', cityId: hq0 })) {
      rivalSpreadDone = true;
      continue;
    }
    // Keep spreading seat 1's faith to seat 1's OWN unconverted cities until seat 1's public faithProgress
    // reaches >= 75% without raising foreign pressure >= 50 on any non-HQ seat 0 city or triggering early faith victory.
    if (actorId === 1 && rivalSpreadDone && faith.faiths[1] && faithVictory(state, 1, content).percent < 75) {
      const ownTargets = Object.values(state.cities)
        .filter(c => c.ownerId === 1 && faith.cityFaith[c.id] !== 1)
        .sort((a, b) => (faith.pressure[b.id]?.[1] ?? 0) - (faith.pressure[a.id]?.[1] ?? 0) || a.id - b.id);
      if (ownTargets.some(target => exec({ type: 'SpreadFaith', cityId: target.id }))) continue;
    }

    // Let the real AI handle economy/production/units while preserving gold/offering/faith preconditions.
    const view = observe(state, actorId, content);
    const planned = planNext(view, { ...RULE_QUERIES, content }, memory);
    const goldSpend = ['BuyBall', 'RushProduction', 'RushRecovery', 'SpecialTraining', 'TeachMove', 'BuildLeaderBuilding', 'RecruitLeaderUnit', 'UseLeaderAbility', 'BuildContestHall', 'HoldContest'].includes(planned.action.type);
    const keepScoutNearEnemy = actorId === 0 && planned.action.type === 'Move' && (() => {
      const u = state.units[planned.action.unitId];
      return u !== undefined && isMapUnit(u) && hexDistance(u.position, state.cities[hq1].position, state.map) <= 2;
    })();
    const rivalProgressReady = Boolean(faith.faiths[1] && faithVictory(state, 1, content).percent >= 75);
    const blocked = (actorId === 0 && (planned.action.type === 'SpreadFaith' || planned.action.type === 'SummonPhantom' || planned.action.type === 'PurifyCity' || planned.action.type === 'FoundCity'))
      || keepScoutNearEnemy
      || (actorId === 1 && rivalSpreadDone && planned.action.type === 'SpreadFaith' && (rivalProgressReady || state.cities[planned.action.cityId]?.ownerId !== 1))
      || (!mySanctuary && goldSpend && player.gold < 110)
      || (actorId === 0 && goldSpend && player.gold < FAITH_V30_TUNING.purifyGoldCost + 40)
      || planned.action.type === 'DeclareWar';
    const chosen = blocked ? { type: 'EndTurn' as const } : planned.action;
    if (!exec(chosen)) {
      rememberCityRejection(memory, view, planned, 'invalid-command');
      if (!exec({ type: 'EndTurn' })) break;
    }
  }

  const view0 = observe(state, 0, content);
  const foreignPressure = view0.expansion!.faith!.ownCityForeignPressure![hq0]?.[0]?.pressure ?? 0;
  const warnedOwnCities = Object.entries(view0.expansion!.faith!.ownCityForeignPressure ?? {})
    .filter(([, entries]) => entries.some(entry => entry.pressure >= FAITH_V30_TUNING.pressureWarnThreshold))
    .map(([id]) => Number(id));
  const rivalFaithProgress = view0.expansion!.faith!.faithProgress?.[1] ?? 0;
  const enemyCity = view0.cities.find(c => c.id === enemyCityId);
  if (
    state.activePlayerId !== 0
    || foreignPressure < FAITH_V30_TUNING.pressureWarnThreshold
    || warnedOwnCities.length !== 1
    || warnedOwnCities[0] !== hq0
    || rivalFaithProgress < 75
    || !viewPurifyStatus(view0, hq0).ok
    || !enemyCity
    || !viewSpreadTargetStatus(view0, enemyCity).ok
  ) {
    throw new Error(`Failed to construct v30 faith fixture (round=${state.round}, active=${state.activePlayerId}, foreignPressure=${foreignPressure}, warnedOwnCities=${warnedOwnCities.join(',')}, rivalFaithProgress=${rivalFaithProgress}, offering=${view0.expansion!.civilization.player.offeringPoints})`);
  }
  const log: CommandLog = {
    version: 1,
    schemaVersion: state.schemaVersion,
    rulesVersion: state.rulesVersion,
    contentVersion: state.contentVersion,
    setup: state.setup,
    commands,
  };
  const save = serializeSave(state, log);
  deserializeSave(save, content);
  return {
    save,
    ownHqId: hq0,
    enemyCityId,
    round: state.round,
    initialForeignPressure: foreignPressure,
    initialRivalFaithProgress: rivalFaithProgress,
    initialGold: state.players[0].gold,
    initialOfferingPoints: view0.expansion!.civilization.player.offeringPoints,
    offeringCap: view0.expansion!.faith!.offeringCap!,
  };
}

export function faithV30Fixture(): FaithV30Fixture {
  return cached ??= buildFixture();
}

// Synthetic, command-free states for UI edge cases, separate from the replayable save above.
// Two visible targets cost 20 each. Hidden owners and pressure may change, public history may not.
export function faithPanelState() {
  const state = createGame({
    seed: 2027, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1',
    gameplayVersion: 30, multiplayer: true,
    players: (['oak', 'joy', 'jenny', 'brock'] as const).map((leaderId, id) =>
      ({ id, leaderId, controller: 'human', starterId: 'bulbasaur' })),
  });
  state.round = 5;
  const hq = state.cities[state.players[0].headquartersCityId];
  const exp = state.expansion!, faith = exp.faith!;
  exp.civilization.players[0].offeringPoints = 25;
  state.players[0].gold = 100;
  hq.food = 20;
  faith.faiths[0] = { founderId: 0, legend: 'lugia', tenets: ['harmony', 'shrineGold'], foundedRound: 1 };
  faith.faiths[1] = { founderId: 1, legend: 'hooh', tenets: ['pilgrims', 'shrineGold'], foundedRound: 1 };
  faith.faiths[2] = { founderId: 2, legend: 'rayquaza', tenets: ['pilgrims', 'harmony'], foundedRound: 1 };
  faith.cityFaith[hq.id] = 0;
  faith.convertedAtRound![hq.id] = 1;
  const visible = visibleTiles(state, 0, contentFor(state.setup));
  const land = state.map.tiles.flatMap((tile, i) => tile !== 'ocean' && !state.map.features?.peaks?.includes(i)
    && !Object.values(state.cities).some(city => hexToIndex(city.position, state.map) === i) ? [i] : []);
  const near = land.filter(i => visible.has(i));
  const far = land.filter(i => !visible.has(i) && hexDistance(indexToHex(i, state.map), hq.position, state.map) > 8);
  for (const [offset, id] of [920, 921].entries()) {
    state.cities[id] = createCity(id, 1, indexToHex(near[offset], state.map), false);
    faith.pressure[id] = { 0: offset * 30 };
    const position = indexToHex(far[offset], state.map);
    state.cities[id + 10] = createCity(id + 10, 1, position, false);
    state.knowledge[0].lastKnownCities[id + 10] = { position, ownerId: 1, lastSeenRound: 3 };
  }
  const shrine = exp.civilization.sanctuaries.find(site => !visible.has(hexToIndex(site.position, state.map)!))!;
  state.knowledge[0].exploredTileIds.push(hexToIndex(shrine.position, state.map)!);
  return { state, hqId: hq.id, shrine };
}
