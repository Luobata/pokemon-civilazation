import { LATEST_GAMEPLAY_VERSION } from '../../src/content/eras.ts';
import { expect, test } from 'vitest';
import { LEADER_IDS } from '../../src/content/leaders.ts';
import { createGame } from '../../src/core/game.ts';
import type { Command, GameEvent } from '../../src/core/model.ts';
import { collectTelemetry, createTelemetry } from '../../tools/telemetry.ts';
import {
  aggregateLeaderGames,
  leaderBalanceCases,
  parseLeaderBalanceArgs,
  evaluateLeaderBalanceAcceptance,
  renderLeaderBalanceMarkdown,
  simulateLeaderCase,
} from '../../tools/leader-balance.ts';

const config = { seeds: 1, roundLimit: 100 as const, width: 24, height: 16 };

test('leader schedule rotates every leader through every seat for every personality', () => {
  const cases = leaderBalanceCases(config);
  expect(cases).toHaveLength(3 * LEADER_IDS.length);
  for (const seed of [1]) {
    for (const personality of ['expansion', 'aggressive', 'conservative'] as const) {
      const group = cases.filter(item => item.seed === seed && item.personality === personality);
      expect(group).toHaveLength(LEADER_IDS.length);
      for (const seat of [0, 1, 2, 3]) {
        expect(new Set(group.map(item => item.leaderBySeat[seat]))).toEqual(new Set(LEADER_IDS));
      }
      for (const leaderId of LEADER_IDS) {
        expect(new Set(group.flatMap(item => Object.entries(item.leaderBySeat).filter(([, id]) => id === leaderId).map(([seat]) => Number(seat))))).toEqual(new Set([0, 1, 2, 3]));
      }
    }
  }
});

test('seed scheduling and expansion setup are explicit', () => {
  const defaults = leaderBalanceCases({ seeds: 2, roundLimit: 100, width: 24, height: 16 });
  expect([...new Set(defaults.map(item => item.seed))]).toEqual([1, 2]);
  expect(defaults.every(item => item.setup.expansionVersion === undefined)).toBe(true);

  const expanded = leaderBalanceCases({ seeds: 2, seedStart: 11, expansionVersion: 1, gameplayVersion: 30, roundLimit: 100, width: 24, height: 16 });
  expect([...new Set(expanded.map(item => item.seed))]).toEqual([11, 12]);
  expect(expanded).toHaveLength(6 * LEADER_IDS.length);
  expect(expanded.every(item => item.setup.expansionVersion === 1)).toBe(true);
  expect(createGame(expanded[0].setup).contentVersion).toBe('pace-v27');
});

test('rotations of the same four leaders keep the regional draw and starting positions', () => {
  const cases = leaderBalanceCases(config).filter(item => item.personality === 'expansion');
  const base = cases[0].setup;
  const states = base.players.map((_, offset) => createGame({ ...base, players: base.players.map((player, i) => ({
    ...player, leaderId: base.players[(i + offset) % base.players.length].leaderId,
  })) }));
  for (const state of states.slice(1)) {
    expect(state.rng).toEqual(states[0].rng);
    expect(Object.values(state.cities).map(city => city.position).sort((a, b) => a.q - b.q || a.r - b.r))
      .toEqual(Object.values(states[0].cities).map(city => city.position).sort((a, b) => a.q - b.q || a.r - b.r));
    expect(Object.values(state.players).map(player => player.starterId)).toEqual(Object.values(states[0].players).map(player => player.starterId));
  }
});

test('arguments are bounded and default to a v30 batch', () => {
  expect(parseLeaderBalanceArgs([]).config).toEqual({ seeds: 2, seedStart: 1, gameplayVersion: 30, roundLimit: 100, width: 24, height: 16 });
  expect(parseLeaderBalanceArgs(['--seeds', '1', '--round-limit', '200', '--out', '/tmp/leaders.json'])).toEqual({
    config: { seeds: 1, seedStart: 1, gameplayVersion: 30, roundLimit: 200, width: 24, height: 16 }, output: '/tmp/leaders.json',
  });
  expect(parseLeaderBalanceArgs(['--seeds', '2', '--seed-start', '11', '--expansion', 'true', '--round-limit', '100']).config).toEqual({
    seeds: 2, seedStart: 11, expansionVersion: 1, gameplayVersion: 30, roundLimit: 100, width: 24, height: 16,
  });
  expect(parseLeaderBalanceArgs(['--seeds', '2', '--seed-start', '11', '--expansion', 'true', '--eras', 'simple', '--round-limit', '100']).config).toEqual({
    seeds: 2, seedStart: 11, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: LATEST_GAMEPLAY_VERSION, roundLimit: 100, width: 24, height: 16,
  });
  expect(parseLeaderBalanceArgs(['--seeds', '1', '--expansion', 'true', '--eras', 'none', '--round-limit', '100']).config).toEqual({
    seeds: 1, seedStart: 1, expansionVersion: 1, gameplayVersion: 30, roundLimit: 100, width: 24, height: 16,
  });
  expect(leaderBalanceCases({ seeds: 1, expansionVersion: 1, eraProgression: 'simple-v1', roundLimit: 100, width: 24, height: 16 })[0].setup)
    .toMatchObject({ expansionVersion: 1, eraProgression: 'simple-v1' });
  expect(() => parseLeaderBalanceArgs(['--seeds', '1', '--expansion', 'false', '--eras', 'simple', '--round-limit', '100'])).toThrow(/requires --expansion true/);
  for (const args of [
    ['--seeds', '0'], ['--seed-start', '0'], ['--expansion', 'yes'], ['--eras', 'later'], ['--round-limit', '150'], ['--unknown', '1'], ['--seeds'],
  ]) expect(() => parseLeaderBalanceArgs(args)).toThrow(/Usage|Expected --seeds/);
});

test('telemetry counts real leader events and valid expansion commands', () => {
  const setup = leaderBalanceCases({ seeds: 1, expansionVersion: 1, roundLimit: 100, width: 24, height: 16 })[0].setup;
  const state = createGame(setup);
  const telemetry = createTelemetry(state);
  const leaderId = state.players[0].leaderId!;
  const ability: Command = { actorId: 0, expectedSeq: 0, action: { type: 'UseLeaderAbility' } };
  const abilityEvents: GameEvent[] = [
    { seq: 1, index: 0, payload: { type: 'LeaderAbilityUsed', playerId: 0, leaderId } },
    { seq: 1, index: 1, payload: { type: 'LeaderUnitRecruited', playerId: 0, leaderId, cityId: 0, unitId: 10 } },
    { seq: 1, index: 2, payload: { type: 'LeaderBuildingBuilt', playerId: 0, leaderId, cityId: 0 } },
  ];
  collectTelemetry(telemetry, state, state, ability, abilityEvents);
  expect(telemetry.activity[0]).toMatchObject({ activeAbilities: 1, recruitedLeaderUnits: 1, leaderBuildings: 1, expansionActions: 1 });

  const offering: Command = { actorId: 0, expectedSeq: 1, action: { type: 'MakeOffering', cityId: 0, resource: 'food' } };
  collectTelemetry(telemetry, state, state, offering, []);
  expect(telemetry.activity[0].expansionActions).toBe(2);
});

test('rotated games attribute seat scores and telemetry to the actual leader', () => {
  const match = leaderBalanceCases(config).find(item => item.rotation === LEADER_IDS.length - 1)!;
  const result = simulateLeaderCase(match);
  expect(Object.keys(match.leaderBySeat).map(Number)).toEqual([0, 1, 2, 3]);
  for (const [seatText, leaderId] of Object.entries(match.leaderBySeat)) {
    const seat = Number(seatText);
    expect(result.scoreByLeader[leaderId]).toMatchObject({ playerId: seat, seat });
    expect(result.activityByLeader[leaderId]).toEqual(expect.objectContaining({
      peakCities: expect.any(Number),
      resolvedCityAttacks: expect.any(Number),
    }));
  }
  // The old fixed mapping would assign Oak to seat 0 for every rotation.
  expect(result.scoreByLeader.oak.playerId).not.toBe(0);
  expect(result.activityByLeader.oak).toBeDefined();

  const noTiming = structuredClone(result);
  for (const leaderId of Object.values(match.leaderBySeat)) {
    noTiming.activityByLeader[leaderId].firstCityAttackRound = null;
    noTiming.activityByLeader[leaderId].firstHQAttackRound = null;
    noTiming.activityByLeader[leaderId].siegeCraftRound = null;
  }
  const timingAggregate = aggregateLeaderGames([noTiming]);
  for (const leader of timingAggregate.leaders) {
    expect(leader.meanFirstCityAttackRound).toEqual({ n: 0, independentSeeds: 0, value: null });
    expect(leader.meanFirstHQAttackRound).toEqual({ n: 0, independentSeeds: 0, value: null });
    expect(leader.meanSiegeCraftRound).toEqual({ n: 0, independentSeeds: 0, value: null });
  }
}, 180_000);

test('one deterministic full game produces leader scores and honest report warnings', () => {
  const match = leaderBalanceCases({ ...config, seedStart: 34 }).find(item => item.personality === 'aggressive' && item.rotation === 0)!;
  const first = simulateLeaderCase(match);
  const second = simulateLeaderCase(match);
  expect(first).toEqual(second);
  expect(first.status).toBe('completed');
  expect(first.round).toBeGreaterThan(0);
  expect(first.round).toBeLessThanOrEqual(100);
  expect(first.rejections.defect).toBe(0);
  expect(Object.values(first.scoreByLeader).map(score => score.total)).toHaveLength(4);
  const aggregate = aggregateLeaderGames([first]);
  expect(aggregate.attemptedGames).toBe(1);
  expect(Object.keys(aggregate.outcomeKinds)).toEqual(['conquest', 'score', 'playerDefeat', 'pokedex', 'origin', 'championship', 'contest', 'faith']);
  const acceptance = evaluateLeaderBalanceAcceptance(aggregate, 1);
  expect(acceptance.status).toBe('fail');
  expect(acceptance.checks.map(item => item.id)).toContain('win-share-spread');
  expect(aggregate.leaders.reduce((sum, leader) => sum + leader.winShare.numerator, 0)).toBeCloseTo(1);
  const warAggregate = aggregateLeaderGames([{
    ...first,
    warEpisodes: [
      { a: 0, b: 1, declaredBy: 0, startRound: 2, endRound: 10, status: 'active-at-end', rounds: 8 },
      { a: 0, b: 2, declaredBy: 0, startRound: 3, endRound: 6, status: 'eliminated', rounds: 3 },
    ],
  }]);
  expect(warAggregate.war).toMatchObject({ episodes: 2, endedEpisodes: 1, activeWarsAtEnd: 1 });
  const markdown = renderLeaderBalanceMarkdown({
    schemaVersion: 1,
    metadata: { command: ['node', 'tools/leader-balance.ts'], nodeVersion: 'test', gitHead: 'test', config: { ...config, seedStart: 34 }, seedStart: 34, seedValues: [34], expansion: false, eraProgression: 'none', gamesPlanned: 1, scheduleSha256: 'test', toolSha256: 'test', contentVersion: 'test', contentSha256: 'test', deterministic: true },
    aggregate, warnings: ['样本仅诊断使用。'], games: [first],
  });
  expect(markdown).toContain('预注册验收');
  expect(markdown).toContain('验收结论：**未通过**');
  expect(markdown).toContain('这不是平衡通过结论');
  expect(markdown).toContain('样本仅诊断使用');
  expect(markdown).toContain('征服瓶颈诊断');
  expect(markdown).toContain('战争持续时间诊断');
  expect(markdown).toContain('科技数量分段诊断（非实际时代）');
  expect(markdown).toContain('实际时代到达诊断');
}, 180_000);

test('v30 rotates all nine leaders through four seats', () => {
  const cases = leaderBalanceCases({ ...config, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 30 });
  expect(cases).toHaveLength(3 * LEADER_IDS.length);
  const group = cases.filter(item => item.personality === 'expansion');
  for (const seat of [0, 1, 2, 3]) expect(new Set(group.map(item => item.leaderBySeat[seat]))).toEqual(new Set(LEADER_IDS));
  for (const item of group) expect(new Set(Object.values(item.leaderBySeat)).size).toBe(4);
});
